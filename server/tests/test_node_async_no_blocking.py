"""执行节点的 async 路由里不许直接调查库 / 起子进程的同步函数。

这些调用在事件循环上一卡，节点上所有人的会话流、终端、文件监听一起停。
要调就包 ``asyncio.to_thread``（作为参数传进去不算直接调用）。
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

APP = Path(__file__).resolve().parents[1] / "execution-node" / "awb_node" / "app.py"
BLOCKING = re.compile(
    r"(platset\.|\bstore\.|_workspace_root|_operator_fs_target|_execution_auth|operator_spawn"
    r"|resolve_operator_path|ensure_can_write|_quota_check|get_fresh_access_token)"
)


def _direct_calls(src: str, node: ast.AST):
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            continue  # 嵌套的同步函数是交给线程跑的
        if isinstance(child, ast.Call):
            yield child, ast.get_source_segment(src, child.func) or ""
        yield from _direct_calls(src, child)


def test_async_handlers_do_not_call_blocking_helpers_on_the_loop() -> None:
    src = APP.read_text(encoding="utf-8")
    offenders = [
        f"{fn.name}:{call.lineno} {name}"
        for fn in ast.walk(ast.parse(src))
        if isinstance(fn, ast.AsyncFunctionDef)
        for call, name in _direct_calls(src, fn)
        if BLOCKING.search(name)
    ]
    assert offenders == []


def test_hot_endpoints_stay_off_the_anyio_pool() -> None:
    """同步路由要排 anyio 池（40 个名额）的队：健康检查和凭证刷新回调必须是 async。

    池一满，Docker 每 5 秒一次的健康检查会超时误判；凭证过期时所有会话同时
    来等刷新，占着名额最坏约 30 秒。
    """
    names = {
        fn.name
        for fn in ast.walk(ast.parse(APP.read_text(encoding="utf-8")))
        if isinstance(fn, ast.AsyncFunctionDef)
    }
    assert {"health", "claude_oauth_refresh"} <= names
