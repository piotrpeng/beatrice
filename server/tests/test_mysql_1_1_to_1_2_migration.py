"""Real-MySQL release gate for the 1.1.0 -> 1.2.0 schema upgrade.

The fixtures are exact copies of the CP v5 and Node v3 production schemas from
commit 853ac95a9. Tests never read Git history: they build disposable databases
from those files, seed representative 1.1.0 rows, run the shipped ALTER twice,
and then let the current stores take ownership.
"""

from __future__ import annotations

import hashlib
import os
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

import pymysql
import pytest
from pymysql.constants import CLIENT

from awb_common.db import MysqlConfig
from awb_common.store.base import Store
from awb_common.store.schema import SCHEMA_VERSION as NODE_SCHEMA_VERSION
from awb_cp.control_store import SCHEMA_VERSION as CONTROL_SCHEMA_VERSION
from awb_cp.control_store import ControlStore
from test_mysql_util import mysql_from_env, unique_db_name

_REPO = Path(__file__).resolve().parents[2]
_FIXTURES = Path(__file__).resolve().parent / "fixtures" / "mysql-1.1.0"
_SQL_DIR = _REPO / "deploy" / "production" / "sql"

_FIXTURE_SHA256 = {
    "init-schema-control.sql": "1fac9561158a73d5e81d7a3bed8580270644b92dd809489229313b9203f4e0a2",
    "init-schema-node.sql": "897673e6fe1fb5cd979a30eb71df005634ac8dc825e56e6d7e8e78851b647b23",
}


@contextmanager
def _temporary_database(prefix: str) -> Iterator[MysqlConfig]:
    base = mysql_from_env()
    database = unique_db_name(prefix)
    admin = MysqlConfig.from_parts(
        host=base.host,
        port=base.port,
        user=os.environ.get("MYSQL_ROOT_USER", "root"),
        password=os.environ.get("MYSQL_ROOT_PASSWORD", "awbroot"),
        database=database,
        ssl_ca=base.ssl_ca,
        ssl_cert=base.ssl_cert,
        ssl_key=base.ssl_key,
        ssl_verify_identity=base.ssl_verify_identity,
    )
    server_kwargs = admin.connect_kwargs(database="")
    server_kwargs.pop("database", None)
    connection = pymysql.connect(**server_kwargs)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                f"CREATE DATABASE `{database}` "
                "CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
            )
        connection.commit()
    finally:
        connection.close()

    try:
        yield admin
    finally:
        connection = pymysql.connect(**server_kwargs)
        try:
            with connection.cursor() as cursor:
                cursor.execute(f"DROP DATABASE IF EXISTS `{database}`")
            connection.commit()
        finally:
            connection.close()


def _connect(config: MysqlConfig):
    kwargs = config.connect_kwargs()
    kwargs["client_flag"] = CLIENT.MULTI_STATEMENTS
    return pymysql.connect(**kwargs)


def _run_sql_file(config: MysqlConfig, path: Path) -> None:
    connection = _connect(config)
    try:
        with connection.cursor() as cursor:
            cursor.execute(path.read_text(encoding="utf-8"))
            while cursor.nextset():
                pass
        connection.commit()
    finally:
        connection.close()


def _fetch_one(config: MysqlConfig, sql: str) -> dict:
    connection = _connect(config)
    try:
        with connection.cursor() as cursor:
            cursor.execute(sql)
            row = cursor.fetchone()
        assert row is not None
        return row
    finally:
        connection.close()


def _fetch_all(config: MysqlConfig, sql: str) -> list[dict]:
    connection = _connect(config)
    try:
        with connection.cursor() as cursor:
            cursor.execute(sql)
            return list(cursor.fetchall())
    finally:
        connection.close()


def _table_names(config: MysqlConfig) -> set[str]:
    return {
        row["TABLE_NAME"]
        for row in _fetch_all(
            config,
            "SELECT TABLE_NAME FROM information_schema.TABLES "
            f"WHERE TABLE_SCHEMA = '{config.database}'",
        )
    }


def _columns(config: MysqlConfig, table: str) -> set[str]:
    return {
        row["COLUMN_NAME"]
        for row in _fetch_all(
            config,
            "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
            f"WHERE TABLE_SCHEMA = '{config.database}' AND TABLE_NAME = '{table}'",
        )
    }


def _indexes(config: MysqlConfig, table: str) -> set[str]:
    return {
        row["INDEX_NAME"]
        for row in _fetch_all(
            config,
            "SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS "
            f"WHERE TABLE_SCHEMA = '{config.database}' AND TABLE_NAME = '{table}'",
        )
    }


