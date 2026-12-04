"""Codex 智能调配:扩展 Subagent 可选模型目录。

背景:codex 的 Multi-Agent V2 只把 bundled 模型目录里 ``multi_agent_version = "v2"``
的模型当作可 spawn 的子代理(当前只有 ``gpt-5.6-sol`` / ``gpt-5.6-terra``)。「智能调配」
把当前模式下**额外可用**的模型按同一契约(``multi_agent_version = "v2"``)写进一份扩展
目录,用 codex 的 ``model_catalog_json`` 交给它,子代理就能在这些模型里按任务挑选。

AWB 与桌面原版的差别只在"谁生成目录、路由由谁完成":

* 桌面读本机 ``models_cache.json`` + providerViews,再由本机 loopback proxy 按子线程
  请求里的 ``model`` 改写 Provider 路由;
* AWB 读 Server 上的 bundled 目录 + 当前模式的模型目录。**路由不需要我们做** ——
  网关模式下 codex 连的是平台自己的 AI Gateway(``model_providers.awbgw``),网关天生按
  ``model`` 路由;订阅模式下 codex 直连 ``chatgpt.com/backend-api/codex``,同样按 ``model``
  选模型。所以这里只扩展 codex 的目录认知,不碰任何请求转发。

**订阅模式的边界**:候选只能是 OpenAI 自家模型(bundled 目录即白名单 —— 只有这些能被
chatgpt.com 接住)。把第三方模型写进订阅模式的目录,子代理调用必然失败,而且平台共享订阅
凭证 + 集中出口 + 未知模型名是订阅条款下的滥用面。网关模式没有这个约束 —— 网关支持什么
就能用什么。

**安全落点**:扩展目录是"本 operator 能用哪些模型"的声明,必须与 ``allowed_model_ids``
的模型分组白名单一致。所以它生成在平台侧(``codex_auth.STATE_DIR``,root-owned,operator
树之外),再 ro-bind 覆盖进 ``$CODEX_HOME`` —— 与 auth.json / config.toml 同一手法。放进
operator 可写区的话,operator 改一下文件就能把分组白名单外的模型塞给子代理。
"""

from __future__ import annotations

import json
import logging
import re
import subprocess
from pathlib import Path
from typing import Any

from awb_common import json_codec


log = logging.getLogger("awb.codex.smart_subagent")

#: 扩展目录在 ``$CODEX_HOME`` 下的文件名(ro-bind 目标)。命名与桌面版同源,便于对账。
SMART_CATALOG_FILE = "cindy-smart-subagent-models.json"

#: codex 原生 Multi-Agent V2 契约里已经是 ``v2`` 的模型。它们本来就能当子代理,列进
#: "额外候选"只会重复;而且 native 条目自带更完整的 V2 契约(如 max_context_window
#: 可能大于 context_window),改写反而会丢信息 —— 与桌面版同一处理。
NATIVE_V2_MODEL_IDS = frozenset({"gpt-5.6-sol", "gpt-5.6-terra"})

#: 扩展目录最多追加多少条候选(与桌面版 MAX_ADDITIONAL_MODELS 同值)。目录越大,codex
#: 让模型挑子代理时的提示越啰嗦,收益递减。
MAX_ADDITIONAL_MODELS = 8

#: review 专用模型:不属于用户可委派的工作模型面。
_EXCLUDED_MODEL_IDS = frozenset({"codex-auto-review"})


# ── bundled 目录读取(带二进制 mtime 缓存) ────────────────────────────────────

_bundled_cache: tuple[tuple[str, float], dict[str, Any]] | None = None


