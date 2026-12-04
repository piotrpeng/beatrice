"""第 1 项：团队空间、成员与角色、个人置顶。行为照 Multica workspaces / members-roles / pins。

团队空间（桌面用户）：

- ``POST   /team/v1/spaces``                     建团队空间 ``{name, slug, issue_prefix?, description?, context?, icon?}``
- ``GET    /team/v1/spaces``                     我加入的团队空间（带 ``role``）
- ``GET    /team/v1/spaces/{id}``                详情（带 ``role``）
- ``PATCH  /team/v1/spaces/{id}``                改设置（owner/admin）``{name?, icon?, description?, context?, issue_prefix?, settings?}``
- ``DELETE /team/v1/spaces/{id}``                删除（仅 owner）
- ``POST   /team/v1/spaces/{id}/leave``          离开（最后一个 owner 不能离开）

成员：

- ``GET    /team/v1/spaces/{id}/members``
- ``GET    /team/v1/spaces/{id}/candidates?q=``  可加入的 Kwork 真人用户（owner/admin）
- ``POST   /team/v1/spaces/{id}/members``        ``{user_id, role: admin|member}``（owner/admin）
- ``PATCH  /team/v1/spaces/{id}/members/{uid}``  ``{role}``
- ``DELETE /team/v1/spaces/{id}/members/{uid}``

个人资料（本人，照 Multica PATCH /api/me 的显示名、头像；Solo 的「个人资料」也写这里）：

- ``GET    /team/v1/me/profile``                 ``{id, username, display_name, avatar, avatar_missing}``
- ``PATCH  /team/v1/me/profile``                 ``{display_name?, avatar?}``；avatar 传空串 = 清掉。
  改完给我所在的每个团队空间推 ``member:updated``

置顶（个人）：

- ``GET    /team/v1/spaces/{id}/pins`` / ``POST`` ``{item_type: issue|project|view, item_id}``（view = 保存的任务视图）
- ``PUT    /team/v1/spaces/{id}/pins/reorder``   ``{items: [{id, position}]}``
- ``DELETE /team/v1/pins/{pin_id}``

角色：owner/admin 能加、调整、移除 admin/member；涉及 owner 的提升、降级、移除只有 owner；
始终至少一个 owner。团队空间外的人一律 404。
"""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Body, Depends, Query
from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, load_only

from awb_common import json_codec
from awb_common.avatar import AvatarInvalid, AvatarTooLarge, check_image_data_url, is_image_data_url
from awb_cp import avatar_store, ldap_auth, models as cm
from awb_cp.control_store import iso_utc
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.blobs import delete_blob_object
from awb_cp.team.core import (
    ACTOR_MEMBER,
    LONG_TEXT_MAX,
    ROLE_ADMIN,
    ROLE_GUEST,
    ROLE_MEMBER,
    ROLE_OWNER,
    ROLES,
    USER_KIND_HUMAN,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    wake_job,
    insert_if_absent,
    iso,
    new_id,
    ok,
    parse_bool,
    parse_position,
    publish,
    record_activity,
    require_admin,
    require_member,
    space_member_ids,
    user_dependency,
)
from awb_cp.team.statuses import seed_builtin_statuses

SLUG_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
PREFIX_RE = re.compile(r"^[A-Z0-9]{1,10}$")
MAX_SLUG = 64
MAX_NAME = 128
MAX_ICON = 256
#: 团队空间 description / context 的字符上限（Multica 没设上限；列是 MySQL TEXT，用统一的长文本上限）
MAX_TEXT = LONG_TEXT_MAX
CANDIDATE_LIMIT = 20
MAX_DISPLAY_NAME = 100
PIN_TYPES = ("issue", "project", "view")
#: 角色等级：新角色等级低于旧角色才算降级
ROLE_LEVEL = {ROLE_GUEST: -1, ROLE_MEMBER: 0, ROLE_ADMIN: 1, ROLE_OWNER: 2}
#: 团队空间 settings 认得的键（写入方：桌面「代码 / 唤醒 / 通用」设置页；读取方：vcs、wakeups、triggers、runs、issues）。
#: 不在这里的键一律 400，免得拼错的开关静默保存、什么也不生效。
SPACE_SETTING_KEYS = frozenset({
    "auto_archive_days", "pr_merge_status", "vcs_pr_sidebar", "vcs_auto_link", "vcs_co_author",
    "system_wakeup_child_done", "system_wakeup_child_done_instruction",
})

#: Multica server/internal/handler/reserved_slugs.json，品牌名换成 kwork
RESERVED_SLUGS = frozenset(
    """
    .well-known _next about abuse account admin agents api assets auth autopilots kwork billing blog callback
    careers cdn changelog cli contact contact-sales dashboard dingtalk docs download favicon.ico files ftp graphql
    health healthz help home homepage hostmaster inbox invitations invite issues legal licensing login logout mail
    manifest.json members metrics multica my-issues new noreply notifications oauth onboarding password ping
    postmaster press pricing privacy profile projects public readyz reset robots.txt runtimes sdk search security
    settings signin signout signup sitemap.xml skills squads static status support teams terms tokens uploads usage
    usecases v1 v2 verify webhooks webmaster workspaces ws www
    """.split()
)

