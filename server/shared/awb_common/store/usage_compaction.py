"""用量与合规明细的生命周期：封闭日汇总 + 高水位推进（A1 / A4a）。

明细表（``turns`` / ``compliance_hits``）只保留最近 :data:`USAGE_RETENTION_DAYS`
天的行；更早的「封闭日」（上海日期早于保留窗口起点）在归档前先聚合进四张日汇总表
（``usage_daily`` / ``usage_turn_group_days`` / ``usage_session_days`` /
``compliance_daily``），成功后删除当日明细。汇总与 raw 因此对同一日期段**互斥**：
高水位之前只有汇总、之后只有 raw，报表两侧合并后累计口径不变。

推进由调用方驱动（节点心跳 / 启动路径调 :meth:`UsageCompactionMixin.maybe_compact_usage`），
每次调用最多推进 :data:`COMPACTION_BATCH_DAYS` 个封闭日，避免一次事务锁住整张表；
高水位只前进不后退，整批在单个事务里完成，可随时安全重跑（幂等）。
"""

from __future__ import annotations

import re
import threading
from datetime import date, datetime, timedelta
from typing import Any

from sqlalchemy import insert, text

from awb_common import json_codec
from awb_common.db import upsert
from awb_common.store.models import (
    ComplianceDailyRow,
    ComplianceHitRow,
    PlatformSettingRow,
    TurnRow,
    UsageDailyRow,
    UsageSessionDayRow,
    UsageTurnGroupDayRow,
)
from awb_common.store.types import _TZ, _now, new_id

#: 明细保留窗口（天）：比这更早的封闭日才会被汇总并清理。
USAGE_RETENTION_DAYS = 30

#: 单次 compactor 调用最多推进的封闭日数（防一次事务锁全表，多次调用逐步推进）。
COMPACTION_BATCH_DAYS = 7

#: 高水位 platform_settings 键。值是 ``YYYY-MM-DD``：该日**之前**的所有封闭日
#: 都已完成汇总。usage（turns）与 compliance（hits）各自独立推进。
USAGE_HIGH_WATER_KEY = "usage.compaction.high_water_day"
COMPLIANCE_HIGH_WATER_KEY = "compliance.compaction.high_water_day"

_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

#: 节点是单进程多线程（FastAPI 线程池），compactor 与账号导入/清理会同时改写
#: turns、compliance_hits 和四张汇总表。它们必须共用同一把锁，否则 compactor 在
#: 「读明细 → 写汇总 → 删明细」之间插入一次 replace，会把刚导入的数据删掉。
#: 用 RLock 是因为 clear workspaces 会复用 clear sessions。当前生产入口固定单 uvicorn
#: 进程；若部署改成共享同一 Node 库的多进程，必须换成数据库 advisory lock。
LEDGER_MAINTENANCE_LOCK = threading.RLock()


def _shanghai_today() -> date:
    return datetime.now(_TZ).date()


def _validated_day(raw: Any, key: str) -> str | None:
    """高水位必须是 ``YYYY-MM-DD``；坏值直接炸——静默当 None 会把已汇总的日
    重新当 raw 读，和汇总表双算，这种错不能靠「当没配过」糊过去。

    值经 JSON 编码后落库（与 platform_settings 的 JSON 值约定一致），
    可能读到带引号的 JSON 字符串，剥一层再校验。
    """
    if raw is None:
        return None
    value = str(raw).strip()
    if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
        try:
            value = str(json_codec.loads(value)).strip()
        except ValueError:
            pass
    if not _DAY_RE.fullmatch(value):
        raise ValueError(f"compaction high water {key} corrupted: {raw!r}")
    return value


def _high_water_in_session(s: Any, key: str) -> str | None:
    row = s.get(PlatformSettingRow, key)
    return _validated_day(row.value_json if row else None, key)


def _high_water(store: Any, key: str) -> str | None:
    with store._session() as s:
        return _high_water_in_session(s, key)


def usage_high_water_day(store: Any) -> str | None:
    """usage（turns）侧高水位：该日之前的封闭日已完成汇总。未推进过返回 None。"""
    return _high_water(store, USAGE_HIGH_WATER_KEY)


