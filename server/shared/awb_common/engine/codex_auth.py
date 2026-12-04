"""Platform engine auth for Codex: shared ChatGPT subscription vs gateway.

Subscription mode, end to end (方案 ``docs/plans/Codex订阅模式接入待办.md`` S1–S4):

1. **Source.** Ops runs ``codex login`` once on the physical host and mounts that
   whole ``~/.codex`` read-write at ``login_dir()`` (default ``/codex-login``;
   without a mount, a node upgraded from the manual-import era keeps using the
   credential it had — see ``_migrated_login_dir``).
   The mounted ``auth.json`` is the only copy: the node re-reads it every time
   and never keeps one of its own. Whole directory, never a single-file bind —
   codex rewrites ``auth.json`` by rename, which a file bind would pin to the old
   inode (same as ``~/.claude``).
2. **Renewal is codex's job.** ``refresh()`` starts a short-lived
   ``codex app-server`` *on the login dir itself*, as the owner of that dir, and
   asks ``account/read {refreshToken: true}``; codex runs its own refresh flow
   and writes the file back. Success is judged only by the access token
   changing. Running as the owner (not root) keeps every file codex touches in
   that dir readable by the host CLI.
   Pool accounts (``subscription_pool``) are more login dirs of the same shape,
   ``<login dir>/kwork-accounts/<name>/``; every function that touches one login takes an
   ``account`` (default ``default`` = the mount above).
3. **Hand-off.** Operator daemons never see this dir. They get the access token
   over JSON-RPC (``account/login/start {type: "chatgptAuthTokens"}``) and come
   back via ``account/chatgptAuthTokens/refresh`` on a 401 — see ``codex_host``.
   In that mode codex writes no ``auth.json`` into ``$CODEX_HOME``.
4. **Egress.** ``provider_config_overrides`` pins ``chatgpt_base_url`` /
   ``openai_base_url`` as session flags, which beat anything the operator writes
   into their own ``config.toml``.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from awb_common import json_codec
from awb_common.engine import ENGINE_CODEX, engine_auth, subscription_pool
from awb_common.engine.subscription_pool import PRIMARY

log = logging.getLogger("awb.codex_auth")

MODE_SUBSCRIPTION = engine_auth.MODE_SUBSCRIPTION  # same mode value, per-engine setting

LOGIN_DIR_ENV = "AWB_CODEX_LOGIN_DIR"
DEFAULT_LOGIN_DIR = "/codex-login"
CHATGPT_BASE_URL = "https://chatgpt.com/backend-api/"
OPENAI_BASE_URL = "https://chatgpt.com/backend-api/codex"
#: A daemon is never handed a token that dies sooner than this.
MIN_VALID_SEC = 3600
#: How often the node checks the login on its own (``renew_if_expiring``). Must stay
#: well inside ``MIN_VALID_SEC`` minus codex CLI's own 5-minute renewal window.
RENEW_CHECK_SEC = 300.0
CLI_TIMEOUT_SEC = 30.0
USAGE_CACHE_TTL_SEC = 180.0
USAGE_FAIL_BACKOFF_SEC = 300.0
#: 窗口已过重置点时缓存提前作废，但上游刚重置那会儿可能还回旧周期的数 —— 所有
#: operator 共用这份缓存，重取至少隔这么久，免得每个桌面每分钟都起一个 codex 进程。
USAGE_RESET_RECHECK_SEC = 30.0
DEFAULT_CODEX_BIN = "/opt/awb/codex/packages/standalone/current/codex"


def _codex_auth_root() -> Path:
    """Platform-side state root under ``AWB_DATA_DIR`` (the mounted volume, so it
    survives redeploys). Root-owned, outside every operator tree."""
    root = (os.environ.get("AWB_DATA_DIR") or "").strip()
    return (Path(root) if root else Path("./data")) / "codex-auth"


STATE_DIR = _codex_auth_root()


class CodexAuthError(RuntimeError):
    def __init__(self, message: str, code: str = "codex_auth_error") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


def _ensure_state_dir() -> Path:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    try:
        os.chown(STATE_DIR, 0, 0)
        os.chmod(STATE_DIR, 0o700)
    except OSError as e:  # pragma: no cover - host dependent
        log.warning("codex auth state dir hardening failed: %s", e)
    return STATE_DIR


def _atomic_write(path: Path, content: str, *, uid: int, gid: int, mode: int) -> None:
    """tmp + rename, owner/mode set on the tmp file so the final path is never
    observable with a wrong owner/mode."""
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        tmp.write_text(content, encoding="utf-8")
        os.chown(tmp, uid, gid)
        os.chmod(tmp, mode)
        tmp.replace(path)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


#: Gateway-mode provider id; arbitrary key that only has to match ``model_provider``.
GATEWAY_PROVIDER_ID = "awbgw"
#: Subscription-mode provider. ``openai`` is a reserved built-in id: we select it,
#: never redefine it (codex rejects a config that does).
SUBSCRIPTION_PROVIDER_ID = "openai"


def provider_config_overrides(
    *,
    mode: str,
    gateway_base_url: str | None,
) -> list[tuple[str, str]]:
    """``(key, toml_value)`` pairs pinning the outbound endpoint, for ``-c``.

    ``config.toml`` is operator-writable (plugins and hook trust live there), so
    the egress gate is the ``sessionFlags`` config layer instead: it sits above
    the user layer and survives ``config/batchWrite`` reloads. Measured: eight
    hostile ``config.toml`` variants in gateway mode, and in subscription mode a
    config pointing ``chatgpt_base_url`` / ``openai_base_url`` at a local
    listener — with these flags the listener got zero requests (方案 E5/E6).
    """
    if mode == MODE_SUBSCRIPTION:
        return [
            ("model_provider", SUBSCRIPTION_PROVIDER_ID),
            ("chatgpt_base_url", CHATGPT_BASE_URL),
            ("openai_base_url", OPENAI_BASE_URL),
        ]
    if not gateway_base_url:
        raise CodexAuthError(
            "gateway_base_url required to pin the codex provider",
            "codex_gateway_url_missing",
        )
    return [
        ("model_provider", GATEWAY_PROVIDER_ID),
        (f"model_providers.{GATEWAY_PROVIDER_ID}.name", "AWB Gateway"),
        (f"model_providers.{GATEWAY_PROVIDER_ID}.base_url", f"{gateway_base_url}/v1"),
        (f"model_providers.{GATEWAY_PROVIDER_ID}.wire_api", "responses"),
        (f"model_providers.{GATEWAY_PROVIDER_ID}.env_key", "XDT_CODEX_API_KEY"),
    ]


# ── The mounted host login ────────────────────────────────────────────────


def login_dir(account: str = PRIMARY) -> Path:
    """Where the platform's codex login lives: ``$AWB_CODEX_LOGIN_DIR``, else the
    ``/codex-login`` mount, else (no mount) the node-local dir an upgrade migrated
    the old manually-imported credential into. Pool accounts live in the pool dir."""
    if account != PRIMARY:
        return subscription_pool.account_dir(ENGINE_CODEX, account)
    configured = (os.environ.get(LOGIN_DIR_ENV) or "").strip()
    if configured:
        return Path(configured)
    if Path(DEFAULT_LOGIN_DIR).is_dir():
        return Path(DEFAULT_LOGIN_DIR)
    return _migrated_login_dir()


#: Before the mount, ops imported the ChatGPT credential by hand into this file and
#: the node derived a per-operator ``<operator>.auth.json`` next to it.
_LEGACY_SECRET_NAME = "_platform_chatgpt_oauth.json"
_legacy_checked = False


def _migrated_login_dir() -> Path:
    """Node-local login dir, seeded once from the legacy imported credential so a
    node that ran Codex subscription before the upgrade keeps working without a
    mount. Root-owned; codex renews it in place like a mounted one."""
    global _legacy_checked
    target = STATE_DIR.parent / "codex-login"
    if _legacy_checked:
        return target
    _legacy_checked = True
    try:
        for derived in STATE_DIR.glob("*.auth.json"):
            derived.unlink()  # per-operator copies: nothing reads them any more
        legacy = STATE_DIR / _LEGACY_SECRET_NAME
        if (target / "auth.json").exists() or not legacy.is_file():
            return target
        raw = json_codec.loads(legacy.read_text(encoding="utf-8"))
        oauth = raw.get("oauth", raw) if isinstance(raw, dict) else {}
        tokens = {
            "id_token": oauth.get("idToken"),
            "access_token": oauth.get("accessToken"),
            "refresh_token": oauth.get("refreshToken"),
            "account_id": oauth.get("accountId"),
        }
        if not all(tokens.values()):
            log.error("legacy codex credential is incomplete (%s); not migrated", sorted(k for k, v in tokens.items() if not v))
            return target
        target.mkdir(mode=0o700, parents=True, exist_ok=True)
        _atomic_write(
            target / "auth.json",
            json_codec.dump_text({"auth_mode": "chatgpt", "OPENAI_API_KEY": None, "tokens": tokens, "last_refresh": None}),
            uid=0,
            gid=0,
            mode=0o600,
        )
        legacy.unlink()
        log.info("migrated legacy codex credential into %s", target)
    except (OSError, ValueError) as e:
        log.error("legacy codex credential migration failed: %s", e)
    return target


def auth_json_path(account: str = PRIMARY) -> Path:
    return login_dir(account) / "auth.json"


def _fingerprint(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]


def _jwt_claims(token: str | None) -> dict[str, Any]:
    """Unverified JWT payload — local bookkeeping only (expiry, plan), never an
    authorization decision; the token came from codex's own login."""
    if not token or token.count(".") != 2:
        return {}
    try:
        part = token.split(".")[1]
        data = json_codec.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
    except Exception:  # noqa: BLE001
        return {}
    return data if isinstance(data, dict) else {}


