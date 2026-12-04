#!/usr/bin/env python3
"""Unit tests for platform engine auth: Codex (engine.codex_auth).

The mounted host login is a real ``auth.json`` in a temp dir; the short-lived
``codex app-server`` is a fake executable speaking the same stdio JSON-RPC, so
the subprocess plumbing (one request at a time, error frames, exit before
answer) is exercised for real.
"""

from __future__ import annotations

import base64
import json
import os
import stat
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.engine import codex_auth, engine_auth  # noqa: E402


def _b64url(payload: dict) -> str:
    raw = json.dumps(payload).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _jwt(claims: dict) -> str:
    return f"{_b64url({'alg': 'none'})}.{_b64url(claims)}.sig"


def _access_token(*, exp: float, plan: str = "plus", nonce: str = "a") -> str:
    return _jwt({"exp": int(exp), "nonce": nonce, "https://api.openai.com/auth": {"chatgpt_plan_type": plan}})


def _write_auth(home: Path, access: str, *, refresh: str = "rt-secret-value-1", account: str = "acct-1") -> None:
    (home / "auth.json").write_text(
        json.dumps(
            {
                "auth_mode": "chatgpt",
                "tokens": {
                    "access_token": access,
                    "refresh_token": refresh,
                    "id_token": "idt-secret-value-1",
                    "account_id": account,
                },
            }
        ),
        encoding="utf-8",
    )


# Fake ``codex app-server`` (behavior picked by ``$CODEX_HOME/.fake_mode``, since
# the real call passes only PATH/HOME/CODEX_HOME through): answers initialize, account/read (and with
# refreshToken rewrites auth.json with a new access token), rateLimits, model/list.
_FAKE_CODEX = r"""#!/usr/bin/env python3
import json, os, sys, time, base64
home = os.environ["CODEX_HOME"]
mode_file = os.path.join(home, ".fake_mode")
mode = open(mode_file).read() if os.path.exists(mode_file) else "ok"
def b64(d):
    return base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")
for line in sys.stdin:
    req = json.loads(line)
    if "id" not in req:
        continue
    m, p = req["method"], req.get("params") or {}
    if mode == "exit":
        sys.exit(1)
    if mode == "error" and m != "initialize":
        print(json.dumps({"id": req["id"], "error": {"code": -1, "message": "boom"}}), flush=True)
        continue
    print(json.dumps({"method": "account/updated", "params": {}}), flush=True)
    if m == "account/read" and p.get("refreshToken") and mode != "norotate":
        path = os.path.join(home, "auth.json")
        d = json.load(open(path))
        d["tokens"]["access_token"] = "%s.%s.sig" % (b64({"alg": "none"}), b64({"exp": int(time.time()) + 864000, "rotated": True}))
        json.dump(d, open(path, "w"))
    result = {
        "initialize": {},
        "account/read": {"account": {"type": "chatgpt", "email": "x@example.com", "planType": "plus"}},
        "account/rateLimits/read": {"rateLimits": {"primary": {"usedPercent": 12, "windowDurationMins": 300, "resetsAt": 1791473077},
            "secondary": {"usedPercent": 3, "windowDurationMins": 10080, "resetsAt": 1792033284},
            "credits": {"hasCredits": False, "unlimited": False, "balance": "0"}, "planType": "plus", "rateLimitReachedType": None}},
        "model/list": {"data": [{"id": "gpt-x", "displayName": "GPT-X", "hidden": False},
                                {"id": "gpt-hidden", "hidden": True}]},
    }[m]
    print(json.dumps({"id": req["id"], "result": result}), flush=True)
"""


class _LoginDirCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.home = root / "codex-login"
        self.home.mkdir()
        fake = root / "codex"
        fake.write_text(_FAKE_CODEX, encoding="utf-8")
        fake.chmod(fake.stat().st_mode | stat.S_IXUSR)
        self._env = patch.dict(
            os.environ,
            {codex_auth.LOGIN_DIR_ENV: str(self.home), "AWB_CODEX_BIN": str(fake)},
        )
        self._env.start()
        codex_auth.clear_usage_cache()

    def tearDown(self) -> None:
        self._env.stop()
        self._tmp.cleanup()


