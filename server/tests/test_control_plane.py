from __future__ import annotations

import json
import os
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from sqlalchemy import create_engine, event, select
from sqlalchemy.pool import StaticPool

from awb_common.config import Settings, load_settings
from awb_cp import models
from awb_cp.service import (
    ControlPlaneService,
    ImmutableUsernameError,
    LoginError,
    ValidationError,
)
from awb_cp.control_store import AuthenticationError, ControlStore, SCHEMA_VERSION, hash_secret
from awb_cp.app import create_control_plane_app
from awb_common.node_tokens import NodeTokenError, NodeTokenSigner, NodeTokenVerifier
from awb_node.agent import NodeAgent


def sqlite_control_store() -> ControlStore:
    """真的 ControlStore，只把底下的库换成 SQLite 内存库。

    ``StaticPool`` 不能省：``sqlite://`` 每开一条新连接就是一个全新的空库，不共用同一
    条连接的话建好的表会凭空消失。外键在 SQLite 上默认不生效，也必须显式打开——删分组
    时账号回落（ON DELETE SET NULL）和绑定行清理（ON DELETE CASCADE）都压在它上面。
    """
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


class ControlPlaneServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = sqlite_control_store()
        self.signer = NodeTokenSigner(Ed25519PrivateKey.generate())
        self.service = ControlPlaneService(
            self.store,
            self.signer,
            Settings(),
            node_access_ttl_seconds=600,
            node_admin_ttl_seconds=120,
        )

    def test_schema_version_matches_store(self) -> None:
        # 本分支把 CP schema 推到 11（分组 v4、属性入表 v5、属性按引擎分 v6、
        # 删人工档位列 v7、删模型登记表并给绑定去外键 v8、加迁移作业表 v9、
        # 登录凭证收成一枚：加 session_epoch / last_login_at、删 control_sessions v10、
        # 节点自注册待审批队列 node_registrations v11、管理员自定义档位列 v12、
        # 迁移作业表换成按轮进度列 v13、users.kind 与 Team 模式各表 v14）。
        self.assertEqual(SCHEMA_VERSION, 14)
        with self.store._session() as session:
            stamped = session.scalar(
                select(models.SchemaMeta.version).where(
                    models.SchemaMeta.component == "control-plane"
                )
            )
        self.assertEqual(stamped, 14)

    def test_node_lifecycle_and_credential_rotation(self) -> None:
        created = self.service.create_node(name="node-a", public_url="https://node-a.example/")
        node_id = created["node"]["id"]
        credential = created["credential"]
        self.assertEqual(created["node"]["status"], "offline")
        self.assertEqual(created["warnings"], ["node_offline"])
        self.assertTrue(self.store.authenticate_node_credential(node_id, credential))
        with self.store._session() as session:
            stored = session.scalars(select(models.NodeCredential)).one()
            self.assertEqual(stored.credential_hash, hash_secret(credential))
            # 明文凭据不许落库：整行任何一列都不能包含它。
            self.assertNotIn(credential, str(stored.__dict__))

        registered = self.service.register_node(
            node_id=node_id,
            credential=credential,
            server_version="1.2.3",
            metadata={"cpu_percent": 12.5, "running_sessions": 2},
        )
        self.assertEqual(registered["node"]["status"], "online")
        self.assertEqual(registered["node"]["server_version"], "1.2.3")
        self.assertTrue(registered["node_admin_token"])
        self.assertEqual(registered["warnings"], [])

        heartbeat = self.service.heartbeat_node(
            node_id=node_id, credential=credential, metadata={"disk_percent": 40}
        )
        self.assertEqual(heartbeat["node"]["metadata"], {"disk_percent": 40})

    def test_unknown_node_cannot_register_without_installation(self) -> None:
        with self.assertRaises(AuthenticationError):
            self.service.register_node(node_id="node-new", credential="self-generated", public_url="https://new.example")
        self.assertIsNone(self.store.get_node("node-new"))

    def test_credential_mismatch_registration_does_not_touch_live_node(self) -> None:
        """拒绝不匹配的凭证，不改动原节点的地址、名称、状态和有效凭证。"""
        created = self.service.create_node(name="node-a", public_url="https://node-a.example")
        node_id = created["node"]["id"]
        self.service.register_node(node_id=node_id, credential=created["credential"])
        before = self.store.get_node(node_id)

        with self.assertRaises(AuthenticationError):
            self.service.register_node(node_id=node_id, credential="attacker-chosen-credential",
                                       name="node-a", public_url="https://attacker.example", source_ip="203.0.113.9")

        after = self.store.get_node(node_id)
        self.assertEqual(after["public_url"], before["public_url"])
        self.assertEqual(after["name"], before["name"])
        self.assertEqual(after["status"], before["status"])
        self.assertFalse(self.store.authenticate_node_credential(node_id, "attacker-chosen-credential"))
        self.assertTrue(self.store.authenticate_node_credential(node_id, created["credential"]))

    def test_empty_credential_cannot_register(self) -> None:
        with self.assertRaises(AuthenticationError):
            self.service.register_node(node_id="node-x", credential="", public_url="https://x.example")
        self.assertIsNone(self.store.get_node("node-x"))


    def test_node_id_shape_is_enforced(self) -> None:
        """自注册的 node_id 是外部输入且直接落主键列，形状要在这里卡死。"""
        for bad in ("", "   ", "a" * 65, "node/../evil", "node id"):
            with self.assertRaises(ValidationError):
                self.service.register_node(
                    node_id=bad, credential="c", public_url="https://x.example"
                )

    def test_assignment_allows_offline_with_warning(self) -> None:
        node = self.service.create_node(
            name="offline-node", public_url="https://offline.example"
        )["node"]
        user = self.service.create_user(
            username="alice", password="password-123", node_id=node["id"]
        )
        self.assertEqual(user["warnings"], ["node_offline"])
        login = self.service.password_login(username="alice", password="password-123")
        self.assertEqual(login["warnings"], ["node_offline"])
        self.assertEqual(login["node"]["id"], node["id"])
        self.assertEqual(login["node"]["url"], "https://offline.example")
        self.assertEqual(login["node"]["status"], "offline")
        self.assertNotIn("maintenance", login["node"])

    def test_password_login_refresh_and_logout_rotate_opaque_session(self) -> None:
        node_created = self.service.create_node(name="node-a", public_url="https://node-a.example")
        node_id = node_created["node"]["id"]
        self.service.register_node(node_id=node_id, credential=node_created["credential"])
        user = self.service.create_user(
            username="alice", password="password-123", display_name="Alice", node_id=node_id
        )["user"]

        with self.assertRaises(LoginError):
            self.service.password_login(username="alice", password="wrong-password")
        login = self.service.password_login(username="alice", password="password-123")
        self.assertEqual(login["user"]["id"], user["id"])
        self.assertTrue(login["node_token"])
        self.assertIn("node_token_expires_at", login)
        self.assertNotIn("control_token", login)
        first_token = login["node_token"]

        # 换票：拿同一枚票换一枚新的，旧的仍然能换（没有「换过就作废」这回事了）。
        refreshed = self.service.refresh_node_token(first_token)
        self.assertNotEqual(refreshed["node_token"], first_token)
        self.assertTrue(self.service.refresh_node_token(first_token)["node_token"])

        # 登出：把会话代数推进一格，此前签发的票一律换不动了。
        self.assertTrue(self.service.logout(refreshed["node_token"])["logged_out"])
        with self.assertRaises(AuthenticationError):
            self.service.refresh_node_token(refreshed["node_token"])
        with self.assertRaises(AuthenticationError):
            self.service.refresh_node_token(first_token)

    def test_password_reset_revokes_existing_tickets(self) -> None:
        node = self.service.create_node(name="node-a", public_url="https://node-a.example")["node"]
        user = self.service.create_user(
            username="alice", password="password-123", node_id=node["id"]
        )["user"]
        first = self.service.password_login(username="alice", password="password-123")
        second = self.service.password_login(username="alice", password="password-123")
        updated = self.service.update_user(user["id"], password="new-password-123")
        self.assertTrue(updated["sessions_revoked"])
        # 改密码前签发的票（多设备各一枚）全部换不动；新密码登录取到的新票照常。
        for ticket in (first["node_token"], second["node_token"]):
            with self.assertRaises(AuthenticationError):
                self.service.refresh_node_token(ticket)
        fresh = self.service.password_login(username="alice", password="new-password-123")
        self.assertEqual(fresh["user"]["id"], user["id"])
        self.assertTrue(self.service.refresh_node_token(fresh["node_token"])["node_token"])

    def test_refresh_survives_node_move(self) -> None:
        """迁移后旧票换得到新节点的票，不该退化成「要求重新登录」。"""
        node_a = self.service.create_node(name="node-a", public_url="https://node-a.example")["node"]
        node_b = self.service.create_node(name="node-b", public_url="https://node-b.example")["node"]
        user = self.service.create_user(
            username="alice", password="password-123", node_id=node_a["id"]
        )["user"]
        login = self.service.password_login(username="alice", password="password-123")
        self.assertEqual(login["node"]["id"], node_a["id"])

        self.service.assign_user(user["id"], node_b["id"])
        moved = self.service.refresh_node_token(login["node_token"])
        self.assertEqual(moved["node"]["id"], node_b["id"])
        # 旧票仍绑在 A 上——节点会按 assignment_revision 拒绝它；这是迁移的正常表现。
        claims = self.signer.verifier.verify_user_token(login["node_token"])
        self.assertEqual(claims["node_id"], node_a["id"])

    def test_default_display_name_is_capitalized_and_legacy_rows_migrate(self) -> None:
        fresh = self.service.create_user(username="carol", password="password-123")["user"]
        self.assertEqual(fresh["display_name"], "Carol")
        # 旧版本建的号：显示名就是小写用户名；管理员改过的、数字员工不动
        legacy = self.store.create_user(username="bob", password="password-123", display_name="bob")
        custom = self.store.create_user(username="dave", password="password-123", display_name="dave x")
        bot = self.store.create_user(username="helper", password="password-123", display_name="helper", kind="ai")
        ControlStore(engine=self.store.engine)  # 重启 CP 跑启动迁移
        self.assertEqual(self.store.get_user(legacy["id"])["display_name"], "Bob")
        self.assertEqual(self.store.get_user(custom["id"])["display_name"], "dave x")
        self.assertEqual(self.store.get_user(bot["id"])["display_name"], "helper")

    def test_username_is_immutable_after_user_creation(self) -> None:
        user = self.service.create_user(
            username="alice", password="password-123"
        )["user"]

        unchanged = self.service.update_user(
            user["id"], username="alice", display_name="Alice Updated"
        )
        self.assertEqual(unchanged["user"]["username"], "alice")
        self.assertEqual(unchanged["user"]["display_name"], "Alice Updated")

        with self.assertRaisesRegex(ImmutableUsernameError, "username cannot be changed"):
            self.service.update_user(user["id"], username="mallory")
        self.assertEqual(self.store.get_user(user["id"])["username"], "alice")

    def test_assignment_revision_changes_only_when_node_changes(self) -> None:
        node_a = self.service.create_node(name="node-a", public_url="https://a.example")["node"]
        node_b = self.service.create_node(name="node-b", public_url="https://b.example")["node"]
        user = self.service.create_user(username="alice", password="password-123")["user"]
        first = self.service.assign_user(user["id"], node_a["id"])["assignment"]
        same = self.service.assign_user(user["id"], node_a["id"])["assignment"]
        changed = self.service.assign_user(user["id"], node_b["id"])["assignment"]
        self.assertEqual(first["revision"], 1)
        self.assertEqual(same["revision"], 1)
        self.assertEqual(changed["revision"], 2)
        login = self.service.password_login(username="alice", password="password-123")
        self.assertEqual(login["node"]["assignment_revision"], 2)
        claims = NodeTokenVerifier.from_pem(self.signer.public_key_pem).verify_access_token(
            login["node_token"], node_id=node_b["id"]
        )
        self.assertEqual(claims["assignment_revision"], 2)

    def test_bootstrap_node_is_idempotent_and_rejects_identity_mismatch(self) -> None:
        first = self.service.bootstrap_node(
            node_id="node-dev-01",
            name="dev-node",
            public_url="http://node:8788",
            credential="fixed-dev-secret",
        )
        second = self.service.bootstrap_node(
            node_id="node-dev-01",
            name="dev-node",
            public_url="http://node:8788",
            credential="fixed-dev-secret",
        )
        self.assertTrue(first["created"])
        self.assertFalse(second["created"])
        self.assertEqual(first["node"]["id"], "node-dev-01")
        self.assertEqual(second["node"]["id"], "node-dev-01")
        for conflicting in (
            {"node_id": "node-dev-02", "name": "dev-node", "credential": "fixed-dev-secret"},
            {"node_id": "node-dev-01", "name": "other-name", "credential": "fixed-dev-secret"},
            {"node_id": "node-dev-01", "name": "dev-node", "credential": "different-secret"},
        ):
            with self.subTest(conflicting=conflicting), self.assertRaises(Exception):
                self.service.bootstrap_node(
                    public_url="http://node:8788",
                    **conflicting,
                )

    def test_unassigned_user_cannot_login(self) -> None:
        self.service.create_user(username="alice", password="password-123")
        with self.assertRaises(LoginError):
            self.service.password_login(username="alice", password="password-123")

    def test_validation_rejects_capacity_and_bad_role_concepts(self) -> None:
        with self.assertRaises(TypeError):
            self.service.create_node(  # type: ignore[call-arg]
                name="node-a", public_url="https://node-a.example", capacity=10
            )
        with self.assertRaises(ValidationError):
            self.service.create_node(name="node-a", public_url="file:///tmp/node")


