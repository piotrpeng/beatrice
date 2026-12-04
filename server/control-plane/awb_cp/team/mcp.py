"""空间级 MCP 库与按数字员工分配（照 Multica ``handler/workspace_mcp_api.go``、``workspace_mcp.go``）。

库条目建了不给任何数字员工，要逐个分配，分配上带自己的启停开关（停用保留分配）。条目的配置只写不回读：
接口只给名称和连接方式，``command`` / ``args`` / ``env`` / ``url`` / ``headers`` 都不出去（里面常带令牌）。

- ``GET    /team/v1/spaces/{id}/mcp-servers``                   库（成员可看），带分配给几个数字员工
- ``POST   /team/v1/spaces/{id}/mcp-servers``                   ``{name, config}``（owner / admin）
- ``PUT    /team/v1/spaces/{id}/mcp-servers/{server_id}``       ``{name?, config?}`` 改名 / 整条替换配置（owner / admin）
- ``DELETE /team/v1/spaces/{id}/mcp-servers/{server_id}``       连同所有分配一起删（owner / admin）
- ``GET    /team/v1/employees/{id}/mcp-servers``                分配给它的库条目和开关（看得见它的人）
- ``POST   /team/v1/employees/{id}/mcp-servers``                ``{server_id}`` 分配（能管它的人）
- ``PUT    /team/v1/employees/{id}/mcp-servers/{server_id}/enabled``  ``{enabled}``
- ``DELETE /team/v1/employees/{id}/mcp-servers/{server_id}``    取消分配，库条目不动
- ``GET    /team/v1/employees/{id}/local-mcp-servers``          工位用户级配置里自带的 MCP（Multica「从运行时继承」），
  经归属节点读，只有名称、连接方式、是否启用

分配的写入都回分配后的完整列表。``kwork_team`` 工具（``space_mcp_*`` / ``employee_mcp_*``，在 tools.py）：库和分配的
读数字员工与用户都能用，写只给 Solo 里的用户本人；数字员工拒绝写（ADR-0024 第 10 条、第 40 条）。
派发时 :func:`employee_mcp_servers` 把分配且启用的条目合进数字员工自己的 MCP 配置，同名以它自己的为准。
"""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Body, Depends
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team import revisions
from awb_cp.team.core import (
    ACTOR_MEMBER,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamNotFound,
    iso,
    new_id,
    ok,
    require_admin,
    require_member,
    user_dependency,
)

NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
#: 数字员工自己的配置里，Multica 规范容器；平铺的 {name: entry} 是我们早先的写法，两种都认
CONTAINER = "mcpServers"


def transport_of(entry: Any) -> str:
    """Multica mcpTransportOf：显式 type 不认识就原样返回，没有 type 才按 command / url 推断。"""
    if not isinstance(entry, dict):
        return "unknown"
    declared = str(entry.get("type") or "").strip().lower()
    if declared:
        return {"local": "stdio", "stdio": "stdio", "remote": "http", "http": "http",
                "streamable-http": "http"}.get(declared, declared)
    if entry.get("command"):
        return "stdio"
    if entry.get("url"):
        return "http"
    return "unknown"


def own_servers(doc: Any) -> dict[str, dict[str, Any]]:
    """数字员工自己的 MCP：平铺的条目 + ``mcpServers`` 容器里的条目，同名以容器为准（Multica 规范容器优先）。"""
    if not isinstance(doc, dict):
        return {}
    flat = {str(k): v for k, v in doc.items() if k != CONTAINER and isinstance(v, dict)}
    nested = doc.get(CONTAINER)
    if isinstance(nested, dict):
        flat.update({str(k): v for k, v in nested.items() if isinstance(v, dict)})
    return flat


def _enabled(entry: dict[str, Any]) -> bool:
    return entry.get("enabled") is not False and entry.get("disabled") is not True


def own_server_views(doc: Any) -> list[dict[str, Any]]:
    """它自己那份 MCP 的名称、连接方式、是否启用，不带配置本身（里面常带令牌）。"""
    servers = own_servers(doc)
    return [{"name": name, "transport": transport_of(entry), "enabled": _enabled(entry)}
            for name, entry in sorted(servers.items())]


def _without(doc: Any, name: str) -> dict[str, Any]:
    out = {k: v for k, v in doc.items() if k != name} if isinstance(doc, dict) else {}
    if isinstance(out.get(CONTAINER), dict):
        out[CONTAINER] = {k: v for k, v in out[CONTAINER].items() if k != name}
    return out


