#!/usr/bin/env python3
"""订阅账号池：按用户分号、用满换号，以及两个引擎各自按账号读写登录。

登录都是临时目录里的真文件（Claude 的 ``.credentials.json``、Codex 的 ``auth.json``），
用量直接塞进各引擎的余量缓存，不发网络请求。
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, codex_auth, engine_auth, subscription_pool  # noqa: E402


def _codex_auth_json(home: Path, access: str) -> None:
    home.mkdir(parents=True, exist_ok=True)
    (home / "auth.json").write_text(
        json.dumps({"tokens": {"access_token": access, "refresh_token": f"rt-{access}", "id_token": f"id-{access}", "account_id": f"acct-{access}"}}),
        encoding="utf-8",
    )


def _claude_blob(home: Path, access: str) -> None:
    home.mkdir(parents=True, exist_ok=True)
    (home / ".credentials.json").write_text(
        json.dumps({"claudeAiOauth": {"accessToken": access, "refreshToken": f"rt-{access}", "expiresAt": int(time.time() * 1000) + 8 * 3600 * 1000}}),
        encoding="utf-8",
    )


def _codex_usage(account: str, five: float, *, weekly: float = 1.0, reset_in: int = 3600) -> None:
    now = int(time.time())
    codex_auth._store_usage(
        {"rateLimits": {
            "primary": {"usedPercent": five, "windowDurationMins": 300, "resetsAt": now + reset_in},
            "secondary": {"usedPercent": weekly, "windowDurationMins": 10080, "resetsAt": now + 6 * 86400},
        }},
        account,
    )


class _PoolCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.codex_primary = self.root / "codex-login"
        self.claude_primary = self.root / "home" / ".claude"
        self._env = patch.dict(
            os.environ,
            {
                codex_auth.LOGIN_DIR_ENV: str(self.codex_primary),
                "AWB_DATA_DIR": str(self.root / "data"),
                "HOME": str(self.root / "home"),
                engine_auth.REFRESH_VIA_CLI_ENV: "0",
            },
        )
        self._env.start()
        os.environ.pop("CLAUDE_CONFIG_DIR", None)
        self.store = MagicMock()
        self.store.get_platform_setting.return_value = {"mode": engine_auth.MODE_SUBSCRIPTION}
        engine_auth.configure(store=self.store, data_dir=self.root / "data")
        engine_auth._oauth_cache = None  # type: ignore[attr-defined]
        subscription_pool._reset_for_tests()
        codex_auth.clear_usage_cache()
        engine_auth._clear_usage_cache()  # type: ignore[attr-defined]

    def tearDown(self) -> None:
        engine_auth._cancel_proactive_renewal()  # type: ignore[attr-defined]
        subscription_pool._reset_for_tests()
        codex_auth.clear_usage_cache()
        engine_auth._clear_usage_cache()  # type: ignore[attr-defined]
        self._env.stop()
        self._tmp.cleanup()


class SingleAccountTests(_PoolCase):
    def test_without_pool_dir_everyone_uses_default_and_nothing_is_written(self) -> None:
        _codex_auth_json(self.codex_primary, "tok-a")
        self.assertFalse(subscription_pool.pooled(ENGINE_CODEX))
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "default")
        self.assertEqual(subscription_pool.rebalance(ENGINE_CODEX), [])
        self.assertFalse((self.root / "data" / "subscription-pool").exists())


class CodexPoolTests(_PoolCase):
    def setUp(self) -> None:
        super().setUp()
        _codex_auth_json(self.codex_primary, "tok-a")
        _codex_auth_json(self.codex_primary / "kwork-accounts" / "b", "tok-b")

    def test_pool_lives_under_the_already_mounted_login_dirs(self) -> None:
        self.assertEqual(subscription_pool.pool_root(ENGINE_CODEX), self.codex_primary / "kwork-accounts")
        _claude_blob(self.claude_primary, "at-a")
        self.assertEqual(subscription_pool.pool_root(ENGINE_CLAUDE), self.claude_primary / "kwork-accounts")
        # 池账号不会被当成 default 的登录：default 只认目录顶层那份
        self.assertEqual(codex_auth.read_login()["accessToken"], "tok-a")

    def test_accounts_are_default_plus_pool_dirs(self) -> None:
        (self.codex_primary / "kwork-accounts" / "not logged in").mkdir()  # 名字不合法：不算账号
        (self.codex_primary / "kwork-accounts" / "c").mkdir()  # 没登录：算账号，但不可用
        self.assertEqual(subscription_pool.accounts(ENGINE_CODEX), ["default", "b", "c"])
        self.assertEqual(subscription_pool.usable(ENGINE_CODEX), ["default", "b"])
        self.assertEqual(codex_auth.read_login("b")["accessToken"], "tok-b")

    def test_new_operator_gets_the_least_used_account_and_keeps_it(self) -> None:
        _codex_usage("default", 70)
        _codex_usage("b", 20)
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "b")
        _codex_usage("b", 90)  # 用得多了但没满：不换，免得来回跳
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "b")

    def test_equal_usage_spreads_operators(self) -> None:
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "default")
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-2"), "b")

    def test_exhausted_account_moves_its_operators(self) -> None:
        _codex_usage("default", 10)
        _codex_usage("b", 50)
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "default")
        _codex_usage("default", 100)
        self.assertEqual(subscription_pool.rebalance(ENGINE_CODEX), [("op-1", "default", "b")])
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "b")
        self.assertEqual(subscription_pool.rebalance(ENGINE_CODEX), [])

    def test_weekly_limit_also_counts_as_exhausted(self) -> None:
        _codex_usage("default", 10, weekly=100)
        _codex_usage("b", 60)
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "b")

    def test_window_that_already_reset_is_not_exhausted(self) -> None:
        _codex_usage("default", 100, reset_in=-10)
        _codex_usage("b", 50)
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "default")

    def test_all_exhausted_stays_put(self) -> None:
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "default")
        _codex_usage("default", 100)
        _codex_usage("b", 100)
        self.assertEqual(subscription_pool.rebalance(ENGINE_CODEX), [])
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "default")

    def test_removed_account_moves_its_operators(self) -> None:
        import shutil

        _codex_usage("default", 50)
        _codex_usage("b", 10)
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "b")
        shutil.rmtree(self.codex_primary / "kwork-accounts" / "b")
        self.assertEqual(subscription_pool.rebalance(ENGINE_CODEX), [("op-1", "b", "default")])

    def test_unreadable_login_does_not_interrupt_but_next_daemon_moves(self) -> None:
        # 登录文件一时读不到：不为这个停用户的 daemon，下次起 daemon 时才换号。
        _codex_usage("default", 50)
        _codex_usage("b", 10)
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "b")
        (self.codex_primary / "kwork-accounts" / "b" / "auth.json").write_text("{", encoding="utf-8")
        self.assertEqual(subscription_pool.rebalance(ENGINE_CODEX), [])
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "default")

    def test_account_without_usage_ranks_after_known_ones(self) -> None:
        _codex_usage("default", 80)  # b 还没拉到用量（比如登录被撤销、余量端点拒绝）
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "default")

    def test_assignment_survives_restart(self) -> None:
        _codex_usage("default", 50)
        _codex_usage("b", 10)
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "b")
        subscription_pool._reset_for_tests()
        codex_auth.clear_usage_cache()
        self.assertEqual(subscription_pool.account_for(ENGINE_CODEX, "op-1"), "b")
        path = self.root / "data" / "subscription-pool" / "assignments.json"
        self.assertEqual(oct(path.stat().st_mode & 0o777), "0o600")

    def test_current_does_not_assign(self) -> None:
        self.assertEqual(subscription_pool.current(ENGINE_CODEX, "op-1"), "default")
        self.assertFalse((self.root / "data" / "subscription-pool" / "assignments.json").exists())

    def test_refresh_hands_over_the_new_account_token_after_a_move(self) -> None:
        # daemon 拿着旧号的 token 来续：用户已被挪到 b，直接给 b 的 token，不跑续期。
        with patch.object(codex_auth, "run_login_app_server") as run:
            login = codex_auth.refresh(stale_access_token="tok-a", account="b")
        run.assert_not_called()
        self.assertEqual(login["accessToken"], "tok-b")

    def test_usage_cache_is_per_account(self) -> None:
        _codex_usage("default", 10)
        _codex_usage("b", 80)
        self.assertEqual(codex_auth.cached_usage_snapshot()["rate_limit"]["primary_window"]["used_percent"], 10)
        self.assertEqual(codex_auth.cached_usage_snapshot("b")["rate_limit"]["primary_window"]["used_percent"], 80)

    def test_secret_values_cover_every_account(self) -> None:
        values = set(codex_auth.secret_values())
        self.assertTrue({"tok-a", "rt-tok-a", "tok-b", "rt-tok-b", "id-tok-b"} <= values)

    def test_overview_lists_accounts_with_usage_and_assignments(self) -> None:
        _codex_usage("default", 100)
        _codex_usage("b", 30)
        subscription_pool.account_for(ENGINE_CODEX, "op-1")
        rows = {r["account"]: r for r in subscription_pool.overview(ENGINE_CODEX)}
        self.assertEqual(rows["b"]["operators"], 1)
        self.assertEqual(rows["b"]["five_hour"], 30)
        self.assertIsNone(rows["b"]["exhausted_until"])
        self.assertIsNotNone(rows["default"]["exhausted_until"])


class ClaudePoolTests(_PoolCase):
    def setUp(self) -> None:
        super().setUp()
        _claude_blob(self.claude_primary, "at-a")
        _claude_blob(self.claude_primary / "kwork-accounts" / "b", "at-b")

    def test_each_account_reads_its_own_login(self) -> None:
        self.assertEqual(subscription_pool.usable(ENGINE_CLAUDE), ["default", "b"])
        self.assertEqual(engine_auth.load_oauth(refresh_if_needed=False)["accessToken"], "at-a")
        self.assertEqual(engine_auth.load_oauth(refresh_if_needed=False, account="b")["accessToken"], "at-b")

    def test_child_env_carries_the_assigned_account_token(self) -> None:
        env = engine_auth.finalize_child_env({"PATH": "/bin"}, account="b")
        self.assertEqual(env["CLAUDE_CODE_OAUTH_TOKEN"], "at-b")

    def test_401_with_a_token_from_the_old_account_gets_the_new_account_token(self) -> None:
        with patch.object(engine_auth, "_request_refresh") as req:
            self.assertEqual(engine_auth.get_fresh_access_token("at-a", account="b"), "at-b")
        req.assert_not_called()

    def test_refresh_writes_back_into_that_account_only(self) -> None:
        def rotate(current: dict[str, Any]) -> tuple[dict[str, Any], bool]:
            return {**current, "accessToken": "at-b2", "refreshToken": "rt-b2"}, False

        with patch.object(engine_auth, "_request_refresh", side_effect=rotate):
            self.assertEqual(engine_auth.get_fresh_access_token("at-b", account="b"), "at-b2")
        blob = json.loads((self.claude_primary / "kwork-accounts" / "b" / ".credentials.json").read_text())
        self.assertEqual(blob["claudeAiOauth"]["accessToken"], "at-b2")
        self.assertEqual(engine_auth.load_oauth(refresh_if_needed=False)["accessToken"], "at-a")

    def test_usage_cache_is_per_account_and_drives_the_choice(self) -> None:
        now = int(time.time())
        engine_auth._usage["default"] = engine_auth._UsageState(  # type: ignore[attr-defined]
            cache={"fiveHour": {"utilization": 100, "resetsAt": now + 600}}, at=time.monotonic()
        )
        engine_auth._usage["b"] = engine_auth._UsageState(  # type: ignore[attr-defined]
            cache={"fiveHour": {"utilization": 5, "resetsAt": now + 600}}, at=time.monotonic()
        )
        self.assertEqual(engine_auth.cached_subscription_usage_snapshot(account="b")["fiveHour"]["utilization"], 5)
        self.assertEqual(subscription_pool.account_for(ENGINE_CLAUDE, "op-1"), "b")

    def test_secret_filter_redacts_every_account(self) -> None:
        from awb_node import secret_filter

        _claude_blob(self.claude_primary, "at-primary-0123456789")
        _claude_blob(self.claude_primary / "kwork-accounts" / "b", "at-pool-b-0123456789")
        values = set(secret_filter.collect_secret_values(extra={}))
        self.assertTrue({"at-primary-0123456789", "at-pool-b-0123456789", "rt-at-pool-b-0123456789"} <= values)

    def test_status_lists_the_pool(self) -> None:
        pool = engine_auth.status(ENGINE_CLAUDE).to_public()["pool"]
        self.assertEqual([r["account"] for r in pool], ["default", "b"])

    def test_personal_quota_window_does_not_follow_one_account(self) -> None:
        from awb_common.quota import token as token_quota

        now = int(time.time())
        snapshot = {"available": True, "fiveHour": {"utilization": 5, "resetsAt": now + 600}}
        self.assertIsNone(token_quota._claude_resets_at(snapshot))  # type: ignore[attr-defined]


class RefreshSecretTests(unittest.TestCase):
    def test_each_operator_gets_its_own_refresh_secret_and_all_are_redacted(self) -> None:
        from awb_node import secret_filter

        mine = engine_auth.oauth_refresh_secret("op-1")
        self.assertEqual(mine, engine_auth.oauth_refresh_secret("op-1"))
        self.assertNotEqual(mine, engine_auth.oauth_refresh_secret("op-2"))
        self.assertIn(mine, secret_filter.collect_secret_values(extra={}))


class SwitchAccountTests(unittest.TestCase):
    def test_claude_switch_also_stops_a_daemon_left_from_before_a_node_restart(self) -> None:
        from awb_node.session.ccmgr import CcMgrHost
        from awb_node.session.spawn_locks import OperatorSpawnLocks

        host = CcMgrHost.__new__(CcMgrHost)
        host._spawn_locks = OperatorSpawnLocks()
        host._lock = threading.Lock()
        host._op_refs = {}
        host.stop_daemon = MagicMock(return_value=False)  # 不在 _procs 里
        host._daemon_running = MagicMock(return_value=True)
        host.socket_path = MagicMock(return_value=Path("/tmp/sock"))
        host._kill_stale_daemons = MagicMock()
        op = MagicMock(id="op-1")
        self.assertTrue(host.switch_account(op))
        host._kill_stale_daemons.assert_called_once_with("op-1", Path("/tmp/sock"))

    def test_codex_switch_hands_the_new_login_to_the_live_daemon(self) -> None:
        from awb_node.session.codex_host import CodexHost

        host = CodexHost.__new__(CodexHost)
        from awb_node.session.spawn_locks import OperatorSpawnLocks

        host._spawn_locks = OperatorSpawnLocks()
        host._lock = threading.Lock()
        host._op_refs = {}
        op = MagicMock(id="op-1")
        host.control_socket = MagicMock(return_value=Path("/tmp/sock"))
        host._daemon_running = MagicMock(return_value=True)
        host._hosted_login = MagicMock()
        host.stop_daemon = MagicMock(return_value=True)
        with patch.object(subscription_pool, "account_for", return_value="b"), patch.object(
            codex_auth, "current_login", return_value={"accessToken": "tok-b", "accountId": "acct-b"}
        ) as current:
            self.assertTrue(host.switch_account(op))
        current.assert_called_once_with("b")
        host._hosted_login.assert_called_once()
        host.stop_daemon.assert_not_called()

        host._hosted_login.side_effect = codex_auth.CodexAuthError("nope")
        with patch.object(subscription_pool, "account_for", return_value="b"), patch.object(
            codex_auth, "current_login", return_value={"accessToken": "tok-b", "accountId": "acct-b"}
        ):
            self.assertTrue(host.switch_account(op))
        host.stop_daemon.assert_called_once_with("op-1")


if __name__ == "__main__":
    unittest.main()
