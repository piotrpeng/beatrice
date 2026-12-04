"""目标（ADR-0032、ADR-0036）：五段（最终目标、改动范围、约束、达成条件、停止条件）、工作账本的接口与数字员工工具；
任务挂目标（issues.py 经 :func:`attach_issue_goal` 调进来）。

五段只给 AI 读，平台不解析；达成由独立评估判。闭环（开轮、等运行、评估、结算、换路阶梯、退避、摘要）在 goal_engine.py；
这里改了目标、来了事件，一律交给 ``event(...)`` 记下原因，由引擎下一次 tick 开轮。

接口（团队空间成员；外人一律 404）：

- ``GET    /team/v1/spaces/{id}/goals?status=&project_id=&owner_type=&owner_id=`` 列表
- ``POST   /team/v1/spaces/{id}/goals``      新建（running，负责人立即开工）
- ``GET    /team/v1/goals/{id}``              详情：五段、迭代（含评估结论）、账本、``wait``、用量、任务树、时间线
- ``PATCH  /team/v1/goals/{id}``              管理者：五段、负责人、截止日期、额度
- ``POST   /team/v1/goals/{id}/pause|resume|reopen|cancel``、``DELETE /team/v1/goals/{id}`` 管理者；达成只由评估判，
  人能暂停（原因 ``manual``）、继续、把已达成的重开、取消（ADR-0042）
- ``POST   /team/v1/goals/{id}/comments``     任何成员：留言；员工提问暂停时这条留言就是回答

管理者 = 提出人 / 团队空间 owner / admin。
"""

from __future__ import annotations

import sys
from datetime import date
from itertools import islice
from typing import Any

from fastapi import APIRouter, Body, Depends, Request
from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm, project_access as access
from awb_cp.team import tools as tl
from awb_cp.team.core import (
    unblock_issue_ids,
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ACTOR_SYSTEM,
    LONG_TEXT_MAX,
    ROLE_ADMIN,
    ROLE_OWNER,
    RunIdentity,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    wake_job,
    can_invoke_employee,
    check_len,
    display_name,
    iso,
    new_id,
    now_dt,
    ok,
    parse_iso,
    preload_kept,
    publish,
    require_member,
    user_dependency,
)

STATUSES = ("running", "achieved", "cancelled")
OPEN = ("running",)
CLOSED = ("achieved", "cancelled")
#: 目标额度上限：BIGINT 装得下，桌面端 Number 也不丢精度（< 2^53）
MAX_TOKEN_BUDGET = 10**15
#: 连续这么多次评估没通过就暂停找人
EVALUATION_CAP = 3
PAUSE_REASONS = ("budget", "deadline", "question", "escalated", "stop_condition", "evaluation_capped",
                 "done_when_missing", "installed", "manual", "owner_unavailable", "runs_failed")
VERDICTS = ("met", "not_met", "stop")
#: 负责人每轮收尾交代的下一步（ADR-0047）
NEXT_ACTIONS = ("continue", "wait")
#: 评估运行的两种：目标评估、合并审查
EVALUATION_ROLES = ("evaluate", "review_merge")
#: 五段里的长文本（最终目标的 title 另算）
SECTIONS = ("description", "scope", "constraints", "done_when", "stop_if")
MAX_LIST_ITEMS = 100
MILESTONE_STATES = ("todo", "doing", "done", "dropped")
ATTEMPT_RESULTS = ("worked", "failed", "partial", "regressed")
#: 人发起的事件：清换路阶梯、不受每小时自动开轮上限
HUMAN_REASONS = frozenset({"created", "comment", "reopened", "resumed", "goal_changed", "merged"})
#: 人改了这些，时间线记一条、负责人下一轮按新的干
NOTED_FIELDS = ("title", *SECTIONS, "due_date", "token_budget")
PATCHABLE = ("title", *SECTIONS, "due_date", "owner_type", "owner_id", "token_budget")


def _bad(message: str, code: str = "team_goal_invalid") -> TeamError:
    return TeamError(message, code)


# ---------------------------------------------------------------------------
# 视图
# ---------------------------------------------------------------------------


def project_names(session: Session, ids: list[str]) -> dict[str, str]:
    if not ids:
        return {}
    return dict(session.execute(select(tm.TeamProject.id, tm.TeamProject.title)
                                .where(tm.TeamProject.id.in_(ids))).tuples().all())


def goal_views(session: Session, goals: list[tm.TeamGoal], principals: access.Principals = None) -> list[dict[str, Any]]:
    if not goals:
        return []
    ids = [g.id for g in goals]
    I, P = tm.TeamIssue, tm.TeamProject
    counts = dict(session.execute(select(I.goal_id, func.count()).outerjoin(P, P.id == I.project_id)
                                  .where(I.goal_id.in_(ids), or_(I.project_id.is_(None), access.predicate(principals)))
                                  .group_by(I.goal_id)).tuples().all())
    iterations = dict(session.execute(
        select(tm.TeamGoalIteration.goal_id, func.count()).where(tm.TeamGoalIteration.goal_id.in_(ids))
        .group_by(tm.TeamGoalIteration.goal_id)).tuples().all())
    I = tm.TeamGoalIteration
    newest = select(I.goal_id, func.max(I.seq).label("seq")).where(I.goal_id.in_(ids), I.verdict_json.is_not(None)) \
        .group_by(I.goal_id).subquery()
    evaluated = {gid: {"met": int(p or 0), "total": int(t or 0)} for gid, p, t in session.execute(
        select(I.goal_id, I.passed, I.total).join(newest, (newest.c.goal_id == I.goal_id) & (newest.c.seq == I.seq)))}
    out = []
    for g in goals:
        out.append({
            "id": g.id, "space_id": g.space_id, "title": g.title,
            "description": g.description, "scope": g.scope, "constraints": g.constraints,
            "done_when": g.done_when, "stop_if": g.stop_if, "status": g.status, "owner_type": g.owner_type, "owner_id": g.owner_id,
            "owner_name": tl._actor_name(session, g.owner_type, g.owner_id),  # noqa: SLF001
            "proposer_id": g.proposer_id, "proposer_name": display_name(session, g.proposer_id),
            "due_date": g.due_date,
            "ladder_level": int(g.ladder_level or 0), "no_progress": int(g.no_progress or 0),
            "evaluation_streak": int(g.evaluation_streak or 0), "next_iteration_at": g.next_iteration_at,
            "pending_reasons": list(g.pending_reasons_json or []), "iteration_count": int(iterations.get(g.id, 0)),
            "issue_count": int(counts.get(g.id, 0)), "created_at": g.created_at, "updated_at": g.updated_at,
            "token_budget": g.token_budget,
            # 已达成 / 已取消的目标不算暂停：结束时没清暂停标记，界面上会一直挂着暂停横幅
            "paused": bool(g.paused_at) and g.status == "running", "paused_at": g.paused_at, "pause_reason": g.pause_reason,
            "pause_detail": g.pause_detail_json, "achieved_at": g.achieved_at,
            "evaluated": evaluated.get(g.id),
            # 眼下的处境：stalled = 上一轮没进展卡住了，waiting = 负责人交代了在等；其余为空
            "situation": _situation(g),
        })
    return out


def _situation(goal: tm.TeamGoal) -> str | None:
    wait = goal.wait_json or {}
    if goal.status not in OPEN or goal.paused_at or not wait or wait.get("woke"):
        return None
    return "stalled" if wait.get("stuck") else "waiting"


def goal_view(session: Session, goal: tm.TeamGoal, principals: access.Principals = None) -> dict[str, Any]:
    return goal_views(session, [goal], principals)[0]


def update_view(session: Session, row: tm.TeamGoalUpdate) -> dict[str, Any]:
    return {"id": row.id, "goal_id": row.goal_id, "kind": row.kind, "event": row.event,
            "author_type": row.author_type, "author_id": row.author_id,
            "author_name": tl._actor_name(session, row.author_type, row.author_id),  # noqa: SLF001
            "run_id": row.run_id, "content": row.content, "details": row.details_json or None,
            "created_at": row.created_at}


_MERGE_UPDATE_EVENTS = frozenset({"merge_requested", "merged", "merge_review_failed", "merge_failed"})


def _goal_updates(session: Session, goal: tm.TeamGoal, principals: access.Principals) -> list[dict[str, Any]]:
    U = tm.TeamGoalUpdate
    rows = list(session.scalars(select(U).where(U.goal_id == goal.id).order_by(U.created_at)))
    if principals is None:
        return [update_view(session, row) for row in rows]
    hidden = access.hidden_projects(session, goal.space_id, principals)
    if not hidden:
        return [update_view(session, row) for row in rows]
    # 旧系统动态只有展示文本。用目标里的合并请求范围过滤，不把分支名或 URL 当权限凭据。
    MR = tm.TeamMergeRequest
    legacy_projects = set(session.scalars(select(MR.project_id).where(MR.goal_id == goal.id,
                                                                     MR.space_id == goal.space_id).distinct()))
    visible = []
    for row in rows:
        details = row.details_json or {}
        projects = set(details.get("scope_project_ids") or ())
        if row.run_id and (run := session.get(tm.TeamRun, row.run_id)):
            projects.update(access.run_projects(session, run))
        if row.kind == "system" and row.event in _MERGE_UPDATE_EVENTS and "scope_project_ids" not in details:
            projects.update(legacy_projects)
        if hidden.isdisjoint(projects):
            visible.append(update_view(session, row))
    return visible


def ledger_view(session: Session, row: tm.TeamGoalLedgerEntry) -> dict[str, Any]:
    return {"id": row.id, "goal_id": row.goal_id, "kind": row.kind, "title": row.title, "detail": row.detail,
            "status": row.status, "parent_id": row.parent_id, "position": row.position,
            "iteration_id": row.iteration_id, "author_type": row.author_type,
            "author_id": row.author_id,
            "author_name": tl._actor_name(session, row.author_type, row.author_id),  # noqa: SLF001
            "created_at": row.created_at, "updated_at": row.updated_at}


