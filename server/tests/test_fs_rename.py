from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from fastapi import HTTPException

from awb_node.workspace import fs as fsmod
from awb_node.rpc import RpcError, RpcRouter
from awb_common.store.base import Store
from awb_common.store.types import AuthContext
from test_mysql_util import store_for_test


class FsRenameTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "workspace"
        self.root.mkdir()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_renames_file_and_directory_within_workspace(self) -> None:
        (self.root / "source.txt").write_text("hello", encoding="utf-8")
        result = fsmod.fs_rename(self.root, "source.txt", "renamed.txt")
        self.assertEqual(result["path"], "renamed.txt")
        self.assertEqual(result["type"], "file")
        self.assertEqual(result["size"], 5)
        self.assertFalse((self.root / "source.txt").exists())
        self.assertEqual((self.root / "renamed.txt").read_text(encoding="utf-8"), "hello")

        (self.root / "folder").mkdir()
        (self.root / "folder" / "nested.txt").write_text("nested", encoding="utf-8")
        result = fsmod.fs_rename(self.root, "folder", "moved")
        self.assertEqual(result["type"], "dir")
        self.assertTrue((self.root / "moved" / "nested.txt").is_file())

    def test_rejects_root_escape_and_target_conflict(self) -> None:
        (self.root / "source.txt").write_text("source", encoding="utf-8")
        (self.root / "target.txt").write_text("target", encoding="utf-8")

        cases = [
            ("", "renamed.txt", "fs_path_invalid"),
            ("source.txt", "", "fs_path_invalid"),
            ("../source.txt", "renamed.txt", "fs_path_invalid"),
            ("source.txt", "../renamed.txt", "fs_path_invalid"),
            ("source.txt", "target.txt", "fs_target_exists"),
        ]
        for source, target, code in cases:
            with self.subTest(source=source, target=target):
                with self.assertRaises(fsmod.FsError) as raised:
                    fsmod.fs_rename(self.root, source, target)
                self.assertEqual(raised.exception.code, code)

        self.assertEqual((self.root / "source.txt").read_text(encoding="utf-8"), "source")
        self.assertEqual((self.root / "target.txt").read_text(encoding="utf-8"), "target")


class FsRenameRpcTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.store = store_for_test(base / "operators")
        self.operator = self.store.create_operator(
            "alice",
            unix_uid=os.getuid() if hasattr(os, "getuid") else None,
            unix_gid=os.getgid() if hasattr(os, "getgid") else None,
        )
        self.workspace = self.store.create_workspace(self.operator, "project")
        self.ctx = AuthContext(kind="operator", operator=self.operator)
        self.router = RpcRouter(self.store)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_rpc_requires_operator_and_maps_conflict(self) -> None:
        root = Path(self.workspace.path)
        (root / "before.txt").write_text("data", encoding="utf-8")
        result = self.router.dispatch(
            self.ctx,
            "fs_rename",
            {"workspace": "project", "from_path": "before.txt", "to_path": "after.txt"},
        )
        self.assertTrue(result["renamed"])
        self.assertTrue((root / "after.txt").is_file())

        (root / "conflict.txt").write_text("conflict", encoding="utf-8")
        with self.assertRaises(RpcError) as raised:
            self.router.dispatch(
                self.ctx,
                "fs_rename",
                {"workspace": "project", "from_path": "after.txt", "to_path": "conflict.txt"},
            )
        self.assertEqual(raised.exception.code, "fs_target_exists")
        self.assertEqual(raised.exception.http_status, 409)

        with self.assertRaises(HTTPException) as denied:
            self.router.dispatch(
                AuthContext(kind="admin"),
                "fs_rename",
                {"workspace": "project", "from_path": "after.txt", "to_path": "again.txt"},
            )
        self.assertEqual(denied.exception.status_code, 403)


if __name__ == "__main__":
    unittest.main()
