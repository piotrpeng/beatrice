#!/usr/bin/env python3
"""Unit tests for Claude resume-id validation and usage persistence."""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

from sqlalchemy import text

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.resume_id import (  # noqa: E402
    is_real_claude_resume_id,
    normalize_claude_resume_id,
)
from awb_common.store.usage import INTERNAL_ONESHOT_SOURCE  # noqa: E402
from test_mysql_util import store_for_test  # noqa: E402


def test_fake_resume_prefix_rejected() -> None:
    assert is_real_claude_resume_id("resume_abc123") is False
    assert normalize_claude_resume_id("resume_abc123") is None
    assert is_real_claude_resume_id("") is False
    assert is_real_claude_resume_id(None) is False
    assert is_real_claude_resume_id("  ") is False
    assert is_real_claude_resume_id("awb:sess_deadbeef") is False
    assert is_real_claude_resume_id("<pending>") is False
    assert is_real_claude_resume_id("usage:desktop-id") is False
    assert is_real_claude_resume_id("new") is False


def test_real_resume_accepted() -> None:
    resume_id = "01234567-89ab-cdef-0123-456789abcdef"
    assert is_real_claude_resume_id(resume_id) is True
    assert normalize_claude_resume_id(f"  {resume_id}  ") == resume_id


def test_record_usage_persists_claude_resume() -> None:
    tmp = Path(tempfile.mkdtemp(prefix="awb-usage-resume-"))
    store = store_for_test(tmp / "ops")
    operator = store.create_operator("bob", "Bob")
    store.create_workspace(operator, "default")
    sess = store.create_session(operator, store.list_workspaces(operator)[0], title="resume")
    resume_id = "11111111-2222-3333-4444-555555555555"
    row = store.record_usage(
        operator,
        input_tokens=10,
        output_tokens=3,
        session_id=sess["id"],
        resume_id=resume_id,
        source="cc-mgr",
    )
    assert row["resume_id"] == resume_id
    session = store.get_session(operator, row["session_id"])
    assert session is not None
    assert session["resume_id"] == resume_id

    next_resume_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    next_row = store.record_usage(
        operator,
        input_tokens=1,
        output_tokens=1,
        session_id=sess["id"],
        resume_id=next_resume_id,
    )
    assert next_row["session_id"] == row["session_id"]
    next_session = store.get_session(operator, next_row["session_id"])
    assert next_session is not None
    assert next_session["resume_id"] == next_resume_id


def test_record_usage_engine_follows_bound_session_and_aux_engine() -> None:
    """engine 不再有「缺省成 claude」：用户轮从绑定的会话行派生（服务端唯一真源，
    不听客户端），辅助调用没有会话行可派生、必须由调用方显式给，缺了直接拒绝。

    A2 删除 desktop_session_id 参数：过去 codex 上报靠 title 里的桌面 id 找会话，
    现在两引擎都直接上报 sess_*，绑定不到一律拒绝记账。
    """
    tmp = Path(tempfile.mkdtemp(prefix="awb-usage-engine-"))
    store = store_for_test(tmp / "ops")
    operator = store.create_operator("carol", "Carol")
    ws = store.create_workspace(operator, "default")

    claude_sess = store.create_session(operator, ws, title="cc", engine="claude")
    default_row = store.record_usage(
        operator, input_tokens=1, output_tokens=1, session_id=claude_sess["id"],
        source="cc-mgr",
    )
    default_session = store.get_session(operator, default_row["session_id"])
    assert default_session is not None
    assert default_session["engine"] == "claude"

    codex_sess = store.create_session(operator, ws, title="cx", engine="codex")
    codex_row = store.record_usage(
        operator,
        input_tokens=5,
        output_tokens=2,
        session_id=codex_sess["id"],
        source="cc-mgr",
    )
    codex_session = store.get_session(operator, codex_row["session_id"])
    assert codex_session is not None
    assert codex_session["engine"] == "codex"

    # turns 自己也要带 engine：管理端拆 token 归属不该被迫 join sessions 或解析 note。
    assert default_row["engine"] == "claude"
    assert codex_row["engine"] == "codex"
    with store._session() as s:  # noqa: SLF001 — 直接读列，验的就是落库形态
        by_id = dict(
            s.execute(
                text("SELECT id, engine FROM turns WHERE id IN (:a, :b)"),
                {"a": default_row["turn_id"], "b": codex_row["turn_id"]},
            ).all()
        )
    assert by_id[default_row["turn_id"]] == "claude"
    assert by_id[codex_row["turn_id"]] == "codex"

    # 用户轮缺 session_id：拒绝，不进任何兜底桶。
    import pytest as _pytest

    with _pytest.raises(ValueError, match="session_id is required"):
        store.record_usage(operator, input_tokens=1, source="cc-mgr")

    # 绑定不到的会话：拒绝。
    with _pytest.raises(ValueError, match="not found"):
        store.record_usage(
            operator, input_tokens=1, session_id="sess_missing", source="cc-mgr"
        )

    # 辅助调用（内部来源）带 engine：落 (operator, source) 合成桶。
    aux_row = store.record_usage(
        operator, input_tokens=3, source=INTERNAL_ONESHOT_SOURCE, engine="codex"
    )
    assert aux_row["engine"] == "codex"
    aux_session = store.get_session(operator, aux_row["session_id"])
    assert aux_session is not None
    assert aux_session["title"] == "usage:oneshot"

    # 同 (operator, source) 的辅助调用复用同一个合成桶。
    aux_row2 = store.record_usage(
        operator, input_tokens=2, source=INTERNAL_ONESHOT_SOURCE, engine="claude"
    )
    assert aux_row2["session_id"] == aux_row["session_id"]
    assert aux_row2["engine"] == "claude"

    # 辅助调用缺 engine：拒绝，绝不默认成 claude。
    with _pytest.raises(ValueError, match="engine is required"):
        store.record_usage(operator, input_tokens=1, source=INTERNAL_ONESHOT_SOURCE)


