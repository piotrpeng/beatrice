"""Redact platform Claude / gateway credentials from operator-visible output.

Subscription mode injects CLAUDE_CODE_OAUTH_TOKEN into the cc-mgr/Claude
process so Claude Code can talk to api.anthropic.com. Operators must not be
able to exfiltrate that value (or the lab gateway key) via Bash/printenv,
tool results, or SSE. This module is value-based: it replaces known secret
*contents*, not command names.
"""

from __future__ import annotations

import base64
import json
import os
import time
from typing import Any

from awb_common import json_codec


REDACTED = "[redacted]"

# Values of these env keys are treated as secrets when present.
SECRET_ENV_KEYS: tuple[str, ...] = (
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "AWB_ADMIN_TOKEN",
    "AWB_OAUTH_REFRESH_SECRET",
    "AWB_MYSQL_PASSWORD",
    "MYSQL_PWD",
    "MYSQL_PASSWORD",
)

# Never inherit these into operator tool children (Bash / env / printenv).
TOOL_UNSET_KEYS: tuple[str, ...] = (
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_SCOPES",
    "CLAUDE_CODE_SUBSCRIPTION_TYPE",
    "CLAUDE_CODE_RATE_LIMIT_TIER",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "AWB_OAUTH_REFRESH_SECRET",
    "AWB_OAUTH_REFRESH_URL",
)

_MIN_SECRET_LEN = 12
_CACHE_TTL_SEC = 5.0
_cached: tuple[tuple[str, ...], float] | None = None


def _add(out: set[str], value: Any) -> None:
    if not isinstance(value, str):
        return
    v = value.strip()
    if len(v) >= _MIN_SECRET_LEN:
        out.add(v)


def collect_secret_values(extra: dict[str, str] | None = None) -> tuple[str, ...]:
    """Live secret strings to scrub (access + refresh + supervisor keys)."""
    global _cached
    use_cache = extra is None
    if use_cache and _cached is not None:
        values, ts = _cached
        if time.monotonic() - ts < _CACHE_TTL_SEC:
            return values
    found: set[str] = set()
    src = extra if extra is not None else {}
    for key in SECRET_ENV_KEYS:
        _add(found, src.get(key) or os.environ.get(key))
    try:
        from awb_common.engine import ENGINE_CLAUDE, engine_auth, subscription_pool

        for secret in engine_auth.issued_refresh_secrets():
            _add(found, secret)
        # 账号池里每个号的 token 都收：别人分到的号同样不能从输出里漏出去。
        for account in subscription_pool.accounts(ENGINE_CLAUDE):
            oauth = engine_auth.load_oauth(refresh_if_needed=False, account=account)
            if isinstance(oauth, dict):
                _add(found, oauth.get("accessToken"))
                _add(found, oauth.get("refreshToken"))
    except Exception:  # noqa: BLE001
        pass
    # Codex 的平台 ChatGPT 登录与 Claude 那份同等敏感：节点挂载的宿主 auth.json 里
    # access / refresh / id token 都收（account_id 从 id_token 解得出来）。
    try:
        from awb_common.engine import codex_auth

        for value in codex_auth.secret_values():
            _add(found, value)
    except Exception:  # noqa: BLE001
        pass
    values = tuple(sorted(found, key=len, reverse=True))
    if use_cache:
        _cached = (values, time.monotonic())
    return values


def _encodings(secret: str) -> list[str]:
    variants = [secret]
    try:
        variants.append(base64.b64encode(secret.encode("utf-8")).decode("ascii"))
    except Exception:  # noqa: BLE001
        pass
    return [v for v in variants if len(v) >= _MIN_SECRET_LEN]


def redact_text(text: str, secrets: tuple[str, ...] | None = None) -> str:
    if not text:
        return text
    if secrets is None:
        secrets = collect_secret_values()
    if not secrets:
        return text
    out = text
    for secret in secrets:
        for needle in _encodings(secret):
            if needle and needle in out:
                out = out.replace(needle, REDACTED)
    return out


def redact_obj(value: Any, secrets: tuple[str, ...] | None = None) -> Any:
    """Deep-copy JSON-like data with secret substrings replaced."""
    if secrets is None:
        secrets = collect_secret_values()
    if not secrets:
        return value
    if isinstance(value, str):
        return redact_text(value, secrets)
    if isinstance(value, list):
        return [redact_obj(v, secrets) for v in value]
    if isinstance(value, tuple):
        return tuple(redact_obj(v, secrets) for v in value)
    if isinstance(value, dict):
        return {k: redact_obj(v, secrets) for k, v in value.items()}
    return value


def _redact_changed(value: Any, secrets: tuple[str, ...]) -> tuple[Any, bool]:
    """Like :func:`redact_obj`, but keeps unchanged branches by reference and
    reports whether anything was actually replaced."""
    if isinstance(value, str):
        out = redact_text(value, secrets)
        return out, out != value
    if isinstance(value, list):
        changed = False
        out_list: list[Any] = []
        for item in value:
            new, item_changed = _redact_changed(item, secrets)
            changed = changed or item_changed
            out_list.append(new)
        return (out_list, True) if changed else (value, False)
    if isinstance(value, tuple):
        changed = False
        out_tuple: list[Any] = []
        for item in value:
            new, item_changed = _redact_changed(item, secrets)
            changed = changed or item_changed
            out_tuple.append(new)
        return (tuple(out_tuple), True) if changed else (value, False)
    if isinstance(value, dict):
        changed = False
        out_dict: dict[Any, Any] = {}
        for key, item in value.items():
            new, item_changed = _redact_changed(item, secrets)
            changed = changed or item_changed
            out_dict[key] = new
        return (out_dict, True) if changed else (value, False)
    return value, False


def redact_frame(
    frame: Any, raw: str, secrets: tuple[str, ...] | None = None
) -> tuple[str, Any]:
    """Redact one already-parsed JSON-RPC frame.

    Returns ``(wire_text, safe_frame)``. When nothing is replaced the original
    ``raw`` string is returned unchanged — no pointless re-serialization of
    every frame; the substring pre-check avoids walking the object at all when
    no known secret could appear.
    """
    if secrets is None:
        secrets = collect_secret_values()
    if not secrets or not any(needle in raw for secret in secrets for needle in _encodings(secret)):
        return raw, frame
    safe, changed = _redact_changed(frame, secrets)
    if not changed:
        return raw, frame
    return json_codec.dump_text(safe), safe


def redact_json_line(line: str, secrets: tuple[str, ...] | None = None) -> str:
    """Redact one NDJSON line. Falls back to raw substring replace."""
    if not line:
        return line
    if secrets is None:
        secrets = collect_secret_values()
    if not secrets:
        return line
    stripped = line.strip()
    if stripped.startswith("{") or stripped.startswith("["):
        try:
            parsed = json_codec.loads(stripped)
        except json.JSONDecodeError:
            return redact_text(line, secrets)
        return json_codec.dump_text(redact_obj(parsed, secrets))
    return redact_text(line, secrets)
