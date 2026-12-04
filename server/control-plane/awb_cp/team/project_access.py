"""项目可见性，供 HTTP、工具、查询及运行入口复用。"""

from __future__ import annotations

from typing import Any, Callable

from sqlalchemy import and_, exists, false, or_, select, true
from sqlalchemy.orm import Session, load_only

from awb_common.store.types import is_team_chat_workspace
from awb_cp.team import models as tm
from awb_cp.team.core import (
    ACTOR_EMPLOYEE, ACTOR_MEMBER, ROLE_GUEST, RunIdentity, TeamNotFound, can_view_employee, unblock_issue_ids,
)

WORKSPACE = "workspace"
PRIVATE = "private"

# None 只用于受信任的后台内部操作。空元组代表无用户授权的运行，只能访问公开项目。
Principals = tuple[str, ...] | None


def member(user_id: str) -> tuple[str, ...]:
    return (user_id,)


def for_run(session: Session, run: tm.TeamRun) -> tuple[str, ...]:
    employee = session.get(tm.TeamEmployee, run.employee_id)
    if employee is None or employee.archived_at or employee.deleted_at or not employee.owner_id:
        return ()
    return employee_principals(employee, run.originator_user_id)


def for_actor(session: Session, actor_type: str, actor_id: str, run_id: str | None = None) -> Principals:
    if actor_type == ACTOR_MEMBER:
        return member(actor_id)
    if actor_type == ACTOR_EMPLOYEE:
        run = session.get(tm.TeamRun, run_id) if run_id else None
        return for_runtime(session, run) if run and run.employee_id == actor_id else ()
    return None


class ProjectRunMembers(tuple):
    """A project-bound tool call carries both the member checks and its dispatch-time project."""

    def __new__(cls, members: tuple[str, ...], project_id: str):
        scoped = super().__new__(cls, members)
        scoped.project_id = project_id
        return scoped


def for_identity(session: Session, ident: RunIdentity) -> Principals:
    if ident.actor_type != ACTOR_EMPLOYEE or not ident.run_id:
        return for_actor(session, ident.actor_type, ident.employee_id, ident.run_id)
    run = session.get(tm.TeamRun, ident.run_id)
    if run is None or run.employee_id != ident.employee_id:
        raise TeamNotFound("run not found", "team_run_not_found")
    return for_runtime(session, run)


def for_runtime(session: Session, run: tm.TeamRun) -> Principals:
    members = for_run(session, run)
    project_id = (run.context_json or {}).get("runtime_project_id")
    return ProjectRunMembers(members, project_id) if project_id else members


def predicate(principals: Principals, project: Any = tm.TeamProject) -> Any:
    if principals is None:
        return true()
    M, S = tm.TeamProjectMember, tm.TeamMember
    membership = [
        exists(select(M.user_id).where(
            M.project_id == project.id, M.space_id == project.space_id, M.user_id == user_id,
            exists(select(S.user_id).where(S.space_id == M.space_id, S.user_id == M.user_id)),
        )).correlate(project)
        for user_id in principals
    ]
    guests = [exists(select(S.user_id).where(S.space_id == project.space_id, S.user_id == user_id,
                                               S.role == ROLE_GUEST)).correlate(project)
              for user_id in principals]
    project_scope = project.id == principals.project_id if isinstance(principals, ProjectRunMembers) else true()
    return and_(project_scope, or_(project.visibility == WORKSPACE, and_(*membership) if membership else false()),
                *(~guest for guest in guests))


def project_reference(space_id: str, project_id: Any, principals: Principals) -> Any:
    """项目为空的任务仍可见。此条件放在分页、聚合和预取之前。"""
    if principals is None:
        return true()
    P = tm.TeamProject
    allowed = select(P.id).where(P.space_id == space_id, predicate(principals)).correlate(None)
    if isinstance(principals, ProjectRunMembers):
        return project_id.in_(allowed)
    member_rows = select(tm.TeamMember.user_id).where(
        tm.TeamMember.space_id == space_id, tm.TeamMember.role == ROLE_GUEST, tm.TeamMember.user_id.in_(principals)
    ).correlate(None)
    return or_(and_(project_id.is_(None), ~exists(member_rows)), project_id.in_(allowed))


