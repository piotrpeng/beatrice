"""第 4 项（控制面）：评论、线程解决与结论、表情、附件关联、任务时间线。行为照 Multica comments。

服务对象挂在 ``ctx.services["comments"]``；数字员工经 MCP 工具（第 7 项）写评论时调同一套函数。

- ``GET    /team/v1/issues/{id}/comments``       全部评论（时间正序，含线程字段、表情、附件）
- ``POST   /team/v1/issues/{id}/comments``       ``{content, type?, parent_id?, attachment_ids?, suppress_employee_ids?,
  steer_run_ids?}`` → 评论视图 + ``trigger_outcomes``
- ``PATCH  /team/v1/comments/{id}``              ``{content, attachment_ids?, expected_revision?, suppress_employee_ids?}`` → 评论视图 +
  ``trigger_outcomes``；给了 ``suppress_employee_ids`` 就换掉这条评论记着的「这次不叫醒」名单（照 Multica UpdateComment）
- ``DELETE /team/v1/comments/{id}``              有回复的留墓碑（``deleted_at`` 有值、``content`` 为空），否则真删
- ``POST   /team/v1/comments/{id}/resolve``      线程根 → 整条讨论已解决；回复 → 设为结论并解决
- ``DELETE /team/v1/comments/{id}/resolve``      重开该评论所在的讨论
- ``POST|DELETE /team/v1/comments/{id}/reactions`` ``{emoji}``；任务本身的表情 ``POST|DELETE /team/v1/issues/{id}/reactions``
- ``GET    /team/v1/issues/{id}/timeline``       最新一页评论与动态 ``{entries, next_cursor}``，用 cursor 取更早的记录
- ``GET    /team/v1/issues/{id}/timeline/thread/{comment_id}``  评论定位所需讨论上下文
- ``GET    /team/v1/issues/{id}/timeline/search``  页内查找，返回匹配的评论正文和讨论折叠所需字段
- ``GET    /team/v1/issues/{id}/timeline/attachments``  描述及所有评论的附件顺序

线程状态都记在线程根上：``resolved_at`` / ``resolved_by_*`` / ``conclusion_comment_id``。
批注照 Multica 由客户端拼成 Markdown 引用，服务端不建表。
"""

from __future__ import annotations

import base64
import binascii
import html
import json
import re
import sys
from collections import defaultdict
from datetime import datetime
from typing import Any

from fastapi import APIRouter, Body, Depends, Header, Query
from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.orm import Session, aliased

from awb_common import json_codec
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ROLE_ADMIN,
    ROLE_OWNER,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    check_revision,
    insert_if_absent,
    iso,
    member_role,
    new_id,
    ok,
    publish,
    require_member,
    sha256_hex,
    user_dependency,
)
from awb_cp.team.issues import (
    attachment_view,
    detach_attachment,
    get_issue,
    link_attachments,
    load_issue_for_user,
    reaction_view,
)

#: 评论列是 MySQL TEXT，最多 65535 字节
MAX_CONTENT_BYTES = 65535
#: 客户端（桌面、数字员工的工具）只能发这两种；status_change / system 只给服务端内部（如运行失败留言）
AUTHORABLE_TYPES = ("comment", "progress_update")
COMMENT_TYPES = ("comment", "status_change", "progress_update", "system")


# ---------------------------------------------------------------------------
# 视图
# ---------------------------------------------------------------------------


def comment_views(session: Session, comments: list[tm.TeamComment]) -> list[dict[str, Any]]:
    if not comments:
        return []
    ids = [c.id for c in comments]
    reactions: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in session.scalars(select(tm.TeamReaction).where(
            tm.TeamReaction.target_type == "comment", tm.TeamReaction.target_id.in_(ids))
            .order_by(tm.TeamReaction.created_at)):
        reactions[r.target_id].append(reaction_view(r))
    attachments: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for a in session.scalars(select(tm.TeamAttachment).where(tm.TeamAttachment.comment_id.in_(ids))
                             .order_by(tm.TeamAttachment.created_at, tm.TeamAttachment.id)):
        attachments[a.comment_id].append(attachment_view(a))
    return [{
        "id": c.id,
        "issue_id": c.issue_id,
        "space_id": c.space_id,
        "author_type": c.author_type,
        "author_id": c.author_id,
        "content": c.content,
        "type": c.type,
        "parent_id": c.parent_id,
        "thread_root_id": c.thread_root_id,
        "resolved_at": c.resolved_at,
        "resolved_by_type": c.resolved_by_type,
        "resolved_by_id": c.resolved_by_id,
        "conclusion_comment_id": c.conclusion_comment_id,
        "source_run_id": c.source_run_id,
        "quick_action_id": c.quick_action_id,
        "suppressed_employee_ids": c.suppressed_employee_ids_json or [],
        "details": {k: v for k, v in (c.details_json or {}).items() if k != "_submission"} or None,
        "revision": int(c.revision),
        "deleted_at": c.deleted_at,
        "created_at": c.created_at,
        "updated_at": c.updated_at,
        "reactions": reactions.get(c.id, []),
        "attachments": attachments.get(c.id, []),
    } for c in comments]


