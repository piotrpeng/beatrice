#!/usr/bin/env python3
"""Codex 智能调配:候选选择 / 目录构造 / 开关存储。

不 spawn daemon;目录基座用一份 bundled 形状的 fixture。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))
if str(_SERVER / "shared") not in sys.path:
    sys.path.insert(0, str(_SERVER / "shared"))

from awb_common.engine import codex_smart_subagent as smart  # noqa: E402


def bundled_fixture() -> dict:
    """bundled 目录的字段形状(字段取自真实 `codex debug models --bundled`)。"""
    return {
        "models": [
            {
                "slug": "gpt-5.6-sol",
                "display_name": "GPT-5.6-Sol",
                "description": "frontier",
                "priority": 6,
                "multi_agent_version": "v2",
                "context_window": 400_000,
                "max_context_window": 1_000_000,
                "default_reasoning_level": "low",
                "supported_reasoning_levels": [{"effort": "low", "description": "low"}],
                "visibility": "list",
                "supported_in_api": True,
            },
            {
                "slug": "gpt-5.6-terra",
                "display_name": "GPT-5.6-Terra",
                "description": "frontier",
                "priority": 7,
                "multi_agent_version": "v2",
                "context_window": 400_000,
                "max_context_window": 1_000_000,
                "default_reasoning_level": "low",
                "supported_reasoning_levels": [{"effort": "low", "description": "low"}],
                "visibility": "list",
                "supported_in_api": True,
            },
            {
                "slug": "gpt-5.6-luna",
                "display_name": "GPT-5.6-Luna",
                "description": "cheap",
                "priority": 5,
                "multi_agent_version": "v1",
                "context_window": 128_000,
                "default_reasoning_level": "medium",
                "supported_reasoning_levels": [{"effort": "medium", "description": "medium"}],
                "visibility": "list",
                "supported_in_api": True,
            },
            {
                "slug": "codex-auto-review",
                "display_name": "Auto Review",
                "priority": 1,
                "multi_agent_version": None,
                "context_window": 128_000,
                "visibility": "hide",
                "supported_in_api": True,
            },
        ]
    }


def gateway_catalog() -> list[dict]:
    """网关目录形状(Server list_models 的 models 表)。"""
    return [
        {
            "id": "gpt-5.6-luna",
            "name": "GPT-5.6-Luna",
            "context_window": 128_000,
            "efforts": ["low", "medium"],
            "default_effort": "medium",
        },
        {
            "id": "deepseek-v4-flash",
            "name": "DeepSeek V4 Flash",
            "context_window": 200_000,
            "efforts": ["low", "high"],
            "default_effort": "high",
        },
        {
            "id": "gpt-5.6-sol",
            "name": "GPT-5.6-Sol",
            "context_window": 400_000,
            "efforts": ["low"],
            "default_effort": "low",
        },
    ]


# ── 候选选择 ─────────────────────────────────────────────────────────────────


def test_gateway_mode_takes_the_gateway_catalog_but_excludes_native_v2() -> None:
    candidates = smart.select_smart_subagent_candidates(
        gateway_catalog(), bundled=bundled_fixture(), subscription_mode=False
    )
    ids = [c["id"] for c in candidates]
    # sol 已是 native v2,列进去只是重复。
    assert "gpt-5.6-sol" not in ids
    # 网关供得出来的第三方模型在网关模式下可用(网关按 model 路由)。
    assert "deepseek-v4-flash" in ids
    assert "gpt-5.6-luna" in ids


def test_subscription_mode_only_allows_openai_bundled_models() -> None:
    # 订阅模式:第三方模型 chatgpt.com 接不住,写进目录等于让子代理必然失败 +
    # 平台共享订阅凭证打未知模型名的滥用面。
    candidates = smart.select_smart_subagent_candidates(
        gateway_catalog(), bundled=bundled_fixture(), subscription_mode=True
    )
    ids = [c["id"] for c in candidates]
    assert "deepseek-v4-flash" not in ids
    assert "gpt-5.6-luna" in ids


def test_subscription_mode_falls_back_to_bundled_when_subscription_catalog_empty() -> None:
    # 订阅目录尚未实现(服务端返回空表)时,bundled 是唯一可用的候选来源。
    candidates = smart.select_smart_subagent_candidates(
        [], bundled=bundled_fixture(), subscription_mode=True
    )
    ids = [c["id"] for c in candidates]
    assert ids == ["gpt-5.6-luna"]
    # review 专用模型与 native v2 都不在候选里。
    assert "codex-auto-review" not in ids
    assert "gpt-5.6-sol" not in ids


def test_allowed_restricts_candidates_to_the_operators_model_group() -> None:
    """管理员把 operator 限定在一个模型分组里时，候选不能越出这个分组。"""
    candidates = smart.select_smart_subagent_candidates(
        gateway_catalog(),
        bundled=bundled_fixture(),
        subscription_mode=False,
        allowed={"gpt-5.6-luna"},
    )
    ids = [c["id"] for c in candidates]
    assert ids == ["gpt-5.6-luna"]
    assert "deepseek-v4-flash" not in ids


def test_allowed_also_restricts_the_subscription_bundled_fallback() -> None:
    """订阅模式没有网关目录，全靠 bundled 兜底——分组白名单同样要管到这条路径。"""
    candidates = smart.select_smart_subagent_candidates(
        [], bundled=bundled_fixture(), subscription_mode=True, allowed=set()
    )
    assert candidates == []


def test_candidate_count_is_capped() -> None:
    many = [
        {"id": f"vendor-model-{i}", "name": f"m{i}", "context_window": 1000}
        for i in range(30)
    ]
    candidates = smart.select_smart_subagent_candidates(
        many, bundled=bundled_fixture(), subscription_mode=False
    )
    assert len(candidates) == smart.MAX_ADDITIONAL_MODELS


# ── 目录构造 ─────────────────────────────────────────────────────────────────


def test_build_catalog_rewrites_existing_entry_to_v2() -> None:
    candidates = smart.select_smart_subagent_candidates(
        gateway_catalog(), bundled=bundled_fixture(), subscription_mode=False
    )
    catalog = smart.build_smart_model_catalog(bundled_fixture(), candidates)
    assert catalog is not None
    by_slug = {m["slug"]: m for m in catalog["models"]}
    luna = by_slug["gpt-5.6-luna"]
    # 关键改写:luna 原本 v1,现在必须是 v2 才会被 Multi-Agent V2 当子代理。
    assert luna["multi_agent_version"] == "v2"
    assert luna["visibility"] == "list"
    assert luna["context_window"] == 128_000


def test_build_catalog_keeps_native_v2_entries_untouched() -> None:
    candidates = smart.select_smart_subagent_candidates(
        gateway_catalog(), bundled=bundled_fixture(), subscription_mode=False
    )
    catalog = smart.build_smart_model_catalog(bundled_fixture(), candidates)
    assert catalog is not None
    sol = next(m for m in catalog["models"] if m["slug"] == "gpt-5.6-sol")
    # native 条目自带完整 V2 契约(如 max_context_window),改写会丢信息。
    assert sol["max_context_window"] == 1_000_000
    assert sol["display_name"] == "GPT-5.6-Sol"


def test_build_catalog_clones_template_for_models_absent_from_bundled() -> None:
    candidates = smart.select_smart_subagent_candidates(
        gateway_catalog(), bundled=bundled_fixture(), subscription_mode=False
    )
    catalog = smart.build_smart_model_catalog(bundled_fixture(), candidates)
    assert catalog is not None
    deepseek = next(m for m in catalog["models"] if m["slug"] == "deepseek-v4-flash")
    assert deepseek["multi_agent_version"] == "v2"
    # 非 gpt- 家族要显式声明完整 prompt 契约(否则 codex 用它们读不懂的 lite 提示词)。
    assert deepseek["use_responses_lite"] is False
    assert deepseek["supported_in_api"] is True


def test_build_catalog_returns_none_without_candidates_or_template() -> None:
    assert smart.build_smart_model_catalog(bundled_fixture(), []) is None
    no_template = {"models": [{"slug": "vendor-x", "multi_agent_version": "v1"}]}
    candidates = [{"id": "vendor-x", "name": "x", "context_window": 1000}]
    assert smart.build_smart_model_catalog(no_template, candidates) is None


def test_routing_hint_names_every_candidate() -> None:
    candidates = [{"id": "a"}, {"id": "b"}]
    hint = smart.smart_routing_hint(candidates)
    assert "a" in hint and "b" in hint


# ── 开关存储 ─────────────────────────────────────────────────────────────────


def test_smart_routing_toggle_defaults_off_and_round_trips(tmp_path: Path) -> None:
    root = tmp_path / "alice"
    root.mkdir()
    # 默认关闭 = 完全保留 codex 原生 Sol/Terra 调配。
    assert smart.read_smart_routing_enabled(root) is False

    smart.write_smart_routing_enabled(root, True, uid=0, gid=0)
    assert smart.read_smart_routing_enabled(root) is True
    assert json.loads(smart.smart_settings_path(root).read_text(encoding="utf-8")) == {
        "enabled": True
    }

    smart.write_smart_routing_enabled(root, False, uid=0, gid=0)
    assert smart.read_smart_routing_enabled(root) is False


def test_smart_routing_read_fails_open_to_off_on_corrupt_file(tmp_path: Path) -> None:
    root = tmp_path / "alice"
    (root / "state" / "codex").mkdir(parents=True)
    smart.smart_settings_path(root).write_text("{not json", encoding="utf-8")
    assert smart.read_smart_routing_enabled(root) is False