def read_bundled_codex_catalog(
    binary_path: str, *, timeout_sec: float = 20.0
) -> dict[str, Any] | None:
    """``codex debug models --bundled`` 的原始 JSON;拿不到返回 None。

    这是扩展目录的**基底**:``model_catalog_json`` 给的是全量目录(不是增量),所以必须
    以 bundled 全量为底,再把候选条目改写/追加进去。按二进制 mtime 缓存 —— 同一份二进制
    的 bundled 目录是常量,而 spawn 可能在热路径上,不该每次都 fork 一个 codex。
    """
    global _bundled_cache
    try:
        stat = Path(binary_path).stat()
    except OSError:
        return None
    key = (binary_path, stat.st_mtime)
    if _bundled_cache is not None and _bundled_cache[0] == key:
        return _bundled_cache[1]
    try:
        proc = subprocess.run(
            [binary_path, "debug", "models", "--bundled"],
            capture_output=True,
            timeout=timeout_sec,
        )
    except (OSError, subprocess.SubprocessError) as e:
        log.warning("codex bundled catalog unavailable: %s", e)
        return None
    if proc.returncode != 0:
        log.warning(
            "codex debug models --bundled exited %s: %s",
            proc.returncode,
            proc.stderr.decode("utf-8", errors="replace")[:300],
        )
        return None
    try:
        parsed = json_codec.loads(proc.stdout.decode("utf-8", errors="replace"))
    except ValueError as e:
        log.warning("codex bundled catalog is not JSON: %s", e)
        return None
    if not isinstance(parsed, dict):
        return None
    _bundled_cache = (key, parsed)
    return parsed


def bundled_model_ids(catalog: dict[str, Any] | None) -> list[str]:
    """bundled 目录里的模型 slug 列表(按原顺序)。"""
    if not isinstance(catalog, dict):
        return []
    models = catalog.get("models")
    if not isinstance(models, list):
        return []
    out: list[str] = []
    for entry in models:
        if isinstance(entry, dict) and isinstance(entry.get("slug"), str):
            out.append(entry["slug"])
    return out


