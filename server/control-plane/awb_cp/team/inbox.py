"""第 20 项：收件箱与订阅。行为照 Multica（notification_listeners.go / subscriber_listeners.go / handler/inbox.go）。

收件箱只给团队空间里的真人：自己的动作不通知自己，数字员工不收，非成员不收，按偏好组静音。
同一任务的多条通知在列表接口里合并成一行（:func:`grouped_views`）；归档是任务级的（同组一起归档 / 恢复）。

- ``GET  /team/v1/spaces/{id}/inbox``                    未归档通知，按组游标分页 / 筛选（新在前）
- ``GET  /team/v1/spaces/{id}/inbox/archived/page``      已归档按组游标分页 + 服务端筛选 → ``{items, next_cursor, has_more}``
- ``GET  /team/v1/spaces/{id}/inbox/archived/facets``    已归档筛选计数 → ``{statuses, priorities, actors, unread_count}``
- ``GET  /team/v1/spaces/{id}/inbox/snoozed``            延后的任务通知
- ``PUT  /team/v1/issues/{id}/inbox/snooze``             ``{until}``，UTC 时间，null 提前返回
- ``GET|PUT /team/v1/projects/{id}/subscription``       个人项目订阅 ``{subscribed}``
- ``GET  /team/v1/inbox/unread-summary``                 ``{space_id: 未读任务组数}``（切换器、侧栏）
- ``GET  /team/v1/spaces/{id}/inbox/unread-count``       ``{count}``
- ``POST /team/v1/inbox/{id}/read|unread|archive|unarchive`` → 通知视图
- ``POST /team/v1/issues/{id}/inbox/read`` → ``{count}``：在任务页打开任务时把我这条任务上未读的通知标已读（只动未归档的，见 :func:`mark_issue_read`）
- ``POST /team/v1/spaces/{id}/inbox/mark-all-read|archive-all|archive-all-read|archive-completed`` → ``{count}``
- ``GET  /team/v1/issues/{id}/subscribers``；``POST .../subscribe|unsubscribe|unsubscribe/subtree`` ``{user_id?}``
- ``GET|PUT /team/v1/spaces/{id}/notification-preferences`` ``{preferences: {组 | system_notifications: all|muted}}``

用数字员工创建（``quick_create`` 运行）结束时给发起人写 ``quick_create_done`` / ``quick_create_failed``。

服务对象 ``ctx.services["inbox"]``：:func:`notify`、:func:`subscribe`（自动订阅，不复活退订墓碑）。
数字员工工具：``issue_subscriber_list|add|remove``。
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import sys
from datetime import date, datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Body, Depends, Request
from sqlalchemy import literal, and_, case, delete, exists, func, or_, select
from sqlalchemy.orm import Session, aliased

from awb_common import json_codec
from awb_cp import models as cm
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ROLE_GUEST,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ACTOR_SYSTEM,
    RunIdentity,
    TeamContext,
    TeamConflict,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    deadline_delay,
    wake_job,
    can_view_employee,
    display_name,
    insert_if_absent,
    iso,
    member_role,
    new_id,
    now_dt,
    ok,
    parse_int,
    parse_iso,
    publish,
    require_member,
    space_member_ids,
    user_dependency,
    user_space_ids,
)
from awb_cp.team.mentions import Mention, parse_mentions
from awb_cp.team.runs import ACTIVE, PENDING, will_retry
from awb_cp.team.statuses import CATEGORY_CLOSED, CATEGORY_DONE, CATEGORY_STARTED, status_category

#: 没有偏好组的类型（快速创建结果、自动化暂停、子任务全部结束等）始终投递
NOTIF_GROUP = {
    "issue_assigned": "assignments", "unassigned": "assignments", "assignee_changed": "assignments",
    "status_changed": "status_changes",
    "new_comment": "comments",
    "mentioned": "mentions",
    "priority_changed": "updates", "start_date_changed": "updates", "due_date_changed": "updates",
    "task_completed": "agent_activity", "task_failed": "agent_activity", "agent_blocked": "agent_activity",
    "agent_completed": "agent_activity",
    "reaction_added": "reactions",
    "issue_created": "new_issues",
}
PREF_GROUPS = tuple(dict.fromkeys(NOTIF_GROUP.values()))
PREF_DEFAULTS = {"status_changes": "muted"}
#: chat_replies 和 system_notifications 由桌面读取，只控制角落提醒
PREF_KEYS = (*PREF_GROUPS, "system_notifications", "chat_replies", "auto_archive_completed", "auto_archive_agent_trigger", "auto_archive_on_comment", "squad_handoffs", "others_issues")
PASSIVE_SUBSCRIPTIONS = frozenset({"creator", "assignee", "commenter", "mentioned"})
#: 只有状态变化会冒泡到父任务的订阅者
PARENT_BUBBLE = {"status_changed"}
#: 「代理人」订阅（数字员工替某人建的任务）只收这几类 + 进入交接状态的状态变化
DELEGATED_ALWAYS = {"mentioned", "new_comment", "task_failed", "agent_blocked"}
LIST_BODY_PREVIEW = 200
SNOOZE_MAX = timedelta(days=366)
SNOOZE_INTERRUPT = frozenset({"issue_assigned", "task_failed", "children_done", "unblock_request", "unblock_resolved"})
INBOX_TYPE_GROUP = {
    "mentioned": "mention", "new_comment": "comment", "reaction_added": "comment",
    "issue_assigned": "assign", "unassigned": "assign", "assignee_changed": "assign", "issue_subscribed": "assign",
    "review_requested": "review", "issue_created": "change", "status_changed": "change", "priority_changed": "change",
    "start_date_changed": "change", "due_date_changed": "change", "children_done": "change", "unblock_resolved": "change",
    "task_completed": "run", "task_failed": "run", "agent_blocked": "run", "agent_completed": "run",
}
RECEIVED_DAYS = {"today": 1, "last_7_days": 7, "last_30_days": 30}

INBOX_DIMENSIONS = {
    "statuses": "status", "priorities": "priority", "actors": "actor", "types": "type",
    "projects": "project", "assignees": "assignee", "labels": "labels", "due_dates": "due_dates",
    "received_dates": "received_dates",
}


# ---------------------------------------------------------------------------
# 视图
# ---------------------------------------------------------------------------


def _actor_name(session: Session, actor_type: str | None, actor_id: str | None) -> str:
    if not actor_id:
        return ""
    if actor_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, actor_id)
        return emp.name if emp else ""
    if actor_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, actor_id)
        return squad.name if squad else ""
    return display_name(session, actor_id)


def _preview(body: str) -> str:
    return body[:LIST_BODY_PREVIEW - 1] + "…" if len(body) > LIST_BODY_PREVIEW else body


def _issue_labels(session: Session, issue_ids: Any) -> dict[str, list[str]]:
    by_issue: dict[str, list[str]] = {}
    if issue_ids:
        L = tm.TeamIssueLabel
        for issue_id, label_id in session.execute(select(L.issue_id, L.label_id).where(L.issue_id.in_(issue_ids))):
            by_issue.setdefault(issue_id, []).append(label_id)
    return by_issue


def _assignee_key(issue: tm.TeamIssue | None) -> str | None:
    if issue is None:
        return None
    return f"{issue.assignee_type}:{issue.assignee_id}" if issue.assignee_id else "none"


def item_views(session: Session, rows: list[tm.TeamInboxItem], *, preview: bool = False) -> list[dict[str, Any]]:
    """通知视图，带任务编号 / 标题 / 状态 / 优先级（列表按任务分组、筛选用）、目标通知的目标标题 / 状态和演员名字。"""
    issue_ids = {r.issue_id for r in rows if r.issue_id}
    issues = {i.id: i for i in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.id.in_(issue_ids)))} \
        if issue_ids else {}
    assignees = {i.assignee_id for i in issues.values() if i.assignee_type == ACTOR_EMPLOYEE and i.assignee_id}
    employee_owners = dict(session.execute(select(tm.TeamEmployee.user_id, tm.TeamEmployee.owner_id)
                                           .where(tm.TeamEmployee.user_id.in_(assignees))).all()) if assignees else {}
    labels = _issue_labels(session, issue_ids)
    goal_ids = {str(r.details_json.get("goal_id")) for r in rows if (r.details_json or {}).get("goal_id")}
    goals = {g.id: g for g in session.scalars(select(tm.TeamGoal).where(tm.TeamGoal.id.in_(goal_ids)))} \
        if goal_ids else {}
    prefixes: dict[str, str] = {}
    names: dict[tuple[str | None, str | None], str] = {}
    categories: dict[tuple[str, str], str | None] = {}
    out = []
    for r in rows:
        issue = issues.get(r.issue_id or "")
        goal = goals.get(str((r.details_json or {}).get("goal_id") or ""))
        if issue is not None and issue.space_id not in prefixes:
            space = session.get(tm.TeamSpace, issue.space_id)
            prefixes[issue.space_id] = space.issue_prefix if space else ""
        if issue is not None and (issue.space_id, issue.status) not in categories:
            categories[(issue.space_id, issue.status)] = status_category(session, issue.space_id, issue.status)
        owner = _assignee_owner(session, issue, employee_owners) if issue is not None else None
        key = (r.actor_type, r.actor_id)
        if key not in names:
            names[key] = _actor_name(session, r.actor_type, r.actor_id)
        body = _preview(r.body or "") if preview and r.type in ("new_comment", "mentioned") else (r.body or "")
        out.append({
            "id": r.id, "space_id": r.space_id, "recipient_id": r.recipient_id, "type": r.type,
            "severity": r.severity, "issue_id": r.issue_id, "title": r.title, "body": body,
            "read": bool(r.read), "archived": bool(r.archived), "created_at": r.created_at,
            "actor_type": r.actor_type, "actor_id": r.actor_id, "actor_name": names[key],
            "details": r.details_json or {},
            "issue_identifier": f"{prefixes[issue.space_id]}-{issue.number}" if issue else None,
            "issue_title": issue.title if issue else None,
            "issue_status": issue.status if issue else None,
            "issue_status_category": categories[(issue.space_id, issue.status)] if issue else None,
            "issue_priority": issue.priority if issue else None,
            "issue_project": (issue.project_id or "none") if issue else None,
            "issue_assignee": _assignee_key(issue),
            "issue_label_ids": labels.get(issue.id, []) if issue else None,
            "issue_due_date": issue.due_date if issue else None,
            "can_unsubscribe_archive": (issue is not None and r.type not in GOAL_CONTRACT_TYPES
                                        and not r.archived and owner != r.recipient_id),
            "goal_id": goal.id if goal else None,
            "goal_title": goal.title if goal else None,
            "goal_status": goal.status if goal else None,
        })
    return out


#: 目标带来的、要人当场处理的通知：各占一行（即使带着任务）
GOAL_CONTRACT_TYPES = frozenset({"goal_paused", "goal_digest", "goal_budget_warning", "goal_achieved"})
_RUN_RESULT = frozenset({"task_failed", "task_completed", "agent_completed"})


def _row_group(row: tm.TeamInboxItem) -> str:
    return row.id if row.type in GOAL_CONTRACT_TYPES else (row.issue_id or row.id)


def _timeline_target(row: tm.TeamInboxItem) -> dict[str, str] | None:
    details = row.details_json or {}
    if details.get("comment_id"):
        return {"kind": "comment", "id": details["comment_id"]}
    if row.type == "task_failed" and details.get("run_id"):
        return {"kind": "run", "id": details["run_id"]}
    return None


def _group_landing(group: list[tm.TeamInboxItem]) -> dict[str, str] | None:
    unread = [r for r in reversed(group) if not r.read]
    if not unread:
        return next((target for r in group if (target := _timeline_target(r))), None)
    return next((target for r in unread if r.type != "reaction_added" and (target := _timeline_target(r))),
                None) or next((target for r in unread if (target := _timeline_target(r))), None)


def grouped_views(session: Session, rows: list[tm.TeamInboxItem]) -> list[dict[str, Any]]:
    """每组展示最新通知，从最早有落点的未读动态开始看。"""
    groups: dict[str, list[tm.TeamInboxItem]] = {}
    for r in sorted(rows, key=lambda r: (r.created_at, r.id), reverse=True):
        groups.setdefault(_row_group(r), []).append(r)
    views = item_views(session, [g[0] for g in groups.values()], preview=True)
    for view, group in zip(views, groups.values()):
        view["landing"] = _group_landing(group)
        last_run = next((r for r in group if r.type in _RUN_RESULT), None)
        if last_run is not None and last_run.type == "task_failed":
            report = next((r for r in group if r.type == "new_comment" and r.actor_type == "employee"
                           and r.created_at >= last_run.created_at), None)
            view["failed"] = True
            view["failure_text"] = _preview(report.body or "") if report is not None and report.body else last_run.body
    return views


def item_view(session: Session, row: tm.TeamInboxItem) -> dict[str, Any]:
    return item_views(session, [row])[0]


def _user_type(session: Session, user_id: str) -> str:
    return ACTOR_EMPLOYEE if session.get(tm.TeamEmployee, user_id) is not None else ACTOR_MEMBER


def subscriber_view(session: Session, row: tm.TeamSubscriber) -> dict[str, Any]:
    user_type = _user_type(session, row.user_id)
    return {"issue_id": row.issue_id, "user_id": row.user_id, "user_type": user_type,
            "name": _actor_name(session, user_type, row.user_id), "reason": row.reason, "created_at": row.created_at}


# ---------------------------------------------------------------------------
# 通知
# ---------------------------------------------------------------------------


def _prefs(session: Session, space_id: str, user_id: str) -> dict[str, str]:
    row = session.get(tm.TeamNotificationPreference, (space_id, user_id))
    return dict(row.prefs_json or {}) if row else {}


def _muted(session: Session, space_id: str, user_id: str, notif_type: str) -> bool:
    group = NOTIF_GROUP.get(notif_type)
    return group is not None and _prefs(session, space_id, user_id).get(group, PREF_DEFAULTS.get(group)) == "muted"


def _eligible(session: Session, space_id: str, user_id: str) -> bool:
    """真人且仍是团队空间成员（数字员工不进收件箱）。"""
    if not user_id or member_role(session, space_id, user_id) is None:
        return False
    user = session.get(cm.User, user_id)
    return user is not None and user.kind != "ai"


def _visible_notice(user_id: str, notice: Any = tm.TeamInboxItem) -> Any:
    I, P = tm.TeamIssue, tm.TeamProject
    refs = select(I.project_id).where(I.id == notice.issue_id, I.space_id == notice.space_id).correlate(notice)
    hidden = select(P.id).where(P.space_id == notice.space_id, ~access.predicate(access.member(user_id)),
                               or_(P.id.in_(refs), P.id == notice.details_json["project_id"].as_string(),
                                   notice.details_json["scope_project_ids"].as_string().contains(literal('"') + P.id + literal('"')))).correlate(notice)
    return ~exists(hidden)


def notify(
    session: Session, *, space_id: str, recipient_id: str, type: str, issue_id: str | None = None, title: str,
    body: str = "", severity: str = "info", actor_type: str | None = None, actor_id: str | None = None,
    details: dict[str, Any] | None = None,
) -> tm.TeamInboxItem | None:
    """给一个人写一条通知并推 ``inbox:new``（个人事件）。自己 / 数字员工 / 非成员 / 已静音时返回 None。"""
    if actor_id and recipient_id == actor_id:
        return None
    membership = session.get(tm.TeamMember, (space_id, recipient_id))
    guest = membership is not None and membership.role == ROLE_GUEST
    if (not guest and not _eligible(session, space_id, recipient_id)) or _muted(session, space_id, recipient_id, type):
        return None
    issue = session.get(tm.TeamIssue, issue_id) if issue_id else None
    project_id = issue.project_id if issue else (details or {}).get("project_id")
    if guest:
        from awb_cp.team.guests import can_access_project

        project = session.get(tm.TeamProject, project_id) if project_id else None
        if (not issue or not project or type not in ("new_comment", "status_changed", "mentioned")
                or (details or {}).get("mention_via") == "all"
                or not can_access_project(session, membership, project)):
            return None
    elif not access.allows(session, space_id, project_id, access.member(recipient_id)):
        return None
    if project_id:
        details = {**(details or {}), "project_id": project_id}
    row = tm.TeamInboxItem(
        id=new_id("tinb"), space_id=space_id, recipient_id=recipient_id, type=type, severity=severity,
        issue_id=issue_id, title=(title or "")[:512], body=body or "", actor_type=actor_type,
        actor_id=actor_id or None, details_json=dict(details or {}), read=False, archived=False, created_at=iso(),
    )
    session.add(row)
    session.flush()
    if guest:
        publish(session, "guest:notice", {}, space_id=space_id, user_id=recipient_id, actor_type=ACTOR_SYSTEM)
        return row
    event = "inbox:new"
    if issue_id:
        snooze = session.get(tm.TeamInboxSnooze, (issue_id, recipient_id))
        if snooze is not None:
            direct_mention = type == "mentioned" and (details or {}).get("mention_via") != "all"
            if snooze.until <= _snooze_time(now_dt()) or direct_mention or type in SNOOZE_INTERRUPT:
                session.execute(delete(tm.TeamInboxSnooze).where(
                    tm.TeamInboxSnooze.issue_id == issue_id, tm.TeamInboxSnooze.recipient_id == recipient_id,
                    tm.TeamInboxSnooze.until == snooze.until))
            else:
                event = "inbox:snoozed"
    publish(session, event, {"item": item_view(session, row)}, space_id=space_id, user_id=recipient_id,
            actor_type=actor_type or ACTOR_SYSTEM, actor_id=actor_id or "")
    return row


def _active_subscribers(session: Session, issue_id: str) -> list[tm.TeamSubscriber]:
    return list(session.scalars(select(tm.TeamSubscriber).where(
        tm.TeamSubscriber.issue_id == issue_id, tm.TeamSubscriber.unsubscribed_at.is_(None))
        .order_by(tm.TeamSubscriber.created_at)))


def _project_subscribers(session: Session, issue: tm.TeamIssue) -> list[tm.TeamProjectSubscriber]:
    if not issue.project_id:
        return []
    P = tm.TeamProjectSubscriber
    return [r for r in session.scalars(select(P).where(P.project_id == issue.project_id, P.space_id == issue.space_id))
            if not _opted_out_of_tree(session, issue, r.user_id)]


def _assignee_owner(session: Session, issue: tm.TeamIssue,
                    employee_owners: dict[str, str] | None = None) -> str | None:
    if issue.assignee_type == ACTOR_MEMBER:
        return issue.assignee_id
    if issue.assignee_type == ACTOR_EMPLOYEE and issue.assignee_id:
        if employee_owners is not None:
            return employee_owners.get(issue.assignee_id)
        employee = session.get(tm.TeamEmployee, issue.assignee_id)
        return employee.owner_id if employee is not None else None
    return None


def _subscription_delivery(session: Session, issue: tm.TeamIssue, subscriber: tm.TeamSubscriber,
                           owner_id: str | None) -> str:
    if subscriber.reason == "delegated":
        return "delegated"
    if issue.assignee_type == ACTOR_EMPLOYEE and not owner_id:
        return "all"
    if (subscriber.reason in PASSIVE_SUBSCRIPTIONS and issue.assignee_id and subscriber.user_id != owner_id
            and _prefs(session, issue.space_id, subscriber.user_id).get("others_issues") != "all"):
        return "key_updates"
    return "all"


def _effective_subscriber_views(session: Session, issue: tm.TeamIssue) -> list[dict[str, Any]]:
    project = {r.user_id: r for r in _project_subscribers(session, issue)}
    owner_id = _assignee_owner(session, issue)
    direct = {}
    for row in _active_subscribers(session, issue.id):
        view = subscriber_view(session, row)
        if view["user_type"] == ACTOR_MEMBER:
            view["delivery"] = ("all" if row.user_id in project else
                                _subscription_delivery(session, issue, row, owner_id))
        direct[row.user_id] = view
    for row in project.values():
        direct.setdefault(row.user_id, {
            "issue_id": issue.id, "user_id": row.user_id, "user_type": ACTOR_MEMBER,
            "name": _actor_name(session, ACTOR_MEMBER, row.user_id), "reason": "project", "created_at": row.created_at,
            "delivery": "all",
        })
    return list(direct.values())


def subscribed_issue_condition(space_id: str, user_id: str | None) -> Any:
    """任务筛选与订阅按钮使用同一套项目订阅和退订规则。"""
    I, S, P = tm.TeamIssue, tm.TeamSubscriber, tm.TeamProjectSubscriber
    direct = I.id.in_(select(S.issue_id).where(S.user_id == user_id, S.unsubscribed_at.is_(None)))
    if user_id is None:
        return direct
    muted = select(S.issue_id).where(S.user_id == user_id, S.unsubscribed_at.is_not(None))
    subtree = muted.join(I, I.id == S.issue_id).where(
        I.space_id == space_id, S.opt_out_scope == "subtree").cte(recursive=True)
    subtree = subtree.union(select(I.id).join(subtree, I.parent_id == subtree.c.issue_id)
                            .where(I.space_id == space_id))
    projects = select(P.project_id).where(P.space_id == space_id, P.user_id == user_id)
    return or_(direct, and_(I.project_id.in_(projects), ~I.id.in_(muted), ~I.id.in_(select(subtree.c.issue_id))))


def status_is_handoff(session: Session, space_id: str, status: str) -> bool:
    """进入这个状态即把任务交回给人：done / closed 分类，或 started 分类里除 in_progress 以外的状态。"""
    category = status_category(session, space_id, status)
    if category in (CATEGORY_DONE, CATEGORY_CLOSED):
        return True
    return category == CATEGORY_STARTED and status != "in_progress"


def _thread_participants(session: Session, issue: tm.TeamIssue, comment_id: str | None) -> set[str]:
    comment = session.get(tm.TeamComment, comment_id) if comment_id else None
    if comment is None or comment.issue_id != issue.id or not comment.parent_id:
        return set()
    C = tm.TeamComment
    return set(session.scalars(select(C.author_id).where(
        C.issue_id == issue.id, C.thread_root_id == comment.thread_root_id, C.id != comment.id,
        C.author_type == ACTOR_MEMBER, C.deleted_at.is_(None)).distinct()))


def _notify_issue_subscribers(
    session: Session, subscriber_issue_id: str, issue: tm.TeamIssue, notif_type: str, *, severity: str, body: str,
    details: dict[str, Any], actor_type: str | None, actor_id: str | None, exclude: set[str],
) -> tuple[set[str], set[str]]:
    notified: set[str] = set()
    suppressed: set[str] = set()
    handoff = status_is_handoff(session, issue.space_id, issue.status)
    subscription_issue = issue if subscriber_issue_id == issue.id else session.get(tm.TeamIssue, subscriber_issue_id)
    if subscription_issue is None:
        return notified, suppressed
    owner_id = _assignee_owner(session, subscription_issue)
    thread: set[str] | None = None
    for sub in _active_subscribers(session, subscriber_issue_id):
        uid = sub.user_id
        if uid == actor_id or uid in exclude:
            continue
        if (notif_type == "new_comment" and details.get("squad_handoff")
                and _prefs(session, issue.space_id, uid).get("squad_handoffs") == "muted"):
            continue
        delivery = _subscription_delivery(session, subscription_issue, sub, owner_id)
        if delivery == "delegated":
            # 目标下的任务归负责人验收，代理人只收提及（ADR-0047）。
            deliver = (notif_type == "mentioned" if issue.goal_id else
                       notif_type in DELEGATED_ALWAYS or (notif_type == "status_changed" and handoff))
            if not deliver:
                suppressed.add(uid)
                continue
        elif delivery == "key_updates":
            if notif_type == "new_comment" and thread is None:
                thread = _thread_participants(session, issue, details.get("comment_id"))
            if not (notif_type == "mentioned" or (notif_type == "status_changed" and handoff)
                    or (notif_type == "new_comment" and uid in (thread or ()))):
                continue
        if notify(session, space_id=issue.space_id, recipient_id=uid, type=notif_type, issue_id=issue.id,
                  title=issue.title, body=body, severity=severity, actor_type=actor_type, actor_id=actor_id,
                  details=details):
            notified.add(uid)
    return notified, suppressed


def notify_subscribers(
    session: Session, issue: tm.TeamIssue, notif_type: str, *, severity: str = "info", body: str = "",
    details: dict[str, Any] | None = None, actor_type: str | None = None, actor_id: str | None = None,
    exclude: set[str] | None = None,
) -> None:
    """通知任务的订阅者；状态变化另通知父任务的订阅者（去重，通知仍指向子任务）。"""
    exclude = set(exclude or ())
    notified, suppressed = _notify_issue_subscribers(
        session, issue.id, issue, notif_type, severity=severity, body=body, details=details or {},
        actor_type=actor_type, actor_id=actor_id, exclude=exclude)
    if notif_type in PARENT_BUBBLE and issue.parent_id:
        parent_notified, _ = _notify_issue_subscribers(
            session, issue.parent_id, issue, notif_type, severity=severity, body=body, details=details or {},
            actor_type=actor_type, actor_id=actor_id, exclude=exclude | notified | suppressed)
        notified.update(parent_notified)
    _notify_project_subscribers(session, issue, notif_type, exclude=exclude | notified, severity=severity, body=body,
                                details=details, actor_type=actor_type, actor_id=actor_id)


def _notify_project_subscribers(session: Session, issue: tm.TeamIssue, notif_type: str, *,
                                exclude: set[str], **kwargs: Any) -> None:
    for row in _project_subscribers(session, issue):
        if row.user_id not in exclude:
            notify(session, space_id=issue.space_id, recipient_id=row.user_id, type=notif_type, issue_id=issue.id,
                   title=issue.title, **kwargs)


def _notify_mentions(session: Session, issue: tm.TeamIssue, mentions: list[Mention], *, actor_type: str,
                     actor_id: str, skip: set[str], details: dict[str, Any], body: str = "") -> set[str]:
    """@成员、@all 各给命中的人写同一条 mentioned。返回实际收到这条提醒的人。"""
    direct = {m.id for m in mentions if m.type == "member"}
    everyone = set(space_member_ids(session, issue.space_id)) if any(m.type == "all" for m in mentions) else set()
    notified: set[str] = set()
    for uid in sorted((direct | everyone) - skip - {actor_id}):
        how = "member" if uid in direct else "all"
        if notify(session, space_id=issue.space_id, recipient_id=uid, type="mentioned", issue_id=issue.id,
                  title=issue.title, body=body, actor_type=actor_type, actor_id=actor_id,
                  details={**details, "mention_via": how}):
            notified.add(uid)
    return notified


def _publish_batch(session: Session, space_id: str, counts: dict[str, int], **payload: Any) -> None:
    for recipient_id, count in counts.items():
        publish(session, "inbox:batch", {**payload, "count": count}, space_id=space_id, user_id=recipient_id)


def archive_on_agent_trigger(session: Session, issue: tm.TeamIssue, actor_type: str,
                             actor_id: str, result: dict[str, Any]) -> None:
    if actor_type != ACTOR_MEMBER or result.get("status") not in ("queued", "deferred", "coalesced", "steered"):
        return
    if result.get("status") != "steered" and not result.get("run_id"):
        return
    if _prefs(session, issue.space_id, actor_id).get("auto_archive_agent_trigger") != "all":
        return
    count = _archive_issue_notifications(session, issue.id, issue.space_id, actor_id)
    if count:
        _publish_batch(session, issue.space_id, {actor_id: count}, action="archive", issue_id=issue.id,
                       reason="agent_triggered")


def _archive_task_failed(session: Session, issue: tm.TeamIssue) -> None:
    counts: dict[str, int] = {}
    for row in session.scalars(select(tm.TeamInboxItem).where(
            tm.TeamInboxItem.issue_id == issue.id, tm.TeamInboxItem.type == "task_failed",
            tm.TeamInboxItem.archived.is_(False))):
        row.archived = True
        counts[row.recipient_id] = counts.get(row.recipient_id, 0) + 1
    _publish_batch(session, issue.space_id, counts, action="archive", issue_id=issue.id,
                   reason="issue_status_terminal")


def _archive_issue_notifications(session: Session, issue_id: str, space_id: str, user_id: str) -> int:
    T = tm.TeamInboxItem
    rows = list(session.scalars(select(T).where(
        T.issue_id == issue_id, T.space_id == space_id, T.recipient_id == user_id, T.archived.is_(False),
        _visible_notice(user_id))))
    for row in rows:
        row.archived = True
    snooze = session.get(tm.TeamInboxSnooze, (issue_id, user_id))
    if snooze is not None:
        session.delete(snooze)
    return len(rows)


# ---------------------------------------------------------------------------
# 订阅
# ---------------------------------------------------------------------------


def _publish_subscriber(session: Session, event: str, issue: tm.TeamIssue, user_id: str, *, reason: str | None = None,
                        actor_type: str = ACTOR_SYSTEM, actor_id: str = "") -> None:
    payload: dict[str, Any] = {"issue_id": issue.id, "user_id": user_id, "user_type": _user_type(session, user_id)}
    if reason is not None:
        payload["reason"] = reason
    publish(session, event, payload, space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)


def subscribe(session: Session, issue_id: str, user_id: str, reason: str) -> bool:
    """自动订阅：已退订（墓碑）的不复活；已有的「代理人」订阅在直接参与时升级成直接原因。返回是否有变化。"""
    issue = session.get(tm.TeamIssue, issue_id)
    if issue is None or not user_id or not access.allows(session, issue.space_id, issue.project_id, access.member(user_id)):
        return False
    row = session.get(tm.TeamSubscriber, (issue_id, user_id))
    if row is not None:
        if row.unsubscribed_at is None and row.reason == "delegated" and reason != "delegated":
            row.reason = reason
            _publish_subscriber(session, "subscriber:added", issue, user_id, reason=reason)
            return True
        return False
    if not insert_if_absent(session, tm.TeamSubscriber(issue_id=issue_id, user_id=user_id, reason=reason,
                                                       created_at=iso())):
        return False  # 并发的另一次订阅刚插过，它负责发事件
    _publish_subscriber(session, "subscriber:added", issue, user_id, reason=reason)
    return True


def _opted_out_of_tree(session: Session, issue: tm.TeamIssue, user_id: str) -> bool:
    """本任务上有墓碑，或祖先上有 subtree 墓碑。"""
    node: tm.TeamIssue | None = issue
    depth, seen = 0, set()
    while node is not None and node.id not in seen and depth < 64:
        seen.add(node.id)
        row = session.get(tm.TeamSubscriber, (node.id, user_id))
        if row is not None and row.unsubscribed_at and (depth == 0 or row.opt_out_scope == "subtree"):
            return True
        node = session.get(tm.TeamIssue, node.parent_id) if node.parent_id else None
        depth += 1
    return False


def _subscribe_delegated(session: Session, issue: tm.TeamIssue, run_id: str | None) -> str | None:
    """数字员工替某人建的任务：让那个人（运行的发起人）也看得到。快速创建算创建者，其余是「代理人」。"""
    run = session.get(tm.TeamRun, run_id) if run_id else None
    seen: set[str] = set()
    while run is not None:
        if (run.space_id != issue.space_id or run.id in seen or len(seen) >= 64
                or run.kind == "autopilot" or run.trigger_source == "autopilot"):
            return None
        seen.add(run.id)
        upstream = run.delegated_from_run_id or run.parent_run_id
        if not upstream:
            break
        run = session.get(tm.TeamRun, upstream)
    human = run.originator_user_id if run else None
    if not human:
        return None
    if member_role(session, issue.space_id, human) is None or _opted_out_of_tree(session, issue, human):
        return None
    if run.kind == "quick_create":
        subscribe(session, issue.id, human, "creator")
        return None  # 快速创建的发起人收到本轮的完成通知
    return human if subscribe(session, issue.id, human, "delegated") else None


def _subscribable(session: Session, space_id: str, user_id: str) -> bool:
    if member_role(session, space_id, user_id) is not None:
        return True
    emp = session.get(tm.TeamEmployee, user_id)
    return emp is not None and emp.space_id == space_id and not emp.archived_at


def subscribe_explicitly(session: Session, issue: tm.TeamIssue, user_id: str, *, actor_type: str,
                         actor_id: str) -> None:
    """订阅按钮：清掉退订墓碑。"""
    if (not _subscribable(session, issue.space_id, user_id)
            or not access.allows(session, issue.space_id, issue.project_id, access.member(user_id))):
        raise TeamForbidden("target user is not a member of this team space", "team_subscriber_not_member")
    row = session.get(tm.TeamSubscriber, (issue.id, user_id))
    if row is None and not insert_if_absent(session, tm.TeamSubscriber(issue_id=issue.id, user_id=user_id,
                                                                       reason="manual", created_at=iso())):
        row = session.get(tm.TeamSubscriber, (issue.id, user_id), with_for_update=True, populate_existing=True)
    if row is not None:
        row.reason, row.unsubscribed_at, row.opt_out_scope = "manual", None, None
    session.flush()
    _publish_subscriber(session, "subscriber:added", issue, user_id, reason="manual", actor_type=actor_type,
                        actor_id=actor_id)


def unsubscribe(session: Session, issue: tm.TeamIssue, user_id: str, *, subtree: bool, actor_type: str,
                actor_id: str) -> list[str]:
    """退订留墓碑。``subtree`` 时整棵子树退订，并在根上留 subtree 墓碑，挡住以后新建的子任务。"""
    if (not _subscribable(session, issue.space_id, user_id)
            or not access.allows(session, issue.space_id, issue.project_id, access.member(user_id))):
        raise TeamForbidden("target user is not a member of this team space", "team_subscriber_not_member")
    now = iso()
    removed: list[str] = []
    if subtree:
        frontier, seen = [issue.id], {issue.id}
        while frontier:
            children = list(session.scalars(select(tm.TeamIssue.id).where(
                tm.TeamIssue.parent_id.in_(frontier), access.project_reference(
                    issue.space_id, tm.TeamIssue.project_id, access.for_actor(session, actor_type, actor_id)))))
            frontier = [c for c in children if c not in seen]
            seen.update(frontier)
            for child_id in frontier:
                row = session.get(tm.TeamSubscriber, (child_id, user_id))
                if row is not None and row.unsubscribed_at is None:
                    row.unsubscribed_at, row.opt_out_scope = now, "subtree"
                    removed.append(child_id)
        root = session.get(tm.TeamSubscriber, (issue.id, user_id))
        if root is None and not insert_if_absent(session, tm.TeamSubscriber(
                issue_id=issue.id, user_id=user_id, reason="manual", unsubscribed_at=now, opt_out_scope="subtree",
                created_at=now)):
            root = session.get(tm.TeamSubscriber, (issue.id, user_id), with_for_update=True, populate_existing=True)
        if root is not None:
            root.unsubscribed_at, root.opt_out_scope = now, "subtree"
        removed.append(issue.id)
    else:
        row = session.get(tm.TeamSubscriber, (issue.id, user_id))
        if row is None and any(r.user_id == user_id for r in _project_subscribers(session, issue)):
            if not insert_if_absent(session, tm.TeamSubscriber(
                issue_id=issue.id, user_id=user_id, reason="project", unsubscribed_at=now, opt_out_scope="issue",
                created_at=now,
            )):
                row = session.get(tm.TeamSubscriber, (issue.id, user_id), with_for_update=True, populate_existing=True)
        if row is not None and row.unsubscribed_at is None:
            row.unsubscribed_at, row.opt_out_scope = now, "issue"
        removed.append(issue.id)
    session.flush()
    for issue_id in removed:
        target = issue if issue_id == issue.id else session.get(tm.TeamIssue, issue_id)
        _publish_subscriber(session, "subscriber:removed", target, user_id, actor_type=actor_type, actor_id=actor_id)
    return removed


# ---------------------------------------------------------------------------
# 领域事件订阅
# ---------------------------------------------------------------------------


def _str_details(**values: Any) -> dict[str, str]:
    return {k: ("" if v is None else str(v)) for k, v in values.items()}


def on_issue_created(session: Session, issue: tm.TeamIssue, actor_type: str, actor_id: str,
                     run_id: str | None = None, **_: Any) -> None:
    # 订阅：创建者、负责人（不同于创建者）、描述里 @ 的成员 / 数字员工、代理人
    if issue.creator_type in (ACTOR_MEMBER, ACTOR_EMPLOYEE):
        subscribe(session, issue.id, issue.creator_id, "creator")
    if issue.assignee_type in (ACTOR_MEMBER, ACTOR_EMPLOYEE) and issue.assignee_id \
            and issue.assignee_id != issue.creator_id:
        subscribe(session, issue.id, issue.assignee_id, "assignee")
    mentions = parse_mentions(issue.description)
    for m in mentions:
        if m.type in (ACTOR_MEMBER, ACTOR_EMPLOYEE):
            subscribe(session, issue.id, m.id, "mentioned")
    human = _subscribe_delegated(session, issue, run_id) if issue.creator_type == ACTOR_EMPLOYEE else None
    # 通知：负责人「已分配」，描述里的 @
    skip = {actor_id}
    if issue.assignee_type == ACTOR_MEMBER and issue.assignee_id:
        if notify(session, space_id=issue.space_id, recipient_id=issue.assignee_id, type="issue_assigned",
                  issue_id=issue.id, title=issue.title, severity="action_required", actor_type=actor_type,
                  actor_id=actor_id):
            skip.add(issue.assignee_id)
    if mentions:
        skip.update(_notify_mentions(session, issue, mentions, actor_type=actor_type, actor_id=actor_id,
                                     skip=skip, details={}))
    if human and human not in skip and not issue.goal_id:
        watches_parent = issue.parent_id and any(
            row.user_id == human for row in _active_subscribers(session, issue.parent_id))
        if not watches_parent and notify(session, space_id=issue.space_id, recipient_id=human, type="issue_created",
                                         issue_id=issue.id, title=issue.title, actor_type=actor_type, actor_id=actor_id):
            skip.add(human)
    _notify_project_subscribers(session, issue, "issue_created", exclude=skip, actor_type=actor_type, actor_id=actor_id)


def on_issue_updated(session: Session, issue: tm.TeamIssue, prev: dict[str, Any], changes: set[str],
                     actor_type: str, actor_id: str, **_: Any) -> None:
    common = {"actor_type": actor_type, "actor_id": actor_id}
    if changes & {"assignee_type", "assignee_id"}:
        if issue.assignee_type in (ACTOR_MEMBER, ACTOR_EMPLOYEE) and issue.assignee_id:
            subscribe(session, issue.id, issue.assignee_id, "assignee")
        details = {k: v for k, v in {
            "prev_assignee_type": prev.get("assignee_type"), "prev_assignee_id": prev.get("assignee_id"),
            "new_assignee_type": issue.assignee_type, "new_assignee_id": issue.assignee_id,
            "new_assignee_name": _actor_name(session, issue.assignee_type, issue.assignee_id)}.items() if v}
        if issue.assignee_type == ACTOR_MEMBER and issue.assignee_id:
            notify(session, space_id=issue.space_id, recipient_id=issue.assignee_id, type="issue_assigned",
                   issue_id=issue.id, title=issue.title, severity="action_required", details=details, **common)
        if prev.get("assignee_type") == ACTOR_MEMBER and prev.get("assignee_id"):
            notify(session, space_id=issue.space_id, recipient_id=prev["assignee_id"], type="unassigned",
                   issue_id=issue.id, title=issue.title, details=details, **common)
        notify_subscribers(session, issue, "assignee_changed", details=details,
                           exclude={x for x in (prev.get("assignee_id"), issue.assignee_id) if x}, **common)
    if "status" in changes:
        # 同一次改动里被点名解阻的人已经单独收到 unblock_request（说清要他做什么）；再给他发状态变更，
        # 收件箱按任务只显示最新一条，请求就被这条盖住了。照上面改派对新旧负责人的做法排除
        unblock = issue.unblock_json or {}
        asked = {unblock["owner_id"]} if "unblock_json" in changes and unblock.get("owner_type") == ACTOR_MEMBER \
            and unblock.get("owner_id") else set()
        notify_subscribers(session, issue, "status_changed", exclude=asked,
                           details=_str_details(**{"from": prev.get("status"), "to": issue.status}), **common)
        # 交回给人的状态：之前的「运行失败」自动归档；blocked 例外（工作还卡着，失败记录仍值得看）
        if issue.status != "blocked" and status_is_handoff(session, issue.space_id, issue.status):
            _archive_task_failed(session, issue)
        if (actor_type == ACTOR_MEMBER and actor_id
                and status_category(session, issue.space_id, issue.status) in (CATEGORY_DONE, CATEGORY_CLOSED)
                and _prefs(session, issue.space_id, actor_id).get("auto_archive_completed") != "muted"):
            count = _archive_issue_notifications(session, issue.id, issue.space_id, actor_id)
            if count:
                _publish_batch(session, issue.space_id, {actor_id: count}, action="archive", issue_id=issue.id,
                               reason="issue_status_terminal")
    for field, notif_type in (("priority", "priority_changed"), ("start_date", "start_date_changed"),
                              ("due_date", "due_date_changed")):
        if field in changes:
            notify_subscribers(session, issue, notif_type,
                               details=_str_details(**{"from": prev.get(field), "to": getattr(issue, field)}),
                               **common)
    if "description" in changes:
        before = {(m.type, m.id) for m in parse_mentions(prev.get("description") or "")}
        added = [m for m in parse_mentions(issue.description) if (m.type, m.id) not in before]
        for m in added:
            if m.type in (ACTOR_MEMBER, ACTOR_EMPLOYEE):
                subscribe(session, issue.id, m.id, "mentioned")
        if added:
            _notify_mentions(session, issue, added, skip={actor_id}, details={}, **common)


def _squad_handoff(session: Session, issue: tm.TeamIssue, comment: tm.TeamComment,
                   mentions: list[Any]) -> bool:
    if comment.author_type != ACTOR_EMPLOYEE or any(m.type in (ACTOR_MEMBER, "all") for m in mentions):
        return False
    run = session.get(tm.TeamRun, comment.source_run_id) if comment.source_run_id else None
    if run is not None and (run.space_id != issue.space_id or run.issue_id != issue.id
                            or run.employee_id != comment.author_id):
        return False
    def is_human_comment(comment_id: str | None) -> bool:
        replied_to = session.get(tm.TeamComment, comment_id) if comment_id else None
        return bool(replied_to and replied_to.issue_id == issue.id and replied_to.author_type == ACTOR_MEMBER)

    if is_human_comment(comment.parent_id):
        return False
    source = run
    seen: set[str] = set()
    squad_id = None
    while (source is not None and source.space_id == issue.space_id and source.issue_id == issue.id
           and source.id not in seen and len(seen) < 64):
        seen.add(source.id)
        if source.is_leader and source.squad_id:
            squad_id = source.squad_id
            break
        source = session.get(tm.TeamRun, source.delegated_from_run_id) if source.delegated_from_run_id else None
    if not squad_id and issue.assignee_type == ACTOR_SQUAD:
        squad_id = issue.assignee_id
    squad = session.get(tm.TeamSquad, squad_id) if squad_id else None
    if squad is None or squad.space_id != issue.space_id or squad.archived_at:
        return False
    if squad.leader_id == comment.author_id:
        return any(mention.type in (ACTOR_EMPLOYEE, ACTOR_SQUAD) for mention in mentions)
    if run is not None and source is not None and run.delegated_from_run_id == source.id and source.squad_id == squad.id:
        return True
    if run is not None and is_human_comment(run.trigger_comment_id):
        return False
    return session.get(tm.TeamSquadMember, (squad.id, ACTOR_EMPLOYEE, comment.author_id)) is not None


def on_comment_created(session: Session, comment: tm.TeamComment, issue: tm.TeamIssue, actor_type: str,
                       actor_id: str, **_: Any) -> None:
    if comment.author_type == ACTOR_SYSTEM:
        return
    subscribe(session, issue.id, comment.author_id, "commenter")
    details = {"comment_id": comment.id}
    mentions = parse_mentions(comment.content)
    mentioned = _notify_mentions(session, issue, mentions, actor_type=actor_type,
                                 actor_id=actor_id, skip={actor_id}, details=details, body=comment.content)
    if _squad_handoff(session, issue, comment, mentions):
        details = {**details, "squad_handoff": True}
    notify_subscribers(session, issue, "new_comment", body=comment.content, details=details,
                       actor_type=actor_type, actor_id=actor_id, exclude=mentioned)


def on_reaction_added(session: Session, reaction: tm.TeamReaction, target: Any, actor_type: str, actor_id: str,
                      **_: Any) -> None:
    if reaction.target_type == "issue":
        issue, recipient, details = target, target.creator_id, {"emoji": reaction.emoji}
    else:
        issue = session.get(tm.TeamIssue, target.issue_id)
        recipient, details = target.author_id, {"emoji": reaction.emoji, "comment_id": target.id}
    if issue is None:
        return
    notify(session, space_id=issue.space_id, recipient_id=recipient, type="reaction_added", issue_id=issue.id,
           title=issue.title, actor_type=actor_type, actor_id=actor_id, details=details)


#: 快速创建失败原因的上限（Multica maxQuickCreateFailureDetailRunes）；更长的多半是整段过程输出，不当原因展示
QUICK_CREATE_DETAIL_MAX = 2000


#: 输入框里的 @ 提及和粘贴的图 / 文件在 prompt 里是 ``[@名字](mention://…)``、``![名](attachment://…)``，标题只留名字
_MD_REF = re.compile(r"!?\[([^\]]*)\]\((?:mention|attachment)://[^)]*\)")


def _quick_create_outcome(session: Session, run: tm.TeamRun) -> None:
    """快速创建运行的最终结局写给发起人（Multica notifyQuickCreateCompleted / Failed）：
    数字员工建出了任务（``origin_type=quick_create, origin_id=运行 id``）→ ``quick_create_done`` 指向它；
    没建出来 → ``quick_create_failed``，带原话和原因，方便改用手动填写。"""
    if run.status == "failed" and will_retry(session, run):
        return  # 还会自动重试，等那次的结局
    ctx = run.context_json or {}
    requester = str(ctx.get("requester_id") or run.originator_user_id or "")
    prompt = str(ctx.get("quick_create_prompt") or "")
    projects = access.run_projects(session, run)
    if any(not access.allows(session, run.space_id, pid, access.member(requester)) for pid in projects):
        return
    details = {"run_id": run.id, "employee_id": run.employee_id, "original_prompt": prompt}
    if projects:
        details["scope_project_ids"] = sorted(projects)
    if ctx.get("source_context_id"):
        details["source_context_id"] = ctx["source_context_id"]  # 失败时收件箱给「保留上下文重试」
    issue = session.scalars(select(tm.TeamIssue).where(
        tm.TeamIssue.space_id == run.space_id, tm.TeamIssue.origin_type == "quick_create",
        tm.TeamIssue.origin_id == run.id)).first()
    if issue is not None:
        space = session.get(tm.TeamSpace, issue.space_id)
        details.update(issue_id=issue.id, identifier=f"{space.issue_prefix if space else ''}-{issue.number}")
        notify(session, space_id=run.space_id, recipient_id=requester, type="quick_create_done", issue_id=issue.id,
               title=issue.title, actor_type=ACTOR_EMPLOYEE, actor_id=run.employee_id, details=details)
        return
    reason = ((run.result_output if run.status == "completed" else run.error) or "").strip()
    if len(reason) > QUICK_CREATE_DETAIL_MAX:
        reason = "数字员工的输出太长，无法安全展示失败原因，请到运行记录里查看。"
    reason = reason or "数字员工没有建出任务。"
    details["error"] = reason
    notify(session, space_id=run.space_id, recipient_id=requester, type="quick_create_failed",
           title=_MD_REF.sub(r"\1", prompt.splitlines()[0])[:200] if prompt else "用数字员工创建", body=reason,
           severity="action_required", actor_type=ACTOR_EMPLOYEE, actor_id=run.employee_id, details=details)


def on_run_status_changed(session: Session, run: tm.TeamRun, prev_status: str | None, **_: Any) -> None:
    if run.kind == "quick_create":
        if run.status in ("completed", "failed") and prev_status != run.status:
            _quick_create_outcome(session, run)
        return
    if run.status != "failed" or prev_status == "failed" or not run.issue_id:
        return
    issue = session.get(tm.TeamIssue, run.issue_id)
    if issue is None:
        return
    notify_subscribers(session, issue, "task_failed", severity="action_required", actor_type=ACTOR_EMPLOYEE,
                       actor_id=run.employee_id, exclude={run.employee_id}, details={"run_id": run.id})


def on_issue_deleted(session: Session, issue: tm.TeamIssue, **_: Any) -> None:
    counts: dict[str, int] = {}
    for recipient_id in session.scalars(select(tm.TeamInboxItem.recipient_id).where(
            tm.TeamInboxItem.issue_id == issue.id)):
        counts[recipient_id] = counts.get(recipient_id, 0) + 1
    session.execute(delete(tm.TeamInboxItem).where(tm.TeamInboxItem.issue_id == issue.id))
    session.execute(delete(tm.TeamInboxSnooze).where(tm.TeamInboxSnooze.issue_id == issue.id))
    _publish_batch(session, issue.space_id, counts, action="delete", issue_id=issue.id)


def on_member_removed(session: Session, space_id: str, user_id: str, **_: Any) -> None:
    """离开团队空间：硬删订阅（不是墓碑，重新加入不受影响）。"""
    issue_ids = select(tm.TeamIssue.id).where(tm.TeamIssue.space_id == space_id)
    session.execute(delete(tm.TeamSubscriber).where(tm.TeamSubscriber.user_id == user_id,
                                                    tm.TeamSubscriber.issue_id.in_(issue_ids)))
    session.execute(delete(tm.TeamProjectSubscriber).where(tm.TeamProjectSubscriber.space_id == space_id,
                                                            tm.TeamProjectSubscriber.user_id == user_id))
    session.execute(delete(tm.TeamInboxSnooze).where(tm.TeamInboxSnooze.space_id == space_id,
                                                      tm.TeamInboxSnooze.recipient_id == user_id))


# ---------------------------------------------------------------------------
# 收件箱读写
# ---------------------------------------------------------------------------


def _group(row: tm.TeamInboxItem) -> str:
    return row.issue_id or row.id


def _newest_per_group(rows: list[tm.TeamInboxItem]) -> dict[tuple[str, str], tm.TeamInboxItem]:
    newest: dict[tuple[str, str], tm.TeamInboxItem] = {}
    for r in rows:
        key = (r.space_id, _group(r))
        cur = newest.get(key)
        if cur is None or (r.created_at, r.id) > (cur.created_at, cur.id):
            newest[key] = r
    return newest


def _snooze_time(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _has_active_snooze() -> Any:
    S, T = tm.TeamInboxSnooze, tm.TeamInboxItem
    return exists().where(S.issue_id == T.issue_id, S.recipient_id == T.recipient_id, S.space_id == T.space_id)


def _active_rows(session: Session, user_id: str, space_ids: list[str], *, snoozed: bool = False,
                 project_id: str | None = None) -> list[tm.TeamInboxItem]:
    if not space_ids:
        return []
    T, I = tm.TeamInboxItem, tm.TeamIssue
    query = select(T).where(T.recipient_id == user_id, T.space_id.in_(space_ids),
                            T.archived.is_(False), _visible_notice(user_id),
                            _has_active_snooze() if snoozed else ~_has_active_snooze())
    if project_id is not None:
        query = query.join(I, and_(I.id == T.issue_id, I.space_id == T.space_id)).where(I.project_id == project_id)
    return list(session.scalars(query.order_by(T.created_at.desc())))


def _snooze_view(session: Session, user_id: str, space_id: str) -> list[dict[str, Any]]:
    S = tm.TeamInboxSnooze
    until = dict(session.execute(select(S.issue_id, S.until).where(S.space_id == space_id, S.recipient_id == user_id)).all())
    views = grouped_views(session, _active_rows(session, user_id, [space_id], snoozed=True))
    for view in views:
        view["snoozed_until"] = until.get(view["issue_id"])
    return sorted(views, key=lambda v: v["snoozed_until"] or "")


def _can_snooze_issue(session: Session, issue: tm.TeamIssue, user_id: str) -> bool:
    return session.scalar(select(tm.TeamInboxItem.id).where(
        tm.TeamInboxItem.issue_id == issue.id, tm.TeamInboxItem.space_id == issue.space_id,
        tm.TeamInboxItem.recipient_id == user_id, tm.TeamInboxItem.archived.is_(False)).limit(1)) is not None


def _set_snooze(session: Session, issue: tm.TeamIssue, user_id: str, until: str | None) -> dict[str, Any]:
    key = (issue.id, user_id)
    row = session.get(tm.TeamInboxSnooze, key)
    previous = row.until if row is not None else None
    if until is None:
        if row is not None:
            session.delete(row)
    else:
        if not _can_snooze_issue(session, issue, user_id):
            raise TeamNotFound("inbox issue not found", "team_inbox_not_found")
        if row is None and not insert_if_absent(session, tm.TeamInboxSnooze(
                issue_id=issue.id, recipient_id=user_id, space_id=issue.space_id, until=until, snoozed_at=iso())):
            row = session.get(tm.TeamInboxSnooze, key, with_for_update=True, populate_existing=True)
            previous = row.until if row is not None else None
        if row is not None:
            row.until = until
            row.snoozed_at = row.snoozed_at or iso()
    wake_job(session, "team-inbox-snooze")
    publish(session, "inbox:batch", {"action": "snooze", "issue_id": issue.id}, space_id=issue.space_id,
            user_id=user_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
    return {"until": until, "previous_until": previous}


def _expire_snoozes(ctx: TeamContext) -> float | None:
    S, T = tm.TeamInboxSnooze, tm.TeamInboxItem
    with ctx.session() as session:
        due = list(session.scalars(select(S).where(S.until <= _snooze_time(now_dt())).order_by(S.until).limit(100)))
        for row in due:
            removed = session.execute(delete(S).where(S.issue_id == row.issue_id, S.recipient_id == row.recipient_id,
                                                      S.until == row.until))
            if not removed.rowcount:
                continue  # 另一个操作已经处理或改了延后时间
            issue = session.get(tm.TeamIssue, row.issue_id)
            if issue is not None and session.scalar(select(T.id).where(
                    T.issue_id == row.issue_id, T.recipient_id == row.recipient_id, T.archived.is_(False)).limit(1)):
                count = session.scalar(select(func.count()).select_from(T).where(
                    T.issue_id == row.issue_id, T.recipient_id == row.recipient_id, T.space_id == row.space_id,
                    T.archived.is_(False), T.created_at > row.snoozed_at)) if row.snoozed_at else 0
                notify(session, space_id=row.space_id, recipient_id=row.recipient_id, issue_id=row.issue_id,
                       type="snooze_due", title=issue.title, details={"updates": count})
        return deadline_delay(session.scalar(select(func.min(S.until))))


def _validate_snooze(body: dict[str, Any]) -> str | None:
    raw = body.get("until")
    if "until" in body and raw is None:
        return None
    now = now_dt()
    try:
        until = parse_iso(raw) if isinstance(raw, str) and len(raw) <= 40 and "T" in raw else None
        if until is not None and until.tzinfo is not None and now < until <= now + SNOOZE_MAX:
            return _snooze_time(until)
    except (ValueError, OverflowError):
        pass
    raise TeamError("until must be a future timestamp with timezone within 366 days, or null", "team_inbox_snooze_invalid")


def unread_summary(session: Session, user_id: str) -> dict[str, int]:
    """按任务分组、只看每组最新一条是否未读（与列表看到的一致），只算仍是成员的团队空间。

    SQL 里数：未读的未归档通知，且同任务同空间没有更新的未归档通知（无任务的通知各自成组）。"""
    T, newer = tm.TeamInboxItem, aliased(tm.TeamInboxItem)
    has_newer = exists().where(
        newer.recipient_id == T.recipient_id, newer.space_id == T.space_id, newer.issue_id == T.issue_id,
        newer.archived.is_(False), _visible_notice(user_id, newer),
        or_(newer.created_at > T.created_at, and_(newer.created_at == T.created_at, newer.id > T.id)))
    rows = session.execute(
        select(T.space_id, func.count()).where(
            T.recipient_id == user_id, T.archived.is_(False), T.read.is_(False),
            T.space_id.in_(select(tm.TeamMember.space_id).where(tm.TeamMember.user_id == user_id,
                                                                     tm.TeamMember.role != ROLE_GUEST)),
            ~has_newer, ~_has_active_snooze(), _visible_notice(user_id)).group_by(T.space_id)).all()
    return {space_id: int(n) for space_id, n in rows}


def _load_item(session: Session, item_id: str, user_id: str, *, space_id: str | None = None) -> tm.TeamInboxItem:
    T = tm.TeamInboxItem
    query = select(T).where(T.id == item_id, T.recipient_id == user_id, _visible_notice(user_id))
    if space_id is not None:
        query = query.where(T.space_id == space_id)
    row = session.scalar(query)
    if row is None or member_role(session, row.space_id, user_id) is None:
        raise TeamNotFound("inbox item not found", "team_inbox_not_found")
    return row


def _group_rows(session: Session, row: tm.TeamInboxItem) -> list[tm.TeamInboxItem]:
    if not row.issue_id:
        return [row]
    return list(session.scalars(select(tm.TeamInboxItem).where(
        tm.TeamInboxItem.recipient_id == row.recipient_id, tm.TeamInboxItem.space_id == row.space_id,
        tm.TeamInboxItem.issue_id == row.issue_id, _visible_notice(row.recipient_id))))


INBOX_ITEM_ACTIONS = ("read", "unread", "archive", "unarchive")


def _apply_item_action(session: Session, row: tm.TeamInboxItem, action: str) -> int:
    user_id = row.recipient_id
    payload = {"item_id": row.id, "issue_id": row.issue_id}
    changed = 0
    if action in ("read", "unread"):
        if action == "read" and not row.archived and row.issue_id and row.type not in GOAL_CONTRACT_TYPES:
            issue = session.get(tm.TeamIssue, row.issue_id)
            if issue is not None:
                changed = mark_issue_read(session, issue, user_id)
        read = action == "read"
        changed += int(row.read != read)
        row.read = read
        event = f"inbox:{action}"
    elif action == "archive":
        if row.issue_id:
            changed = _archive_issue_notifications(session, row.issue_id, row.space_id, user_id)
        else:
            changed = int(not row.archived)
            row.archived = True
        event = "inbox:archived"
    else:
        for sibling in _group_rows(session, row):
            changed += int(sibling.archived)
            sibling.archived = False
        event = "inbox:batch"
        payload["action"] = "unarchive"
    publish(session, event, payload, space_id=row.space_id, user_id=user_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
    return changed


def _archive_filters(query: dict[str, str]) -> dict[str, Any]:
    """各维度并列，单维度选项之间为或。日期按客户端当地日历计算。"""
    out: dict[str, Any] = {}
    for name in INBOX_DIMENSIONS:
        raw = query.get(name) or ""
        values = sorted(set(raw.split(","))) if raw else []
        if len(raw) > 8192 or len(values) > 100 or any(not v or len(v) > 96 for v in values):
            raise TeamError(f"invalid {name} filter", "team_inbox_filter_invalid")
        out[name] = values
    raw_negated = query.get("negated", "")
    negated = sorted(set(raw_negated.split(","))) if raw_negated else []
    time_zone = query.get("time_zone") or "UTC"
    if set(negated) - (set(INBOX_DIMENSIONS) - {"received_dates"}) or len(time_zone) > 96:
        raise TeamError("invalid exclusion or timezone filter", "team_inbox_filter_invalid")
    try:
        zone = ZoneInfo(time_zone)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise TeamError("invalid inbox timezone", "team_inbox_filter_invalid") from exc
    if set(out["received_dates"]) - RECEIVED_DAYS.keys():
        raise TeamError("invalid received date filter", "team_inbox_filter_invalid")
    out["negated"], out["time_zone"] = negated, time_zone
    out["today"] = query.get("today") or now_dt().astimezone(zone).date().isoformat()
    try:
        day = date.fromisoformat(out["today"])
        if day.isoformat() != out["today"] or set(out["due_dates"]) - {"none", "overdue", "today", "next_week"}:
            raise ValueError
        out["next_week"] = (day + timedelta(days=7)).isoformat()
    except (ValueError, OverflowError) as exc:
        raise TeamError("invalid due-date filter", "team_inbox_filter_invalid") from exc
    unread = query.get("unread_only") or "false"
    if unread not in ("true", "false"):
        raise TeamError("invalid unread_only", "team_inbox_filter_invalid")
    out["unread_only"] = unread == "true"
    return out


def _active_filters(query: dict[str, str]) -> dict[str, Any]:
    f = _archive_filters(query)
    idle = query.get("idle_only", "false")
    running = query.get("running_only", "false")
    pinned = query.get("pinned_group_id", "")
    if idle not in ("true", "false") or running not in ("true", "false") or idle == running == "true" or len(pinned) > 96:
        raise TeamError("invalid idle filter", "team_inbox_filter_invalid")
    return {**f, "idle_only": idle == "true", "running_only": running == "true", "pinned_group_id": pinned}


def _active_scope(user_id: str, space_id: str) -> tuple[Any, ...]:
    T = tm.TeamInboxItem
    return (T.recipient_id == user_id, T.space_id == space_id, T.archived.is_(False),
            ~_has_active_snooze(), _visible_notice(user_id))


def _group_expr() -> Any:
    T = tm.TeamInboxItem
    return case((T.type.in_(GOAL_CONTRACT_TYPES), T.id), else_=func.coalesce(T.issue_id, T.id))


def _active_heads(user_id: str, space_id: str, group_id: str = "") -> Any:
    T = tm.TeamInboxItem
    group = _group_expr()
    ranked = select(T.id, T.issue_id, T.created_at, T.read, T.actor_type, T.actor_id, T.type,
                    group.label("key"), func.row_number().over(
                        partition_by=group, order_by=(T.created_at.desc(), T.id.desc())).label("rank")
                    ).where(*_active_scope(user_id, space_id))
    if group_id:
        ranked = ranked.where(or_(T.issue_id == group_id, T.id == group_id), group == group_id)
    return ranked.subquery()


def _inbox_groups(session: Session, user_id: str, space_id: str, f: dict[str, Any], *,
                  active: bool = False, include_idle: bool = False, group_id: str = "") -> list[dict[str, Any]]:
    """用于全量筛选 / 计数的组代表行。正文只在取到当前页后加载。"""
    T = tm.TeamInboxItem
    if active:
        heads = _active_heads(user_id, space_id, group_id)
        newest = {r.key: r for r in session.execute(select(heads).where(heads.c.rank == 1))}
    else:
        rows = session.execute(select(T.id, T.issue_id, T.created_at, T.read, T.archived, T.actor_type, T.actor_id, T.type).where(
            T.recipient_id == user_id, T.space_id == space_id, _visible_notice(user_id))).all()
        active_issues = {r.issue_id for r in rows if not r.archived and r.issue_id}
        newest = {}
        for r in rows:
            key = r.issue_id or r.id
            if r.archived and key not in active_issues and (key not in newest or (r.created_at, r.id) > (
                    newest[key].created_at, newest[key].id)):
                newest[key] = r
    issue_ids = {r.issue_id for r in newest.values() if r.issue_id}
    busy: set[str] = set()
    if active and (include_idle or f["idle_only"] or f["running_only"]):
        employees = [e.user_id for e in session.scalars(select(tm.TeamEmployee).where(tm.TeamEmployee.space_id == space_id))
                     if can_view_employee(session, e, user_id)]
        R = tm.TeamRun
        busy = set(session.scalars(select(R.issue_id).where(
            R.space_id == space_id, R.employee_id.in_(employees), R.status.in_(PENDING + ACTIVE),
            R.chat_id.is_(None), R.issue_id.is_not(None)).distinct())) if employees else set()
    I = tm.TeamIssue
    issues = {i.id: i for i in session.execute(select(
        I.id, I.status, I.priority, I.project_id, I.assignee_type, I.assignee_id, I.due_date,
    ).where(I.id.in_(issue_ids)))} if issue_ids else {}
    labels = _issue_labels(session, issue_ids)
    groups = []
    categories: dict[str, str | None] = {}
    zone = ZoneInfo(f["time_zone"])
    today = date.fromisoformat(f["today"])
    for key, row in newest.items():
        at = parse_iso(row.created_at)
        age = (today - at.astimezone(zone).date()).days if at else -1
        received = [name for name, days in RECEIVED_DAYS.items() if 0 <= age < days]
        issue = issues.get(row.issue_id or "")
        due_dates = []
        if issue is not None:
            d = issue.due_date
            if not d:
                due_dates.append("none")
            elif d < f["today"]:
                if issue.status not in categories:
                    categories[issue.status] = status_category(session, space_id, issue.status)
                if categories[issue.status] not in (CATEGORY_DONE, CATEGORY_CLOSED):
                    due_dates.append("overdue")
            else:
                if d == f["today"]:
                    due_dates.append("today")
                if d <= f["next_week"]:
                    due_dates.append("next_week")
        groups.append({
            "key": key, "id": row.id, "created_at": row.created_at, "read": bool(row.read),
            "type": [row.type, "group:" + INBOX_TYPE_GROUP.get(row.type, "system")],
            "actor": f"{row.actor_type or ACTOR_MEMBER}:{row.actor_id}" if row.actor_id else None,
            "status": issue.status if issue else None, "priority": issue.priority if issue else None,
            "project": (issue.project_id or "none") if issue else None, "assignee": _assignee_key(issue),
            "labels": labels.get(row.issue_id, []), "due_dates": due_dates, "received_dates": received,
            "running": row.issue_id in busy,
            "idle": row.issue_id is not None and row.issue_id not in busy,
        })
    return sorted(groups, key=lambda g: (g["created_at"], g["id"]), reverse=True)


def _archive_match(g: dict[str, Any], f: dict[str, Any], skip: str = "") -> bool:
    if skip != "idle" and f.get("idle_only") and not g["idle"] and g["key"] != f["pinned_group_id"]:
        return False
    if skip != "idle" and f.get("running_only") and not g["running"]:
        return False
    for dim, field in INBOX_DIMENSIONS.items():
        if skip == dim or not f[dim]:
            continue
        values = g[field] if isinstance(g[field], list) else [g[field]]
        if bool(set(f[dim]).intersection(values)) == (dim in f["negated"]):
            return False
    return skip == "unread" or not f["unread_only"] or not g["read"]


def _archive_scope(user_id: str, space_id: str, f: dict[str, Any], group_id: str) -> str:
    """游标绑定收件人和筛选，换了筛选不能接着翻（照 Multica archivedInboxScope）。"""
    filters = f if f["due_dates"] or f["received_dates"] else {k: v for k, v in f.items() if k not in ("today", "next_week", "time_zone")}
    return hashlib.sha256(json.dumps([user_id, space_id, filters, group_id], sort_keys=True).encode()).hexdigest()


def _cursor_position(cursor: str | None, scope: str) -> tuple[str, str] | None:
    if not cursor:
        return None
    try:
        if len(cursor) > 512:
            raise ValueError
        cur = json_codec.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
        if cur["scope"] != scope:
            raise ValueError
        return str(cur["time"]), str(cur["id"])
    except (ValueError, TypeError, KeyError, UnicodeError) as exc:
        raise TeamError("invalid inbox cursor", "team_inbox_cursor_invalid") from exc


def _inbox_cursor(created_at: str, item_id: str, scope: str) -> str:
    raw = json.dumps({"time": created_at, "id": item_id, "scope": scope}).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def inbox_page(session: Session, user_id: str, space_id: str, query: dict[str, str], *, active: bool) -> dict[str, Any]:
    """按组取一页。默认收件箱在 SQL 里取本页组键，再组装这些组的详情。"""
    f = _active_filters(query) if active else _archive_filters(query)
    try:
        limit = int(query.get("limit") or 50)
    except ValueError:
        limit = 0
    if not 1 <= limit <= 100:
        raise TeamError("limit must be between 1 and 100", "team_inbox_filter_invalid")
    group_id = query.get("group_id") or ""
    scope = _archive_scope(user_id, space_id, f, group_id)
    before = _cursor_position(query.get("cursor"), scope)
    filtered = any(f[k] for k in (*INBOX_DIMENSIONS, "unread_only")) or f.get("idle_only") or f.get("running_only")
    if active and not filtered:
        heads = _active_heads(user_id, space_id, group_id)
        q = select(heads.c.key, heads.c.created_at, heads.c.id).where(heads.c.rank == 1)
        if before:
            q = q.where(or_(heads.c.created_at < before[0],
                            and_(heads.c.created_at == before[0], heads.c.id < before[1])))
        groups = session.execute(q.order_by(heads.c.created_at.desc(), heads.c.id.desc()).limit(limit + 1)).mappings().all()
    else:
        groups = [g for g in _inbox_groups(session, user_id, space_id, f, active=active, group_id=group_id)
                  if _archive_match(g, f) and (not group_id or g["key"] == group_id)
                  and (before is None or (g["created_at"], g["id"]) < before)][:limit + 1]
    has_more = len(groups) > limit
    groups = groups[:limit]
    keys = [g["key"] for g in groups]
    T = tm.TeamInboxItem
    if active:
        q = select(T).where(*_active_scope(user_id, space_id),
                            or_(T.issue_id.in_(keys), T.id.in_(keys)), _group_expr().in_(keys))
    else:
        q = select(T).where(T.recipient_id == user_id, T.space_id == space_id, T.archived.is_(True),
                            _visible_notice(user_id),
                            or_(T.issue_id.in_(keys), and_(T.issue_id.is_(None), T.id.in_(keys))))
    rows = list(session.scalars(q)) if keys else []
    next_cursor = None
    if has_more:
        last = groups[-1]
        next_cursor = _inbox_cursor(last["created_at"], last["id"], scope)
    return {"items": grouped_views(session, rows), "next_cursor": next_cursor, "has_more": has_more}


def _inbox_recipient(session: Session, ident: RunIdentity) -> str | None:
    if ident.actor_type == ACTOR_MEMBER:
        return ident.employee_id
    if not ident.run_id or not ident.originator_user_id:
        return None
    employee = session.get(tm.TeamEmployee, ident.employee_id)
    if employee is None or employee.space_id != ident.space_id or employee.owner_id != ident.originator_user_id:
        return None
    return employee.owner_id if _eligible(session, ident.space_id, employee.owner_id) else None


def _list_notifications(session: Session, user_id: str, space_id: str, *, archived: bool,
                        project_id: str | None, notif_type: str, limit: int, cursor: str | None,
                        read: bool | None = None) -> dict[str, Any]:
    T = tm.TeamInboxItem
    I = tm.TeamIssue
    q = select(T, I.project_id).outerjoin(I, and_(I.id == T.issue_id, I.space_id == T.space_id))
    if archived:
        active = aliased(T)
        has_active_sibling = exists().where(
            active.recipient_id == user_id, active.space_id == space_id, active.issue_id == T.issue_id,
            active.archived.is_(False), _visible_notice(user_id, active),
        )
        q = q.where(T.recipient_id == user_id, T.space_id == space_id, T.archived.is_(True),
                    _visible_notice(user_id), ~has_active_sibling)
    else:
        q = q.where(*_active_scope(user_id, space_id))
    if project_id:
        q = q.where(I.project_id == project_id)
    if notif_type:
        q = q.where(T.type == notif_type)
    if read is not None:
        q = q.where(T.read.is_(read))
    scope = hashlib.sha256(json.dumps([user_id, space_id, archived, project_id, notif_type, read]).encode()).hexdigest()
    if before := _cursor_position(cursor, scope):
        q = q.where(or_(T.created_at < before[0], and_(T.created_at == before[0], T.id < before[1])))
    rows = session.execute(q.order_by(T.created_at.desc(), T.id.desc()).limit(limit + 1)).all()
    items = [{
        "id": row.id, "type": row.type, "title": row.title, "issue_id": row.issue_id, "project_id": project,
        "comment_id": (row.details_json or {}).get("comment_id"), "read": bool(row.read), "created_at": row.created_at,
    } for row, project in rows[:limit]]
    has_more = len(rows) > limit
    next_cursor = _inbox_cursor(items[-1]["created_at"], items[-1]["id"], scope) if has_more else None
    return {"items": items, "has_more": has_more, "next_cursor": next_cursor}


def inbox_facets(session: Session, user_id: str, space_id: str, query: dict[str, str], *, active: bool) -> dict[str, Any]:
    """每一维按其他筛选维度计数，覆盖该视图的全部通知组。"""
    f = _active_filters(query) if active else _archive_filters(query)
    groups = _inbox_groups(session, user_id, space_id, f, active=active, include_idle=active)
    out: dict[str, Any] = {dim: {} for dim in INBOX_DIMENSIONS}
    for dim, field in INBOX_DIMENSIONS.items():
        for g in groups:
            values = g[field] if isinstance(g[field], list) else [g[field]]
            for value in (v for v in values if v is not None):
                out[dim].setdefault(value, 0)
                if _archive_match(g, f, skip=dim):
                    out[dim][value] += 1
    out["unread_count"] = sum(1 for g in groups if not g["read"] and _archive_match(g, f, skip="unread"))
    if active:
        out["idle_count"] = sum(1 for g in groups if g["idle"] and _archive_match(g, f, skip="idle"))
        out["running_count"] = sum(1 for g in groups if g["running"] and _archive_match(g, f, skip="idle"))
    # 演员名字（Multica 客户端从成员缓存取；我们的列表只拿到已翻到的页，菜单里没翻到的演员也要有名字）
    out["actor_names"] = {key: _actor_name(session, *key.split(":", 1)) for key in out["actors"]}
    return out


def mark_issue_read(session: Session, issue: tm.TeamIssue, user_id: str) -> int:
    """把我在这条任务上所有未读、未归档的通知标已读（照 Multica MarkInboxReadByIssue）。
    组里每一条都标，不只最新那条：收件箱按组显示，组的最新一条读了整组就算读，旧的未读留着会让未读数对不上。
    归档的不动。有改动才发 ``inbox:batch``，客户端据此刷新收件箱和未读数。"""
    rows = list(session.scalars(select(tm.TeamInboxItem).where(
        tm.TeamInboxItem.recipient_id == user_id, tm.TeamInboxItem.space_id == issue.space_id,
        tm.TeamInboxItem.issue_id == issue.id, tm.TeamInboxItem.archived.is_(False), tm.TeamInboxItem.read.is_(False),
        ~_has_active_snooze(), _visible_notice(user_id))))
    for r in rows:
        r.read = True
    if rows:
        publish(session, "inbox:batch", {"action": "read-issue", "count": len(rows), "issue_id": issue.id},
                space_id=issue.space_id, user_id=user_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
    return len(rows)


def _bulk(session: Session, space_id: str, user_id: str, action: str, *, project_id: str | None = None) -> int:
    rows = _active_rows(session, user_id, [space_id], project_id=project_id)
    if action == "mark-all-read":
        hit = [r for r in rows if not r.read]
        for r in hit:
            r.read = True
    else:
        if action == "archive-all":
            hit = rows
        elif action == "archive-all-read":
            # 「已读」看每组最新那条：未读的组整组不动，已读的组整组归档
            read_groups = {key[1] for key, r in _newest_per_group(rows).items() if r.read}
            hit = [r for r in rows if _group(r) in read_groups]
        else:  # archive-completed：任务在 done / closed 分类
            issue_ids = {r.issue_id for r in rows if r.issue_id}
            categories: dict[tuple[str, str], str | None] = {}
            done = set()
            for i in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.id.in_(issue_ids))) if issue_ids else ():
                if (i.space_id, i.status) not in categories:
                    categories[(i.space_id, i.status)] = status_category(session, i.space_id, i.status)
                if categories[(i.space_id, i.status)] in (CATEGORY_DONE, CATEGORY_CLOSED):
                    done.add(i.id)
            hit = [r for r in rows if r.issue_id in done]
        for r in hit:
            r.archived = True
    if hit:
        publish(session, "inbox:batch", {"action": action, "count": len(hit)}, space_id=space_id, user_id=user_id,
                actor_type=ACTOR_MEMBER, actor_id=user_id)
    return len(hit)


# ---------------------------------------------------------------------------
# 偏好
# ---------------------------------------------------------------------------


def _validate_prefs(value: Any) -> dict[str, str]:
    if not isinstance(value, dict):
        raise TeamError("preferences field is required", "team_notification_prefs_invalid")
    for k, v in value.items():
        if k not in PREF_KEYS:
            raise TeamError(f"invalid preference group: {k}", "team_notification_prefs_invalid")
        allowed = ("all", "key_updates") if k == "others_issues" else ("all", "muted")
        if v not in allowed:
            raise TeamError(f"invalid preference value: {v}", "team_notification_prefs_invalid")
    return {str(k): str(v) for k, v in value.items()}


def _save_prefs(session: Session, space_id: str, user_id: str, prefs: dict[str, str]) -> None:
    P = tm.TeamNotificationPreference
    row = session.get(P, (space_id, user_id))
    if row is None and not insert_if_absent(session, P(
            space_id=space_id, user_id=user_id, prefs_json=prefs, updated_at=iso())):
        row = session.get(P, (space_id, user_id), with_for_update=True, populate_existing=True)
    if row is not None:
        row.prefs_json, row.updated_at = prefs, iso()


def _project_subscribed(session: Session, project: tm.TeamProject, user_id: str) -> bool:
    return session.get(tm.TeamProjectSubscriber, (project.id, user_id)) is not None


def _set_project_subscription(session: Session, project: tm.TeamProject, user_id: str, subscribed: bool) -> bool:
    if subscribed:
        changed = insert_if_absent(session, tm.TeamProjectSubscriber(
            project_id=project.id, user_id=user_id, space_id=project.space_id, created_at=iso()))
    else:
        changed = session.execute(delete(tm.TeamProjectSubscriber).where(
            tm.TeamProjectSubscriber.project_id == project.id, tm.TeamProjectSubscriber.user_id == user_id)).rowcount
    if changed:
        publish(session, "project:subscription_changed", {"project_id": project.id}, space_id=project.space_id,
                user_id=user_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
    return subscribed


# ---------------------------------------------------------------------------
# 数字员工工具
# ---------------------------------------------------------------------------


def _register_tools(ctx: TeamContext) -> None:
    from awb_cp.team import tools as tl

    def inbox_list(session: Session, _c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        recipient = _inbox_recipient(session, ident)
        if recipient is None or not _eligible(session, ident.space_id, recipient):
            raise TeamForbidden("inbox access requires the employee owner's verified trigger", "team_inbox_forbidden")
        limit = parse_int(args.get("limit", 50), "limit", lo=1, hi=100, code="INVALID_ARGS")
        project_ref = args.get("project")
        notif_type = args.get("type", "")
        if (project_ref is not None and (not project_ref.strip() or len(project_ref) > 256)) or len(notif_type) > 32:
            raise TeamError("invalid inbox filter", "INVALID_ARGS")
        project = tl._project(session, ident, project_ref).id if project_ref else None
        return _list_notifications(session, recipient, ident.space_id, archived=args.get("archived", False),
                                   project_id=project, notif_type=notif_type, limit=limit, cursor=args.get("cursor"),
                                   read=args.get("read"))

    schema = {"type": "object", "properties": {
        "project": tl._p("string", "Filter by project id or title."),
        "type": tl._p("string", "Match an exact notification type, such as mentioned or task_failed."),
        "archived": tl._p("boolean", "List archived notifications. Defaults to the active inbox."),
        "read": tl._p("boolean", "Filter individual notifications by read state."),
        "limit": tl._p("integer", "Page size from 1 to 100. Defaults to 50."),
        "cursor": tl._p("string", "The next_cursor from the previous page with the same filters."),
    }, "additionalProperties": False}
    ctx.tools.register(
        "inbox_list", category="issue", input_schema=schema,
        description="Read personal notifications in this team space without changing read or archive state. "
                    "An employee can read its owner's inbox only when that owner is the run's verified upstream human.",
        visible=lambda session, ident: _inbox_recipient(session, ident) is not None,
    )(tl._checked(schema, inbox_list))

    def inbox_update(session: Session, _c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        if ident.actor_type != ACTOR_MEMBER:
            raise TeamForbidden("inbox writes require a personal session", "team_inbox_forbidden")
        action = args["action"]
        user_id, space_id = ident.employee_id, ident.space_id
        if action == "archive-all-read":
            if "item_ids" in args:
                raise TeamError("omit item_ids when archiving all read groups", "INVALID_ARGS")
            project_ref = args.get("project")
            if project_ref is not None and (not project_ref.strip() or len(project_ref) > 256):
                raise TeamError("invalid project reference", "INVALID_ARGS")
            project = tl._project(session, ident, project_ref).id if project_ref else None
            return {"count": _bulk(session, space_id, user_id, action, project_id=project)}

        item_ids = args.get("item_ids", [])
        if ("project" in args or not 1 <= len(item_ids) <= 100
                or any(not item_id.strip() or len(item_id) > 64 for item_id in item_ids)):
            raise TeamError("provide 1 to 100 notification ids; project is for archive-all-read only", "INVALID_ARGS")
        # Resolve and check the whole selection before changing any notification.
        rows = [_load_item(session, item_id, user_id, space_id=space_id) for item_id in dict.fromkeys(item_ids)]
        targets = {(_group(row) if action in ("archive", "unarchive") else row.id): row for row in rows}
        return {"count": sum(_apply_item_action(session, row, action) for row in targets.values())}

    update_schema = {"type": "object", "properties": {
        "action": {**tl._p("string", "Change selected notifications, or archive all read groups."),
                   "enum": [*INBOX_ITEM_ACTIONS, "archive-all-read"]},
        "item_ids": {**tl._p("array", "1 to 100 notification ids from inbox_list. Required for item actions."),
                     "items": {"type": "string", "maxLength": 64}, "minItems": 1, "maxItems": 100},
        "project": tl._p("string", "Project id or title. Optional scope for archive-all-read only."),
    }, "required": ["action"], "additionalProperties": False}
    ctx.tools.register(
        "inbox_update", category="issue", input_schema=update_schema,
        description="Update your own inbox in this team space at the user's request. Read, unread, archive, or restore "
                    "selected notifications. Archive and restore cover the issue's notification group. Use archive-all-read "
                    "for groups whose latest active notification is read, optionally constrained to a project. "
                    "The count reports how many notifications changed.",
        visible=lambda _session, ident: ident.actor_type == ACTOR_MEMBER,
    )(tl._checked(update_schema, inbox_update))

    def reg(name: str, description: str, props: dict[str, Any], fn: Any) -> None:
        schema = {"type": "object", "properties": props, "required": ["issue_id"], "additionalProperties": False}
        ctx.tools.register(name, category="issue", description=description, input_schema=schema)(
            tl._checked(schema, fn))  # noqa: SLF001 - 同包共用参数校验

    issue_prop = tl._p("string", "Issue identifier (e.g. S-12) or id.")  # noqa: SLF001
    user_prop = tl._p("string", "Member or digital employee (id or name). Defaults to yourself.")  # noqa: SLF001

    def target(session: Session, ident: RunIdentity, args: dict[str, Any]) -> str:
        if not args.get("user"):
            return ident.employee_id
        kind, uid = tl._resolve_actor(session, ident.space_id, args["user"])  # noqa: SLF001
        if kind not in (ACTOR_MEMBER, ACTOR_EMPLOYEE):
            raise TeamError("subscribers must be members or digital employees", "INVALID_ARGS")
        return uid

    def list_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = tl._issue(session, c, ident, args["issue_id"])  # noqa: SLF001
        return _effective_subscriber_views(session, issue)

    def add_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = tl._issue(session, c, ident, args["issue_id"])  # noqa: SLF001
        subscribe_explicitly(session, issue, target(session, ident, args), actor_type=ident.actor_type,
                             actor_id=ident.employee_id)
        return {"subscribed": True}

    def remove_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = tl._issue(session, c, ident, args["issue_id"])  # noqa: SLF001
        unsubscribe(session, issue, target(session, ident, args), subtree=False, actor_type=ident.actor_type,
                    actor_id=ident.employee_id)
        return {"subscribed": False}

    reg("issue_subscriber_list", "List subscribers of an issue.", {"issue_id": issue_prop}, list_fn)
    reg("issue_subscriber_add", "Subscribe a member or digital employee to an issue (defaults to yourself).",
        {"issue_id": issue_prop, "user": user_prop}, add_fn)
    reg("issue_subscriber_remove", "Unsubscribe a member or digital employee from an issue (defaults to yourself).",
        {"issue_id": issue_prop, "user": user_prop}, remove_fn)

    def project_subscription(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        project = tl._project(session, ident, args["project"])  # noqa: SLF001
        if "subscribed" in args:
            state = _set_project_subscription(session, project, ident.employee_id, args["subscribed"])
        else:
            state = _project_subscribed(session, project, ident.employee_id)
        return {"subscribed": state}

    schema = {"type": "object", "properties": {
        "project": tl._p("string", "Project id or title."),
        "subscribed": tl._p("boolean", "Set personal subscription. Omit to check its current state."),
    }, "required": ["project"], "additionalProperties": False}
    ctx.tools.register(
        "project_subscription", category="project",
        description="Check, start, or stop your project subscription. Watching a project also covers new issues.",
        input_schema=schema, visible=lambda _session, ident: ident.actor_type == ACTOR_MEMBER,
    )(tl._checked(schema, project_subscription))

    def snooze_tool(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = tl._issue(session, c, ident, args["issue_id"])
        return _set_snooze(session, issue, ident.employee_id, _validate_snooze(args))

    schema = {"type": "object", "properties": {
        "issue_id": issue_prop,
        "until": tl._p(["string", "null"], "Future timestamp with timezone within 366 days. Pass null to return it now."),
    }, "required": ["issue_id", "until"], "additionalProperties": False}
    ctx.tools.register(
        "issue_inbox_snooze", category="issue", description="Snooze or return this issue in your personal inbox.",
        input_schema=schema, visible=lambda _session, ident: ident.actor_type == ACTOR_MEMBER,
    )(tl._checked(schema, snooze_tool))


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def register(router: APIRouter, ctx: TeamContext) -> None:
    ctx.services["inbox"] = sys.modules[__name__]
    for name, fn in (("issue.created", on_issue_created), ("issue.updated", on_issue_updated),
                     ("comment.created", on_comment_created), ("reaction.added", on_reaction_added),
                     ("run.status_changed", on_run_status_changed), ("issue.deleted", on_issue_deleted),
                     ("member.removed", on_member_removed)):
        ctx.bus.on(name, fn)
    _register_tools(ctx)
    ctx.jobs.add_deadline("team-inbox-snooze", lambda: _expire_snoozes(ctx))
    current_user = user_dependency(ctx)

    @router.get("/v1/spaces/{space_id}/inbox")
    def list_inbox(space_id: str, request: Request, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(inbox_page(session, user["id"], space_id, dict(request.query_params), active=True))

    @router.get("/v1/spaces/{space_id}/inbox/facets")
    def list_inbox_facets(space_id: str, request: Request, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(inbox_facets(session, user["id"], space_id, dict(request.query_params), active=True))

    @router.get("/v1/spaces/{space_id}/inbox/snoozed")
    def list_snoozed(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(_snooze_view(session, user["id"], space_id))

    @router.get("/v1/spaces/{space_id}/inbox/archived/page")
    def list_archived_page(space_id: str, request: Request, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(inbox_page(session, user["id"], space_id, dict(request.query_params), active=False))

    @router.get("/v1/spaces/{space_id}/inbox/archived/facets")
    def list_archived_facets(space_id: str, request: Request, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(inbox_facets(session, user["id"], space_id, dict(request.query_params), active=False))

    @router.get("/v1/inbox/unread-summary")
    def summary(user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(unread_summary(session, user["id"]))

    @router.get("/v1/spaces/{space_id}/inbox/unread-count")
    def unread_count(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok({"count": unread_summary(session, user["id"]).get(space_id, 0)})

    @router.post("/v1/inbox/{item_id}/unsubscribe-archive")
    def unsubscribe_archive(item_id: str, body: dict[str, Any], user: dict = Depends(current_user)):
        scope = body.get("scope")
        if scope not in ("issue", "subtree"):
            raise TeamError("scope must be issue or subtree", "team_inbox_unsubscribe_scope_invalid")
        with ctx.session() as session:
            row = _load_item(session, item_id, user["id"])
            issue = session.get(tm.TeamIssue, row.issue_id) if row.issue_id else None
            if (issue is None or issue.space_id != row.space_id or row.type in GOAL_CONTRACT_TYPES
                    or _assignee_owner(session, issue) == user["id"]):
                raise TeamForbidden("cannot unsubscribe and archive your own work", "team_inbox_unsubscribe_forbidden")
            key = (issue.id, user["id"])
            before = session.get(tm.TeamSubscriber, key, with_for_update=True)
            previous = before.unsubscribed_at if before is not None else None
            if row.archived:
                return ok({"unsubscribed_at": None})
            unsubscribe(session, issue, user["id"], subtree=scope == "subtree", actor_type=ACTOR_MEMBER,
                        actor_id=user["id"])
            after = session.get(tm.TeamSubscriber, key)
            stamp = after.unsubscribed_at if scope == "issue" and after is not None and previous is None else None
            _archive_issue_notifications(session, issue.id, issue.space_id, user["id"])
            publish(session, "inbox:archived", {"item_id": row.id, "issue_id": issue.id},
                    space_id=issue.space_id, user_id=user["id"], actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"unsubscribed_at": stamp})

    @router.post("/v1/inbox/{item_id}/unsubscribe-archive/undo")
    def undo_unsubscribe_archive(item_id: str, body: dict[str, Any], user: dict = Depends(current_user)):
        if "unsubscribed_at" not in body:
            raise TeamError("unsubscribed_at is required", "team_inbox_unsubscribe_stamp_required")
        stamp = body["unsubscribed_at"]
        if stamp is not None and (not isinstance(stamp, str) or len(stamp) > 40):
            raise TeamError("invalid unsubscribed_at", "team_inbox_unsubscribe_stamp_invalid")
        with ctx.session() as session:
            row = _load_item(session, item_id, user["id"])
            issue = session.get(tm.TeamIssue, row.issue_id) if row.issue_id else None
            if issue is None or issue.space_id != row.space_id:
                raise TeamNotFound("issue not found", "team_issue_not_found")
            if stamp is not None:
                sub = session.get(tm.TeamSubscriber, (issue.id, user["id"]), with_for_update=True)
                if sub is None or sub.opt_out_scope != "issue" or sub.unsubscribed_at != stamp:
                    raise TeamConflict("subscription has changed", "team_inbox_subscription_changed")
                if sub.reason == "project":
                    session.delete(sub)
                    session.flush()
                    restored = any(r.user_id == user["id"] for r in _project_subscribers(session, issue))
                else:
                    sub.unsubscribed_at, sub.opt_out_scope = None, None
                    restored = True
                if restored:
                    _publish_subscriber(session, "subscriber:added", issue, user["id"], reason=sub.reason,
                                        actor_type=ACTOR_MEMBER, actor_id=user["id"])
            for sibling in _group_rows(session, row):
                sibling.archived = False
            publish(session, "inbox:batch", {"action": "unarchive", "item_id": row.id, "issue_id": issue.id},
                    space_id=issue.space_id, user_id=user["id"], actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(item_view(session, row))

    @router.post("/v1/inbox/{item_id}/{action}")
    def item_action(item_id: str, action: str, user: dict = Depends(current_user)):
        if action not in INBOX_ITEM_ACTIONS:
            raise TeamNotFound("not found", "team_not_found")
        with ctx.session() as session:
            row = _load_item(session, item_id, user["id"])
            _apply_item_action(session, row, action)
            return ok(item_view(session, row))

    @router.post("/v1/issues/{issue_id}/inbox/read")
    def read_issue_inbox(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue = _issue_for(session, issue_id, user["id"])
            return ok({"count": mark_issue_read(session, issue, user["id"])})

    @router.post("/v1/spaces/{space_id}/inbox/{action}")
    def bulk_action(space_id: str, action: str, user: dict = Depends(current_user)):
        if action not in ("mark-all-read", "archive-all", "archive-all-read", "archive-completed"):
            raise TeamNotFound("not found", "team_not_found")
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok({"count": _bulk(session, space_id, user["id"], action)})

    def _issue_for(session: Session, issue_id: str, user_id: str) -> tm.TeamIssue:
        issue = session.get(tm.TeamIssue, issue_id)
        if issue is None:
            raise TeamNotFound("issue not found", "team_issue_not_found")
        require_member(session, issue.space_id, user_id)
        access.require_issue(session, issue, access.member(user_id))
        return issue

    @router.get("/v1/issues/{issue_id}/inbox/snooze")
    def get_snooze(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue = _issue_for(session, issue_id, user["id"])
            row = session.get(tm.TeamInboxSnooze, (issue.id, user["id"]))
            return ok({"eligible": _can_snooze_issue(session, issue, user["id"]),
                       "until": row.until if row is not None else None})

    @router.put("/v1/issues/{issue_id}/inbox/snooze")
    def snooze_issue(issue_id: str, body: dict[str, Any] = Body(...), user: dict = Depends(current_user)):
        until = _validate_snooze(body)
        with ctx.session() as session:
            issue = _issue_for(session, issue_id, user["id"])
            return ok(_set_snooze(session, issue, user["id"], until))

    @router.get("/v1/issues/{issue_id}/subscribers")
    def list_subscribers(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue = _issue_for(session, issue_id, user["id"])
            return ok(_effective_subscriber_views(session, issue))

    @router.post("/v1/issues/{issue_id}/subscribe")
    def subscribe_route(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue = _issue_for(session, issue_id, user["id"])
            subscribe_explicitly(session, issue, str(body.get("user_id") or user["id"]), actor_type=ACTOR_MEMBER,
                                 actor_id=user["id"])
            return ok({"subscribed": True})

    def _unsubscribe_route(issue_id: str, body: dict[str, Any], user: dict, subtree: bool) -> Any:
        with ctx.session() as session:
            issue = _issue_for(session, issue_id, user["id"])
            removed = unsubscribe(session, issue, str(body.get("user_id") or user["id"]), subtree=subtree,
                                  actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"subscribed": False, "issue_ids": removed})

    @router.post("/v1/issues/{issue_id}/unsubscribe")
    def unsubscribe_route(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        return _unsubscribe_route(issue_id, body, user, False)

    @router.post("/v1/issues/{issue_id}/unsubscribe/subtree")
    def unsubscribe_subtree_route(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                                  user: dict = Depends(current_user)):
        return _unsubscribe_route(issue_id, body, user, True)

    def _project_for(session: Session, project_id: str, user_id: str) -> tm.TeamProject:
        project = session.get(tm.TeamProject, project_id)
        if project is None:
            raise TeamNotFound("project not found", "team_project_not_found")
        require_member(session, project.space_id, user_id)
        access.require_project(session, project, access.member(user_id))
        return project

    @router.get("/v1/projects/{project_id}/subscription")
    def get_project_subscription(project_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            project = _project_for(session, project_id, user["id"])
            return ok({"subscribed": _project_subscribed(session, project, user["id"])})

    @router.put("/v1/projects/{project_id}/subscription")
    def put_project_subscription(project_id: str, body: dict[str, Any] = Body(...), user: dict = Depends(current_user)):
        if type(body.get("subscribed")) is not bool:
            raise TeamError("subscribed must be a boolean", "team_project_subscription_invalid")
        with ctx.session() as session:
            project = _project_for(session, project_id, user["id"])
            return ok({"subscribed": _set_project_subscription(session, project, user["id"], body["subscribed"])})

    @router.get("/v1/spaces/{space_id}/notification-preferences")
    def get_prefs(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok({"space_id": space_id, "preferences": _prefs(session, space_id, user["id"])})

    @router.put("/v1/spaces/{space_id}/notification-preferences")
    def put_prefs(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                  user: dict = Depends(current_user)):
        prefs = _validate_prefs(body.get("preferences"))
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            _save_prefs(session, space_id, user["id"], prefs)
            return ok({"space_id": space_id, "preferences": prefs})
