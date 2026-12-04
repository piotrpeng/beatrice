"""CP 升级脚本在真 MySQL 上：从 1.7.0 发版时的完整表结构起步，依次跑 2.0.0 和后续升级脚本。
每份脚本跑两遍验证可重入，升级后的列和索引与当前初始化脚本一致，存量待定决策转成已知事实。

``fixtures/mysql-1.7.0/init-schema-control.sql`` 是 ``release/1.7.0``（f5ca12fb7e）发出去的那份原样，测试不读 Git 历史。
以后谁改了表结构却没往升级脚本里写，这里对不上就会失败。
"""

from __future__ import annotations

import hashlib
import secrets
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

import pytest

from awb_common.db import MysqlConfig
from test_mysql_1_1_to_1_2_migration import _connect, _fetch_all, _run_sql_file
from test_mysql_util import drop_ephemeral_test_database, ensure_test_database
from test_mysql_util import mysql_from_env  # noqa: F401 - 连库用例标记

_REPO = Path(__file__).resolve().parents[2]
_SQL_DIR = _REPO / "deploy" / "production" / "sql"
_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "mysql-1.7.0" / "init-schema-control.sql"
_FIXTURE_SHA256 = "bbd56d5c6afa79fd33f410f88d8adae62b21318583ac81b8e07c3cba004fa988"
_ALTER = _SQL_DIR / "alter-control-1.7.1-to-2.0.0.sql"
_ALTER_2_1_TO_2_2 = _SQL_DIR / "alter-control-2.1.0-to-2.2.0.sql"


def test_frozen_1_7_0_schema_matches_release() -> None:
    assert hashlib.sha256(_FIXTURE.read_bytes()).hexdigest() == _FIXTURE_SHA256, "fixture 不再是 release/1.7.0 那份"


def _shape(config) -> dict[str, tuple[set[tuple], set[tuple]]]:
    """每张表的 (列: 名字、类型、可空) 和 (索引: 名字、唯一、列)。不比默认值：给存量行补 NOT NULL 列只能带
    DEFAULT，新建库里不一定有。"""
    db = config.database
    cols: dict[str, set[tuple]] = {}
    for r in _fetch_all(config, "SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE "
                                f"FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = '{db}'"):
        cols.setdefault(r["TABLE_NAME"], set()).add((r["COLUMN_NAME"], r["COLUMN_TYPE"], r["IS_NULLABLE"]))
    keys: dict[str, dict[str, list]] = {}
    for r in _fetch_all(config, "SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME "
                                f"FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = '{db}' "
                                "ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX"):
        keys.setdefault(r["TABLE_NAME"], {}).setdefault(r["INDEX_NAME"], [r["NON_UNIQUE"]]).append(r["COLUMN_NAME"])
    return {t: (c, {(name, *v[:1], tuple(v[1:])) for name, v in keys.get(t, {}).items()}) for t, c in cols.items()}


def _exec(config, *sql: str) -> None:
    connection = _connect(config)
    try:
        with connection.cursor() as cursor:
            for stmt in sql:
                cursor.execute(stmt)
        connection.commit()
    finally:
        connection.close()


@contextmanager
def _migration_database(monkeypatch: pytest.MonkeyPatch, role: str) -> Iterator[MysqlConfig]:
    name = f"awb_test_cp_{role}_run_{secrets.token_hex(6)}"
    with monkeypatch.context() as env:
        env.setenv("AWB_MYSQL_TEST_DATABASE", name)
        config = ensure_test_database(exclusive=True)
    try:
        yield config
    finally:
        drop_ephemeral_test_database(config)


def test_1_7_0_database_upgrades_to_current_schema(monkeypatch: pytest.MonkeyPatch) -> None:
    with _migration_database(monkeypatch, "1_7") as old, _migration_database(monkeypatch, "now") as now:
        _run_sql_file(old, _FIXTURE)
        _exec(old,
              # 一条回答过的、一条没回答的待定决策，外加「有待定决策」的通知
              "INSERT INTO team_goal_ledger (id, goal_id, space_id, kind, title, detail, status, position, options_json, "
              "default_choice, answer, author_type, author_id, created_at, updated_at) VALUES "
              "('d1', 'g', 's', 'decision', '用哪个库', '', 'open', 0, '[]', 'A', ' B ', 'employee', 'e', 't', 't'), "
              "('d2', 'g', 's', 'decision', '要不要拆', '', 'open', 1, '[]', '拆', '', 'employee', 'e', 't', 't'), "
              "('f1', 'g', 's', 'fact', '已知', '', '', 2, '[]', '', '', 'employee', 'e', 't', 't')",
              "INSERT INTO team_inbox (id, space_id, recipient_id, type, severity, title, body, details_json, created_at) "
              "VALUES ('n1', 's', 'u', 'goal_decision', 'info', 'x', '', '{}', 't'), "
              "('n2', 's', 'u', 'goal_achieved', 'info', 'y', '', '{}', 't')",
              "INSERT INTO team_issue_unread (user_id, issue_id, created_at) VALUES ('u', 'i', 't')",
              "INSERT INTO team_employees (user_id, space_id, owner_id, name, avatar, description, instructions, "
              "starters_json, engine, model, effort, access, access_members_json, custom_env_json, mcp_config_json, "
              "disabled_runtime_skills_json, created_at, updated_at) VALUES "
              "('e', 's', 'u', 'Reviewer', '', '', '原有指令', '[]', 'codex', '', '', 'private', '[]', '{}', '{}', '[]', 't', 't')")
        _run_sql_file(old, _ALTER)
        _run_sql_file(old, _ALTER)  # 可重入
        _run_sql_file(old, _ALTER_2_1_TO_2_2)
        _run_sql_file(now, _SQL_DIR / "init-schema-control.sql")

        got, want = _shape(old), _shape(now)
        assert set(got) == set(want), (set(want) - set(got), set(got) - set(want))
        for table in want:
            assert got[table][0] == want[table][0], (table, want[table][0] ^ got[table][0])
            assert got[table][1] == want[table][1], (table, want[table][1] ^ got[table][1])

        ledger = {r["id"]: (r["kind"], r["status"], r["title"])
                  for r in _fetch_all(old, "SELECT id, kind, status, title FROM team_goal_ledger")}
        assert ledger == {"d1": ("fact", "", "（原待定决策）用哪个库 → 已回答：B"),
                          "d2": ("fact", "", "（原待定决策）要不要拆 → 按默认：拆"),
                          "f1": ("fact", "", "已知")}
        assert [r["id"] for r in _fetch_all(old, "SELECT id FROM team_inbox")] == ["n2"]
        assert _fetch_all(old, "SELECT user_id, issue_id, created_at, run_id FROM team_issue_unread") == [
            {"user_id": "u", "issue_id": "i", "created_at": "t", "run_id": None},
        ]
        assert _fetch_all(old, "SELECT instructions FROM team_employees WHERE user_id = 'e'") == [
            {"instructions": "原有指令"},
        ]
        _exec(old, "UPDATE team_employees SET instructions = REPEAT('📝', 32000) WHERE user_id = 'e'")
        _run_sql_file(old, _ALTER_2_1_TO_2_2)  # 重跑不能改掉既有长指令
        assert _fetch_all(old, "SELECT instructions FROM team_employees WHERE user_id = 'e'") == [
            {"instructions": "📝" * 32_000},
        ]
