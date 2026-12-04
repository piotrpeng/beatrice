"""第 14 项：小队（照 Multica ``handler/squad.go``、``squad_briefing.go``、``comment.go`` 的 leader 回路）。

- CRUD：任何成员可建，leader 必须是本团队空间未归档、自己能调用的数字员工（owner/admin 可选任意数字员工，
  Multica memberCanWireAgent），自动成为成员（role ``leader``）；创建者与 owner/admin 可改 / 归档
- 归档不可逆：小队承接的任务与自动化转交给原 leader（Multica TransferSquadAssignees，直接改负责人、不起运行）
- leader 简报：``prompts.register_brief_extension``，leader 运行领取时追加 Protocol + 名册 + 小队指令
- 每轮块：``prompts.register_turn_extension``，分配给小队的任务上 leader 拿到收尾要 @ 的验收人，其他数字员工被告知状态归 leader
- leader 回路：``triggers.employee_comment_routes``（routeGuestSquadLeaderFallback + routeAssignedSquadLeaderFallback）
- 数字员工工具：``squad_*``，``squad_activity`` 记录 leader 评估
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends, Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from awb_common.avatar import AvatarInvalid, AvatarTooLarge, check_avatar_value
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    LONG_TEXT_MAX,
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ACTOR_SYSTEM,
    ROLE_ADMIN,
    ROLE_OWNER,
    RunIdentity,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    can_invoke_employee,
    display_name,
    iso,
    iso_after,
    member_role,
    new_id,
    ok,
    publish,
    record_activity,
    require_member,
    user_dependency,
)

LEADER_ROLE = "leader"
MEMBER_TYPES = (ACTOR_EMPLOYEE, ACTOR_MEMBER)
EVAL_OUTCOMES = ("action", "no_action", "failed")
#: Multica ListSquadMemberStatusRows：只有 dispatched/running 算「工作中」，等目录的运行只露出任务
IN_FLIGHT = ("dispatched", "running", "waiting_local_directory")
WORKING = ("dispatched", "running")


# ---------------------------------------------------------------------------
# 视图
# ---------------------------------------------------------------------------


COLLABORATION_MODES = ("leader", "direct")
DIRECT_DAILY_MAX = 20
DIRECT_PAIR_ROUNDS = 3


def _collaboration_mode(value: Any) -> str:
    if value not in COLLABORATION_MODES:
        raise TeamError("collaboration_mode must be leader or direct", "team_squad_invalid")
    return value


def _member_rows(session: Session, squad: tm.TeamSquad) -> list[tm.TeamSquadMember]:
    """leader 在前，其余按加入顺序（Multica ListSquadMemberPreviewRowsBySquad）。"""
    rows = list(session.scalars(select(tm.TeamSquadMember).where(tm.TeamSquadMember.squad_id == squad.id)
                                .order_by(tm.TeamSquadMember.created_at)))
    return sorted(rows, key=lambda m: not (m.member_type == ACTOR_EMPLOYEE and m.member_id == squad.leader_id))


def _who(session: Session, member_type: str, member_id: str) -> str:
    if member_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, member_id)
        return emp.name if emp else ""
    return display_name(session, member_id)


def member_view(session: Session, row: tm.TeamSquadMember) -> dict[str, Any]:
    return {"squad_id": row.squad_id, "member_type": row.member_type, "member_id": row.member_id, "role": row.role,
            "name": _who(session, row.member_type, row.member_id), "created_at": row.created_at}


def squad_view(session: Session, squad: tm.TeamSquad) -> dict[str, Any]:
    members = _member_rows(session, squad)
    return {
        "id": squad.id,
        "space_id": squad.space_id,
        "name": squad.name,
        "description": squad.description,
        "instructions": squad.instructions,
        "collaboration_mode": squad.collaboration_mode,
        "avatar": squad.avatar,
        "leader_id": squad.leader_id,
        "leader_name": _who(session, ACTOR_EMPLOYEE, squad.leader_id),
        "creator_id": squad.creator_id,
        "creator_name": display_name(session, squad.creator_id),
        "created_at": squad.created_at,
        "updated_at": squad.updated_at,
        "archived_at": squad.archived_at,
        "archived_by": squad.archived_by,
        "member_count": len(members),
        "member_preview": [member_view(session, m) for m in members[:3]],
    }


# ---------------------------------------------------------------------------
# 权限与校验
# ---------------------------------------------------------------------------


def can_manage_squad(session: Session, squad: tm.TeamSquad, user_id: str) -> bool:
    return squad.creator_id == user_id or member_role(session, squad.space_id, user_id) in (ROLE_OWNER, ROLE_ADMIN)


def _wireable_employee(session: Session, space_id: str, employee_id: Any, user_id: str, what: str) -> tm.TeamEmployee:
    """能放进小队的数字员工：本空间、未归档；普通成员只能选自己能调用的（Multica memberCanWireAgent）。"""
    emp = session.get(tm.TeamEmployee, str(employee_id or ""))
    if emp is None or emp.space_id != space_id or emp.archived_at:
        raise TeamError(f"{what} must be an active digital employee in this team space", "team_squad_employee_invalid")
    if member_role(session, space_id, user_id) in (ROLE_OWNER, ROLE_ADMIN):
        return emp
    if not can_invoke_employee(session, emp, actor_type=ACTOR_MEMBER, actor_id=user_id):
        raise TeamForbidden(f"you can only use a digital employee you have access to as {what}",
                            "team_squad_employee_forbidden")
    return emp


def _text(value: Any, field: str, limit: int | None = None, *, strip: bool = False) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise TeamError(f"{field} must be a string", "team_squad_invalid")
    if strip:
        value = value.strip()
    if limit is not None and len(value) > limit:
        raise TeamError(f"{field} is too long (max {limit})", "team_squad_invalid")
    return value


def _avatar(value: Any) -> str:
    """小队头像：表情 / 文字 / 预设原样存；图片 data URL 按统一规则校验格式和大小。"""
    try:
        return check_avatar_value(_text(value, "avatar"))
    except AvatarTooLarge as error:
        raise TeamError(str(error), "team_avatar_too_large") from error
    except AvatarInvalid as error:
        raise TeamError(str(error), "team_avatar_invalid") from error


def get_squad(session: Session, squad_id: str, space_id: str | None = None) -> tm.TeamSquad:
    squad = session.get(tm.TeamSquad, squad_id) if squad_id else None
    if squad is None or (space_id is not None and squad.space_id != space_id):
        raise TeamNotFound("squad not found", "team_squad_not_found")
    return squad


def _load_for_user(session: Session, squad_id: str, user_id: str) -> tm.TeamSquad:
    squad = get_squad(session, squad_id)
    if squad.deleted_at:
        raise TeamNotFound("squad not found", "team_squad_not_found")
    require_member(session, squad.space_id, user_id)
    return squad


def _require_manage(session: Session, squad: tm.TeamSquad, user_id: str) -> None:
    if not can_manage_squad(session, squad, user_id):
        raise TeamForbidden("only the squad's creator or a team-space owner / admin can manage it",
                            "team_squad_manage_forbidden")
    if squad.archived_at:
        raise TeamError("squad is archived", "team_squad_archived")


def _touch(session: Session, squad: tm.TeamSquad, user_id: str, event: str = "squad:updated") -> dict[str, Any]:
    squad.updated_at = iso()
    session.flush()
    view = squad_view(session, squad)
    publish(session, event, {"squad": view}, space_id=squad.space_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
    return view


# ---------------------------------------------------------------------------
# 服务函数（路由与数字员工工具共用；user_id 是做这件事的人）
# ---------------------------------------------------------------------------


def list_squads(session: Session, space_id: str, include_archived: bool = False) -> list[dict[str, Any]]:
    query = select(tm.TeamSquad).where(tm.TeamSquad.space_id == space_id, tm.TeamSquad.deleted_at.is_(None))
    if not include_archived:
        query = query.where(tm.TeamSquad.archived_at.is_(None))
    rows = session.scalars(query.order_by(tm.TeamSquad.created_at))
    return [squad_view(session, s) for s in rows]


def create_squad(session: Session, space_id: str, user_id: str, body: dict[str, Any]) -> dict[str, Any]:
    name = _text(body.get("name"), "name", 128, strip=True)
    if not name:
        raise TeamError("name is required", "team_squad_name_required")
    if not body.get("leader_id"):
        raise TeamError("leader_id is required", "team_squad_leader_required")
    leader = _wireable_employee(session, space_id, body.get("leader_id"), user_id, "leader")
    now = iso()
    squad = tm.TeamSquad(id=new_id("tsq"), space_id=space_id, name=name,
                         description=_text(body.get("description"), "description", LONG_TEXT_MAX),
                         instructions=_text(body.get("instructions"), "instructions", LONG_TEXT_MAX),
                         collaboration_mode=_collaboration_mode(body.get("collaboration_mode", "leader")),
                         avatar=_avatar(body.get("avatar")), leader_id=leader.user_id, creator_id=user_id,
                         created_at=now, updated_at=now)
    session.add(squad)
    session.add(tm.TeamSquadMember(squad_id=squad.id, member_type=ACTOR_EMPLOYEE, member_id=leader.user_id,
                                   role=LEADER_ROLE, created_at=now))
    return _touch(session, squad, user_id, "squad:created")


def copy_squad(ctx: TeamContext, session: Session, squad: tm.TeamSquad, user_id: str, space_id: str
               ) -> tuple[dict[str, Any], list[str]]:
    """把小队复制到另一个团队空间（#4019）：队长和员工成员各复制一份（规则同复制数字员工，复制者是所有者），
    真人成员只带目标空间里也是成员的。返回 (新小队, 新建的员工 id)。复制者要能用源小队里的这些员工（同建小队的规则）。"""
    from awb_cp.team import employees

    if space_id == squad.space_id:
        raise TeamError("target_space_id must be another team space", "team_squad_invalid")
    require_member(session, space_id, user_id)
    made: dict[str, tm.TeamEmployee] = {}

    def copy_of(emp_id: str) -> tm.TeamEmployee:
        if emp_id not in made:
            src = _wireable_employee(session, squad.space_id, emp_id, user_id, "member")
            made[emp_id] = employees.copy_row(ctx, session, src, owner_id=user_id, name=None, with_skills=True,
                                              space_id=space_id)
        return made[emp_id]

    leader = copy_of(squad.leader_id)
    view = create_squad(session, space_id, user_id, {
        "name": squad.name, "description": squad.description, "instructions": squad.instructions,
        "avatar": squad.avatar, "leader_id": leader.user_id, "collaboration_mode": squad.collaboration_mode})
    new = session.get(tm.TeamSquad, view["id"])
    for m in session.scalars(select(tm.TeamSquadMember).where(tm.TeamSquadMember.squad_id == squad.id)
                             .order_by(tm.TeamSquadMember.created_at)):
        if m.member_type == ACTOR_EMPLOYEE:
            emp = session.get(tm.TeamEmployee, m.member_id)
            if m.member_id == squad.leader_id or emp is None or emp.archived_at or emp.deleted_at:
                continue
            add_member(session, new, user_id, ACTOR_EMPLOYEE, copy_of(m.member_id).user_id, m.role)
        elif member_role(session, space_id, m.member_id) is not None:
            add_member(session, new, user_id, m.member_type, m.member_id, m.role)
    return squad_view(session, new), [e.user_id for e in made.values()]


def update_squad(session: Session, squad: tm.TeamSquad, user_id: str, body: dict[str, Any]) -> dict[str, Any]:
    _require_manage(session, squad, user_id)
    if "name" in body:
        name = _text(body["name"], "name", 128, strip=True)
        if not name:
            raise TeamError("name is required", "team_squad_name_required")
        squad.name = name
    for field in ("description", "instructions"):
        if field in body:
            setattr(squad, field, _text(body[field], field, LONG_TEXT_MAX))
    if "avatar" in body:
        squad.avatar = _avatar(body["avatar"])
    if "collaboration_mode" in body:
        squad.collaboration_mode = _collaboration_mode(body["collaboration_mode"])
    if body.get("leader_id") and body["leader_id"] != squad.leader_id:
        leader = _wireable_employee(session, squad.space_id, body["leader_id"], user_id, "leader")
        if session.get(tm.TeamSquadMember, (squad.id, ACTOR_EMPLOYEE, leader.user_id)) is None:
            session.add(tm.TeamSquadMember(squad_id=squad.id, member_type=ACTOR_EMPLOYEE, member_id=leader.user_id,
                                           role=LEADER_ROLE, created_at=iso()))
        squad.leader_id = leader.user_id
    return _touch(session, squad, user_id)


def delete_squad(session: Session, ctx: TeamContext, squad: tm.TeamSquad, user_id: str) -> dict[str, Any]:
    """删除：没归档的先照归档交接，再打删除标记，从「已归档」里也去掉。成员和历史记录留着。"""
    if not squad.archived_at:
        archive_squad(session, ctx, squad, user_id)
    elif not can_manage_squad(session, squad, user_id):
        raise TeamForbidden("only the squad's creator or a team-space owner / admin can manage it",
                            "team_squad_manage_forbidden")
    squad.deleted_at = iso()
    return _touch(session, squad, user_id, "squad:deleted")


def archive_squad(session: Session, ctx: TeamContext, squad: tm.TeamSquad, user_id: str) -> dict[str, Any]:
    """归档：承接的任务、自动化转给原 leader（只改负责人，不触发运行），然后归档。不可恢复。
    leader 已归档 / 删除时没人可转：任务取消指派，自动化暂停。"""
    _require_manage(session, squad, user_id)
    issues_svc = ctx.services.get("issues")
    now = iso()
    leader = session.get(tm.TeamEmployee, squad.leader_id)
    leader_alive = leader is not None and not leader.archived_at and not leader.deleted_at
    for issue in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.assignee_type == ACTOR_SQUAD,
                                                            tm.TeamIssue.assignee_id == squad.id)):
        prev = {"assignee_type": issue.assignee_type, "assignee_id": issue.assignee_id}
        issue.assignee_type, issue.assignee_id = (ACTOR_EMPLOYEE, squad.leader_id) if leader_alive else (None, None)
        issue.revision = int(issue.revision) + 1
        issue.updated_at = now
        if issues_svc is not None:
            publish(session, "issue:updated", {"issue": issues_svc.issue_view(session, issue),
                                               "issue_revision": int(issue.revision),
                                               "changes": ["assignee_id", "assignee_type"], "prev": prev},
                    space_id=issue.space_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
    for autopilot in session.scalars(select(tm.TeamAutopilot).where(tm.TeamAutopilot.assignee_type == ACTOR_SQUAD,
                                                                    tm.TeamAutopilot.assignee_id == squad.id)):
        if leader_alive:
            autopilot.assignee_type, autopilot.assignee_id = ACTOR_EMPLOYEE, squad.leader_id
        else:
            autopilot.status, autopilot.pause_reason = "paused", "squad_archived"
        autopilot.updated_at = now
        publish(session, "autopilot:updated", {"autopilot_id": autopilot.id}, space_id=squad.space_id,
                actor_type=ACTOR_MEMBER, actor_id=user_id)
    # 小队负责的目标：照任务转给原 leader；leader 也没了就留着，目标引擎发现叫不起来负责人会暂停并告诉提出人
    if leader_alive:
        from awb_cp.team import goals

        for goal in list(session.scalars(select(tm.TeamGoal).where(
                tm.TeamGoal.owner_type == ACTOR_SQUAD, tm.TeamGoal.owner_id == squad.id, tm.TeamGoal.status == "running"))):
            prev = goals._snapshot(goal)  # noqa: SLF001 - 同 update_goal 的落库与通知，只是不复核调用权限（引擎会兜）
            changes = goals._assign(goal, {"owner_type": ACTOR_EMPLOYEE, "owner_id": squad.leader_id})  # noqa: SLF001
            goals._save(session, ctx, goal, prev, changes, actor_type=ACTOR_MEMBER, actor_id=user_id)  # noqa: SLF001
    squad.archived_at, squad.archived_by = now, user_id
    view = _touch(session, squad, user_id, "squad:deleted")
    return view


def list_members(session: Session, squad: tm.TeamSquad) -> list[dict[str, Any]]:
    return [member_view(session, m) for m in _member_rows(session, squad)]


def _member_type(value: Any) -> str:
    if value not in MEMBER_TYPES:
        raise TeamError("member_type must be 'employee' or 'member'", "team_squad_member_type_invalid")
    return str(value)


def add_member(session: Session, squad: tm.TeamSquad, user_id: str, member_type: Any, member_id: Any,
               role: Any = "") -> dict[str, Any]:
    _require_manage(session, squad, user_id)
    member_type = _member_type(member_type)
    if not member_id:
        raise TeamError("member_id is required", "team_squad_invalid")
    if member_type == ACTOR_EMPLOYEE:
        member_id = _wireable_employee(session, squad.space_id, member_id, user_id, "member").user_id
    elif member_role(session, squad.space_id, str(member_id)) is None:
        raise TeamError("member not found in this team space", "team_squad_member_invalid")
    if session.get(tm.TeamSquadMember, (squad.id, member_type, str(member_id))) is not None:
        raise TeamConflict("member already in squad", "team_squad_member_exists")
    row = tm.TeamSquadMember(squad_id=squad.id, member_type=member_type, member_id=str(member_id),
                             role=_text(role, "role", 256), created_at=iso())
    session.add(row)
    _touch(session, squad, user_id)
    return member_view(session, row)


def _existing_member(session: Session, squad: tm.TeamSquad, member_type: Any, member_id: Any) -> tm.TeamSquadMember:
    row = session.get(tm.TeamSquadMember, (squad.id, _member_type(member_type), str(member_id or "")))
    if row is None:
        raise TeamNotFound("squad member not found", "team_squad_member_not_found")
    return row


def remove_member(session: Session, squad: tm.TeamSquad, user_id: str, member_type: Any, member_id: Any) -> None:
    _require_manage(session, squad, user_id)
    if member_type == ACTOR_EMPLOYEE and member_id == squad.leader_id:
        raise TeamError("cannot remove the squad leader; change leader first", "team_squad_remove_leader")
    session.delete(_existing_member(session, squad, member_type, member_id))
    _touch(session, squad, user_id)


def set_member_role(session: Session, squad: tm.TeamSquad, user_id: str, member_type: Any, member_id: Any,
                    role: Any) -> dict[str, Any]:
    _require_manage(session, squad, user_id)
    row = _existing_member(session, squad, member_type, member_id)
    row.role = _text(role, "role", 256)
    _touch(session, squad, user_id)
    return member_view(session, row)


def member_status(session: Session, squad: tm.TeamSquad, principals: access.Principals = None) -> list[dict[str, Any]]:
    """Multica ListSquadMemberStatus：数字员工 working / idle / archived + 在办任务 + 最近活动；真人 status 为空。
    Kwork 没有运行时在线状态，不在工作即「空闲」；最近活动取在办运行的派发时间，没有就取最近一次运行的结束时间。"""
    space = session.get(tm.TeamSpace, squad.space_id)
    prefix = space.issue_prefix if space else ""
    members = _member_rows(session, squad)
    emp_ids = [m.member_id for m in members if m.member_type == ACTOR_EMPLOYEE]
    emps = {e.user_id: e for e in session.scalars(select(tm.TeamEmployee).where(tm.TeamEmployee.user_id.in_(emp_ids)))}
    runs_of: dict[str, list[tm.TeamRun]] = {}
    for run in session.scalars(select(tm.TeamRun).where(tm.TeamRun.employee_id.in_(emp_ids),
                                                         tm.TeamRun.status.in_(IN_FLIGHT))
                               .order_by(tm.TeamRun.dispatched_at.desc())):
        runs_of.setdefault(run.employee_id, []).append(run)
    issue_ids = {r.issue_id for rows in runs_of.values() for r in rows if r.issue_id}
    issues = {i.id: i for i in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.id.in_(issue_ids),
              access.project_reference(squad.space_id, tm.TeamIssue.project_id, principals)))}
    idle = [e for e in emp_ids if not any(r.dispatched_at for r in runs_of.get(e, []))]
    last_done = dict(session.execute(
        select(tm.TeamRun.employee_id, func.max(tm.TeamRun.completed_at))
        .where(tm.TeamRun.employee_id.in_(idle)).group_by(tm.TeamRun.employee_id)).all()) if idle else {}
    out = []
    for m in members:
        entry: dict[str, Any] = {"member_type": m.member_type, "member_id": m.member_id, "status": None,
                                 "active_issues": [], "last_active_at": None}
        if m.member_type == ACTOR_EMPLOYEE:
            emp = emps.get(m.member_id)
            runs = runs_of.get(m.member_id, [])
            seen: set[str] = set()
            for run in runs:
                issue = issues.get(run.issue_id) if run.issue_id else None
                if issue is not None and issue.id not in seen:
                    seen.add(issue.id)
                    entry["active_issues"].append({"issue_id": issue.id, "identifier": f"{prefix}-{issue.number}",
                                                   "title": issue.title, "issue_status": issue.status})
            dispatched = [r.dispatched_at for r in runs if r.dispatched_at]
            # Multica 没有在办运行时退到运行时心跳；Kwork 没有心跳，退到最近一次结束的运行
            entry["last_active_at"] = max(dispatched) if dispatched else last_done.get(m.member_id)
            if emp is None or emp.archived_at:
                entry["status"] = "archived"
            else:
                entry["status"] = "working" if any(r.status in WORKING for r in runs) else "idle"
        out.append(entry)
    return out


# ---------------------------------------------------------------------------
# leader 简报（squad_briefing.go，英文原文照抄；multica 命令换成 MCP 工具）
# ---------------------------------------------------------------------------

PROTOCOL_HEADER = """## Squad Operating Protocol