def issue_reference(space_id: str, issue_id: Any, principals: Principals) -> Any:
    if principals is None:
        return true()
    I = tm.TeamIssue
    allowed = select(I.id).where(I.space_id == space_id, project_reference(space_id, I.project_id, principals)).correlate(None)
    return or_(issue_id.is_(None), issue_id.in_(allowed))


def project_visible(session: Session, project: tm.TeamProject, principals: Principals) -> bool:
    if principals is None:
        return True
    if any((member := session.get(tm.TeamMember, (project.space_id, user_id))) and member.role == ROLE_GUEST
           for user_id in principals):
        return False
    if isinstance(principals, ProjectRunMembers) and project.id != principals.project_id:
        return False
    if project.visibility == WORKSPACE:
        return True
    return bool(principals) and all(
        session.get(tm.TeamMember, (project.space_id, user_id)) is not None
        and session.get(tm.TeamProjectMember, (project.id, user_id)) is not None
        for user_id in principals
    )


def allows(session: Session, space_id: str, project_id: str | None, principals: Principals) -> bool:
    if principals is None:
        return True
    if project_id is None:
        if isinstance(principals, ProjectRunMembers):
            return False
        return not any((member := session.get(tm.TeamMember, (space_id, user_id))) and member.role == ROLE_GUEST
                       for user_id in principals)
    project = session.get(tm.TeamProject, project_id)
    return project is not None and project.space_id == space_id and project_visible(session, project, principals)


def require_project(session: Session, project: tm.TeamProject, principals: Principals) -> None:
    if not project_visible(session, project, principals):
        raise TeamNotFound("project not found", "team_project_not_found")


def require_issue(session: Session, issue: tm.TeamIssue, principals: Principals) -> None:
    if not allows(session, issue.space_id, issue.project_id, principals):
        raise TeamNotFound("issue not found", "team_issue_not_found")


def require_resource(session: Session, resource: tm.TeamProjectResource, principals: Principals,
                     code: str = "team_project_resource_not_found") -> None:
    if not allows(session, resource.space_id, resource.project_id, principals):
        raise TeamNotFound("project resource not found", code)


def employee_principals(employee: tm.TeamEmployee, originator: str | None) -> tuple[str, ...]:
    return tuple(dict.fromkeys((originator or employee.owner_id, employee.owner_id))) if employee.owner_id else ()


def chat_project(session: Session, chat: tm.TeamChat | None, principals: Principals) -> str | None:
    if chat is None or chat.project_id is None:
        return None
    bound = (*principals, chat.user_id) if principals else ()
    return chat.project_id if allows(session, chat.space_id, chat.project_id, bound) else None


def run_projects(session: Session, run: tm.TeamRun) -> set[str]:
    """运行可能读取所在项目、父任务项目，以及派发时已注入的项目。"""
    context = run.context_json or {}
    projects = set(context.get("access_project_ids") or ())
    dispatch = context.get("chat_dispatch") or {}
    if project_id := (dispatch.get("workspace") or {}).get("project_id"):
        projects.add(project_id)
    if run.issue_id:
        issue = session.get(tm.TeamIssue, run.issue_id)
        if issue and issue.project_id:
            projects.add(issue.project_id)
    if run.autopilot_run_id:
        record = session.get(tm.TeamAutopilotRun, run.autopilot_run_id)
        autopilot = session.get(tm.TeamAutopilot, record.autopilot_id) if record else None
        if record and isinstance(record.project_scope_json, list):
            projects.update(record.project_scope_json)
        if autopilot and autopilot.project_id:
            projects.add(autopilot.project_id)
    if run.kind == "goal" and context.get("goal_role") == "review_merge":
        mr_id = context.get("merge_request_id")
        mr = session.get(tm.TeamMergeRequest, mr_id) if isinstance(mr_id, str) and mr_id else None
        if mr is not None and mr.space_id == run.space_id:
            projects.add(mr.project_id)
    if run.kind == "quick_create":
        parent_id = context.get("parent_issue_id")
        parent = session.get(tm.TeamIssue, parent_id) if parent_id else None
        projects.update(project_id for project_id in (context.get("project_id"), parent.project_id if parent else None)
                        if project_id)
    return projects


