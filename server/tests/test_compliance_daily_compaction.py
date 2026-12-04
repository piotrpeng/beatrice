"""A4a：compliance_hits 封闭日汇总 + 互斥读取（SQLite 内存库，全用例可本机真跑）。

与 A1 同构：``compliance_daily`` 按 (day, operator, engine, category) 聚合
（hits=COUNT、last_hit_at=MAX(created_at)），成功后删当日明细；
``compliance_overview`` 的累计口径（total_hits / recent_hits / last_hit_at）
由汇总 + 未封闭 raw 合并给出，逐字段与全量扫 raw 一致。
"""

from __future__ import annotations

import sys
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import text

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.store.types import Operator, _TZ  # noqa: E402
from awb_common.store.usage_compaction import (  # noqa: E402
    COMPLIANCE_HIGH_WATER_KEY,
    compact_compliance_days,
    compliance_high_water_day,
)
from test_usage_session_binding import sqlite_node_store  # noqa: E402


def _op(store, name: str = "alice") -> Operator:
    return store.create_operator(name, name.title())


def _seed_hit_at(store, op: Operator, *, created_at: str, engine: str = "claude", category: str = "cyber") -> None:
    """直接插一行带历史 created_at 的命中（走 record_compliance_hit 的写侧校验口径）。"""
    from awb_common.store.models import ComplianceHitRow

    with store._session() as s:
        s.add(
            ComplianceHitRow(
                id=uuid.uuid4().hex,
                operator_id=op.id,
                session_id="sess-1",
                engine=engine,
                category=category,
                explanation="x",
                model=None,
                created_at=created_at,
            )
        )


def _shanghai_iso(days_ago: int, hour: int = 10) -> str:
    day = datetime.now(_TZ) - timedelta(days=days_ago)
    return day.replace(hour=hour, minute=0, second=0, microsecond=0).isoformat(timespec="seconds")


def _seed_history(store, op: Operator) -> None:
    # 封闭日：2 条 cyber（claude）+ 1 条 bio（codex）
    _seed_hit_at(store, op, created_at=_shanghai_iso(90), category="cyber")
    _seed_hit_at(store, op, created_at=_shanghai_iso(90, hour=11), category="cyber")
    _seed_hit_at(store, op, created_at=_shanghai_iso(89), engine="codex", category="bio")
    # 保留窗口内（3 天前）：compactor 绝不动
    _seed_hit_at(store, op, created_at=_shanghai_iso(3), category="cyber")


def test_compaction前后per_operator逐字段一致() -> None:
    """A4a 硬判据：total_hits / recent_hits / last_hit_at 与全量扫 raw 一致。"""
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-chc-")) / "ops")
    op = _op(store)
    _seed_history(store, op)

    before = store.compliance_overview(days=7)
    result = compact_compliance_days(store)
    assert result["compacted_days"] >= 2
    after = store.compliance_overview(days=7)

    assert before == after, "compaction 前后概览逐字段一致"

    po = after["per_operator"]
    assert len(po) == 1
    row = po[0]
    assert row["operator_id"] == op.id
    # total_hits 是累计口径：封闭日 3 + 保留窗口 1 = 4
    assert row["total_hits"] == 4
    # recent_hits 是 7 天窗口口径：只有保留窗口那 1 条
    assert row["recent_hits"] == 1
    assert row["last_hit_at"] == _shanghai_iso(3)

    # 明细（hits 列）只出保留窗口内的 raw；封闭日明细已清理
    assert len(after["hits"]) == 1
    assert after["hits"][0]["created_at"] == _shanghai_iso(3)


def test_全部口径也走汇总加raw合并() -> None:
    """``days<=0``（页面上的「全部」）同样走汇总 + raw 合并，不再全表扫明细。"""
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-chc2-")) / "ops")
    op = _op(store)
    _seed_history(store, op)

    before = store.compliance_overview(days=0)
    compact_compliance_days(store)
    after = store.compliance_overview(days=0)

    # per_operator 累计口径逐字段不丢；明细列按 30 天保留决策只剩窗口内 raw
    # （封闭日明细已物理清理，计数进 per_operator，不伪造明细行）。
    assert before["per_operator"] == after["per_operator"]
    assert after["per_operator"][0]["total_hits"] == 4
    assert after["per_operator"][0]["recent_hits"] == 4
    assert len(after["hits"]) == 1