def ledger_rows(session: Session, goal_id: str, kind: str, *, limit: int | None = None,
                newest_first: bool = False) -> list[tm.TeamGoalLedgerEntry]:
    L = tm.TeamGoalLedgerEntry
    order = (L.created_at.desc(), L.id.desc()) if newest_first else (L.position, L.created_at, L.id)
    q = select(L).where(L.goal_id == goal_id, L.kind == kind).order_by(*order)
    return list(session.scalars(q.limit(limit) if limit else q))


def iteration_projects(session: Session, row: tm.TeamGoalIteration) -> set[str]:
    projects = {
        project_id
        for run_id in (row.run_id, row.evaluation_run_id)
        if run_id and (run := session.get(tm.TeamRun, run_id))
        for project_id in access.run_projects(session, run)
    }
    projects.update(issue.project_id for issue_id in (row.next_json or {}).get("issues", [])
                    if (issue := session.get(tm.TeamIssue, issue_id)) and issue.project_id)
    return projects


def _iteration_visible(session: Session, row: tm.TeamGoalIteration | None, principals: access.Principals) -> bool:
    return row is None or principals is None or all(
        access.allows(session, row.space_id, project_id, principals)
        for project_id in iteration_projects(session, row)
    )


def ledger_groups(session: Session, goal_id: str, principals: access.Principals) -> dict[str, list[dict[str, Any]]]:
    def visible(kind: str, limit: int | None = None) -> list[dict[str, Any]]:
        rows = ledger_rows(session, goal_id, kind, newest_first=kind == "attempt",
                           limit=limit if principals is None else None)
        views = (
            ledger_view(session, row) for row in rows
            if not row.iteration_id or principals is None or _iteration_visible(
                session, session.get(tm.TeamGoalIteration, row.iteration_id), principals)
        )
        return list(islice(views, limit)) if limit is not None else list(views)

    return {
        "milestones": visible("milestone"),
        "attempts": visible("attempt", 30),
        "facts": visible("fact"),
    }


def iteration_view(row: tm.TeamGoalIteration) -> dict[str, Any]:
    return {"id": row.id, "seq": int(row.seq), "role": row.role, "run_id": row.run_id,
            "reasons": list(row.reasons_json or []), "phase": row.phase, "submission": row.submission or "",
            "evaluation_run_id": row.evaluation_run_id, "verdict": row.verdict_json, "passed": row.passed,
            "total": row.total, "progress": row.progress,
            "ladder_level": int(row.ladder_level or 0), "ledger_missing": bool(row.ledger_missing), "next": row.next_json,
            "tokens": int(row.tokens or 0), "started_at": row.started_at, "finished_at": row.finished_at}


def last_evaluation(session: Session, goal_id: str, principals: access.Principals = None) -> dict[str, Any] | None:
    """最近一次评估：``{iteration, verdict..., at}``；没评估过 None。"""
    I = tm.TeamGoalIteration
    row = session.scalar(select(I).where(I.goal_id == goal_id, I.verdict_json.is_not(None))
                         .order_by(I.seq.desc()).limit(1))
    if row is None or not _iteration_visible(session, row, principals):
        return None
    return {**dict(row.verdict_json), "iteration": int(row.seq), "run_id": row.evaluation_run_id,
            "at": row.finished_at or row.started_at}


def goal_blockers(session: Session, goal: tm.TeamGoal, principals: access.Principals = None) -> list[dict[str, Any]]:
    """目标卡在哪几件事上：目标下阻塞的任务沿「在等哪个任务」往上找，找到要人 / 数字员工做事的那一个（根）。
    同一个根只列一次，等它的任务挂在 ``waiting``；链子尽头的任务没阻塞（还在做）就不算卡住。"""
    from awb_cp.team.issues import identifier, is_blocked

    roots: dict[str, dict[str, Any]] = {}
    issues = session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.goal_id == goal.id,
                            access.project_reference(goal.space_id, tm.TeamIssue.project_id, principals))
                             .order_by(tm.TeamIssue.number))
    for issue in issues:
        if not is_blocked(session, issue.space_id, issue.status):
            continue
        frontier = [issue]
        seen = set()
        while frontier:
            current = frontier.pop()
            if current.id in seen or not is_blocked(session, current.space_id, current.status):
                continue
            seen.add(current.id)
            unblock = current.unblock_json or {}
            if dependencies := unblock_issue_ids(unblock):
                for dependency in reversed(dependencies):
                    other = session.get(tm.TeamIssue, dependency)
                    if other and other.space_id == goal.space_id and access.allows(
                            session, goal.space_id, other.project_id, principals):
                        frontier.append(other)
                continue
            root = roots.setdefault(current.id, {
                "issue_id": current.id, "identifier": identifier(session, current), "title": current.title,
                "owner_type": unblock.get("owner_type"), "owner_id": unblock.get("owner_id"),
                "ask": unblock.get("ask") or "", "waiting": []})
            if issue.id != current.id:
                root["waiting"].append(issue.id)
    return list(roots.values())


def issue_tree(session: Session, goal: tm.TeamGoal, principals: access.Principals = None) -> list[dict[str, Any]]:
    """挂在目标上的任务及其各级子任务（子任务挂没挂目标都算），带创建者、负责人名字。"""
    from awb_cp.team.issues import issue_views

    condition = access.project_reference(goal.space_id, tm.TeamIssue.project_id, principals)
    rows = list(session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.goal_id == goal.id, condition)))
    seen = {r.id for r in rows}
    frontier = list(seen)
    while frontier:
        kids = [r for r in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.parent_id.in_(frontier), condition))
                if r.id not in seen]
        seen |= {r.id for r in kids}
        rows += kids
        frontier = [r.id for r in kids]
    rows.sort(key=lambda r: r.number)
    out = []
    for view in issue_views(session, rows, principals):
        view.pop("description", None)
        view["creator_name"] = tl._actor_name(session, view["creator_type"], view["creator_id"])  # noqa: SLF001
        view["assignee_name"] = tl._actor_name(session, view["assignee_type"], view["assignee_id"])  # noqa: SLF001
        out.append(view)
    return out


def _goal_run_conds(goal: tm.TeamGoal) -> list[Any]:
    issue_ids = select(tm.TeamIssue.id).where(tm.TeamIssue.goal_id == goal.id)
    return [or_(tm.TeamRun.goal_id == goal.id, and_(tm.TeamRun.goal_id.is_(None), tm.TeamRun.issue_id.in_(issue_ids)))]


#: 用量统计要的列（totals / unpriced_models / 24 小时窗口），不读上下文、交接说明这些大字段
_GOAL_USAGE_FIELDS = ("model", "status", "issue_id", "created_at", "started_at", "completed_at",
                      "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens")


def goal_usage(session: Session, goal: tm.TeamGoal) -> dict[str, Any]:
    """已花额度（目标下的运行），加近 24 小时的消耗速度和按这个速度预计用完的时刻。"""
    from sqlalchemy.orm import load_only

    from awb_cp.team.core import iso_after
    from awb_cp.team.usage import TOKEN_FIELDS, totals, unpriced_models

    runs = list(session.scalars(select(tm.TeamRun).options(
        load_only(*(getattr(tm.TeamRun, f) for f in _GOAL_USAGE_FIELDS))).where(*_goal_run_conds(goal))))
    out = {**totals(runs), "unpriced_models": unpriced_models(runs)}
    out["total_tokens"] = sum(int(out.get(f) or 0) for f in TOKEN_FIELDS)
    since = iso_after(-86400)
    burn = sum(int(getattr(r, f) or 0) for r in runs if (r.created_at or "") >= since for f in TOKEN_FIELDS)
    out["burn_per_day"] = burn
    budget = _budget(goal, out["total_tokens"])
    out["budget"] = budget
    out["projected_exhaust_at"] = None
    if budget is not None and burn > 0:
        left = max(0, budget["limit"] - budget["used"])
        out["projected_exhaust_at"] = iso_after(left / burn * 86400)
    return out


def goal_runs(session: Session, goal: tm.TeamGoal, limit: int | None = None,
              principals: access.Principals = None) -> list[dict[str, Any]]:
    """目标下的运行（和 goal_usage 同一口径：目标自己的加挂在它任务上的），新的在前。"""
    from awb_cp.team.runs import run_history_views

    q = select(tm.TeamRun).where(*_goal_run_conds(goal)).order_by(tm.TeamRun.created_at.desc())
    rows = session.scalars(q.limit(limit) if limit else q).all()
    preload_kept(session, tm.TeamEmployee, (r.employee_id for r in rows))
    return run_history_views(session, [r for r in rows if access.allows_run(session, r, principals)])


def tokens_used(session: Session, goal: tm.TeamGoal) -> int:
    R = tm.TeamRun
    return int(session.scalar(select(func.coalesce(func.sum(
        func.coalesce(R.input_tokens, 0) + func.coalesce(R.output_tokens, 0)
        + func.coalesce(R.cache_read_tokens, 0) + func.coalesce(R.cache_creation_tokens, 0)), 0))
        .where(*_goal_run_conds(goal))) or 0)


def _budget(goal: tm.TeamGoal, used: int) -> dict[str, Any] | None:
    return {"goal_id": goal.id, "limit": int(goal.token_budget), "used": used} if goal.token_budget else None


def goal_budget(session: Session, goal: tm.TeamGoal) -> dict[str, Any] | None:
    """额度上限和已用：``{goal_id, limit, used}``；没设 None。"""
    return _budget(goal, tokens_used(session, goal)) if goal.token_budget else None


def paused_goal_for(session: Session, goal_id: str | None) -> tm.TeamGoal | None:
    """运行所属目标被暂停了就返回它（runs._claimable 用）。"""
    goal = session.get(tm.TeamGoal, goal_id) if goal_id else None
    return goal if goal is not None and goal.paused_at and goal.status not in CLOSED else None