def _seed_control_v5(config: MysqlConfig) -> None:
    connection = _connect(config)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "INSERT INTO nodes "
                "(id,name,public_url,status,server_version,last_heartbeat_at,metadata_json,"
                "desired_config_revision,applied_config_revision,config_sync_status,"
                "config_sync_error,config_applied_at,created_at,updated_at) VALUES "
                "('node_old','Node Old','https://node-old.example','online','1.1.0',"
                "'2026-01-05T00:00:00Z','{\"cpu\":4}',8,7,'pending','waiting',NULL,"
                "'2025-12-01T00:00:00Z','2026-01-05T00:00:00Z')"
            )
            cursor.executemany(
                "INSERT INTO models "
                "(id,display_name,origin,first_seen_at,last_seen_at,display_name_override,"
                "context_window,efforts,default_effort,is_oneshot,updated_at) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                [
                    (
                        "claude-ordinary",
                        "Claude Ordinary",
                        "gateway",
                        "2025-11-01T00:00:00Z",
                        "2026-01-10T00:00:00Z",
                        "Ordinary Override",
                        200_000,
                        '["low","high"]',
                        "high",
                        1,
                        "2026-01-10T00:00:00Z",
                    ),
                    (
                        "claude-manual",
                        "Claude Manual",
                        "manual",
                        "2025-11-02T00:00:00Z",
                        None,
                        "Manual Override",
                        128_000,
                        None,
                        None,
                        0,
                        "2026-01-11T00:00:00Z",
                    ),
                    (
                        "claude-plain",
                        "Claude Plain",
                        "subscription",
                        "2025-11-03T00:00:00Z",
                        "2026-01-12T00:00:00Z",
                        None,
                        None,
                        None,
                        None,
                        0,
                        "2026-01-12T00:00:00Z",
                    ),
                ],
            )
            cursor.execute(
                "INSERT INTO model_groups (id,name,description,created_at,updated_at) VALUES "
                "('group_old','Legacy Group','preserve me','2025-12-01T00:00:00Z',"
                "'2026-01-01T00:00:00Z')"
            )
            cursor.executemany(
                "INSERT INTO model_group_models (group_id,model_id,created_at) VALUES (%s,%s,%s)",
                [
                    ("group_old", "claude-ordinary", "2026-01-01T00:00:00Z"),
                    ("group_old", "claude-manual", "2026-01-02T00:00:00Z"),
                ],
            )
            cursor.executemany(
                "INSERT INTO users "
                "(id,username,display_name,password_hash,active,lifecycle,model_group_id,"
                "created_at,updated_at) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                [
                    (
                        "user_old",
                        "alice",
                        "Alice Old",
                        "scrypt:preserved",
                        1,
                        "active",
                        "group_old",
                        "2025-12-02T00:00:00Z",
                        "2026-01-02T00:00:00Z",
                    ),
                    (
                        "user_no_session",
                        "bob",
                        "Bob Old",
                        "scrypt:bob",
                        0,
                        "suspended",
                        None,
                        "2025-12-03T00:00:00Z",
                        "2026-01-03T00:00:00Z",
                    ),
                ],
            )
            cursor.execute(
                "INSERT INTO user_node_assignments "
                "(user_id,node_id,revision,assigned_at,updated_at) VALUES "
                "('user_old','node_old',4,'2025-12-04T00:00:00Z','2026-01-04T00:00:00Z')"
            )
            cursor.execute(
                "INSERT INTO node_credentials "
                "(id,node_id,credential_hash,created_at,last_used_at,revoked_at) VALUES "
                "('cred_old','node_old',%s,'2025-12-05T00:00:00Z',"
                "'2026-01-05T00:00:00Z',NULL)",
                ("c" * 64,),
            )
            cursor.executemany(
                "INSERT INTO control_sessions "
                "(id,user_id,token_hash,expires_at,created_at,refreshed_at,revoked_at) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s)",
                [
                    (
                        "session_early",
                        "user_old",
                        "a" * 64,
                        "2099-01-01T00:00:00Z",
                        "2026-01-10T08:00:00Z",
                        None,
                        None,
                    ),
                    (
                        "session_refreshed",
                        "user_old",
                        "b" * 64,
                        "2099-01-01T00:00:00Z",
                        "2026-02-10T08:00:00Z",
                        "2026-03-11T09:30:00Z",
                        None,
                    ),
                    (
                        "session_late",
                        "user_old",
                        "d" * 64,
                        "2099-01-01T00:00:00Z",
                        "2026-03-01T08:00:00Z",
                        None,
                        None,
                    ),
                ],
            )
            cursor.execute(
                "INSERT INTO platform_settings (setting_key,value_json,updated_at,updated_by) "
                "VALUES ('legacy.keep','{\"enabled\":true}','2026-01-06T00:00:00Z','admin')"
            )
        connection.commit()
    finally:
        connection.close()


