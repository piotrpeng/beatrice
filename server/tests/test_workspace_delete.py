"""workspace_delete RPC：确认名、default 保护、跨 operator 隔离。"""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from awb_node.rpc import RpcError, RpcRouter
from awb_common.store.types import AuthContext, Operator, Workspace
from test_mysql_util import store_for_test


class _StubStore:
    """只实现 workspace_delete 走到的两个方法，用来验证 RPC 侧的护栏（不需要 MySQL）。"""

    def __init__(self, workspace: Workspace | None) -> None:
        self.workspace = workspace
        self.deleted: list[str] = []

    def get_workspace(self, operator: Operator, key: str) -> Workspace | None:
        if self.workspace is None:
            return None
        return self.workspace if key in (self.workspace.name, self.workspace.id) else None

    def delete_workspace(self, operator: Operator, name_or_id: str) -> Workspace | None:
        self.deleted.append(name_or_id)
        return self.workspace


class WorkspaceDeleteGuardTests(unittest.TestCase):
    """确认名与 default 保护：不碰数据库，任何环境都能跑。"""

    def setUp(self) -> None:
        self.operator = Operator(
            id="op_1",
            name="alice",
            display_name="Alice",
            personal_root="/tmp/awb-alice",
            created_at="t",
            unix_uid=os.getuid() if hasattr(os, "getuid") else None,
            unix_gid=os.getgid() if hasattr(os, "getgid") else None,
        )
        self.ctx = AuthContext(kind="operator", operator=self.operator)

    def _router(self, workspace_name: str | None) -> tuple[RpcRouter, _StubStore]:
        workspace = (
            Workspace(
                id="ws_1",
                operator_id=self.operator.id,
                name=workspace_name,
                path=f"/tmp/awb-alice/workspaces/{workspace_name}",
                created_at="t",
            )
            if workspace_name is not None
            else None
        )
        store = _StubStore(workspace)
        return RpcRouter(store), store  # type: ignore[arg-type]

    def test_default_workspace_is_protected(self) -> None:
        router, store = self._router("default")
        with self.assertRaises(RpcError) as raised:
            router.dispatch(self.ctx, "workspace_delete", {"name": "default", "confirm_name": "default"})
        self.assertEqual(raised.exception.http_status, 403)
        self.assertEqual(store.deleted, [])

    def test_confirm_name_must_match(self) -> None:
        router, store = self._router("project")
        with self.assertRaises(RpcError) as raised:
            router.dispatch(self.ctx, "workspace_delete", {"name": "project", "confirm_name": "projec"})
        self.assertEqual(raised.exception.code, "bad_params")
        self.assertEqual(store.deleted, [])

    def test_confirm_name_required(self) -> None:
        router, store = self._router("project")
        with self.assertRaises(RpcError):
            router.dispatch(self.ctx, "workspace_delete", {"name": "project"})
        self.assertEqual(store.deleted, [])

    def test_matching_confirm_name_deletes(self) -> None:
        router, store = self._router("project")
        result = router.dispatch(
            self.ctx, "workspace_delete", {"name": "project", "confirm_name": "project"}
        )
        self.assertTrue(result["deleted"])
        self.assertEqual(store.deleted, ["ws_1"])

    def test_missing_workspace_is_404(self) -> None:
        router, store = self._router(None)
        with self.assertRaises(RpcError) as raised:
            router.dispatch(self.ctx, "workspace_delete", {"name": "nope", "confirm_name": "nope"})
        self.assertEqual(raised.exception.http_status, 404)
        self.assertEqual(store.deleted, [])


class WorkspaceDeleteRpcTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.store = store_for_test(base / "operators")
        self.alice = self.store.create_operator(
            "alice",
            unix_uid=os.getuid() if hasattr(os, "getuid") else None,
            unix_gid=os.getgid() if hasattr(os, "getgid") else None,
        )
        self.bob = self.store.create_operator("bob")
        self.ctx = AuthContext(kind="operator", operator=self.alice)
        self.router = RpcRouter(self.store)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _delete(self, params: dict) -> dict:
        return self.router.dispatch(self.ctx, "workspace_delete", params)

    def test_deletes_ledger_row_and_directory(self) -> None:
        w = self.store.create_workspace(self.alice, "project")
        ws_path = Path(w.path)
        self.assertTrue(ws_path.is_dir())

        result = self._delete({"name": "project", "confirm_name": "project"})

        self.assertEqual(result["name"], "project")
        self.assertTrue(result["deleted"])
        self.assertIsNone(self.store.get_workspace(self.alice, "project"))
        self.assertFalse(ws_path.exists())

    def test_confirm_name_must_match(self) -> None:
        self.store.create_workspace(self.alice, "project")
        with self.assertRaises(RpcError) as raised:
            self._delete({"name": "project", "confirm_name": "projec"})
        self.assertEqual(raised.exception.code, "bad_params")
        self.assertIsNotNone(self.store.get_workspace(self.alice, "project"))

    def test_confirm_name_required(self) -> None:
        self.store.create_workspace(self.alice, "project")
        with self.assertRaises(RpcError):
            self._delete({"name": "project"})
        self.assertIsNotNone(self.store.get_workspace(self.alice, "project"))

    def test_default_workspace_is_protected(self) -> None:
        self.store.create_workspace(self.alice, "default")
        with self.assertRaises(RpcError) as raised:
            self._delete({"name": "default", "confirm_name": "default"})
        self.assertEqual(raised.exception.http_status, 403)
        self.assertIsNotNone(self.store.get_workspace(self.alice, "default"))

    def test_cannot_delete_other_operator_workspace(self) -> None:
        self.store.create_workspace(self.bob, "bobproj")
        with self.assertRaises(RpcError) as raised:
            self._delete({"name": "bobproj", "confirm_name": "bobproj"})
        self.assertEqual(raised.exception.http_status, 404)
        self.assertIsNotNone(self.store.get_workspace(self.bob, "bobproj"))

    def test_missing_workspace_is_404(self) -> None:
        with self.assertRaises(RpcError) as raised:
            self._delete({"name": "nope", "confirm_name": "nope"})
        self.assertEqual(raised.exception.http_status, 404)


if __name__ == "__main__":
    unittest.main()