def with_own_server(doc: Any, name: Any, config: Any) -> dict[str, Any]:
    """加一条或整条替换同名的那条，写进 ``mcpServers`` 容器；返回新的整份文档。"""
    name, config = _name(name), _config(config)
    out = _without(doc, name)
    out[CONTAINER] = {**(out.get(CONTAINER) if isinstance(out.get(CONTAINER), dict) else {}), name: config}
    return out


def without_own_server(doc: Any, name: Any) -> dict[str, Any]:
    name = _name(name)
    if name not in own_servers(doc):
        raise TeamNotFound(f"no MCP server named {name} in your configuration", "team_mcp_not_found")
    return _without(doc, name)


def employee_mcp_servers(session: Session, employee: tm.TeamEmployee) -> dict[str, dict[str, Any]]:
    """派发用（Multica ResolveAgentMcpConfig）：分配且启用的库条目 < 数字员工自己的配置。"""
    rows = session.execute(
        select(tm.TeamMcpServer.name, tm.TeamMcpServer.config_json)
        .join(tm.TeamEmployeeMcpServer, tm.TeamEmployeeMcpServer.server_id == tm.TeamMcpServer.id)
        .where(tm.TeamEmployeeMcpServer.employee_id == employee.user_id, tm.TeamEmployeeMcpServer.enabled.is_(True))
    ).all()
    merged = {name: dict(config) for name, config in rows if isinstance(config, dict) and config}
    for name, entry in own_servers(employee.mcp_config_json).items():
        if _enabled(entry):
            merged[name] = entry
        else:  # 自己那份停用了：这个名字整条不加载，也不退回用库里的同名条目
            merged.pop(name, None)
    return merged


def server_view(row: tm.TeamMcpServer, *, enabled: bool | None = None, employee_count: int | None = None) -> dict[str, Any]:
    """只有名称和连接方式，永远不带配置本身。"""
    view: dict[str, Any] = {"id": row.id, "space_id": row.space_id, "name": row.name,
                            "transport": transport_of(row.config_json), "created_at": row.created_at,
                            "updated_at": row.updated_at}
    if enabled is not None:
        view["enabled"] = enabled
    if employee_count is not None:
        view["employee_count"] = employee_count
    return view


def _name(raw: Any) -> str:
    name = str(raw or "").strip()
    if not name:
        raise TeamError("name is required", "team_mcp_invalid")
    if not NAME_RE.match(name):
        raise TeamError("name may only contain letters, digits, hyphens, and underscores", "team_mcp_invalid")
    if name == CONTAINER:  # 容器的保留名：当条目名会把整个容器（连同别的条目和凭证）删掉
        raise TeamError(f"{CONTAINER} is reserved and cannot be used as a server name", "team_mcp_invalid")
    return name


def _config(raw: Any) -> dict[str, Any]:
    # 只看形状、不看内容，报错也不回显（里面常带令牌）
    if not isinstance(raw, dict):
        raise TeamError("config must be a JSON object", "team_mcp_invalid")
    if not raw:
        raise TeamError("config must not be empty", "team_mcp_invalid")
    return raw


def _name_free(session: Session, space_id: str, name: str, exclude: str | None = None) -> None:
    row = session.scalar(select(tm.TeamMcpServer.id).where(tm.TeamMcpServer.space_id == space_id,
                                                           tm.TeamMcpServer.name == name))
    if row is not None and row != exclude:
        raise TeamConflict("an MCP server with this name already exists in the team space", "team_mcp_name_taken")


def _server(session: Session, space_id: str, server_id: str) -> tm.TeamMcpServer:
    row = session.get(tm.TeamMcpServer, server_id)
    if row is None or row.space_id != space_id:
        raise TeamNotFound("MCP server not found", "team_mcp_not_found")
    return row


def _assigned(session: Session, employee_id: str) -> list[dict[str, Any]]:
    rows = session.execute(
        select(tm.TeamMcpServer, tm.TeamEmployeeMcpServer.enabled)
        .join(tm.TeamEmployeeMcpServer, tm.TeamEmployeeMcpServer.server_id == tm.TeamMcpServer.id)
        .where(tm.TeamEmployeeMcpServer.employee_id == employee_id)
        .order_by(tm.TeamMcpServer.name)
    ).all()
    return [server_view(row, enabled=bool(enabled)) for row, enabled in rows]


