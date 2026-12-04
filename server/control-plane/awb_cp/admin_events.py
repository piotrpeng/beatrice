"""管理端失效通知，数据仍由原有鉴权查询读取。"""
from __future__ import annotations

import asyncio
import threading
import time
from collections import defaultdict
from collections.abc import Callable
from typing import Any

from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import event, inspect

from awb_common import json_codec
from awb_cp.team.core import EventHub

Change = tuple[str, str | None]
_ROOM = "admin"
_PENDING = "admin_changes"

# 账号归属和团队统计同时出现在多个区块。通知只包含区块名和可选对象 ID。
_TABLE_TOPICS: dict[str, tuple[str, ...]] = {
    "users": ("operators",),
    "user_node_assignments": ("operators", "nodes"),
    "node_registrations": ("nodes",),
    "model_groups": ("model-groups",),
    "model_group_models": ("model-groups",),
    "model_overrides": ("settings",),
    "team_spaces": ("team-spaces",),
    "team_members": ("team-spaces", "operators"),
    "team_employees": ("team-spaces", "operators"),
    "team_runs": ("team-spaces",),
}


def track(session: Any, topic: str, object_id: str | None = None) -> None:
    # 同一事务里合并同类变更。保存点回滚时去掉对应的变更。
    chain = []
    txn = session.get_nested_transaction() or session.get_transaction()
    while txn is not None:
        chain.append(txn)
        txn = txn.parent
    session.info.setdefault(_PENDING, []).append(((topic, object_id), tuple(chain)))


def _flush_changes(session: Any, *_: Any) -> None:
    for row in session.new.union(session.deleted).union(session.dirty):
        state = inspect(row)
        table = state.mapper.local_table.name
        topics = _TABLE_TOPICS.get(table, ())
        if row in session.dirty:
            if not session.is_modified(row, include_collections=False):
                continue
            if table == "team_runs" and not any(
                state.attrs[key].history.has_changes()
                for key in ("status", "completed_at", "failure_reason", "space_id")
            ):
                continue
        for topic in topics:
            track(session, topic)
        if table == "nodes":
            track(session, "nodes", row.id)
        elif table == "operator_migrations":
            track(session, "migration", row.user_id)
        elif table == "space_cleanup_orders":
            track(session, "space-orders", row.id)


def _bulk_changes(state: Any) -> None:
    if not (state.is_insert or state.is_update or state.is_delete):
        return
    table = getattr(getattr(state.statement, "table", None), "name", None)
    for topic in _TABLE_TOPICS.get(table, ()):
        track(state.session, topic)


def _discard_changes(session: Any, transaction: Any) -> None:
    pending = session.info.get(_PENDING)
    if pending:
        session.info[_PENDING] = [(change, chain) for change, chain in pending if transaction not in chain]


class AdminEvents:
    def __init__(self) -> None:
        self.hub = EventHub()
        self._condition = threading.Condition()
        self._versions: dict[str, int] = defaultdict(int)
        self._revisions: dict[Change, str] = {}
        self._expiries: dict[Change, float] = {}

    def bind(self, session_factory: Any) -> None:
        event.listen(session_factory, "before_flush", _flush_changes)
        event.listen(session_factory, "do_orm_execute", _bulk_changes)
        event.listen(session_factory, "after_soft_rollback", _discard_changes)
        event.listen(session_factory, "after_commit", self._committed)

    def _committed(self, session: Any) -> None:
        if session.get_nested_transaction() is not None:
            return
        changes = tuple(dict.fromkeys(change for change, _ in session.info.pop(_PENDING, ())))
        if changes:
            self.publish(*changes)

    def publish(self, *changes: Change) -> None:
        with self._condition:
            for topic, _ in changes:
                self._versions[topic] += 1
            self._condition.notify_all()
        self.hub.deliver([
            {"type": "changed", "user_id": _ROOM, "topic": topic, "id": object_id}
            for topic, object_id in changes
        ])

    def publish_revision(self, topic: str, object_id: str, revision: str) -> None:
        key = (topic, object_id)
        with self._condition:
            if self._revisions.get(key) == revision:
                return
            self._revisions[key] = revision
        self.publish(key)

    def version(self, topic: str) -> int:
        with self._condition:
            return self._versions[topic]

    def wait(self, topic: str, version: int, timeout: float) -> None:
        with self._condition:
            self._condition.wait_for(lambda: self._versions[topic] != version, timeout)

    def expire(self, topic: str, object_id: str, delay: float) -> bool:
        """续期已有截止时间，只在首次登记时创建计时器。"""
        key = (topic, object_id)
        with self._condition:
            first = key not in self._expiries
            self._expiries[key] = time.monotonic() + delay
        if first:
            self._arm_expiry(key, delay)
        return first

    def _arm_expiry(self, key: Change, delay: float) -> None:
        timer = threading.Timer(delay, self._fire_expiry, args=(key,))
        timer.daemon = True
        timer.start()

    def _fire_expiry(self, key: Change) -> None:
        with self._condition:
            delay = self._expiries[key] - time.monotonic()
            if delay <= 0:
                del self._expiries[key]
        if delay > 0:
            self._arm_expiry(key, delay)
        else:
            self.publish(key)

    def response(self, request: Request, authorize: Callable[[str | None], None], token: str | None) -> StreamingResponse:
        authorize(token)

        async def stream() -> Any:
            sub = self.hub.subscribe(_ROOM, asyncio.get_running_loop())
            try:
                yield b'data: {"type":"ready"}\n\n'
                while not sub.dropped:
                    if await request.is_disconnected():
                        return
                    try:
                        authorize(token)
                    except HTTPException:
                        return
                    try:
                        frame = await asyncio.wait_for(sub.queue.get(), timeout=15)
                    except TimeoutError:
                        yield b": ping\n\n"
                    else:
                        data = {key: frame[key] for key in ("type", "topic", "id")}
                        yield b"data: " + json_codec.dump_bytes(data) + b"\n\n"
            finally:
                self.hub.unsubscribe(sub)

        return StreamingResponse(
            stream(), media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