def goal_detail(session: Session, goal: tm.TeamGoal, principals: access.Principals = None) -> dict[str, Any]:
    from awb_cp.team.goal_engine import wait_state
    from awb_cp.team.merge_requests import goal_merge_requests

    view = goal_view(session, goal, principals)
    view["evaluation"] = last_evaluation(session, goal.id, principals)
    iterations = session.scalars(
        select(tm.TeamGoalIteration).where(tm.TeamGoalIteration.goal_id == goal.id)
        .order_by(tm.TeamGoalIteration.seq.desc()))
    view["iterations"] = list(islice((iteration_view(row) for row in iterations
                                      if _iteration_visible(session, row, principals)), 20))
    view["ledger"] = ledger_groups(session, goal.id, principals)
    view["wait"] = wait_state(session, goal, principals)
    view["usage"] = goal_usage(session, goal)
    view["issues"] = issue_tree(session, goal, principals)
    view["blockers"] = goal_blockers(session, goal, principals) if goal.status in OPEN else []
    view["updates"] = _goal_updates(session, goal, principals)
    view["merge_requests"] = goal_merge_requests(session, goal.id, principals)
    return view


# ---------------------------------------------------------------------------
# 读取与校验
# ---------------------------------------------------------------------------


def get_goal(session: Session, goal_id: str, space_id: str | None = None) -> tm.TeamGoal:
    goal = session.get(tm.TeamGoal, goal_id) if goal_id else None
    if goal is None or (space_id is not None and goal.space_id != space_id):
        raise TeamNotFound("goal not found", "team_goal_not_found")
    return goal


def load_goal_for_user(session: Session, goal_id: str, user_id: str) -> tuple[tm.TeamGoal, str]:
    """取目标并校验成员资格；外人与不存在同样 404。返回 (目标, 角色)。"""
    goal = get_goal(session, goal_id)
    return goal, require_member(session, goal.space_id, user_id)


def _require_manager(goal: tm.TeamGoal, user_id: str, role: str) -> None:
    if user_id != goal.proposer_id and role not in (ROLE_OWNER, ROLE_ADMIN):
        raise TeamForbidden("only the proposer or a team-space owner / admin can do this", "team_goal_forbidden")


def _check_owner(session: Session, space_id: str, owner_type: Any, owner_id: Any, proposer_id: str) -> None:
    """负责人是本团队空间的数字员工或小队（看 leader），且提出人能让它干活（Access）。"""
    if owner_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, str(owner_id or ""))
        if emp is None or emp.space_id != space_id or emp.archived_at:
            raise _bad("owner must be an active digital employee of this team space", "team_goal_owner_invalid")
    elif owner_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, str(owner_id or ""))
        if squad is None or squad.space_id != space_id or squad.archived_at:
            raise _bad("owner must be an active squad of this team space", "team_goal_owner_invalid")
        emp = session.get(tm.TeamEmployee, squad.leader_id)
        if emp is None or emp.archived_at:
            raise _bad("squad leader is archived", "team_goal_owner_invalid")
    else:
        raise _bad("owner_type must be 'employee' or 'squad'", "team_goal_owner_invalid")
    if not can_invoke_employee(session, emp, actor_type=ACTOR_MEMBER, actor_id=proposer_id):
        raise TeamForbidden("the proposer cannot assign work to this owner", "team_invoke_forbidden")


def _settings(body: dict[str, Any], *, create: bool) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if "title" in body or create:
        title = str(body.get("title") or "").strip()
        if not title:
            raise _bad("title is required")
        out["title"] = check_len(title, "title", 512, "team_goal_invalid")
    for key in SECTIONS:
        if key in body or create:
            out[key] = check_len(str(body.get(key) or "").strip(), key, LONG_TEXT_MAX, "team_goal_invalid")
    if "done_when" in out and not out["done_when"]:
        raise _bad("a goal needs done conditions: done_when says what must be true, checkably, for it to be "
                   "achieved", "team_goal_done_when_required")
    if body.get("due_date") not in (None, ""):
        try:
            out["due_date"] = date.fromisoformat(str(body["due_date"])).isoformat()
        except ValueError as error:
            raise _bad("invalid due_date format, expected YYYY-MM-DD") from error
    elif "due_date" in body or create:
        out["due_date"] = None
    if "token_budget" in body or create:
        value = body.get("token_budget")
        if value is not None and (isinstance(value, bool) or not isinstance(value, int)
                                  or not 1 <= value <= MAX_TOKEN_BUDGET):
            raise _bad(f"token_budget must be null (no limit) or an integer between 1 and {MAX_TOKEN_BUDGET}",
                       "team_goal_budget_invalid")
        out["token_budget"] = value
    return out


def goal_changed(session: Session, ctx: TeamContext, goal: tm.TeamGoal, changed: set[str], *,
                 actor_type: str, actor_id: str) -> None:
    """目标的内容被改了：记时间线；人改的、目标在推进中就记一个事件让负责人按新的干。调用方负责 ``_save``。"""
    if not changed:
        return
    add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id,
                 event="goal_changed", content=", ".join(sorted(changed)))
    if actor_type == ACTOR_MEMBER and goal.status == "running":
        event(session, ctx, goal, "goal_changed")


# ---------------------------------------------------------------------------
# 平台叫停（硬边界）
# ---------------------------------------------------------------------------


def overdue(goal: tm.TeamGoal) -> bool:
    try:
        return bool(goal.due_date) and date.fromisoformat(goal.due_date or "") < now_dt().date()
    except ValueError:
        return False


def pause_details(reason: str, detail: dict[str, Any]) -> dict[str, Any]:
    """暂停时间线的结构化提示：文案 key（给界面按语言渲染）+ 参数；英文原文见 ``pause_text``，两者同一个 reason / detail。"""
    if reason == "budget":
        return {"text": "pause.budget", "used": detail.get("used"), "budget": detail.get("budget")}
    if reason == "deadline":
        return {"text": "pause.deadline", "due_date": detail.get("due_date")}
    if reason == "stop_condition":
        return {"text": "pause.stopCondition", "condition": detail.get("condition") or "",
                "detail": detail.get("detail") or ""}
    if reason == "evaluation_capped":
        return {"text": "pause.evaluationCapped", "count": EVALUATION_CAP, "summary": detail.get("summary") or ""}
    if reason == "installed":
        return {"text": "pause.installed"}
    if reason == "done_when_missing":
        return {"text": "pause.doneWhenMissing"}
    if reason == "question":
        return {"text": "pause.question", "question": detail.get("question") or ""}
    if reason == "escalated":
        return {"text": "pause.escalated", "summary": detail.get("summary") or ""}
    if reason == "manual":
        return {"text": "pause.manual"}
    if reason == "runs_failed":
        return {"text": "pause.runsFailed", "count": detail.get("count"),
                "failure_reason": detail.get("failure_reason") or "unknown", "error": detail.get("error") or ""}
    return {"text": "pause.other", "reason": reason}


def pause_text(reason: str, detail: dict[str, Any]) -> str:
    if reason == "budget":
        return f"Paused: token budget used up ({detail.get('used')} of {detail.get('budget')} tokens)."
    if reason == "deadline":
        return f"Paused: past the due date {detail.get('due_date')}."
    if reason == "stop_condition":
        return f"Stopped on a stop condition: {detail.get('condition') or ''}\n{detail.get('detail') or ''}".strip()
    if reason == "evaluation_capped":
        return (f"Paused: the evaluation found the goal not achieved {EVALUATION_CAP} times in a row. "
                f"Latest: {detail.get('summary') or ''}").strip()
    if reason == "installed":
        return "Installed from a template: read its sections and budget, then resume it to start."
    if reason == "done_when_missing":
        return "Paused: the goal has no done conditions yet. Fill in done_when, then resume it."
    if reason == "question":
        return f"The owner stopped to ask: {detail.get('question') or ''}"
    if reason == "escalated":
        return f"The owner tried every way it could and needs a decision: {detail.get('summary') or ''}"
    if reason == "manual":
        return "Paused by a person. Resume it to go on."
    if reason == "runs_failed":
        return (f"Paused: the owner's runs failed to start {detail.get('count')} times in a row "
                f"({detail.get('failure_reason') or 'unknown'}). Fix the environment, then resume it.\n"
                f"{detail.get('error') or ''}").strip()
    return f"Paused: {reason}."


def cancel_queued_goal_runs(session: Session, ctx: TeamContext, goal: tm.TeamGoal) -> None:
    """作废排队中、还没开跑的目标运行；正在跑的让它跑完。暂停、关闭、删除目标时调。"""
    runs = ctx.services.get("runs")
    if runs is None:
        return
    for run in list(session.scalars(select(tm.TeamRun).where(
            tm.TeamRun.goal_id == goal.id, tm.TeamRun.kind == "goal", tm.TeamRun.status.in_(("queued", "deferred"))))):
        runs.cancel(session, run.id, actor_type=ACTOR_SYSTEM, actor_id="")