def read_login(account: str = PRIMARY) -> dict[str, Any] | None:
    """The mounted login as ``{accessToken, accountId, planType, expiresAt}``
    (``expiresAt`` in epoch ms), or None when absent / unusable."""
    try:
        data = json_codec.loads(auth_json_path(account).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    tokens = data.get("tokens") if isinstance(data, dict) else None
    if not isinstance(tokens, dict):
        return None
    access = str(tokens.get("access_token") or "").strip()
    account = str(tokens.get("account_id") or "").strip()
    if not access or not account:
        return None
    claims = _jwt_claims(access)
    auth_claims = claims.get("https://api.openai.com/auth")
    plan = auth_claims.get("chatgpt_plan_type") if isinstance(auth_claims, dict) else None
    exp = claims.get("exp")
    return {
        "accessToken": access,
        "accountId": account,
        "planType": plan if isinstance(plan, str) and plan else None,
        "expiresAt": int(exp) * 1000 if isinstance(exp, (int, float)) else None,
    }


def secret_values() -> list[str]:
    """Every token string in every pool account's auth.json, for output redaction."""
    out: list[str] = []
    for account in subscription_pool.accounts(ENGINE_CODEX):
        try:
            data = json_codec.loads(auth_json_path(account).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        tokens = data.get("tokens") if isinstance(data, dict) else None
        if isinstance(tokens, dict):
            out += [str(tokens[k]) for k in ("access_token", "refresh_token", "id_token") if tokens.get(k)]
    return out


def hosted_tokens(login: dict[str, Any]) -> dict[str, Any]:
    """Payload shared by ``account/login/start`` and the refresh reply."""
    return {
        "accessToken": login["accessToken"],
        "chatgptAccountId": login["accountId"],
        "chatgptPlanType": login.get("planType"),
    }


def _expiring(login: dict[str, Any], min_valid_sec: float) -> bool:
    exp = login.get("expiresAt")
    return isinstance(exp, int) and exp - time.time() * 1000 < min_valid_sec * 1000


def current_login(account: str = PRIMARY) -> dict[str, Any]:
    """Login good for at least ``MIN_VALID_SEC``; renews first when it is not.

    Raises when there is no login at all — a daemon must never come up
    without an identity (fail closed)."""
    login = read_login(account)
    if login is None:
        raise CodexAuthError(
            f"Codex 订阅模式已启用，但节点上没有可用的 ChatGPT 登录（{auth_json_path(account)}）",
            "codex_subscription_not_configured",
        )
    if _expiring(login, MIN_VALID_SEC):
        return refresh(stale_access_token=login["accessToken"], account=account) or login
    return login


_refresh_locks: dict[str, threading.Lock] = {}
_refresh_locks_guard = threading.Lock()


def _refresh_lock(account: str) -> threading.Lock:
    with _refresh_locks_guard:
        return _refresh_locks.setdefault(account, threading.Lock())


def refresh(*, stale_access_token: str | None, account: str = PRIMARY) -> dict[str, Any] | None:
    """Renew the mounted login via codex itself; None when that failed.

    ``stale_access_token`` is the token the caller knows to be bad. If the file
    already holds a different one (someone renewed while we waited, or the caller
    was just moved to this account), that one is returned without another round
    trip."""
    with _refresh_lock(account):
        before = read_login(account)
        if before is None:
            return None
        if stale_access_token and before["accessToken"] != stale_access_token:
            return before
        try:
            run_login_app_server([("account/read", {"refreshToken": True})], account=account)
        except CodexAuthError as e:
            # Lost the rotation to the host CLI? Its new login is in the file anyway.
            log.error("codex login refresh failed (account=%s): %s", account, e)
        after = read_login(account)
        if after is None or after["accessToken"] == before["accessToken"]:
            log.error("codex login refresh did not rotate the access token")
            return None
        log.info(
            "codex login refreshed (account=%s, %s -> %s)",
            account,
            _fingerprint(before["accessToken"]),
            _fingerprint(after["accessToken"]),
        )
        clear_usage_cache(account)
        return after


def renew_if_expiring() -> None:
    """Renew the login once it drops under ``MIN_VALID_SEC``, without waiting for
    a session to ask. Called every ``RENEW_CHECK_SEC`` while Codex is in
    subscription mode.

    Codex CLI on the physical host renews only in the last 5 minutes and re-reads
    ``auth.json`` first; with the node always rotating ~an hour earlier, the host
    CLI finds a fresh token and never spends the refresh token itself, so the two
    never race one rotation (codex honors no cross-process lock to make them take
    turns, unlike Claude's ``.oauth_refresh.lock``). Every pool account."""
    for account in subscription_pool.accounts(ENGINE_CODEX):
        login = read_login(account)
        if login is not None and _expiring(login, MIN_VALID_SEC):
            refresh(stale_access_token=login["accessToken"], account=account)


def _codex_bin() -> str:
    return (os.environ.get("AWB_CODEX_BIN") or "").strip() or DEFAULT_CODEX_BIN


def run_login_app_server(
    calls: list[tuple[str, Any]], *, timeout: float = CLI_TIMEOUT_SEC, account: str = PRIMARY
) -> list[Any]:
    """Run one short-lived ``codex app-server`` (stdio) on the mounted login dir
    and return each call's ``result``. Raises ``CodexAuthError`` on any error.

    Runs as the owner of the login dir so files codex writes there stay usable by
    the host CLI. Egress is pinned like an operator daemon's."""
    home = login_dir(account)
    try:
        st = home.stat()
    except OSError as e:
        raise CodexAuthError(f"Codex 登录目录不可用：{home}（{e}）", "codex_login_dir_missing") from e
    cmd = [_codex_bin(), "app-server"]
    for key, value in provider_config_overrides(mode=MODE_SUBSCRIPTION, gateway_base_url=None):
        cmd += ["-c", f"{key}={json.dumps(value)}"]
    if os.geteuid() == 0 and st.st_uid != 0:
        cmd = ["setpriv", f"--reuid={st.st_uid}", f"--regid={st.st_gid}", "--clear-groups", "--", *cmd]
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(home), "CODEX_HOME": str(home)}
    requests = [
        {"id": 0, "method": "initialize", "params": {"clientInfo": {"name": "awb-node", "version": "1"}}},
        {"method": "initialized"},
        *({"id": i, "method": m, "params": p} for i, (m, p) in enumerate(calls, 1)),
    ]
    proc = subprocess.Popen(
        cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, text=True
    )
    results: dict[int, Any] = {}
    timer = threading.Timer(timeout, proc.kill)
    timer.start()
    try:
        assert proc.stdin is not None and proc.stdout is not None
        # One request at a time: ``account/read {refreshToken}`` must finish
        # (and write auth.json) before anything after it reads the account.
        for req in requests:
            proc.stdin.write(json_codec.dump_text(req) + "\n")
            proc.stdin.flush()
            if "id" not in req:
                continue
            while True:
                line = proc.stdout.readline()
                if not line:
                    raise CodexAuthError(f"codex app-server exited before answering {req['method']}", "codex_cli_failed")
                try:
                    frame = json_codec.loads(line)
                except ValueError:
                    continue
                if not isinstance(frame, dict) or "method" in frame or frame.get("id") != req["id"]:
                    continue
                if "error" in frame:
                    err = frame["error"]
                    message = err.get("message") if isinstance(err, dict) else str(err)
                    raise CodexAuthError(f"codex {req['method']} failed: {message}", "codex_cli_failed")
                results[req["id"]] = frame.get("result")
                break
    except OSError as e:
        raise CodexAuthError(f"codex app-server unavailable: {e}", "codex_cli_failed") from e
    finally:
        timer.cancel()
        try:
            proc.kill()
            proc.wait(timeout=5)
        except Exception:  # noqa: BLE001
            pass
    return [results[i] for i in range(1, len(calls) + 1)]


# ── Admin-facing status / verify / clear ─────────────────────────────────


def _probe_login_dir(account: str = PRIMARY) -> dict[str, Any]:
    home = login_dir(account)
    if not home.is_dir():
        return {"mounted": False, "path": str(home), "writable": False, "reason": None}
    try:
        st = home.stat()
    except OSError as e:
        return {"mounted": True, "path": str(home), "writable": False, "reason": str(e)}
    writable = os.access(home, os.W_OK) and (st.st_mode & 0o200 != 0)
    return {
        "mounted": True,
        "path": str(home),
        "writable": writable,
        "reason": None if writable else "Codex 登录目录不可写；续期要写回 auth.json，请读写挂载，不要用 :ro",
    }


def public_subscription_meta(login: dict[str, Any] | None) -> dict[str, Any]:
    store = _probe_login_dir()
    if not login:
        return {
            "configured": False,
            "account_id": None,
            "plan_type": None,
            "expires_at": None,
            "token_fingerprint": None,
            "source": None,
            "host_store": store,
        }
    return {
        "configured": True,
        "account_id": login["accountId"],
        "plan_type": login.get("planType"),
        "expires_at": login.get("expiresAt"),
        "token_fingerprint": _fingerprint(login["accessToken"]),
        "source": "host_codex_login",
        "host_store": store,
    }


def status() -> dict[str, Any]:
    """Codex slice of engine auth status (``codex_status`` / admin cards)."""
    mode = engine_auth.get_mode(ENGINE_CODEX)
    meta = public_subscription_meta(read_login())
    if mode != MODE_SUBSCRIPTION:
        return {"mode": mode, "ready": True, "subscription": meta}
    return {"mode": mode, "ready": bool(meta["configured"] and meta["host_store"]["writable"]), "subscription": meta}


def verify() -> dict[str, Any]:
    """Real probe: ask codex for the account and its rate limits (first usable pool account)."""
    pool_account = subscription_pool.first_usable(ENGINE_CODEX)
    if read_login(pool_account) is None:
        return {"ok": False, "kind": "subscription", "detail": f"no login at {auth_json_path(pool_account)}"}
    try:
        account, limits = run_login_app_server(
            [("account/read", {}), ("account/rateLimits/read", None)], account=pool_account
        )
    except CodexAuthError as e:
        return {"ok": False, "kind": "subscription", "detail": e.message}
    acct = account.get("account") if isinstance(account, dict) else None
    plan = acct.get("planType") if isinstance(acct, dict) else None
    _store_usage(limits, pool_account)
    return {
        "ok": isinstance(acct, dict) and acct.get("type") == "chatgpt",
        "kind": "subscription",
        "detail": f"chatgpt account, plan={plan}",
        "plan_type": plan,
        "usage": usage_from_rate_limits(limits),
    }


def clear() -> None:
    """Remove the ``default`` login (``auth.json``); pool accounts are removed on the host."""
    try:
        auth_json_path().unlink()
    except FileNotFoundError:
        pass
    clear_usage_cache(PRIMARY)


# ── Subscription usage (rate limits) ─────────────────────────────────────

_usage_lock = threading.Lock()
#: account → (存入时刻 monotonic, 余量)
_usage_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_usage_fail_until: dict[str, float] = {}


def clear_usage_cache(account: str | None = None) -> None:
    """清一个账号的余量缓存；不给账号就全清。"""
    with _usage_lock:
        if account is None:
            _usage_cache.clear()
            _usage_fail_until.clear()
        else:
            _usage_cache.pop(account, None)
            _usage_fail_until.pop(account, None)


def usage_from_rate_limits(raw: Any) -> dict[str, Any] | None:
    """``account/rateLimits/read`` → the ``wham/usage`` shape the desktop parses."""
    limits = raw.get("rateLimits") if isinstance(raw, dict) else None
    if not isinstance(limits, dict):
        return None

    def window(w: Any) -> dict[str, Any] | None:
        if not isinstance(w, dict) or not isinstance(w.get("usedPercent"), (int, float)):
            return None
        mins = w.get("windowDurationMins")
        return {
            "used_percent": w["usedPercent"],
            "limit_window_seconds": int(mins) * 60 if isinstance(mins, (int, float)) else None,
            "reset_at": w.get("resetsAt"),
        }

    credits = limits.get("credits")
    return {
        "rate_limit": {
            "limit_reached": bool(limits.get("rateLimitReachedType")),
            "primary_window": window(limits.get("primary")),
            "secondary_window": window(limits.get("secondary")),
        },
        "plan_type": limits.get("planType"),
        "credits": {
            "balance": credits.get("balance"),
            "has_credits": credits.get("hasCredits"),
            "unlimited": credits.get("unlimited"),
        }
        if isinstance(credits, dict)
        else None,
    }


def _store_usage(raw: Any, account: str = PRIMARY) -> None:
    usage = usage_from_rate_limits(raw)
    if usage is not None:
        with _usage_lock:
            usage["collected_at"] = int(time.time())
            _usage_cache[account] = (time.monotonic(), usage)
            _usage_fail_until.pop(account, None)


def _window_reset_passed(usage: dict[str, Any]) -> bool:
    """Some window in the cached snapshot has already rolled over. Its numbers belong
    to the previous period, so the desktop would keep showing 「重置中」 until the
    TTL ran out."""
    limits = usage.get("rate_limit") or {}
    now = time.time()
    return any(
        isinstance(w, dict) and isinstance(w.get("reset_at"), (int, float)) and w["reset_at"] <= now
        for w in (limits.get("primary_window"), limits.get("secondary_window"))
    )


def cached_usage_snapshot(account: str = PRIMARY) -> dict[str, Any] | None:
    """Cached subscription usage only — never spawns codex; None when nothing is cached.

    The token quota gate and the pool's account choice sit on hot paths and only
    ride on the cache the desktop's periodic poll and the node's pool refresh fill.
    """
    with _usage_lock:
        entry = _usage_cache.get(account)
    return entry[1] if entry is not None else None


def usage_snapshot(account: str = PRIMARY, *, force: bool = False) -> dict[str, Any] | None:
    """Cached subscription usage (180 s, or until a window resets); None while unavailable."""
    with _usage_lock:
        entry = _usage_cache.get(account)
        age = time.monotonic() - entry[0] if entry is not None else None
        if not force and account not in _usage_fail_until and entry is not None and age is not None and age < USAGE_CACHE_TTL_SEC and (
            age < USAGE_RESET_RECHECK_SEC or not _window_reset_passed(entry[1])
        ):
            return entry[1]
        if not force and time.monotonic() < _usage_fail_until.get(account, 0.0):
            return {**entry[1], "stale": True} if entry else None
    if read_login(account) is None:
        return None
    try:
        (raw,) = run_login_app_server([("account/rateLimits/read", None)], account=account)
        if usage_from_rate_limits(raw) is None:
            raise CodexAuthError("invalid rate limits response")
    except CodexAuthError as e:
        log.warning("codex usage read failed (account=%s): %s", account, e)
        with _usage_lock:
            _usage_fail_until[account] = time.monotonic() + USAGE_FAIL_BACKOFF_SEC
            entry = _usage_cache.get(account)
        return {**entry[1], "stale": True} if entry else None
    _store_usage(raw, account)
    return cached_usage_snapshot(account)


def model_list() -> list[dict[str, Any]]:
    """Official subscription model catalog (``model/list``), visible entries only."""
    (raw,) = run_login_app_server([("model/list", {})], account=subscription_pool.first_usable(ENGINE_CODEX))
    data = raw.get("data") if isinstance(raw, dict) else None
    return [m for m in data if isinstance(m, dict) and not m.get("hidden")] if isinstance(data, list) else []
