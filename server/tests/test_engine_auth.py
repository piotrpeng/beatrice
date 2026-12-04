"""Unit tests for platform engine_auth (gateway | claude_subscription)."""

from __future__ import annotations

import json
import os
import tempfile
import time
import unittest
import urllib.error
from io import BytesIO
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

from awb_common.engine import engine_auth


class _MemStore:
    """够 engine_auth 用的最小内存 store：set 能读回来。

    模式按引擎分存在不同 key 下，用 MagicMock（get 恒返回同一个值）测不出
    「改一个引擎不动另一个」——这里要真的按 key 存。
    """

    def __init__(self) -> None:
        self._data: dict[str, Any] = {}

    def get_platform_setting(self, key: str) -> Any:
        return self._data.get(key)

    def set_platform_setting(self, key: str, value: Any, *, updated_by: str | None = None) -> None:
        self._data[key] = value


class EngineAuthTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmpdir.name)
        self.store = MagicMock()
        self.store.get_platform_setting.return_value = None
        engine_auth.configure(store=self.store, data_dir=self.data_dir)
        from awb_common.admin import platform_settings as platset

        platset.configure(store=self.store, settings=None)
        # reset module cache
        engine_auth._oauth_cache = None  # type: ignore[attr-defined]
        self._env_bak = {
            k: os.environ.get(k)
            for k in (
                "ANTHROPIC_BASE_URL",
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "ANTHROPIC_MODEL",
                engine_auth.REFRESH_VIA_CLI_ENV,
                "AWB_CLAUDE_BIN",
                "HOME",
            )
        }
        # 默认关掉 CLI 委托:多数用例打桩 _request_refresh,而 CLI 路径跑在它之前,
        # 装了 claude 的机器上会走真子进程。需要 CLI 路径的用例自己开。
        os.environ[engine_auth.REFRESH_VIA_CLI_ENV] = "0"

    def tearDown(self) -> None:
        for k, v in self._env_bak.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        engine_auth._cancel_proactive_renewal()  # type: ignore[attr-defined]
        engine_auth._oauth_cache = None  # type: ignore[attr-defined]
        engine_auth._refresh_inflight.clear()  # type: ignore[attr-defined]
        engine_auth._last_write_error.clear()  # type: ignore[attr-defined]
        engine_auth._clear_usage_cache()  # type: ignore[attr-defined]
        engine_auth._claude_code_version = None  # type: ignore[attr-defined]
        engine_auth._refresh_fail.clear()  # type: ignore[attr-defined]
        engine_auth._rejected_tokens.clear()  # type: ignore[attr-defined]
        self._tmpdir.cleanup()

    def test_default_mode_gateway(self) -> None:
        self.assertEqual(engine_auth.get_mode(), engine_auth.MODE_GATEWAY)

    def test_set_mode_persists(self) -> None:
        engine_auth.set_mode(engine_auth.MODE_SUBSCRIPTION, actor="admin")
        self.store.set_platform_setting.assert_called()
        args = self.store.set_platform_setting.call_args
        self.assertEqual(args[0][0], engine_auth.SETTING_MODE_KEY)
        self.assertEqual(args[0][1]["mode"], engine_auth.MODE_SUBSCRIPTION)

    def test_set_mode_invalidates_both_catalogs(self) -> None:
        from awb_common.engine import models as modelsmod

        engine_auth._catalog_cache = [{"id": "claude-sonnet-4-5"}]  # type: ignore[attr-defined]
        engine_auth._catalog_cache_at = 1.0  # type: ignore[attr-defined]
        modelsmod._gateway_raw_cache = {"claude": (1.0, [{"id": "deepseek-v4-flash"}])}
        engine_auth.set_mode(engine_auth.MODE_GATEWAY, actor="admin")
        self.assertIsNone(engine_auth._catalog_cache)
        self.assertEqual(modelsmod._gateway_raw_cache, {})

    def test_normalize_desktop_blob(self) -> None:
        oauth = engine_auth._normalize_oauth(  # type: ignore[attr-defined]
            {
                "claudeAiOauth": {
                    "accessToken": "at-1",
                    "refreshToken": "rt-1",
                    "expiresAt": 9_999_999_999_999,
                    "scopes": ["user:inference"],
                }
            }
        )
        self.assertEqual(oauth["accessToken"], "at-1")
        self.assertEqual(oauth["refreshToken"], "rt-1")
        self.assertIn("user:inference", oauth["scopes"])

    def test_save_and_load_oauth_no_secret_in_meta(self) -> None:
        meta = engine_auth.save_oauth(
            {
                "accessToken": "secret-access-token-xyz",
                "refreshToken": "secret-refresh",
                "scopes": ["user:inference"],
            },
            actor="admin",
        )
        self.assertTrue(meta["configured"])
        self.assertTrue(meta["has_refresh"])
        self.assertNotIn("secret-access", json.dumps(meta))
        self.assertIsNotNone(meta["token_fingerprint"])

        loaded = engine_auth.load_oauth(refresh_if_needed=False)
        assert loaded is not None
        self.assertEqual(loaded["accessToken"], "secret-access-token-xyz")

        # file mode 0600 best-effort
        path = engine_auth.secrets_path()
        self.assertTrue(path.is_file())

    def test_spawn_env_no_refresh(self) -> None:
        env = engine_auth.oauth_spawn_env(
            {
                "accessToken": "at",
                "refreshToken": "rt-should-not-appear",
                "scopes": ["user:inference", "user:profile"],
                "subscriptionType": "max",
            }
        )
        self.assertEqual(env["CLAUDE_CODE_OAUTH_TOKEN"], "at")
        self.assertIn("user:inference", env["CLAUDE_CODE_OAUTH_SCOPES"])
        self.assertEqual(env["CLAUDE_CODE_SUBSCRIPTION_TYPE"], "max")
        self.assertEqual(env["CLAUDE_CODE_ENTRYPOINT"], "claude-vscode")
        self.assertEqual(env["CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL"], "1")
        self.assertNotIn("rt-should-not-appear", json.dumps(env))

    def test_finalize_child_env_subscription(self) -> None:
        """Subscription injects native OAuth and strips all gateway/proxy env."""
        from awb_common.isolation import set_gateway_proxy

        set_gateway_proxy(None)
        self.store.get_platform_setting.return_value = {
            "mode": engine_auth.MODE_SUBSCRIPTION
        }
        engine_auth.save_oauth({"accessToken": "at-live", "refreshToken": "rt"})
        env = {
            "ANTHROPIC_BASE_URL": "http://gateway:3000",
            "ANTHROPIC_API_KEY": "sk-lab",
            "ANTHROPIC_MODEL": "deepseek-v4-flash",
            "PATH": "/usr/bin",
        }
        out = engine_auth.finalize_child_env(dict(env), account="default")
        self.assertEqual(out.get("CLAUDE_CODE_OAUTH_TOKEN"), "at-live")
        self.assertEqual(out.get("CLAUDE_CODE_ENTRYPOINT"), "claude-vscode")
        self.assertNotIn("ANTHROPIC_API_KEY", out)
        self.assertNotIn("ANTHROPIC_BASE_URL", out)
        # model routing may remain / be defaulted
        self.assertTrue(out.get("ANTHROPIC_MODEL"))
        self.assertNotIn("rt", json.dumps(out))

    def test_finalize_child_env_subscription_without_account_injects_no_token(self) -> None:
        """不跑 Claude 的子进程（终端、探活）不拿订阅 token。"""
        self.store.get_platform_setting.return_value = {"mode": engine_auth.MODE_SUBSCRIPTION}
        engine_auth.save_oauth({"accessToken": "at-live", "refreshToken": "rt"})
        with patch.object(engine_auth, "subscription_model_catalog") as catalog:
            out = engine_auth.finalize_child_env(
                {"ANTHROPIC_API_KEY": "sk-lab", "CLAUDE_CODE_OAUTH_TOKEN": "stale", "PATH": "/usr/bin"}
            )
        catalog.assert_not_called()
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", out)
        self.assertNotIn("ANTHROPIC_API_KEY", out)

    def test_finalize_child_env_subscription_ignores_leftover_proxy(self) -> None:
        """Even if a leftover proxy is registered, subscription must not use it."""
        from awb_common.engine.gateway_proxy import OPERATOR_DUMMY_TOKEN
        from awb_common.isolation import set_gateway_proxy

        class _SubProxy:
            purpose = "subscription"

            def child_env_overrides(self) -> dict[str, str]:
                return {
                    "ANTHROPIC_BASE_URL": "http://127.0.0.1:19998",
                    "ANTHROPIC_API_KEY": OPERATOR_DUMMY_TOKEN,
                    "ANTHROPIC_AUTH_TOKEN": OPERATOR_DUMMY_TOKEN,
                }

        set_gateway_proxy(_SubProxy())
        try:
            self.store.get_platform_setting.return_value = {
                "mode": engine_auth.MODE_SUBSCRIPTION
            }
            engine_auth.save_oauth(
                {
                    "accessToken": "at-live",
                    "refreshToken": "rt-must-not-appear",
                    "scopes": ["user:inference"],
                    "subscriptionType": "max",
                }
            )
            env = {
                "ANTHROPIC_BASE_URL": "http://gateway:3000",
                "ANTHROPIC_API_KEY": "sk-lab",
                "ANTHROPIC_MODEL": "claude-sonnet-4-5",
                "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-opus-5-5",
                "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-opus-5-5",
                "ANTHROPIC_DEFAULT_HAIKU_MODEL": "glm-5.3-flash",
                "PATH": "/usr/bin",
            }
            env.update(_SubProxy().child_env_overrides())
            catalog = [
                {"id": mid, "context_window": 1_000_000 if "5-5" in mid else 200_000}
                for mid in (
                    "claude-opus-5-5",
                    "claude-sonnet-4-6",
                    "claude-sonnet-5-5",
                    "claude-haiku-4-5",
                    "claude-haiku-5-5",
                )
            ]
            with patch.object(engine_auth, "subscription_model_catalog", return_value=catalog):
                out = engine_auth.finalize_child_env(dict(env), account="default")
            self.assertEqual(out.get("CLAUDE_CODE_OAUTH_TOKEN"), "at-live")
            self.assertNotIn("ANTHROPIC_API_KEY", out)
            self.assertNotIn("ANTHROPIC_AUTH_TOKEN", out)
            self.assertNotIn("ANTHROPIC_BASE_URL", out)
            self.assertNotIn(OPERATOR_DUMMY_TOKEN, json.dumps(out))
            self.assertNotIn("rt-must-not-appear", json.dumps(out))
            self.assertIn("user:inference", out.get("CLAUDE_CODE_OAUTH_SCOPES", ""))
            self.assertEqual(out.get("CLAUDE_CODE_SUBSCRIPTION_TYPE"), "max")
            self.assertTrue(out.get("ANTHROPIC_MODEL"))
            # 网关算出来的别名路由不带给订阅;三个别名按订阅目录钉到同家族最新版本,
            # 落在 availableModels 白名单内,子 agent 传 sonnet 才不会被回落成主线模型。
            aliases = {k: v for k, v in out.items() if k.startswith("ANTHROPIC_DEFAULT_")}
            self.assertEqual(
                aliases,
                {
                    "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-5-5[1m]",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-opus-5-5[1m]",
                    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-5-5[1m]",
                },
            )
        finally:
            set_gateway_proxy(None)

    def test_finalize_child_env_gateway_strips_oauth(self) -> None:
        self.store.get_platform_setting.return_value = {"mode": engine_auth.MODE_GATEWAY}
        env = {
            "ANTHROPIC_API_KEY": "sk",
            "CLAUDE_CODE_OAUTH_TOKEN": "stale",
            "PATH": "/usr/bin",
        }
        out = engine_auth.finalize_child_env(dict(env))
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", out)
        self.assertEqual(out.get("ANTHROPIC_API_KEY"), "sk")

    def test_missing_catalog_login_is_checked_once_until_refresh(self) -> None:
        engine_auth.invalidate_subscription_catalog_cache()
        with patch.object(engine_auth.subscription_pool, "first_usable", return_value="default") as lookup:
            with patch.object(engine_auth, "load_oauth", return_value=None):
                self.assertEqual(engine_auth.subscription_catalog_meta()["error"], "missing_oauth")
                self.assertEqual(engine_auth.subscription_catalog_meta()["source"], "static:missing_oauth")
                self.assertEqual(lookup.call_count, 1)
                engine_auth.subscription_catalog_meta(force_refresh=True)
                self.assertEqual(lookup.call_count, 2)

    def test_subscription_catalog(self) -> None:
        models = engine_auth.subscription_model_catalog()
        self.assertTrue(models)
        self.assertTrue(any(m["id"].startswith("claude-") for m in models))

    def test_normalize_dated_claude_id(self) -> None:
        self.assertEqual(
            engine_auth._normalize_claude_id("claude-opus-4-8-20260401"),
            "claude-opus-4-8",
        )
        self.assertEqual(
            engine_auth._normalize_claude_id("claude-fable-5[1m]"),
            "claude-fable-5",
        )

    def test_map_official_models_dedupes_dated(self) -> None:
        mapped = engine_auth._map_official_models(
            [
                {"id": "claude-opus-4-8-20260401", "display_name": "Claude Opus 4.8", "type": "model"},
                {"id": "claude-opus-4-8", "display_name": "Claude Opus 4.8", "type": "model"},
                {"id": "not-claude", "type": "model"},
            ]
        )
        ids = [m["id"] for m in mapped]
        self.assertEqual(ids, ["claude-opus-4-8"])
        self.assertEqual(mapped[0]["display_name"], "Claude Opus 4.8")

    def test_map_official_models_unreported_window_uses_known_table(self) -> None:
        """官方目录没上报窗口时:5.x 走 1M 已知表,4.5 系列仍是 200k,未知 id 兜底 200k。"""
        mapped = {
            m["id"]: m["context_window"]
            for m in engine_auth._map_official_models(
                [
                    {"id": "claude-sonnet-5-5", "type": "model"},
                    {"id": "claude-opus-5-5", "type": "model"},
                    {"id": "claude-haiku-4-5", "type": "model"},
                    {"id": "claude-unknown-9", "type": "model"},
                ]
            )
        }
        self.assertEqual(mapped["claude-sonnet-5-5"], 1_000_000)
        self.assertEqual(mapped["claude-opus-5-5"], 1_000_000)
        self.assertEqual(mapped["claude-haiku-4-5"], 200_000)
        self.assertEqual(mapped["claude-unknown-9"], 200_000)

    def test_official_catalog_used_when_probe_works(self) -> None:
        engine_auth.save_oauth({"accessToken": "at-live", "refreshToken": "rt"})
        engine_auth._catalog_cache = None  # type: ignore[attr-defined]
        engine_auth._catalog_cache_at = 0.0  # type: ignore[attr-defined]

        def fake_fetch(oauth: dict, *, timeout_sec: float = 8.0):
            self.assertEqual(oauth["accessToken"], "at-live")
            return (
                [
                    {
                        "id": "claude-opus-4-8",
                        "name": "Claude Opus 4.8",
                        "display_name": "Claude Opus 4.8",
                        "context_window": 1_000_000,
                        "mode": "chat",
                    }
                ],
                None,
            )

        orig = engine_auth._fetch_official_models
        engine_auth._fetch_official_models = fake_fetch  # type: ignore[assignment]
        try:
            models = engine_auth.subscription_model_catalog(force_refresh=True)
            meta = engine_auth.subscription_catalog_meta()
        finally:
            engine_auth._fetch_official_models = orig  # type: ignore[assignment]
        self.assertTrue(any(m["id"] == "claude-opus-4-8" for m in models))
        self.assertEqual(meta["source"], "anthropic")

    def test_official_catalog_carries_effort_source(self) -> None:
        """订阅目录条目要带 effort_source：官方报了能力就是 reported，否则 heuristic。

        这是「订阅模式的档位准不准」能否被看见的前提——没有这个标注，管理端分不出
        档位是官方给的还是猜的。
        """
        mapped = engine_auth._map_official_models(
            [
                {
                    "id": "claude-opus-4-8",
                    # 官方单数对象形状：各档带 supported 布尔。
                    "capabilities": {
                        "effort": {
                            "supported": True,
                            "low": {"supported": True},
                            "medium": {"supported": True},
                            "high": {"supported": True},
                            "max": {"supported": False},
                            "xhigh": None,
                        }
                    },
                },
                {"id": "claude-haiku-4-5"},  # 官方没报能力
            ]
        )
        by_id = {m["id"]: m for m in mapped}
        # 官方声明为真的档才进列表（max=false 被排除），且标注来源是目录上报。
        self.assertEqual(by_id["claude-opus-4-8"]["efforts"], ["low", "medium", "high"])
        self.assertEqual(by_id["claude-opus-4-8"]["effort_source"]["source"], "reported")
        # 官方没报能力 → 启发式兜底，同样标出来源。
        self.assertEqual(by_id["claude-haiku-4-5"]["effort_source"]["source"], "heuristic")

    def test_effort_probe_refused_in_subscription_mode(self) -> None:
        """订阅模式下探测必须被拒：探测打的是网关，探的不是订阅那个上游。"""
        from unittest.mock import patch

        from awb_common.admin.admin_service import AdminService

        svc = AdminService.__new__(AdminService)  # 只需要方法本身，不需要构造依赖
        with patch.object(
            engine_auth, "get_mode", return_value=engine_auth.MODE_SUBSCRIPTION
        ):
            with self.assertRaises(ValueError) as ctx:
                svc.effort_probe(None, engine="claude")
        self.assertIn("subscription mode", str(ctx.exception))

    def test_auto_load_from_host_credentials(self) -> None:
        host_dir = self.data_dir / "fake_home" / ".claude"
        host_dir.mkdir(parents=True)
        cred = host_dir / ".credentials.json"
        cred.write_text(
            json.dumps(
                {
                    "claudeAiOauth": {
                        "accessToken": "host-access",
                        "refreshToken": "host-refresh",
                        "scopes": ["user:inference"],
                    }
                }
            ),
            encoding="utf-8",
        )
        # Point HOME so host scan finds our fixture.
        os.environ["HOME"] = str(self.data_dir / "fake_home")
        engine_auth._oauth_cache = None  # type: ignore[attr-defined]
        # Remove platform secret so load falls through to host.
        try:
            engine_auth.secrets_path().unlink(missing_ok=True)  # type: ignore[call-arg]
        except TypeError:
            p = engine_auth.secrets_path()
            if p.is_file():
                p.unlink()
        oauth = engine_auth.load_oauth(refresh_if_needed=False)
        assert oauth is not None
        self.assertEqual(oauth["accessToken"], "host-access")
        # Host credential is authoritative and read live — no platform copy is
        # created (a second refresh token copy is the two-consumer conflict).
        self.assertFalse(engine_auth.secrets_path().is_file())

    def test_sync_from_host_login(self) -> None:
        host_dir = self.data_dir / "fake_home2" / ".claude"
        host_dir.mkdir(parents=True)
        (host_dir / ".credentials.json").write_text(
            json.dumps(
                {
                    "claudeAiOauth": {
                        "accessToken": "sync-at",
                        "refreshToken": "sync-rt",
                        "scopes": ["user:inference"],
                    }
                }
            ),
            encoding="utf-8",
        )
        os.environ["HOME"] = str(self.data_dir / "fake_home2")
        engine_auth._oauth_cache = None  # type: ignore[attr-defined]
        meta = engine_auth.sync_from_host_login(actor="admin")
        self.assertTrue(meta["configured"])
        self.assertEqual(meta.get("source"), "host_claude_login")
        self.assertTrue(meta.get("has_refresh"))

    def test_missing_host_login_explains_container_paths(self) -> None:
        os.environ["HOME"] = str(self.data_dir / "empty_home")
        oauth, path, err = engine_auth.read_host_claude_oauth()
        self.assertIsNone(oauth)
        self.assertIsNone(path)
        assert err is not None
        self.assertIn("容器内路径", err)
        self.assertIn("/root/.claude", err)

    def test_gateway_status_surfaces_unused_subscription(self) -> None:
        from awb_common.admin import platform_settings as platset

        os.environ["ANTHROPIC_BASE_URL"] = "http://gateway.example:3000"
        os.environ["ANTHROPIC_API_KEY"] = "sk-lab"
        self.store.get_platform_setting.return_value = {"mode": engine_auth.MODE_GATEWAY}
        platset.configure(store=self.store, settings=None)
        engine_auth.save_oauth(
            {
                "accessToken": "unused-access",
                "refreshToken": "unused-refresh",
                "subscriptionType": "max",
            }
        )
        status = engine_auth.status()
        self.assertEqual(status.mode, engine_auth.MODE_GATEWAY)
        self.assertTrue(status.ready)
        self.assertTrue(status.subscription.get("configured"))
        self.assertTrue(status.subscription.get("unused_in_gateway"))
        self.assertEqual(status.subscription.get("subscription_type"), "max")

    def test_spawn_load_does_not_block_on_expiring_token(self) -> None:
        soon = int(__import__("time").time() * 1000) + 60_000
        engine_auth.save_oauth(
            {
                "accessToken": "at-old",
                "refreshToken": "rt",
                "expiresAt": soon,
            }
        )
        kicked = {"n": 0}
        orig_kick = engine_auth._kick_background_refresh
        engine_auth._kick_background_refresh = lambda _account: kicked.__setitem__("n", kicked["n"] + 1)  # type: ignore[assignment]
        try:
            loaded = engine_auth.load_oauth(refresh_if_needed=True)
        finally:
            engine_auth._kick_background_refresh = orig_kick  # type: ignore[assignment]
        assert loaded is not None
        self.assertEqual(loaded["accessToken"], "at-old")
        self.assertEqual(kicked["n"], 1)

    def test_force_refresh_skips_when_store_already_moved_on(self) -> None:
        engine_auth.save_oauth({"accessToken": "at-new", "refreshToken": "rt"})
        calls = {"n": 0}

        def boom(_current):
            calls["n"] += 1
            return None, False

        orig = engine_auth._request_refresh
        engine_auth._request_refresh = boom  # type: ignore[assignment]
        try:
            out = engine_auth.refresh_access_token(stale_token="at-old", force=True)
        finally:
            engine_auth._request_refresh = orig  # type: ignore[assignment]
        assert out is not None
        self.assertEqual(out["accessToken"], "at-new")
        self.assertEqual(calls["n"], 0)

    def test_force_refresh_failure_returns_none(self) -> None:
        engine_auth.save_oauth({"accessToken": "at-old", "refreshToken": "rt"})

        orig = engine_auth._request_refresh
        engine_auth._request_refresh = lambda _current: (None, False)  # type: ignore[assignment]
        try:
            out = engine_auth.refresh_access_token(stale_token="at-old", force=True)
        finally:
            engine_auth._request_refresh = orig  # type: ignore[assignment]
        self.assertIsNone(out)

    def test_force_refresh_persists_new_access_token(self) -> None:
        engine_auth.save_oauth({"accessToken": "at-old", "refreshToken": "rt"})

        def fake_refresh(current):
            nxt = dict(current)
            nxt["accessToken"] = "at-fresh"
            nxt["refreshToken"] = "rt-rotated"
            return nxt, False

        orig = engine_auth._request_refresh
        engine_auth._request_refresh = fake_refresh  # type: ignore[assignment]
        try:
            token = engine_auth.get_fresh_access_token("at-old")
        finally:
            engine_auth._request_refresh = orig  # type: ignore[assignment]
        self.assertEqual(token, "at-fresh")
        loaded = engine_auth.load_oauth(refresh_if_needed=False)
        assert loaded is not None
        self.assertEqual(loaded["accessToken"], "at-fresh")
        self.assertEqual(loaded["refreshToken"], "rt-rotated")

    def test_invalid_grant_force_returns_none(self) -> None:
        engine_auth.save_oauth({"accessToken": "at-old", "refreshToken": "rt-dead"})
        orig = engine_auth._request_refresh
        engine_auth._request_refresh = lambda _current: (None, True)  # type: ignore[assignment]
        try:
            out = engine_auth.refresh_access_token(stale_token="at-old", force=True)
        finally:
            engine_auth._request_refresh = orig  # type: ignore[assignment]
        self.assertIsNone(out)


    def test_invalid_grant_stops_retrying_until_relogin(self) -> None:
        # 登录掉了（refresh token 被撤销）：继续打 token 端点没有意义，换了 refresh token（重新登录）才恢复。
        engine_auth.save_oauth({"accessToken": "at-old", "refreshToken": "rt-revoked"})
        calls = {"n": 0}

        def revoked(_current):
            calls["n"] += 1
            return None, True

        orig = engine_auth._request_refresh
        engine_auth._request_refresh = revoked  # type: ignore[assignment]
        try:
            self.assertIsNone(engine_auth.refresh_access_token(stale_token="at-old", force=True))
            self.assertIsNone(engine_auth.refresh_access_token(stale_token="at-old", force=True))
            self.assertEqual(calls["n"], 1)
            remaining = engine_auth._refresh_fail["rt-revoked"][1] - time.monotonic()  # type: ignore[attr-defined]
            self.assertGreater(remaining, engine_auth.REFRESH_FAIL_BACKOFF_MAX_SEC * 10)
            engine_auth.save_oauth({"accessToken": "at-new", "refreshToken": "rt-relogin", "expiresAt": 1})
            engine_auth.refresh_access_token(force=True)
        finally:
            engine_auth._request_refresh = orig  # type: ignore[assignment]
        self.assertEqual(calls["n"], 2)

    def test_refresh_failure_backoff_skips_repeat_attempts(self) -> None:
        engine_auth.save_oauth({"accessToken": "at-old", "refreshToken": "rt-blocked"})
        calls = {"n": 0}

        def rejected(_current):
            calls["n"] += 1
            return None, False

        orig = engine_auth._request_refresh
        engine_auth._request_refresh = rejected  # type: ignore[assignment]
        try:
            self.assertIsNone(
                engine_auth.refresh_access_token(stale_token="at-old", force=True)
            )
            # 冷却期内第二次 401 回调不再打 token 端点
            self.assertIsNone(
                engine_auth.refresh_access_token(stale_token="at-old", force=True)
            )
        finally:
            engine_auth._request_refresh = orig  # type: ignore[assignment]
        self.assertEqual(calls["n"], 1)

    def test_refresh_backoff_stays_capped_after_thousands_of_failures(self) -> None:
        # 生产 Node 02 失败到第 1024 次左右时 2**n 转 float 溢出，冷却失效后每几秒砸一次 token 端点。
        engine_auth._refresh_fail["rt-dead"] = (5000, 0.0)  # type: ignore[attr-defined]
        engine_auth._note_refresh_result("rt-dead", ok=False)
        self.assertTrue(engine_auth._refresh_backoff_active("rt-dead"))
        remaining = engine_auth._refresh_fail["rt-dead"][1] - time.monotonic()  # type: ignore[attr-defined]
        self.assertLessEqual(remaining, engine_auth.REFRESH_FAIL_BACKOFF_MAX_SEC)
        self.assertGreater(remaining, engine_auth.REFRESH_FAIL_BACKOFF_MAX_SEC - 5)

    def test_refresh_backoff_resets_when_token_rotates(self) -> None:
        engine_auth.save_oauth({"accessToken": "at-1", "refreshToken": "rt-dead"})
        calls = {"n": 0}

        def rejected(_current):
            calls["n"] += 1
            return None, False

        orig = engine_auth._request_refresh
        engine_auth._request_refresh = rejected  # type: ignore[assignment]
        try:
            self.assertIsNone(
                engine_auth.refresh_access_token(stale_token="at-1", force=True)
            )
            # 宿主/别的实例换代:新 refresh token 不在冷却名单,立即恢复尝试
            engine_auth.save_oauth({"accessToken": "at-2", "refreshToken": "rt-live"})
            self.assertIsNone(
                engine_auth.refresh_access_token(stale_token="at-2", force=True)
            )
        finally:
            engine_auth._request_refresh = orig  # type: ignore[assignment]
        self.assertEqual(calls["n"], 2)

    def _enable_cli_refresh(self) -> None:
        os.environ[engine_auth.REFRESH_VIA_CLI_ENV] = "1"

    def test_refresh_via_cli_rejects_unchanged_access_token(self) -> None:
        """判据必须是 access token 换代,不能是 expiresAt 变大。

        _normalize_oauth 会把过小的 expiresAt 当相对秒数,每次读都重算成 now + N,
        自己就会往前走。以前用 expiresAt 做判据时,CLI 什么都没干也会被判成刷新
        成功,直接把过期 token 当新的返回。
        """
        self._enable_cli_refresh()
        # 宿主 blob 是权威时每次现读(生产形态),expiresAt=1 落进 expires_in 分支
        # → 每次读都重算成 now + N,自己就会往前走。
        self._write_host_cred(
            "cli_probe_home",
            {"accessToken": "at-same", "refreshToken": "rt-1", "expiresAt": 1},
        )
        first = engine_auth._load_oauth_raw()  # type: ignore[attr-defined]
        time.sleep(0.01)
        second = engine_auth._load_oauth_raw()  # type: ignore[attr-defined]
        assert first is not None and second is not None
        self.assertGreater(second["expiresAt"], first["expiresAt"])  # 前提成立

        with patch("awb_common.engine.engine_auth._claude_binary", return_value="/usr/bin/claude"):
            # CLI 跑完但没换 token
            with patch("subprocess.run", return_value=MagicMock(returncode=0)):
                out = engine_auth._refresh_via_cli(second, "default")  # type: ignore[attr-defined]
        self.assertIsNone(out)

    def test_refresh_via_cli_used_when_it_advances_expiry(self) -> None:
        """CLI 把新凭证写回共享文件 → 直接采信,不再自己发 HTTP。"""
        self._enable_cli_refresh()
        now_ms = int(time.time() * 1000)
        engine_auth.save_oauth(
            {"accessToken": "at-old", "refreshToken": "rt-1", "expiresAt": now_ms + 1000}
        )
        http_calls = {"n": 0}

        def http_refresh(_current):
            http_calls["n"] += 1
            return None, False

        def fake_run(_cmd, **_kw):
            # CLI 自己写回凭证文件,正如生产里独立运行的 claude 所做的那样。
            engine_auth.save_oauth(
                {
                    "accessToken": "at-new",
                    "refreshToken": "rt-2",
                    "expiresAt": now_ms + 8 * 3600 * 1000,
                }
            )
            return MagicMock(returncode=0, stdout="ok", stderr="")

        orig = engine_auth._request_refresh
        engine_auth._request_refresh = http_refresh  # type: ignore[assignment]
        try:
            with patch("awb_common.engine.engine_auth._claude_binary", return_value="/usr/bin/claude"):
                with patch("subprocess.run", side_effect=fake_run):
                    out = engine_auth.refresh_access_token(stale_token="at-old", force=True)
        finally:
            engine_auth._request_refresh = orig  # type: ignore[assignment]
        self.assertIsNotNone(out)
        assert out is not None
        self.assertEqual(out["accessToken"], "at-new")
        self.assertEqual(http_calls["n"], 0)

    def test_refresh_via_cli_schedules_next_renewal(self) -> None:
        """CLI 写回凭证不经 save_oauth,下一轮预续期必须按新 token 排上。"""
        self._enable_cli_refresh()
        now_ms = int(time.time() * 1000)
        engine_auth.save_oauth(
            {"accessToken": "at-old", "refreshToken": "rt-1", "expiresAt": now_ms + 1000}
        )
        fresh = {
            "accessToken": "at-new",
            "refreshToken": "rt-2",
            "expiresAt": now_ms + 8 * 3600 * 1000,
        }
        scheduled: list[dict] = []
        with patch.object(engine_auth, "_refresh_via_cli", return_value=fresh):
            with patch.object(
                engine_auth, "_schedule_proactive_renewal", side_effect=lambda oauth, _account: scheduled.append(oauth)
            ):
                out = engine_auth.refresh_access_token(stale_token="at-old", force=True)
        self.assertEqual(out, fresh)
        self.assertEqual([o["accessToken"] for o in scheduled], ["at-new"])

    def test_refresh_falls_back_to_http_when_cli_does_not_refresh(self) -> None:
        """CLI 没能推进 expiresAt(缺失 / 超时 / 无效)→ 退回直发 HTTP。"""
        self._enable_cli_refresh()
        now_ms = int(time.time() * 1000)
        engine_auth.save_oauth(
            {"accessToken": "at-old", "refreshToken": "rt-1", "expiresAt": now_ms + 1000}
        )
        http_calls = {"n": 0}

        def http_refresh(_current):
            http_calls["n"] += 1
            return {
                "accessToken": "at-http",
                "refreshToken": "rt-http",
                "expiresAt": now_ms + 8 * 3600 * 1000,
            }, False

        orig = engine_auth._request_refresh
        engine_auth._request_refresh = http_refresh  # type: ignore[assignment]
        try:
            with patch("awb_common.engine.engine_auth._claude_binary", return_value="/usr/bin/claude"):
                # CLI 跑了但什么都没改 → expiresAt 未推进
                with patch("subprocess.run", return_value=MagicMock(returncode=1)):
                    out = engine_auth.refresh_access_token(stale_token="at-old", force=True)
        finally:
            engine_auth._request_refresh = orig  # type: ignore[assignment]
        self.assertIsNotNone(out)
        assert out is not None
        self.assertEqual(out["accessToken"], "at-http")
        self.assertEqual(http_calls["n"], 1)

    def test_refresh_via_cli_strips_host_managed_env(self) -> None:
        """带 PROVIDER_MANAGED_BY_HOST 的 CLI 不读凭证库,也就不会续期。"""
        self._enable_cli_refresh()
        captured: dict[str, Any] = {}
        os.environ["CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"] = "1"
        os.environ["CLAUDE_CODE_OAUTH_TOKEN"] = "at-injected"
        try:
            def fake_run(_cmd, **kw):
                captured["env"] = kw.get("env") or {}
                return MagicMock(returncode=0)

            with patch("awb_common.engine.engine_auth._claude_binary", return_value="/usr/bin/claude"):
                with patch("subprocess.run", side_effect=fake_run):
                    engine_auth._refresh_via_cli(  # type: ignore[attr-defined]
                        {"accessToken": "at", "refreshToken": "rt", "expiresAt": 1}, "default"
                    )
        finally:
            os.environ.pop("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", None)
            os.environ.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
        env = captured["env"]
        self.assertNotIn("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", env)
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", env)

    def test_refresh_via_cli_disabled_by_env(self) -> None:
        os.environ[engine_auth.REFRESH_VIA_CLI_ENV] = "0"
        self.assertFalse(engine_auth._refresh_via_cli_enabled())  # type: ignore[attr-defined]
        os.environ[engine_auth.REFRESH_VIA_CLI_ENV] = "1"
        self.assertTrue(engine_auth._refresh_via_cli_enabled())  # type: ignore[attr-defined]

    def test_request_refresh_sends_claude_code_ua(self) -> None:
        captured: dict[str, str | None] = {}

        def fake_urlopen(req, timeout=0):
            captured["ua"] = req.get_header("User-agent")
            raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", None, BytesIO(b""))

        with patch("awb_common.engine.engine_auth.urllib.request.urlopen", side_effect=fake_urlopen):
            out, invalid_grant = engine_auth._request_refresh(  # type: ignore[attr-defined]
                {"accessToken": "at", "refreshToken": "rt", "scopes": []}
            )
        self.assertIsNone(out)
        self.assertFalse(invalid_grant)
        self.assertTrue(str(captured["ua"]).startswith("claude-code/"))

    # ── 原版共享宿主凭证:锁互斥 + blob 保留字段 + 刷新写回宿主 ──────────────────

    def _write_host_cred(self, name: str, oauth: dict, extra: dict | None = None) -> Path:
        host_dir = self.data_dir / name / ".claude"
        host_dir.mkdir(parents=True)
        blob = dict(extra or {})
        blob["claudeAiOauth"] = oauth
        cred = host_dir / ".credentials.json"
        cred.write_text(json.dumps(blob), encoding="utf-8")
        os.environ["HOME"] = str(self.data_dir / name)
        engine_auth._oauth_cache = None  # type: ignore[attr-defined]
        return cred

    def test_oauth_lock_mutual_exclusion(self) -> None:
        self._write_host_cred("lock_home", {"accessToken": "at", "refreshToken": "rt"})
        lock1 = engine_auth._acquire_oauth_lock("default")
        self.assertIsNotNone(lock1)
        assert lock1 is not None
        # 锁被健康持有者占着,第二次拿不到(不重试,立即失败)。
        saved_retry = engine_auth.LOCK_RETRY_MAX
        engine_auth.LOCK_RETRY_MAX = 0
        try:
            lock2 = engine_auth._acquire_oauth_lock("default")
        finally:
            engine_auth.LOCK_RETRY_MAX = saved_retry
        self.assertIsNone(lock2)
        lock1.release()
        lock3 = engine_auth._acquire_oauth_lock("default")
        self.assertIsNotNone(lock3)
        assert lock3 is not None
        lock3.release()

    def test_save_oauth_to_host_keeps_other_blob_fields(self) -> None:
        cred = self._write_host_cred(
            "blob_home",
            {"accessToken": "at-old", "refreshToken": "rt"},
            {"mcpOAuth": {"example.com": {"token": "mcp-secret"}}},
        )
        engine_auth.save_oauth(
            {"accessToken": "at-new", "refreshToken": "rt-rotated", "scopes": ["user:inference"]},
            actor="admin",
        )
        blob = json.loads(cred.read_text(encoding="utf-8"))
        self.assertEqual(blob["claudeAiOauth"]["accessToken"], "at-new")
        self.assertEqual(blob["mcpOAuth"]["example.com"]["token"], "mcp-secret")
        self.assertEqual(blob.get("updated_by"), "admin")

    def test_force_refresh_persists_into_host_blob(self) -> None:
        self._write_host_cred(
            "refresh_home",
            {"accessToken": "at-stale", "refreshToken": "rt", "expiresAt": 1},
        )

        def fake_refresh(current):
            nxt = dict(current)
            nxt["accessToken"] = "at-fresh"
            nxt["refreshToken"] = "rt-rotated"
            nxt["expiresAt"] = int(__import__("time").time() * 1000) + 3600_000
            return nxt, False

        orig = engine_auth._request_refresh
        engine_auth._request_refresh = fake_refresh  # type: ignore[assignment]
        try:
            token = engine_auth.get_fresh_access_token("at-stale")
        finally:
            engine_auth._request_refresh = orig  # type: ignore[assignment]
        self.assertEqual(token, "at-fresh")
        # 刷新结果写回宿主文件,不是平台副本。
        meta = engine_auth.status().subscription
        self.assertEqual(meta.get("source"), "host_claude_login")
        host_oauth, _path, _err = engine_auth.read_host_claude_oauth()
        assert host_oauth is not None
        self.assertEqual(host_oauth["accessToken"], "at-fresh")
        self.assertEqual(host_oauth["refreshToken"], "rt-rotated")

    def test_auto_load_prefers_host_blob_over_stale_platform_copy(self) -> None:
        # 平台副本上是旧 token,宿主文件上是新 token → 宿主优先。
        engine_auth.save_oauth({"accessToken": "platform-old", "refreshToken": "platform-rt"})
        self._write_host_cred(
            "prefer_home",
            {"accessToken": "host-fresh", "refreshToken": "host-rt"},
        )
        oauth = engine_auth.load_oauth(refresh_if_needed=False)
        assert oauth is not None
        self.assertEqual(oauth["accessToken"], "host-fresh")

    def test_host_store_probe_reports_writable(self) -> None:
        cred = self._write_host_cred("probe_home", {"accessToken": "at", "refreshToken": "rt"})
        probe = engine_auth._probe_authority_store()  # type: ignore[attr-defined]
        self.assertTrue(probe["mounted"])
        self.assertTrue(probe["readable"])
        self.assertTrue(probe["writable"])
        self.assertEqual(probe["path"], str(cred))
        self.assertIsNone(probe["reason"])

    def test_force_refresh_persist_failure_returns_none(self) -> None:
        self._write_host_cred(
            "ro_home",
            {"accessToken": "at-old", "refreshToken": "rt", "expiresAt": 1},
        )

        def fake_refresh(current):
            nxt = dict(current)
            nxt["accessToken"] = "at-fresh"
            nxt["refreshToken"] = "rt-rotated"
            return nxt, False

        def boom(*_args, **_kwargs):
            raise OSError("宿主 Claude 登录目录不可写。")

        orig_request = engine_auth._request_refresh
        orig_save = engine_auth.save_oauth
        engine_auth._request_refresh = fake_refresh  # type: ignore[assignment]
        engine_auth.save_oauth = boom  # type: ignore[assignment]
        try:
            out = engine_auth.refresh_access_token(stale_token="at-old", force=True)
        finally:
            engine_auth._request_refresh = orig_request  # type: ignore[assignment]
            engine_auth.save_oauth = orig_save  # type: ignore[assignment]
        self.assertIsNone(out)
        host_oauth, _path, _err = engine_auth.read_host_claude_oauth()
        assert host_oauth is not None
        self.assertEqual(host_oauth["accessToken"], "at-old")

    def test_readonly_host_store_marks_subscription_not_ready(self) -> None:
        self._write_host_cred("status_home", {"accessToken": "at", "refreshToken": "rt"})
        self.store.get_platform_setting.return_value = {
            "mode": engine_auth.MODE_SUBSCRIPTION
        }
        orig = engine_auth._probe_authority_store

        def fake_probe():
            return {
                "mounted": True,
                "path": "/root/.claude/.credentials.json",
                "readable": True,
                "writable": False,
                "reason": "宿主 Claude 登录目录不可写。",
            }

        engine_auth._probe_authority_store = fake_probe  # type: ignore[assignment]
        try:
            status = engine_auth.status()
        finally:
            engine_auth._probe_authority_store = orig  # type: ignore[assignment]
        self.assertFalse(status.ready)
        self.assertEqual(status.status, "host_store_readonly")
        self.assertIn("不可写", str(status.error))

    def test_parse_oauth_usage_with_only_extra_usage(self) -> None:
        snapshot = engine_auth.parse_oauth_usage_response(
            {"extra_usage": {"is_enabled": True, "used_credits": 0, "monthly_limit": None}},
            now_ms=1,
        )
        assert snapshot is not None
        assert snapshot["fiveHour"] is None
        assert snapshot["sevenDay"] is None
        assert snapshot["extraUsage"]["usedCredits"] == 0
        assert snapshot["extraUsage"]["monthlyLimit"] is None
        assert engine_auth.parse_oauth_usage_response(
            {"extra_usage": {"is_enabled": True}}, now_ms=1
        ) is None
        assert engine_auth.parse_oauth_usage_response(
            {"extra_usage": {"is_enabled": True, "used_credits": False, "utilization": []}},
            now_ms=1,
        ) is None

    def test_parse_oauth_usage_limits_schema(self) -> None:
        snapshot = engine_auth.parse_oauth_usage_response(
            {
                "five_hour": {
                    "utilization": 55.0,
                    "resets_at": "2026-07-02T13:00:00.539734+00:00",
                },
                "seven_day": {
                    "utilization": 11.0,
                    "resets_at": "2026-07-09T08:00:00.539755+00:00",
                },
                "extra_usage": {"is_enabled": False},
                "limits": [
                    {
                        "kind": "session",
                        "percent": 55,
                        "severity": "normal",
                        "resets_at": "2026-07-02T13:00:00.539734+00:00",
                    },
                    {
                        "kind": "weekly_all",
                        "percent": 11,
                        "severity": "normal",
                        "resets_at": "2026-07-09T08:00:00.539755+00:00",
                    },
                    {
                        "kind": "weekly_scoped",
                        "percent": 22,
                        "severity": "normal",
                        "resets_at": "2026-07-09T08:00:00.540080+00:00",
                        "scope": {"model": {"id": None, "display_name": "Fable"}},
                    },
                ],
            },
            now_ms=1_800_000_000_000,
        )
        assert snapshot is not None
        self.assertEqual(snapshot["fiveHour"]["utilization"], 55)
        self.assertEqual(snapshot["sevenDay"]["utilization"], 11)
        self.assertEqual(snapshot["scoped"][0]["modelDisplayName"], "Fable")
        self.assertIsNone(snapshot["extraUsage"])
        self.assertNotIn("accessToken", snapshot)

    def test_subscription_usage_gateway_unavailable(self) -> None:
        out = engine_auth.subscription_usage_snapshot()
        self.assertFalse(out["available"])
        self.assertEqual(out["reason"], "gateway")
        self.assertTrue(out["shared"])

    def test_subscription_usage_fetches_without_leaking_token(self) -> None:
        self.store.get_platform_setting.return_value = {
            "mode": engine_auth.MODE_SUBSCRIPTION
        }
        engine_auth.save_oauth(
            {
                "accessToken": "secret-access-token-xyz",
                "refreshToken": "secret-refresh",
                "subscriptionType": "max",
                "scopes": ["user:inference"],
            }
        )
        body = json.dumps(
            {
                "limits": [
                    {
                        "kind": "session",
                        "percent": 40,
                        "severity": "normal",
                        "resets_at": 1_800_000_100,
                    }
                ]
            }
        ).encode("utf-8")

        class _Resp:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return body

        captured: dict[str, str] = {}

        def fake_urlopen(req, timeout=0):
            captured["url"] = req.full_url
            captured["authorization"] = req.get_header("Authorization") or ""
            captured["anthropic-beta"] = req.get_header("Anthropic-beta") or ""
            captured["user-agent"] = req.get_header("User-agent") or ""
            return _Resp()

        with patch("awb_common.engine.engine_auth.urllib.request.urlopen", side_effect=fake_urlopen):
            out = engine_auth.subscription_usage_snapshot()
        self.assertTrue(out["available"])
        self.assertEqual(out["fiveHour"]["utilization"], 40)
        self.assertEqual(out["subscriptionType"], "max")
        self.assertTrue(out["shared"])
        dumped = json.dumps(out)
        self.assertNotIn("secret-access-token-xyz", dumped)
        self.assertNotIn("secret-refresh", dumped)
        self.assertEqual(captured["url"], engine_auth.CLAUDE_OAUTH_USAGE_URL)
        self.assertTrue(captured["authorization"].startswith("Bearer "))
        self.assertEqual(captured["anthropic-beta"], engine_auth.ANTHROPIC_OAUTH_BETA)
        self.assertTrue(captured["user-agent"].startswith("claude-code/"))

    def test_subscription_usage_keeps_plan_metadata_with_its_assigned_account(self) -> None:
        self.store.get_platform_setting.return_value = {"mode": engine_auth.MODE_SUBSCRIPTION}
        accounts = {
            "one": {"accessToken": "access-one", "subscriptionType": "pro"},
            "two": {"accessToken": "access-two", "subscriptionType": "max", "rateLimitTier": "default_claude_max_20x"},
        }

        def run_status(args, *, env, **kwargs):
            account = Path(env["CLAUDE_CONFIG_DIR"]).name
            self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", env)
            if args[-1] == "--text":
                # A profile change between JSON and text must not supply another login's name.
                return MagicMock(stdout="Login method: Claude Ultra account\nEmail: other@example.test\nOrganization: Test")
            return MagicMock(stdout=json.dumps({
                "loggedIn": True,
                "authMethod": "claude.ai",
                "email": f"{account}@example.test",
                "orgName": "Test",
                **({"planDisplayName": "Ultra"} if account == "one" else {}),
            }))

        with (
            patch.object(engine_auth, "_load_oauth_raw", side_effect=lambda account: accounts[account]),
            patch.object(engine_auth, "_account_blob_path", side_effect=lambda account: self.data_dir / account / ".credentials.json"),
            patch.object(engine_auth, "_claude_binary", return_value="/test/claude"),
            patch.object(engine_auth, "_fetch_oauth_usage", side_effect=lambda _: ({"sevenDay": {"utilization": 15}}, None)),
            patch.object(engine_auth.subprocess, "run", side_effect=run_status) as status_cli,
        ):
            first = engine_auth.subscription_usage_snapshot(account="one")
            self.assertEqual(first["subscriptionType"], "pro")
            self.assertEqual(first["planDisplayName"], "Ultra")
            self.assertEqual(first, engine_auth.subscription_usage_snapshot(account="one"))
            status_cli.assert_called_once()

            second = engine_auth.subscription_usage_snapshot(account="two")
            self.assertIsNone(second["planDisplayName"])
            self.assertEqual(second["planTier"], "max_20x")

            accounts["one"] = accounts["two"]
            status_cli.side_effect = OSError("CLI unavailable")
            replaced = engine_auth.subscription_usage_snapshot(account="one")
            self.assertIsNone(replaced["planDisplayName"])
            self.assertEqual(replaced["planTier"], "max_20x")

    def test_claude_text_plan_requires_matching_login_identity(self) -> None:
        status = {"email": "one@example.test", "orgName": "Example", "orgId": "org-1"}
        output = "Login method: Claude Ultra account\nEmail: one@example.test\nOrganization: Example · org-1"
        self.assertEqual(engine_auth._claude_plan_from_text(status, output), "Ultra")
        self.assertIsNone(engine_auth._claude_plan_from_text(status, output.replace("org-1", "org-2")))

    def test_subscription_usage_401_stops_retrying_until_token_changes(self) -> None:
        self.store.get_platform_setting.return_value = {"mode": engine_auth.MODE_SUBSCRIPTION}
        engine_auth.save_oauth({"accessToken": "at-dead", "refreshToken": "rt-1", "scopes": ["user:inference"]})
        calls = {"n": 0}

        def unauthorized(*_a, **_k):
            calls["n"] += 1
            raise urllib.error.HTTPError(
                engine_auth.CLAUDE_OAUTH_USAGE_URL, 401, "no", hdrs={}, fp=BytesIO(b"")
            )

        with patch("awb_common.engine.engine_auth.urllib.request.urlopen", side_effect=unauthorized):
            first = engine_auth.subscription_usage_snapshot(force=True)
            second = engine_auth.subscription_usage_snapshot(force=True)
            self.assertEqual(first["reason"], "unauthorized")
            self.assertEqual(second["reason"], "unauthorized")
            self.assertEqual(calls["n"], 1)
            engine_auth.save_oauth({"accessToken": "at-new", "refreshToken": "rt-2", "scopes": ["user:inference"]})
            engine_auth.subscription_usage_snapshot(force=True)
        self.assertEqual(calls["n"], 2)

    def test_subscription_catalog_401_stops_retrying_until_token_changes(self) -> None:
        engine_auth.save_oauth({"accessToken": "at-dead", "refreshToken": "rt-1"})
        calls = {"n": 0}

        def fake_fetch(_oauth, **_k):
            calls["n"] += 1
            return [], "anthropic HTTP 401"

        with patch.object(engine_auth, "_fetch_official_models", side_effect=fake_fetch):
            engine_auth.subscription_model_catalog(force_refresh=True)
            engine_auth.subscription_model_catalog(force_refresh=True)
            self.assertEqual(calls["n"], 1)
            self.assertEqual(engine_auth.subscription_catalog_meta()["error"], "anthropic HTTP 401")
            engine_auth.save_oauth({"accessToken": "at-new", "refreshToken": "rt-2"})
            engine_auth.subscription_model_catalog(force_refresh=True)
        self.assertEqual(calls["n"], 2)

    def test_subscription_usage_rate_limit_keeps_cache(self) -> None:
        self.store.get_platform_setting.return_value = {
            "mode": engine_auth.MODE_SUBSCRIPTION
        }
        engine_auth.save_oauth(
            {"accessToken": "at-1", "refreshToken": "rt-1", "scopes": ["user:inference"]}
        )
        cached = {
            "fiveHour": {"utilization": 12, "resetsAt": 99, "severity": "normal"},
            "sevenDay": None,
            "scoped": [],
            "extraUsage": None,
            "source": "oauth-endpoint",
            "updatedAt": 1,
        }
        engine_auth._usage["default"] = engine_auth._UsageState(  # type: ignore[attr-defined]
            cache=cached, at=0.0, fingerprint=engine_auth._fingerprint("at-1")
        )

        calls = {"n": 0}

        def boom(*_a, **_k):
            calls["n"] += 1
            raise urllib.error.HTTPError(
                engine_auth.CLAUDE_OAUTH_USAGE_URL,
                429,
                "rate",
                hdrs={},
                fp=BytesIO(b""),
            )

        with patch("awb_common.engine.engine_auth.urllib.request.urlopen", side_effect=boom):
            out = engine_auth.subscription_usage_snapshot(force=True)
            second = engine_auth.subscription_usage_snapshot(force=True)
        self.assertTrue(out["available"])
        self.assertEqual(out["fiveHour"]["utilization"], 12)
        self.assertEqual(second["fiveHour"]["utilization"], 12)
        self.assertEqual(calls["n"], 1)