def pause_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, reason: str, detail: dict[str, Any], *,
               actor_type: str = ACTOR_SYSTEM, actor_id: str = "") -> bool:
    """平台叫停：记时间线、作废排队中的目标运行、推提出人（和负责人所有者）收件箱。已暂停或已关闭时不动，返回 False。"""
    from awb_cp.team.goal_engine import owner_owners

    if goal.paused_at or goal.status in CLOSED:
        return False
    prev = _snapshot(goal)
    changes = _assign(goal, {"paused_at": iso(), "pause_reason": reason, "pause_detail_json": detail})
    text = pause_text(reason, detail)
    add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id,
                 event={"question": "question", "escalated": "escalated"}.get(reason, "paused"), content=text,
                 details=pause_details(reason, detail))
    cancel_queued_goal_runs(session, ctx, goal)
    inbox = ctx.services.get("inbox")
    if inbox is not None:
        recipients = [goal.proposer_id] if reason in ("question", "escalated") else \
            [goal.proposer_id, *owner_owners(session, goal)]
        title = {"question": f"Goal \"{goal.title}\": the owner has a question",
                 "escalated": f"Goal \"{goal.title}\" needs your decision",
                 "stop_condition": f"Goal \"{goal.title}\" stopped on a stop condition"}.get(
            reason, f"Goal \"{goal.title}\" was paused")
        # 人自己暂停的不通知他自己
        for user_id in dict.fromkeys(r for r in recipients if r and r != actor_id):
            inbox.notify(session, space_id=goal.space_id, recipient_id=user_id, type="goal_paused",
                         severity="action_required", title=title, body=text, actor_type=actor_type,
                         actor_id=actor_id or None, details={"goal_id": goal.id, "reason": reason, "detail": detail})
    _save(session, ctx, goal, prev, changes, actor_type=actor_type, actor_id=actor_id)
    return True


def _unpause(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_id: str, content: str) -> None:
    prev = _snapshot(goal)
    changes = _assign(goal, {"paused_at": None, "pause_reason": None, "pause_detail_json": None,
                             "evaluation_streak": 0})
    add_timeline(session, goal, kind="system", author_type=ACTOR_MEMBER, author_id=actor_id, event="resumed",
                 content=content)
    _save(session, ctx, goal, prev, changes, actor_type=ACTOR_MEMBER, actor_id=actor_id)
    if goal.status in OPEN:
        event(session, ctx, goal, "resumed")


def manual_pause(session: Session, ctx: TeamContext, goal: tm.TeamGoal, user_id: str) -> None:
    if goal.status != "running":
        raise TeamConflict(f"goal is {goal.status}", "team_goal_status_invalid", data={"status": goal.status})
    if goal.paused_at:
        raise TeamConflict("goal is already paused", "team_goal_already_paused")
    pause_goal(session, ctx, goal, "manual", {}, actor_type=ACTOR_MEMBER, actor_id=user_id)


def reopen_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, user_id: str, note: str) -> None:
    check_len(note, "content", LONG_TEXT_MAX, "team_goal_invalid")
    transition(session, ctx, goal, "running", allowed=("achieved",), event="reopened", content=note,
               actor_type=ACTOR_MEMBER, actor_id=user_id, achieved_at=None, evaluation_streak=0,
               ladder_level=0, no_progress=0)
    if note:
        add_timeline(session, goal, kind="comment", author_type=ACTOR_MEMBER, author_id=user_id, content=note)
    event(session, ctx, goal, "reopened")


def cancel_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, user_id: str) -> None:
    transition(session, ctx, goal, "cancelled", allowed=("running",), event="cancelled",
               actor_type=ACTOR_MEMBER, actor_id=user_id, cancelled_at=iso(), cancelled_by=user_id)


def resume_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_id: str, content: str = "") -> None:
    check_len(content, "content", LONG_TEXT_MAX, "team_goal_invalid")
    if not goal.paused_at:
        raise TeamConflict("goal is not paused", "team_goal_not_paused")
    if goal.pause_reason == "budget":
        budget = goal_budget(session, goal)
        if budget is not None and budget["used"] >= budget["limit"]:
            raise TeamConflict("the goal is still over its token budget: raise token_budget first",
                               "team_goal_budget_exceeded")
    if goal.pause_reason == "deadline" and overdue(goal):
        raise TeamConflict("the goal is still past its due date: change due_date first", "team_goal_overdue")
    if not goal.done_when.strip():
        raise TeamConflict("the goal has no done conditions: fill in done_when first", "team_goal_done_when_required")
    _unpause(session, ctx, goal, actor_id=actor_id, content=content)


#: 用到额度上限的这个比例提醒提出人一次（和数字员工 5 小时额度同一个口径）；改额度后重新算
BUDGET_WARN_RATIO = 0.8


def enforce_after_run(session: Session, ctx: TeamContext, run: tm.TeamRun) -> None:
    """一次运行结束后查额度：用完就暂停，用到八成提醒一次。不限额度（``token_budget`` 为空）的不查。"""
    goal = session.get(tm.TeamGoal, run.goal_id) if run.goal_id else None
    if goal is None or goal.status in CLOSED or not goal.token_budget or goal.paused_at:
        return
    used, limit = tokens_used(session, goal), int(goal.token_budget)
    if used >= limit:
        pause_goal(session, ctx, goal, "budget", {"used": used, "budget": limit})
    elif used >= limit * BUDGET_WARN_RATIO and not goal.budget_warned_at:
        goal.budget_warned_at = iso()
        inbox = ctx.services.get("inbox")
        if inbox is not None and goal.proposer_id:
            pct = used * 100 // limit
            inbox.notify(session, space_id=goal.space_id, recipient_id=goal.proposer_id, type="goal_budget_warning",
                         severity="attention", title=f"Goal \"{goal.title}\" has used {pct}% of its budget",
                         body=f"Used {used} of {limit} tokens ({pct}%). The goal pauses when the budget runs out; "
                              f"raise it to keep going.", details={"goal_id": goal.id, "used": used, "budget": limit})


def _budget_changed(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_id: str) -> None:
    """改了额度上限：调高到够用（或改成不限）时，因额度用完暂停的目标自动接着跑；调低到已用量以下立即暂停。"""
    if goal.status in CLOSED:
        return
    used = tokens_used(session, goal)
    over = bool(goal.token_budget) and used >= int(goal.token_budget)
    if goal.paused_at and goal.pause_reason == "budget" and not over:
        _unpause(session, ctx, goal, actor_id=actor_id, content="")
    elif over and not goal.paused_at:
        pause_goal(session, ctx, goal, "budget", {"used": used, "budget": int(goal.token_budget)},
                   actor_type=ACTOR_MEMBER, actor_id=actor_id)


# ---------------------------------------------------------------------------
# 写入（服务函数）
# ---------------------------------------------------------------------------


def _snapshot(goal: tm.TeamGoal) -> dict[str, Any]:
    return {c.key: getattr(goal, c.key) for c in tm.TeamGoal.__table__.columns}


def _assign(goal: tm.TeamGoal, values: dict[str, Any]) -> set[str]:
    changes = {k for k, v in values.items() if getattr(goal, k) != v}
    for k in changes:
        setattr(goal, k, values[k])
    return changes


def _save(session: Session, ctx: TeamContext, goal: tm.TeamGoal, prev: dict[str, Any], changes: set[str], *,
          actor_type: str, actor_id: str) -> None:
    if not changes:
        return
    goal.revision = int(goal.revision) + 1
    goal.updated_at = iso()
    ctx.bus.emit(session, "goal.updated", goal=goal, prev=prev, changes=changes, actor_type=actor_type,
                 actor_id=actor_id)
    publish(session, "goal:updated", {"goal": goal_view(session, goal), "changes": sorted(changes)},
            space_id=goal.space_id, actor_type=actor_type, actor_id=actor_id)


def event(session: Session, ctx: TeamContext, goal: tm.TeamGoal, reason: str) -> None:
    """记一个事件原因，提交后唤醒目标引擎（goal_engine.mark_event）。"""
    engine = ctx.services.get("goal_engine")
    if engine is not None:
        engine.mark_event(session, goal, reason)


def add_timeline(session: Session, goal: tm.TeamGoal, *, kind: str, author_type: str, author_id: str,
                 event: str = "", content: str = "", run_id: str | None = None,
                 details: dict[str, Any] | None = None) -> tm.TeamGoalUpdate:
    """``content`` 是英文原文（员工读它）；``details`` 是给界面渲染的文案 key + 参数，平台句子才有。"""
    projects = set((details or {}).get("scope_project_ids") or ())
    if run_id and (run := session.get(tm.TeamRun, run_id)):
        projects.update(access.run_projects(session, run))
    if projects:
        details = {**(details or {}), "scope_project_ids": sorted(projects)}
    row = tm.TeamGoalUpdate(
        id=new_id("tgup"), goal_id=goal.id, space_id=goal.space_id, kind=kind, author_type=author_type,
        author_id=author_id or "", run_id=run_id, content=content, event=event, created_at=iso(),
        **({"details_json": details} if details else {}))
    session.add(row)
    session.flush()
    publish(session, "goal_update:created", {"goal_id": goal.id, "update": update_view(session, row)},
            space_id=goal.space_id, actor_type=author_type, actor_id=author_id, project_ids=projects)
    return row


def add_ledger(session: Session, goal: tm.TeamGoal, kind: str, *, author_type: str, author_id: str,
               iteration_id: str | None = None, **fields: Any) -> tm.TeamGoalLedgerEntry:
    now = iso()
    row = tm.TeamGoalLedgerEntry(
        id=new_id("tgl"), goal_id=goal.id, space_id=goal.space_id, kind=kind,
        title=str(fields.get("title") or "")[:512], detail=str(fields.get("detail") or ""),
        status=str(fields.get("status") or ""), parent_id=fields.get("parent_id"),
        position=float(fields.get("position") or 0), iteration_id=iteration_id,
        author_type=author_type, author_id=author_id or "", created_at=now, updated_at=now)
    session.add(row)
    session.flush()
    return row


def _publish_ledger(session: Session, goal: tm.TeamGoal, rows: list[tm.TeamGoalLedgerEntry], *, actor_type: str,
                    actor_id: str) -> None:
    if rows:
        projects: set[str] = set()
        for iteration_id in {row.iteration_id for row in rows if row.iteration_id}:
            if it := session.get(tm.TeamGoalIteration, iteration_id):
                projects.update(iteration_projects(session, it))
        publish(session, "goal_ledger:updated", {"goal_id": goal.id, "entries": [ledger_view(session, r) for r in rows]},
                space_id=goal.space_id, actor_type=actor_type, actor_id=actor_id, project_ids=projects)