#: 没有 space_id 的子表：(表, 列, 父表) —— 删团队空间时按父表的 id 删
_CHILD_TABLES = (
    (tm.TeamIssueLabel, "issue_id", tm.TeamIssue, "id"),
    (tm.TeamSubscriber, "issue_id", tm.TeamIssue, "id"),
    (tm.TeamIssueUnread, "issue_id", tm.TeamIssue, "id"),
    (tm.TeamRunMessage, "run_id", tm.TeamRun, "id"),
    (tm.TeamRunSupplement, "run_id", tm.TeamRun, "id"),
    (tm.TeamSkillFile, "skill_id", tm.TeamSkill, "id"),
    (tm.TeamEmployeeSkill, "employee_id", tm.TeamEmployee, "user_id"),
    (tm.TeamEmployeeMcpServer, "server_id", tm.TeamMcpServer, "id"),
    (tm.TeamSquadMember, "squad_id", tm.TeamSquad, "id"),
    (tm.TeamChatMessage, "chat_id", tm.TeamChat, "id"),
    (tm.TeamChatSubmission, "chat_id", tm.TeamChat, "id"),
    (tm.TeamChatGuidance, "chat_id", tm.TeamChat, "id"),
    (tm.TeamChatWakeup, "chat_id", tm.TeamChat, "id"),
    (tm.TeamAutopilotTrigger, "autopilot_id", tm.TeamAutopilot, "id"),
    (tm.TeamAutopilotRun, "autopilot_id", tm.TeamAutopilot, "id"),
    (tm.TeamWakeupReceipt, "wakeup_id", tm.TeamWakeup, "id"),
    (tm.TeamChatDraftRestore, "chat_id", tm.TeamChat, "id"),
    (tm.TeamChatEventBatch, "chat_id", tm.TeamChat, "id"),
    (tm.TeamChatInteraction, "chat_id", tm.TeamChat, "id"),
    (tm.TeamChatCommand, "chat_id", tm.TeamChat, "id"),
    (tm.TeamIssuePullRequest, "issue_id", tm.TeamIssue, "id"),
    (tm.TeamSkillLabel, "skill_id", tm.TeamSkill, "id"),
)


def mark_onboarded(session: Session, user_id: str, now: str) -> None:
    """记下这个人进过 Team（照 Multica onboarded_at，可重入）：走完 / 跳过 / 取消新建团队空间流程、或建了团队空间之后，所在空间没了时不再被带进流程。"""
    profile = session.get(tm.TeamUserProfile, user_id)
    if profile is None:
        session.add(tm.TeamUserProfile(user_id=user_id, profile_description="", timezone="", onboarded_at=now, updated_at=now))
    elif profile.onboarded_at is None:
        profile.onboarded_at = profile.updated_at = now


def default_prefix(slug: str) -> str:
    """Multica defaultIssuePrefixFromSlug：slug 里的字母数字取前 4 位转大写。"""
    head = re.sub(r"[^a-zA-Z0-9]", "", slug)[:4]
    return head.upper() or "WS"


def _prefix(raw: Any) -> str:
    """规整任务前缀；空串表示没给（用默认）。"""
    prefix = str(raw or "").strip().upper()
    if prefix and not PREFIX_RE.match(prefix):
        raise TeamError("issue prefix must be 1-10 uppercase letters or digits", "team_prefix_invalid")
    return prefix


def _name(raw: Any) -> str:
    name = str(raw or "").strip()
    if not name:
        raise TeamError("name is required", "team_name_required")
    if len(name) > MAX_NAME:
        raise TeamError(f"name must be at most {MAX_NAME} characters", "team_name_invalid")
    return name


def _text(raw: Any, field: str) -> str:
    text = str(raw or "")
    if len(text) > MAX_TEXT:
        raise TeamError(f"{field} must be at most {MAX_TEXT} characters", f"team_{field}_invalid")
    return text


def _icon(raw: Any) -> str:
    """空间图标：表情 / 短文字，或上传的图片 data URL（入库时转存对象存储）。
    不收外链地址：客户端会把 http(s) 开头的值当图片加载，进别人的 <img>。"""
    icon = str(raw or "")
    if is_image_data_url(icon):
        try:
            return check_image_data_url(icon)
        except AvatarTooLarge as error:
            raise TeamError(str(error), "team_icon_too_large") from error
        except AvatarInvalid as error:
            raise TeamError("icon must be an image data URL", "team_icon_invalid") from error
    if len(icon) > MAX_ICON or re.match(r"^https?:", icon, re.I):
        raise TeamError(f"icon must be an image or at most {MAX_ICON} characters of text", "team_icon_invalid")
    return icon


def space_view(row: tm.TeamSpace, role: str | None = None) -> dict[str, Any]:
    view = {
        "id": row.id,
        "name": row.name,
        "slug": row.slug,
        "description": row.description,
        "context": row.context,
        "icon": row.icon,
        "issue_prefix": row.issue_prefix,
        "settings": row.settings_json or {},
        "created_by": row.created_by,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
    }
    if role is not None:
        view["role"] = role
    return view


