"""节点自己记账：引擎会话绑定 + 按 10 分钟累加入账。

执行节点在引擎执行入口确认会话归属，直接读取引擎调用记录入账。
调用记录键与用量累加在同一个事务里提交，去重键持续保留以支持长时间故障后的重放。
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Iterable

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError

from awb_common.engine.engine_auth import get_mode
from awb_common.resume_id import normalize_claude_resume_id, normalize_codex_resume_id
from awb_common.store.models import SessionRow, TurnRow, UsageBindingRow, UsageMeterAppliedRow, UsageTurnBindingRow
from awb_common.store.types import Operator, _days_ago_iso, _now
from awb_common.store.usage import USER_TURN_SOURCE, normalize_model_id, usage_note

#: 合并入账的时间粒度。按小时统计、5 小时额度窗口的边界误差都在这个范围内。
BUCKET_MINUTES = 10
#: 一笔用量的四个分项
TOKEN_FIELDS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens")
#: 一条 ``IN (...)`` 最多带这么多个值。
_IN_CHUNK = 500


def _normalize_engine_session_id(engine: str, value: Any) -> str | None:
    if engine == "codex":
        return normalize_codex_resume_id(value)
    return normalize_claude_resume_id(value)


def _digest(*parts: str) -> str:
    return hashlib.sha1("\0".join(parts).encode()).hexdigest()


def bucket_start(created_at: str) -> str:
    """时间串所在 10 分钟段的起点，同口径（上海时区、到秒）。"""
    dt = datetime.fromisoformat(created_at)
    dt = dt.replace(minute=dt.minute - dt.minute % BUCKET_MINUTES, second=0, microsecond=0)
    return dt.isoformat(timespec="seconds")


@dataclass
class MeteredCall:
    """一笔已经找到归属会话、等着入账的调用用量。"""

    key: str
    session_id: str
    engine: str
    engine_session_id: str
    thread: str
    created_at: str
    model: str | None
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    total_cost_usd: float | None = None
    turn_group: str | None = None


def _chunks(items: list[str]) -> Iterable[list[str]]:
    for i in range(0, len(items), _IN_CHUNK):
        yield items[i : i + _IN_CHUNK]


class UsageMeteringMixin:
    def prepare_usage_session(self, operator: Operator, session_id: str, engine: str) -> None:
        """执行入口以认证账号确认会话，并校正实际执行引擎。"""
        session = self.get_session(operator, session_id)
        if not session:
            raise ValueError("execution session not found for operator")
        if session.get("engine") != engine:
            self.set_session_engine(operator, session_id, engine)

    def bind_usage_session(
        self, operator: Operator, session_id: str, engine_session_id: Any, *, engine: str | None = None
    ) -> dict[str, Any]:
        """把引擎会话号绑到 operator 名下的会话行；可显式指定产生记录的引擎。

        同一个引擎会话号改绑到另一条会话时以最后一次为准（桌面重建了 Server 会话）。
        """
        sess = self.get_session(operator, session_id)
        if not sess:
            raise ValueError(f"usage session: session {session_id!r} not found for operator {operator.name!r}")
        engine = engine or str(sess.get("engine") or "").strip()
        if not engine:
            raise ValueError(f"usage session: session {session_id!r} has no engine")
        esid = _normalize_engine_session_id(engine, engine_session_id)
        if not esid:
            raise ValueError(f"usage session: engine_session_id {engine_session_id!r} is not a real {engine} session id")
        key = {"operator_id": operator.id, "engine": engine, "engine_session_id": esid}
        try:
            with self._session() as s:
                row = s.get(UsageBindingRow, key)
                if row is None:
                    s.add(UsageBindingRow(**key, session_id=session_id, created_at=_now()))
                elif row.session_id != session_id:
                    row.session_id = session_id
        except IntegrityError:
            # 并发的另一次 bind 抢先插了同一行：再按「最后一次为准」改一遍。
            with self._session() as s:
                row = s.get(UsageBindingRow, key)
                if row is not None:
                    row.session_id = session_id
        return {"metered": True, "session_id": session_id, "engine": engine, "engine_session_id": esid}

    def metered_session_ids(
        self, operator_id: str, pairs: Iterable[tuple[str, str]]
    ) -> dict[tuple[str, str], str]:
        """一批 ``(引擎, 引擎会话号)`` 的绑定，按会话号一次 ``IN`` 查完。"""
        wanted = set(pairs)
        if not wanted:
            return {}
        out: dict[tuple[str, str], str] = {}
        with self._session() as s:
            for chunk in _chunks(sorted({esid for _, esid in wanted})):
                rows = s.execute(
                    select(UsageBindingRow.engine, UsageBindingRow.engine_session_id, UsageBindingRow.session_id).where(
                        UsageBindingRow.operator_id == operator_id,
                        UsageBindingRow.engine_session_id.in_(chunk),
                    )
                ).all()
                for engine, esid, sid in rows:
                    if (engine, esid) in wanted:
                        out[(engine, esid)] = sid
        return out

    def bind_usage_turn(self, operator: Operator, session_id: str, turn_id: str, *, engine: str) -> None:
        """登记一个引擎 turn 由哪条会话发起。turn 号全局唯一，一个 turn 只属于一次运行，重复登记不改归属。"""
        if not isinstance(turn_id, str) or not turn_id:
            raise ValueError("usage turn: turn_id required")
        if not self.get_session(operator, session_id):
            raise ValueError(f"usage turn: session {session_id!r} not found for operator {operator.name!r}")
        key = {"operator_id": operator.id, "engine": engine, "turn_id": turn_id}
        try:
            with self._session() as s:
                if s.get(UsageTurnBindingRow, key) is None:
                    s.add(UsageTurnBindingRow(**key, session_id=session_id, created_at=_now()))
        except IntegrityError:
            pass  # 并发的另一次登记抢先插了同一行，归属相同

    def turn_session_ids(self, operator_id: str, pairs: Iterable[tuple[str, str]]) -> dict[tuple[str, str], str]:
        """一批 ``(引擎, turn 号)`` 各自由哪条会话发起，按 turn 号一次 ``IN`` 查完。"""
        wanted = set(pairs)
        out: dict[tuple[str, str], str] = {}
        if not wanted:
            return out
        with self._session() as s:
            for chunk in _chunks(sorted({tid for _, tid in wanted})):
                rows = s.execute(
                    select(UsageTurnBindingRow.engine, UsageTurnBindingRow.turn_id, UsageTurnBindingRow.session_id).where(
                        UsageTurnBindingRow.operator_id == operator_id,
                        UsageTurnBindingRow.turn_id.in_(chunk),
                    )
                ).all()
                for engine, tid, sid in rows:
                    if (engine, tid) in wanted:
                        out[(engine, tid)] = sid
        return out

    def existing_session_ids(self, operator_id: str, session_ids: Iterable[str]) -> set[str]:
        """这批会话里还在、且属于这个账号的。"""
        wanted = sorted(set(session_ids))
        found: set[str] = set()
        with self._session() as s:
            for chunk in _chunks(wanted):
                found.update(s.scalars(select(SessionRow.id).where(
                    SessionRow.operator_id == operator_id, SessionRow.id.in_(chunk))).all())
        return found

    def prune_usage_turn_bindings(self, older_than_days: int) -> int:
        """删掉早于这么多天的 turn 登记：待入账记录最多留一天，再早的登记不会再被查到。"""
        with self._session() as s:
            return int(s.execute(delete(UsageTurnBindingRow).where(
                UsageTurnBindingRow.created_at < _days_ago_iso(older_than_days))).rowcount or 0)

    def ingest_metered_calls(
        self, operator: Operator, calls: list[MeteredCall]
    ) -> tuple[int, dict[str, dict[str, int]]]:
        """把一批调用累加进 turns，入过账的跳过。

        返回 ``(新入账的记录数, {会话 id: {TOKEN_FIELDS 各分项新记的 token 数}})``；合计给额度增量用（记账号自己的
        额度），数字员工运行的那几个会话另外转给控制面，记进那次运行的用量、算到叫它干活的人头上。
        """
        keyed = {_digest(operator.id, c.engine, c.key): c for c in calls}
        if not keyed:
            return 0, {}
        with self._session() as s:
            seen: set[str] = set()
            for chunk in _chunks(list(keyed)):
                seen.update(
                    s.scalars(
                        select(UsageMeterAppliedRow.record_key).where(UsageMeterAppliedRow.record_key.in_(chunk))
                    ).all()
                )
        fresh = {k: c for k, c in keyed.items() if k not in seen}
        if not fresh:
            return 0, {}

        buckets: dict[str, dict[str, Any]] = {}
        for c in fresh.values():
            model = normalize_model_id(c.model) if (c.model or "").strip() else None
            start = bucket_start(c.created_at)
            tid = "turn_m_" + _digest(
                operator.id, c.session_id, c.engine, c.engine_session_id, c.thread, c.turn_group or "", model or "", start
            )[:24]
            b = buckets.setdefault(
                tid,
                {
                    "session_id": c.session_id,
                    "engine": c.engine,
                    "model": model,
                    "turn_group": c.turn_group,
                    "created_at": start,
                    "finished_at": c.created_at,
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "cache_read_tokens": 0,
                    "cache_creation_tokens": 0,
                    "total_cost_usd": None,
                },
            )
            b["finished_at"] = max(b["finished_at"], c.created_at)
            for f in TOKEN_FIELDS:
                b[f] += int(getattr(c, f) or 0)
            if c.total_cost_usd:
                b["total_cost_usd"] = (b["total_cost_usd"] or 0.0) + float(c.total_cost_usd)

        auth_modes = {engine: get_mode(engine, store=self) for engine in {b["engine"] for b in buckets.values()}}
        added: dict[str, dict[str, int]] = {}
        now = _now()
        with self._session() as s:
            s.add_all(UsageMeterAppliedRow(record_key=k, created_at=now) for k in fresh)
            for tid, b in buckets.items():
                acc = added.setdefault(b["session_id"], dict.fromkeys(TOKEN_FIELDS, 0))
                for f in TOKEN_FIELDS:
                    acc[f] += b[f]
                row = s.get(TurnRow, tid)
                if row is None:
                    s.add(
                        TurnRow(
                            id=tid,
                            session_id=b["session_id"],
                            operator_id=operator.id,
                            status="done",
                            note=usage_note(USER_TURN_SOURCE, None, None, b["engine"]),
                            created_at=b["created_at"],
                            finished_at=b["finished_at"],
                            input_tokens=b["input_tokens"],
                            output_tokens=b["output_tokens"],
                            cache_read_tokens=b["cache_read_tokens"],
                            cache_creation_tokens=b["cache_creation_tokens"],
                            total_cost_usd=b["total_cost_usd"],
                            model=b["model"],
                            turn_group=b["turn_group"],
                            engine=b["engine"],
                            auth_mode=auth_modes[b["engine"]],
                        )
                    )
                    continue
                row.input_tokens = int(row.input_tokens or 0) + b["input_tokens"]
                row.output_tokens = int(row.output_tokens or 0) + b["output_tokens"]
                row.cache_read_tokens = int(row.cache_read_tokens or 0) + b["cache_read_tokens"]
                row.cache_creation_tokens = int(row.cache_creation_tokens or 0) + b["cache_creation_tokens"]
                if b["total_cost_usd"] is not None:
                    row.total_cost_usd = float(row.total_cost_usd or 0.0) + b["total_cost_usd"]
                row.finished_at = max(str(row.finished_at or ""), b["finished_at"])
        return len(fresh), added
