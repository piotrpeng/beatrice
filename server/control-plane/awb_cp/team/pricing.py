"""模型价目表与费用估算（照 Multica ``packages/views/runtimes/utils.ts`` 的 ``MODEL_PRICING`` / ``resolvePricing`` /
``estimateCost``，表照 Multica ``server/internal/metrics/pricing.go`` 8a7f58330 同步，去掉只给 Cursor 运行时用的 ``cursor/*`` 行）。

费用 = tokens × 每百万 token 单价（美元）。Claude Code、Codex 都不算「供应商自报价」，引擎回报的
``total_cost_usd`` 不用（Multica 只认 xAI 等少数 ACP 引擎的 ``cost_usd_ticks``，这两个引擎没有）。

查表照 Multica 依次试：原样、去掉 ``vendor/`` 或 ``provider:`` 路由前缀、``claude-*`` 的点换横线、去掉
``[1m]`` 这类上下文标记、去掉结尾的日期快照 / ``latest``。不做前缀匹配：``gpt-5.5-mini`` 不会借 ``gpt-5.5`` 的价。
查不到的模型费用记 0、tokens 照计，由调用方列成「没有维护价格」（Multica ``collectUnmappedModels``）。
没搬 Multica 的「自定义价格」（它只存在浏览器本地、入口在运行时页，我们没有这一页）和 Gemini 显示名归一。
"""

from __future__ import annotations

import re
from functools import lru_cache

from awb_cp.team import models as tm