def test_窗口内无命中的账号不出现在per_operator() -> None:
    """旧实现的 ``HAVING recent_hits > 0`` 语义保留：只有窗口内有过命中的账号
    出现在 per_operator 里（total_hits 再大也不出）。"""
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-chc3-")) / "ops")
    op_old = _op(store, "bob")  # 只在封闭日命中
    _seed_hit_at(store, op_old, created_at=_shanghai_iso(90))
    op_now = _op(store, "carol")  # 保留窗口内命中
    _seed_hit_at(store, op_now, created_at=_shanghai_iso(3))

    before = store.compliance_overview(days=7)
    compact_compliance_days(store)
    after = store.compliance_overview(days=7)

    assert before == after
    names = [r["operator_id"] for r in after["per_operator"]]
    assert op_now.id in names
    assert op_old.id not in names, "窗口内无命中（只有封闭日命中）的账号不出现"
    # 排序按 recent_hits DESC, last_hit_at DESC
    assert after["per_operator"][0]["operator_id"] == op_now.id


def test_按引擎与类别分桶聚合() -> None:
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-chc4-")) / "ops")
    op = _op(store)
    _seed_history(store, op)

    compact_compliance_days(store)
    with store._session() as s:
        rows = [
            dict(r)
            for r in s.execute(
                text(
                    "SELECT day, engine, category, hits FROM compliance_daily "
                    "ORDER BY day, engine, category"
                )
            ).mappings()
        ]
    assert rows == [
        {"day": _shanghai_iso(90)[:10], "engine": "claude", "category": "cyber", "hits": 2},
        {"day": _shanghai_iso(89)[:10], "engine": "codex", "category": "bio", "hits": 1},
    ]


def test_compactor幂等且明细只删一次() -> None:
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-chc5-")) / "ops")
    op = _op(store)
    _seed_history(store, op)

    first = compact_compliance_days(store)
    overview = store.usage_overview(days=280)  # sanity：store 可用
    for _ in range(3):
        again = compact_compliance_days(store)
        assert again["hits_deleted"] == 0
        assert again["summary_rows"] == 0 or again["compacted_days"] > 0

    after = store.compliance_overview(days=7)
    assert after["per_operator"][0]["total_hits"] == 4
    with store._session() as s:
        raw = int(s.scalar(text("SELECT COUNT(*) FROM compliance_hits")) or 0)
        summary = int(s.scalar(text("SELECT COUNT(*) FROM compliance_daily")) or 0)
    assert raw == 1
    assert summary == 2


def test_高水位只前进且合并语义保留历史() -> None:
    """迁移场景：导入别的节点更早明细后重跑，更早的封闭日被补收进汇总，
    已清理日的旧汇总行不被冲掉，高水位不后退。"""
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-chc6-")) / "ops")
    op = _op(store)
    _seed_history(store, op)

    first = compact_compliance_days(store)
    high = compliance_high_water_day(store)
    assert high is not None

    _seed_hit_at(store, op, created_at=_shanghai_iso(120), category="self_harm")
    result = compact_compliance_days(store)
    assert result["compacted_days"] >= 1
    assert compliance_high_water_day(store) >= high

    after = store.compliance_overview(days=0)
    assert after["per_operator"][0]["total_hits"] == 5, "新导入的命中补收，旧汇总不丢"
    categories = {
        (h["category"]) for h in after["hits"]
    } | {r["category"] for r in []}
    with store._session() as s:
        rows = {
            r["category"]: int(r["hits"])
            for r in s.execute(
                text("SELECT category, SUM(hits) AS hits FROM compliance_daily GROUP BY category")
            ).mappings()
        }
    assert rows["cyber"] == 2
    assert rows["bio"] == 1
    assert rows["self_harm"] == 1