def resolve_server(session: Session, space_id: str, ref: Any) -> tm.TeamMcpServer:
    """库条目：id 或名称。"""
    ref = str(ref or "").strip()
    row = session.get(tm.TeamMcpServer, ref) if ref else None
    if row is None and ref:
        row = session.scalar(select(tm.TeamMcpServer).where(tm.TeamMcpServer.space_id == space_id,
                                                            tm.TeamMcpServer.name == ref))
    if row is None or row.space_id != space_id:
        raise TeamNotFound("MCP server not found", "team_mcp_not_found")
    return row


def list_library(session: Session, space_id: str, user_id: str) -> list[dict[str, Any]]:
    require_member(session, space_id, user_id)
    rows = list(session.scalars(select(tm.TeamMcpServer).where(tm.TeamMcpServer.space_id == space_id)
                                .order_by(tm.TeamMcpServer.name)))
    # 已归档、已删除的数字员工收不到，不计数（Multica CountWorkspaceMcpServerAgents）
    counts = dict(session.execute(
        select(tm.TeamEmployeeMcpServer.server_id, func.count())
        .join(tm.TeamEmployee, tm.TeamEmployee.user_id == tm.TeamEmployeeMcpServer.employee_id)
        .where(tm.TeamEmployeeMcpServer.server_id.in_([r.id for r in rows]),
               tm.TeamEmployee.archived_at.is_(None), tm.TeamEmployee.deleted_at.is_(None))
        .group_by(tm.TeamEmployeeMcpServer.server_id)
    ).all()) if rows else {}
    return [server_view(r, employee_count=int(counts.get(r.id, 0))) for r in rows]


def create_library(session: Session, space_id: str, user_id: str, body: dict[str, Any]) -> dict[str, Any]:
    require_admin(session, space_id, user_id)
    name, config = _name(body.get("name")), _config(body.get("config"))
    _name_free(session, space_id, name)
    now = iso()
    row = tm.TeamMcpServer(id=new_id("tmcp"), space_id=space_id, name=name, config_json=config,
                           created_by=user_id, created_at=now, updated_at=now)
    session.add(row)
    session.flush()
    return server_view(row)


def update_library(session: Session, space_id: str, user_id: str, server_ref: str,
                   body: dict[str, Any]) -> dict[str, Any]:
    """改名不影响分配（分配按 id）；配置整条替换。"""
    require_admin(session, space_id, user_id)
    row = resolve_server(session, space_id, server_ref)
    if str(body.get("name") or "").strip():
        name = _name(body["name"])
        _name_free(session, space_id, name, exclude=row.id)
        row.name = name
    if body.get("config") is not None:
        row.config_json = _config(body["config"])
    row.updated_at = iso()
    return server_view(row)


def delete_library(session: Session, space_id: str, user_id: str, server_ref: str) -> dict[str, Any]:
    require_admin(session, space_id, user_id)
    row = resolve_server(session, space_id, server_ref)
    holders = list(session.scalars(select(tm.TeamEmployeeMcpServer.employee_id)
                                   .where(tm.TeamEmployeeMcpServer.server_id == row.id)))
    befores = {eid: library_snapshot(session, eid) for eid in holders}
    session.execute(delete(tm.TeamEmployeeMcpServer).where(tm.TeamEmployeeMcpServer.server_id == row.id))
    session.delete(row)
    session.flush()
    for eid in holders:
        if (emp := session.get(tm.TeamEmployee, eid)) is not None:
            _record_library(session, emp, befores[eid], user_id)
    return {"deleted": True}


def list_assigned(session: Session, employee_id: str, user_id: str) -> list[dict[str, Any]]:
    from awb_cp.team.employees import _visible as visible_employee

    visible_employee(session, employee_id, user_id)
    return _assigned(session, employee_id)


def library_snapshot(session: Session, employee_id: str) -> list[dict[str, Any]]:
    """数字员工挂着的库条目（名称 + 启停），给改动记录用：只有名称，没有配置。"""
    rows = session.execute(
        select(tm.TeamMcpServer.name, tm.TeamEmployeeMcpServer.enabled)
        .join(tm.TeamEmployeeMcpServer, tm.TeamEmployeeMcpServer.server_id == tm.TeamMcpServer.id)
        .where(tm.TeamEmployeeMcpServer.employee_id == employee_id)).all()
    return sorted(({"name": name, "enabled": bool(enabled)} for name, enabled in rows), key=lambda v: v["name"])


def _record_library(session: Session, emp: tm.TeamEmployee, before: list[dict[str, Any]], user_id: str) -> None:
    """改动记录 ``mcp_library``：挂载 / 启停 / 解除前后各一份，没变就不记（``revisions.record`` 自己判）。"""
    revisions.record(session, emp, actor_type=ACTOR_MEMBER, actor_id=user_id,
                     changes={"mcp_library": (before, library_snapshot(session, emp.user_id))})


