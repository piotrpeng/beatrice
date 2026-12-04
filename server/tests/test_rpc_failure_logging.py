#!/usr/bin/env python3
"""RPC 失败日志：带方法名 + 错误码 + 耗时。

动机是访问日志答不出「调了哪个方法」——`POST /rpc 400` 里没有方法名，而失败排查第一件
要看的就是它。所以失败在 `RpcRouter.dispatch` 这个**唯一**汇聚点补一行（那里同时知道
method 与 operator 上下文）。这里锁定三条：

1. 失败（RpcError）**必须**留下一行，且带 method 与 code；
2. 成功**不留**（否则又回到「每请求一行」的老问题）；
3. 未知方法单独记一行（版本不匹配时最值得知道的一种失败）。
"""

from __future__ import annotations

import logging
import sys
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common import log_context  # noqa: E402
from awb_common.store.types import AuthContext, Operator  # noqa: E402
from awb_node.rpc import RpcError, RpcRouter  # noqa: E402


def _ctx() -> AuthContext:
    return AuthContext(
        kind="operator",
        operator=Operator(
            id="op_1",
            name="alice",
            display_name="Alice",
            personal_root="/data/operators/alice",
            created_at="2026-01-01T00:00:00+08:00",
            active=True,
        ),
    )


def _router(handler) -> RpcRouter:
    router = RpcRouter.__new__(RpcRouter)
    router._methods = {"demo_method": handler}  # type: ignore[attr-defined]
    return router


def _records(caplog) -> list[logging.LogRecord]:
    return [r for r in caplog.records if r.name == "awb.rpc"]


def test_failed_rpc_logs_method_and_code(caplog) -> None:
    seen_operator: list[str | None] = []

    def boom(_ctx, _params):
        # 失败日志靠 dispatch 压进 log_context 的 operator 带上「谁」；
        # 它在 handler 内可见这件事单独钉一条，不依赖 caplog 有没有跑 ContextFilter。
        seen_operator.append(log_context.current_operator())
        raise RpcError("nope", "bad_params", 400)

    router = _router(boom)
    with caplog.at_level(logging.WARNING, logger="awb.rpc"):
        try:
            router.dispatch(_ctx(), "demo_method", {})
        except RpcError:
            pass
        else:  # pragma: no cover
            raise AssertionError("RpcError 应当继续抛出（HTTP 层还要用它做响应）")

    logged = _records(caplog)
    assert len(logged) == 1, [r.getMessage() for r in logged]
    message = logged[0].getMessage()
    assert "method=demo_method" in message
    assert "code=bad_params" in message
    # 「谁」由上下文提供，所以失败日志天然带 operator（生产里 ContextFilter 落到 record 上）。
    assert seen_operator == ["alice"]


def test_successful_rpc_logs_nothing(caplog) -> None:
    router = _router(lambda _ctx, _params: {"ok": True})
    with caplog.at_level(logging.DEBUG, logger="awb.rpc"):
        assert router.dispatch(_ctx(), "demo_method", {}) == {"ok": True}
    assert _records(caplog) == [], "成功路径不该留日志（否则又是每请求一行）"


def test_unknown_method_is_logged(caplog) -> None:
    router = _router(lambda _ctx, _params: None)
    with caplog.at_level(logging.WARNING, logger="awb.rpc"):
        try:
            router.dispatch(_ctx(), "no_such_method", {})
        except RpcError as error:
            assert error.code == "unknown_method"
        else:  # pragma: no cover
            raise AssertionError("未知方法应当抛 RpcError")

    logged = _records(caplog)
    assert len(logged) == 1
    assert "no_such_method" in logged[0].getMessage()


def test_non_rpc_error_propagates_without_extra_log(caplog) -> None:
    """非 RpcError（真 bug）不在这里记：它会被上层 exception 处理，这里再记一遍是重复。"""

    def boom(_ctx, _params):
        raise ValueError("internal bug")

    router = _router(boom)
    with caplog.at_level(logging.WARNING, logger="awb.rpc"):
        try:
            router.dispatch(_ctx(), "demo_method", {})
        except ValueError:
            pass
        else:  # pragma: no cover
            raise AssertionError("ValueError 应当原样抛出")
    assert _records(caplog) == []
