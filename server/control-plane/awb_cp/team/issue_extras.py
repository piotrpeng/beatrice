"""任务重复关系、交付物、全局搜索、当前用户。

- ``GET    /team/v1/issues/{id}/duplicates``             → ``{duplicate_of, duplicates}``（照 Multica ListIssueDuplicates）
- ``GET    /team/v1/issues/{id}/deliverables``           → ``{files:[{key, latest, versions}]}``
- ``GET    /team/v1/spaces/{id}/search?q=&limit=``       → ``{issues, projects}``（见 :func:`search`）
- ``GET    /team/v1/spaces/{id}/search/catalog``         → ``{issues}``（命令面板本地秒出用的任务目录，见 :func:`search_catalog`）
- ``GET    /team/v1/me``                                 → ``{id, username, display_name, profile_description, timezone, onboarded_at, solo_team_tools, solo_quota_auto_resume, team_quota_auto_retry}``
- ``PATCH  /team/v1/me``                                 ← ``{profile_description?, timezone?, solo_team_tools?, solo_quota_auto_resume?, team_quota_auto_retry?}``（个人资料，照 Multica PATCH /api/me；solo_team_tools 关掉会吊销本人全部 Solo 令牌，见 solo_tokens.py）
- ``POST   /team/v1/me/onboarding/complete``             → 同 GET /me（走完 / 跳过 / 取消新建团队空间流程，照 Multica POST /api/me/onboarding/complete，可重入；建团队空间也会记上）
"""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any

from fastapi import APIRouter, Body, Depends, Request
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from awb_cp.team import image_thumbnails, models as tm, project_access as access
from awb_cp.team import solo_tokens
from awb_cp.team.core import TeamContext, TeamError, iso, ok, require_member, user_dependency
from awb_cp.team.cron import CronError, zone
from awb_cp.team.issues import (
    attachment_view,
    issue_view,
    issue_views,
    live_duplicate_of,
    load_issue_for_user,
    status_map,
)
from awb_cp.team.spaces import mark_onboarded
from awb_cp.team.statuses import CATEGORY_CLOSED, CATEGORY_DONE, CATEGORY_STARTED, CATEGORY_UNSTARTED

SEARCH_LIMIT = 20


# ---------------------------------------------------------------------------
# 重复、交付物
# ---------------------------------------------------------------------------


def duplicates(session: Session, issue: tm.TeamIssue, principals: access.Principals = None) -> dict[str, Any]:
    original = session.get(tm.TeamIssue, live_duplicate_of(issue) or "")
    if original and not access.allows(session, issue.space_id, original.project_id, principals):
        original = None
    rows = list(session.scalars(select(tm.TeamIssue).where(
        tm.TeamIssue.duplicate_of_issue_id == issue.id, tm.TeamIssue.status == "cancelled",
        access.project_reference(issue.space_id, tm.TeamIssue.project_id, principals))
        .order_by(tm.TeamIssue.created_at)))
    return {"duplicate_of": issue_view(session, original, principals) if original else None,
            "duplicates": issue_views(session, rows, principals)}


def deliverables(session: Session, issue: tm.TeamIssue) -> dict[str, Any]:
    """照 Multica collectDeliverableFiles：评论（type=comment、没删）里上传的文件，同名同类型算同一文件的多个版本，
    按最新版本倒序。运行分支不算产物（Multica 只在运行详情里显示）。"""
    rows = session.scalars(
        select(tm.TeamAttachment).join(tm.TeamComment, tm.TeamComment.id == tm.TeamAttachment.comment_id)
        .where(tm.TeamAttachment.issue_id == issue.id, tm.TeamComment.type == "comment",
               tm.TeamComment.deleted_at.is_(None))
        .order_by(tm.TeamAttachment.created_at, tm.TeamAttachment.id))
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for a in rows:
        groups[f"{a.content_type.split(';')[0].strip().lower()}\u0000{a.filename.strip()}"].append(attachment_view(a))
    files = sorted(({"key": k, "versions": v, "latest": v[-1]} for k, v in groups.items()),
                   key=lambda f: f["latest"]["created_at"], reverse=True)
    for file in files:
        latest = file["latest"]
        file["has_thumbnail"] = image_thumbnails.candidate(
            latest["filename"], latest["content_type"], latest["size_bytes"], latest["image_width"], latest["image_height"])
    return {"files": files}


