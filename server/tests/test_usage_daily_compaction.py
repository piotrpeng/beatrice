"""A1：turns 封闭日汇总 + 互斥读取（SQLite 内存库，全用例可本机真跑）。

compactor 把保留窗口之外的封闭日 turns 聚合进三张 usage 汇总表后删除明细；
报表按「汇总（day < 高水位）∪ raw（day >= 高水位）」互斥合并。硬判据是
**累计口径不丢**：compaction 前后 ``usage_overview`` / ``operator_usage`` 的
JSON 输出逐字段一致。
"""

from __future__ import annotations

import sys
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import text

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.store.types import Operator, _TZ  # noqa: E402
from awb_common.store.usage import USER_TURN_SOURCE, usage_note  # noqa: E402
from awb_common.store.usage_compaction import (  # noqa: E402
    COMPACTION_BATCH_DAYS,
    USAGE_HIGH_WATER_KEY,
    USAGE_RETENTION_DAYS,
    compact_usage_days,
    usage_high_water_day,
)
from test_usage_session_binding import sqlite_node_store  # noqa: E402


def _op(store, name: str = "alice") -> Operator:
    return store.create_operator(name, name.title())


def _seed_turn(
    store,
    op: Operator,
    session_id: str,
    *,
    created_at: str,
    input_tokens: int = 0,
    output_tokens: int = 0,
    cache_read_tokens: int = 0,
    cache_creation_tokens: int = 0,
    total_cost_usd: float | None = None,
    model: str | None = "claude-opus-5",
    engine: str = "claude",
    turn_group: str | None = None,
    source: str = USER_TURN_SOURCE,
) -> None:
    """直接插一行 turns：封闭日造数不能走 record_usage（那是今天的时钟）。"""
    from awb_common.store.models import TurnRow
    from awb_common.store.types import new_id

    with store._session() as s:
        s.add(
            TurnRow(
                id=new_id("turn_"),
                session_id=session_id,
                operator_id=op.id,
                status="done",
                note=usage_note(source),
                created_at=created_at,
                finished_at=created_at,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cache_read_tokens=cache_read_tokens,
                cache_creation_tokens=cache_creation_tokens,
                total_cost_usd=total_cost_usd,
                model=model,
                turn_group=turn_group,
                engine=engine,
            )
        )


def _shanghai_day(days_ago: int) -> str:
    return (datetime.now(_TZ) - timedelta(days=days_ago)).date().isoformat()


def _shanghai_iso(days_ago: int, hour: int = 10) -> str:
    day = datetime.now(_TZ) - timedelta(days=days_ago)
    return day.replace(hour=hour, minute=0, second=0, microsecond=0).isoformat(
        timespec="seconds"
    )


def _seed_mixed_history(store, op: Operator, session: dict) -> dict[str, int]:
    """构造跨封闭日与开放日的数据：同轮多模型（turn_group）、跨日同会话。

    返回造数期望值（供独立核对）。
    """
    closed1 = _shanghai_iso(90)  # 远早于保留窗口
    closed2 = _shanghai_iso(89)
    today_iso = _shanghai_iso(0, hour=datetime.now(_TZ).hour)
    group = "11111111-2222-3333-4444-555555555555"
    # 封闭日 1：一轮拆两个模型（turn_group 去重必须算一轮）+ 一个独立轮
    _seed_turn(store, op, session["id"], created_at=closed1, input_tokens=100, output_tokens=10,
               total_cost_usd=0.5, model="m-a", turn_group=group)
    _seed_turn(store, op, session["id"], created_at=closed1, input_tokens=200, output_tokens=20,
               total_cost_usd=0.7, model="m-b[1m]", turn_group=group)
    _seed_turn(store, op, session["id"], created_at=closed1, input_tokens=50, model="m-a",
               total_cost_usd=0.1, turn_group=None)
    # 封闭日 2：同一会话再来一轮（跨日 session 去重）
    _seed_turn(store, op, session["id"], created_at=closed2, input_tokens=70, output_tokens=7,
               total_cost_usd=0.2, model="m-a", turn_group="22222222-2222-3333-4444-555555555555")
    # 今天（开放日）：compactor 绝不动
    _seed_turn(store, op, session["id"], created_at=today_iso, input_tokens=13, output_tokens=3,
               total_cost_usd=0.05, model="m-a", turn_group=None)
    return {
        "input_tokens": 100 + 200 + 50 + 70 + 13,
        "output_tokens": 10 + 20 + 7 + 3,
        "cache_read_tokens": 0,
        "cache_creation_tokens": 0,
        "total_cost_usd": 0.5 + 0.7 + 0.1 + 0.2 + 0.05,
        # 轮次：g1(2行算1) + 独立(1) + d2(1) + 今天(1) = 4
        "turns": 4,
        # 会话：两天都是同一个 session + 今天 = 1 个
        "sessions": 1,
        "turns_with_usage": 4,
    }


