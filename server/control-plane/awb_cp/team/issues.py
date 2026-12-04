"""第 4 项（控制面）：任务、标签、自定义属性、状态库只读。行为照 Multica issues / labels / properties。

路由只做鉴权和参数解析，业务都在下面的服务函数里；数字员工经 MCP 工具（第 7 项）写入时调同一套函数，
由工具层先确认对象属于令牌绑定的团队空间。服务对象挂在 ``ctx.services["issues"]``。

任务：

- ``GET    /team/v1/spaces/{id}/issues``         列表（筛选、排序、分页，见 :func:`query_issues`）→ ``{issues, total}``
- ``GET    /team/v1/spaces/{id}/my-issues?scope=all|assigned|created|involved`` 同上，限定「我的」
- ``GET    /team/v1/spaces/{id}/issues/facets``  筛选菜单每项的任务数（筛选参数同列表，可带 ``scope``），见 :func:`facet_counts`
- ``POST   /team/v1/spaces/{id}/issues``         新建 → issue 视图 + ``trigger_outcomes``
- ``POST   /team/v1/spaces/{id}/issues/quick-create`` 用数字员工创建 ``{prompt, employee_id | squad_id, priority?,
  due_date?, project_id?, parent_issue_id?, attachment_ids?, inline_attachment_ids?}`` → 202 ``{run_id}``（见 :func:`quick_create`）
- ``POST   /team/v1/spaces/{id}/issues/batch``   批量改 ``{issue_ids, fields, suppress_run}`` → ``{updated}``
- ``POST   /team/v1/spaces/{id}/issues/batch-delete`` ``{issue_ids}`` → ``{deleted}``（整批先验，有一条不许删就整批 403）
- ``GET    /team/v1/issues/{id}``                详情（多 ``attachments``、``reactions``，从评论创建的子任务多 ``source_context``）
- ``PATCH  /team/v1/issues/{id}``                改（只改给出的字段，``null`` 清空）→ issue 视图 + ``trigger_outcomes``；
  ``duplicate_of_issue_id`` 标为重复（状态同时改 cancelled，见 :func:`_prepare_duplicate_mark`）
- ``DELETE /team/v1/issues/{id}``                删（见 :func:`can_delete_issue`）
- ``GET    /team/v1/issues/{id}/children``       子任务 ``{issues, groups:[{stage, issue_ids, total, closed}]}``
- ``POST   /team/v1/issues/{id}/labels`` ``{label_id}`` / ``DELETE /team/v1/issues/{id}/labels/{label_id}``
- ``GET    /team/v1/issues/{id}/metadata``；``PUT|DELETE /team/v1/issues/{id}/metadata/{key}`` ``{value}``
  单键改扁平键值（照 Multica issue_metadata.go，见 :func:`set_metadata`）→ ``{metadata, issue_revision}``

标签（任何成员，照 Multica）、自定义属性（真人 owner/admin，只归档不删除）、状态库（只读；增改归第 15 项）：

- ``GET|POST /team/v1/spaces/{id}/labels``（``resource_type=issue|skill``，默认 issue）、``PATCH|DELETE /team/v1/labels/{id}``
- ``DELETE /team/v1/attachments/{id}``          摘掉任务 / 评论附件（上传者或 owner/admin），发 ``attachment.detached``
- ``GET|POST /team/v1/spaces/{id}/properties``、``PATCH /team/v1/properties/{id}``
- ``GET /team/v1/spaces/{id}/statuses``
"""

from __future__ import annotations

import json
import logging
import math
import re
import sys
from collections import defaultdict
from datetime import date, datetime, time, timedelta
from time import perf_counter
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, Body, Depends, Request
from sqlalchemy import case, delete, event, func, literal, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from awb_common import json_codec
from awb_common.json_response import JSONResponse
from awb_cp import models as cm
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.issue_attachment_refs import validate_description_attachments
from awb_cp.team.core import (
    unblock_issue_ids,
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ACTOR_SYSTEM,
    ROLE_ADMIN,
    LONG_TEXT_MAX,
    ROLE_OWNER,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    deadline_delay,
    wake_job,
    can_invoke_employee,
    check_len,
    check_revision,
    display_name,
    insert_if_absent,
    iso,
    member_role,
    new_id,
    now_dt,
    ok,
    parse_iso,
    parse_position,
    publish,
    record_activity,
    require_admin,
    require_member,
    user_dependency,
)
from awb_cp.team.statuses import (
    BUILTIN_CATEGORY,
    CATEGORY_CLOSED,
    CATEGORY_DONE,
    PRIORITIES,
    PRIORITY_INT,
    effective_status,
    is_terminal,
)
from awb_cp.team.squads import leader_squad_for_issue
from awb_cp.team.issue_unread import unread_issue_ids

#: 写任务时能给的字段（``origin_*`` 只给内部调用方：自动化、快速创建）
ISSUE_FIELDS = (
    "title", "description", "status", "priority", "assignee_type", "assignee_id", "parent_id", "stage",
    "project_id", "start_date", "due_date", "position", "label_ids", "properties", "attachment_ids", "inline_attachment_ids", "goal_id",
    "unblock", "archived", "pr_auto_complete_disabled",
)
INTERNAL_FIELDS = ("origin_type", "origin_id")
#: issue.updated 的 prev 快照里的列（外加 labels）
TRACKED = (
    "title", "description", "status", "priority", "assignee_type", "assignee_id", "parent_id", "stage",
    "project_id", "start_date", "due_date", "position", "properties_json", "metadata_json", "duplicate_of_issue_id",
    "pr_auto_complete_disabled",
    "goal_id", "unblock_json", "archived_at",
)
PROPERTY_TYPES = ("text", "number", "select", "multi_select", "date", "checkbox", "url", "actor", "multi_actor",
                  "multi_text", "multi_url")
MAX_ACTIVE_PROPERTIES = 20
MAX_LIST_VALUES = 20
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
SORTS = ("position", "priority", "created_at", "updated_at", "due_date", "start_date", "title", "status")
#: 属性筛选的运算符（照 Multica PropertyFilterOp）：contains 比文本 / 链接，gt…lte 比数字，before / after 比日期
PROPERTY_OPS = ("contains", "gt", "gte", "lt", "lte", "before", "after")
#: 自定义属性筛选里表示「没填」的值（照 Multica NO_PROPERTY_VALUE）
NO_PROPERTY_VALUE = "__none__"
MAX_BATCH = 500
#: 任务 metadata 的约束（Multica issue_metadata.go）
METADATA_KEY_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$")
MAX_METADATA_KEYS = 50
MAX_METADATA_BYTES = 8192
#: 第 30 项：标 blocked 时「要他做的事」的长度上限
UNBLOCK_ASK_MAX = 2000
UNBLOCK_REQUIRED = (
    "setting the status to blocked must say who unblocks it and what they must do: pass unblock_owner_type "
    "(member or employee) + unblock_owner_id (their id or name, a member or digital employee of this team space) + "
    "unblock_ask (exactly what they must do or provide), or waiting_issue_ids (the issues this one is waiting on). "
    "A reason in a comment alone is not enough"
)


# ---------------------------------------------------------------------------
# 视图
# ---------------------------------------------------------------------------


LABEL_RESOURCE_TYPES = ("issue", "skill")


log = logging.getLogger(__name__)
ISSUE_LIST_SLOW_SEC = 1.0


def label_view(row: tm.TeamLabel) -> dict[str, Any]:
    return {"id": row.id, "space_id": row.space_id, "resource_type": row.resource_type or "issue",
            "name": row.name, "color": row.color,
            "description": row.description, "created_at": row.created_at, "updated_at": row.updated_at}


def status_view(row: tm.TeamStatus) -> dict[str, Any]:
    return {"id": row.id, "space_id": row.space_id, "key": row.key, "name": row.name, "description": row.description,
            "category": row.category, "color": row.color, "icon": row.icon, "is_system": bool(row.is_system),
            "position": row.position, "archived_at": row.archived_at,
            "created_at": row.created_at, "updated_at": row.updated_at}


def property_view(row: tm.TeamProperty) -> dict[str, Any]:
    return {"id": row.id, "space_id": row.space_id, "name": row.name, "type": row.type,
            "description": row.description, "config": row.config_json or {}, "position": row.position,
            "archived_at": row.archived_at, "created_at": row.created_at}


def attachment_view(row: tm.TeamAttachment) -> dict[str, Any]:
    """下载走 ``GET /team/v1/blobs/{blob_id}``。"""
    return {"id": row.id, "blob_id": row.blob_id, "issue_id": row.issue_id, "comment_id": row.comment_id,
            "filename": row.filename, "content_type": row.content_type, "size_bytes": int(row.size_bytes),
            "image_width": row.image_width, "image_height": row.image_height,
            "uploader_type": row.uploader_type, "uploader_id": row.uploader_id, "embedded": bool(row.embedded),
            "created_at": row.created_at}


def reaction_view(row: tm.TeamReaction) -> dict[str, Any]:
    return {"id": row.id, "target_type": row.target_type, "target_id": row.target_id,
            "actor_type": row.actor_type, "actor_id": row.actor_id, "emoji": row.emoji,
            "created_at": row.created_at}


def status_map(session: Session, space_id: str) -> dict[str, tm.TeamStatus]:
    """团队空间的状态库（含已归档）。"""
    rows = session.scalars(select(tm.TeamStatus).where(tm.TeamStatus.space_id == space_id))
    return {row.key: row for row in rows}


def identifier(session: Session, issue: tm.TeamIssue) -> str:
    space = session.get(tm.TeamSpace, issue.space_id)
    return f"{space.issue_prefix if space else ''}-{issue.number}"


def issue_views(session: Session, issues: list[tm.TeamIssue], principals: access.Principals = None) -> list[dict[str, Any]]:
    if not issues:
        return []
    labels: dict[str, list[dict[str, Any]]] = defaultdict(list)
    rows = session.execute(
        select(tm.TeamIssueLabel.issue_id, tm.TeamLabel)
        .join(tm.TeamLabel, tm.TeamLabel.id == tm.TeamIssueLabel.label_id)
        .where(tm.TeamIssueLabel.issue_id.in_([i.id for i in issues]))
        .order_by(tm.TeamLabel.name)
    )
    for issue_id, label in rows:
        labels[issue_id].append(label_view(label))
    originals = {o.id: o for o in session.scalars(select(tm.TeamIssue).where(
        tm.TeamIssue.id.in_({live_duplicate_of(i) for i in issues} - {None})))}
    goals = _goal_refs(session, issues)
    mr_summaries: dict[str, dict[str, Any]] = {}
    links, pr = tm.TeamIssuePullRequest, tm.TeamPullRequest
    prs = (select(links.issue_id, pr.id, pr.number, pr.state, pr.title, pr.html_url, pr.repo,
                  func.row_number().over(partition_by=links.issue_id, order_by=(pr.created_at.desc(), pr.id)).label("rank"),
                  func.count().over(partition_by=links.issue_id).label("total"),
                  func.min(pr.repo).over(partition_by=links.issue_id).label("first_repo"),
                  func.max(pr.repo).over(partition_by=links.issue_id).label("last_repo"))
           .join(pr, pr.id == links.pull_request_id)
           .where(links.issue_id.in_([i.id for i in issues]), links.excluded.is_(False),
                  func.lower(pr.html_url).like("http://%") | func.lower(pr.html_url).like("https://%")).subquery())
    for mr in session.execute(
        select(prs).where(prs.c.rank <= 3).order_by(prs.c.issue_id, prs.c.rank)
    ):
        summary = mr_summaries.setdefault(mr.issue_id, {
            "merge_requests": [], "merge_request_count": mr.total, "merge_requests_span_repos": mr.first_repo != mr.last_repo,
        })
        summary["merge_requests"].append({
            "id": mr.id, "number": mr.number, "state": mr.state, "title": mr.title, "html_url": mr.html_url, "repo": mr.repo,
        })
    spaces: dict[str, tuple[str, dict[str, tm.TeamStatus]]] = {}
    out = []
    for issue in issues:
        if issue.space_id not in spaces:
            space = session.get(tm.TeamSpace, issue.space_id)
            spaces[issue.space_id] = (space.issue_prefix if space else "", status_map(session, issue.space_id))
        prefix, statuses = spaces[issue.space_id]
        st = statuses.get(issue.status)
        original = originals.get(live_duplicate_of(issue) or "")
        out.append({
            "id": issue.id,
            "space_id": issue.space_id,
            "number": issue.number,
            "identifier": f"{prefix}-{issue.number}",
            "title": issue.title,
            "description": issue.description,
            "status": issue.status,
            "status_category": st.category if st else BUILTIN_CATEGORY.get(issue.status),
            "status_name": st.name if st else issue.status,
            "priority": issue.priority,
            "assignee_type": issue.assignee_type,
            "assignee_id": issue.assignee_id,
            "creator_type": issue.creator_type,
            "creator_id": issue.creator_id,
            "parent_id": issue.parent_id,
            "stage": issue.stage,
            "project_id": issue.project_id,
            "position": issue.position,
            "start_date": issue.start_date,
            "due_date": issue.due_date,
            "properties": issue.properties_json or {},
            "metadata": issue.metadata_json or {},
            "labels": labels.get(issue.id, []),
            **mr_summaries.get(issue.id, {"merge_requests": [], "merge_request_count": 0, "merge_requests_span_repos": False}),
            "requester_id": issue.requester_user_id,
            "origin_type": issue.origin_type,
            "origin_id": issue.origin_id,
            "revision": int(issue.revision),
            "pr_auto_complete_disabled": bool(issue.pr_auto_complete_disabled),
            "archived_at": issue.archived_at,
            "goal_id": issue.goal_id,
            "goal": goals.get(issue.goal_id or ""),
            "duplicate_of_issue_id": original.id if original else None,
            "duplicate_of": {"id": original.id, "identifier": f"{prefix}-{original.number}", "title": original.title,
                             "status": original.status} if original else None,
            "unblock": unblock_view(session, issue.unblock_json),
            "first_executed_at": issue.first_executed_at,
            "last_activity_at": issue.last_activity_at,
            "created_at": issue.created_at,
            "updated_at": issue.updated_at,
        })
    if principals is not None:
        refs = {value for view in out for value in (
            view["parent_id"], view["duplicate_of_issue_id"], *unblock_issue_ids(view["unblock"])
        ) if value}
        if refs:
            I = tm.TeamIssue
            P = tm.TeamProject
            visible = set(session.scalars(select(I.id).outerjoin(P, P.id == I.project_id)
                          .where(I.id.in_(refs), or_(I.project_id.is_(None), access.predicate(principals)))))
            out = [access.redact_issue_links(view, visible.__contains__) for view in out]
    return out


def _goal_refs(session: Session, issues: list[tm.TeamIssue]) -> dict[str, dict[str, Any]]:
    """第 32 项：任务视图里的 ``goal: {id, title, status}``。"""
    ids = {i.goal_id for i in issues if i.goal_id}
    if not ids:
        return {}
    return {gid: {"id": gid, "title": title, "status": status} for gid, title, status in session.execute(
        select(tm.TeamGoal.id, tm.TeamGoal.title, tm.TeamGoal.status).where(tm.TeamGoal.id.in_(ids)))}


def unblock_view(session: Session, value: Any) -> dict[str, Any] | None:
    """blocked 时等谁、等什么，名字 / 编号现查：``{owner_type, owner_id, owner_name, ask}`` 或
    ``{issue_id, identifier, title, status}``。"""
    if not value:
        return None
    if ids := unblock_issue_ids(value):
        issues = []
        for issue_id in ids:
            if other := session.get(tm.TeamIssue, issue_id):
                issues.append({"issue_id": other.id, "identifier": identifier(session, other),
                               "title": other.title, "status": other.status})
        return {"issues": issues} if issues else None
    owner_type, owner_id = value.get("owner_type"), value.get("owner_id")
    if owner_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, owner_id)
        name = emp.name if emp else ""
    else:
        name = display_name(session, owner_id)
    return {"owner_type": owner_type, "owner_id": owner_id, "owner_name": name, "ask": value.get("ask") or ""}


def live_duplicate_of(issue: tm.TeamIssue) -> str | None:
    """重复标记只在任务是 cancelled 时算数（照 Multica duplicateOfPointer）。"""
    return issue.duplicate_of_issue_id if issue.status == "cancelled" else None


def issue_view(session: Session, issue: tm.TeamIssue, principals: access.Principals = None) -> dict[str, Any]:
    return issue_views(session, [issue], principals)[0]


def issue_detail(session: Session, issue: tm.TeamIssue, principals: access.Principals = None) -> dict[str, Any]:
    view = issue_view(session, issue, principals)
    view["attachments"] = [attachment_view(a) for a in session.scalars(
        select(tm.TeamAttachment).where(tm.TeamAttachment.issue_id == issue.id, tm.TeamAttachment.comment_id.is_(None))
        .order_by(tm.TeamAttachment.created_at))]
    view["reactions"] = [reaction_view(r) for r in session.scalars(
        select(tm.TeamReaction).where(tm.TeamReaction.target_type == "issue", tm.TeamReaction.target_id == issue.id)
        .order_by(tm.TeamReaction.created_at))]
    return view


# ---------------------------------------------------------------------------
# 读取与校验
# ---------------------------------------------------------------------------


def get_issue(session: Session, issue_id: str, space_id: str | None = None) -> tm.TeamIssue:
    """取任务；给了 ``space_id`` 时不属于该团队空间也当不存在（工具层用）。"""
    issue = session.get(tm.TeamIssue, issue_id) if issue_id else None
    if issue is None or (space_id is not None and issue.space_id != space_id):
        raise TeamNotFound("issue not found", "team_issue_not_found")
    return issue


def load_issue_for_user(session: Session, issue_id: str, user_id: str) -> tuple[tm.TeamIssue, str]:
    """取任务并校验成员资格；外人与不存在同样 404。返回 (任务, 角色)。"""
    issue = get_issue(session, issue_id)
    role = require_member(session, issue.space_id, user_id)
    access.require_issue(session, issue, access.member(user_id))
    return issue, role


