"""评论正文的列宽（真 MySQL：TEXT 只有 65535 字节，SQLite 测不出来）。"""

from __future__ import annotations

from awb_cp.control_store import ControlStore
from test_mysql_1_1_to_1_2_migration import _connect, _fetch_all, _temporary_database
from test_mysql_util import mysql_from_env  # noqa: F401 - 连库用例标记：连不上 MySQL 时整文件跳过

#: 评论上限 64 KiB（comments.MAX_CONTENT_BYTES），正好卡在上限
FULL = "x" * (64 * 1024)


def _content_type(config) -> str:  # noqa: ANN001
    rows = _fetch_all(config, "SELECT DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = "
                              f"'{config.database}' AND TABLE_NAME = 'team_comments' AND COLUMN_NAME = 'content'")
    return rows[0]["DATA_TYPE"]


def _insert_full_comment(config) -> None:  # noqa: ANN001
    connection = _connect(config)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "INSERT INTO team_comments (id, issue_id, space_id, author_type, author_id, content, type, "
                "thread_root_id, suppressed_employee_ids_json, revision, created_at, updated_at) VALUES "
                "('c1', 'i1', 's1', 'member', 'u1', %s, 'comment', 'c1', '[]', 1, 'now', 'now')", (FULL,))
            cursor.execute("SELECT LENGTH(content) AS n FROM team_comments WHERE id = 'c1'")
            row = cursor.fetchone()
            assert (row["n"] if isinstance(row, dict) else row[0]) == len(FULL)
        connection.commit()
    finally:
        connection.close()


def test_comment_of_exactly_64_kib_fits() -> None:
    with _temporary_database("awb_comment_len") as config:
        ControlStore(config)
        assert _content_type(config) == "mediumtext"
        _insert_full_comment(config)


def test_startup_widens_old_text_comment_column() -> None:
    """2.0.0 之前建出的库 content 是 TEXT：CP 启动时改成 MEDIUMTEXT，存量不动。"""
    with _temporary_database("awb_comment_len_old") as config:
        store = ControlStore(config)
        connection = _connect(config)
        try:
            with connection.cursor() as cursor:
                cursor.execute("ALTER TABLE team_comments MODIFY COLUMN content TEXT NOT NULL")
            connection.commit()
        finally:
            connection.close()
        assert _content_type(config) == "text"
        store._add_missing_team_columns()  # noqa: SLF001 - 启动时跑的迁移步骤
        store._add_missing_team_columns()  # noqa: SLF001 - 可重入
        assert _content_type(config) == "mediumtext"
        _insert_full_comment(config)
