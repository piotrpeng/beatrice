"""第 26 项：数字员工配置改动记录（ADR-0026 第 2 条，照 Paperclip ``agent_config_revisions``）。

- ``GET /team/v1/employees/{id}/revisions?limit=&before=``  能看见该员工的成员可看；新→旧，
  ``{revisions, has_more, next_cursor}``（``before`` 传上一页的 ``next_cursor``）

写入方（``employees.py``、``skills.py``、``mcp.py``、工具 ``employee_update``）调 :func:`record` / :func:`record_env_read`，
也经 ``ctx.services["revisions"]`` 暴露。值没变不记。环境变量和 MCP 配置只记键名和每个键加了 / 删了 / 改了，
绝不落值（MCP 的 env / headers / args 都在值里）。头像只记指纹（:func:`avatar_digest`），换没换看得出，图不落库。
"""

from __future__ import annotations

import copy
import sys
from typing import Any

from fastapi import APIRouter, Depends, Query
from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm, project_access
from awb_cp.team.core import (
    TeamContext,
    TeamError,
    display_name,
    iso,
    new_id,
    ok,
    publish,
    sha256_hex,
    user_dependency,
)

#: 配置字段 → team_employees 列。头像不在这里，见 :func:`snapshot`（只记指纹）
COLUMNS = {
    "name": "name",
    "description": "description",
    "instructions": "instructions",
    "starters": "starters_json",
    "engine": "engine",
    "model": "model",
    "effort": "effort",
    "memory_enabled": "memory_enabled",
    "ssh_enabled": "ssh_enabled",
    "docs_enabled": "docs_enabled",
    "host_enabled": "host_enabled",
    "max_concurrent": "max_concurrent",
    "allow_manage_employees": "allow_manage_employees",
    "mcp_config": "mcp_config_json",
    "access": "access",
    "access_members": "access_members_json",
    "owner": "owner_id",
    "custom_env": "custom_env_json",
    "runtime_skills": "disabled_runtime_skills_json",
}
#: 只记键名的字段
REDACTED = frozenset({"custom_env", "mcp_config"})
#: 值是用户 id 的字段，视图里带上名字
USER_FIELDS = frozenset({"owner", "access_members"})
PAGE_DEFAULT, PAGE_MAX = 50, 200


def avatar_digest(avatar: str | None) -> str | None:
    """头像的指纹（前 12 位 sha256）：只用来判断换没换。头像常是很大的 data URI，图本身不进记录。"""
    return sha256_hex(avatar)[:12] if avatar else None


def snapshot(employee: tm.TeamEmployee) -> dict[str, Any]:
    """改之前拍一份，改完用 :func:`since` 和现状比。"""
    snap = {f: copy.deepcopy(getattr(employee, col)) for f, col in COLUMNS.items()}
    snap["access_members"] = sorted(snap["access_members"] or [])
    snap["runtime_skills"] = sorted(snap["runtime_skills"] or [])
    snap["avatar"] = avatar_digest(employee.avatar)
    return snap


def since(before: dict[str, Any], employee: tm.TeamEmployee) -> dict[str, tuple[Any, Any]]:
    after = snapshot(employee)
    return {f: (before[f], after[f]) for f in before}


def skills_snapshot(session: Session, employee_id: str) -> list[dict[str, Any]]:
    rows = session.execute(select(tm.TeamEmployeeSkill, tm.TeamSkill)
                           .join(tm.TeamSkill, tm.TeamSkill.id == tm.TeamEmployeeSkill.skill_id)
                           .where(tm.TeamEmployeeSkill.employee_id == employee_id)
                           .order_by(tm.TeamSkill.name, tm.TeamSkill.id)).all()
    return [{"id": s.id, "name": s.name, "enabled": bool(link.enabled)} for link, s in rows]


#: 员工自有 MCP 的 Multica 写法：服务名挂在这个容器下（与 mcp.CONTAINER 同值；mcp 模块反过来 import 本模块，不能直接用它）
MCP_CONTAINER = "mcpServers"


def _entries(doc: Any, container: str | None) -> dict[str, Any]:
    """键值表摊平成「名字 → 值」：指定了容器时把容器里的服务并进来（同名以容器为准，同 mcp.own_servers）。"""
    doc = dict(doc or {})
    if container is None:
        return doc
    flat = {k: v for k, v in doc.items() if k != container}
    nested = doc.get(container)
    if isinstance(nested, dict):
        flat.update(nested)
    return flat


def redact(old: Any, new: Any, container: str | None = None) -> tuple[dict[str, Any], dict[str, Any]] | None:
    """键值表 → 只剩键名和哪些键加了 / 删了 / 改了；没变返回 None。``container`` 给了就按容器里的服务名记，值一律不记。"""
    old, new = _entries(old, container), _entries(new, container)
    added = sorted(set(new) - set(old))
    removed = sorted(set(old) - set(new))
    changed = sorted(k for k in set(old) & set(new) if old[k] != new[k])
    if not (added or removed or changed):
        return None
    return {"keys": sorted(old)}, {"keys": sorted(new), "added": added, "removed": removed, "changed": changed}


