"""档位探测模块单测：按模型基线做减法、通道效力、协议分派、结果投影与版本门禁。

不真打网络：``_request`` 被替换成脚本化的假响应，逐模型断言判定结果。

**核心不变量**：探测只在 ``models.baseline_efforts`` 上做减法 —— 网关回 200 绝不加档。
上一版把网关自己的枚举（``none, minimal, low, medium, high, xhigh, max``，和是哪个模型
无关）当成了模型档位，把只有 3 档的 flash 轻量模型探成 6 档；这些用例就是钉死这一点。
"""

from __future__ import annotations

import json

import pytest

from awb_common.admin import platform_settings as platset
from awb_common.engine import effort_probe as ep


class _FakeStore:
    def __init__(self) -> None:
        self._data: dict[str, object] = {}

    def get_platform_setting(self, key: str) -> object | None:
        return self._data.get(key)

    def set_platform_setting(self, key: str, value: object, *, updated_by: str | None = None) -> None:
        self._data[key] = value

    def delete_platform_setting(self, key: str) -> bool:
        return self._data.pop(key, None) is not None


@pytest.fixture(autouse=True)
def _configure(monkeypatch) -> None:
    platset.configure(store=_FakeStore(), settings=None)
    monkeypatch.setattr(platset, "gateway_base", lambda: "https://gw.example")
    monkeypatch.setattr(platset, "gateway_api_key", lambda: "sk-test")


def _patch_requests(monkeypatch, handler):
    """把 _request 换成脚本化实现；handler(url, payload) -> (status, json, raw)。"""
    calls: list[dict] = []

    def fake(url, headers, payload, *, timeout):
        calls.append({"url": url, "headers": headers, "payload": payload})
        return handler(url, payload)

    monkeypatch.setattr(ep, "_request", fake)
    return calls


def _effort_of(payload: dict) -> str | None:
    """从一次探测请求里取出被发送的档位（三种协议形状）。"""
    if "reasoning_effort" in payload:
        return payload["reasoning_effort"]
    config = payload.get("output_config")
    if isinstance(config, dict):
        return config.get("effort")
    reasoning = payload.get("reasoning")
    if isinstance(reasoning, dict):
        return reasoning.get("effort")
    return None


def _all_ok(status: int = 200):
    """任何档位都回同一个状态、无 thinking 产出。"""
    return lambda url, payload: (status, {"choices": [{"message": {"content": "ok"}}], "usage": {}}, "")


# ── 核心：在 per-model 基线上做减法，不因 200 加档 ─────────────────────────────


def test_baseline_is_per_model_not_the_gateway_enum(monkeypatch) -> None:
    """网关自报的是它自己的枚举（含 xhigh/max），light 模型基线只有 3 档 —— 不能撑到 6。"""

    def handler(url, payload):
        if _effort_of(payload) == "__awb_probe__":
            # 网关反序列化器报的全局枚举，和是哪个模型无关。
            return (
                400,
                {
                    "error": {
                        "message": (
                            "unknown variant `__awb_probe__`, expected one of `none`, `minimal`, "
                            "`low`, `medium`, `high`, `xhigh`, `max`"
                        )
                    }
                },
                "",
            )
        return (200, {"content": [{"type": "text", "text": "ok"}]}, "")

    _patch_requests(monkeypatch, handler)
    out = ep.probe_model_efforts("deepseek-v4.1-flash", engine="claude")
    assert out["ok"] is True
    # flash 命中轻量启发式 → 三段；探测不得把网关的 xhigh/max 加进来。
    assert out["efforts"] == ["low", "medium", "high"]
    assert "xhigh" not in out["efforts"] and "max" not in out["efforts"]
    assert out["baseline_efforts"] == ["low", "medium", "high"]
    # 没有任何档被上游拒绝 → 这轮没有模型级证据，不吹成高置信。
    assert out["confidence"] == "low"
    assert out["rejected"] == []


def test_subtract_removes_upstream_rejected_levels(monkeypatch) -> None:
    """上游明确拒绝（400）的档才从基线里拿掉，剩下的保留，标 high。"""

    def handler(url, payload):
        effort = _effort_of(payload)
        if effort == "__awb_probe__":
            return (400, {"error": {"message": "unsupported reasoning effort"}}, "")
        if effort == "max":
            return (400, {"error": {"message": "unsupported reasoning effort"}}, "")
        return (200, {"content": [{"type": "text", "text": "ok"}]}, "")

    calls = _patch_requests(monkeypatch, handler)
    out = ep.probe_model_efforts("claude-opus-4-6", engine="claude")
    assert out["ok"] is True
    assert out["method"] == "subtract"
    assert out["confidence"] == "high"
    assert out["rejected"] == ["max"]
    assert out["efforts"] == ["low", "medium", "high", "xhigh"]
    # 原生通道会校验 → 档位全在原生通道上判，不碰 chat。
    assert not any(c["url"].endswith("/v1/chat/completions") for c in calls)


