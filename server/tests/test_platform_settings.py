"""Unit tests for runtime-overridable platform settings."""

from __future__ import annotations

import json
import os
import unittest
from unittest.mock import MagicMock, patch

from awb_common.admin import platform_settings as ps
from awb_common.config import Settings
from awb_node.rpc import RpcError, RpcRouter
from awb_common.store.types import AuthContext, Operator


class PlatformSettingsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = MagicMock()
        self.db: dict[str, object] = {}
        self.store.get_platform_setting.side_effect = lambda key: self.db.get(key)
        self.store.set_platform_setting.side_effect = self._set
        self.store.delete_platform_setting.side_effect = self._delete
        self.settings = Settings(public_base_url="http://boot.local:8788")
        self._env_bak = {
            k: os.environ.get(k)
            for k in (
                "ANTHROPIC_BASE_URL",
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "ANTHROPIC_MODEL",
                "AWB_PUBLIC_BASE_URL",
                "AWB_SESSION_IDLE_MS",
                "AWB_ISOLATION_MODE",
                "AWB_GITLAB_BASE_URL",
                "AWB_GITLAB_PROJECT_PATH",
                "AWB_GITLAB_TOKEN",
                "AWB_UPLOAD_SSH_ENABLED",
            )
        }
        os.environ["ANTHROPIC_BASE_URL"] = "http://env-gw:3000"
        os.environ["ANTHROPIC_API_KEY"] = "sk-env"
        os.environ["ANTHROPIC_MODEL"] = "env-model"
        os.environ.pop("AWB_PUBLIC_BASE_URL", None)
        os.environ.pop("AWB_GITLAB_BASE_URL", None)
        os.environ.pop("AWB_GITLAB_PROJECT_PATH", None)
        os.environ.pop("AWB_GITLAB_TOKEN", None)
        os.environ.pop("AWB_UPLOAD_SSH_ENABLED", None)
        ps.configure(store=self.store, settings=self.settings)

    def tearDown(self) -> None:
        for k, v in self._env_bak.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        ps.configure(store=None, settings=None)

    def _set(self, key: str, value: object, updated_by: str | None = None) -> None:
        self.db[key] = value

    def _delete(self, key: str) -> bool:
        return self.db.pop(key, None) is not None

    def test_falls_back_to_env_and_settings(self) -> None:
        self.assertEqual(ps.gateway_base(), "http://env-gw:3000")
        self.assertEqual(ps.gateway_api_key(), "sk-env")
        self.assertEqual(ps.public_base_url(), "http://boot.local:8788")

    def test_db_overrides_env(self) -> None:
        ps.apply_patch(
            {
                "public_base_url": "https://awb.example.com",
                "gateway_base_url": "http://192.0.2.221:3000",
                "gateway_api_key": "sk-db-secret",
            },
            actor="admin",
        )
        self.assertEqual(ps.public_base_url(), "https://awb.example.com")
        self.assertEqual(ps.gateway_base(), "http://192.0.2.221:3000")
        self.assertEqual(ps.gateway_api_key(), "sk-db-secret")
        snap = ps.snapshot()
        self.assertEqual(snap["gateway"]["api_key"], "sk-db-secret")
        self.assertTrue(snap["gateway"]["api_key_configured"])
        self.assertEqual(snap["sources"]["public_base_url"], "db")

    def test_empty_key_does_not_wipe(self) -> None:
        ps.apply_patch({"gateway_api_key": "sk-keep"}, actor="admin")
        ps.apply_patch({"gateway_api_key": "   "}, actor="admin")
        self.assertEqual(ps.gateway_api_key(), "sk-keep")

    def test_repeated_gateway_settings_do_not_report_changes(self) -> None:
        values = {"gateway_base_url": "https://gateway.example/v1", "gateway_api_key": "test-key"}
        self.assertEqual(set(ps.apply_patch(values)), set(values))
        self.assertEqual(ps.apply_patch(values), [])
        self.assertEqual(ps.apply_patch({**values, "gateway_base_url": values["gateway_base_url"] + "/"}), [])

    def test_gateway_settings_matching_environment_do_not_report_changes(self) -> None:
        self.assertEqual(ps.apply_patch({"gateway_base_url": "http://env-gw:3000", "gateway_api_key": "sk-env"}), [])
        # 即使有效值相同，配置仍要持久化，后续不依赖启动环境。
        self.assertEqual(self.db[ps.KEY_GATEWAY_KEY], {"value": "sk-env"})

    def test_clearing_gateway_key_reports_only_effective_changes(self) -> None:
        ps.apply_patch({"gateway_api_key": "different-from-env"})
        self.assertEqual(ps.apply_patch({"clear_gateway_api_key": True}), ["gateway_api_key"])
        self.assertEqual(ps.apply_patch({"clear_gateway_api_key": True}), [])
        ps.apply_patch({"gateway_api_key": "sk-env"})
        self.assertEqual(ps.apply_patch({"clear_gateway_api_key": True}), [])

    def test_gateway_settings_only_stop_engines_using_gateway(self) -> None:
        from awb_common.admin.admin_service import AdminService
        from awb_common.engine import engine_auth

        for claude_mode in (engine_auth.MODE_GATEWAY, engine_auth.MODE_SUBSCRIPTION):
            for codex_mode in (engine_auth.MODE_GATEWAY, engine_auth.MODE_SUBSCRIPTION):
                with self.subTest(claude=claude_mode, codex=codex_mode):
                    ps.apply_patch({"gateway_api_key": "before", "codex_gateway_api_key": "codex-before"})
                    admin = AdminService(self.store, settings=self.settings, ccmgr=MagicMock(), codex=MagicMock())
                    admin.ccmgr.stop_all.return_value = 2
                    admin.codex.stop_all.return_value = 3
                    modes = {"claude": claude_mode, "codex": codex_mode}
                    with patch.object(engine_auth, "get_mode", side_effect=modes.__getitem__), \
                         patch.object(ps, "apply_to_environ"), \
                         patch.object(admin, "platform_settings_get", return_value={}), \
                         patch.object(admin, "_restart_gateway_proxy") as proxy, \
                         patch.object(admin, "_probe_gateway", return_value={"ok": True}):
                        # 修改 Claude 网关只停 Claude 进程，不碰 Codex
                        result = admin.platform_settings_set({"gateway_api_key": "after"})
                        self.assertEqual(admin.ccmgr.stop_all.call_count, int(claude_mode == engine_auth.MODE_GATEWAY))
                        admin.codex.stop_all.assert_not_called()
                        self.assertEqual(result["daemons_stopped"], 2 * int(claude_mode == engine_auth.MODE_GATEWAY))

                        admin.ccmgr.stop_all.reset_mock()
                        admin.codex.stop_all.reset_mock()
                        # 修改 Codex 网关只停 Codex 进程，不碰 Claude
                        codex_result = admin.platform_settings_set({"codex_gateway_api_key": "codex-after"})
                        admin.ccmgr.stop_all.assert_not_called()
                        self.assertEqual(admin.codex.stop_all.call_count, int(codex_mode == engine_auth.MODE_GATEWAY))
                        self.assertEqual(codex_result["daemons_stopped"], 3 * int(codex_mode == engine_auth.MODE_GATEWAY))

                        admin.ccmgr.stop_all.reset_mock()
                        admin.codex.stop_all.reset_mock()
                        proxy.reset_mock()
                        # 额度变化携带原来的网关字段，也不能打断任何引擎。
                        result = admin.platform_settings_set({"gateway_api_key": "after", "codex_gateway_api_key": "codex-after", "token_quota_5h": 12345})
                        self.assertEqual(result["daemons_stopped"], 0)
                        admin.ccmgr.stop_all.assert_not_called()
                        admin.codex.stop_all.assert_not_called()
                        proxy.assert_not_called()

    def test_claude_and_codex_gateways_are_independent(self) -> None:
        ps.apply_patch(
            {
                "gateway_base_url": "https://claude-gw.example.com",
                "gateway_api_key": "sk-claude-only",
                "codex_gateway_base_url": "https://codex-gw.example.com",
                "codex_gateway_api_key": "sk-codex-only",
            },
            actor="admin",
        )
        self.assertEqual(ps.gateway_base("claude"), "https://claude-gw.example.com")
        self.assertEqual(ps.gateway_api_key("claude"), "sk-claude-only")
        self.assertEqual(ps.gateway_base("codex"), "https://codex-gw.example.com")
        self.assertEqual(ps.gateway_api_key("codex"), "sk-codex-only")
        snap = ps.snapshot()
        self.assertEqual(snap["gateway"]["base_url"], "https://claude-gw.example.com")
        self.assertEqual(snap["codex_gateway"]["base_url"], "https://codex-gw.example.com")
        self.assertNotEqual(snap["gateway"]["api_key_fingerprint"], snap["codex_gateway"]["api_key_fingerprint"])

    def test_admin_snapshot_echoes_gitlab_token_and_empty_patch_keeps_it(self) -> None:
        secret = "glpat-admin-only-secret"
        ps.apply_patch(
            {
                "gitlab_base_url": "https://gitlab.example.com",
                "gitlab_project_path": "group/project",
                "gitlab_token": secret,
            },
            actor="admin",
        )

        result = ps.snapshot()

        self.assertEqual(result["gitlab"]["token"], secret)
        self.assertNotEqual(result["gitlab"]["token_fingerprint"], secret)
        self.assertNotIn(secret, json.dumps(result["sources"]))

        ps.apply_patch({"gitlab_token": "   "}, actor="admin")
        self.assertEqual(ps.gitlab_token(), secret)

    def test_operator_cannot_read_admin_snapshot_or_token_from_public_payload(self) -> None:
        secret = "glpat-never-public"
        ps.apply_patch(
            {
                "gitlab_base_url": "https://gitlab.example.com",
                "gitlab_project_path": "group/project",
                "gitlab_token": secret,
            },
            actor="admin",
        )
        operator = Operator(
            id="op-1",
            name="alice",
            display_name="Alice",
            personal_root="/operators/alice",
            created_at="2026-08-18T00:00:00Z",
        )
        router = RpcRouter(self.store, settings=self.settings)
        ctx = AuthContext(kind="operator", operator=operator)

        with self.assertRaisesRegex(RpcError, "unknown method admin_platform_settings_get"):
            router.dispatch(ctx, "admin_platform_settings_get", {})

        public_payload = router.dispatch(ctx, "whoami", {})
        self.assertNotIn(secret, json.dumps(public_payload))
        self.assertNotIn("token", public_payload)

        with patch("awb_node.tools.gitlab_issues._request", return_value=[]) as request:
            issue_payload = router.dispatch(ctx, "issue_list", {})
        self.assertEqual(request.call_args.args[2], secret)
        self.assertNotIn(secret, json.dumps(issue_payload))
        self.assertNotIn("token", issue_payload)

    def test_rejects_bad_url(self) -> None:
        with self.assertRaises(ValueError):
            ps.apply_patch({"public_base_url": "not-a-url"}, actor="admin")
        self.assertNotIn("isolation", ps.snapshot())

    def test_oneshot_model_comes_from_the_model_flag(self) -> None:
        # 辅助模型是挂在模型覆盖上的标记,不是单独一条设置 —— 每个引擎各一个,
        # 切认证模式时另一套目录里没有这个 id,标记自然失效。
        self.assertEqual(ps.oneshot_model(), "")
        ps.apply_patch(
            {"model_overrides": {"claude": {"lite-a": {"oneshot": True}, "big-b": {"context_window": 200000}}}},
            actor="admin",
        )
        self.assertEqual(ps.oneshot_model(), "lite-a")
        self.assertEqual(ps.oneshot_model("codex"), "")
        self.assertEqual(ps.snapshot()["oneshot"]["claude"], "lite-a")
        self.assertIsNone(ps.snapshot()["oneshot"]["codex"])

    def test_ssh_upload_defaults_off_and_db_override(self) -> None:
        # 默认关:目标是别人的机器,要管理员明确打开
        self.assertFalse(ps.ssh_upload_enabled())
        self.assertFalse(ps.snapshot()["upload"]["ssh_enabled"])
        ps.apply_patch({"upload_ssh_enabled": True}, actor="admin")
        self.assertTrue(ps.ssh_upload_enabled())
        snap = ps.snapshot()
        self.assertTrue(snap["upload"]["ssh_enabled"])
        self.assertEqual(snap["sources"]["upload_ssh_enabled"], "db")
        ps.apply_to_environ()
        self.assertEqual(os.environ.get("AWB_UPLOAD_SSH_ENABLED"), "true")
        ps.apply_patch({"upload_ssh_enabled": False}, actor="admin")
        self.assertFalse(ps.ssh_upload_enabled())
        ps.apply_to_environ()
        self.assertEqual(os.environ.get("AWB_UPLOAD_SSH_ENABLED"), "false")

    def test_upload_max_bytes_default_and_db_override(self) -> None:
        # 默认 500MB
        self.assertEqual(ps.upload_max_bytes(), 500 * 1024 * 1024)
        # DB 覆盖(Web 管理端保存)
        ps.apply_patch({"upload_max_bytes": 200 * 1024 * 1024}, actor="admin")
        self.assertEqual(ps.upload_max_bytes(), 200 * 1024 * 1024)
        snap = ps.snapshot()
        self.assertEqual(snap["upload"]["max_bytes"], 200 * 1024 * 1024)
        self.assertEqual(snap["sources"]["upload_max_bytes"], "db")
        # 越界拒绝
        with self.assertRaises(ValueError):
            ps.apply_patch({"upload_max_bytes": 0}, actor="admin")
        with self.assertRaises(ValueError):
            ps.apply_patch({"upload_max_bytes": 20 * 1024 * 1024 * 1024}, actor="admin")
        # apply_to_environ 下发
        ps.apply_to_environ()
        self.assertEqual(
            os.environ.get("AWB_UPLOAD_MAX_BYTES"), str(200 * 1024 * 1024)
        )

    def test_apply_live_updates_settings_and_admin(self) -> None:
        admin = MagicMock()
        ps.apply_patch({"public_base_url": "https://live.example"}, actor="admin")
        ps.apply_live(settings=self.settings, admin=admin)
        self.assertEqual(self.settings.public_base_url, "https://live.example")
        self.assertFalse(hasattr(self.settings, "isolation_default_mode"))
        self.assertEqual(admin.public_base_url, "https://live.example")

    def test_apply_to_environ_writes_resolved_values(self) -> None:
        ps.apply_patch(
            {
                "gateway_base_url": "http://gw.internal:3000",
            },
            actor="admin",
        )
        ps.apply_to_environ()
        self.assertEqual(os.environ["ANTHROPIC_BASE_URL"], "http://gw.internal:3000")
        # 「默认模型」已移除:ANTHROPIC_MODEL 不再由平台设置写,残留值要被清掉,
        # 否则升级前配的死模型会一直跟着每个 Claude 子进程走。
        self.assertNotIn("ANTHROPIC_MODEL", os.environ)

    def test_migrate_stored_rows_renames_idle_key_and_upgrades_groups(self) -> None:
        os.environ.pop("AWB_SESSION_IDLE_MS", None)
        self.db["ccmgr.session_idle_ms"] = {"value": 600_000}
        self.db["models.groups"] = {"value": {"g1": ["m1"], "g2": {"codex": ["m2"]}}}
        # 迁移前旧键不再被读
        self.assertEqual(ps.sessions_idle_ms(), 1_800_000)
        changed = ps.migrate_stored_rows()
        self.assertEqual(sorted(changed), ["ccmgr.session_idle_ms", "models.groups"])
        self.assertNotIn("ccmgr.session_idle_ms", self.db)
        self.assertEqual(ps.sessions_idle_ms(), 600_000)
        self.assertEqual(
            ps.model_groups(),
            {"g1": {"claude": ["m1"], "codex": ["m1"]}, "g2": {"codex": ["m2"]}},
        )
        self.assertEqual(ps.migrate_stored_rows(), [])

    def test_migrate_stored_rows_prefers_existing_new_idle_key(self) -> None:
        self.db["ccmgr.session_idle_ms"] = {"value": 600_000}
        self.db["sessions.idle_ms"] = {"value": 120_000}
        ps.migrate_stored_rows()
        self.assertNotIn("ccmgr.session_idle_ms", self.db)
        self.assertEqual(ps.sessions_idle_ms(), 120_000)

    def test_migrate_copies_legacy_auth_mode_to_codex(self) -> None:
        """拆键前 Claude / Codex 共用一个 mode：升级后 Codex 不能静默掉网关。"""
        self.db["engine_auth.mode"] = {"mode": "claude_subscription"}
        changed = ps.migrate_stored_rows()
        self.assertIn("engine_auth.mode.codex", changed)
        self.assertEqual(self.db["engine_auth.mode.codex"], {"mode": "claude_subscription"})
        # 旧键保留：Claude 那边仍然读它。
        self.assertEqual(self.db["engine_auth.mode"], {"mode": "claude_subscription"})
        self.assertEqual(ps.migrate_stored_rows(), [])

    def test_migrate_keeps_explicit_codex_auth_mode(self) -> None:
        """拆键后管理员明确设过 Codex 模式：迁移不能把旧值盖回去。"""
        self.db["engine_auth.mode"] = {"mode": "claude_subscription"}
        self.db["engine_auth.mode.codex"] = {"mode": "gateway"}
        ps.migrate_stored_rows()
        self.assertEqual(self.db["engine_auth.mode.codex"], {"mode": "gateway"})

    def test_sessions_idle_ms_patch_and_default(self) -> None:
        os.environ.pop("AWB_SESSION_IDLE_MS", None)
        self.assertEqual(ps.sessions_idle_ms(), 1_800_000)
        ps.apply_patch({"sessions_idle_ms": 120_000}, actor="admin")
        self.assertEqual(ps.sessions_idle_ms(), 120_000)
        self.assertEqual(ps.snapshot()["session_policy"]["idle_ms"], 120_000)
        for bad in (59_999, 86_400_001):
            with self.assertRaises(ValueError):
                ps.apply_patch({"sessions_idle_ms": bad}, actor="admin")


if __name__ == "__main__":
    unittest.main()
