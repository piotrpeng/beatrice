"""合并进主分支走平台：数字员工 ``merge_request_create`` → 平台用团队空间的 GitLab 连接开 MR →
在目标下的，平台开一次独立评估运行（``goal_role=review_merge``）对照目标五段审这个分支：通过就合并，不通过就不合
（rejected）、把理由记进时间线、叫醒负责人（ADR-0036）；不在任何目标下的只开 MR、交给 GitLab 上的人。

真正拦住员工自己推主分支的是 GitLab 的分支保护：``GET /team/v1/goals/{id}/merge-protection`` 按任务涉及的项目现查
主分支是否受保护、负责人自己的 GitLab 账号（它的 ``GITLAB_TOKEN``）能不能推 / 合并，没生效就如实标出来。
"""

from __future__ import annotations

import logging
from typing import Any
from urllib.parse import quote, urlparse

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm, project_access as access
from awb_cp.team import tools as tl
from awb_cp.team import vcs
from awb_cp.team.core import (
    LONG_TEXT_MAX,
    check_len,
    ACTOR_EMPLOYEE,
    ACTOR_SYSTEM,
    RunIdentity,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamNotFound,
    iso,
    new_id,
    ok,
    publish,
    wake_job,
    user_dependency,
)

OPEN_STATES = ("verifying", "merging", "open")


log = logging.getLogger("awb.cp.team.merge_requests")


def _ident(session: Session, issue: tm.TeamIssue | None) -> str:
    if issue is None:
        return ""
    space = session.get(tm.TeamSpace, issue.space_id)
    return f"{space.issue_prefix}-{issue.number}" if space else str(issue.number)


def mr_view(session: Session, row: tm.TeamMergeRequest) -> dict[str, Any]:
    issue = session.get(tm.TeamIssue, row.issue_id) if row.issue_id else None
    project = session.get(tm.TeamProject, row.project_id)
    employee = session.get(tm.TeamEmployee, row.employee_id)
    return {"id": row.id, "goal_id": row.goal_id, "issue_id": row.issue_id, "issue_identifier": _ident(session, issue),
            "issue_title": issue.title if issue else "", "project_id": row.project_id,
            "project_name": project.title if project else "", "employee_id": row.employee_id,
            "employee_name": employee.name if employee else "", "source_branch": row.source_branch,
            "target_branch": row.target_branch, "title": row.title, "description": row.description,
            "mr_iid": row.mr_iid, "mr_url": row.mr_url, "state": row.state, "error": row.error or "",
            "reason": row.reason or "", "review_run_id": row.review_run_id, "decided_at": row.decided_at, "created_at": row.created_at, "updated_at": row.updated_at}


def goal_merge_requests(session: Session, goal_id: str, principals: access.Principals = None) -> list[dict[str, Any]]:
    rows = session.scalars(select(tm.TeamMergeRequest).where(tm.TeamMergeRequest.goal_id == goal_id)
                           .order_by(tm.TeamMergeRequest.created_at.desc()))
    return [mr_view(session, r) for r in rows if access.allows(session, r.space_id, r.project_id, principals)]


def _git_resource(session: Session, project_id: str | None) -> tm.TeamProjectResource | None:
    from awb_cp.team.projects import project_resources

    if not project_id:
        return None
    return next((r for r in project_resources(session, project_id)
                 if r.kind == "awb" and (r.ref_json or {}).get("source") == "git"), None)


def _connection(session: Session, space_id: str, host: str) -> tm.TeamVcsConnection | None:
    for conn in session.scalars(select(tm.TeamVcsConnection).where(tm.TeamVcsConnection.space_id == space_id)):
        if (urlparse(conn.instance_url).hostname or "").lower() == host:
            return conn
    return None


def _pid(path: str) -> str:
    return quote(path, safe="")