def comment_view(session: Session, comment: tm.TeamComment) -> dict[str, Any]:
    return comment_views(session, [comment])[0]


def list_comments(session: Session, issue_id: str) -> list[tm.TeamComment]:
    return list(session.scalars(select(tm.TeamComment).where(tm.TeamComment.issue_id == issue_id)
                                .order_by(tm.TeamComment.created_at, tm.TeamComment.id)))


TIMELINE_PAGE_SIZE = 80
_MARKDOWN_ESCAPE = re.compile(r"\\([!-/:-@\x5b-\x60{-~])")


def _timeline_cursor(cursor: str | None) -> tuple[str, str] | None:
    if cursor is None:
        return None
    try:
        at, item_id = json_codec.loads(base64.b64decode(cursor, altchars=b"-_", validate=True))
        if not isinstance(at, str) or len(at) > 40 or datetime.fromisoformat(at).tzinfo is None:
            raise ValueError
        if not isinstance(item_id, str) or not item_id or len(item_id) > 64:
            raise ValueError
    except (ValueError, TypeError, binascii.Error) as exc:
        raise TeamError("invalid timeline cursor", "team_timeline_cursor_invalid") from exc
    return at, item_id


def _comment_entries(session: Session, comments: list[tm.TeamComment]) -> list[dict[str, Any]]:
    return [{**view, "type": "comment", "comment_type": view["type"]} for view in comment_views(session, comments)]


def timeline(session: Session, issue: tm.TeamIssue, cursor: str | None = None, *,
             principals: access.Principals = None) -> dict[str, Any]:
    """按创建时间与 ID 分页，补齐本页回复所属的讨论根。"""
    before = _timeline_cursor(cursor)
    C, A = tm.TeamComment, tm.TeamActivity
    candidates = []
    for model in (C, A):
        query = select(model).where(model.issue_id == issue.id)
        if before:
            at, item_id = before
            query = query.where(or_(model.created_at < at, and_(model.created_at == at, model.id < item_id)))
        candidates.extend(session.scalars(query.order_by(model.created_at.desc(), model.id.desc())
                                          .limit(TIMELINE_PAGE_SIZE + 1)))
    page = sorted(candidates, key=lambda item: (item.created_at, item.id), reverse=True)[:TIMELINE_PAGE_SIZE]
    comments = [item for item in page if isinstance(item, C)]
    roots = {c.thread_root_id for c in comments} - {c.id for c in comments}
    if roots:
        comments.extend(session.scalars(select(C).where(C.issue_id == issue.id, C.id.in_(roots))))
    entries = _comment_entries(session, comments)

    def visible_duplicate_ref(ref: str) -> bool:
        other = session.get(tm.TeamIssue, ref)
        return bool(other and other.space_id == issue.space_id
                    and access.allows(session, issue.space_id, other.project_id, principals))

    entries.extend({"type": "activity", "id": a.id, "issue_id": a.issue_id, "actor_type": a.actor_type,
                    "actor_id": a.actor_id, "action": a.action,
                    "details": access.redact_activity_references(a.action, a.details_json or {}, visible_duplicate_ref),
                    "created_at": a.created_at} for a in page if isinstance(a, A))
    entries = [entry for entry in entries if entry["type"] != "activity" or
               access.activity_visible(session, issue.space_id, entry["action"], entry["details"], principals)]
    entries.sort(key=lambda e: (e["created_at"], e["id"]))
    next_cursor = None
    if len(candidates) > len(page):
        last = page[-1]
        next_cursor = base64.urlsafe_b64encode(json.dumps([last.created_at, last.id]).encode()).decode()
    return {"entries": entries, "next_cursor": next_cursor}


# ---------------------------------------------------------------------------
# 内部
# ---------------------------------------------------------------------------


