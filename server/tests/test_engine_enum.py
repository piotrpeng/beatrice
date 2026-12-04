#!/usr/bin/env python3
"""引擎标识的单一真源、session_create 的枚举校验、turns.engine 落库形态。

这三条都不需要 MySQL：枚举校验在写库之前就抛，DDL / 迁移 / INSERT 三处是否同步
可以直接读源码判断——真正跑 SQL 的那部分在 test_resume_and_compact.py。
"""

from __future__ import annotations

import inspect
import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine, inspect as sa_inspect, text

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.engine import (  # noqa: E402
    DEFAULT_ENGINE,
    ENGINE_CLAUDE,
    ENGINE_CODEX,
    VALID_ENGINES,
)
from awb_common.store.base import Store  # noqa: E402
from awb_common.store.models import (  # noqa: E402
    NODE_INDEXES,
    ComplianceDailyRow,
    ComplianceHitRow,
    NodeBase,
    TurnRow,
)
from awb_common.store.schema import SCHEMA_VERSION  # noqa: E402
from awb_common.store.types import AuthContext, Operator, Workspace  # noqa: E402


def _operator_and_workspace() -> tuple[Operator, Workspace]:
    operator = Operator(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root="/data/operators/alice",
        created_at="2026-01-01T00:00:00+08:00",
        active=True,
    )
    workspace = Workspace(
        id="ws_1",
        operator_id="op_1",
        name="default",
        path="/data/operators/alice/workspaces/default",
        created_at="2026-01-01T00:00:00+08:00",
    )
    return operator, workspace


def test_engine_constants_are_single_sourced() -> None:
    """CP 的模型目录与执行节点的会话表判的是同一个 engine，取值只有一份。"""
    assert VALID_ENGINES == (ENGINE_CLAUDE, ENGINE_CODEX)
    assert DEFAULT_ENGINE == ENGINE_CLAUDE

    from awb_cp import model_catalog

    assert model_catalog.VALID_ENGINES is VALID_ENGINES
    assert model_catalog.DEFAULT_ENGINE is DEFAULT_ENGINE


def _sqlite_schema_store(engine):
    store = Store.__new__(Store)
    store.engine = engine
    from awb_common.db import make_sessionmaker

    store._sessionmaker = make_sessionmaker(engine)
    return store


def test_compliance_engine_recovery_normalizes_prior_empty_values() -> None:
    engine = create_engine("sqlite://", future=True)
    NodeBase.metadata.create_all(engine)
    store = _sqlite_schema_store(engine)
    with store._session() as session:
        session.add(
            ComplianceHitRow(
                id="hit_old",
                operator_id="op_old",
                session_id="sess_old",
                engine="",
                category="cyber",
                explanation=None,
                model="m",
                created_at="2026-01-01T00:00:00+08:00",
            )
        )

    store._migrate_compliance_engine_column()

    with store._session() as session:
        assert session.get(ComplianceHitRow, "hit_old").engine == "claude"
    assert ComplianceHitRow.__table__.c.engine.server_default.arg == "claude"
    assert ComplianceDailyRow.__table__.c.engine.server_default.arg == "claude"
    migration = inspect.getsource(Store._migrate_compliance_engine_column)
    assert "MODIFY COLUMN engine" in migration
    assert "DEFAULT 'claude'" in migration


def test_node_rejects_future_schema_before_any_migration() -> None:
    engine = create_engine("sqlite://", future=True)
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE schema_meta (component VARCHAR(64) PRIMARY KEY, "
                "version INTEGER NOT NULL, updated_at VARCHAR(32) NOT NULL)"
            )
        )
        conn.execute(
            text(
                "INSERT INTO schema_meta(component, version, updated_at) "
                "VALUES ('execution-node', :version, 'future')"
            ),
            {"version": SCHEMA_VERSION + 1},
        )
        conn.execute(text("CREATE TABLE approvals (id VARCHAR(64) PRIMARY KEY)"))

    store = _sqlite_schema_store(engine)
    with pytest.raises(RuntimeError, match="unsupported execution-node schema version"):
        store._init_schema()

    with engine.connect() as conn:
        version = conn.scalar(
            text("SELECT version FROM schema_meta WHERE component='execution-node'")
        )
    assert version == SCHEMA_VERSION + 1, "旧 Node 不得把未来版本戳降写"
    assert "approvals" in sa_inspect(engine).get_table_names(), "拒绝必须发生在任何迁移 DDL 前"


def test_existing_table_missing_index_is_restored() -> None:
    engine = create_engine("sqlite://", future=True)
    NodeBase.metadata.create_all(engine)
    with engine.begin() as conn:
        conn.execute(text("DROP INDEX idx_ch_op_created"))
    assert "idx_ch_op_created" not in {
        item["name"] for item in sa_inspect(engine).get_indexes("compliance_hits")
    }

    store = _sqlite_schema_store(engine)
    store._restore_missing_indexes()

    assert "idx_ch_op_created" in {
        item["name"] for item in sa_inspect(engine).get_indexes("compliance_hits")
    }


def test_create_session_rejects_unknown_engine_before_touching_db() -> None:
    """未知 engine 必须在写库之前就抛。不校验的话 "cODEX" 会原样落库，之后每一处
    按 engine == "codex" 分流的判断都静默走进 claude 分支。"""
    store = Store.__new__(Store)  # 不建连接：校验发生在 _session() 之前
    operator, workspace = _operator_and_workspace()

    for bad in ("cODEX", "Claude", "CODEX", "gpt", "", " claude"):
        try:
            store.create_session(operator, workspace, title="t", engine=bad)
        except ValueError as e:
            assert "engine" in str(e), e
        else:  # pragma: no cover
            raise AssertionError(f"engine={bad!r} 应当被拒")


