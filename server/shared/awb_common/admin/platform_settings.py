"""Runtime-overridable platform settings.

Resolution: MySQL ``platform_settings`` > env / TOML bootstrap.
Admin snapshot returns configured secrets so the settings page can echo them.
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import threading
import time
from typing import Any
from urllib.parse import urlparse

from awb_common.engine import DEFAULT_ENGINE, ENGINE_CODEX, VALID_ENGINES

log = logging.getLogger("awb.platform_settings")

KEY_PUBLIC_BASE_URL = "public.base_url"
KEY_GATEWAY_BASE = "gateway.base_url"
KEY_GATEWAY_KEY = "gateway.api_key"
KEY_CODEX_GATEWAY_BASE = "codex_gateway.base_url"
KEY_CODEX_GATEWAY_KEY = "codex_gateway.api_key"
# 会话策略是**引擎中立**的一份:Claude 与 Codex 共用同一个空闲时长,由节点统一
# 定时回收(两个引擎的会话内存都在节点上的 daemon 里,只有节点能同时看到两边)。
# 它取代了早先只给 cc-mgr 用的 ``ccmgr.session_idle_ms``;存量旧键由
# :func:`migrate_stored_rows` 在进程启动时改名。
KEY_SESSIONS_IDLE = "sessions.idle_ms"
_LEGACY_CCMGR_IDLE = "ccmgr.session_idle_ms"
SESSIONS_IDLE_MS_MIN = 60_000
SESSIONS_IDLE_MS_MAX = 86_400_000
SESSIONS_IDLE_MS_DEFAULT = 1_800_000
KEY_UPLOAD_MAX = "upload.max_bytes"
KEY_UPLOAD_SSH = "upload.ssh_enabled"
KEY_MODEL_OVERRIDES = "models.overrides"
KEY_MODEL_GROUPS = "models.groups"
KEY_MODEL_DEFAULT_GROUP = "models.default_group"
KEY_WS_QUOTA_ENABLED = "workspace.quota_enabled"
KEY_WS_QUOTA_BYTES = "workspace.quota_bytes"
KEY_TOKEN_QUOTA_5H = "token.quota_5h"
KEY_QUOTA_DAY_START = "token.day_start"
KEY_QUOTA_TIMEZONE = "token.timezone"
QUOTA_DAY_START_DEFAULT = "09:00"
QUOTA_TIMEZONE_DEFAULT = "Asia/Shanghai"
KEY_GITLAB_BASE = "gitlab.base_url"
KEY_GITLAB_PROJECT = "gitlab.project_path"
KEY_GITLAB_TOKEN = "gitlab.token"
# 档位探测结果：``{engine: {model_id: {efforts, default_effort, method, confidence,
# probed_at, detail, ...}}}``。由控制面探测后经 runtime.config 下发；执行节点只读。
# 与 models.overrides 分开存：那是人工配置（现在只剩显示名/窗口/辅助标记），
# 这是上游实测缓存，混在一起会让每个探过的模型都显示成「已覆盖」。
KEY_EFFORT_PROBES = "models.effort_probes"

MODEL_ID_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")
_GITLAB_PROJECT_RE = re.compile(r"^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+$")

# 档位 id 的合法全集（含探测里可能出现的 none/minimal；两个引擎各自的可选集见
# ``awb_common.engine.models.effort_ids_for_engine``）。管理端展示与探测结果规整用它。
EFFORT_LEVEL_IDS: tuple[str, ...] = (
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
)

# 管理端可配置的模型上下文窗口范围（>= 1000，上限 10M）。
MODEL_CONTEXT_MIN = 1_000
MODEL_CONTEXT_MAX = 10_000_000
# Claude 运行时只有这两档：不到 1M 按标准 200k 开会话，到了才加 [1m]。
CLAUDE_CONTEXT_STANDARD = 200_000
CLAUDE_CONTEXT_1M = 1_000_000

# 上传/解压 zip 的默认体积上限(500MB);可在 Web 管理端平台设置里覆盖。
DEFAULT_UPLOAD_MAX_BYTES = 500 * 1024 * 1024
UPLOAD_MAX_BYTES_MIN = 1 * 1024 * 1024
UPLOAD_MAX_BYTES_MAX = 10 * 1024 * 1024 * 1024

# 个人工作区磁盘配额(每账号沙箱);默认关闭=不限。开启后未配置大小时取 5GiB。
DEFAULT_WORKSPACE_QUOTA_BYTES = 5 * 1024 * 1024 * 1024
WORKSPACE_QUOTA_BYTES_MIN = 256 * 1024 * 1024
WORKSPACE_QUOTA_BYTES_MAX = 1024 * 1024 * 1024 * 1024
# 每档 5 小时 token 上限的合法区间。10 万亿够任何真实用量，纯粹挡手滑多打几个 0。
TOKEN_QUOTA_MAX = 10_000_000_000_000

_lock = threading.RLock()
_store: Any = None
_settings: Any = None

# Per-key TTL cache for DB reads. model_list / agent_capabilities call
# _read() (via model_overrides / engine_auth.get_mode) many times per RPC, and
# every miss is a round trip to MySQL. The cache is invalidated on
# _write/_delete, so admin changes apply immediately; a 30s TTL also covers
# out-of-band DB edits.
_READ_CACHE_TTL_SEC = 30.0
_read_cache: dict[str, tuple[float, Any]] = {}


def _cache_clear(key: str) -> None:
    with _lock:
        _read_cache.pop(key, None)


def configure(*, store: Any, settings: Any | None = None) -> None:
    global _store, _settings
    with _lock:
        _store = store
        _settings = settings
        _read_cache.clear()


def _fingerprint(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]


def _unwrap(raw: Any) -> Any:
    if isinstance(raw, dict) and "value" in raw:
        return raw.get("value")
    return raw


def _read(key: str) -> Any | None:
    if _store is None:
        return None
    now = time.monotonic()
    with _lock:
        hit = _read_cache.get(key)
        if hit is not None and now - hit[0] < _READ_CACHE_TTL_SEC:
            return hit[1]
    try:
        value = _store.get_platform_setting(key)
    except Exception as e:  # noqa: BLE001
        log.warning("read platform setting %s failed: %s", key, e)
        return None
    with _lock:
        _read_cache[key] = (now, value)
    return value


def _write(key: str, value: Any, *, actor: str) -> None:
    if _store is None:
        raise RuntimeError("platform_settings store not configured")
    _store.set_platform_setting(key, {"value": value}, updated_by=actor)
    _cache_clear(key)


def _delete(key: str) -> None:
    if _store is None:
        raise RuntimeError("platform_settings store not configured")
    _store.delete_platform_setting(key)
    _cache_clear(key)


def _has_db(key: str) -> bool:
    return _read(key) is not None


def _env_str(*names: str) -> str:
    for name in names:
        raw = (os.environ.get(name) or "").strip()
        if raw:
            return raw
    return ""


def _settings_attr(name: str, default: Any = None) -> Any:
    if _settings is None:
        return default
    return getattr(_settings, name, default)


def _normalize_url(raw: str, *, field: str) -> str:
    url = str(raw or "").strip().rstrip("/")
    if not url:
        raise ValueError(f"{field} required")
    if len(url) > 512:
        raise ValueError(f"{field} too long")
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"{field} must be an http(s) URL")
    return url


def _normalize_model(raw: str, *, field: str) -> str:
    mid = str(raw or "").strip()
    if not mid or not MODEL_ID_RE.match(mid):
        raise ValueError(f"{field} must be a model id")
    return mid


def public_base_url() -> str:
    raw = _unwrap(_read(KEY_PUBLIC_BASE_URL))
    if isinstance(raw, str) and raw.strip():
        return raw.strip().rstrip("/")
    boot = _settings_attr("public_base_url")
    if boot:
        return str(boot).rstrip("/")
    env = _env_str("AWB_PUBLIC_BASE_URL")
    if env:
        return env.rstrip("/")
    host = str(_settings_attr("host") or "127.0.0.1")
    port = int(_settings_attr("port") or 8788)
    return f"http://{host}:{port}"


def _gateway_spec(engine: str = DEFAULT_ENGINE) -> tuple[str, str, tuple[str, ...], tuple[str, ...]]:
    if engine == ENGINE_CODEX:
        return (
            KEY_CODEX_GATEWAY_BASE,
            KEY_CODEX_GATEWAY_KEY,
            ("CODEX_BASE_URL", "OPENAI_BASE_URL"),
            ("CODEX_API_KEY", "OPENAI_API_KEY"),
        )
    return (
        KEY_GATEWAY_BASE,
        KEY_GATEWAY_KEY,
        ("ANTHROPIC_BASE_URL",),
        ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"),
    )


def gateway_base(engine: str = DEFAULT_ENGINE) -> str:
    base_key, _, base_envs, _ = _gateway_spec(engine)
    raw = _unwrap(_read(base_key))
    if isinstance(raw, str) and raw.strip():
        return raw.strip().rstrip("/")
    return _env_str(*base_envs).rstrip("/")


def gateway_api_key(engine: str = DEFAULT_ENGINE) -> str:
    _, api_key_name, _, key_envs = _gateway_spec(engine)
    raw = _unwrap(_read(api_key_name))
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return _env_str(*key_envs)


def oneshot_model(engine: str = DEFAULT_ENGINE) -> str:
    """被标为辅助模型的那个 id(起标题 / 摘要 / help / 审阅这类碎活用)。

    标记挂在模型覆盖上(``{"oneshot": true}``),**每个引擎各一个**,由 Control Plane
    保证同引擎内唯一。挂在模型上而不是单存一个字符串:切认证模式时另一套目录里根本
    没有这个 id,标记自然不生效,切回来又生效。

    没有标记 = 由 ``model_oneshot`` 按「清单 + 轻量档优先」自己排候选。标了就排在
    候选链最前面,后面的兜底仍然保留 —— 标的那个被上游下掉时不至于让全部辅助功能
    一起哑掉。
    """
    for mid, entry in model_overrides(engine).items():
        if isinstance(entry, dict) and entry.get("oneshot"):
            return mid
    return ""


def sessions_idle_ms() -> int:
    """Idle time (ms) after which a live session is reclaimed, **both** engines.

    A live Claude session is a resident ~90 MB process; the node scans
    periodically and reclaims any session (not mid-turn) idle longer than this.
    There is no live-session count cap. A reclaimed session resumes on the next
    message.
    """
    raw = _unwrap(_read(KEY_SESSIONS_IDLE))
    if raw is not None:
        try:
            return max(SESSIONS_IDLE_MS_MIN, min(SESSIONS_IDLE_MS_MAX, int(raw)))
        except (TypeError, ValueError):
            pass
    env = _env_str("AWB_SESSION_IDLE_MS")
    if env:
        try:
            return max(SESSIONS_IDLE_MS_MIN, min(SESSIONS_IDLE_MS_MAX, int(env)))
        except ValueError:
            pass
    return SESSIONS_IDLE_MS_DEFAULT


def upload_max_bytes() -> int:
    """Single-file / archive upload size cap (bytes), admin-configurable."""
    raw = _unwrap(_read(KEY_UPLOAD_MAX))
    if raw is not None:
        try:
            n = int(raw)
        except (TypeError, ValueError):
            n = 0
        if UPLOAD_MAX_BYTES_MIN <= n <= UPLOAD_MAX_BYTES_MAX:
            return n
    boot = _settings_attr("upload_max_bytes")
    if boot is not None:
        try:
            n = int(boot)
        except (TypeError, ValueError):
            n = 0
        if UPLOAD_MAX_BYTES_MIN <= n <= UPLOAD_MAX_BYTES_MAX:
            return n
    env = _env_str("AWB_UPLOAD_MAX_BYTES")
    if env:
        try:
            n = int(env)
        except ValueError:
            n = 0
        if UPLOAD_MAX_BYTES_MIN <= n <= UPLOAD_MAX_BYTES_MAX:
            return n
    return DEFAULT_UPLOAD_MAX_BYTES


def ssh_upload_enabled() -> bool:
    """Allow uploading local files into an ssh:// project's remote directory.

    Default off: unlike an AWB workspace, the destination is a machine Kwork
    does not own, so writing to it is an explicit admin decision.
    """
    raw = _unwrap(_read(KEY_UPLOAD_SSH))
    if isinstance(raw, bool):
        return raw
    if raw is not None:
        text = str(raw).strip().lower()
        if text in ("1", "true", "yes", "on"):
            return True
        if text in ("0", "false", "no", "off"):
            return False
    env = _env_str("AWB_UPLOAD_SSH_ENABLED")
    if env:
        return env.lower() not in ("0", "false", "no", "off")
    return False


def workspace_quota_enabled() -> bool:
    """Global switch for per-account workspace disk quota. Default off = unlimited."""
    raw = _unwrap(_read(KEY_WS_QUOTA_ENABLED))
    if isinstance(raw, bool):
        return raw
    if raw is not None:
        text = str(raw).strip().lower()
        if text in ("1", "true", "yes", "on"):
            return True
        if text in ("0", "false", "no", "off"):
            return False
    boot = _settings_attr("workspace_quota_enabled")
    if boot is not None:
        return bool(boot)
    env = _env_str("AWB_WORKSPACE_QUOTA_ENABLED")
    if env:
        return env.lower() not in ("0", "false", "no", "off")
    return False


def workspace_quota_bytes() -> int:
    """Global default per-account quota (bytes) when enabled. 0 = unlimited."""
    raw = _unwrap(_read(KEY_WS_QUOTA_BYTES))
    if raw is not None:
        try:
            n = int(raw)
        except (TypeError, ValueError):
            n = 0
        if 0 <= n <= WORKSPACE_QUOTA_BYTES_MAX:
            return n
    boot = _settings_attr("workspace_quota_bytes")
    if boot is not None:
        try:
            n = int(boot)
        except (TypeError, ValueError):
            n = 0
        if 0 <= n <= WORKSPACE_QUOTA_BYTES_MAX:
            return n
    env = _env_str("AWB_WORKSPACE_QUOTA_BYTES")
    if env:
        try:
            n = int(env)
        except ValueError:
            n = 0
        if 0 <= n <= WORKSPACE_QUOTA_BYTES_MAX:
            return n
    return DEFAULT_WORKSPACE_QUOTA_BYTES


def token_quota_5h() -> int:
    """没单独配的账号，每档 5 小时的默认 token 上限。0 = 不限（默认）。"""
    raw = _unwrap(_read(KEY_TOKEN_QUOTA_5H))
    if raw is None:
        raw = _env_str("AWB_TOKEN_QUOTA_5H") or None
    if raw is None:
        return 0
    try:
        n = int(raw)
    except (TypeError, ValueError):
        return 0
    return n if 0 <= n <= TOKEN_QUOTA_MAX else 0


def validate_quota_schedule(start: Any, timezone: Any) -> tuple[str, str]:
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

    if not isinstance(start, str) or not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", start):
        raise ValueError("token_quota_day_start must be HH:MM (00:00-23:59)")
    if not isinstance(timezone, str) or not timezone or len(timezone) > 64:
        raise ValueError("token_quota_timezone must be an IANA timezone (max 64 characters)")
    try:
        ZoneInfo(timezone)
    except (ValueError, ZoneInfoNotFoundError):
        raise ValueError("token_quota_timezone must be an IANA timezone") from None
    return start, timezone


def token_quota_schedule() -> tuple[str, str]:
    return validate_quota_schedule(
        _unwrap(_read(KEY_QUOTA_DAY_START)) or QUOTA_DAY_START_DEFAULT,
        _unwrap(_read(KEY_QUOTA_TIMEZONE)) or QUOTA_TIMEZONE_DEFAULT,
    )


def gitlab_base_url() -> str:
    raw = _unwrap(_read(KEY_GITLAB_BASE))
    if isinstance(raw, str) and raw.strip():
        return raw.strip().rstrip("/")
    return _env_str("AWB_GITLAB_BASE_URL").rstrip("/")


def gitlab_project_path() -> str:
    raw = _unwrap(_read(KEY_GITLAB_PROJECT))
    if isinstance(raw, str) and raw.strip():
        return raw.strip().strip("/")
    return _env_str("AWB_GITLAB_PROJECT_PATH").strip().strip("/")


def gitlab_token() -> str:
    raw = _unwrap(_read(KEY_GITLAB_TOKEN))
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return _env_str("AWB_GITLAB_TOKEN")


def gitlab_configured() -> bool:
    return bool(gitlab_base_url() and gitlab_project_path() and gitlab_token())


def _source(key: str, env_present: bool) -> str:
    if _has_db(key):
        return "db"
    if env_present:
        return "env"
    return "default"


def is_claude_model_id(model_id: str) -> bool:
    """Official Claude ids only. Gateway aliases like deepseek stay numeric."""
    mid = str(model_id or "").strip().lower()
    if mid.endswith("]"):
        cut = mid.rfind("[")
        if cut > 0:
            mid = mid[:cut]
    return mid.startswith("claude") or mid in {"opus", "sonnet", "haiku"}


def normalize_context_window(model_id: str, context_window: int) -> int:
    """Snap Claude windows to the two official tiers; leave other models as-is."""
    if not is_claude_model_id(model_id):
        return context_window
    return CLAUDE_CONTEXT_1M if context_window >= CLAUDE_CONTEXT_1M else CLAUDE_CONTEXT_STANDARD


def normalize_override_map(raw: Any) -> dict[str, dict[str, Any]]:
    """Normalize a stored override map for API/catalog use without persisting."""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for mid, val in raw.items():
        mid = str(mid or "").strip()
        if not mid or not isinstance(val, dict):
            continue
        entry = dict(val)
        entry.pop("default_effort", None)
        cw = entry.get("context_window")
        if cw is None:
            out[mid] = entry
            continue
        try:
            cw = int(cw)
        except (TypeError, ValueError):
            entry.pop("context_window", None)
            if entry:
                out[mid] = entry
            continue
        if MODEL_CONTEXT_MIN <= cw <= MODEL_CONTEXT_MAX:
            entry["context_window"] = normalize_context_window(mid, cw)
        else:
            entry.pop("context_window", None)
        if entry:
            out[mid] = entry
    return out


def default_model_group() -> str:
    """没挂组的账号落到哪个分组；空 = 不兜底 = 全放行。"""
    raw = _unwrap(_read(KEY_MODEL_DEFAULT_GROUP))
    return str(raw).strip() if isinstance(raw, str) else ""


def model_groups() -> dict[str, dict[str, list[str]]]:
    """CP 推下来的模型分组：``{分组 id: {engine: [模型 id]}}``。"""
    raw = _unwrap(_read(KEY_MODEL_GROUPS))
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, list[str]]] = {}
    for gid, value in raw.items():
        gid = str(gid or "").strip()
        if not gid:
            continue
        if not isinstance(value, dict):
            continue
        per_engine: dict[str, list[str]] = {}
        for engine, model_ids in value.items():
            eng = str(engine or "").strip().lower()
            if eng not in VALID_ENGINES or not isinstance(model_ids, list):
                continue
            per_engine[eng] = [mid for mid in (str(m).strip() for m in model_ids) if mid]
        out[gid] = per_engine
    return out


def upgrade_legacy_model_groups(raw: dict[str, Any]) -> dict[str, Any]:
    """旧格式分组 ``{分组 id: [模型 id]}`` 补成 ``{分组 id: {engine: [模型 id]}}``。

    engine 维度上线前两个引擎共享同一份 id 清单与同一套分组，所以旧格式对**两个
    引擎都生效**；已是新格式的条目原样保留。
    """
    out: dict[str, Any] = {}
    for gid, value in raw.items():
        if isinstance(value, list):
            ids = [mid for mid in (str(m).strip() for m in value) if mid]
            out[gid] = {engine: list(ids) for engine in VALID_ENGINES}
        else:
            out[gid] = value
    return out


def migrate_stored_rows(*, actor: str = "migrate") -> list[str]:
    """进程启动时把本库里旧格式的平台设置行改成现行格式，幂等；返回改过的键。

    - ``ccmgr.session_idle_ms`` → ``sessions.idle_ms``（新键已有值以新键为准），旧键删除
    - ``models.groups`` 里旧格式 ``{分组 id: [模型 id]}`` 补成按引擎分的结构
    - ``engine_auth.mode`` → ``engine_auth.mode.codex``（按引擎拆键前的旧值，见下）
    """
    changed: list[str] = []
    legacy_idle = _unwrap(_read(_LEGACY_CCMGR_IDLE))
    if legacy_idle is not None:
        if _unwrap(_read(KEY_SESSIONS_IDLE)) is None:
            _write(KEY_SESSIONS_IDLE, legacy_idle, actor=actor)
        _delete(_LEGACY_CCMGR_IDLE)
        changed.append(_LEGACY_CCMGR_IDLE)
    groups = _unwrap(_read(KEY_MODEL_GROUPS))
    if isinstance(groups, dict) and any(isinstance(v, list) for v in groups.values()):
        _write(KEY_MODEL_GROUPS, upgrade_legacy_model_groups(groups), actor=actor)
        changed.append(KEY_MODEL_GROUPS)
    # 按引擎拆认证模式之前只有一个 ``engine_auth.mode``，Claude / Codex 共用。
    # 升级后 Codex 读自己的新键，缺这个键就静默回落 gateway——已经启用 Codex
    # 订阅的部署会掉到网关，没配网关则直接起不来。新键不存在时把旧值搬过去；
    # 新键已有值说明拆键后管理员明确设过，以新键为准。
    from awb_common.engine import engine_auth

    legacy_mode = _unwrap(_read(engine_auth.SETTING_MODE_KEY))
    if isinstance(legacy_mode, dict):
        legacy_mode = legacy_mode.get("mode")
    mode = str(legacy_mode or "").strip().lower()
    if mode in engine_auth.VALID_MODES and _read(engine_auth.SETTING_CODEX_MODE_KEY) is None:
        if _store is None:
            raise RuntimeError("platform_settings store not configured")
        _store.set_platform_setting(
            engine_auth.SETTING_CODEX_MODE_KEY, {"mode": mode}, updated_by=actor
        )
        _cache_clear(engine_auth.SETTING_CODEX_MODE_KEY)
        changed.append(engine_auth.SETTING_CODEX_MODE_KEY)
    return changed


def model_overrides(engine: str = DEFAULT_ENGINE) -> dict[str, dict[str, Any]]:
    """某个引擎的管理端模型覆盖：``{model_id: {...}}``。

    CP 推下来的是 ``{engine: {model_id: {...}}}``；也吃旧格式 ``{model_id: {...}}``
    （engine 维度上线前推的），旧格式一律当 claude。
    """
    eng = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
    raw = _unwrap(_read(KEY_MODEL_OVERRIDES))
    if not isinstance(raw, dict):
        return {}
    if any(isinstance(key, str) and key in VALID_ENGINES for key in raw):
        scoped: Any = raw.get(eng) if isinstance(raw.get(eng), dict) else {}
    else:
        # 旧格式：不分引擎的扁平字典，只属于 claude。非 claude 的调用要拿空表 ——
        # 原样返回会让 Codex 目录读到 Claude 的覆盖，正是这次要消除的串味。
        scoped = raw if eng == DEFAULT_ENGINE else {}
    if not isinstance(scoped, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for mid, val in scoped.items():
        mid = str(mid or "").strip()
        if not mid or not isinstance(val, dict):
            continue
        entry: dict[str, Any] = {}
        cw = val.get("context_window")
        if cw is not None:
            try:
                cw = int(cw)
            except (TypeError, ValueError):
                cw = None
            if cw is not None and MODEL_CONTEXT_MIN <= cw <= MODEL_CONTEXT_MAX:
                entry["context_window"] = normalize_context_window(mid, cw)
        dn = val.get("display_name")
        if isinstance(dn, str) and dn.strip():
            entry["display_name"] = dn.strip()
        if val.get("oneshot"):
            entry["oneshot"] = True
        if val.get("manual"):
            entry["manual"] = True
        efforts = _custom_efforts(val.get("efforts"), eng)
        if efforts:
            entry["efforts"] = efforts
        if entry:
            out[mid] = entry
    return out


def _custom_efforts(raw: Any, engine: str) -> list[str]:
    """管理员自定义档位按引擎合法集过滤、按档位顺序排；不合法的整体忽略成空。"""
    from awb_common.engine.models import effort_ids_for_engine

    if not isinstance(raw, list):
        return []
    picked = {str(item).strip() for item in raw}
    return [eid for eid in effort_ids_for_engine(engine) if eid in picked]


def _current_probe_version() -> int:
    """当前探测方法学版本。懒导入避免 models↔effort_probe 的循环。"""
    from awb_common.engine.effort_probe import PROBE_VERSION

    return PROBE_VERSION


def _probe_entry_current(entry: Any, current: int) -> bool:
    """这条探测结果是不是当前方法学版本算出来的。

    方法学变了（例如 v2 起区分「档位集合」与「原生通道认不认 effort」），旧版本算出的
    结论就是错的，按「没探过」处理回落上报 / 启发式，不能让它继续挂在管理端。
    """
    return isinstance(entry, dict) and entry.get("probe_version") == current


def effort_probe(model_id: str, *, engine: str = DEFAULT_ENGINE) -> dict[str, Any] | None:
    """某引擎下这个模型的档位探测结果（``None`` = 还没探过 / 旧版本结果）。

    探测是上游实测，属于「拿请求问出来的事实」，优先级高于网关上报和启发式。控制面
    探测后经 runtime.config 下发到节点，节点只读。
    """
    eng = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
    raw = _unwrap(_read(KEY_EFFORT_PROBES))
    if not isinstance(raw, dict):
        return None
    scoped = raw.get(eng)
    if not isinstance(scoped, dict):
        return None
    entry = scoped.get(str(model_id or "").strip())
    if not _probe_entry_current(entry, _current_probe_version()):
        return None
    return dict(entry)


def effort_probes(engine: str = DEFAULT_ENGINE) -> dict[str, dict[str, Any]]:
    """某引擎下全部探测结果：``{model_id: {...}}``（只含当前方法学版本）。"""
    eng = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
    raw = _unwrap(_read(KEY_EFFORT_PROBES))
    if not isinstance(raw, dict):
        return {}
    scoped = raw.get(eng)
    if not isinstance(scoped, dict):
        return {}
    current = _current_probe_version()
    return {
        str(mid): dict(val)
        for mid, val in scoped.items()
        if _probe_entry_current(val, current)
    }


def set_effort_probes(
    engine: str,
    results: dict[str, dict[str, Any]],
    *,
    replace: bool = False,
    actor: str = "admin",
) -> None:
    """写入某引擎的档位探测结果。

    ``replace=True`` 时整桶替换（一次「探测全部」的结果就是完整快照）；默认按模型合并，
    单模型重探不会把别的模型结果冲掉。探测写的是实测缓存，与人工覆盖分开存。
    """
    eng = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
    if not isinstance(results, dict):
        raise ValueError("effort probe results must be an object")
    raw = _unwrap(_read(KEY_EFFORT_PROBES))
    store: dict[str, dict[str, Any]] = {}
    if isinstance(raw, dict):
        store = {
            str(key): dict(val)
            for key, val in raw.items()
            if str(key) in VALID_ENGINES and isinstance(val, dict)
        }
    scoped = {} if replace else dict(store.get(eng) or {})
    for mid, entry in results.items():
        mid = str(mid or "").strip()
        if not mid or not isinstance(entry, dict):
            continue
        scoped[mid] = dict(entry)
    store[eng] = scoped
    _write(KEY_EFFORT_PROBES, {key: val for key, val in store.items() if val}, actor=actor)


def clear_effort_probes(*, engine: str | None = None, actor: str = "admin") -> None:
    """清空探测结果（单引擎或全部）。档位随即回落到网关上报 / 启发式。"""
    if engine is None:
        _delete(KEY_EFFORT_PROBES)
        return
    eng = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
    raw = _unwrap(_read(KEY_EFFORT_PROBES))
    if not isinstance(raw, dict):
        return
    store = {
        str(key): dict(val)
        for key, val in raw.items()
        if str(key) in VALID_ENGINES and isinstance(val, dict) and str(key) != eng
    }
    _write(KEY_EFFORT_PROBES, {key: val for key, val in store.items() if val}, actor=actor)


def _normalize_override_entry(model_id: str, val: dict[str, Any]) -> dict[str, Any]:
    """Validate/normalize a single override entry from a patch."""
    if not MODEL_ID_RE.match(model_id):
        raise ValueError(f"model_override {model_id!r} must be a model id")
    entry: dict[str, Any] = {}
    cw = val.get("context_window")
    if cw is not None:
        try:
            cw = int(cw)
        except (TypeError, ValueError) as e:
            raise ValueError(f"model_override {model_id!r} context_window must be an int") from e
        if cw < MODEL_CONTEXT_MIN or cw > MODEL_CONTEXT_MAX:
            raise ValueError(
                f"model_override {model_id!r} context_window must be "
                f"{MODEL_CONTEXT_MIN}-{MODEL_CONTEXT_MAX}"
            )
        entry["context_window"] = normalize_context_window(model_id, cw)
    dn = val.get("display_name")
    if dn is not None:
        dn = str(dn).strip()
        if len(dn) > 128:
            raise ValueError(f"model_override {model_id!r} display_name too long")
        if dn:
            entry["display_name"] = dn
    efforts = val.get("efforts")
    if efforts is not None:
        if not isinstance(efforts, list) or not all(isinstance(e, str) for e in efforts):
            raise ValueError(f"model_override {model_id!r} efforts must be a list of effort ids")
        # 按引擎过滤在读取时做（model_overrides），这里还不知道条目属于哪个引擎。
        if efforts:
            entry["efforts"] = [e.strip() for e in efforts]
    if val.get("oneshot"):
        entry["oneshot"] = True
    if val.get("manual"):
        entry["manual"] = True
    return entry


def _raw_model_overrides() -> dict[str, dict[str, dict[str, Any]]]:
    """把存的原始值规整成 ``{engine: {model_id: {...}}}``。

    旧格式 ``{model_id: {...}}``（engine 维度上线前）当 claude。
    """
    raw = _unwrap(_read(KEY_MODEL_OVERRIDES))
    if not isinstance(raw, dict):
        return {}
    if not any(isinstance(key, str) and key in VALID_ENGINES for key in raw):
        return {DEFAULT_ENGINE: raw}
    return {
        str(eng): value
        for eng, value in raw.items()
        if str(eng) in VALID_ENGINES and isinstance(value, dict)
    }


def _persist_model_overrides(
    overrides: dict[str, dict[str, dict[str, Any]]], *, actor: str
) -> None:
    # 只保留非空引擎桶：全空就整键删掉，别在库里留一个 {claude: {}, codex: {}} 空壳。
    trimmed = {eng: entries for eng, entries in overrides.items() if entries}
    if trimmed:
        _write(KEY_MODEL_OVERRIDES, trimmed, actor=actor)
    else:
        _delete(KEY_MODEL_OVERRIDES)


def set_model_override(
    model_id: str,
    *,
    engine: str = DEFAULT_ENGINE,
    context_window: int | None = None,
    display_name: str | None = None,
    manual: bool | None = None,
    efforts: list[str] | None = None,
    actor: str = "admin",
) -> None:
    """Upsert one model override for one engine. None keeps the existing value.

    ``manual=True`` 让该模型即使上游没供也计入目录。``efforts`` 是自定义档位，
    空列表 = 清掉自定义。
    """
    eng = str(engine or "").strip().lower()
    if eng not in VALID_ENGINES:
        raise ValueError(f"model_override.engine must be one of {VALID_ENGINES}")
    mid = _normalize_model(model_id, field="model_override.model_id")
    if context_window is not None:
        if context_window < MODEL_CONTEXT_MIN or context_window > MODEL_CONTEXT_MAX:
            raise ValueError(
                f"model_override.context_window must be {MODEL_CONTEXT_MIN}-{MODEL_CONTEXT_MAX}"
            )
        context_window = normalize_context_window(mid, context_window)
    if display_name is not None:
        display_name = str(display_name).strip()
        if len(display_name) > 128:
            raise ValueError("model_override.display_name too long")
    overrides = _raw_model_overrides()
    per_engine = dict(overrides.get(eng) or {})
    entry = dict(per_engine.get(mid) or {})
    entry.pop("default_effort", None)
    if context_window is not None:
        entry["context_window"] = context_window
    if display_name is not None:
        if display_name:
            entry["display_name"] = display_name
        else:
            entry.pop("display_name", None)
    if manual is not None:
        if manual:
            entry["manual"] = True
        else:
            entry.pop("manual", None)
    if efforts is not None:
        picked = _custom_efforts(efforts, eng)
        if len(picked) != len(set(efforts)):
            raise ValueError("model_override.efforts has ids this engine does not support")
        if picked:
            entry["efforts"] = picked
        else:
            entry.pop("efforts", None)
    if not entry:
        per_engine.pop(mid, None)
    else:
        per_engine[mid] = entry
    overrides[eng] = per_engine
    _persist_model_overrides(overrides, actor=actor)


def delete_model_override(
    model_id: str, *, engine: str = DEFAULT_ENGINE, actor: str = "admin"
) -> bool:
    mid = str(model_id or "").strip()
    if not mid:
        return False
    eng = str(engine or "").strip().lower()
    if eng not in VALID_ENGINES:
        raise ValueError(f"model_override.engine must be one of {VALID_ENGINES}")
    overrides = _raw_model_overrides()
    per_engine = overrides.get(eng) or {}
    if mid not in per_engine:
        return False
    per_engine = dict(per_engine)
    per_engine.pop(mid, None)
    overrides[eng] = per_engine
    _persist_model_overrides(overrides, actor=actor)
    return True


def _gateway_snapshot(engine: str) -> dict[str, Any]:
    base = gateway_base(engine)
    key = gateway_api_key(engine)
    return {
        "base_url": base or None,
        "api_key": key or None,
        "api_key_configured": bool(key),
        "api_key_fingerprint": _fingerprint(key) if key else None,
    }


def snapshot() -> dict[str, Any]:
    """Admin payload. Includes secrets needed to initialize the settings form."""
    gitlab_key = gitlab_token()
    key_in_db = _has_db(KEY_GATEWAY_KEY)
    key_in_env = bool(_env_str("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"))
    codex_key_in_db = _has_db(KEY_CODEX_GATEWAY_KEY)
    codex_key_in_env = bool(_env_str("CODEX_API_KEY", "OPENAI_API_KEY"))
    claude_gw = _gateway_snapshot(DEFAULT_ENGINE)
    codex_gw = _gateway_snapshot(ENGINE_CODEX)
    return {
        "public_base_url": public_base_url(),
        "gateway": claude_gw,
        "codex_gateway": codex_gw,
        "gateways": {
            DEFAULT_ENGINE: claude_gw,
            ENGINE_CODEX: codex_gw,
        },
        "oneshot": {
            engine: (oneshot_model(engine) or None) for engine in VALID_ENGINES
        },
        "session_policy": {
            "idle_ms": sessions_idle_ms(),
            "scope": "claude+codex",
        },
        "upload": {
            "max_bytes": upload_max_bytes(),
            "ssh_enabled": ssh_upload_enabled(),
        },
        "workspace": {
            "quota_enabled": workspace_quota_enabled(),
            "quota_bytes": workspace_quota_bytes(),
            "quota_min_bytes": WORKSPACE_QUOTA_BYTES_MIN,
            "quota_max_bytes": WORKSPACE_QUOTA_BYTES_MAX,
        },
        "token_quota": {
            "quota_5h": token_quota_5h(),
            "day_start": token_quota_schedule()[0],
            "timezone": token_quota_schedule()[1],
            "quota_max": TOKEN_QUOTA_MAX,
        },
        "gitlab": {
            "base_url": gitlab_base_url() or None,
            "project_path": gitlab_project_path() or None,
            "token": gitlab_key or None,
            "token_configured": bool(gitlab_key),
            "token_fingerprint": _fingerprint(gitlab_key) if gitlab_key else None,
            "configured": gitlab_configured(),
        },
        "model_overrides": {
            engine: model_overrides(engine) for engine in VALID_ENGINES
        },
        "sources": {
            "public_base_url": _source(
                KEY_PUBLIC_BASE_URL,
                bool(_settings_attr("public_base_url") or _env_str("AWB_PUBLIC_BASE_URL")),
            ),
            "gateway_base_url": _source(KEY_GATEWAY_BASE, bool(_env_str("ANTHROPIC_BASE_URL"))),
            "gateway_api_key": "db" if key_in_db else ("env" if key_in_env else "missing"),
            "codex_gateway_base_url": _source(
                KEY_CODEX_GATEWAY_BASE, bool(_env_str("CODEX_BASE_URL", "OPENAI_BASE_URL"))
            ),
            "codex_gateway_api_key": (
                "db" if codex_key_in_db else ("env" if codex_key_in_env else "missing")
            ),
            "sessions_idle_ms": _source(KEY_SESSIONS_IDLE, bool(_env_str("AWB_SESSION_IDLE_MS"))),
            "upload_max_bytes": _source(
                KEY_UPLOAD_MAX,
                bool(_settings_attr("upload_max_bytes") or _env_str("AWB_UPLOAD_MAX_BYTES")),
            ),
            "upload_ssh_enabled": _source(
                KEY_UPLOAD_SSH, bool(_env_str("AWB_UPLOAD_SSH_ENABLED"))
            ),
            "workspace_quota_enabled": _source(
                KEY_WS_QUOTA_ENABLED,
                bool(
                    _settings_attr("workspace_quota_enabled")
                    or _env_str("AWB_WORKSPACE_QUOTA_ENABLED")
                ),
            ),
            "workspace_quota_bytes": _source(
                KEY_WS_QUOTA_BYTES,
                bool(
                    _settings_attr("workspace_quota_bytes")
                    or _env_str("AWB_WORKSPACE_QUOTA_BYTES")
                ),
            ),
            "token_quota_5h": _source(
                KEY_TOKEN_QUOTA_5H, bool(_env_str("AWB_TOKEN_QUOTA_5H"))
            ),
            "gitlab_base_url": _source(KEY_GITLAB_BASE, bool(_env_str("AWB_GITLAB_BASE_URL"))),
            "gitlab_project_path": _source(
                KEY_GITLAB_PROJECT, bool(_env_str("AWB_GITLAB_PROJECT_PATH"))
            ),
            "gitlab_token": "db"
            if _has_db(KEY_GITLAB_TOKEN)
            else ("env" if bool(_env_str("AWB_GITLAB_TOKEN")) else "missing"),
            "model_overrides": "db" if _has_db(KEY_MODEL_OVERRIDES) else "default",
        },
    }


def apply_patch(patch: dict[str, Any], *, actor: str = "admin") -> list[str]:
    """Persist provided fields. Empty gateway_api_key means leave unchanged."""
    if not isinstance(patch, dict):
        raise ValueError("patch must be an object")
    changed: list[str] = []
    if "token_quota_day_start" in patch or "token_quota_timezone" in patch:
        current_start, current_timezone = token_quota_schedule()
        validate_quota_schedule(patch.get("token_quota_day_start", current_start), patch.get("token_quota_timezone", current_timezone))

    if "public_base_url" in patch and patch["public_base_url"] is not None:
        url = _normalize_url(str(patch["public_base_url"]), field="public_base_url")
        _write(KEY_PUBLIC_BASE_URL, url, actor=actor)
        changed.append("public_base_url")

    for engine, url_field, key_field, clear_field, db_base_key, db_api_key in (
        (
            DEFAULT_ENGINE,
            "gateway_base_url",
            "gateway_api_key",
            "clear_gateway_api_key",
            KEY_GATEWAY_BASE,
            KEY_GATEWAY_KEY,
        ),
        (
            ENGINE_CODEX,
            "codex_gateway_base_url",
            "codex_gateway_api_key",
            "clear_codex_gateway_api_key",
            KEY_CODEX_GATEWAY_BASE,
            KEY_CODEX_GATEWAY_KEY,
        ),
    ):
        if url_field in patch and patch[url_field] is not None:
            url = _normalize_url(str(patch[url_field]), field=url_field)
            previous = gateway_base(engine)
            _write(db_base_key, url, actor=actor)
            if gateway_base(engine) != previous:
                changed.append(url_field)

        if patch.get(clear_field):
            previous = gateway_api_key(engine)
            _delete(db_api_key)
            if gateway_api_key(engine) != previous:
                changed.append(key_field)
        else:
            raw_key = patch.get(key_field)
            if isinstance(raw_key, str) and raw_key.strip():
                key = raw_key.strip()
                if len(key) > 4096:
                    raise ValueError(f"{key_field} too long")
                previous = gateway_api_key(engine)
                _write(db_api_key, key, actor=actor)
                if gateway_api_key(engine) != previous:
                    changed.append(key_field)

    if "sessions_idle_ms" in patch and patch["sessions_idle_ms"] is not None:
        n = int(patch["sessions_idle_ms"])
        if n < SESSIONS_IDLE_MS_MIN or n > SESSIONS_IDLE_MS_MAX:
            raise ValueError(
                f"sessions_idle_ms must be {SESSIONS_IDLE_MS_MIN}-{SESSIONS_IDLE_MS_MAX}"
            )
        _write(KEY_SESSIONS_IDLE, n, actor=actor)
        changed.append("sessions_idle_ms")

    if "upload_max_bytes" in patch and patch["upload_max_bytes"] is not None:
        n = int(patch["upload_max_bytes"])
        if n < UPLOAD_MAX_BYTES_MIN or n > UPLOAD_MAX_BYTES_MAX:
            raise ValueError(
                f"upload_max_bytes must be {UPLOAD_MAX_BYTES_MIN}-{UPLOAD_MAX_BYTES_MAX}"
            )
        _write(KEY_UPLOAD_MAX, n, actor=actor)
        changed.append("upload_max_bytes")

    if "upload_ssh_enabled" in patch and patch["upload_ssh_enabled"] is not None:
        raw = patch["upload_ssh_enabled"]
        if isinstance(raw, bool):
            enabled = raw
        else:
            enabled = str(raw).strip().lower() not in ("0", "false", "no", "off")
        _write(KEY_UPLOAD_SSH, enabled, actor=actor)
        changed.append("upload_ssh_enabled")

    if "workspace_quota_enabled" in patch and patch["workspace_quota_enabled"] is not None:
        raw = patch["workspace_quota_enabled"]
        if isinstance(raw, bool):
            enabled = raw
        else:
            enabled = str(raw).strip().lower() not in ("0", "false", "no", "off")
        _write(KEY_WS_QUOTA_ENABLED, enabled, actor=actor)
        changed.append("workspace_quota_enabled")

    if "gitlab_base_url" in patch and patch["gitlab_base_url"] is not None:
        raw = str(patch["gitlab_base_url"]).strip()
        if raw:
            url = _normalize_url(raw, field="gitlab_base_url")
            _write(KEY_GITLAB_BASE, url, actor=actor)
        else:
            _delete(KEY_GITLAB_BASE)
        changed.append("gitlab_base_url")

    if "gitlab_project_path" in patch and patch["gitlab_project_path"] is not None:
        path = str(patch["gitlab_project_path"]).strip().strip("/")
        if path:
            if not _GITLAB_PROJECT_RE.match(path) or len(path) > 256:
                raise ValueError("gitlab_project_path must look like group/project")
            _write(KEY_GITLAB_PROJECT, path, actor=actor)
        else:
            _delete(KEY_GITLAB_PROJECT)
        changed.append("gitlab_project_path")

    if patch.get("clear_gitlab_token"):
        _delete(KEY_GITLAB_TOKEN)
        changed.append("gitlab_token")
    else:
        raw_gl = patch.get("gitlab_token")
        if isinstance(raw_gl, str) and raw_gl.strip():
            token = raw_gl.strip()
            if len(token) > 4096:
                raise ValueError("gitlab_token too long")
            _write(KEY_GITLAB_TOKEN, token, actor=actor)
            changed.append("gitlab_token")

    if "workspace_quota_bytes" in patch and patch["workspace_quota_bytes"] is not None:
        n = int(patch["workspace_quota_bytes"])
        if n < 0 or n > WORKSPACE_QUOTA_BYTES_MAX:
            raise ValueError(f"workspace_quota_bytes must be 0-{WORKSPACE_QUOTA_BYTES_MAX}")
        _write(KEY_WS_QUOTA_BYTES, n, actor=actor)
        changed.append("workspace_quota_bytes")

    for field, key in (("token_quota_day_start", KEY_QUOTA_DAY_START), ("token_quota_timezone", KEY_QUOTA_TIMEZONE)):
        if field in patch:
            _write(key, patch[field], actor=actor)
            changed.append(field)

    if "token_quota_5h" in patch and patch["token_quota_5h"] is not None:
        n = int(patch["token_quota_5h"])
        if n < 0 or n > TOKEN_QUOTA_MAX:
            raise ValueError(f"token_quota_5h must be 0-{TOKEN_QUOTA_MAX}")
        _write(KEY_TOKEN_QUOTA_5H, n, actor=actor)
        changed.append("token_quota_5h")

    if "model_overrides" in patch and patch["model_overrides"] is not None:
        raw = patch["model_overrides"]
        if not isinstance(raw, dict):
            raise ValueError("model_overrides must be an object of {engine: {model_id: {...}}}")
        # 已按引擎分（CP 推下来 / 本地写入都走这条）；旧格式 {model_id: {...}} 也吃，
        # 一律当 claude。
        if any(isinstance(key, str) and key in VALID_ENGINES for key in raw):
            normalized: dict[str, dict[str, dict[str, Any]]] = {}
            for engine, per_engine in raw.items():
                eng = str(engine or "").strip().lower()
                if eng not in VALID_ENGINES or not isinstance(per_engine, dict):
                    continue
                entries: dict[str, dict[str, Any]] = {}
                for mid, val in per_engine.items():
                    mid = str(mid or "").strip()
                    if not mid or not isinstance(val, dict):
                        continue
                    entries[mid] = _normalize_override_entry(mid, val)
                if entries:
                    normalized[eng] = entries
        else:
            entries = {}
            for mid, val in raw.items():
                mid = str(mid or "").strip()
                if not mid or not isinstance(val, dict):
                    continue
                entries[mid] = _normalize_override_entry(mid, val)
            normalized = {DEFAULT_ENGINE: entries} if entries else {}
        _persist_model_overrides(normalized, actor=actor)
        changed.append("model_overrides")

    if "effort_probes" in patch and patch["effort_probes"] is not None:
        raw = patch["effort_probes"]
        if not isinstance(raw, dict):
            raise ValueError("effort_probes must be an object of {engine: {model_id: {...}}}")
        # 控制面探测完把整份结果推下来；节点侧只读。形状与 model_overrides 同源，
        # 但存的是上游实测，与人工覆盖分开。
        store: dict[str, dict[str, Any]] = {}
        for engine, per_engine in raw.items():
            eng = str(engine or "").strip().lower()
            if eng not in VALID_ENGINES or not isinstance(per_engine, dict):
                continue
            entries: dict[str, dict[str, Any]] = {}
            for mid, val in per_engine.items():
                mid = str(mid or "").strip()
                if not mid or not isinstance(val, dict):
                    continue
                entries[mid] = dict(val)
            if entries:
                store[eng] = entries
        if store:
            _write(KEY_EFFORT_PROBES, store, actor=actor)
        else:
            _delete(KEY_EFFORT_PROBES)
        changed.append("effort_probes")

    if "model_groups" in patch and patch["model_groups"] is not None:
        raw = patch["model_groups"]
        if not isinstance(raw, dict):
            raise ValueError("model_groups must be an object of {group_id: {engine: [model_id]}}")
        groups: dict[str, dict[str, list[str]]] = {}
        for gid, value in raw.items():
            gid = str(gid or "").strip()
            if not gid:
                continue
            if not isinstance(value, dict):
                continue
            per_engine: dict[str, list[str]] = {}
            for engine, model_ids in value.items():
                eng = str(engine or "").strip().lower()
                if eng not in VALID_ENGINES or not isinstance(model_ids, list):
                    continue
                per_engine[eng] = [mid for mid in (str(m).strip() for m in model_ids) if mid]
            groups[gid] = per_engine
        _write(KEY_MODEL_GROUPS, groups, actor=actor)
        changed.append("model_groups")

    if "default_model_group_id" in patch:
        raw = patch["default_model_group_id"]
        _write(KEY_MODEL_DEFAULT_GROUP, str(raw).strip() if raw else "", actor=actor)
        changed.append("default_model_group_id")

    return changed


def apply_to_environ() -> None:
    """Push resolved values into process env so child allowlists still work."""
    os.environ["AWB_PUBLIC_BASE_URL"] = public_base_url()
    base = gateway_base()
    if base:
        os.environ["ANTHROPIC_BASE_URL"] = base
    elif _has_db(KEY_GATEWAY_BASE):
        os.environ.pop("ANTHROPIC_BASE_URL", None)
    key = gateway_api_key()
    if key:
        os.environ["ANTHROPIC_API_KEY"] = key
        os.environ["ANTHROPIC_AUTH_TOKEN"] = key
    elif _has_db(KEY_GATEWAY_KEY):
        os.environ.pop("ANTHROPIC_API_KEY", None)
        os.environ.pop("ANTHROPIC_AUTH_TOKEN", None)
    # Claude 的模型别名路由随网关实时清单走(见 models.alias_models);网关没给
    # 清单时一个都不设 —— 与其塞一个猜出来的模型名,不如让 Claude 自己报错。
    from awb_common.engine import models as _models

    aliases = _models.alias_models()
    for name in ("ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL",
                 "ANTHROPIC_DEFAULT_HAIKU_MODEL"):
        if name in aliases:
            os.environ[name] = aliases[name]
        else:
            os.environ.pop(name, None)
    os.environ.pop("ANTHROPIC_MODEL", None)
    os.environ["AWB_UPLOAD_MAX_BYTES"] = str(upload_max_bytes())
    os.environ["AWB_UPLOAD_SSH_ENABLED"] = "true" if ssh_upload_enabled() else "false"
    os.environ["AWB_WORKSPACE_QUOTA_ENABLED"] = "true" if workspace_quota_enabled() else "false"
    os.environ["AWB_WORKSPACE_QUOTA_BYTES"] = str(workspace_quota_bytes())
    os.environ["AWB_TOKEN_QUOTA_5H"] = str(token_quota_5h())


def apply_live(*, settings: Any | None = None, admin: Any | None = None) -> None:
    """Mutate in-process Settings / AdminService without restart."""
    target = settings if settings is not None else _settings
    if target is not None:
        target.public_base_url = public_base_url()
        target.upload_max_bytes = upload_max_bytes()
        target.workspace_quota_enabled = workspace_quota_enabled()
        target.workspace_quota_bytes = workspace_quota_bytes()
    if admin is not None:
        admin.public_base_url = public_base_url()
