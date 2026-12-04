"""CP / Node 两个角色的判定与路由可用性。

两个角色跑同一份代码，靠 AWB_ROLE 区分；这里是唯一的判定入口。
"""

from __future__ import annotations


CONTROL_PLANE_ROLES = {"control-plane", "control_plane", "control"}
EXECUTION_NODE_ROLES = {"execution-node", "execution_node", "execution", "node"}


def normalize_role(value: object) -> str:
    role = str(value or "execution-node").strip().lower()
    if role in CONTROL_PLANE_ROLES:
        return "control-plane"
    if role in EXECUTION_NODE_ROLES:
        return "execution-node"
    raise ValueError(f"unsupported server role: {value}")


def route_available(role: str, path: str) -> bool:
    normalized = normalize_role(role)
    if path.startswith(("/events", "/stream")):
        return False
    if normalized == "control-plane":
        return not path.startswith(("/fs", "/cc-mgr", "/term", "/ssh-term", "/internal/admin"))
    return not path.startswith(("/admin", "/client-updates")) and path != "/auth/login"