def test_compaction前后usage_overview逐字段一致() -> None:
    """A1 硬判据：汇总与 raw 互斥读取后，累计报表口径与全量扫 raw 完全一致。"""
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-cmp-")) / "ops")
    op = _op(store)
    ws = store.create_workspace(op, "default")
    session = store.create_session(op, ws, title="s")
    expected = _seed_mixed_history(store, op, session)

    days = 280
    before = store.usage_overview(days=days, model_days=True)
    result = compact_usage_days(store)
    assert result["compacted_days"] >= 2
    after = store.usage_overview(days=days, model_days=True)

    assert before["totals"].keys() == after["totals"].keys()
    for field, want in expected.items():
        got = after["totals"][field]
        if field == "total_cost_usd":
            assert abs(got - want) < 1e-9, (field, got, want)
        else:
            assert got == want, (field, got, want)
    # 逐字段一致（compaction 前后）
    for field in before["totals"]:
        assert before["totals"][field] == pytest.approx(after["totals"][field]), field

    key = lambda row: (row["day"], row["engine"], row["model"])
    assert sorted(before["daily_by_engine_model"], key=key) == sorted(after["daily_by_engine_model"], key=key)
    assert sum(row["total_tokens"] for row in after["daily_by_engine_model"]) == after["totals"]["total_tokens"]

    # 模型维度：封闭日的 m-b[1m] 与 m-b 在读侧归一成同一行
    models = {(m["engine"], m["model"]): m for m in after["models"]}
    assert models[("claude", "m-a")]["input_tokens"] == 100 + 50 + 70 + 13
    assert models[("claude", "m-b")]["input_tokens"] == 200

    # 逐日序列：封闭日的桶由汇总表给出，数值与 raw 时代一致
    daily = {d["day"]: d for d in after["daily"]}
    closed1 = _shanghai_day(90)
    assert daily[closed1]["input_tokens"] == 350
    assert daily[closed1]["turns"] == 2, "同轮两模型按 turn_group 去重算一轮"
    assert daily[closed1]["sessions"] == 1
    assert daily[_shanghai_day(89)]["input_tokens"] == 70

    # per-operator 的轮次同样按 (人,天) 去重回补
    po = after["per_operator"][0]
    assert po["turns"] == 4
    assert po["total_tokens"] == (100 + 200 + 50 + 70 + 13) + (10 + 20 + 7 + 3)


def test_compaction前后operator_usage逐字段一致() -> None:
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-cmp2-")) / "ops")
    op = _op(store)
    ws = store.create_workspace(op, "default")
    session = store.create_session(op, ws, title="s")
    _seed_mixed_history(store, op, session)

    days = 280
    before = store.operator_usage(op.name, days=days)
    compact_usage_days(store)
    after = store.operator_usage(op.name, days=days)

    assert before.keys() == after.keys()
    for key in ("operator", "days", "totals"):
        assert before[key] == pytest.approx(after[key]), key
    # since 是墙钟派生的窗口起点（到秒），隔一次 compaction 可能跨秒界，
    # 只能断言单调不减，不能逐字节相等。
    assert after["since"] >= before["since"], "since"

    def _normalize(entries: list[dict]) -> list[dict]:
        # 浮点尾巴不影响「逐字段一致」的判定；cost 按 10 位小数对齐。
        return [
            {**e, "total_cost_usd": round(float(e.get("total_cost_usd") or 0), 10)}
            for e in entries
        ]

    for field in ("daily", "daily_by_model", "hourly", "hourly_by_model"):
        assert _normalize(before[field]) == _normalize(after[field]), field
    assert _normalize(before["models"]) == _normalize(after["models"])
    # recent_turns 只出保留窗口内的 raw：封闭日明细按 A1 决策已清理，
    # compaction 后 recent_turns 里不再有封闭日的行。
    assert len(after["recent_turns"]) == 1, "只剩今天那轮 raw"
    assert len(before["recent_turns"]) == 5, "compaction 前 5 行明细都在"