def test_重访已有汇总保留created_at() -> None:
    """同键汇总被新明细补收时，重插必须带回原行必填的 created_at。"""
    import tempfile
    from awb_common.store.models import ComplianceDailyRow

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-chc-created-")) / "ops")
    op = _op(store)
    old_day = _shanghai_iso(90)[:10]
    original_created_at = f"{old_day}T01:00:00+08:00"
    with store._session() as s:
        s.add(
            ComplianceDailyRow(
                id="cday_existing",
                day=old_day,
                operator_id=op.id,
                engine="claude",
                category="cyber",
                hits=2,
                last_hit_at=f"{old_day}T09:00:00+08:00",
                created_at=original_created_at,
            )
        )
    _seed_hit_at(store, op, created_at=f"{old_day}T10:00:00+08:00")

    compact_compliance_days(store)

    with store._session() as s:
        row = s.execute(
            text(
                "SELECT id, hits, last_hit_at, created_at FROM compliance_daily "
                "WHERE operator_id = :op"
            ),
            {"op": op.id},
        ).mappings().one()
    assert dict(row) == {
        "id": "cday_existing",
        "hits": 3,
        "last_hit_at": f"{old_day}T10:00:00+08:00",
        "created_at": original_created_at,
    }


def test_保留窗口内的行绝不清除() -> None:
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-chc7-")) / "ops")
    op = _op(store)
    _seed_hit_at(store, op, created_at=_shanghai_iso(3))

    result = compact_compliance_days(store)
    assert result["compacted_days"] == 0
    assert result["hits_deleted"] == 0
    assert compliance_high_water_day(store) is None
    with store._session() as s:
        assert int(s.scalar(text("SELECT COUNT(*) FROM compliance_hits")) or 0) == 1


def test_高水位键名() -> None:
    assert COMPLIANCE_HIGH_WATER_KEY == "compliance.compaction.high_water_day"


def test_迁移导入的封闭日合规汇总在新节点可见() -> None:
    """F1 回归（compliance 同构）：目标节点无高水位时，导入的 compliance_daily 可见。"""
    import tempfile
    from awb_common.store.models import ComplianceDailyRow

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-chc-f1-")) / "ops")
    op = _op(store)
    assert compliance_high_water_day(store) is None, "前提：目标节点没推进过高水位"
    old_day = _shanghai_iso(90)[:10]
    with store._session() as s:
        s.add(
            ComplianceDailyRow(
                id="cday_import",
                day=old_day,
                operator_id=op.id,
                engine="claude",
                category="cyber",
                hits=7,
                last_hit_at=f"{old_day}T10:00:00+08:00",
                created_at=f"{old_day}T10:00:00+08:00",
            )
        )

    # 「全部」口径（days=0）：per_operator 只列窗口内有命中的账号，90 天前的命中
    # 只有累计口径能看到——这正是 F1 要验的「导入的封闭日汇总必须读得到」。
    ov = store.compliance_overview(days=0)
    rows = {r["operator_id"]: r for r in ov["per_operator"]}
    assert op.id in rows, "导入的封闭日合规命中必须可见"
    assert rows[op.id]["total_hits"] == 7
    assert rows[op.id]["recent_hits"] == 7, "全部口径下窗口不设限"


def test_命中明细的会话列给引擎原始会话ID() -> None:
    """Claude 命中记的是桌面会话 ID（会话行 title），明细换成 resume_id；Codex 的 threadId 原样。"""
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-chc-")) / "ops")
    op = _op(store)
    ws = store.create_workspace(op, "w1")
    sess = store.create_session(op, ws, title="sess-1", engine="claude")
    store.update_session(sess["id"], resume_id="claude-native-1")
    _seed_hit_at(store, op, created_at=_shanghai_iso(1))
    _seed_hit_at(store, op, created_at=_shanghai_iso(2), engine="codex")

    hits = store.compliance_overview(days=7)["hits"]
    assert [h["session_id"] for h in hits] == ["claude-native-1", "sess-1"]