class ReadLoginTests(_LoginDirCase):
    def test_missing_login_reads_as_none_and_spawn_fails_closed(self) -> None:
        self.assertIsNone(codex_auth.read_login())
        with self.assertRaises(codex_auth.CodexAuthError) as ctx:
            codex_auth.current_login()
        self.assertEqual(ctx.exception.code, "codex_subscription_not_configured")

    def test_reads_token_account_plan_and_expiry(self) -> None:
        exp = time.time() + 86400
        access = _access_token(exp=exp, plan="pro")
        _write_auth(self.home, access)
        login = codex_auth.read_login()
        assert login is not None
        self.assertEqual(login["accessToken"], access)
        self.assertEqual(login["accountId"], "acct-1")
        self.assertEqual(login["planType"], "pro")
        self.assertEqual(login["expiresAt"], int(exp) * 1000)
        self.assertEqual(
            codex_auth.hosted_tokens(login),
            {"accessToken": access, "chatgptAccountId": "acct-1", "chatgptPlanType": "pro"},
        )

    def test_secret_values_cover_every_token_in_the_file(self) -> None:
        access = _access_token(exp=time.time() + 86400)
        _write_auth(self.home, access)
        self.assertEqual(
            set(codex_auth.secret_values()), {access, "rt-secret-value-1", "idt-secret-value-1"}
        )

    def test_public_meta_never_carries_a_token(self) -> None:
        access = _access_token(exp=time.time() + 86400)
        _write_auth(self.home, access)
        meta = codex_auth.public_subscription_meta(codex_auth.read_login())
        text = json.dumps(meta)
        for secret in codex_auth.secret_values():
            self.assertNotIn(secret, text)
        self.assertTrue(meta["configured"])
        self.assertTrue(meta["host_store"]["mounted"])


class RefreshTests(_LoginDirCase):
    def test_current_login_renews_a_token_about_to_expire(self) -> None:
        old = _access_token(exp=time.time() + 60)
        _write_auth(self.home, old)
        login = codex_auth.current_login()
        self.assertNotEqual(login["accessToken"], old)
        # the rotation landed in the mounted file itself, not in a platform copy
        self.assertEqual(codex_auth.read_login()["accessToken"], login["accessToken"])

    def test_fresh_token_is_used_without_starting_codex(self) -> None:
        access = _access_token(exp=time.time() + 86400)
        _write_auth(self.home, access)
        with patch.object(codex_auth, "run_login_app_server", side_effect=AssertionError("no codex")):
            self.assertEqual(codex_auth.current_login()["accessToken"], access)

    def test_already_renewed_by_someone_else_skips_the_round_trip(self) -> None:
        current = _access_token(exp=time.time() + 86400, nonce="new")
        _write_auth(self.home, current)
        with patch.object(codex_auth, "run_login_app_server", side_effect=AssertionError("no codex")):
            login = codex_auth.refresh(stale_access_token="the-token-the-daemon-had")
        self.assertEqual(login["accessToken"], current)

    def test_refresh_that_does_not_rotate_reports_failure(self) -> None:
        _write_auth(self.home, _access_token(exp=time.time() + 86400))
        (self.home / ".fake_mode").write_text("norotate")
        self.assertIsNone(codex_auth.refresh(stale_access_token=None))

    def test_failed_refresh_uses_the_login_the_host_cli_wrote_meanwhile(self) -> None:
        old = _access_token(exp=time.time() + 60)
        host = _access_token(exp=time.time() + 86400, nonce="host")
        _write_auth(self.home, old)

        def host_cli_won(*_args, **_kwargs):
            _write_auth(self.home, host, refresh="rt-secret-value-2")
            raise codex_auth.CodexAuthError("refresh_token_reused", "codex_cli_failed")

        with patch.object(codex_auth, "run_login_app_server", side_effect=host_cli_won):
            login = codex_auth.refresh(stale_access_token=old)
        assert login is not None
        self.assertEqual(login["accessToken"], host)

    def test_background_renewal_rotates_a_login_with_under_an_hour_left(self) -> None:
        old = _access_token(exp=time.time() + 1800)
        _write_auth(self.home, old)
        codex_auth.renew_if_expiring()
        self.assertNotEqual(codex_auth.read_login()["accessToken"], old)

    def test_background_renewal_leaves_a_fresh_login_alone(self) -> None:
        _write_auth(self.home, _access_token(exp=time.time() + 7200))
        with patch.object(codex_auth, "run_login_app_server", side_effect=AssertionError("no codex")):
            codex_auth.renew_if_expiring()

    def test_codex_error_frame_and_early_exit_surface_as_errors(self) -> None:
        _write_auth(self.home, _access_token(exp=time.time() + 86400))
        for mode in ("error", "exit"):
            (self.home / ".fake_mode").write_text(mode)
            with self.subTest(mode=mode), self.assertRaises(codex_auth.CodexAuthError):
                codex_auth.run_login_app_server([("account/read", {})])


