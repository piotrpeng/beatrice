"""账号列表的查询结构与 payload 一致性（性能结构判据）。

判据（性能优化执行计划）：100 个账号打开列表时 SQL statement 数不随账号数增长
（1 个用户与 100 个用户的语句数相同），且每行 payload 与逐个 ``operator_view``
完全一致。
"""

from __future__ import annotations

import unittest

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from sqlalchemy import create_engine, event
from sqlalchemy.pool import StaticPool

from awb_common.config import Settings
from awb_common.node_tokens import NodeTokenSigner
from awb_cp.control_store import ControlStore
from awb_cp.service import ControlPlaneService


def sqlite_control_store() -> ControlStore:
    """真的 ControlStore，底下的库换成 SQLite 内存库（同 test_control_plane 惯例）。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )

    @event.listens_for(engine, "connect")
    def _enable_foreign_keys(dbapi_connection, _record) -> None:
        dbapi_connection.execute("PRAGMA foreign_keys=ON")

    return ControlStore(engine=engine)


class _StatementCounter:
    """测量窗口内该引擎执行的 SQL statement 计数。"""

    def __init__(self, engine) -> None:
        self.count = 0
        event.listen(engine, "before_cursor_execute", self._bump)

    def _bump(self, *_args) -> None:
        self.count += 1


class OperatorListStatementCountTests(unittest.TestCase):
    def _build_service(self, user_count: int, grouped_count: int):
        store = sqlite_control_store()
        counter = _StatementCounter(store.engine)
        service = ControlPlaneService(
            store,
            NodeTokenSigner(Ed25519PrivateKey.generate()),
            Settings(),
            node_access_ttl_seconds=600,
            node_admin_ttl_seconds=120,
        )
        node_id = service.create_node(name="node-a", public_url="https://node-a.example")[
            "node"
        ]["id"]
        group_id = store.create_model_group(name="轻量")["id"] if grouped_count else None
        for index in range(user_count):
            user = service.create_user(
                username=f"op{index:03d}", password="password-123", node_id=node_id
            )["user"]
            if group_id and index < grouped_count:
                store.set_user_model_group(user["id"], group_id)
        return service, counter

    def test_statement_count_does_not_grow_with_user_count(self) -> None:
        """1 个用户与 100 个用户打开列表执行的 SQL statement 数相同。"""
        small_service, small_counter = self._build_service(user_count=1, grouped_count=0)
        small_counter.count = 0
        small_service.list_operators()
        small_count = small_counter.count

        large_service, large_counter = self._build_service(user_count=100, grouped_count=50)
        large_counter.count = 0
        large_service.list_operators()
        large_count = large_counter.count

        self.assertEqual(large_count, small_count)


class OperatorListPayloadTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = sqlite_control_store()
        self.service = ControlPlaneService(
            self.store,
            NodeTokenSigner(Ed25519PrivateKey.generate()),
            Settings(),
            node_access_ttl_seconds=600,
            node_admin_ttl_seconds=120,
        )

    def test_list_operators_rows_equal_operator_view(self) -> None:
        """列表每行与逐个 operator_view 完全一致，覆盖挂组 / 未挂组 / 未分配三种状态。"""
        created = self.service.create_node(name="node-a", public_url="https://node-a.example")
        node_id = created["node"]["id"]
        # 心跳资源快照里有 alice 的运行时行：列表摊平逻辑必须真的被走到。
        self.service.heartbeat_node(
            node_id=node_id,
            credential=created["credential"],
            metadata={
                "resources": {
                    "cached_at": "2026-09-20T00:00:00Z",
                    "operators": [
                        {
                            "name": "alice",
                            "unix_user": "alice",
                            "unix_uid": 1001,
                            "unix_gid": 1001,
                            "disk": {
                                "workspaces": ["ws-a", "ws-b"], "total_usage_bytes": 900,
                                "quota_enabled": True, "quota_bytes": 1000, "quota_used_percent": 90.0,
                            },
                            # claude 明确可采（2 个活跃），codex 明确没探过（available=false
                            # 记未知）；求和只算 claude → 2，不能塌成 3 或 0。
                            "claude": {"live_sessions": {"count": 2, "available": True}},
                            "codex": {"live_sessions": {"count": 1, "available": False}},
                        }
                    ],
                }
            },
        )
        group_id = self.store.create_model_group(name="重装")["id"]
        alice = self.service.create_user(
            username="alice", password="password-123", node_id=node_id
        )["user"]
        bob = self.service.create_user(
            username="bob", password="password-123", node_id=node_id
        )["user"]
        # carol 建出来不分配节点：列表里要在，归属字段为空。
        carol = self.service.create_user(username="carol", password="password-123")["user"]
        self.store.set_user_model_group(alice["id"], group_id)

        rows = {row["username"]: row for row in self.service.list_operators()}
        self.assertEqual(set(rows), {"alice", "bob", "carol"})

        for user in (alice, bob, carol):
            self.assertEqual(
                rows[user["username"]],
                self.service.operator_view(user["id"]),
                f"list row for {user['username']} differs from operator_view",
            )

        alice_row = rows["alice"]
        self.assertEqual(alice_row["session_count"], 2)
        self.assertEqual(alice_row["workspace_count"], 2)
        self.assertEqual((alice_row["disk_used_bytes"], alice_row["disk_quota_bytes"], alice_row["disk_quota_percent"]), (900, 1000, 90.0))
        self.assertIsNone(rows["bob"]["disk_used_bytes"])
        self.assertEqual(alice_row["unix_uid"], 1001)
        self.assertEqual(alice_row["model_group_name"], "重装")
        self.assertEqual(rows["bob"]["session_count"], None)
        self.assertIsNone(rows["bob"]["model_group_id"])
        self.assertIsNone(rows["carol"]["home_node_id"])
        self.assertIsNone(rows["carol"]["home_node_name"])
        self.assertIsNone(rows["carol"]["assignment_revision"])


if __name__ == "__main__":
    unittest.main()


class UserProjectionTests(unittest.TestCase):
    """节点心跳下发的账号投影：只含归属这台节点的账号，不读头像（头像要逐个去对象存储取，心跳用不上）。"""

    def test_projection_lists_only_this_nodes_users_without_loading_avatars(self) -> None:
        from unittest import mock

        from sqlalchemy import text

        from awb_cp import avatar_store

        store = sqlite_control_store()
        service = ControlPlaneService(
            store, NodeTokenSigner(Ed25519PrivateKey.generate()), Settings(),
            node_access_ttl_seconds=600, node_admin_ttl_seconds=120,
        )
        node_a = service.create_node(name="node-a", public_url="https://node-a.example")["node"]["id"]
        node_b = service.create_node(name="node-b", public_url="https://node-b.example")["node"]["id"]
        bob = service.create_user(username="bob", password="password-123", node_id=node_a)["user"]
        service.create_user(username="alice", password="password-123", node_id=node_a)
        service.create_user(username="carol", password="password-123", node_id=node_b)
        with store.engine.begin() as conn:
            conn.execute(text("UPDATE users SET avatar = :a"), {"a": avatar_store._REF_PREFIX + "0" * 64})  # noqa: SLF001
        expected = [
            {"user_id": u["id"], "username": u["username"], "display_name": u["display_name"], "active": u["active"],
             "lifecycle": u["lifecycle"], "model_group_id": u["model_group_id"], "kind": u["kind"],
             "assignment_revision": u["assignment_revision"], "session_epoch": u["session_epoch"]}
            for u in store.list_users() if u["home_node_id"] == node_a
        ]
        with mock.patch.object(avatar_store, "_load", return_value="") as load:
            projections = store.list_user_projections(node_a)
        self.assertEqual(load.call_count, 0)
        self.assertEqual([p["username"] for p in projections], ["alice", "bob"])
        self.assertEqual(projections, expected)
        self.assertIn(bob["id"], {p["user_id"] for p in projections})
