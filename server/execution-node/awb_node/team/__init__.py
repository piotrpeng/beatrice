"""执行节点上的 Team 模式：无人值守运行驱动（第 6 项）与 CP 调过来的 team_* 管理操作。

每个子模块可提供 ``admin_handlers(node_ops) -> {method: handler(params)}``，
挂进 ``/internal/admin``（CP 用节点管理票调用）。
"""

from __future__ import annotations

import importlib
from typing import Any

#: 提供 team_* 管理操作的子模块
ADMIN_MODULES: tuple[str, ...] = ("repos", "employee_ops", "skills_ops", "mcp_ops")


def install_admin_handlers(node_ops: Any) -> None:
    for name in ADMIN_MODULES:
        module = importlib.import_module(f"awb_node.team.{name}")
        node_ops.extra_handlers.update(module.admin_handlers(node_ops))