def hidden_projects(session: Session, space_id: str, principals: Principals) -> set[str]:
    P = tm.TeamProject
    return set(session.scalars(select(P.id).where(P.space_id == space_id, ~predicate(principals))))


def allows_run(session: Session, run: tm.TeamRun, principals: Principals) -> bool:
    return all(allows(session, run.space_id, project_id, principals) for project_id in run_projects(session, run))


def require_run(session: Session, run: tm.TeamRun, principals: Principals) -> None:
    if not allows_run(session, run, principals):
        raise TeamNotFound("run not found", "team_run_not_found")


def blob_projects(session: Session, blob: tm.TeamBlob) -> set[str]:
    projects = {blob.project_id} if blob.project_id else set()
    A, I = tm.TeamAttachment, tm.TeamIssue
    projects.update(session.scalars(select(I.project_id).join(A, A.issue_id == I.id)
                                   .where(A.blob_id == blob.id, I.project_id.is_not(None)).distinct()))
    if blob.run_id and (run := session.get(tm.TeamRun, blob.run_id)) is not None:
        projects.update(run_projects(session, run))
    return projects


def allows_blob(session: Session, blob: tm.TeamBlob, principals: Principals, *,
                chat_user_id: str | None = None, upload_user_id: str | None = None,
                chat_run: tm.TeamRun | None = None) -> bool:
    """私聊附件和项目权限取交集，未挂接的用户上传只对上传者开放。"""
    run = session.get(tm.TeamRun, blob.run_id) if blob.run_id else None
    A, M, C = tm.TeamAttachment, tm.TeamChatMessage, tm.TeamChat
    shared = bool(blob.project_id or session.scalar(
        select(A.id).where(A.blob_id == blob.id, A.issue_id.is_not(None)).limit(1)
    ))
    chat_ids = set() if shared else set(session.scalars(
        select(M.chat_id).join(A, A.chat_message_id == M.id).where(A.blob_id == blob.id).distinct()
    ))
    if run and run.chat_id:
        source = session.get(C, run.chat_id)
        if source is not None:
            chat_ids.add(source.id)
        elif not chat_ids:
            return False
    if chat_ids:
        if not chat_user_id or (chat_run is not None and chat_run.chat_id not in chat_ids):
            return False
        for chat_id in chat_ids:
            chat = session.get(C, chat_id)
            if chat is None or chat.user_id != chat_user_id:
                return False
            employee = session.get(tm.TeamEmployee, chat.employee_id)
            if employee is None or not can_view_employee(session, employee, chat_user_id):
                return False
    elif blob.run_id and run is None and not shared:
        return False
    elif blob.created_by_type == ACTOR_MEMBER and not shared:
        uploader = upload_user_id or (principals[0] if principals and len(principals) == 1 else None)
        if uploader != blob.created_by_id:
            return False
    return all(allows(session, blob.space_id, project_id, principals) for project_id in blob_projects(session, blob))


def private_workspace_scope(session: Session, employee_id: str) -> tuple[frozenset[str], bool]:
    """历史私聊可能用过项目目录。文件留在原处供会话恢复，管理工位排除这些目录。"""
    legacy = set()
    svn = False
    runs = session.scalars(select(tm.TeamRun).options(
        load_only(tm.TeamRun.work_dir, tm.TeamRun.context_json, tm.TeamRun.lock_key)
    ).where(tm.TeamRun.employee_id == employee_id, tm.TeamRun.chat_id.is_not(None)))
    for run in runs:
        context = run.context_json or {}
        spec = (context.get("chat_dispatch") or {}).get("workspace") or {}
        name = spec.get("workspace")
        if name and not is_team_chat_workspace(name):
            legacy.add(name)
        parts = str(run.work_dir or "").split("/workspaces/", 1)
        if len(parts) == 2:
            name = parts[1].split("/", 1)[0]
            if name and not is_team_chat_workspace(name):
                legacy.add(name)
        if spec.get("type") == "svn" or (run.lock_key or "").startswith("svn:") or context.get("svn"):
            svn = True
    return frozenset(legacy), svn