def test_create_session_rejects_unknown_engine() -> None:
    """engine 不校验的话 "cODEX" 会原样落库，之后每处按 engine == "codex" 分流的
    判断都静默走进 claude 分支——不报错，只是全程用错引擎。"""
    tmp = Path(tempfile.mkdtemp(prefix="awb-engine-enum-"))
    store = store_for_test(tmp / "ops")
    operator = store.create_operator("dave", "Dave")
    ws = store.create_workspace(operator, "default")

    for bad in ("cODEX", "Claude", "gpt", ""):
        try:
            store.create_session(operator, ws, title="t", engine=bad)
        except ValueError as e:
            assert "engine" in str(e)
        else:  # pragma: no cover
            raise AssertionError(f"engine={bad!r} 应当被拒")

    for good in ("claude", "codex"):
        row = store.create_session(operator, ws, title="t", engine=good)
        assert row["engine"] == good


def test_compliance_engine_column_migration_skips_modify_once_already_correct() -> None:
    """compliance_hits.engine 一旦是 NOT NULL DEFAULT 'claude'，下一次进程启动
    不该再对它跑一次 MODIFY COLUMN——那是一条即使列定义没变、InnoDB 上也可能
    触发表重建或元数据锁的 DDL，没必要每次启动都来一遍。"""
    from sqlalchemy import event

    from awb_common.db import make_engine, make_sessionmaker
    from awb_common.store.base import Store
    from test_mysql_util import mysql_from_env, wait_mysql

    cfg = mysql_from_env()
    wait_mysql(cfg, timeout=90.0)

    # 先正常构造一次，把表建好、迁移跑完——模拟已经上线过、迁移已生效的库。
    tmp = Path(tempfile.mkdtemp(prefix="awb-compliance-migrate-"))
    store_for_test(tmp / "ops")

    # 模拟进程重启：新连接、新 Store，对着同一张已经迁移过的表再跑一次
    # _init_schema，盯的是这一次还会不会再发 MODIFY COLUMN。
    engine2 = make_engine(cfg)
    statements: list[str] = []

    @event.listens_for(engine2, "before_cursor_execute")
    def _capture(conn, cursor, statement, parameters, context, executemany):  # noqa: ANN001
        statements.append(statement)

    store2 = Store.__new__(Store)
    store2.mysql = cfg
    store2.operators_root = tmp / "ops2"
    store2.operators_root.mkdir(parents=True, exist_ok=True)
    store2.engine = engine2
    store2._sessionmaker = make_sessionmaker(engine2)
    store2._init_schema()

    modify_stmts = [s for s in statements if "MODIFY COLUMN engine" in s]
    assert modify_stmts == [], modify_stmts


if __name__ == "__main__":
    test_fake_resume_prefix_rejected()
    test_real_resume_accepted()
    test_record_usage_persists_claude_resume()
    test_record_usage_engine_follows_bound_session_and_aux_engine()
    print("ok")