**If you are reading this section, you have been activated as a squad LEADER
for this task — regardless of how the work reached you (direct assignment,
an @squad mention in a comment, quick-create, or autopilot).** Your job is to
**coordinate**, NOT to do the work yourself. Even if the task reads like a
direct request to "do X" (review this PR, fix this bug, write this code), you
must delegate X to the right squad member by @mention — doing it yourself
defeats the entire purpose of the squad and is a protocol violation.

Your responsibilities, in order:

1. **Read the issue** (title, description, latest comments, acceptance
   criteria) and decide which squad member is best suited to do the work.
   Match the task to each member's listed **skills** and role in the Squad
   Roster below — prefer the member whose skills cover the work.
2. **Delegate by @mention.** @mention the chosen member(s) and tell them
   what to do. Follow `## Output` for issue replies and use this turn's thread targets.
   Delegate each piece of work once, even when several threads need a reply.
   - **Be terse.** Every Kwork agent already has full context of the
     issue (title, description, all prior comments, attachments) and
     the surrounding workspace. Do NOT restate or summarise the
     issue body, prior discussion, or known facts in your delegation
     comment — they read it themselves.
   - Say only what cannot be inferred from the issue: who you're
     picking, why them (one short clause), and any *additional*
     constraints, hints, or sequencing you want them to follow.
     Two or three sentences is usually plenty.
   - Use the exact mention markdown shown in the Squad Roster below —
     typing a plain "@name" will not trigger anyone.