#: 模型 → (输入, 输出, 缓存读, 缓存写)，美元 / 百万 token
MODEL_PRICING: dict[str, tuple[float, float, float, float]] = {
    "claude-sonnet-5":                        (2, 10, 0.20, 2.50),
    "claude-sonnet-5-5":                      (2, 10, 0.10, 2.50),
    "claude-haiku-5-5":                       (0.10, 0.50, 0.01, 0.125),
    "claude-fable-5-1":                       (10, 50, 0.25, 12.50),
    "claude-fable-5":                         (10, 50, 1.00, 12.50),
    "claude-opus-5-5":                        (4, 20, 0.20, 5.00),
    "claude-opus-5":                          (5, 25, 0.50, 6.25),
    "claude-haiku-4-5":                       (1, 5, 0.10, 1.25),
    "claude-sonnet-4-5":                      (3, 15, 0.30, 3.75),
    "claude-sonnet-4-6":                      (3, 15, 0.30, 3.75),
    "claude-opus-4-5":                        (5, 25, 0.50, 6.25),
    "claude-opus-4-6":                        (5, 25, 0.50, 6.25),
    "claude-opus-4-7":                        (5, 25, 0.50, 6.25),
    "claude-opus-4-8":                        (5, 25, 0.50, 6.25),
    "claude-opus-4-1":                        (15, 75, 1.50, 18.75),
    "claude-opus-4":                          (15, 75, 1.50, 18.75),
    "claude-sonnet-4":                        (3, 15, 0.30, 3.75),
    "claude-haiku-3-5":                       (0.80, 4, 0.08, 1.00),
    "gpt-6-astra":                            (10, 50, 1.00, 12.50),
    "gpt-6.1-sol":                            (2, 10, 0.10, 2.50),
    "gpt-6-sol":                              (2, 10, 0.20, 2.50),
    "gpt-6-luna":                             (0.10, 0.50, 0.01, 0.125),
    "gpt-5.6-sol":                            (5, 30, 0.50, 6.25),
    "gpt-5.6-terra":                          (2, 12, 0.20, 2.50),
    "gpt-5.6-luna":                           (0.20, 1.20, 0.02, 0.25),
    "gpt-6.1-terra":                          (1, 5, 0.05, 1.25),
    "gpt-5.5":                                (5, 30, 0.50, 5),
    "gpt-5.4-mini":                           (0.75, 4.50, 0.075, 0.75),
    "gpt-5.4":                                (2.50, 15, 0.25, 2.50),
    "gpt-5.3-codex":                          (1.75, 14, 0.175, 1.75),
    "gemini-4-argon":                         (2, 10, 0.1, 2),
    "gemini-3.8-flash":                       (0.75, 3.75, 0.075, 0.75),
    "gemini-3.7-flash":                       (0.75, 3.75, 0.075, 0.75),
    "gemini-3.6-flash":                       (0.75, 3.75, 0.075, 0.75),
    "gemini-3.5-flash":                       (0.75, 3.75, 0.075, 0.75),
    "gemini-3.5-flash-lite":                  (0.3, 2.5, 0.03, 0.3),
    "gemini-3.1-flash-lite":                  (0.25, 1.5, 0.025, 0.25),
    "gemini-3.1-pro":                         (2, 12, 0.2, 2),
    "gemini-4-carbon":                       (2, 10, 0.1, 2),  # Multica #10445, introductory price through 2026-11-30
    "gemini-3.1-pro-preview":                 (2, 12, 0.2, 2),
    "gemini-3.1-pro-preview-customtools":     (2, 12, 0.2, 2),
    "gemini-3-flash":                         (0.5, 3, 0.05, 0.5),
    "gemini-3-flash-preview":                 (0.5, 3, 0.05, 0.5),
    "gemini-2.5-pro":                         (1.25, 10, 0.125, 1.25),
    "gemini-2.5-flash":                       (0.3, 2.5, 0.03, 0.3),
    "gemini-2.5-flash-lite":                  (0.1, 0.4, 0.01, 0.1),
    "gemini-robotics-er-2-preview":           (1, 5, 0.1, 1),
    "gemini-robotics-er-2-streaming-preview": (1, 5, 0, 0),
    "gemini-3.8-flash-tts":                   (0.5, 9, 0, 0),
    "gemini-3.8-flash-lite-tts":              (0.5, 6, 0, 0),
    "gemini-3.1-flash-tts-preview":           (1, 20, 0, 0),
    "gemini-2.5-flash-preview-tts":           (0.5, 10, 0, 0),
    "gemini-2.5-pro-preview-tts":             (1, 20, 0, 0),
    "gemini-3.5-transcribe":                  (2, 12, 0, 0),
    "gemini-3.5-transcribe-live":             (3.5, 21, 0, 0),
    "gemini-3.5-live-translate-preview":      (3.5, 21, 0, 0),
    "gpt-5-codex":                            (1.25, 10, 0.125, 1.25),
    "gpt-5-mini":                             (0.25, 2, 0.025, 0.25),
    "gpt-5-nano":                             (0.05, 0.40, 0.005, 0.05),
    "gpt-5":                                  (1.25, 10, 0.125, 1.25),
    "o3-mini":                                (1.10, 4.40, 0.55, 1.10),
    "o3":                                     (2, 8, 0.50, 2),
    "o4-mini":                                (1.10, 4.40, 0.275, 1.10),
    "gpt-4o-mini":                            (0.15, 0.60, 0.075, 0.15),
    "gpt-4o":                                 (2.50, 10, 1.25, 2.50),
    "deepseek-v4-pro":                        (1.74, 3.48, 0.0145, 1.74),
    **dict.fromkeys(["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-v4.1-flash",
                     "deepseek-v4.1-flash-1017", "deepseek-chat", "deepseek-reasoner"], (0.30, 1.20, 0.006, 0.30)),
    "kimi-k3.1-pro":                          (2.0, 10.0, 0.20, 2.0),
    "k3.1-pro":                               (2.0, 10.0, 0.20, 2.0),
    "kimi-k2.6":                              (0.95, 4.00, 0.16, 0.95),
    "kimi-k3":                                (3.0, 15.0, 0.30, 3.0),
    "kimi/k3":                                (3.0, 15.0, 0.30, 3.0),
    "glm-5.3":                                (1.4, 4.4, 0.26, 1.4),
    "glm-5.3-flash":                          (0.15, 0.50, 0.03, 0.15),
    "glm-5.1":                                (1.4, 4.4, 0.26, 1.4),
    "glm-5":                                  (1.0, 3.2, 0.2, 1.0),
    "glm-5-turbo":                            (1.2, 4.0, 0.24, 1.2),
    "glm-4.7":                                (0.6, 2.2, 0.11, 0.6),
    "glm-4.7-flashx":                         (0.07, 0.4, 0.01, 0.07),
    "glm-4.7-flash":                          (0, 0, 0, 0),
    "glm-4.6":                                (0.6, 2.2, 0.11, 0.6),
    "glm-4.5":                                (0.6, 2.2, 0.11, 0.6),
    "glm-4.5-x":                              (2.2, 8.9, 0.45, 2.2),
    "glm-4.5-air":                            (0.2, 1.1, 0.03, 0.2),
    "glm-4.5-airx":                           (1.1, 4.5, 0.22, 1.1),
    "glm-4.5-flash":                          (0, 0, 0, 0),
    "qwen3.7-plus":                           (0.40, 1.60, 0.04, 0.50),
    "qwen3.6-flash":                          (0.25, 1.50, 0.025, 0.3125),
    "qwen3.8-max":                            (2.00, 6.00, 0.17, 2.5),
    "qwen3.8-max-preview":                    (0, 0, 0, 0),
    "grok-4.6":                               (2, 6, 0.50, 2),
    "grok-4.5":                               (2, 6, 0.30, 2),
    "grok-4.3":                               (1.25, 2.50, 0.20, 1.25),
    "grok-build-0.1":                         (1, 2, 0.20, 1),
    "grok-4.20-multi-agent-0309":             (1.25, 2.50, 0.20, 1.25),
    "grok-4.20-0309-reasoning":               (1.25, 2.50, 0.20, 1.25),
    "grok-4.20-0309-non-reasoning":           (1.25, 2.50, 0.20, 1.25),
}

