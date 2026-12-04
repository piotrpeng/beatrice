"""日志关联键的载体：把「这条日志属于谁」从调用栈里解耦出来。

各模块只写 ``log.info("...")``，不关心 operator/session 从哪来；RPC 入口在进入时
用 ``bind(...)`` 压入一次，之后的日志调用（含被调用的深层函数）自动带上。
这样加关联键不需要改 90 多个调用点。

用 contextvar 而不是 threadlocal：FastAPI 的同步端点跑在 threadpool 上，
threadlocal 会随线程复用串味，contextvar 跟着这次请求的 context 走。

值用**用户名**（operator 显示用的那个 name），不是内部 id —— 排查的人是按
用户名认人的，和客户端上报落盘里的 ``operator`` 字段同一口径。
"""

from __future__ import annotations

import contextvars
from contextlib import contextmanager
from typing import Iterator

#: 当前 operator 用户名。None 表示这条日志与某个账号无关（启动、心跳、平台级操作）。
operator_var: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "awb_log_operator", default=None
)

#: 当前 AWB 会话 id。None 表示不在某个会话上下文里。
session_var: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "awb_log_session", default=None
)


@contextmanager
def bind(
    *,
    operator: str | None = None,
    session: str | None = None,
) -> Iterator[None]:
    """在这次 with 块内的日志都带上 operator/session。

    只覆盖显式传入的那一维：``bind(operator=...)`` 不会把外层已压入的 session 抹掉。
    退出时按 token 精确还原，嵌套不会串。
    """
    tokens: list[tuple[contextvars.ContextVar[str | None], contextvars.Token]] = []
    if operator is not None:
        tokens.append((operator_var, operator_var.set(operator)))
    if session is not None:
        tokens.append((session_var, session_var.set(session)))
    try:
        yield
    finally:
        for var, token in reversed(tokens):
            var.reset(token)


def current_operator() -> str | None:
    return operator_var.get()


def current_session() -> str | None:
    return session_var.get()
