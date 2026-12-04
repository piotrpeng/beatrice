"""Gateway model discovery for AWB Server.

Fetches OpenAI-compatible ``/v1/models`` from ANTHROPIC_BASE_URL (lab gateway)
and falls back to configured ANTHROPIC_MODEL when the probe fails.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
import urllib.error
import urllib.request
from typing import Any

from awb_common import json_codec
from awb_common.engine import DEFAULT_ENGINE, ENGINE_CODEX, VALID_ENGINES
from awb_common.engine.gateway_url import gateway_endpoint

log = logging.getLogger("awb.engine.models")


CLAUDE_PERMISSION_MODES: list[dict[str, str]] = [
    {
        "id": "ask",
        "display_name": "Ask permissions",
        "description": "Always ask before making changes",
    },
    {
        "id": "acceptEdits",
        "display_name": "Auto accept edits",
        "description": "Automatically accept all file edits",
    },
    {
        "id": "auto",
        "display_name": "Auto",
        "description": "Auto-approve safe in-workspace actions; ask before out-of-workspace or risky ones",
    },
    {
        "id": "bypassPermissions",
        "display_name": "Bypass permissions",
        "description": "Accepts all permissions",
    },
]

CLAUDE_EFFORTS: list[dict[str, str]] = [
    {"id": "low", "display_name": "Low"},
    {"id": "medium", "display_name": "Medium"},
    {"id": "high", "display_name": "High"},
]

# Codex 的权限模型是 approval policy + sandbox mode，不是 Claude 那套
# ask/acceptEdits/auto/bypassPermissions 四档。桌面侧 maker permissionMode 选择器对
# codex 只暴露 3 档（没有 acceptEdits），且展示文案不同 —— 取值抄自
# client/packages/maker-core/src/agents/codex/index.ts 的 CODEX_PERMISSION_MODES，
# 这是 codex 引擎真实接受、desktop 会原样发回来的 id，不是照 Claude 编的。
CODEX_PERMISSION_MODES: list[dict[str, str]] = [
    {
        "id": "ask",
        "display_name": "Default permissions",
        "description": "工作区内可读写，需要更多权限时询问",
    },
    {
        "id": "auto",
        "display_name": "Auto",
        "description": "工作区沙箱内自动执行，越界操作交给自动审查器；高风险操作可能拒绝或询问",
    },
    {
        "id": "bypassPermissions",
        "display_name": "Full access",
        "description": "可改任意文件、跑联网命令，免询问；风险高",
    },
]

# Codex 的 reasoning effort 档位，同样抄自 index.ts 的 CODEX_EFFORTS —— 6 档
# (low/medium/high/xhigh/max/ultra)，没有「minimal」：协议层 ReasoningEffort 虽然
# 定义了 minimal，但 index.ts 的 clampEffortForCodex 会把 minimal 收敛到 low
# （只有两个白名单模型例外），因此不作为通用可选档位下发。
CODEX_EFFORTS: list[dict[str, str]] = [
    {"id": "low", "display_name": "Low", "description": "Fast responses with minimal reasoning"},
    {"id": "medium", "display_name": "Medium", "description": "Balanced reasoning depth"},
    {"id": "high", "display_name": "High", "description": "Deeper reasoning for harder tasks"},
    {"id": "xhigh", "display_name": "Extra High", "description": "Extended reasoning budget"},
    {"id": "max", "display_name": "Max", "description": "Very high reasoning budget (model-dependent)"},
    {"id": "ultra", "display_name": "Ultra", "description": "Maximum reasoning budget (model-dependent)"},
]

# 本节点 codex 二进制的固定安装路径（codex-rs managed_install 的硬约束，
# 与 /opt/awb/cc-mgr 平级），跨组契约 §1 定死的路径，AWB_CODEX_BIN 可覆盖。
CODEX_DEFAULT_BIN = "/opt/awb/codex/packages/standalone/current/codex"

# 档位 id → 展示名。这是**展示与解析用**的全集，不等于任一引擎的可选档：
# 引擎真正能勾哪些由下面两份 *_EFFORT_IDS 决定。``none`` 只作探测结果的「关闭档」
# 标注，不进任何引擎的可选集（客户端 select 里没有它）。
EFFORT_LEVELS: dict[str, str] = {
    "none": "Off",
    "minimal": "Minimal",
    "low": "Low",
    "medium": "Medium",
    "high": "High",
    "xhigh": "Extra High",
    "max": "Max",
    "ultra": "Ultra",
}

# 引擎各自的可选档位全集（与客户端 clamp 后的真实可发 id 对齐，见
# maker-core clampEffortForClaude: minimal→low、ultra→max；Claude Code 的
# `applyFlagSettings({effortLevel})` 只认 low/medium/high/xhigh/max）。
# 探测结果、网关上报、管理端 override 一律按**该引擎的集合**过滤：把 Codex 的
# ultra 塞进 Claude 目录，用户选中后 Claude Code 会拒；反之 minimal 在 Claude
# 侧会被静默收敛成 low，显示与实际不符。
CLAUDE_EFFORT_IDS: tuple[str, ...] = ("low", "medium", "high", "xhigh", "max")
CODEX_EFFORT_IDS: tuple[str, ...] = (
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
)


def effort_ids_for_engine(engine: str = DEFAULT_ENGINE) -> tuple[str, ...]:
    """该引擎的可选档位全集（探测 / 上报 / 自定义都按它过滤）。"""
    return CODEX_EFFORT_IDS if engine == ENGINE_CODEX else CLAUDE_EFFORT_IDS

# 按模型 id 的启发式档位兜底（网关 capabilities 缺失时）。轻量模型(flash / lite /
# mini / haiku / nano)给三段，其余按当代旗舰给五段 —— 与桌面端
# model-discovery/anthropic 的 fallbackEffortBaseline 同策略。
_LITE_MODEL_PATTERN = re.compile(r"(?:flash|lite|mini|haiku|nano|luna)\b")
HEURISTIC_FULL_EFFORTS: list[str] = ["low", "medium", "high", "xhigh", "max"]
HEURISTIC_LITE_EFFORTS: list[str] = ["low", "medium", "high"]
DEFAULT_EFFORT = "medium"


def is_lite_model(model_id: str) -> bool:
    """轻量档模型（flash / lite / mini / haiku / nano / luna）。"""
    return bool(_LITE_MODEL_PATTERN.search((model_id or "").lower()))


def _heuristic_efforts(model_id: str, engine: str = DEFAULT_ENGINE) -> list[str]:
    """最后兜底：按模型 id 猜。**这是猜的，不是真值**，只在探测和上报都拿不到时用。

    探测结果（``effort_probes``）是首选，它记录的是上游 API 自己认哪些档。真值拿不到
    才落到这里，所以它保持与原实现同形状，但按引擎裁剪：猜出来的档也必须是该引擎
    可发的档。
    """
    base = HEURISTIC_LITE_EFFORTS if is_lite_model(model_id) else HEURISTIC_FULL_EFFORTS
    allowed = set(effort_ids_for_engine(engine))
    return [eid for eid in base if eid in allowed]


def _effort_ids_from_capability_object(raw: Any) -> list[str] | None:
    """官方 ``capabilities.effort``（**单数、对象**）→ 档位列表。

    这是 Anthropic 官方 ``/v1/models`` 的真实形状：``effort`` 是个对象，``low`` /
    ``medium`` / ``high`` / ``max`` 各带 ``{supported: bool}``，``xhigh`` 可能为
    null。旧解析器只认复数数组 ``capabilities.efforts``，把这份官方真值整个丢掉了
    —— 订阅模式于是退回启发式乱猜。这里按官方形状读，只收 ``supported`` 为真的档。

    ``supported: false`` 与字段缺席都算不支持；对象里出现但不在本引擎可选集里的档
    （例如 Claude 的 ``xhigh`` 在某些模型上）照收——那是官方明说的能力，过滤交给
    调用方按引擎做。
    """
    if not isinstance(raw, dict):
        return None
    if raw.get("supported") is False:
        return []
    out: list[str] = []
    declared = False
    for eid in ("minimal", "low", "medium", "high", "xhigh", "max", "ultra"):
        val = raw.get(eid)
        if isinstance(val, dict):
            declared = declared or isinstance(val.get("supported"), bool)
            if val.get("supported") is True:
                out.append(eid)
        elif isinstance(val, bool):
            declared = True
            if val:
                out.append(eid)
    return out if declared else None


def _efforts_from_gateway_entry(raw: Any, engine: str = DEFAULT_ENGINE) -> list[str] | None:
    """从网关/官方条目里抽档位，按该引擎可选集过滤。

    三种形状都认，优先级从上到下：
    1. ``capabilities.effort``（官方单数对象）—— Anthropic 官方目录的真形状；
    2. ``capabilities.efforts`` / ``effort_levels``（复数数组）—— 部分网关的扩展；
    3. 顶层 ``efforts`` / ``effort_levels`` / ``supported_reasoning_levels``。
    """
    caps = raw.get("capabilities")
    if isinstance(caps, dict):
        official = _effort_ids_from_capability_object(caps.get("effort"))
        if official is not None:
            return _valid_efforts(official, engine=engine)
        for key in ("efforts", "effort_levels"):
            val = caps.get(key)
            if isinstance(val, list):
                return _valid_efforts(val, engine=engine)
    for key in ("efforts", "effort_levels", "supported_reasoning_levels"):
        val = raw.get(key)
        if isinstance(val, list):
            return _valid_efforts(val, engine=engine)
    return None


def _valid_efforts(raw: list[Any], engine: str = DEFAULT_ENGINE) -> list[str]:
    """Filter raw effort values to this engine's legal ids, de-duplicated, order-preserving."""
    allowed = set(effort_ids_for_engine(engine))
    out: list[str] = []
    for item in raw:
        if isinstance(item, str):
            eid = item.strip()
        elif isinstance(item, dict):
            # ``supported_reasoning_levels`` 形状：``{"effort": "high", ...}``；
            # 也兼容 ``{id/name}`` 的通用形状。
            eid = str(item.get("effort") or item.get("id") or item.get("name") or "").strip()
        else:
            continue
        if eid in allowed and eid not in out:
            out.append(eid)
    return out