def _seed_node_v3(config: MysqlConfig) -> None:
    connection = _connect(config)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "INSERT INTO operators "
                "(id,name,display_name,personal_root,created_at,active,unix_user,unix_uid,unix_gid,"
                "home_dir,credential_mode,lifecycle,created_unix,workspace_quota_bytes,token_quota_5h,"
                "updated_at,model_group_id) VALUES "
                "('op_old','operator-stable-id','Alice Node','/data/operators/alice',"
                "'2025-12-01T00:00:00+08:00',1,'awb_alice',12001,12001,"
                "'/data/operators/alice/home','operator_env','active',1,987654321,456789,"
                "'2026-01-01T00:00:00+08:00','group_old')"
            )
            cursor.execute(
                "INSERT INTO workspaces (id,operator_id,name,path,created_at) VALUES "
                "('ws_old','op_old','legacy','/data/operators/alice/workspaces/legacy',"
                "'2025-12-02T00:00:00+08:00')"
            )
            cursor.execute(
                "INSERT INTO sessions "
                "(id,operator_id,workspace_id,title,engine,resume_id,status,created_at,updated_at) VALUES "
                "('sess_old','op_old','ws_old','Preserved session','claude','resume-old','idle',"
                "'2025-12-03T00:00:00+08:00','2026-01-03T00:00:00+08:00')"
            )
            cursor.execute(
                "INSERT INTO turns "
                "(id,session_id,operator_id,status,note,created_at,finished_at,input_tokens,"
                "output_tokens,cache_read_tokens,cache_creation_tokens,total_cost_usd,model,turn_group) "
                "VALUES ('turn_old','sess_old','op_old','done','legacy usage note',"
                "'2026-01-04T01:02:03+08:00','2026-01-04T01:03:04+08:00',123456,7890,"
                "4567,890,12.345678,'claude-sonnet-4','turn_group_old')"
            )
            cursor.execute(
                "INSERT INTO compliance_hits "
                "(id,operator_id,session_id,category,explanation,model,created_at) VALUES "
                "('hit_old','op_old','sess_old','cyber','preserve explanation',"
                "'claude-sonnet-4','2026-01-04T01:03:05+08:00')"
            )
            cursor.execute(
                "INSERT INTO platform_settings (setting_key,value_json,updated_at,updated_by) "
                "VALUES ('legacy.keep','{\"enabled\":true}','2026-01-05T00:00:00+08:00','node')"
            )
        connection.commit()
    finally:
        connection.close()


def test_frozen_1_1_0_schema_fixtures_match_release_commit() -> None:
    for name, expected in _FIXTURE_SHA256.items():
        actual = hashlib.sha256((_FIXTURES / name).read_bytes()).hexdigest()
        assert actual == expected, f"{name} no longer matches commit 853ac95a9"


