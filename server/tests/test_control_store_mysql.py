"""ControlStore 在真 MySQL 上的方言行为。

其余 CP 用例跑 SQLite 内存库，跑不到这些：``create_all`` 出来的表在 MySQL 上真能建、
``ON DUPLICATE KEY UPDATE`` 分支真能执行、``Inspector`` 能读到列、以及 UPDATE 的
rowcount 语义——把一行更新成同一份值时不能被误判成「这行不存在」。
"""

from __future__ import annotations

import os

import pymysql
import pytest

from awb_cp.control_store import ControlStore, NotFoundError
from awb_common.db import MysqlConfig
from test_mysql_util import mysql_from_env, unique_db_name


def test_node_updates_allow_mysql_noop_rowcount() -> None:
    base = mysql_from_env()
    config = MysqlConfig.from_parts(
        host=base.host,
        port=base.port,
        user="root",
        password=os.environ.get("MYSQL_ROOT_PASSWORD", "awbroot"),
        database=unique_db_name("kwork_control_node_noop"),
        create_database=True,
    )
    store = ControlStore(config)
    try:
        node, _credential = store.create_node(
            node_id="node_a",
            name="Node A",
            public_url="http://node-a:8788",
        )
        registered = store.register_node(
            node["id"],
            public_url=node["public_url"],
            server_version="0.1.0",
        )
        heartbeat = store.heartbeat_node(
            node["id"],
            server_version="0.1.0",
            metadata={},
        )
        unchanged = store.update_node(node["id"], status="online")

        assert registered["id"] == node["id"]
        assert heartbeat["id"] == node["id"]
        assert unchanged["id"] == node["id"]
        with pytest.raises(NotFoundError):
            store.heartbeat_node("missing-node", server_version="0.1.0")
    finally:
        kwargs = config.connect_kwargs(database="")
        kwargs.pop("database", None)
        connection = pymysql.connect(**kwargs)
        try:
            with connection.cursor() as cursor:
                cursor.execute(f"DROP DATABASE IF EXISTS `{config.database}`")
            connection.commit()
        finally:
            connection.close()


def test_cleanup_order_list_with_large_results() -> None:
    from sqlalchemy import delete, event
    from awb_cp.models import SpaceCleanupOrder

    store = ControlStore(mysql_from_env())
    ids = [unique_db_name("order") for _ in range(3)]
    try:
        for index, key in enumerate(ids):
            store.create_space_order(id=key, source="manual", rule_id=None, targets=[], client_ip=None)
            store.update_space_order(key, created_at=f"9999-01-01T00:00:0{index}Z",
                                     results=[{"path": "x" * 512_000}])

        @event.listens_for(store.engine, "checkout")
        def small_sort_buffer(connection, _record, _proxy):
            with connection.cursor() as cursor:
                cursor.execute("SET SESSION sort_buffer_size=32768")

        rows = store.list_space_orders(2)
        assert [r["id"] for r in rows] == list(reversed(ids[-2:]))
        assert len(rows[0]["results"][0]["path"]) == 512_000
    finally:
        with store._session() as session:
            session.execute(delete(SpaceCleanupOrder).where(SpaceCleanupOrder.id.in_(ids)))
        store.engine.dispose()