def get_comment(session: Session, comment_id: str, *, live: bool = True) -> tm.TeamComment:
    comment = session.get(tm.TeamComment, comment_id) if comment_id else None
    if comment is None or (live and comment.deleted_at):
        raise TeamNotFound("comment not found", "team_comment_not_found")
    return comment


def _content(content: Any) -> str:
    text = str(content or "")
    if not text.strip():
        raise TeamError("content is required", "team_comment_invalid")
    if len(text.encode("utf-8")) > MAX_CONTENT_BYTES:
        raise TeamError(f"content is larger than {MAX_CONTENT_BYTES} bytes", "team_comment_too_large")
    return text


def _touch_issue(issue: tm.TeamIssue) -> None:
    issue.revision = int(issue.revision) + 1
    issue.last_activity_at = iso()


def _payload(session: Session, comment: tm.TeamComment, issue: tm.TeamIssue, **extra: Any) -> dict[str, Any]:
    return {"comment": comment_view(session, comment), "issue_id": issue.id, "issue_revision": int(issue.revision),
            "issue_last_activity_at": issue.last_activity_at, **extra}


def _can_moderate(session: Session, comment: tm.TeamComment, actor_type: str, actor_id: str) -> bool:
    """作者本人，或团队空间 owner/admin（真人）。"""
    if comment.author_type == actor_type and comment.author_id == actor_id:
        return True
    return actor_type == ACTOR_MEMBER and member_role(session, comment.space_id, actor_id) in (ROLE_OWNER, ROLE_ADMIN)


def _set_resolution(root: tm.TeamComment, actor_type: str | None, actor_id: str | None,
                    conclusion_id: str | None) -> None:
    root.resolved_at = iso() if actor_type else None
    root.resolved_by_type, root.resolved_by_id = actor_type, actor_id
    root.conclusion_comment_id = conclusion_id
    root.updated_at = iso()


# ---------------------------------------------------------------------------
# 写入（服务函数）
# ---------------------------------------------------------------------------