def test_control_v5_to_current_preserves_existing_data(tmp_path: Path) -> None:
    with _temporary_database("kwork_migration_cp") as config:
        _run_sql_file(config, _FIXTURES / "init-schema-control.sql")
        _seed_control_v5(config)

        # 1.2.0 ~ 1.3.0 的 CP 表结构没变，接着跑 1.3.0 → 1.4.0；每份都跑两遍验可重入。
        for alter in (
            _SQL_DIR / "alter-control-1.1.0-to-1.2.0.sql",
            _SQL_DIR / "alter-control-1.3.0-to-1.4.0.sql",
            _SQL_DIR / "alter-control-1.4.0-to-1.5.0.sql",
        ):
            _run_sql_file(config, alter)
            _run_sql_file(config, alter)
        store = ControlStore(config)
        try:
            assert _fetch_one(
                config,
                "SELECT version FROM schema_meta WHERE component='control-plane'",
            )["version"] == CONTROL_SCHEMA_VERSION
            # team_* 是 1.5.0 的 Team 模式新表，由 test_team_schema_sql 对账；这里只核对原有的表
            assert {t for t in _table_names(config) if not t.startswith("team_")} == {
                "schema_meta",
                "nodes",
                "model_overrides",
                "model_groups",
                "model_group_models",
                "users",
                "user_node_assignments",
                "operator_migrations",
                "node_credentials",
                "node_registrations",
                "platform_settings",
                "space_cleanup_orders",
                "token_quota_resets",
                "solo_webhooks",
                "solo_webhook_deliveries",
                "feedback_updates",
            }
            assert "models" not in _table_names(config)
            assert "control_sessions" not in _table_names(config)
            assert _columns(config, "model_overrides") == {
                "engine",
                "model_id",
                "display_name_override",
                "context_window",
                "is_oneshot",
                "is_manual",
                "custom_efforts",
                "updated_at",
            }
            assert {
                "PRIMARY",
                "idx_control_model_overrides_oneshot",
            } <= _indexes(config, "model_overrides")
            assert {
                "PRIMARY",
                "idx_control_model_group_models_model",
            } <= _indexes(config, "model_group_models")
            assert {
                "PRIMARY",
                "idx_control_migrations_user",
                "idx_control_migrations_state",
            } <= _indexes(config, "operator_migrations")

            overrides = _fetch_all(
                config,
                "SELECT engine,model_id,display_name_override,context_window,is_oneshot,"
                "is_manual,updated_at FROM model_overrides ORDER BY model_id",
            )
            assert overrides == [
                {
                    "engine": "claude",
                    "model_id": "claude-manual",
                    "display_name_override": "Manual Override",
                    "context_window": 128_000,
                    "is_oneshot": 0,
                    "is_manual": 1,
                    "updated_at": "2026-01-11T00:00:00Z",
                },
                {
                    "engine": "claude",
                    "model_id": "claude-ordinary",
                    "display_name_override": "Ordinary Override",
                    "context_window": 200_000,
                    "is_oneshot": 1,
                    "is_manual": 0,
                    "updated_at": "2026-01-10T00:00:00Z",
                },
            ]
            assert _fetch_all(
                config,
                "SELECT group_id,engine,model_id,created_at FROM model_group_models "
                "ORDER BY model_id",
            ) == [
                {
                    "group_id": "group_old",
                    "engine": "claude",
                    "model_id": "claude-manual",
                    "created_at": "2026-01-02T00:00:00Z",
                },
                {
                    "group_id": "group_old",
                    "engine": "claude",
                    "model_id": "claude-ordinary",
                    "created_at": "2026-01-01T00:00:00Z",
                },
            ]
            assert _fetch_one(
                config,
                "SELECT username,display_name,password_hash,active,lifecycle,model_group_id,"
                "session_epoch,last_login_at,created_at,updated_at FROM users "
                "WHERE id='user_old'",
            ) == {
                "username": "alice",
                "display_name": "Alice Old",
                "password_hash": "scrypt:preserved",
                "active": 1,
                "lifecycle": "active",
                "model_group_id": "group_old",
                "session_epoch": 1,
                "last_login_at": "2026-03-11T09:30:00Z",
                "created_at": "2025-12-02T00:00:00Z",
                "updated_at": "2026-01-02T00:00:00Z",
            }
            assert _fetch_one(
                config,
                "SELECT session_epoch,last_login_at FROM users WHERE id='user_no_session'",
            ) == {"session_epoch": 1, "last_login_at": None}
            assert _fetch_one(
                config,
                "SELECT user_id,node_id,revision,assigned_at,updated_at "
                "FROM user_node_assignments WHERE user_id='user_old'",
            ) == {
                "user_id": "user_old",
                "node_id": "node_old",
                "revision": 4,
                "assigned_at": "2025-12-04T00:00:00Z",
                "updated_at": "2026-01-04T00:00:00Z",
            }
            assert _fetch_one(
                config,
                "SELECT value_json,updated_at,updated_by FROM platform_settings "
                "WHERE setting_key='legacy.keep'",
            ) == {
                "value_json": '{"enabled":true}',
                "updated_at": "2026-01-06T00:00:00Z",
                "updated_by": "admin",
            }
            model_map = store.model_override_map(engine="claude")
            assert model_map["claude-manual"]["manual"] is True
            assert "claude-plain" not in model_map
        finally:
            store.engine.dispose()


