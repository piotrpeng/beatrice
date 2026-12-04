"""站点管理员看 Team 的口子（管理端 ``admin_*`` RPC 用，不是路由模块，不进 ``MODULES``）。

管理端只看元数据：账号 / 团队空间 / 员工的归属、状态、运行与用量的计数，不碰任务、评论、指令、环境变量
这类正文。写操作一律走团队侧同一套流程（``employees.archive_row`` / ``delete_employee_flow`` /
``spaces.delete_space_flow`` ……），在团队侧记为 ``actor_type=system``、``actor_id=""``。

``service.py`` 是控制面核心、不依赖 team，所以团队相关的拼装都放这里，由 ``app.py`` 调用。
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from sqlalchemy import case, func, select
from sqlalchemy.orm import Session

from awb_cp import models as cm
from awb_cp.team import models as tm
from awb_cp.team.core import (
    ACTOR_SYSTEM,
    ROLE_OWNER,
    ROLES,
    USER_KIND_AI,
    USER_KIND_HUMAN,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamNotFound,
    iso,
    now_dt,
)
from awb_cp.team.employees import archive_row, delete_employee_flow, restore_row, transfer_row
from awb_cp.team.pricing import estimate_cost
from awb_cp.team.runs import ACTIVE, PENDING
from awb_cp.team.spaces import _remove_member, delete_space_flow, insert_member, role_change_allowed, set_member_role
from awb_cp.team.usage import TOKEN_FIELDS

LIVE_RUN = PENDING + ACTIVE
#: 管理端动作在团队侧的行为人
ACTOR = {"actor_type": ACTOR_SYSTEM, "actor_id": ""}


def _name(user: cm.User | None, fallback: str = "") -> str:
    return (user.display_name or user.username) if user else fallback


# ---------------------------------------------------------------------------
# 批量取数：语句数只看表的个数，不随账号 / 员工数增长
# ---------------------------------------------------------------------------


def _owner_state(session: Session, rows: list[tm.TeamEmployee]) -> tuple[dict[str, str], dict[str, bool]]:
    """``({owner_id: 显示名}, {employee_id: owner_ok})``。owner_ok = 所有者账号存在、启用、且仍是该空间成员。"""
    if not rows:
        return {}, {}
    owner_ids = {r.owner_id for r in rows}
    users = {u.id: u for u in session.scalars(select(cm.User).where(cm.User.id.in_(owner_ids)))}
    members = set(session.execute(select(tm.TeamMember.space_id, tm.TeamMember.user_id).where(
        tm.TeamMember.space_id.in_({r.space_id for r in rows}), tm.TeamMember.user_id.in_(owner_ids))).tuples().all())
    names = {uid: _name(u) for uid, u in users.items()}
    ok = {r.user_id: bool((u := users.get(r.owner_id)) and u.active and (r.space_id, r.owner_id) in members)
          for r in rows}
    return names, ok


def _run_stats(session: Session, employee_ids: list[str]) -> dict[str, dict[str, Any]]:
    """每个员工：最近一次运行的创建时间、未结束的运行数、近 30 天运行数。"""
    if not employee_ids:
        return {}
    R = tm.TeamRun
    cutoff = iso(now_dt() - timedelta(days=30))
    rows = session.execute(
        select(R.employee_id, func.max(R.created_at),
               func.sum(case((R.status.in_(LIVE_RUN), 1), else_=0)),
               func.sum(case((R.created_at > cutoff, 1), else_=0)))
        .where(R.employee_id.in_(employee_ids), R.chat_id.is_(None)).group_by(R.employee_id)
    ).all()
    return {eid: {"last_run_at": last, "active_runs": int(active or 0), "runs_30d": int(recent or 0)}
            for eid, last, active, recent in rows}


def _state(row: tm.TeamEmployee) -> str:
    return "archived" if row.archived_at else "active"


# ---------------------------------------------------------------------------
# 账号列表 / 详情的团队标注
# ---------------------------------------------------------------------------


def annotate_operators(ctx: TeamContext, views: list[dict[str, Any]], *, hide_deleted: bool = False
                       ) -> list[dict[str, Any]]:
    """给 ``operator_view`` 追加 ``employee``（数字员工）/ ``team``（真人）。

    ``hide_deleted``：团队里已删除的员工只是留给历史显示名字的墓碑，列表里整行去掉。
    """
    ai_ids = [v["id"] for v in views if v.get("kind") == USER_KIND_AI]
    human_ids = [v["id"] for v in views if v.get("kind") != USER_KIND_AI]
    with ctx.session() as session:
        profiles = ({r.user_id: r for r in session.scalars(select(tm.TeamEmployee).where(
            tm.TeamEmployee.user_id.in_(ai_ids)))} if ai_ids else {})
        live = [r for r in profiles.values() if not r.deleted_at]
        owned = (list(session.scalars(select(tm.TeamEmployee).where(
            tm.TeamEmployee.owner_id.in_(human_ids), tm.TeamEmployee.deleted_at.is_(None)).order_by(
            tm.TeamEmployee.name))) if human_ids else [])
        memberships = (session.execute(select(tm.TeamMember.space_id, tm.TeamMember.user_id, tm.TeamMember.role)
                                       .where(tm.TeamMember.user_id.in_(human_ids))).tuples().all()
                       if human_ids else [])
        space_ids = {r.space_id for r in live} | {r.space_id for r in owned} | {m[0] for m in memberships}
        space_names = (dict(session.execute(select(tm.TeamSpace.id, tm.TeamSpace.name).where(
            tm.TeamSpace.id.in_(space_ids))).tuples().all()) if space_ids else {})
        owner_spaces = {m[0] for m in memberships if m[2] == ROLE_OWNER}
        active_owners: dict[str, set[str]] = {}
        if owner_spaces:
            for space_id, user_id in session.execute(
                    select(tm.TeamMember.space_id, tm.TeamMember.user_id)
                    .join(cm.User, cm.User.id == tm.TeamMember.user_id)
                    .where(tm.TeamMember.space_id.in_(owner_spaces), tm.TeamMember.role == ROLE_OWNER,
                           cm.User.active.is_(True), cm.User.kind == USER_KIND_HUMAN)).tuples():
                active_owners.setdefault(space_id, set()).add(user_id)
        owner_names, owner_ok = _owner_state(session, live)
        stats = _run_stats(session, [r.user_id for r in live])

    owned_by: dict[str, list[tm.TeamEmployee]] = {}
    for row in owned:
        owned_by.setdefault(row.owner_id, []).append(row)
    spaces_of: dict[str, list[tuple[str, str]]] = {}
    for space_id, user_id, role in memberships:
        spaces_of.setdefault(user_id, []).append((space_id, role))

    out: list[dict[str, Any]] = []
    for view in views:
        if view.get("kind") == USER_KIND_AI:
            row = profiles.get(view["id"])
            if row is not None and row.deleted_at and hide_deleted:
                continue
            employee = None
            if row is not None and not row.deleted_at:
                stat = stats.get(row.user_id, {})
                employee = {
                    "name": row.name, "space_id": row.space_id, "space_name": space_names.get(row.space_id, ""),
                    "owner_id": row.owner_id, "owner_name": owner_names.get(row.owner_id, ""),
                    "owner_ok": owner_ok[row.user_id], "engine": row.engine, "model": row.model,
                    "access": row.access, "state": _state(row), "archived_at": row.archived_at,
                    "last_run_at": stat.get("last_run_at"), "active_runs": stat.get("active_runs", 0),
                }
            out.append({**view, "employee": employee})
            continue
        spaces = [{"id": sid, "name": space_names.get(sid, ""), "role": role,
                   "sole_owner": role == ROLE_OWNER and not (active_owners.get(sid, set()) - {view["id"]})}
                  for sid, role in spaces_of.get(view["id"], [])]
        spaces.sort(key=lambda s: (s["name"], s["id"]))
        out.append({**view, "team": {
            "spaces": spaces,
            "employees": [{"id": r.user_id, "name": r.name, "space_id": r.space_id,
                           "space_name": space_names.get(r.space_id, "")} for r in owned_by.get(view["id"], [])],
        }})
    return out


# ---------------------------------------------------------------------------
# 账号级动作对 AI / 真人的分流
# ---------------------------------------------------------------------------


def live_employee(session: Session, user_id: str) -> tm.TeamEmployee | None:
    row = session.get(tm.TeamEmployee, user_id)
    return row if row is not None and not row.deleted_at else None


def has_profile(ctx: TeamContext, user_id: str) -> bool:
    with ctx.session() as session:
        return live_employee(session, user_id) is not None


def refuse_live_ai(ctx: TeamContext, user_id: str) -> None:
    """账号管理里不能直接停用、归档、删除团队里还在的数字员工：到团队空间（团队侧或管理端团队空间页）操作。
    没有档案的遗留账号不受限，只能在这里删除。"""
    if has_profile(ctx, user_id):
        raise TeamConflict("archive or delete this digital employee from its team space",
                           "team_employee_managed_in_team")


def set_ai_archived(ctx: TeamContext, user_id: str, *, archived: bool) -> None:
    """账号管理里的「恢复」= 团队恢复，users 行不动；停用 / 归档要到团队空间操作。没有档案的遗留账号只能删除。"""
    with ctx.session() as session:
        row = live_employee(session, user_id)
        if row is None:
            raise TeamConflict("the team space of this digital employee was deleted, it can only be deleted",
                               "team_employee_orphan")
        if archived:
            raise TeamConflict("archive or delete this digital employee from its team space",
                               "team_employee_managed_in_team")
        restore_row(session, row, **ACTOR)


def refuse_ai(ctx: TeamContext, view: dict[str, Any]) -> None:
    if view.get("kind") == USER_KIND_AI:
        raise TeamError("digital employees cannot sign in and have no password or workspaces of their own",
                        "operator_is_ai")


def refuse_while_busy(ctx: TeamContext, view: dict[str, Any]) -> None:
    """迁移 / 改归属会让节点上的运行断掉，有排队或进行中的运行就拒绝。"""
    if view.get("kind") != USER_KIND_AI:
        return
    with ctx.session() as session:
        stats = _run_stats(session, [view["id"]]).get(view["id"], {})
    if stats.get("active_runs"):
        raise TeamConflict("this digital employee still has queued or running runs, stop them in the team first",
                           "team_employee_busy")


def cancel_runs(ctx: TeamContext, view: dict[str, Any]) -> None:
    if view.get("kind") != USER_KIND_AI:
        return
    with ctx.session() as session:
        ctx.services["runs"].cancel_for(session, employee_id=view["id"], actor_type=ACTOR_SYSTEM, actor_id="")


def check_human_deletable(ctx: TeamContext, user_id: str) -> None:
    """删真人账号前：不能让团队空间没人兜底，也不能留下没主的数字员工。"""
    with ctx.session() as session:
        mine = [(m.space_id, s.name) for m, s in session.execute(
            select(tm.TeamMember, tm.TeamSpace).join(tm.TeamSpace, tm.TeamSpace.id == tm.TeamMember.space_id)
            .where(tm.TeamMember.user_id == user_id, tm.TeamMember.role == ROLE_OWNER)).tuples()]
        sole = []
        for space_id, name in mine:
            others = session.scalar(select(func.count()).select_from(tm.TeamMember)
                                    .join(cm.User, cm.User.id == tm.TeamMember.user_id)
                                    .where(tm.TeamMember.space_id == space_id, tm.TeamMember.role == ROLE_OWNER,
                                           tm.TeamMember.user_id != user_id, cm.User.active.is_(True),
                                           cm.User.kind == USER_KIND_HUMAN))
            if not others:
                sole.append(name)
        if sole:
            raise TeamConflict(f"this user is the only owner of team space {', '.join(sole)}; "
                               "assign another owner first", "team_sole_owner")
        owned = list(session.scalars(select(tm.TeamEmployee.name).where(
            tm.TeamEmployee.owner_id == user_id, tm.TeamEmployee.deleted_at.is_(None))))
        if owned:
            raise TeamConflict(f"this user still owns digital employees: {', '.join(owned)}; transfer them first",
                               "team_owns_employees")


def leave_all_spaces(ctx: TeamContext, user_id: str) -> None:
    """账号已删：从所有团队空间移除（member.removed 会清各员工 Access 名单里的他）。"""
    with ctx.session() as session:
        for member in list(session.scalars(select(tm.TeamMember).where(tm.TeamMember.user_id == user_id))):
            _remove_member(ctx, session, member, "", ACTOR_SYSTEM)


# ---------------------------------------------------------------------------
# 团队空间页
# ---------------------------------------------------------------------------


def _summaries(session: Session, spaces: list[tm.TeamSpace]) -> list[dict[str, Any]]:
    if not spaces:
        return []
    ids = [s.id for s in spaces]
    owners: dict[str, list[dict[str, Any]]] = {}
    for member, user in session.execute(
            select(tm.TeamMember, cm.User).outerjoin(cm.User, cm.User.id == tm.TeamMember.user_id)
            .where(tm.TeamMember.space_id.in_(ids), tm.TeamMember.role == ROLE_OWNER)
            .order_by(tm.TeamMember.created_at, tm.TeamMember.user_id)).tuples():
        owners.setdefault(member.space_id, []).append({
            "user_id": member.user_id, "name": _name(user, member.user_id),
            "active": bool(user and user.active and user.kind == USER_KIND_HUMAN)})
    member_counts = dict(session.execute(select(tm.TeamMember.space_id, func.count())
                                         .where(tm.TeamMember.space_id.in_(ids))
                                         .group_by(tm.TeamMember.space_id)).tuples().all())
    employees = list(session.scalars(select(tm.TeamEmployee).where(
        tm.TeamEmployee.space_id.in_(ids), tm.TeamEmployee.deleted_at.is_(None))))
    _, owner_ok = _owner_state(session, employees)
    R = tm.TeamRun
    runs: dict[str, dict[str, Any]] = {}
    for space_id, model, status, count, *tokens in session.execute(
            select(R.space_id, R.model, R.status, func.count(), *(func.sum(getattr(R, f)) for f in TOKEN_FIELDS))
            .where(R.space_id.in_(ids), R.created_at >= iso(now_dt() - timedelta(days=7)))
            .group_by(R.space_id, R.model, R.status)).tuples():
        acc = runs.setdefault(space_id, {"runs": 0, "failed": 0, "tokens": 0, "cost": 0.0})
        tokens = [int(t or 0) for t in tokens]
        acc["runs"] += int(count)
        acc["failed"] += int(count) if status == "failed" else 0
        acc["tokens"] += sum(tokens)
        acc["cost"] += estimate_cost(model, *tokens)

    out = []
    for space in spaces:
        mine = [e for e in employees if e.space_id == space.id]
        acc = runs.get(space.id, {"runs": 0, "failed": 0, "tokens": 0, "cost": 0.0})
        space_owners = owners.get(space.id, [])
        out.append({
            "id": space.id, "name": space.name, "slug": space.slug, "created_at": space.created_at,
            "owners": space_owners, "member_count": int(member_counts.get(space.id, 0)),
            "employee_count": sum(1 for e in mine if not e.archived_at),
            "archived_employee_count": sum(1 for e in mine if e.archived_at),
            "runs_7d": acc["runs"], "failed_runs_7d": acc["failed"], "tokens_7d": acc["tokens"],
            "cost_7d": round(acc["cost"], 6),
            "no_active_owner": not any(o["active"] for o in space_owners),
            "stuck_employee_count": sum(1 for e in mine if not e.archived_at and not owner_ok[e.user_id]),
        })
    return out


def space_list(ctx: TeamContext) -> dict[str, Any]:
    with ctx.session() as session:
        spaces = list(session.scalars(select(tm.TeamSpace).order_by(tm.TeamSpace.created_at, tm.TeamSpace.id)))
        return {"spaces": _summaries(session, spaces)}


def _space(session: Session, space_id: str) -> tm.TeamSpace:
    space = session.get(tm.TeamSpace, space_id)
    if space is None:
        raise TeamNotFound("team space not found", "team_space_not_found")
    return space


def _member_dict(member: tm.TeamMember, user: cm.User | None) -> dict[str, Any]:
    return {"user_id": member.user_id, "username": user.username if user else "",
            "name": _name(user, member.user_id), "role": member.role, "active": bool(user and user.active),
            "lifecycle": (user.lifecycle or "active") if user else "deleted", "joined_at": member.created_at}


def _employee_dicts(ctx: TeamContext, session: Session, rows: list[tm.TeamEmployee]) -> list[dict[str, Any]]:
    """不含指令、环境变量、MCP 等配置正文。"""
    if not rows:
        return []
    ids = [r.user_id for r in rows]
    usernames = dict(session.execute(select(cm.User.id, cm.User.username).where(cm.User.id.in_(ids))).tuples().all())
    assignments = {a.user_id: a.node_id for a in session.scalars(
        select(cm.UserNodeAssignment).where(cm.UserNodeAssignment.user_id.in_(ids)))}
    nodes = dict(session.execute(select(cm.Node.id, cm.Node.name)).tuples().all())
    owner_names, owner_ok = _owner_state(session, rows)
    stats = _run_stats(session, ids)
    return [{
        "id": r.user_id, "username": usernames.get(r.user_id, ""), "name": r.name, "owner_id": r.owner_id,
        "owner_name": owner_names.get(r.owner_id, ""), "owner_ok": owner_ok[r.user_id], "access": r.access,
        "engine": r.engine, "model": r.model, "home_node_id": assignments.get(r.user_id),
        "home_node_name": nodes.get(assignments.get(r.user_id)) if r.user_id in assignments else None,
        "state": _state(r), "archived_at": r.archived_at,
        "last_run_at": stats.get(r.user_id, {}).get("last_run_at"),
        "runs_30d": stats.get(r.user_id, {}).get("runs_30d", 0),
        "active_runs": stats.get(r.user_id, {}).get("active_runs", 0), "created_at": r.created_at,
    } for r in rows]


def space_get(ctx: TeamContext, space_id: str) -> dict[str, Any]:
    with ctx.session() as session:
        space = _space(session, space_id)
        members = [_member_dict(m, u) for m, u in session.execute(
            select(tm.TeamMember, cm.User).outerjoin(cm.User, cm.User.id == tm.TeamMember.user_id)
            .where(tm.TeamMember.space_id == space_id)
            .order_by(tm.TeamMember.created_at, tm.TeamMember.user_id)).tuples()]
        rows = list(session.scalars(select(tm.TeamEmployee).where(
            tm.TeamEmployee.space_id == space_id, tm.TeamEmployee.deleted_at.is_(None))
            .order_by(tm.TeamEmployee.created_at, tm.TeamEmployee.user_id)))
        return {"space": {**_summaries(session, [space])[0], "description": space.description},
                "members": members, "employees": _employee_dicts(ctx, session, rows)}


def member_set(ctx: TeamContext, space_id: str, user_id: str, role: str) -> dict[str, Any]:
    """指定 / 调整成员角色。不是成员就加入。

    加入或改成某个角色要求目标是启用中的真人；只有降级不要求启用（owner 离职后要能把他降下来）。
    """
    if role not in ROLES:
        raise TeamError("invalid member role", "team_role_invalid")
    with ctx.session() as session:
        _space(session, space_id)
        user = session.get(cm.User, user_id)
        member = session.get(tm.TeamMember, (space_id, user_id))
        if user is None or user.kind != USER_KIND_HUMAN or not role_change_allowed(
                user, member.role if member is not None else None, role):
            raise TeamNotFound("user not found", "team_user_not_found")
        if member is None:
            insert_member(session, space_id, user, role, **ACTOR)
        else:
            set_member_role(session, space_id, member, role, **ACTOR)
        session.flush()
        return _member_dict(session.get(tm.TeamMember, (space_id, user_id)), user)


def space_delete(ctx: TeamContext, space_id: str) -> dict[str, Any]:
    delete_space_flow(ctx, space_id, **ACTOR)
    return {"deleted": True}


def _employee(session: Session, employee_id: str) -> tm.TeamEmployee:
    row = live_employee(session, employee_id)
    if row is None:
        raise TeamNotFound("digital employee not found", "team_employee_not_found")
    return row


def employee_transfer(ctx: TeamContext, employee_id: str, owner_id: str) -> dict[str, Any]:
    with ctx.session() as session:
        row = _employee(session, employee_id)
        transfer_row(session, row, owner_id, **ACTOR)
        return _employee_dicts(ctx, session, [row])[0]


def employee_set_archived(ctx: TeamContext, employee_id: str, *, archived: bool) -> dict[str, Any]:
    with ctx.session() as session:
        row = _employee(session, employee_id)
        (archive_row(ctx, session, row, **ACTOR) if archived else restore_row(session, row, **ACTOR))
        return _employee_dicts(ctx, session, [row])[0]


def employee_delete(ctx: TeamContext, employee_id: str) -> dict[str, Any]:
    delete_employee_flow(ctx, employee_id, **ACTOR)
    return {"id": employee_id, "deleted": True}
