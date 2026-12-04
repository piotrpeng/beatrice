"""Per-session SSH target binding (ssh_target_get / ssh_target_set).

These paths never touch the store, so they run against a stub operator without
a database.
"""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from awb_node.workspace import fs as fsmod
from awb_node.rpc import RpcError, RpcRouter
from awb_common.store.types import AuthContext


class SshTargetTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name) / "operators" / "brady"
        (root / "home" / ".ssh").mkdir(parents=True)
        self.root = root
        self.operator = SimpleNamespace(
            id="brady",
            name="brady",
            personal_root=str(root),
            home_dir=str(root / "home"),
            unix_user="awb_brady",
            unix_uid=None,
            unix_gid=None,
        )
        self.ctx = AuthContext(kind="operator", operator=self.operator)
        self.router = RpcRouter(store=None)
        fsmod.add_ssh_host(
            root / "home" / ".ssh",
            id="web-1",
            host="10.0.0.1",
            port=22,
            user="deploy",
            auth="key",
            secret="KEY",
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def target_file(self, session_id: str) -> Path:
        return self.root / "state" / "ssh" / "targets" / f"{session_id}.json"

    def test_unbound_session_reports_no_target(self) -> None:
        got = self.router.ssh_target_get(self.ctx, {"session_id": "s1"})
        self.assertEqual(got, {"target": None})

    def test_set_writes_where_the_mcp_reads(self) -> None:
        """The bundle resolves <home>/../state/ssh/targets/<id>.json."""
        self.router.ssh_target_set(
            self.ctx, {"session_id": "s1", "host": "web-1", "cwd": "/srv/app"}
        )
        written = json.loads(self.target_file("s1").read_text(encoding="utf-8"))
        self.assertEqual(written, {"host": "web-1", "cwd": "/srv/app"})
        self.assertEqual(
            self.router.ssh_target_get(self.ctx, {"session_id": "s1"}),
            {"target": {"host": "web-1", "cwd": "/srv/app"}},
        )

    def test_target_file_is_owner_only(self) -> None:
        if os.name == "nt":
            self.skipTest("POSIX file mode 600 is not preserved on Windows")
        self.router.ssh_target_set(self.ctx, {"session_id": "s1", "host": "web-1"})
        self.assertEqual(self.target_file("s1").stat().st_mode & 0o777, 0o600)

    def test_host_without_cwd_is_allowed(self) -> None:
        got = self.router.ssh_target_set(self.ctx, {"session_id": "s1", "host": "web-1"})
        self.assertEqual(got, {"target": {"host": "web-1"}})

    def test_empty_host_unbinds(self) -> None:
        self.router.ssh_target_set(self.ctx, {"session_id": "s1", "host": "web-1"})
        got = self.router.ssh_target_set(self.ctx, {"session_id": "s1", "host": ""})
        self.assertEqual(got, {"target": None})
        self.assertFalse(self.target_file("s1").exists())
        self.assertEqual(
            self.router.ssh_target_get(self.ctx, {"session_id": "s1"}), {"target": None}
        )

    def test_unbinding_an_unbound_session_is_not_an_error(self) -> None:
        self.assertEqual(
            self.router.ssh_target_set(self.ctx, {"session_id": "never", "host": ""}),
            {"target": None},
        )

    def test_rejects_unconfigured_host(self) -> None:
        with self.assertRaises(RpcError) as raised:
            self.router.ssh_target_set(self.ctx, {"session_id": "s1", "host": "ghost"})
        self.assertEqual(raised.exception.code, "ssh_host_not_found")

    def test_rejects_relative_cwd(self) -> None:
        with self.assertRaises(RpcError) as raised:
            self.router.ssh_target_set(
                self.ctx, {"session_id": "s1", "host": "web-1", "cwd": "srv/app"}
            )
        self.assertEqual(raised.exception.code, "bad_params")

    def test_session_id_cannot_escape_the_targets_directory(self) -> None:
        for bad in ("", "..", "../../etc/passwd", "a/b"):
            with self.assertRaises(RpcError, msg=bad) as raised:
                self.router.ssh_target_set(self.ctx, {"session_id": bad, "host": "web-1"})
            self.assertEqual(raised.exception.code, "bad_params")

    def test_retarget_overwrites_in_place(self) -> None:
        fsmod.add_ssh_host(
            self.root / "home" / ".ssh",
            id="db-2",
            host="10.0.0.2",
            port=22,
            user="root",
            auth="key",
            secret="KEY",
        )
        self.router.ssh_target_set(
            self.ctx, {"session_id": "s1", "host": "web-1", "cwd": "/srv/app"}
        )
        self.router.ssh_target_set(self.ctx, {"session_id": "s1", "host": "db-2"})
        self.assertEqual(
            self.router.ssh_target_get(self.ctx, {"session_id": "s1"}),
            {"target": {"host": "db-2"}},
        )


    def test_set_does_not_write_through_operator_symlink(self) -> None:
        """state/ 归 operator：state/ssh 换成指向别处的软链时，root 不往链接指向的目录写、也不改它的权限。"""
        outside = Path(self.tmp.name) / "outside"
        outside.mkdir(mode=0o755)
        (self.root / "state").mkdir(parents=True, exist_ok=True)
        (self.root / "state" / "ssh").symlink_to(outside)
        with self.assertRaises(OSError):
            self.router.ssh_target_set(self.ctx, {"session_id": "s1", "host": "web-1"})
        self.assertEqual(list(outside.iterdir()), [])
        self.assertEqual(outside.stat().st_mode & 0o777, 0o755)


if __name__ == "__main__":
    unittest.main()