def _bad(message: str, code: str = "team_issue_invalid") -> TeamError:
    return TeamError(message, code)


def _date(value: Any, field: str) -> str | None:
    if value in (None, ""):
        return None
    text = str(value)
    try:
        if date.fromisoformat(text).isoformat() != text:  # 拒 ISO 周日期、YYYYMMDD 这类 fromisoformat 放行的写法
            raise ValueError(text)
        parsed = date.fromisoformat(text)
    except ValueError as error:
        raise _bad(f"invalid {field} format, expected YYYY-MM-DD") from error
    # 甘特图按天铺刻度：0001 / 9999 这种极端日期会把前端刻度撑爆，写入时就收紧。
    if not 1900 <= parsed.year <= 2200:
        raise _bad(f"{field} must be between 1900-01-01 and 2200-12-31")
    return text


def _local_midnight(day: str, params: Any, plus_days: int) -> str:
    """``tz`` 时区里 ``day`` 往后 ``plus_days`` 天的零点，换成库里存的 UTC 写法（``iso``）。带了日期筛选就必须带 ``tz``。"""
    from awb_cp.team.cron import CronError, zone

    name = str(params.get("tz") or "").strip()
    if not name:
        raise _bad("tz (IANA timezone of the dates) is required with a date filter")
    try:
        tz = zone(name)
    except CronError as error:
        raise _bad(f"invalid tz {name!r}") from error
    local = datetime.combine(date.fromisoformat(day) + timedelta(days=plus_days), time.min, tzinfo=tz)
    return iso(local)


def _color(value: Any) -> str:
    color = str(value or "").strip()
    if not COLOR_RE.match(color):
        raise _bad("color must look like #rrggbb", "team_color_invalid")
    return color.lower()


def _run_originator(session: Session, run_id: str | None) -> str | None:
    run = session.get(tm.TeamRun, run_id) if run_id else None
    return run.originator_user_id if run else None


def validate_assignee(
    session: Session, space_id: str, assignee_type: str | None, assignee_id: str | None, *,
    actor_type: str, actor_id: str, run_id: str | None = None,
) -> None:
    """照 Multica validateAssigneePair；分配给数字员工要过 Access（数字员工发起时按运行的最上游的人）。"""
    if assignee_type is None and assignee_id is None:
        return
    if not assignee_type or not assignee_id:
        raise _bad("assignee_type and assignee_id must be provided together")
    if assignee_type == ACTOR_MEMBER:
        if member_role(session, space_id, assignee_id) is None:
            raise _bad("assignee_id does not refer to a member of this team space")
    elif assignee_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, assignee_id)
        if emp is None or emp.space_id != space_id:
            raise _bad("assignee_id does not refer to a digital employee of this team space")
        if emp.archived_at:
            raise _bad("cannot assign to an archived digital employee")
        if not can_invoke_employee(session, emp, actor_type=actor_type, actor_id=actor_id,
                                   originator_user_id=_run_originator(session, run_id)):
            raise TeamForbidden("you do not have permission to assign work to this digital employee",
                                "team_invoke_forbidden")
    elif assignee_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, assignee_id)
        if squad is None or squad.space_id != space_id:
            raise _bad("assignee_id does not refer to a squad in this team space")
        if squad.archived_at:
            raise _bad("cannot assign to an archived squad")
        leader = session.get(tm.TeamEmployee, squad.leader_id)
        if leader is None or leader.archived_at:
            raise _bad("squad leader is archived; cannot assign to this squad")
        if not can_invoke_employee(session, leader, actor_type=actor_type, actor_id=actor_id,
                                   originator_user_id=_run_originator(session, run_id)):
            raise TeamForbidden("you do not have permission to assign work to this squad", "team_invoke_forbidden")
    else:
        raise _bad("assignee_type must be 'member', 'employee', or 'squad'")


def _validate_parent(session: Session, issue: tm.TeamIssue, parent_id: str,
                     principals: access.Principals = None) -> None:
    if parent_id == issue.id:
        raise _bad("an issue cannot be its own parent")
    cursor = session.get(tm.TeamIssue, parent_id)
    if cursor is None or cursor.space_id != issue.space_id or not access.allows(session, issue.space_id, cursor.project_id, principals):
        raise _bad("parent issue not found in this team space")
    seen = {parent_id}
    while cursor.parent_id:
        if cursor.parent_id == issue.id:
            raise _bad("circular parent relationship detected", "team_issue_parent_cycle")
        if cursor.parent_id in seen:
            break
        seen.add(cursor.parent_id)
        cursor = session.get(tm.TeamIssue, cursor.parent_id)
        if cursor is None:
            break