def create_comment(
    session: Session, ctx: TeamContext, *, issue_id: str, actor_type: str, actor_id: str, content: str,
    type: str = "comment", parent_id: str | None = None, attachment_ids: list[str] | None = None,
    inline_attachment_ids: list[str] | None = None,
    suppress_employee_ids: list[str] | None = None, steer_run_ids: list[str] | None = None,
    run_id: str | None = None, outcomes: list[Any] | None = None, quick_action_id: str | None = None,
    details: dict[str, Any] | None = None, request_id: str | None = None,
) -> tm.TeamComment:
    """发评论或回复。``quick_action_id`` 只给快捷操作（第 16 项）服务端内部用，客户端不能设。``parent_id`` 必须同任务；在已解决的讨论里回复会自动重开。
    ``attachment_ids`` 是先上传好的 blob id；带附件时不插话（运行中的一轮只收文字，照 Multica）。
    ``details`` 只给平台写的句子：文案 key + 参数，``content`` 照旧是英文原文。"""
    issue = get_issue(session, issue_id)
    text = _content(content)
    if type not in COMMENT_TYPES:
        raise TeamError(f"type must be one of {', '.join(COMMENT_TYPES)}", "team_comment_invalid")
    comment_id = new_id("tcmt")
    fingerprint = None
    if request_id is not None:
        if not isinstance(request_id, str) or not request_id.strip() or len(request_id) > 128:
            raise TeamError("request_id must be a nonempty string of at most 128 characters", "team_comment_invalid")
        session.refresh(issue, with_for_update=True)
        access.require_issue(session, issue, access.for_actor(session, actor_type, actor_id, run_id))
        scope = json.dumps([issue.id, actor_type, actor_id, request_id], separators=(",", ":"))
        comment_id = f"tcmt_{sha256_hex(scope)[:32]}"
        fingerprint = sha256_hex(json.dumps(
            [text, type, parent_id, attachment_ids or [], inline_attachment_ids or [],
             suppress_employee_ids or [], steer_run_ids or []], separators=(",", ":"),
        ))
        previous = session.get(tm.TeamComment, comment_id, with_for_update=True)
        if previous is not None:
            submission = (previous.details_json or {}).get("_submission") or {}
            if previous.deleted_at or submission.get("fingerprint") != fingerprint:
                raise TeamConflict("request_id has already been used", "team_comment_request_conflict")
            if outcomes is not None:
                outcomes.extend(submission.get("outcomes") or [])
            return previous
    root: tm.TeamComment | None = None
    if parent_id:
        parent = session.get(tm.TeamComment, parent_id)
        if parent is None or parent.issue_id != issue.id:
            raise TeamError("parent comment not found on this issue", "team_comment_parent_invalid")
        root = session.get(tm.TeamComment, parent.thread_root_id)
    now = iso()
    comment = tm.TeamComment(
        id=comment_id, issue_id=issue.id, space_id=issue.space_id, author_type=actor_type, author_id=actor_id,
        content=text, type=type, parent_id=parent_id or None, source_run_id=run_id, quick_action_id=quick_action_id,
        suppressed_employee_ids_json=list(suppress_employee_ids or []), revision=1, created_at=now, updated_at=now,
        **({"details_json": details} if details else {}),
    )
    comment.thread_root_id = root.id if root is not None else comment.id
    session.add(comment)
    session.flush()
    linked = link_attachments(session, space_id=issue.space_id, issue_id=issue.id, comment_id=comment.id,
                              blob_ids=attachment_ids, uploader_type=actor_type, uploader_id=actor_id, run_id=run_id)
    linked += link_attachments(session, space_id=issue.space_id, issue_id=issue.id, comment_id=comment.id,
                               blob_ids=inline_attachment_ids, uploader_type=actor_type, uploader_id=actor_id,
                               run_id=run_id, embedded=True)
    _touch_issue(issue)
    publish(session, "comment:created", _payload(session, comment, issue, issue_title=issue.title,
                                                 issue_status=issue.status, issue_assignee_type=issue.assignee_type,
                                                 issue_assignee_id=issue.assignee_id),
            space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)
    if root is not None and root.resolved_at:
        _set_resolution(root, None, None, None)
        publish(session, "comment:unresolved", _payload(session, root, issue), space_id=issue.space_id,
                actor_type=actor_type, actor_id=actor_id)
        ctx.bus.emit(session, "comment.unresolved", comment=root, issue=issue, actor_type=actor_type,
                     actor_id=actor_id, run_id=run_id)
    from awb_cp.team.skill_selection import explicit_skill_ids
    can_steer = not linked and not (actor_type == ACTOR_MEMBER and explicit_skill_ids(text))
    receipts = outcomes if outcomes is not None else []
    ctx.bus.emit(session, "comment.created", comment=comment, issue=issue, actor_type=actor_type, actor_id=actor_id,
                 suppress_employee_ids=list(suppress_employee_ids or []),
                 steer_run_ids=list(steer_run_ids or []) if can_steer else [], steer_allowed=can_steer, run_id=run_id,
                 outcomes=receipts)
    if fingerprint:
        comment.details_json = {**(comment.details_json or {}),
                                "_submission": {"fingerprint": fingerprint, "outcomes": receipts}}
    return comment


def update_comment(
    session: Session, ctx: TeamContext, comment_id: str, *, actor_type: str, actor_id: str, content: str,
    attachment_ids: list[str] | None = None, inline_attachment_ids: list[str] | None = None,
    expected_revision: int | None = None, outcomes: list[Any] | None = None, run_id: str | None = None, suppress_employee_ids: list[str] | None = None,
) -> tm.TeamComment:
    """编辑：作者本人或 owner/admin；数字员工发的评论别人只能删不能改。改后发 comment.updated 让触发重算。"""
    comment = get_comment(session, comment_id)
    if not _can_moderate(session, comment, actor_type, actor_id):
        raise TeamForbidden("only the comment author or an admin can edit", "team_comment_forbidden")
    if comment.author_type == ACTOR_EMPLOYEE and (actor_type, actor_id) != (comment.author_type, comment.author_id):
        raise TeamForbidden("comments from digital employees can only be deleted", "team_comment_forbidden")
    if expected_revision is not None:
        session.refresh(comment, with_for_update=True)  # 先锁行再比版本，并发的两个写才会串行
        check_revision(expected_revision, comment.revision, "comment was changed by someone else; reload and retry",
                       "team_comment_revision_conflict", lambda: {"comment": comment_view(session, comment)})
    issue = get_issue(session, comment.issue_id)
    text = _content(content)
    prev_content = comment.content
    linked = link_attachments(session, space_id=issue.space_id, issue_id=issue.id, comment_id=comment.id,
                              blob_ids=attachment_ids, uploader_type=actor_type, uploader_id=actor_id, run_id=run_id)
    linked += link_attachments(session, space_id=issue.space_id, issue_id=issue.id, comment_id=comment.id,
                               blob_ids=inline_attachment_ids, uploader_type=actor_type, uploader_id=actor_id,
                               run_id=run_id, embedded=True)
    if text == prev_content and not linked:
        return comment
    comment.content = text
    if suppress_employee_ids is not None:
        comment.suppressed_employee_ids_json = list(suppress_employee_ids)
    comment.revision = int(comment.revision) + 1
    comment.updated_at = iso()
    _touch_issue(issue)
    publish(session, "comment:updated", _payload(session, comment, issue), space_id=issue.space_id,
            actor_type=actor_type, actor_id=actor_id)
    ctx.bus.emit(session, "comment.updated", comment=comment, issue=issue, prev_content=prev_content,
                 actor_type=actor_type, actor_id=actor_id, run_id=run_id,
                 outcomes=outcomes if outcomes is not None else [])
    return comment