def _probe_efforts(model_id: str, engine: str = DEFAULT_ENGINE) -> dict[str, Any] | None:
    """该引擎下这个模型最近的档位探测结果，没有则 None。

    探测结果是**上游实测**出来的真值，比网关上报（常常什么都没有）和启发式都可信，
    所以在解析链里排在管理员覆盖之后、网关上报之前。形状与语义见
    ``awb_common.engine.effort_probe``。
    """
    from awb_common.admin import platform_settings as ps

    return ps.effort_probe(model_id, engine=engine)


#: codex bundled 目录的档位真值缓存：``(二进制 mtime, {slug: {...}})``。bundled 目录
#: 是本地二进制的常量，按 mtime 缓存避免在目录构建热路径上反复 fork codex。
_CODEX_BUNDLED_EFFORTS_CACHE: tuple[tuple[str, float], dict[str, dict[str, Any]]] | None = None


def _codex_bundled_efforts() -> dict[str, dict[str, Any]]:
    """codex 官方 bundled 目录里的 per-model 档位（``codex debug models --bundled``）。

    这是 codex 官方明说的能力，零成本（读本地二进制）。拿不到就返回空表，调用方
    继续往上报/启发式回落 —— bundled 只在「本机装了 codex」时可读，读不到不算错误。
    """
    global _CODEX_BUNDLED_EFFORTS_CACHE
    from awb_common.engine import codex_smart_subagent

    binary = _resolve_absolute("AWB_CODEX_BIN", CODEX_DEFAULT_BIN)
    if not binary:
        return {}
    try:
        stat = os.stat(binary)
    except OSError:
        return {}
    key = (binary, stat.st_mtime)
    if _CODEX_BUNDLED_EFFORTS_CACHE is not None and _CODEX_BUNDLED_EFFORTS_CACHE[0] == key:
        return _CODEX_BUNDLED_EFFORTS_CACHE[1]
    catalog = codex_smart_subagent.read_bundled_codex_catalog(binary)
    table = codex_smart_subagent.bundled_model_efforts(catalog)
    _CODEX_BUNDLED_EFFORTS_CACHE = (key, table)
    return table


def baseline_efforts(model_id: str, *, engine: str = DEFAULT_ENGINE) -> list[str]:
    """这个模型在某引擎下的档位**基线**（按模型，不含探测）。

    探测（``effort_probe``）只在这份基线上做减法 —— 拿掉上游明确拒绝的档，绝不加档。
    基线本身按模型给出：codex 自带 bundled 目录（官方明说的能力）优先，其次按模型名的
    启发式。这两个来源都与**具体是哪个模型**相关，不像网关 ``/v1/models`` 那样不报能力、
    也不像网关的错误文案那样报的是全网关枚举。

    **不读探测结果 / 网关上报**：前者是本函数的下游（读它会自我循环），后者在网关模式下
    通常为空（订阅模式才从官方目录自报）。
    """
    if engine == ENGINE_CODEX:
        bundled = _codex_bundled_efforts().get(model_id)
        if bundled and bundled.get("efforts"):
            filtered = _valid_efforts(list(bundled["efforts"]), engine=engine)
            if filtered:
                return filtered
    return _heuristic_efforts(model_id, engine)


def baseline_effort_source(model_id: str, *, engine: str = DEFAULT_ENGINE) -> str:
    """基线的来源标签：``bundled`` / ``heuristic``。"""
    if engine == ENGINE_CODEX:
        bundled = _codex_bundled_efforts().get(model_id)
        if bundled and bundled.get("efforts"):
            if _valid_efforts(list(bundled["efforts"]), engine=engine):
                return "bundled"
    return "heuristic"


def _effective_efforts(
    model_id: str, reported: Any = None, *, engine: str = DEFAULT_ENGINE
) -> list[str]:
    """Resolve per-model effort levels.

    优先级：**目录自身上报** > 探测结果 > codex bundled > 启发式。

    目录上报（官方 ``capabilities.effort``）排在探测之前，是因为它来自**当前认证模式
    真正要打的那条上游**：订阅模式下官方目录即权威，而探测结果是照着网关量的，跨模式
    复用会拿网关的答案盖掉官方的。网关模式上报通常为空（``/v1/models`` 不报能力），
    于是自然落到探测。两者都没有才用 codex bundled / 启发式。

    探测结果是**基线减去上游明确拒绝的档**（见 ``effort_probe.probe_model_efforts``），
    所以它一定落在 ``baseline_efforts`` 的子集里，不会比基线更宽。

    管理员自定义档位不在这一层：它由 ``apply_admin_overrides`` 在目录构建最后盖上，
    优先于这里的所有来源。

    ``engine`` 决定按哪份合法集过滤：两个引擎的档位集合本就不同（Codex 有 ultra /
    minimal，Claude 没有），共用一个集合会把档位串味。
    """
    reported_efforts = (
        _efforts_from_gateway_entry(reported, engine) if isinstance(reported, dict) else None
    )
    if reported_efforts is not None:
        return reported_efforts
    probe = _probe_efforts(model_id, engine)
    if probe and probe.get("efforts"):
        return _valid_efforts(list(probe["efforts"]), engine=engine)
    if engine == ENGINE_CODEX:
        bundled = _codex_bundled_efforts().get(model_id)
        if bundled and bundled.get("efforts"):
            filtered = _valid_efforts(list(bundled["efforts"]), engine=engine)
            if filtered:
                return filtered
    return _heuristic_efforts(model_id, engine)


def _effective_default_effort(
    model_id: str, efforts: list[str] | None = None, *, engine: str = DEFAULT_ENGINE
) -> str:
    """Resolve per-model default effort.

    优先级：探测结果 > codex bundled 自报 > ``high`` > 最高档 > ``medium``。前两者
    必须落在 ``levels`` 里 —— 管理员自定义的档位可能把它们排除掉。
    """
    levels = efforts or _effective_efforts(model_id, engine=engine)
    probe = _probe_efforts(model_id, engine)
    if probe and probe.get("default_effort") in levels:
        return str(probe["default_effort"])
    if engine == ENGINE_CODEX:
        bundled = _codex_bundled_efforts().get(model_id)
        if bundled and bundled.get("default_effort") in levels:
            return str(bundled["default_effort"])
    if "high" in levels:
        return "high"
    if levels:
        return levels[-1]
    return DEFAULT_EFFORT


def mid_for(reported: Any) -> str:
    """Best-effort model id from a raw gateway entry (used by effort fallbacks)."""
    if isinstance(reported, dict):
        return str(reported.get("id") or reported.get("model") or reported.get("name") or "").strip()
    return ""


def _gateway_base(engine: str = DEFAULT_ENGINE) -> str:
    from awb_common.admin import platform_settings as ps

    return ps.gateway_base(engine)


