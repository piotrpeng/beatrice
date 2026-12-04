"""Platform engine auth: gateway (lab) vs shared Claude subscription.

Mode is runtime-switchable from Admin Web. Subscription credentials use the
same claudeAiOauth shape as Claude Code (access + refresh + scopes).

Login and credential ownership are on the **Execution Node process filesystem**
(the container's `/root/.claude` after mounting the Docker host login directory).
This is not the operator laptop, and not an unmounted Docker-host home path.

Gateway children talk to the lab key via the local gateway proxy.
Subscription children receive CLAUDE_CODE_OAUTH_* access env (never the
refresh token) and talk to api.anthropic.com directly — no local/lab proxy.

Several logins can share one node (``subscription_pool``): ``default`` is the
mounted ``~/.claude`` / platform copy above, every other account is a pool dir
``~/.claude/kwork-accounts/<name>/.credentials.json``. Everything that touches one login
(read, write-back, refresh lock, proactive renewal, usage cache) takes an
``account``; the defaults mean ``default``.

Access-token lifetime is owned here, matching Cindy's host refresher:
spawn injects the current access token without waiting; mid-turn 401s call
``refresh_access_token(stale_token=...)`` on loopback and retry the same turn.
"""

from __future__ import annotations

import errno
import hashlib
import json
import logging
import os
import re
import subprocess
import unicodedata
import hmac
import secrets
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from awb_common import json_codec
from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, subscription_pool
from awb_common.engine.subscription_pool import PRIMARY

log = logging.getLogger("awb.engine_auth")

MODE_GATEWAY = "gateway"
MODE_SUBSCRIPTION = "claude_subscription"
VALID_MODES = (MODE_GATEWAY, MODE_SUBSCRIPTION)

# 认证模式按引擎各存一份：Claude 与 Codex 可以一个走订阅、一个走网关。
#
# ``engine_auth.mode`` 是 **Claude** 那一份，库里存量就是这个键名，不改名；
# Codex 那份用 ``engine_auth.mode.codex``。
SETTING_MODE_KEY = "engine_auth.mode"
SETTING_CODEX_MODE_KEY = "engine_auth.mode.codex"


def mode_key(engine: str = ENGINE_CLAUDE) -> str:
    """这个引擎的认证模式存在哪个 key。"""
    return SETTING_CODEX_MODE_KEY if engine == ENGINE_CODEX else SETTING_MODE_KEY

# Align with Cindy / Claude Code prod OAuth client.
CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
CLAUDE_OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
REFRESH_SKEW_MS = 5 * 60 * 1000
REFRESH_TIMEOUT_SEC = 10.0
PROACTIVE_MIN_DELAY_SEC = 30.0

# 刷新委托给官方 CLI。生产实测:自己拼的 HTTP 请求(Python urllib / 裸 Node fetch /
# curl 三者表现一致)被 token 端点的边缘防护拒掉,而同机、同账号、同一枚 token、
# 同一出口 IP 下官方 claude CLI 刷得动。协议层已逐字对齐仍被拒,说明差异不在我们
# 能构造的请求内容里,因此不再自己发请求:让 CLI 走它自己的续期逻辑写回共享凭证
# 文件,节点只观察 access token 换没换。置 AWB_OAUTH_REFRESH_VIA_CLI=0 退回直发。
REFRESH_VIA_CLI_ENV = "AWB_OAUTH_REFRESH_VIA_CLI"
# 子进程要跑一次真实推理才触发 CLI 内部续期,比一次 HTTP 往返慢。主力是过期前
# 5 分钟的预续期(后台线程,不占会话路径);401 同步回调偶尔超时只是这一轮返回
# None、由 cc 侧重试,不会写坏凭证。
REFRESH_CLI_TIMEOUT_SEC = 20.0
# 触发 CLI 续期的最小代价调用。CLI 独立运行(不带 PROVIDER_MANAGED_BY_HOST)时会
# 自己读凭证、按需刷新、写回同一份文件,这正是宿主 CLI 现在唯一能续上的原因。
REFRESH_CLI_ARGS = ("-p", "ok", "--max-turns", "1")

# 跨进程刷新锁(与宿主 Claude Code / Cindy host refresher 共用,proper-lockfile 语义)。
# refresh token 轮换制:节点与宿主同时刷会互相作废,必须串行;锁名与 stale 判定
# 对齐 cc 自己的 <configDir>/.oauth_refresh.lock。
LOCK_FILENAME = ".oauth_refresh.lock"
LOCK_STALE_MS = 10_000
LOCK_TOUCH_INTERVAL_MS = 4_000
LOCK_RETRY_MAX = 5
LOCK_RETRY_BASE_DELAY_MS = 1_000
LOCK_LOSER_POLL_ATTEMPTS = 6
LOCK_LOSER_POLL_INTERVAL_MS = 0.5

ANTHROPIC_API_BASE = "https://api.anthropic.com"
ANTHROPIC_VERSION = "2023-06-01"
ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20"
CATALOG_TTL_SEC = 300.0
MISSING_CATALOG_LOGIN_TTL_SEC = 30.0
CLAUDE_OAUTH_USAGE_URL = f"{ANTHROPIC_API_BASE}/api/oauth/usage"
CLAUDE_OAUTH_USAGE_TIMEOUT_SEC = 5.0
# 未文档化端点；Cindy / 社区经验 ≥180s 才稳，高频会持续 429。
USAGE_CACHE_TTL_SEC = 180.0
USAGE_BACKOFF_INITIAL_SEC = 5 * 60.0
USAGE_BACKOFF_MAX_SEC = 30 * 60.0
# UA 缺版本会落进激进限流桶；拿不到 claude --version 时用 pin。
FALLBACK_CLAUDE_CODE_VERSION = "2.1.186"

# Fallback only when official /v1/models is unreachable or OAuth is missing.
SUBSCRIPTION_MODELS: list[dict[str, Any]] = [
    {
        "id": "claude-opus-4-6",
        "name": "Claude Opus 4.6",
        "display_name": "Claude Opus 4.6",
        "context_window": 200_000,
        "mode": "chat",
    },
    {
        "id": "claude-sonnet-4-6",
        "name": "Claude Sonnet 4.6",
        "display_name": "Claude Sonnet 4.6",
        "context_window": 200_000,
        "mode": "chat",
    },
    {
        "id": "claude-sonnet-4-5",
        "name": "Claude Sonnet 4.5",
        "display_name": "Claude Sonnet 4.5",
        "context_window": 200_000,
        "mode": "chat",
    },
    {
        "id": "claude-haiku-4-5",
        "name": "Claude Haiku 4.5",
        "display_name": "Claude Haiku 4.5",
        "context_window": 200_000,
        "mode": "chat",
    },
]

_lock = threading.RLock()
_store: Any = None
_data_dir: Path | None = None
_oauth_cache: dict[str, Any] | None = None
_catalog_cache: list[dict[str, Any]] | None = None
_catalog_cache_at: float = 0.0
_catalog_cache_source: str = "static"
_catalog_last_source: str = "static"
_catalog_last_error: str | None = None
_catalog_missing_login_until = 0.0
_proactive_timers: dict[str, threading.Timer] = {}
_refresh_inflight: set[str] = set()
_refresh_cond = threading.Condition(_lock)
_refresh_secret: str | None = None
_issued_refresh_secrets: set[str] = set()
# 同一枚 refresh token 连续被上游拒绝后的冷却(生产实测 token 端点可按来源
# 整段拒绝、回裸 403;无冷却会在故障窗口内对同一枚 token 空砸数千次)。
REFRESH_FAIL_BACKOFF_BASE_SEC = 5.0
REFRESH_FAIL_BACKOFF_MAX_SEC = 300.0
# refresh token → (连续失败次数, 冷却到 time.monotonic())
_refresh_fail: dict[str, tuple[int, float]] = {}
# refresh token 被上游撤销(invalid_grant)= 登录已掉,重试没有意义:冷却一整天。
# 冷却只锁这一枚 token,重新登录换了 refresh token 就立即恢复。
REFRESH_REVOKED_BACKOFF_SEC = 24 * 3600.0
# 上游对某个端点回 401 的 access token:同一枚 token 再打同一个端点只会再 401。
# 键 = (端点, token 指纹),值 = 失效时刻;token 换代(重新登录 / 刷新成功)自然不命中。
REJECTED_TOKEN_TTL_SEC = 3600.0
_rejected_tokens: dict[tuple[str, str], float] = {}
_last_write_error: dict[str, str] = {}
_claude_code_version: str | None = None
_claude_code_version_probed = False


@dataclass
class _UsageState:
    """一个账号的订阅余量缓存（未文档化端点，按账号各自限流退避）。"""

    cache: dict[str, Any] | None = None
    at: float = 0.0
    fingerprint: str | None = None
    in_flight: bool = False
    backoff_until: float = 0.0
    backoff_sec: float = USAGE_BACKOFF_INITIAL_SEC


_usage: dict[str, _UsageState] = {}


@dataclass
class EngineAuthStatus:
    mode: str
    ready: bool
    status: str
    gateway_base: str | None = None
    subscription: dict[str, Any] = field(default_factory=dict)
    error: str | None = None
    #: 账号池（``subscription_pool.overview``）；池里没有额外账号时为空。
    pool: list[dict[str, Any]] = field(default_factory=list)

    def to_public(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "ready": self.ready,
            "status": self.status,
            "gateway_base": self.gateway_base,
            "subscription": self.subscription,
            "error": self.error,
            "modes": list(VALID_MODES),
            "pool": self.pool,
        }


def configure(*, store: Any, data_dir: Path) -> None:
    """Wire Store + data_dir once at process start."""
    global _store, _data_dir
    with _lock:
        _store = store
        _data_dir = Path(data_dir)
        _ensure_secrets_dir()
    _cancel_proactive_renewal()
    _log_authority_probe()


def _ensure_secrets_dir() -> Path:
    if _data_dir is None:
        raise RuntimeError("engine_auth not configured")
    d = _data_dir / "secrets"
    d.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(d, 0o700)
    except OSError:
        pass
    return d