def compliance_high_water_day(store: Any) -> str | None:
    """compliance（hits）侧高水位，语义同 :func:`usage_high_water_day`。"""
    return _high_water(store, COMPLIANCE_HIGH_WATER_KEY)


def _write_high_water(s: Any, key: str, day: str) -> None:
    upsert(
        s,
        PlatformSettingRow,
        [
            {
                "setting_key": key,
                "value_json": json_codec.dump_text(day),
                "updated_at": _now(),
                "updated_by": "usage-compaction",
            }
        ],
        ("value_json", "updated_at", "updated_by"),
    )


def _pending_range(
    s: Any,
    *,
    key: str,
    today: date,
    keep_days: int,
    batch_days: int,
    min_created_sql: str,
) -> tuple[str, str, str | None] | None:
    """算出本批要处理的封闭日区间 ``[d0, d1)``，返回 (d0, d1, 现高水位)。

    待处理起点取「高水位」与「最早明细日」的**较早者**：正常推进时两者相等或
    高水位更早；账号迁移把别的节点老明细导进来时（明细日早于本节点高水位），
    从早处把导入明细**合并**进既有汇总（见 compact 函数的 merge 语义），高水位
    绝不回退。批尾固定为 ``start + batch_days`` 与保留窗口前沿的较早者——合并
    语义下重跑没有明细的日是零操作，不需要快进特判。
    """
    frontier = (today - timedelta(days=max(0, keep_days))).isoformat()
    high = _high_water_in_session(s, key)
    min_created = s.execute(text(min_created_sql)).scalar()
    min_day = str(min_created)[:10] if min_created else None
    if high is None:
        start = min_day if min_day and min_day < frontier else frontier
    else:
        start = min(high, min_day) if min_day else high
    if start >= frontier:
        return None
    end = min(
        (date.fromisoformat(start) + timedelta(days=max(1, batch_days))).isoformat(),
        frontier,
    )
    return start, end, high


def _advance_high_water(s: Any, key: str, high: str | None, end: str) -> str:
    """高水位只前进不后退；批次窗口左端已经是「min(高水位, 最早明细日)」，批成功
    后推进到 ``end`` 永远不会小于现值，这里再兜一层保险。"""
    if high is None or end > high:
        _write_high_water(s, key, end)
        return end
    return high


def _days_between(d0: str, d1: str) -> int:
    return (date.fromisoformat(d1) - date.fromisoformat(d0)).days