def _gateway_key(engine: str = DEFAULT_ENGINE) -> str:
    from awb_common.admin import platform_settings as ps

    return ps.gateway_api_key(engine)


def _resolve_absolute(env_name: str, default: str) -> str | None:
    """Resolve a (possibly bare) command name to its absolute path.

    The desktop's AWB remoteCcQueryFactory forwards this as
    pathToClaudeCodeExecutable; the SDK requires an absolute path (it rejects a
    bare command name). Falls back to shutil.which() when the value is not
    already absolute.
    """
    import shutil

    raw = (os.environ.get(env_name) or "").strip() or default
    if not raw:
        return None
    if os.path.isabs(raw):
        return raw
    # shutil.which() walks PATH every call; agent_capabilities runs it per
    # session-open RPC and it was measurably slow/unstable inside uvicorn.
    # Cache the resolved path — the binary location is static for a container.
    key = (env_name, raw)
    hit = _resolve_absolute_cache.get(key)
    if hit is not None:
        return hit or None
    resolved = shutil.which(raw)
    _resolve_absolute_cache[key] = resolved or ""
    return resolved or None


_resolve_absolute_cache: dict[tuple[str, str], str] = {}


def _claude_code_version() -> str | None:
    """本节点实测的 claude 版本;探不到返回 None(engine_auth 内部按进程缓存)。"""
    from awb_common.engine import engine_auth

    return engine_auth.detect_claude_code_version()


# "" 哨兵 = 探过但没探到，与 _resolve_absolute_cache 同款写法（models.py 已有的
# 轻量缓存惯例），不引入新的锁：探测结果对同一容器是幂等的，竞态最多多跑一次
# 子进程，不影响正确性。
_codex_version_cache: dict[str, str] = {}
_CODEX_VERSION_CACHE_KEY = "codex_version"


def _codex_version() -> str | None:
    """本节点实测的 `codex --version`；探不到返回 None，与 `_claude_code_version()`
    同款降级语义——桌面「关于」页据此显示「尚未就绪」，不能拿别的值冒充探测成功。

    不经 engine_auth/codex_auth 转手：这只是"跑一下二进制读版本号"，不涉及订阅
    凭证，不需要过凭证边界那层。
    """
    hit = _codex_version_cache.get(_CODEX_VERSION_CACHE_KEY)
    if hit is not None:
        return hit or None
    import subprocess

    version: str | None = None
    binary = _resolve_absolute("AWB_CODEX_BIN", CODEX_DEFAULT_BIN)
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
    _codex_version_cache[_CODEX_VERSION_CACHE_KEY] = version or ""
    return version


def _upload_max_bytes() -> int:
    """Admin-configurable upload cap; falls back to 500MB."""
    from awb_common.admin import platform_settings as ps

    return ps.upload_max_bytes()


def _ssh_upload_enabled() -> bool:
    """Admin switch for uploading into ssh:// projects; defaults to off."""
    from awb_common.admin import platform_settings as ps

    return ps.ssh_upload_enabled()


def alias_models() -> dict[str, str]:
    """Claude Code 的模型别名路由(``ANTHROPIC_DEFAULT_{SONNET,HAIKU,OPUS}_MODEL``)。

    Claude 内部按 sonnet / haiku / opus 这三个别名要模型(子代理、压缩等碎活走
    haiku)。网关里没有这些名字,不映射的话 Claude 会拿真实的 ``claude-*-haiku-*``
    去打网关、必然 404 —— 所以必须给出映射。

    取值只认**网关此刻真有的模型**:每个别名先找 id 里带同名家族词的模型(多个取
    版本号最大的),子 agent 传 ``model: sonnet`` 才真落到 Sonnet;网关里没有这个
    家族时,sonnet / opus 退回第一个大模型,haiku 退回第一个轻量档。管理端指定了
    辅助模型时,haiku 用它 —— 那本来就是「一个便宜且确认能用的模型」,语义正好对上。

    网关清单拿不到时返回空 dict:宁可不设,也不要把一个猜出来的模型名塞进每个
    Claude 子进程。
    """
    from awb_common.admin import platform_settings as ps

    ids = gateway_model_ids()
    if not ids:
        return {}
    # sonnet / opus 是大模型别名,haiku 是小模型别名 —— 按档位分,不要都取清单第一个
    # (网关清单顺序是任意的,第一个可能正好是个 flash)。某一档为空时互相顶上。
    lite = next((mid for mid in ids if is_lite_model(mid)), None)
    full = next((mid for mid in ids if not is_lite_model(mid)), None)
    primary = full or lite
    lite = lite or primary
    pinned = ps.oneshot_model(DEFAULT_ENGINE)
    if pinned and pinned in ids:
        haiku = pinned
    else:
        haiku = _newest_of_family(ids, "haiku") or lite
    return {
        "ANTHROPIC_DEFAULT_SONNET_MODEL": _newest_of_family(ids, "sonnet") or primary,
        "ANTHROPIC_DEFAULT_OPUS_MODEL": _newest_of_family(ids, "opus") or primary,
        "ANTHROPIC_DEFAULT_HAIKU_MODEL": haiku,
    }


def subscription_alias_models() -> dict[str, str]:
    """订阅模式的别名路由:sonnet / opus / haiku 各指向订阅目录里同家族最新的模型。

    Kwork 给 Claude 的 ``availableModels`` 白名单只有完整 id。别名不钉死时 Claude
    按自带默认解析(sonnet→4.6、haiku→4.5),落在白名单外就被回落成主线模型,子 agent
    传 ``model: sonnet`` 在 Opus 主线下跑成 Opus。值带的 ``[1m]`` 后缀与客户端白名单同
    一口径(目录条目的 ``context_window`` ≥ 1M),字符串对不上也会被拦。目录里没有某个
    家族就不设,交回 Claude 自己的默认。
    """
    from awb_common.engine import engine_auth

    entries = {str(m["id"]): m for m in engine_auth.subscription_model_catalog() if m.get("id")}
    ids = list(entries)
    out: dict[str, str] = {}
    for key, family in (
        ("ANTHROPIC_DEFAULT_SONNET_MODEL", "sonnet"),
        ("ANTHROPIC_DEFAULT_OPUS_MODEL", "opus"),
        ("ANTHROPIC_DEFAULT_HAIKU_MODEL", "haiku"),
    ):
        newest = _newest_of_family(ids, family)
        if newest:
            window = entries[newest].get("context_window")
            big = isinstance(window, (int, float)) and window >= 1_000_000
            out[key] = f"{newest}[1m]" if big else newest
    return out


def _newest_of_family(ids: list[str], family: str) -> str | None:
    """id 里带 ``family`` 的模型中版本号最大的一个(claude-sonnet-5-5 > claude-sonnet-5)。"""
    matches = [mid for mid in ids if family in mid.lower()]
    if not matches:
        return None
    return max(matches, key=lambda mid: tuple(int(n) for n in re.findall(r"\d+", mid)))


# Known context windows for models the gateway does NOT report (its /v1/models
# probe has no context_window / max_model_len field). The desktop catalog and
# the context ring take this as authoritative. Operator-configured truth.
KNOWN_CONTEXT_WINDOWS: dict[str, int] = {
    "deepseek-v4-flash": 1_000_000,
    "claude-opus-4-6": 200_000,
    # 5.x 与 4.7 / 4.8 官方目录没上报窗口时(订阅模式),不能按 200k 兜底:
    # 这些模型都是 1M 档,与桌面内置模型表一致。
    "claude-opus-4-7": 1_000_000,
    "claude-opus-4-8": 1_000_000,
    "claude-fable-5": 1_000_000,
    "claude-fable-5-1": 1_000_000,
    "claude-mythos-5": 1_000_000,
    "claude-opus-5": 1_000_000,
    "claude-opus-5-5": 1_000_000,
    "claude-sonnet-5": 1_000_000,
    "claude-sonnet-5-5": 1_000_000,
    "claude-haiku-5-5": 1_000_000,
    "claude-sonnet-4-6": 200_000,
    "claude-sonnet-4-5": 200_000,
    "claude-haiku-4-5": 200_000,
}

# 网关既没上报窗口、已知表里也没有时的兜底值。取 1M 不取 128k：网关供的模型
# （gpt-* / grok-* 一类）多是 1M 档，按 128k 算反而更常错——圆环按小窗口画、
# auto-compact 提前触发。按 1M 估是乐观方向，个别确实更小的模型用管理端的
# 「上下文窗口」覆盖纠正。订阅模式不走这里（那条兜底是 200k，见
# ``_claude_context_window``）:Claude 官方目录自带窗口，不靠猜。
DEFAULT_CONTEXT_WINDOW = 1_000_000