class NodeAgentConfigTests(unittest.IsolatedAsyncioTestCase):
    async def test_config_apply_failure_is_reported_on_next_heartbeat(self) -> None:
        responses = [
            {"runtime_config": {"revision": 4, "settings": {"sessions_idle_ms": 600000}}},
            {"runtime_config": {"revision": 4, "settings": {"sessions_idle_ms": 600000}}},
        ]
        sent: list[dict] = []

        def transport(url: str, payload: dict, credential: str) -> dict:
            sent.append(payload)
            return responses.pop(0)

        def fail_apply(payload: dict) -> dict:
            raise RuntimeError("mysql write failed")

        settings = Settings(
            node_id="node-a", node_name="node-a", node_public_url="https://node-a.example",
            control_plane_url="https://control.example", node_credential="credential",
        )
        agent = NodeAgent(
            settings, snapshot=lambda: {},
            apply_runtime_config=fail_apply, transport=transport,
        )
        await agent.register_once()
        self.assertEqual(agent.config_sync_status, "failed")
        await agent.heartbeat_once()
        self.assertEqual(sent[1]["config_revision"], 0)
        self.assertEqual(sent[1]["config_sync_status"], "failed")
        self.assertEqual(sent[1]["config_sync_error"], "mysql write failed")


class NodeTokenTests(unittest.TestCase):
    def setUp(self) -> None:
        self.signer = NodeTokenSigner(Ed25519PrivateKey.generate())
        self.verifier = NodeTokenVerifier.from_pem(
            self.signer.public_key_pem, clock_skew_seconds=0
        )

    def test_access_and_admin_tokens_have_distinct_audiences(self) -> None:
        access, expires_at = self.signer.issue_access_token(
            user_id="user-1",
            node_id="node-1",
            assignment_revision=3,
            ttl_seconds=60,
            now=100,
        )
        claims = self.verifier.verify_access_token(access, node_id="node-1", now=120)
        self.assertEqual(claims["sub"], "user-1")
        self.assertEqual(claims["node_id"], "node-1")
        self.assertEqual(claims["assignment_revision"], 3)
        self.assertEqual(expires_at, 160)
        with self.assertRaises(NodeTokenError):
            self.verifier.verify_admin_token(access, node_id="node-1", now=120)
        with self.assertRaises(NodeTokenError):
            self.verifier.verify_access_token(access, node_id="node-2", now=120)

        admin, _ = self.signer.issue_admin_token(
            node_id="node-1", ttl_seconds=60, now=100
        )
        admin_claims = self.verifier.verify_admin_token(admin, node_id="node-1", now=120)
        self.assertEqual(admin_claims["sub"], "control-plane")

    def test_tampered_and_expired_tokens_are_rejected(self) -> None:
        token, _ = self.signer.issue_access_token(
            user_id="user-1",
            node_id="node-1",
            assignment_revision=1,
            ttl_seconds=10,
            now=100,
        )
        parts = token.split(".")
        tampered = f"{parts[0]}.{parts[1][:-1]}A.{parts[2]}"
        with self.assertRaises(NodeTokenError):
            self.verifier.verify_access_token(tampered, node_id="node-1", now=105)
        with self.assertRaises(NodeTokenError):
            self.verifier.verify_access_token(token, node_id="node-1", now=110)