class UsageAndCatalogTests(_LoginDirCase):
    def test_rate_limits_map_to_the_wham_usage_shape(self) -> None:
        _write_auth(self.home, _access_token(exp=time.time() + 86400))
        usage = codex_auth.usage_snapshot()
        assert usage is not None
        self.assertEqual(
            usage["rate_limit"]["primary_window"],
            {"used_percent": 12, "limit_window_seconds": 18000, "reset_at": 1791473077},
        )
        self.assertEqual(usage["rate_limit"]["secondary_window"]["limit_window_seconds"], 604800)
        self.assertFalse(usage["rate_limit"]["limit_reached"])
        self.assertEqual(usage["plan_type"], "plus")
        self.assertEqual(usage["credits"], {"balance": "0", "has_credits": False, "unlimited": False})

    def test_cached_usage_is_refetched_once_a_window_has_reset(self) -> None:
        _write_auth(self.home, _access_token(exp=time.time() + 86400))
        first = codex_auth.usage_snapshot()
        assert first is not None
        # fake codex 的 primary 窗口 reset_at=1791473077。没到点之前一直用缓存。
        with patch.object(codex_auth.time, "time", return_value=1791473000), patch.object(
            codex_auth, "run_login_app_server", side_effect=AssertionError("cached")
        ):
            self.assertIs(codex_auth.usage_snapshot(), first)
        # 时间走过它,缓存里的就是上个周期的数。
        fresh = {"rateLimits": {"primary": {"usedPercent": 0, "windowDurationMins": 300, "resetsAt": 1791491077}}}
        with patch.object(codex_auth.time, "time", return_value=1791473078), patch.object(
            codex_auth.time, "monotonic", return_value=time.monotonic() + codex_auth.USAGE_RESET_RECHECK_SEC
        ), patch.object(
            codex_auth, "run_login_app_server", return_value=[fresh]
        ) as rerun:
            usage = codex_auth.usage_snapshot()
        rerun.assert_called_once()
        assert usage is not None
        self.assertEqual(usage["rate_limit"]["primary_window"]["used_percent"], 0)

    def test_forced_refresh_marks_previous_sample_stale_until_recovery(self) -> None:
        _write_auth(self.home, _access_token(exp=time.time() + 86400))
        first = codex_auth.usage_snapshot()
        assert first is not None
        with patch.object(codex_auth, "run_login_app_server", side_effect=codex_auth.CodexAuthError("offline")) as read:
            expected = {**first, "stale": True}
            self.assertEqual(codex_auth.usage_snapshot(force=True), expected)
            self.assertEqual(codex_auth.usage_snapshot(), expected)
            read.assert_called_once()
        recovered = codex_auth.usage_snapshot(force=True)
        assert recovered is not None
        self.assertFalse(recovered.get("stale"))
        self.assertGreaterEqual(recovered["collected_at"], first["collected_at"])

    def test_usage_is_unavailable_without_a_login(self) -> None:
        self.assertIsNone(codex_auth.usage_snapshot())

    def test_model_list_drops_hidden_models(self) -> None:
        _write_auth(self.home, _access_token(exp=time.time() + 86400))
        self.assertEqual([m["id"] for m in codex_auth.model_list()], ["gpt-x"])

    def test_verify_reports_plan(self) -> None:
        _write_auth(self.home, _access_token(exp=time.time() + 86400))
        result = codex_auth.verify()
        self.assertTrue(result["ok"])
        self.assertEqual(result["plan_type"], "plus")

    def test_clear_removes_the_mounted_login(self) -> None:
        _write_auth(self.home, _access_token(exp=time.time() + 86400))
        codex_auth.clear()
        self.assertIsNone(codex_auth.read_login())
        codex_auth.clear()  # idempotent