def delete_comment(session: Session, ctx: TeamContext, comment_id: str, *, actor_type: str, actor_id: str,
                   run_id: str | None = None) -> None:
    """照 Multica deleteComment：有回复的留墓碑（清空内容、表情、附件），否则真删，并顺带删掉因此没了回复的墓碑祖先。"""
    comment = get_comment(session, comment_id)
    if not _can_moderate(session, comment, actor_type, actor_id):
        raise TeamForbidden("only the comment author or an admin can delete", "team_comment_forbidden")
    issue = get_issue(session, comment.issue_id)
    ctx.bus.emit(session, "comment.deleted", comment=comment, issue=issue, actor_type=actor_type, actor_id=actor_id,
                 run_id=run_id)
    _touch_issue(issue)

    def strip(c: tm.TeamComment) -> None:
        for r in session.scalars(select(tm.TeamReaction).where(
                tm.TeamReaction.target_type == "comment", tm.TeamReaction.target_id == c.id)):
            session.delete(r)
        for a in session.scalars(select(tm.TeamAttachment).where(tm.TeamAttachment.comment_id == c.id)):
            detach_attachment(session, ctx, a, actor_type=actor_type, actor_id=actor_id, run_id=run_id)

    def has_replies(c: tm.TeamComment) -> bool:
        return session.scalar(select(tm.TeamComment.id).where(tm.TeamComment.parent_id == c.id).limit(1)) is not None

    root = session.get(tm.TeamComment, comment.thread_root_id)
    if root is not None and root.conclusion_comment_id == comment.id:
        root.conclusion_comment_id = None
        if root is not comment:
            publish(session, "comment:updated", _payload(session, root, issue), space_id=issue.space_id,
                    actor_type=actor_type, actor_id=actor_id)
    strip(comment)
    if has_replies(comment):
        comment.content, comment.deleted_at = "", iso()
        comment.revision = int(comment.revision) + 1
        comment.updated_at = comment.deleted_at
        publish(session, "comment:updated", _payload(session, comment, issue), space_id=issue.space_id,
                actor_type=actor_type, actor_id=actor_id)
        return
    cursor: tm.TeamComment | None = comment
    while cursor is not None:
        parent = session.get(tm.TeamComment, cursor.parent_id) if cursor.parent_id else None
        removed_id = cursor.id
        # 运行行里存着触发它的评论 id；评论被硬删后这个引用会指向不存在的行，
        # 运行完成时兜底评论按它找父评论就会整笔回滚。删评论的同一个事务里清掉。
        session.execute(
            update(tm.TeamRun)
            .where(tm.TeamRun.trigger_comment_id == removed_id)
            .values(trigger_comment_id=None)
        )
        session.delete(cursor)
        session.flush()
        publish(session, "comment:deleted", {"issue_id": issue.id, "comment_id": removed_id,
                                             "issue_revision": int(issue.revision)},
                space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)
        cursor = parent if parent is not None and parent.deleted_at and not has_replies(parent) else None


def resolve_comment(session: Session, ctx: TeamContext, comment_id: str, *, actor_type: str,
                    actor_id: str, run_id: str | None = None) -> tm.TeamComment:
    """线程根 → 整条讨论标为已解决；回复 → 设为这条讨论的结论（一条讨论只一个结论）并解决。返回线程根。"""
    comment = get_comment(session, comment_id)
    root = get_comment(session, comment.thread_root_id, live=False)
    conclusion = None if comment.id == root.id else comment.id
    if root.resolved_at and root.conclusion_comment_id == conclusion:
        return root
    issue = get_issue(session, comment.issue_id)
    _set_resolution(root, actor_type, actor_id, conclusion)
    _touch_issue(issue)
    publish(session, "comment:resolved", _payload(session, root, issue), space_id=issue.space_id,
            actor_type=actor_type, actor_id=actor_id)
    ctx.bus.emit(session, "comment.resolved", comment=root, issue=issue, actor_type=actor_type, actor_id=actor_id,
                 run_id=run_id)
    return root