def validate_property_value(session: Session, prop: tm.TeamProperty, value: Any) -> Any:
    """照 Multica issueproperty.ValidateValue：按类型校验并规范化。``None`` 由调用方当作清除。"""
    options = [o.get("id") for o in (prop.config_json or {}).get("options", [])]
    t = prop.type

    def text(v: Any, limit: int) -> str:
        if not isinstance(v, str) or not v.strip():
            raise _bad(f"property {prop.name}: value must be a non-empty string", "team_property_value_invalid")
        if len(v) > limit:
            raise _bad(f"property {prop.name}: value must be {limit} characters or fewer", "team_property_value_invalid")
        return v

    def fail(message: str) -> TeamError:
        return _bad(f"property {prop.name}: {message}", "team_property_value_invalid")

    def member_ref(v: Any) -> str:
        kind, _, ident = str(v).partition(":") if isinstance(v, str) else ("", "", "")
        if kind != ACTOR_MEMBER or not ident:
            raise fail('value must look like "member:<user id>"')
        if member_role(session, prop.space_id, ident) is None:
            raise fail(f"{ident} is not a member of this team space")
        return f"{kind}:{ident}"

    def unique_list(v: Any, item) -> list[Any]:
        if not isinstance(v, list) or not v:
            raise fail("value must be a non-empty array")
        if len(v) > MAX_LIST_VALUES:
            raise fail(f"value cannot list more than {MAX_LIST_VALUES} entries")
        return list(dict.fromkeys(item(x) for x in v))

    def url_item(v: Any) -> str:
        url = text(v, 2048).strip()
        parsed = urlparse(url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise fail("value must be an http(s) URL")
        return url

    if t == "text":
        return text(value, 2000)
    if t == "multi_text":
        return unique_list(value, lambda v: text(v, 2000))
    if t == "url":
        return url_item(value)
    if t == "multi_url":
        return unique_list(value, url_item)
    if t == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise fail("value must be a number")
        return value
    if t == "checkbox":
        if not isinstance(value, bool):
            raise fail("value must be true or false")
        return value
    if t == "date":
        if not isinstance(value, str):
            raise fail("value must be a date string in YYYY-MM-DD format")
        try:
            if date.fromisoformat(value).isoformat() != value:
                raise ValueError(value)
        except ValueError as error:
            raise fail("value must be a date string in YYYY-MM-DD format") from error
        return value
    if t == "select":
        if value not in options:
            raise fail(f"value must be one of the option ids: {', '.join(options)}")
        return value
    if t == "multi_select":
        def opt(v: Any) -> str:
            if v not in options:
                raise fail(f"unknown option id {v!r}; valid option ids: {', '.join(options)}")
            return v
        ids = unique_list(value, opt)
        return sorted(ids, key=options.index)
    if t == "actor":
        return member_ref(value)
    if t == "multi_actor":
        return unique_list(value, member_ref)
    raise fail(f"unsupported property type {t!r}")


def _merge_properties(session: Session, issue: tm.TeamIssue, patch: Any) -> dict[str, Any]:
    if not isinstance(patch, dict):
        raise _bad("properties must be an object {property_id: value}")
    current = dict(issue.properties_json or {})
    for prop_id, value in patch.items():
        if value is None:
            current.pop(prop_id, None)
            continue
        prop = session.get(tm.TeamProperty, prop_id)
        if prop is None or prop.space_id != issue.space_id:
            raise _bad(f"property {prop_id} not found in this team space", "team_property_not_found")
        if prop.archived_at:
            raise _bad(f"property {prop.name} is archived", "team_property_archived")
        current[prop_id] = validate_property_value(session, prop, value)
    return current


def _top_position(session: Session, space_id: str, status: str) -> float:
    low = session.scalar(select(func.min(tm.TeamIssue.position)).where(
        tm.TeamIssue.space_id == space_id, tm.TeamIssue.status == status))
    return float(low or 0) - 1


def _snapshot(session: Session, issue: tm.TeamIssue) -> dict[str, Any]:
    snap = {name: getattr(issue, name) for name in TRACKED}
    snap["properties_json"] = dict(snap["properties_json"] or {})
    snap["metadata_json"] = dict(snap["metadata_json"] or {})
    snap["labels"] = sorted(session.scalars(
        select(tm.TeamIssueLabel.label_id).where(tm.TeamIssueLabel.issue_id == issue.id)))
    return snap


def _status_key(session: Session, space_id: str, value: Any) -> str:
    key = str(value or "")
    st = status_map(session, space_id).get(key)
    # 内置状态不能归档，状态库没种也认
    if (st.archived_at if st else key not in BUILTIN_CATEGORY):
        raise _bad(f"unknown status {value!r}", "team_status_invalid")
    return key


def _priority(value: Any) -> str:
    if value not in PRIORITIES:
        raise _bad(f"priority must be one of {', '.join(PRIORITIES)}")
    return value


def _apply_fields(
    session: Session, issue: tm.TeamIssue, f: dict[str, Any], *, actor_type: str, actor_id: str,
    run_id: str | None, preview: bool = False,
) -> set[str]:
    """校验并写入标量字段（不含标签、附件），返回改了哪些列。"""
    unknown = set(f) - set(ISSUE_FIELDS) - set(INTERNAL_FIELDS)
    if unknown:
        raise _bad(f"unknown fields: {', '.join(sorted(unknown))}")
    new: dict[str, Any] = {}
    principals = access.for_actor(session, actor_type, actor_id, run_id)
    if "title" in f:
        title = str(f["title"] or "").replace("\x00", "").strip()
        if not title:
            raise _bad("title is required")
        new["title"] = check_len(title, "title", 512, "team_issue_invalid")
    if "description" in f:
        new["description"] = check_len(str(f["description"] or "").replace("\x00", ""), "description", LONG_TEXT_MAX,
                                       "team_issue_invalid")
    if "status" in f:
        new["status"] = _status_key(session, issue.space_id, f["status"])
        # 完成类（含自定义的 done 分类状态）只能由人确认：数字员工交付后停在待验收
        if actor_type == ACTOR_EMPLOYEE and effective_status(session, issue.space_id, new["status"]) == "done":
            raise TeamForbidden("digital employees cannot set a done-category status: deliver to in_review and "
                                "let a person confirm it", "team_issue_done_requires_human")
    if "pr_auto_complete_disabled" in f:
        if not isinstance(f["pr_auto_complete_disabled"], bool):
            raise _bad("pr_auto_complete_disabled must be a boolean")
        new["pr_auto_complete_disabled"] = f["pr_auto_complete_disabled"]
    if "priority" in f:
        new["priority"] = _priority(f["priority"])
    if "assignee_type" in f or "assignee_id" in f:
        a_type = f.get("assignee_type", issue.assignee_type) or None
        a_id = f.get("assignee_id", issue.assignee_id) or None
        if (a_type, a_id) != (issue.assignee_type, issue.assignee_id):
            # 目标下要人做的事走阻塞请求、收口到目标页（ADR-0047），数字员工不把任务分给人
            if issue.goal_id and a_type == ACTOR_MEMBER and actor_type == ACTOR_EMPLOYEE:
                raise _bad("issues under a goal are not assigned to people: to need a person, set the issue "
                           "blocked and name who must do what", "team_goal_issue_member_assignee")
            validate_assignee(session, issue.space_id, a_type, a_id, actor_type=actor_type, actor_id=actor_id,
                              run_id=run_id)
        new["assignee_type"], new["assignee_id"] = a_type, a_id
    if "parent_id" in f:
        parent_id = f["parent_id"] or None
        if parent_id and parent_id != issue.parent_id:
            _validate_parent(session, issue, parent_id, principals)
        new["parent_id"] = parent_id
    if "project_id" in f:
        project_id = f["project_id"] or None
        if isinstance(principals, access.ProjectRunMembers) and project_id != principals.project_id:
            raise TeamForbidden("this run can only write issues in its assigned project", "team_project_access_blocked")
        if project_id:
            entering = issue.project_id != project_id
            lock = entering and not preview
            project = session.get(tm.TeamProject, project_id, with_for_update=lock, populate_existing=lock)
            if project is None or project.space_id != issue.space_id or not access.project_visible(session, project, principals):
                raise _bad("project not found in this team space")
            if project.archived_at and entering:
                raise TeamError("this project is archived", "team_project_archived")
        new["project_id"] = project_id
    project_id = new.get("project_id", issue.project_id)
    assignee = new.get("assignee_type", issue.assignee_type), new.get("assignee_id", issue.assignee_id)
    if project_id and assignee[1] and (project_id != issue.project_id or assignee != (issue.assignee_type, issue.assignee_id)):
        employee_id = assignee[1] if assignee[0] == ACTOR_EMPLOYEE else None
        if assignee[0] == ACTOR_SQUAD:
            squad = session.get(tm.TeamSquad, assignee[1])
            employee_id = squad.leader_id if squad else None
        if employee_id:
            employee = session.get(tm.TeamEmployee, employee_id)
            if employee and not access.allows(session, issue.space_id, project_id, access.member(employee.owner_id)):
                raise TeamForbidden("the digital employee's owner is not a member of this project", "team_project_access_blocked")
    if "stage" in f:
        stage = f["stage"]
        if stage is not None and (isinstance(stage, bool) or not isinstance(stage, int) or stage < 1):
            raise _bad("stage must be an integer >= 1")
        new["stage"] = stage
    for field in ("start_date", "due_date"):
        if field in f:
            new[field] = _date(f[field], field)
    if "position" in f and f["position"] is not None:
        new["position"] = parse_position(f["position"], code="team_issue_invalid")
    if "properties" in f:
        new["properties_json"] = _merge_properties(session, issue, f["properties"])
    if "origin_type" in f:
        if f["origin_type"] not in (None, "autopilot", "quick_create", "channel", "chat"):
            raise _bad("unsupported origin_type")
        new["origin_type"], new["origin_id"] = f["origin_type"], f.get("origin_id")

    changes = {k for k, v in new.items() if getattr(issue, k) != v}
    for k in changes:
        setattr(issue, k, new[k])
    # 阶段只对子任务有意义：脱离父任务就清掉
    if issue.parent_id is None and issue.stage is not None:
        if new.get("stage") is not None:
            raise _bad("stage only applies to sub-issues")
        issue.stage = None
        changes.add("stage")
    if "status" in changes and "position" not in f:
        issue.position = _top_position(session, issue.space_id, issue.status)
        changes.add("position")
    # 离开 cancelled 就不再是重复（照 Multica UpdateIssue）
    if issue.status != "cancelled" and issue.duplicate_of_issue_id:
        issue.duplicate_of_issue_id = None
        changes.add("duplicate_of_issue_id")
    _apply_unblock(session, issue, f, changes, actor_type=actor_type, actor_id=actor_id, run_id=run_id)
    _apply_archived(session, issue, f, changes)
    return changes


def _apply_archived(session: Session, issue: tm.TeamIssue, f: dict[str, Any], changes: set[str]) -> None:
    """``archived``：true 归档、false 取消归档。只有已结束（done / cancelled 分类）的任务能归档；
    重新打开（改到没结束的状态）时自动取消归档。"""
    terminal = is_terminal(session, issue.space_id, issue.status)
    if "archived" in f:
        want = f["archived"]
        if not isinstance(want, bool):
            raise _bad("archived must be true or false")
        if want and not terminal:
            raise _bad("only finished issues (done or cancelled) can be archived")
        if want and issue.archived_at is None:
            issue.archived_at = iso()
            changes.add("archived_at")
        elif not want and issue.archived_at is not None:
            issue.archived_at = None
            changes.add("archived_at")
    if not terminal and issue.archived_at is not None:
        issue.archived_at = None
        changes.add("archived_at")


def _auto_archive_spaces(session: Session) -> dict[str, int]:
    return {space.id: space.settings_json["auto_archive_days"] for space in session.scalars(select(tm.TeamSpace))
            if isinstance((space.settings_json or {}).get("auto_archive_days"), int)}


def _archive_conditions(session: Session, space_id: str) -> tuple[Any, ...]:
    closed = [key for key in status_map(session, space_id) if is_terminal(session, space_id, key)]
    return (tm.TeamIssue.space_id == space_id, tm.TeamIssue.archived_at.is_(None),
            tm.TeamIssue.status.in_(closed))


def auto_archive(ctx: TeamContext, now: str | None = None) -> int:
    """按空间设置归档过了静置期的结束任务。以任务最近更新时间为准。"""
    count = 0
    current = parse_iso(now) if now else now_dt()
    with ctx.session() as session:
        spaces = _auto_archive_spaces(session)
    for space_id, days in spaces.items():
        cutoff = iso(current - timedelta(days=days))
        with ctx.session() as session:
            ids = list(session.scalars(select(tm.TeamIssue.id).where(
                *_archive_conditions(session, space_id), tm.TeamIssue.updated_at < cutoff).limit(500)))
        for issue_id in ids:
            with ctx.session() as session:
                issue = session.get(tm.TeamIssue, issue_id, with_for_update=True, populate_existing=True)
                space = session.get(tm.TeamSpace, space_id)
                configured = (space.settings_json or {}).get("auto_archive_days") if space else None
                if (issue is None or not isinstance(configured, int) or issue.archived_at or
                        issue.updated_at >= iso(current - timedelta(days=configured)) or
                        not is_terminal(session, space_id, issue.status)):
                    continue
                update_issue(session, ctx, issue_id, actor_type=ACTOR_SYSTEM, actor_id="", fields={"archived": True},
                             suppress_run=True)
                count += 1
    return count


def _run_auto_archive(ctx: TeamContext) -> float | None:
    auto_archive(ctx)
    deadlines = []
    with ctx.session() as session:
        for space_id, days in _auto_archive_spaces(session).items():
            oldest = parse_iso(session.scalar(select(func.min(tm.TeamIssue.updated_at)).where(
                *_archive_conditions(session, space_id))))
            if oldest is not None:
                deadlines.append(oldest + timedelta(days=days))
    delay = deadline_delay(min(deadlines, default=None))
    return max(0.1, delay) if delay is not None else None


def is_blocked(session: Session, space_id: str, status: str) -> bool:
    return effective_status(session, space_id, status) == "blocked"


def _unblock_value(session: Session, issue: tm.TeamIssue, value: Any, *, actor_type: str, actor_id: str,
                   run_id: str | None) -> dict[str, Any] | None:
    """校验 ``unblock``：``{owner_type, owner_id, ask}``（本团队空间的成员 / 数字员工 + 要他做的事）或
    ``{issue_id}``（同团队空间、还没结束的另一个任务）；``null`` / ``{}`` 清空。"""
    if not value:
        return None
    if not isinstance(value, dict):
        raise _bad("unblock must be an object")
    if set(value) - {"issue_ids", "owner_type", "owner_id", "ask"}:
        raise _bad("unblock accepts issue_ids or owner_type + owner_id + ask")
    waiting = value.get("issue_ids")
    owner_type = value.get("owner_type") or None
    owner_id = str(value.get("owner_id") or "").strip()
    ask = str(value.get("ask") or "").strip()
    if waiting is not None:
        if owner_type or owner_id or ask:
            raise _bad("unblock takes either owner_type + owner_id + ask, or issue_ids, not both")
        if not isinstance(waiting, list) or not 1 <= len(waiting) <= 50 or any(
                not isinstance(issue_id, str) or not issue_id for issue_id in waiting):
            raise _bad("unblock issue_ids must contain between 1 and 50 issue IDs")
        ids = list(dict.fromkeys(waiting))
        principals = access.for_actor(session, actor_type, actor_id, run_id)
        seen = set()
        frontier = list(ids)
        direct = set(ids)
        while frontier:
            other_id = frontier.pop()
            if other_id == issue.id:
                raise _bad("an issue cannot wait on itself directly or indirectly")
            if other_id in seen:
                continue
            seen.add(other_id)
            other = session.get(tm.TeamIssue, other_id, with_for_update=True, populate_existing=True)
            if other_id in direct and (other is None or other.space_id != issue.space_id
                                       or not access.allows(session, issue.space_id, other.project_id, principals)):
                raise _bad("an issue this one waits on was not found in this team space")
            if other is None or other.space_id != issue.space_id:
                continue
            if is_terminal(session, other.space_id, other.status):
                if other_id in direct:
                    raise _bad(f"{identifier(session, other)} is already {other.status}; it no longer blocks anything")
                continue
            frontier.extend(unblock_issue_ids(other.unblock_json))
        return {"issue_ids": ids}
    if owner_type not in (ACTOR_MEMBER, ACTOR_EMPLOYEE) or not owner_id or not ask:
        raise TeamError(UNBLOCK_REQUIRED, "unblock_required")
    if owner_type == ACTOR_MEMBER:
        if member_role(session, issue.space_id, owner_id) is None:
            raise _bad("unblock owner is not a member of this team space")
    else:
        emp = session.get(tm.TeamEmployee, owner_id)
        if emp is None or emp.space_id != issue.space_id or emp.archived_at:
            raise _bad("unblock owner is not an active digital employee of this team space")
        if actor_type == ACTOR_EMPLOYEE and owner_id == actor_id:
            raise _bad("you cannot wait on yourself; name the person or digital employee who must act")
        if not can_invoke_employee(session, emp, actor_type=actor_type, actor_id=actor_id,
                                   originator_user_id=_run_originator(session, run_id)):
            raise TeamForbidden("you do not have permission to ask this digital employee for work",
                                "team_invoke_forbidden")
    return {"owner_type": owner_type, "owner_id": owner_id,
            "ask": check_len(ask, "ask", UNBLOCK_ASK_MAX, "team_issue_invalid")}


def _apply_unblock(session: Session, issue: tm.TeamIssue, f: dict[str, Any], changes: set[str], *, actor_type: str,
                   actor_id: str, run_id: str | None) -> None:
    """第 30 项：blocked 时记下等谁、等什么，离开 blocked 清空；数字员工标 blocked 必须带上。"""
    blocked = is_blocked(session, issue.space_id, issue.status)
    if "unblock" in f:
        value = _unblock_value(session, issue, f["unblock"], actor_type=actor_type, actor_id=actor_id, run_id=run_id)
        if value is not None and not blocked:
            raise _bad("unblock only applies when the status is blocked")
        if blocked and (existing := unblock_issue_ids(issue.unblock_json)):
            principals = access.for_actor(session, actor_type, actor_id, run_id)
            hidden = []
            for issue_id in existing:
                other = session.get(tm.TeamIssue, issue_id)
                if other and not access.allows(session, issue.space_id, other.project_id, principals):
                    hidden.append(issue_id)
            if hidden:
                if value and "issue_ids" not in value:
                    raise TeamForbidden("the current dependencies cannot be replaced with a person",
                                        "team_issue_dependency_forbidden")
                remaining = [*hidden, *unblock_issue_ids(value)]
                if len(remaining) > 50:
                    raise _bad("an issue can wait for at most 50 tasks")
                value = {"issue_ids": remaining}
        if blocked and value != issue.unblock_json:
            issue.unblock_json = value
            changes.add("unblock_json")
    if not blocked and issue.unblock_json is not None:
        issue.unblock_json = None
        changes.add("unblock_json")
    if blocked and "status" in changes and actor_type == ACTOR_EMPLOYEE and not issue.unblock_json:
        raise TeamError(UNBLOCK_REQUIRED, "unblock_required")


def _set_labels(session: Session, issue: tm.TeamIssue, label_ids: Any) -> bool:
    if not isinstance(label_ids, list):
        raise _bad("label_ids must be an array")
    wanted = set(map(str, label_ids))
    if wanted:
        found = set(session.scalars(select(tm.TeamLabel.id).where(
            tm.TeamLabel.id.in_(wanted), tm.TeamLabel.space_id == issue.space_id,
            tm.TeamLabel.resource_type == "issue")))
        if found != wanted:
            raise _bad("one or more labels not found in this team space", "team_label_not_found")
    current = set(session.scalars(select(tm.TeamIssueLabel.label_id).where(tm.TeamIssueLabel.issue_id == issue.id)))
    if current == wanted:
        return False
    if current - wanted:
        session.execute(delete(tm.TeamIssueLabel).where(
            tm.TeamIssueLabel.issue_id == issue.id, tm.TeamIssueLabel.label_id.in_(current - wanted)))
    for label_id in wanted - current:
        insert_if_absent(session, tm.TeamIssueLabel(issue_id=issue.id, label_id=label_id))  # 撞键 = 并发已挂上
    session.flush()
    return True


def link_attachments(
    session: Session, *, space_id: str, issue_id: str, comment_id: str | None, blob_ids: Any,
    uploader_type: str, uploader_id: str, run_id: str | None = None, embedded: bool = False,
) -> list[tm.TeamAttachment]:
    """把先上传好的 blob 挂到任务（``comment_id`` 为空）或评论上，重复挂同一个 blob 是空操作。
    ``embedded`` 标记是从正文里粘贴 / 拖入嵌进去的（见 :attr:`TeamAttachment.embedded`）。"""
    if not blob_ids:
        return []
    if not isinstance(blob_ids, list):
        raise _bad("attachment_ids must be an array of blob ids")
    out = []
    issue = session.get(tm.TeamIssue, issue_id)
    principals = access.for_actor(session, uploader_type, uploader_id, run_id)
    run = session.get(tm.TeamRun, run_id) if run_id else None
    uploader = run.originator_user_id if run else uploader_id
    for blob_id in dict.fromkeys(map(str, blob_ids)):
        blob = session.get(tm.TeamBlob, blob_id, with_for_update=True, populate_existing=True)
        if blob is None or blob.space_id != space_id or not access.allows_blob(
                session, blob, principals, upload_user_id=uploader):
            raise _bad(f"attachment {blob_id} not found in this team space", "team_attachment_not_found")
        exists = session.scalar(select(tm.TeamAttachment.id).where(
            tm.TeamAttachment.blob_id == blob_id, tm.TeamAttachment.issue_id == issue_id,
            tm.TeamAttachment.comment_id.is_(None) if comment_id is None else tm.TeamAttachment.comment_id == comment_id))
        if exists:
            continue
        if blob.project_id is None and issue is not None:
            blob.project_id = issue.project_id
        row = tm.TeamAttachment(
            id=new_id("tatt"), space_id=space_id, blob_id=blob_id, issue_id=issue_id, comment_id=comment_id,
            run_id=run_id, uploader_type=uploader_type, uploader_id=uploader_id, filename=blob.filename,
            content_type=blob.content_type, size_bytes=blob.size_bytes, embedded=embedded, created_at=iso(),
            image_width=blob.image_width, image_height=blob.image_height,
        )
        session.add(row)
        out.append(row)
    return out


def detach_attachment(session: Session, ctx: TeamContext, att: tm.TeamAttachment, *, actor_type: str, actor_id: str,
                      run_id: str | None = None) -> None:
    """摘掉任务 / 评论上的一个附件（blob 留着），发 ``attachment.detached``。"""
    session.delete(att)
    session.flush()
    issue = session.get(tm.TeamIssue, att.issue_id) if att.issue_id else None
    if issue is not None:
        ctx.bus.emit(session, "attachment.detached", attachment=att, issue=issue, actor_type=actor_type,
                     actor_id=actor_id, run_id=run_id)


def _record_changes(session: Session, issue: tm.TeamIssue, prev: dict[str, Any], changes: set[str],
                    actor_type: str, actor_id: str) -> None:
    def rec(action: str, details: dict[str, Any] | None = None) -> None:
        record_activity(session, space_id=issue.space_id, issue_id=issue.id, actor_type=actor_type,
                        actor_id=actor_id, action=action, details=details)

    if "duplicate_of_issue_id" in changes and _record_duplicate_mark(session, issue, prev, actor_type, actor_id):
        changes = changes - {"status"}  # 重复动态已经说了状态去向，不再记 status_changed
    simple = (("status", "status_changed"), ("priority", "priority_changed"), ("title", "title_changed"),
              ("start_date", "start_date_changed"), ("due_date", "due_date_changed"),
              ("project_id", "project_changed"), ("parent_id", "parent_changed"), ("goal_id", "goal_changed"))
    for field, action in simple:
        if field in changes:
            rec(action, {"from": prev[field], "to": getattr(issue, field)})
    if changes & {"assignee_type", "assignee_id"}:
        rec("assignee_changed", {"from_type": prev["assignee_type"], "from_id": prev["assignee_id"],
                                 "to_type": issue.assignee_type, "to_id": issue.assignee_id})
    if "description" in changes:
        rec("description_updated", {})
    if "pr_auto_complete_disabled" in changes:
        rec("pr_auto_complete_changed", {"disabled": bool(issue.pr_auto_complete_disabled)})
    if "archived_at" in changes:
        rec("archived" if issue.archived_at else "unarchived", {})
    if "unblock_json" in changes and issue.unblock_json:
        rec("blocked_on", unblock_view(session, issue.unblock_json))
    if "labels" in changes:
        # Multica 不记标签增删；我们记一条，带当时的标签名（标签之后改名、删除，动态里仍写得出）
        now = sorted(session.scalars(select(tm.TeamIssueLabel.label_id).where(tm.TeamIssueLabel.issue_id == issue.id)))
        ids = set(prev["labels"]) | set(now)
        names = dict(session.execute(select(tm.TeamLabel.id, tm.TeamLabel.name).where(tm.TeamLabel.id.in_(ids)))
                     .tuples().all()) if ids else {}
        rec("labels_changed", {"from": prev["labels"], "to": now, "names": names})


def _record_duplicate_mark(session: Session, issue: tm.TeamIssue, prev: dict[str, Any], actor_type: str,
                           actor_id: str) -> bool:
    """照 Multica recordDuplicateMarkActivities：本任务记 duplicate_marked / duplicate_unmarked，原任务记
    duplicate_added / duplicate_removed。返回本任务上是否写了一条。"""
    def rec(issue_id: str, action: str, details: dict[str, Any]) -> None:
        record_activity(session, space_id=issue.space_id, issue_id=issue_id, actor_type=actor_type,
                        actor_id=actor_id, action=action, details=details)

    me = {"duplicate_id": issue.id, "duplicate_identifier": identifier(session, issue)}
    wrote = False
    old = session.get(tm.TeamIssue, prev["duplicate_of_issue_id"]) if prev["duplicate_of_issue_id"] else None
    if old is not None:
        details = {"original_id": old.id, "original_identifier": identifier(session, old)}
        if issue.status != prev["status"]:
            details.update({"from": prev["status"], "to": issue.status})
        rec(issue.id, "duplicate_unmarked", details)
        rec(old.id, "duplicate_removed", me)
        wrote = True
    new = session.get(tm.TeamIssue, issue.duplicate_of_issue_id) if issue.duplicate_of_issue_id else None
    if new is not None:
        rec(issue.id, "duplicate_marked", {"original_id": new.id, "original_identifier": identifier(session, new),
                                          "from": prev["status"]})
        rec(new.id, "duplicate_added", me)
        wrote = True
    return wrote


def _prepare_duplicate_mark(session: Session, issue: tm.TeamIssue, f: dict[str, Any],
                            principals: access.Principals = None) -> str | None:
    """照 Multica parseDuplicateMark / lockAndCheckDuplicateMark：``duplicate_of_issue_id`` 把这次写入变成改状态为
    cancelled 并记下原任务。只有一层：原任务自己不能是重复，已被别人标为重复的任务也不能再标。
    取消标记就是把状态改离 cancelled。返回要记下的原任务 id。"""
    if "duplicate_of_issue_id" not in f:
        return None
    target_id = f.pop("duplicate_of_issue_id")
    if not target_id:
        raise _bad("duplicate_of_issue_id cannot be null; change the status to remove a duplicate mark")
    if target_id == issue.id:
        raise _bad("an issue cannot be a duplicate of itself")
    if f.get("status") not in (None, "cancelled"):
        raise _bad("a duplicate is cancelled; status must be cancelled or omitted")
    target = session.get(tm.TeamIssue, str(target_id))
    if target is None or target.space_id != issue.space_id or not access.allows(session, issue.space_id, target.project_id, principals):
        raise _bad("duplicate target not found in this team space", "team_issue_duplicate_target_not_found")
    if live_duplicate_of(target):
        raise TeamConflict("the target issue is itself a duplicate; mark this issue as a duplicate of its original "
                           "instead", "team_issue_duplicate_target_is_duplicate")
    if session.scalar(select(tm.TeamIssue.id).where(tm.TeamIssue.duplicate_of_issue_id == issue.id,
                                                    tm.TeamIssue.status == "cancelled").limit(1)):
        raise TeamConflict("other issues are marked as duplicates of this issue; remove those marks first",
                           "team_issue_has_duplicates")
    f["status"] = "cancelled"
    return target.id


# ---------------------------------------------------------------------------
# 写入（服务函数）
# ---------------------------------------------------------------------------


def _workflow_hook(session: Session, ctx: TeamContext, issue: tm.TeamIssue, f: dict[str, Any], **kw: Any) -> None:
    """第 15 项工作流：写入前校验状态、可能改写 ``f`` 的状态与负责人（交接）；抛错即整笔不写。"""
    workflows = ctx.services.get("workflows")
    if workflows is not None:
        workflows.prepare_issue_write(session, issue, f, **kw)


def _goal_hook(session: Session, ctx: TeamContext, issue: tm.TeamIssue, f: dict[str, Any], **kw: Any) -> bool:
    """第 32 项目标：从 ``f`` 取走 ``goal_id``、定下任务所属目标（显式 → 父任务 → 数字员工的目标运行），返回是否变了。"""
    goals = ctx.services.get("goals")
    if goals is None:
        f.pop("goal_id", None)
        return False
    return goals.attach_issue_goal(session, issue, f, **kw)


def normalize_title(title: str) -> str:
    return " ".join(title.split()).lower()


def reject_active_duplicate(session: Session, space_id: str, project_id: str | None, parent_id: str | None,
                            title: str) -> None:
    """Multica issueguard：同一项目、同一父任务下有标题相同（不分大小写、多余空白不算）且没结束（不是 done / closed
    类状态）的任务时拒绝新建，回 409 ``active_duplicate_issue`` 并带上那条任务。"""
    norm = normalize_title(title)
    if not norm:
        return
    inactive = [k for k, c in BUILTIN_CATEGORY.items() if c in (CATEGORY_DONE, CATEGORY_CLOSED)]
    inactive += [k for k, row in status_map(session, space_id).items() if row.category in (CATEGORY_DONE, CATEGORY_CLOSED)]
    I = tm.TeamIssue  # noqa: N806
    # ponytail: 按范围把标题全取回来在内存里比（空白折叠 SQL 做不了），也不像 Multica 那样加锁，同一瞬间两次同名新建
    # 都会放过；范围内任务上万、或要严格防并发时，加一列规整后的标题建索引 + 唯一约束
    rows = session.execute(select(I.id, I.title).where(
        I.space_id == space_id, I.project_id.is_(None) if not project_id else I.project_id == project_id,
        I.parent_id.is_(None) if not parent_id else I.parent_id == parent_id, I.status.not_in(inactive)))
    hit = next((r.id for r in rows if normalize_title(r.title) == norm), None)
    if hit is None:
        return
    dup = session.get(I, hit)
    ident = identifier(session, dup)
    raise TeamConflict(f"Active duplicate issue exists: {ident} {dup.title} (status: {dup.status}). "
                       "Set allow_duplicate=true to create another.", "active_duplicate_issue",
                       data={"issue": {"id": dup.id, "identifier": ident, "title": dup.title, "status": dup.status}})


def create_issue(
    session: Session, ctx: TeamContext, *, space_id: str, actor_type: str, actor_id: str, fields: dict[str, Any],
    allow_duplicate: bool, run_id: str | None = None, suppress_run: bool = False, outcomes: list[Any] | None = None,
    requester_user_id: str | None = None,
) -> tm.TeamIssue:
    """新建任务。``fields`` 取 :data:`ISSUE_FIELDS`；状态默认 todo；子任务不给项目时继承父任务的项目。
    ``allow_duplicate`` 为假时先过同名检查（:func:`reject_active_duplicate`）。
    触发结果（第 9 项订阅方填）追加进 ``outcomes``。"""
    space = session.get(tm.TeamSpace, space_id)
    if space is None:
        raise TeamNotFound("team space not found", "team_space_not_found")
    f = dict(fields)
    if not str(f.get("title") or "").strip():
        raise _bad("title is required")
    f["status"] = f.get("status") or "todo"
    principals = access.for_actor(session, actor_type, actor_id, run_id)
    if isinstance(principals, access.ProjectRunMembers):
        f.setdefault("project_id", principals.project_id)
    elif f.get("parent_id") and not f.get("project_id"):
        parent = session.get(tm.TeamIssue, f["parent_id"])
        if parent is not None and parent.space_id == space_id:
            f["project_id"] = parent.project_id
    now = iso()
    issue = tm.TeamIssue(
        id=new_id("tiss"), space_id=space_id, number=0, title="", description="", status="todo", priority="none",
        creator_type=actor_type, creator_id=actor_id, requester_user_id=requester_user_id,
        properties_json={}, position=0.0, revision=1,
        pr_auto_complete_disabled=False, last_activity_at=now, created_at=now, updated_at=now,
    )
    _workflow_hook(session, ctx, issue, f, is_create=True, actor_type=actor_type, actor_id=actor_id, run_id=run_id)
    labels, attachments = f.pop("label_ids", None), f.pop("attachment_ids", None)
    inline_attachments = f.pop("inline_attachment_ids", None)
    _goal_hook(session, ctx, issue, f, is_create=True, actor_type=actor_type, actor_id=actor_id, run_id=run_id)
    if isinstance(f.get("unblock"), dict) and f["unblock"].get("issue_ids"):
        _lock_stage_write(session, space_id, f.get("project_id"))
    _apply_fields(session, issue, f, actor_type=actor_type, actor_id=actor_id, run_id=run_id)
    if not allow_duplicate:  # 字段（含负责人权限）都校验过再查，照 Multica 的先后
        reject_active_duplicate(session, space_id, issue.project_id, issue.parent_id, issue.title)
    if f.get("position") is None:
        issue.position = _top_position(session, space_id, issue.status)
    session.execute(update(tm.TeamSpace).where(tm.TeamSpace.id == space_id)
                    .values(issue_counter=tm.TeamSpace.issue_counter + 1))
    issue.number = int(session.scalar(select(tm.TeamSpace.issue_counter).where(tm.TeamSpace.id == space_id)))
    try:
        with session.begin_nested():
            session.add(issue)
            session.flush()
    except IntegrityError as error:
        # 只修任务编号的冲突。普通创建不读任务表，且不能吞下其他完整性错误。
        reason = str(error.orig)
        if "uq_team_issues_number" not in reason and not reason.startswith(
                "UNIQUE constraint failed: team_issues.space_id, team_issues.number"):
            raise
        last_number = session.scalar(select(tm.TeamIssue.number).where(tm.TeamIssue.space_id == space_id)
                                     .order_by(tm.TeamIssue.number.desc()).limit(1).with_for_update())
        issue.number = max(issue.number, last_number or 0) + 1
        session.execute(update(tm.TeamSpace).where(tm.TeamSpace.id == space_id).values(issue_counter=issue.number))
        session.add(issue)
        session.flush()
    if labels:
        _set_labels(session, issue, labels)
    link_attachments(session, space_id=space_id, issue_id=issue.id, comment_id=None, blob_ids=attachments,
                     uploader_type=actor_type, uploader_id=actor_id, run_id=run_id)
    link_attachments(session, space_id=space_id, issue_id=issue.id, comment_id=None, blob_ids=inline_attachments,
                     uploader_type=actor_type, uploader_id=actor_id, run_id=run_id, embedded=True)
    issue.description = validate_description_attachments(session, issue, access.for_actor(session, actor_type, actor_id, run_id))
    record_activity(session, space_id=space_id, issue_id=issue.id, actor_type=actor_type, actor_id=actor_id,
                    action="created", details={})
    if issue.pr_auto_complete_disabled:
        record_activity(session, space_id=space_id, issue_id=issue.id, actor_type=actor_type, actor_id=actor_id,
                        action="pr_auto_complete_changed", details={"disabled": True})
    if issue.unblock_json:
        record_activity(session, space_id=space_id, issue_id=issue.id, actor_type=actor_type, actor_id=actor_id,
                        action="blocked_on", details=unblock_view(session, issue.unblock_json))
    publish(session, "issue:created", {"issue": issue_view(session, issue), "issue_revision": int(issue.revision)},
            space_id=space_id, actor_type=actor_type, actor_id=actor_id)
    ctx.bus.emit(session, "issue.created", issue=issue, actor_type=actor_type, actor_id=actor_id,
                 suppress_run=suppress_run, run_id=run_id, outcomes=outcomes if outcomes is not None else [])
    return issue


def quick_create(session: Session, ctx: TeamContext, space_id: str, user_id: str, body: dict[str, Any],
                 extra_context: dict[str, Any] | None = None) -> str:
    """用数字员工创建（Multica QuickCreateIssue）：校验后排一次 ``quick_create`` 运行，返回运行 id。
    数字员工用一次 ``issue_create`` 把 ``prompt`` 变成任务；结果由 inbox 写成 ``quick_create_done`` / ``_failed``。
    ``extra_context``：从评论创建子任务时带上 ``source_context`` / ``source_context_id``（见 source_context）。"""
    prompt = str(body.get("prompt") or "").strip()
    if not prompt:
        raise _bad("prompt is required")
    priority = str(body.get("priority") or "").strip().lower()
    if priority and priority not in ("urgent", "high", "medium", "low"):
        raise _bad("priority must be one of: urgent, high, medium, low")
    due_date = _date(body.get("due_date"), "due_date")
    agent_id, squad_id = str(body.get("employee_id") or "").strip(), str(body.get("squad_id") or "").strip()
    if bool(agent_id) == bool(squad_id):
        raise _bad("exactly one of employee_id or squad_id is required")
    squad = None
    if squad_id:
        squad = session.get(tm.TeamSquad, squad_id)
        if squad is None or squad.space_id != space_id:
            raise TeamNotFound("squad not found", "team_squad_not_found")
        if squad.archived_at:
            raise _bad("squad is archived", "team_squad_archived")
        agent_id = squad.leader_id
    employee = session.get(tm.TeamEmployee, agent_id)
    if employee is None or employee.space_id != space_id:
        raise TeamNotFound("digital employee not found", "team_employee_not_found")
    if employee.archived_at:
        raise _bad("digital employee is archived", "team_employee_archived")
    if not can_invoke_employee(session, employee, actor_type=ACTOR_MEMBER, actor_id=user_id):
        raise TeamForbidden("you cannot invoke this digital employee", "invocation_not_allowed")
    runs = ctx.services["runs"]
    # 要它现在就跑：没有归属节点、节点失联都当场拒（Multica AgentReadiness → 422 agent_unavailable）
    assignment = session.get(cm.UserNodeAssignment, employee.user_id)
    if assignment is None:
        raise TeamError("this digital employee has no execution node", "agent_unavailable", status=422,
                        data={"reason_code": "agent_runtime_required"})
    if runs.node_offline(assignment.node_id):
        raise TeamError("this digital employee's execution node is offline", "agent_unavailable", status=422,
                        data={"reason_code": "runtime_offline"})
    project_id = str(body.get("project_id") or "").strip() or None
    if project_id:
        project = session.get(tm.TeamProject, project_id)
        if project is None or project.space_id != space_id or not access.project_visible(session, project, access.member(user_id)):
            raise _bad("project not found")
    parent_id = str(body.get("parent_issue_id") or "").strip() or None
    if parent_id:
        parent = session.get(tm.TeamIssue, parent_id)
        if parent is None or parent.space_id != space_id or not access.allows(session, space_id, parent.project_id, access.member(user_id)):
            raise _bad("parent issue not found in this team space")
    # attachment_ids：回形针 / 拖进来的；inline_attachment_ids：粘贴进正文的（正文里写着 ``attachment://<id>``），建出的任务上标「从正文嵌入」
    picked: dict[str, list[str]] = {}
    for key in ("attachment_ids", "inline_attachment_ids"):
        ids = body.get(key) or []
        if not isinstance(ids, list):
            raise _bad(f"{key} must be an array of blob ids")
        for blob_id in ids:
            blob = session.get(tm.TeamBlob, str(blob_id))
            if blob is None or blob.space_id != space_id or not access.allows_blob(session, blob, access.member(user_id)):
                raise _bad(f"attachment {blob_id} not found in this team space", "team_attachment_not_found")
        picked[key] = [str(b) for b in ids]
    context = {k: v for k, v in {
        "quick_create_prompt": prompt, "requester_id": user_id, "priority": priority or None, "due_date": due_date,
        "project_id": project_id, "parent_issue_id": parent_id,
        "attachment_ids": picked["attachment_ids"] or None,
        "inline_attachment_ids": picked["inline_attachment_ids"] or None, **(extra_context or {})}.items() if v}
    result = runs.enqueue(session, employee_id=employee.user_id, kind="quick_create", trigger_source="quick_create",
                          context={**context, "trigger_summary": prompt[:200]}, originator_user_id=user_id,
                          is_leader=squad is not None, squad_id=squad.id if squad else None)
    if not result.get("run_id"):
        raise TeamError("this digital employee cannot take the request right now", "agent_unavailable", status=422,
                        data={"reason_code": result.get("reason") or "target_unavailable"})
    return result["run_id"]


_STAGE_RELATION_FIELDS = {"parent_id", "stage", "project_id", "duplicate_of_issue_id"}
_ISSUE_WRITE_LOCK_FIELDS = _STAGE_RELATION_FIELDS | {"unblock", "assignee_type", "assignee_id"}


def _lock_stage_write(session: Session, space_id: str, project_id: str | None) -> None:
    # 与新建任务、自动化的锁顺序一致：目标项目、空间编号行、任务行。
    if project_id:
        session.scalar(select(tm.TeamProject.id).where(tm.TeamProject.id == project_id,
                                                       tm.TeamProject.space_id == space_id).with_for_update())
    session.scalar(select(tm.TeamSpace.id).where(tm.TeamSpace.id == space_id).with_for_update())


def update_issue(
    session: Session, ctx: TeamContext, issue_id: str, *, actor_type: str, actor_id: str, fields: dict[str, Any],
    suppress_run: bool = False, run_id: str | None = None, outcomes: list[Any] | None = None,
    expected_revision: int | None = None, stop_previous_assignee_runs: bool = False,
) -> tm.TeamIssue:
    """改任务：只动 ``fields`` 里给出的字段，``None`` 清空可空字段；``properties`` 是合并补丁（值 ``None`` 删除）、
    ``label_ids`` 是整组替换、``attachment_ids`` 是追加、``duplicate_of_issue_id`` 标为重复。没有实际变化时不写库、不发事件。
    ``stop_previous_assignee_runs``：这次改状态触发工作流交接时，停掉上一位负责人的运行（第 15 项）。"""
    issue = get_issue(session, issue_id)
    principals = access.for_actor(session, actor_type, actor_id, run_id)
    access.require_issue(session, issue, principals)
    stage_write = bool(fields.keys() & _ISSUE_WRITE_LOCK_FIELDS)
    if "status" in fields and not stage_write:
        stages = {"backlog", "done", "cancelled"}
        stage_write = actor_type != ACTOR_SYSTEM or any(
            effective_status(session, issue.space_id, status) in stages
            for status in (issue.status, str(fields["status"] or "")))
    if stage_write:
        _lock_stage_write(session, issue.space_id, fields.get("project_id"))
    if stage_write or expected_revision is not None:
        session.refresh(issue, with_for_update=True)
        access.require_issue(session, issue, principals)
    if expected_revision is not None:
        check_revision(expected_revision, issue.revision, "issue was changed by someone else; reload and retry",
                       "team_issue_revision_conflict", lambda: {"issue": issue_view(session, issue, principals)})
    f = dict(fields)
    duplicate_of = _prepare_duplicate_mark(session, issue, f, principals)
    _workflow_hook(session, ctx, issue, f, is_create=False, actor_type=actor_type, actor_id=actor_id, run_id=run_id,
                   stop_previous_assignee_runs=stop_previous_assignee_runs)
    labels, attachments = f.pop("label_ids", None), f.pop("attachment_ids", None)
    inline_attachments = f.pop("inline_attachment_ids", None)
    prev = _snapshot(session, issue)
    goal_changed = _goal_hook(session, ctx, issue, f, is_create=False, actor_type=actor_type, actor_id=actor_id,
                              run_id=run_id)
    changes = _apply_fields(session, issue, f, actor_type=actor_type, actor_id=actor_id, run_id=run_id)
    if goal_changed:
        changes.add("goal_id")
    if duplicate_of and issue.status == "cancelled" and issue.duplicate_of_issue_id != duplicate_of:
        issue.duplicate_of_issue_id = duplicate_of
        changes.add("duplicate_of_issue_id")
    if labels is not None and _set_labels(session, issue, labels):
        changes.add("labels")
    if link_attachments(session, space_id=issue.space_id, issue_id=issue.id, comment_id=None, blob_ids=attachments,
                        uploader_type=actor_type, uploader_id=actor_id, run_id=run_id):
        changes.add("attachments")
    if link_attachments(session, space_id=issue.space_id, issue_id=issue.id, comment_id=None,
                        blob_ids=inline_attachments, uploader_type=actor_type, uploader_id=actor_id, run_id=run_id,
                        embedded=True):
        changes.add("attachments")
    if "description" in f:
        issue.description = validate_description_attachments(session, issue, principals, prev["description"] or "")
        if issue.description == prev["description"]:
            changes.discard("description")
        else:
            changes.add("description")
    if not changes:
        return issue
    now = iso()
    issue.revision = int(issue.revision) + 1
    issue.updated_at = issue.last_activity_at = now
    _record_changes(session, issue, prev, changes, actor_type, actor_id)
    view = issue_view(session, issue)
    if "project_id" in changes and any(
            project.visibility == access.PRIVATE for project_id in (prev.get("project_id"), issue.project_id)
            if project_id and (project := session.get(tm.TeamProject, project_id)) is not None):
        publish(session, "project_access:changed", {}, space_id=issue.space_id)
    publish(session, "issue:updated", {"issue": view, "issue_revision": int(issue.revision),
                                       "changes": sorted(changes), "prev": prev},
            space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)
    if "labels" in changes:
        publish(session, "issue_labels:changed", {"issue_id": issue.id, "labels": view["labels"],
                                                  "issue_revision": int(issue.revision)},
                space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)
    ctx.bus.emit(session, "issue.updated", issue=issue, prev=prev, changes=changes, actor_type=actor_type,
                 actor_id=actor_id, suppress_run=suppress_run, run_id=run_id,
                 outcomes=outcomes if outcomes is not None else [])
    return issue


# ---------------------------------------------------------------------------
# 第 30 项：标阻塞写明等谁、等什么 —— 通知解除的人；等的任务结束时提醒原负责人
# ---------------------------------------------------------------------------


def _actor_label(session: Session, actor_type: str | None, actor_id: str | None) -> str:
    if actor_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, actor_id)
        return emp.name if emp else ""
    return display_name(session, actor_id) if actor_type == ACTOR_MEMBER else ""


