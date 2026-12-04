"""模型 id 的 `[1m]` 路由后缀：写侧剥掉，读侧归组。

Claude Code 按目录窗口给模型串加 `[1m]`（窗口 ≥1M 才带），而同一轮里主线与子代理的
请求可以一个带、一个不带。于是同一个模型在 turns 表里存成两种写法，管理端「模型消耗」
按原串分组就把它拆成两行——同一个模型的 token 与费用分列两处，看起来像两个模型。

这里钉住两件事：写侧不再制造新的两种写法；读侧把已有的两种写法并回一行（免迁移），
同时**不误伤** `-YYYYMMDD` 这种日期别名——那是另一个模型，不是同一种写法的两种拼法。
"""

from __future__ import annotations

import tempfile
from pathlib import Path

import pytest

from awb_common.store.models import TurnRow
from awb_common.store.types import _now, new_id
from awb_common.store.usage import USER_TURN_SOURCE, normalize_model_id, usage_note
from test_mysql_util import store_for_test


def _insert_raw_turn(
    store,
    operator,
    *,
    model: str | None,
    input_tokens: int = 0,
    output_tokens: int = 0,
    cache_read_tokens: int = 0,
    turn_group: str | None = None,
):
    """直接写一行 turns，绕开 record_usage 的写侧归一。

    存量库里带着后缀的行就是这么来的；读侧能不能把它们并回一行，只能这么测。
    """
    session = store.list_sessions(operator)[0]
    with store._session() as s:
        s.add(
            TurnRow(
                id=new_id("turn_"),
                session_id=session["id"],
                operator_id=operator.id,
                status="done",
                note=usage_note(USER_TURN_SOURCE),
                created_at=_now(),
                finished_at=_now(),
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cache_read_tokens=cache_read_tokens,
                cache_creation_tokens=0,
                total_cost_usd=None,
                model=model,
                turn_group=turn_group,
                engine="claude",
            )
        )


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("grok-4.6[1m]", "grok-4.6"),
        ("deepseek-v4.1-flash[1m]", "deepseek-v4.1-flash"),
        ("claude-opus-4-8[1m]", "claude-opus-4-8"),
        ("  grok-4.6[1m]  ", "grok-4.6"),
        ("grok-4.6", "grok-4.6"),
        # 日期别名是另一个模型，不是同一种写法的两种拼法。
        ("deepseek-v4-flash-0731", "deepseek-v4-flash-0731"),
        # 点号/连字符同样是模型名的一部分，绝不能归一。
        ("deepseek-v4.1-flash", "deepseek-v4.1-flash"),
        # 只剥**尾部**的后缀：中间的方括号段是别名本身的一部分。
        ("foo[1m]-bar", "foo[1m]-bar"),
        ("", "unknown"),
        (None, "unknown"),
    ],
)
def test_normalize_model_id(raw: str | None, expected: str) -> None:
    assert normalize_model_id(raw) == expected


def test_record_usage_strips_suffix_on_write() -> None:
    """写侧落库前剥后缀：新行不再制造新的两种写法。"""
    tmp = Path(tempfile.mkdtemp(prefix="awb-usage-suffix-"))
    store = store_for_test(tmp / "ops")
    operator = store.create_operator("bob", "Bob")
    store.create_workspace(operator, "default")
    sess = store.create_session(operator, store.list_workspaces(operator)[0], title="sfx")
    row = store.record_usage(
        operator,
        input_tokens=10,
        output_tokens=3,
        model="deepseek-v4.1-flash[1m]",
        session_id=sess["id"],
        source="cc-mgr",
    )
    assert row["model"] == "deepseek-v4.1-flash"
    assert store.operator_usage("bob", days=7)["models"][0]["model"] == "deepseek-v4.1-flash"


def test_read_side_merges_both_spellings_without_migration() -> None:
    """库里已有的两种写法并回一行——这是不给存量数据做回填的依据。

    老行原样留着（不 UPDATE），读侧归一后仍是**一行**：token 相加、行数不为二。
    """
    tmp = Path(tempfile.mkdtemp(prefix="awb-usage-merge-"))
    store = store_for_test(tmp / "ops")
    operator = store.create_operator("bob", "Bob")
    store.create_workspace(operator, "default")
    store.create_session(operator, store.list_workspaces(operator)[0], title="merge")
    _insert_raw_turn(store, operator, model="deepseek-v4.1-flash", input_tokens=100, output_tokens=1)
    _insert_raw_turn(store, operator, model="deepseek-v4.1-flash[1m]", input_tokens=400, output_tokens=2)

    usage = store.operator_usage("bob", days=7)
    rows = [r for r in usage["models"] if r["model"].startswith("deepseek-v4.1-flash")]
    assert len(rows) == 1, rows
    assert rows[0]["model"] == "deepseek-v4.1-flash"
    assert rows[0]["total_tokens"] == 503
    assert rows[0]["turns"] == 2


def test_date_alias_is_a_different_model() -> None:
    """`-0731` 这类日期别名不能被归一吃掉：它是另一个模型，不是同一种写法。"""
    tmp = Path(tempfile.mkdtemp(prefix="awb-usage-alias-"))
    store = store_for_test(tmp / "ops")
    operator = store.create_operator("bob", "Bob")
    store.create_workspace(operator, "default")
    store.create_session(operator, store.list_workspaces(operator)[0], title="alias")
    _insert_raw_turn(store, operator, model="deepseek-v4-flash", input_tokens=1)
    _insert_raw_turn(store, operator, model="deepseek-v4-flash-0731", input_tokens=2)

    usage = store.operator_usage("bob", days=7)
    names = {r["model"] for r in usage["models"] if r["model"].startswith("deepseek-v4-flash")}
    assert names == {"deepseek-v4-flash", "deepseek-v4-flash-0731"}, names


def test_same_turn_reported_under_both_spellings_counts_once() -> None:
    """同一轮里 SDK 两种写法各报一条：轮次必须算一轮，token 相加。

    这是**读侧必须走 SQL 归一**的理由：`turns` 是 COUNT(DISTINCT turn_group)，
    取回 Python 再合并会把同一轮数成两轮。
    """
    tmp = Path(tempfile.mkdtemp(prefix="awb-usage-turn-"))
    store = store_for_test(tmp / "ops")
    operator = store.create_operator("bob", "Bob")
    store.create_workspace(operator, "default")
    store.create_session(operator, store.list_workspaces(operator)[0], title="turn")
    turn_group = "aaaaaaaa-1111-2222-3333-444444444444"
    _insert_raw_turn(
        store,
        operator,
        model="deepseek-v4.1-flash",
        cache_read_tokens=512,
        output_tokens=169,
        turn_group=turn_group,
    )
    _insert_raw_turn(
        store,
        operator,
        model="deepseek-v4.1-flash[1m]",
        cache_read_tokens=41088,
        output_tokens=172,
        turn_group=turn_group,
    )

    usage = store.operator_usage("bob", days=7)
    rows = [r for r in usage["models"] if r["model"].startswith("deepseek-v4.1-flash")]
    assert len(rows) == 1, rows
    assert rows[0]["turns"] == 1, "同一 turn_group 的两种写法只能算一轮"
    assert rows[0]["total_tokens"] == 41941