def test_node_v3_to_v6_preserves_existing_data(tmp_path: Path) -> None:
    with _temporary_database("kwork_migration_node") as config:
        _run_sql_file(config, _FIXTURES / "init-schema-node.sql")
        _seed_node_v3(config)

        alter = _SQL_DIR / "alter-node-1.1.0-to-1.2.0.sql"
        _run_sql_file(config, alter)
        _run_sql_file(config, alter)
        store = Store(config, tmp_path / "operators")
        try:
            assert _fetch_one(
                config,
                "SELECT version FROM schema_meta WHERE component='execution-node'",
            )["version"] == NODE_SCHEMA_VERSION  # ALTER 落到 v6，打开 Store 后启动迁移续到当前版本
            assert _fetch_one(
                config,
                "SELECT COUNT(*) AS n FROM information_schema.COLUMNS "
                "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'turns' AND COLUMN_NAME = 'auth_mode'",
            )["n"] == 1
            assert _table_names(config) == {
                "schema_meta",
                "operators",
                "workspaces",
                "sessions",
                "turns",
                "compliance_hits",
                "usage_daily",
                "usage_turn_group_days",
                "usage_session_days",
                "compliance_daily",
                "platform_settings",
                "usage_bindings",
                "usage_meter_applied",
                "usage_turn_bindings",
            }
            assert {
                "PRIMARY",
                "idx_turn_sess",
                "idx_turn_op",
                "idx_turn_op_created",
                "idx_turn_created",
            } <= _indexes(config, "turns")
            assert {"PRIMARY", "idx_usage_daily_day_op"} <= _indexes(config, "usage_daily")
            assert {"PRIMARY", "idx_usage_tgd_day_op"} <= _indexes(
                config, "usage_turn_group_days"
            )
            assert {
                "PRIMARY",
                "uq_usage_sess_day",
                "idx_usage_sess_day_op",
            } <= _indexes(config, "usage_session_days")
            assert {"PRIMARY", "idx_compliance_daily_day_op"} <= _indexes(
                config, "compliance_daily"
            )
            assert "usage_send_bucket_id" in _columns(config, "operators")
            assert "engine" in _columns(config, "turns")
            assert "engine" in _columns(config, "compliance_hits")

            assert _fetch_one(
                config,
                "SELECT name,display_name,personal_root,created_at,active,unix_user,unix_uid,"
                "unix_gid,home_dir,credential_mode,lifecycle,created_unix,workspace_quota_bytes,"
                "token_quota_5h,usage_send_bucket_id,updated_at,model_group_id FROM operators "
                "WHERE id='op_old'",
            ) == {
                "name": "operator-stable-id",
                "display_name": "Alice Node",
                "personal_root": "/data/operators/alice",
                "created_at": "2025-12-01T00:00:00+08:00",
                "active": 1,
                "unix_user": "awb_alice",
                "unix_uid": 12001,
                "unix_gid": 12001,
                "home_dir": "/data/operators/alice/home",
                "credential_mode": "operator_env",
                "lifecycle": "active",
                "created_unix": 1,
                "workspace_quota_bytes": 987654321,
                "token_quota_5h": 456789,
                "usage_send_bucket_id": None,
                "updated_at": "2026-01-01T00:00:00+08:00",
                "model_group_id": "group_old",
            }
            assert _fetch_one(
                config,
                "SELECT operator_id,name,path,created_at FROM workspaces WHERE id='ws_old'",
            ) == {
                "operator_id": "op_old",
                "name": "legacy",
                "path": "/data/operators/alice/workspaces/legacy",
                "created_at": "2025-12-02T00:00:00+08:00",
            }
            assert _fetch_one(
                config,
                "SELECT operator_id,workspace_id,title,engine,resume_id,status,created_at,updated_at "
                "FROM sessions WHERE id='sess_old'",
            ) == {
                "operator_id": "op_old",
                "workspace_id": "ws_old",
                "title": "Preserved session",
                "engine": "claude",
                "resume_id": "resume-old",
                "status": "idle",
                "created_at": "2025-12-03T00:00:00+08:00",
                "updated_at": "2026-01-03T00:00:00+08:00",
            }
            turn = _fetch_one(
                config,
                "SELECT session_id,operator_id,status,note,created_at,finished_at,input_tokens,"
                "output_tokens,cache_read_tokens,cache_creation_tokens,total_cost_usd,model,"
                "turn_group,engine FROM turns WHERE id='turn_old'",
            )
            assert turn == {
                "session_id": "sess_old",
                "operator_id": "op_old",
                "status": "done",
                "note": "legacy usage note",
                "created_at": "2026-01-04T01:02:03+08:00",
                "finished_at": "2026-01-04T01:03:04+08:00",
                "input_tokens": 123456,
                "output_tokens": 7890,
                "cache_read_tokens": 4567,
                "cache_creation_tokens": 890,
                "total_cost_usd": pytest.approx(12.345678),
                "model": "claude-sonnet-4",
                "turn_group": "turn_group_old",
                "engine": "claude",
            }
            assert _fetch_one(
                config,
                "SELECT operator_id,session_id,engine,category,explanation,model,created_at "
                "FROM compliance_hits WHERE id='hit_old'",
            ) == {
                "operator_id": "op_old",
                "session_id": "sess_old",
                "engine": "claude",
                "category": "cyber",
                "explanation": "preserve explanation",
                "model": "claude-sonnet-4",
                "created_at": "2026-01-04T01:03:05+08:00",
            }
            assert _fetch_one(
                config,
                "SELECT value_json,updated_at,updated_by FROM platform_settings "
                "WHERE setting_key='legacy.keep'",
            ) == {
                "value_json": '{"enabled":true}',
                "updated_at": "2026-01-05T00:00:00+08:00",
                "updated_by": "node",
            }
        finally:
            store.engine.dispose()