def test_封闭日查询不再扫turns明细() -> None:
    """A1 mutation 判据：封闭日的行确实被清理，汇总表接管。

    （SQL 计数层面：compaction 后 turns 里不再有封闭日行；报表照常出全量数字，
    说明读的是汇总表。SQL statement 计数在 test_operator_usage_slim 里另有覆盖：
    窗口不伸进保留窗口外时零汇总查询，伸进去时必须补读汇总。）
    """
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-cmp3-")) / "ops")
    op = _op(store)
    ws = store.create_workspace(op, "default")
    session = store.create_session(op, ws, title="s")
    _seed_mixed_history(store, op, session)

    compact_usage_days(store)
    with store._session() as s:
        raw_turns = int(s.scalar(text("SELECT COUNT(*) FROM turns")) or 0)
        summary = int(s.scalar(text("SELECT COUNT(*) FROM usage_daily")) or 0)
        tgd = int(s.scalar(text("SELECT COUNT(*) FROM usage_turn_group_days")) or 0)
        usd = int(s.scalar(text("SELECT COUNT(*) FROM usage_session_days")) or 0)
    assert raw_turns == 1, "只剩今天的 raw 行"
    assert summary == 3, "封闭日 2 天 × 2 个模型桶（m-a / m-b 归一后）"
    assert tgd == 3, "封闭日的 3 个去重轮次各占一行"
    assert usd == 2, "(day, operator, session) 唯一：2 个封闭日"


def test_compactor幂等重跑() -> None:
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-cmp4-")) / "ops")
    op = _op(store)
    ws = store.create_workspace(op, "default")
    session = store.create_session(op, ws, title="s")
    _seed_mixed_history(store, op, session)

    first = compact_usage_days(store)
    overview = store.usage_overview(days=280)

    # 第二次调用允许把高水位快进过「无明细的空日」（纯一次 settings 写，不聚合
    # 不删行）；之后重跑必须完全空转。任何一次重跑都不得再动汇总表。
    for _ in range(3):
        again = compact_usage_days(store)
        assert again["turns_deleted"] == 0
        assert again["summary_rows"] == 0, "重跑不产生新的汇总行"

    assert store.usage_overview(days=280) == overview, "重跑不改变任何报表数字"
    with store._session() as s:
        summary = int(s.scalar(text("SELECT COUNT(*) FROM usage_daily")) or 0)
        tgd = int(s.scalar(text("SELECT COUNT(*) FROM usage_turn_group_days")) or 0)
        usd = int(s.scalar(text("SELECT COUNT(*) FROM usage_session_days")) or 0)
    assert (summary, tgd, usd) == (3, 3, 2), "重跑不产生重复汇总行"
    assert usage_high_water_day(store) >= first["high_water_day"]


def test_高水位只前进不后退() -> None:
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-cmp5-")) / "ops")
    op = _op(store)
    ws = store.create_workspace(op, "default")
    session = store.create_session(op, ws, title="s")
    _seed_mixed_history(store, op, session)

    first = compact_usage_days(store)
    high = usage_high_water_day(store)
    assert high is not None

    # 再跑（没有更早的明细）：高水位不得回落（允许空日快进）。
    compact_usage_days(store)
    assert usage_high_water_day(store) >= high

    # 迁移场景：导入别的节点的更早明细后重跑，高水位仍不后退，
    # 但更早的封闭日会被补收（从 min(高水位, 最早明细) 重新聚合）。
    older = _shanghai_iso(120)
    _seed_turn(store, op, session["id"], created_at=older, input_tokens=99, model="m-a")
    result = compact_usage_days(store)
    assert result["compacted_days"] >= 1
    assert usage_high_water_day(store) >= high
    overview = store.usage_overview(days=280)
    assert overview["totals"]["input_tokens"] == 350 + 70 + 13 + 99