def compact_usage_days(
    store: Any,
    *,
    keep_days: int = USAGE_RETENTION_DAYS,
    batch_days: int = COMPACTION_BATCH_DAYS,
    today: date | None = None,
) -> dict[str, Any]:
    """把保留窗口之外的封闭日 turns 聚合进三张 usage 汇总表后删除明细。

    单事务完成「重汇总（先删同日旧汇总）→ 删当日明细 → 推高水位」；任何一步
    失败整体回滚，汇总与明细的互斥关系不会被破坏。只碰 ``created_at`` 上海日期
    早于保留窗口起点的行，当天与未封闭的 raw 绝不动。
    """
    from awb_common.store.usage import _model_expr

    keep_days = max(0, int(keep_days))
    batch_days = max(1, int(batch_days))
    today = today or _shanghai_today()
    with LEDGER_MAINTENANCE_LOCK:
        with store._session() as s:
            plan = _pending_range(
                s,
                key=USAGE_HIGH_WATER_KEY,
                today=today,
                keep_days=keep_days,
                batch_days=batch_days,
                min_created_sql="SELECT MIN(created_at) FROM turns",
            )
            if plan is None:
                return {
                    "compacted_days": 0,
                    "high_water_day": _high_water_in_session(s, USAGE_HIGH_WATER_KEY),
                    "turns_deleted": 0,
                    "summary_rows": 0,
                }
            d0, d1, high = plan
            params = {"d0": d0, "d1": d1}
            # 合并语义（不是删+重插）：聚合窗口内可能混着「本批新明细」与「更早批次
            # 已汇总过的空日/同日补入行」——先删后插会把已清理日的旧汇总一起冲掉，
            # 丢历史口径。改成：新聚合行与既有汇总行**相加**后写回，只影响本批。
            model_expr = _model_expr()
            day_expr = "SUBSTR(created_at, 1, 10)"
            daily_rows = [
                {
                    "id": new_id("uday_"),
                    "day": r["day"],
                    "operator_id": r["operator_id"],
                    "engine": r["engine"],
                    "model": r["model"],
                    "input_tokens": int(r["input_tokens"]),
                    "output_tokens": int(r["output_tokens"]),
                    "cache_read_tokens": int(r["cache_read_tokens"]),
                    "cache_creation_tokens": int(r["cache_creation_tokens"]),
                    "total_cost_usd": float(r["total_cost_usd"]),
                    "turns": int(r["turns"]),
                    "created_at": _now(),
                }
                for r in s.execute(
                    text(
                        "SELECT " + day_expr + " AS day, operator_id, engine, "
                        + model_expr + " AS model, "
                        "COALESCE(SUM(input_tokens),0) AS input_tokens, "
                        "COALESCE(SUM(output_tokens),0) AS output_tokens, "
                        "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
                        "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
                        "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
                        "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns "
                        "FROM turns WHERE created_at >= :d0 AND created_at < :d1 "
                        "GROUP BY " + day_expr + ", operator_id, engine, " + model_expr
                    ),
                    params,
                ).mappings()
            ]
            tgd_rows = [
                {
                    "id": new_id("utgd_"),
                    "day": r["day"],
                    "operator_id": r["operator_id"],
                    "turn_group": r["turn_group"],
                    "with_usage": bool(r["with_usage"]),
                    "created_at": _now(),
                }
                for r in s.execute(
                    text(
                        "SELECT " + day_expr + " AS day, operator_id, "
                        "COALESCE(turn_group, id) AS turn_group, "
                        "MAX(CASE WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL "
                        "OR total_cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS with_usage "
                        "FROM turns WHERE created_at >= :d0 AND created_at < :d1 "
                        "GROUP BY " + day_expr + ", operator_id, COALESCE(turn_group, id)"
                    ),
                    params,
                ).mappings()
            ]
            sess_rows = [
                {
                    "id": new_id("usd_"),
                    "day": r["day"],
                    "operator_id": r["operator_id"],
                    "session_id": r["session_id"],
                    "created_at": _now(),
                }
                for r in s.execute(
                    text(
                        "SELECT DISTINCT " + day_expr + " AS day, operator_id, session_id "
                        "FROM turns WHERE created_at >= :d0 AND created_at < :d1"
                    ),
                    params,
                ).mappings()
            ]
            # 与既有汇总行合并：同键相加（usage_daily），turn_group / session 维度
            # 是「出现过一次」的存在行，窗口内行集与新聚合行集**求并**。窗口里可能
            # 混着「本批新明细」与「更早批次已汇总、本批无明细的日」（账号迁移把早于
            # 高水位的旧明细导进来时会命中）——直接按窗口 DELETE 会把后者一起冲掉，
            # 而它们的明细已经清掉、永远不会被重新聚合，那些日的 turns / sessions
            # 计数就永久丢了。所以和 usage_daily 一样先读既有行求并，再删重插。
            existing_daily = {
                (str(r["day"]), str(r["operator_id"]), str(r["engine"]), str(r["model"])): dict(r)
                for r in s.execute(
                    text(
                        "SELECT id, day, operator_id, engine, model, input_tokens, output_tokens, "
                        "cache_read_tokens, cache_creation_tokens, total_cost_usd, turns, "
                        "created_at "
                        "FROM usage_daily WHERE day >= :d0 AND day < :d1"
                    ),
                    params,
                ).mappings()
            }
            merged_daily: list[dict[str, Any]] = []
            for row in daily_rows:
                key = (row["day"], row["operator_id"], row["engine"], row["model"])
                base = existing_daily.pop(key, None)
                if base is None:
                    merged_daily.append(row)
                    continue
                merged_daily.append(
                    {
                        **base,
                        "input_tokens": int(base["input_tokens"]) + row["input_tokens"],
                        "output_tokens": int(base["output_tokens"]) + row["output_tokens"],
                        "cache_read_tokens": int(base["cache_read_tokens"])
                        + row["cache_read_tokens"],
                        "cache_creation_tokens": int(base["cache_creation_tokens"])
                        + row["cache_creation_tokens"],
                        "total_cost_usd": round(
                            float(base["total_cost_usd"] or 0) + row["total_cost_usd"], 10
                        ),
                        "turns": int(base["turns"]) + row["turns"],
                    }
                )
            for leftover in existing_daily.values():
                merged_daily.append(dict(leftover))  # 窗口内已汇总日：原样保留

            # turn_group 存在行：键 (day, operator_id, turn_group)，with_usage 取或。
            existing_tgd = {
                (str(r["day"]), str(r["operator_id"]), str(r["turn_group"])): dict(r)
                for r in s.execute(
                    text(
                        "SELECT id, day, operator_id, turn_group, with_usage, created_at "
                        "FROM usage_turn_group_days WHERE day >= :d0 AND day < :d1"
                    ),
                    params,
                ).mappings()
            }
            merged_tgd: list[dict[str, Any]] = []
            for row in tgd_rows:
                key = (row["day"], row["operator_id"], row["turn_group"])
                base = existing_tgd.pop(key, None)
                if base is None:
                    merged_tgd.append(row)
                    continue
                merged_tgd.append({**base, "with_usage": bool(base["with_usage"]) or row["with_usage"]})
            for leftover in existing_tgd.values():
                merged_tgd.append(dict(leftover))

            # session 存在行：键 (day, operator_id, session_id)，纯并集。
            existing_sess = {
                (str(r["day"]), str(r["operator_id"]), str(r["session_id"])): dict(r)
                for r in s.execute(
                    text(
                        "SELECT id, day, operator_id, session_id, created_at "
                        "FROM usage_session_days WHERE day >= :d0 AND day < :d1"
                    ),
                    params,
                ).mappings()
            }
            merged_sess: list[dict[str, Any]] = []
            for row in sess_rows:
                key = (row["day"], row["operator_id"], row["session_id"])
                base = existing_sess.pop(key, None)
                merged_sess.append(row if base is None else {**base})
            for leftover in existing_sess.values():
                merged_sess.append(dict(leftover))

            if merged_daily:
                s.execute(text("DELETE FROM usage_daily WHERE day >= :d0 AND day < :d1"), params)
                s.execute(insert(UsageDailyRow), merged_daily)
            if merged_tgd:
                s.execute(
                    text("DELETE FROM usage_turn_group_days WHERE day >= :d0 AND day < :d1"),
                    params,
                )
                s.execute(insert(UsageTurnGroupDayRow), merged_tgd)
            if merged_sess:
                s.execute(
                    text("DELETE FROM usage_session_days WHERE day >= :d0 AND day < :d1"), params
                )
                s.execute(insert(UsageSessionDayRow), merged_sess)
            deleted = s.execute(
                text("DELETE FROM turns WHERE created_at >= :d0 AND created_at < :d1"), params
            ).rowcount
            final = _advance_high_water(s, USAGE_HIGH_WATER_KEY, high, d1)
    return {
        "compacted_days": _days_between(d0, d1),
        "high_water_day": final,
        "turns_deleted": int(deleted or 0),
        "summary_rows": len(daily_rows) + len(tgd_rows) + len(sess_rows),
    }