def bundled_model_efforts(catalog: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    """bundled 目录里的 per-model 档位真值：``{slug: {efforts, default_effort}}``。

    codex 的 bundled 目录（``codex debug models --bundled``）自带
    ``supported_reasoning_levels`` / ``default_reasoning_level`` —— 这是 codex 官方明说
    的能力，拿它当档位来源比按模型 id 猜准得多，且零成本（读本地二进制，不发请求）。
    与 `_bundled_candidate_entries` 同源，这里只暴露档位部分供目录构建复用。
    """
    out: dict[str, dict[str, Any]] = {}
    for slug, entry in _bundled_candidate_entries(catalog).items():
        efforts = _coerce_efforts(entry.get("efforts"))
        if not efforts:
            continue
        out[slug] = {
            "efforts": efforts,
            "default_effort": _coerce_str(entry.get("default_effort")),
        }
    return out


# ── 候选选择 ─────────────────────────────────────────────────────────────────


def _coerce_str(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _coerce_context_window(value: Any) -> int:
    try:
        n = int(value)
    except (TypeError, ValueError):
        return 0
    return n if n > 0 else 0


def _coerce_efforts(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return [v for v in (str(item).strip() for item in value) if v]


def _bundled_candidate_entries(bundled: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    """bundled 目录 → 候选形状(订阅模式兜底用:那侧目录可能还没实现)。"""
    out: dict[str, dict[str, Any]] = {}
    if not isinstance(bundled, dict):
        return out
    models = bundled.get("models")
    if not isinstance(models, list):
        return out
    for entry in models:
        if not (isinstance(entry, dict) and isinstance(entry.get("slug"), str)):
            continue
        levels = entry.get("supported_reasoning_levels")
        out[entry["slug"]] = {
            "id": entry["slug"],
            "name": entry.get("display_name") or entry["slug"],
            "description": entry.get("description"),
            "context_window": entry.get("context_window"),
            "efforts": [
                level.get("effort")
                for level in (levels if isinstance(levels, list) else [])
                if isinstance(level, dict)
            ],
            "default_effort": entry.get("default_reasoning_level"),
        }
    return out


def select_smart_subagent_candidates(
    available_models: list[dict[str, Any]],
    *,
    bundled: dict[str, Any] | None,
    subscription_mode: bool,
    allowed: set[str] | None = None,
) -> list[dict[str, Any]]:
    """挑出可作子代理的候选模型(Server 目录形状 → 规范化的候选表)。

    * 网关模式(``subscription_mode=False``):候选就是网关目录 —— 网关按 ``model``
      路由,它供得出来的都能用。
    * 订阅模式:候选收窄到 **bundled 目录里的模型**(都是 OpenAI 自家模型,
      chatgpt.com 接得住)。此时 ``available_models`` 本就该是订阅目录,但那侧目录
      尚未实现(见 ``models._list_codex_models``),所以 bundled 是唯一可用的候选来源。

    ``allowed``:调用方按 ``models.allowed_model_ids(operator, ENGINE_CODEX)`` 算出的
    模型分组白名单,``None`` = 不限制。订阅模式的 bundled 兜底同样要受它约束——不然
    分组限制在自动委派这条路径上形同虚设。

    排除项:已经是 native v2 的、review 专用模型、以及没有 ``id`` 的脏条目。
    """
    seen: set[str] = set()
    candidates: list[dict[str, Any]] = []

    def push(model_id: str, entry: dict[str, Any] | None) -> None:
        mid = str(model_id or "").strip()
        if not mid or mid in seen:
            return
        if mid in NATIVE_V2_MODEL_IDS or mid in _EXCLUDED_MODEL_IDS:
            return
        if allowed is not None and mid not in allowed:
            return
        seen.add(mid)
        candidates.append(
            {
                "id": mid,
                "name": str((entry or {}).get("name") or (entry or {}).get("display_name") or mid),
                "description": (entry or {}).get("description"),
                "context_window": _coerce_context_window((entry or {}).get("context_window")),
                "efforts": _coerce_efforts((entry or {}).get("efforts")),
                "default_effort": _coerce_str((entry or {}).get("default_effort")),
            }
        )

    subscription_allowed: set[str] | None = (
        set(bundled_model_ids(bundled)) if subscription_mode else None
    )

    for entry in available_models:
        if not isinstance(entry, dict):
            continue
        mid = str(entry.get("id") or "").strip()
        if subscription_allowed is not None and mid not in subscription_allowed:
            continue
        push(mid, entry)

    if subscription_mode:
        # 订阅目录未实现时 available_models 为空,用 bundled 自己兜底;已在白名单里但
        # 没进 available_models 的条目按 bundled 元数据补全(否则拿不到上下文窗口)。
        for mid, entry in _bundled_candidate_entries(bundled).items():
            push(mid, entry)

    return candidates[:MAX_ADDITIONAL_MODELS]


# ── 目录构造 ─────────────────────────────────────────────────────────────────


def _full_prompt_compatibility(model_id: str) -> dict[str, Any]:
    """非 ``gpt-*`` 命名的模型要显式关掉 lite prompt / 打开 skills 说明。

    照抄桌面版判定:``gpt-`` 家族自带完整 prompt 契约,第三方模型要显式声明,否则 codex
    会用一套它们读不懂的 lite 提示词。
    """
    if re.search(r"(?:^|/)gpt-\d[^/]*$", model_id, re.IGNORECASE):
        return {}
    return {
        "use_responses_lite": False,
        "tool_mode": None,
        "include_skills_usage_instructions": True,
    }


def _reasoning_levels(candidate: dict[str, Any], fallback: Any) -> Any:
    efforts = candidate.get("efforts") or []
    if not efforts:
        return fallback
    return [
        {"effort": effort, "description": f"{candidate['name']} {effort} reasoning"}
        for effort in efforts
    ]


def _overlay_v2(record: dict[str, Any], candidate: dict[str, Any]) -> dict[str, Any]:
    """把一条目录记录改写成"可作为 V2 子代理"的形态(照桌面版的字段集)。"""
    entry = dict(record)
    entry["display_name"] = candidate["name"]
    if candidate.get("description"):
        entry["description"] = candidate["description"]
    window = candidate.get("context_window") or 0
    if window:
        entry["context_window"] = window
        entry["max_context_window"] = window
    if candidate.get("default_effort"):
        entry["default_reasoning_level"] = candidate["default_effort"]
    levels = _reasoning_levels(candidate, entry.get("supported_reasoning_levels"))
    if levels:
        entry["supported_reasoning_levels"] = levels
    entry.update(_full_prompt_compatibility(candidate["id"]))
    entry["multi_agent_version"] = "v2"
    entry["visibility"] = "list"
    entry["supported_in_api"] = True
    return entry


def build_smart_model_catalog(
    bundled: dict[str, Any] | None,
    candidates: list[dict[str, Any]],
) -> dict[str, Any] | None:
    """在 bundled 全量目录上叠加候选 → 交给 ``model_catalog_json`` 的目录。

    与桌面版同一算法:已有条目按 slug 命中就改写为 v2;候选里 bundled 没有的,用 V2
    模板复制一条新条目。返回 None = 无候选或没有可用模板,此时**不注入**,codex 保持
    原生 Sol/Terra 调配。
    """
    if not candidates or not isinstance(bundled, dict):
        return None
    raw_models = bundled.get("models")
    if not isinstance(raw_models, list):
        return None
    models = [m for m in raw_models if isinstance(m, dict) and isinstance(m.get("slug"), str)]
    if not models:
        return None

    template = (
        next((m for m in models if m.get("slug") == "gpt-5.6-terra"), None)
        or next((m for m in models if m.get("slug") == "gpt-5.6-sol"), None)
        or next((m for m in models if m.get("multi_agent_version") == "v2"), None)
    )
    if template is None:
        return None

    by_slug = {m["slug"]: m for m in models}
    candidate_by_id = {c["id"]: c for c in candidates}

    next_models: list[dict[str, Any]] = []
    for record in models:
        candidate = candidate_by_id.get(record["slug"])
        if candidate is None:
            next_models.append(record)
            continue
        # native v2 条目原样保留(自带完整 V2 契约,改写会丢信息)。
        if record.get("multi_agent_version") == "v2":
            next_models.append(record)
            continue
        next_models.append(_overlay_v2(record, candidate))

    priority = (
        max([8] + [r["priority"] for r in next_models if isinstance(r.get("priority"), int)]) + 1
    )
    for candidate in candidates:
        if candidate["id"] in by_slug:
            continue
        entry = _overlay_v2(dict(template), candidate)
        entry["slug"] = candidate["id"]
        entry["priority"] = priority
        entry["upgrade"] = None
        next_models.append(entry)
        priority += 1

    return {"models": next_models}


def smart_routing_hint(candidates: list[dict[str, Any]]) -> str:
    """给子代理选择注入的提示词(与桌面版同一文案骨架)。

    以 developer 段逐 turn 注入,长度受 Multi-Agent 模式段预算约束;增改内容前先确认
    仍在预算内。
    """
    models = ", ".join(c["id"] for c in candidates)
    return (
        "Delegate independent exploration when it saves time. Choose the least expensive capable "
        "Subagent model and report conclusions back to the parent; keep implementation and final "
        f"verification in the parent. Additional available models: {models}."
    )


# ── 开关存储(operator 树 state,与 codex plugin state 同区) ────────────────────


def smart_settings_path(personal_root: Path | str) -> Path:
    """operator 自己的开关文件。只含一个布尔,不含模型白名单 —— 改它只能开/关,
    不能扩大可用模型范围(目录内容由平台按模型分组白名单生成)。"""
    return Path(personal_root) / "state" / "codex" / "smart-subagent.json"


def read_smart_routing_enabled(personal_root: Path | str) -> bool:
    """默认关闭 = 完全保留 Codex 原生 Sol/Terra 调配。读不到/损坏都按关闭。"""
    try:
        raw = json_codec.loads(smart_settings_path(personal_root).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return bool(isinstance(raw, dict) and raw.get("enabled") is True)


def write_smart_routing_enabled(
    personal_root: Path | str, enabled: bool, *, uid: int, gid: int
) -> Path:
    """写开关。目录/文件按 operator 属主 —— 它由 operator 自己读写(与 plugin state
    一致),不含敏感内容。

    ``os.chown`` 在非 POSIX 宿主上不存在(开发机是 Windows,生产是 Linux 容器):
    缺失就跳过属主设置,权限语义由生产容器的 Linux 宿主保证 —— 开关内容非敏感,
    且测试/开发不需要它。
    """
    import os

    path = smart_settings_path(personal_root)
    path.parent.mkdir(parents=True, exist_ok=True)
    if hasattr(os, "chown"):
        try:
            os.chown(path.parent, uid, gid)
            os.chmod(path.parent, 0o700)
        except OSError as e:  # pragma: no cover - host dependent
            log.warning("smart-subagent state dir chown failed: %s", e)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json_codec.dump_text({"enabled": bool(enabled)}) + "\n", encoding="utf-8")
    if hasattr(os, "chown"):
        try:
            os.chown(tmp, uid, gid)
            os.chmod(tmp, 0o600)
        except OSError as e:  # pragma: no cover - host dependent
            log.warning("smart-subagent state file chown failed: %s", e)
    tmp.replace(path)
    return path


# ── 生成并定位扩展目录 ───────────────────────────────────────────────────────


def smart_catalog_host_path(operator_id: str) -> Path:
    """平台侧扩展目录(root-owned,operator 树之外)。"""
    from awb_common.engine import codex_auth

    return codex_auth._ensure_state_dir() / f"{operator_id}.{SMART_CATALOG_FILE}"


#: ``$CODEX_HOME`` 相对 personal_root 的落点。与 ``awb_node.session.codex_host`` 的
#: ``_CODEX_HOME_REL`` 是同一个值 —— 复刻而非 import:``awb_common`` 不得依赖
#: ``awb_node``(见 ``codex_auth`` 对 plugin state 路径的同款处理)。路径若变,两处同改。
_CODEX_HOME_REL = ("home", ".xdt-server", "v1", "codex-home")


def smart_catalog_sandbox_path(personal_root: Path | str) -> Path:
    """沙箱内路径 —— ro-bind 的目标,也是 ``model_catalog_json`` 要写的值。"""
    root = Path(personal_root)
    for part in _CODEX_HOME_REL:
        root = root / part
    return root / SMART_CATALOG_FILE


def remove_smart_catalog(operator_id: str) -> bool:
    """关掉智能调配 / 无候选时清掉旧文件 —— 留着会让 codex 继续读上一版目录。"""
    path = smart_catalog_host_path(operator_id)
    try:
        path.unlink()
        return True
    except FileNotFoundError:
        return False
    except OSError as e:
        log.error("smart catalog removal failed for %s: %s", operator_id, e)
        raise


def prepare_smart_catalog(
    *,
    binary_path: str,
    operator_id: str,
    personal_root: Path | str,
    available_models: list[dict[str, Any]],
    subscription_mode: bool,
    gid: int,
    allowed: set[str] | None = None,
    trusted_path: Path | None = None,
) -> tuple[str, str] | None:
    """生成扩展目录;返回 ``(沙箱内路径, 提示词)``,无候选/构造失败返回 None。

    返回 None 的调用方语义:**不注入任何智能调配配置**,codex 保持原生调配。

    ``allowed``:模型分组白名单,透传给 ``select_smart_subagent_candidates``。
    """
    from awb_common.engine import codex_auth

    bundled = read_bundled_codex_catalog(binary_path)
    candidates = select_smart_subagent_candidates(
        available_models, bundled=bundled, subscription_mode=subscription_mode, allowed=allowed
    )
    catalog = build_smart_model_catalog(bundled, candidates)
    if catalog is None:
        if trusted_path is None:
            remove_smart_catalog(operator_id)
        else:
            trusted_path.unlink(missing_ok=True)
        return None
    host_path = trusted_path if trusted_path is not None else smart_catalog_host_path(operator_id)
    codex_auth._atomic_write(
        host_path,
        json.dumps(catalog, ensure_ascii=False, indent=2) + "\n",
        uid=0,
        gid=gid,
        mode=0o440,
    )
    log.info(
        "codex smart subagent catalog prepared for %s (candidates=%s)",
        operator_id,
        [c["id"] for c in candidates],
    )
    return str(trusted_path or smart_catalog_sandbox_path(personal_root)), smart_routing_hint(candidates)
