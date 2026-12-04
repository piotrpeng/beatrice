"""共享文件夹路径区分大小写（真 MySQL：默认排序规则 utf8mb4_unicode_ci 不分大小写，SQLite 测不出来）。"""

from __future__ import annotations

from awb_cp.control_store import ControlStore
from test_mysql_1_1_to_1_2_migration import _connect, _fetch_all, _temporary_database
from test_mysql_util import mysql_from_env  # noqa: F401 - 连库用例标记：连不上 MySQL 时整文件跳过


def _collations(config) -> dict[tuple[str, str], str]:  # noqa: ANN001
    return {
        (r["TABLE_NAME"], r["COLUMN_NAME"]): r["COLLATION_NAME"]
        for r in _fetch_all(config, "SELECT TABLE_NAME, COLUMN_NAME, COLLATION_NAME FROM information_schema.COLUMNS "
                                    f"WHERE TABLE_SCHEMA = '{config.database}' AND COLUMN_NAME = 'path' "
                                    "AND TABLE_NAME IN ('team_project_files', 'team_project_file_versions')")
    }


def test_new_database_keeps_foo_and_FOO_apart() -> None:
    with _temporary_database("awb_pathcase") as config:
        ControlStore(config)
        assert set(_collations(config).values()) == {"utf8mb4_bin"}
        connection = _connect(config)
        try:
            with connection.cursor() as cursor:
                for n, path in enumerate(("Foo.txt", "foo.txt")):  # 唯一键 (resource_id, path) 下两条都能存
                    cursor.execute(
                        "INSERT INTO team_project_files (id, resource_id, space_id, path, kind, sha256, size_bytes, "
                        "object_key, conflict_of, updated_by_type, updated_by_id, updated_at) VALUES "
                        f"('f{n}', 'r1', 's1', '{path}', 'file', '', 0, '', '', 'member', 'u1', NOW())")
                cursor.execute("SELECT path FROM team_project_files WHERE resource_id = 'r1' AND path = 'foo.txt'")
                assert [r["path"] if isinstance(r, dict) else r[0] for r in cursor.fetchall()] == ["foo.txt"]
            connection.commit()
        finally:
            connection.close()


def test_startup_switches_old_case_insensitive_path_columns() -> None:
    """2.0.0 之前按默认排序规则建出的表（lab 库）：CP 启动时改成 utf8mb4_bin。"""
    with _temporary_database("awb_pathcase_old") as config:
        store = ControlStore(config)
        connection = _connect(config)
        try:
            with connection.cursor() as cursor:
                for table in ("team_project_files", "team_project_file_versions"):
                    cursor.execute(f"ALTER TABLE {table} MODIFY COLUMN path VARCHAR(512) "
                                   "COLLATE utf8mb4_unicode_ci NOT NULL")
            connection.commit()
        finally:
            connection.close()
        assert set(_collations(config).values()) == {"utf8mb4_unicode_ci"}
        store._add_missing_team_columns()  # noqa: SLF001 - 启动时跑的迁移步骤
        store._add_missing_team_columns()  # noqa: SLF001 - 可重入
        assert set(_collations(config).values()) == {"utf8mb4_bin"}
