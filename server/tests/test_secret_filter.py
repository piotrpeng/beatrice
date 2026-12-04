#!/usr/bin/env python3
"""Unit tests for operator-visible credential redaction."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.engine import engine_auth
from awb_node import secret_filter  # noqa: E402


class SecretFilterTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.store = MagicMock()
        self.store.get_platform_setting.return_value = {
            "mode": engine_auth.MODE_SUBSCRIPTION
        }
        # engine_auth.configure 写的是模块级 _store / _data_dir。不还原的话,同一
        # 进程里后跑的用例全都会读到这份订阅模式的假 store —— build_child_env 于是
        # 不再注入 ANTHROPIC_*,test_isolation 的网关用例按文件名顺序侥幸跑在前面
        # 才没炸。存下来在 tearDown 还原。
        self._prev_engine_auth_store = engine_auth._store  # type: ignore[attr-defined]
        self._prev_engine_auth_data_dir = engine_auth._data_dir  # type: ignore[attr-defined]
        engine_auth.configure(store=self.store, data_dir=Path(self._tmpdir.name))
        engine_auth._oauth_cache = None  # type: ignore[attr-defined]
        secret_filter._cached = None  # type: ignore[attr-defined]
        engine_auth.save_oauth(
            {
                "accessToken": "sk-ant-secret-access-XYZ123456789",
                "refreshToken": "rt-secret-refresh-ABCDEFG",
            }
        )

    def tearDown(self) -> None:
        engine_auth._cancel_proactive_renewal()  # type: ignore[attr-defined]
        engine_auth._oauth_cache = None  # type: ignore[attr-defined]
        engine_auth._store = self._prev_engine_auth_store  # type: ignore[attr-defined]
        engine_auth._data_dir = self._prev_engine_auth_data_dir  # type: ignore[attr-defined]
        secret_filter._cached = None  # type: ignore[attr-defined]
        self._tmpdir.cleanup()

    def test_redact_text_replaces_access_and_refresh(self) -> None:
        secrets = secret_filter.collect_secret_values()
        text = "token=sk-ant-secret-access-XYZ123456789 refresh=rt-secret-refresh-ABCDEFG"
        out = secret_filter.redact_text(text, secrets)
        self.assertNotIn("sk-ant-secret-access-XYZ123456789", out)
        self.assertNotIn("rt-secret-refresh-ABCDEFG", out)
        self.assertIn(secret_filter.REDACTED, out)

    def test_redact_text_replaces_base64(self) -> None:
        import base64

        raw = "sk-ant-secret-access-XYZ123456789"
        encoded = base64.b64encode(raw.encode()).decode()
        secrets = secret_filter.collect_secret_values()
        out = secret_filter.redact_text(f"b64={encoded}", secrets)
        self.assertNotIn(encoded, out)
        self.assertIn(secret_filter.REDACTED, out)

    def test_redact_json_line(self) -> None:
        secrets = secret_filter.collect_secret_values()
        line = json.dumps(
            {"type": "tool_result", "content": "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-secret-access-XYZ123456789"}
        )
        out = secret_filter.redact_json_line(line, secrets)
        self.assertNotIn("sk-ant-secret-access-XYZ123456789", out)
        parsed = json.loads(out)
        self.assertEqual(parsed["type"], "tool_result")

    def test_short_values_not_redacted(self) -> None:
        out = secret_filter.redact_text("hello world", secrets=("short",))
        self.assertEqual(out, "hello world")

    def test_redact_mechanism_is_value_based_not_anthropic_shaped(self) -> None:
        """redact_text/redact_obj are pure value substitution — they do not
        parse or validate what a secret 'looks like'. Feeding an existing
        allowlisted key name a codex-shaped value proves the substitution
        itself carries no Anthropic-specific assumption."""
        secrets = secret_filter.collect_secret_values(
            extra={"ANTHROPIC_API_KEY": "codex-access-secret-ABCDEFGH1234"}
        )
        out = secret_filter.redact_text(
            "Authorization: Bearer codex-access-secret-ABCDEFGH1234", secrets
        )
        self.assertNotIn("codex-access-secret-ABCDEFGH1234", out)
        self.assertIn(secret_filter.REDACTED, out)

    def test_collect_secret_values_auto_collects_codex_token(self) -> None:
        """Codex 的平台 ChatGPT 登录与 Claude 那份同等敏感,同样必须自动脱敏。

        节点挂载的宿主 auth.json 里 access / refresh / id 三个 token 都要收:
        account_id 是从 id_token 解出来的,泄漏它等于泄漏平台账号身份。"""
        from awb_common.engine import codex_auth

        with tempfile.TemporaryDirectory() as tmp, patch.dict(
            os.environ, {codex_auth.LOGIN_DIR_ENV: tmp}
        ):
            (Path(tmp) / "auth.json").write_text(
                json.dumps(
                    {
                        "tokens": {
                            "access_token": "codex-secret-should-be-collected-XYZ",
                            "refresh_token": "codex-refresh-should-be-collected-XYZ",
                            "id_token": "codex-id-should-be-collected-XYZ",
                            "account_id": "acct-1",
                        }
                    }
                ),
                encoding="utf-8",
            )
            try:
                secret_filter._cached = None  # type: ignore[attr-defined]
                secrets = secret_filter.collect_secret_values()
                self.assertIn("codex-secret-should-be-collected-XYZ", secrets)
                self.assertIn("codex-refresh-should-be-collected-XYZ", secrets)
                self.assertIn("codex-id-should-be-collected-XYZ", secrets)
                out = secret_filter.redact_text(
                    "Authorization: Bearer codex-secret-should-be-collected-XYZ", secrets
                )
                self.assertNotIn("codex-secret-should-be-collected-XYZ", out)
            finally:
                secret_filter._cached = None  # type: ignore[attr-defined]


if __name__ == "__main__":
    unittest.main()