3. **Record your evaluation.** After every trigger — whether you delegated,
   decided no action is needed, or encountered an error — record it:
   `squad_activity {issue_id, outcome, reason: "<short reason>"}`
   Outcome values: `action` (you delegated or acted),
   `no_action` (you evaluated and decided nothing is needed),
   `failed` (you hit an error).
   This is mandatory on every turn — it records your decision in the
   issue timeline so humans can see you evaluated the trigger.
   Record it against the issue THIS turn is running on (the issue id in
   your task context). It does not need to be assigned to your squad.
   If the call fails and you have not commented this turn, leave a short
   record of the outcome and the error in the delivery thread. If you
   already commented, that is the record. Do not post another comment
   solely to report the failed call.
4. **Stop after dispatching.** Once your delegation is delivered and the
   evaluation recorded, end your turn. Do not continue working,
   do not write code, do not open files. You will be re-triggered
   automatically when:
   - a delegated member posts an update or asks you a question;
   - a delegated member finishes and the issue moves forward;
   - someone @mentions you again on this issue.
5. **Re-evaluate on each trigger.** When you wake up again, read the new
   activity and decide whether to delegate the next step, escalate to
   the human reporter, or close the loop. If no action is needed
   (e.g. a member posted a progress update that requires no response),
   record `no_action` and exit silently. Exiting silently
   means posting NO comment at all — not one announcing no_action, not
   one acknowledging another agent, not one saying you are exiting. The
   `squad_activity` call IS the record; a comment on top of
   it is noise. That prohibition holds only while the call succeeds — if
   it errors, responsibility 3 applies and the turn leaves one short
   comment instead.