def secrets_path() -> Path:
    return _ensure_secrets_dir() / "claude_subscription.json"


def claude_config_dirs() -> list[Path]:
    """Candidate Claude Code config dirs inside this Node process filesystem.

    Docker production logs in on the physical host, then bind-mounts that
    whole ``~/.claude`` directory into the container (typically
    ``/root/.claude``). Scanning never walks the Docker host home unless it
    is mounted here.

    Order:
    1. CLAUDE_CONFIG_DIR (explicit)
    2. $HOME/.claude for current process (container often root → /root/.claude)
    3. Common service homes (/root, /home/awb, /home/claude)
    """
    out: list[Path] = []
    seen: set[str] = set()

    def add(p: Path | None) -> None:
        if p is None:
            return
        try:
            key = str(p.resolve())
        except OSError:
            key = str(p)
        if key in seen:
            return
        seen.add(key)
        out.append(p)

    env_dir = (os.environ.get("CLAUDE_CONFIG_DIR") or "").strip()
    if env_dir:
        add(Path(env_dir))
    home = (os.environ.get("HOME") or "").strip()
    if home:
        add(Path(home) / ".claude")
    for base in ("/root", "/home/awb", "/home/claude"):
        add(Path(base) / ".claude")
    return out


def primary_config_dir() -> Path | None:
    """``default`` 账号的 Claude 配置目录（挂进来的 ``~/.claude``）；账号池放在它下面。

    已经有登录文件就是它所在的目录，否则取第一个存在的候选目录；都没有返回 None。
    """
    blob = _host_credential_blob_path()
    if blob is not None:
        return blob.parent
    for d in claude_config_dirs():
        try:
            if d.is_dir():
                return d
        except OSError:
            continue
    return None


def host_credentials_candidates() -> list[Path]:
    """Paths Claude Code may write after `claude auth login` on this host."""
    paths: list[Path] = []
    for d in claude_config_dirs():
        paths.append(d / ".credentials.json")
        paths.append(d / "credentials.json")
    return paths


class _OAuthLockHandle:
    """Cross-process refresh lock: mkdir = held, stale → claimable, touch keeps alive."""

    __slots__ = ("_path", "_ino", "_touch_stop", "_compromised")

    def __init__(self, path: Path) -> None:
        self._path = path
        self._ino: int | None = None
        try:
            self._ino = path.stat().st_ino
        except OSError:
            pass
        self._compromised = False
        self._touch_stop = threading.Event()
        thread = threading.Thread(
            target=self._touch_loop,
            name="awb-oauth-lock-touch",
            daemon=True,
        )
        thread.start()

    def _touch_loop(self) -> None:
        while not self._touch_stop.wait(LOCK_TOUCH_INTERVAL_MS / 1000.0):
            try:
                st = self._path.stat()
                if self._ino is not None and st.st_ino != self._ino:
                    self._compromised = True
                    return
                now = time.time()
                os.utime(self._path, (now, now))
            except OSError:
                self._compromised = True
                return

    def is_compromised(self) -> bool:
        return self._compromised

    def release(self) -> None:
        self._touch_stop.set()
        if self._compromised:
            return
        try:
            st = self._path.stat()
            if self._ino is not None and st.st_ino != self._ino:
                return
            self._path.rmdir()
        except OSError:
            pass


def _try_acquire_lock_once(lock_dir: Path) -> bool:
    p = lock_dir / LOCK_FILENAME
    try:
        p.mkdir()
        return True
    except FileExistsError:
        pass
    except OSError:
        return False
    try:
        st = p.stat()
    except OSError:
        return False
    if time.time() * 1000 - st.st_mtime * 1000 <= LOCK_STALE_MS:
        return False  # healthy holder is refreshing
    # Stale lock takeover: rename claims atomically, compare mtime on the tomb.
    tomb = lock_dir / f".oauth_refresh.stale-{os.getpid()}-{time.time_ns():x}"
    try:
        os.rename(p, tomb)
    except OSError:
        return False
    claimed = None
    try:
        claimed = tomb.stat()
    except OSError:
        claimed = None
    if claimed is None or claimed.st_mtime != st.st_mtime:
        # Claimed a healthy lock rebuilt in between — give it back.
        try:
            os.rename(tomb, p)
        except OSError:
            pass
        return False
    try:
        tomb.rmdir()
    except OSError:
        pass
    try:
        p.mkdir()
        return True
    except OSError:
        return False


def _acquire_oauth_lock(account: str) -> _OAuthLockHandle | None:
    """Lock the authoritative credential store against concurrent refreshers.

    Lock dir is the same directory as the authoritative credential file, so the
    host Claude Code and this Node share one lock (proper-lockfile semantics).
    """
    lock_dir = _authority_path(account).parent
    try:
        lock_dir.mkdir(parents=True, exist_ok=True)
    except OSError:
        return None
    for attempt in range(LOCK_RETRY_MAX + 1):
        if _try_acquire_lock_once(lock_dir):
            return _OAuthLockHandle(lock_dir / LOCK_FILENAME)
        if attempt < LOCK_RETRY_MAX:
            time.sleep(LOCK_RETRY_BASE_DELAY_MS / 1000.0 + attempt * 0.25)
    log.warning("oauth refresh lock acquire timed out (holder still refreshing)")
    return None


def read_host_claude_oauth() -> tuple[dict[str, Any] | None, Path | None, str | None]:
    """Read claudeAiOauth from host Claude login store. No manual paste.

    Returns (oauth, path, error).
    """
    tried: list[str] = []
    inaccessible: list[str] = []
    for path in host_credentials_candidates():
        tried.append(str(path))
        try:
            if not path.is_file():
                continue
        except OSError as error:
            inaccessible.append(f"{path}: {error}")
            continue
        try:
            text = path.read_text(encoding="utf-8").strip()
            if not text:
                continue
            data = json_codec.loads(text)
        except (OSError, json.JSONDecodeError) as e:
            log.warning("host claude credentials unreadable %s: %s", path, e)
            continue
        try:
            oauth = _normalize_oauth(data)
        except ValueError as e:
            log.warning("host claude credentials invalid %s: %s", path, e)
            continue
        return oauth, path, None
    detail = (
        "节点进程内未找到 Claude 登录文件。"
        "同步只扫描容器内路径，默认看不见 Docker 宿主机家目录。"
        "请把物理机登录目录整目录挂到容器 /root/.claude 后再同步。"
        " tried: " + ", ".join(tried)
    )
    if inaccessible:
        detail += "; inaccessible: " + "; ".join(inaccessible)
    return None, None, detail


def sync_from_host_login(*, actor: str = "admin") -> dict[str, Any]:
    """Copy host Claude login (claudeAiOauth) into platform secret store."""
    oauth, path, err = read_host_claude_oauth()
    if not oauth:
        raise ValueError(err or "host Claude login not found")
    meta = save_oauth(oauth, actor=actor)
    meta["source"] = "host_claude_login"
    meta["host_path"] = str(path) if path else None
    return meta


def get_mode(engine: str = ENGINE_CLAUDE, *, store: Any = None) -> str:
    """这个引擎当前的认证模式。

    ``engine`` 缺省 claude：现有调用方大多就是 Claude 语义（Claude 目录、Claude
    单次补全、Claude 子进程 env），不传参数时行为与改动前一致。``store`` 给已经
    手握 Store 的调用方（记账），缺省用 :func:`configure` 注入的那个。
    """
    key = mode_key(engine)
    raw = None
    st = store if store is not None else _store
    if st is not None:
        try:
            raw = st.get_platform_setting(key)
        except Exception as e:  # noqa: BLE001
            log.warning("read %s failed: %s", key, e)
    if isinstance(raw, dict):
        raw = raw.get("mode")
    mode = str(raw or MODE_GATEWAY).strip().lower()
    if mode not in VALID_MODES:
        return MODE_GATEWAY
    return mode


def get_modes() -> dict[str, str]:
    """两个引擎当前的认证模式，按引擎各一份。"""
    from awb_common.engine import VALID_ENGINES

    return {engine: get_mode(engine) for engine in VALID_ENGINES}


def invalidate_subscription_catalog_cache() -> None:
    """Drop in-process Anthropic catalog so a mode switch cannot reuse it."""
    global _catalog_cache, _catalog_cache_at, _catalog_cache_source
    global _catalog_last_source, _catalog_last_error
    with _lock:
        _catalog_cache = None
        _catalog_cache_at = 0.0
        _catalog_cache_source = "static"
        _catalog_last_source = "static"
        _catalog_last_error = None
    _clear_usage_cache()


def set_mode(mode: str, *, engine: str = ENGINE_CLAUDE, actor: str = "admin") -> str:
    """写这个引擎的认证模式。engine 缺省 claude（既有调用方行为）。

    切一个引擎的模式不该动另一个 —— 这正是「Claude 走订阅、Codex 走网关」能同时
    成立的原因。
    """
    mode = str(mode or "").strip().lower()
    if mode not in VALID_MODES:
        raise ValueError(f"mode must be one of {VALID_MODES}")
    if engine not in (ENGINE_CLAUDE, ENGINE_CODEX):
        raise ValueError(f"unknown engine: {engine!r}")
    if _store is None:
        raise RuntimeError("engine_auth store not configured")
    _store.set_platform_setting(mode_key(engine), {"mode": mode}, updated_by=actor)
    from awb_common.engine import models as modelsmod

    modelsmod.invalidate_model_catalogs()
    if engine == ENGINE_CODEX:
        from awb_common.engine import codex_auth

        # 个人额度的 5 小时窗口会借这份缓存对齐；切走订阅后不能再拿旧窗口顶上。
        codex_auth.clear_usage_cache()
    return mode


def _fingerprint(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]


def _mark_rejected(endpoint: str, token: str) -> None:
    now = time.monotonic()
    with _lock:
        for key in [k for k, until in _rejected_tokens.items() if until <= now]:
            del _rejected_tokens[key]
        _rejected_tokens[(endpoint, _fingerprint(token))] = now + REJECTED_TOKEN_TTL_SEC


