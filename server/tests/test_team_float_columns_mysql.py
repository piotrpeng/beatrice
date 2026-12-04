"""旧库里 team_* 的浮点列是单精度 FLOAT：CP 启动时改成 DOUBLE（真 MySQL；SQLite 只有一种浮点）。"""

from __future__ import annotations

from awb_cp.control_store import ControlStore
from test_mysql_1_1_to_1_2_migration import _connect, _fetch_all, _temporary_database
from test_mysql_util import mysql_from_env  # noqa: F401 - 连库用例标记：连不上 MySQL 时整文件跳过


def test_startup_widens_legacy_float_columns_to_double() -> None:
    with _temporary_database("awb_float") as config:
        store = ControlStore(config)
        connection = _connect(config)
        try:
            with connection.cursor() as cursor:
                cursor.execute("ALTER TABLE team_goal_ledger MODIFY COLUMN position FLOAT NOT NULL DEFAULT 0")
                cursor.execute("ALTER TABLE team_issues MODIFY COLUMN position FLOAT NOT NULL DEFAULT 0")
            connection.commit()
        finally:
            connection.close()
        store._add_missing_team_columns()  # noqa: SLF001 - 启动时跑的迁移步骤
        store._add_missing_team_columns()  # noqa: SLF001 - 可重入
        types = {
            (r["TABLE_NAME"], r["COLUMN_NAME"]): r["DATA_TYPE"]
            for r in _fetch_all(config, "SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS "
                                        f"WHERE TABLE_SCHEMA = '{config.database}' AND TABLE_NAME LIKE 'team%'")
        }
        assert types[("team_goal_ledger", "position")] == "double"
        assert types[("team_issues", "position")] == "double"
        assert "float" not in types.values()