def unresolve_comment(session: Session, ctx: TeamContext, comment_id: str, *, actor_type: str,
                      actor_id: str, run_id: str | None = None) -> tm.TeamComment:
    comment = get_comment(session, comment_id)
    root = get_comment(session, comment.thread_root_id, live=False)
    if not root.resolved_at:
        return root
    issue = get_issue(session, comment.issue_id)
    _set_resolution(root, None, None, None)
    _touch_issue(issue)
    publish(session, "comment:unresolved", _payload(session, root, issue), space_id=issue.space_id,
            actor_type=actor_type, actor_id=actor_id)
    ctx.bus.emit(session, "comment.unresolved", comment=root, issue=issue, actor_type=actor_type,
                 actor_id=actor_id, run_id=run_id)
    return root


def _reaction_target(session: Session, target_type: str, target_id: str) -> tuple[Any, tm.TeamIssue]:
    if target_type == "comment":
        target = get_comment(session, target_id)
        return target, get_issue(session, target.issue_id)
    if target_type == "issue":
        issue = get_issue(session, target_id)
        return issue, issue
    raise TeamError("target_type must be comment or issue", "team_reaction_invalid")


def _emoji(emoji: Any) -> str:
    value = str(emoji or "").strip()
    if not value or len(value) > 64:
        raise TeamError("emoji is required", "team_reaction_invalid")
    return value


def add_reaction(session: Session, ctx: TeamContext, *, target_type: str, target_id: str, actor_type: str,
                 actor_id: str, emoji: str, run_id: str | None = None) -> tm.TeamReaction:
    """同一个人同一个表情幂等：已有就原样返回，不重复发事件。"""
    target, issue = _reaction_target(session, target_type, target_id)
    value = _emoji(emoji)
    existing = select(tm.TeamReaction).where(
        tm.TeamReaction.target_type == target_type, tm.TeamReaction.target_id == target_id,
        tm.TeamReaction.actor_type == actor_type, tm.TeamReaction.actor_id == actor_id, tm.TeamReaction.emoji == value)
    row = session.scalar(existing)
    if row is not None:
        return row
    row = tm.TeamReaction(id=new_id("trea"), space_id=issue.space_id, target_type=target_type, target_id=target_id,
                          actor_type=actor_type, actor_id=actor_id, emoji=value, created_at=iso())
    if not insert_if_absent(session, row):  # 并发的同一个表情：别人刚插过，按已有处理（加锁读才看得到刚提交的行）
        return session.scalar(existing.with_for_update())
    _touch_issue(issue)
    publish(session, "reaction:added", {"reaction": reaction_view(row), "issue_id": issue.id,
                                        "issue_revision": int(issue.revision)},
            space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)
    ctx.bus.emit(session, "reaction.added", reaction=row, target=target, actor_type=actor_type, actor_id=actor_id,
                 run_id=run_id)
    return row


def remove_reaction(session: Session, ctx: TeamContext, *, target_type: str, target_id: str, actor_type: str,
                    actor_id: str, emoji: str, run_id: str | None = None) -> bool:
    target, issue = _reaction_target(session, target_type, target_id)
    row = session.scalar(select(tm.TeamReaction).where(
        tm.TeamReaction.target_type == target_type, tm.TeamReaction.target_id == target_id,
        tm.TeamReaction.actor_type == actor_type, tm.TeamReaction.actor_id == actor_id,
        tm.TeamReaction.emoji == _emoji(emoji)))
    if row is None:
        return False
    view = reaction_view(row)
    session.delete(row)
    _touch_issue(issue)
    publish(session, "reaction:removed", {"reaction": view, "issue_id": issue.id,
                                          "issue_revision": int(issue.revision)},
            space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)
    ctx.bus.emit(session, "reaction.removed", reaction=row, target=target, actor_type=actor_type, actor_id=actor_id,
                 run_id=run_id)
    return True


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def _load_comment_for_user(session: Session, comment_id: str, user_id: str) -> tm.TeamComment:
    comment = get_comment(session, comment_id)
    require_member(session, comment.space_id, user_id)
    issue = session.get(tm.TeamIssue, comment.issue_id)
    if issue is None or not access.allows(session, comment.space_id, issue.project_id, access.member(user_id)):
        raise TeamNotFound("comment not found", "team_comment_not_found")
    return comment


