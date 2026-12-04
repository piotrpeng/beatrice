"""compliance_hits 表：引擎侧安全策略拒答的记录与概览。

概览走「汇总（day < 保留窗口前沿）∪ raw（day >= 保留窗口前沿）」互斥合并（A4a）：
封闭日的明细行在归档进 ``compliance_daily`` 后清理，累计口径（total_hits /
last_hit_at）由汇总 + 未封闭 raw 共同给出，不丢历史。**不按高水位切**：高水位是
compactor 的节点级续跑指针，账号迁移把汇总搬到目标节点后它可能不匹配，按它截断会
让导入行读不到。
"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import text

from awb_common.engine import VALID_ENGINES
from awb_common.store.models import ComplianceHitRow
from awb_common.store.types import _as_int, _days_ago_iso, _now
from awb_common.store.usage_compaction import compliance_high_water_day

#: 高水位未建立时的哨兵：任何 ``YYYY-MM-DD`` 都大于它。
_HW_NONE = "0000"

#: 汇总侧的读上界：读满（汇总表里只会有封闭日，开放日的明细仍在 ``compliance_hits``）。
#: 用 ``"9999"`` 而不是高水位，是为了让迁移导入的封闭日汇总在目标节点上照样可见。
_SUMMARY_UNTIL = "9999"


def _overview_rows(
    s: Any,
    *,
    raw_since: str,
    hw: str,
    summary_from: str | None,
    summary_until: str | None,
    recent_day: str,
) -> list[dict[str, Any]]:
    """合并两侧的按人聚合。

    raw 侧只扫开放日（day >= 高水位）；封闭日的计数与最后命中时间从
    ``compliance_daily`` 取。``recent_hits`` 在两侧分别按各自窗口过滤后相加，
    ``last_hit_at`` 取两侧最大值。与旧全表扫实现逐字段一致：只有窗口内有过
    命中（``recent_hits > 0``）的账号出现在结果里。

    账号名在 Python 侧解析（``CONCAT`` 是 MySQL 方言，会挡住 SQLite 内存库的
    测试）；日期截断用 ``SUBSTR``（MySQL / SQLite 两边都原生支持）。
    """
    names = {
        str(r["id"]): str(r["name"] or "")
        for r in s.execute(text("SELECT id, name FROM operators")).mappings().all()
    }

    def _blank(op_id: str) -> dict[str, Any]:
        return {
            "operator_id": op_id,
            "operator": names.get(op_id) or f"op#{op_id}",
            "total_hits": 0,
            "recent_hits": 0,
            "last_hit_at": "",
        }

    rows: dict[str, dict[str, Any]] = {}
    for r in s.execute(
        text(
            "SELECT operator_id, COUNT(*) AS total_hits, "
            "SUM(CASE WHEN created_at >= :since THEN 1 ELSE 0 END) AS recent_hits, "
            "MAX(created_at) AS last_hit_at "
            "FROM compliance_hits WHERE SUBSTR(created_at, 1, 10) >= :hw "
            "GROUP BY operator_id"
        ),
        {"since": raw_since, "hw": hw},
    ).mappings():
        op_id = str(r["operator_id"] or "")
        row = rows.setdefault(op_id, _blank(op_id))
        row["total_hits"] += _as_int(r["total_hits"])
        row["recent_hits"] += _as_int(r["recent_hits"])
        row["last_hit_at"] = max(row["last_hit_at"], str(r["last_hit_at"] or ""))
    if summary_from and summary_until:
        for r in s.execute(
            text(
                "SELECT operator_id, SUM(hits) AS total_hits, "
                "SUM(CASE WHEN day >= :recent_day THEN hits ELSE 0 END) AS recent_hits, "
                "MAX(last_hit_at) AS last_hit_at "
                "FROM compliance_daily WHERE day >= :day_from AND day < :day_until "
                "GROUP BY operator_id"
            ),
            {
                "recent_day": recent_day,
                "day_from": summary_from,
                "day_until": summary_until,
            },
        ).mappings():
            op_id = str(r["operator_id"] or "")
            row = rows.setdefault(op_id, _blank(op_id))
            row["total_hits"] += _as_int(r["total_hits"])
            row["recent_hits"] += _as_int(r["recent_hits"])
            row["last_hit_at"] = max(row["last_hit_at"], str(r["last_hit_at"] or ""))
    return [row for row in rows.values() if row["recent_hits"] > 0]


def _recent_hits(
    s: Any,
    *,
    since: str,
    limit: int,
) -> list[dict[str, Any]]:
    """窗口内的命中明细。封闭日只余按 (日,人,引擎,类别) 的计数，明细列已不可恢复——
    这正是 30 天保留的含义：``recent_hits`` 展示窗口内能给出明细的部分从 raw 取，
    封闭日并入的只有计数（进入 per_operator 的 recent_hits），不伪造明细行。"""
    names = {
        str(r["id"]): str(r["name"] or "")
        for r in s.execute(text("SELECT id, name FROM operators")).mappings().all()
    }
    rows = [
        {
            "id": str(r["id"] or ""),
            "operator_id": str(r["operator_id"] or ""),
            "operator": names.get(str(r["operator_id"] or "")) or f"op#{r['operator_id']}",
            "session_id": str(r["native_session_id"] or r["session_id"] or ""),
            "engine": str(r["engine"] or ""),
            "category": str(r["category"] or ""),
            "explanation": str(r["explanation"] or ""),
            "model": str(r["model"] or ""),
            "created_at": str(r["created_at"] or ""),
        }
        for r in s.execute(
            text(
                "SELECT c.id, c.operator_id, "
                "c.session_id, c.engine, c.category, c.explanation, c.model, "
                "c.created_at, "
                # 管理端显示引擎原始会话 ID：Claude 命中记的是桌面会话 ID（= 会话行 title），
                # 换成会话行上的 resume_id；Codex 记的 threadId 本来就是原始 ID，查不到照原样。
                "(SELECT x.resume_id FROM sessions x WHERE x.operator_id = c.operator_id "
                "AND x.engine = c.engine AND x.title = c.session_id AND x.resume_id IS NOT NULL "
                "ORDER BY x.updated_at DESC LIMIT 1) AS native_session_id "
                "FROM compliance_hits c "
                "WHERE c.created_at >= :since ORDER BY c.created_at DESC LIMIT :limit"
            ),
            {"since": since, "limit": limit},
        )
        .mappings()
        .all()
    ]
    return rows


class ComplianceMixin:
    def record_compliance_hit(
        self,
        *,
        operator_id: str,
        session_id: str,
        engine: str,
        category: str,
        explanation: str | None = None,
        model: str | None = None,
    ) -> str:
        """记一条拒答。``engine`` 必填且必须是已知引擎。

        ``category`` 的取值空间跟引擎走，两边不通用，所以没有引擎就读不懂这一行。
        codex 那侧协议不带模型名，``model`` 会是空 —— 那是协议事实，不是漏采。
        """
        if engine not in VALID_ENGINES:
            raise ValueError(f"unknown engine: {engine!r}; expected one of {VALID_ENGINES}")
        hit_id = uuid.uuid4().hex
        with self._session() as s:
            s.add(
                ComplianceHitRow(
                    id=hit_id,
                    operator_id=operator_id,
                    session_id=session_id[:64],
                    engine=engine,
                    category=category[:64],
                    explanation=(explanation or "")[:2000] or None,
                    model=(model or "")[:128] or None,
                    created_at=_now(),
                )
            )
        return hit_id

    def compliance_overview(self, *, days: int = 7, limit: int = 200) -> dict[str, Any]:
        """按人聚合的命中概览 + 每人最近若干条明细。

        ``days<=0`` 表示不限时间窗（页面上的「全部」）。窗口只影响
        ``recent_hits`` 这一列，``total_hits`` 始终是累计值。

        「全部」口径同样走汇总 + raw 合并，不再全表扫 hits 明细（A4a）：全窗口
        的 per_operator 计数由封闭日的 ``compliance_daily`` 加开放日 raw 给出。
        """
        days = max(0, min(int(days), 3650))
        limit = max(1, min(int(limit), 1000))
        since = _days_ago_iso(days) if days else "0000"
        high_water = compliance_high_water_day(self)
        with self._session() as s:
            # total_hits 是**累计口径**（与窗口无关）：汇总侧读满窗口（``0000`` 起），
            # recent_hits 的窗口过滤在 SQL 里按 day >= recent_day 做。这同时覆盖
            # days<=0 的「全部」口径，不再全表扫明细（A4a）。
            #
            # 汇总侧**不以高水位为门**：高水位是 compactor 的续跑指针，不是账号的读
            # 边界。账号迁移把封闭日汇总搬到目标节点，若目标节点还没推进过（新节点），
            # 按高水位截断会让这些导入行永远读不到。互斥由 compactor 保证——它在单事务
            # 里「写汇总 + 删当日明细」，同一个日不会既有汇总又有明细。
            summary_from: str | None = "0000"
            summary_until: str | None = _SUMMARY_UNTIL
            per_operator = sorted(
                _overview_rows(
                    s,
                    raw_since=since,
                    hw=high_water or "0000",
                    summary_from=summary_from,
                    summary_until=summary_until,
                    recent_day=since[:10] if days else "0000",
                ),
                key=lambda r: (r["recent_hits"], r["last_hit_at"]),
                reverse=True,
            )
            hits = _recent_hits(s, since=since, limit=limit)
        return {"days": days, "per_operator": per_operator, "hits": hits}