def _target_branch(conn: tm.TeamVcsConnection, repo: str, resource: tm.TeamProjectResource) -> str:
    ref = str((resource.ref_json or {}).get("ref") or "").strip()
    if ref:
        return ref
    data = vcs.gitlab_request(conn.instance_url, conn.access_token, "GET", f"/projects/{_pid(repo)}")
    branch = str((data or {}).get("default_branch") or "") if isinstance(data, dict) else ""
    if not branch:
        raise TeamError(f"GitLab project {repo} has no default branch", "team_merge_request_invalid")
    return branch


def _publish(session: Session, row: tm.TeamMergeRequest, actor_type: str, actor_id: str) -> None:
    if row.state == "verifying":
        wake_job(session, "team-goal-merge-reviews")
    publish(session, "merge_request:updated", {"merge_request": mr_view(session, row)}, space_id=row.space_id,
            actor_type=actor_type, actor_id=actor_id)


def _timeline(session: Session, row: tm.TeamMergeRequest, event: str, content: str, *, actor_type: str,
              actor_id: str, details: dict[str, Any] | None = None) -> None:
    from awb_cp.team.goals import add_timeline

    goal = session.get(tm.TeamGoal, row.goal_id) if row.goal_id else None
    if goal is not None:
        add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id, event=event,
                     content=content, run_id=row.review_run_id if event == "merge_review_failed" else None,
                     details={**(details or {}), "merge_request_id": row.id, "scope_project_ids": [row.project_id]})


def _wake_owner(session: Session, ctx: TeamContext, row: tm.TeamMergeRequest, reason: str, note: str) -> None:
    """记一个目标事件；原因说明已经记在时间线上（``_timeline``），下一轮的提示词会带上。"""
    from awb_cp.team.goals import event

    goal = session.get(tm.TeamGoal, row.goal_id) if row.goal_id else None
    if goal is not None:
        event(session, ctx, goal, reason)


def start_review(session: Session, ctx: TeamContext, row: tm.TeamMergeRequest) -> None:
    """开一次评估运行审这个分支；开不起来（负责人叫不起来）留着 review_run_id 为空，sweep_reviews 再试。"""
    goal = session.get(tm.TeamGoal, row.goal_id) if row.goal_id else None
    engine = ctx.services.get("goal_engine")
    if goal is None or engine is None:
        return
    conn = session.get(tm.TeamVcsConnection, row.connection_id)
    if conn is not None and row.mr_iid:
        try:
            data = vcs.gitlab_request(conn.instance_url, conn.access_token, "GET",
                                      f"/projects/{_pid(row.repo)}/merge_requests/{row.mr_iid}")
        except TeamError as error:  # GitLab 暂时连不上：先不开审查，sweep_reviews 下次再试
            log.warning("merge request %s: cannot read its head before review: %s", row.id, error)
            return
        row.reviewed_sha = str((data or {}).get("sha") or "")
        if not row.reviewed_sha:
            return
    row.review_run_id, row.updated_at = engine.enqueue_evaluation(session, goal, "review_merge",
                                                                  {"merge_request_id": row.id}), iso()


def review_failed_message(source_branch: str, target_branch: str, detail: str) -> tuple[str, dict[str, Any]]:
    """审查没过的时间线句子：(英文原文, details)。原文超长截到 8000，details 的 detail 跟着截。"""
    head = f"{source_branch} → {target_branch}: the review did not pass, not merged.\n"
    text = (head + detail)[:8000]
    return text, {"text": "mergeReviewFailed", "source_branch": source_branch, "target_branch": target_branch,
                  "detail": text[len(head):]}