def _str_list(value: Any) -> list[str]:
    return [str(v) for v in value] if isinstance(value, list) else []


def register(router: APIRouter, ctx: TeamContext) -> None:
    ctx.services["comments"] = sys.modules[__name__]
    current_user = user_dependency(ctx)

    @router.get("/v1/issues/{issue_id}/comments")
    def list_comments_route(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            return ok(comment_views(session, list_comments(session, issue.id)))

    @router.post("/v1/issues/{issue_id}/comments")
    def create_comment_route(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                             user: dict = Depends(current_user),
                             idempotency_key: str | None = Header(default=None)):
        outcomes: list[Any] = []
        ctype = str(body.get("type") or "comment")
        if ctype not in AUTHORABLE_TYPES:
            raise TeamError(f"type must be one of {', '.join(AUTHORABLE_TYPES)}", "team_comment_invalid")
        with ctx.session() as session:
            load_issue_for_user(session, issue_id, user["id"])
            comment = create_comment(
                session, ctx, issue_id=issue_id, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                content=body.get("content"), type=ctype,
                parent_id=body.get("parent_id") or None, attachment_ids=_str_list(body.get("attachment_ids")),
                inline_attachment_ids=_str_list(body.get("inline_attachment_ids")),
                suppress_employee_ids=_str_list(body.get("suppress_employee_ids")),
                steer_run_ids=_str_list(body.get("steer_run_ids")), outcomes=outcomes,
                request_id=idempotency_key if idempotency_key is not None else body.get("request_id"),
            )
            return ok({**comment_view(session, comment), "trigger_outcomes": outcomes})

    @router.patch("/v1/comments/{comment_id}")
    def update_comment_route(comment_id: str, body: dict[str, Any] = Body(default_factory=dict),
                             user: dict = Depends(current_user)):
        outcomes: list[Any] = []
        with ctx.session() as session:
            _load_comment_for_user(session, comment_id, user["id"])
            comment = update_comment(
                session, ctx, comment_id, actor_type=ACTOR_MEMBER, actor_id=user["id"], content=body.get("content"),
                attachment_ids=_str_list(body.get("attachment_ids")),
                inline_attachment_ids=_str_list(body.get("inline_attachment_ids")),
                expected_revision=body.get("expected_revision"), outcomes=outcomes,
                suppress_employee_ids=(_str_list(body.get("suppress_employee_ids"))
                                       if "suppress_employee_ids" in body else None),
            )
            return ok({**comment_view(session, comment), "trigger_outcomes": outcomes})

    @router.delete("/v1/comments/{comment_id}")
    def delete_comment_route(comment_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            _load_comment_for_user(session, comment_id, user["id"])
            delete_comment(session, ctx, comment_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"deleted": True})

    @router.post("/v1/comments/{comment_id}/resolve")
    def resolve_route(comment_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            _load_comment_for_user(session, comment_id, user["id"])
            root = resolve_comment(session, ctx, comment_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(comment_view(session, root))

    @router.delete("/v1/comments/{comment_id}/resolve")
    def unresolve_route(comment_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            _load_comment_for_user(session, comment_id, user["id"])
            root = unresolve_comment(session, ctx, comment_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(comment_view(session, root))

    def reaction_routes(target_type: str, loader: Any) -> None:
        path = "/v1/comments/{target_id}/reactions" if target_type == "comment" else "/v1/issues/{target_id}/reactions"

        @router.post(path)
        def add(target_id: str, body: dict[str, Any] = Body(default_factory=dict), user: dict = Depends(current_user)):
            with ctx.session() as session:
                loader(session, target_id, user["id"])
                row = add_reaction(session, ctx, target_type=target_type, target_id=target_id,
                                   actor_type=ACTOR_MEMBER, actor_id=user["id"], emoji=body.get("emoji"))
                return ok(reaction_view(row))

        @router.delete(path)
        def remove(target_id: str, body: dict[str, Any] = Body(default_factory=dict),
                   user: dict = Depends(current_user)):
            with ctx.session() as session:
                loader(session, target_id, user["id"])
                removed = remove_reaction(session, ctx, target_type=target_type, target_id=target_id,
                                          actor_type=ACTOR_MEMBER, actor_id=user["id"], emoji=body.get("emoji"))
                return ok({"removed": removed})

        add.__name__ = remove.__name__ = f"{target_type}_reaction"

    reaction_routes("comment", _load_comment_for_user)
    reaction_routes("issue", load_issue_for_user)

    @router.get("/v1/issues/{issue_id}/timeline")
    def timeline_route(issue_id: str, cursor: str | None = Query(default=None, max_length=192),
                       user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            return ok(timeline(session, issue, cursor, principals=access.member(user["id"])))

    @router.get("/v1/issues/{issue_id}/timeline/thread/{comment_id}")
    def timeline_thread(issue_id: str, comment_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            target = get_comment(session, comment_id, live=False)
            if target.issue_id != issue.id:
                raise TeamNotFound("comment not found", "team_comment_not_found")
            C = tm.TeamComment
            rows = list(session.scalars(select(C).where(C.issue_id == issue.id, C.thread_root_id == target.thread_root_id)
                                        .order_by(C.created_at.desc(), C.id.desc()).limit(TIMELINE_PAGE_SIZE)))
            known = {c.id for c in rows}
            if target.id not in known:
                rows.append(target)
                known.add(target.id)
            if target.thread_root_id not in known:
                root = get_comment(session, target.thread_root_id, live=False)
                if root.issue_id == issue.id:
                    rows.append(root)
            return ok(_comment_entries(session, rows))

    @router.get("/v1/issues/{issue_id}/timeline/search")
    def timeline_search(issue_id: str, q: str = Query(min_length=1, max_length=256),
                        user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            C = tm.TeamComment
            needle = q.strip().casefold()
            if not needle:
                return ok([])
            root = aliased(C)
            rows = session.execute(select(
                C.id, C.content, C.thread_root_id, root.created_at, root.resolved_at,
                root.conclusion_comment_id, root.quick_action_id,
            ).outerjoin(
                root, and_(root.id == C.thread_root_id, root.issue_id == issue.id)).where(
                    C.issue_id == issue.id, C.deleted_at.is_(None),
                    C.quick_action_id.is_(None),
                    or_(C.type != "system", C.author_type == "system"),
                    or_(func.lower(C.content).contains(needle, autoescape=True),
                        C.content.contains("\\", autoescape=True), C.content.like("%&%;%"))).order_by(
                        func.coalesce(root.created_at, C.created_at), C.thread_root_id, C.created_at, C.id)
                                   .execution_options(yield_per=100))
            hits = []
            for ident, content, thread_id, thread_created_at, resolved_at, conclusion_id, quick_action_id in rows:
                if needle not in content.casefold() and needle not in html.unescape(_MARKDOWN_ESCAPE.sub(r"\1", content)).casefold():
                    continue
                hits.append({
                    "id": ident, "content": content, "thread_root_id": thread_id,
                    "thread_created_at": thread_created_at, "thread_resolved": resolved_at is not None,
                    "conclusion_comment_id": conclusion_id, "thread_is_quick_action": quick_action_id is not None,
                })
                if len(hits) == 2000:
                    break
            rows.close()
            return ok(hits)

    @router.get("/v1/issues/{issue_id}/timeline/attachments")
    def timeline_attachments(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            A, C = tm.TeamAttachment, tm.TeamComment
            rows = session.execute(select(A, C.created_at).outerjoin(C, and_(C.id == A.comment_id, C.issue_id == issue.id)).where(
                A.issue_id == issue.id, or_(A.comment_id.is_(None), and_(C.id.is_not(None), C.deleted_at.is_(None)))
            ).order_by(A.comment_id.is_not(None), C.created_at, C.id, A.created_at, A.id)).all()
            # 每条有附件的评论只传一次含预览引用的正文，未加载历史时也由桌面按同一套 Markdown 规则排序。
            bodies = {
                comment_id: content for comment_id, content in session.execute(
                    select(C.id, C.content).where(
                        C.issue_id == issue.id, C.deleted_at.is_(None),
                        C.id.in_(select(A.comment_id).where(A.issue_id == issue.id)),
                    )
                ) if content and ("![" in content or "attachment://" in content or "<img" in content.lower())
            }
            return ok([{**attachment_view(row), "comment_created_at": comment_created_at,
                        "comment_content": bodies.pop(row.comment_id, None)}
                       for row, comment_created_at in rows])
