"""平台句子的 details_json 列（真 MySQL）：老库加列后，CP 重启时把英文模板解析回填，可重入。"""

from __future__ import annotations

import json

from awb_cp.control_store import ControlStore
from awb_cp.team.goals import pause_text
from awb_cp.team.handoff import ESCALATION_COMMENT
from test_mysql_1_1_to_1_2_migration import _connect, _fetch_all, _temporary_database
from test_mysql_util import mysql_from_env  # noqa: F401 - 连库用例标记：连不上 MySQL 时整文件跳过


def _exec(config, *sql: str) -> None:  # noqa: ANN001
    connection = _connect(config)
    try:
        with connection.cursor() as cursor:
            for stmt in sql:
                cursor.execute(stmt)
        connection.commit()
    finally:
        connection.close()


def _details(config, table: str, row_id: str):  # noqa: ANN001, ANN201
    rows = _fetch_all(config, f"SELECT details_json AS d FROM {table} WHERE id = '{row_id}'")
    value = rows[0]["d"]
    return None if value is None else json.loads(value) if isinstance(value, str) else value


def test_restart_backfills_old_platform_rows() -> None:
    with _temporary_database("awb_platform_details") as config:
        ControlStore(config)
        # 模拟 2.0.0 之前建的库：没有 details_json 列，里面有老的英文记录
        _exec(config, "ALTER TABLE team_goal_updates DROP COLUMN details_json",
              "ALTER TABLE team_comments DROP COLUMN details_json",
              "INSERT INTO team_goal_updates (id, goal_id, space_id, kind, author_type, author_id, content, event, created_at) "
              f"VALUES ('u_pause', 'g1', 's1', 'system', 'system', '', '{pause_text('manual', {})}', 'paused', 'now')",
              "INSERT INTO team_goal_updates (id, goal_id, space_id, kind, author_type, author_id, content, event, created_at) "
              "VALUES ('u_human', 'g1', 's1', 'comment', 'member', 'u1', 'Paused: no.', '', 'now')",
              "INSERT INTO team_comments (id, issue_id, space_id, author_type, author_id, content, type, thread_root_id, "
              "suppressed_employee_ids_json, revision, created_at, updated_at) VALUES "
              f"('c_esc', 'i1', 's1', 'system', '', '{ESCALATION_COMMENT.format(status='todo')}', 'system', 'c_esc', "
              "'[]', 1, 'now', 'now')")
        ControlStore(config)  # 重启：加列 + 回填
        ControlStore(config)  # 再重启：可重入
        assert _details(config, "team_goal_updates", "u_pause") == {"text": "pause.manual"}
        assert _details(config, "team_goal_updates", "u_human") is None
        assert _details(config, "team_comments", "c_esc") == {"text": "escalation", "status": "todo"}