def test_分批推进_单批不越上限() -> None:
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-cmp6-")) / "ops")
    op = _op(store)
    ws = store.create_workspace(op, "default")
    session = store.create_session(op, ws, title="s")
    span = 20  # 20 个封闭日 > 默认批宽 7（days_ago 31..50，全部在保留窗口之外）
    for i in range(span + 30, 30, -1):
        _seed_turn(store, op, session["id"], created_at=_shanghai_iso(i), input_tokens=10)

    result = compact_usage_days(store)
    assert 0 < result["compacted_days"] <= COMPACTION_BATCH_DAYS
    with store._session() as s:
        remaining = int(
            s.scalar(text("SELECT COUNT(*) FROM turns WHERE SUBSTR(created_at, 1, 10) < :t"),
                     {"t": _shanghai_day(0)}) or 0
        )
    assert remaining > 0, "一批收不完，多次调用逐步推进"

    for _ in range(10):
        result = compact_usage_days(store)
        if result["compacted_days"] == 0:
            break
    with store._session() as s:
        remaining = int(
            s.scalar(text("SELECT COUNT(*) FROM turns WHERE SUBSTR(created_at, 1, 10) < :t"),
                     {"t": _shanghai_day(0)}) or 0
        )
    assert remaining == 0, "逐步推进最终收口"
    assert store.usage_overview(days=280)["totals"]["input_tokens"] == 10 * span


def test_当天与未封闭raw绝不清除() -> None:
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-cmp7-")) / "ops")
    op = _op(store)
    ws = store.create_workspace(op, "default")
    session = store.create_session(op, ws, title="s")
    # 全部都在保留窗口内：compactor 不许动任何行。
    _seed_turn(store, op, session["id"], created_at=_shanghai_iso(3), input_tokens=10)
    _seed_turn(store, op, session["id"], created_at=_shanghai_iso(1), input_tokens=20)

    result = compact_usage_days(store)
    assert result["compacted_days"] == 0
    assert result["turns_deleted"] == 0
    with store._session() as s:
        assert int(s.scalar(text("SELECT COUNT(*) FROM turns")) or 0) == 2
    assert usage_high_water_day(store) is None, "没有可收的日就不建高水位"


def test_跨日session去重与turn_group去重() -> None:
    """会话数是跨模型跨日的 COUNT(DISTINCT session_id)：同一会话横跨封闭日与
    开放日只算一次；轮次按 COALESCE(turn_group, id) 去重。"""
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-cmp8-")) / "ops")
    op = _op(store)
    ws = store.create_workspace(op, "default")
    session = store.create_session(op, ws, title="s")
    _seed_mixed_history(store, op, session)

    overview = store.usage_overview(days=280)
    assert overview["totals"]["sessions"] == 1
    assert overview["totals"]["turns"] == 4
    compact_usage_days(store)
    after = store.usage_overview(days=280)
    assert after["totals"]["sessions"] == 1
    assert after["totals"]["turns"] == 4


def test_保留窗口常量与计划一致() -> None:
    assert USAGE_RETENTION_DAYS == 30
    assert COMPACTION_BATCH_DAYS >= 1
    assert USAGE_HIGH_WATER_KEY == "usage.compaction.high_water_day"


def test_批窗口内已汇总日不被删除() -> None:
    """回归：批窗口里混着「本批无明细、早已汇总」的日时，turns/sessions 存在行
    不得被冲掉。

    账号迁移会把早于本节点高水位的旧明细导进来，此时 ``_pending_range`` 取
    ``min(高水位, 最早明细)`` 起点，窗口尾部可能覆盖「已汇总、无新明细」的日。
    旧实现无条件按窗口 DELETE 这两张存在行表、只在窗口内有 raw 时才重插——
    那些日的 turns / sessions 计数就永久丢了（明细已清、不会重新聚合）。
    """
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-cmp9-")) / "ops")
    op = _op(store)
    ws = store.create_workspace(op, "default")
    session = store.create_session(op, ws, title="s")

    # 第一批收口 [d-40, d-33)：d-40 与 d-34（批尾前一天）都进汇总，高水位推进到 d-33。
    _seed_turn(store, op, session["id"], created_at=_shanghai_iso(40), input_tokens=10,
               turn_group="g-old")
    _seed_turn(store, op, session["id"], created_at=_shanghai_iso(34), input_tokens=20,
               turn_group="g-old2")
    compact_usage_days(store)
    with store._session() as s:
        tgd_before = int(s.scalar(text("SELECT COUNT(*) FROM usage_turn_group_days")) or 0)
        sess_before = int(s.scalar(text("SELECT COUNT(*) FROM usage_session_days")) or 0)
    assert (tgd_before, sess_before) == (2, 2)

    # 模拟迁移导入一批更早明细（d-35），下一批窗口 [d-35, d-30) 因而把已汇总、
    # 本批无明细的 d-34 也圈进来。
    _seed_turn(store, op, session["id"], created_at=_shanghai_iso(35), input_tokens=30,
               turn_group="g-imported")
    compact_usage_days(store)

    with store._session() as s:
        tgd_after = int(s.scalar(text("SELECT COUNT(*) FROM usage_turn_group_days")) or 0)
        sess_after = int(s.scalar(text("SELECT COUNT(*) FROM usage_session_days")) or 0)
    # 旧实现：窗口内 d-34 的存在行被删且不重插 → 只剩 2（d-40 与 d-35）。
    assert tgd_after == 3, "已汇总日的轮次存在行不得被批窗口 DELETE 冲掉"
    assert sess_after == 3, "已汇总日的会话存在行不得被批窗口 DELETE 冲掉"
    assert store.usage_overview(days=280)["totals"]["turns"] == 3
    assert store.usage_overview(days=280)["totals"]["sessions"] == 1