def legacy_chat_memory(session: Session, employee_id: str, scope: str) -> bool:
    """旧私聊跟任务共用的记忆分区没有条目级来源，留存但退出任务的提示上下文。"""
    R = tm.TeamRun
    memory_key = R.context_json["chat_dispatch"]["memory"]["scope_key"].as_string()
    if scope == "ssh:awb:awb://team-scratch":
        match = or_(memory_key == scope, and_(memory_key.is_(None), R.work_dir.like("%/workspaces/team-chat-%")))
    else:
        match = memory_key == scope
    return bool(session.scalar(select(R.id).where(
        R.employee_id == employee_id, R.chat_id.is_not(None), R.started_at.is_not(None), match
    ).limit(1)))


def public_workspace_name(original: str, blocked: frozenset[str]) -> str:
    # 旧目录可能留有私聊草稿，普通任务从项目的共享版本重新建立工作副本。
    while original in blocked:
        original += "-tasks"
    return original


def chat_creator_for_run(session: Session, run: tm.TeamRun | None) -> str | None:
    chat = session.get(tm.TeamChat, run.chat_id) if run and run.chat_id else None
    return chat.user_id if chat else None


def _issue_project(session: Session, issue_id: Any) -> str | None:
    issue = session.get(tm.TeamIssue, issue_id) if isinstance(issue_id, str) and issue_id else None
    return issue.project_id if issue else None


_DUPLICATE_ACTIVITY_REFS = {
    "duplicate_marked": "original", "duplicate_unmarked": "original",
    "duplicate_added": "duplicate", "duplicate_removed": "duplicate",
}


def redact_activity_references(
    action: str, details: dict[str, Any], visible: Callable[[str], bool],
) -> dict[str, Any]:
    if action == "blocked_on":
        return redact_unblock_links(details, visible) or {}
    if (prefix := _DUPLICATE_ACTIVITY_REFS.get(action)) is None:
        return details
    ref = details.get(f"{prefix}_id")
    if isinstance(ref, str) and ref and visible(ref):
        return details
    return {key: value for key, value in details.items() if key not in (f"{prefix}_id", f"{prefix}_identifier")}


def activity_projects(session: Session, action: str, details: dict[str, Any]) -> set[str]:
    projects = set(details.get("scope_project_ids") or ())
    if action == "project_changed":
        projects.update(pid for key in ("from", "to") if (pid := details.get(key)))
    issue_ids = [details.get(key) for key in ("original_id", "duplicate_id", "issue_id")]
    if action == "parent_changed":
        issue_ids.extend(details.get(key) for key in ("from", "to"))
    projects.update(pid for iid in issue_ids if (pid := _issue_project(session, iid)))
    return projects


def activity_visible(session: Session, space_id: str, action: str, details: dict[str, Any], principals: Principals) -> bool:
    return all(allows(session, space_id, pid, principals) for pid in activity_projects(session, action, details))


def _event_projects(session: Session, event_type: str, payload: dict[str, Any]) -> set[str]:
    projects: set[str] = set()
    if event_type == "activity:created" and isinstance(payload.get("entry"), dict):
        activity = payload["entry"]
        action = activity.get("action") or ""
        details = redact_activity_references(action, activity.get("details") or {}, lambda _ref: False)
        projects.update(activity_projects(session, action, details))
    for view in (payload, payload.get("details"), payload.get("issue"), payload.get("resource"),
                 payload.get("merge_request"), payload.get("item"), payload.get("autopilot")):
        if not isinstance(view, dict):
            continue
        if isinstance(project_id := view.get("project_id"), str) and project_id:
            projects.add(project_id)
        if project_id := _issue_project(session, view.get("issue_id")):
            projects.add(project_id)
        details = view.get("details")
        if isinstance(details, dict):
            if isinstance(project_id := details.get("project_id"), str) and project_id:
                projects.add(project_id)
            projects.update(pid for pid in (details.get("scope_project_ids") or []) if isinstance(pid, str))
    project = payload.get("project")
    if isinstance(project, dict) and project.get("id"):
        projects.add(project["id"])
    for issue_id in payload.get("linked_issue_ids") or []:
        if project_id := _issue_project(session, issue_id):
            projects.add(project_id)
    if event_type == "pull_request:updated" and isinstance(pr_view := payload.get("pull_request"), dict):
        from awb_cp.team.vcs import pull_request_projects

        if (pr_id := pr_view.get("id")) and (pr := session.get(tm.TeamPullRequest, pr_id)):
            projects.update(pull_request_projects(session, pr))
    if event_type == "display:changed":
        if payload.get("kind") == "team_projects" and payload.get("id"):
            projects.add(payload["id"])
        if payload.get("kind") == "team_issues":
            if project_id := _issue_project(session, payload.get("id")):
                projects.add(project_id)
    if event_type.startswith(("run:", "supplement:")):
        run_id = payload.get("run_id") or (payload.get("id") if event_type.startswith("run:") else None)
        run = session.get(tm.TeamRun, run_id) if run_id else None
        if run:
            projects.update(run_projects(session, run))
    if event_type.startswith("autopilot:") and (ap_id := payload.get("autopilot_id")):
        ap = session.get(tm.TeamAutopilot, ap_id)
        if ap and ap.project_id:
            projects.add(ap.project_id)
    return projects


