"""Remote filesystem RPCs forward to the SSH helper without reshaping args."""

from __future__ import annotations

import unittest
from types import SimpleNamespace

from awb_node.rpc import RpcError, RpcRouter
from awb_common.store.types import AuthContext


class SshFsForwardingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.operator = SimpleNamespace(
            id="brady",
            name="brady",
            personal_root="/data/operators/brady",
            home_dir="/data/operators/brady/home",
            unix_user="awb_brady",
            unix_uid=30003,
            unix_gid=30003,
        )
        self.ctx = AuthContext(kind="operator", operator=self.operator)
        self.router = RpcRouter(store=None)
        self.calls: list[tuple[str, dict]] = []

        def fake_call(_ctx, method, args=None):
            self.calls.append((method, dict(args or {})))
            return {"ok": True}

        self.router._ssh_call = fake_call  # type: ignore[method-assign]

    def test_list_forwards_host_and_path(self) -> None:
        self.router.ssh_fs_list(self.ctx, {"host": "web-1", "path": "/srv/app"})
        self.assertEqual(self.calls, [("fs_list", {"host": "web-1", "path": "/srv/app"})])

    def test_tilde_expands_via_remote_home(self) -> None:
        def fake_call(_ctx, method, args=None):
            self.calls.append((method, dict(args or {})))
            if method == "exec":
                return {"stdout": "/home/deploy\n"}
            return {"ok": True}

        self.router._ssh_call = fake_call  # type: ignore[method-assign]
        self.router.ssh_fs_list(self.ctx, {"host": "web-1", "path": "~"})
        self.assertEqual(
            self.calls,
            [
                ("exec", {"host": "web-1", "command": 'printf %s "$HOME"'}),
                ("fs_list", {"host": "web-1", "path": "/home/deploy"}),
            ],
        )

    def test_home_relative_path_is_joined(self) -> None:
        def fake_call(_ctx, method, args=None):
            self.calls.append((method, dict(args or {})))
            if method == "exec":
                return {"stdout": "/home/deploy"}
            return {"ok": True}

        self.router._ssh_call = fake_call  # type: ignore[method-assign]
        self.router.ssh_fs_stat(self.ctx, {"host": "web-1", "path": "~/src"})
        self.assertEqual(self.calls[-1], ("fs_stat", {"host": "web-1", "path": "/home/deploy/src"}))

    def test_relative_path_is_rejected(self) -> None:
        with self.assertRaises(RpcError) as raised:
            self.router.ssh_fs_list(self.ctx, {"host": "web-1", "path": "srv/app"})
        self.assertEqual(raised.exception.code, "bad_params")
        self.assertEqual(self.calls, [])

    def test_tree_forwards_caps(self) -> None:
        self.router.ssh_fs_tree(
            self.ctx, {"host": "web-1", "path": "/srv/app", "cap": 500, "max_depth": 4}
        )
        self.assertEqual(
            self.calls[0][1], {"host": "web-1", "path": "/srv/app", "cap": 500, "max_depth": 4}
        )

    def test_omitted_options_are_not_forwarded_as_null(self) -> None:
        """The helper applies its own defaults; a null would override them."""
        self.router.ssh_fs_tree(self.ctx, {"host": "web-1", "path": "/srv/app"})
        self.assertEqual(self.calls[0][1], {"host": "web-1", "path": "/srv/app"})

    def test_unknown_keys_are_dropped(self) -> None:
        self.router.ssh_fs_read(
            self.ctx, {"host": "web-1", "path": "/etc/hosts", "command": "rm -rf /"}
        )
        self.assertEqual(self.calls[0][1], {"host": "web-1", "path": "/etc/hosts"})

    def test_write_forwards_content(self) -> None:
        from awb_common.admin import platform_settings as ps

        original = ps.ssh_upload_enabled
        ps.ssh_upload_enabled = lambda: True  # type: ignore[assignment]
        try:
            self.router.ssh_fs_write(self.ctx, {"host": "web-1", "path": "/a", "content": "hi"})
        finally:
            ps.ssh_upload_enabled = original  # type: ignore[assignment]
        self.assertEqual(self.calls[0], ("fs_write", {"host": "web-1", "path": "/a", "content": "hi"}))

    def test_upload_ops_are_gated_by_the_admin_switch(self) -> None:
        """Ops that change what is on the remote need the platform switch."""
        from awb_common.admin import platform_settings as ps

        original = ps.ssh_upload_enabled
        ps.ssh_upload_enabled = lambda: False  # type: ignore[assignment]
        try:
            for method, params in (
                (self.router.ssh_fs_write_chunk, {"data_b64": "aGk=", "offset": 0, "last": True}),
                (self.router.ssh_fs_mkdir, {}),
                (self.router.ssh_fs_rename, {"to": "/srv/app/b"}),
                (self.router.ssh_fs_delete, {}),
            ):
                with self.assertRaises(RpcError) as raised:
                    method(self.ctx, {"host": "web-1", "path": "/srv/app/a.bin", **params})
                self.assertEqual(raised.exception.code, "ssh_upload_disabled")
            self.assertEqual(self.calls, [])

            # The editor may still save a file that exists, but not create one.
            def fake_call(_ctx, op, args):
                self.calls.append((op, args))
                if op == "fs_stat":
                    if args["path"] == "/a":
                        return {"path": "/a", "type": "file"}
                    raise RpcError("no such file", "ssh_error")
                return {"ok": True}

            self.router._ssh_call = fake_call  # type: ignore[method-assign]
            self.router.ssh_fs_write(self.ctx, {"host": "web-1", "path": "/a", "content": "hi"})
            self.assertEqual([c[0] for c in self.calls], ["fs_stat", "fs_write"])
            self.calls.clear()
            with self.assertRaises(RpcError) as raised:
                self.router.ssh_fs_write(self.ctx, {"host": "web-1", "path": "/new.sh", "content": "hi"})
            self.assertEqual(raised.exception.code, "ssh_upload_disabled")
            self.assertEqual([c[0] for c in self.calls], ["fs_stat"])
        finally:
            ps.ssh_upload_enabled = original  # type: ignore[assignment]

    def test_rename_forwards_both_paths_expanded(self) -> None:
        from awb_common.admin import platform_settings as ps

        original = ps.ssh_upload_enabled
        ps.ssh_upload_enabled = lambda: True  # type: ignore[assignment]
        try:
            self.router.ssh_fs_rename(
                self.ctx, {"host": "web-1", "path": "/srv/app/a.txt", "to": "/srv/app/b.txt"}
            )
        finally:
            ps.ssh_upload_enabled = original  # type: ignore[assignment]
        self.assertEqual(
            self.calls,
            [
                (
                    "fs_rename",
                    {"host": "web-1", "path": "/srv/app/a.txt", "to": "/srv/app/b.txt"},
                )
            ],
        )

    def test_rename_requires_a_destination(self) -> None:
        from awb_common.admin import platform_settings as ps

        original = ps.ssh_upload_enabled
        ps.ssh_upload_enabled = lambda: True  # type: ignore[assignment]
        try:
            with self.assertRaises(RpcError) as raised:
                self.router.ssh_fs_rename(self.ctx, {"host": "web-1", "path": "/srv/app/a.txt"})
            self.assertEqual(raised.exception.code, "bad_params")
        finally:
            ps.ssh_upload_enabled = original  # type: ignore[assignment]
        self.assertEqual(self.calls, [])

    def test_delete_forwards_path(self) -> None:
        from awb_common.admin import platform_settings as ps

        original = ps.ssh_upload_enabled
        ps.ssh_upload_enabled = lambda: True  # type: ignore[assignment]
        try:
            self.router.ssh_fs_delete(self.ctx, {"host": "web-1", "path": "/srv/app/gone.txt"})
        finally:
            ps.ssh_upload_enabled = original  # type: ignore[assignment]
        self.assertEqual(self.calls, [("fs_delete", {"host": "web-1", "path": "/srv/app/gone.txt"})])

    def test_write_chunk_forwards_bytes_when_enabled(self) -> None:
        from awb_common.admin import platform_settings as ps

        original = ps.ssh_upload_enabled
        ps.ssh_upload_enabled = lambda: True  # type: ignore[assignment]
        try:
            self.router.ssh_fs_write_chunk(
                self.ctx,
                {
                    "host": "web-1",
                    "path": "/srv/app/a.bin",
                    "data_b64": "aGk=",
                    "offset": 4,
                    "last": True,
                },
            )
            self.router.ssh_fs_mkdir(self.ctx, {"host": "web-1", "path": "/srv/app/empty"})
        finally:
            ps.ssh_upload_enabled = original  # type: ignore[assignment]
        self.assertEqual(
            self.calls,
            [
                (
                    "fs_write_chunk",
                    {
                        "host": "web-1",
                        "path": "/srv/app/a.bin",
                        "data_b64": "aGk=",
                        "offset": 4,
                        "last": True,
                    },
                ),
                ("fs_mkdir", {"host": "web-1", "path": "/srv/app/empty"}),
            ],
        )

    def test_host_is_required(self) -> None:
        for method in (
            self.router.ssh_fs_list,
            self.router.ssh_fs_tree,
            self.router.ssh_fs_stat,
            self.router.ssh_fs_read,
            self.router.ssh_fs_read_chunk,
            self.router.ssh_fs_write,
        ):
            with self.assertRaises(RpcError) as raised:
                method(self.ctx, {"path": "/srv/app"})
            self.assertEqual(raised.exception.code, "bad_params")
        self.assertEqual(self.calls, [])

    def test_read_chunk_forwards_offset_and_length(self) -> None:
        self.router.ssh_fs_read_chunk(
            self.ctx, {"host": "web-1", "path": "/srv/app/a.png", "offset": 0, "length": 1024}
        )
        self.assertEqual(
            self.calls,
            [
                (
                    "fs_read_chunk",
                    {"host": "web-1", "path": "/srv/app/a.png", "offset": 0, "length": 1024},
                )
            ],
        )

    def test_every_fs_method_is_dispatchable(self) -> None:
        for name in (
            "ssh_fs_list",
            "ssh_fs_tree",
            "ssh_fs_stat",
            "ssh_fs_read",
            "ssh_fs_read_chunk",
            "ssh_fs_write",
            "ssh_fs_mkdir",
            "ssh_fs_rename",
            "ssh_fs_delete",
        ):
            self.assertIn(name, self.router._methods)

    def test_host_remove_uninstalls_remote_fileservice_before_local_delete(self) -> None:
        from awb_node.workspace import fs as fsmod

        original_remove = fsmod.remove_ssh_host
        original_list = fsmod.list_ssh_hosts

        def fake_list(_ssh_dir):
            return [{"id": "web-1", "host": "h", "port": 22, "user": "u", "auth": "key"}]

        def fake_remove(ssh_dir, *, id, **kwargs):
            self.calls.append(("remove_ssh_host", {"id": id}))
            return {"ok": True, "id": id}

        fsmod.list_ssh_hosts = fake_list  # type: ignore[assignment]
        fsmod.remove_ssh_host = fake_remove  # type: ignore[assignment]
        try:
            self.router.ssh_host_remove(self.ctx, {"id": "web-1"})
        finally:
            fsmod.remove_ssh_host = original_remove  # type: ignore[assignment]
            fsmod.list_ssh_hosts = original_list  # type: ignore[assignment]

        self.assertEqual(len(self.calls), 3)
        method, args = self.calls[0]
        self.assertEqual(method, "exec")
        self.assertEqual(args["host"], "web-1")
        self.assertIn(".kwork-fs", args["command"])
        self.assertIn("kill -0", args["command"])
        self.assertNotIn("pkill", args["command"])
        self.assertEqual(self.calls[1], ("remove_ssh_host", {"id": "web-1"}))
        self.assertEqual(self.calls[2], ("release", {"host": "web-1"}))

    def test_host_remove_skips_remote_cleanup_when_host_is_already_gone(self) -> None:
        """重复删除 / 点到残留行:不再去连那台已经不在名下的机器。

        helper 按 id 从同一份 hosts.json 解析主机,清单里没有就必然连不通;
        这一趟白跑还会留下一条 "cleanup failed" 的假告警。删除本身照旧成功。
        """
        from awb_node.workspace import fs as fsmod

        original_remove = fsmod.remove_ssh_host
        original_list = fsmod.list_ssh_hosts

        def fake_remove(ssh_dir, *, id, **kwargs):
            self.calls.append(("remove_ssh_host", {"id": id}))
            return {"id": id, "removed": False}

        fsmod.list_ssh_hosts = lambda _ssh_dir: []  # type: ignore[assignment]
        fsmod.remove_ssh_host = fake_remove  # type: ignore[assignment]
        try:
            result = self.router.ssh_host_remove(self.ctx, {"id": "ghost"})
        finally:
            fsmod.remove_ssh_host = original_remove  # type: ignore[assignment]
            fsmod.list_ssh_hosts = original_list  # type: ignore[assignment]

        self.assertEqual(result, {"id": "ghost", "removed": False})
        methods = [c[0] for c in self.calls]
        self.assertNotIn("exec", methods)
        self.assertEqual(self.calls[0], ("remove_ssh_host", {"id": "ghost"}))

    def test_host_remove_still_deletes_when_remote_cleanup_fails(self) -> None:
        from awb_node.workspace import fs as fsmod

        original_remove = fsmod.remove_ssh_host
        original_list = fsmod.list_ssh_hosts

        def fake_call(_ctx, method, args=None):
            self.calls.append((method, dict(args or {})))
            if method == "exec":
                raise RuntimeError("host unreachable")
            return {"ok": True}

        def fake_remove(ssh_dir, *, id, **kwargs):
            self.calls.append(("remove_ssh_host", {"id": id}))
            return {"ok": True, "id": id}

        self.router._ssh_call = fake_call  # type: ignore[method-assign]
        fsmod.list_ssh_hosts = lambda _ssh_dir: [{"id": "web-1"}]  # type: ignore[assignment]
        fsmod.remove_ssh_host = fake_remove  # type: ignore[assignment]
        try:
            result = self.router.ssh_host_remove(self.ctx, {"id": "web-1"})
        finally:
            fsmod.remove_ssh_host = original_remove  # type: ignore[assignment]
            fsmod.list_ssh_hosts = original_list  # type: ignore[assignment]
        self.assertEqual(result, {"ok": True, "id": "web-1"})
        self.assertEqual(self.calls[0][0], "exec")
        self.assertEqual(self.calls[1], ("remove_ssh_host", {"id": "web-1"}))


if __name__ == "__main__":
    unittest.main()