def create_goal(session: Session, ctx: TeamContext, *, space_id: str, actor_type: str, actor_id: str,
                proposer_id: str, body: dict[str, Any]) -> tm.TeamGoal:
    """新建目标，立即 running。必须有达成条件和额度上限。"""
    unknown = set(body) - set(PATCHABLE)
    if unknown:
        raise _bad(f"unknown fields: {', '.join(sorted(unknown))}")
    fields = _settings(body, create=True)
    owner_type, owner_id = body.get("owner_type"), body.get("owner_id")
    _check_owner(session, space_id, owner_type, owner_id, proposer_id)
    now = iso()
    goal = tm.TeamGoal(
        id=new_id("tgoal"), space_id=space_id, owner_type=owner_type,
        owner_id=owner_id, proposer_id=proposer_id, created_by_type=actor_type, created_by_id=actor_id,
        status="running", ladder_level=0, no_progress=0, best_passed=0, evaluation_streak=0,
        pending_reasons_json=[], revision=1, created_at=now, updated_at=now, **fields)
    session.add(goal)
    session.flush()
    publish(session, "goal:created", {"goal": goal_view(session, goal)}, space_id=space_id, actor_type=actor_type,
            actor_id=actor_id)
    ctx.bus.emit(session, "goal.created", goal=goal, actor_type=actor_type, actor_id=actor_id)
    event(session, ctx, goal, "created")
    return goal


def _restart_evaluation(session: Session, ctx: TeamContext, goal: tm.TeamGoal, actor_id: str) -> None:
    """人改了五段时正在评估：评估读的是旧条件，交上来的结论不能用来判新合同。停掉这次评估、这一轮退回「交了审计待评估」，
    引擎下一次推进按新条件重开评估（交上来的审计不作废）。"""
    from awb_cp.team.goal_engine import _follow, open_iteration

    it = open_iteration(session, goal.id)
    if it is None or it.phase != "evaluating":
        return
    run = _follow(session, it.evaluation_run_id)
    it.phase, it.evaluation_run_id = "work", None
    if run is not None:
        ctx.services["runs"].cancel(session, run.id, actor_type=ACTOR_MEMBER, actor_id=actor_id)


def update_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, body: dict[str, Any], *, actor_id: str) -> None:
    unknown = set(body) - set(PATCHABLE)
    if unknown:
        raise _bad(f"unknown fields: {', '.join(sorted(unknown))}")
    values = _settings(body, create=False)
    if "token_budget" in values and values["token_budget"] != goal.token_budget:
        values["budget_warned_at"] = None
    if "owner_type" in body or "owner_id" in body:
        owner = (body.get("owner_type", goal.owner_type), body.get("owner_id", goal.owner_id))
        if owner != (goal.owner_type, goal.owner_id):
            _check_owner(session, goal.space_id, owner[0], owner[1], goal.proposer_id)
        values["owner_type"], values["owner_id"] = owner
    prev = _snapshot(goal)
    changes = _assign(goal, values)
    if changes & set(SECTIONS):
        _restart_evaluation(session, ctx, goal, actor_id)
    goal_changed(session, ctx, goal, changes & set(NOTED_FIELDS), actor_type=ACTOR_MEMBER, actor_id=actor_id)
    _save(session, ctx, goal, prev, changes, actor_type=ACTOR_MEMBER, actor_id=actor_id)
    if "token_budget" in changes:
        _budget_changed(session, ctx, goal, actor_id=actor_id)


def transition(session: Session, ctx: TeamContext, goal: tm.TeamGoal, status: str, *, allowed: tuple[str, ...],
               event: str, actor_type: str, actor_id: str, content: str = "", run_id: str | None = None,
               **extra: Any) -> None:
    """改状态：先锁行再校验起点（并发的两次确认 / 取消只有一次能过）、记一条 system 时间线、发 goal:updated / goal.updated。
    改到已达成 / 已取消时，排队中的目标运行一并作废。"""
    session.flush()
    session.refresh(goal, with_for_update=True)
    if goal.status not in allowed:
        raise TeamConflict(f"goal is {goal.status}; this needs it to be {' or '.join(allowed)}",
                           "team_goal_status_invalid", data={"status": goal.status})
    prev = _snapshot(goal)
    changes = _assign(goal, {"status": status, **extra})
    add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id, event=event,
                 content=content, run_id=run_id)
    _save(session, ctx, goal, prev, changes, actor_type=actor_type, actor_id=actor_id)
    if status in CLOSED:
        cancel_queued_goal_runs(session, ctx, goal)


def add_comment(session: Session, ctx: TeamContext, goal: tm.TeamGoal, content: Any, *, user_id: str
                ) -> tm.TeamGoalUpdate:
    text = str(content or "").strip()
    if not text:
        raise _bad("content is required")
    check_len(text, "content", LONG_TEXT_MAX, "team_goal_invalid")
    row = add_timeline(session, goal, kind="comment", author_type=ACTOR_MEMBER, author_id=user_id, content=text)
    ctx.bus.emit(session, "goal.commented", goal=goal, update=row, actor_type=ACTOR_MEMBER, actor_id=user_id)
    if goal.paused_at and goal.pause_reason in ("question", "escalated"):
        # 员工停下来问的、阶梯走完找人的，这条留言就是回答
        _unpause(session, ctx, goal, actor_id=user_id, content=text)
        return row
    if goal.status in OPEN:
        event(session, ctx, goal, "comment")
    return row


def delete_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_type: str, actor_id: str) -> None:
    """删目标：任务摘掉目标，连同迭代、账本、时间线一起删。"""
    from awb_cp.team.issues import issue_view

    cancel_queued_goal_runs(session, ctx, goal)
    now = iso()
    for issue in list(session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.goal_id == goal.id))):
        issue.goal_id = None
        issue.revision = int(issue.revision) + 1
        issue.updated_at = now
        publish(session, "issue:updated", {"issue": issue_view(session, issue), "issue_revision": int(issue.revision),
                                           "changes": ["goal_id"]},
                space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)
    for model in (tm.TeamGoalIteration, tm.TeamGoalLedgerEntry, tm.TeamGoalUpdate):
        session.execute(delete(model).where(model.goal_id == goal.id))
    for mr in session.scalars(select(tm.TeamMergeRequest).where(tm.TeamMergeRequest.goal_id == goal.id)):
        mr.goal_id = None
    space_id, goal_id = goal.space_id, goal.id
    session.delete(goal)
    wake_job(session, "team-goal-engine", key=goal_id)
    wake_job(session, "team-goal-housekeeping")
    wake_job(session, "team-goal-merge-reviews")
    publish(session, "goal:deleted", {"goal_id": goal_id}, space_id=space_id, actor_type=actor_type,
            actor_id=actor_id)


# ---------------------------------------------------------------------------
# 任务挂目标（issues.create_issue / update_issue 写入前调）
# ---------------------------------------------------------------------------


def attach_issue_goal(session: Session, issue: tm.TeamIssue, f: dict[str, Any], *, is_create: bool,
                      actor_type: str, actor_id: str, run_id: str | None = None) -> bool:
    """从 ``f`` 取走 ``goal_id`` 并定下任务所属目标，返回 ``issue.goal_id`` 是否变了。

    显式 ``goal_id`` 优先（``null`` = 不挂）；新建时否则继承父任务的目标，再否则数字员工在带目标的运行里建的挂上
    运行的目标。自动挂不挂到已关闭的目标；数字员工给暂停中的目标建任务 → ``goal_paused``。"""
    explicit = "goal_id" in f
    goal_id = f.pop("goal_id", None) or None
    if explicit:
        goal = get_goal(session, str(goal_id), issue.space_id) if goal_id else None
    elif is_create:
        parent = session.get(tm.TeamIssue, f.get("parent_id") or "") if f.get("parent_id") else None
        source = parent.goal_id if parent is not None and parent.space_id == issue.space_id else None
        if source is None and actor_type == ACTOR_EMPLOYEE and run_id:
            run = session.get(tm.TeamRun, run_id)
            source = run.goal_id if run is not None else None
        goal = session.get(tm.TeamGoal, source) if source else None
        if goal is not None and (goal.space_id != issue.space_id or goal.status in CLOSED):
            goal = None
    else:
        return False
    if goal is not None and is_create and actor_type == ACTOR_EMPLOYEE and paused_goal_for(session, goal.id):
        raise TeamConflict(f"goal {goal.title!r} is paused; stop and wait for a human", "goal_paused",
                           data={"goal_id": goal.id})
    new = goal.id if goal is not None else None
    if new == issue.goal_id:
        return False
    issue.goal_id = new
    return True


# ---------------------------------------------------------------------------
# 账本（员工写）
# ---------------------------------------------------------------------------


def current_iteration(session: Session, goal_id: str) -> tm.TeamGoalIteration | None:
    I = tm.TeamGoalIteration
    return session.scalar(select(I).where(I.goal_id == goal_id).order_by(I.seq.desc()).limit(1))


def _ledger_entry(session: Session, goal: tm.TeamGoal, entry_id: Any, kind: str,
                  principals: access.Principals) -> tm.TeamGoalLedgerEntry:
    row = session.get(tm.TeamGoalLedgerEntry, str(entry_id or ""))
    if (row is None or row.goal_id != goal.id or row.kind != kind
            or (row.iteration_id and principals is not None and not _iteration_visible(
                session, session.get(tm.TeamGoalIteration, row.iteration_id), principals))):
        raise TeamNotFound(f"{kind} {entry_id} not found on this goal", "team_goal_ledger_not_found")
    return row


def _item(raw: Any, field: str) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise _bad(f"each item of {field} must be an object", "team_goal_ledger_invalid")
    return raw