class CodexSharedModeContractTests(unittest.TestCase):
    """认证模式按引擎各存一份。

    Codex 与 Claude 各自一个模式：可以让 Claude 走订阅、Codex 走网关。取值常量
    仍共用一份（``codex_auth.MODE_SUBSCRIPTION`` 就是 ``engine_auth`` 那个），
    存储 key 也由 ``engine_auth.mode_key(engine)`` 统一给，不在 codex_auth 里
    另立一套。这几条是回归守卫：谁把 codex 又改回读 Claude 那个 key，这里会红。
    """

    def setUp(self) -> None:
        # Save/restore _store and _data_dir (not just _oauth_cache): a mock
        # left behind here would leak "subscription mode" into every other
        # test file that reads engine_auth.get_mode() without configuring
        # its own store first — mirrors test_isolation.py's
        # test_build_child_env_subscription_skips_proxy, the existing
        # blessed pattern for this exact hazard.
        self._prev_store = engine_auth._store  # type: ignore[attr-defined]
        self._prev_data_dir = engine_auth._data_dir  # type: ignore[attr-defined]
        self._tmpdir = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmpdir.name)
        self.store = _MemStore()
        engine_auth.configure(store=self.store, data_dir=self.data_dir)
        engine_auth._oauth_cache = None  # type: ignore[attr-defined]

    def tearDown(self) -> None:
        engine_auth._cancel_proactive_renewal()  # type: ignore[attr-defined]
        engine_auth._oauth_cache = None  # type: ignore[attr-defined]
        engine_auth._store = self._prev_store  # type: ignore[attr-defined]
        engine_auth._data_dir = self._prev_data_dir  # type: ignore[attr-defined]
        self._tmpdir.cleanup()

    def test_codex_auth_reuses_the_exact_same_mode_constant(self) -> None:
        from awb_common.engine import codex_auth

        self.assertIs(codex_auth.MODE_SUBSCRIPTION, engine_auth.MODE_SUBSCRIPTION)
        # The stored value stays "claude_subscription" by design (方案 §3.5:
        # "不要为了好看去改这个字符串,它是已落库的平台设置") — 只是现在它存在
        # Codex 自己的 key 下。
        self.assertEqual(engine_auth.MODE_SUBSCRIPTION, "claude_subscription")

    def test_codex_mode_key_is_its_own(self) -> None:
        """Codex 的模式存在自己的 key 下，不读 Claude 那个。"""
        self.assertNotEqual(
            engine_auth.mode_key("codex"), engine_auth.mode_key("claude")
        )
        self.assertEqual(engine_auth.mode_key("claude"), engine_auth.SETTING_MODE_KEY)
        self.assertEqual(
            engine_auth.mode_key("codex"), engine_auth.SETTING_CODEX_MODE_KEY
        )

    def test_codex_auth_status_follows_engine_auth_set_mode(self) -> None:
        from awb_common.engine import codex_auth

        with patch.object(codex_auth, "STATE_DIR", self.data_dir / "codex-auth"):
            self.assertEqual(engine_auth.get_mode("codex"), engine_auth.MODE_GATEWAY)
            self.assertEqual(codex_auth.status()["mode"], engine_auth.MODE_GATEWAY)

            engine_auth.set_mode(engine_auth.MODE_SUBSCRIPTION, engine="codex", actor="admin")
            self.assertEqual(codex_auth.status()["mode"], engine_auth.MODE_SUBSCRIPTION)
            # No platform ChatGPT credential configured yet — must report not
            # ready, not silently claim readiness.
            self.assertFalse(codex_auth.status()["ready"])

    def test_claude_mode_is_not_affected_by_codex_mode(self) -> None:
        """两个引擎的模式互不影响 —— 这是「Claude 订阅 + Codex 网关」的基础。"""
        engine_auth.set_mode(engine_auth.MODE_SUBSCRIPTION, engine="codex", actor="admin")
        self.assertEqual(engine_auth.get_mode("codex"), engine_auth.MODE_SUBSCRIPTION)
        self.assertEqual(engine_auth.get_mode("claude"), engine_auth.MODE_GATEWAY)
        modes = engine_auth.get_modes()
        self.assertEqual(
            modes,
            {"claude": engine_auth.MODE_GATEWAY, "codex": engine_auth.MODE_SUBSCRIPTION},
        )