def review_done(session: Session, ctx: TeamContext, row: tm.TeamMergeRequest, verdict: dict[str, Any]) -> None:
    """审查交了结论：通过就合并；不通过不合并（state=rejected），把理由记进时间线、叫醒负责人。"""
    goal = session.get(tm.TeamGoal, row.goal_id) if row.goal_id else None
    if goal is None or goal.status == "cancelled":
        # 目标取消 / 删了：审查晚到的结论不再合并（和 sweep_reviews 里的口径一样）
        row.state, row.reason, row.decided_at, row.updated_at = "rejected", "The goal was cancelled or deleted.", \
            iso(), iso()
        _publish(session, row, ACTOR_SYSTEM, "")
        return
    if verdict.get("verdict") == "met":
        if not row.reviewed_sha:  # 升级前开的审查没记被审的提交：不能确认审的就是要合的，重审一次
            row.review_run_id = None
            start_review(session, ctx, row)
            return
        merge(session, ctx, row, actor_type=ACTOR_SYSTEM, actor_id="")
        return
    failed = [i for i in verdict.get("items") or [] if not i.get("met")]
    detail = (str(verdict.get("summary") or "") + "\n" + "\n".join(
        f"- {i.get('condition')}: {i.get('evidence')}" for i in failed)).strip()
    row.state, row.reason, row.decided_at, row.updated_at = "rejected", detail[:8000], iso(), iso()
    text, details = review_failed_message(row.source_branch, row.target_branch, detail)
    _timeline(session, row, "merge_review_failed", text, actor_type=ACTOR_SYSTEM, actor_id="", details=details)
    _publish(session, row, ACTOR_SYSTEM, "")
    _wake_owner(session, ctx, row, "merge_review_failed", detail)
    if verdict.get("verdict") == "stop":
        from awb_cp.team.goals import pause_goal

        pause_goal(session, ctx, goal, "stop_condition",
                   {"condition": "found by the merge review", "detail": detail[:8000], "run_id": row.review_run_id})


def sweep_reviews(session: Session, ctx: TeamContext) -> bool:
    """在审的 MR：目标取消 / 删了的不再审；审查运行没开起来的再开；跑完没交结论的按不通过；环境原因没跑成的重开审查。"""
    from awb_cp.team.goal_engine import _follow
    from awb_cp.team.runs import ENV_FAILURES, TERMINAL

    blocked = False
    for row in list(session.scalars(select(tm.TeamMergeRequest).where(tm.TeamMergeRequest.state == "verifying"))):
        goal = session.get(tm.TeamGoal, row.goal_id) if row.goal_id else None
        if goal is None or goal.status == "cancelled":
            row.state, row.reason, row.decided_at, row.updated_at = "rejected", "The goal was cancelled or deleted.", \
                iso(), iso()
            _publish(session, row, ACTOR_SYSTEM, "")
            continue
        # 审查运行失败后自动重试的，跟到最新那次再判（不然重试还在跑就被当成「没交结论」）
        run = _follow(session, row.review_run_id) if row.review_run_id else None
        if run is None:
            start_review(session, ctx, row)
            blocked |= not row.review_run_id
            continue
        if run.status not in TERMINAL:
            continue
        if run.status == "cancelled" or (run.status == "failed" and (run.failure_reason or "") in ENV_FAILURES):
            previous = row.review_run_id
            start_review(session, ctx, row)
            blocked |= not row.review_run_id or row.review_run_id == previous
            continue
        review_done(session, ctx, row, {"verdict": "not_met", "items": [],
                                        "summary": "The review ended without reporting a verdict."})
    return blocked


def _merge_failed(session: Session, ctx: TeamContext, row: tm.TeamMergeRequest, error: TeamError, *,
                  actor_type: str, actor_id: str) -> None:
    row.state, row.error, row.updated_at = "failed", error.message[:2000], iso()
    _timeline(session, row, "merge_failed", f"{row.source_branch} → {row.target_branch}: {error.message}",
              actor_type=actor_type, actor_id=actor_id)
    _publish(session, row, actor_type, actor_id)
    _wake_owner(session, ctx, row, "merge_failed",
                f"Merge request {row.mr_url or row.source_branch} could not be merged: {error.message}")