def _mention(session: Session, actor_type: str, actor_id: str) -> str:
    name = _actor_label(session, actor_type, actor_id)
    return f"[@{name}](mention://{actor_type}/{actor_id})" if name else ""


def _notify_goal_ask(session: Session, inbox: Any, issue: tm.TeamIssue, owner_id: str, ask: str, ident: str, *,
                     actor_type: str, actor_id: str) -> None:
    """目标下的任务要人做事：通知挂在目标上（点开是目标页，在那里回一次），每人每个目标只挂一条没读的（ADR-0047）。"""
    for row in session.scalars(select(tm.TeamInboxItem).where(
            tm.TeamInboxItem.recipient_id == owner_id, tm.TeamInboxItem.type == "unblock_request",
            tm.TeamInboxItem.issue_id.is_(None), tm.TeamInboxItem.read.is_(False),
            tm.TeamInboxItem.archived.is_(False))):
        if (row.details_json or {}).get("goal_id") == issue.goal_id:
            return
    goal = session.get(tm.TeamGoal, issue.goal_id)
    inbox.notify(session, space_id=issue.space_id, recipient_id=owner_id, type="unblock_request",
                 title=f"{goal.title} 在等你：{ask}", body=ask, severity="action_required",
                 actor_type=actor_type, actor_id=actor_id,
                 details={"ask": ask, "identifier": ident, "goal_id": issue.goal_id})