# ---------------------------------------------------------------------------
# 搜索（照 Multica SearchIssues / SearchProjects，供 Cmd-K 命令面板用）
# ---------------------------------------------------------------------------

_NUMBER = re.compile(r"(?:[A-Za-z][A-Za-z0-9]*-|#)?(\d{1,9})")
#: 照 Multica statusRank：进行中 → 未开始 → 已完成 → 已取消（按状态分类）
_STATUS_RANK = {CATEGORY_STARTED: 0, CATEGORY_UNSTARTED: 1, CATEGORY_DONE: 2, CATEGORY_CLOSED: 3}


def _like(col: Any, q: str) -> Any:
    return func.lower(col).contains(q, autoescape=True)


def _has_all(col: Any, terms: list[str]) -> Any:
    return and_(*[_like(col, t) for t in terms])


def _contains_all(text: str, terms: list[str]) -> bool:
    low = text.lower()
    return all(t in low for t in terms)


def _snippet(text: str, phrase: str, terms: list[str]) -> str:
    """照 Multica extractSnippet：命中处前 40、后 80 个字符；短语找不到时取最早命中的词；都没有取开头 120 字。"""
    low = text.lower()
    at, size = low.find(phrase), len(phrase)
    if at < 0:
        hits = [(low.find(t), len(t)) for t in terms if low.find(t) >= 0]
        at, size = min(hits) if hits else (-1, 0)
    if at < 0:
        return text[:120] + ("..." if len(text) > 120 else "")
    start, end = max(0, at - 40), min(len(text), at + size + 80)
    return ("..." if start else "") + text[start:end] + ("..." if end < len(text) else "")


