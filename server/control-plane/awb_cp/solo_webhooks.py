"""Receive signed events for personal schedules and hand them to their desktop.

The local schedule owns the execution settings. The control plane only stores
delivery metadata and commits a claim before the desktop can start its run.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import re
import time
from typing import Annotated, Any, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Header, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import delete, func, select, update

from awb_common import json_codec
from awb_common.json_response import JSONResponse
from awb_cp.control_store import ConflictError, NotFoundError
from awb_cp.models import SoloWebhook as Hook, SoloWebhookDelivery as Delivery, User
from awb_cp.personal_usage import authenticated_user

MAX_BODY = 256 * 1024
ADDRESS_LIMIT = 10
MAX_PENDING = 200
COALESCE_MS = 15_000
COOLDOWN_MS = 300_000
DEFER_MS = 60_000
KEEP_PENDING_MS = 86_400_000
KEEP_HISTORY_MS = 7 * KEEP_PENDING_MS
_EVENT = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}")
_DELIVERY_ID = re.compile(r"[A-Za-z0-9_.:-]{1,128}")
EventFilter = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,128}$")]
DeviceId = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]
RunState = Literal["success", "failed", "skipped", "aborted", "interrupted", "deferred"]


def now_ms() -> int:
    return time.time_ns() // 1_000_000


class WebhookSchedule(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    connection_id: UUID
    revision: Annotated[int, Field(strict=True, ge=0, le=9_007_199_254_740_991)]
    source: Literal["github", "generic"]
    events: Annotated[list[EventFilter], Field(max_length=20)]
    enabled: Annotated[bool, Field(strict=True)]


class SyncBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schedules: Annotated[list[WebhookSchedule], Field(max_length=500)]


class ConnectBody(WebhookSchedule):
    rotate: Annotated[bool, Field(strict=True)]


class ClaimBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    connection_id: UUID
    revision: Annotated[int, Field(strict=True, ge=0, le=9_007_199_254_740_991)]
    run_id: UUID


class FinishBody(ClaimBody):
    model_config = ConfigDict(extra="forbid")
    state: RunState


def _pending(webhook_id: str):
    return (Delivery.webhook_id == webhook_id, Delivery.state == "queued")


def _sync_row(session, hook: Hook, schedule: WebhookSchedule) -> None:
    # Out-of-order syncs or connects must never re-enable an old configuration.
    if schedule.revision < hook.revision:
        return
    if schedule.revision == hook.revision and (schedule.enabled or not hook.enabled):
        return
    session.execute(update(Delivery).where(*_pending(hook.id)).values(state="ignored"))
    hook.revision = schedule.revision
    hook.source = schedule.source
    hook.events = sorted(set(event.lower() for event in schedule.events))
    hook.enabled = schedule.enabled


def _expire(session, hook_id: str, now: int) -> None:
    session.execute(update(Delivery).where(
        *_pending(hook_id), Delivery.received_at <= now - KEEP_PENDING_MS,
    ).values(state="expired"))
    session.execute(delete(Delivery).where(
        Delivery.webhook_id == hook_id, Delivery.received_at <= now - KEEP_HISTORY_MS,
    ))


def _view(session, hook: Hook) -> dict[str, Any]:
    deliveries = session.scalars(select(Delivery).where(Delivery.webhook_id == hook.id).order_by(
        Delivery.received_at.desc(), Delivery.delivery_id.desc(),
    ).limit(30)).all()
    return {
        "path": f"/hooks/solo-automations/{hook.address}",
        "connection_id": hook.connection_id,
        "enabled": hook.enabled,
        "source": hook.source,
        "deliveries": [
            {"id": row.delivery_id, "event": row.event, "received_at": row.received_at,
             "state": row.state, "run_id": row.run_id}
            for row in deliveries
        ],
    }


def _metadata(source: str, raw: bytes, headers: Any) -> tuple[str, str, str] | None:
    try:
        payload = json_codec.loads(raw)
    except (ValueError, RecursionError):
        return None
    if not isinstance(payload, dict):
        return None
    if source == "github":
        event, delivery_id = headers.get("x-github-event"), headers.get("x-github-delivery")
    else:
        # For generic senders the event name and deduplication ID are signed too.
        event, delivery_id = payload.get("event"), payload.get("id")
    action = payload.get("action")
    if (not isinstance(delivery_id, str) or not _DELIVERY_ID.fullmatch(delivery_id)
            or not isinstance(event, str) or not _EVENT.fullmatch(event)
            or (action is not None and (not isinstance(action, str) or not _EVENT.fullmatch(action)))):
        return None
    event = event.lower()
    qualified_event = event if action is None else f"{event}.{action.lower()}"
    return event, qualified_event, hashlib.sha256(delivery_id.encode()).hexdigest()


def mount_solo_webhooks(app, service, wrap, bearer) -> None:
    router = APIRouter()
    prefix = "/me/solo-webhooks/{device_id}"
    store = service.store

    def account(authorization: str | None) -> str:
        user = authenticated_user(service, bearer(authorization))
        if user.get("kind") == "ai":
            raise NotFoundError("个人自动化仅供登录用户本人使用")
        return user["id"]

    def secret(address: str) -> str:
        # Derive a separate stable secret for each address without persisting it
        # in a row. The domain-separated input cannot be a node token.
        signed = service.signer.private_key.sign(b"kwork.solo-webhook.v1\0" + address.encode("ascii"))
        return hashlib.sha256(signed).hexdigest()

    def records(owner: str, device_id: str):
        return select(Hook).where(Hook.owner_id == owner, Hook.device_id == device_id)

    @router.get(prefix + "/schedules/{schedule_id}")
    def status(device_id: DeviceId, schedule_id: UUID, authorization: str | None = Header(default=None)):
        def read():
            with store._session() as session:
                hook = session.scalar(records(account(authorization), device_id).where(Hook.schedule_id == str(schedule_id)))
                return _view(session, hook) if hook else None
        return wrap(read)

    @router.post(prefix + "/connect")
    def connect(device_id: DeviceId, body: ConnectBody, authorization: str | None = Header(default=None)):
        def write():
            owner = account(authorization)
            with store._session() as session:
                # Serialize the account quota even when devices connect simultaneously.
                session.execute(select(User.id).where(User.id == owner).with_for_update()).one()
                hook = session.scalar(records(owner, device_id).where(Hook.schedule_id == str(body.id)).with_for_update())
                if hook is None:
                    count = session.scalar(select(func.count()).select_from(Hook).where(Hook.owner_id == owner))
                    if count >= ADDRESS_LIMIT:
                        raise ConflictError(f"Webhook 接收地址已达上限（{ADDRESS_LIMIT} 个）")
                    hook = Hook(id=str(uuid4()), address=str(uuid4()), owner_id=owner, device_id=device_id,
                                schedule_id=str(body.id), connection_id=str(body.connection_id),
                                revision=-1, source=body.source,
                                events=[], enabled=False, last_dispatch_at=0)
                    session.add(hook)
                elif hook.connection_id != str(body.connection_id):
                    session.execute(delete(Delivery).where(Delivery.webhook_id == hook.id))
                    hook.address = str(uuid4())
                    hook.connection_id = str(body.connection_id)
                    hook.revision = -1
                    hook.last_dispatch_at = 0
                elif body.rotate:
                    hook.address = str(uuid4())
                _sync_row(session, hook, body)
                return {**_view(session, hook), "secret": secret(hook.address)}
        return wrap(write)

    @router.delete(prefix + "/schedules/{schedule_id}")
    def disconnect(device_id: DeviceId, schedule_id: UUID, authorization: str | None = Header(default=None)):
        def write():
            with store._session() as session:
                hook = session.scalar(records(account(authorization), device_id).where(
                    Hook.schedule_id == str(schedule_id),
                ).with_for_update())
                if hook:
                    session.execute(delete(Delivery).where(Delivery.webhook_id == hook.id))
                    session.delete(hook)
            return {"disconnected": True}
        return wrap(write)

    @router.post(prefix + "/poll")
    def poll(device_id: DeviceId, body: SyncBody, authorization: str | None = Header(default=None)):
        def read():
            schedules = {str(item.id): item for item in body.schedules}
            now = now_ms()
            ready, running = [], []
            with store._session() as session:
                for hook in session.scalars(records(account(authorization), device_id).order_by(Hook.id).with_for_update()):
                    schedule = schedules.get(hook.schedule_id)
                    if schedule is None or str(schedule.connection_id) != hook.connection_id:
                        session.execute(delete(Delivery).where(Delivery.webhook_id == hook.id))
                        session.delete(hook)
                        continue
                    _sync_row(session, hook, schedule)
                    _expire(session, hook.id, now)
                    run_id = session.scalar(select(Delivery.run_id).where(
                        Delivery.webhook_id == hook.id, Delivery.state == "running",
                    ).limit(1))
                    if run_id:
                        running.append({"schedule_id": hook.schedule_id, "run_id": run_id,
                                        "connection_id": hook.connection_id, "revision": hook.revision})
                    elif (hook.enabled and schedule.revision == hook.revision
                          and hook.last_dispatch_at <= now - COOLDOWN_MS
                          and session.scalar(select(Delivery.delivery_id).where(
                              *_pending(hook.id), Delivery.received_at <= now - COALESCE_MS,
                          ).limit(1))):
                        ready.append({"schedule_id": hook.schedule_id, "revision": hook.revision,
                                      "connection_id": hook.connection_id})
            return {"ready": ready, "running": running}
        return wrap(read)

    @router.post(prefix + "/schedules/{schedule_id}/claim")
    def claim(device_id: DeviceId, schedule_id: UUID, body: ClaimBody, authorization: str | None = Header(default=None)):
        def write():
            now = now_ms()
            run_id = str(body.run_id)
            with store._session() as session:
                hook = session.scalar(records(account(authorization), device_id).where(
                    Hook.schedule_id == str(schedule_id),
                ).with_for_update())
                if (hook is None or not hook.enabled or hook.revision != body.revision
                        or hook.connection_id != str(body.connection_id)):
                    return {"claimed": False}
                running = session.scalar(select(Delivery.run_id).where(
                    Delivery.webhook_id == hook.id, Delivery.state == "running",
                ).limit(1))
                if running:
                    return {"claimed": running == run_id}
                if hook.last_dispatch_at > now - COOLDOWN_MS:
                    return {"claimed": False}
                _expire(session, hook.id, now)
                batch = list(session.scalars(select(Delivery).where(*_pending(hook.id)).order_by(
                    Delivery.received_at, Delivery.delivery_id,
                ).limit(50)))
                if not batch or batch[0].received_at > now - COALESCE_MS:
                    return {"claimed": False}
                hook.last_dispatch_at = now
                for item in batch:
                    item.state, item.run_id = "running", run_id
                return {"claimed": True}
        return wrap(write)

    @router.post(prefix + "/schedules/{schedule_id}/finish")
    def finish(device_id: DeviceId, schedule_id: UUID, body: FinishBody, authorization: str | None = Header(default=None)):
        def write():
            with store._session() as session:
                hook = session.scalar(records(account(authorization), device_id).where(
                    Hook.schedule_id == str(schedule_id),
                ).with_for_update())
                if hook and hook.connection_id == str(body.connection_id):
                    requeue = body.state == "deferred" and hook.enabled and hook.revision == body.revision
                    state = "queued" if requeue else "ignored" if body.state == "deferred" else body.state
                    result = session.execute(update(Delivery).where(
                        Delivery.webhook_id == hook.id, Delivery.state == "running", Delivery.run_id == str(body.run_id),
                    ).values(state=state, run_id=None if requeue else str(body.run_id)))
                    if requeue and result.rowcount:
                        hook.last_dispatch_at = now_ms() - (COOLDOWN_MS - DEFER_MS)
            return {"ok": True}
        return wrap(write)

    def receive(address: str, raw: bytes, headers: Any) -> tuple[int, dict[str, Any]]:
        signature = headers.get("x-hub-signature-256", "")
        if not re.fullmatch(r"sha256=[0-9a-f]{64}", signature):
            return 401, {"error": "invalid signature"}
        expected = "sha256=" + hmac.digest(secret(address).encode(), raw, "sha256").hex()
        if not hmac.compare_digest(expected, signature):
            return 401, {"error": "invalid signature"}
        now = now_ms()
        with store._session() as session:
            hook = session.scalar(select(Hook).where(Hook.address == address).with_for_update())
            if hook is None or not session.scalar(select(User.active).where(User.id == hook.owner_id)):
                return 404, {"error": "webhook not found"}
            metadata = _metadata(hook.source, raw, headers)
            if not metadata:
                return 400, {"error": "invalid event or delivery ID"}
            event, qualified_event, delivery_id = metadata
            if hook.source == "github" and event == "ping":
                return 200, {"status": "ping"}
            existing = session.get(Delivery, (hook.id, delivery_id))
            if existing:
                return 202, {"status": "duplicate"}
            _expire(session, hook.id, now)
            recent = session.scalar(select(func.count()).select_from(Delivery).where(
                Delivery.webhook_id == hook.id, Delivery.received_at > now - 60_000,
            ))
            if recent >= 60:
                return 429, {"error": "rate limit exceeded"}
            matches = not hook.events or event in hook.events or qualified_event in hook.events
            state = "queued" if hook.enabled and matches else "ignored"
            if state == "queued":
                pending = session.scalar(select(func.count()).select_from(Delivery).where(*_pending(hook.id)))
                if pending >= MAX_PENDING:
                    return 429, {"error": "delivery queue is full"}
            session.add(Delivery(webhook_id=hook.id, delivery_id=delivery_id, event=qualified_event,
                                 received_at=now, state=state, run_id=None))
        return 202, {"status": state}

    @router.post("/hooks/solo-automations/{address}")
    async def ingress(address: UUID, request: Request):
        if not re.fullmatch(r"sha256=[0-9a-f]{64}", request.headers.get("x-hub-signature-256", "")):
            return JSONResponse(status_code=401, content={"error": "invalid signature"})
        declared = request.headers.get("content-length") or ""
        if declared.isascii() and declared.isdigit() and (len(declared) > 10 or int(declared) > MAX_BODY):
            return JSONResponse(status_code=413, content={"error": "payload too large"})
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw) + len(chunk) > MAX_BODY:
                return JSONResponse(status_code=413, content={"error": "payload too large"})
            raw += chunk
        status_code, body = await asyncio.to_thread(receive, str(address), bytes(raw), request.headers)
        return JSONResponse(status_code=status_code, content=body,
                            headers={"Retry-After": "60"} if status_code == 429 else None)

    app.include_router(router)