def notify_unblock_owner(session: Session, ctx: TeamContext, issue: tm.TeamIssue, *, actor_type: str, actor_id: str,
                         run_id: str | None = None, outcomes: list[Any] | None = None) -> None:
    """任务刚标成 blocked 并写明要谁做什么：真人进收件箱（``unblock_request``，要处理），数字员工起一次运行。"""
    u = issue.unblock_json or {}
    owner_type, owner_id, ask = u.get("owner_type"), u.get("owner_id"), u.get("ask") or ""
    if not owner_id:
        return
    ident = identifier(session, issue)
    if owner_type == ACTOR_MEMBER:
        inbox = ctx.services.get("inbox")
        if inbox is not None and issue.goal_id:
            _notify_goal_ask(session, inbox, issue, owner_id, ask, ident, actor_type=actor_type, actor_id=actor_id)
        elif inbox is not None:
            inbox.notify(session, space_id=issue.space_id, recipient_id=owner_id, type="unblock_request",
                         issue_id=issue.id, title=f"{ident} {issue.title} 在等你：{ask}", body=ask,
                         severity="action_required", actor_type=actor_type, actor_id=actor_id,
                         details={"ask": ask, "identifier": ident})
        return
    runs = ctx.services.get("runs")
    if runs is None:
        return
    back = _mention(session, actor_type, actor_id) or "the issue's assignee"
    note = (f"{ident} ({issue.title}) is blocked and waiting on you. "
            f"{_actor_label(session, actor_type, actor_id) or 'Someone'} asks you to:\n\n{ask}\n\n"
            f"Do exactly that, then post a comment on {ident} with the result and mention {back} so the work can "
            "continue. You are not this issue's assignee: do not change its status or assignee.")
    originator = actor_id if actor_type == ACTOR_MEMBER else _run_originator(session, run_id)
    result = runs.enqueue(session, employee_id=owner_id, kind="issue", trigger_source="unblock_request",
                          issue_id=issue.id, handoff_note=note, originator_user_id=originator,
                          delegated_from_run_id=run_id if actor_type == ACTOR_EMPLOYEE else None)
    if outcomes is not None:
        outcomes.append({"target_type": ACTOR_EMPLOYEE, "target_id": owner_id, "status": result.get("status"),
                         "reason_code": "unblock_request"})


def _notify_human_unblocked(session: Session, issue: tm.TeamIssue) -> None:
    from awb_cp.team import inbox

    if issue.assignee_type == ACTOR_MEMBER and issue.assignee_id:
        inbox.notify(session, space_id=issue.space_id, recipient_id=issue.assignee_id, type="unblock_resolved",
                     issue_id=issue.id, title=issue.title, severity="action_required",
                     actor_type=ACTOR_SYSTEM, details={"identifier": identifier(session, issue)})


def wake_waiting_issues(session: Session, ctx: TeamContext, done: tm.TeamIssue, *, actor_type: str, actor_id: str,
                        run_id: str | None = None, deleted: bool = False) -> None:
    """``done`` 刚结束（done / cancelled 类）或刚被删：在等它的 blocked 任务，通知真人负责人，或给数字员工（小队队长）入队一次
    ``unblock_resolved`` 运行。每次结束从依赖表移除这一项，最后一个依赖清除后才唤醒。
    按整条链最上游的人过 Access，过不了的跳过。"""
    runs = ctx.services.get("runs")
    candidates = session.scalars(select(tm.TeamIssue).where(
        tm.TeamIssue.space_id == done.space_id, tm.TeamIssue.status == "blocked",
        tm.TeamIssue.unblock_json.is_not(None)
    ).order_by(tm.TeamIssue.id).with_for_update().execution_options(populate_existing=True))
    waiting = [issue for issue in candidates if done.id in unblock_issue_ids(issue.unblock_json)]
    originator = actor_id if actor_type == ACTOR_MEMBER else _run_originator(session, run_id)
    status = "deleted" if deleted else effective_status(session, done.space_id, done.status)
    now = iso()
    for issue in waiting:
        remaining = [issue_id for issue_id in unblock_issue_ids(issue.unblock_json) if issue_id != done.id]
        issue.unblock_json = {"issue_ids": remaining} if remaining else None
        issue.revision = int(issue.revision) + 1
        issue.updated_at = now
        publish(session, "issue:updated", {"issue": issue_view(session, issue),
                                           "issue_revision": int(issue.revision), "changes": ["unblock_json"]},
                space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)
        if remaining:
            continue
        if issue.assignee_type == ACTOR_MEMBER:
            _notify_human_unblocked(session, issue)
            continue
        if runs is None:
            continue
        squad = session.get(tm.TeamSquad, issue.assignee_id) if issue.assignee_type == ACTOR_SQUAD else None
        emp_id = squad.leader_id if squad is not None else (
            issue.assignee_id if issue.assignee_type == ACTOR_EMPLOYEE else None)
        emp = session.get(tm.TeamEmployee, emp_id) if emp_id else None
        if emp is None or not can_invoke_employee(session, emp, actor_type=actor_type, actor_id=actor_id,
                                                  originator_user_id=originator):
            continue
        squad = leader_squad_for_issue(session, issue, emp.user_id)
        ident = identifier(session, issue)
        # Names and identifiers can become private between queueing and claiming a run.
        note = (f"The last dependency blocking {ident} is resolved ({status}). Check whether {ident} can continue: "
                "if it can, pick the work back up and move it off `blocked`; if it is still blocked, set `blocked` "
                "again with who or what it now waits on.")
        runs.enqueue(session, employee_id=emp.user_id, kind="issue", trigger_source="unblock_resolved",
                     issue_id=issue.id, handoff_note=note, originator_user_id=originator,
                     is_leader=squad is not None, squad_id=squad.id if squad else None,
                     delegated_from_run_id=run_id if actor_type == ACTOR_EMPLOYEE else None)


def _on_issue_created_unblock(ctx: TeamContext, session: Session, issue: tm.TeamIssue, actor_type: str,
                              actor_id: str, run_id: str | None = None, outcomes: list[Any] | None = None,
                              **_: Any) -> None:
    if issue.unblock_json:
        notify_unblock_owner(session, ctx, issue, actor_type=actor_type, actor_id=actor_id, run_id=run_id,
                             outcomes=outcomes)


def _on_issue_updated_unblock(ctx: TeamContext, session: Session, issue: tm.TeamIssue, prev: dict[str, Any],
                              changes: set[str], actor_type: str, actor_id: str, run_id: str | None = None,
                              outcomes: list[Any] | None = None, **_: Any) -> None:
    if "unblock_json" in changes and issue.unblock_json:
        notify_unblock_owner(session, ctx, issue, actor_type=actor_type, actor_id=actor_id, run_id=run_id,
                             outcomes=outcomes)
    if ("unblock_json" in changes and unblock_issue_ids(prev.get("unblock_json")) and not issue.unblock_json
            and effective_status(session, issue.space_id, issue.status) not in ("backlog", "done", "cancelled")):
        _notify_human_unblocked(session, issue)
    if "status" in changes and is_terminal(session, issue.space_id, issue.status) \
            and not is_terminal(session, issue.space_id, prev.get("status") or ""):
        wake_waiting_issues(session, ctx, issue, actor_type=actor_type, actor_id=actor_id, run_id=run_id)


def set_metadata(session: Session, ctx: TeamContext, issue_id: str, key: str, value: Any = None, *, delete: bool = False,
                 actor_type: str, actor_id: str, run_id: str | None = None) -> tm.TeamIssue:
    """照 Multica SetIssueMetadataKey / DeleteIssueMetadataKey：一次只改一个键，值只能是字符串 / 数字 / 布尔，
    最多 50 个键、8KB。值没变（删不存在的键）不写库、不发事件；变了 revision +1，发 ``issue.updated``
    （``changes={"metadata_json"}``，事件唤醒据此出 ``issue.updated`` 与 ``issue.metadata_changed``）。"""
    if not isinstance(key, str) or not METADATA_KEY_RE.match(key):
        raise _bad("key must match ^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$", "team_issue_metadata_invalid")
    if not delete:
        if value is None:
            raise _bad("value cannot be null (use DELETE to remove a key)", "team_issue_metadata_invalid")
        if not isinstance(value, (str, int, float)) or (isinstance(value, float) and not math.isfinite(value)):
            raise _bad("value must be a primitive: string, number, or bool", "team_issue_metadata_invalid")
    issue = get_issue(session, issue_id)
    session.refresh(issue, with_for_update=True)  # 读改写一个 JSON 列，锁行防并发丢键
    current = dict(issue.metadata_json or {})
    if delete:
        if key not in current:
            return issue
        del current[key]
    else:
        if key in current and type(current[key]) is type(value) and current[key] == value:
            return issue
        if key not in current and len(current) >= MAX_METADATA_KEYS:
            raise _bad(f"metadata cannot exceed {MAX_METADATA_KEYS} keys", "team_issue_metadata_invalid")
        current[key] = value
        if len(json.dumps(current, ensure_ascii=False).encode("utf-8")) > MAX_METADATA_BYTES:
            raise _bad("metadata exceeds the 8KB size limit", "team_issue_metadata_invalid")
    prev = _snapshot(session, issue)
    issue.metadata_json = current
    issue.revision = int(issue.revision) + 1
    issue.updated_at = issue.last_activity_at = iso()
    changes = {"metadata_json"}
    publish(session, "issue:updated", {"issue": issue_view(session, issue), "issue_revision": int(issue.revision),
                                       "changes": sorted(changes), "prev": prev},
            space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)
    ctx.bus.emit(session, "issue.updated", issue=issue, prev=prev, changes=changes, actor_type=actor_type,
                 actor_id=actor_id, suppress_run=True, run_id=run_id, outcomes=[])
    return issue


def can_delete_issue(session: Session, issue: tm.TeamIssue, *, actor_type: str, actor_id: str) -> bool:
    """照 Multica requireIssueDeletion：空间 owner / admin 删任意任务；成员删自己建的，或自己名下数字员工建的；
    数字员工只删自己建的。数字员工的「名下」按当前所有者算。"""
    if actor_type == ACTOR_EMPLOYEE:
        return issue.creator_type == ACTOR_EMPLOYEE and issue.creator_id == actor_id
    if member_role(session, issue.space_id, actor_id) in (ROLE_OWNER, ROLE_ADMIN):
        return True
    if issue.creator_type == ACTOR_MEMBER:
        return issue.creator_id == actor_id
    if issue.creator_type == ACTOR_EMPLOYEE:
        creator = session.get(tm.TeamEmployee, issue.creator_id)
        return creator is not None and creator.owner_id == actor_id
    return False


def _forbid_delete(session: Session, issue: tm.TeamIssue, actor_type: str, actor_id: str) -> None:
    if not can_delete_issue(session, issue, actor_type=actor_type, actor_id=actor_id):
        raise TeamForbidden("issue deletion is restricted to its creator, the creating employee's owner, "
                            "and team-space owners or admins", "team_issue_delete_forbidden")


def delete_issue(session: Session, ctx: TeamContext, issue_id: str, *, actor_type: str, actor_id: str,
                 run_id: str | None = None) -> None:
    """删任务连同评论、附件行、表情、标签关联、动态、订阅、置顶；子任务脱离父任务。
    先发 ``issue.deleted``，让第 6 项在任务还在时取消运行。"""
    issue = get_issue(session, issue_id)
    _lock_stage_write(session, issue.space_id, None)
    session.refresh(issue, with_for_update=True)
    access.require_issue(session, issue, access.for_actor(session, actor_type, actor_id, run_id))
    _forbid_delete(session, issue, actor_type, actor_id)
    ctx.bus.emit(session, "issue.deleted", issue=issue, actor_type=actor_type, actor_id=actor_id)
    wake_waiting_issues(session, ctx, issue, actor_type=actor_type, actor_id=actor_id, deleted=True)
    comment_ids = select(tm.TeamComment.id).where(tm.TeamComment.issue_id == issue.id)
    session.execute(delete(tm.TeamReaction).where(or_(
        (tm.TeamReaction.target_type == "issue") & (tm.TeamReaction.target_id == issue.id),
        (tm.TeamReaction.target_type == "comment") & tm.TeamReaction.target_id.in_(comment_ids))))
    session.execute(delete(tm.TeamAttachment).where(tm.TeamAttachment.issue_id == issue.id))
    session.execute(delete(tm.TeamComment).where(tm.TeamComment.issue_id == issue.id))
    session.execute(delete(tm.TeamIssueLabel).where(tm.TeamIssueLabel.issue_id == issue.id))
    session.execute(delete(tm.TeamActivity).where(tm.TeamActivity.issue_id == issue.id))
    session.execute(delete(tm.TeamSubscriber).where(tm.TeamSubscriber.issue_id == issue.id))
    session.execute(delete(tm.TeamPin).where(tm.TeamPin.item_type == "issue", tm.TeamPin.item_id == issue.id))
    now = iso()
    gone = {"reason": "original_deleted"}
    for dup in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.duplicate_of_issue_id == issue.id)):
        was_live = live_duplicate_of(dup)
        dup.duplicate_of_issue_id = None
        dup.revision = int(dup.revision) + 1
        dup.updated_at = now
        if was_live:
            record_activity(session, space_id=dup.space_id, issue_id=dup.id, actor_type=actor_type, actor_id=actor_id,
                            action="duplicate_unmarked", details=gone)
        publish(session, "issue:updated", {"issue": issue_view(session, dup), "issue_revision": int(dup.revision),
                                           "changes": ["duplicate_of_issue_id"]},
                space_id=dup.space_id, actor_type=actor_type, actor_id=actor_id)
    for child in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.parent_id == issue.id)):
        child.parent_id, child.stage = None, None
        child.revision = int(child.revision) + 1
        child.updated_at = now
        publish(session, "issue:updated", {"issue": issue_view(session, child), "issue_revision": int(child.revision),
                                           "changes": ["parent_id", "stage"]},
                space_id=child.space_id, actor_type=actor_type, actor_id=actor_id)
    space_id = issue.space_id
    session.delete(issue)
    publish(session, "issue:deleted", {"issue_id": issue_id}, space_id=space_id, actor_type=actor_type,
            actor_id=actor_id, project_ids=(issue.project_id,) if issue.project_id else ())


# ---------------------------------------------------------------------------
# 列表
# ---------------------------------------------------------------------------


def _csv(value: str | None) -> list[str]:
    return [v.strip() for v in (value or "").split(",") if v.strip()]


def _actor_pairs(value: str | None, field: str) -> list[tuple[str, str]]:
    pairs = []
    for item in _csv(value):
        kind, _, ident = item.partition(":")
        if kind not in (ACTOR_MEMBER, ACTOR_EMPLOYEE, ACTOR_SQUAD, "system") or not ident:
            raise _bad(f"{field} items must look like <member|employee|squad>:<id>")
        pairs.append((kind, ident))
    return pairs


def _involved(space_id: str, user_id: str) -> Any:
    """「我参与的」照 Multica involves_user_id：负责人是我名下的数字员工，或我所在 / 我的数字员工所在 /
    我的数字员工当 leader 的小队；不含直接分给我的。"""
    I, E, S, SM = tm.TeamIssue, tm.TeamEmployee, tm.TeamSquad, tm.TeamSquadMember
    my_emps = select(E.user_id).where(E.space_id == space_id, E.owner_id == user_id)
    squads = select(S.id).where(S.space_id == space_id, or_(
        S.leader_id.in_(my_emps),
        S.id.in_(select(SM.squad_id).where(SM.member_type == ACTOR_MEMBER, SM.member_id == user_id)),
        S.id.in_(select(SM.squad_id).where(SM.member_type == ACTOR_EMPLOYEE, SM.member_id.in_(my_emps))),
    ))
    return or_((I.assignee_type == ACTOR_EMPLOYEE) & I.assignee_id.in_(my_emps),
               (I.assignee_type == ACTOR_SQUAD) & I.assignee_id.in_(squads))


def _created_by_user(user_id: str) -> Any:
    I = tm.TeamIssue
    return or_((I.creator_type == ACTOR_MEMBER) & (I.creator_id == user_id), I.requester_user_id == user_id)


def _my_work(space_id: str, user_id: str) -> Any:
    I, E, S = tm.TeamIssue, tm.TeamEmployee, tm.TeamSquad
    employees = select(E.user_id).where(E.space_id == space_id, E.owner_id == user_id)
    squads = select(S.id).where(S.space_id == space_id, S.leader_id.in_(employees))
    return or_(
        (I.assignee_type == ACTOR_MEMBER) & (I.assignee_id == user_id),
        (I.assignee_type == ACTOR_EMPLOYEE) & I.assignee_id.in_(employees),
        (I.assignee_type == ACTOR_SQUAD) & I.assignee_id.in_(squads),
    )


