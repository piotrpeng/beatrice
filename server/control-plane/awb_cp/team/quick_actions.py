"""第 16 项：快捷操作（照 Multica ``handler/quick_action.go``）。

保存好的「请谁来做、做什么」，在任务上一键发出。运行不是新的派活路径：渲染出一条普通评论
（带可选的目标提及、标上 ``quick_action_id``），交给评论的正常触发流程（合并、小队路由、Access 都沿用）。

- ``GET    /team/v1/spaces/{id}/quick-actions?include_archived=``  列表（别人的私有操作不返回），按 use_count 降序
- ``POST   /team/v1/spaces/{id}/quick-actions``  ``{name, description?, target_type: ''|employee|squad, target_id?,
  prompt, visibility: private|public}``
- ``PATCH  /team/v1/quick-actions/{id}``         上面字段的子集 + ``status: active|archived``
- ``DELETE /team/v1/quick-actions/{id}``         团队操作要 owner/admin；私有的只有创建者
- ``POST   /team/v1/issues/{id}/quick-actions/{qa_id}/run``     发评论 → 评论视图 + ``trigger_outcomes``
- ``POST   /team/v1/issues/{id}/quick-actions/{qa_id}/render``  ``{content}``（评论框 ``/`` 菜单）

权限只在 run / render 判一次（Multica：列表不按调用权限过滤，点了再说明为什么不行）。``public`` 要
owner/admin，且目标必须人人可调用（数字员工 access=space；小队看 leader）。私有操作对别人一律 404。
实时事件 ``quick_action:created|updated|deleted``：团队操作发给全空间，私有操作只发给创建者。
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter, Body, Depends
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ROLE_ADMIN,
    ROLE_OWNER,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    can_invoke_employee,
    iso,
    new_id,
    ok,
    publish,
    require_member,
    user_dependency,
)

MAX_ACTIVE = 30
MAX_NAME = 32
MAX_DESCRIPTION = 200
MAX_PROMPT = 4000
TARGET_TYPES = ("", ACTOR_EMPLOYEE, ACTOR_SQUAD)
VISIBILITIES = ("private", "public")

_TEMPLATE_RE = re.compile(r"\{\{[^}]*\}\}")
#: 提示词原样拼进评论，里面的提及每次点击都会生效：多触发一个目标、或每次都打扰某个人。任务链接可以
_SIDE_EFFECT_MENTION_RE = re.compile(r"mention://(employee|agent|squad|member|all)/")


# ---------------------------------------------------------------------------
# 校验
# ---------------------------------------------------------------------------


def _bad(message: str) -> TeamError:
    return TeamError(message, "team_quick_action_invalid")


def _name(raw: Any) -> str:
    name = str(raw or "").strip()
    if not name:
        raise _bad("name is required")
    if len(name) > MAX_NAME:
        raise _bad(f"name must be at most {MAX_NAME} characters")
    return name


def _description(raw: Any) -> str:
    value = str(raw or "").strip()
    if len(value) > MAX_DESCRIPTION:
        raise _bad(f"description must be at most {MAX_DESCRIPTION} characters")
    return value


def validate_prompt(raw: Any) -> str:
    prompt = str(raw or "").strip()
    if not prompt:
        raise _bad("prompt is required")
    if len(prompt) > MAX_PROMPT:
        raise _bad(f"prompt must be at most {MAX_PROMPT} characters")
    token = _TEMPLATE_RE.search(prompt)
    if token:
        raise _bad(f"template variables are not supported yet; remove {token.group(0)} — "
                   "the employee already reads this issue")
    if _SIDE_EFFECT_MENTION_RE.search(prompt):
        raise _bad("the prompt cannot @mention an employee, squad, or person; a quick action reaches exactly "
                   "the one target it is bound to (an issue link is fine)")
    return prompt


def _visibility(raw: Any) -> str:
    value = str(raw or "").strip() or "public"
    if value not in VISIBILITIES:
        raise _bad('visibility must be "public" or "private"')
    return value


def _target(target_type: Any, target_id: Any) -> tuple[str, str | None]:
    ttype, tid = str(target_type or "").strip(), str(target_id or "").strip()
    if ttype not in TARGET_TYPES:
        raise _bad('target_type must be "", "employee" or "squad"')
    if not ttype:
        return "", None
    if not tid:
        raise _bad("target_id is required")
    return ttype, tid


# ---------------------------------------------------------------------------
# 目标解析
# ---------------------------------------------------------------------------


@dataclass
class Target:
    found: bool
    #: 实际干活的数字员工（小队是 leader）
    employee: tm.TeamEmployee | None = None
    #: 展示名（小队绑定显示小队名，提及也写小队）
    name: str = ""
    mention_type: str = ""
    mention_id: str = ""


def resolve_target(session: Session, space_id: str, target_type: str, target_id: str | None) -> Target:
    """目标不存在 / 已归档 / 不在本空间时 ``found=False``；无目标时 ``found=True``。"""
    if not target_type:
        return Target(True)

    def live_employee(emp_id: str | None) -> tm.TeamEmployee | None:
        emp = session.get(tm.TeamEmployee, emp_id) if emp_id else None
        return emp if emp is not None and emp.space_id == space_id and not emp.archived_at else None

    if target_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, target_id) if target_id else None
        if squad is None or squad.space_id != space_id or squad.archived_at:
            return Target(False)
        leader = live_employee(squad.leader_id)
        if leader is None:
            return Target(False)
        return Target(True, leader, squad.name, ACTOR_SQUAD, squad.id)
    emp = live_employee(target_id)
    if emp is None:
        return Target(False)
    return Target(True, emp, emp.name, ACTOR_EMPLOYEE, emp.user_id)


def _public(emp: tm.TeamEmployee | None) -> bool:
    """人人可调用：Access 是整个团队空间（只列了部分成员的不算）。"""
    return emp is not None and emp.access == "space"


def build_body(qa: tm.TeamQuickAction, target: Target) -> str:
    if not qa.target_type:
        return qa.prompt
    return f"[@{target.name}](mention://{target.mention_type}/{target.mention_id})\n\n{qa.prompt}"


# ---------------------------------------------------------------------------
# 视图与读取
# ---------------------------------------------------------------------------


def quick_action_view(session: Session, qa: tm.TeamQuickAction) -> dict[str, Any]:
    target = resolve_target(session, qa.space_id, qa.target_type, qa.target_id)
    return {
        "id": qa.id,
        "space_id": qa.space_id,
        "name": qa.name,
        "description": qa.description,
        "target_type": qa.target_type,
        "target_id": qa.target_id or "",
        "prompt": qa.prompt,
        "visibility": qa.visibility,
        "status": qa.status,
        "use_count": int(qa.use_count or 0),
        "last_used_at": qa.last_used_at,
        "created_by": qa.created_by,
        "created_at": qa.created_at,
        "updated_at": qa.updated_at,
        "target_name": target.name,
        "target_public": not qa.target_type or (target.found and _public(target.employee)),
        "target_missing": not target.found,
    }


def list_quick_actions(session: Session, space_id: str, viewer_id: str, *,
                       include_archived: bool = False) -> list[tm.TeamQuickAction]:
    q = select(tm.TeamQuickAction).where(
        tm.TeamQuickAction.space_id == space_id,
        (tm.TeamQuickAction.visibility == "public") | (tm.TeamQuickAction.created_by == viewer_id))
    if not include_archived:
        q = q.where(tm.TeamQuickAction.status == "active")
    return list(session.scalars(q.order_by(tm.TeamQuickAction.use_count.desc(), tm.TeamQuickAction.name)))


def load_reachable(session: Session, qa_id: str, user_id: str, space_id: str | None = None) -> tm.TeamQuickAction:
    """私有操作只属于创建者：别人知道 id 也当不存在（404，而不是 403）。"""
    qa = session.get(tm.TeamQuickAction, qa_id) if qa_id else None
    if (qa is None or (space_id is not None and qa.space_id != space_id)
            or (qa.visibility == "private" and qa.created_by != user_id)):
        raise TeamNotFound("quick action not found", "team_quick_action_not_found")
    require_member(session, qa.space_id, user_id)
    return qa


def _count_active(session: Session, space_id: str) -> int:
    return int(session.scalar(select(func.count()).select_from(tm.TeamQuickAction).where(
        tm.TeamQuickAction.space_id == space_id, tm.TeamQuickAction.status == "active")) or 0)


def _require_public_role(role: str) -> None:
    if role not in (ROLE_OWNER, ROLE_ADMIN):
        raise TeamForbidden("only owners and admins can manage team quick actions; choose private instead",
                            "team_admin_required")


def _validate_binding(session: Session, space_id: str, target_type: str, target_id: str | None,
                      visibility: str) -> None:
    if not target_type:
        return
    target = resolve_target(session, space_id, target_type, target_id)
    if not target.found:
        raise _bad("target not found in this team space")
    if visibility == "public" and not _public(target.employee):
        raise _bad("a team quick action must use an employee every member can invoke; open the employee to the "
                   "whole team space or make this action private")


def _emit(session: Session, event: str, qa: tm.TeamQuickAction, actor_id: str,
          prev_visibility: str | None = None) -> None:
    """团队操作发全空间；私有操作只发给创建者。团队→私有时再给全空间发一条 deleted，让别人的列表撤掉它。"""
    payload = {"quick_action": quick_action_view(session, qa)} if event != "quick_action:deleted" \
        else {"quick_action_id": qa.id}
    if qa.visibility == "public":
        publish(session, event, payload, space_id=qa.space_id, actor_type=ACTOR_MEMBER, actor_id=actor_id)
        return
    publish(session, event, payload, space_id=qa.space_id, user_id=qa.created_by, actor_type=ACTOR_MEMBER,
            actor_id=actor_id)
    if prev_visibility == "public":
        publish(session, "quick_action:deleted", {"quick_action_id": qa.id}, space_id=qa.space_id,
                actor_type=ACTOR_MEMBER, actor_id=actor_id)


# ---------------------------------------------------------------------------
# 运行
# ---------------------------------------------------------------------------


def _resolve_runnable(session: Session, issue: tm.TeamIssue, qa: tm.TeamQuickAction, user_id: str) -> Target:
    target = resolve_target(session, issue.space_id, qa.target_type, qa.target_id)
    if not target.found:
        raise TeamConflict("the quick action's employee or squad is no longer available", "target_unavailable")
    # 唯一一道权限闸：能看任务不代表能调用别人的私有数字员工
    if qa.target_type and not can_invoke_employee(session, target.employee, actor_type=ACTOR_MEMBER,
                                                  actor_id=user_id):
        raise TeamForbidden("you are not allowed to invoke this quick action's employee", "invocation_not_allowed")
    return target


def run_quick_action(session: Session, ctx: TeamContext, issue: tm.TeamIssue, qa: tm.TeamQuickAction,
                     user_id: str) -> dict[str, Any]:
    if qa.status != "active":
        raise TeamError("quick action is archived", "team_quick_action_archived")
    target = _resolve_runnable(session, issue, qa, user_id)
    outcomes: list[Any] = []
    comments = ctx.services["comments"]
    comment = comments.create_comment(session, ctx, issue_id=issue.id, actor_type=ACTOR_MEMBER, actor_id=user_id,
                                      content=build_body(qa, target), quick_action_id=qa.id, outcomes=outcomes)
    qa.use_count = int(qa.use_count or 0) + 1
    qa.last_used_at = iso()
    _emit(session, "quick_action:updated", qa, user_id)
    return {**comments.comment_view(session, comment), "trigger_outcomes": outcomes}


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def create_quick_action(session: Session, space_id: str, user_id: str, body: dict[str, Any]) -> tm.TeamQuickAction:
    role = require_member(session, space_id, user_id)
    visibility = _visibility(body.get("visibility"))
    if visibility == "public":
        _require_public_role(role)
    name = _name(body.get("name"))
    target_type, target_id = _target(body.get("target_type"), body.get("target_id"))
    prompt = validate_prompt(body.get("prompt"))
    description = _description(body.get("description"))
    _validate_binding(session, space_id, target_type, target_id, visibility)
    if _count_active(session, space_id) >= MAX_ACTIVE:
        raise TeamError(f"a team space can have at most {MAX_ACTIVE} active quick actions; archive one first",
                        "team_quick_action_limit")
    now = iso()
    qa = tm.TeamQuickAction(id=new_id("tqa"), space_id=space_id, name=name, description=description,
                            target_type=target_type, target_id=target_id, prompt=prompt,
                            visibility=visibility, status="active", use_count=0, created_by=user_id,
                            created_at=now, updated_at=now)
    session.add(qa)
    session.flush()
    _emit(session, "quick_action:created", qa, user_id)
    return qa


def update_quick_action(session: Session, qa: tm.TeamQuickAction, user_id: str,
                        body: dict[str, Any]) -> tm.TeamQuickAction:
    role = require_member(session, qa.space_id, user_id)
    prev_visibility = qa.visibility
    visibility = _visibility(body["visibility"]) if "visibility" in body else qa.visibility
    # 改一条团队操作也要 owner/admin，否则成员能改掉全员侧栏上按钮背后的提示词
    if visibility == "public" or prev_visibility == "public":
        _require_public_role(role)
    if "target_type" in body or "target_id" in body:
        target_type, target_id = _target(body.get("target_type", qa.target_type),
                                         body.get("target_id", qa.target_id))
    else:
        target_type, target_id = qa.target_type, qa.target_id
    # 只改名字 / 提示词 / 状态时不重验绑定：目标员工后来被归档或收窄权限，也不该让这些修改被卡住
    if any(k in body for k in ("target_type", "target_id", "visibility")):
        _validate_binding(session, qa.space_id, target_type, target_id, visibility)
    if "name" in body:
        qa.name = _name(body["name"])
    if "description" in body:
        qa.description = _description(body["description"])
    if "prompt" in body:
        qa.prompt = validate_prompt(body["prompt"])
    if "status" in body:
        status = str(body["status"] or "")
        if status not in ("active", "archived"):
            raise _bad('status must be "active" or "archived"')
        if status == "active" and qa.status != "active" and _count_active(session, qa.space_id) >= MAX_ACTIVE:
            raise TeamError(f"a team space can have at most {MAX_ACTIVE} active quick actions",
                            "team_quick_action_limit")
        qa.status = status
    qa.visibility, qa.target_type, qa.target_id = visibility, target_type, target_id
    qa.updated_at = iso()
    _emit(session, "quick_action:updated", qa, user_id, prev_visibility)
    return qa


def delete_quick_action(session: Session, qa: tm.TeamQuickAction, user_id: str) -> None:
    role = require_member(session, qa.space_id, user_id)
    if qa.visibility == "public":
        _require_public_role(role)
    elif qa.created_by != user_id:
        raise TeamForbidden("only the creator can delete a private quick action", "team_quick_action_forbidden")
    _emit(session, "quick_action:deleted", qa, user_id)
    session.delete(qa)


def preview_quick_action(session: Session, issue: tm.TeamIssue, qa: tm.TeamQuickAction, user_id: str) -> dict[str, str]:
    target = _resolve_runnable(session, issue, qa, user_id)
    return {"content": build_body(qa, target)}


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)

    @router.get("/v1/spaces/{space_id}/quick-actions")
    def list_route(space_id: str, include_archived: bool = False, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            rows = list_quick_actions(session, space_id, user["id"], include_archived=include_archived)
            return ok([quick_action_view(session, qa) for qa in rows])

    @router.post("/v1/spaces/{space_id}/quick-actions")
    def create_route(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(quick_action_view(session, create_quick_action(session, space_id, user["id"], body)))

    @router.patch("/v1/quick-actions/{qa_id}")
    def update_route(qa_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            qa = load_reachable(session, qa_id, user["id"])
            return ok(quick_action_view(session, update_quick_action(session, qa, user["id"], body)))

    @router.delete("/v1/quick-actions/{qa_id}")
    def delete_route(qa_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            qa = load_reachable(session, qa_id, user["id"])
            delete_quick_action(session, qa, user["id"])
            return ok({"deleted": True})

    def _issue_and_action(session: Session, issue_id: str, qa_id: str, user_id: str):
        issue, _ = ctx.services["issues"].load_issue_for_user(session, issue_id, user_id)
        return issue, load_reachable(session, qa_id, user_id, issue.space_id)

    @router.post("/v1/issues/{issue_id}/quick-actions/{qa_id}/run")
    def run_route(issue_id: str, qa_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, qa = _issue_and_action(session, issue_id, qa_id, user["id"])
            return ok(run_quick_action(session, ctx, issue, qa, user["id"]))

    @router.post("/v1/issues/{issue_id}/quick-actions/{qa_id}/render")
    def render_route(issue_id: str, qa_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, qa = _issue_and_action(session, issue_id, qa_id, user["id"])
            # 与运行同一道闸：不然预览会把触发别人私有数字员工所需的原文交给无权的人
            return ok(preview_quick_action(session, issue, qa, user["id"]))
