"""Project-scoped collaboration for guests, with a dedicated read projection."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends, Query
from sqlalchemy import or_, select, update
from sqlalchemy.orm import Session

from awb_cp import models as cm
from awb_cp.team import comments, inbox, models as tm, project_access as access, projects as project_api, spaces
from awb_cp.team.core import (
    ACTOR_MEMBER, ROLE_GUEST, ROLE_OWNER, USER_KIND_HUMAN, RunIdentity, TeamContext,
    TeamError, TeamForbidden, TeamNotFound, check_revision, display_name, insert_if_absent, iso, ok, publish, require_admin,
    user_dependency,
)
from awb_cp.team.issues import identifier
from awb_cp.team.project_progress import project_progress
from awb_cp.team.triggers import parse_mentions

MAX_PROJECTS = 100
MAX_COMMENT_CHARS = 10000


def _membership(session: Session, space_id: str, user_id: str, *, lock: bool = False) -> tm.TeamMember:
    row = session.get(tm.TeamMember, (space_id, user_id), with_for_update=lock, populate_existing=lock)
    if row is None or row.role != ROLE_GUEST:
        raise TeamNotFound("guest workspace not found", "team_space_not_found")
    return row


def can_access_project(session: Session, membership: tm.TeamMember, project: tm.TeamProject) -> bool:
    if project.space_id != membership.space_id or project.id not in (membership.guest_project_ids or []):
        return False
    return project.visibility != access.PRIVATE or session.get(tm.TeamProjectMember, (project.id, membership.user_id)) is not None


def _projects(session: Session, member: tm.TeamMember) -> list[tm.TeamProject]:
    ids = member.guest_project_ids or []
    if not ids:
        return []
    rows = session.scalars(select(tm.TeamProject).where(tm.TeamProject.space_id == member.space_id, tm.TeamProject.id.in_(ids))
                           .order_by(tm.TeamProject.title, tm.TeamProject.id))
    return [row for row in rows if can_access_project(session, member, row)]


def _project(session: Session, member: tm.TeamMember, project_id: str) -> tm.TeamProject:
    row = session.get(tm.TeamProject, project_id)
    if not row or not can_access_project(session, member, row):
        raise TeamNotFound("project not found", "team_project_not_found")
    return row


def progress_for_guest(session: Session, member: tm.TeamMember, project_id: str) -> dict[str, Any]:
    progress = project_progress(session, _project(session, member, project_id))
    return {key: value for key, value in progress.items() if key not in ("assignees", "labels")}


def activity_for_guest(session: Session, member: tm.TeamMember, project_id: str, before: str | None) -> dict[str, Any]:
    project = _project(session, member, project_id)
    activity = project_api.project_activity(session, project, access.member(member.user_id), before,
                                            visible_project_ids={row.id for row in _projects(session, member)})
    for entry in activity["entries"]:
        actor_id, actor_type = entry.pop("actor_id"), entry.pop("actor_type")
        entry["author"] = display_name(session, actor_id) if actor_type == ACTOR_MEMBER else ""
        entry.pop("details")
    return activity


def _issue(session: Session, member: tm.TeamMember, issue_id: str, *, lock: bool = False) -> tm.TeamIssue:
    row = session.get(tm.TeamIssue, issue_id, with_for_update=lock, populate_existing=lock)
    project = session.get(tm.TeamProject, row.project_id) if row and row.project_id else None
    if not project or not can_access_project(session, member, project):
        raise TeamNotFound("issue not found", "team_issue_not_found")
    return row


def _issue_view(session: Session, row: tm.TeamIssue) -> dict[str, Any]:
    return {"id": row.id, "identifier": identifier(session, row), "title": row.title,
            "status": row.status, "project_id": row.project_id, "updated_at": row.updated_at}


def _comment_views(session: Session, member: tm.TeamMember,
                   entries: list[tm.TeamComment]) -> list[dict[str, Any]]:
    result = []
    for row, view in zip(entries, comments.comment_views(session, entries)):
        employee = session.get(tm.TeamEmployee, row.author_id) if row.author_type == "employee" else None
        name = employee.name if employee and employee.space_id == member.space_id else display_name(session, row.author_id)
        reactions: dict[str, dict[str, Any]] = {}
        for reaction in view["reactions"]:
            entry = reactions.setdefault(reaction["emoji"], {"emoji": reaction["emoji"], "count": 0, "mine": False})
            entry["count"] += 1
            entry["mine"] |= reaction["actor_type"] == ACTOR_MEMBER and reaction["actor_id"] == member.user_id
        result.append({"id": row.id, "content": row.content, "author": name, "created_at": row.created_at,
                       "parent_id": row.parent_id, "deleted": bool(row.deleted_at), "revision": row.revision,
                       "mine": row.author_type == ACTOR_MEMBER and row.author_id == member.user_id,
                       "reactions": list(reactions.values()),
                       "attachments": [{key: blob[key] for key in ("id", "blob_id", "filename", "size_bytes")}
                                       for blob in view["attachments"]]})
    return result


def projects(session: Session, member: tm.TeamMember) -> list[dict[str, Any]]:
    return [{"id": row.id, "title": row.title, "description": row.description, "status": row.status}
            for row in _projects(session, member)]


def issues(session: Session, member: tm.TeamMember, project_id: str = "", query: str = "", participating: bool = False) -> list[dict[str, Any]]:
    if len(query) > 256:
        raise TeamError("query is too long", "team_guest_invalid")
    ids = [p.id for p in _projects(session, member) if not project_id or p.id == project_id]
    I = tm.TeamIssue
    stmt = select(I).where(I.space_id == member.space_id, I.project_id.in_(ids), I.archived_at.is_(None))
    if participating:
        C = tm.TeamComment
        authored = select(C.issue_id).where(C.author_type == ACTOR_MEMBER, C.author_id == member.user_id,
                                            C.type == "comment", C.deleted_at.is_(None))
        stmt = stmt.where(or_(
            I.id.in_(authored),
            (I.creator_type == ACTOR_MEMBER) & (I.creator_id == member.user_id),
            (I.assignee_type == ACTOR_MEMBER) & (I.assignee_id == member.user_id),
        ))
    if term := query.strip():
        number = term.rsplit("-", 1)[-1]
        match = I.title.icontains(term, autoescape=True)
        if number.isascii() and number.isdecimal() and len(number) <= 9:
            match = or_(match, I.number == int(number))
        stmt = stmt.where(match)
    return [_issue_view(session, row) for row in session.scalars(stmt.order_by(I.updated_at.desc(), I.id.desc()).limit(100))]


def issue_detail(session: Session, member: tm.TeamMember, issue_id: str) -> dict[str, Any]:
    row = _issue(session, member, issue_id)
    C = tm.TeamComment
    thread = list(session.scalars(select(C).where(C.issue_id == row.id, C.type == "comment")
                                  .order_by(C.created_at.desc(), C.id.desc()).limit(100)))
    R, E = tm.TeamRun, tm.TeamEmployee
    ids = {entry.author_id for entry in thread if entry.author_type == ACTOR_MEMBER and not entry.deleted_at}
    if row.creator_type == ACTOR_MEMBER:
        ids.add(row.creator_id)
    if row.assignee_type == ACTOR_MEMBER and row.assignee_id:
        ids.add(row.assignee_id)
    people = [{"id": user_id, "name": display_name(session, user_id)} for user_id in sorted(ids)
              if user_id != member.user_id and session.get(tm.TeamMember, (member.space_id, user_id))]
    active = session.execute(select(E.name, R.started_at).join(E, E.user_id == R.employee_id).where(
        R.issue_id == row.id, R.space_id == member.space_id, E.space_id == member.space_id,
        R.status == "running", E.deleted_at.is_(None),
    ).order_by(R.started_at.desc()).limit(1)).first()
    sub = session.get(tm.TeamSubscriber, (row.id, member.user_id))
    return {**_issue_view(session, row), "description": row.description,
            "comments": _comment_views(session, member, list(reversed(thread))), "mention_candidates": people,
            "active_employee": {"name": active[0], "started_at": active[1]} if active else None,
            "subscribed": bool(sub and not sub.unsubscribed_at),
            "can_undo_unsubscribe": bool(sub and sub.unsubscribed_at and sub.opt_out_scope == "issue")}


def _comment_content(content: Any) -> str:
    if not isinstance(content, str) or len(content) > MAX_COMMENT_CHARS:
        raise TeamError(f"content must be a string of at most {MAX_COMMENT_CHARS} characters", "team_comment_invalid")
    if any(m.type not in ("issue", ACTOR_MEMBER) or (m.type == ACTOR_MEMBER and m.id in ("all", "everyone"))
           for m in parse_mentions(content)):
        raise TeamForbidden("guest comments cannot mention digital employees, squads or everyone",
                            "team_guest_comment_mention")
    return content


def comment(session: Session, ctx: TeamContext, member: tm.TeamMember, issue_id: str, content: Any,
            *, parent_id: str | None = None) -> dict[str, Any]:
    row = _issue(session, member, issue_id, lock=True)
    if parent_id is not None:
        if not isinstance(parent_id, str) or len(parent_id) > 64:
            raise TeamError("parent_id must be a comment ID", "team_comment_invalid")
        _guest_comment(session, row, member, parent_id)
    entry = comments.create_comment(session, ctx, issue_id=row.id, actor_type=ACTOR_MEMBER, actor_id=member.user_id,
                                    content=_comment_content(content), parent_id=parent_id)
    if inbox._prefs(session, member.space_id, member.user_id).get("auto_archive_on_comment") == "all":
        N = tm.TeamInboxItem
        session.execute(update(N).where(N.issue_id == row.id, N.space_id == row.space_id,
                                        N.recipient_id == member.user_id, N.archived.is_(False)).values(archived=True))
        publish(session, "guest:notice", {}, space_id=row.space_id, user_id=member.user_id)
    return _comment_views(session, member, [entry])[0]


def _guest_comment(session: Session, issue: tm.TeamIssue, member: tm.TeamMember, comment_id: str,
                   *, own: bool = False) -> tm.TeamComment:
    row = session.get(tm.TeamComment, comment_id, with_for_update=True, populate_existing=True)
    if not row or row.deleted_at or row.issue_id != issue.id or row.type != "comment":
        raise TeamNotFound("comment not found", "team_comment_not_found")
    if own and (row.author_type != ACTOR_MEMBER or row.author_id != member.user_id):
        raise TeamForbidden("only the comment author can edit or delete", "team_comment_forbidden")
    return row


def attachment_target(session: Session, space_id: str, user_id: str, comment_id: str,
                      *, lock: bool = False) -> tuple[tm.TeamIssue, tm.TeamComment]:
    member = _membership(session, space_id, user_id, lock=lock)
    comment = comments.get_comment(session, comment_id)
    issue = _issue(session, member, comment.issue_id, lock=lock)
    return issue, _guest_comment(session, issue, member, comment_id, own=True)


def edit_comment(session: Session, ctx: TeamContext, member: tm.TeamMember, issue: tm.TeamIssue,
                 comment_id: str, content: Any, revision: Any) -> dict[str, Any]:
    if type(revision) is not int or revision < 1:
        raise TeamError("expected_revision must be a positive integer", "team_comment_invalid")
    row = _guest_comment(session, issue, member, comment_id, own=True)
    check_revision(revision, row.revision, "comment was changed; reload and retry",
                   "team_comment_revision_conflict",
                   lambda: {"comment": _comment_views(session, member, [row])[0]})
    entry = comments.update_comment(session, ctx, row.id, actor_type=ACTOR_MEMBER, actor_id=member.user_id,
                                    content=_comment_content(content))
    return _comment_views(session, member, [entry])[0]


def delete_comment(session: Session, ctx: TeamContext, member: tm.TeamMember, issue: tm.TeamIssue,
                   comment_id: str) -> dict[str, bool]:
    _guest_comment(session, issue, member, comment_id, own=True)
    comments.delete_comment(session, ctx, comment_id, actor_type=ACTOR_MEMBER, actor_id=member.user_id)
    return {"deleted": True}


def react(session: Session, ctx: TeamContext, member: tm.TeamMember, issue: tm.TeamIssue,
          comment_id: str, emoji: Any, active: Any) -> dict[str, bool]:
    if not isinstance(active, bool):
        raise TeamError("active must be a boolean", "team_guest_invalid")
    _guest_comment(session, issue, member, comment_id)
    mutate = comments.add_reaction if active else comments.remove_reaction
    mutate(session, ctx, target_type="comment", target_id=comment_id, actor_type=ACTOR_MEMBER,
           actor_id=member.user_id, emoji=emoji)
    return {"active": active}


def _subscription(session: Session, member: tm.TeamMember, issue: tm.TeamIssue, action: str) -> dict[str, bool]:
    if action not in ("subscribe", "unsubscribe", "subtree", "undo"):
        raise TeamError("invalid subscription action", "team_guest_invalid")
    S, I = tm.TeamSubscriber, tm.TeamIssue
    sub = session.get(S, (issue.id, member.user_id))
    if action == "subscribe":
        if sub is None:
            insert_if_absent(session, S(issue_id=issue.id, user_id=member.user_id, reason="manual", created_at=iso()))
        else:
            sub.reason, sub.unsubscribed_at, sub.opt_out_scope = "manual", None, None
    elif action == "undo":
        if sub and sub.opt_out_scope == "issue":
            sub.unsubscribed_at, sub.opt_out_scope = None, None
    elif action == "subtree":
        allowed = [project.id for project in _projects(session, member)]
        frontier, visited = [issue.id], {issue.id}
        while frontier:
            for entry in session.scalars(select(S).where(S.user_id == member.user_id, S.issue_id.in_(frontier))):
                if not entry.unsubscribed_at:
                    entry.unsubscribed_at, entry.opt_out_scope = iso(), "subtree"
            frontier = [child for child in session.scalars(select(I.id).where(
                I.space_id == member.space_id, I.parent_id.in_(frontier), I.project_id.in_(allowed)))
                if child not in visited]
            visited.update(frontier)
        if sub is None:
            insert_if_absent(session, S(issue_id=issue.id, user_id=member.user_id, reason="manual",
                                        created_at=iso(), unsubscribed_at=iso(), opt_out_scope="subtree"))
        else:
            sub.unsubscribed_at, sub.opt_out_scope = iso(), "subtree"
    elif sub and not sub.unsubscribed_at:
        sub.unsubscribed_at, sub.opt_out_scope = iso(), "issue"
    return {"subscribed": action == "subscribe" or bool(sub and not sub.unsubscribed_at)}


def manage_projects(session: Session, ctx: TeamContext, space_id: str, actor_id: str,
                    user_id: str, project_ids: Any) -> dict[str, Any]:
    actor_role = require_admin(session, space_id, actor_id)
    if not isinstance(project_ids, list) or len(project_ids) > MAX_PROJECTS or any(
            not isinstance(project_id, str) or not project_id or len(project_id) > 64 for project_id in project_ids):
        raise TeamError("project_ids must be a list of at most 100 project IDs", "team_guest_invalid")
    requested = list(dict.fromkeys(project_ids))
    target = session.get(cm.User, user_id)
    if not target or target.kind != USER_KIND_HUMAN or not target.active:
        raise TeamNotFound("user not found", "team_user_not_found")
    row = session.get(tm.TeamMember, (space_id, user_id), with_for_update=True, populate_existing=True)
    if row and row.role == ROLE_OWNER:
        if actor_role != ROLE_OWNER:
            raise TeamForbidden("only an owner can change owner roles", "team_owner_required")
        spaces._keep_an_owner(session, row)
    for project_id in requested:
        project = session.get(tm.TeamProject, project_id)
        if not project or project.space_id != space_id or not access.project_visible(session, project, access.member(actor_id)):
            raise TeamNotFound("project not found", "team_project_not_found")
    # A private grant outside the current administrator's view is left alone.
    previous = list(row.guest_project_ids or []) if row and row.role == ROLE_GUEST else []
    hidden = []
    for project_id in previous:
        project = session.get(tm.TeamProject, project_id)
        if project and not access.project_visible(session, project, access.member(actor_id)):
            hidden.append(project_id)
    if len(hidden) + len(requested) > MAX_PROJECTS:
        raise TeamError("too many project grants", "team_guest_invalid")
    if row and row.role != ROLE_GUEST:
        spaces._remove_member(ctx, session, row, actor_id)
        row = None
    if row is None:
        row = tm.TeamMember(space_id=space_id, user_id=user_id, role=ROLE_GUEST, created_at=iso())
        if not insert_if_absent(session, row):
            raise TeamError("membership changed; reload and try again", "team_guest_invalid")
    row.guest_project_ids = [*hidden, *requested]
    session.flush()
    for project_id in set(previous) - set(hidden) - set(requested):
        link = session.get(tm.TeamProjectMember, (project_id, user_id))
        if link:
            session.delete(link)
    for project_id in requested:
        project = session.get(tm.TeamProject, project_id)
        if project.visibility == access.PRIVATE:
            insert_if_absent(session, tm.TeamProjectMember(project_id=project_id, user_id=user_id, space_id=space_id,
                                                          added_by=actor_id, created_at=iso()))
    view = spaces.member_view(row, target)
    publish(session, "member:updated", {"member": view}, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=actor_id)
    publish(session, "guest:granted", {"space_id": space_id}, space_id=space_id, user_id=user_id,
            actor_type=ACTOR_MEMBER, actor_id=actor_id)
    return {**view, "project_ids": requested}


def register(router: APIRouter, ctx: TeamContext) -> None:
    current = user_dependency(ctx)

    @router.get("/v1/spaces/{space_id}/guest-projects")
    def grantable_projects(space_id: str, user: dict = Depends(current)):
        with ctx.session() as session:
            uid = user["id"]
            require_admin(session, space_id, uid)
            P = tm.TeamProject
            rows = session.scalars(select(P).where(P.space_id == space_id, access.predicate(access.member(uid)))
                                   .order_by(P.title, P.id))
            return ok([{"id": row.id, "title": row.title} for row in rows])

    @router.get("/v1/spaces/{space_id}/guests/{user_id}")
    def get_grants(space_id: str, user_id: str, user: dict = Depends(current)):
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
            row = _membership(session, space_id, user_id)
            return ok({"project_ids": [p.id for p in _projects(session, row)
                                       if access.project_visible(session, p, access.member(user["id"]))]})

    @router.put("/v1/spaces/{space_id}/guests/{user_id}")
    def set_grants(space_id: str, user_id: str, body: dict = Body(...), user: dict = Depends(current)):
        with ctx.session() as session:
            return ok(manage_projects(session, ctx, space_id, user["id"], user_id, body.get("project_ids")))

    @router.get("/v1/spaces/{space_id}/guest/projects")
    def guest_projects(space_id: str, user: dict = Depends(current)):
        with ctx.session() as session:
            return ok(projects(session, _membership(session, space_id, user["id"])))

    @router.get("/v1/spaces/{space_id}/guest/projects/{project_id}/progress")
    def guest_progress(space_id: str, project_id: str, user: dict = Depends(current)):
        with ctx.session() as session:
            return ok(progress_for_guest(session, _membership(session, space_id, user["id"]), project_id))

    @router.get("/v1/spaces/{space_id}/guest/projects/{project_id}/activity")
    def guest_activity(space_id: str, project_id: str, before: str | None = Query(default=None, max_length=512),
                       user: dict = Depends(current)):
        with ctx.session() as session:
            return ok(activity_for_guest(session, _membership(session, space_id, user["id"]), project_id, before))

    @router.get("/v1/spaces/{space_id}/guest/notification-preferences")
    def guest_preferences(space_id: str, user: dict = Depends(current)):
        with ctx.session() as session:
            member = _membership(session, space_id, user["id"])
            return ok({"archive_on_comment": inbox._prefs(session, space_id, member.user_id).get("auto_archive_on_comment") == "all"})

    @router.put("/v1/spaces/{space_id}/guest/notification-preferences")
    def guest_set_preferences(space_id: str, body: dict = Body(...), user: dict = Depends(current)):
        enabled = body.get("archive_on_comment")
        if not isinstance(enabled, bool):
            raise TeamError("archive_on_comment must be a boolean", "team_guest_invalid")
        with ctx.session() as session:
            member = _membership(session, space_id, user["id"], lock=True)
            inbox._save_prefs(session, space_id, member.user_id,
                              {**inbox._prefs(session, space_id, member.user_id),
                               "auto_archive_on_comment": "all" if enabled else "muted"})
            return ok({"archive_on_comment": enabled})

    @router.get("/v1/spaces/{space_id}/guest/notices")
    def guest_notices(space_id: str, user: dict = Depends(current)):
        with ctx.session() as session:
            member = _membership(session, space_id, user["id"])
            projects = [project.id for project in _projects(session, member)]
            N, I = tm.TeamInboxItem, tm.TeamIssue
            rows = session.execute(select(N, I).join(I, N.issue_id == I.id).where(
                N.recipient_id == member.user_id, N.space_id == space_id, I.project_id.in_(projects),
                N.archived.is_(False), I.space_id == space_id
            ).order_by(N.created_at.desc(), N.id.desc()).limit(50))
            return ok([{"id": notice.id, "issue_id": issue.id, "title": issue.title, "read": notice.read,
                        "created_at": notice.created_at} for notice, issue in rows])

    @router.post("/v1/spaces/{space_id}/guest/notices/{notice_id}/read")
    def read_guest_notice(space_id: str, notice_id: str, user: dict = Depends(current)):
        with ctx.session() as session:
            member = _membership(session, space_id, user["id"], lock=True)
            notice = session.get(tm.TeamInboxItem, notice_id)
            if not notice or notice.recipient_id != member.user_id or notice.space_id != space_id or not notice.issue_id:
                raise TeamNotFound("notice not found", "team_inbox_not_found")
            _issue(session, member, notice.issue_id)
            notice.read = True
            return ok({"read": True})

    @router.get("/v1/spaces/{space_id}/guest/issues")
    def guest_issues(space_id: str, project_id: str = "", q: str = Query(default="", max_length=256), participating: bool = False,
                     user: dict = Depends(current)):
        with ctx.session() as session:
            return ok(issues(session, _membership(session, space_id, user["id"]), project_id, q, participating))

    @router.get("/v1/spaces/{space_id}/guest/issues/{issue_id}")
    def guest_issue(space_id: str, issue_id: str, user: dict = Depends(current)):
        with ctx.session() as session:
            return ok(issue_detail(session, _membership(session, space_id, user["id"]), issue_id))

    @router.post("/v1/spaces/{space_id}/guest/issues/{issue_id}/comments")
    def guest_comment(space_id: str, issue_id: str, body: dict = Body(...), user: dict = Depends(current)):
        with ctx.session() as session:
            return ok(comment(session, ctx, _membership(session, space_id, user["id"], lock=True), issue_id,
                              body.get("content"), parent_id=body.get("parent_id")))

    @router.patch("/v1/spaces/{space_id}/guest/issues/{issue_id}/comments/{comment_id}")
    def guest_edit(space_id: str, issue_id: str, comment_id: str, body: dict = Body(...), user: dict = Depends(current)):
        with ctx.session() as session:
            member = _membership(session, space_id, user["id"], lock=True)
            issue = _issue(session, member, issue_id, lock=True)
            return ok(edit_comment(session, ctx, member, issue, comment_id, body.get("content"),
                                   body.get("expected_revision")))

    @router.delete("/v1/spaces/{space_id}/guest/issues/{issue_id}/comments/{comment_id}")
    def guest_delete(space_id: str, issue_id: str, comment_id: str, user: dict = Depends(current)):
        with ctx.session() as session:
            member = _membership(session, space_id, user["id"], lock=True)
            issue = _issue(session, member, issue_id, lock=True)
            return ok(delete_comment(session, ctx, member, issue, comment_id))

    @router.put("/v1/spaces/{space_id}/guest/issues/{issue_id}/comments/{comment_id}/reaction")
    def guest_react(space_id: str, issue_id: str, comment_id: str, body: dict = Body(...), user: dict = Depends(current)):
        with ctx.session() as session:
            member = _membership(session, space_id, user["id"], lock=True)
            issue = _issue(session, member, issue_id, lock=True)
            return ok(react(session, ctx, member, issue, comment_id, body.get("emoji"), body.get("active")))

    @router.put("/v1/spaces/{space_id}/guest/issues/{issue_id}/subscription")
    def guest_subscription(space_id: str, issue_id: str, body: dict = Body(...), user: dict = Depends(current)):
        with ctx.session() as session:
            member = _membership(session, space_id, user["id"], lock=True)
            return ok(_subscription(session, member, _issue(session, member, issue_id, lock=True), body.get("action")))

    register_tools(ctx)


def register_tools(ctx: TeamContext) -> None:
    from awb_cp.team.tools import _checked, _p

    def visible(session: Session, ident: RunIdentity) -> bool:
        if ident.actor_type != ACTOR_MEMBER or ident.run_id is not None:
            return False
        return session.scalar(select(tm.TeamMember.user_id).where(
            tm.TeamMember.user_id == ident.employee_id, tm.TeamMember.role == ROLE_GUEST,
            *([tm.TeamMember.space_id == ident.space_id] if ident.space_id else [])
        ).limit(1)) is not None

    def tool(name: str, description: str, properties: dict | None = None, required: tuple[str, ...] = ()):
        schema = {"type": "object", "properties": properties or {}, "required": list(required), "additionalProperties": False}

        def register_tool(handler):
            ctx.tools.register(name, category="project", description=description, input_schema=schema,
                               visible=visible)(_checked(schema, handler))
            return handler

        return register_tool

    @tool("guest_project_list", "List projects explicitly shared with you as a guest.")
    def tool_projects(session: Session, _ctx: TeamContext, ident: RunIdentity, _args: dict):
        return projects(session, _membership(session, ident.space_id, ident.employee_id))

    @tool("guest_project_progress", "Read the progress of a project shared with you.",
          {"project_id": _p("string", "Shared project ID")}, ("project_id",))
    def tool_progress(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict):
        return progress_for_guest(session, _membership(session, ident.space_id, ident.employee_id), args["project_id"])

    @tool("guest_project_activity", "Read activity in a project shared with you, including each task’s current status.",
          {"project_id": _p("string", "Shared project ID"), "before": _p("string", "Next page cursor")},
          ("project_id",))
    def tool_activity(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict):
        return activity_for_guest(session, _membership(session, ident.space_id, ident.employee_id),
                                  args["project_id"], args.get("before"))

    @tool("guest_issue_list", "List or search issues across projects shared with you as a guest.",
          {"project_id": _p("string", "Shared project ID"), "query": _p("string", "Title or issue number"),
           "participating": _p("boolean", "Only issues you created, were assigned, or have commented on")})
    def tool_issues(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict):
        return issues(session, _membership(session, ident.space_id, ident.employee_id), args.get("project_id", ""),
                      args.get("query", ""), args.get("participating") is True)

    @tool("guest_issue_get", "Read a guest-visible issue and its discussion.",
          {"issue_id": _p("string", "ID from guest_issue_list")}, ("issue_id",))
    def tool_issue(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict):
        return issue_detail(session, _membership(session, ident.space_id, ident.employee_id), args["issue_id"])

    @tool("guest_issue_comment", "Add a comment as the guest user on a shared issue.",
          {"issue_id": _p("string", "ID from guest_issue_list"), "content": _p("string", "Comment text")},
          ("issue_id", "content"))
    def tool_comment(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict):
        return comment(session, tctx, _membership(session, ident.space_id, ident.employee_id, lock=True), args["issue_id"],
                       args["content"])

    comment_fields = {"issue_id": _p("string", "Shared issue ID"), "comment_id": _p("string", "Comment ID")}

    def tool_target(session: Session, ident: RunIdentity, args: dict) -> tuple[tm.TeamMember, tm.TeamIssue]:
        member = _membership(session, ident.space_id, ident.employee_id, lock=True)
        return member, _issue(session, member, args["issue_id"], lock=True)

    @tool("guest_comment_edit", "Edit your own comment in a shared issue. Use the revision from guest_issue_get.",
          {**comment_fields, "content": _p("string", "New comment text"), "expected_revision": _p("integer", "Revision")},
          ("issue_id", "comment_id", "content", "expected_revision"))
    def tool_edit(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict):
        member, issue = tool_target(session, ident, args)
        return edit_comment(session, tctx, member, issue, args["comment_id"], args["content"], args["expected_revision"])

    @tool("guest_comment_delete", "Delete your own comment in a shared issue, keeping its replies.",
          comment_fields, ("issue_id", "comment_id"))
    def tool_delete(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict):
        member, issue = tool_target(session, ident, args)
        return delete_comment(session, tctx, member, issue, args["comment_id"])

    @tool("guest_comment_react", "Add or remove your own emoji reaction to a shared issue comment.",
          {**comment_fields, "emoji": _p("string", "Emoji"), "active": _p("boolean", "Add when true, remove when false")},
          ("issue_id", "comment_id", "emoji", "active"))
    def tool_react(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict):
        member, issue = tool_target(session, ident, args)
        return react(session, tctx, member, issue, args["comment_id"], args["emoji"], args["active"])

    @tool("guest_issue_subscription", "Manage your subscription to a shared issue.",
          {"issue_id": _p("string", "Shared issue ID"), "action": _p("string", "subscribe, unsubscribe, undo or subtree")},
          ("issue_id", "action"))
    def tool_subscription(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict):
        member, issue = tool_target(session, ident, args)
        return _subscription(session, member, issue, args["action"])