def _filter_conds(session: Session, space_id: str, params: Any, *, user_id: str | None = None,
                  scope: str | None = None, skip: tuple[str, ...] = (),
                  matched: dict[str, list[str]] | None = None, principals: access.Principals = None) -> list[Any]:
    """:func:`query_issues` 的筛选条件；``skip`` 里的维度（status / priority / assignee / creator / project /
    project_status / label）不加，给 :func:`facet_counts` 算「去掉这一维之后每项有几条」用。
    ``matched``：同一请求里多次建条件时传同一个 dict，属性 / metadata 匹配只扫一遍空间。"""
    matched = {} if matched is None else matched
    I = tm.TeamIssue
    if principals is None and user_id is not None:
        principals = access.member(user_id)
    conds: list[Any] = [I.space_id == space_id, access.project_reference(space_id, I.project_id, principals)]
    statuses = status_map(session, space_id)
    archived = params.get("archived") or "exclude"
    if archived == "exclude":
        conds.append(I.archived_at.is_(None))
    elif archived == "only":
        conds.append(I.archived_at.is_not(None))
    elif archived != "include":
        raise _bad("archived must be exclude, include or only")
    if creator_user_id := params.get("created_by_user_id"):
        conds.append(_created_by_user(creator_user_id))
    if str(params.get("my_work") or "").lower() in ("1", "true"):
        conds.append(_my_work(space_id, user_id or ""))
    if scope == "assigned":
        conds += [I.assignee_type == ACTOR_MEMBER, I.assignee_id == user_id]
    elif scope == "created":
        conds.append(_created_by_user(user_id or ""))
    elif scope == "involved":
        conds.append(_involved(space_id, user_id or ""))
    elif scope == "all":  # 分给我的、我创建的、我的数字员工和小队负责的，三者任一
        conds.append(or_(
            (I.assignee_type == ACTOR_MEMBER) & (I.assignee_id == user_id),
            _involved(space_id, user_id or ""),
            _created_by_user(user_id or ""),
        ))
    elif scope is not None:
        raise _bad("scope must be all, assigned, created or involved")
    if "status" not in skip:
        if v := _csv(params.get("status")):
            conds.append(I.status.in_(v))
        if v := _csv(params.get("status_category")):
            conds.append(I.status.in_([k for k, s in statuses.items() if s.category in v]))
    if "priority" not in skip and (v := _csv(params.get("priority"))):
        conds.append(I.priority.in_(v))
    assignees = [] if "assignee" in skip else _csv(params.get("assignee"))
    if assignees:
        ors = [(I.assignee_type == t) & (I.assignee_id == i)
               for t, i in _actor_pairs(",".join(a for a in assignees if a != "none"), "assignee")]
        if "none" in assignees:
            ors.append(I.assignee_id.is_(None))
        conds.append(or_(*ors))
    if v := _csv(params.get("assignee_types")):
        conds.append(I.assignee_type.in_(v))
    if "creator" not in skip and (pairs := _actor_pairs(params.get("creator"), "creator")):
        conds.append(or_(*[(I.creator_type == t) & (I.creator_id == i) for t, i in pairs]))
    projects = [] if "project" in skip else _csv(params.get("project"))
    if projects:
        ors = [I.project_id.in_([p for p in projects if p != "none"])]
        if "none" in projects:
            ors.append(I.project_id.is_(None))
        conds.append(or_(*ors))
    if "project_status" not in skip and (v := _csv(params.get("project_status"))):
        conds.append(I.project_id.in_(select(tm.TeamProject.id).where(
            tm.TeamProject.space_id == space_id, tm.TeamProject.status.in_(v))))
    if "label" not in skip and (v := _csv(params.get("label"))):
        links = select(tm.TeamIssueLabel.issue_id)
        matches = I.id.in_(links.where(tm.TeamIssueLabel.label_id.in_([label for label in v if label != "none"])))
        conds.append(or_(matches, I.id.not_in(links)) if "none" in v else matches)
    goal_ids = _csv(params.get("goal_id"))
    if goal_ids:
        ors = [I.goal_id.in_([g for g in goal_ids if g != "none"])]
        if "none" in goal_ids:
            ors.append(I.goal_id.is_(None))
        conds.append(or_(*ors))
    parent = params.get("parent_id")
    if parent == "none":
        conds.append(I.parent_id.is_(None))
    elif parent:
        conds.extend([I.parent_id == parent, access.issue_reference(space_id, I.parent_id, principals)])
    q = (params.get("q") or "").strip()
    if q:
        ors = []
        words = q.lower().split()
        if words:
            ors.append(func.lower(I.title).contains(words[0], autoescape=True))
            for word in words[1:]:
                ors[0] = ors[0] & func.lower(I.title).contains(word, autoescape=True)
        m = re.fullmatch(r"(?:[A-Za-z0-9]+-|#)?(\d{1,9})", q)  # 位数封顶：超出 MySQL INT 的编号会让比较报错
        if m:
            ors.append(I.number == int(m.group(1)))
        conds.append(or_(*ors))
    if prop_filters := _property_filters(params):
        if "properties" not in matched:
            matched["properties"] = _property_matches(session, space_id, prop_filters)
        conds.append(I.id.in_(matched["properties"] or [""]))
    if md_filters := _metadata_filters(params):
        if "metadata" not in matched:
            matched["metadata"] = _metadata_matches(session, space_id, md_filters)
        conds.append(I.id.in_(matched["metadata"] or [""]))
    for field in ("created", "updated"):
        col = getattr(I, f"{field}_at")
        # 日期是看的人那天的本地日期：按 tz 换成 UTC 时刻再比（库里存的是 UTC 的 ...Z）
        if v := _date(params.get(f"{field}_from"), f"{field}_from"):
            conds.append(col >= _local_midnight(v, params, 0))
        if v := _date(params.get(f"{field}_to"), f"{field}_to"):
            conds.append(col < _local_midnight(v, params, 1))
    working = str(params.get("working") or "").lower() in ("1", "true")
    idle = str(params.get("idle") or "").lower() in ("1", "true")
    if working and idle:
        raise _bad("working and idle cannot be used together")
    if working or idle:
        statuses = ("running",) if working else ("queued", "dispatched", "running", "waiting_local_directory")
        active = select(tm.TeamRun.id).where(
            tm.TeamRun.space_id == space_id, tm.TeamRun.issue_id == I.id, tm.TeamRun.status.in_(statuses)).exists()
        conds.append(active if working else ~active)
    if str(params.get("subscribed") or "").lower() in ("1", "true"):
        from awb_cp.team.inbox import subscribed_issue_condition
        conds.append(subscribed_issue_condition(space_id, user_id))
    if read_states := set(_csv(params.get("read_state"))):
        # 已读状态：未读 = 我这条任务上有未读行（issue_unread），已读 = 没有。两个都选 = 不筛
        bad = read_states - {"unread", "read"}
        if bad:
            raise _bad("read_state must be unread or read")
        if user_id is None:
            raise _bad("read_state needs the viewer", "team_issue_invalid")
        unread = I.id.in_(unread_issue_ids(user_id))
        if read_states == {"unread"}:
            conds.append(unread)
        elif read_states == {"read"}:
            conds.append(~unread)
    return conds


def count_issues(session: Session, space_id: str, params: Any, *, user_id: str,
                 scope: str | None = None) -> int:
    """同一套列表筛选，直接计数，不加载任务和附属数据。"""
    filters = _filter_conds(session, space_id, params, user_id=user_id, scope=scope)
    return int(session.scalar(select(func.count()).select_from(tm.TeamIssue).where(*filters)) or 0)


def query_issues(session: Session, space_id: str, params: Any, *, user_id: str | None = None,
                 scope: str | None = None, principals: access.Principals = None) -> dict[str, Any]:
    """筛选（同一项内 OR、不同项 AND）：

    - ``status`` / ``status_category`` / ``priority``：逗号分隔
    - ``assignee``：``member:<id>,employee:<id>,squad:<id>,none``；``assignee_types``：``member,employee,squad``
    - ``creator``：``member:<id>,employee:<id>``
    - ``project``：项目 id 列表，含 ``none``；``project_status``：任务所属项目的状态
      （planned / in_progress / paused / completed / cancelled，没有项目的任务不命中）；``label``：标签 id 列表（有任一即算）
    - ``parent_id``：父任务 id，``none`` = 只要顶层
    - ``goal_id``：所属目标 id 列表，含 ``none``
    - ``q``：标题（各词都包含）或编号（``12`` / ``#12`` / ``ABC-12``）
    - ``property``：可重复，``<属性 id>:<值>``；同一属性多值 OR、不同属性 AND；值 ``__none__`` = 没填
      （照 Multica：select 比 option id，multi_select 含任一即算，checkbox 比 ``true``/``false``，数字按数值比）
    - ``property_op``：可重复，``<属性 id>:<运算符>:<值>``，和同一属性的 ``property`` 一起 OR（见 :data:`PROPERTY_OPS`）
    - ``metadata``：可重复，``key=value``，全部相等才命中（值按 JSON 解析，见 :func:`_metadata_filters`）
    - ``created_from`` / ``created_to`` / ``updated_from`` / ``updated_to``：``YYYY-MM-DD``（含两端），是 ``tz``
      （IANA 时区，带了日期就必填）里的本地日期
    - ``working=true``：只要有数字员工正在运行的（照 Multica：只算 running，排队 / 已派发不算）
    - ``subscribed=true``：我的任务或项目订阅（退订的不算；需要 ``user_id``）
    - ``my_work=true``：「我的工作」视图，分给本人或本人关联的数字员工和小队
    - ``read_state``：逗号分隔的 ``unread`` / ``read``（我的未读，见 :mod:`awb_cp.team.issue_unread`；需要 ``user_id``）；两个都要 = 不筛
    - ``archived`` = exclude（默认，不含已归档）| include | only

    排序 ``sort`` = position（默认，升序）| priority | created_at | updated_at | due_date | start_date | title | status
    | ``property:<属性 id>``（没填的排最后；select 按选项顺序），``direction`` = asc|desc；
    分页 ``limit``（默认 100，最大 500）、``offset``。返回 ``{issues, total}``，每条多带 ``child_progress {total, done}``。
    带 ``group_by`` 时按组分页，见 :func:`_grouped`。
    """
    if principals is None and user_id is not None:
        principals = access.member(user_id)
    conds = _filter_conds(session, space_id, params, user_id=user_id, scope=scope, principals=principals)
    statuses = status_map(session, space_id)
    I = tm.TeamIssue

    sort = params.get("sort") or "position"
    prop_sort = _sort_property(session, space_id, sort)
    if sort not in SORTS and prop_sort is None:
        raise _bad(f"sort must be one of {', '.join(SORTS)} or property:<id>")
    direction = (params.get("direction") or "asc").lower()
    if direction not in ("asc", "desc"):
        raise _bad("direction must be asc or desc")
    if prop_sort is not None:
        key: Any = _property_sort_key(prop_sort)
    elif sort == "priority":
        key = case(PRIORITY_INT, value=I.priority, else_=0)
        direction = {"asc": "desc", "desc": "asc"}[direction]  # 升序 = 最紧急在前
    elif sort == "status":
        order = {k: s.position for k, s in statuses.items()}
        key = case(order, value=I.status, else_=len(order)) if order else I.status
    else:
        key = getattr(I, sort)
    if sort == "position":
        direction = "asc"
    order_by: list[Any] = []
    if sort in ("due_date", "start_date") or prop_sort is not None:
        order_by.append(key.is_(None))  # 空值永远在最后
    order_by += [key.asc() if direction == "asc" else key.desc(), I.created_at.desc(), I.id.desc()]
    try:
        limit = max(1, min(int(params.get("limit") or 100), 500))
        offset = max(0, int(params.get("offset") or 0))
    except ValueError as error:
        raise _bad("limit and offset must be integers") from error
    if params.get("group_by"):
        return _grouped(session, space_id, conds, order_by, params, limit=limit, offset=offset, principals=principals)
    total = session.scalar(select(func.count()).select_from(I).where(*conds)) or 0
    rows = list(session.scalars(select(I).where(*conds).order_by(*order_by).limit(limit).offset(offset)))
    return {"issues": _list_views(session, rows, principals), "total": int(total)}


def facet_counts(session: Session, space_id: str, params: Any, *, user_id: str | None = None,
                 scope: str | None = None) -> dict[str, Any]:
    """筛选菜单每项的任务数（照 Multica issue_table_facets）：筛选参数同 :func:`query_issues`，
    每一维算数时去掉这一维自己的条件（已选「进行中」时「已完成」仍显示它的数），其余维度照常 AND。
    → ``{total, facets: {status|priority|assignee|creator|project|project_status|label: {<项>: <条数>}}}``，
    assignee / project / label 的 ``none`` = 没填；条数为 0 的项不出现。"""
    I = tm.TeamIssue
    matched: dict[str, list[str]] = {}

    def conds(skip: str) -> list[Any]:
        return _filter_conds(session, space_id, params, user_id=user_id, scope=scope, skip=(skip,), matched=matched)

    def grouped(skip: str, *cols: Any) -> list[tuple[Any, ...]]:
        return [tuple(r) for r in session.execute(select(*cols, func.count()).where(*conds(skip)).group_by(*cols))]

    facets: dict[str, dict[str, int]] = {
        "status": {k: n for k, n in grouped("status", I.status)},
        "priority": {k: n for k, n in grouped("priority", I.priority)},
        "assignee": {"none" if not i else f"{t}:{i}": n for t, i, n in grouped("assignee", I.assignee_type, I.assignee_id)},
        "creator": {f"{t}:{i}": n for t, i, n in grouped("creator", I.creator_type, I.creator_id)},
        "project": {p or "none": n for p, n in grouped("project", I.project_id)},
        "project_status": {k: n for k, n in session.execute(
            select(tm.TeamProject.status, func.count()).select_from(I)
            .join(tm.TeamProject, tm.TeamProject.id == I.project_id)
            .where(*conds("project_status")).group_by(tm.TeamProject.status))},
        "label": {k or "none": n for k, n in session.execute(
            select(tm.TeamIssueLabel.label_id, func.count()).select_from(I)
            .outerjoin(tm.TeamIssueLabel, tm.TeamIssueLabel.issue_id == I.id)
            .where(*conds("label")).group_by(tm.TeamIssueLabel.label_id))},
    }
    total = session.scalar(select(func.count()).select_from(I).where(*_filter_conds(
        session, space_id, params, user_id=user_id, scope=scope, matched=matched))) or 0
    return {"total": int(total), "facets": {d: {k: int(n) for k, n in v.items()} for d, v in facets.items()}}


def _list_views(session: Session, rows: list[tm.TeamIssue], principals: access.Principals) -> list[dict[str, Any]]:
    views = issue_views(session, rows, principals)
    progress = _child_progress(session, rows, principals)
    for view in views:
        view["child_progress"] = progress.get(view["id"], {"total": 0, "done": 0})
    return views


def _group_key(session: Session, space_id: str, by: str) -> Any:
    """分组键的 SQL 表达式（和看板 / 列表的列一致）：状态 key；负责人 ``<类型>:<id>`` / ``none``；项目 id / ``none``；
    单选属性的选项 id / ``none``（值不在选项里也算 none）。"""
    I = tm.TeamIssue
    if by == "status":
        return I.status
    if by == "assignee":
        return case((func.coalesce(I.assignee_id, "") == "", "none"), else_=I.assignee_type + ":" + I.assignee_id)
    if by == "project":
        return case((func.coalesce(I.project_id, "") == "", "none"), else_=I.project_id)
    if by.startswith("property:"):
        prop = session.get(tm.TeamProperty, by.removeprefix("property:"))
        if prop is None or prop.space_id != space_id or prop.type != "select":
            raise _bad("group_by property must be a select property of this team space", "team_property_not_found")
        options = sorted({o["id"] for o in (prop.config_json or {}).get("options", [])})
        value = I.properties_json[prop.id].as_string()
        return case((value.in_(options), value), else_="none") if options else literal("none")
    raise _bad("group_by must be status, assignee, project or property:<id>")


def _group_limits(params: Any) -> dict[str, int]:
    """``group_limit=<组键>:<条数>``（可重复）：这几组比 ``per_group`` 取得多（翻过页的组重取时不收回去）。"""
    out: dict[str, int] = {}
    for item in _param_list(params, "group_limit"):
        key, sep, raw = item.rpartition(":")
        if not sep or not key:
            raise _bad("group_limit must look like <group key>:<count>")
        try:
            out[key] = max(1, min(int(raw), 500))
        except ValueError as error:
            raise _bad("group_limit count must be an integer") from error
    return out


def _grouped(session: Session, space_id: str, conds: list[Any], order_by: list[Any], params: Any, *,
             limit: int, offset: int, principals: access.Principals) -> dict[str, Any]:
    """按组分页（照 Multica issue_table groups / rows）：计数按全量算，都在 SQL 里分组。

    - 不带 ``group``：每组按排序取前 ``per_group`` 条（默认 50，最大 500；``group_limit`` 单独给某几组更多），
      返回 ``{issues, total, groups: [{key, total}], hidden_total, hidden_statuses}``；组和隐藏状态都按各自第一条在
      排序里出现的先后排；``hidden_status`` 列的状态不进任何组，只计数
    - 带 ``group=<键>``：只翻这一组，``offset`` / ``limit``，返回 ``{issues, total}``（total 是这一组的条数）
    """
    I = tm.TeamIssue
    key = _group_key(session, space_id, str(params.get("group_by")))
    hidden = list(dict.fromkeys(_csv(params.get("hidden_status"))))
    visible = [*conds, I.status.not_in(hidden)] if hidden else list(conds)
    only = params.get("group")
    if only is not None:
        total = session.scalar(select(func.count()).select_from(I).where(*visible, key == only)) or 0
        ids = list(session.scalars(select(I.id).where(*visible, key == only).order_by(*order_by)
                                   .offset(offset).limit(limit)))
        return {"issues": _load_ordered(session, ids, principals), "total": int(total)}
    try:
        per_group = max(1, min(int(params.get("per_group") or 50), 500))
    except ValueError as error:
        raise _bad("per_group must be an integer") from error
    limits = _group_limits(params)
    sub = select(I.id.label("id"), key.label("k"), func.row_number().over(order_by=order_by).label("pos"),
                 func.row_number().over(partition_by=key, order_by=order_by).label("rn")).where(*visible).subquery()
    groups = [(k, int(n)) for k, n, _ in session.execute(
        select(sub.c.k, func.count(), func.min(sub.c.pos)).group_by(sub.c.k).order_by(func.min(sub.c.pos)))]
    cap = case(limits, value=sub.c.k, else_=per_group) if limits else per_group
    picked: dict[str, list[str]] = {k: [] for k, _ in groups}
    for issue_id, k in session.execute(select(sub.c.id, sub.c.k).where(sub.c.rn <= cap).order_by(sub.c.pos)):
        picked[k].append(issue_id)
    hidden_keys, hidden_total = [], 0
    if hidden:
        hsub = select(I.status.label("status"), func.row_number().over(order_by=order_by).label("pos")).where(
            *conds, I.status.in_(hidden)).subquery()
        for status, n, _ in session.execute(select(hsub.c.status, func.count(), func.min(hsub.c.pos))
                                            .group_by(hsub.c.status).order_by(func.min(hsub.c.pos))):
            hidden_keys.append(status)
            hidden_total += int(n)
    return {
        "issues": _load_ordered(session, [i for ids in picked.values() for i in ids], principals),
        "total": sum(n for _, n in groups),
        "groups": [{"key": k, "total": n} for k, n in groups],
        "hidden_total": hidden_total, "hidden_statuses": hidden_keys,
    }


def _load_ordered(session: Session, ids: list[str], principals: access.Principals) -> list[dict[str, Any]]:
    rows = {r.id: r for r in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.id.in_(ids)))} if ids else {}
    return _list_views(session, [rows[i] for i in ids if i in rows], principals)