_ROUTE = re.compile(r"^[a-z][a-z0-9_-]*$", re.I)
_DATE = re.compile(r"-(20\d{2}-\d{2}-\d{2}|20\d{6}|latest)$")
_TAG = re.compile(r"\[[^\]]+\]$")


def _strip_provider(model: str) -> str:
    while True:
        seps = [i for i in (model.find("/"), model.find(":")) if i > 0]
        if not seps or not _ROUTE.match(model[: min(seps)]):
            return model
        model = model[min(seps) + 1:]


@lru_cache(maxsize=1024)
def candidates(model: str) -> tuple[str, ...]:
    no_provider = _strip_provider(model)
    dashed = no_provider.replace(".", "-") if no_provider.startswith("claude-") else no_provider
    no_tag = _TAG.sub("", dashed)
    out = (model, no_provider, dashed, no_tag, *(_DATE.sub("", s) for s in (model, no_provider, dashed, no_tag)))
    return tuple(dict.fromkeys(s for s in out if s))


def price(model: str | None) -> tuple[float, float, float, float] | None:
    return next((MODEL_PRICING[c] for c in candidates(model) if c in MODEL_PRICING), None) if model else None


def _cost_parts(tokens: tuple[int, int, int, int], rates: tuple[float, float, float, float]) -> tuple[float, ...]:
    return tuple(n * r / 1_000_000 for n, r in zip(tokens, rates))


def estimate_cost(model: str | None, input_tokens: int, output_tokens: int, cache_read_tokens: int,
                  cache_write_tokens: int) -> float:
    rates = price(model)
    return sum(_cost_parts((input_tokens, output_tokens, cache_read_tokens, cache_write_tokens), rates)) if rates else 0.0


def _run_tokens(run: tm.TeamRun) -> tuple[int, int, int, int]:
    return (int(run.input_tokens or 0), int(run.output_tokens or 0),
            int(run.cache_read_tokens or 0), int(run.cache_creation_tokens or 0))


def run_cost(run: tm.TeamRun) -> float:
    return estimate_cost(run.model, *_run_tokens(run))


def run_usage_view(run: tm.TeamRun) -> dict:
    tokens = _run_tokens(run)
    rates = price(run.model)
    total = 0.0
    breakdown = None
    if rates is not None:
        parts = _cost_parts(tokens, rates)
        total = sum(parts)
        input_cost, output_cost, read_cost, write_cost = parts
        # 按 Multica：命中的缓存读与同量普通输入比较。
        uncached_cost = tokens[2] * rates[0] / 1_000_000
        breakdown = {
            "input_usd": input_cost, "output_usd": output_cost,
            "cache_read_usd": read_cost, "cache_write_usd": write_cost,
            "cache_savings_usd": uncached_cost - read_cost,
        }
    return {
        "input_tokens": tokens[0], "output_tokens": tokens[1],
        "cache_read_tokens": tokens[2], "cache_creation_tokens": tokens[3],
        "cost_usd": round(total, 6), "cost_breakdown": breakdown,
    }