def list_member_spaces(session: Session, user_id: str) -> list[dict[str, Any]]:
    rows = session.execute(
        select(tm.TeamSpace, tm.TeamMember.role, tm.TeamMember.pinned_at)
        .join(tm.TeamMember, tm.TeamMember.space_id == tm.TeamSpace.id)
        .where(tm.TeamMember.user_id == user_id)
        .order_by(tm.TeamMember.pinned_at.desc(), tm.TeamSpace.created_at, tm.TeamSpace.id)
    )
    return [{**space_view(space, role), "pinned_at": pinned_at} if role != ROLE_GUEST else
            {"id": space.id, "name": space.name, "slug": space.slug, "icon": space.icon, "role": ROLE_GUEST,
             "issue_prefix": space.issue_prefix, "pinned_at": pinned_at} for space, role, pinned_at in rows]


def set_space_pinned(session: Session, space_id: str, user_id: str, pinned: bool) -> dict[str, Any]:
    member = session.get(tm.TeamMember, (space_id, user_id))
    if member is None or session.get(tm.TeamSpace, space_id) is None:
        raise TeamNotFound("team space not found", "team_space_not_found")
    if bool(member.pinned_at) != pinned:
        member.pinned_at = iso() if pinned else None
        publish(session, "space:pin_changed", {"space_id": space_id}, space_id=space_id,
                user_id=user_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
    return {"id": space_id, "pinned_at": member.pinned_at}


def member_view(member: tm.TeamMember, user: cm.User | None) -> dict[str, Any]:
    return {
        "space_id": member.space_id,
        "user_id": member.user_id,
        "role": member.role,
        "username": user.username if user else "",
        "display_name": (user.display_name or user.username) if user else "",
        "avatar": (user.avatar or "") if user else "",
        "kind": user.kind if user else USER_KIND_HUMAN,
        "created_at": member.created_at,
    }


def _display_name_managed(session: Session, user: cm.User) -> bool:
    raw = session.scalar(
        select(cm.PlatformSetting.value_json).where(cm.PlatformSetting.setting_key == ldap_auth.SETTINGS_KEY)
    )
    return ldap_auth.directory_manages_display_name(user.ldap_username, json_codec.loads(raw) if raw else None)


def profile_view(session: Session, user: cm.User) -> dict[str, Any]:
    """``avatar_missing``：设过头像、对象存储里却丢了（``avatar`` 是空串），客户端拿本机那份重新上传补回。

    ``display_name_managed``：显示名从 AD 同步，本人不能改（客户端把名字输入框置为只读）。
    """
    return {"id": user.id, "username": user.username, "display_name": user.display_name or user.username,
            "avatar": user.avatar or "", "avatar_missing": avatar_store.is_lost(session, user),
            "display_name_managed": _display_name_managed(session, user)}


def _profile_patch(body: dict[str, Any]) -> dict[str, Any]:
    patch: dict[str, Any] = {}
    if "display_name" in body:
        name = str(body.get("display_name") or "").strip()
        if not name:
            raise TeamError("display_name is required", "team_display_name_required")
        if len(name) > MAX_DISPLAY_NAME:
            raise TeamError(f"display_name exceeds {MAX_DISPLAY_NAME} characters", "team_display_name_too_long")
        patch["display_name"] = name
    if "avatar" in body:
        avatar = str(body.get("avatar") or "").strip()
        # 只收图片 data URL：不让 javascript: 或外链地址进别人的 <img>
        if avatar:
            try:
                if not is_image_data_url(avatar):
                    raise AvatarInvalid("avatar is not a data URL")
                check_image_data_url(avatar)
            except AvatarTooLarge as error:
                raise TeamError(str(error), "team_avatar_too_large") from error
            except AvatarInvalid as error:
                raise TeamError("avatar must be an image data URL", "team_avatar_invalid") from error
        patch["avatar"] = avatar or None
    return patch


def pin_views(session: Session, rows: list[tm.TeamPin]) -> list[dict[str, Any]]:
    """置顶视图带 ``title``：任务是「前缀-编号 标题」，项目是项目名，保存的视图是视图名；对象已删时为空串。
    侧栏按类型画图标：任务带 ``status`` / ``status_category`` / ``status_color``，项目带 ``icon``。
    任务未读时可以带一个落点，指向当前用户可访问的运行及其最后一条未删评论。"""
    rows = [row for row in rows if _pin_visible(session, row.item_type, row.item_id, row.user_id)]
    issue_ids = [r.item_id for r in rows if r.item_type == "issue"]
    project_ids = [r.item_id for r in rows if r.item_type == "project"]
    view_ids = [r.item_id for r in rows if r.item_type == "view"]
    titles: dict[str, str] = {}
    extra: dict[str, dict[str, Any]] = {}
    if issue_ids:
        issues = session.execute(
            select(tm.TeamIssue.id, tm.TeamIssue.number, tm.TeamIssue.title, tm.TeamIssue.status,
                   tm.TeamIssue.space_id, tm.TeamSpace.issue_prefix)
            .join(tm.TeamSpace, tm.TeamSpace.id == tm.TeamIssue.space_id)
            .where(tm.TeamIssue.id.in_(issue_ids))
        ).all()
        looks = {(sp, key): (category, color) for sp, key, category, color in session.execute(
            select(tm.TeamStatus.space_id, tm.TeamStatus.key, tm.TeamStatus.category, tm.TeamStatus.color)
            .where(tm.TeamStatus.space_id.in_({i.space_id for i in issues}), tm.TeamStatus.key.in_({i.status for i in issues}))
        )}
        for issue_id, number, title, status, space_id, prefix in issues:
            titles[issue_id] = f"{prefix}-{number} {title}"
            category, color = looks.get((space_id, status), (None, ""))
            extra[issue_id] = {"status": status, "status_category": category, "status_color": color}
    if project_ids:
        for project_id, title, icon, visibility in session.execute(
            select(tm.TeamProject.id, tm.TeamProject.title, tm.TeamProject.icon, tm.TeamProject.visibility)
            .where(tm.TeamProject.id.in_(project_ids))
        ):
            titles[project_id] = title
            extra[project_id] = {"icon": icon, "visibility": visibility}
    if view_ids:
        from awb_cp.team.issue_views import visible_to

        saved = {view.id: view for view in session.scalars(
            select(tm.TeamIssueView).where(tm.TeamIssueView.id.in_(view_ids)))}
        rows = [pin for pin in rows if pin.item_type != "view"
                or ((view := saved.get(pin.item_id)) is not None and visible_to(view, pin.user_id))]
        for view in saved.values():
            titles[view.id] = view.name
            extra[view.id] = {"view_scope": "my" if (view.config_json or {}).get("scope") == "my" else "issues"}
    unread = _pin_unread(session, rows, issue_ids) if issue_ids else {}
    return [{**_pin_view(r), "title": titles.get(r.item_id, ""), **extra.get(r.item_id, {}),
             **({"unread": (r.user_id, r.item_id) in unread, "unread_landing": unread.get((r.user_id, r.item_id))}
                if r.item_type == "issue" else {})} for r in rows]


def _pin_unread(session: Session, pins: list[tm.TeamPin], issue_ids: list[str]) -> dict[tuple[str, str], dict[str, Any] | None]:
    mark, issue, run, comment = tm.TeamIssueUnread, tm.TeamIssue, tm.TeamRun, tm.TeamComment
    last_reply = (select(comment.id)
                  .where(comment.issue_id == run.issue_id, comment.space_id == run.space_id,
                         comment.source_run_id == run.id, comment.deleted_at.is_(None))
                  .order_by(comment.created_at.desc(), comment.id.desc()).limit(1).correlate(run).scalar_subquery())
    results = session.execute(
        select(mark.user_id, mark.issue_id, run, last_reply)
        .join(issue, issue.id == mark.issue_id)
        .outerjoin(run, and_(run.id == mark.run_id, run.issue_id == issue.id, run.space_id == issue.space_id,
                            run.status.in_(("completed", "failed"))))
        .options(load_only(run.id, run.issue_id, run.space_id, run.kind, run.autopilot_run_id, run.context_json))
        .where(mark.user_id.in_({p.user_id for p in pins if p.item_type == "issue"}), mark.issue_id.in_(issue_ids))
    )
    return {
        (user_id, issue_id): {"run_id": row.id, "comment_id": comment_id}
        if row is not None and access.allows_run(session, row, access.member(user_id)) else None
        for user_id, issue_id, row, comment_id in results
    }


def _pin_visible(session: Session, kind: str, item_id: str, user_id: str) -> bool:
    if kind == "project":
        project = session.get(tm.TeamProject, item_id)
        return project is None or access.project_visible(session, project, access.member(user_id))
    if kind == "issue":
        issue = session.get(tm.TeamIssue, item_id)
        return issue is None or access.allows(session, issue.space_id, issue.project_id, access.member(user_id))
    return True


def _pin_view(row: tm.TeamPin) -> dict[str, Any]:
    return {
        "id": row.id,
        "space_id": row.space_id,
        "user_id": row.user_id,
        "item_type": row.item_type,
        "item_id": row.item_id,
        "position": row.position,
        "created_at": row.created_at,
    }


def _owner_count(session: Session, space_id: str, exclude: str | None = None) -> int:
    """启用中的真人 owner 数：停用 / 归档的 owner 谁也指望不上，不算「还留着一个」。"""
    stmt = (
        select(func.count())
        .select_from(tm.TeamMember)
        .join(cm.User, cm.User.id == tm.TeamMember.user_id)
        .where(tm.TeamMember.space_id == space_id, tm.TeamMember.role == ROLE_OWNER,
               cm.User.active.is_(True), cm.User.kind == USER_KIND_HUMAN)
        .with_for_update(of=tm.TeamMember)  # 当前读：REPEATABLE READ 的快照里数不到别人刚提交的改动
    )
    if exclude:
        stmt = stmt.where(tm.TeamMember.user_id != exclude)
    return int(session.scalar(stmt) or 0)


def _target(session: Session, space_id: str, user_id: str) -> tm.TeamMember:
    row = session.get(tm.TeamMember, (space_id, user_id))
    if row is None:
        raise TeamNotFound("member not found", "team_member_not_found")
    return row


def _keep_an_owner(session: Session, target: tm.TeamMember) -> None:
    """降级 / 移除 owner 前调用：先锁空间行，让并发的两个「最后一个 owner」操作串行，再数剩下的 owner。"""
    session.get(tm.TeamSpace, target.space_id, with_for_update=True, populate_existing=True)
    if target.role == ROLE_OWNER and _owner_count(session, target.space_id, exclude=target.user_id) < 1:
        raise TeamError("team space must have at least one active owner", "team_last_owner")


def _remove_member(ctx: TeamContext, session: Session, target: tm.TeamMember, actor_id: str,
                   actor_type: str = ACTOR_MEMBER) -> None:
    """移除 / 离开共用：删成员行，告诉剩下的人和被移除的人，最后通知第 2 项收尾。收尾会取消他名下员工的运行、推出
    chat:done 之类的事件，必须排在移出之后，否则投递时他还在房间里，会收到自己被移出那一刻的对话事件。"""
    space_id, user_id = target.space_id, target.user_id
    session.delete(target)
    session.execute(delete(tm.TeamProjectMember).where(tm.TeamProjectMember.space_id == space_id,
                                                       tm.TeamProjectMember.user_id == user_id))
    session.execute(delete(tm.TeamProjectPreference).where(tm.TeamProjectPreference.space_id == space_id,
                                                           tm.TeamProjectPreference.user_id == user_id))
    session.flush()
    payload = {"space_id": space_id, "user_id": user_id}
    publish(session, "member:removed", payload, space_id=space_id, actor_type=actor_type, actor_id=actor_id)
    # 他已不是成员，收不到上面那条；单发一条让他的切换器去掉这个团队空间，也让他离开空间房间
    publish(session, "member:removed", payload, space_id=space_id, user_id=user_id,
            actor_type=actor_type, actor_id=actor_id)
    ctx.bus.emit(session, "member.removed", space_id=space_id, user_id=user_id, actor_id=actor_id,
                 actor_type=actor_type)


def update_profile_row(session: Session, user_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """改本人显示名 / 头像。HTTP 与 ``user_profile_update`` 工具共用。"""
    patch = _profile_patch(body)
    row = session.get(cm.User, user_id)
    if row is None:
        raise TeamNotFound("user not found", "team_user_not_found")
    changed = {k: v for k, v in patch.items() if getattr(row, k) != v}
    if "display_name" in changed and _display_name_managed(session, row):
        raise TeamError("这个账号的显示名从 AD 同步，请在 AD 里改", "display_name_managed_by_directory")
    if changed:
        for key, value in changed.items():
            setattr(row, key, value)
        row.updated_at = iso_utc()
        # 照 Multica 成员资料变化：我所在的每个团队空间都推一条，名册、头像跟着刷新
        for member in session.scalars(select(tm.TeamMember).where(tm.TeamMember.user_id == row.id)):
            publish(session, "member:updated", {"member": member_view(member, row)}, space_id=member.space_id,
                    actor_type=ACTOR_MEMBER, actor_id=row.id)
    return profile_view(session, row)


def create_space_row(session: Session, user_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """建团队空间，创建者成为 owner。HTTP 与 ``space_create`` 工具共用。"""
    name = _name(body.get("name"))
    slug = str(body.get("slug") or "").strip().lower()
    if not slug:
        raise TeamError("slug is required", "team_slug_required")
    if len(slug) > MAX_SLUG or not SLUG_RE.match(slug):
        raise TeamError("slug must contain only lowercase letters, numbers, and hyphens", "team_slug_invalid")
    if slug in RESERVED_SLUGS:
        raise TeamError("slug is reserved", "team_slug_reserved")
    prefix = _prefix(body.get("issue_prefix")) or default_prefix(slug)
    now = iso()
    if session.scalar(select(tm.TeamSpace.id).where(tm.TeamSpace.slug == slug)):
        raise TeamConflict("team space slug already exists", "team_slug_taken")
    space = tm.TeamSpace(
        id=new_id("tsp"), name=name, slug=slug, issue_prefix=prefix,
        description=_text(body.get("description"), "description"), context=_text(body.get("context"), "context"),
        icon=_icon(body.get("icon")), settings_json={}, created_by=user_id,
        created_at=now, updated_at=now,
    )
    session.add(space)
    try:
        session.flush()
    except IntegrityError as error:  # 并发抢同一个 slug
        raise TeamConflict("team space slug already exists", "team_slug_taken") from error
    session.add(tm.TeamMember(space_id=space.id, user_id=user_id, role=ROLE_OWNER, created_at=now))
    seed_builtin_statuses(session, space.id)
    mark_onboarded(session, user_id, now)
    # 创建者别的设备上的切换器也要出现它
    publish(session, "space:created", {"space": space_view(space, ROLE_OWNER)}, space_id=space.id,
            user_id=user_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
    return space_view(space, ROLE_OWNER)


def update_space_row(session: Session, space_id: str, user_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """改团队空间设置（owner/admin）。HTTP 与 ``space_update`` 工具共用。"""
    role = require_admin(session, space_id, user_id)
    space = session.get(tm.TeamSpace, space_id)
    if "name" in body:
        space.name = _name(body["name"])
    if "icon" in body:
        space.icon = _icon(body["icon"])
    for key in ("description", "context"):
        if key in body:
            setattr(space, key, _text(body[key], key))
    if "issue_prefix" in body:
        space.issue_prefix = _prefix(body["issue_prefix"]) or space.issue_prefix
    if "settings" in body:
        if not isinstance(body["settings"], dict):
            raise TeamError("settings must be an object", "team_settings_invalid")
        unknown = sorted(set(body["settings"]) - SPACE_SETTING_KEYS)
        if unknown:
            raise TeamError(f"unknown space setting: {unknown[0]}", "team_settings_invalid")
        days = body["settings"].get("auto_archive_days")
        if days is not None and (isinstance(days, bool) or not isinstance(days, int) or not 1 <= days <= 365):
            raise TeamError("auto_archive_days must be an integer from 1 to 365, or null to turn it off",
                            "team_settings_invalid")
        instruction = body["settings"].get("system_wakeup_child_done_instruction")
        if instruction is not None:
            from awb_cp.team.triggers import CHILD_DONE_INSTRUCTION_MAX

            if not isinstance(instruction, str) or len(instruction.strip().encode("utf-8")) > CHILD_DONE_INSTRUCTION_MAX:
                raise TeamError(f"system_wakeup_child_done_instruction must be a string of at most "
                                f"{CHILD_DONE_INSTRUCTION_MAX} bytes, or null for the built-in instruction",
                                "team_settings_invalid")
        # 浅合并：只改传来的开关，值为 null 表示删掉这个开关
        merged = {**(space.settings_json or {}), **body["settings"]}
        space.settings_json = {k: v for k, v in merged.items() if v is not None}
        if "auto_archive_days" in body["settings"]:
            wake_job(session, "team-issue-auto-archive")
    space.updated_at = iso()
    publish(session, "space:updated", {"space": space_view(space)}, space_id=space_id,
            actor_type=ACTOR_MEMBER, actor_id=user_id)
    return space_view(space, role)


def insert_member(session: Session, space_id: str, target: cm.User, role: str, *, actor_type: str,
                  actor_id: str) -> dict[str, Any]:
    """成员行 + 通知。调用方已判过权限和目标。"""
    member = tm.TeamMember(space_id=space_id, user_id=target.id, role=role, created_at=iso())
    if not insert_if_absent(session, member):
        raise TeamConflict("user is already a member", "team_already_member")
    view = member_view(member, target)
    publish(session, "member:added", {"member": view}, space_id=space_id, actor_type=actor_type, actor_id=actor_id)
    # 单发给被加的人，让他的切换器出现这个团队空间
    space = space_view(session.get(tm.TeamSpace, space_id), role)
    publish(session, "member:added", {"member": view, "space": space}, space_id=space_id, user_id=target.id,
            actor_type=actor_type, actor_id=actor_id)
    return view


def add_member_row(session: Session, space_id: str, actor_id: str, user_id: str, role: str) -> dict[str, Any]:
    """加真人成员（owner/admin）。HTTP 与 ``space_member_invite`` 工具共用。"""
    require_admin(session, space_id, actor_id)
    if role not in (ROLE_ADMIN, ROLE_MEMBER):
        # 照 Multica 邀请：只能给 admin/member，owner 要加入后再由 owner 提升
        raise TeamError("role must be admin or member", "team_role_invalid")
    target = session.get(cm.User, user_id) if user_id else None
    if target is None or target.kind != USER_KIND_HUMAN or not target.active:
        raise TeamNotFound("user not found", "team_user_not_found")
    if session.get(tm.TeamMember, (space_id, user_id)) is not None:
        raise TeamConflict("user is already a member", "team_already_member")
    return insert_member(session, space_id, target, role, actor_type=ACTOR_MEMBER, actor_id=actor_id)


def is_demotion(old_role: str | None, new_role: str) -> bool:
    """新角色等级低于旧角色；不在空间里（old_role 为 None）的不算降级。"""
    return old_role is not None and ROLE_LEVEL[new_role] < ROLE_LEVEL[old_role]


def role_change_allowed(user: cm.User, old_role: str | None, new_role: str) -> bool:
    """加入或改成某个角色，要求账号启用中；只有降级不要求，停用的 owner 离职后仍能被降下来。"""
    return bool(user.active) or is_demotion(old_role, new_role)


def set_member_role(session: Session, space_id: str, target: tm.TeamMember, role: str, *, actor_type: str,
                    actor_id: str) -> dict[str, Any]:
    """改角色。降级 owner 时至少还留一个启用中的 owner；角色有变化才记空间动态。调用方已判过权限和目标账号。"""
    if role != ROLE_OWNER:
        _keep_an_owner(session, target)
    previous = target.role
    target.role = role
    if previous == ROLE_GUEST and role != ROLE_GUEST:
        target.guest_project_ids = None
        publish(session, "guest:promoted", {"space_id": space_id}, space_id=space_id, user_id=target.user_id,
                actor_type=actor_type, actor_id=actor_id)
    view = member_view(target, session.get(cm.User, target.user_id))
    publish(session, "member:updated", {"member": view}, space_id=space_id, actor_type=actor_type,
            actor_id=actor_id)
    if previous != role:
        record_activity(session, space_id=space_id, issue_id=None, actor_type=actor_type, actor_id=actor_id,
                        action="member_role_changed",
                        details={"user_id": target.user_id, "from_role": previous, "to_role": role})
    return view


def delete_space_flow(ctx: TeamContext, space_id: str, *, actor_type: str, actor_id: str) -> None:
    """删团队空间：团队侧 owner 和管理端共用。权限由调用方判。"""
    with ctx.session() as session:
        if session.get(tm.TeamSpace, space_id) is None:
            raise TeamNotFound("team space not found", "team_space_not_found")
        members = space_member_ids(session, space_id)
        # 别的项先收尾（如数字员工的 AI 用户、节点上的工位）；未订阅时无事发生
        ctx.bus.emit(session, "space.deleted", space_id=space_id, actor_id=actor_id, actor_type=actor_type)
        blob_ids = list(session.scalars(select(tm.TeamBlob.id).where(tm.TeamBlob.space_id == space_id)))
        batch_keys = list(session.scalars(select(tm.TeamChatEventBatch.object_key).where(
            tm.TeamChatEventBatch.chat_id.in_(select(tm.TeamChat.id).where(tm.TeamChat.space_id == space_id)))))
        # 共享文件夹的当前内容和历史版本：行随下面按 space_id 一起删，对象存储里的内容要单独删
        file_keys = set(session.scalars(select(tm.TeamProjectFile.object_key).where(
            tm.TeamProjectFile.space_id == space_id)))
        file_keys |= set(session.scalars(select(tm.TeamProjectFileVersion.object_key).where(
            tm.TeamProjectFileVersion.space_id == space_id)))
        for child, column, parent, parent_key in _CHILD_TABLES:
            parent_ids = select(getattr(parent, parent_key)).where(parent.space_id == space_id)
            session.execute(delete(child).where(getattr(child, column).in_(parent_ids)))
        for table in tm.TeamSpace.metadata.sorted_tables:
            if table.name.startswith("team_") and "space_id" in table.c:
                session.execute(delete(table).where(table.c.space_id == space_id))
        session.execute(delete(tm.TeamSpace).where(tm.TeamSpace.id == space_id))
        for member_id in members:
            publish(session, "space:deleted", {"space_id": space_id}, space_id=space_id, user_id=member_id,
                    actor_type=actor_type, actor_id=actor_id)
    for blob_id in blob_ids:
        delete_blob_object(ctx, blob_id)
    for key in batch_keys:
        ctx.objects.delete(key)
    for key in file_keys - {""}:
        ctx.objects.delete(key)


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)

    # ------------------------------------------------------------------ 团队空间

    @router.post("/v1/spaces")
    def create_space(body: dict[str, Any] = Body(default_factory=dict), user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(create_space_row(session, user["id"], body))

    @router.get("/v1/spaces")
    def list_spaces(user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(list_member_spaces(session, user["id"]))

    @router.put("/v1/spaces/{space_id}/pin")
    def pin_space(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                  user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(set_space_pinned(session, space_id, user["id"], parse_bool(body.get("pinned"), "pinned")))

    @router.get("/v1/spaces/{space_id}")
    def get_space(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            membership = session.get(tm.TeamMember, (space_id, user["id"]))
            space = session.get(tm.TeamSpace, space_id)
            if membership and membership.role == ROLE_GUEST and space:
                return ok({"id": space.id, "name": space.name, "slug": space.slug, "icon": space.icon,
                           "role": ROLE_GUEST, "settings": {}})
            role = require_member(session, space_id, user["id"])
            return ok(space_view(space, role))

    @router.patch("/v1/spaces/{space_id}")
    def update_space(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(update_space_row(session, space_id, user["id"], body))

    @router.delete("/v1/spaces/{space_id}")
    def delete_space(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            if require_member(session, space_id, user["id"]) != ROLE_OWNER:
                raise TeamForbidden("only an owner can delete the team space", "team_owner_required")
        delete_space_flow(ctx, space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
        return ok({"deleted": True})

    @router.post("/v1/spaces/{space_id}/leave")
    def leave_space(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            target = _target(session, space_id, user["id"])
            _keep_an_owner(session, target)
            _remove_member(ctx, session, target, user["id"])
        return ok({"left": True})

    # ------------------------------------------------------------------ 成员

    @router.get("/v1/spaces/{space_id}/members")
    def list_members(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            rows = session.execute(
                select(tm.TeamMember, cm.User)
                .outerjoin(cm.User, cm.User.id == tm.TeamMember.user_id)
                .where(tm.TeamMember.space_id == space_id)
                .order_by(tm.TeamMember.created_at, tm.TeamMember.user_id)
            ).all()
            return ok([member_view(m, u) for m, u in rows])

    @router.get("/v1/spaces/{space_id}/candidates")
    def list_candidates(space_id: str, q: str = Query(default=""), after: str = Query(default=""), user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
            members = select(tm.TeamMember.user_id).where(tm.TeamMember.space_id == space_id)
            stmt = select(cm.User).where(
                cm.User.kind == USER_KIND_HUMAN, cm.User.active.is_(True), cm.User.id.not_in(members)
            )
            if q.strip():
                like = f"%{q.strip().lower()}%"
                stmt = stmt.where(or_(func.lower(cm.User.username).like(like),
                                      func.lower(cm.User.display_name).like(like)))
            if after:
                stmt = stmt.where(cm.User.username > after)
            rows = session.scalars(stmt.order_by(cm.User.username).limit(CANDIDATE_LIMIT)).all()
            return ok([{"user_id": u.id, "username": u.username, "display_name": u.display_name or u.username,
                        "avatar": u.avatar or ""} for u in rows])

    @router.post("/v1/spaces/{space_id}/members")
    def add_member(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                   user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(add_member_row(session, space_id, user["id"], str(body.get("user_id") or ""),
                                     str(body.get("role") or ROLE_MEMBER)))

    @router.patch("/v1/spaces/{space_id}/members/{user_id}")
    def update_member(space_id: str, user_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        with ctx.session() as session:
            my_role = require_admin(session, space_id, user["id"])
            target = _target(session, space_id, user_id)
            role = str(body.get("role") or "")
            if role not in ROLES:
                raise TeamError("invalid member role", "team_role_invalid")
            if ROLE_OWNER in (target.role, role) and my_role != ROLE_OWNER:
                raise TeamForbidden("only an owner can change owner roles", "team_owner_required")
            if not role_change_allowed(session.get(cm.User, user_id), target.role, role):
                raise TeamNotFound("user not found", "team_user_not_found")
            return ok(set_member_role(session, space_id, target, role, actor_type=ACTOR_MEMBER,
                                      actor_id=user["id"]))

    @router.delete("/v1/spaces/{space_id}/members/{user_id}")
    def remove_member(space_id: str, user_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            my_role = require_admin(session, space_id, user["id"])
            target = _target(session, space_id, user_id)
            if target.role == ROLE_OWNER and my_role != ROLE_OWNER:
                raise TeamForbidden("only an owner can remove an owner", "team_owner_required")
            _keep_an_owner(session, target)
            _remove_member(ctx, session, target, user["id"])
        return ok({"removed": True})

    # ------------------------------------------------------------------ 个人资料

    @router.get("/v1/me/profile")
    def get_profile(user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = session.get(cm.User, user["id"])
            if row is None:
                raise TeamNotFound("user not found", "team_user_not_found")
            return ok(profile_view(session, row))

    @router.patch("/v1/me/profile")
    def update_profile(body: dict[str, Any] = Body(default_factory=dict), user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(update_profile_row(session, user["id"], body))

    # ------------------------------------------------------------------ 置顶（个人）

    @router.get("/v1/spaces/{space_id}/pins")
    def list_pins(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            rows = session.scalars(
                select(tm.TeamPin)
                .where(tm.TeamPin.space_id == space_id, tm.TeamPin.user_id == user["id"])
                .order_by(tm.TeamPin.position, tm.TeamPin.created_at)
            ).all()
            return ok(pin_views(session, list(rows)))

    @router.post("/v1/spaces/{space_id}/pins")
    def create_pin(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                   user: dict = Depends(current_user)):
        item_type, item_id = str(body.get("item_type") or ""), str(body.get("item_id") or "")
        from awb_cp.team.issue_views import visible_to

        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            if item_type not in PIN_TYPES:
                raise TeamError("item_type must be 'issue', 'project' or 'view'", "team_pin_item_invalid")
            model = {"issue": tm.TeamIssue, "project": tm.TeamProject, "view": tm.TeamIssueView}[item_type]
            item = session.get(model, item_id) if item_id else None
            if item is None or item.space_id != space_id or (
                    item_type == "view" and not visible_to(item, user["id"])) or not _pin_visible(
                        session, item_type, item_id, user["id"]):
                raise TeamNotFound(f"{item_type} not found", f"team_{item_type}_not_found")
            top = session.scalar(select(func.max(tm.TeamPin.position)).where(
                tm.TeamPin.space_id == space_id, tm.TeamPin.user_id == user["id"]))
            pin = tm.TeamPin(id=new_id("tpin"), space_id=space_id, user_id=user["id"], item_type=item_type,
                             item_id=item_id, position=float(top or 0) + 1, created_at=iso())
            if not insert_if_absent(session, pin):  # 唯一键 uq_team_pins：先查后插会让并发的两次置顶一个 500
                raise TeamConflict("item already pinned", "team_pin_exists")
            view = pin_views(session, [pin])[0]
            publish(session, "pin:created", {"pin": view}, space_id=space_id, user_id=user["id"],
                    actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(view)

    @router.put("/v1/spaces/{space_id}/pins/reorder")
    def reorder_pins(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        items = body.get("items")
        if not isinstance(items, list) or not all(isinstance(i, dict) for i in items):
            raise TeamError("items must be a list of {id, position}", "team_pin_reorder_invalid")
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            positions = {str(i.get("id")): parse_position(i.get("position", 0)) for i in items}
            rows = session.scalars(select(tm.TeamPin).where(
                tm.TeamPin.space_id == space_id, tm.TeamPin.user_id == user["id"],
                tm.TeamPin.id.in_(list(positions)),
            )).all()
            rows = [row for row in rows if _pin_visible(session, row.item_type, row.item_id, user["id"])]
            for row in rows:
                row.position = positions[row.id]
            publish(session, "pin:reordered", {"items": [{"id": r.id, "position": r.position} for r in rows]},
                    space_id=space_id, user_id=user["id"], actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(pin_views(session, sorted(rows, key=lambda r: r.position)))

    @router.delete("/v1/pins/{pin_id}")
    def delete_pin(pin_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            pin = session.get(tm.TeamPin, pin_id)
            if pin is None or pin.user_id != user["id"]:
                raise TeamNotFound("pin not found", "team_pin_not_found")
            require_member(session, pin.space_id, user["id"])
            session.delete(pin)
            publish(session, "pin:deleted", {"pin_id": pin.id, "item_type": pin.item_type, "item_id": pin.item_id},
                    space_id=pin.space_id, user_id=user["id"], actor_type=ACTOR_MEMBER, actor_id=user["id"])
        return ok({"deleted": True})
