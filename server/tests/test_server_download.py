from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient

from awb_common.config import load_settings
from awb_common.cli import create_app
from awb_common.node_ops import NodeOpsError, UserProjectionStore
from awb_common.node_tokens import NodeTokenSigner
from awb_common.store.types import Operator
from test_mysql_util import settings_for_test


class UserProjectionStoreTests(unittest.TestCase):
    class ProjectionStore:
        def __init__(self, operators_root: Path) -> None:
            self.operators_root = operators_root
            self.operators: dict[str, Operator] = {}
            self.create_calls: list[dict] = []

        def get_operator_by_name(self, name: str) -> Operator | None:
            return self.operators.get(name)

        def list_operators(self) -> list[Operator]:
            return list(self.operators.values())

        def create_operator(
            self,
            name: str,
            display_name: str | None = None,
            **options,
        ) -> Operator:
            self.create_calls.append({"name": name, "display_name": display_name, **options})
            root = Path(options["personal_root"])
            root.mkdir(parents=True, exist_ok=True)
            operator = Operator(
                id="op_local",
                name=name,
                display_name=display_name or name,
                personal_root=str(root),
                created_at="2026-08-18T00:00:00+00:00",
                unix_user=options.get("unix_user"),
                home_dir=options.get("home_dir"),
            )
            self.operators[name] = operator
            return operator

        def update_operator(self, operator_id: str, **changes) -> Operator | None:
            operator = next(
                (row for row in self.operators.values() if row.id == operator_id),
                None,
            )
            if operator is not None and "display_name" in changes:
                operator.display_name = changes["display_name"]
            return operator

        def set_operator_lifecycle(self, operator_id: str, lifecycle: str) -> Operator | None:
            operator = next(
                (row for row in self.operators.values() if row.id == operator_id),
                None,
            )
            if operator is not None:
                operator.lifecycle = lifecycle
                operator.active = lifecycle == "active"
            return operator

        def set_operator_active(self, operator_id: str, active: bool) -> Operator | None:
            operator = next(
                (row for row in self.operators.values() if row.id == operator_id),
                None,
            )
            if operator is not None:
                operator.active = active
            return operator

        def set_operator_kind(self, operator_id: str, kind: str) -> Operator | None:
            operator = next(
                (row for row in self.operators.values() if row.id == operator_id),
                None,
            )
            if operator is not None:
                operator.kind = kind
            return operator

    def test_projection_uses_username_paths_but_keeps_user_id_as_database_name(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "operators"
            store = self.ProjectionStore(root)
            projections = UserProjectionStore(store, Path(tmp) / "projections.json")

            operator = projections.upsert({
                "user_id": "user_immutable_123",
                "username": "alice",
                "display_name": "Alice",
                "kind": "human",
                "assignment_revision": 1,
                "session_epoch": 1,
            })

            self.assertEqual(operator.name, "user_immutable_123")
            self.assertEqual(operator.personal_root, str((root / "alice").resolve()))
            self.assertEqual(operator.home_dir, str((root / "alice" / "home").resolve()))
            self.assertEqual(operator.unix_user, "awb_alice")
            self.assertEqual(store.create_calls[0]["name"], "user_immutable_123")
            self.assertEqual(
                Path(store.create_calls[0]["personal_root"]),
                (root / "alice").resolve(),
            )

    def test_projection_records_account_kind_and_requires_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store = self.ProjectionStore(Path(tmp) / "operators")
            projections = UserProjectionStore(store, Path(tmp) / "projections.json")
            payload = {"user_id": "user_ai_1", "username": "emp-a", "assignment_revision": 1, "session_epoch": 1}

            with self.assertRaises(NodeOpsError):
                projections.upsert(payload)
            with self.assertRaises(NodeOpsError):
                projections.upsert({**payload, "kind": "robot"})
            self.assertEqual(projections.upsert({**payload, "kind": "ai"}).kind, "ai")
            # 种类跟着投影改：下一次对账带 human 就改回来
            self.assertEqual(
                projections.upsert({**payload, "kind": "human", "assignment_revision": 2}).kind, "human"
            )

    def test_projection_rejects_username_path_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store = self.ProjectionStore(Path(tmp) / "operators")
            projections = UserProjectionStore(store, Path(tmp) / "projections.json")

            for username in ("../escape", "nested/name", "nested\\name", str(Path(tmp).resolve())):
                with self.subTest(username=username), self.assertRaises(NodeOpsError):
                    projections.upsert({
                        "user_id": "user_immutable_123",
                        "username": username,
                        "kind": "human",
                        "assignment_revision": 1,
                    })
            self.assertEqual(store.create_calls, [])


@unittest.skipIf(
    os.name == "posix" and os.geteuid() != 0,
    "需要 root：节点启动要 bwrap 沙箱自检并 useradd 建 operator 用户",
)
class DownloadTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tempdir = tempfile.TemporaryDirectory(prefix="awb-download-test-")
        settings = settings_for_test(Path(self.tempdir.name), admin_token="admin-test")
        settings.role = "execution-node"
        settings.node_id = "node-test"
        settings.node_credential = "node-local-secret"
        signer = NodeTokenSigner(Ed25519PrivateKey.generate())
        settings.control_signing_public_key = signer.public_key_pem
        self.app = create_app(settings)
        self.store = self.app.state.store
        self.app.state.projections.upsert({"user_id": "alice", "username": "alice", "display_name": "Alice", "kind": "human", "assignment_revision": 1, "session_epoch": 1})
        self.app.state.projections.upsert({"user_id": "bob", "username": "bob", "display_name": "Bob", "kind": "human", "assignment_revision": 1, "session_epoch": 1})
        self.alice_token, _ = signer.issue_access_token(
            user_id="alice", node_id="node-test", assignment_revision=1, ttl_seconds=300
        )
        self.bob_token, _ = signer.issue_access_token(
            user_id="bob", node_id="node-test", assignment_revision=1, ttl_seconds=300
        )
        self.node_admin_token, _ = signer.issue_admin_token(node_id="node-test", ttl_seconds=300)
        self.alice_workspace_ticket, _ = signer.issue_workspace_token(
            user_id="alice", actor_id="bob", node_id="node-test", assignment_revision=1, session_epoch=1,
            ttl_seconds=300,
        )
        self.client = TestClient(self.app)
        self.client.__enter__()
        alice_workspace = self._rpc(self.alice_token, "workspace_create", {"name": "proj"})
        bob_workspace = self._rpc(self.bob_token, "workspace_create", {"name": "proj"})
        self.assertEqual(alice_workspace.status_code, 200, alice_workspace.text)
        self.assertEqual(bob_workspace.status_code, 200, bob_workspace.text)

    def tearDown(self) -> None:
        self.client.__exit__(None, None, None)
        self.tempdir.cleanup()

    def _headers(self, token: str) -> dict[str, str]:
        return {"Authorization": f"Bearer {token}"}

    def _rpc(self, token: str, method: str, params: dict | None = None):
        response = self.client.post(
            "/rpc",
            headers=self._headers(token),
            json={"method": method, "params": params or {}},
        )
        self.assertNotEqual(response.status_code, 429, response.text)
        return response

    def _upload(self, token: str, path: str, content: bytes):
        response = self.client.post(
            "/fs/upload",
            headers=self._headers(token),
            params={"workspace": "proj", "path": path},
            content=content,
        )
        self.assertNotEqual(response.status_code, 429, response.text)
        return response

    def _download(self, token: str, path: str):
        return self.client.get(
            "/fs/download",
            headers=self._headers(token),
            params={"workspace": "proj", "path": path},
        )

    def test_upload_into_new_subdir_then_tree_lists_it(self) -> None:
        response = self._upload(self.alice_token, "uploads/a/b.txt", b"hello")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["result"]["size"], 5)

        tree = self._rpc(self.alice_token, "fs_tree", {"workspace": "proj"})
        self.assertEqual(tree.status_code, 200, tree.text)
        items = {(i["type"], i["relPath"]) for i in tree.json()["result"]["items"]}
        self.assertIn(("dir", "uploads/a"), items)
        self.assertIn(("file", "uploads/a/b.txt"), items)

    def test_upload_unexpected_error_returns_json(self) -> None:
        with mock.patch("awb_node.workspace.fs.fs_stream_to_file", side_effect=RuntimeError("boom")):
            response = self._upload(self.alice_token, "uploads/x.txt", b"x")
        self.assertEqual(response.status_code, 500, response.text)
        self.assertEqual(response.json()["code"], "fs_upload_failed")
        self.assertIn("boom", response.json()["error"])

    def test_upload_anonymous_is_401_before_body_is_read(self) -> None:
        with mock.patch("awb_node.app._fs_upload_stream", side_effect=AssertionError("body read before auth")) as stream:
            response = self.client.post(
                "/fs/upload",
                params={"workspace": "proj", "path": "uploads/anon.bin"},
                content=b"x" * 16,
            )
        self.assertEqual(response.status_code, 401, response.text)
        stream.assert_not_called()

    def test_upload_over_declared_limit_is_413_and_writes_nothing(self) -> None:
        with mock.patch("awb_common.admin.platform_settings.upload_max_bytes", return_value=8):
            response = self._upload(self.alice_token, "uploads/big.bin", b"x" * 16)
        self.assertEqual(response.status_code, 413, response.text)
        self.assertEqual(response.json()["code"], "fs_too_large")
        self.assertEqual(self._download(self.alice_token, "uploads/big.bin").status_code, 404)

    def test_upload_staged_overflow_maps_to_413(self) -> None:
        from awb_node.app import _StagedUploadTooLarge

        with mock.patch("awb_node.app._fs_upload_stream", new=mock.AsyncMock(side_effect=_StagedUploadTooLarge(8))):
            response = self._upload(self.alice_token, "uploads/big.bin", b"x" * 4)
        self.assertEqual(response.status_code, 413, response.text)
        self.assertEqual(response.json()["code"], "fs_too_large")
        self.assertEqual(response.json()["error"], "file too large (max 8 bytes)")

    def test_agent_capabilities_without_agent_is_400_over_http(self) -> None:
        for params in ({}, {"agent": "not-a-real-agent"}):
            response = self._rpc(self.alice_token, "agent_capabilities", params)
            self.assertEqual(response.status_code, 400, response.text)
            self.assertEqual(response.json()["code"], "bad_params")

    def test_fs_watch_passes_hide_meta_files_query_to_bridge(self) -> None:
        from awb_node.workspace.fs_watch import WorkspaceWatchHost

        self.assertEqual(self._rpc(self.alice_token, "fs_mkdir", {"workspace": "proj", "path": "meta_dir"}).status_code, 200)
        seen: list[bool] = []

        async def fake_bridge(_host, websocket, *, operator_id, root, workspace_root, hide_meta_files=True):
            self.assertEqual(root, workspace_root / "meta_dir")
            seen.append(hide_meta_files)
            await websocket.accept()
            await websocket.close()

        with mock.patch.object(WorkspaceWatchHost, "bridge_websocket", fake_bridge):
            for query in ("", "&hide_meta_files=1", "&hide_meta_files=0"):
                with self.client.websocket_connect(
                    f"/fs/watch?workspace=proj&path=meta_dir{query}",
                    headers=self._headers(self.alice_token),
                ):
                    pass
        self.assertEqual(seen, [True, True, False])

    def test_execution_node_excludes_global_routes_and_admin_rpc(self) -> None:
        paths = {getattr(route, "path", "") for route in self.app.routes}
        self.assertNotIn("/auth/login", paths)
        self.assertFalse(any(path.startswith("/admin") for path in paths))
        self.assertFalse(any(path.startswith("/client-updates") for path in paths))
        response = self._rpc(self.alice_token, "admin_stats")
        self.assertEqual(response.status_code, 404, response.text)
        self.assertEqual(response.json()["code"], "unknown_method")

    def _internal(self, method: str, params: dict | None = None, token: str | None = None):
        return self.client.post(
            "/internal/admin",
            headers=self._headers(token or self.node_admin_token),
            json={"method": method, "params": params or {}},
        )

    def test_internal_admin_accepts_local_credential_and_node_admin_token(self) -> None:
        local = self._internal("node_status", token="node-local-secret")
        self.assertEqual(local.status_code, 200, local.text)
        self.assertEqual(local.json()["result"]["node_id"], "node-test")

        remote = self._internal("node_status")
        self.assertEqual(remote.status_code, 200, remote.text)
        self.assertEqual(remote.json()["result"]["node_id"], "node-test")

        rejected = self._internal("node_status", token="wrong-secret")
        self.assertEqual(rejected.status_code, 401, rejected.text)

    def test_internal_admin_rejects_unknown_method_with_http_contract(self) -> None:
        response = self._internal("admin_stats")
        self.assertEqual(response.status_code, 404, response.text)
        self.assertEqual(response.json()["code"], "unknown_method")
        self.assertNotIn("result", response.json())

    def test_internal_admin_settings_contract_uses_admin_service_semantics(self) -> None:
        original = self._internal("settings_get").json()["result"]
        secret = "glpat-node-admin-secret"
        patched = self._internal(
            "settings_patch",
            {
                "gitlab_base_url": "https://gitlab.example.com",
                "gitlab_project_path": "group/project",
                "gitlab_token": secret,
                "upload_max_bytes": 64 * 1024 * 1024,
                "workspace_quota_enabled": True,
                "workspace_quota_bytes": 512 * 1024 * 1024,
            },
        )
        self.assertEqual(patched.status_code, 200, patched.text)
        result = patched.json()["result"]
        self.assertEqual(result["gitlab"]["token"], secret)
        self.assertNotEqual(result["gitlab"]["token_fingerprint"], secret)
        self.assertEqual(result["upload"]["max_bytes"], 64 * 1024 * 1024)
        self.assertTrue(result["workspace"]["quota_enabled"])

        fetched = self._internal("settings_get")
        self.assertEqual(fetched.status_code, 200, fetched.text)
        self.assertEqual(fetched.json()["result"]["gitlab"]["token"], secret)
        rejected = self._internal("settings_patch", {"public_base_url": "https://forbidden.example"})
        self.assertEqual(rejected.status_code, 400, rejected.text)
        self.assertEqual(rejected.json()["code"], "bad_params")

        restore = {
            "gitlab_base_url": original["gitlab"]["base_url"] or "",
            "gitlab_project_path": original["gitlab"]["project_path"] or "",
            "upload_max_bytes": original["upload"]["max_bytes"],
            "workspace_quota_enabled": original["workspace"]["quota_enabled"],
            "workspace_quota_bytes": original["workspace"]["quota_bytes"],
        }
        original_gitlab_token = original["gitlab"].get("token")
        if original_gitlab_token:
            restore["gitlab_token"] = original_gitlab_token
        else:
            restore["clear_gitlab_token"] = True
        restored = self._internal("settings_patch", restore)
        self.assertEqual(restored.status_code, 200, restored.text)

    def test_internal_admin_delegates_full_node_and_user_contract(self) -> None:
        user_id = "alice"
        expected_calls = {
            "model_catalog_refresh": ("model_catalog_refresh", {}, {"catalog": []}),
            "model_connection_test": ("model_connection_test", {"model_id": "model-a", "engine": "claude"}, {"ok": True}),
            "model_override_set": ("model_override_set", {"model_id": "model-a", "context_window": 100000}, {"ok": True}),
            "model_override_delete": ("model_override_delete", {"model_id": "model-a"}, {"ok": True}),
            "claude_credential_status": ("engine_auth_get", {}, {"ready": True}),
            "claude_credential_sync": ("claude_auth_sync_host", {}, {"ready": True}),
            "claude_credential_verify": ("claude_auth_verify", {}, {"verify": {"ok": True}}),
            "claude_credential_clear": ("claude_auth_clear", {}, {"ready": False}),
            "codex_credential_status": ("codex_auth_status", {}, {"ready": True}),
            "codex_credential_sync": ("codex_auth_sync_host", {}, {"ready": True}),
            "codex_credential_verify": ("codex_auth_verify", {}, {"verify": {"ok": True}}),
            "codex_credential_clear": ("codex_auth_clear", {}, {"ready": False}),
            "user_detail": ("get_operator", {"user_id": user_id}, {"name": user_id}),
            "user_workspace_create": ("create_workspace", {"user_id": user_id, "workspace_name": "docs"}, {"name": "docs"}),
            "user_quota_set": ("update_operator", {"user_id": user_id, "workspace_quota_bytes": 0}, {"name": user_id}),
            "user_doctor": ("operator_doctor", {"user_id": user_id}, {"ok": True}),
            "user_provision": ("provision_operator", {"user_id": user_id}, {"ok": True}),
        }
        admin = self.app.state.admin
        for method, (service_method, params, service_result) in expected_calls.items():
            with self.subTest(method=method), mock.patch.object(
                admin, service_method, return_value=service_result
            ) as called:
                response = self._internal(method, params)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["result"], service_result)
                self.assertTrue(called.called)

        workspaces = self._internal("user_workspace_list", {"user_id": user_id})
        self.assertEqual(workspaces.status_code, 200, workspaces.text)
        self.assertIn("proj", {row["name"] for row in workspaces.json()["result"]["workspaces"]})
        stopped = self._internal("user_runtime_stop", {"user_id": user_id})
        self.assertEqual(stopped.status_code, 200, stopped.text)
        self.assertEqual(stopped.json()["result"]["user_id"], user_id)
        snapshot = self._internal("resource_snapshot", {"refresh": False})
        self.assertEqual(snapshot.status_code, 200, snapshot.text)

        leaked = self._internal("claude_credential_sync", {"accessToken": "must-not-cross-cp"})
        self.assertEqual(leaked.status_code, 400, leaked.text)
        leaked = self._internal("codex_credential_sync", {"accessToken": "must-not-cross-cp"})
        self.assertEqual(leaked.status_code, 400, leaked.text)
        self.assertNotIn("must-not-cross-cp", str(self.app.state.admin.engine_auth_get()))
        removed_setting = self._internal("settings_patch", {"removed_setting": True})
        self.assertEqual(removed_setting.status_code, 400, removed_setting.text)
        removed_user_operation = self._internal(
            "user_isolation_set", {"user_id": user_id}
        )
        self.assertEqual(removed_user_operation.status_code, 404, removed_user_operation.text)
        self.assertEqual(removed_user_operation.json()["code"], "unknown_method")

    def test_user_provision_rebinds_missing_unix_user(self) -> None:
        admin = self.app.state.admin
        missing = {"ok": False, "code": "isolation_unix_user_missing", "error": "missing"}
        success = {"ok": True, "doctor": {"ok": True}}
        rebound = {"ok": True, "unix_user": "awb_alice", "unix_uid": 30003}
        with mock.patch.object(admin, "provision_operator", side_effect=[missing, success]) as provision, mock.patch.object(
            admin, "rebind_operator_unix", return_value=rebound
        ) as rebind:
            response = self._internal("user_provision", {"user_id": "alice"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["result"]["rebound"], rebound)
        self.assertEqual(provision.call_count, 2)
        rebind.assert_called_once()

    def test_session_list_filters_by_user_id(self) -> None:
        # engine 必填是本轮 A2 的产品契约（缺省成 claude 会静默记错账）。
        # session_create 落的是占位行（resume_id 空、status idle），session_list
        # 默认只列真实会话，这里传 include_placeholders 才能查到刚建的行。
        self._rpc(self.alice_token, "session_create", {"workspace": "proj", "title": "Alice", "engine": "claude"})
        self._rpc(self.bob_token, "session_create", {"workspace": "proj", "title": "Bob", "engine": "claude"})
        sessions = self._internal("session_list", {"user_id": "alice", "include_placeholders": True})
        self.assertEqual(sessions.status_code, 200, sessions.text)
        self.assertEqual({row["operator"] for row in sessions.json()["result"]["sessions"]}, {"alice"})

    def test_disabled_limit_preserves_auth_and_revocation(self) -> None:
        for _ in range(4):
            response = self._rpc(self.alice_token, "whoami")
            self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self._upload(self.alice_token, "many.bin", b"x").status_code, 200)
        for _ in range(3):
            self.assertEqual(self._download(self.alice_token, "many.bin").status_code, 200)
        self.assertEqual(self._download("invalid-token", "many.bin").status_code, 401)

    def test_binary_large_empty_and_safe_disposition(self) -> None:
        cases = {
            "bin/data.bin": bytes(range(256)) * 4,
            "large/payload.bin": os.urandom(2 * 1024 * 1024 + 123),
            "empty.dat": b"",
            "names/report; final-数据.bin": b"named",
        }
        for path, content in cases.items():
            with self.subTest(path=path):
                uploaded = self._upload(self.alice_token, path, content)
                self.assertEqual(uploaded.status_code, 200, uploaded.text)
                downloaded = self._download(self.alice_token, path)
                self.assertEqual(downloaded.status_code, 200, downloaded.text)
                self.assertEqual(downloaded.content, content)
                self.assertEqual(downloaded.headers["content-length"], str(len(content)))
                disposition = downloaded.headers["content-disposition"]
                self.assertTrue(disposition.startswith("attachment; filename="))
                self.assertNotIn("\r", disposition)
                self.assertNotIn("\n", disposition)

    def test_download_rejects_directory_traversal_and_other_workspace(self) -> None:
        self.assertEqual(self._upload(self.alice_token, "private/secret.bin", b"alice").status_code, 200)
        directory = self._download(self.alice_token, "private")
        self.assertEqual(directory.status_code, 400, directory.text)
        self.assertEqual(directory.json()["code"], "fs_not_file")
        for path in ("../outside", "../../bob/workspaces/proj/file", "/etc/passwd"):
            with self.subTest(path=path):
                response = self._download(self.alice_token, path)
                self.assertEqual(response.status_code, 400, response.text)
                self.assertIn(response.json()["code"], {"fs_path_invalid", "fs_path_escape"})
        other = self._download(self.bob_token, "private/secret.bin")
        self.assertEqual(other.status_code, 404, other.text)

    def test_download_honors_range_for_streamed_media(self) -> None:
        # 桌面播放工作区视频时按 Range 分段取，拖进度条不用整段下完。
        self.assertEqual(self._upload(self.alice_token, "clip.mp4", b"0123456789").status_code, 200)
        response = self.client.get(
            "/fs/download",
            headers={**self._headers(self.alice_token), "Range": "bytes=2-5"},
            params={"workspace": "proj", "path": "clip.mp4"},
        )
        self.assertEqual(response.status_code, 206, response.text)
        self.assertEqual(response.content, b"2345")
        self.assertEqual(response.headers["content-range"], "bytes 2-5/10")

    def _op_put(self, token: str, path: str, content: bytes, *, workspace: str | None = None, overwrite: bool = False):
        params = {"path": path, "overwrite": "true" if overwrite else "false"}
        if workspace:
            params["workspace"] = workspace
        return self.client.post(
            "/fs/operator/put",
            headers=self._headers(token),
            params=params,
            content=content,
        )

    def _op_get(self, token: str, path: str, *, workspace: str | None = None):
        params = {"path": path}
        if workspace:
            params["workspace"] = workspace
        return self.client.get("/fs/operator/get", headers=self._headers(token), params=params)

    def test_operator_fs_reaches_home_as_the_operator(self) -> None:
        alice = self.store.get_operator_by_name("alice")
        target = f"{alice.personal_root}/home/xfer/a.bin"
        content = os.urandom(300 * 1024)
        put = self._op_put(self.alice_token, target, content)
        self.assertEqual(put.status_code, 200, put.text)
        st = os.stat(target)
        # operator 自己写的：属主是它，不是 root。
        self.assertEqual((st.st_uid, st.st_gid), (alice.unix_uid, alice.unix_gid))
        self.assertEqual(st.st_mode & 0o777, 0o644)
        self.assertEqual(os.stat(Path(target).parent).st_uid, alice.unix_uid)
        got = self._op_get(self.alice_token, target)
        self.assertEqual(got.status_code, 200, got.text)
        self.assertEqual(got.content, content)
        again = self._op_put(self.alice_token, target, b"x")
        self.assertEqual(again.status_code, 409, again.text)
        self.assertEqual(self._op_put(self.alice_token, target, b"x", overwrite=True).status_code, 200)

    def test_operator_fs_relative_path_lands_in_workspace(self) -> None:
        put = self._op_put(self.alice_token, "out/r.txt", b"rel", workspace="proj")
        self.assertEqual(put.status_code, 200, put.text)
        self.assertEqual(self._download(self.alice_token, "out/r.txt").content, b"rel")
        self.assertEqual(self._op_get(self.alice_token, "out/r.txt", workspace="proj").content, b"rel")

    def test_operator_fs_stays_inside_operator_reach(self) -> None:
        alice = self.store.get_operator_by_name("alice")
        bob = self.store.get_operator_by_name("bob")
        bob_file = f"{bob.personal_root}/home/bob.txt"
        self.assertEqual(self._op_put(self.bob_token, bob_file, b"bob").status_code, 200)
        state_file = Path(alice.personal_root) / "state" / "secret.txt"
        state_file.parent.mkdir(parents=True, exist_ok=True)
        state_file.write_text("s", encoding="utf-8")
        # 测试里个人根建在 /tmp 下：bob 的路径对 alice 来说是个人根之外的 /tmp，
        # 先被 fs_private_tmp 拦；生产里它在 /data/operators 下，由沙箱挡。两种都是拒绝。
        for path in (bob_file, str(state_file), "/etc/shadow"):
            with self.subTest(read=path):
                response = self._op_get(self.alice_token, path)
                self.assertIn(response.json()["code"], {"fs_not_found", "fs_private_tmp"}, response.text)
        self.assertEqual(self._op_get(self.alice_token, "/etc/passwd").status_code, 200)
        for path in (f"{bob.personal_root}/home/x", f"{alice.personal_root}/state/x", "/usr/local/x", "/etc/x"):
            with self.subTest(write=path):
                response = self._op_put(self.alice_token, path, b"x")
                self.assertIn(response.json()["code"], {"fs_write_failed", "fs_private_tmp"}, response.text)
                self.assertFalse(Path(path).exists())
        tmp = self._op_put(self.alice_token, "/tmp/a", b"x")
        self.assertEqual(tmp.status_code, 400, tmp.text)
        self.assertEqual(tmp.json()["code"], "fs_private_tmp")

    def test_missing_registered_workspace_http_access_does_not_recreate_root(self) -> None:
        alice = self.store.get_operator_by_name("alice")
        for name in ("default", "proj", "acc-history", "ssh-scratch"):
            with self.subTest(workspace=name):
                workspace = self.store.get_workspace(alice, name)
                if workspace is None:
                    created = self._rpc(self.alice_token, "workspace_create", {"name": name})
                    self.assertEqual(created.status_code, 200, created.text)
                    workspace = self.store.get_workspace(alice, name)
                root = Path(workspace.path)
                root.rmdir()
                requests = [
                    lambda: self._rpc(self.alice_token, "fs_write", {"workspace": name, "path": "acc-new/text.txt", "content": "keep"}),
                    lambda: self._rpc(self.alice_token, "fs_write_bytes", {"workspace": name, "path": "acc-new/bytes.bin", "content_base64": "a2VlcA=="}),
                    lambda: self._rpc(self.alice_token, "fs_mkdir", {"workspace": name, "path": "acc-new/sub"}),
                    lambda: self._rpc(self.alice_token, "fs_list", {"workspace": name, "path": ""}),
                    lambda: self.client.post("/fs/upload", headers=self._headers(self.alice_token), params={"workspace": name, "path": "acc-new/upload.bin"}, content=b"keep"),
                    lambda: self._op_put(self.alice_token, "acc-new/operator.bin", b"keep", workspace=name),
                    lambda: self._op_get(self.alice_token, "acc-new/operator.bin", workspace=name),
                    lambda: self.client.get("/fs/download", headers=self._headers(self.alice_token), params={"workspace": name, "path": "acc-new/upload.bin"}),
                ]
                for request in requests:
                    response = request()
                    self.assertEqual(response.status_code, 404, response.text)
                    self.assertEqual(response.json()["code"], "workspace_missing", response.text)
                    self.assertIn("unavailable", response.json()["error"])
                    self.assertFalse(root.exists())
                    self.assertEqual(self.store.get_workspace(alice, name), workspace)

    def test_fs_list_returns_entries(self) -> None:
        self.assertEqual(self._upload(self.alice_token, "listed.bin", b"listed").status_code, 200)
        response = self._rpc(
            self.alice_token, "fs_list", {"workspace": "proj", "path": ""}
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertIn("listed.bin", {entry["name"] for entry in response.json()["result"]["entries"]})

    def test_workspace_ticket_reaches_workspace_files_only(self) -> None:
        from unittest.mock import patch

        with patch("awb_node.team.runner.CPClient.post", return_value={"allowed": True, "blocked_workspaces": [], "ssh_denied": False}):
            self._assert_workspace_ticket_scope()
        with patch("awb_node.team.runner.CPClient.post", return_value={"allowed": False}) as recheck:
            denied = self._download(self.alice_workspace_ticket, "by-manager.txt")
        self.assertEqual(denied.status_code, 403, denied.text)
        self.assertEqual(denied.json()["detail"]["code"], "auth_workspace_access_revoked")
        self.assertEqual(recheck.call_args.args[0], "/node/v1/employees/alice/workspace-permission")
        self.assertEqual(recheck.call_args.args[1], {"actor_id": "bob"})

    def _assert_workspace_ticket_scope(self) -> None:
        ticket = self.alice_workspace_ticket
        self.assertEqual(self._upload(ticket, "by-manager.txt", b"hi").status_code, 200)
        listed = self._rpc(ticket, "fs_list", {"workspace": "proj", "path": ""})
        self.assertEqual(listed.status_code, 200, listed.text)
        self.assertIn("by-manager.txt", {e["name"] for e in listed.json()["result"]["entries"]})
        self.assertEqual(self._download(ticket, "by-manager.txt").content, b"hi")
        alice = self.store.get_operator_by_name("alice")
        # HOME（~/.ssh、凭证）够不着：无 workspace 的下载、personal_stat、/fs/operator/* 都拒
        home_file = f"{alice.personal_root}/home/.profile"
        Path(home_file).write_text("x")
        denied = self.client.get("/fs/download", headers=self._headers(ticket), params={"path": home_file})
        self.assertEqual(denied.status_code, 403, denied.text)
        stat = self._rpc(ticket, "personal_stat", {"path": home_file})
        self.assertEqual(stat.json()["code"], "auth_workspace_scope", stat.text)
        self.assertEqual(self._op_get(ticket, home_file).status_code, 401)
        # 建会话、跑命令、管主机都不行
        for method in ("workspace_exec", "workspace_create", "ssh_host_list"):
            self.assertEqual(self._rpc(ticket, method, {}).json()["code"], "auth_workspace_scope", method)


if __name__ == "__main__":
    unittest.main()