def merge(session: Session, ctx: TeamContext, row: tm.TeamMergeRequest, *, actor_type: str, actor_id: str) -> None:
    """平台在 GitLab 上合并这个 MR，成败都唤醒负责人：合进去了接着推进或提交达成，没合进去看原因。
    合并带上审过的提交（``sha``），GitLab 核对源分支 head：审完又推了新提交就不合，按新 head 重审。"""
    conn = session.get(tm.TeamVcsConnection, row.connection_id)
    row.state, row.updated_at = "merging", iso()
    try:
        if conn is None:
            raise TeamError("the team space's GitLab connection was removed", "team_vcs_not_connected")
        vcs.gitlab_request(conn.instance_url, conn.access_token, "PUT",
                           f"/projects/{_pid(row.repo)}/merge_requests/{row.mr_iid}/merge",
                           {"should_remove_source_branch": False, "sha": row.reviewed_sha})
    except vcs.GitLabHTTPError as error:
        if error.http_status != 409:
            _merge_failed(session, ctx, row, error, actor_type=actor_type, actor_id=actor_id)
            return
        log.info("merge request %s: source branch moved after review, reviewing again", row.id)
        row.state, row.review_run_id, row.updated_at = "verifying", None, iso()
        start_review(session, ctx, row)
        _publish(session, row, actor_type, actor_id)
        return
    except TeamError as error:
        _merge_failed(session, ctx, row, error, actor_type=actor_type, actor_id=actor_id)
        return
    row.state, row.error, row.updated_at = "merged", "", iso()
    _timeline(session, row, "merged", f"{row.source_branch} → {row.target_branch} ({row.mr_url})",
              actor_type=actor_type, actor_id=actor_id)
    _publish(session, row, actor_type, actor_id)
    _wake_owner(session, ctx, row, "merged",
                f"Merge request {row.mr_url or row.source_branch} was merged into {row.target_branch}.")