def restricted_run(view: dict[str, Any]) -> dict[str, Any]:
    """保留工作负载行。任务、项目、调用内容和结果均不进入受限运行。"""
    fields = ("id", "space_id", "employee_id", "kind", "status", "priority", "attempt", "max_attempts",
              "created_at", "dispatched_at", "started_at", "completed_at", "usage")
    return {**{field: view[field] for field in fields if field in view}, "restricted": True}


def redact_unblock_links(unblock: dict[str, Any], visible_issue: Callable[[str], bool]) -> dict[str, Any] | None:
    if "issues" in unblock:
        visible = [row for row in unblock["issues"] if visible_issue(row["issue_id"])]
        return {"issues": visible} if visible else None
    if ids := unblock_issue_ids(unblock):
        if not all(visible_issue(issue_id) for issue_id in ids):
            return None
    return unblock


def redact_issue_links(view: dict[str, Any], visible_issue: Any) -> dict[str, Any]:
    hidden = {}
    for field in ("parent_id", "duplicate_of_issue_id"):
        if (issue_id := view.get(field)) and not visible_issue(issue_id):
            hidden[field] = None
            if field == "duplicate_of_issue_id" and "duplicate_of" in view:
                hidden["duplicate_of"] = None
    for field in ("unblock", "unblock_json"):
        unblock = view.get(field)
        if isinstance(unblock, dict):
            hidden[field] = redact_unblock_links(unblock, visible_issue)
    return {**view, **hidden} if hidden else view


_RUN_STATUS_EVENTS = frozenset({"run:queued", "run:dispatched", "run:running", "run:waiting_local_directory",
                               "run:completed", "run:failed", "run:cancelled"})


def _redact_event_activity(event: dict[str, Any], visible: Callable[[str], bool]) -> dict[str, Any]:
    if event["type"] != "activity:created":
        return event
    payload = event["payload"]
    entry = payload.get("entry")
    if not isinstance(entry, dict):
        return event
    if entry.get("action") not in (*_DUPLICATE_ACTIVITY_REFS, "blocked_on"):
        return event
    details = redact_activity_references(entry["action"], entry.get("details") or {}, visible)
    return {**event, "payload": {**payload, "entry": {**entry, "details": details}}}