def _add(session: Session, employee: tm.TeamEmployee, *, actor_type: str, actor_id: str, run_id: str | None,
         action: str, field: str, old: Any, new: Any) -> tm.TeamEmployeeRevision:
    row = tm.TeamEmployeeRevision(
        id=new_id("terev"), space_id=employee.space_id, employee_id=employee.user_id, actor_type=actor_type,
        actor_id=actor_id or "", run_id=run_id, action=action, field=field, old_json=old, new_json=new,
        created_at=iso(),
    )
    session.add(row)
    session.flush()
    publish(session, "employee_revision:created", {"revision": {"id": row.id, "employee_id": employee.user_id}},
            space_id=employee.space_id, actor_type=actor_type, actor_id=actor_id or "")
    return row


def record(session: Session, employee: tm.TeamEmployee, *, actor_type: str, actor_id: str,
           run_id: str | None = None, changes: dict[str, tuple[Any, Any]]) -> list[tm.TeamEmployeeRevision]:
    """``changes``：``{字段: (旧值, 新值)}``，一个字段一行；值没变的跳过，``REDACTED`` 字段先脱敏（MCP 按服务名记）。"""
    rows = []
    for field, (old, new) in changes.items():
        if field in REDACTED:
            pair = redact(old, new, MCP_CONTAINER if field == "mcp_config" else None)
            if pair is None:
                continue
            old, new = pair
        elif old == new:
            continue
        rows.append(_add(session, employee, actor_type=actor_type, actor_id=actor_id, run_id=run_id,
                         action="update", field=field, old=old, new=new))
    return rows


def record_env_read(session: Session, employee: tm.TeamEmployee, *, actor_type: str, actor_id: str,
                    run_id: str | None = None, keys: Any) -> tm.TeamEmployeeRevision | None:
    """谁读到了环境变量的值（只看键名列表不算）。没有变量就没读到值，不记。"""
    keys = sorted(keys or [])
    if not keys:
        return None
    return _add(session, employee, actor_type=actor_type, actor_id=actor_id, run_id=run_id, action="env_read",
                field="custom_env", old=None, new={"keys": keys})


def revision_view(session: Session, row: tm.TeamEmployeeRevision, user_id: str) -> dict[str, Any]:
    from awb_cp.team.issues import identifier

    run_view = None
    run = session.get(tm.TeamRun, row.run_id) if row.run_id else None
    if (run is not None and (not run.chat_id or project_access.chat_creator_for_run(session, run) == user_id)
            and project_access.allows_run(session, run, project_access.member(user_id))):
        issue = session.get(tm.TeamIssue, run.issue_id) if run.issue_id else None
        run_view = {"id": run.id, "kind": run.kind, "issue_id": run.issue_id, "chat_id": run.chat_id,
                    "issue_identifier": identifier(session, issue) if issue else None,
                    "issue_title": issue.title if issue else None}
    new = row.new_json
    if row.action in ("workspace_dir", "workspace_terminal") and isinstance(new, dict):
        # 历史记录的 title 来自客户端，不能确认它是否带过私聊或私有项目标题。
        new = {key: value for key, value in new.items() if key != "title"}
    users: dict[str, str] = {}
    if row.field in USER_FIELDS:
        for value in (row.old_json, row.new_json):
            for user_id in (value if isinstance(value, list) else [value] if value else []):
                users[user_id] = display_name(session, user_id)
    return {
        "id": row.id,
        "space_id": row.space_id,
        "employee_id": row.employee_id,
        "actor_type": row.actor_type,
        "actor_id": row.actor_id,
        "actor_name": display_name(session, row.actor_id),
        "run_id": row.run_id if run_view else None,
        "run": run_view,
        "action": row.action,
        "field": row.field,
        "old": row.old_json,
        "new": new,
        "users": users,
        "created_at": row.created_at,
    }


def history_page(session: Session, employee_id: str, *, user_id: str, before: str | None, limit: int) -> dict[str, Any]:
    limit = max(1, min(int(limit or PAGE_DEFAULT), PAGE_MAX))
    R = tm.TeamEmployeeRevision
    scope = project_access.private_workspace_scope(session, employee_id)
    blocked, ssh_denied = scope
    workspace = R.new_json["workspace"].as_string()
    location = or_(workspace.startswith("team-chat-"), workspace.in_(blocked))
    if ssh_denied:
        location = or_(location, R.new_json["host"].as_string().is_not(None))
    private_location = and_(R.action.in_(("workspace_dir", "workspace_terminal")), location)
    q = select(R).where(R.employee_id == employee_id, ~private_location.is_(True))
    if before:
        anchor = session.get(R, before)
        if anchor is None or anchor.employee_id != employee_id:
            raise TeamError("before must be a revision id of this employee", "team_revision_bad_cursor")
        q = q.where((R.created_at < anchor.created_at) | ((R.created_at == anchor.created_at) & (R.id < anchor.id)))
    rows = list(session.scalars(q.order_by(R.created_at.desc(), R.id.desc()).limit(limit + 1)))
    has_more = len(rows) > limit
    rows = rows[:limit]
    return {"revisions": [revision_view(session, r, user_id) for r in rows], "has_more": has_more,
            "next_cursor": rows[-1].id if has_more else None}


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)
    ctx.services["revisions"] = sys.modules[__name__]

    @router.get("/v1/employees/{employee_id}/revisions")
    def list_revisions(employee_id: str, limit: int = Query(default=PAGE_DEFAULT), before: str = Query(default=""),
                       user: dict = Depends(current_user)):
        from awb_cp.team.employees import _visible

        with ctx.session() as session:
            emp = _visible(session, employee_id, user["id"])
            return ok(history_page(session, emp.user_id, user_id=user["id"], before=before or None, limit=limit))