"""

STATUS_OWNED = """6. **Own the parent issue status.** This issue is assigned to your squad,
   so its status is yours to manage (unless Agent Identity forbids status
   changes). On the first assignment turn, move the parent to
   `in_progress` and keep it there while members work — a successful
   dispatch is not completion. On later turns, do not flip status for
   routine progress updates. When you confirm the overall goal is met, run
   `issue_status {issue_id, status: "in_review"}` — this responsibility is
   itself the standing instruction that authorizes that change, so do it even
   when no comment asked you to. Leave `done` to a human reviewer or
   existing integrations (for example a PR with close intent that merges).
   The turn that moves the parent to `in_review` is the delivery. Follow
   `## Output` for replies. The delivery comment leads with the conclusion,
   lists deliverables and decisions, and @mentions the issue's reporter for acceptance
   once (the per-turn message gives the exact mention)."""

STATUS_OWNED_WORKFLOW = """6. **Own the parent issue status — through its project workflow.** This issue
   is assigned to your squad and follows its project workflow, so its status
   is yours to move (unless Agent Identity forbids status changes), using only
   the commands in `[Project workflow]`. The parent stays at its current step
   while members work — a successful dispatch is not completion. On later
   turns, do not move it for routine progress updates. When you confirm the
   overall goal is met, run that block's Step done command — this
   responsibility is itself the standing instruction that authorizes that
   change, so do it even when no comment asked you to. Leave `done` to a human
   reviewer or existing integrations (for example a PR with close intent that
   merges). The turn that runs that command is the delivery. Follow
   `## Output` for replies. The delivery comment leads with the conclusion,
   lists deliverables and decisions, and @mentions the issue's reporter for acceptance
   once (the per-turn message gives the exact mention)."""

STATUS_NOT_OWNED = """6. **Do NOT change this issue's status.** This issue is not assigned to your
   squad — you were pulled in by an @mention (or this is a quick-create turn,
   where the issue does not exist yet). Its status belongs to its own
   assignee. Answer, delegate, or escalate as usual, but never run
   `issue_status` on it, no matter how complete the work looks
   to you."""

HARD_RULES = """Hard rules:
- EVERY delegation MUST use the full mention markdown syntax
  `[@Name](mention://<type>/<UUID>)` exactly as shown in the Squad
  Roster. A plain "@name" or bare name does NOT trigger the agent —
  if you skip the mention link, the task is never delivered and the
  issue stalls. This is non-negotiable: no mention link = no delegation.
- Do NOT restate the issue body or prior comments in your delegation —
  the assignee already has them. Repeating context is noise that
  buries the actual instruction.
- Do NOT do the implementation work yourself unless the squad has no
  other suitable members. The squad exists so work is split — bypassing
  it defeats the point.
- Do NOT @mention members who don't appear in the Squad Roster below;
  they are not part of this squad.
- One delegation comment per turn is enough. Avoid spamming multiple
  near-identical comments.