def test_node_v6_to_v7_alter_adds_auth_mode_and_is_rerunnable() -> None:
    """1.2.0 → 1.3.0：turns 加 auth_mode，老行留 NULL，脚本可重复跑。"""
    with _temporary_database("kwork_migration_node_v7") as config:
        _run_sql_file(config, _FIXTURES / "init-schema-node.sql")
        _seed_node_v3(config)
        _run_sql_file(config, _SQL_DIR / "alter-node-1.1.0-to-1.2.0.sql")
        turns_before = _fetch_one(config, "SELECT COUNT(*) AS n FROM turns")["n"]
        alter = _SQL_DIR / "alter-node-1.2.0-to-1.3.0.sql"
        _run_sql_file(config, alter)
        _run_sql_file(config, alter)
        assert _fetch_one(
            config, "SELECT version FROM schema_meta WHERE component='execution-node'"
        )["version"] == 7
        assert _fetch_one(config, "SELECT COUNT(*) AS n FROM turns")["n"] == turns_before
        assert _fetch_one(
            config, "SELECT COUNT(*) AS n FROM turns WHERE auth_mode IS NOT NULL"
        )["n"] == 0


def test_node_v8_to_v9_alter_adds_usage_meter_applied_and_is_rerunnable(tmp_path: Path) -> None:
    """1.5.0 → 1.6.0：新增 usage_meter_applied，存量表不动，脚本可重复跑。"""
    with _temporary_database("kwork_migration_node_v9") as config:
        _run_sql_file(config, _SQL_DIR / "init-schema-node.sql")
        drop = tmp_path / "drop.sql"
        drop.write_text("DROP TABLE usage_meter_applied;")
        _run_sql_file(config, drop)
        assert "usage_meter_applied" not in _table_names(config)
        alter = _SQL_DIR / "alter-node-1.5.0-to-1.6.0.sql"
        _run_sql_file(config, alter)
        _run_sql_file(config, alter)
        assert "usage_meter_applied" in _table_names(config)
        assert _fetch_one(
            config, "SELECT version FROM schema_meta WHERE component='execution-node'"
        )["version"] == 9


def test_node_1_7_to_2_0_alter_adds_usage_turn_bindings_and_is_rerunnable(tmp_path: Path) -> None:
    """1.7.x → 2.0.0：新增 usage_turn_bindings，schema 版本不变，脚本可重复跑。"""
    with _temporary_database("kwork_migration_node_turns") as config:
        _run_sql_file(config, _SQL_DIR / "init-schema-node.sql")
        drop = tmp_path / "drop.sql"
        drop.write_text("DROP TABLE usage_turn_bindings;")
        _run_sql_file(config, drop)
        assert "usage_turn_bindings" not in _table_names(config)
        alter = _SQL_DIR / "alter-node-1.7.1-to-2.0.0.sql"
        _run_sql_file(config, alter)
        _run_sql_file(config, alter)
        assert "usage_turn_bindings" in _table_names(config)
        assert {"PRIMARY", "idx_usage_turn_binding_created"} <= _indexes(config, "usage_turn_bindings")
        assert _fetch_one(
            config, "SELECT version FROM schema_meta WHERE component='execution-node'"
        )["version"] == 9