def assignee_frequency(session: Session, space_id: str, user_id: str) -> list[dict[str, Any]]:
    """Multica GetAssigneeFrequency：我改负责人改成谁（assignee_changed 动态）+ 我建的任务派给谁，按次数降序。
    负责人选择器按它排序。"""
    freq: dict[tuple[str, str], int] = defaultdict(int)
    A, I = tm.TeamActivity, tm.TeamIssue
    for details in session.scalars(select(A.details_json).where(
            A.space_id == space_id, A.actor_type == ACTOR_MEMBER, A.actor_id == user_id, A.action == "assignee_changed",
            access.issue_reference(space_id, A.issue_id, access.member(user_id)))):
        details = details or {}
        if details.get("to_type") and details.get("to_id"):
            freq[(details["to_type"], details["to_id"])] += 1
    for a_type, a_id, n in session.execute(select(I.assignee_type, I.assignee_id, func.count()).where(
            I.space_id == space_id, I.creator_type == ACTOR_MEMBER, I.creator_id == user_id,
            I.assignee_id.is_not(None), access.project_reference(space_id, I.project_id, access.member(user_id)))
            .group_by(I.assignee_type, I.assignee_id)):
        freq[(a_type, a_id)] += int(n)
    return [{"assignee_type": t, "assignee_id": i, "frequency": n}
            for (t, i), n in sorted(freq.items(), key=lambda kv: -kv[1])]


def _param_list(params: Any, name: str) -> list[str]:
    raw = params.getlist(name) if hasattr(params, "getlist") else params.get(name)
    return [raw] if isinstance(raw, str) else [str(x) for x in raw or []]


def _metadata_filters(params: Any) -> dict[str, Any]:
    """``metadata``：可重复，``key=value``（值按 JSON 解析：true/false → 布尔、数字 → 数，其余当字符串；
    ``"42"`` 强制字符串），全部相等才命中（Multica ``metadata @>``）。"""
    out: dict[str, Any] = {}
    for item in _param_list(params, "metadata"):
        key, sep, raw = item.partition("=")
        if not sep or not key.strip():
            raise _bad("metadata filters must look like key=value")
        try:
            out[key.strip()] = json_codec.loads(raw)
        except ValueError:
            out[key.strip()] = raw
    return out


def _metadata_matches(session: Session, space_id: str, filters: dict[str, Any]) -> list[str]:
    # ponytail: 在 Python 里筛有 metadata 的任务（metadata 每条最多 50 键 / 8KB），库太大时改 JSON 列上的 SQL 过滤
    rows = session.execute(select(tm.TeamIssue.id, tm.TeamIssue.metadata_json).where(
        tm.TeamIssue.space_id == space_id))
    return [i for i, md in rows if isinstance(md, dict)
            and all(k in md and type(md[k]) is type(v) and md[k] == v for k, v in filters.items())]


def _property_filters(params: Any) -> dict[str, list[Any]]:
    out: dict[str, list[Any]] = defaultdict(list)
    for item in _param_list(params, "property"):
        prop_id, sep, value = item.partition(":")
        if not sep or not prop_id:
            raise _bad("property filters must look like <property id>:<value>")
        out[prop_id].append(value)
    for item in _param_list(params, "property_op"):
        parts = item.split(":", 2)
        if len(parts) != 3 or not parts[0]:
            raise _bad("property_op filters must look like <property id>:<op>:<value>")
        out[parts[0]].append(_property_op(parts[1], parts[2]))
    return out


def _property_op(op: str, value: str) -> dict[str, Any]:
    """校验一个运算符筛选（照 Multica validatePropertyFilterOperator）。"""
    if op not in PROPERTY_OPS:
        raise _bad(f"property filter op {op!r} is not supported")
    if not value:
        raise _bad("property filter operator values cannot be empty")
    if op in ("gt", "gte", "lt", "lte"):
        try:
            bound = float(value)
        except ValueError:
            bound = float("nan")
        if bound != bound or bound in (float("inf"), float("-inf")):
            raise _bad(f"property filter op {op!r} requires a finite number")
        return {"op": op, "value": bound}
    if op in ("before", "after"):
        _date(value, "property filter")
    return {"op": op, "value": value}


def _operator_matches(value: Any, op: str, bound: Any) -> bool:
    """照 Multica issueValueMatchesOperator：contains 只比字符串（不分大小写），比大小只比数字，before / after 按字符串比日期。"""
    if op == "contains":
        return isinstance(value, str) and bound.lower() in value.lower()
    if op in ("gt", "gte", "lt", "lte"):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return False
        return {"gt": value > bound, "gte": value >= bound, "lt": value < bound, "lte": value <= bound}[op]
    return isinstance(value, str) and (value < bound if op == "before" else value > bound)


def property_value_matches(value: Any, wanted: Any) -> bool:
    """一个已填的属性值是否命中筛选值（照 Multica issueMatchesPropertyFilters）：字符串是等值，``{op, value}`` 是运算符。"""
    if isinstance(wanted, dict):
        return _operator_matches(value, wanted["op"], wanted["value"])
    if wanted == NO_PROPERTY_VALUE:
        return False
    if isinstance(value, bool):
        return wanted == str(value).lower()
    if isinstance(value, (int, float)):
        try:
            return float(wanted) == value
        except ValueError:
            return False
    if isinstance(value, list):
        return wanted in value
    return wanted == value


def _property_matches(session: Session, space_id: str, filters: dict[str, list[Any]]) -> list[str]:
    """命中全部属性筛选的任务 id。
    ponytail: 在 Python 里扫一遍团队空间的任务属性；任务量到数万再换成 JSON 索引查询。"""
    out = []
    for issue_id, props in session.execute(
            select(tm.TeamIssue.id, tm.TeamIssue.properties_json).where(tm.TeamIssue.space_id == space_id)):
        props = props or {}
        if all((NO_PROPERTY_VALUE in wanted) if pid not in props
               else any(property_value_matches(props[pid], w) for w in wanted)
               for pid, wanted in filters.items()):
            out.append(issue_id)
    return out


def _sort_property(session: Session, space_id: str, sort: str) -> tm.TeamProperty | None:
    if not sort.startswith("property:"):
        return None
    prop = session.get(tm.TeamProperty, sort.removeprefix("property:"))
    if prop is None or prop.space_id != space_id:
        raise _bad("sort property not found in this team space", "team_property_not_found")
    return prop


def _property_sort_key(prop: tm.TeamProperty) -> Any:
    value = tm.TeamIssue.properties_json[prop.id]
    if prop.type == "number":
        return value.as_float()
    if prop.type == "checkbox":
        return value.as_boolean()
    if prop.type == "select":
        options = [o["id"] for o in (prop.config_json or {}).get("options", [])]
        return case({oid: i for i, oid in enumerate(options)}, value=value.as_string(), else_=None) \
            if options else value.as_string()
    return value.as_string()


def _child_progress(session: Session, issues: list[tm.TeamIssue], principals: access.Principals = None) -> dict[str, dict[str, int]]:
    """子任务进度：total、done（到达 done 类或 closed 类状态）。"""
    if not issues:
        return {}
    closed = [k for k, s in status_map(session, issues[0].space_id).items()
              if s.category in (CATEGORY_DONE, CATEGORY_CLOSED)]
    closed += [k for k, c in BUILTIN_CATEGORY.items() if c in (CATEGORY_DONE, CATEGORY_CLOSED) and k not in closed]
    C = tm.TeamIssue
    rows = session.execute(
        select(C.parent_id, func.count(), func.sum(case((C.status.in_(closed), 1), else_=0)))
        .where(C.parent_id.in_([i.id for i in issues]),
               access.project_reference(issues[0].space_id, C.project_id, principals)).group_by(C.parent_id))
    return {pid: {"total": int(total), "done": int(done or 0)} for pid, total, done in rows}


def children(session: Session, issue: tm.TeamIssue, principals: access.Principals = None) -> dict[str, Any]:
    """子任务，按阶段分组（阶段升序，未分阶段的在最后）；closed = 到达 done 类或 closed 类状态的个数。"""
    rows = list(session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.parent_id == issue.id,
                                access.project_reference(issue.space_id, tm.TeamIssue.project_id, principals))
                                .order_by(tm.TeamIssue.stage.is_(None), tm.TeamIssue.stage, tm.TeamIssue.position,
                                          tm.TeamIssue.created_at)))
    statuses = status_map(session, issue.space_id)
    groups: dict[int | None, dict[str, Any]] = {}
    for child in rows:
        g = groups.setdefault(child.stage, {"stage": child.stage, "issue_ids": [], "total": 0, "closed": 0})
        g["issue_ids"].append(child.id)
        g["total"] += 1
        st = statuses.get(child.status)
        if (st.category if st else BUILTIN_CATEGORY.get(child.status)) in (CATEGORY_DONE, CATEGORY_CLOSED):
            g["closed"] += 1
    return {"issues": issue_views(session, rows, principals), "groups": list(groups.values())}


# ---------------------------------------------------------------------------
# 批量
# ---------------------------------------------------------------------------

BATCH_FIELDS = ("status", "priority", "assignee_type", "assignee_id", "project_id", "parent_id",
                "start_date", "due_date", "stage", "properties", "label_ids", "add_label_ids", "remove_label_ids")


def _batch_ids(issue_ids: Any) -> list[str]:
    if not isinstance(issue_ids, list) or not issue_ids:
        raise _bad("issue_ids must be a non-empty array")
    if len(issue_ids) > MAX_BATCH:
        raise _bad(f"at most {MAX_BATCH} issues per batch")
    return list(dict.fromkeys(map(str, issue_ids)))


def batch_update(
    session: Session, ctx: TeamContext, space_id: str, issue_ids: Any, fields: Any, *, actor_type: str,
    actor_id: str, suppress_run: bool = False, run_id: str | None = None, validate_only: bool = False,
) -> dict[str, Any]:
    """逐条按任务写入规则校验，返回成功或失败结果及派发状态。"""
    ids = _batch_ids(issue_ids)
    if not isinstance(fields, dict):
        raise _bad("fields must be an object")
    plain = {k: fields[k] for k in BATCH_FIELDS if k in fields}
    if not plain:
        return {"updated": 0, "unchanged": 0, "results": []}
    if "status" in plain:
        plain["status"] = _status_key(session, space_id, plain["status"])
    if "priority" in plain:
        _priority(plain["priority"])
    label_delta = any(key in plain for key in ("add_label_ids", "remove_label_ids"))
    if label_delta and "label_ids" in plain:
        raise _bad("label_ids cannot be combined with add_label_ids or remove_label_ids")
    add = plain.pop("add_label_ids", [])
    remove = plain.pop("remove_label_ids", [])
    for values in (add, remove):
        if not isinstance(values, list) or not all(isinstance(value, str) for value in values):
            raise _bad("label edits must be arrays of label IDs")
    if set(add).intersection(remove):
        raise _bad("the same label cannot be added and removed in one edit")
    if not validate_only and plain.keys() & (_ISSUE_WRITE_LOCK_FIELDS | {"status"}):
        _lock_stage_write(session, space_id, plain.get("project_id"))
    results = []
    for issue_id in ids:
        try:
            with session.begin_nested():
                issue = get_issue(session, issue_id, space_id)
                access.require_issue(session, issue, access.for_actor(session, actor_type, actor_id, run_id))
                patch = dict(plain)
                if label_delta:
                    current = session.scalars(select(tm.TeamIssueLabel.label_id)
                                              .where(tm.TeamIssueLabel.issue_id == issue_id)).all()
                    removed = set(remove)
                    patch["label_ids"] = list(dict.fromkeys(label for label in [*current, *add] if label not in removed))
                outcomes: list[Any] = []
                revision = issue.revision
                if validate_only:
                    with session.begin_nested() as check:
                        _workflow_hook(session, ctx, issue, patch, is_create=False, actor_type=actor_type,
                                       actor_id=actor_id, run_id=run_id, preview=True)
                        labels = patch.pop("label_ids", None)
                        goal_changed = _goal_hook(session, ctx, issue, patch, is_create=False, actor_type=actor_type,
                                                  actor_id=actor_id, run_id=run_id)
                        changes = _apply_fields(session, issue, patch, actor_type=actor_type, actor_id=actor_id, run_id=run_id,
                                                preview=True)
                        labels_changed = labels is not None and _set_labels(session, issue, labels)
                        changed = bool(changes or goal_changed or labels_changed)
                        check.rollback()
                else:
                    saved = update_issue(session, ctx, issue_id, actor_type=actor_type, actor_id=actor_id, fields=patch,
                                         suppress_run=suppress_run, run_id=run_id, outcomes=outcomes)
                    changed = saved.revision != revision
            results.append({"issue_id": issue_id, "updated": changed, "outcome": "updated" if changed else "unchanged",
                            "trigger_outcomes": outcomes})
        except TeamError as error:
            results.append({"issue_id": issue_id, "updated": False, "outcome": "skipped", "code": error.code,
                            "message": error.message})
    return {"updated": sum(row["updated"] for row in results),
            "unchanged": sum(row["outcome"] == "unchanged" for row in results), "results": results,
            **({"validated_only": True} if validate_only else {})}


def batch_delete(session: Session, ctx: TeamContext, space_id: str, issue_ids: Any, *, actor_type: str,
                 actor_id: str) -> dict[str, Any]:
    ids = _batch_ids(issue_ids)
    # 整批校验权限，避免已删除其中一部分后才发现调用者缺少权限。
    for issue in (session.get(tm.TeamIssue, issue_id) for issue_id in ids):
        if issue is not None and issue.space_id == space_id and access.allows(
                session, space_id, issue.project_id, access.for_actor(session, actor_type, actor_id)):
            _forbid_delete(session, issue, actor_type, actor_id)
    results = []
    for issue_id in ids:
        try:
            with session.begin_nested():
                get_issue(session, issue_id, space_id)
                delete_issue(session, ctx, issue_id, actor_type=actor_type, actor_id=actor_id)
        except TeamError as error:
            results.append({"issue_id": issue_id, "outcome": "skipped", "code": error.code, "message": error.message})
        else:
            results.append({"issue_id": issue_id, "outcome": "deleted"})
    return {"deleted": sum(row["outcome"] == "deleted" for row in results), "results": results}


# ---------------------------------------------------------------------------
# 标签、属性
# ---------------------------------------------------------------------------


def _label_name(value: Any, limit: int = 64) -> str:
    name = str(value or "").strip()
    if not name or len(name) > limit:
        raise _bad(f"name is required (at most {limit} characters)", "team_label_invalid")
    return name


def _label_name_taken(session: Session, space_id: str, name: str, exclude: str | None = None,
                      resource_type: str = "issue") -> bool:
    q = select(tm.TeamLabel.id).where(tm.TeamLabel.space_id == space_id, tm.TeamLabel.resource_type == resource_type,
                                      func.lower(tm.TeamLabel.name) == name.lower())
    if exclude:
        q = q.where(tm.TeamLabel.id != exclude)
    return session.scalar(q) is not None


def get_label(session: Session, label_id: str, space_id: str | None = None) -> tm.TeamLabel:
    row = session.get(tm.TeamLabel, label_id) if label_id else None
    if row is None or (space_id is not None and row.space_id != space_id):
        raise TeamNotFound("label not found", "team_label_not_found")
    return row


def create_label(session: Session, ctx: TeamContext, *, space_id: str, actor_type: str, actor_id: str,
                 fields: dict[str, Any]) -> tm.TeamLabel:
    """新建标签（任何成员，照 Multica）。fields：name、color（#rrggbb）、description?、resource_type?（issue|skill，
    默认 issue）；同类同名（不分大小写）409。"""
    name = _label_name(fields.get("name"))
    resource_type = fields.get("resource_type") or "issue"
    if resource_type not in LABEL_RESOURCE_TYPES:
        raise _bad("resource_type must be issue or skill", "team_label_invalid")
    if _label_name_taken(session, space_id, name, resource_type=resource_type):
        raise TeamConflict("a label with that name already exists", "team_label_exists")
    now = iso()
    row = tm.TeamLabel(id=new_id("tlbl"), space_id=space_id, resource_type=resource_type, name=name,
                       color=_color(fields.get("color")),
                       description=check_len(str(fields.get("description") or "").strip(), "description", 256,
                                             "team_label_invalid"),
                       created_at=now, updated_at=now)
    session.add(row)
    publish(session, "label:created", {"label": label_view(row)}, space_id=space_id,
            actor_type=actor_type, actor_id=actor_id)
    return row


def update_label(session: Session, ctx: TeamContext, label_id: str, *, actor_type: str, actor_id: str,
                 fields: dict[str, Any]) -> tm.TeamLabel:
    row = get_label(session, label_id)
    if "name" in fields:
        name = _label_name(fields["name"])
        if _label_name_taken(session, row.space_id, name, exclude=row.id, resource_type=row.resource_type or "issue"):
            raise TeamConflict("a label with that name already exists", "team_label_exists")
        row.name = name
    if "color" in fields:
        row.color = _color(fields["color"])
    if "description" in fields:
        row.description = check_len(str(fields["description"] or "").strip(), "description", 256,
                                    "team_label_invalid")
    row.updated_at = iso()
    publish(session, "label:updated", {"label": label_view(row)}, space_id=row.space_id,
            actor_type=actor_type, actor_id=actor_id)
    return row


def delete_label(session: Session, ctx: TeamContext, label_id: str, *, actor_type: str, actor_id: str) -> None:
    """删标签并从所有任务 / skill 上摘掉。"""
    row = get_label(session, label_id)
    session.execute(delete(tm.TeamIssueLabel).where(tm.TeamIssueLabel.label_id == label_id))
    session.execute(delete(tm.TeamSkillLabel).where(tm.TeamSkillLabel.label_id == label_id))
    session.delete(row)
    publish(session, "label:deleted", {"label_id": label_id}, space_id=row.space_id,
            actor_type=actor_type, actor_id=actor_id)