def test_chat_self_report_never_adds_levels(monkeypatch) -> None:
    """原生哑、chat 自报 7 档：与 3 档基线取交集，绝不用它加档。"""

    def handler(url, payload):
        if "chat" in url:
            if _effort_of(payload) == "__awb_probe__":
                return (
                    400,
                    {
                        "error": {
                            "message": (
                                "Supported values are: 'none', 'minimal', 'low', 'medium', "
                                "'high', 'xhigh', and 'max'."
                            )
                        }
                    },
                    "",
                )
            return (200, {"choices": [{"message": {"content": "ok"}}], "usage": {}}, "")
        # 原生 messages 通道：对非法 effort 照单全收。
        return (200, {"content": [{"type": "text", "text": "ok"}]}, "")

    calls = _patch_requests(monkeypatch, handler)
    out = ep.probe_model_efforts("deepseek-v4.1-flash", engine="claude")
    assert out["ok"] is True
    assert out["protocol"] == "chat"
    assert out["native_protocol"] == "messages"
    assert out["native_effort_effective"] is False
    # chat 自报 7 档，但基线只有 3 段 —— 交集即 3 段，不得被撑到 7。
    assert out["efforts"] == ["low", "medium", "high"]
    assert "不校验 effort" in out["channel_note"]
    # 原生 messages 只被问一次（判通道效力），档位判定全走 chat。
    native_calls = [c for c in calls if c["url"].endswith("/v1/messages")]
    assert len(native_calls) == 1
    assert any(c["url"].endswith("/v1/chat/completions") for c in calls)


def test_both_channels_mute_keeps_baseline_low_confidence(monkeypatch) -> None:
    """两条通道都不校验 effort → 没有模型级证据，集合就是基线，标 low 并如实说明。"""
    _patch_requests(monkeypatch, _all_ok(200))
    out = ep.probe_model_efforts("deepseek-v4.1-flash", engine="claude")
    assert out["ok"] is True
    assert out["confidence"] == "low"
    assert out["native_effort_effective"] is False
    assert out["efforts"] == ["low", "medium", "high"]
    assert "不校验 effort" in out["channel_note"]


def test_empty_self_report_does_not_wipe_baseline(monkeypatch) -> None:
    """上游自报的集合与本引擎可选集交集为空（只报了 codex 的档）→ 当没自报，不清空基线。"""

    def handler(url, payload):
        if _effort_of(payload) == "__awb_probe__":
            return (400, {"error": {"message": "Supported values are: 'ultra', 'minimal'."}}, "")
        return (200, {"content": [{"type": "text", "text": "ok"}]}, "")

    _patch_requests(monkeypatch, handler)
    out = ep.probe_model_efforts("claude-opus-4-6", engine="claude")
    assert out["ok"] is True
    assert out["efforts"] == ["low", "medium", "high", "xhigh", "max"]
    assert out["rejected"] == []


# ── 通道效力与错误分类 ───────────────────────────────────────────────────────


def test_transient_5xx_not_counted_as_rejected(monkeypatch) -> None:
    """网关 503 是「这次没答上来」，不是「该档不支持」——不能据此把档从集合里删掉。"""

    def handler(url, payload):
        effort = _effort_of(payload)
        if effort == "__awb_probe__":
            return (400, {"error": {"message": "unsupported reasoning effort"}}, "")
        if effort == "high":
            return (503, {"error": {"message": "no available channel"}}, "")
        return (200, {"content": [{"type": "text", "text": "ok"}]}, "")

    _patch_requests(monkeypatch, handler)
    out = ep.probe_model_efforts("claude-opus-4-6", engine="claude")
    assert out["ok"] is True
    # high 重试后仍 503 → 探不出结论 → 保留在集合里，且不因此宣称有模型级证据。
    assert "high" in out["efforts"]
    assert out["rejected"] == []
    assert out["confidence"] == "low"


def test_native_model_not_found_is_not_a_level_conclusion(monkeypatch) -> None:
    _patch_requests(monkeypatch, lambda url, payload: (404, {"error": {"message": "model not found"}}, ""))
    out = ep.probe_model_efforts("ghost-model", engine="claude")
    assert out["ok"] is False
    assert out["code"] == "MODEL_NOT_FOUND"


def test_no_gateway_returns_error(monkeypatch) -> None:
    monkeypatch.setattr(platset, "gateway_base", lambda: "")
    out = ep.probe_model_efforts("m1", engine="claude")
    assert out["ok"] is False
    assert out["code"] == "NO_GATEWAY"