def ledger_update(session: Session, goal: tm.TeamGoal, args: dict[str, Any], *, author_type: str,
                  author_id: str, principals: access.Principals = None) -> list[tm.TeamGoalLedgerEntry]:
    """员工写账本：改 / 加里程碑、记尝试、加 / 删事实。返回动过的行。"""
    it = current_iteration(session, goal.id)
    it_id = it.id if it is not None and it.phase != "done" else None
    touched: list[tm.TeamGoalLedgerEntry] = []
    now = iso()
    base = float(session.scalar(select(func.max(tm.TeamGoalLedgerEntry.position)).where(
        tm.TeamGoalLedgerEntry.goal_id == goal.id, tm.TeamGoalLedgerEntry.kind == "milestone")) or 0)
    for raw in args.get("milestones") or []:
        m = _item(raw, "milestones")
        status = m.get("status")
        if status is not None and status not in MILESTONE_STATES:
            raise _bad(f"milestone status must be one of {', '.join(MILESTONE_STATES)}", "team_goal_ledger_invalid")
        parent = m.get("parent_id")
        if parent:
            _ledger_entry(session, goal, parent, "milestone", principals)
        if m.get("id"):
            row = _ledger_entry(session, goal, m["id"], "milestone", principals)
            if "title" in m and str(m["title"] or "").strip():
                row.title = str(m["title"]).strip()[:512]
            if "detail" in m:
                row.detail = str(m["detail"] or "")
            if status is not None:
                row.status = status
            if "parent_id" in m:
                row.parent_id = parent or None
            row.updated_at, row.iteration_id = now, it_id or row.iteration_id
        else:
            if not str(m.get("title") or "").strip():
                raise _bad("a new milestone needs a title", "team_goal_ledger_invalid")
            base += 1
            row = add_ledger(session, goal, "milestone", author_type=author_type, author_id=author_id,
                             iteration_id=it_id, title=m["title"], detail=m.get("detail"), status=status or "todo",
                             parent_id=parent or None, position=base)
        touched.append(row)
    for raw in args.get("attempts") or []:
        a = _item(raw, "attempts")
        if a.get("result") not in ATTEMPT_RESULTS or not str(a.get("title") or "").strip():
            raise _bad(f"each attempt needs a title and a result ({', '.join(ATTEMPT_RESULTS)})",
                       "team_goal_ledger_invalid")
        touched.append(add_ledger(session, goal, "attempt", author_type=author_type, author_id=author_id,
                                  iteration_id=it_id, title=a["title"], detail=a.get("detail"), status=a["result"]))
    for raw in args.get("facts") or []:
        fact = str(raw or "").strip()
        if fact:
            touched.append(add_ledger(session, goal, "fact", author_type=author_type, author_id=author_id,
                                      iteration_id=it_id, title=fact))
    for fid in args.get("remove_fact_ids") or []:
        session.delete(_ledger_entry(session, goal, fid, "fact", principals))
    session.flush()
    _publish_ledger(session, goal, touched, actor_type=author_type, actor_id=author_id)
    return touched


# ---------------------------------------------------------------------------
# 数字员工工具（category goal）
# ---------------------------------------------------------------------------


def on_owner_side(session: Session, goal: tm.TeamGoal, employee_id: str) -> bool:
    """负责人一方：负责人是这名数字员工，或负责小队的 leader / 成员。"""
    if goal.owner_type == ACTOR_EMPLOYEE:
        return goal.owner_id == employee_id
    squad = session.get(tm.TeamSquad, goal.owner_id)
    if squad is None:
        return False
    return squad.leader_id == employee_id or \
        session.get(tm.TeamSquadMember, (squad.id, ACTOR_EMPLOYEE, employee_id)) is not None


def _tool_goal(session: Session, ident: RunIdentity, ref: Any, *, owner_only: bool) -> tm.TeamGoal:
    """员工：只认自己（或所在小队）负责的目标和本次运行的目标；Solo 会话里的人：本团队空间的任何目标（同界面）。"""
    goal_id = str(ref or "").strip() or ident.goal_id
    if not goal_id:
        raise TeamError("goal_id is required (this run has no goal)", "INVALID_ARGS")
    goal = get_goal(session, goal_id, ident.space_id)
    if ident.actor_type == ACTOR_MEMBER:
        return goal
    if on_owner_side(session, goal, ident.employee_id) or (not owner_only and goal.id == ident.goal_id):
        return goal
    raise TeamForbidden("you can only " + ("do this on goals you or your squad own" if owner_only else
                        "work on goals you or your squad own, or the goal of your current run"),
                        "team_goal_forbidden")


_MILESTONE = {"type": "object", "properties": {
    "id": {"type": "string", "description": "Existing milestone to change; leave out to add one"},
    "title": {"type": "string"}, "detail": {"type": "string"},
    "status": {"type": "string", "enum": list(MILESTONE_STATES)}, "parent_id": {"type": "string"}},
    "additionalProperties": False}


_NEXT = {"type": "object", "description": (
    "Owner only, in your iteration: what comes next. Leave out or continue = there is more you can do yourself; "
    "wait = the rest depends on issues in flight, on people (set their issue blocked, naming who must do what) or on "
    "time: give issues and / or until."), "properties": {
    "action": {"type": "string", "enum": list(NEXT_ACTIONS)},
    "issues": {"type": "array", "items": {"type": "string"},
               "description": "Issues (S-12 or id) whose change or reply should wake you"},
    "until": {"type": "string", "description": "When to look again anyway (ISO 8601 date or time), at most 30 days out"},
    "reason": {"type": "string", "description": "One sentence for the humans: why you wait"}},
    "required": ["action"], "additionalProperties": False}


def _owner_iteration(session: Session, goal: tm.TeamGoal, ident: RunIdentity) -> tm.TeamGoalIteration:
    """``next`` 只收负责人自己这一轮（work / restart）的运行。"""
    from awb_cp.team.goal_engine import iteration_runs

    it = current_iteration(session, goal.id)
    if it is None or it.phase == "done" or it.role not in ("work", "restart") or \
            ident.run_id not in iteration_runs(session, it):
        raise TeamError("next is only for the goal owner's own iteration run", "team_goal_next_not_owner")
    return it


def parse_next(session: Session, ctx: TeamContext, ident: RunIdentity, raw: Any) -> dict[str, Any]:
    """负责人交代的下一步 → ``next_json``：任务编号解析成 id。"""
    from awb_cp.team.goal_engine import WAIT_MAX_SECONDS

    if not isinstance(raw, dict) or raw.get("action") not in NEXT_ACTIONS:
        raise _bad(f"next.action must be one of {', '.join(NEXT_ACTIONS)}", "team_goal_next_invalid")
    reason = str(raw.get("reason") or "").strip()[:1000]
    if raw["action"] == "continue":
        return {"action": "continue", "reason": reason}
    issues = list(dict.fromkeys(tl._issue(session, ctx, ident, ref).id  # noqa: SLF001
                                for ref in raw.get("issues") or [] if str(ref).strip()))
    until = None
    if raw.get("until"):
        when = parse_iso(str(raw["until"]))
        if when is None or when <= now_dt() or (when - now_dt()).total_seconds() > WAIT_MAX_SECONDS:
            raise _bad("next.until must be a future time at most 30 days out", "team_goal_next_invalid")
        until = iso(when)
    if not issues and until is None:
        raise _bad("a wait needs the issues you wait on or when to look again (until)", "team_goal_next_invalid")
    return {"action": "wait", "issues": issues[:20], "until": until, "reason": reason}