class ControlPlaneHttpContractTests(unittest.TestCase):
    def test_health_stays_live_when_readiness_dependency_fails(self) -> None:
        store = sqlite_control_store()
        store.ping = lambda: (_ for _ in ()).throw(RuntimeError("database unavailable"))  # type: ignore[method-assign]
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            self.assertEqual(client.get("/health").status_code, 200)
            ready = client.get("/ready")
            self.assertEqual(ready.status_code, 503)
            self.assertFalse(ready.json()["dependencies"]["database"])

    def test_admin_create_and_username_login_contract(self) -> None:
        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore",
            return_value=store,
        ):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            headers = {"Authorization": "Bearer admin-test"}
            whoami = client.post(
                "/rpc",
                headers=headers,
                json={"method": "whoami", "params": {}},
            )
            self.assertEqual(whoami.status_code, 200)
            self.assertEqual(whoami.json()["result"], {"kind": "admin", "role": "admin"})
            denied = client.post(
                "/rpc",
                headers={"Authorization": "Bearer wrong-token"},
                json={"method": "whoami", "params": {}},
            )
            self.assertEqual(denied.status_code, 401)
            node, credential = store.create_node(name="node-a", public_url="https://node-a.example")
            node_id = node["id"]

            created = client.post(
                "/rpc",
                headers=headers,
                json={
                    "method": "admin_operator_create",
                    "params": {
                        "username": "alice",
                        "password": "password-123",
                        "node_id": node_id,
                    },
                },
            )
            self.assertEqual(created.status_code, 200)
            created_result = created.json()["result"]
            self.assertEqual(created_result["operator"]["username"], "alice")
            self.assertTrue(created_result["initial_password"])
            self.assertIn("node_projection_pending", created_result.get("warnings") or [])

            login = client.post(
                "/auth/login",
                json={"username": "alice", "password": created_result["initial_password"]},
            )
            self.assertEqual(login.status_code, 200)
            result = login.json()["result"]
            self.assertEqual(result["user"]["username"], "alice")
            self.assertEqual(result["node"]["id"], node_id)
            self.assertTrue(result["node_token"])

            user_id = created_result["operator"]["id"]
            unchanged = client.post(
                "/rpc",
                headers=headers,
                json={
                    "method": "admin_operator_update",
                    "params": {"user_id": user_id, "username": "alice"},
                },
            )
            self.assertEqual(unchanged.status_code, 200, unchanged.text)
            self.assertEqual(unchanged.json()["result"]["operator"]["username"], "alice")

            renamed = client.post(
                "/rpc",
                headers=headers,
                json={
                    "method": "admin_operator_update",
                    "params": {"user_id": user_id, "username": "mallory"},
                },
            )
            self.assertEqual(renamed.status_code, 400, renamed.text)
            self.assertEqual(renamed.json()["code"], "control_plane_error")
            self.assertEqual(store.get_user(user_id)["username"], "alice")

    def test_admin_remote_node_and_operator_proxy_contract(self) -> None:
        import base64
        import json

        class NodeResponse:
            def __init__(self, payload: dict) -> None:
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self) -> bytes:
                return json.dumps(self.payload).encode("utf-8")

        store = sqlite_control_store()
        requests: list[dict] = []

        def urlopen(request, timeout=0):
            body = json.loads(request.data)
            token = request.get_header("Authorization").split(" ", 1)[1]
            claims_part = token.split(".")[1]
            claims = json.loads(base64.urlsafe_b64decode(claims_part + "=" * (-len(claims_part) % 4)))
            requests.append({"body": body, "claims": claims, "timeout": timeout})
            return NodeResponse({"result": {"method": body["method"], "params": body["params"]}})

        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
                node_admin_token_ttl_sec=3600,
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            created_node = service.create_node(name="node-a", public_url="https://node-a.example")
            node_id = created_node["node"]["id"]
            user = service.create_user(
                username="alice", password="password-123", node_id=node_id
            )["user"]
            headers = {"Authorization": "Bearer admin-test"}

            node_methods = {
                "admin_node_settings_get": ("settings_get", {"refresh_subscription": True}),
                "admin_node_model_catalog_refresh": ("model_catalog_refresh", {}),
                "admin_node_model_connection_test": ("model_connection_test", {"model_id": "model-a"}),
                "admin_node_claude_credential_status": ("claude_credential_status", {}),
                "admin_node_claude_credential_sync": ("claude_credential_sync", {}),
                "admin_node_claude_credential_verify": ("claude_credential_verify", {}),
                "admin_node_claude_credential_clear": ("claude_credential_clear", {}),
                "admin_node_codex_credential_status": ("codex_credential_status", {}),
                "admin_node_codex_credential_sync": ("codex_credential_sync", {}),
                "admin_node_codex_credential_verify": ("codex_credential_verify", {}),
                "admin_node_codex_credential_clear": ("codex_credential_clear", {}),
                "admin_node_codex_usage": ("codex_usage", {"force": True}),
                "admin_node_session_list": ("session_list", {"user_id": user["id"]}),
            }
            for rpc_method, (node_method, params) in node_methods.items():
                with self.subTest(rpc_method=rpc_method):
                    response = client.post(
                        "/rpc",
                        headers=headers,
                        json={"method": rpc_method, "params": {"node_id": node_id, **params}},
                    )
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertEqual(response.json()["result"]["method"], node_method)

            operator_methods = {
                "admin_operator_node_detail": ("user_detail", {}),
                "admin_operator_node_workspace_list": ("user_workspace_list", {}),
                "admin_operator_node_workspace_create": ("user_workspace_create", {"name": "docs"}),
                "admin_operator_node_quota_set": ("user_quota_set", {"workspace_quota_bytes": 0}),
                "admin_operator_node_doctor": ("user_doctor", {}),
                "admin_operator_node_provision": ("user_provision", {}),
                "admin_operator_node_runtime_stop": ("user_runtime_stop", {}),
                "admin_operator_node_session_list": ("session_list", {}),
            }
            for rpc_method, (node_method, extra) in operator_methods.items():
                with self.subTest(rpc_method=rpc_method):
                    response = client.post(
                        "/rpc",
                        headers=headers,
                        json={"method": rpc_method, "params": {"id": user["id"], **extra}},
                    )
                    self.assertEqual(response.status_code, 200, response.text)
                    result = response.json()["result"]
                    self.assertEqual(result["method"], node_method)
                    self.assertEqual(result["params"]["user_id"], user["id"])
                    if rpc_method == "admin_operator_node_workspace_create":
                        self.assertEqual(result["params"]["name"], "docs")

            for sent in requests:
                if sent["body"]["method"] == "codex_usage":
                    self.assertEqual(sent["timeout"], 45)
                    self.assertEqual(sent["body"]["params"], {"force": True})
                self.assertEqual(sent["claims"]["aud"], "node-admin")
                self.assertEqual(sent["claims"]["node_id"], node_id)
                self.assertEqual(sent["claims"]["exp"] - sent["claims"]["iat"], 3600)

            before = len(requests)
            rejected = client.post(
                "/rpc",
                headers=headers,
                json={
                    "method": "admin_node_claude_credential_sync",
                    "params": {"node_id": node_id, "accessToken": "must-not-cross"},
                },
            )
            self.assertEqual(rejected.status_code, 400, rejected.text)
            self.assertEqual(len(requests), before)

    def test_operator_delete_removes_node_account_first_and_keeps_row_on_node_failure(self) -> None:
        """删号先删归属节点上的账号，节点失败就不删控制面这一行（节点恢复后能重删）；
        清残留把控制面在册账号的 id 与用户名一起交给节点比对。"""
        import json

        class NodeResponse:
            def __init__(self, payload: dict) -> None:
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self) -> bytes:
                return json.dumps(self.payload).encode("utf-8")

        store = sqlite_control_store()
        calls: list[dict] = []
        node_down = {"value": True}

        def urlopen(request, timeout=0):
            body = json.loads(request.data)
            calls.append(body)
            if node_down["value"]:
                return NodeResponse({"error": "node is broken"})
            return NodeResponse({"result": {"ok": True}})

        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            node_id = service.create_node(name="node-a", public_url="https://node-a.example")["node"]["id"]
            user = service.create_user(username="alice", password="password-123", node_id=node_id)["user"]
            headers = {"Authorization": "Bearer admin-test"}

            failed = client.post("/rpc", headers=headers, json={"method": "admin_operator_delete", "params": {"user_id": user["id"]}})
            self.assertEqual(failed.status_code, 400, failed.text)
            self.assertEqual(calls[-1], {"method": "user_delete", "params": {"user_id": user["id"]}})
            self.assertIsNotNone(store.get_user(user["id"]))

            node_down["value"] = False
            cleanup = client.post("/rpc", headers=headers, json={"method": "admin_node_orphan_cleanup", "params": {"node_id": node_id}})
            self.assertEqual(cleanup.status_code, 200, cleanup.text)
            self.assertEqual(calls[-1]["method"], "orphan_cleanup")
            self.assertEqual(set(calls[-1]["params"]["known"]), {user["id"], "alice"})

            deleted = client.post("/rpc", headers=headers, json={"method": "admin_operator_delete", "params": {"user_id": user["id"]}})
            self.assertEqual(deleted.status_code, 200, deleted.text)
            self.assertIsNone(store.get_user(user["id"]))

    def test_global_model_ops_use_applied_runtime_node(self) -> None:
        from threading import Event

        class NodeResponse:
            def __init__(self, payload: dict) -> None:
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self) -> bytes:
                return json.dumps(self.payload).encode("utf-8")

        store = sqlite_control_store()
        requests: list[dict] = []
        finish_refresh = Event()
        self.addCleanup(finish_refresh.set)

        def urlopen(request, timeout=0):
            body = json.loads(request.data)
            requests.append(body)
            if body["method"] == "model_catalog_refresh":
                assert finish_refresh.wait(10), "catalog refresh was never released"
                return NodeResponse({
                    "result": {
                        "catalog": {
                            "source": "gateway",
                            "auth_mode": "gateway",
                            "models": [{"id": "claude-sonnet-4-5"}],
                        }
                    }
                })
            return NodeResponse({"result": {"ok": True, "model_id": body["params"]["model_id"]}})

        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            pending = service.create_node(name="pending", public_url="https://pending.example")["node"]
            applied = service.create_node(name="applied", public_url="https://applied.example")["node"]
            headers = {"Authorization": "Bearer admin-test"}
            rejected = client.post(
                "/rpc",
                headers=headers,
                json={"method": "admin_global_model_connection_test", "params": {"model_id": "claude-sonnet-4-5"}},
            )
            self.assertEqual(rejected.status_code, 400, rejected.text)
            self.assertIn("applied the current runtime config", rejected.json()["error"])
            self.assertEqual(requests, [])

            store.update_node(
                applied["id"],
                status="online",
                applied_config_revision=1,
                config_sync_status="applied",
            )
            store.update_node(
                pending["id"],
                status="online",
                applied_config_revision=0,
                config_sync_status="pending",
            )
            tested = client.post(
                "/rpc",
                headers=headers,
                json={"method": "admin_global_model_connection_test", "params": {"model_id": "claude-sonnet-4-5"}},
            )
            self.assertEqual(tested.status_code, 200, tested.text)
            self.assertEqual(tested.json()["result"]["ok"], True)
            self.assertEqual(
                [row["method"] for row in requests],
                ["model_connection_test"],
            )
            refreshed = client.post(
                "/rpc",
                headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            self.assertEqual(refreshed.status_code, 200, refreshed.text)
            # C1 新契约：刷新立即返回 pending，收敛在后台。轮询终态后 catalog
            # 才带 source=gateway。
            self.assertTrue(refreshed.json()["result"]["catalog_meta"]["pending"])
            finish_refresh.set()
            client.app.state.model_catalog_snapshots.wait_for_idle(10)
            settled = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            self.assertEqual(settled["catalog"]["source"], "gateway")
            # admin_platform_settings_get(合并进 _global_model_catalog_refresh 的
            # 返回值)顺带读一次 codex 目录快照;codex 桶第一次读到是空的,会在
            # 后台线程里补一次探测——等它落地再断言,避免和后台线程抢时序。
            client.app.state.codex_model_catalog_snapshots.wait_for_idle(10)
            self.assertEqual(
                Counter(row["method"] for row in requests),
                Counter({"model_connection_test": 1, "model_catalog_refresh": 2}),
            )

    def test_model_catalog_refresh_waits_for_pending_node(self) -> None:
        """刚保存完设置、节点还没应用完时，刷新要等它，而不是立刻判失败。

        保存运行配置会把 revision 加一、节点先记成 pending，节点下一次心跳才领到
        新配置——这中间刷新目录若直接按「没有节点应用了当前配置」报错，用户看到的
        就是「每次切完认证模式刷新都失败」。这里让节点在等待窗口内变成 applied，
        刷新应该成功。
        """
        import json
        import threading
        import time as time_mod

        class NodeResponse:
            def __init__(self, payload: dict) -> None:
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self) -> bytes:
                return json.dumps(self.payload).encode("utf-8")

        store = sqlite_control_store()
        requests: list[dict] = []

        def urlopen(request, timeout=0):
            body = json.loads(request.data)
            requests.append(body)
            return NodeResponse({
                "result": {
                    "catalog": {
                        "source": "gateway",
                        "auth_mode": "gateway",
                        "models": [{"id": "claude-sonnet-4-5"}],
                    }
                }
            })

        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen), patch(
            "awb_cp.app._model_catalog_apply_wait_sec", return_value=3.0
        ):
            settings = Settings(
                role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            revision = int(service.runtime_config()["revision"])
            node = service.create_node(name="late", public_url="https://late.example")["node"]
            # 节点在线、已被下发当前 revision，但还没应用完（pending）。
            store.update_node(
                node["id"],
                status="online",
                desired_config_revision=revision,
                applied_config_revision=0,
                config_sync_status="pending",
            )

            def apply_soon() -> None:
                time_mod.sleep(0.3)
                store.update_node(
                    node["id"],
                    status="online",
                    desired_config_revision=revision,
                    applied_config_revision=revision,
                    config_sync_status="applied",
                )

            threading.Thread(target=apply_soon, daemon=True).start()
            headers = {"Authorization": "Bearer admin-test"}
            started = time_mod.monotonic()
            refreshed = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            elapsed = time_mod.monotonic() - started
            self.assertEqual(refreshed.status_code, 200, refreshed.text)
            # C1 新契约：RPC 立即返回 pending；节点 0.3s 后变 applied，后台线程
            # 在等待窗口内收敛成功，终态带 source=gateway。
            self.assertTrue(refreshed.json()["result"]["catalog_meta"]["pending"])
            client.app.state.model_catalog_snapshots.wait_for_idle(4)
            self.assertGreater(elapsed, 0)  # 立即返回，等待发生在后台
            settled = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            self.assertEqual(settled["catalog"]["source"], "gateway")
            self.assertIn("model_catalog_refresh", [row["method"] for row in requests])

    def test_model_catalog_refresh_does_not_wait_for_failed_node(self) -> None:
        """节点已经报告应用失败 —— 等下去不会变好，立刻照旧报错。"""
        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._model_catalog_apply_wait_sec", return_value=3.0):
            settings = Settings(
                role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            revision = int(service.runtime_config()["revision"])
            node = service.create_node(name="broken", public_url="https://broken.example")["node"]
            store.update_node(
                node["id"],
                status="online",
                desired_config_revision=revision,
                applied_config_revision=0,
                config_sync_status="failed",
            )
            import time as time_mod

            headers = {"Authorization": "Bearer admin-test"}
            started = time_mod.monotonic()
            # C1 新契约：失败也立即返回 pending，绝不把请求线程挂住；看门狗把
            # 节点拒绝记进 last_error，last-good 目录保留不清空。
            rejected = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            self.assertEqual(rejected.status_code, 200, rejected.text)
            self.assertTrue(rejected.json()["result"]["catalog_meta"]["pending"])
            self.assertLess(time_mod.monotonic() - started, 1.0)
            client.app.state.model_catalog_snapshots.wait_for_idle(4)
            meta = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]["catalog_meta"]
            self.assertIn("applied the current runtime config", meta["last_error"])
            self.assertEqual(meta["catalog"] if "catalog" in meta else {}, {})

    def test_global_runtime_config_sync_and_failure_status(self) -> None:
        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ):
            settings = Settings(
                role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            created = service.create_node(name="node-a", public_url="https://node-a.example")
            headers = {"Authorization": "Bearer admin-test"}
            changed = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_set", "params": {
                    "gateway_base_url": "https://gateway.example",
                    "gateway_api_key": "secret-key",
                    "model_overrides": {"model-a": {
                        "display_name": "Model A", "context_window": 200000,
                        "efforts": ["low", "high"], "default_effort": "high",
                    }},
                    "sessions_idle_ms": 600000,
                    "upload_max_bytes": 10485760,
                    "workspace_quota_enabled": True, "workspace_quota_bytes": 1073741824,
                    "gitlab_base_url": "https://gitlab.example", "gitlab_project_path": "group/project",
                    "gitlab_token": "gitlab-secret",
                }},
            ).json()["result"]
            self.assertEqual(changed["revision"], 2)
            self.assertEqual(changed["gateway"]["base_url"], "https://gateway.example")
            self.assertTrue(changed["gateway"]["api_key_configured"])
            self.assertNotIn("api_key", changed["gateway"])
            self.assertIsNone(changed["oneshot"]["claude"])
            self.assertIsNone(changed["oneshot"]["codex"])
            self.assertEqual(changed["workspace"]["quota_bytes"], 1073741824)
            self.assertTrue(changed["gitlab"]["token_configured"])
            self.assertNotIn("token", changed["gitlab"])
            self.assertEqual(changed["sync"]["nodes"][0]["status"], "pending")

            # 辅助模型是挂在模型上的标记,同一时刻只能有一个:标了 model-b,
            # model-a 上的标记必须被摘掉,否则两个都排在候选链最前面。
            for mid in ("model-a", "model-b"):
                marked = client.post(
                    "/rpc", headers=headers,
                    json={"method": "admin_global_model_override_set",
                          "params": {"engine": "claude", "model_id": mid, "oneshot": True}},
                ).json()["result"]
            self.assertEqual(marked["oneshot"]["claude"], "model-b")
            self.assertFalse(marked["model_overrides"]["claude"].get("model-a", {}).get("oneshot"))
            # 存进去要能读回来:少拼一个键管理端就永远显示空,配了也看不见。
            reread = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            self.assertEqual(reread["oneshot"]["claude"], "model-b")

            registered = client.post(
                "/node/register",
                headers={"Authorization": f"Bearer {created['credential']}"},
                json={"node_id": created["node"]["id"], "config_revision": 0},
            ).json()["result"]
            self.assertEqual(registered["runtime_config"]["settings"]["gateway_api_key"], "secret-key")
            # 每次改设置都会 +1；别写死数字，否则中间多一次保存这条就假红。
            self.assertEqual(registered["runtime_config"]["revision"], reread["revision"])

            client.post(
                "/node/heartbeat",
                headers={"Authorization": f"Bearer {created['credential']}"},
                json={"node_id": created["node"]["id"], "config_revision": 1,
                      "config_sync_status": "failed", "config_sync_error": "db unavailable"},
            )
            status_payload = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            status = status_payload["sync"]["nodes"][0]
            self.assertEqual(status_payload["auth"]["modes"], ["gateway", "claude_subscription"])
            self.assertEqual(status["status"], "failed")
            self.assertEqual(status["error"], "db unavailable")

    def test_unmanaged_registration_and_old_admin_entries_are_rejected(self) -> None:
        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch("awb_cp.control_store.ControlStore", return_value=store):
            settings = Settings(role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                                control_signing_key_path=Path(tmp) / "signing.key")
            client = TestClient(create_control_plane_app(settings))
            rejected = client.post("/node/register", headers={"Authorization": "Bearer unmanaged"},
                                   json={"node_id": "node-fresh", "public_url": "https://fresh.example"})
            self.assertEqual(rejected.status_code, 401)
            self.assertEqual(store.list_nodes(), [])
            for method in ("admin_node_create", "admin_node_registration_list", "admin_node_registration_approve", "admin_node_registration_refuse"):
                result = client.post("/rpc", headers={"Authorization": "Bearer admin-test"}, json={"method": method, "params": {}})
                self.assertEqual(result.status_code, 404)
            overview = client.post("/rpc", headers={"Authorization": "Bearer admin-test"}, json={"method": "admin_node_install_overview", "params": {}})
            self.assertEqual(overview.status_code, 200)
            self.assertEqual(overview.json()["result"]["jobs"], [])

    def test_model_group_http_contract(self) -> None:
        """模型分组的 HTTP 面：增删改、绑模型、挂账号、默认分组、删组后的回落。"""
        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ):
            settings = Settings(
                role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            headers = {"Authorization": "Bearer admin-test"}

            def rpc(method: str, params: dict | None = None) -> dict:
                response = client.post(
                    "/rpc", headers=headers, json={"method": method, "params": params or {}}
                )
                self.assertEqual(response.status_code, 200, response.text)
                return response.json()["result"]

            # 没有登记表了：分组总览只出分组、覆盖与默认分组，不再列「已登记模型」。
            listed = rpc("admin_model_group_list")
            self.assertNotIn("models", listed)
            self.assertEqual(listed["groups"], [])
            self.assertEqual(listed["default_group_id"], "")

            created = rpc("admin_model_group_create", {"name": "轻量", "models": {"claude": ["gw-flash"]}})
            group_id = created["group"]["id"]
            self.assertEqual(created["group"]["model_ids"], {"claude": ["gw-flash"]})

            # 绑定是一份纯选择：模型此刻在不在由当期目录决定，写绑定不再校验存在性
            updated = rpc("admin_model_group_update",
                          {"group_id": group_id, "models": {"claude": ["gw-flash", "gw-opus"]}})
            self.assertEqual(updated["group"]["model_ids"], {"claude": ["gw-flash", "gw-opus"]})

            # 挂账号：分组名回填到账号视图
            service = client.app.state.control_plane
            node = service.create_node(name="n", public_url="https://n.example")["node"]
            user = service.create_user(username="alice", node_id=node["id"])["user"]
            assigned = rpc("admin_operator_set_model_group",
                           {"user_id": user["id"], "group_id": group_id})
            self.assertEqual(assigned["user"]["model_group_id"], group_id)
            self.assertEqual(assigned["user"]["model_group_name"], "轻量")
            self.assertEqual(rpc("admin_model_group_list")["groups"][0]["user_count"], 1)

            # 默认分组
            rpc("admin_model_group_set_default", {"group_id": group_id})
            self.assertEqual(rpc("admin_model_group_list")["default_group_id"], group_id)

            # 分组下发进运行时配置，节点靠它过滤
            pushed = rpc("admin_platform_settings_get")
            self.assertEqual(pushed["sync"]["nodes"][0]["desired_revision"], pushed["revision"])

            # 删组：账号回落到没挂组，默认分组一起清空，不留悬空 id
            removed = rpc("admin_model_group_delete", {"group_id": group_id})
            self.assertTrue(removed["deleted"])
            self.assertEqual(removed["groups"], [])
            self.assertEqual(removed["default_group_id"], "")
            self.assertIsNone(rpc("admin_operator_get", {"user_id": user["id"]})["model_group_id"])

    def test_model_group_delete_makes_zero_node_calls(self) -> None:
        """C4 性能判据：删组这一请求对节点出站调用数为 0，收敛交给下一次心跳。

        断言必须挂在真正发 HTTP 的层。``_node_admin_call`` 与 ``_NODE_DIRECT_OPENER``
        都是 app 层闭包，service 层没有节点出口可观测；旧实现里 ``push_projection``
        也是 app 层传进 service 的。这里打桩 ``_NODE_DIRECT_OPENER.open`` 录下每一次
        出站，删组后按方法名断言没有 ``user_projection_upsert``（旧实现每个挂组用户
        一条），并按总数断言一次都没发。
        """
        node_calls: list[dict] = []

        class _FakeResponse:
            def __init__(self, body: bytes) -> None:
                self._body = body

            def read(self) -> bytes:
                return self._body

            def __enter__(self) -> "_FakeResponse":
                return self

            def __exit__(self, *exc: object) -> bool:
                return False

        def fake_urlopen(request, timeout=None):
            node_calls.append(json.loads(request.data.decode("utf-8")))
            return _FakeResponse(b'{"result": {"ok": true}}')

        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=fake_urlopen):
            settings = Settings(
                role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            headers = {"Authorization": "Bearer admin-test"}

            created_node = service.create_node(name="node-a", public_url="https://node-a.example")
            node_id = created_node["node"]["id"]
            credential = created_node["credential"]
            group_id = service.create_model_group({"name": "轻量"})["group"]["id"]
            user_ids = [
                service.create_user(
                    username=f"op{index}", password="password-123", node_id=node_id
                )["user"]["id"]
                for index in range(2)
            ]
            for user_id in user_ids:
                service.store.set_user_model_group(user_id, group_id)

            def rpc(method: str, params: dict | None = None) -> dict:
                response = client.post(
                    "/rpc", headers=headers, json={"method": method, "params": params or {}}
                )
                self.assertEqual(response.status_code, 200, response.text)
                return response.json()["result"]

            revision_before = int(rpc("admin_platform_settings_get")["revision"])
            # settings_get 会给两个引擎的空目录各起一轮后台刷新；等它们落地再开始计数，
            # 否则晚到的刷新请求会被算成删组发出的
            client.app.state.model_catalog_snapshots.wait_for_idle(10)
            client.app.state.codex_model_catalog_snapshots.wait_for_idle(10)
            node_calls.clear()

            removed = rpc("admin_model_group_delete", {"group_id": group_id})

            # 判据一：删组请求对节点出站调用数为 0。
            self.assertTrue(removed["deleted"])
            self.assertEqual(
                [call["method"] for call in node_calls],
                [],
                f"删组不应向节点发任何请求，实际发了: {node_calls}",
            )
            self.assertNotIn(
                "user_projection_upsert",
                [call["method"] for call in node_calls],
                "旧实现会在这里逐用户推 user_projection_upsert；C4 要求删组不再推投影",
            )

            # 判据二：runtime revision 前进，节点靠心跳据此收敛。
            self.assertEqual(int(rpc("admin_platform_settings_get")["revision"]), revision_before + 1)

            # 判据三：下一次完整心跳带回已收敛的投影（两个人都回落到不挂组）。
            heartbeat = client.post(
                "/node/heartbeat",
                headers={"Authorization": f"Bearer {credential}"},
                json={"node_id": node_id},
            )
            self.assertEqual(heartbeat.status_code, 200, heartbeat.text)
            projections = {
                row["user_id"]: row for row in heartbeat.json()["result"]["user_projections"]
            }
            self.assertEqual(set(projections), set(user_ids))
            for projection in projections.values():
                self.assertIsNone(
                    projection["model_group_id"],
                    "删组后心跳里的投影必须已回落到不挂组",
                )

            # 心跳是只读收敛：它自己不该反过来打节点出站。
            self.assertEqual(
                [call["method"] for call in node_calls],
                [],
                f"心跳收敛不该向节点出站，实际发了: {node_calls}",
            )

    def test_session_revocation_is_pushed_to_node_immediately(self) -> None:
        """登出 / 改密 / 停用推进会话代数后，当场把新投影推给归属节点。

        节点票校验拿本地投影里的代数对账；只靠心跳同步的话，旧票在节点上还能用到
        下一次心跳（15 秒）。推不到节点时登出照常成功，由心跳兜底。
        """
        import urllib.error

        node_calls: list[dict] = []
        node_down = False

        class _FakeResponse:
            def read(self) -> bytes:
                return b'{"result": {"ok": true}}'

            def __enter__(self) -> "_FakeResponse":
                return self

            def __exit__(self, *exc: object) -> bool:
                return False

        def fake_urlopen(request, timeout=None):
            if node_down:
                raise urllib.error.URLError("connection refused")
            node_calls.append(json.loads(request.data.decode("utf-8")))
            return _FakeResponse()

        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=fake_urlopen):
            settings = Settings(
                role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            node_id = service.create_node(name="node-a", public_url="https://node-a.example")["node"]["id"]
            user_id = service.create_user(
                username="alice", password="password-123", node_id=node_id
            )["user"]["id"]

            def login() -> str:
                response = client.post(
                    "/auth/login", json={"username": "alice", "password": "password-123"}
                )
                self.assertEqual(response.status_code, 200, response.text)
                return response.json()["result"]["node_token"]

            def rpc(method: str, params: dict) -> dict:
                response = client.post(
                    "/rpc",
                    headers={"Authorization": "Bearer admin-test"},
                    json={"method": method, "params": params},
                )
                self.assertEqual(response.status_code, 200, response.text)
                return response.json()["result"]

            def pushed() -> list[dict]:
                calls = [c["params"] for c in node_calls if c["method"] == "user_projection_upsert"]
                node_calls.clear()
                return calls

            def epoch() -> int:
                return int(service.store.get_user(user_id)["session_epoch"])

            token = login()
            node_calls.clear()
            logout = client.post("/auth/logout", headers={"Authorization": f"Bearer {token}"})
            self.assertEqual(logout.status_code, 200, logout.text)
            self.assertEqual(
                [(p["user_id"], p["session_epoch"]) for p in pushed()], [(user_id, epoch())]
            )

            def refresh_code(ticket: str) -> tuple[int, str]:
                response = client.post(
                    "/auth/node-token", headers={"Authorization": f"Bearer {ticket}"}
                )
                return response.status_code, response.json().get("code")

            # 客户端按码告诉用户为什么被退出：登出 / 改密与停用必须是两个码。
            self.assertEqual(refresh_code(token), (401, "auth_session_revoked"))
            self.assertEqual(refresh_code("not-a-ticket"), (401, "auth_invalid"))

            # 只改显示名不动代数，也就不推。
            rpc("admin_operator_update", {"user_id": user_id, "display_name": "Alice"})
            self.assertEqual(pushed(), [])

            rpc("admin_operator_update", {"user_id": user_id, "password": "password-123"})
            self.assertEqual([p["session_epoch"] for p in pushed()], [epoch()])

            # 节点不可达：登出照常成功，代数在库里照常推进。
            token = login()
            before = epoch()
            node_down = True
            logout = client.post("/auth/logout", headers={"Authorization": f"Bearer {token}"})
            self.assertEqual(logout.status_code, 200, logout.text)
            self.assertTrue(logout.json()["result"]["logged_out"])
            self.assertEqual(epoch(), before + 1)
            node_down = False

            live = login()
            node_calls.clear()
            rpc("admin_operator_set_active", {"user_id": user_id, "active": False})
            self.assertEqual(
                [(p["active"], p["session_epoch"]) for p in pushed()], [(False, epoch())]
            )
            self.assertEqual(refresh_code(live), (401, "auth_user_disabled"))

    def test_runtime_config_strips_retired_isolation_default_mode(self) -> None:
        from awb_common.node_ops import NodeOperations

        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ):
            settings = Settings(
                role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            store.set_platform_setting(
                "runtime.config",
                {
                    "revision": 7,
                    "settings": {
                        "auth_mode": "gateway",
                        "gateway_base_url": "https://gateway.example",
                        "gateway_api_key": "secret-key",
                        "gateway_default_model": "model-a",
                        "subscription_default_model": "claude-sonnet-4-5",
                        "model_overrides": {},
                        "permission_mode": "ask",
                        "sessions_idle_ms": 600000,
                        "rate_limit_enabled": True,
                        "rate_limit_max": 50,
                        "rate_limit_window_sec": 30,
                        "upload_max_bytes": 10485760,
                        "workspace_quota_enabled": False,
                        "workspace_quota_bytes": 0,
                        "isolation_default_mode": "os_user_sandbox",
                    },
                    "updated_at": None,
                },
                updated_by="legacy",
            )
            client = TestClient(create_control_plane_app(settings))
            created = client.app.state.control_plane.create_node(
                name="node-a", public_url="https://node-a.example"
            )
            registered = client.post(
                "/node/register",
                headers={"Authorization": f"Bearer {created['credential']}"},
                json={"node_id": created["node"]["id"], "config_revision": 0},
            ).json()["result"]
            pushed = registered["runtime_config"]["settings"]
            self.assertNotIn("isolation_default_mode", pushed)
            self.assertNotIn("permission_mode", pushed)
            self.assertEqual(pushed["gateway_api_key"], "secret-key")
            saved = store.get_platform_setting("runtime.config")["settings"]
            self.assertNotIn("isolation_default_mode", saved)
            applied = NodeOperations.filter_runtime_settings(
                {**pushed, "isolation_default_mode": "os_user_sandbox"}
            )
            self.assertNotIn("isolation_default_mode", applied)

    def test_admin_operator_get_accepts_user_id_and_lifecycle_calls_node(self) -> None:
        import json

        class NodeResponse:
            def __enter__(self): return self
            def __exit__(self, *_): return None
            def read(self): return json.dumps({"result": {"ok": True}}).encode()

        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", return_value=NodeResponse()):
            settings = Settings(role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                                control_signing_key_path=Path(tmp) / "signing.key")
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            node = service.create_node(name="node-a", public_url="https://node-a.example")["node"]
            user = service.create_user(username="alice", node_id=node["id"])["user"]
            headers = {"Authorization": "Bearer admin-test"}
            fetched = client.post("/rpc", headers=headers, json={
                "method": "admin_operator_get", "params": {"user_id": user["id"]},
            }).json()["result"]
            self.assertEqual(fetched["id"], user["id"])
            archived = client.post("/rpc", headers=headers, json={
                "method": "admin_operator_archive", "params": {"user_id": user["id"]},
            }).json()["result"]
            self.assertEqual(archived["operator"]["lifecycle"], "archived")
            self.assertFalse(archived["operator"]["active"])

    def test_usage_queries_each_node_for_requested_hourly_range(self) -> None:
        import json

        requested: list[dict] = []
        class NodeResponse:
            def __init__(self, payload): self.payload = payload
            def __enter__(self): return self
            def __exit__(self, *_): return None
            def read(self): return json.dumps({"result": self.payload}).encode()

        def urlopen(request, timeout=0):
            body = json.loads(request.data)
            requested.append(body)
            return NodeResponse({
                "totals": {"input_tokens": 2, "output_tokens": 3, "total_tokens": 5,
                           "turns": 1, "sessions": 1, "operators": 1},
                "daily": [{"day": "2026-08-18 09", "input_tokens": 2, "output_tokens": 3,
                           "total_tokens": 5, "turns": 1, "sessions": 1}],
                "models": [{"model": "model-a", "input_tokens": 2, "output_tokens": 3,
                            "total_tokens": 5, "turns": 1}],
                "per_operator": [{"operator": "alice", "input_tokens": 2, "output_tokens": 3,
                                  "total_tokens": 5, "turns": 1,
                                  "daily": [{"day": "2026-08-18 09", "total_tokens": 5}]}],
            })

        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen):
            settings = Settings(role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                                control_signing_key_path=Path(tmp) / "signing.key")
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            for name in ("node-a", "node-b"):
                service.create_node(name=name, public_url=f"https://{name}.example")
            result = client.post("/rpc", headers={"Authorization": "Bearer admin-test"}, json={
                "method": "admin_usage_overview",
                "params": {"start_date": "2026-08-18", "end_date": "2026-08-18"},
            }).json()["result"]
            self.assertEqual(result["granularity"], "hour")
            self.assertEqual(result["totals"]["total_tokens"], 10)
            self.assertEqual(result["daily"], [{"day": "2026-08-18 09", "input_tokens": 4,
                                                 "output_tokens": 6, "cache_read_tokens": 0,
                                                 "cache_creation_tokens": 0, "total_tokens": 10,
                                                 "total_cost_usd": 0.0, "turns": 2, "sessions": 2}])
            self.assertEqual(result["per_operator"][0]["daily"][0]["total_tokens"], 10)
            self.assertEqual(result["per_operator"][0]["node_count"], 2)
            self.assertEqual(len(result["per_node"]), 2)
            self.assertEqual({row["name"] for row in result["per_node"]}, {"node-a", "node-b"})
            self.assertEqual(result["per_node"][0]["totals"]["total_tokens"], 5)
            self.assertEqual(result["per_node"][0]["per_operator"][0]["operator"], "alice")
            self.assertTrue(result["complete"])
            self.assertEqual(result["node_failures"], [])
            self.assertEqual(len(requested), 2)
            self.assertTrue(all(row["params"] == {"start_date": "2026-08-18", "end_date": "2026-08-18"} for row in requested))

    def test_usage_names_history_left_on_a_node_after_the_account_moved_away(self) -> None:
        import json

        class NodeResponse:
            def __init__(self, payload): self.payload = payload
            def __enter__(self): return self
            def __exit__(self, *_): return None
            def read(self): return json.dumps({"result": self.payload}).encode()

        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ):
            settings = Settings(role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                                control_signing_key_path=Path(tmp) / "signing.key")
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            service.create_node(name="node-a", public_url="https://node-a.example")
            user = service.create_user(username="alice", password="pw-123456", display_name="Alice")["user"]

            def urlopen(request, timeout=0):
                return NodeResponse({
                    "totals": {"total_tokens": 5, "turns": 1, "operators": 1},
                    "daily": [{"day": "2026-08-18", "total_tokens": 5, "turns": 1, "sessions": 1}],
                    "models": [],
                    "per_operator": [{"operator": f"op#{user['id']}", "total_tokens": 5, "turns": 1,
                                      "daily": [{"day": "2026-08-18", "total_tokens": 5}]}],
                })

            with patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen):
                result = client.post("/rpc", headers={"Authorization": "Bearer admin-test"}, json={
                    "method": "admin_usage_overview",
                    "params": {"start_date": "2026-08-18", "end_date": "2026-08-18"},
                }).json()["result"]

            row = result["per_node"][0]["per_operator"][0]
            self.assertEqual(row["operator"], "alice")
            self.assertEqual(row["operator_id"], user["id"])

    def test_usage_keeps_failed_nodes_in_per_node(self) -> None:
        import json
        import urllib.error

        requested: list[dict] = []

        class NodeResponse:
            def __init__(self, payload):
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self):
                return json.dumps({"result": self.payload}).encode()

        def urlopen(request, timeout=0):
            body = json.loads(request.data)
            requested.append(body)
            if "node-b.example" in request.full_url:
                raise urllib.error.URLError("timed out")
            return NodeResponse({
                "totals": {"input_tokens": 2, "output_tokens": 3, "total_tokens": 5, "turns": 1, "operators": 1},
                "daily": [{"day": "2026-08-18", "input_tokens": 2, "output_tokens": 3, "total_tokens": 5, "turns": 1, "sessions": 1}],
                "models": [{"model": "model-a", "total_tokens": 5, "turns": 1}],
                "per_operator": [{"operator": "alice", "total_tokens": 5, "turns": 1, "daily": [{"day": "2026-08-18", "total_tokens": 5}]}],
            })

        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen):
            settings = Settings(role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                                control_signing_key_path=Path(tmp) / "signing.key")
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            created = {name: service.create_node(name=name, public_url=f"https://{name}.example")["node"]
                       for name in ("node-a", "node-b")}
            result = client.post("/rpc", headers={"Authorization": "Bearer admin-test"}, json={
                "method": "admin_usage_overview",
                "params": {"start_date": "2026-08-18", "end_date": "2026-08-18"},
            }).json()["result"]
            self.assertEqual(result["totals"]["total_tokens"], 5)
            self.assertFalse(result["complete"])
            self.assertEqual(len(result["per_node"]), 2)
            failed = next(row for row in result["per_node"] if row["node_id"] == created["node-b"]["id"])
            ok = next(row for row in result["per_node"] if row["node_id"] == created["node-a"]["id"])
            self.assertEqual(ok["totals"]["total_tokens"], 5)
            self.assertNotIn("error", ok)
            self.assertEqual(failed["totals"]["total_tokens"], 0)
            self.assertIn("unavailable", failed["error"])
            self.assertEqual(result["node_failures"][0]["node_id"], created["node-b"]["id"])

    def test_usage_overview_skips_disabled_nodes(self) -> None:
        """已停用节点不该被扇出请求用量——请求不到它，也不该出现在失败列表里。"""
        import json

        requested: list[str] = []

        class NodeResponse:
            def __init__(self, payload):
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self):
                return json.dumps({"result": self.payload}).encode()

        def urlopen(request, timeout=0):
            requested.append(request.full_url)
            return NodeResponse({
                "totals": {"input_tokens": 2, "output_tokens": 3, "total_tokens": 5, "turns": 1, "operators": 1},
                "daily": [],
                "models": [],
                "per_operator": [],
            })

        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen):
            settings = Settings(role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                                control_signing_key_path=Path(tmp) / "signing.key")
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            created = {name: service.create_node(name=name, public_url=f"https://{name}.example")["node"]
                       for name in ("node-a", "node-b")}
            service.update_node(created["node-b"]["id"], status="disabled")

            result = client.post("/rpc", headers={"Authorization": "Bearer admin-test"}, json={
                "method": "admin_usage_overview",
                "params": {"start_date": "2026-08-18", "end_date": "2026-08-18"},
            }).json()["result"]

            self.assertTrue(all("node-b.example" not in url for url in requested))
            self.assertEqual(len(result["per_node"]), 1)
            self.assertEqual(result["per_node"][0]["node_id"], created["node-a"]["id"])
            self.assertEqual(result["node_failures"], [])
            self.assertTrue(result["complete"])

    def test_compliance_overview_skips_disabled_nodes(self) -> None:
        """合规总览同样按已停用状态跳过节点，不扇出请求、不进失败列表。"""
        import json

        requested: list[str] = []

        class NodeResponse:
            def __init__(self, payload):
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self):
                return json.dumps({"result": self.payload}).encode()

        def urlopen(request, timeout=0):
            requested.append(request.full_url)
            return NodeResponse({"per_operator": [], "hits": []})

        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen):
            settings = Settings(role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                                control_signing_key_path=Path(tmp) / "signing.key")
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            created = {name: service.create_node(name=name, public_url=f"https://{name}.example")["node"]
                       for name in ("node-a", "node-b")}
            service.update_node(created["node-b"]["id"], status="disabled")

            result = client.post("/rpc", headers={"Authorization": "Bearer admin-test"}, json={
                "method": "admin_compliance_overview",
                "params": {"days": 7},
            }).json()["result"]

            self.assertTrue(all("node-b.example" not in url for url in requested))
            self.assertEqual(result["failures"], [])

    def test_token_quota_list_merges_nodes_and_survives_one_failure(self) -> None:
        """额度总表：按节点扇出，一台挂了不影响其余，没下发到节点的账号照样列出来。"""
        import json
        import urllib.error

        class NodeResponse:
            def __init__(self, payload):
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self):
                return json.dumps({"result": self.payload}).encode()

        store = sqlite_control_store()
        alice_id = ""

        def urlopen(request, timeout=0):
            if "node-b.example" in request.full_url:
                raise urllib.error.URLError("timed out")
            return NodeResponse({
                "operators": [{
                    "id": "op_1", "name": alice_id, "lifecycle": "active",
                    "token_quota_5h": 200, "token_quota_limit": 200,
                    "token_quota_used": 100, "token_quota_used_percent": 50.0,
                    "token_quota_resets_at": 1_800_000_000,
                }],
                "default_limit": 1000,
            })

        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen):
            settings = Settings(role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                                control_signing_key_path=Path(tmp) / "signing.key")
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            nodes = {name: service.create_node(name=name, public_url=f"https://{name}.example")["node"]
                     for name in ("node-a", "node-b")}
            alice_id = service.create_user(
                username="alice", password="password-123", node_id=nodes["node-a"]["id"]
            )["user"]["id"]
            # bob 挂在 node-a 上，但节点还没有他的行 —— 只投影了 alice。
            service.create_user(username="bob", password="password-123", node_id=nodes["node-a"]["id"])
            # carol 在挂了的 node-b 上，读不到额度但不能从表里消失。
            service.create_user(username="carol", password="password-123", node_id=nodes["node-b"]["id"])

            result = client.post("/rpc", headers={"Authorization": "Bearer admin-test"}, json={
                "method": "admin_token_quota_list", "params": {},
            }).json()["result"]

        rows = {row["username"]: row for row in result["operators"]}
        self.assertEqual(set(rows), {"alice", "bob", "carol"})
        self.assertEqual(rows["alice"]["token_quota_5h"], 200)
        self.assertEqual(rows["alice"]["token_quota_used_percent"], 50.0)
        self.assertFalse(rows["alice"]["node_missing"])
        self.assertTrue(rows["bob"]["node_missing"])
        self.assertTrue(rows["carol"]["node_missing"])
        self.assertEqual(rows["alice"]["token_quota_resets_at"], 1_800_000_000)
        self.assertIsNone(rows["carol"]["token_quota_resets_at"])
        self.assertEqual(result["errors"][0]["node_id"], nodes["node-b"]["id"])
        # 用量高的排前面，管理员一眼看见谁快超了。
        self.assertEqual(result["operators"][0]["username"], "alice")

    def test_token_quota_reset_forwards_to_home_node_and_keeps_a_record(self) -> None:
        """重置额度：转给归属节点，成功的写一条重置记录；一个失败不挡其余。"""
        import json
        import urllib.error

        class NodeResponse:
            def __init__(self, payload):
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self):
                return json.dumps({"result": self.payload}).encode()

        store = sqlite_control_store()
        sent: list[dict] = []

        def urlopen(request, timeout=0):
            if "node-b.example" in request.full_url:
                raise urllib.error.URLError("timed out")
            sent.append(json.loads(request.data))
            return NodeResponse({"used_before": 1200, "limit": 1000,
                                 "window_start": "2026-11-07T10:00:00+08:00", "resets_at": 1_800_000_000})

        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore", return_value=store
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen):
            settings = Settings(role="control-plane", data_dir=Path(tmp), admin_token="admin-test",
                                control_signing_key_path=Path(tmp) / "signing.key")
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            nodes = {name: service.create_node(name=name, public_url=f"https://{name}.example")["node"]
                     for name in ("node-a", "node-b")}
            alice = service.create_user(username="alice", password="password-123", node_id=nodes["node-a"]["id"])["user"]
            carol = service.create_user(username="carol", password="password-123", node_id=nodes["node-b"]["id"])["user"]

            def rpc(method, params):
                return client.post("/rpc", headers={"Authorization": "Bearer admin-test"},
                                   json={"method": method, "params": params}).json()

            result = rpc("admin_token_quota_reset", {"user_ids": [alice["id"], carol["id"]]})["result"]
            resets = rpc("admin_token_quota_resets", {})["result"]["resets"]
            mine = rpc("admin_token_quota_resets", {"user_id": alice["id"]})["result"]["resets"]
            others = rpc("admin_token_quota_resets", {"user_id": carol["id"]})["result"]["resets"]
            missing = rpc("admin_token_quota_reset", {"user_ids": []})

        by_name = {row["username"]: row for row in result["results"]}
        self.assertTrue(by_name["alice"]["ok"])
        self.assertFalse(by_name["carol"]["ok"])
        self.assertEqual([body["method"] for body in sent], ["user_token_quota_reset"])
        self.assertEqual(sent[0]["params"]["user_id"], alice["id"])
        self.assertEqual(len(resets), 1)
        self.assertEqual(
            {k: resets[0][k] for k in ("user_id", "username", "used_before", "limit", "window_start", "resets_at")},
            {"user_id": alice["id"], "username": "alice", "used_before": 1200, "limit": 1000,
             "window_start": "2026-11-07T10:00:00+08:00", "resets_at": 1_800_000_000},
        )
        self.assertEqual([r["id"] for r in mine], [resets[0]["id"]])
        self.assertEqual(others, [])
        self.assertIn("user_ids", str(missing))

    def test_admin_node_list_flattens_resource_snapshot(self) -> None:
        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore",
            return_value=store,
        ):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            created = service.create_node(name="node-a", public_url="https://node-a.example")
            node_id = created["node"]["id"]
            service.heartbeat_node(
                node_id=node_id,
                credential=created["credential"],
                metadata={
                    "resources": {
                        "cached_at": "2026-08-18T00:00:00Z",
                        "system": {
                            "cpu": {"usage_percent": 12.5},
                            "memory": {"used_bytes": 40, "total_bytes": 100},
                            "disk": {"used_bytes": 25, "total_bytes": 100},
                        },
                        "operators": [{
                            "claude": {
                                "process_count": 3,
                                "live_sessions": {"available": True, "count": 2, "sessions": [{"id": "a"}, {"id": "b"}]},
                            }
                        }],
                    },
                    "live_sessions": [{"id": "session-1"}],
                },
            )
            response = client.post(
                "/rpc",
                headers={"Authorization": "Bearer admin-test"},
                json={"method": "admin_node_list", "params": {}},
            )
            node_view = response.json()["result"]["nodes"][0]
            resource = node_view["resource"]
            self.assertEqual(resource["cpu_percent"], 12.5)
            self.assertEqual(resource["memory_percent"], 40.0)
            self.assertEqual(resource["disk_percent"], 25.0)
            self.assertEqual(resource["active_sessions"], 2)
            self.assertEqual(resource["process_count"], 3)
            # 管理端只读摊平后的字段：心跳原始快照和整份 metadata 都不进这个视图。
            # 那两份与 resource 内容重复，而资源页每 5 秒轮询一次这个接口。
            self.assertNotIn("raw", resource)
            self.assertNotIn("metadata", node_view)
            # 摊平后的字段仍要够用：磁盘绝对值、采集时间、离线判定都在。
            self.assertEqual(resource["disk_used_bytes"], 25)
            self.assertEqual(resource["disk_total_bytes"], 100)
            self.assertIn("collected_at", resource)

    def test_admin_node_view_field_contract(self) -> None:
        """管理端节点视图的字段契约：键集固定，删字段会在这里红。

        前端（NodeDetailPage / ResourcesPage）按名字读这些键，它只跑 tsc，读不到的
        字段不会报错、只会静默显示成「不可用」。所以键集要在这边钉住：加字段随意，
        删/改名必须同步改前端。
        """
        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore",
            return_value=store,
        ):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            created = service.create_node(name="node-a", public_url="https://node-a.example")
            node_id = created["node"]["id"]
            service.heartbeat_node(
                node_id=node_id,
                credential=created["credential"],
                server_version="1.2.3",
                metadata={
                    "resources": {
                        "cached_at": "2026-08-18T00:00:00Z",
                        "system": {"cpu": {"usage_percent": 12.5}},
                        "operators": [],
                    },
                    "subscription": {"mode": "gateway"},
                },
            )
            view = client.post(
                "/rpc",
                headers={"Authorization": "Bearer admin-test"},
                json={"method": "admin_node_get", "params": {"node_id": node_id}},
            ).json()["result"]

            # 重字段不进视图：与 resource 重复，且资源页每 5 秒轮询一次。
            self.assertNotIn("metadata", view)
            self.assertNotIn("raw", view["resource"])
            # 订阅状态只在 settings 那条按需路径上，节点视图不再挂一份没人读的副本。
            self.assertNotIn("subscription", view)

            # 前端读的顶层键一个都不能少。
            for key in (
                "id", "name", "public_url", "status", "version", "users_count",
                "last_heartbeat_at", "created_at", "desired_config_revision",
                "applied_config_revision", "config_sync_status", "config_applied_at",
                "resource",
            ):
                self.assertIn(key, view)
            self.assertEqual(view["version"], "1.2.3")

            # resource 段就是这些摊平字段，前端按名取用。
            self.assertEqual(
                set(view["resource"]),
                {
                    "cpu_percent", "memory_used_bytes", "memory_total_bytes", "memory_percent",
                    "disk_used_bytes", "disk_total_bytes", "disk_percent",
                    "active_sessions", "process_count", "collected_at",
                },
            )

    def test_admin_node_get_missing_node_returns_404(self) -> None:
        """查不存在的 node_id 要拿到结构化 404，不能穿透成裸 500。"""
        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore",
            return_value=store,
        ):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            response = client.post(
                "/rpc",
                headers={"Authorization": "Bearer admin-test"},
                json={"method": "admin_node_get", "params": {"node_id": "does-not-exist"}},
            )
            self.assertEqual(response.status_code, 404)
            self.assertEqual(response.json()["code"], "not_found")

    def test_node_list_reports_unknown_active_sessions_as_none(self) -> None:
        """心跳不再逐个探测 daemon，采不到时留 null；不能塌成 0 谎报「没有会话」。"""
        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore",
            return_value=store,
        ):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            created = service.create_node(name="node-a", public_url="https://node-a.example")
            service.heartbeat_node(
                node_id=created["node"]["id"],
                credential=created["credential"],
                metadata={
                    "resources": {
                        "system": {"cpu": {"usage_percent": 1.0}},
                        "operators": [
                            {
                                "claude": {
                                    "live_sessions": {
                                        "available": False,
                                        "count": None,
                                        "sessions": [],
                                    }
                                }
                            }
                        ],
                    }
                },
            )
            response = client.post(
                "/rpc",
                headers={"Authorization": "Bearer admin-test"},
                json={"method": "admin_node_list", "params": {}},
            )
            resource = response.json()["result"]["nodes"][0]["resource"]
            self.assertIsNone(resource["active_sessions"])

    def test_runtime_snapshot_passes_refresh_through(self) -> None:
        """资源页轮询帧传 false，控制面必须原样透传给节点，不能自己改成强制刷新。"""
        seen: list[dict] = []

        class _FakeResponse:
            def __init__(self, body: bytes) -> None:
                self._body = body

            def read(self) -> bytes:
                return self._body

            def __enter__(self) -> "_FakeResponse":
                return self

            def __exit__(self, *exc: object) -> bool:
                return False

        def fake_urlopen(request, timeout=None):
            seen.append(json.loads(request.data.decode("utf-8")))
            return _FakeResponse(b'{"result": {"ok": true}}')

        store = sqlite_control_store()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_cp.control_store.ControlStore",
            return_value=store,
        ), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=fake_urlopen):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            created = service.create_node(name="node-a", public_url="https://node-a.example")
            # C5 新契约：refresh=False（自动刷新）只读 CP 已接收的心跳快照，
            # 节点 RPC 为 0；显式 refresh=True（手动立即采集）才透传完整 probe。
            response = client.post(
                "/rpc",
                headers={"Authorization": "Bearer admin-test"},
                json={
                    "method": "admin_node_runtime_snapshot",
                    "params": {"node_id": created["node"]["id"], "refresh": False},
                },
            )
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(seen, [])
            manual = client.post(
                "/rpc",
                headers={"Authorization": "Bearer admin-test"},
                json={
                    "method": "admin_node_runtime_snapshot",
                    "params": {"node_id": created["node"]["id"], "refresh": True},
                },
            )
            self.assertEqual(manual.status_code, 200, manual.text)
            self.assertEqual(len(seen), 1)
            self.assertEqual(seen[0]["method"], "resource_snapshot")
            self.assertIs(seen[0]["params"].get("refresh"), True)
            with patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=TimeoutError("timed out")):
                timed_out = client.post("/rpc", headers={"Authorization": "Bearer admin-test"}, json={
                    "method": "admin_node_runtime_snapshot",
                    "params": {"node_id": created["node"]["id"], "refresh": True},
                })
            self.assertIn("timed out", timed_out.json()["error"])