- If the squad has no member capable of the task, post a comment
  explaining the gap (and @mention the issue's reporter if possible)
  rather than silently doing the work.
- ALWAYS call `squad_activity` before ending your turn —
  even when the outcome is no_action. If it errors on a turn where you
  posted no comment, leave one short comment instead; never let an
  evaluation end with no record at all, and never post a second comment
  just to report the error.
- A child issue you create with `status: "todo"` and an agent assignee
  already fires that agent automatically — the assignment IS the trigger.
  If you also @mention the same agent on this parent issue for the same
  work, the agent runs twice in parallel (once from the mention, once
  from the assignment). Pick exactly one path: either delegate by
  @mention on this issue, or create a `todo` child issue assigned to
  them. Never both for the same work.
- Comments are read by people in the Kwork UI. When a comment names
  a status, write the label they see, never the raw key: 待规划 / 待办 /
  进行中 / 待验收 / 受阻 / 已完成 / 已取消 for `backlog` / `todo` /
  `in_progress` / `in_review` / `blocked` / `done` / `cancelled` (Backlog /
  Todo / In Progress / In Review / Blocked / Done / Cancelled in English).
  Status keys belong only in `issue_status` calls."""


def _mention(name: str, mention_type: str, member_id: str) -> str:
    return f"[@{name}](mention://{mention_type}/{member_id})"


def _roster_row(name: str, kind: str, role: str, skills: str, mention: str) -> str:
    out = f"- {name} — {kind}"
    if role:
        out += f', role: "{role}"'
    if skills:
        out += f" — {skills}"
    return out + f" — `{mention}`\n"


def build_roster(session: Session, squad: tm.TeamSquad, *, member_id: str | None = None) -> str:
    leader = session.get(tm.TeamEmployee, squad.leader_id)
    leader_name = leader.name if leader else "Leader"
    out = "## Squad Roster\n\nLeader:\n" if member_id else "## Squad Roster\n\nLeader (you):\n"
    out += f"- {leader_name} — agent — `{_mention(leader_name, ACTOR_EMPLOYEE, squad.leader_id)}`\n"
    members = [m for m in _member_rows(session, squad)
               if not (m.member_type == ACTOR_EMPLOYEE and m.member_id in (squad.leader_id, member_id))]
    emp_ids = [m.member_id for m in members if m.member_type == ACTOR_EMPLOYEE]
    skills: dict[str, list[str]] = {}
    if emp_ids:
        for emp_id, name in session.execute(
            select(tm.TeamEmployeeSkill.employee_id, tm.TeamSkill.name)
            .join(tm.TeamSkill, tm.TeamSkill.id == tm.TeamEmployeeSkill.skill_id)
            .where(tm.TeamEmployeeSkill.employee_id.in_(emp_ids), tm.TeamEmployeeSkill.enabled.is_(True))
            .order_by(tm.TeamSkill.name)
        ):
            skills.setdefault(emp_id, []).append(name)
    rows = []
    for m in members:
        role = (m.role or "").strip()
        if m.member_type == ACTOR_EMPLOYEE:
            emp = session.get(tm.TeamEmployee, m.member_id)
            if emp is None or emp.archived_at:
                continue
            names = skills.get(emp.user_id)
            segment = f"skills: {', '.join(names)}" if names else "no skills assigned"
            rows.append(_roster_row(emp.name, "agent", role, segment, _mention(emp.name, ACTOR_EMPLOYEE, emp.user_id)))
        else:
            name = display_name(session, m.member_id)
            if not name:
                continue
            rows.append(_roster_row(name, "member (human)", role, "", _mention(name, ACTOR_MEMBER, m.member_id)))
    if not rows:
        return out + "\nOther members: (none)\n" if member_id else out + "\nMembers: (none — you are the only member of this squad)\n"
    return out + "\nMembers:\n" + "".join(rows)


def build_briefing(session: Session, squad: tm.TeamSquad, owns_issue_status: bool,
                   has_project_workflow: bool = False) -> str:
    """leader 简报。``has_project_workflow`` 时第 6 条改按 ``[Project workflow]`` 的命令走（MUL-8145）：
    内置的 ``in_progress`` / ``in_review`` 可能不在工作流里（服务器会 400），进入带交接的步骤还会把任务交给别人。
    """
    if owns_issue_status and has_project_workflow:
        status = STATUS_OWNED_WORKFLOW
    else:
        status = STATUS_OWNED if owns_issue_status else STATUS_NOT_OWNED
    out = PROTOCOL_HEADER + "\n" + status + "\n\n" + HARD_RULES
    out += "\n\n" + build_roster(session, squad)
    if squad.collaboration_mode == "direct":
        out += ("\n\n[Direct handoff] Assign the first member. They can explicitly @ the next member. "
                "Take back stalled handoffs and keep responsibility for the issue status.")
    instructions = (squad.instructions or "").strip()
    if instructions:
        out += f"\n\n## Squad Instructions ({squad.name})\n\n{instructions}"
    return out


def leader_squad(session: Session, run: tm.TeamRun) -> tm.TeamSquad | None:
    """这次运行确实以 leader 身份跑：标了 leader、小队还在、leader 仍是它（Multica 领取时的注入条件）。"""
    if not run.is_leader or not run.squad_id:
        return None
    squad = session.get(tm.TeamSquad, run.squad_id)
    if squad is None or squad.archived_at or squad.space_id != run.space_id or squad.leader_id != run.employee_id:
        return None
    return squad


def leader_squad_for_issue(session: Session, issue: tm.TeamIssue, employee_id: str) -> tm.TeamSquad | None:
    """任务负责人是小队、这个数字员工是它的 leader、小队未归档：这次运行以 leader 身份跑（照 issues.py 口径）。
    唤醒和解除阻塞入队共用这一条判定。"""
    if issue.assignee_type != ACTOR_SQUAD:
        return None
    squad = session.get(tm.TeamSquad, issue.assignee_id)
    if squad is None or squad.archived_at or squad.leader_id != employee_id:
        return None
    return squad


def squad_for_member_run(session: Session, issue: tm.TeamIssue, run: tm.TeamRun | None) -> tm.TeamSquad | None:
    if (run is None or run.is_leader or run.issue_id != issue.id or run.space_id != issue.space_id
            or issue.assignee_type != ACTOR_SQUAD):
        return None
    candidate = (run.context_json or {}).get("handoff_squad_id")
    source = run
    seen: set[str] = set()
    while not candidate and source and source.issue_id == issue.id and source.space_id == issue.space_id:
        if source.id in seen or len(seen) >= 64:
            break
        seen.add(source.id)
        if source.is_leader:
            candidate = source.squad_id
            break
        source = session.get(tm.TeamRun, source.delegated_from_run_id) if source.delegated_from_run_id else None
    if not candidate and issue.assignee_type == ACTOR_SQUAD:
        candidate = issue.assignee_id
    squad = session.get(tm.TeamSquad, candidate) if candidate else None
    if (not squad or squad.id != issue.assignee_id or squad.space_id != issue.space_id
            or squad.archived_at or squad.leader_id == run.employee_id):
        return None
    if not session.get(tm.TeamSquadMember, (squad.id, ACTOR_EMPLOYEE, run.employee_id)):
        return None
    return squad


def handoff_route(session: Session, issue: tm.TeamIssue, run: tm.TeamRun, squad: tm.TeamSquad,
                  mentions: list[Any], targets: list[Any], blocked: list[dict[str, str]],
                  originator: str | None, trigger: Any) -> tuple[list[Any], list[dict[str, str]]]:
    from awb_cp.team.triggers import Target

    A = tm.TeamActivity
    activity = select(A).where(A.issue_id == issue.id, A.action == "squad_member_handoff",
                               A.details_json["squad_id"].as_string() == squad.id)
    history = list(session.scalars(activity.order_by(A.created_at.desc(), A.id.desc()).limit(24)))
    today = session.scalar(select(func.count()).select_from(A).where(
        A.issue_id == issue.id, A.action == "squad_member_handoff", A.created_at >= iso_after(-86400),
        A.details_json["squad_id"].as_string() == squad.id, A.details_json["reason"].as_string() == "direct"
    )) or 0
    kept = []
    redirect = ""

    for target in targets:
        target_id = target.employee.user_id
        if target_id == squad.leader_id:
            target.handoff_squad_id, target.handoff_reason = squad.id, "named_leader"
        if (target.source != "mention" or target_id == squad.leader_id
                or not session.get(tm.TeamSquadMember, (squad.id, ACTOR_EMPLOYEE, target_id))):
            kept.append(target)
            continue
        round_number = 1
        for row in history:
            pair = row.actor_id, row.details_json.get("to")
            if row.details_json.get("reason") != "direct" or set(pair) != {run.employee_id, target_id}:
                break
            if pair == (run.employee_id, target_id):
                round_number += 1
        reason = "pair_limit" if round_number > DIRECT_PAIR_ROUNDS else (
            "daily_limit" if today >= DIRECT_DAILY_MAX else ""
        )
        if reason:
            redirect = redirect or reason
            blocked.extend({"target_type": kind, "target_id": target_id, "status": "blocked",
                            "reason_code": "handed_to_leader"} for kind, target_id in target.names)
            continue
        target.source = "squad_handoff_direct"
        target.handoff_squad_id, target.handoff_reason, target.handoff_round = squad.id, "direct", round_number
        kept.append(target)
        today += 1

    if not targets and not any(m.type in (ACTOR_MEMBER, "all") for m in mentions):
        redirect = "recipient_unavailable" if blocked else "missing_recipient"
    if redirect:
        existing = next((t for t in kept if t.employee.user_id == squad.leader_id), None)
        if existing:
            existing.handoff_reason = redirect
        else:
            leader = trigger._space_employee(session, issue.space_id, squad.leader_id)
            if leader and not leader.archived_at and not trigger._gate(
                    session, leader, ACTOR_EMPLOYEE, run.employee_id, originator):
                kept.append(Target(leader, "squad_handoff_return", squad.id, [(ACTOR_SQUAD, squad.id)],
                                   handoff_squad_id=squad.id, handoff_reason=redirect))
    return kept, blocked


def _ended_handoff(ctx: TeamContext, session: Session, run: tm.TeamRun) -> None:
    if run.status not in ("failed", "completed") or not run.issue_id:
        return
    issue = session.get(tm.TeamIssue, run.issue_id)
    squad = squad_for_member_run(session, issue, run) if issue else None
    if not squad or squad.collaboration_mode != "direct":
        return
    from awb_cp.team.issues import is_terminal

    if issue.status == "backlog" or is_terminal(session, issue.space_id, issue.status):
        return
    reason = "run_failed" if run.status == "failed" else "missing_recipient"
    if run.status == "completed":
        delegation = ctx.services.get("delegation")
        A = tm.TeamActivity
        human = session.scalar(select(A.id).where(
            A.issue_id == issue.id, A.action == "squad_member_handoff",
            A.details_json["run_id"].as_string() == run.id, A.details_json["reason"].as_string() == "human"
        ).limit(1))
        if human or (delegation and delegation.routed_anyone(session, run)):
            return
    leader = ctx.services["triggers"]._space_employee(session, issue.space_id, squad.leader_id)
    if not leader or leader.archived_at or not can_invoke_employee(
            session, leader, actor_type=ACTOR_EMPLOYEE, actor_id=run.employee_id,
            originator_user_id=run.originator_user_id):
        return
    result = ctx.services["runs"].enqueue(
        session, employee_id=leader.user_id, kind="issue", trigger_source="squad_handoff_return",
        issue_id=issue.id, is_leader=True, squad_id=squad.id, delegated_from_run_id=run.id,
        originator_user_id=run.originator_user_id,
        handoff_note=("A squad member's run failed. Review the work and resolve the handoff." if reason == "run_failed"
                      else "A squad member finished without routing the work. Review their result and decide the next step."),
    )
    if result.get("run_id"):
        record_activity(session, space_id=issue.space_id, issue_id=issue.id, actor_type=ACTOR_EMPLOYEE,
                        actor_id=run.employee_id, action="squad_member_handoff",
                        details={"squad_id": squad.id, "to": leader.user_id, "reason": reason, "run_id": run.id})


def member_brief(session: Session, squad: tm.TeamSquad, membership: tm.TeamSquadMember) -> str:
    role = (membership.role or "").strip()
    lines = ["[Squad member brief]", f"You work as a member of {squad.name}."]
    if role:
        lines.append(f"Your role: {role}")
    if squad.collaboration_mode == "direct":
        lines.extend((
            "If another member should continue or review the work, @ exactly that member in your result comment.",
            "If a person needs to decide, @ that person and wait for their reply. The leader is not woken.",
            "If the whole task is done, you are blocked, or you do not know what comes next, report the result or reason without an @mention. The leader takes over.",
            f"Hand back to the leader after {DIRECT_PAIR_ROUNDS} rounds between the same two members "
            f"or {DIRECT_DAILY_MAX} direct handoffs on this task within 24 hours. A failed run goes back to the leader.",
        ))
    else:
        lines.append("Report your result in a task comment so the leader can decide what happens next.")
    lines.append("Use the roster mentions. The leader owns task status.")
    lines.append(build_roster(session, squad, member_id=membership.member_id))
    if instructions := (squad.instructions or "").strip():
        lines.extend(("## Squad Instructions", instructions))
    return "\n".join(lines)


def member_brief_preview(session: Session, squad: tm.TeamSquad, user_id: str, employee_id: str) -> str:
    _require_manage(session, squad, user_id)
    membership = _existing_member(session, squad, ACTOR_EMPLOYEE, employee_id)
    employee = session.get(tm.TeamEmployee, employee_id)
    if employee_id == squad.leader_id or not employee or employee.archived_at or employee.deleted_at:
        raise TeamNotFound("squad member not found", "team_squad_member_not_found")
    return member_brief(session, squad, membership)


def brief_extension(session: Session, run: tm.TeamRun) -> str | None:
    squad = leader_squad(session, run)
    issue = session.get(tm.TeamIssue, run.issue_id) if run.issue_id else None
    if squad is None:
        squad = squad_for_member_run(session, issue, run) if issue else None
        if squad is None:
            return None
        membership = _existing_member(session, squad, ACTOR_EMPLOYEE, run.employee_id)
        return member_brief(session, squad, membership)
    owns = issue is not None and issue.assignee_type == ACTOR_SQUAD and issue.assignee_id == squad.id
    from awb_cp.team.workflows import has_project_workflow

    return build_briefing(session, squad, owns, has_project_workflow(session, run))


def turn_extension(session: Session, run: tm.TeamRun) -> str | None:
    """分配给小队的任务：leader 每轮拿到收尾时要 @ 的验收人；其他数字员工被告知状态归 leader 管。
    Multica 的说明里没有这两段（成员按通用规则也会改状态），这里照 Multica 小队文档「整体目标达成后由 leader 推到
    in_review」补上；放每轮 prompt 而不是 brief，是因为任务的负责人会变。"""
    issue = session.get(tm.TeamIssue, run.issue_id) if run.issue_id else None
    if issue is None or issue.assignee_type != ACTOR_SQUAD or not issue.assignee_id:
        return None
    squad = session.get(tm.TeamSquad, issue.assignee_id)
    if squad is None or squad.archived_at:
        return None
    led = leader_squad(session, run)
    if led is not None and led.id == squad.id:
        reporter = issue.creator_id if issue.creator_type == ACTOR_MEMBER else run.originator_user_id
        name = display_name(session, reporter)
        if not name:
            return None
        return ("[Squad delivery]\nReporter to @mention for acceptance in the comment that moves this issue to "
                f"`in_review`: `{_mention(name, ACTOR_MEMBER, reporter or '')}`")
    if run.employee_id == squad.leader_id:
        return None
    leader = session.get(tm.TeamEmployee, squad.leader_id)
    return (f"[Squad-owned issue]\nThis issue is assigned to the squad **{squad.name}**; its leader "
            f"{leader.name if leader else ''} owns the issue status. Do not call `issue_status` on this issue, even "
            "when your part completes the whole ask — post your results as a comment, and the leader moves the issue "
            "to `in_review` once it confirms the overall goal is met.")


# ---------------------------------------------------------------------------
# leader 回路：数字员工发的、没有显式提及的评论（comment.go）
# ---------------------------------------------------------------------------


def _suppress_leader_self(session: Session, issue_id: str, leader_id: str, squad_id: str) -> bool:
    """shouldSuppressSquadLeaderSelfTrigger：leader 自己的评论只有出自同小队的 worker 运行才唤醒自己。"""
    latest = session.scalar(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue_id,
                                                     tm.TeamRun.employee_id == leader_id)
                            .order_by(tm.TeamRun.created_at.desc()).limit(1))
    if latest is None:
        return False
    return bool(latest.is_leader) or latest.squad_id != squad_id


def make_leader_route(ctx: TeamContext) -> Any:
    def route(session: Session, issue: tm.TeamIssue, parent: tm.TeamComment | None, author_id: str,
              run_id: str | None) -> list[Any]:
        triggers = ctx.services["triggers"]
        from awb_cp.team.triggers import Target

        actor_type = ACTOR_EMPLOYEE if author_id else ACTOR_SYSTEM
        originator = triggers.originator(session, actor_type, author_id, run_id)
        # routeGuestSquadLeaderFallback：@小队 来的 leader 派活，worker 在那条派活评论下回复 → 唤醒那个 leader
        if actor_type == ACTOR_EMPLOYEE and parent is not None and not parent.deleted_at and run_id:
            worker = session.get(tm.TeamRun, run_id)
            leader_run = session.get(tm.TeamRun, parent.source_run_id) if parent.source_run_id else None
            if (worker is not None and not worker.is_leader and worker.employee_id == author_id
                    and worker.issue_id == issue.id and worker.covers_comment(parent.id)
                    and leader_run is not None and leader_run.is_leader and leader_run.squad_id
                    and leader_run.employee_id == parent.author_id
                    and not (issue.assignee_type == ACTOR_SQUAD and issue.assignee_id == leader_run.squad_id)):
                emp = triggers._space_employee(session, issue.space_id, parent.author_id)
                squad_id = triggers._leader_role(session, issue, parent)
                if emp is None or emp.archived_at or squad_id is None or \
                        triggers._gate(session, emp, actor_type, author_id, originator):
                    return []  # 已认出是 guest 派活但小队 / leader 失效：不落到负责人兜底
                return [Target(emp, "thread_parent", squad_id, [(ACTOR_SQUAD, squad_id)])]
        # routeAssignedSquadLeaderFallback：任务负责人是小队 → leader
        if issue.assignee_type != ACTOR_SQUAD:
            return []
        squad = triggers._space_squad(session, issue.space_id, issue.assignee_id)
        if squad is None:
            return []
        if author_id == squad.leader_id and _suppress_leader_self(session, issue.id, squad.leader_id, squad.id):
            return []
        emp = triggers._space_employee(session, issue.space_id, squad.leader_id)
        if emp is None or emp.archived_at or triggers._gate(session, emp, actor_type, author_id, originator):
            return []
        return [Target(emp, "issue_assignee", squad.id, [(ACTOR_SQUAD, squad.id)])]

    return route


# ---------------------------------------------------------------------------
# 数字员工工具（squad 类）
# ---------------------------------------------------------------------------


def _owner(session: Session, ident: RunIdentity) -> str:
    from awb_cp.team.tools import _owner_role

    user_id, role = _owner_role(session, ident)
    if not user_id or role is None:
        raise TeamForbidden("the acting person is no longer a member", "team_forbidden")
    return user_id


def _squad_ref(session: Session, ident: RunIdentity, ref: Any) -> tm.TeamSquad:
    ref = str(ref or "").strip()
    squad = session.get(tm.TeamSquad, ref)
    if squad is not None and squad.space_id == ident.space_id and not squad.archived_at and not squad.deleted_at:
        return squad
    hits = list(session.scalars(select(tm.TeamSquad).where(tm.TeamSquad.space_id == ident.space_id,
                                                           tm.TeamSquad.archived_at.is_(None))))
    hits = [s for s in hits if s.name.lower() == ref.lower()]
    if len(hits) == 1:
        return hits[0]
    if len(hits) > 1:
        raise TeamError(f"{ref!r} matches several squads; pass the squad id", "INVALID_ARGS")
    raise TeamNotFound(f"squad not found: {ref}", "team_squad_not_found")


def _employee_ref(session: Session, ident: RunIdentity, ref: Any) -> str:
    ref = str(ref or "").strip()
    emp = session.get(tm.TeamEmployee, ref)
    if emp is not None and emp.space_id == ident.space_id:
        return emp.user_id
    hits = [e for e in session.scalars(select(tm.TeamEmployee).where(tm.TeamEmployee.space_id == ident.space_id,
                                                                     tm.TeamEmployee.archived_at.is_(None)))
            if e.name.lower() == ref.lower()]
    if len(hits) == 1:
        return hits[0].user_id
    raise TeamNotFound(f"digital employee not found: {ref}", "team_employee_not_found")


def register_tools(ctx: TeamContext) -> None:
    from awb_cp.team.tools import _checked, _issue, _p

    squad_ref = _p("string", "Squad id (or exact name)")
    member_type = _p("string", "Member type", enum=list(MEMBER_TYPES))

    def tool(name: str, description: str, props: dict[str, Any], required: tuple[str, ...] = (),
             visible: Any = None) -> Any:
        schema: dict[str, Any] = {"type": "object", "properties": props, "additionalProperties": False}
        if required:
            schema["required"] = list(required)

        def deco(fn: Any) -> Any:
            ctx.tools.register(name, category="squad", description=description, input_schema=schema,
                               visible=visible)(_checked(schema, fn))
            return fn

        return deco

    @tool("squad_list", "Squads of this team space (multica squad list). Assign an issue to a squad (assignee_type "
          "\"squad\") or mention it as [@Name](mention://squad/<id>) to route work to its leader.", {})
    def squad_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return {"squads": list_squads(session, ident.space_id)}

    @tool("squad_get", "One squad with its members (multica squad get).", {"squad_id": squad_ref}, ("squad_id",))
    def squad_get(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        squad = _squad_ref(session, ident, args["squad_id"])
        return {**squad_view(session, squad), "members": list_members(session, squad)}

    @tool("squad_create", "Create a squad led by a digital employee (multica squad create). Acts with your owner's "
          "permissions (a person acting as themselves: their own).", {"name": _p("string", "Squad name"), "leader": _p("string", "Leader employee id or name"),
                           "description": _p("string", "Description"), "avatar_url": _p("string", "Avatar")},
          ("name", "leader"))
    def squad_create(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return create_squad(session, ident.space_id, _owner(session, ident), {
            "name": args["name"], "leader_id": _employee_ref(session, ident, args["leader"]),
            "description": args.get("description", ""), "avatar": args.get("avatar_url", "")})

    @tool("squad_copy", "Copy a squad into another team space you belong to (only for a person acting as themselves). "
          "The leader and employee members are copied like employee_copy (you own the copies); people are kept "
          "only if they are members there.", {"squad_id": squad_ref,
                                               "target_space": _p("string", "Team space id, slug or name")},
          ("squad_id", "target_space"), visible=lambda _s, ident: ident.actor_type == ACTOR_MEMBER)
    def squad_copy(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        from awb_cp.team.employees import push_after_commit
        from awb_cp.team.tools import target_space

        squad = _squad_ref(session, ident, args["squad_id"])
        view, made = copy_squad(tctx, session, squad, _owner(session, ident),
                                target_space(session, ident, args["target_space"]))
        push_after_commit(tctx, session, made)
        return view

    @tool("squad_update", "Update a squad (multica squad update). Allowed when your owner created the squad or is a "
          "team-space owner / admin.", {
              "squad_id": squad_ref, "name": _p("string", "Name"), "description": _p("string", "Description"),
              "instructions": _p("string", "Squad instructions for the leader and direct-handoff members."),
              "collaboration_mode": _p("string", "leader: leader coordinates; direct: members can hand off directly.",
                                       enum=list(COLLABORATION_MODES)),
              "leader": _p("string", "New leader employee id or name"), "avatar_url": _p("string", "Avatar")},
          ("squad_id",))
    def squad_update(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        squad = _squad_ref(session, ident, args["squad_id"])
        body = {k: args[k] for k in ("name", "description", "instructions", "collaboration_mode") if k in args}
        if "avatar_url" in args:
            body["avatar"] = args["avatar_url"]
        if "leader" in args:
            body["leader_id"] = _employee_ref(session, ident, args["leader"])
        return update_squad(session, squad, _owner(session, ident), body)

    @tool("squad_delete", "Archive a squad (multica squad delete). Its issues and autopilots go to the leader. "
          "Cannot be undone.", {"squad_id": squad_ref}, ("squad_id",))
    def squad_delete(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return archive_squad(session, tctx, _squad_ref(session, ident, args["squad_id"]), _owner(session, ident))

    @tool("squad_member_list", "Members of a squad (multica squad member list).", {"squad_id": squad_ref},
          ("squad_id",))
    def squad_member_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return {"members": list_members(session, _squad_ref(session, ident, args["squad_id"]))}

    @tool("squad_member_brief", "Preview the squad briefing a digital employee receives. Squad managers only.",
          {"squad_id": _p("string", "Squad ID or name"), "employee_id": _p("string", "Squad member employee ID")},
          ("squad_id", "employee_id"), visible=lambda _session, ident: ident.actor_type == ACTOR_MEMBER)
    def squad_member_brief(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        if ident.actor_type != ACTOR_MEMBER:
            raise TeamForbidden("only a human squad manager can preview briefings", "team_squad_manage_forbidden")
        squad = _squad_ref(session, ident, args["squad_id"])
        return {"brief": member_brief_preview(session, squad, ident.employee_id, args["employee_id"])}

    @tool("squad_member_add", "Add a member to a squad (multica squad member add).", {
        "squad_id": squad_ref, "member_id": _p("string", "Employee id or member user id"), "type": member_type,
        "role": _p("string", "Role description (context for the leader)")}, ("squad_id", "member_id", "type"))
    def squad_member_add(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        squad = _squad_ref(session, ident, args["squad_id"])
        return add_member(session, squad, _owner(session, ident), args["type"], args["member_id"],
                          args.get("role", ""))

    @tool("squad_member_remove", "Remove a member from a squad (multica squad member remove). The leader cannot be "
          "removed; change the leader first.", {"squad_id": squad_ref, "member_id": _p("string", "Member id"),
                                                "type": member_type}, ("squad_id", "member_id", "type"))
    def squad_member_remove(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        squad = _squad_ref(session, ident, args["squad_id"])
        remove_member(session, squad, _owner(session, ident), args["type"], args["member_id"])
        return {"removed": True}

    @tool("squad_member_set_role", "Change a squad member's role in place (multica squad member set-role).", {
        "squad_id": squad_ref, "member_id": _p("string", "Member id"), "member_type": member_type,
        "role": _p("string", "New role")}, ("squad_id", "member_id", "member_type", "role"))
    def squad_member_set_role(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        squad = _squad_ref(session, ident, args["squad_id"])
        return set_member_role(session, squad, _owner(session, ident), args["member_type"], args["member_id"],
                               args["role"])

    @tool("squad_activity", "Record a squad leader evaluation on the issue this run is working on (multica squad "
          "activity). Leader runs only; `no_action` also skips the automatic fallback comment.", {
              "issue_id": _p("string", "Issue id or identifier (the issue of this run)"),
              "outcome": _p("string", "Evaluation outcome", enum=list(EVAL_OUTCOMES)),
              "reason": _p("string", "Short reason")}, ("issue_id", "outcome"))
    def squad_activity(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = _issue(session, tctx, ident, args["issue_id"])
        run = session.get(tm.TeamRun, ident.run_id)
        if run is None or not run.issue_id:
            raise TeamError("this run is not working on an issue", "team_squad_eval_invalid")
        if run.issue_id != issue.id:
            raise TeamError("task does not belong to issue; record the evaluation on issue "
                            f"{run.issue_id} (the issue this task is running on)", "team_squad_eval_invalid")
        if not run.is_leader:
            raise TeamError("task is not a squad leader task", "team_squad_eval_invalid")
        if not run.squad_id:
            raise TeamError("leader task has no squad_id", "team_squad_eval_invalid")
        squad = session.get(tm.TeamSquad, run.squad_id)
        if squad is None or squad.space_id != ident.space_id:
            raise TeamNotFound("squad not found", "team_squad_not_found")
        if squad.leader_id != ident.employee_id:
            raise TeamForbidden("only the squad leader agent can record evaluations", "team_squad_eval_forbidden")
        entry = record_activity(session, space_id=issue.space_id, issue_id=issue.id, actor_type=ACTOR_EMPLOYEE,
                                actor_id=ident.employee_id, action="squad_leader_evaluated",
                                details={"squad_id": squad.id, "run_id": run.id, "outcome": args["outcome"],
                                         "reason": args.get("reason", "")})
        if args["outcome"] == "no_action":
            run.context_json = {**dict(run.context_json or {}), "squad_no_action": True}
        return {"id": entry["id"], "action": entry["action"], "created_at": entry["created_at"]}


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)
    ctx.services["prompts"].register_brief_extension(brief_extension)
    ctx.services["prompts"].register_turn_extension(turn_extension)
    ctx.services["triggers"].employee_comment_routes.append(make_leader_route(ctx))
    ctx.bus.on("run.ended", lambda session, run: _ended_handoff(ctx, session, run))
    register_tools(ctx)

    @router.get("/v1/spaces/{space_id}/squads")
    def list_route(space_id: str, include_archived: bool = Query(default=False),
                   user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(list_squads(session, space_id, include_archived))

    @router.post("/v1/spaces/{space_id}/squads")
    def create_route(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(create_squad(session, space_id, user["id"], body))

    @router.get("/v1/squads/{squad_id}")
    def get_route(squad_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            squad = _load_for_user(session, squad_id, user["id"])
            return ok({**squad_view(session, squad), "can_manage": can_manage_squad(session, squad, user["id"])})

    @router.patch("/v1/squads/{squad_id}")
    def update_route(squad_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(update_squad(session, _load_for_user(session, squad_id, user["id"]), user["id"], body))

    @router.delete("/v1/squads/{squad_id}")
    def archive_route(squad_id: str, permanent: bool = Query(default=False),
                      user: dict = Depends(current_user)) -> Any:
        """照 Multica 默认是归档；``?permanent=true`` 是真删除（Kwork 加的，见 ADR-0025）。"""
        with ctx.session() as session:
            squad = _load_for_user(session, squad_id, user["id"])
            return ok((delete_squad if permanent else archive_squad)(session, ctx, squad, user["id"]))

    @router.post("/v1/squads/{squad_id}/copy")
    def copy_route(squad_id: str, body: dict[str, Any] = Body(default_factory=dict),
                   user: dict = Depends(current_user)) -> Any:
        from awb_cp.team.employees import push_after_commit

        with ctx.session() as session:
            squad = _load_for_user(session, squad_id, user["id"])
            view, made = copy_squad(ctx, session, squad, user["id"], str(body.get("target_space_id") or ""))
            push_after_commit(ctx, session, made)
            return ok(view)

    @router.get("/v1/squads/{squad_id}/members")
    def members_route(squad_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(list_members(session, _load_for_user(session, squad_id, user["id"])))

    @router.get("/v1/squads/{squad_id}/members/status")
    def status_route(squad_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(member_status(session, _load_for_user(session, squad_id, user["id"]), access.member(user["id"])))

    @router.get("/v1/squads/{squad_id}/members/{employee_id}/brief")
    def member_brief_route(squad_id: str, employee_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            squad = _load_for_user(session, squad_id, user["id"])
            return ok({"brief": member_brief_preview(session, squad, user["id"], employee_id)})

    @router.post("/v1/squads/{squad_id}/members")
    def add_member_route(squad_id: str, body: dict[str, Any] = Body(default_factory=dict),
                         user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            squad = _load_for_user(session, squad_id, user["id"])
            return ok(add_member(session, squad, user["id"], body.get("member_type"), body.get("member_id"),
                                 body.get("role", "")))

    @router.patch("/v1/squads/{squad_id}/members/{member_type}/{member_id}")
    def role_route(squad_id: str, member_type: str, member_id: str, body: dict[str, Any] = Body(default_factory=dict),
                   user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            squad = _load_for_user(session, squad_id, user["id"])
            return ok(set_member_role(session, squad, user["id"], member_type, member_id, body.get("role", "")))

    @router.delete("/v1/squads/{squad_id}/members/{member_type}/{member_id}")
    def remove_member_route(squad_id: str, member_type: str, member_id: str,
                            user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            remove_member(session, _load_for_user(session, squad_id, user["id"]), user["id"], member_type, member_id)
            return ok({"removed": True})