def compact_compliance_days(
    store: Any,
    *,
    keep_days: int = USAGE_RETENTION_DAYS,
    batch_days: int = COMPACTION_BATCH_DAYS,
    today: date | None = None,
) -> dict[str, Any]:
    """把保留窗口之外的封闭日 compliance_hits 聚合进 compliance_daily 后删除明细。

    事务边界、幂等与高水位语义同 :func:`compact_usage_days`；聚合键是
    (day, operator, engine, category)，``hits`` 计数、``last_hit_at`` 取当日最大
    ``created_at``。
    """
    keep_days = max(0, int(keep_days))
    batch_days = max(1, int(batch_days))
    today = today or _shanghai_today()
    with LEDGER_MAINTENANCE_LOCK:
        with store._session() as s:
            plan = _pending_range(
                s,
                key=COMPLIANCE_HIGH_WATER_KEY,
                today=today,
                keep_days=keep_days,
                batch_days=batch_days,
                min_created_sql="SELECT MIN(created_at) FROM compliance_hits",
            )
            if plan is None:
                return {
                    "compacted_days": 0,
                    "high_water_day": _high_water_in_session(s, COMPLIANCE_HIGH_WATER_KEY),
                    "hits_deleted": 0,
                    "summary_rows": 0,
                }
            d0, d1, high = plan
            params = {"d0": d0, "d1": d1}
            day_expr = "SUBSTR(created_at, 1, 10)"
            daily_rows = [
                {
                    "id": new_id("cday_"),
                    "day": r["day"],
                    "operator_id": r["operator_id"],
                    "engine": r["engine"],
                    "category": r["category"],
                    "hits": int(r["hits"]),
                    "last_hit_at": str(r["last_hit_at"] or ""),
                    "created_at": _now(),
                }
                for r in s.execute(
                    text(
                        "SELECT " + day_expr + " AS day, operator_id, engine, category, "
                        "COUNT(*) AS hits, MAX(created_at) AS last_hit_at "
                        "FROM compliance_hits WHERE created_at >= :d0 AND created_at < :d1 "
                        "GROUP BY " + day_expr + ", operator_id, engine, category"
                    ),
                    params,
                ).mappings()
            ]
            # 合并语义：同 (day, operator, engine, category) 的既有汇总行与新聚合
            # 相加（hits 累加、last_hit_at 取 max），窗口外的已清理日不受影响。
            existing = {
                (str(r["day"]), str(r["operator_id"]), str(r["engine"]), str(r["category"])): dict(r)
                for r in s.execute(
                    text(
                        "SELECT id, day, operator_id, engine, category, hits, last_hit_at, "
                        "created_at "
                        "FROM compliance_daily WHERE day >= :d0 AND day < :d1"
                    ),
                    params,
                ).mappings()
            }
            merged: list[dict[str, Any]] = []
            for row in daily_rows:
                key = (row["day"], row["operator_id"], row["engine"], row["category"])
                base = existing.pop(key, None)
                if base is None:
                    merged.append(row)
                    continue
                merged.append(
                    {
                        **base,
                        "hits": int(base["hits"]) + row["hits"],
                        "last_hit_at": max(str(base["last_hit_at"] or ""), row["last_hit_at"]),
                    }
                )
            for leftover in existing.values():
                merged.append(dict(leftover))
            if merged:
                s.execute(
                    text("DELETE FROM compliance_daily WHERE day >= :d0 AND day < :d1"), params
                )
                s.execute(insert(ComplianceDailyRow), merged)
            deleted = s.execute(
                text("DELETE FROM compliance_hits WHERE created_at >= :d0 AND created_at < :d1"),
                params,
            ).rowcount
            final = _advance_high_water(s, COMPLIANCE_HIGH_WATER_KEY, high, d1)
    return {
        "compacted_days": _days_between(d0, d1),
        "high_water_day": final,
        "hits_deleted": int(deleted or 0),
        "summary_rows": len(daily_rows),
    }


class UsageCompactionMixin:
    """挂到节点 :class:`Store` 上的 compactor 入口。

    调用方（节点心跳 / 启动路径）只管定期调 ：meth:`maybe_compact_usage`；
    单次调用推进有限批次，积压靠多次调用逐步收敛。
    """

    def maybe_compact_usage(
        self,
        *,
        keep_days: int = USAGE_RETENTION_DAYS,
        batch_days: int = COMPACTION_BATCH_DAYS,
    ) -> dict[str, Any]:
        """A1 + A4a 一起推进：turns 与 compliance 各自按高水位汇总并清理明细。

        返回 ``{"usage": ..., "compliance": ...}`` 两段统计；没有待处理的封闭日时
        对应段 ``compacted_days`` 为 0。调用廉价（两次索引查 + 最多一批天的事务），
        心跳里每次调用没有负担。
        """
        return {
            "usage": compact_usage_days(self, keep_days=keep_days, batch_days=batch_days),
            "compliance": compact_compliance_days(
                self, keep_days=keep_days, batch_days=batch_days
            ),
        }