def search(session: Session, space_id: str, q: str, limit: int = SEARCH_LIMIT, *,
           project_id: str | None = None, include_closed: bool = True, issues_only: bool = False,
           principals: access.Principals = None) -> dict[str, Any]:
    """任务按编号、标题、描述、评论匹配，项目按标题、描述匹配；含已关闭的，不含已归档的（按编号搜除外）。排序照 Multica：已取消的（编号或标题
    完全命中的除外）排最后，其次按命中位置（编号 > 标题全等 > 标题开头 > 标题包含 > 描述 > 评论），再按状态、更新时间。

    ponytail: 候选在 Python 里排序，一个团队空间几千条任务内够用；更大时改成 SQL 排序 + 分页。
    """
    phrase = " ".join(q.lower().split())
    terms = phrase.split()
    if not terms:
        return {"issues": [], "total": 0} if issues_only else {"issues": [], "projects": []}
    I, C = tm.TeamIssue, tm.TeamComment
    statuses = status_map(session, space_id)
    scope = [I.space_id == space_id, access.project_reference(space_id, I.project_id, principals)]
    if project_id is not None:
        scope.append(I.project_id == project_id)
    if not include_closed:
        scope.append(I.status.in_([key for key, status in statuses.items()
                                   if status.category in (CATEGORY_STARTED, CATEGORY_UNSTARTED)]))
    comments: dict[str, str] = {}  # 任务 → 最近一条命中的评论
    for issue_id, content in session.execute(
            select(C.issue_id, C.content)
            .where(C.space_id == space_id, C.deleted_at.is_(None), _has_all(C.content, terms),
                   C.issue_id.in_(select(I.id).where(*scope)))
            .order_by(C.created_at.desc())):
        comments.setdefault(issue_id, content)
    m = _NUMBER.fullmatch(q.strip())
    number = int(m.group(1)) if m else None
    matches = [_has_all(I.title, terms), _has_all(I.description, terms), I.id.in_(list(comments) or [""])]
    # 已归档的不出现，只有按编号直接搜它时才给（ADR-0026 第 9 条）
    visible = I.archived_at.is_(None)
    if number is not None:
        matches.append(I.number == number)
        visible = or_(visible, I.number == number)
    # 先按更新时间倒序，再按 rank 稳定排序，rank 相同的新改的在前
    rows = list(session.scalars(select(I).where(*scope, or_(*matches), visible)
                                .order_by(I.updated_at.desc())))

    def rank(issue: tm.TeamIssue) -> tuple[Any, ...]:
        title, desc = issue.title.lower(), (issue.description or "").lower()
        direct = issue.number == number or title == phrase
        relevance = next(r for r, hit in enumerate((
            issue.number == number, title == phrase, title.startswith(phrase), phrase in title,
            _contains_all(title, terms), phrase in desc, _contains_all(desc, terms),
            phrase in comments.get(issue.id, "").lower(), True)) if hit)
        category = statuses[issue.status].category if issue.status in statuses else None
        return (category == CATEGORY_CLOSED and not direct, relevance, _STATUS_RANK.get(category, 4))

    total = len(rows)
    rows = sorted(rows, key=rank)[:limit]
    issues = []
    for view, issue in zip(issue_views(session, rows), rows):
        hit = {k: view[k] for k in ("id", "identifier", "number", "title", "status", "status_category", "priority",
                                    "assignee_type", "assignee_id")}
        if _contains_all(issue.description or "", terms):
            hit["matched_description_snippet"] = _snippet(issue.description, phrase, terms)
        if issue.id in comments:
            hit["matched_comment_snippet"] = _snippet(comments[issue.id], phrase, terms)
        issues.append(hit)

    if issues_only:
        return {"issues": issues, "total": total}
    P = tm.TeamProject
    projects = list(session.scalars(select(P).where(P.space_id == space_id, P.archived_at.is_(None), access.predicate(principals), or_(
        _has_all(P.title, terms), _has_all(P.description, terms))).order_by(P.updated_at.desc())))

    def project_rank(p: tm.TeamProject) -> tuple[Any, ...]:
        title = p.title.lower()
        relevance = next(r for r, hit in enumerate((
            title == phrase, title.startswith(phrase), phrase in title, _contains_all(title, terms), True)) if hit)
        return (p.status == "cancelled" and title != phrase, relevance)

    out_projects = []
    for p in sorted(projects, key=project_rank)[:limit]:
        hit = {"id": p.id, "title": p.title, "icon": p.icon, "status": p.status}
        if not _contains_all(p.title, terms):
            hit["matched_snippet"] = _snippet(p.description, phrase, terms)
        out_projects.append(hit)
    return {"issues": issues, "projects": out_projects}


def search_catalog(session: Session, space_id: str, principals: access.Principals = None) -> dict[str, Any]:
    """本空间未归档任务的编号、标题、状态、负责人，按更新时间倒序。桌面命令面板拿它在内存里秒出编号 / 标题命中，
    描述、评论命中仍走 :func:`search`（偏离 Multica 本地索引，见 ADR-0024 第 44 条）。"""
    I = tm.TeamIssue
    space = session.get(tm.TeamSpace, space_id)
    prefix = space.issue_prefix if space else ""
    statuses = status_map(session, space_id)
    rows = session.execute(select(I.id, I.number, I.title, I.status, I.assignee_type, I.assignee_id)
                           .where(I.space_id == space_id, I.archived_at.is_(None),
                                  access.project_reference(space_id, I.project_id, principals)).order_by(I.updated_at.desc()))
    return {"issues": [{"id": r.id, "identifier": f"{prefix}-{r.number}", "number": r.number, "title": r.title,
                        "status_category": statuses[r.status].category if r.status in statuses else None,
                        "assignee_type": r.assignee_type, "assignee_id": r.assignee_id} for r in rows]}


# ---------------------------------------------------------------------------
# 个人资料
# ---------------------------------------------------------------------------

#: 照 Multica MaxProfileDescriptionLen（按字符数）
MAX_PROFILE_DESCRIPTION = 2000


