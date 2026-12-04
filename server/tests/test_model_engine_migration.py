"""CP schema v5 → v6 → v7 → v8 迁移：模型属性按引擎拆表、分组绑定加 engine、删登记表。

v6 把「一个不分引擎的全局覆盖字典」改成「(engine, model_id) 各一份」；v8 再把模型
登记表整个删掉（模型在不在由当期上游目录回答），分组绑定去掉指向它的外键。这里直接
造一个 v5 的库，跑一次 ControlStore 初始化，再看迁移结果。
"""

from __future__ import annotations

import pytest
from sqlalchemy import create_engine, event, text
from sqlalchemy.pool import StaticPool

from awb_cp.control_store import (
    SCHEMA_VERSION,
    ControlStore,
    ControlStoreError,
    _mysql_fk_to_models,
)


def _v5_sqlite_engine():
    """建一个 schema v5 的 SQLite 库：models 带属性列，分组绑定不带 engine。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )

    @event.listens_for(engine, "connect")
    def _enable_foreign_keys(dbapi_connection, _record) -> None:
        dbapi_connection.execute("PRAGMA foreign_keys=ON")

    with engine.begin() as c:
        c.execute(text(
            "CREATE TABLE models ("
            "id VARCHAR(190) PRIMARY KEY, display_name VARCHAR(256), "
            "origin VARCHAR(32) NOT NULL DEFAULT 'gateway', first_seen_at VARCHAR(40) NOT NULL, "
            "last_seen_at VARCHAR(40), display_name_override VARCHAR(128), context_window INT, "
            "efforts JSON, default_effort VARCHAR(16), "
            "is_oneshot TINYINT(1) NOT NULL DEFAULT 0, updated_at VARCHAR(40) NOT NULL)"
        ))
        c.execute(text(
            "CREATE TABLE model_groups ("
            "id VARCHAR(64) PRIMARY KEY, name VARCHAR(128) NOT NULL, description VARCHAR(512), "
            "created_at VARCHAR(40) NOT NULL, updated_at VARCHAR(40) NOT NULL)"
        ))
        c.execute(text(
            "CREATE TABLE model_group_models ("
            "group_id VARCHAR(64) NOT NULL, model_id VARCHAR(190) NOT NULL, "
            "created_at VARCHAR(40) NOT NULL, PRIMARY KEY (group_id, model_id))"
        ))
        c.execute(text(
            "CREATE TABLE schema_meta ("
            "component VARCHAR(64) PRIMARY KEY, version INT NOT NULL, updated_at VARCHAR(40) NOT NULL)"
        ))
        # 存量：一条探测到的模型带覆盖，一条管理端手工添加的；一个分组绑了一个模型。
        c.execute(text(
            "INSERT INTO models (id, origin, first_seen_at, updated_at, display_name_override, "
            "context_window, is_oneshot) VALUES ('gw-opus','gateway','t','t','旧名',200000,1)"
        ))
        c.execute(text(
            "INSERT INTO models (id, origin, first_seen_at, updated_at, context_window) "
            "VALUES ('hand-added','manual','t','t',128000)"
        ))
        c.execute(text("INSERT INTO model_groups (id,name,description,created_at,updated_at) VALUES ('g1','组一',NULL,'t','t')"))
        c.execute(text("INSERT INTO model_group_models (group_id,model_id,created_at) VALUES ('g1','gw-opus','t')"))
        c.execute(text("INSERT INTO schema_meta VALUES ('control-plane',5,'t')"))
    return engine


def _table_names(engine) -> set[str]:
    with engine.connect() as c:
        return {r[0] for r in c.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))}


def test_v5_to_v8_migrates_overrides_drops_registry() -> None:
    engine = _v5_sqlite_engine()
    store = ControlStore(engine=engine)

    with engine.connect() as c:
        version = c.scalar(text("SELECT version FROM schema_meta WHERE component='control-plane'"))
        group_cols = {r[1] for r in c.execute(text("PRAGMA table_info(model_group_models)"))}
        override_cols = {r[1] for r in c.execute(text("PRAGMA table_info(model_overrides)"))}

    assert version == SCHEMA_VERSION == 14
    # v8：登记表整个删掉
    assert "models" not in _table_names(engine)
    # 分组绑定保留 engine 维度
    assert "engine" in group_cols
    # v8 给 model_overrides 加手工标记列
    assert "is_manual" in override_cols
    # v7 把 model_overrides 上的人工档位列删掉（档位改走探测）。
    assert "efforts" not in override_cols
    assert "default_effort" not in override_cols

    # 存量覆盖搬到 claude 名下，一个字段不丢
    assert store.model_override_map(engine="claude") == {
        "gw-opus": {"display_name": "旧名", "context_window": 200_000, "oneshot": True},
        "hand-added": {"context_window": 128_000, "manual": True},
    }
    # Codex 侧不继承 —— 旧覆盖是 Claude 管理员手工加的
    assert store.model_override_map(engine="codex") == {}

    # 旧绑定原样保留（值就是模型 id 字符串，不再挂外键）
    assert [(g["id"], g["model_ids"]) for g in store.list_model_groups()] == [
        ("g1", {"claude": ["gw-opus"]})
    ]


def test_v8_upgrade_is_idempotent() -> None:
    """升级后再开一次不该重复搬、也不该因 models 已删而报错。"""
    engine = _v5_sqlite_engine()
    first = ControlStore(engine=engine)
    assert first.model_override_map(engine="claude")["gw-opus"]["display_name"] == "旧名"

    second = ControlStore(engine=engine)
    assert second.model_override_map(engine="claude")["gw-opus"]["display_name"] == "旧名"
    assert second.model_override_map(engine="codex") == {}


def test_v8_upgrade_preserves_change_made_after_first_run() -> None:
    """升级后管理员改过的值，再跑一次迁移不能被旧数据盖回去。"""
    engine = _v5_sqlite_engine()
    # 模拟上次启动已经搬过覆盖，管理员随后改名并取消辅助模型；旧 models 仍在。
    from awb_cp import models as control_models

    control_models.ControlBase.metadata.create_all(engine)
    with engine.begin() as c:
        c.execute(text(
            "INSERT INTO model_overrides "
            "(engine,model_id,display_name_override,context_window,is_oneshot,is_manual,updated_at) "
            "VALUES ('claude','gw-opus','新名',200000,0,0,'t')"
        ))

    store = ControlStore(engine=engine)
    assert store.model_override_map(engine="claude")["gw-opus"] == {
        "display_name": "新名",
        "context_window": 200_000,
    }


def test_failed_upgrade_keeps_old_version_and_restarts_from_partial_state(monkeypatch) -> None:
    """破坏性步骤失败时不能 stamp v11；修复原因后重启必须续迁成功。"""
    engine = _v5_sqlite_engine()
    original = ControlStore._upgrade_group_models_to_engine

    def fail_after_override_copy(self) -> None:
        raise ControlStoreError("injected migration failure")

    monkeypatch.setattr(ControlStore, "_upgrade_group_models_to_engine", fail_after_override_copy)
    with pytest.raises(ControlStoreError, match="injected migration failure"):
        ControlStore(engine=engine)

    with engine.connect() as c:
        version = c.scalar(text("SELECT version FROM schema_meta WHERE component='control-plane'"))
        tables = {r[0] for r in c.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))}
        copied = c.execute(
            text(
                "SELECT model_id, context_window, is_manual FROM model_overrides "
                "WHERE engine='claude' ORDER BY model_id"
            )
        ).all()
    assert version == 5
    assert "models" in tables
    assert copied == [("gw-opus", 200_000, 0), ("hand-added", 128_000, 1)]

    monkeypatch.setattr(ControlStore, "_upgrade_group_models_to_engine", original)
    store = ControlStore(engine=engine)
    with engine.connect() as c:
        version = c.scalar(text("SELECT version FROM schema_meta WHERE component='control-plane'"))
    assert version == SCHEMA_VERSION
    assert "models" not in _table_names(engine)
    assert store.model_override_map(engine="claude")["hand-added"] == {
        "context_window": 128_000,
        "manual": True,
    }


def test_future_schema_is_rejected_before_create_all() -> None:
    """旧镜像遇到未来 schema 只能拒绝，不能先补建当前版本的表。"""
    engine = create_engine("sqlite://", future=True)
    with engine.begin() as c:
        c.execute(text(
            "CREATE TABLE schema_meta ("
            "component VARCHAR(64) PRIMARY KEY, version INT NOT NULL, updated_at VARCHAR(40) NOT NULL)"
        ))
        c.execute(text("INSERT INTO schema_meta VALUES ('control-plane', 999, 't')"))
        c.execute(text("CREATE TABLE future_only (id INTEGER PRIMARY KEY)"))

    with pytest.raises(ControlStoreError, match="unsupported control schema version: 999"):
        ControlStore(engine=engine)
    assert _table_names(engine) == {"schema_meta", "future_only"}


def test_mysql_model_fk_lookup_is_scoped_to_current_database() -> None:
    """同实例其他数据库的同名外键不能被误删。"""
    seen: list[str] = []

    class Result:
        @staticmethod
        def scalar():
            return None

    class Connection:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        @staticmethod
        def execute(statement):
            seen.append(str(statement))
            return Result()

    class Engine:
        @staticmethod
        def connect():
            return Connection()

    assert _mysql_fk_to_models(Engine()) is None  # type: ignore[arg-type]
    assert seen and "TABLE_SCHEMA=DATABASE()" in seen[0]


def test_unknown_legacy_models_shape_is_not_dropped() -> None:
    """无法识别的旧 models 表要阻止升级，不能按空数据处理后删表。"""
    engine = create_engine("sqlite://", future=True)
    with engine.begin() as c:
        c.execute(text("CREATE TABLE models (id VARCHAR(190) PRIMARY KEY)"))
        c.execute(text(
            "CREATE TABLE model_groups (id VARCHAR(64) PRIMARY KEY, name VARCHAR(128), "
            "description VARCHAR(512), created_at VARCHAR(40), updated_at VARCHAR(40))"
        ))
        c.execute(text(
            "CREATE TABLE model_group_models (group_id VARCHAR(64), model_id VARCHAR(190), "
            "created_at VARCHAR(40), PRIMARY KEY (group_id, model_id))"
        ))
        c.execute(text(
            "CREATE TABLE users (id VARCHAR(64) PRIMARY KEY, username VARCHAR(128), "
            "display_name VARCHAR(256), password_hash VARCHAR(256), active BOOLEAN, "
            "lifecycle VARCHAR(32), model_group_id VARCHAR(64), created_at VARCHAR(40), "
            "updated_at VARCHAR(40))"
        ))
        c.execute(text(
            "CREATE TABLE schema_meta (component VARCHAR(64) PRIMARY KEY, version INT, updated_at VARCHAR(40))"
        ))
        c.execute(text("INSERT INTO schema_meta VALUES ('control-plane', 5, 't')"))
        c.execute(text("INSERT INTO models VALUES ('keep-me')"))

    with pytest.raises(ControlStoreError, match="expected origin or legacy override columns"):
        ControlStore(engine=engine)
    with engine.connect() as c:
        assert c.scalar(text("SELECT id FROM models")) == "keep-me"
        assert c.scalar(text("SELECT version FROM schema_meta")) == 5


def test_fresh_store_has_engine_dimension_and_no_registry() -> None:
    """全新库直接就是本版：没有登记表，覆盖表主键带 engine。"""
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool, future=True)
    store = ControlStore(engine=engine)
    with engine.connect() as c:
        pk = [r[1] for r in c.execute(text("PRAGMA table_info(model_overrides)")) if r[5]]
    assert pk == ["engine", "model_id"]
    assert "models" not in _table_names(engine)

    group = store.create_model_group(name="g")
    # 绑定不再要求「模型已登记」：目录里此刻有什么由上游决定。
    updated = store.set_model_group_models(group["id"], {"codex": ["gw-opus"]})
    assert updated["model_ids"] == {"codex": ["gw-opus"]}


def test_group_binding_rejects_unknown_engine() -> None:
    """拼错引擎名要报错，不能静默存成一个空分组。"""
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool, future=True)
    store = ControlStore(engine=engine)
    group = store.create_model_group(name="g")
    with pytest.raises(ValueError):
        store.set_model_group_models(group["id"], {"claud": ["gw-opus"]})


def test_legacy_group_shape_is_migrated_at_startup() -> None:
    """升级前写进 runtime.config 的分组是旧形状 {gid: [id]}。

    控制面启动时迁一次：补成两个引擎都有，等价于升级前的语义；迁完再迁是空操作。
    """
    from pathlib import Path
    from awb_common.config import Settings
    from awb_cp.service import ControlPlaneService
    from test_control_plane import sqlite_control_store
    import tempfile

    store = sqlite_control_store()
    with tempfile.TemporaryDirectory() as tmp:
        settings = Settings(role="control-plane", data_dir=Path(tmp), admin_token="t")
        service = ControlPlaneService(store=store, signer=None, settings=settings)  # type: ignore[arg-type]
        # 先走真实 bootstrap 生成一份完整配置，再把分组改成升级前的旧形状
        current = service.runtime_config()
        current["settings"]["model_groups"] = {"g1": ["gw-opus"], "g2": {"codex": ["gw-5"]}}
        store.set_platform_setting("runtime.config", current, updated_by="bootstrap")
        assert service.migrate_stored_runtime_config() is True
        assert service.migrate_stored_runtime_config() is False

    settings_out = store.get_platform_setting("runtime.config")["settings"]
    assert settings_out["model_groups"] == {
        "g1": {"claude": ["gw-opus"], "codex": ["gw-opus"]},
        "g2": {"codex": ["gw-5"]},
    }


def test_legacy_session_policy_keys_migrate_to_idle_ms(tmp_path: Path) -> None:
    """存量 runtime.config 里的会话策略键在控制面启动时迁到 sessions_idle_ms。

    ccmgr_session_idle_ms 改名过来；条数上限（ccmgr_max_live_sessions /
    sessions_max_live）和回收间隔已删，直接丢弃。这是升级路径，必须验。
    """
    from awb_common.config import Settings
    from awb_cp.service import ControlPlaneService
    from test_control_plane import sqlite_control_store

    store = sqlite_control_store()
    settings = Settings(role="control-plane", data_dir=tmp_path, admin_token="t")
    service = ControlPlaneService(store=store, signer=None, settings=settings)  # type: ignore[arg-type]

    current = service.runtime_config()
    current["settings"].pop("sessions_idle_ms", None)
    current["settings"]["ccmgr_session_idle_ms"] = 900_000
    current["settings"]["ccmgr_max_live_sessions"] = 11
    current["settings"]["sessions_max_live"] = 8
    current["settings"]["ccmgr_idle_reap_interval_ms"] = 30_000
    store.set_platform_setting("runtime.config", current, updated_by="bootstrap")

    assert service.migrate_stored_runtime_config() is True
    out = service.runtime_config()["settings"]
    assert out["sessions_idle_ms"] == 900_000
    for stale in (
        "ccmgr_session_idle_ms",
        "ccmgr_max_live_sessions",
        "sessions_max_live",
        "ccmgr_idle_reap_interval_ms",
        "sessions_reap_interval_ms",
    ):
        assert stale not in out
    policy = service.platform_settings()["session_policy"]
    assert policy["idle_ms"] == 900_000
    assert "max_live" not in policy


def test_runtime_config_without_idle_key_gets_default(tmp_path: Path) -> None:
    """9 月之后的存量配置里只有 sessions_max_live、没有空闲键：启动迁移补 30 分钟默认值，
    否则管理端显示为空、保存时过不了校验。"""
    from awb_common.config import Settings
    from awb_cp.service import ControlPlaneService
    from test_control_plane import sqlite_control_store

    store = sqlite_control_store()
    settings = Settings(role="control-plane", data_dir=tmp_path, admin_token="t")
    service = ControlPlaneService(store=store, signer=None, settings=settings)  # type: ignore[arg-type]

    current = service.runtime_config()
    current["settings"].pop("sessions_idle_ms", None)
    current["settings"]["sessions_max_live"] = 8
    store.set_platform_setting("runtime.config", current, updated_by="bootstrap")

    service.migrate_stored_runtime_config()
    out = service.runtime_config()["settings"]
    assert out["sessions_idle_ms"] == 1_800_000
    assert "sessions_max_live" not in out
    service.update_runtime_settings({"upload_max_bytes": out["upload_max_bytes"]})