class LegacyCredentialMigrationTests(unittest.TestCase):
    """升级前运维手工导入的平台凭证：没挂登录目录的节点升级后照旧可用。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.state = Path(self._tmp.name) / "codex-auth"
        self.state.mkdir()
        self._patches = [
            patch.object(codex_auth, "STATE_DIR", self.state),
            patch.object(codex_auth, "DEFAULT_LOGIN_DIR", str(Path(self._tmp.name) / "no-mount")),
            patch.object(codex_auth, "_legacy_checked", False),
            patch.dict(os.environ, {}, clear=False),
            patch("os.chown", lambda *a, **k: None),
        ]
        for p in self._patches:
            p.start()
        os.environ.pop(codex_auth.LOGIN_DIR_ENV, None)

    def tearDown(self) -> None:
        for p in reversed(self._patches):
            p.stop()
        self._tmp.cleanup()

    def _legacy(self, **oauth: str) -> Path:
        path = self.state / "_platform_chatgpt_oauth.json"
        path.write_text(json.dumps({"oauth": oauth, "updated_by": "admin"}), encoding="utf-8")
        return path

    def test_imported_credential_becomes_a_codex_login(self) -> None:
        access = _access_token(exp=time.time() + 86400)
        legacy = self._legacy(accessToken=access, refreshToken="rt", idToken="idt", accountId="acct-9")
        (self.state / "op_1.auth.json").write_text("{}")
        home = codex_auth.login_dir()
        self.assertEqual(home, self.state.parent / "codex-login")
        login = codex_auth.read_login()
        self.assertEqual((login["accessToken"], login["accountId"]), (access, "acct-9"))
        tokens = json.loads((home / "auth.json").read_text())["tokens"]
        self.assertEqual(tokens["refresh_token"], "rt")
        self.assertFalse(legacy.exists(), "迁移后旧文件删掉，避免两份凭证分叉")
        self.assertFalse((self.state / "op_1.auth.json").exists(), "派生给各 operator 的副本清掉")

    def test_incomplete_credential_is_left_alone(self) -> None:
        legacy = self._legacy(accessToken="at", accountId="acct-9")  # no refresh / id token
        self.assertIsNone(codex_auth.read_login())
        self.assertTrue(legacy.exists())

    def test_mount_wins_over_migration(self) -> None:
        mount = Path(self._tmp.name) / "no-mount"
        mount.mkdir()
        self._legacy(accessToken="at", refreshToken="rt", idToken="idt", accountId="a")
        self.assertEqual(codex_auth.login_dir(), mount)


class ProviderConfigOverridesTests(unittest.TestCase):
    """provider 锁从「只读挂 config.toml」换成了 spawn 时的 ``-c`` session flag。

    这一层比原来的挂载更强（在 user 层之上、且能穿过 config/batchWrite 重载，
    实测八种撬法全部失效），而且**不碰 config.toml**，插件才有地方记启用状态。
    """

    def test_gateway_pins_provider_with_sentinel_env_key(self) -> None:
        pairs = codex_auth.provider_config_overrides(
            mode=engine_auth.MODE_GATEWAY, gateway_base_url="http://127.0.0.1:54321"
        )
        overrides = dict(pairs)
        self.assertEqual(overrides["model_provider"], "awbgw")
        # /v1 后缀是必须的（2026-09-04 实测）：codex 只往 base_url 后面接
        # "/responses"，所以转发到真网关的完整路径必须已经是 "<base>/v1"。
        self.assertEqual(overrides["model_providers.awbgw.base_url"], "http://127.0.0.1:54321/v1")
        self.assertEqual(overrides["model_providers.awbgw.wire_api"], "responses")
        # 真 key 不进 operator 环境，只有这个哨兵值。
        self.assertEqual(overrides["model_providers.awbgw.env_key"], "XDT_CODEX_API_KEY")
        self.assertNotIn("OPENAI_API_KEY", "".join(f"{k}={v}" for k, v in pairs))
        # 每会话的选择（effort / 权限档）不在这里钉——它们本来就是 spawn 时另传的。
        joined = "".join(f"{k}={v}" for k, v in pairs)
        self.assertNotIn("approval_policy", joined)
        self.assertNotIn("sandbox_mode", joined)

    def test_subscription_selects_builtin_openai_and_pins_chatgpt_egress(self) -> None:
        """``openai`` 是 codex 的保留内置 provider id，重定义它会直接报
        "contains reserved built-in provider IDs" 而起不来（2026-09-17 实测）。
        所以订阅模式只**选**它；出口两条 base_url 钉死在 chatgpt.com——不钉的话
        operator 在自己的 config.toml 里改指向，token 就跟着请求发过去了（方案 E5/E6）。"""
        pairs = codex_auth.provider_config_overrides(
            mode=engine_auth.MODE_SUBSCRIPTION, gateway_base_url=None
        )
        self.assertEqual(
            pairs,
            [
                ("model_provider", "openai"),
                ("chatgpt_base_url", "https://chatgpt.com/backend-api/"),
                ("openai_base_url", "https://chatgpt.com/backend-api/codex"),
            ],
        )
        self.assertFalse(
            any(key.startswith("model_providers.") for key, _ in pairs),
            "subscription must not define openai — it is a reserved built-in id",
        )

    def test_gateway_without_url_fails_closed(self) -> None:
        with self.assertRaises(codex_auth.CodexAuthError) as ctx:
            codex_auth.provider_config_overrides(mode=engine_auth.MODE_GATEWAY, gateway_base_url=None)
        self.assertEqual(ctx.exception.code, "codex_gateway_url_missing")


class StateDirDerivesFromAwbDataDirTests(unittest.TestCase):
    """STATE_DIR must live under AWB_DATA_DIR (a mounted volume), not a
    hardcoded /opt/awb path (the image's writable layer, wiped on every
    rebuild — see docker-compose.yml's kwork-node-*-data volume)."""

    def setUp(self) -> None:
        self._prev = os.environ.get("AWB_DATA_DIR")

    def tearDown(self) -> None:
        if self._prev is None:
            os.environ.pop("AWB_DATA_DIR", None)
        else:
            os.environ["AWB_DATA_DIR"] = self._prev

    def test_derives_from_awb_data_dir_env(self) -> None:
        os.environ["AWB_DATA_DIR"] = "/data"
        self.assertEqual(codex_auth._codex_auth_root(), Path("/data/codex-auth"))

    def test_falls_back_to_relative_data_when_unset(self) -> None:
        """Same default Settings.data_dir itself uses (config.py) when
        AWB_DATA_DIR is not set — local/dev runs without Docker, not a new
        fallback branch of its own."""
        os.environ.pop("AWB_DATA_DIR", None)
        self.assertEqual(codex_auth._codex_auth_root(), Path("./data/codex-auth"))

    def test_never_resolves_under_the_image_install_root(self) -> None:
        os.environ["AWB_DATA_DIR"] = "/data"
        root = codex_auth._codex_auth_root()
        self.assertFalse(str(root).startswith("/opt/awb"))


if __name__ == "__main__":
    unittest.main()