def register_tools(ctx: TeamContext) -> None:
    p = tl._p  # noqa: SLF001
    goal_ref = p("string", "Goal id; defaults to the goal of your current run")

    def tool(name: str, description: str, props: dict[str, Any], required: tuple[str, ...] = (),
             visible: Any = None) -> Any:
        schema: dict[str, Any] = {"type": "object", "properties": props, "additionalProperties": False}
        if required:
            schema["required"] = list(required)

        def deco(fn: Any) -> Any:
            ctx.tools.register(name, category="goal", description=description, input_schema=schema,
                               visible=visible)(tl._checked(schema, fn))  # noqa: SLF001
            return fn

        return deco

    def person_only(_session: Session, ident: RunIdentity) -> bool:
        """建目标和放行、收尾、回答只给人（Solo 会话）：员工不能自己判自己达成，也不再自己开目标（ADR-0032 删了
        员工建子目标，分活由负责人派任务）。"""
        return ident.actor_type == ACTOR_MEMBER

    def evaluator(session: Session, ident: RunIdentity) -> bool:
        """只在评估运行里出现（目标评估、合并审查）。"""
        run = session.get(tm.TeamRun, ident.run_id) if ident.actor_type == ACTOR_EMPLOYEE and ident.run_id else None
        return run is not None and (run.context_json or {}).get("goal_role") in EVALUATION_ROLES

    def owner_in_goal_run(session: Session, ident: RunIdentity) -> bool:
        """推进目标的工具（记账本、提问、交决策包、提交、停）只给负责人一方、在挂着这个目标的运行里：
        目标下替它干活的别的员工、不挂目标的运行、评估运行都看不到（ADR-0032：员工只在自己负责的目标上记账本、提问、提交）。"""
        if ident.actor_type != ACTOR_EMPLOYEE or not ident.goal_id or evaluator(session, ident):
            return False
        goal = session.get(tm.TeamGoal, ident.goal_id)
        return goal is not None and on_owner_side(session, goal, ident.employee_id)

    def manager(session: Session, ident: RunIdentity, ref: Any) -> tm.TeamGoal:
        goal = _tool_goal(session, ident, ref, owner_only=False)
        _require_manager(goal, ident.employee_id, require_member(session, goal.space_id, ident.employee_id))
        return goal

    def me(ident: RunIdentity) -> dict[str, Any]:
        return {"actor_type": ACTOR_EMPLOYEE, "actor_id": ident.employee_id}

    @tool("goal_list", "Goals you can work on: owned by you or a squad you lead / belong to, plus the goal of your "
          "current run. In a person's session: every goal of the team space.",
          {"status": p("string", "Statuses, comma-separated (running, achieved, cancelled)")})
    def goal_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        G, S, SM = tm.TeamGoal, tm.TeamSquad, tm.TeamSquadMember
        statuses = [s.strip() for s in str(args.get("status") or "").split(",") if s.strip()]
        if ident.actor_type == ACTOR_MEMBER:
            where = [G.space_id == ident.space_id, *([G.status.in_(statuses)] if statuses else [])]
            return {"goals": goal_views(session, list(session.scalars(
                select(G).where(*where).order_by(G.created_at.desc(), G.id))), access.for_identity(session, ident))}
        squads = select(S.id).where(S.space_id == ident.space_id, or_(
            S.leader_id == ident.employee_id,
            S.id.in_(select(SM.squad_id).where(SM.member_type == ACTOR_EMPLOYEE, SM.member_id == ident.employee_id))))
        conds = [G.space_id == ident.space_id, or_(
            (G.owner_type == ACTOR_EMPLOYEE) & (G.owner_id == ident.employee_id),
            (G.owner_type == ACTOR_SQUAD) & G.owner_id.in_(squads), G.id == (ident.goal_id or ""))]
        if statuses:
            conds.append(G.status.in_(statuses))
        return {"goals": goal_views(session, list(session.scalars(select(G).where(*conds).order_by(G.created_at))),
                                     access.for_identity(session, ident))}

    @tool("goal_get", "One goal: its five sections (objective, scope, constraints, done conditions, stop conditions), "
          "the latest evaluation, iterations, the work ledger, what the goal is waiting for, usage, the issue tree "
          "and the timeline. Three consecutive rounds without progress trigger a fresh session; three more "
          "trigger escalation to the proposer.", {"goal_id": goal_ref})
    def goal_get(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return goal_detail(session, _tool_goal(session, ident, args.get("goal_id"), owner_only=False),
                           access.for_identity(session, ident))

    @tool("goal_runs", "Runs (executions) that count toward the goal's usage: the goal's own runs plus runs on its "
          "issues, newest first, each with status, employee, model, token counts and estimated USD breakdown "
          "(null cost_breakdown when the model is unpriced).",
          {"goal_id": goal_ref, "limit": p("integer", "Max runs (default 50)", minimum=1)})
    def goal_runs_tool(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=False)
        return {"runs": goal_runs(session, goal, args.get("limit") or 50, access.for_identity(session, ident))}

    @tool("goal_ledger_update", "Update the goal's work ledger, your memory across iterations. Call it once every "
          "iteration: mark milestones, record what you tried and how it went, and add facts you learned — including "
          "any call you made on your own when something was unclear, and why. As the goal's owner, also say what "
          "comes next (`next`).", {
              "goal_id": goal_ref,
              "milestones": p("array", "Milestones to change (by id) or add", items=_MILESTONE),
              "attempts": p("array", "What you tried this iteration", items={"type": "object", "properties": {
                  "title": {"type": "string"}, "result": {"type": "string", "enum": list(ATTEMPT_RESULTS)},
                  "detail": {"type": "string", "description": "Why it worked or failed"}},
                  "required": ["title", "result"], "additionalProperties": False}),
              "facts": p("array", "Facts and pitfalls worth remembering", items={"type": "string"}),
              "remove_fact_ids": p("array", "Facts that are no longer true", items={"type": "string"}),
              "next": _NEXT}, visible=owner_in_goal_run)
    def goal_ledger_update(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=True)
        if goal.status in CLOSED:
            raise TeamConflict(f"goal is {goal.status}", "team_goal_status_invalid", data={"status": goal.status})
        nxt = None
        if args.get("next") is not None:
            it, nxt = _owner_iteration(session, goal, ident), parse_next(session, ctx_, ident, args["next"])
        rows = ledger_update(session, goal, args, author_type=ACTOR_EMPLOYEE, author_id=ident.employee_id,
                             principals=access.for_identity(session, ident))
        out: dict[str, Any] = {"entries": [ledger_view(session, r) for r in rows]}
        if nxt is not None:
            it.next_json = nxt
            out["next"] = nxt
            out["message"] = ("Noted: the platform starts the next iteration when your issues in flight are done."
                              if nxt["action"] == "continue" else
                              "Noted: you will be woken when what you wait on changes. End your run now.")
        return out

    @tool("goal_question_ask", "Stop the goal and ask the proposer. Only for something you cannot undo, or something "
          "outside the goal's scope or constraints. Anything else you decide yourself: note the call and why in "
          "goal_ledger_update facts, and keep working. The goal is paused until the proposer answers; end your run "
          "right after.", {
              "goal_id": goal_ref, "question": p("string", "The question, with the options you see")},
          ("question",), visible=owner_in_goal_run)
    def goal_question_ask(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=True)
        question = str(args["question"]).strip()
        if not question:
            raise TeamError("question is required", "INVALID_ARGS")
        if goal.status in CLOSED:
            raise TeamConflict(f"goal is {goal.status}", "team_goal_status_invalid", data={"status": goal.status})
        employee = session.get(tm.TeamEmployee, ident.employee_id)
        paused = pause_goal(session, ctx_, goal, "question",
                            {"question": question[:4000], "run_id": ident.run_id, "employee_id": ident.employee_id,
                             "employee_name": employee.name if employee else ""}, **me(ident))
        if not paused:
            return {"paused": bool(goal.paused_at),
                    "message": "The goal is already paused; your question was not sent. Stop now and wait."}
        return {"paused": True, "message": "Question sent to the proposer and the goal is paused. Stop working now; "
                                           "you will be woken with the answer."}

    @tool("goal_escalate", "Only when the platform asks you to (the last step of the escalation ladder): hand the "
          "goal to the proposer with a decision packet. The goal is paused until they answer.", {
              "goal_id": goal_ref, "summary": p("string", "Where the goal stands"),
              "tried": p("string", "What was tried and why it did not work"),
              "options": p("array", "2–3 ways forward", items={"type": "string"}),
              "recommendation": p("string", "Which option you recommend and why"),
              "partial": p("string", "What can be delivered now, if anything")},
          ("summary", "tried", "options", "recommendation"), visible=owner_in_goal_run)
    def goal_escalate(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=True)
        if goal.status != "running":
            raise TeamConflict(f"goal is {goal.status}", "team_goal_status_invalid", data={"status": goal.status})
        options = [str(o).strip()[:500] for o in args["options"] if str(o).strip()][:5]
        detail = {"summary": str(args["summary"])[:4000], "tried": str(args["tried"])[:8000], "options": options,
                  "recommendation": str(args["recommendation"])[:4000], "partial": str(args.get("partial") or "")[:4000],
                  "run_id": ident.run_id}
        pause_goal(session, ctx_, goal, "escalated", detail, **me(ident))
        return {"paused": True, "message": "Decision packet sent; the goal is paused. End your run now."}

    @tool("goal_submit", "You believe the goal is achieved. Only after your completion audit: go through every done "
          "condition, find the evidence that proves it on the current state (files, command output you ran this "
          "iteration, merged branches) and check the scope and constraints were kept. The platform then starts an "
          "independent evaluation; it decides, not you. Uncertain or indirect evidence means not done: keep working "
          "instead.", {"goal_id": goal_ref,
                       "audit": p("string", "Each done condition with the evidence that proves it; scope and "
                                            "constraints kept")}, ("audit",), visible=owner_in_goal_run)
    def goal_submit(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=True)
        if goal.status != "running" or goal.paused_at:
            raise TeamConflict(f"goal is {'paused' if goal.paused_at else goal.status}", "team_goal_status_invalid",
                               data={"status": goal.status})
        audit = str(args["audit"]).strip()
        if not audit:
            raise TeamError("audit is required", "INVALID_ARGS")
        from awb_cp.team.goal_engine import iteration_runs

        it = current_iteration(session, goal.id)
        if it is None or ident.run_id not in iteration_runs(session, it) or it.phase not in ("running", "work"):
            raise TeamConflict("submit from the goal's own iteration run", "team_goal_not_in_iteration")
        it.submission = audit[:20000]
        add_timeline(session, goal, kind="system", author_type=ACTOR_EMPLOYEE, author_id=ident.employee_id,
                     event="submitted", content=audit[:4000], run_id=ident.run_id)
        return {"submitted": True, "message": "Submitted. When the work you started has finished, an independent "
                                              "evaluation checks the goal. End this run now."}

    @tool("goal_stop", "Stop the goal because one of its stop conditions is hit (or would have to be broken to go "
          "on). The goal is paused and the proposer is told; end your run right after.", {
              "goal_id": goal_ref, "condition": p("string", "Which stop condition, as written in the goal"),
              "detail": p("string", "What you found that hits it")}, ("condition", "detail"),
          visible=owner_in_goal_run)
    def goal_stop(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=True)
        if goal.status in CLOSED:
            raise TeamConflict(f"goal is {goal.status}", "team_goal_status_invalid", data={"status": goal.status})
        pause_goal(session, ctx_, goal, "stop_condition",
                   {"condition": str(args["condition"]).strip()[:2000], "detail": str(args["detail"]).strip()[:8000],
                    "run_id": ident.run_id}, **me(ident))
        return {"paused": True, "message": "The goal is stopped and the proposer is told. End your run now."}

    @tool("goal_evaluation_report", "Only in an evaluation run: report your verdict. One item per done condition "
          "(and per scope / constraint you found broken), each with the evidence you checked yourself.", {
              "verdict": p("string", "met: every done condition is proven and nothing in scope / constraints was "
                                     "broken; not_met: anything missing, broken or unproven; stop: a stop condition "
                                     "is hit", enum=list(VERDICTS)),
              "items": p("array", "Per condition", items={"type": "object", "properties": {
                  "condition": {"type": "string"}, "met": {"type": "boolean"},
                  "evidence": {"type": "string", "description": "What you looked at or ran, and what it showed"}},
                  "required": ["condition", "met", "evidence"], "additionalProperties": False}),
              "summary": p("string", "One or two sentences")}, ("verdict", "items", "summary"), visible=evaluator)
    def goal_evaluation_report(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        engine = ctx_.services.get("goal_engine")
        if engine is None:
            raise TeamError("goal engine is not running", "team_goal_engine_unavailable")
        return engine.record_verdict(session, ident, args)

    @tool("goal_create", "Create a goal: an outcome a digital employee or squad works toward on its own, through "
          "issues, until an independent AI evaluation finds every done condition met. It starts right away. Each done "
          "condition may be qualitative (every endpoint reads the cache first) or quantitative (p95 latency under 3 "
          "s in a load test), but must be verifiable; vague wishes (\"noticeably faster\") are judged not met.", {
              "title": p("string", "The objective: what should be true at the end"),
              "description": p("string", "More about the objective"),
              "scope": p("string", "Which files / modules / projects may be changed"),
              "constraints": p("string", "What must not be done (one per line)"),
              "done_when": p("string", "Done conditions, one per line. Each may be qualitative (something is done) "
                                          "or quantitative (a number reaches a threshold), but must say how to verify "
                                          "it: read the code, run a command, read a report. Vague ones are judged "
                                          "not met."),
              "stop_if": p("string", "When to stop and ask instead of going on (one per line)"),
              "owner": p("string", "The digital employee or squad that works on it (name or id)"),
              "token_budget": p("integer", "Token cap for all its runs; omit for no limit. The goal pauses when "
                                           "it is used up", minimum=1),
              "due_date": p("string", "YYYY-MM-DD")},
          ("title", "done_when", "owner"), visible=person_only)
    def goal_create(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        kind, owner_id = tl._resolve_actor(session, ident.space_id, args["owner"])  # noqa: SLF001
        if kind not in (ACTOR_EMPLOYEE, ACTOR_SQUAD):
            raise _bad("owner must be a digital employee or a squad", "team_goal_owner_invalid")
        body = {k: v for k, v in args.items() if k != "owner"}
        body.update(owner_type=kind, owner_id=owner_id)
        goal = create_goal(session, ctx_, space_id=ident.space_id, actor_type=ACTOR_MEMBER, actor_id=ident.employee_id,
                           proposer_id=ident.employee_id, body=body)
        return goal_detail(session, goal, access.for_identity(session, ident))

    @tool("goal_update", "Edit a goal: its sections, owner, token budget or due date (only the fields you give). "
          "Raising the budget past what is used resumes a goal paused on budget by itself; after moving the due date "
          "or picking a new owner, call goal_resume. Changing the done conditions while an evaluation runs restarts "
          "the evaluation against the new ones. Proposer or team-space owner / admin.", {
              "goal_id": goal_ref,
              "title": p("string", "The objective"),
              "description": p("string", "More about the objective"),
              "scope": p("string", "Which files / modules / projects may be changed"),
              "constraints": p("string", "What must not be done (one per line)"),
              "done_when": p("string", "Done conditions, one per line, each saying how to verify it"),
              "stop_if": p("string", "When to stop and ask instead of going on (one per line)"),
              "owner": p("string", "New owner: a digital employee or squad (name or id)"),
              "token_budget": p("integer", "New token cap for all its runs; 0 removes the limit", minimum=0),
              "due_date": p("string", "YYYY-MM-DD; empty string clears it")},
          ("goal_id",), visible=person_only)
    def goal_update(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = manager(session, ident, args["goal_id"])
        body = {k: v for k, v in args.items() if k not in ("goal_id", "owner")}
        if "owner" in args:
            kind, owner_id = tl._resolve_actor(session, ident.space_id, args["owner"])  # noqa: SLF001
            if kind not in (ACTOR_EMPLOYEE, ACTOR_SQUAD):
                raise _bad("owner must be a digital employee or a squad", "team_goal_owner_invalid")
            body.update(owner_type=kind, owner_id=owner_id)
        if body.get("token_budget") == 0:
            body["token_budget"] = None
        update_goal(session, ctx_, goal, body, actor_id=ident.employee_id)
        return goal_detail(session, goal, access.for_identity(session, ident))

    @tool("goal_pause", "Pause a running goal; its owner stops until someone resumes it. Only the evaluation can "
          "mark a goal achieved. Proposer or team-space owner / admin.", {"goal_id": goal_ref}, ("goal_id",),
          visible=person_only)
    def goal_pause(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = manager(session, ident, args["goal_id"])
        manual_pause(session, ctx_, goal, ident.employee_id)
        return goal_view(session, goal)

    @tool("goal_reopen", "Send an achieved goal back to work, with what is still missing. Proposer or team-space "
          "owner / admin.", {"goal_id": goal_ref, "content": p("string", "What is still missing")}, ("goal_id",),
          visible=person_only)
    def goal_reopen(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = manager(session, ident, args["goal_id"])
        reopen_goal(session, ctx_, goal, ident.employee_id, str(args.get("content") or "").strip())
        return goal_view(session, goal)

    @tool("goal_cancel", "Cancel the goal; its owner stops working on it. Proposer or team-space owner / admin.",
          {"goal_id": goal_ref}, ("goal_id",), visible=person_only)
    def goal_cancel(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = manager(session, ident, args["goal_id"])
        cancel_goal(session, ctx_, goal, ident.employee_id)
        return goal_view(session, goal)

    @tool("goal_resume", "Resume a paused goal (budget, deadline, stop condition, evaluation ...). Proposer or "
          "team-space owner / admin.", {"goal_id": goal_ref, "content": p("string", "Note for the owner")}, ("goal_id",),
          visible=person_only)
    def goal_resume(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = manager(session, ident, args["goal_id"])
        resume_goal(session, ctx_, goal, actor_id=ident.employee_id, content=str(args.get("content") or "").strip())
        return goal_view(session, goal)

    @tool("goal_comment", "Leave a note on the goal's timeline. When the goal is paused on a question from its owner, "
          "this note is the answer and the goal continues.", {"goal_id": goal_ref, "content": p("string", "Note")},
          ("goal_id", "content"), visible=person_only)
    def goal_comment(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args["goal_id"], owner_only=False)
        return update_view(session, add_comment(session, ctx_, goal, args["content"], user_id=ident.employee_id))

# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def _csv(value: str | None) -> list[str]:
    return [v.strip() for v in str(value or "").split(",") if v.strip()]


def register(router: APIRouter, ctx: TeamContext) -> None:
    ctx.services["goals"] = sys.modules[__name__]
    register_tools(ctx)
    current_user = user_dependency(ctx)

    def managed(session: Session, goal_id: str, user: dict) -> tm.TeamGoal:
        goal, role = load_goal_for_user(session, goal_id, user["id"])
        _require_manager(goal, user["id"], role)
        return goal

    @router.get("/v1/spaces/{space_id}/goals")
    def list_goals(space_id: str, request: Request, user: dict = Depends(current_user)):
        G, q = tm.TeamGoal, request.query_params
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            conds: list[Any] = [G.space_id == space_id]
            if v := _csv(q.get("status")):
                conds.append(G.status.in_(v))
            if q.get("owner_type"):
                conds.append(G.owner_type == q["owner_type"])
            if q.get("owner_id"):
                conds.append(G.owner_id == q["owner_id"])
            if q.get("project_id"):
                conds.append(G.id.in_(select(tm.TeamIssue.goal_id).where(
                    tm.TeamIssue.space_id == space_id, tm.TeamIssue.project_id == q["project_id"],
                    access.project_reference(space_id, tm.TeamIssue.project_id, access.member(user["id"])))))
            rows = list(session.scalars(select(G).where(*conds).order_by(G.created_at.desc(), G.id)))
            return ok(goal_views(session, rows, access.member(user["id"])))

    @router.post("/v1/spaces/{space_id}/goals")
    def create_goal_route(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            goal = create_goal(session, ctx, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                               proposer_id=user["id"], body=body)
            return ok(goal_detail(session, goal, access.member(user["id"])))

    @router.get("/v1/goals/{goal_id}")
    def get_goal_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = load_goal_for_user(session, goal_id, user["id"])
            return ok(goal_detail(session, goal, access.member(user["id"])))

    @router.get("/v1/goals/{goal_id}/runs")
    def goal_runs_route(goal_id: str, user: dict = Depends(current_user)):
        """目标详情右栏的迷你柱和「运行记录」弹窗：目标用量算进去的全部运行。"""
        with ctx.session() as session:
            goal, _ = load_goal_for_user(session, goal_id, user["id"])
            return ok(goal_runs(session, goal, principals=access.member(user["id"])))

    @router.patch("/v1/goals/{goal_id}")
    def update_goal_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            update_goal(session, ctx, goal, body, actor_id=user["id"])
            return ok(goal_view(session, goal))

    @router.delete("/v1/goals/{goal_id}")
    def delete_goal_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            delete_goal(session, ctx, managed(session, goal_id, user), actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"deleted": True})

    # ---- 状态 ----

    @router.post("/v1/goals/{goal_id}/pause")
    def pause_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            manual_pause(session, ctx, goal, user["id"])
            return ok(goal_view(session, goal))

    @router.post("/v1/goals/{goal_id}/reopen")
    def reopen_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            reopen_goal(session, ctx, goal, user["id"], str(body.get("content") or "").strip())
            return ok(goal_view(session, goal))

    @router.post("/v1/goals/{goal_id}/cancel")
    def cancel_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            cancel_goal(session, ctx, goal, user["id"])
            return ok(goal_view(session, goal))

    @router.post("/v1/goals/{goal_id}/resume")
    def resume_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            resume_goal(session, ctx, goal, actor_id=user["id"], content=str(body.get("content") or "").strip())
            return ok(goal_view(session, goal))

    # ---- 留言 ----

    @router.post("/v1/goals/{goal_id}/comments")
    def comment_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = load_goal_for_user(session, goal_id, user["id"])
            return ok(update_view(session, add_comment(session, ctx, goal, body.get("content"), user_id=user["id"])))