def _property_config(prop_type: str, config: Any) -> dict[str, Any]:
    options = (config or {}).get("options") if isinstance(config, dict) else None
    if prop_type not in ("select", "multi_select"):
        if options:
            raise _bad(f"type {prop_type!r} does not accept options", "team_property_invalid")
        return {}
    if not isinstance(options, list) or not options or len(options) > 200:  # 照 Multica #9712
        raise _bad("select properties need 1 to 200 options", "team_property_invalid")
    out, names, ids = [], set(), set()
    for opt in options:
        if not isinstance(opt, dict):
            raise _bad("options must be objects {id?, name, color}", "team_property_invalid")
        name = _label_name(opt.get("name"))
        oid = str(opt.get("id") or new_id("topt"))
        if name.lower() in names or oid in ids:
            raise _bad(f"duplicate option {name!r}", "team_property_invalid")
        names.add(name.lower())
        ids.add(oid)
        out.append({"id": oid, "name": name, "color": _color(opt.get("color") or "#6b7280")})
    return {"options": out}


def new_property(session: Session, space_id: str, body: dict[str, Any], *, actor_type: str,
                 actor_id: str) -> tm.TeamProperty:
    """建属性定义；权限（owner / admin）由调用方判。"""
    prop_type = str(body.get("type") or "")
    if prop_type not in PROPERTY_TYPES:
        raise _bad(f"type must be one of {', '.join(PROPERTY_TYPES)}", "team_property_invalid")
    active = session.scalar(select(func.count()).select_from(tm.TeamProperty).where(
        tm.TeamProperty.space_id == space_id, tm.TeamProperty.archived_at.is_(None))) or 0
    if active >= MAX_ACTIVE_PROPERTIES:
        raise TeamConflict(f"a team space can have at most {MAX_ACTIVE_PROPERTIES} active properties",
                           "team_property_limit")
    top = session.scalar(select(func.max(tm.TeamProperty.position)).where(tm.TeamProperty.space_id == space_id))
    row = tm.TeamProperty(
        id=new_id("tprop"), space_id=space_id, name=_label_name(body.get("name"), 32), type=prop_type,
        description=check_len(str(body.get("description") or "").strip(), "description", 256,
                              "team_property_invalid"),
        config_json=_property_config(prop_type, body.get("config")),
        position=float(top or 0) + 1, created_at=iso(),
    )
    session.add(row)
    publish(session, "property:created", {"property": property_view(row)}, space_id=space_id,
            actor_type=actor_type, actor_id=actor_id)
    return row


def edit_property(session: Session, row: tm.TeamProperty, body: dict[str, Any], *, actor_type: str,
                  actor_id: str) -> None:
    """改名、描述、选项、位置、归档（``archived: true|false``）；类型不能改。权限由调用方判。"""
    if "name" in body:
        row.name = _label_name(body["name"], 32)
    if "description" in body:
        row.description = check_len(str(body["description"] or "").strip(), "description", 256,
                                    "team_property_invalid")
    if "config" in body:
        config = _property_config(row.type, body["config"])
        removed = {o["id"] for o in (row.config_json or {}).get("options", [])} - \
            {o["id"] for o in config.get("options", [])}
        if removed:
            for props in session.scalars(select(tm.TeamIssue.properties_json).where(
                    tm.TeamIssue.space_id == row.space_id)):
                value = (props or {}).get(row.id)
                # 多选的值是 list（不能直接 in set）；脏数据里不可哈希的元素跳过
                used = removed & {v for v in value if isinstance(v, str)} if isinstance(value, list) else \
                    isinstance(value, str) and value in removed
                if used:
                    raise TeamConflict("an option being removed is still used by issues",
                                       "team_property_option_in_use")
        row.config_json = config
    if "position" in body:
        row.position = parse_position(body["position"])
    if "archived" in body:
        row.archived_at = iso() if body["archived"] else None
    publish(session, "property:updated", {"property": property_view(row)}, space_id=row.space_id,
            actor_type=actor_type, actor_id=actor_id)


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def _issue_body(body: dict[str, Any]) -> dict[str, Any]:
    return {k: body[k] for k in ISSUE_FIELDS if k in body}


def register(router: APIRouter, ctx: TeamContext) -> None:
    ctx.services["issues"] = sys.modules[__name__]
    ctx.jobs.add_deadline("team-issue-auto-archive", lambda: _run_auto_archive(ctx), threaded=True)

    def reschedule_archive(session: Session, issue: tm.TeamIssue, **_: Any) -> None:
        space = session.get(tm.TeamSpace, issue.space_id)
        if space is not None and (space.settings_json or {}).get("auto_archive_days"):
            wake_job(session, "team-issue-auto-archive")

    ctx.bus.on("issue.created", reschedule_archive)
    ctx.bus.on("issue.updated", reschedule_archive)
    ctx.bus.on("issue.created", lambda session, **kw: _on_issue_created_unblock(ctx, session, **kw))
    ctx.bus.on("issue.updated", lambda session, **kw: _on_issue_updated_unblock(ctx, session, **kw))
    current_user = user_dependency(ctx)

    # ---- 任务 ----

    async def list_request_received() -> float:
        # 依赖在异步入口记录时间，先于鉴权和同步处理器排队。
        return perf_counter()

    @router.get("/v1/spaces/{space_id}/issues")
    def list_issues(space_id: str, request: Request, received: float = Depends(list_request_received),
                    user: dict = Depends(current_user)) -> JSONResponse:
        entered = perf_counter()
        request_id = new_id("req")
        sql_seconds = 0.0
        sql_count = 0
        sql_started = 0.0

        def before_sql(*_: Any) -> None:
            nonlocal sql_started, sql_count
            sql_started = perf_counter()
            sql_count += 1

        def after_sql(*_: Any) -> None:
            nonlocal sql_seconds
            sql_seconds += perf_counter() - sql_started

        with ctx.session() as session:
            connection = session.connection()
            checked_out = perf_counter()
            event.listen(connection, "before_cursor_execute", before_sql)
            event.listen(connection, "after_cursor_execute", after_sql)
            try:
                require_member(session, space_id, user["id"])
                result = query_issues(session, space_id, request.query_params, user_id=user["id"])
            finally:
                event.remove(connection, "before_cursor_execute", before_sql)
                event.remove(connection, "after_cursor_execute", after_sql)
        assembled = perf_counter()
        response = JSONResponse(ok(result), headers={"X-Request-ID": request_id})
        finished = perf_counter()
        if finished - received >= ISSUE_LIST_SLOW_SEC:
            log.warning(
                "slow team issue list request_id=%s total_ms=%.1f before_handler_ms=%.1f checkout_ms=%.1f "
                "sql_ms=%.1f sql_count=%d assembly_ms=%.1f json_ms=%.1f",
                request_id, (finished - received) * 1000, (entered - received) * 1000,
                (checked_out - entered) * 1000, sql_seconds * 1000, sql_count,
                (assembled - checked_out - sql_seconds) * 1000, (finished - assembled) * 1000,
            )
        return response

    @router.get("/v1/spaces/{space_id}/issues/facets")
    def issue_facets(space_id: str, request: Request, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(facet_counts(session, space_id, request.query_params, user_id=user["id"],
                                   scope=request.query_params.get("scope")))

    @router.get("/v1/spaces/{space_id}/my-issues")
    def my_issues(space_id: str, request: Request, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            scope = request.query_params.get("scope") or "assigned"
            return ok(query_issues(session, space_id, request.query_params, user_id=user["id"], scope=scope))

    @router.get("/v1/spaces/{space_id}/assignee-frequency")
    def assignee_frequency_route(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(assignee_frequency(session, space_id, user["id"]))

    @router.post("/v1/spaces/{space_id}/issues")
    def create_issue_route(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                           user: dict = Depends(current_user)):
        outcomes: list[Any] = []
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            allow_duplicate = body.get("allow_duplicate", False)
            if not isinstance(allow_duplicate, bool):
                raise _bad("allow_duplicate must be true or false")
            issue = create_issue(session, ctx, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                                 fields=_issue_body(body), allow_duplicate=allow_duplicate,
                                 suppress_run=bool(body.get("suppress_run")), outcomes=outcomes)
            return ok({**issue_detail(session, issue, access.member(user["id"])), "trigger_outcomes": outcomes})

    @router.post("/v1/spaces/{space_id}/issues/quick-create", status_code=202)
    def quick_create_route(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                           user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok({"run_id": quick_create(session, ctx, space_id, user["id"], body)})

    @router.post("/v1/spaces/{space_id}/issues/batch")
    def batch_update_route(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                           user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(batch_update(session, ctx, space_id, body.get("issue_ids"), body.get("fields"),
                                   actor_type=ACTOR_MEMBER, actor_id=user["id"],
                                   suppress_run=bool(body.get("suppress_run")), validate_only=body.get("validate_only") is True))

    @router.post("/v1/spaces/{space_id}/issues/batch-delete")
    def batch_delete_route(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                           user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(batch_delete(session, ctx, space_id, body.get("issue_ids"), actor_type=ACTOR_MEMBER,
                                   actor_id=user["id"]))

    @router.get("/v1/issues/{issue_id}")
    def get_issue_route(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            view = issue_detail(session, issue, access.member(user["id"]))
            view["unread"] = session.get(tm.TeamIssueUnread, (user["id"], issue.id)) is not None
            # 从评论创建的子任务：来源快照和捕获后的变化（Multica 只在详情里给）
            source_context = ctx.services["source_context"].detail(session, issue, access.member(user["id"]))
            if source_context:
                view["source_context"] = source_context
            return ok(view)

    @router.patch("/v1/issues/{issue_id}")
    def update_issue_route(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                           user: dict = Depends(current_user)):
        outcomes: list[Any] = []
        with ctx.session() as session:
            load_issue_for_user(session, issue_id, user["id"])
            fields = _issue_body(body)
            if "duplicate_of_issue_id" in body:
                fields["duplicate_of_issue_id"] = body["duplicate_of_issue_id"]
            issue = update_issue(session, ctx, issue_id, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                                 fields=fields, suppress_run=bool(body.get("suppress_run")),
                                 outcomes=outcomes, expected_revision=body.get("expected_revision"),
                                 stop_previous_assignee_runs=bool(body.get("stop_previous_assignee_runs")))
            return ok({**issue_detail(session, issue, access.member(user["id"])), "trigger_outcomes": outcomes})

    @router.delete("/v1/issues/{issue_id}")
    def delete_issue_route(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            load_issue_for_user(session, issue_id, user["id"])
            delete_issue(session, ctx, issue_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"deleted": True})

    def _metadata_result(issue: tm.TeamIssue) -> dict[str, Any]:
        return {"metadata": issue.metadata_json or {}, "issue_revision": int(issue.revision)}

    @router.get("/v1/issues/{issue_id}/metadata")
    def get_metadata(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            return ok(_metadata_result(issue))

    @router.put("/v1/issues/{issue_id}/metadata/{key}")
    def put_metadata(issue_id: str, key: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            load_issue_for_user(session, issue_id, user["id"])
            return ok(_metadata_result(set_metadata(session, ctx, issue_id, key, body.get("value"),
                                                    actor_type=ACTOR_MEMBER, actor_id=user["id"])))

    @router.delete("/v1/issues/{issue_id}/metadata/{key}")
    def delete_metadata(issue_id: str, key: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            load_issue_for_user(session, issue_id, user["id"])
            return ok(_metadata_result(set_metadata(session, ctx, issue_id, key, delete=True,
                                                    actor_type=ACTOR_MEMBER, actor_id=user["id"])))

    @router.get("/v1/issues/{issue_id}/children")
    def list_children(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            return ok(children(session, issue, access.member(user["id"])))

    @router.post("/v1/issues/{issue_id}/labels")
    def attach_label(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            current = _snapshot(session, issue)["labels"]
            issue = update_issue(session, ctx, issue_id, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                                 fields={"label_ids": [*current, str(body.get("label_id") or "")]})
            return ok(issue_view(session, issue))

    @router.delete("/v1/issues/{issue_id}/labels/{label_id}")
    def detach_label(issue_id: str, label_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            current = _snapshot(session, issue)["labels"]
            issue = update_issue(session, ctx, issue_id, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                                 fields={"label_ids": [x for x in current if x != label_id]})
            return ok(issue_view(session, issue))

    @router.delete("/v1/attachments/{attachment_id}")
    def delete_attachment_route(attachment_id: str, user: dict = Depends(current_user)):
        """照 Multica DeleteAttachment：上传者本人或 owner/admin。"""
        with ctx.session() as session:
            att = session.get(tm.TeamAttachment, attachment_id)
            if att is None or not att.issue_id:
                raise TeamNotFound("attachment not found", "team_attachment_not_found")
            issue, _ = load_issue_for_user(session, att.issue_id, user["id"])
            own = att.uploader_type == ACTOR_MEMBER and att.uploader_id == user["id"]
            if not own and member_role(session, issue.space_id, user["id"]) not in (ROLE_OWNER, ROLE_ADMIN):
                raise TeamForbidden("only the uploader or an admin can delete this attachment",
                                    "team_attachment_forbidden")
            comment_id = att.comment_id
            detach_attachment(session, ctx, att, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            issue.revision = int(issue.revision) + 1
            issue.updated_at = issue.last_activity_at = iso()
            comment = session.get(tm.TeamComment, comment_id) if comment_id else None
            if comment is not None:
                publish(session, "comment:updated", {
                    "comment": ctx.services["comments"].comment_view(session, comment), "issue_id": issue.id,
                    "issue_revision": int(issue.revision), "issue_last_activity_at": issue.last_activity_at},
                    space_id=issue.space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            else:
                publish(session, "issue:updated", {"issue": issue_view(session, issue),
                                                   "issue_revision": int(issue.revision), "changes": ["attachments"]},
                        space_id=issue.space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"deleted": True})

    # ---- 状态库（只读）----

    @router.get("/v1/spaces/{space_id}/statuses")
    def list_statuses(space_id: str, request: Request, user: dict = Depends(current_user)):
        from awb_cp.team.workflows import list_statuses_for

        with ctx.session() as session:
            include_archived = request.query_params.get("include_archived") == "true"
            return ok(list_statuses_for(session, space_id, user["id"], include_archived=include_archived))

    # ---- 标签 ----

    @router.get("/v1/spaces/{space_id}/labels")
    def list_labels(space_id: str, request: Request, user: dict = Depends(current_user)):
        resource_type = request.query_params.get("resource_type") or "issue"
        if resource_type not in LABEL_RESOURCE_TYPES:
            raise _bad("resource_type must be issue or skill", "team_label_invalid")
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            rows = list(session.scalars(select(tm.TeamLabel).where(tm.TeamLabel.space_id == space_id,
                                                                    tm.TeamLabel.resource_type == resource_type)
                                        .order_by(tm.TeamLabel.name)))
            # usage_count：这个标签现在挂在几个任务 / Skill 上（照 Multica ListLabels），删除确认和管理页都读它
            join = tm.TeamIssueLabel if resource_type == "issue" else tm.TeamSkillLabel
            usage = select(join.label_id, func.count()).where(join.label_id.in_([r.id for r in rows]))
            if resource_type == "issue":
                usage = usage.where(access.issue_reference(space_id, tm.TeamIssueLabel.issue_id, access.member(user["id"])))
            used = dict(session.execute(usage.group_by(join.label_id)).all()) if rows else {}
            return ok([{**label_view(r), "usage_count": int(used.get(r.id, 0))} for r in rows])

    @router.post("/v1/spaces/{space_id}/labels")
    def create_label_route(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                           user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            row = create_label(session, ctx, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                               fields=body)
            return ok(label_view(row))

    @router.patch("/v1/labels/{label_id}")
    def update_label_route(label_id: str, body: dict[str, Any] = Body(default_factory=dict),
                           user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, get_label(session, label_id).space_id, user["id"])
            row = update_label(session, ctx, label_id, actor_type=ACTOR_MEMBER, actor_id=user["id"], fields=body)
            return ok(label_view(row))

    @router.delete("/v1/labels/{label_id}")
    def delete_label_route(label_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, get_label(session, label_id).space_id, user["id"])
            delete_label(session, ctx, label_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"deleted": True})

    # ---- 自定义属性（定义；值走任务的 properties）----

    @router.get("/v1/spaces/{space_id}/properties")
    def list_properties(space_id: str, request: Request, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            q = select(tm.TeamProperty).where(tm.TeamProperty.space_id == space_id,
                                              tm.TeamProperty.deleted_at.is_(None))
            if request.query_params.get("include_archived") != "true":
                q = q.where(tm.TeamProperty.archived_at.is_(None))
            rows = session.scalars(q.order_by(tm.TeamProperty.position, tm.TeamProperty.created_at))
            return ok([property_view(r) for r in rows])

    @router.post("/v1/spaces/{space_id}/properties")
    def create_property(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
            row = new_property(session, space_id, body, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(property_view(row))

    @router.patch("/v1/properties/{property_id}")
    def update_property(property_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        """改名、描述、选项、位置、归档（``archived: true|false``）；类型不能改。"""
        with ctx.session() as session:
            row = session.get(tm.TeamProperty, property_id)
            if row is None or row.deleted_at:
                raise TeamNotFound("property not found", "team_property_not_found")
            require_admin(session, row.space_id, user["id"])
            edit_property(session, row, body, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(property_view(row))

    @router.delete("/v1/properties/{property_id}")
    def delete_property(property_id: str, user: dict = Depends(current_user)):
        """删除定义（Kwork 加的，Multica 只有归档）：打删除标记，任务上存的值不动，界面不再显示。"""
        with ctx.session() as session:
            row = session.get(tm.TeamProperty, property_id)
            if row is None or row.deleted_at:
                raise TeamNotFound("property not found", "team_property_not_found")
            require_admin(session, row.space_id, user["id"])
            row.deleted_at = iso()
            row.archived_at = row.archived_at or row.deleted_at
            publish(session, "property:deleted", {"property": property_view(row)}, space_id=row.space_id,
                    actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"id": row.id, "deleted": True})