def _known_context_window(model_id: str) -> int | None:
    return KNOWN_CONTEXT_WINDOWS.get(model_id)


def _catalog_overrides(
    engine: str, overrides: dict[str, dict[str, Any]] | None
) -> dict[str, dict[str, Any]]:
    """本次目录构建共用一份规范化覆盖表；独立调用时读取当前设置。"""
    if overrides is not None:
        return overrides
    from awb_common.admin import platform_settings as ps

    return ps.model_overrides(engine)


def _override_for(
    model_id: str, engine: str = DEFAULT_ENGINE, *,
    overrides: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    """Admin-configured override entry for a model id under one engine, if any.

    engine 是覆盖的第二层键：同一个 id 在两个引擎下各有一份，互不覆盖。
    """
    return _catalog_overrides(engine, overrides).get(model_id)


def allowed_model_ids(operator: Any, engine: str = DEFAULT_ENGINE) -> set[str] | None:
    """这个 operator 在这个引擎下能用的模型 id；``None`` = 不限制。

    谁能用哪些模型，只由模型分组决定。账号自己挂的组优先，没挂就落到平台的
    默认分组；两个都没有就返回 None 走全放行 —— 上线那一刻不能让全员断供。

    挂的组在平台配置里查不到（CP 还没把新分组推下来）同样按全放行处理。
    显式配成空清单的分组返回空集合，那是管理员的选择，不是没配。

    按引擎取：网关模式下两个引擎共享同一份 id 清单，只绑裸 id 等于「勾一个就对
    两个引擎同时放行」，想只给一边做不到。

    效力边界：本函数只用在 `list_models` 里过滤「看得见哪些模型」——**建会话 / 发送 /
    spawn 都不校验分组**（执行节点全仓不读 `model_group_id`）。所以「移出分组」的实际
    效果是「从选择器消失」，不是「发不出去」；客户端会把本地存过的失效模型选择就地
    降级来消除这个差。范围与理由见 docs/adr/0015-模型分组的效力边界与客户端降级.md。
    """
    from awb_common.admin import platform_settings as ps

    group_id = str(getattr(operator, "model_group_id", "") or "").strip()
    if not group_id:
        group_id = ps.default_model_group()
    if not group_id:
        return None
    groups = ps.model_groups()
    if group_id not in groups:
        return None
    return set(groups[group_id].get(engine) or [])


def _effective_context_window(
    model_id: str, reported: Any = None, *, engine: str = DEFAULT_ENGINE,
    overrides: dict[str, dict[str, Any]] | None = None,
) -> int:
    """Resolve context window: admin override > gateway-reported > known > default."""
    from awb_common.admin import platform_settings as ps

    override = _override_for(model_id, engine, overrides=overrides)
    if override and override.get("context_window"):
        return ps.normalize_context_window(model_id, int(override["context_window"]))
    if reported is not None:
        try:
            ctx = int(reported)
            if ctx > 0:
                return ps.normalize_context_window(model_id, ctx)
        except (TypeError, ValueError):
            pass
    known = _known_context_window(model_id)
    if known:
        return ps.normalize_context_window(model_id, known)
    return DEFAULT_CONTEXT_WINDOW


def _effective_display_name(
    model_id: str, reported: str | None, *, engine: str = DEFAULT_ENGINE,
    overrides: dict[str, dict[str, Any]] | None = None,
) -> str:
    override = _override_for(model_id, engine, overrides=overrides)
    if override and override.get("display_name"):
        return str(override["display_name"])
    return reported or model_id


def resolved_context_window(model_id: str, engine: str = DEFAULT_ENGINE) -> int | None:
    """Context window authoritative for the runtime (`[1m]` suffix math).

    Admin override wins; otherwise the known-window table. The gateway-reported
    window is intentionally NOT consulted here: runtime lookup must be cheap and
    deterministic (no /v1/models probe), and matches pre-override behavior.
    """
    from awb_common.admin import platform_settings as ps

    override = _override_for(model_id, engine)
    if override and override.get("context_window"):
        return ps.normalize_context_window(model_id, int(override["context_window"]))
    known = _known_context_window(model_id)
    return ps.normalize_context_window(model_id, known) if known else None


def claude_runtime_model_id(model_id: str) -> str:
    """Return the model id sent by the real gateway-backed Claude runtime."""
    window = resolved_context_window(model_id)
    if window and window >= 1_000_000:
        return f"{model_id}[1m]"
    return model_id


def _effort_source(
    model_id: str, reported: Any = None, *, engine: str = DEFAULT_ENGINE
) -> dict[str, Any]:
    """档位是从哪来的 + 探测元信息。管理端据此显示「实测 / 上报 / 猜测」。

    ``source`` 取值：``reported``（网关/官方目录上报）、``probe``（在基线上做过减法）、
    ``bundled``（codex 自带目录）、``heuristic``（按模型 id 猜的兜底）。管理员自定义
    （``custom``）由 ``apply_admin_overrides`` 最后盖上，不在这里判。
    判定顺序必须与 ``_effective_efforts`` 一致，否则展示的来源与实际生效的档位对不上。
    """
    reported_efforts = (
        _efforts_from_gateway_entry(reported, engine) if isinstance(reported, dict) else None
    )
    if reported_efforts is not None:
        return {"source": "reported"}
    probe = _probe_efforts(model_id, engine)
    if probe and probe.get("efforts"):
        # 档位集合与「引擎原生通道认不认 effort」是两件事，分开带到管理端：
        # ``native_effort_effective`` 为 False 时，档位是真的，但该引擎经这条网关发送时
        # effort 可能不生效（实测 lab 网关 /v1/messages 就是这种），要单独提醒。
        # ``baseline_efforts`` / ``rejected`` 说明这次减法从基线里拿掉了什么。
        return {
            "source": "probe",
            "confidence": probe.get("confidence"),
            "method": probe.get("method"),
            "protocol": probe.get("protocol"),
            "native_protocol": probe.get("native_protocol"),
            "native_effort_effective": probe.get("native_effort_effective"),
            "channel_note": probe.get("channel_note"),
            "baseline_efforts": probe.get("baseline_efforts"),
            "baseline_source": probe.get("baseline_source"),
            "rejected": probe.get("rejected"),
            "probed_at": probe.get("probed_at"),
            "detail": probe.get("detail"),
        }
    if engine == ENGINE_CODEX:
        bundled = _codex_bundled_efforts().get(model_id)
        if bundled and bundled.get("efforts"):
            return {"source": "bundled", "detail": "codex bundled catalog"}
    return {"source": "heuristic"}


def apply_effort_probe_overlay(
    catalog: Any, probes: Any, engine: str = DEFAULT_ENGINE, overrides: Any = None
) -> Any:
    """把「控制面当前持有的档位探测结果」覆盖到一份目录快照上。

    目录快照是**执行节点**构建的（节点读自己那份 platform_settings）。节点要等下一次
    心跳才领到新探测结果（实测约 25s），所以控制面探测后立刻取目录会拿到探测前的旧值；
    更糟的是那次「刷新成功」会把旧目录按 300s TTL 缓存，期间不再重试，管理端就长期显示
    「未探测」。控制面才是探测结果的事实源，所以展示时用它覆盖，不必等节点时序。

    ``probes`` 是**控制面自己持有的**该引擎探测结果（``{model_id: {...}}``，来自
    runtime.config 的 settings.effort_probes）。**不能**在这里走 ``_probe_efforts()``：
    那个读 ``models.effort_probes`` 键，只有节点有（节点领到 runtime.config 后写进去），
    控制面上是空的 —— 这正是「点探测后同一响应里目录仍显示未探测」的原因。

    只覆盖**非目录上报**的条目：订阅模式官方目录自带 ``capabilities.effort``（来源
    ``reported``）是权威，不能被照网关量的探测结果盖掉。没有探测结果的条目原样保留
    （启发式 / codex bundled / 上报）。

    ``overrides`` 是控制面持有的该引擎管理员覆盖（``{model_id: {"efforts": [...]}}``），
    时序理由同上：自定义档位优先于一切，存了就立刻盖上。节点快照里还带着已被清掉的
    自定义档位时，先退回基线，再按探测结果覆盖。
    """
    if not isinstance(catalog, dict) or not isinstance(probes, dict):
        return catalog
    entries = catalog.get("models")
    if not isinstance(entries, list):
        return catalog
    overrides = overrides if isinstance(overrides, dict) else {}
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        mid = str(entry.get("id") or "").strip()
        if not mid:
            continue
        custom = (overrides.get(mid) or {}).get("efforts")
        if custom and _apply_custom_efforts(entry, list(custom), engine):
            continue
        source = entry.get("effort_source")
        if isinstance(source, dict) and source.get("source") == "custom":
            baseline = baseline_efforts(mid, engine=engine)
            entry["efforts"] = baseline
            entry["default_effort"] = _probe_default_effort({}, baseline)
            entry["effort_source"] = {"source": baseline_effort_source(mid, engine=engine)}
            source = entry["effort_source"]
        if isinstance(source, dict) and source.get("source") == "reported":
            continue
        probe = probes.get(mid)
        if not (isinstance(probe, dict) and probe.get("efforts")):
            continue
        efforts = _valid_efforts(list(probe["efforts"]), engine=engine)
        if not efforts:
            continue
        entry["efforts"] = efforts
        entry["default_effort"] = _probe_default_effort(probe, efforts)
        entry["effort_source"] = {
            "source": "probe",
            "confidence": probe.get("confidence"),
            "method": probe.get("method"),
            "protocol": probe.get("protocol"),
            "native_protocol": probe.get("native_protocol"),
            "native_effort_effective": probe.get("native_effort_effective"),
            "channel_note": probe.get("channel_note"),
            "baseline_efforts": probe.get("baseline_efforts"),
            "baseline_source": probe.get("baseline_source"),
            "rejected": probe.get("rejected"),
            "probed_at": probe.get("probed_at"),
            "detail": probe.get("detail"),
        }
    return catalog


def _apply_custom_efforts(entry: dict[str, Any], raw: list[Any], engine: str) -> bool:
    """把管理员自定义档位写进目录条目；过滤后为空（全是别的引擎的档）就不动。"""
    efforts = _valid_efforts(raw, engine=engine)
    if not efforts:
        return False
    entry["efforts"] = efforts
    entry["default_effort"] = _effective_default_effort(
        str(entry.get("id") or ""), efforts, engine=engine
    )
    entry["effort_source"] = {"source": "custom"}
    return True


def _probe_default_effort(probe: dict[str, Any], efforts: list[str]) -> str:
    """探测结果里的默认档；缺失或不在集合里就按 high > medium > 末档推。"""
    raw = probe.get("default_effort")
    if isinstance(raw, str) and raw in efforts:
        return raw
    if "high" in efforts:
        return "high"
    if "medium" in efforts:
        return "medium"
    return efforts[-1]


_GATEWAY_RESOURCE_TYPE_TAGS = frozenset({"model", "models"})

_GATEWAY_MODE_ALIASES: dict[str, str] = {
    "image": "image_generation",
    "video": "video_generation",
    "tts": "audio_speech",
    "stt": "audio_transcription",
    "asr": "audio_transcription",
}

_LEGACY_COMPLETION_RE = re.compile(
    r"^(?:babbage-002|davinci-002|gpt-3\.5-turbo-instruct|text-davinci-\d{3}|"
    r"text-curie-001|text-babbage-001|text-ada-001|code-davinci-002)$"
)


def _infer_model_mode_from_id(model_id: str) -> str:
    """对齐桌面端 ``classification.ts`` 的非对话模型识别规则，未命中一律归为 ``chat``。"""
    mid = model_id.strip().lower()
    tail = mid.rsplit("/", 1)[-1]
    if "embedding" in mid or mid.startswith("voyage/") or mid.startswith("embed-") or tail.startswith("embed-"):
        return "embedding"
    if "image" in mid or mid.startswith("dall-e") or tail.startswith("dall-e"):
        return "image_generation"
    if (
        re.search(r"seedance|happyhorse|-t2v|-i2v|-r2v", mid)
        or re.match(r"^(?:sora|veo-)", mid)
        or re.match(r"^(?:sora|veo-)", tail)
    ):
        return "video_generation"
    if "moderation" in mid or "rerank" in mid or _LEGACY_COMPLETION_RE.match(mid) or _LEGACY_COMPLETION_RE.match(tail):
        return "other"
    if mid.startswith("elevenlabs/scribe") or re.search(r"transcribe|whisper|asr", mid):
        return "audio_transcription"
    if mid.startswith("elevenlabs/eleven") or re.search(r"speech|tts", mid):
        return "audio_speech"
    if re.match(r"^(?:gpt-realtime|gpt-4o-realtime)", mid) or re.match(r"^(?:gpt-realtime|gpt-4o-realtime)", tail) or "gemini-omni" in mid:
        return "realtime"
    return "chat"


def _resolve_gateway_model_mode(model_id: str, raw: dict[str, Any] | None = None) -> str:
    """解析网关模型条目的能力 ``mode``。

    Anthropic / OneAPI / NewAPI 等兼容网关的 ``/v1/models`` 条目会带资源类型字段
    ``"type": "model"``（同 ``"object": "model"``），它表示对象种类而非能力模式；若原样当成
    ``mode="model"`` 下发，桌面端 ``isChatEligible``（只放行 ``chat`` / ``responses``）会把
    整份目录全部判成非对话端点过滤掉。
    """
    if isinstance(raw, dict):
        for key in ("mode", "type"):
            val = raw.get(key)
            if not isinstance(val, str):
                continue
            cleaned = val.strip()
            if not cleaned or cleaned.lower() in _GATEWAY_RESOURCE_TYPE_TAGS:
                continue
            return _GATEWAY_MODE_ALIASES.get(cleaned.lower(), cleaned)
    return _infer_model_mode_from_id(model_id)


def _normalize_model_entry(
    raw: Any, engine: str = DEFAULT_ENGINE, *,
    overrides: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    """一个网关条目 → 目录条目。``engine`` 决定读哪一份管理端覆盖。"""
    overrides = _catalog_overrides(engine, overrides)
    if isinstance(raw, str):
        mid = raw.strip()
        if not mid:
            return None
        return {
            "id": mid,
            "name": _effective_display_name(mid, mid, engine=engine, overrides=overrides),
            "display_name": _effective_display_name(mid, mid, engine=engine, overrides=overrides),
            "context_window": _effective_context_window(mid, engine=engine, overrides=overrides),
            "efforts": _effective_efforts(mid, None, engine=engine),
            "default_effort": _effective_default_effort(mid, engine=engine),
            "effort_source": _effort_source(mid, None, engine=engine),
            "mode": _resolve_gateway_model_mode(mid),
            "override": bool(_override_for(mid, engine, overrides=overrides)),
        }
    if not isinstance(raw, dict):
        return None
    mid = str(raw.get("id") or raw.get("model") or raw.get("name") or "").strip()
    if not mid:
        return None
    name = str(raw.get("name") or raw.get("display_name") or mid).strip() or mid
    ctx = raw.get("context_window") or raw.get("context_length") or raw.get("max_model_len")
    try:
        # Prefer the admin override, then the gateway-reported window, then the
        # known-window table, then the default.
        context_window = _effective_context_window(mid, ctx, engine=engine, overrides=overrides)
    except (TypeError, ValueError):
        context_window = _effective_context_window(mid, engine=engine, overrides=overrides)
    if context_window <= 0:
        context_window = _effective_context_window(mid, engine=engine, overrides=overrides)
    mode = _resolve_gateway_model_mode(mid, raw)
    efforts = _effective_efforts(mid, raw, engine=engine)
    return {
        "id": mid,
        "name": _effective_display_name(mid, name, engine=engine, overrides=overrides),
        "display_name": _effective_display_name(mid, name, engine=engine, overrides=overrides),
        "context_window": context_window,
        "efforts": efforts,
        "default_effort": _effective_default_effort(mid, efforts, engine=engine),
        "effort_source": _effort_source(mid, raw, engine=engine),
        "mode": mode,
        "override": bool(_override_for(mid, engine, overrides=overrides)),
    }


# Gateway model list TTL. The gateway probe is a full HTTP round-trip to
# ANTHROPIC_BASE_URL and every session open triggers model_list +
# agent_capabilities; without a cache the first message of a reconnected
# session pays 2-5s for an unchanged model list. 30s was too short: users
# typically space messages >30s apart, so every message re-hit the gateway.
# 5min keeps the list fresh (admin/gateway reconfig) while making the cache
# actually useful across consecutive messages.
_GATEWAY_MODELS_CACHE_TTL_SEC = 300.0
# {engine: (monotonic timestamp, raw items)} —— 按引擎独立缓存各自网关返回的原始条目。
_gateway_raw_cache: dict[str, tuple[float, list[Any]]] = {}


def gateway_model_ids(engine: str = DEFAULT_ENGINE) -> list[str]:
    """网关实时清单里的模型 id —— 网关能不能真的路由,只有它说了算。

    与 ``list_models()`` 的区别是**不含**管理端手工添加的模型:那些网关不一定供得
    出来,照发必然 404/503。挑辅助模型、别名路由这类「随便哪个能用的都行」的场景
    必须用这份,不能用目录。

    不按模型分组过滤:别名路由和辅助模型是平台内部挑一个便宜且能用的模型干碎活,
    用户在选择器里选不到它,跟着分组走只会让某些分组的人连子代理都起不来。
    """
    models, _ = _fetch_gateway_models(engine=engine)
    ids = [str(entry.get("id") or "").strip() for entry in models if isinstance(entry, dict)]
    return [mid for mid in ids if mid]


def invalidate_gateway_models_cache(engine: str | None = None) -> None:
    """Drop cached gateway models after endpoint credentials change."""
    if engine is None:
        _gateway_raw_cache.clear()
    else:
        _gateway_raw_cache.pop(engine, None)


def invalidate_model_catalogs() -> None:
    """Drop both mode catalogs so a switch cannot reuse the other mode's list."""
    from awb_common.engine import engine_auth

    invalidate_gateway_models_cache()
    engine_auth.invalidate_subscription_catalog_cache()


def _normalize_gateway_items(
    items: list[Any], engine: str, *,
    overrides: dict[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    overrides = _catalog_overrides(engine, overrides)
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in items:
        entry = _normalize_model_entry(raw, engine, overrides=overrides)
        if not entry or entry["id"] in seen:
            continue
        seen.add(entry["id"])
        out.append(entry)
    return out


def _fetch_gateway_models(
    timeout_sec: float = 5.0, *, force_refresh: bool = False, engine: str = DEFAULT_ENGINE,
    overrides: dict[str, dict[str, Any]] | None = None,
) -> tuple[list[dict[str, Any]], str | None]:
    overrides = _catalog_overrides(engine, overrides)
    now = time.monotonic()
    cached = _gateway_raw_cache.get(engine)
    if not force_refresh and cached is not None:
        cached_at, items = cached
        if now - cached_at < _GATEWAY_MODELS_CACHE_TTL_SEC:
            return _normalize_gateway_items(items, engine, overrides=overrides), None
    stale = cached[1] if cached is not None else []

    def failed(error: str) -> tuple[list[dict[str, Any]], str]:
        return (_normalize_gateway_items(stale, engine, overrides=overrides) if stale else []), error

    base = _gateway_base(engine)
    if not base:
        missing_env = "CODEX_BASE_URL not set" if engine == ENGINE_CODEX else "ANTHROPIC_BASE_URL not set"
        return failed(missing_env)
    url = gateway_endpoint(base, "/v1/models")
    headers = {"Accept": "application/json"}
    key = _gateway_key(engine)
    if key:
        headers["Authorization"] = f"Bearer {key}"
        headers["x-api-key"] = key
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            body = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return failed(f"gateway HTTP {e.code}")
    except Exception as e:  # noqa: BLE001 — probe must never crash RPC
        return failed(f"gateway probe failed: {e}")
    try:
        payload = json_codec.loads(body)
    except json.JSONDecodeError:
        return failed("gateway returned non-JSON")
    items: list[Any]
    if isinstance(payload, dict):
        data = payload.get("data")
        if isinstance(data, list):
            items = data
        elif isinstance(payload.get("models"), list):
            items = payload["models"]
        else:
            items = []
    elif isinstance(payload, list):
        items = payload
    else:
        items = []
    out = _normalize_gateway_items(items, engine, overrides=overrides)
    if not out:
        return failed("gateway returned no models")
    _gateway_raw_cache[engine] = (now, items)
    return out, None


def _manual_override_models(
    engine: str = DEFAULT_ENGINE, *,
    overrides: dict[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Entries for models the admin **manually added** (``manual`` flag) under this engine.

    只有显式手工添加的模型才注入目录：旧设计里「只要有一条覆盖就把模型拉回目录」，
    把已经下架的模型也救了回来，管理端点进去必然失败。手工项不属于上游，注入是它的
    唯一来源。
    """
    overrides = _catalog_overrides(engine, overrides)
    out: list[dict[str, Any]] = []
    for mid, ov in overrides.items():
        if not ov.get("manual"):
            continue
        display = _effective_display_name(mid, None, engine=engine, overrides=overrides)
        # 档位先按「探测 > 启发式」算，管理员自定义的档位随后由 apply_admin_overrides 盖上。
        efforts = _effective_efforts(mid, None, engine=engine)
        out.append(
            {
                "id": mid,
                "name": display,
                "display_name": display,
                "context_window": _effective_context_window(
                    mid, ov.get("context_window"), engine=engine, overrides=overrides
                ),
                "efforts": efforts,
                "default_effort": _effective_default_effort(mid, efforts, engine=engine),
                "effort_source": _effort_source(mid, None, engine=engine),
                "mode": "chat",
                "override": True,
                "manual": True,
            }
        )
    return out


def apply_admin_overrides(
    models: list[dict[str, Any]], *, inject_missing: bool = False, engine: str = DEFAULT_ENGINE,
    overrides: dict[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Stamp one engine's admin overrides onto a catalog in place.

    Gateway mode may inject ids the probe did not report (admin「添加模型」).
    Subscription mode only overlays attributes on ids already in the official
    catalog so a leftover gateway override cannot leak into the Claude list.

    ``engine`` 决定用哪一份覆盖表：两个引擎各一份，互不注入对方的模型。
    """
    from awb_common.admin import platform_settings as ps

    overrides = _catalog_overrides(engine, overrides)
    ids = {str(m.get("id") or "") for m in models}
    if inject_missing:
        for entry in _manual_override_models(engine, overrides=overrides):
            if entry["id"] not in ids:
                models.append(entry)
                ids.add(entry["id"])
    for entry in models:
        mid = str(entry.get("id") or "")
        ov = _override_for(mid, engine, overrides=overrides)
        if not ov:
            if ps.is_claude_model_id(mid) and entry.get("context_window"):
                entry["context_window"] = ps.normalize_context_window(
                    mid, int(entry["context_window"])
                )
            continue
        if ov.get("context_window"):
            entry["context_window"] = ps.normalize_context_window(mid, int(ov["context_window"]))
        if ov.get("display_name"):
            entry["display_name"] = str(ov["display_name"])
            entry["name"] = str(ov["display_name"])
        if ov.get("efforts"):
            _apply_custom_efforts(entry, list(ov["efforts"]), engine)
        entry["override"] = True
    return models


def list_models(
    *,
    force_refresh: bool = False,
    operator: Any = None,
    engine: str = "claude",
) -> dict[str, Any]:
    """RPC/HTTP payload: models + default + source.

    Branch on platform engine_auth mode:
    - gateway: probe ANTHROPIC_BASE_URL/v1/models (lab)
    - claude_subscription: official api.anthropic.com/v1/models (static fallback)

    ``operator`` 给出时按他的模型分组过滤 —— 客户端路径（model_list /
    agent_capabilities / 辅助模型）传;管理端目录不传,拿全量。两套认证模式走
    同一条过滤,分组绑的是模型 id,与模式无关。

    ``engine="codex"`` 整段委派给 `_list_codex_models` —— 一份独立的平行实现，
    不在下面的 Claude 实现里加 if 分支。默认值 "claude" 保持所有既有调用方
    （rpc.py / model_oneshot.py / admin_service.py 都不传这个新参数）行为不变。
    """
    if engine == "codex":
        return _list_codex_models(force_refresh=force_refresh, operator=operator)

    from awb_common.engine import engine_auth

    allowed = allowed_model_ids(operator, DEFAULT_ENGINE) if operator is not None else None

    def _visible(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if allowed is None:
            return entries
        return [m for m in entries if str(m.get("id") or "") in allowed]

    mode = engine_auth.get_mode(DEFAULT_ENGINE)
    overrides = _catalog_overrides(DEFAULT_ENGINE, None)
    if mode == engine_auth.MODE_SUBSCRIPTION:
        meta = engine_auth.subscription_catalog_meta(force_refresh=force_refresh)
        models = _visible(
            apply_admin_overrides(
                [dict(m) for m in meta["models"]],
                inject_missing=False,
                engine=DEFAULT_ENGINE,
                overrides=overrides,
            )
        )
        st = engine_auth.status()
        return {
            "models": models,
            # 订阅模式同样没有「默认模型」：目录即事实，新会话取第一个。
            "default_model": None,
            "source": meta.get("source") or ("subscription" if st.ready else "subscription-unconfigured"),
            "gateway_base": None,
            "error": meta.get("error") or st.error,
            "permission_modes": CLAUDE_PERMISSION_MODES,
            "effort_levels": CLAUDE_EFFORTS,
            "engine": "claude",
            "auth_mode": mode,
        }

    if force_refresh:
        models, err = _fetch_gateway_models(
            force_refresh=True, engine=DEFAULT_ENGINE, overrides=overrides
        )
    else:
        models, err = _fetch_gateway_models(engine=DEFAULT_ENGINE, overrides=overrides)
    if models:
        source = "gateway-stale" if err else "gateway"
    else:
        # 以前这里叫 fallback,因为会合成一条默认模型顶上。现在目录就是空的,
        # 桌面据此显示「网关不可达」而不是列一个发过去会 404 的模型。
        source = "unavailable"
    # 网关清单就是全部事实。以前这里还会合成一条「默认模型」插到第 0 位 ——
    # 网关供不出来时那是个假条目:模型选择器会把它列出来、新会话默认选中它,
    # 发过去必然 404/503。清单为空时目录就是空的,由 error / source 告诉桌面
    # 「网关不可达」,而不是拿一个编出来的模型糊过去。
    # 兜底归一化：任何来源（网关 / 手工）漏掉 effort 字段时补齐，
    # 保证 list_models 输出永远带 per-model 档位。已带值的条目不动。
    for entry in models:
        if entry.get("efforts") is None:
            entry["efforts"] = _effective_efforts(
                str(entry.get("id") or ""), None, engine=DEFAULT_ENGINE
            )
        if entry.get("default_effort") is None:
            entry["default_effort"] = _effective_default_effort(
                str(entry.get("id") or ""),
                list(entry.get("efforts") or []),
                engine=DEFAULT_ENGINE,
            )
    apply_admin_overrides(
        models, inject_missing=True, engine=DEFAULT_ENGINE, overrides=overrides
    )
    models = _visible(models)
    models.sort(key=lambda m: m["id"])
    return {
        "models": models,
        # 网关模式没有「默认模型」这个概念:桌面新建会话取目录第一个。
        "default_model": None,
        "source": source,
        "gateway_base": _gateway_base(DEFAULT_ENGINE) or None,
        "error": err,
        "permission_modes": CLAUDE_PERMISSION_MODES,
        "effort_levels": CLAUDE_EFFORTS,
        "engine": "claude",
        "auth_mode": mode,
    }


#: 订阅模式官方目录缓存：``(time.monotonic(), entries)``。目录每取一次要起一个 codex 进程。
_CODEX_SUBSCRIPTION_CATALOG: tuple[float, list[dict[str, Any]]] | None = None
_CODEX_SUBSCRIPTION_CATALOG_TTL_SEC = 300.0


def _codex_subscription_models(*, force_refresh: bool = False) -> tuple[list[dict[str, Any]], str | None]:
    """官方目录（``model/list``）映射成目录条目；失败时退回上一份成功的结果。"""
    global _CODEX_SUBSCRIPTION_CATALOG
    from awb_common.engine import codex_auth

    cached = _CODEX_SUBSCRIPTION_CATALOG
    if not force_refresh and cached is not None and time.monotonic() - cached[0] < _CODEX_SUBSCRIPTION_CATALOG_TTL_SEC:
        return [dict(m) for m in cached[1]], None
    try:
        raw = codex_auth.model_list()
    except codex_auth.CodexAuthError as e:
        return ([dict(m) for m in cached[1]] if cached else []), e.message
    entries: list[dict[str, Any]] = []
    for item in raw:
        mid = str(item.get("id") or item.get("model") or "").strip()
        if not mid:
            continue
        reported = [
            str(e.get("reasoningEffort"))
            for e in item.get("supportedReasoningEfforts") or []
            if isinstance(e, dict) and e.get("reasoningEffort")
        ]
        efforts = _valid_efforts(reported, engine=ENGINE_CODEX) or _effective_efforts(mid, None, engine=ENGINE_CODEX)
        default = item.get("defaultReasoningEffort")
        name = str(item.get("displayName") or mid)
        entries.append(
            {
                "id": mid,
                "name": name,
                "display_name": name,
                "context_window": _effective_context_window(mid, engine=ENGINE_CODEX),
                "efforts": efforts,
                "default_effort": default
                if default in efforts
                else _effective_default_effort(mid, efforts, engine=ENGINE_CODEX),
                "effort_source": {"source": "reported"} if reported else _effort_source(mid, None, engine=ENGINE_CODEX),
                "mode": "chat",
            }
        )
    _CODEX_SUBSCRIPTION_CATALOG = (time.monotonic(), entries)
    return [dict(m) for m in entries], None


def _list_codex_models(*, force_refresh: bool = False, operator: Any = None) -> dict[str, Any]:
    """Codex 版 list_models —— 与上面的 Claude 实现平行、互不改写。

    只接了网关模式:codex 与 Claude 共用同一个 lab 网关
    (ANTHROPIC_BASE_URL/ANTHROPIC_API_KEY)，B 组的出口 proxy 只是换成
    codex 走的 Responses API 协议、不换目标，所以模型名录同源，直接复用
    `_fetch_gateway_models` 的探测结果，不重新打一次请求 —— 目录刷新和 Claude
    一样是一次 HTTP 往返，不做逐模型的能力探测。

    代价要认：网关列着不等于 Codex 的 Responses 协议真能转出去，真有这种模型时
    它会留在选择器里、用户选中发消息才失败。真要判某个模型能不能用，走管理端的
    「测试连接」（单个模型、按 Codex 协议打一次 Responses）。

    Codex 侧目录**不镜像 Claude 的覆盖**：网关名录虽同源，管理端的显示名、上下文
    窗口、推理档位都按 engine 各存一份（`engine=codex`），所以同一个 id 可以给两个
    引擎配出不同的样子。手工添加的模型也只注入到它所属的引擎。

    订阅模式的目录是官方的：节点挂载的平台 codex 登录跑一次 ``model/list``
    （``_codex_subscription_models``）。读不到如实返回空目录 + error，不退回网关目录，
    也不退回 Claude 的目录。
    """
    from awb_common.engine import engine_auth

    allowed = allowed_model_ids(operator, ENGINE_CODEX) if operator is not None else None

    def _visible(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if allowed is None:
            return entries
        return [m for m in entries if str(m.get("id") or "") in allowed]

    mode = engine_auth.get_mode(ENGINE_CODEX)
    if mode == engine_auth.MODE_SUBSCRIPTION:
        models, err = _codex_subscription_models(force_refresh=force_refresh)
        overrides = _catalog_overrides(ENGINE_CODEX, None)
        apply_admin_overrides(models, inject_missing=False, engine=ENGINE_CODEX, overrides=overrides)
        models = _visible(models)
        return {
            "models": models,
            "default_model": models[0]["id"] if models else None,
            # chatgpt = 这次真读到官方目录；拿上一份顶上的标 -stale，管理端不当新目录存。
            "source": ("chatgpt-stale" if err else "chatgpt") if models else "subscription-unavailable",
            "gateway_base": None,
            "error": err,
            "permission_modes": CODEX_PERMISSION_MODES,
            "effort_levels": CODEX_EFFORTS,
            "engine": "codex",
            "auth_mode": mode,
        }

    overrides = _catalog_overrides(ENGINE_CODEX, None)
    models, err = _fetch_gateway_models(
        force_refresh=force_refresh, engine=ENGINE_CODEX, overrides=overrides
    )
    for entry in models:
        if entry.get("efforts") is None:
            entry["efforts"] = _effective_efforts(
                str(entry.get("id") or ""), None, engine=ENGINE_CODEX
            )
        if entry.get("default_effort") is None:
            entry["default_effort"] = _effective_default_effort(
                str(entry.get("id") or ""),
                list(entry.get("efforts") or []),
                engine=ENGINE_CODEX,
            )
    apply_admin_overrides(
        models, inject_missing=True, engine=ENGINE_CODEX, overrides=overrides
    )
    models = _visible(models)
    models.sort(key=lambda m: m["id"])
    source = "unavailable" if not models else ("gateway-stale" if err else "gateway")
    return {
        "models": models,
        # 网关模式没有「默认模型」这个概念:桌面新建会话取目录第一个。
        "default_model": None,
        "source": source,
        "gateway_base": _gateway_base(ENGINE_CODEX) or None,
        "error": err,
        "permission_modes": CODEX_PERMISSION_MODES,
        "effort_levels": CODEX_EFFORTS,
        "engine": "codex",
        "auth_mode": mode,
    }


def agent_capabilities(agent: str = "claude-code", *, operator: Any = None) -> dict[str, Any]:
    """Claude-oriented capabilities for desktop PermissionSelector / ModelSelector.

    ``agent == "codex"`` delegates entirely to `_codex_agent_capabilities` — a
    parallel implementation, not a branch inside the Claude body below.
    """
    if agent == "codex":
        return _codex_agent_capabilities(operator=operator)

    catalog = list_models(operator=operator)
    available = [
        {
            "id": m["id"],
            "displayName": m.get("display_name") or m.get("name") or m["id"],
            "contextWindow": int(m.get("context_window") or DEFAULT_CONTEXT_WINDOW),
            "efforts": m.get("efforts", ["low", "medium", "high"]),
            "defaultEffort": m.get("default_effort") or "medium",
            "mode": m.get("mode") or "chat",
            "group": "china" if "deepseek" in m["id"].lower() else "ungrouped",
            "supportsFastMode": False,
        }
        for m in catalog["models"]
    ]
    return {
        "agent": agent,
        "availableModels": available,
        "hasFastMode": False,
        "effortLevels": [
            {"id": eid, "displayName": EFFORT_LEVELS[eid]}
            for eid in CLAUDE_EFFORT_IDS
            if any(eid in (m.get("efforts") or []) for m in catalog["models"])
        ]
        or [{"id": e["id"], "displayName": e["display_name"]} for e in CLAUDE_EFFORTS],
        "permissionModes": [
            {
                "id": p["id"],
                "displayName": p["display_name"],
                "description": p.get("description"),
            }
            for p in CLAUDE_PERMISSION_MODES
        ],
        "defaultModel": catalog["default_model"],
        "source": catalog["source"],
        "auth_mode": catalog.get("auth_mode"),
        "gateway_base": catalog.get("gateway_base"),
        "error": catalog.get("error"),
        # Path of the `claude` shim inside the AWB Server container. The desktop's
        # AWB remoteCcQueryFactory passes it to the cc-mgr daemon as
        # pathToClaudeCodeExecutable (bundled SDK can't self-locate its native
        # CLI on a different platform). Always absolute: the SDK rejects a bare
        # command name. AWB_CLAUDE_BIN may be a bare name (entrypoint default
        # "claude"), so resolve it via which().
        "claude_bin": (
            _resolve_absolute("AWB_CLAUDE_BIN", "claude") or "/usr/bin/claude"
        ),
        # 本节点 `claude --version` 的实测值,给桌面「关于」页显示。null = 没探到。
        # 桌面端不装本机 claude(AWB 产品模式短路了 agent-binaries),自己查只会
        # 永远显示「尚未就绪」——真正在跑的那份在这里。
        "claude_version": _claude_code_version(),
        # Admin-configurable single-file/archive upload cap (bytes). The desktop
        # packs local folders into a zip and enforces this cap before upload.
        "upload_max_bytes": _upload_max_bytes(),
        # ssh:// 项目的文件树能不能上传本机文件到远端机器。默认关:目标机器不归
        # Kwork 管,往上写要管理员在平台设置里明确打开。桌面端据此藏入口,
        # 真正的闸在 ssh_fs_write_chunk / ssh_fs_mkdir。
        "ssh_upload_enabled": _ssh_upload_enabled(),
        # AWB does not support session agent switch yet. Product plan mode is
        # desktop maker.setPlanMode on the live cc-mgr Session (or persist until
        # first spawn).
        "supportsSessionAgentSwitch": False,
        "supportsSessionAgentSwitchCas": False,
        "planMode": {"supported": True},
        "fork": {"supported": False, "reason": "not-implemented"},
        "rewind": {"supported": True},
        # Desktop ring / AWB Claude send /compact into the live cc-mgr query
        # (claude-input).
        "manualCompact": {"supported": True},
    }


def _codex_agent_capabilities(*, operator: Any = None) -> dict[str, Any]:
    """Codex 版 agent_capabilities —— 与上面的 Claude 实现平行、互不改写。

    ``permissionModes`` / ``effortLevels`` 取值来自 CODEX_PERMISSION_MODES /
    CODEX_EFFORTS（approval policy + sandbox mode 语义，low/medium/high/xhigh/
    max/ultra 档位），不是 Claude 的 ask/acceptEdits/auto/bypassPermissions 四档。
    """
    from awb_common.engine import engine_auth

    catalog = list_models(operator=operator, engine="codex")
    codex_effort_ids = [e["id"] for e in CODEX_EFFORTS]
    available = [
        {
            "id": m["id"],
            "displayName": m.get("display_name") or m.get("name") or m["id"],
            "contextWindow": int(m.get("context_window") or DEFAULT_CONTEXT_WINDOW),
            "efforts": m.get("efforts") or codex_effort_ids,
            "defaultEffort": m.get("default_effort") or DEFAULT_EFFORT,
            "mode": m.get("mode") or "chat",
            "group": "china" if "deepseek" in m["id"].lower() else "ungrouped",
            "supportsFastMode": False,
        }
        for m in catalog["models"]
    ]
    return {
        "agent": "codex",
        "availableModels": available,
        "hasFastMode": False,
        # 固定取 CODEX_EFFORTS 全集，不像 Claude 分支那样按「目录里有没有模型报告
        # 这个档位」二次收窄 —— codex 网关目录目前是共享的 Claude 名录镜像（见
        # `_list_codex_models`），用它反推档位可用性没有意义。
        "effortLevels": [{"id": e["id"], "displayName": e["display_name"]} for e in CODEX_EFFORTS],
        "permissionModes": [
            {
                "id": p["id"],
                "displayName": p["display_name"],
                "description": p.get("description"),
            }
            for p in CODEX_PERMISSION_MODES
        ],
        "defaultModel": catalog["default_model"],
        "source": catalog["source"],
        "auth_mode": catalog.get("auth_mode"),
        "gateway_base": catalog.get("gateway_base"),
        "error": catalog.get("error"),
        # 本节点 codex 二进制路径，对齐 claude_bin 给桌面 codex-cc.ts 的二进制解析用。
        "codex_bin": _resolve_absolute("AWB_CODEX_BIN", CODEX_DEFAULT_BIN) or CODEX_DEFAULT_BIN,
        # 本节点 `codex --version` 实测值；探不到是 None，桌面「关于」页据此显示
        # 「尚未就绪」而不是编一个版本号 —— 对齐 claude_version 的降级语义。
        "codex_version": _codex_version(),
        # codex 的出站是否经 loopback proxy。桌面 codex-cc.ts 读它，maker-core 用
        # 它开 recoveryRules（encrypted_content 等三条 strip+重试）—— 没有 proxy
        # 撞上那类上游错误就是硬失败，所以这个布尔值必须由服务端给准。
        #
        # 判据是「平台是否配置成让 codex 走 proxy」，不是「此刻该 operator 的
        # proxy 进程起没起」：proxy 是 daemon spawn 时按 operator 懒创建的
        # (gateway_proxy.ensure_codex_proxy_for_operator)，而这条 RPC 会在任何
        # 会话起来之前就被调用，问「进程在不在」必然答 False，反而把 recoveryRules
        # 永久关死。网关模式 + 网关凭证已配 = 之后每个 codex daemon 都会挂 proxy。
        "codex_proxy_active": (
            catalog.get("auth_mode") == engine_auth.MODE_GATEWAY
            and bool(catalog.get("gateway_base"))
        ),
        "upload_max_bytes": _upload_max_bytes(),
        "ssh_upload_enabled": _ssh_upload_enabled(),
        "supportsSessionAgentSwitch": False,
        "supportsSessionAgentSwitchCas": False,
        # plan mode 已接：app-server 的 collaborationMode({mode:'plan'}) 与 plan_review
        # 审批经双向 WS 桥透传，桌面复用与 Claude 同款的计划卡片。
        "planMode": {"supported": True},
        "fork": {"supported": False, "reason": "not-implemented"},
        # rewind 已接：对话走 app-server thread/fork 透传（0.156 起协议已无
        # thread/rollback，桌面改为精确 fork 到目标 turn），文件回退走节点侧
        # savepoint RPC（见 awb_node/git/savepoints.py）。
        "rewind": {"supported": True},
        "manualCompact": {"supported": True},
    }