def test_turns_engine_column_declared_migrated_and_written() -> None:
    """turns.engine 三处必须同步：建表 DDL、老库迁移、INSERT 列表。

    少任何一处的失败方式都不是报错：新库有列但从不写值，或老库升级后 INSERT 报
    unknown column。
    """
    column = TurnRow.__table__.c.engine
    assert column.type.length == 64, "turns.engine 是 VARCHAR(64)"
    assert column.nullable is False
    assert column.server_default.arg == "claude", "turns 建表要带 engine 默认值"

    migration = inspect.getsource(Store._migrate_turns_usage_columns)
    assert '"engine"' in migration, "老库升级要补 engine 列"

    record = inspect.getsource(Store.record_usage)
    assert "engine=engine," in record, "INSERT 要带 engine"

    # schema 版本跟着表结构走，DBA 靠它判断某个库到第几版。engine 列在 v4 落地。
    assert SCHEMA_VERSION >= 6


def test_production_sql_matches_python_schema() -> None:
    """建库脚本与 Python 建表必须一致，且这次的列有配套 ALTER。"""
    sql_dir = _SERVER.parent / "deploy" / "production" / "sql"
    init_node = (sql_dir / "init-schema-node.sql").read_text(encoding="utf-8")
    assert init_node.count("engine VARCHAR(64) NOT NULL DEFAULT 'claude'") == 5, (
        "sessions / turns / compliance_hits / usage_daily / compliance_daily 都要有 engine 列"
    )
    # 版本号不再各写各的：直接和 Python 常量对拍，漏改一边就红。
    assert f"'execution-node', {SCHEMA_VERSION}," in init_node

    # 一个发行版区间一个脚本：1.1.0 → 1.2.0 的 Node 表结构变更都在这一份里。
    alter = sql_dir / "alter-node-1.1.0-to-1.2.0.sql"
    assert alter.is_file(), "新增列必须配一份 ALTER 脚本"
    alter_text = alter.read_text(encoding="utf-8")
    assert "ALTER TABLE turns ADD COLUMN engine" in alter_text
    assert "ALTER TABLE compliance_hits ADD COLUMN engine" in alter_text
    assert "compliance_hits ADD COLUMN engine VARCHAR(64) NOT NULL DEFAULT ''claude''" in alter_text
    assert "UPDATE compliance_hits SET engine = 'claude' WHERE engine = ''" in alter_text
    assert "MODIFY COLUMN engine VARCHAR(64) NOT NULL DEFAULT 'claude'" in alter_text
    assert "DEFAULT ''''" not in alter_text, "1.1.0 compliance_hits 历史行必须迁为 claude"
    assert "'execution-node', 6," in alter_text, "1.1.0 → 1.2.0 脚本末尾落到 1.2.0 的 schema 版本 v6"

    # v5 的索引：Python 里声明了，建库脚本和 ALTER 脚本就都得有。少任何一处的
    # 失败方式都不是报错 —— 新库有索引老库没有，报表在老库上悄悄慢十几倍。
    assert "idx_turn_created" in {index.name for index in NODE_INDEXES}
    assert "KEY idx_turn_created (created_at)" in init_node
    assert "CREATE INDEX idx_turn_created ON turns (created_at)" in alter_text


def test_find_session_by_desktop_id_is_gone() -> None:
    """A2 直接删除 title 扫描：旧实现（全量拉会话逐行比对 title 前缀）不允许
    以任何形式残留。"""
    assert not hasattr(Store, "find_session_by_desktop_id")


def test_session_create_requires_engine() -> None:
    """缺 engine 就拒。缺省成 claude 的话，codex 会话会带着 engine='claude' 落库，
    之后每一处按它分流的判断都静默走进 Claude 分支。"""
    from awb_node.rpc import RpcError, RpcRouter

    operator, workspace = _operator_and_workspace()

    class _WorkspaceStore:
        def get_workspace(self, _operator, _key):
            return workspace

        def create_session(self, _operator, _workspace, *, title, engine):
            return {"id": "sess_1", "title": title, "engine": engine}

    router = RpcRouter.__new__(RpcRouter)
    router.store = _WorkspaceStore()  # type: ignore[attr-defined]
    ctx = AuthContext(kind="operator", operator=operator)

    for params in ({"workspace": "default"}, {"workspace": "default", "engine": "  "}):
        try:
            router.session_create(ctx, params)
        except RpcError as e:
            assert e.code == "bad_params", e
        else:  # pragma: no cover
            raise AssertionError(f"缺 engine 应当被拒: {params!r}")

    created = router.session_create(
        ctx, {"workspace": "default", "engine": ENGINE_CODEX}
    )
    assert created["engine"] == ENGINE_CODEX


def test_client_passes_engine_on_session_create() -> None:
    """桌面建 Server 会话行时必须带 engine —— 不带就全落 claude，服务端派生跟着错。"""
    ts = (
        _SERVER.parent
        / "client/apps/desktop/src/main/awb/chatTransport.ts"
    ).read_text(encoding="utf-8")
    assert "'session_create', {" in ts
    create_call = ts.split("'session_create', {", 1)[1].split("})", 1)[0]
    assert "engine," in create_call, "session_create 调用要带 engine"


if __name__ == "__main__":
    test_engine_constants_are_single_sourced()
    test_create_session_rejects_unknown_engine_before_touching_db()
    test_turns_engine_column_declared_migrated_and_written()
    test_production_sql_matches_python_schema()
    test_session_create_requires_engine()
    test_find_session_by_desktop_id_is_gone()
    test_client_passes_engine_on_session_create()
    print("ok")