def create_merge_request(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]
                         ) -> dict[str, Any]:
    from awb_cp.team.goals import paused_goal_for

    issue_id = str(args.get("issue_id") or ident.issue_id or "")
    issue = session.get(tm.TeamIssue, issue_id) if issue_id else None
    if issue is not None:
        access.require_issue(session, issue, access.for_identity(session, ident))
    if issue is None or issue.space_id != ident.space_id:
        raise TeamNotFound("issue not found; pass issue_id when this run is not on an issue", "team_issue_not_found")
    resource = _git_resource(session, issue.project_id)
    if resource is None:
        raise TeamError("only issues in a project with a Git repository can be merged this way",
                        "team_merge_request_invalid")
    parsed = vcs.git_url_project(str((resource.ref_json or {}).get("git_url") or ""))
    if parsed is None:
        raise TeamError("the project's Git URL is not a GitLab repository address", "team_merge_request_invalid")
    host, repo = parsed
    conn = _connection(session, issue.space_id, host)
    if conn is None:
        raise TeamError(f"this team space has no GitLab connection for {host}; ask an owner to connect it",
                        "team_vcs_not_connected")
    source = str(args.get("source_branch") or "").strip()
    if not source:
        source = session.scalar(select(tm.TeamRun.branch_name).where(
            tm.TeamRun.issue_id == issue.id, tm.TeamRun.employee_id == ident.employee_id,
            tm.TeamRun.branch_name.is_not(None)).order_by(tm.TeamRun.created_at.desc()).limit(1)) or ""
    if not source:
        raise TeamError("no branch of yours for this issue yet; pass source_branch", "team_merge_request_invalid")
    goal_id = issue.goal_id or ident.goal_id
    goal = session.get(tm.TeamGoal, goal_id) if goal_id else None
    if goal is not None and paused_goal_for(session, goal.id) is not None:
        raise TeamConflict("the goal is paused; stop and wait for a human", "goal_paused", data={"goal_id": goal.id})
    existing = session.scalar(select(tm.TeamMergeRequest).where(
        tm.TeamMergeRequest.issue_id == issue.id, tm.TeamMergeRequest.source_branch == source,
        tm.TeamMergeRequest.state.in_(OPEN_STATES)))
    if existing is not None:
        return {**mr_view(session, existing), "message": "A merge request for this branch is already open."}
    try:  # 平台只在运行结束时替员工推分支；运行中开合并请求要它自己先推，不然 GitLab 只回一句看不懂的 400
        vcs.gitlab_request(conn.instance_url, conn.access_token, "GET",
                           f"/projects/{_pid(repo)}/repository/branches/{quote(source, safe='')}")
    except vcs.GitLabHTTPError as error:
        if error.http_status != 404:
            raise
        raise TeamError(f"branch {source} is not on the remote yet. Commit, then run `git push origin HEAD` in your "
                        "checkout before asking to merge: the platform only pushes your branch when the run ends.",
                        "team_merge_request_branch_missing") from error
    target = str(args.get("target_branch") or "").strip() or _target_branch(conn, repo, resource)
    # GitLab 的 MR 标题上限 255：自己给的超长就报错，按任务拼出来的默认标题截掉
    title = check_len(str(args.get("title") or "").strip(), "title", 255) or \
        f"{_ident(session, issue)} {issue.title}"[:255]
    # 先在 GitLab 建 MR、再写库：校验必须在发请求之前，否则写库失败会在 GitLab 留下一个孤儿 MR
    description = check_len(str(args.get("description") or ""), "description", LONG_TEXT_MAX)
    try:
        data = vcs.gitlab_request(conn.instance_url, conn.access_token, "POST", f"/projects/{_pid(repo)}/merge_requests",
                                  {"source_branch": source, "target_branch": target, "title": title,
                                   "description": description})
    except vcs.GitLabHTTPError as error:
        if error.http_status != 409:
            raise
        found = vcs.gitlab_request(
            conn.instance_url, conn.access_token, "GET",
            f"/projects/{_pid(repo)}/merge_requests?state=opened&source_branch={quote(source, safe='')}"
            f"&target_branch={quote(target, safe='')}")
        data = found[0] if isinstance(found, list) and found else None
        if data is None:
            raise
    now = iso()
    row = tm.TeamMergeRequest(
        id=new_id("tmr"), space_id=issue.space_id, goal_id=goal.id if goal else None, issue_id=issue.id,
        project_id=issue.project_id, employee_id=ident.employee_id, run_id=ident.run_id, connection_id=conn.id,
        repo=repo, source_branch=source, target_branch=target, title=title, description=description,
        mr_iid=int((data or {}).get("iid") or 0) or None, mr_url=str((data or {}).get("web_url") or ""),
        state="verifying" if goal is not None else "open", error="", reason="",
        created_at=now, updated_at=now)
    session.add(row)
    session.flush()
    _timeline(session, row, "merge_requested", f"{_ident(session, issue)}: {source} → {target} ({row.mr_url})",
              actor_type=ACTOR_EMPLOYEE, actor_id=ident.employee_id)
    _publish(session, row, ACTOR_EMPLOYEE, ident.employee_id)
    if row.state == "verifying":
        start_review(session, ctx, row)
        return {**mr_view(session, row), "message": "Merge request opened. An independent review now checks your "
                "branch against the goal and the platform merges it if the review passes; you will hear back in a "
                "later iteration. Do not merge it yourself."}
    return {**mr_view(session, row), "message": "Merge request opened in GitLab; humans merge it there."}


# ---------------------------------------------------------------------------
# 主分支保护核对
# ---------------------------------------------------------------------------


def _can(levels: Any, user_id: int, level: int) -> bool:
    for entry in levels or []:
        if not isinstance(entry, dict):
            continue
        if entry.get("user_id") == user_id:
            return True
        need = entry.get("access_level")
        if isinstance(need, int) and need > 0 and level >= need:
            return True
    return False