def events_for_delivery(session: Session, events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """事务内解析受众，提交后再推。无名单的私有项目没有内容接收者。"""
    P, M, S = tm.TeamProject, tm.TeamProjectMember, tm.TeamMember
    spaces = {value for event in events if (value := event["space_id"])}
    if not spaces:
        return events
    private: dict[str, set[str]] = {}
    rows = session.execute(select(P.id, S.user_id).outerjoin(M, (M.project_id == P.id) & (M.space_id == P.space_id))
                           .outerjoin(S, (S.space_id == P.space_id) & (S.user_id == M.user_id))
                           .where(P.space_id.in_(spaces), P.visibility == PRIVATE))
    for pid, uid in rows:
        current = private.setdefault(pid, set())
        if uid:
            current.add(uid)
    def existing_issue(issue_id: str) -> bool:
        return session.get(tm.TeamIssue, issue_id) is not None

    events = [_redact_event_activity(event, existing_issue) for event in events]
    for event in events:
        for project_id, members in event.get("_deleted_projects", {}).items():
            private[project_id] = set(members)
    guest_rows = list(session.scalars(select(S).where(S.space_id.in_(spaces), S.role == ROLE_GUEST)))
    guest_changes = set()
    if guest_rows:
        for raw in events:
            kind = raw["type"]
            space_id, payload = raw["space_id"], raw["payload"]
            if kind == "project_access:changed" and raw.get("user_id"):
                if any(g.space_id == space_id and g.user_id == raw["user_id"] for g in guest_rows):
                    guest_changes.add((space_id, raw["user_id"]))
            if not (kind.startswith(("issue:", "comment:", "project:", "reaction:"))
                    or kind in ("run:running", "run:completed", "run:failed", "run:cancelled", "run:waiting")):
                continue
            project_ids = _event_projects(session, kind, payload)
            project_ids.update(raw.get("_project_ids") or ())
            project_ids.update((raw.get("_deleted_projects") or {}).keys())
            if isinstance(previous := payload.get("prev"), dict):
                project_ids.add(previous.get("project_id"))
            for guest in guest_rows:
                if guest.space_id == space_id and any(
                        pid not in private or guest.user_id in private[pid]
                        for pid in project_ids.intersection(guest.guest_project_ids or [])
                ):
                    guest_changes.add((space_id, guest.user_id))
    events.extend({"type": "guest:scope_changed", "space_id": space_id, "user_id": uid, "payload": {}}
                  for space_id, uid in sorted(guest_changes))
    if not private:
        return [{key: value for key, value in event.items() if not key.startswith("_")} for event in events]

    def visible_issue(uid: str, issue_id: Any) -> bool:
        project_id = _issue_project(session, issue_id)
        return project_id not in private or uid in private[project_id]

    def recipients(space_id: str) -> set[str]:
        if space_id not in members_by_space:
            members_by_space[space_id] = set(session.scalars(select(S.user_id).where(S.space_id == space_id)))
        return members_by_space[space_id]

    members_by_space: dict[str, set[str]] = {}
    output = []
    for raw in events:
        event = {key: value for key, value in raw.items() if not key.startswith("_")}
        event_type, space_id, payload = event["type"], event["space_id"], event["payload"]
        if not space_id:
            output.append(event)
            continue
        ids = _event_projects(session, event_type, payload)
        ids.update(raw.get("_project_ids") or ())
        scopes = [private[project_id] for project_id in ids if project_id in private]
        # 旧项目的位置、属性和关联不得随移动广播给原本无权的人。
        views = {key: payload[key] for key in ("issue", "prev") if isinstance(payload.get(key), dict)}
        needs_projection = any(
            ((pid := view.get("project_id")) and pid in private)
            or any(_issue_project(session, view.get(field)) in private for field in ("parent_id", "duplicate_of_issue_id"))
            or any(_issue_project(session, ref) in private
                   for field in ("unblock", "unblock_json") for ref in unblock_issue_ids(view.get(field)))
            for view in views.values()
        )
        if event_type == "activity:created" and isinstance(entry := payload.get("entry"), dict):
            if prefix := _DUPLICATE_ACTIVITY_REFS.get(entry.get("action")):
                ref = (entry.get("details") or {}).get(f"{prefix}_id")
                needs_projection |= _issue_project(session, ref) in private
            if entry.get("action") == "blocked_on":
                needs_projection |= any(_issue_project(session, ref) in private or not existing_issue(ref)
                                        for ref in unblock_issue_ids(entry.get("details")))
        if not scopes and not needs_projection:
            output.append(event)
            continue
        audience = set.intersection(*scopes) if scopes else recipients(space_id)
        if target := event["user_id"]:
            audience = audience & {target}
        elif event_type in _RUN_STATUS_EVENTS and scopes:
            for uid in sorted(recipients(space_id) - audience):
                output.append({**event, "user_id": uid, "payload": restricted_run(payload)})
        for uid in sorted(audience):
            projected = dict(payload)
            for key, view in views.items():
                if key == "prev" and (pid := view.get("project_id")) in private and uid not in private[pid]:
                    projected.pop("prev", None)
                else:
                    projected[key] = redact_issue_links(view, lambda issue_id: visible_issue(uid, issue_id))
            output.append(_redact_event_activity(
                {**event, "user_id": uid, "payload": projected}, lambda ref: visible_issue(uid, ref),
            ))
    return output