def validate_profile(body: dict[str, Any]) -> dict[str, Any]:
    patch: dict[str, Any] = {}
    if "profile_description" in body:
        desc = str(body.get("profile_description") or "").strip()
        if len(desc) > MAX_PROFILE_DESCRIPTION:
            raise TeamError(f"profile_description exceeds {MAX_PROFILE_DESCRIPTION} characters", "team_profile_too_long")
        patch["profile_description"] = desc
    if "timezone" in body:
        tz = str(body.get("timezone") or "").strip()
        if tz:
            try:
                zone(tz)
            except CronError as error:
                raise TeamError("invalid timezone", "team_invalid_timezone") from error
        patch["timezone"] = tz
    for key in ("solo_team_tools", "solo_quota_auto_resume", "team_quota_auto_retry"):
        if key in body:
            if not isinstance(body[key], bool):
                raise TeamError(f"{key} must be a boolean", "team_profile_invalid")
            patch[key] = body[key]
    return patch


def me_view(session: Session, user: dict) -> dict[str, Any]:
    profile = session.get(tm.TeamUserProfile, user["id"])
    return {"id": user["id"], "username": user["username"],
            "display_name": user.get("display_name") or user["username"],
            "profile_description": profile.profile_description if profile else "",
            "timezone": profile.timezone if profile else "",
            "onboarded_at": profile.onboarded_at if profile else None,
            "solo_team_tools": True if profile is None else bool(profile.solo_team_tools),
            "solo_quota_auto_resume": True if profile is None else bool(profile.solo_quota_auto_resume),
            "team_quota_auto_retry": True if profile is None else bool(profile.team_quota_auto_retry)}


def own_profile(session: Session, user: dict) -> tm.TeamUserProfile:
    profile = session.get(tm.TeamUserProfile, user["id"])
    if profile is None:
        profile = tm.TeamUserProfile(user_id=user["id"], profile_description="", timezone="")
        session.add(profile)
    return profile


def update_me(session: Session, user: dict, body: dict[str, Any]) -> dict[str, Any]:
    """照 Multica PATCH /api/me：只改传来的键；timezone 传空串 = 跟随系统。HTTP 与 ``user_profile_update`` 工具共用。"""
    patch = validate_profile(body)
    profile = own_profile(session, user)
    for key, value in patch.items():
        setattr(profile, key, value)
    if patch.get("solo_team_tools") is False:
        solo_tokens.revoke(session, user["id"])
    profile.updated_at = iso()
    session.flush()
    return me_view(session, user)


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)

    @router.get("/v1/me")
    def me(user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(me_view(session, user))

    @router.patch("/v1/me")
    def patch_me(body: dict[str, Any] = Body(default_factory=dict), user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(update_me(session, user, body))

    @router.post("/v1/me/onboarding/complete")
    def complete_onboarding(user: dict = Depends(current_user)):
        """照 Multica MarkOnboardingComplete：记下第一次走完 / 跳过引导的时间，再调不改（建团队空间时也会记，见 spaces.mark_onboarded）。"""
        with ctx.session() as session:
            mark_onboarded(session, user["id"], iso())
            session.flush()
            return ok(me_view(session, user))

    @router.get("/v1/issues/{issue_id}/duplicates")
    def list_duplicates(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            return ok(duplicates(session, issue, access.member(user["id"])))

    @router.get("/v1/issues/{issue_id}/deliverables")
    def list_deliverables(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            return ok(deliverables(session, issue))

    @router.get("/v1/spaces/{space_id}/search")
    def search_route(space_id: str, request: Request, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            try:
                limit = max(1, min(int(request.query_params.get("limit") or SEARCH_LIMIT), 50))
            except ValueError as error:
                raise TeamError("limit must be an integer", "team_search_invalid") from error
            return ok(search(session, space_id, request.query_params.get("q") or "", limit, principals=access.member(user["id"])))

    @router.get("/v1/spaces/{space_id}/search/catalog")
    def search_catalog_route(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(search_catalog(session, space_id, access.member(user["id"])))