class EngineAuthSetStopsBothEngines(unittest.TestCase):
    """切一个引擎的认证模式只停**这个引擎**的 daemon。

    改 Claude 的模式不该碰 Codex 的 daemon（反之亦然）——「Claude 走订阅、Codex
    走网关」要求两边互相不干预。daemon 必须停是因为它的凭证载体 / config.toml
    ro-bind / 出口 proxy 地址都是 spawn 时下发的，不停就不会重下发。
    """

    def setUp(self) -> None:
        # 这些用例会 ea.configure() 换掉全局 store；不还回去的话，后面的测试文件
        # （codex_host 等）会读到这份残留，表现成与本次改动无关的随机失败。
        self._prev_store = engine_auth._store  # type: ignore[attr-defined]
        self._prev_data_dir = engine_auth._data_dir  # type: ignore[attr-defined]

    def tearDown(self) -> None:
        engine_auth._store = self._prev_store  # type: ignore[attr-defined]
        engine_auth._data_dir = self._prev_data_dir  # type: ignore[attr-defined]

    def test_switching_claude_stops_only_ccmgr(self) -> None:
        from awb_common.admin.admin_service import AdminService
        from awb_common.engine import ENGINE_CLAUDE, engine_auth as ea

        store = _MemStore()
        ea.configure(store=store, data_dir=Path(tempfile.mkdtemp()))

        ccmgr = MagicMock()
        ccmgr.stop_all.return_value = 2
        codex = MagicMock()
        codex.stop_all.return_value = 3
        settings = MagicMock()
        settings.isolation_gateway_proxy = False

        admin = AdminService(store, settings=settings, ccmgr=ccmgr, codex=codex)
        out = admin.engine_auth_set(ea.MODE_SUBSCRIPTION, engine=ENGINE_CLAUDE)

        ccmgr.stop_all.assert_called_once()
        codex.stop_all.assert_not_called()
        self.assertEqual(out["daemons_stopped"], 2)
        self.assertEqual(out["codex_daemons_stopped"], 0)
        # 只有 Claude 那一份被改了
        self.assertEqual(ea.get_mode(ENGINE_CLAUDE), ea.MODE_SUBSCRIPTION)

    def test_switching_codex_stops_only_codex_daemons(self) -> None:
        from awb_common.admin.admin_service import AdminService
        from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, engine_auth as ea

        store = _MemStore()
        ea.configure(store=store, data_dir=Path(tempfile.mkdtemp()))

        ccmgr = MagicMock()
        ccmgr.stop_all.return_value = 2
        codex = MagicMock()
        codex.stop_all.return_value = 3
        settings = MagicMock()
        settings.isolation_gateway_proxy = False

        admin = AdminService(store, settings=settings, ccmgr=ccmgr, codex=codex)
        out = admin.engine_auth_set(ea.MODE_SUBSCRIPTION, engine=ENGINE_CODEX)

        codex.stop_all.assert_called_once()
        ccmgr.stop_all.assert_not_called()
        self.assertEqual(out["codex_daemons_stopped"], 3)
        self.assertEqual(out["daemons_stopped"], 0)
        # Claude 那份不动 —— 两个引擎的模式互不影响
        self.assertEqual(ea.get_mode(ENGINE_CLAUDE), ea.MODE_GATEWAY)
        self.assertEqual(ea.get_mode(ENGINE_CODEX), ea.MODE_SUBSCRIPTION)

    def test_no_mode_change_stops_nothing(self) -> None:
        from awb_common.admin.admin_service import AdminService
        from awb_common.engine import ENGINE_CLAUDE, engine_auth as ea

        store = _MemStore()
        store.set_platform_setting(engine_auth.SETTING_MODE_KEY, {"mode": ea.MODE_GATEWAY})
        ea.configure(store=store, data_dir=Path(tempfile.mkdtemp()))

        ccmgr = MagicMock()
        codex = MagicMock()
        settings = MagicMock()
        settings.isolation_gateway_proxy = False

        admin = AdminService(store, settings=settings, ccmgr=ccmgr, codex=codex)
        out = admin.engine_auth_set(ea.MODE_GATEWAY, engine=ENGINE_CLAUDE)

        ccmgr.stop_all.assert_not_called()
        codex.stop_all.assert_not_called()
        self.assertEqual(out["codex_daemons_stopped"], 0)

    def test_switching_codex_stops_stale_codex_proxies(self) -> None:
        """切 Codex 模式必须把每个 operator 的 codex proxy 缓存一起清空——它不会
        随 ``self.codex.stop_all()`` 一起消失(那只杀 daemon 进程,proxy 是独立
        的模块级缓存),不清的话 ensure_codex_proxy_for_operator 下次会把这个
        已经失效的旧 proxy 对象原样命中缓存返回。"""
        from awb_common.admin.admin_service import AdminService
        from awb_common.engine import ENGINE_CODEX, engine_auth as ea
        from awb_common.engine import gateway_proxy as gp

        store = _MemStore()
        ea.configure(store=store, data_dir=Path(tempfile.mkdtemp()))

        ccmgr = MagicMock()
        codex = MagicMock()
        settings = MagicMock()
        settings.isolation_gateway_proxy = True

        fake_proxy = MagicMock()
        with gp._codex_proxies_lock:  # noqa: SLF001
            gp._codex_proxies["op_stale"] = fake_proxy  # noqa: SLF001
        try:
            admin = AdminService(store, settings=settings, ccmgr=ccmgr, codex=codex)
            admin.engine_auth_set(ea.MODE_SUBSCRIPTION, engine=ENGINE_CODEX)
            fake_proxy.stop.assert_called_once()
            self.assertNotIn("op_stale", gp._codex_proxies)  # noqa: SLF001
        finally:
            with gp._codex_proxies_lock:  # noqa: SLF001
                gp._codex_proxies.pop("op_stale", None)  # noqa: SLF001