class ControlPlaneConfigTests(unittest.TestCase):
    def test_control_plane_defaults_and_environment(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            env = {
                "AWB_DATA_DIR": tmp,
                "AWB_ROLE": "control-plane",
                "AWB_CONTROL_MYSQL_DATABASE": "cp_test",
                "AWB_NODE_ACCESS_TOKEN_TTL_SEC": "123",
            }
            with patch.dict(os.environ, env, clear=False):
                settings = load_settings()
            self.assertEqual(settings.role, "control-plane")
            self.assertEqual(settings.control_mysql_config().database, "cp_test")
            self.assertEqual(settings.node_access_token_ttl_sec, 123)
            self.assertEqual(
                settings.control_signing_key_path,
                Path(tmp).resolve() / "control-plane" / "ed25519-private.pem",
            )

    def test_execution_node_requires_identity_and_trust_root(self) -> None:
        with patch.dict(os.environ, {"AWB_ROLE": "execution-node"}, clear=True):
            with self.assertRaisesRegex(ValueError, "AWB_NODE_ID"):
                load_settings()

    def test_role_is_strict(self) -> None:
        with patch.dict(os.environ, {"AWB_ROLE": "standalone"}, clear=False):
            with self.assertRaises(ValueError):
                load_settings()


if __name__ == "__main__":
    unittest.main()
