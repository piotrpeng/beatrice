"""网关清单缓存不能被 list_models 就地改写。

``list_models`` 会在拿到的列表上跑 admin override 注入、补 effort 字段、再排序。
以前它拿到的是缓存对象本身,于是「网关到底有哪些模型」这个事实被就地污染 ——
管理端手工加的模型会混进网关清单,下一个读缓存的人分不清哪些是网关真有的。
挑辅助模型(model_oneshot._serveable_ids)和 Claude 的别名路由
(models.alias_models)都靠这个区分做,污染了就会选中一个网关供不出来的模型。
"""

from __future__ import annotations

import time

import pytest

from awb_common.engine import engine_auth, models
from awb_common.admin import platform_settings as platset


@pytest.fixture(autouse=True)
def _gateway(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": "gateway")
    monkeypatch.setattr(platset, "oneshot_model", lambda engine="claude": "")
    now = time.monotonic()
    raw_items = [{"id": "real-a-mini"}, {"id": "real-b"}]
    monkeypatch.setattr(
        models,
        "_gateway_raw_cache",
        {"claude": (now, raw_items), "codex": (now, raw_items)},
    )


def test_list_models_does_not_poison_the_gateway_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    injected = [{"id": "manual-only", "name": "manual", "context_window": 1_000}]
    monkeypatch.setattr(
        models,
        "apply_admin_overrides",
        lambda entries, **_k: entries.extend(injected) or entries,
    )

    before = models.gateway_model_ids()
    assert before == ["real-a-mini", "real-b"]

    catalog = models.list_models()["models"]
    assert "manual-only" in [entry["id"] for entry in catalog]

    # 手工模型进了目录,但网关清单必须原封不动,连调两次也不能越读越长。
    assert models.gateway_model_ids() == before
    models.list_models()
    assert models.gateway_model_ids() == before


def test_alias_models_split_by_tier() -> None:
    """sonnet/opus 是大模型别名,haiku 是小的 —— 别把三个都指到清单第一个。

    网关清单顺序是任意的:这里第一个恰好是 mini,全取第一个会让 sonnet/opus 落到
    轻量档上。而且别名必须落在网关真有的模型上,否则 Claude 子进程 404。
    """
    aliases = models.alias_models()
    assert aliases["ANTHROPIC_DEFAULT_SONNET_MODEL"] == "real-b"
    assert aliases["ANTHROPIC_DEFAULT_OPUS_MODEL"] == "real-b"
    assert aliases["ANTHROPIC_DEFAULT_HAIKU_MODEL"] == "real-a-mini"


def test_alias_models_follow_the_model_family(monkeypatch: pytest.MonkeyPatch) -> None:
    """清单里有 Claude 各家族时按家族映射:子 agent 传 sonnet 不能落到排第一的 opus 上。"""
    monkeypatch.setattr(
        models,
        "gateway_model_ids",
        lambda: [
            "claude-opus-5-5",
            "claude-sonnet-5",
            "claude-sonnet-5-5",
            "claude-sonnet-4-5-20250929",
            "claude-haiku-5-5",
            "glm-5.3-flash",
        ],
    )
    assert models.alias_models() == {
        "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-5-5",
        "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-opus-5-5",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-5-5",
    }


def test_alias_models_cover_a_single_tier_gateway(monkeypatch: pytest.MonkeyPatch) -> None:
    """网关只有轻量档时三个别名都指它,不能留空导致 Claude 去要真实 anthropic 名。"""
    monkeypatch.setattr(models, "gateway_model_ids", lambda: ["only-mini"])
    assert models.alias_models() == {
        "ANTHROPIC_DEFAULT_SONNET_MODEL": "only-mini",
        "ANTHROPIC_DEFAULT_OPUS_MODEL": "only-mini",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL": "only-mini",
    }


def test_pinned_oneshot_model_takes_the_haiku_alias(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(platset, "oneshot_model", lambda engine="claude": "real-b")
    assert models.alias_models()["ANTHROPIC_DEFAULT_HAIKU_MODEL"] == "real-b"
    # 指定辅助模型只接管 haiku 这一档,大模型别名不受影响。
    assert models.alias_models()["ANTHROPIC_DEFAULT_SONNET_MODEL"] == "real-b"


def test_no_gateway_list_means_no_aliases(monkeypatch: pytest.MonkeyPatch) -> None:
    """宁可不设别名,也不要把一个猜出来的模型名塞进每个 Claude 子进程。"""
    monkeypatch.setattr(models, "gateway_model_ids", lambda: [])
    assert models.alias_models() == {}


def test_subscription_alias_models_pin_newest_of_each_family(monkeypatch: pytest.MonkeyPatch) -> None:
    """订阅模式:别名钉到目录里同家族最新版本;目录没有的家族不设,交回 Claude 默认。"""
    from awb_common.engine import engine_auth

    monkeypatch.setattr(
        engine_auth,
        "subscription_model_catalog",
        lambda **_: [
            {"id": "claude-opus-5-5", "context_window": 1_000_000},
            {"id": "claude-sonnet-4-6", "context_window": 200_000},
            {"id": "claude-sonnet-5-5", "context_window": 200_000},
        ],
    )
    assert models.subscription_alias_models() == {
        "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-5-5",
        "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-opus-5-5[1m]",
    }