class StopOperatorRuntimeStopsBothEngines(unittest.TestCase):
    """suspend / archive / delete 必须把两个引擎都停干净。

    只停 cc-mgr daemon 会让运行中的 codex daemon 继续跑(账号已停用还在烧
    额度);只停 codex daemon 而不清它的出口 proxy,该 operator 的
    gateway_proxy._codex_proxies 缓存也会一直挂着。
    """

    def test_stops_ccmgr_codex_daemon_and_codex_proxy(self) -> None:
        from awb_common.admin.admin_service import AdminService
        from awb_common.engine import gateway_proxy as gp
        from awb_common.store.types import Operator

        op = Operator(
            id="op_suspend_1",
            name="alice",
            display_name="Alice",
            personal_root="/tmp/does-not-matter",
            created_at="2026-01-01T00:00:00+08:00",
        )
        ccmgr = MagicMock()
        ccmgr.stop_daemon.return_value = True
        codex = MagicMock()
        codex.stop_daemon.return_value = True

        fake_proxy = MagicMock()
        with gp._codex_proxies_lock:  # noqa: SLF001
            gp._codex_proxies[op.id] = fake_proxy  # noqa: SLF001
        try:
            admin = AdminService(MagicMock(), ccmgr=ccmgr, codex=codex)
            stopped = admin._stop_operator_runtime(op)  # noqa: SLF001

            ccmgr.stop_daemon.assert_called_once_with(op.id)
            codex.stop_daemon.assert_called_once_with(op.id)
            fake_proxy.stop.assert_called_once()
            self.assertNotIn(op.id, gp._codex_proxies)  # noqa: SLF001
            self.assertTrue(stopped["ccmgr_daemon"])
            self.assertTrue(stopped["codex_daemon"])
        finally:
            with gp._codex_proxies_lock:  # noqa: SLF001
                gp._codex_proxies.pop(op.id, None)  # noqa: SLF001

    def test_no_codex_host_configured_is_a_noop_not_an_error(self) -> None:
        from awb_common.admin.admin_service import AdminService
        from awb_common.store.types import Operator

        op = Operator(
            id="op_suspend_2",
            name="bob",
            display_name="Bob",
            personal_root="/tmp/does-not-matter",
            created_at="2026-01-01T00:00:00+08:00",
        )
        admin = AdminService(MagicMock(), ccmgr=MagicMock())
        stopped = admin._stop_operator_runtime(op)  # noqa: SLF001
        self.assertFalse(stopped["codex_daemon"])


class StopGatewayDaemonsStopsBothEngines(unittest.TestCase):
    """两个引擎都使用网关时，轮换凭证必须一起重建。"""

    def test_sums_ccmgr_and_codex_stop_all(self) -> None:
        from awb_common.admin.admin_service import AdminService

        ccmgr = MagicMock()
        ccmgr.stop_all.return_value = 2
        codex = MagicMock()
        codex.stop_all.return_value = 5

        admin = AdminService(MagicMock(), ccmgr=ccmgr, codex=codex)
        with patch("awb_common.engine.engine_auth.get_mode", return_value="gateway"):
            total = admin._stop_gateway_daemons()  # noqa: SLF001

        ccmgr.stop_all.assert_called_once()
        codex.stop_all.assert_called_once()
        self.assertEqual(total, 7)


if __name__ == "__main__":
    unittest.main()
