"""个人历史跨节点读取；记账仍留在发生节点，不复制历史。"""
from __future__ import annotations

import logging
from datetime import date
from time import monotonic
from typing import Any, Callable

from awb_common.node_tokens import NodeTokenError
from awb_cp.control_store import AuthenticationError, SessionRevokedError, UserDisabledError
from awb_cp.service import ControlPlaneError, call_nodes

log = logging.getLogger("awb.cp.personal-usage")
TOKEN_FIELDS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "total_tokens")


def authenticated_user(service: Any, token: str) -> dict[str, Any]:
    try:
        claims = service.signer.verifier.verify_user_token(token)
    except NodeTokenError as error:
        raise AuthenticationError(str(error)) from error
    user = service.store.get_user(str(claims["sub"]))
    if user is None or not user["active"]:
        raise UserDisabledError("session user is inactive")
    if int(user["session_epoch"]) != int(claims["session_epoch"]):
        raise SessionRevokedError("session was revoked")
    return user


def _fetch(node_ids: list[str], fetch: Callable, *args: Any, lists: tuple[str, ...]) -> tuple[dict, dict]:
    def read(nid: str) -> Any:
        started = monotonic()
        try:
            return fetch(nid, *args)
        finally:
            elapsed = monotonic() - started
            if elapsed >= 1:
                log.info("slow personal usage node=%s fields=%s elapsed_ms=%.0f",
                         nid, ",".join(lists), elapsed * 1000)

    data, errors = {}, {}
    for nid, (result, error) in zip(node_ids, call_nodes(node_ids, read)):
        if error is not None or not isinstance(result, dict) or any(
            not isinstance(result.get(key), list) for key in lists
        ):
            log.warning("personal usage unavailable node=%s fields=%s", nid, ",".join(lists))
            errors[nid] = {"node_id": nid, "code": "history_unavailable"}
        else:
            data[nid] = result
    return data, errors


def _require_data(data: dict) -> None:
    if not data:
        raise ControlPlaneError("个人用量历史暂不可用，请稍后重试")


def usage_history(service: Any, user: dict[str, Any], days: int, fetch: Callable) -> dict[str, Any]:
    # 停用节点也可能保留账号移走前的历史。
    nodes = [node["id"] for node in service.store.list_nodes()]
    data, errors = _fetch(nodes, fetch, user["id"], days, lists=("daily_by_engine_model",))
    _require_data(data)
    models: dict[tuple, dict] = {}
    for payload in data.values():
        for row in payload["daily_by_engine_model"]:
            key = (row["day"], row["engine"], row["model"])
            acc = models.setdefault(key, {"day": key[0], "engine": key[1], "model": key[2],
                                          **{field: 0 for field in TOKEN_FIELDS}})
            for field in TOKEN_FIELDS:
                acc[field] += int(row.get(field) or 0)
    return {"days": days, "daily_by_engine_model": [models[k] for k in sorted(models)],
            "errors": list(errors.values())}


def _task_totals(service: Any, user_id: str, start: date, end: date, fetch: Callable) -> tuple[dict, dict, dict]:
    nodes = [node["id"] for node in service.store.list_nodes()]
    data, errors = _fetch(nodes, fetch, user_id, start.isoformat(), end.isoformat(), lists=("totals",))
    _require_data(data)
    totals: dict[str, int] = {}
    for payload in data.values():
        for sid, count in payload["totals"]:
            totals[sid] = totals.get(sid, 0) + int(count)
    return totals, data, errors


def usage_task_totals(service: Any, user: dict[str, Any], session_ids: list[str], start: date, end: date,
                      fetch_totals: Callable) -> dict[str, Any]:
    totals, _, errors = _task_totals(service, user["id"], start, end, fetch_totals)
    return {"totals": {sid: totals.get(sid, 0) for sid in session_ids}, "errors": list(errors.values())}


def usage_task_ranking(service: Any, user: dict[str, Any], start: date, end: date,
                       fetch_totals: Callable, fetch_metadata: Callable) -> dict[str, Any]:
    user_id = user["id"]
    totals, data, errors = _task_totals(service, user_id, start, end, fetch_totals)

    # A session may rank below eighth on every node and still win after merging.
    ids = sorted((sid for sid, total in totals.items() if total > 0),
                 key=lambda sid: (-totals[sid], sid))[:8]
    if not ids:
        return {"tasks": [], "coverage_start": None, "errors": list(errors.values())}

    metadata, metadata_errors = _fetch(list(data), fetch_metadata, user_id, ids, lists=("tasks", "sessions"))
    errors.update(metadata_errors)
    tasks: dict[str, dict] = {}
    for payload in metadata.values():
        for row in payload["tasks"]:
            sid = row["session_id"]
            previous = tasks.get(sid)
            if previous is None or row["last_active_at"] > previous["last_active_at"]:
                tasks[sid] = dict(row)

    assignment = service.store.get_user_assignment(user_id)
    current = metadata.get(assignment["node_id"]) if assignment else None
    if current:
        for row in current["sessions"]:
            sid = row["session_id"]
            task = tasks.setdefault(sid, {"session_id": sid})
            for field in ("title", "resume_id"):
                task[field] = row.get(field) or task.get(field)

    first_day = min((p["first_day"] for p in data.values() if p.get("first_day")), default=None)
    return {
        "tasks": [{"session_id": sid, **tasks.get(sid, {}), "total_tokens": totals[sid]} for sid in ids],
        "coverage_start": first_day if first_day and start.isoformat() < first_day else None,
        "errors": list(errors.values()),
    }