def test_跨封闭边界的一轮不被双算() -> None:
    """F2 回归：同一 turn_group 拆出的行横跨封闭日与开放日时，totals.turns 只能算一轮。

    一轮的 turn_group 是客户端按轮铸造的 UUID，compactor 在轮次进行中跑（或长轮
    跨日撞上批边界）会把同一组拆到两侧：汇总侧按 ``usage_turn_group_days`` 计一次、
    raw 侧再计一次。两侧都是 COUNT(DISTINCT)，直接相加就双算——这正是 F2 的复现
    （1 → 2）。读侧按轮次键交集扣掉重复。
    """
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-cmp-f2-")) / "ops")
    op = _op(store)
    ws = store.create_workspace(op, "default")
    session = store.create_session(op, ws, title="s")
    group = "11111111-2222-3333-4444-999999999999"
    # 同一轮两行：一行在封闭日（会被汇总并清理），一行在保留窗口内（仍是 raw）。
    _seed_turn(store, op, session["id"], created_at=_shanghai_iso(40), input_tokens=10,
               turn_group=group)
    _seed_turn(store, op, session["id"], created_at=_shanghai_iso(0), input_tokens=10,
               turn_group=group)

    before = store.operator_usage(op.name, days=280)
    assert before["totals"]["turns"] == 1
    compact_usage_days(store)
    after = store.operator_usage(op.name, days=280)
    assert after["totals"]["turns"] == 1, "跨边界的一轮在两侧各计一次，必须扣回"
    assert store.usage_overview(days=280)["totals"]["turns"] == 1


def test_迁移导入的封闭日汇总在新节点可见() -> None:
    """F1 回归：目标节点没有高水位时，导入的封闭日汇总行也必须读得到。

    高水位是 compactor 的节点级续跑指针，不是账号的读边界。旧实现以高水位为门取
    汇总，新节点（或高水位比源浅的节点）会把导入的汇总整片跳过，用量显示为 0。
    读侧改按保留窗口前沿取汇总后，导入行照常可见。
    """
    import tempfile
    from awb_common.store.models import UsageDailyRow

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-cmp-f1-")) / "ops")
    op = _op(store)
    assert usage_high_water_day(store) is None, "前提：目标节点没推进过高水位"
    old_day = _shanghai_day(90)
    with store._session() as s:
        s.add(
            UsageDailyRow(
                id="uday_import",
                day=old_day,
                operator_id=op.id,
                engine="claude",
                model="claude-x",
                input_tokens=1000,
                output_tokens=100,
                cache_read_tokens=0,
                cache_creation_tokens=0,
                total_cost_usd=1.0,
                turns=1,
                created_at=f"{old_day}T00:00:00+08:00",
            )
        )

    ov = store.operator_usage(op.name, days=280)
    assert ov["totals"]["input_tokens"] == 1000, "导入的封闭日汇总必须可见"
    assert ov["totals"]["output_tokens"] == 100
    # 全局口径同样读得到。
    assert store.usage_overview(days=280)["totals"]["input_tokens"] == 1000