def test_upstream_unreachable(monkeypatch) -> None:
    _patch_requests(monkeypatch, lambda url, payload: (None, None, "timeout"))
    out = ep.probe_model_efforts("m1", engine="claude")
    assert out["ok"] is False
    assert out["code"] == "UPSTREAM_UNREACHABLE"


# ── 协议分派 ──────────────────────────────────────────────────────────────────


def test_claude_engine_hits_messages_with_effort_beta(monkeypatch) -> None:
    calls = _patch_requests(
        monkeypatch,
        lambda url, payload: (400, {"error": {"message": "unsupported reasoning effort"}}, ""),
    )
    ep.probe_model_efforts("opus", engine="claude")
    assert calls[0]["url"].endswith("/v1/messages")
    assert "effort-2025-11-24" in calls[0]["headers"].get("anthropic-beta", "")
    assert calls[0]["payload"]["output_config"]["effort"] == "__awb_probe__"


def test_codex_engine_hits_responses(monkeypatch) -> None:
    calls = _patch_requests(
        monkeypatch,
        lambda url, payload: (400, {"error": {"message": "unsupported reasoning effort"}}, ""),
    )
    ep.probe_model_efforts("gpt-5.6-sol", engine="codex")
    assert calls[0]["url"].endswith("/v1/responses")
    assert calls[0]["payload"]["reasoning"]["effort"] == "__awb_probe__"


def test_secret_redaction_in_detail(monkeypatch) -> None:
    _patch_requests(
        monkeypatch,
        lambda url, payload: (500, {"error": {"message": "boom sk-test leaked"}}, ""),
    )
    out = ep.probe_model_efforts("m1", engine="claude")
    assert "sk-test" not in json.dumps(out)


# ── admin_service 结果投影 ────────────────────────────────────────────────────


def test_admin_service_projection_keeps_channel_and_baseline_fields(monkeypatch) -> None:
    """admin_service.effort_probe 的结果投影必须带上通道与基线字段。

    这里按字段白名单重建 dict，漏字段的话管理端拿到的探测结果里通道效力/基线永远是
    None——「档位是真的但这条通道不生效」的提醒、以及「哪些档被拿掉了」整个丢掉。
    """

    def fake_probe(model_id, *, engine="claude", timeout_sec=None):
        return {
            "model_id": model_id,
            "ok": True,
            "efforts": ["low", "medium", "high"],
            "default_effort": "high",
            "method": "subtract",
            "confidence": "high",
            "probe_version": ep.PROBE_VERSION,
            "protocol": "chat",
            "native_protocol": "messages",
            "native_effort_effective": False,
            "baseline_efforts": ["low", "medium", "high", "xhigh", "max"],
            "baseline_source": "heuristic",
            "rejected": ["xhigh", "max"],
            "channel_note": "messages 通道不校验 effort",
            "detail": "baseline minus upstream-rejected",
            "probed_at": 123,
        }

    monkeypatch.setattr(ep, "probe_model_efforts", fake_probe)
    from awb_common.admin.admin_service import AdminService

    svc = AdminService(store=_FakeStore())
    out = svc.effort_probe(models=["m1"], engine="claude")
    entry = out["results"]["m1"]
    assert entry["native_protocol"] == "messages"
    assert entry["native_effort_effective"] is False
    assert entry["baseline_efforts"] == ["low", "medium", "high", "xhigh", "max"]
    assert entry["baseline_source"] == "heuristic"
    assert entry["rejected"] == ["xhigh", "max"]
    assert entry["channel_note"] == "messages 通道不校验 effort"
    assert entry["probe_version"] == ep.PROBE_VERSION


# ── 版本门禁：旧方法学的结果当没探过 ─────────────────────────────────────────


def test_stale_probe_version_ignored_on_read() -> None:
    """老方法学（无 probe_version / 低版本）的结果一律丢弃，回落上报 / 启发式。

    探测方法学变了，旧结论就是错的；不能让它继续挂在管理端。``effort_probe`` 与
    ``effort_probes`` 两个读口都要挡。
    """
    platset.set_effort_probes(
        "claude",
        {
            "old-model": {"efforts": ["low", "high"], "probe_version": ep.PROBE_VERSION - 1},
            "legacy-model": {"efforts": ["low", "high"]},  # v1：没有版本字段
            "new-model": {
                "efforts": ["low", "medium", "high"],
                "probe_version": ep.PROBE_VERSION,
            },
        },
        actor="test",
    )
    assert platset.effort_probe("old-model", engine="claude") is None
    assert platset.effort_probe("legacy-model", engine="claude") is None
    assert platset.effort_probe("new-model", engine="claude") is not None
    assert set(platset.effort_probes(engine="claude")) == {"new-model"}