def merge_protection(session: Session, goal: tm.TeamGoal, principals: access.Principals = None) -> list[dict[str, Any]]:
    from awb_cp.team.goal_engine import owner_target

    ids = list(session.scalars(select(tm.TeamIssue.project_id).where(
        tm.TeamIssue.goal_id == goal.id, tm.TeamIssue.project_id.is_not(None),
        access.project_reference(goal.space_id, tm.TeamIssue.project_id, principals)).distinct()))
    target = owner_target(session, goal)
    employee = session.get(tm.TeamEmployee, target[0]) if target else None
    token = str((employee.custom_env_json or {}).get("GITLAB_TOKEN") or "") if employee else ""
    out = []
    for pid in ids:
        project = session.get(tm.TeamProject, pid)
        item: dict[str, Any] = {"project_id": pid, "project_name": project.title if project else "", "detail": ""}
        resource = _git_resource(session, pid)
        parsed = vcs.git_url_project(str((resource.ref_json or {}).get("git_url") or "")) if resource else None
        conn = _connection(session, goal.space_id, parsed[0]) if parsed else None
        if parsed is None:
            out.append({**item, "state": "not_git", "detail": "no GitLab repository in this project"})
            continue
        if conn is None:
            out.append({**item, "state": "no_connection", "detail": f"no GitLab connection for {parsed[0]}"})
            continue
        repo = parsed[1]
        try:
            branch = _target_branch(conn, repo, resource)
            try:
                prot = vcs.gitlab_request(conn.instance_url, conn.access_token, "GET",
                                          f"/projects/{_pid(repo)}/protected_branches/{quote(branch, safe='')}")
            except vcs.GitLabHTTPError as error:
                if error.http_status != 404:
                    raise
                out.append({**item, "state": "unprotected", "detail": f"{branch} is not a protected branch"})
                continue
            if not token:
                out.append({**item, "state": "unknown",
                            "detail": "the owner has no GITLAB_TOKEN, so its GitLab rights cannot be checked"})
                continue
            me = vcs.gitlab_request(conn.instance_url, token, "GET", "/user")
            uid = int((me or {}).get("id") or 0)
            try:
                member = vcs.gitlab_request(conn.instance_url, conn.access_token, "GET",
                                            f"/projects/{_pid(repo)}/members/all/{uid}")
                level = int((member or {}).get("access_level") or 0)
            except vcs.GitLabHTTPError as error:
                if error.http_status != 404:
                    raise
                level = 0
            prot = prot if isinstance(prot, dict) else {}
            if _can(prot.get("push_access_levels"), uid, level) or _can(prot.get("merge_access_levels"), uid, level):
                out.append({**item, "state": "unprotected",
                            "detail": f"the owner's GitLab account can push or merge to {branch}"})
            else:
                out.append({**item, "state": "protected", "detail": f"{branch} is protected from the owner"})
        except TeamError as error:
            out.append({**item, "state": "unknown", "detail": error.message})
    return out


# ---------------------------------------------------------------------------
# 路由与工具
# ---------------------------------------------------------------------------


def register(router: APIRouter, ctx: TeamContext) -> None:
    from awb_cp.team import goals as g

    current_user = user_dependency(ctx)
    p = tl._p  # noqa: SLF001
    schema = {"type": "object", "additionalProperties": False, "properties": {
        "issue_id": p("string", "Issue whose branch to merge; defaults to the issue of your current run"),
        "source_branch": p("string", "Defaults to your latest branch for that issue"),
        "target_branch": p("string", "Defaults to the project's default branch"),
        "title": p("string", "Merge request title"), "description": p("string", "What changed and why")}}

    def tool(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return create_merge_request(session, tctx, ident, args)

    ctx.tools.register("merge_request_create", category="goal", input_schema=schema, description=(
        "Ask to merge your issue branch into the project's default branch. The platform opens the GitLab merge "
        "request; under a goal, an independent review checks the branch against the goal and the platform merges it "
        "if the review passes. Never merge or push to the default branch yourself."))(tl._checked(schema, tool))  # noqa: SLF001

    @router.get("/v1/goals/{goal_id}/merge-protection")
    def protection_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = g.load_goal_for_user(session, goal_id, user["id"])
            return ok(merge_protection(session, goal, access.member(user["id"])))