def assign(session: Session, employee_id: str, user_id: str, server_ref: str) -> list[dict[str, Any]]:
    from awb_cp.team.employees import _managed as managed_employee

    emp = managed_employee(session, employee_id, user_id)
    # 只认本空间的库条目，别的空间的 id 一律当不存在
    server = resolve_server(session, emp.space_id, server_ref)
    before = library_snapshot(session, emp.user_id)
    if session.get(tm.TeamEmployeeMcpServer, (emp.user_id, server.id)) is None:
        session.add(tm.TeamEmployeeMcpServer(employee_id=emp.user_id, server_id=server.id, enabled=True,
                                              created_at=iso()))
        session.flush()
    _record_library(session, emp, before, user_id)
    return _assigned(session, emp.user_id)


def _binding(session: Session, employee_id: str, server_ref: str, user_id: str) -> tm.TeamEmployeeMcpServer:
    from awb_cp.team.employees import _managed as managed_employee

    emp = managed_employee(session, employee_id, user_id)
    link = session.get(tm.TeamEmployeeMcpServer, (emp.user_id, resolve_server(session, emp.space_id, server_ref).id))
    if link is None:
        raise TeamNotFound("this MCP server is not assigned to the digital employee", "team_mcp_not_assigned")
    return link


def set_assignment_enabled(session: Session, employee_id: str, user_id: str, server_ref: str,
                           enabled: bool) -> list[dict[str, Any]]:
    from awb_cp.team.employees import _managed as managed_employee

    emp = managed_employee(session, employee_id, user_id)
    before = library_snapshot(session, emp.user_id)
    link = _binding(session, employee_id, server_ref, user_id)
    link.enabled = enabled
    session.flush()
    _record_library(session, emp, before, user_id)
    return _assigned(session, employee_id)


def unassign(session: Session, employee_id: str, user_id: str, server_ref: str) -> list[dict[str, Any]]:
    from awb_cp.team.employees import _managed as managed_employee

    emp = managed_employee(session, employee_id, user_id)
    before = library_snapshot(session, emp.user_id)
    session.delete(_binding(session, employee_id, server_ref, user_id))
    session.flush()
    _record_library(session, emp, before, user_id)
    return _assigned(session, employee_id)


def register(router: APIRouter, ctx: TeamContext) -> None:
    from awb_cp.team.employees import _node, _visible as visible_employee

    current_user = user_dependency(ctx)

    # ------------------------------------------------------------------ 空间库

    @router.get("/v1/spaces/{space_id}/mcp-servers")
    def list_servers(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(list_library(session, space_id, user["id"]))

    @router.post("/v1/spaces/{space_id}/mcp-servers")
    def create_server(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(create_library(session, space_id, user["id"], body))

    @router.put("/v1/spaces/{space_id}/mcp-servers/{server_id}")
    def update_server(space_id: str, server_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(update_library(session, space_id, user["id"], server_id, body))

    @router.delete("/v1/spaces/{space_id}/mcp-servers/{server_id}")
    def delete_server(space_id: str, server_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(delete_library(session, space_id, user["id"], server_id))

    # ------------------------------------------------------------------ 按数字员工分配

    @router.get("/v1/employees/{employee_id}/mcp-servers")
    def list_assigned_servers(employee_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(list_assigned(session, employee_id, user["id"]))

    @router.post("/v1/employees/{employee_id}/mcp-servers")
    def assign_server(employee_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(assign(session, employee_id, user["id"], str(body.get("server_id") or "")))

    @router.put("/v1/employees/{employee_id}/mcp-servers/{server_id}/enabled")
    def set_enabled(employee_id: str, server_id: str, body: dict[str, Any] = Body(default_factory=dict),
                    user: dict = Depends(current_user)):
        if not isinstance(body.get("enabled"), bool):
            raise TeamError("enabled is required", "team_mcp_invalid")
        with ctx.session() as session:
            return ok(set_assignment_enabled(session, employee_id, user["id"], server_id, body["enabled"]))

    @router.delete("/v1/employees/{employee_id}/mcp-servers/{server_id}")
    def unassign_server(employee_id: str, server_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(unassign(session, employee_id, user["id"], server_id))

    @router.get("/v1/employees/{employee_id}/local-mcp-servers")
    def local_servers(employee_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            engine = visible_employee(session, employee_id, user["id"]).engine
        result = _node(ctx, employee_id, "team_mcp_list_local", {"engine": engine})
        return ok((result or {}).get("servers") or [])