def _is_rejected(endpoint: str, token: str) -> bool:
    with _lock:
        until = _rejected_tokens.get((endpoint, _fingerprint(token)))
    return until is not None and time.monotonic() < until


def _normalize_oauth(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("oauth payload must be an object")
    # Accept desktop blob wrapper or bare claudeAiOauth.
    if "claudeAiOauth" in raw and isinstance(raw["claudeAiOauth"], dict):
        raw = raw["claudeAiOauth"]
    if "claude_ai_oauth" in raw and isinstance(raw["claude_ai_oauth"], dict):
        raw = raw["claude_ai_oauth"]

    def pick(*keys: str) -> Any:
        for k in keys:
            if k in raw and raw[k] is not None:
                return raw[k]
        return None

    access = pick("accessToken", "access_token", "token")
    if not isinstance(access, str) or not access.strip():
        raise ValueError("accessToken required")
    access = access.strip()
    refresh = pick("refreshToken", "refresh_token")
    if refresh is not None:
        refresh = str(refresh).strip() or None
    expires = pick("expiresAt", "expires_at", "expires_in")
    expires_at: int | None = None
    if isinstance(expires, (int, float)):
        # expires_in (seconds) vs expiresAt (ms epoch). Heuristic: < 10y seconds → in.
        n = int(expires)
        if n < 10_000_000_000:  # seconds or short lifetime
            # If looks like duration (< 30 days), treat as expires_in.
            if n < 30 * 24 * 3600:
                expires_at = int(time.time() * 1000) + n * 1000
            else:
                expires_at = n * 1000 if n < 10_000_000_000 else n
        else:
            expires_at = n
    scopes_raw = pick("scopes", "scope")
    scopes: list[str] = []
    if isinstance(scopes_raw, str):
        scopes = [s for s in scopes_raw.split(" ") if s]
    elif isinstance(scopes_raw, list):
        scopes = [str(s) for s in scopes_raw if str(s).strip()]
    sub_type = pick("subscriptionType", "subscription_type")
    rate = pick("rateLimitTier", "rate_limit_tier")
    return {
        "accessToken": access,
        "refreshToken": refresh,
        "expiresAt": expires_at,
        "scopes": scopes,
        "subscriptionType": str(sub_type) if sub_type else None,
        "rateLimitTier": str(rate) if rate else None,
    }


def _host_credential_blob_path() -> Path | None:
    """First readable mounted host credential file (authoritative when present)."""
    for cand in host_credentials_candidates():
        try:
            if cand.is_file():
                return cand
        except OSError:
            continue
    return None


def _pool_blob(account: str) -> Path:
    return subscription_pool.account_dir(ENGINE_CLAUDE, account) / ".credentials.json"


def _account_blob_path(account: str) -> Path | None:
    """这个账号已有的登录文件；``default`` 走挂载扫描，池账号就是它目录里那份。"""
    if account == PRIMARY:
        return _host_credential_blob_path()
    path = _pool_blob(account)
    try:
        return path if path.is_file() else None
    except OSError:
        return None


def _authority_path(account: str = PRIMARY) -> Path:
    """Authoritative credential file: mounted host ~/.claude blob or platform copy
    for ``default``; the pool dir's own blob for every other account."""
    if account != PRIMARY:
        return _pool_blob(account)
    host_path = _host_credential_blob_path()
    if host_path is not None:
        return host_path
    return secrets_path()


def _classify_store_error(exc: OSError) -> str:
    code = getattr(exc, "errno", None)
    if code in {errno.EROFS, errno.EACCES, errno.EPERM}:
        return (
            "宿主 Claude 登录目录不可写。"
            "节点刷新必须写回同一份 ~/.claude/.credentials.json 并创建 "
            ".oauth_refresh.lock；请把该目录读写挂进容器 /root/.claude，不要用 :ro。"
        )
    return f"宿主 Claude 登录目录写回失败: {exc}"


def _set_last_write_error(message: str | None, account: str) -> None:
    with _lock:
        if message:
            _last_write_error[account] = message
        else:
            _last_write_error.pop(account, None)


def _probe_authority_store(account: str = PRIMARY) -> dict[str, Any]:
    """Non-destructive probe of the authoritative credential store."""
    host_path = _account_blob_path(account)
    if host_path is None:
        return {
            "mounted": False,
            "path": None,
            "readable": False,
            "writable": False,
            "reason": None,
        }
    readable = False
    try:
        host_path.read_text(encoding="utf-8")
        readable = True
    except OSError as e:
        return {
            "mounted": True,
            "path": str(host_path),
            "readable": False,
            "writable": False,
            "reason": f"宿主凭据不可读: {e}",
        }
    lock_dir = host_path.parent
    probe = lock_dir / f".oauth_write_probe.{os.getpid()}"
    try:
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
    except OSError as e:
        return {
            "mounted": True,
            "path": str(host_path),
            "readable": readable,
            "writable": False,
            "reason": _classify_store_error(e),
        }
    return {
        "mounted": True,
        "path": str(host_path),
        "readable": True,
        "writable": True,
        "reason": None,
    }


def _log_authority_probe() -> None:
    probe = _probe_authority_store()
    if not probe["mounted"]:
        return
    if probe["writable"]:
        log.info("host Claude login store writable at %s", probe["path"])
        return
    log.error("host Claude login store not writable at %s: %s", probe["path"], probe["reason"])


def _write_authority_blob(oauth: dict[str, Any], *, actor: str, account: str) -> None:
    """Write oauth into the authoritative credential file, keeping other blob
    fields (mcpOAuth etc.) intact — same store Claude Code shares on the host."""
    path = _authority_path(account)
    blob: dict[str, Any] = {}
    orig_uid: int | None = None
    orig_gid: int | None = None
    try:
        st = path.stat()
        orig_uid, orig_gid = st.st_uid, st.st_gid
        text = path.read_text(encoding="utf-8").strip()
        if text:
            parsed = json_codec.loads(text)
            if isinstance(parsed, dict):
                blob = parsed
    except (OSError, json.JSONDecodeError):
        pass
    blob["claudeAiOauth"] = oauth
    if actor:
        blob["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        blob["updated_by"] = actor
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        tmp.write_text(json.dumps(blob, ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        # 节点可能以 root 运行:写回宿主挂载文件必须保留原属主,否则宿主的 Claude Code
        # 会因属主变成 root 而读不了这份共享凭证。
        chown = getattr(os, "chown", None)
        if orig_uid is not None and orig_gid is not None and chown is not None:
            try:
                chown(tmp, orig_uid, orig_gid)
            except OSError as e:
                log.warning("keep credential file owner failed: %s", e)
        tmp.replace(path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    except OSError as e:
        try:
            tmp.unlink(missing_ok=True)
        except TypeError:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        message = _classify_store_error(e)
        _set_last_write_error(message, account)
        log.error("%s", message)
        raise OSError(message) from e
    _set_last_write_error(None, account)


def account_configured(account: str) -> bool:
    """这个账号有可用的登录（只读文件，不刷新）。"""
    try:
        oauth = _load_oauth_raw(account)
    except RuntimeError:  # 还没 configure：平台副本无处可读，等于没有登录
        return False
    return bool(oauth and oauth.get("accessToken"))


def load_oauth(*, refresh_if_needed: bool = True, account: str = PRIMARY) -> dict[str, Any] | None:
    """Load platform subscription oauth.

    Resolution order:
    1. Mounted host ``~/.claude`` credential blob, read live
    2. Platform copy at data/secrets/claude_subscription.json (lab / no mount)

    ``refresh_if_needed=True`` (spawn / catalog) never blocks on the token
    endpoint. An already-expired access token is still returned so the caller
    can start; mid-turn 401 uses ``refresh_access_token(force=True)``.
    """
    oauth = _load_oauth_raw(account)
    if oauth is None:
        return None
    if refresh_if_needed:
        oauth = _maybe_refresh(oauth, block=False, account=account)
    return oauth


def _load_oauth_raw(account: str = PRIMARY) -> dict[str, Any] | None:
    """Read the current secret without talking to Anthropic.

    Authoritative source is the mounted host ``~/.claude`` credential blob when
    present: read it fresh on every call (the host Claude Code refreshes in
    place, so only a live read observes its newest access token) and never
    copy it into the platform store — a second refresh token copy is exactly
    the two-consumer conflict this module avoids.
    """
    blob_path = _account_blob_path(account)
    if blob_path is not None:
        try:
            text = blob_path.read_text(encoding="utf-8").strip()
            if not text:
                return None
            data = json_codec.loads(text)
            oauth = _normalize_oauth(data)
            return oauth
        except (OSError, json.JSONDecodeError, ValueError) as e:
            log.warning("host subscription secret unreadable %s: %s", blob_path, e)
            return None
    if account != PRIMARY:
        return None
    global _oauth_cache
    with _lock:
        if _oauth_cache is not None:
            return dict(_oauth_cache)
        path = secrets_path()
        oauth = None
        if path.is_file():
            try:
                text = path.read_text(encoding="utf-8")
                data = json_codec.loads(text)
                oauth = _normalize_oauth(data)
                _oauth_cache = dict(oauth)
            except (OSError, json.JSONDecodeError, ValueError) as e:
                log.warning("read subscription secret failed: %s", e)
                oauth = None
        return dict(oauth) if oauth else None


def save_oauth(raw: Any, *, actor: str = "admin", account: str = PRIMARY) -> dict[str, Any]:
    global _oauth_cache, _catalog_cache, _catalog_cache_at, _catalog_last_error
    oauth = _normalize_oauth(raw)
    if account != PRIMARY or _host_credential_blob_path() is not None:
        # 权威是宿主挂载文件:写回宿主 blob,保留 mcpOAuth 等其它字段。
        _write_authority_blob(oauth, actor=actor, account=account)
    else:
        path = secrets_path()
        payload = {
            "claudeAiOauth": oauth,
            "updated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "updated_by": actor,
        }
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        tmp.replace(path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    with _lock:
        if account == PRIMARY:
            _oauth_cache = dict(oauth)
        _catalog_cache = None
        _catalog_cache_at = 0.0
        _catalog_last_error = None
    _clear_usage_cache(account)
    _schedule_proactive_renewal(oauth, account)
    return public_subscription_meta(oauth)


def clear_oauth(*, actor: str = "admin") -> None:
    """清掉 ``default`` 账号的登录（管理端「清除凭据」）；池账号在物理机上删目录。"""
    global _oauth_cache, _catalog_cache, _catalog_cache_at, _catalog_last_error
    host_path = _host_credential_blob_path()
    if host_path is not None:
        # 权威是宿主文件:只移除 claudeAiOauth,保留 blob 其它字段(mcpOAuth 等)。
        blob: dict[str, Any] = {}
        try:
            text = host_path.read_text(encoding="utf-8").strip()
            if text:
                parsed = json_codec.loads(text)
                if isinstance(parsed, dict):
                    blob = parsed
        except (OSError, json.JSONDecodeError):
            pass
        blob.pop("claudeAiOauth", None)
        if actor:
            blob["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
            blob["updated_by"] = actor
        tmp = host_path.with_name(f".{host_path.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(blob, ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        try:
            chown_fn = getattr(os, "chown", None)
            if chown_fn is not None:
                st = host_path.stat()
                chown_fn(tmp, st.st_uid, st.st_gid)
        except OSError:
            pass
        try:
            tmp.replace(host_path)
            try:
                os.chmod(host_path, 0o600)
            except OSError:
                pass
        except OSError as e:
            try:
                tmp.unlink(missing_ok=True)
            except TypeError:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass
            message = _classify_store_error(e)
            _set_last_write_error(message, PRIMARY)
            log.error("%s", message)
            raise OSError(message) from e
        _set_last_write_error(None, PRIMARY)
    else:
        path = secrets_path()
        try:
            if path.is_file():
                path.unlink()
        except OSError as e:
            log.warning("clear subscription secret failed: %s", e)
    with _lock:
        _oauth_cache = None
        _catalog_cache = None
        _catalog_cache_at = 0.0
        _catalog_last_error = None
    _clear_usage_cache(PRIMARY)
    _cancel_proactive_renewal(PRIMARY)


def _attach_host_store_meta(meta: dict[str, Any]) -> dict[str, Any]:
    probe = _probe_authority_store()
    meta["host_store"] = probe
    with _lock:
        write_error = _last_write_error.get(PRIMARY)
    if write_error:
        meta["last_write_error"] = write_error
    return meta


def _unused_subscription_meta() -> dict[str, Any]:
    """Surface a synced Claude login even while the node still runs as gateway."""
    oauth = load_oauth(refresh_if_needed=False)
    meta = public_subscription_meta(oauth)
    if not meta.get("configured"):
        return _attach_host_store_meta(meta)
    if _host_credential_blob_path() is not None:
        meta["source"] = "host_claude_login"
    else:
        meta["source"] = "platform_secret"
    meta["unused_in_gateway"] = True
    return _attach_host_store_meta(meta)


def public_subscription_meta(oauth: dict[str, Any] | None) -> dict[str, Any]:
    if not oauth or not oauth.get("accessToken"):
        return {
            "configured": False,
            "has_refresh": False,
            "expires_at": None,
            "scopes": [],
            "subscription_type": None,
            "rate_limit_tier": None,
            "token_fingerprint": None,
        }
    return {
        "configured": True,
        "has_refresh": bool(oauth.get("refreshToken")),
        "expires_at": oauth.get("expiresAt"),
        "scopes": list(oauth.get("scopes") or []),
        "subscription_type": oauth.get("subscriptionType"),
        "rate_limit_tier": oauth.get("rateLimitTier"),
        "token_fingerprint": _fingerprint(str(oauth["accessToken"])),
    }


def oauth_spawn_env(oauth: dict[str, Any]) -> dict[str, str]:
    """Same shape as Cindy claudeOAuthSpawnEnv — access only, no refresh."""
    env: dict[str, str] = {"CLAUDE_CODE_OAUTH_TOKEN": str(oauth["accessToken"])}
    scopes = oauth.get("scopes") or []
    if isinstance(scopes, list) and scopes:
        env["CLAUDE_CODE_OAUTH_SCOPES"] = " ".join(str(s) for s in scopes if s)
    if oauth.get("subscriptionType"):
        env["CLAUDE_CODE_SUBSCRIPTION_TYPE"] = str(oauth["subscriptionType"])
    if oauth.get("rateLimitTier"):
        env["CLAUDE_CODE_RATE_LIMIT_TIER"] = str(oauth["rateLimitTier"])
    # cc 401 callback whitelist (Cindy applyOAuthSpawnEntrypointGate).
    env["CLAUDE_CODE_ENTRYPOINT"] = "claude-vscode"
    env.setdefault("CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL", "1")
    return env


def _expiring_soon(oauth: dict[str, Any], *, now_ms: int | None = None) -> bool:
    expires_at = oauth.get("expiresAt")
    if not isinstance(expires_at, (int, float)):
        return False
    if now_ms is None:
        now_ms = int(time.time() * 1000)
    return expires_at - now_ms <= REFRESH_SKEW_MS


def _maybe_refresh(oauth: dict[str, Any], *, block: bool, account: str) -> dict[str, Any]:
    """Spawn-path refresh: never return None; background-refresh when not blocking."""
    if not _expiring_soon(oauth) or not oauth.get("refreshToken"):
        _schedule_proactive_renewal(oauth, account)
        return oauth
    if not block:
        _kick_background_refresh(account)
        return oauth
    refreshed = refresh_access_token(force=False, account=account)
    return refreshed or oauth


def _refresh_backoff_active(refresh_token: Any) -> bool:
    if not refresh_token:
        return False
    with _lock:
        entry = _refresh_fail.get(refresh_token)
    return entry is not None and time.monotonic() < entry[1]


def _note_refresh_result(refresh_token: Any, *, ok: bool, revoked: bool = False) -> None:
    """刷新结果记账:成功清零;失败对同一枚 token 指数退避(封顶 5 分钟)。

    ``revoked``(上游回 invalid_grant,登录已掉)直接冷却一整天。

    冷却只锁这一枚 token——宿主/别的实例把凭证文件换代后,新 token 不受
    影响,下一次调用立即恢复正常刷新。
    """
    if not refresh_token:
        return
    with _lock:
        if ok:
            _refresh_fail.pop(refresh_token, None)
            return
        if revoked:
            _refresh_fail[refresh_token] = (1, time.monotonic() + REFRESH_REVOKED_BACKOFF_SEC)
            return
        count = _refresh_fail.get(refresh_token, (0, 0.0))[0] + 1
        # 指数封顶：失败上千次后 2**n 转 float 会溢出，冷却就再也设不上。
        delay = min(
            REFRESH_FAIL_BACKOFF_BASE_SEC * (2 ** min(count - 1, 16)),
            REFRESH_FAIL_BACKOFF_MAX_SEC,
        )
        _refresh_fail[refresh_token] = (count, time.monotonic() + delay)


def refresh_access_token(
    *,
    stale_token: str | None = None,
    force: bool = False,
    account: str = PRIMARY,
) -> dict[str, Any] | None:
    """Cindy-aligned getValidOAuth, serialized against every other refresher.

    The refresh token is rotation-based and shared with the host Claude Code /
    other Kwork instances, so all refreshers take the same cross-process
    lock (proper-lockfile semantics on the authoritative store directory),
    re-read inside the lock, and only refresh if nobody else already moved the
    token on. A lock holder that times out polls the store for the winner's
    write-back instead of burning another rotation.

    ``force=True`` is the 401 path: still verifies the store has not already
    rotated before refreshing. Failure returns None — never the known-bad token.
    """
    current = _load_oauth_raw(account)
    if not current or not current.get("accessToken"):
        return None
    if stale_token and current.get("accessToken") != stale_token:
        return current
    if not force and not _expiring_soon(current):
        _schedule_proactive_renewal(current, account)
        return current
    if not current.get("refreshToken"):
        return None if force else current
    if _refresh_backoff_active(current.get("refreshToken")):
        return None if force else current

    owned = False
    with _refresh_cond:
        while account in _refresh_inflight:
            _refresh_cond.wait()
        latest = _load_oauth_raw(account)
        if not latest or not latest.get("accessToken"):
            return None
        if stale_token and latest.get("accessToken") != stale_token:
            return latest
        if not force and not _expiring_soon(latest):
            return latest
        if not latest.get("refreshToken"):
            return None if force else latest
        _refresh_inflight.add(account)
        owned = True

    lock = None
    try:
        # CLI 路径必须在 _acquire_oauth_lock 之外:CLI 自己会去拿同一把
        # .oauth_refresh.lock,我们先持锁就会把它锁死。_refresh_inflight 已经挡住
        # 本进程的并发刷新,跨进程互斥由 CLI 自己遵守。
        if _refresh_via_cli_enabled():
            via_cli = _refresh_via_cli(latest, account)
            if via_cli is not None:
                _note_refresh_result(latest.get("refreshToken"), ok=True)
                # CLI 自己写回凭证文件、不经 save_oauth,下一轮预续期要在这里排。
                _schedule_proactive_renewal(via_cli, account)
                return via_cli

        lock = _acquire_oauth_lock(account)
        if lock is None:
            # Everyone is refreshing now (host or another instance holds the
            # lock). Poll the store for their write-back instead of burning a
            # second rotation — the winner usually lands within a second or two.
            for _ in range(LOCK_LOSER_POLL_ATTEMPTS + 1):
                time.sleep(LOCK_LOSER_POLL_INTERVAL_MS)
                polled = _load_oauth_raw(account)
                if not polled or not polled.get("accessToken"):
                    continue
                if stale_token and polled.get("accessToken") != stale_token:
                    return polled
                if not _expiring_soon(polled):
                    return polled
            return None if force else latest
        if lock.is_compromised():
            return None if force else latest
        # 锁内重读:别人若已换代,直接用,不再消耗一次轮换。
        latest = _load_oauth_raw(account)
        if not latest or not latest.get("accessToken"):
            return None
        if stale_token and latest.get("accessToken") != stale_token:
            return latest
        if not force and not _expiring_soon(latest):
            return latest
        if not latest.get("refreshToken"):
            return None if force else latest

        if _refresh_backoff_active(latest.get("refreshToken")):
            return None if force else latest
        next_oauth, invalid_grant = _request_refresh(latest)
        _note_refresh_result(
            latest.get("refreshToken"), ok=next_oauth is not None, revoked=invalid_grant
        )
        post = _load_oauth_raw(account)
        if (
            post
            and (
                post.get("accessToken") != latest.get("accessToken")
                or post.get("refreshToken") != latest.get("refreshToken")
            )
        ):
            return post
        if next_oauth is None:
            if invalid_grant:
                log.error("claude oauth refresh token revoked by server (invalid_grant)")
            return None if force else latest
        try:
            save_oauth(next_oauth, actor="system-refresh", account=account)
        except Exception as e:  # noqa: BLE001
            log.error("persist refreshed oauth failed: %s", e)
            return None if force else latest
        return next_oauth
    finally:
        if lock is not None:
            lock.release()
        if owned:
            with _refresh_cond:
                _refresh_inflight.discard(account)
                _refresh_cond.notify_all()


def get_fresh_access_token(stale_token: str | None = None, *, account: str = PRIMARY) -> str | None:
    """401 callback helper: force-refresh and return only the access token.

    ``stale_token`` 不是这个账号的（用户刚被挪到别的号）时，直接给这个账号的当前
    token——那正是换号要的效果。
    """
    oauth = refresh_access_token(stale_token=stale_token, force=True, account=account)
    token = oauth.get("accessToken") if oauth else None
    if not isinstance(token, str) or not token.strip():
        return None
    return token.strip()


def oauth_refresh_secret(operator_id: str) -> str:
    """Daemon-only secret for the loopback refresh endpoint, one per operator.

    端点按 URL 里的 operator 去续这个用户分到的池账号；密钥由 operator 派生，拿着
    自己的密钥冒充别人的 operator 续不到别人的号。
    """
    global _refresh_secret
    with _lock:
        if not _refresh_secret:
            _refresh_secret = secrets.token_urlsafe(24)
        derived = hmac.new(_refresh_secret.encode(), operator_id.encode(), hashlib.sha256).hexdigest()
        _issued_refresh_secrets.add(derived)
    return derived


def issued_refresh_secrets() -> list[str]:
    """发出去过的刷新密钥，给输出脱敏用。"""
    with _lock:
        return list(_issued_refresh_secrets)


def _kick_background_refresh(account: str) -> None:
    with _lock:
        if account in _refresh_inflight:
            return
    thread = threading.Thread(
        target=_background_refresh_worker,
        args=(account,),
        name="awb-oauth-refresh",
        daemon=True,
    )
    thread.start()


def _background_refresh_worker(account: str) -> None:
    try:
        refresh_access_token(force=False, account=account)
    except Exception as e:  # noqa: BLE001
        log.warning("background oauth refresh failed (account=%s): %s", account, e)


def _cancel_proactive_renewal(account: str | None = None) -> None:
    """取消一个账号的预续期；不给账号就全取消。"""
    with _lock:
        keys = list(_proactive_timers) if account is None else [account]
        timers = [_proactive_timers.pop(k) for k in keys if k in _proactive_timers]
    for timer in timers:
        timer.cancel()


def _schedule_proactive_renewal(oauth: dict[str, Any] | None, account: str) -> None:
    if not oauth or not oauth.get("refreshToken"):
        return
    expires_at = oauth.get("expiresAt")
    if not isinstance(expires_at, (int, float)):
        return
    delay_sec = max(
        (expires_at - int(time.time() * 1000) - REFRESH_SKEW_MS) / 1000.0,
        PROACTIVE_MIN_DELAY_SEC,
    )
    _cancel_proactive_renewal(account)
    timer = threading.Timer(delay_sec, _kick_background_refresh, args=(account,))
    timer.daemon = True
    with _lock:
        _proactive_timers[account] = timer
    timer.start()


def _refresh_via_cli_enabled() -> bool:
    raw = (os.environ.get(REFRESH_VIA_CLI_ENV) or "").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def _claude_binary() -> str | None:
    import shutil

    name = (os.environ.get("AWB_CLAUDE_BIN") or "claude").strip() or "claude"
    return shutil.which(name)


def _refresh_via_cli(current: dict[str, Any], account: str) -> dict[str, Any] | None:
    """让官方 CLI 自己刷,再从共享凭证文件读结果。

    不解析 CLI 输出——它只是触发器。判据是 access token 换没换:CLI 与本进程写的是
    同一份文件,刷新必然签发新的 access token。CLI 缺失 / 超时 / 没换代都返回
    None,由调用方退回直发 HTTP。
    """
    import subprocess

    binary = _claude_binary()
    if not binary:
        return None
    env = dict(os.environ)
    # CLI 必须以「独立运行」身份启动:带上 host 托管标记它就不读凭证库、等着别人
    # 递 token,也就不会续期;注入 access token 同理。
    for key in (
        "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
    ):
        env.pop(key, None)
    config_dir = _authority_path(account).parent
    env["HOME"] = str(config_dir.parent)
    env["CLAUDE_CONFIG_DIR"] = str(config_dir)
    try:
        subprocess.run(
            [binary, *REFRESH_CLI_ARGS],
            capture_output=True,
            text=True,
            timeout=REFRESH_CLI_TIMEOUT_SEC,
            check=False,
            env=env,
        )
    except (OSError, subprocess.SubprocessError) as e:
        log.warning("claude oauth refresh via cli failed: %s", e)
        return None
    after = _load_oauth_raw(account)
    if not after or not after.get("accessToken"):
        return None
    # 只认 access token 换代。不能拿 expiresAt 变大当判据:_normalize_oauth 会把
    # 过小的 expiresAt 当成相对秒数(expires_in),每次读都重算成 now + N,自己就会
    # 往前走,那样任何一次调用都会被误判成刷新成功。
    if after.get("accessToken") == current.get("accessToken"):
        log.warning("claude oauth refresh via cli did not rotate the access token")
        return None
    return after


def _request_refresh(current: dict[str, Any]) -> tuple[dict[str, Any] | None, bool]:
    """POST refresh_token. Returns (oauth, invalid_grant)."""
    refresh = current.get("refreshToken")
    if not refresh:
        return None, False
    scopes = current.get("scopes") or []
    body: dict[str, Any] = {
        "grant_type": "refresh_token",
        "refresh_token": refresh,
        "client_id": CLAUDE_OAUTH_CLIENT_ID,
    }
    if scopes:
        body["scope"] = " ".join(str(s) for s in scopes if s)
    ua = f"claude-code/{_claude_code_version_for_ua()}"
    req = urllib.request.Request(
        CLAUDE_OAUTH_TOKEN_URL,
        data=json_codec.dump_bytes(body),
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": ua,
        },
        method="POST",
    )
    # urllib 默认 UA(Python-urllib/x)是上游按来源拒绝的典型特征;与
    # _fetch_oauth_usage 同款,必须 add_unredirected_header 才不被默认值盖掉。
    req.add_unredirected_header("User-Agent", ua)
    try:
        with urllib.request.urlopen(req, timeout=REFRESH_TIMEOUT_SEC) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        error_code = ""
        try:
            err_body = e.read().decode("utf-8", errors="replace")
            parsed = json_codec.loads(err_body)
            if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
                error_code = parsed["error"]
        except Exception:  # noqa: BLE001
            pass
        log.warning("claude oauth refresh HTTP %s%s", e.code, f" {error_code}" if error_code else "")
        return None, error_code == "invalid_grant"
    except Exception as e:  # noqa: BLE001
        log.warning("claude oauth refresh failed: %s", e)
        return None, False
    try:
        data = json_codec.loads(raw)
    except json.JSONDecodeError:
        return None, False
    access = data.get("access_token")
    if not isinstance(access, str) or not access.strip():
        return None, False
    next_oauth = dict(current)
    next_oauth["accessToken"] = access.strip()
    if data.get("refresh_token"):
        next_oauth["refreshToken"] = str(data["refresh_token"])
    if isinstance(data.get("expires_in"), (int, float)):
        next_oauth["expiresAt"] = int(time.time() * 1000) + int(data["expires_in"]) * 1000
    if isinstance(data.get("scope"), str) and data["scope"].strip():
        next_oauth["scopes"] = [s for s in data["scope"].split(" ") if s]
    return next_oauth, False


def status(engine: str = ENGINE_CLAUDE) -> EngineAuthStatus:
    """这个引擎的认证状态。engine 缺省 claude（既有调用方行为）。

    网关分支两个引擎一样（网关 base/key 是平台共享的一份）；订阅分支两侧都读宿主
    登录：Claude 是挂进来的 `~/.claude`，Codex 是挂进来的 `~/.codex`。
    """
    st = _status(engine)
    if subscription_pool.pooled(engine):
        st.pool = subscription_pool.overview(engine)
    return st


def _status(engine: str) -> EngineAuthStatus:
    from awb_common.admin import platform_settings as ps

    mode = get_mode(engine)
    gateway_base = ps.gateway_base(engine) or None
    unused_subscription: dict[str, Any] = {}
    if mode == MODE_GATEWAY:
        if engine == ENGINE_CODEX:
            from awb_common.engine import codex_auth

            unused_subscription = codex_auth.public_subscription_meta(codex_auth.read_login())
            if unused_subscription["configured"]:
                unused_subscription["unused_in_gateway"] = True
        else:
            unused_subscription = _unused_subscription_meta()
    if mode == MODE_GATEWAY:
        key = ps.gateway_api_key(engine)
        if not gateway_base:
            return EngineAuthStatus(
                mode=mode,
                ready=False,
                status="missing_gateway_base",
                gateway_base=None,
                subscription=unused_subscription,
                error="CODEX_BASE_URL not set" if engine == ENGINE_CODEX else "ANTHROPIC_BASE_URL not set",
            )
        if not key:
            return EngineAuthStatus(
                mode=mode,
                ready=False,
                status="missing_gateway_key",
                gateway_base=gateway_base,
                subscription=unused_subscription,
                error="CODEX_API_KEY not set" if engine == ENGINE_CODEX else "ANTHROPIC_API_KEY not set",
            )
        return EngineAuthStatus(
            mode=mode,
            ready=True,
            status="ready",
            gateway_base=gateway_base,
            subscription=unused_subscription,
        )

    if engine == ENGINE_CODEX:
        return _codex_subscription_status(mode)

    oauth = load_oauth(refresh_if_needed=True)
    meta = public_subscription_meta(oauth)
    host_oauth, host_path, host_err = read_host_claude_oauth()
    meta["host_login_available"] = bool(host_oauth)
    meta["host_path"] = str(host_path) if host_path else None
    if _host_credential_blob_path() is not None and meta.get("configured"):
        meta["source"] = "host_claude_login"
    elif secrets_path().is_file() and meta.get("configured"):
        meta["source"] = "platform_secret"
    else:
        meta["source"] = None
    meta["host_candidates"] = [str(p) for p in host_credentials_candidates()[:6]]
    _attach_host_store_meta(meta)
    if not meta["configured"] and not subscription_pool.usable(ENGINE_CLAUDE):
        return EngineAuthStatus(
            mode=mode,
            ready=False,
            status="missing_credentials",
            gateway_base=None,
            subscription=meta,
            error=(
                "节点尚未同步 Claude 订阅登录。"
                "在物理机执行 claude auth login，把整个 ~/.claude 目录挂到容器 "
                "/root/.claude，再点「从节点 Claude 登录同步」。"
                + (f" ({host_err})" if host_err else "")
            ),
        )
    host_store = meta.get("host_store") or {}
    if meta["configured"] and host_store.get("mounted") and not host_store.get("writable"):
        return EngineAuthStatus(
            mode=mode,
            ready=False,
            status="host_store_readonly",
            gateway_base=None,
            subscription=meta,
            error=str(host_store.get("reason") or meta.get("last_write_error") or "宿主 Claude 登录目录不可写"),
        )
    return EngineAuthStatus(
        mode=mode,
        ready=True,
        status="ready",
        gateway_base=None,
        subscription=meta,
    )


def _codex_subscription_status(mode: str) -> EngineAuthStatus:
    """Codex 订阅模式的认证状态：读节点挂载的宿主 ``codex login``（见 ``codex_auth``），
    只看文件，不触发续期。"""
    try:
        from awb_common.engine import codex_auth

        meta = codex_auth.public_subscription_meta(codex_auth.read_login())
    except Exception as e:  # noqa: BLE001 — 状态查询不该抛
        return EngineAuthStatus(
            mode=mode,
            ready=False,
            status="subscription_status_failed",
            gateway_base=None,
            subscription={},
            error=str(e),
        )
    if not meta.get("configured") and subscription_pool.usable(ENGINE_CODEX):
        return EngineAuthStatus(mode=mode, ready=True, status="ready", gateway_base=None, subscription=meta)
    if not meta.get("configured"):
        return EngineAuthStatus(
            mode=mode,
            ready=False,
            status="missing_credentials",
            gateway_base=None,
            subscription=meta,
            error=(
                "节点上没有 Codex 订阅登录。在物理机执行 codex login，"
                f"把整个 ~/.codex 目录读写挂到容器 {meta['host_store']['path']}，再点「同步」。"
            ),
        )
    store = meta["host_store"]
    if not store.get("writable"):
        return EngineAuthStatus(
            mode=mode,
            ready=False,
            status="host_store_readonly",
            gateway_base=None,
            subscription=meta,
            error=str(store.get("reason") or "Codex 登录目录不可写"),
        )
    return EngineAuthStatus(
        mode=mode,
        ready=True,
        status="ready",
        gateway_base=None,
        subscription=meta,
    )


def finalize_child_env(
    env: dict[str, str], engine: str = ENGINE_CLAUDE, *, account: str | None = None
) -> dict[str, str]:
    """Adjust child env for the given engine's auth mode.

    Gateway: leave ANTHROPIC_* (possibly proxy-rewritten) alone.
    Subscription: inject CLAUDE_CODE_OAUTH_* of ``account`` and strip gateway
    secrets so Claude Code does not dual-auth against a lab gateway or local
    auth proxy. ``account`` 是这个用户分到的号（``subscription_pool.account_for``），
    只有真要跑 Claude 的 cc-mgr daemon 才给；不给就不注入 token。

    ``engine`` 必传对：``build_child_env`` 的 claude 与 codex 分支模式可能不同，
    在函数里再读一次平台级单值会让两边读到对方的档。
    """
    mode = get_mode(engine)
    if mode != MODE_SUBSCRIPTION:
        # Ensure leftover OAuth tokens from a previous mode do not stick around
        # if present in allowlist/extra by accident.
        for k in (
            "CLAUDE_CODE_OAUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_SCOPES",
            "CLAUDE_CODE_SUBSCRIPTION_TYPE",
            "CLAUDE_CODE_RATE_LIMIT_TIER",
            "CLAUDE_CODE_ENTRYPOINT",
            "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL",
        ):
            env.pop(k, None)
        return env

    oauth = load_oauth(refresh_if_needed=True, account=account) if account else None
    # Drop gateway credentials / proxy rewrites; subscription talks to Anthropic
    # via Claude Code's native OAuth path (no ANTHROPIC_BASE_URL).
    # ANTHROPIC_DEFAULT_* 是按网关清单算的别名路由，先清掉；再按订阅目录重新钉死
    # sonnet / opus / haiku，不钉的话 Claude 的默认版本落在白名单外，子 agent 的
    # 模型被回落成主线模型。
    for k in list(env.keys()):
        if k.startswith("ANTHROPIC_") and k != "ANTHROPIC_MODEL":
            del env[k]
    if oauth:
        try:
            from awb_common.engine.models import subscription_alias_models

            env.update(subscription_alias_models())
        except Exception:
            log.warning("subscription alias routing unavailable", exc_info=True)
        env.update(oauth_spawn_env(oauth))
    else:
        for k in (
            "CLAUDE_CODE_OAUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_SCOPES",
            "CLAUDE_CODE_SUBSCRIPTION_TYPE",
            "CLAUDE_CODE_RATE_LIMIT_TIER",
            "CLAUDE_CODE_ENTRYPOINT",
            "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL",
        ):
            env.pop(k, None)
    return env


def _normalize_claude_id(raw: str) -> str:
    """Strip routing suffix and dated alias: claude-opus-4-8-20260401 → claude-opus-4-8."""
    mid = str(raw or "").strip()
    if not mid:
        return ""
    if mid.endswith("]"):
        cut = mid.rfind("[")
        if cut > 0:
            mid = mid[:cut]
    if len(mid) > 9 and mid[-9] == "-" and mid[-8:].isdigit() and mid[-8:].startswith("20"):
        mid = mid[:-9]
    return mid


def _claude_context_window(model_id: str, explicit: int | None = None) -> int:
    from awb_common.admin import platform_settings as ps

    if explicit is not None and explicit > 0:
        return ps.normalize_context_window(model_id, explicit)
    from awb_common.engine import models as modelsmod

    known = modelsmod._known_context_window(model_id)
    if known:
        return ps.normalize_context_window(model_id, known)
    return ps.CLAUDE_CONTEXT_STANDARD


def _map_official_models(items: list[Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in items:
        if not isinstance(raw, dict):
            continue
        if raw.get("type") not in (None, "model"):
            continue
        mid = _normalize_claude_id(str(raw.get("id") or raw.get("model") or ""))
        if not mid.startswith("claude") or mid in seen:
            continue
        seen.add(mid)
        name = str(raw.get("display_name") or raw.get("name") or mid).strip() or mid
        explicit = raw.get("max_input_tokens") or raw.get("context_window")
        try:
            ctx = int(explicit) if explicit is not None else None
        except (TypeError, ValueError):
            ctx = None
        from awb_common.engine.models import (
            _effective_default_effort,
            _effective_efforts,
            _effort_source,
        )

        efforts = _effective_efforts(mid, raw, engine=ENGINE_CLAUDE)
        out.append(
            {
                "id": mid,
                "name": name,
                "display_name": name,
                "context_window": _claude_context_window(mid, ctx),
                "efforts": efforts,
                "default_effort": _effective_default_effort(mid, efforts, engine=ENGINE_CLAUDE),
                # 档位来源：官方目录报了就标「目录上报」，没报则按解析链落到 bundled / 启发式。
                # 订阅模式下官方目录是权威，管理端要能看出这个值是官方给的还是猜的。
                "effort_source": _effort_source(mid, raw, engine=ENGINE_CLAUDE),
                "mode": "chat",
            }
        )
    return out

def _fetch_official_models(oauth: dict[str, Any], *, timeout_sec: float = 8.0) -> tuple[list[dict[str, Any]], str | None]:
    token = str(oauth.get("accessToken") or "").strip()
    if not token:
        return [], "missing_oauth"
    url: str | None = f"{ANTHROPIC_API_BASE}/v1/models?limit=1000"
    items: list[Any] = []
    for _page in range(5):
        if not url:
            break
        req = urllib.request.Request(
            url,
            headers={
                "Accept": "application/json",
                "Authorization": f"Bearer {token}",
                "anthropic-version": ANTHROPIC_VERSION,
                "anthropic-beta": ANTHROPIC_OAUTH_BETA,
            },
            method="GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                body = resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            return [], f"anthropic HTTP {e.code}"
        except Exception as e:  # noqa: BLE001
            return [], f"anthropic probe failed: {e}"
        try:
            payload = json_codec.loads(body)
        except json.JSONDecodeError:
            return [], "anthropic returned non-JSON"
        if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
            return [], "anthropic payload shape unexpected"
        items.extend(payload["data"])
        if payload.get("has_more") and payload.get("last_id"):
            url = (
                f"{ANTHROPIC_API_BASE}/v1/models?limit=1000"
                f"&after_id={payload['last_id']}"
            )
        else:
            url = None
    mapped = _map_official_models(items)
    if not mapped:
        return [], "anthropic catalog empty"
    return mapped, None


def subscription_model_catalog(*, force_refresh: bool = False) -> list[dict[str, Any]]:
    """Official Anthropic catalog when OAuth works; static list only as fallback.

    保持上游给的顺序(官方 /v1/models 是新的在前):没有「默认模型」这个概念,
    新会话取第一个。
    """
    global _catalog_cache, _catalog_cache_at, _catalog_cache_source
    global _catalog_last_error, _catalog_last_source, _catalog_missing_login_until

    now = time.monotonic()
    models: list[dict[str, Any]] | None = None
    source = "static"
    catalog_error: str | None = None
    with _lock:
        if not force_refresh and _catalog_last_error == "missing_oauth" and now < _catalog_missing_login_until:
            models = [dict(m) for m in (_catalog_cache or SUBSCRIPTION_MODELS)]
            source = _catalog_last_source
            catalog_error = _catalog_last_error
        elif (
            not force_refresh
            and _catalog_cache
            and now - _catalog_cache_at < CATALOG_TTL_SEC
        ):
            models = [dict(m) for m in _catalog_cache]
            source = _catalog_cache_source
    if models is None:
        oauth = load_oauth(refresh_if_needed=True, account=subscription_pool.first_usable(ENGINE_CLAUDE))
        err: str | None = "missing_oauth"
        live: list[dict[str, Any]] = []
        token = str((oauth or {}).get("accessToken") or "")
        skipped = bool(token) and _is_rejected("catalog", token)
        if skipped:
            err = "anthropic HTTP 401"
        elif oauth:
            live, err = _fetch_official_models(oauth)
            if err == "anthropic HTTP 401":
                _mark_rejected("catalog", token)
        if live:
            models = live
            source = "anthropic"
            with _lock:
                _catalog_cache = [dict(m) for m in live]
                _catalog_cache_at = now
                _catalog_cache_source = source
        else:
            if err and err != "missing_oauth" and not skipped:
                log.warning("official subscription catalog unavailable: %s", err)
            catalog_error = err
            with _lock:
                if err == "missing_oauth":
                    _catalog_missing_login_until = now + MISSING_CATALOG_LOGIN_TTL_SEC
                stale = [dict(m) for m in _catalog_cache] if _catalog_cache else []
                stale_source = _catalog_cache_source
            if stale:
                models = stale
                source = f"{stale_source}-stale"
            else:
                models = [dict(m) for m in SUBSCRIPTION_MODELS]
                source = f"static:{err}" if err else "static"
    with _lock:
        _catalog_last_source = source
        _catalog_last_error = catalog_error
    # Per-model effort metadata (official /v1/models capabilities → heuristic → default).
    from awb_common.engine.models import _effective_default_effort, _effective_efforts

    for m in models:
        if m.get("efforts") is None:
            m["efforts"] = _effective_efforts(str(m["id"] or ""), m, engine=ENGINE_CLAUDE)
        if m.get("default_effort") is None:
            m["default_effort"] = _effective_default_effort(
                str(m["id"] or ""), list(m["efforts"]), engine=ENGINE_CLAUDE
            )
        # 走到这一步还没有 effort_source 的，只可能是静态兜底目录（官方拉不到时的
        # SUBSCRIPTION_MODELS）。**不能**把它自己算出来的 efforts 再喂回 _effort_source ——
        # 那会把顶层 efforts 当成「上游上报」，自己认自己。这里是启发式，直接标。
        if m.get("effort_source") is None:
            m["effort_source"] = {"source": "heuristic"}
    return models


def subscription_catalog_meta(*, force_refresh: bool = False) -> dict[str, Any]:
    models = subscription_model_catalog(force_refresh=force_refresh)
    with _lock:
        source = _catalog_last_source
        error = _catalog_last_error
    return {
        "source": source,
        "error": error,
        "model_count": len(models),
        "model_ids": [m.get("id") for m in models[:40]],
        "models": models,
    }


def _clear_usage_cache(account: str | None = None) -> None:
    """清一个账号的余量缓存；不给账号就全清。"""
    with _lock:
        if account is None:
            _usage.clear()
        else:
            _usage.pop(account, None)


def _usage_state(account: str) -> _UsageState:
    """调用方持 ``_lock``。"""
    state = _usage.get(account)
    if state is None:
        state = _usage[account] = _UsageState()
    return state


def _to_finite_number(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return n if n == n and n not in (float("inf"), float("-inf")) else None


def _clamp_percent(value: float) -> float:
    return min(100.0, max(0.0, value))


def _to_epoch_seconds(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and value == value and value > 0:
        return int(value)
    if isinstance(value, str) and value.strip():
        text = value.strip()
        try:
            from datetime import datetime

            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
            return int(parsed.timestamp())
        except ValueError:
            return None
    return None


def _optional_str(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _parse_limit_window(entry: dict[str, Any]) -> dict[str, Any] | None:
    percent = _to_finite_number(entry.get("percent"))
    if percent is None:
        return None
    return {
        "utilization": _clamp_percent(percent),
        "resetsAt": _to_epoch_seconds(entry.get("resets_at")),
        "severity": _optional_str(entry.get("severity")),
    }


def _parse_legacy_window(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    utilization = _to_finite_number(value.get("utilization"))
    if utilization is None:
        return None
    return {
        "utilization": _clamp_percent(utilization),
        "resetsAt": _to_epoch_seconds(value.get("resets_at")),
        "severity": None,
    }


def _extra_usage_number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) or isinstance(value, str) and value.strip():
        return _to_finite_number(value)
    return None


def _parse_extra_usage(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    is_enabled = value.get("is_enabled") is True
    utilization = _extra_usage_number(value.get("utilization"))
    used_credits = _extra_usage_number(value.get("used_credits"))
    monthly_limit = _extra_usage_number(value.get("monthly_limit"))
    if not is_enabled and utilization is None and used_credits is None:
        return None
    return {
        "isEnabled": is_enabled,
        "utilization": None if utilization is None else _clamp_percent(utilization),
        "usedCredits": used_credits,
        "monthlyLimit": monthly_limit,
    }


def parse_oauth_usage_response(data: Any, *, now_ms: int) -> dict[str, Any] | None:
    """Parse GET /api/oauth/usage JSON. Fail-safe: unknown fields skipped."""
    if not isinstance(data, dict):
        return None
    five_hour: dict[str, Any] | None = None
    seven_day: dict[str, Any] | None = None
    scoped: list[dict[str, Any]] = []
    limits = data.get("limits") if isinstance(data.get("limits"), list) else []
    for raw in limits:
        if not isinstance(raw, dict):
            continue
        window = _parse_limit_window(raw)
        if window is None:
            continue
        kind = _optional_str(raw.get("kind"))
        if kind == "session":
            five_hour = window
        elif kind == "weekly_all":
            seven_day = window
        elif kind == "weekly_scoped":
            scope = raw.get("scope") if isinstance(raw.get("scope"), dict) else None
            model = scope.get("model") if scope and isinstance(scope.get("model"), dict) else None
            display_name = _optional_str(model.get("display_name")) if model else None
            if display_name:
                scoped.append(
                    {
                        **window,
                        "modelDisplayName": display_name,
                        "modelId": _optional_str(model.get("id")) if model else None,
                    }
                )
    if five_hour is None:
        five_hour = _parse_legacy_window(data.get("five_hour"))
    if seven_day is None:
        seven_day = _parse_legacy_window(data.get("seven_day"))
    if not scoped:
        for raw, display_name in (
            (data.get("seven_day_opus"), "Opus"),
            (data.get("seven_day_sonnet"), "Sonnet"),
        ):
            window = _parse_legacy_window(raw)
            if window:
                scoped.append({**window, "modelDisplayName": display_name, "modelId": None})
    extra_usage = _parse_extra_usage(data.get("extra_usage"))
    has_extra_reading = extra_usage is not None and extra_usage["isEnabled"] and (
        extra_usage["usedCredits"] is not None or extra_usage["utilization"] is not None
    )
    if five_hour is None and seven_day is None and not scoped and not has_extra_reading:
        return None
    return {
        "fiveHour": five_hour,
        "sevenDay": seven_day,
        "scoped": scoped,
        "extraUsage": extra_usage,
        "source": "oauth-endpoint",
        "updatedAt": now_ms,
    }


def detect_claude_code_version() -> str | None:
    """本节点 `claude --version` 探到的真实版本；未安装 / 探测失败返回 None。

    返回 None 与返回 FALLBACK 是两件事:UA 拼装可以退回 pin(见
    `_claude_code_version_for_ua`),但对外展示(桌面「关于」页)必须能区分
    「服务器上装的是 X」和「服务器上根本没探到」——拿 pin 冒充实测会让用户
    在版本不符的排障里绕远路。
    """
    global _claude_code_version, _claude_code_version_probed
    with _lock:
        if _claude_code_version_probed:
            return _claude_code_version
    version: str | None = None
    import shutil
    import subprocess

    binary = shutil.which((os.environ.get("AWB_CLAUDE_BIN") or "claude").strip() or "claude")
    if binary:
        try:
            proc = subprocess.run(
                [binary, "--version"],
                capture_output=True,
                text=True,
                timeout=2.0,
                check=False,
            )
            text = (proc.stdout or proc.stderr or "").strip()
            for token in text.replace(",", " ").split():
                if token[:1].isdigit() and "." in token:
                    version = token.lstrip("v")
                    break
        except (OSError, subprocess.SubprocessError):
            pass
    with _lock:
        _claude_code_version = version
        _claude_code_version_probed = True
    return version


def _claude_code_version_for_ua() -> str:
    """claude-code/<version> UA; missing version lands in an aggressive 429 bucket."""
    return detect_claude_code_version() or FALLBACK_CLAUDE_CODE_VERSION


def claude_code_user_agent() -> str:
    """订阅令牌直连官方接口时的 User-Agent。urllib 默认的 Python-urllib/x 会被上游按来源限流。"""
    return f"claude-code/{_claude_code_version_for_ua()}"


def _claude_plan_display_name(value: Any) -> str | None:
    name = value.strip() if isinstance(value, str) else ""
    if not name or len(name) > 128 or any(unicodedata.category(c).startswith("C") for c in name):
        return None
    return name


def _claude_plan_from_text(status: dict[str, Any], output: str) -> str | None:
    fields: dict[str, str] = {}
    output = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", output)
    for line in output.splitlines():
        match = re.fullmatch(r"\s*(Login method|Email|Organization):\s*(.*?)\s*", line)
        if match:
            key, value = match.groups()
            if key in fields:
                return None
            fields[key] = value
    email = status.get("email")
    org_name = status.get("orgName")
    org_id = status.get("orgId")
    organization = org_name or org_id
    organizations = [organization] if isinstance(organization, str) and organization else []
    if isinstance(org_name, str) and org_name and isinstance(org_id, str) and org_id:
        organizations.append(f"{org_name} · {org_id}")
    if not email or email != fields.get("Email") or fields.get("Organization") not in organizations:
        return None
    match = re.fullmatch(r"Claude (.+) account", fields.get("Login method", ""))
    return _claude_plan_display_name(match[1]) if match else None


def _claude_subscription_plan(account: str, oauth: dict[str, Any]) -> dict[str, str | None]:
    # Credential metadata can identify legacy Max tiers without a CLI profile.
    tier = {
        "default_claude_max_5x": "max_5x",
        "default_claude_max_20x": "max_20x",
    }.get(oauth.get("rateLimitTier"))
    fallback = {"planDisplayName": None, "planTier": tier}
    blob = _account_blob_path(account)
    binary = _claude_binary() if blob else None
    if not binary or blob is None:
        return fallback

    env = {
        "HOME": str(blob.parent.parent),
        "CLAUDE_CONFIG_DIR": str(blob.parent),
        "PATH": os.environ.get("PATH", os.defpath),
        "LANG": "C.UTF-8",
    }
    deadline = time.monotonic() + 3.0

    def read_status(format_arg: str) -> str:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return ""
        return subprocess.run(
            [binary, "auth", "status", format_arg],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            encoding="utf-8",
            errors="replace",
            timeout=remaining,
            check=False,
            env=env,
        ).stdout

    try:
        status = json_codec.loads(read_status("--json"))
    except (OSError, ValueError, subprocess.SubprocessError):
        return fallback
    if (
        not isinstance(status, dict)
        or status.get("loggedIn") is not True
        or status.get("authMethod") != "claude.ai"
        or status.get("apiKeySource")
        or status.get("apiProvider") not in (None, "firstParty")
    ):
        return fallback
    name = _claude_plan_display_name(status.get("planDisplayName"))
    if not name:
        try:
            name = _claude_plan_from_text(status, read_status("--text"))
        except (OSError, subprocess.SubprocessError):
            pass
    current = _load_oauth_raw(account)
    if _account_blob_path(account) != blob or not current or current.get("accessToken") != oauth.get("accessToken"):
        return fallback
    cli_tier = status.get("planTier")
    return {"planDisplayName": name, "planTier": cli_tier if cli_tier in ("max_5x", "max_20x") else tier}


def _unavailable(reason: str, **extra: Any) -> dict[str, Any]:
    payload = {
        "available": False,
        "reason": reason,
        "shared": True,
        "fiveHour": None,
        "sevenDay": None,
        "scoped": [],
        "extraUsage": None,
        "subscriptionType": None,
        "planDisplayName": None,
        "planTier": None,
        "source": None,
        "updatedAt": None,
    }
    payload.update(extra)
    return payload


def _public_usage_snapshot(
    snapshot: dict[str, Any],
    *,
    subscription_type: str | None,
) -> dict[str, Any]:
    return {
        "available": True,
        "reason": None,
        "shared": True,
        "fiveHour": snapshot.get("fiveHour"),
        "sevenDay": snapshot.get("sevenDay"),
        "scoped": list(snapshot.get("scoped") or []),
        "extraUsage": snapshot.get("extraUsage"),
        "subscriptionType": subscription_type,
        "planDisplayName": snapshot.get("planDisplayName"),
        "planTier": snapshot.get("planTier"),
        "source": snapshot.get("source") or "oauth-endpoint",
        "updatedAt": snapshot.get("updatedAt"),
    }


def _fetch_oauth_usage(oauth: dict[str, Any]) -> tuple[dict[str, Any] | None | str, str | None]:
    """Returns (snapshot | 'empty' | None, error_reason)."""
    token = str(oauth.get("accessToken") or "").strip()
    if not token:
        return None, "missing_credentials"
    version = _claude_code_version_for_ua()
    ua = f"claude-code/{version}"
    req = urllib.request.Request(
        CLAUDE_OAUTH_USAGE_URL,
        headers={
            "Accept": "application/json",
            "Authorization": f"Bearer {token}",
            "anthropic-beta": ANTHROPIC_OAUTH_BETA,
            "User-Agent": ua,
        },
        method="GET",
    )
    # urllib 默认 UA 会盖掉 headers 里的 User-Agent；未文档化端点缺这个会进激进 429 桶。
    req.add_unredirected_header("User-Agent", ua)
    try:
        with urllib.request.urlopen(req, timeout=CLAUDE_OAUTH_USAGE_TIMEOUT_SEC) as resp:
            body = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        log.warning("claude subscription usage HTTP %s", e.code)
        if e.code in (401, 403):
            _mark_rejected("usage", token)
            return None, "unauthorized"
        if e.code == 429:
            return None, "rate_limited"
        return None, f"http_{e.code}"
    except Exception as e:  # noqa: BLE001
        log.warning("claude subscription usage fetch failed: %s", e)
        return None, "error"
    try:
        payload = json_codec.loads(body)
    except json.JSONDecodeError:
        return None, "error"
    snapshot = parse_oauth_usage_response(payload, now_ms=int(time.time() * 1000))
    if snapshot is None:
        return "empty", "empty"
    snapshot["subscriptionType"] = oauth.get("subscriptionType")
    return snapshot, None


def cached_subscription_usage_snapshot(*, account: str = PRIMARY) -> dict[str, Any] | None:
    """已缓存的订阅余量，绝不发网络请求；没有缓存就返回 None。

    token 额度判定和账号池选号都要看余量，但都在热路径上，不能为了一个未文档化
    的外部端点去等一次 HTTP。缓存由桌面每 3 分钟拉一次的
    ``subscription_usage_snapshot`` 和节点的定时刷新填，这里只搭便车。
    """
    with _lock:
        state = _usage.get(account)
        cached = dict(state.cache) if state is not None and state.cache else None
    if not cached:
        return None
    return _public_usage_snapshot(cached, subscription_type=None)


def subscription_usage_snapshot(*, force: bool = False, account: str = PRIMARY) -> dict[str, Any]:
    """One Claude subscription's windows. Never returns the OAuth token."""
    if get_mode() != MODE_SUBSCRIPTION:
        return _unavailable("gateway")
    oauth = load_oauth(refresh_if_needed=True, account=account)
    if not oauth or not oauth.get("accessToken"):
        _clear_usage_cache(account)
        return _unavailable("missing_credentials")
    if _is_rejected("usage", str(oauth["accessToken"])):
        _clear_usage_cache(account)
        return _unavailable("unauthorized")
    fingerprint = _fingerprint(str(oauth["accessToken"]))
    subscription_type = (
        str(oauth["subscriptionType"]) if oauth.get("subscriptionType") else None
    )
    now = time.monotonic()
    with _lock:
        state = _usage_state(account)
        if state.fingerprint and state.fingerprint != fingerprint:
            state = _usage[account] = _UsageState()
        cached = dict(state.cache) if state.cache else None
        fresh = cached is not None and (now - state.at) < USAGE_CACHE_TTL_SEC
        if cached and not force and (fresh or state.in_flight):
            return _public_usage_snapshot(cached, subscription_type=subscription_type)
        # force may bypass freshness, but never bypasses an active upstream
        # rate-limit backoff. Reset recovery must not turn a 429 into a loop.
        if now < state.backoff_until:
            if cached:
                return _public_usage_snapshot(cached, subscription_type=subscription_type)
            return _unavailable("rate_limited")
        if state.in_flight:
            if cached:
                return _public_usage_snapshot(cached, subscription_type=subscription_type)
            return _unavailable("refreshing")
        state.fingerprint = fingerprint
        state.in_flight = True
    try:
        snapshot, reason = _fetch_oauth_usage(oauth)
        if snapshot == "empty":
            with _lock:
                if _usage.get(account) is state:
                    _usage.pop(account)
            return _unavailable("empty")
        if isinstance(snapshot, dict):
            snapshot.update(_claude_subscription_plan(account, oauth))
            with _lock:
                if _usage.get(account) is not state:
                    return _unavailable("refreshing")
                state.cache = dict(snapshot)
                state.at = time.monotonic()
                state.backoff_until = 0.0
                state.backoff_sec = USAGE_BACKOFF_INITIAL_SEC
            return _public_usage_snapshot(
                snapshot,
                subscription_type=subscription_type,
            )
        if reason == "unauthorized":
            with _lock:
                if _usage.get(account) is state:
                    _usage.pop(account)
            return _unavailable("unauthorized")
        if reason == "rate_limited":
            with _lock:
                if _usage.get(account) is not state:
                    return _unavailable("refreshing")
                delay = state.backoff_sec
                state.backoff_until = time.monotonic() + delay
                state.backoff_sec = min(delay * 2.0, USAGE_BACKOFF_MAX_SEC)
            if cached:
                return _public_usage_snapshot(cached, subscription_type=subscription_type)
            return _unavailable("rate_limited")
        if cached:
            return _public_usage_snapshot(cached, subscription_type=subscription_type)
        return _unavailable(reason or "error")
    finally:
        with _lock:
            if _usage.get(account) is state:
                state.in_flight = False
