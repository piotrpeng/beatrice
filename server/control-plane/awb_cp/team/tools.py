"""第 7 项：数字员工回写任务的 MCP 工具（Multica 的 ``multica`` CLI 换成 ``call_tool``）。

命名照契约第 8 节：CLI 命令路径用下划线连起来，``agent`` → ``employee``、``workspace`` → ``space``；
``--foo-bar`` → ``foo_bar``，``--content*`` / ``--description*`` 统一成字符串，任务 id 收 ``S-12`` 编号与内部 id。

- 身份只来自运行令牌（``ident``）；参数里多给任何字段都按 INVALID_ARGS 拒绝
- 读取限定在 ``ident.space_id`` 内，别的团队空间的对象一律当不存在
- 写入走各项的服务函数，actor = (``employee``, ident.employee_id)，``run_id`` = ident.run_id；
  Access（分配、@ 别的数字员工会不会起运行）由服务函数和第 9 项按运行的最上游的人判
- 要以「人」的权限判的地方（管理别的数字员工、删项目），照 Multica 用令牌背后的人 = 数字员工的所有者
- skill / squad / autopilot / wakeup / chat 类由对应项自己注册
"""

from __future__ import annotations

import base64
import binascii
import mimetypes
import re
from typing import Any, Callable

from fastapi import APIRouter
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from awb_common.avatar import AvatarTooLarge, check_image_data_url
from awb_common.git_url import same_git_repository
from awb_common.objectstore import ObjectNotFound
from awb_cp import models as cm
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.kwork import is_kwork
from awb_cp.team.blobs import blob_view, read_blob, save_blob
from awb_cp.team.core import (
    ordered_runs,
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ROLE_ADMIN,
    ROLE_OWNER,
    RunIdentity,
    USER_KIND_HUMAN,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    can_manage_employee,
    can_view_employee,
    display_name,
    member_role,
    preload_kept,
)
from awb_cp.team.employees import MAX_INSTRUCTIONS
from awb_cp.team.issue_views import (create_saved_view, delete_saved_view, issue_views_for,
                                     update_saved_view, view_query_params)
from awb_cp.team.issues import PROPERTY_TYPES
from awb_cp.team.pricing import run_cost
from awb_cp.team import quick_actions as qa_tools
from awb_cp.team.statuses import CATEGORIES
from awb_cp.team.workflows import ICONS

#: 附件经工具上下行的上限（MCP → 节点回环 → 控制面都是一个 JSON 请求）
MAX_TOOL_BYTES = 20 * 1024 * 1024
#: 评论 summary 模式每条正文保留的字数（Multica summaryContentRunes）
SUMMARY_CHARS = 200

Handler = Callable[[Session, TeamContext, RunIdentity, dict[str, Any]], Any]
Visible = Callable[[Session, RunIdentity], bool]
_TOOLS: list[tuple[str, str, str, dict[str, Any], Handler, Visible | None]] = []


# ---------------------------------------------------------------------------
# 注册与参数校验
# ---------------------------------------------------------------------------


def _p(type_: Any, description: str, **extra: Any) -> dict[str, Any]:
    return {"type": type_, "description": description, **extra}


def _tool(name: str, category: str, description: str, props: dict[str, Any] | None = None,
          required: tuple[str, ...] = (), visible: Visible | None = None) -> Callable[[Handler], Handler]:
    schema: dict[str, Any] = {"type": "object", "properties": props or {}, "additionalProperties": False}
    if required:
        schema["required"] = list(required)

    def deco(fn: Handler) -> Handler:
        _TOOLS.append((name, category, description, schema, fn, visible))
        return fn

    return deco


_JSON_TYPES: dict[str, Callable[[Any], bool]] = {
    "string": lambda v: isinstance(v, str),
    "integer": lambda v: isinstance(v, int) and not isinstance(v, bool),
    "number": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool),
    "boolean": lambda v: isinstance(v, bool),
    "array": lambda v: isinstance(v, list),
    "object": lambda v: isinstance(v, dict),
    "null": lambda v: v is None,
}


def validate(schema: dict[str, Any], value: Any, path: str = "args") -> list[str]:
    """够用的 JSON Schema 子集：type / enum / properties / required / additionalProperties / items / minimum。"""
    types = schema.get("type")
    if types is not None:
        allowed = types if isinstance(types, list) else [types]
        if not any(_JSON_TYPES[t](value) for t in allowed):
            return [f"{path} must be {' or '.join(allowed)}"]
    if "enum" in schema and value not in schema["enum"]:
        return [f"{path} must be one of {schema['enum']}"]
    errors: list[str] = []
    if isinstance(value, dict) and "properties" in schema:
        props = schema["properties"]
        errors += [f"{path}.{k} is required" for k in schema.get("required", ()) if k not in value]
        if schema.get("additionalProperties") is False:
            errors += [f"{path}.{k} is not a known argument" for k in value if k not in props]
        for key, sub in props.items():
            if key in value:
                errors += validate(sub, value[key], f"{path}.{key}")
    if isinstance(value, list) and "items" in schema:
        for i, item in enumerate(value):
            errors += validate(schema["items"], item, f"{path}[{i}]")
    if "minimum" in schema and _JSON_TYPES["number"](value) and value < schema["minimum"]:
        errors.append(f"{path} must be >= {schema['minimum']}")
    return errors


def _checked(schema: dict[str, Any], fn: Handler) -> Handler:
    def handler(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        errors = validate(schema, args)
        if errors:
            raise TeamError("invalid arguments: " + "; ".join(errors), "INVALID_ARGS",
                            data={"errors": errors, "schema": schema})
        return fn(session, ctx, ident, args)

    return handler


def register(router: APIRouter, ctx: TeamContext) -> None:
    for name, category, description, schema, fn, visible in _TOOLS:
        ctx.tools.register(name, category=category, description=description, input_schema=schema,
                           visible=visible)(_checked(schema, fn))


# ---------------------------------------------------------------------------
# 公共
# ---------------------------------------------------------------------------


def _svc(ctx: TeamContext, name: str, attr: str) -> Any:
    fn = getattr(ctx.services.get(name), attr, None)
    if fn is None:
        raise TeamError(f"this tool is not available yet ({name}.{attr} is not implemented)", "UNAVAILABLE", status=503)
    return fn


def _actor(ident: RunIdentity) -> dict[str, Any]:
    return {"actor_type": ident.actor_type, "actor_id": ident.employee_id}


def _viewer(ident: RunIdentity) -> str | None:
    """Solo 会话里是用户本人（按他在界面上的权限过滤）；员工运行里为 None。"""
    return ident.employee_id if ident.actor_type == ACTOR_MEMBER else None


def _bad(message: str) -> TeamError:
    return TeamError(message, "INVALID_ARGS")


def _issue(session: Session, ctx: TeamContext, ident: RunIdentity, ref: Any) -> tm.TeamIssue:
    """``S-12`` / ``#12`` / ``12`` / 内部 id；只认本团队空间。"""
    ref = str(ref or "").strip()
    m = re.fullmatch(r"(?:([A-Za-z0-9]+)-|#)?(\d+)", ref)
    if m:
        space = session.get(tm.TeamSpace, ident.space_id)
        if space is not None and (m.group(1) is None or m.group(1).upper() == space.issue_prefix.upper()):
            row = session.scalar(select(tm.TeamIssue).where(
                tm.TeamIssue.space_id == ident.space_id, tm.TeamIssue.number == int(m.group(2))))
            if row is not None:
                access.require_issue(session, row, access.for_identity(session, ident))
                return row
    row = _svc(ctx, "issues", "get_issue")(session, ref, ident.space_id)
    access.require_issue(session, row, access.for_identity(session, ident))
    return row


def _quick_actions_visible(_session: Session, ident: RunIdentity) -> bool:
    return ident.actor_type == ACTOR_MEMBER and ident.run_id is None


def _quick_action(session: Session, ident: RunIdentity, action_id: str) -> tm.TeamQuickAction:
    return qa_tools.load_reachable(session, action_id, ident.employee_id, ident.space_id)


_ACTION_ID = {"action_id": _p("string", "Quick action ID from quick_action_list.")}
_ACTION_FIELDS = {
    "name": _p("string", "Quick action name, up to 32 characters."),
    "description": _p("string", "Optional description, up to 200 characters."),
    "prompt": _p("string", "Comment content to post when run, up to 4,000 characters."),
    "target_type": _p("string", "Target kind. Use an empty string for a comment without an employee.",
                      enum=["", "employee", "squad"]),
    "target_id": _p(["string", "null"], "ID of the chosen digital employee or squad."),
    "visibility": _p("string", "private is for you. Only a space owner or admin may manage public actions.",
                     enum=["private", "public"]),
}


@_tool("quick_action_list", "quick_action", "List your private actions and public actions in the team space.",
       {"include_archived": _p("boolean", "Include archived actions as well.")}, visible=_quick_actions_visible)
def quick_action_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    rows = qa_tools.list_quick_actions(session, ident.space_id, ident.employee_id,
                                      include_archived=args.get("include_archived", False))
    return [qa_tools.quick_action_view(session, row) for row in rows]


@_tool("quick_action_create", "quick_action", "Create a saved quick action as the signed-in person.",
       _ACTION_FIELDS, ("name", "prompt", "visibility", "target_type"), visible=_quick_actions_visible)
def quick_action_create(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = qa_tools.create_quick_action(session, ident.space_id, ident.employee_id, args)
    return qa_tools.quick_action_view(session, row)


@_tool("quick_action_update", "quick_action", "Edit, archive or restore a quick action you can manage.",
       {**_ACTION_ID, **_ACTION_FIELDS, "status": _p("string", "Lifecycle status.", enum=["active", "archived"])},
       ("action_id",), visible=_quick_actions_visible)
def quick_action_update(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    action = _quick_action(session, ident, args["action_id"])
    return qa_tools.quick_action_view(session, qa_tools.update_quick_action(session, action, ident.employee_id, args))


@_tool("quick_action_delete", "quick_action", "Delete a quick action you can manage. Its previous comments are kept.",
       _ACTION_ID, ("action_id",), visible=_quick_actions_visible)
def quick_action_delete(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    qa_tools.delete_quick_action(session, _quick_action(session, ident, args["action_id"]), ident.employee_id)
    return {"deleted": True}


@_tool("quick_action_run", "quick_action", "Run a saved action on a visible issue. Use preview to see the rendered "
       "comment without posting. Running posts as the signed-in person and may start a digital employee.",
       {**_ACTION_ID, "issue_id": _p("string", "Issue ID or identifier."),
        "preview": _p("boolean", "Only render the comment without posting it.")},
       ("action_id", "issue_id"), visible=_quick_actions_visible)
def quick_action_run(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    action = _quick_action(session, ident, args["action_id"])
    if args.get("preview"):
        return qa_tools.preview_quick_action(session, issue, action, ident.employee_id)
    return qa_tools.run_quick_action(session, ctx, issue, action, ident.employee_id)


def _comment(session: Session, ctx: TeamContext, ident: RunIdentity, comment_id: str) -> tm.TeamComment:
    row = _svc(ctx, "comments", "get_comment")(session, comment_id)
    issue = session.get(tm.TeamIssue, row.issue_id)
    if row.space_id != ident.space_id or issue is None or not access.allows(
            session, ident.space_id, issue.project_id, access.for_identity(session, ident)):
        raise TeamNotFound("comment not found", "team_comment_not_found")
    return row


def _in_space(session: Session, model: Any, ident: RunIdentity, row_id: Any, what: str) -> Any:
    row = session.get(model, row_id) if row_id else None
    if row is None or row.space_id != ident.space_id:
        raise TeamNotFound(f"{what} not found", f"team_{what.replace(' ', '_')}_not_found")
    if model is tm.TeamProjectResource:
        access.require_resource(session, row, access.for_identity(session, ident))
    return row


def _by_id_or_name(session: Session, model: Any, ident: RunIdentity, ref: Any, what: str, name_col: Any,
                   id_col: Any = None, *where: Any) -> Any:
    ref = str(ref or "").strip()
    id_col = id_col if id_col is not None else model.id
    row = session.scalar(select(model).where(model.space_id == ident.space_id, id_col == ref, *where))
    if row is None:
        # 按名字只认没删的；重名时未归档的优先，再取最新建的
        query = select(model).where(model.space_id == ident.space_id, func.lower(name_col) == ref.lower(), *where)
        if hasattr(model, "deleted_at"):
            query = query.where(model.deleted_at.is_(None))
        if hasattr(model, "archived_at"):
            query = query.order_by(model.archived_at.is_(None).desc())
        row = session.scalar(query.order_by(model.created_at.desc()))
    if row is None:
        raise TeamNotFound(f"{what} not found: {ref}", f"team_{what}_not_found")
    return row


def _employee(session: Session, ident: RunIdentity, ref: Any) -> tm.TeamEmployee:
    row = _by_id_or_name(session, tm.TeamEmployee, ident, ref, "employee", tm.TeamEmployee.name,
                         tm.TeamEmployee.user_id)
    # 已删除的、用户本人看不到的（私有、没分享给他）员工和 Team 界面一样当作不存在
    if row.deleted_at or (ident.actor_type == ACTOR_MEMBER and not can_view_employee(session, row, ident.employee_id)):
        raise TeamNotFound(f"employee not found: {ref}", "team_employee_not_found")
    return row


def _project(session: Session, ident: RunIdentity, ref: Any) -> tm.TeamProject:
    return _by_id_or_name(session, tm.TeamProject, ident, ref, "project", tm.TeamProject.title,
                          tm.TeamProject.id, access.predicate(access.for_identity(session, ident)))


def _label(session: Session, ident: RunIdentity, ref: Any, resource_type: str = "issue") -> tm.TeamLabel:
    return _by_id_or_name(session, tm.TeamLabel, ident, ref, "label", tm.TeamLabel.name, None,
                          tm.TeamLabel.resource_type == resource_type)


def _property(session: Session, ident: RunIdentity, ref: Any) -> tm.TeamProperty:
    return _by_id_or_name(session, tm.TeamProperty, ident, ref, "property", tm.TeamProperty.name)


def _actor_name(session: Session, actor_type: str | None, actor_id: str | None) -> str:
    if not actor_id:
        return ""
    if actor_type == ACTOR_EMPLOYEE:
        row = session.get(tm.TeamEmployee, actor_id)
        return row.name if row else ""
    if actor_type == ACTOR_SQUAD:
        row = session.get(tm.TeamSquad, actor_id)
        return row.name if row else ""
    return display_name(session, actor_id)


def _resolve_actor(session: Session, space_id: str, ref: Any) -> tuple[str, str]:
    """``--to`` 照 Multica：成员 / 数字员工 / 小队，先按 id，再按名字（不分大小写），最后唯一的子串匹配。"""
    ref = str(ref or "").strip()
    candidates: list[tuple[str, str, list[str]]] = []
    members = select(tm.TeamMember, cm.User).join(cm.User, cm.User.id == tm.TeamMember.user_id)
    for member, user in session.execute(members.where(tm.TeamMember.space_id == space_id)):
        candidates.append((ACTOR_MEMBER, member.user_id, [user.username, user.display_name or ""]))
    for emp in session.scalars(select(tm.TeamEmployee).where(tm.TeamEmployee.space_id == space_id,
                                                              tm.TeamEmployee.archived_at.is_(None))):
        candidates.append((ACTOR_EMPLOYEE, emp.user_id, [emp.name]))
    for squad in session.scalars(select(tm.TeamSquad).where(tm.TeamSquad.space_id == space_id,
                                                             tm.TeamSquad.archived_at.is_(None))):
        candidates.append((ACTOR_SQUAD, squad.id, [squad.name]))
    low = ref.lower()
    for test in (lambda c: c[1] == ref,
                 lambda c: any(n.lower() == low for n in c[2] if n),
                 lambda c: any(low in n.lower() for n in c[2] if n)):
        hits = list({(c[0], c[1]): c for c in candidates if test(c)}.values())
        if len(hits) == 1:
            return hits[0][0], hits[0][1]
        if len(hits) > 1:
            raise _bad(f"{ref!r} matches several assignees: "
                       + ", ".join(f"{c[0]}:{c[2][0]} ({c[1]})" for c in hits[:10]))
    raise _bad(f"no member, digital employee or squad matches {ref!r}")


def _owner_role(session: Session, ident: RunIdentity) -> tuple[str, str | None]:
    """令牌背后的人（Multica task_token.user_id = 运行时所有者）：这里是数字员工的所有者；Solo 会话里就是用户本人。
    内置助手 Amadeus 替谁干活就用谁：有真人发起的运行按发起人（不再在空间里就没有角色），没有才按所有者。"""
    if ident.actor_type == ACTOR_MEMBER:
        return ident.employee_id, member_role(session, ident.space_id, ident.employee_id)
    me = session.get(tm.TeamEmployee, ident.employee_id)
    if is_kwork(me) and ident.originator_user_id:
        return ident.originator_user_id, member_role(session, ident.space_id, ident.originator_user_id)
    owner = me.owner_id if me else ""
    return owner, member_role(session, ident.space_id, owner) if owner else None


def _compact_issue(view: dict[str, Any]) -> dict[str, Any]:
    keys = ("id", "identifier", "title", "status", "priority", "assignee_type", "assignee_id", "stage", "parent_id",
            "project_id", "due_date")
    return {k: view.get(k) for k in keys}


# ---------------------------------------------------------------------------
# issue
# ---------------------------------------------------------------------------

_ISSUE_REF = _p("string", "Issue identifier like S-12 (or the internal issue id)")
_NO_START = _p("boolean", "Don't start the assignee's run for this change (Multica --no-start)")
#: 第 30 项：标 blocked 必须写明等谁、等什么（Paperclip unblockDescriptor）
_UNBLOCK_PROPS = {
    "unblock_owner_type": _p("string", "With status blocked: who must act to unblock it, a member (person) or a "
                                       "digital employee", enum=["member", "employee"]),
    "unblock_owner_id": _p("string", "With status blocked: that member's or digital employee's id or name, in this "
                                     "team space. A member gets an inbox request; a digital employee gets a run"),
    "unblock_ask": _p("string", "With status blocked: exactly what they must do or provide so the issue can "
                                "continue (one concrete request, not just the reason)"),
    "waiting_issue_ids": _p("array", "With status blocked, instead of a person: the issues (S-12 or ID) this "
                            "issue waits on. The assignee is woken when all of them finish.",
                            items=_p("string", "Issue ID or identifier.")),
}
_ISSUE_WRITE_PROPS = {
    "title": _p("string", "Issue title"),
    "description": _p("string", "Markdown description. Mentions are [@Name](mention://employee|member|squad/<id>). "
                      "Use attachment_upload's markdown or link an available file by blob_id. Use image syntax only for images."),
    "status": _p("string", "Status key: backlog / todo / in_progress / in_review / blocked / done / cancelled, "
                           "or a custom status key (see space_get). It must be a status the issue's project workflow lists "
                           "(for an issue without a project, the Default workflow). blocked requires unblock_owner_type + "
                           "unblock_owner_id + unblock_ask, or waiting_issue_ids"),
    "priority": _p("string", "Priority", enum=["urgent", "high", "medium", "low", "none"]),
    "assignee": _p("string", "Assignee name or id: a member, a digital employee or a squad. "
                             "Assigning a digital employee can start its run. Issues under a goal "
                             "are never assigned to a member: set them blocked with who must do what instead"),
    "assignee_id": _p("string", "Assignee id (member user id, employee id or squad id)"),
    "parent": _p(["string", "null"], "Parent issue (S-12 or id); empty string or null clears it"),
    "stage": _p(["integer", "null"], "Sub-issue stage (>= 1); sub-issues of one parent run stage by stage. "
                 "Adding or reopening a sub-issue updates progress without firing the stage-completion wakeup."),
    "project": _p(["string", "null"], "Project id or title; empty string or null clears it"),
    "start_date": _p(["string", "null"], "YYYY-MM-DD"),
    "due_date": _p(["string", "null"], "YYYY-MM-DD"),
    "properties": _p("object", "Custom property values {property name or id: value}; null removes a value"),
    "attachment_ids": _p("array", "Blob ids returned by attachment_upload", items={"type": "string"}),
    "no_start": _NO_START,
    "pr_auto_complete_disabled": _p("boolean", "Disable completion when all relevant GitLab MRs merge"),
    **_UNBLOCK_PROPS,
}
_DUPLICATE_OF = _p("string", "Original issue (S-12 or id): cancel this issue as its duplicate so the original lists it "
                             "(Multica --duplicate-of). Status must be cancelled or omitted")


def _issue_fields(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> dict[str, Any]:
    fields: dict[str, Any] = {}
    for key in ("title", "description", "status", "priority", "stage", "start_date", "due_date", "position",
                "attachment_ids", "pr_auto_complete_disabled"):
        if key in args:
            fields[key] = args[key] or None if key in ("start_date", "due_date") else args[key]
    if "parent" in args:
        fields["parent_id"] = _issue(session, ctx, ident, args["parent"]).id if args["parent"] else None
    if "project" in args:
        fields["project_id"] = _project(session, ident, args["project"]).id if args["project"] else None
    ref = args.get("assignee_id") or args.get("assignee")
    if ref:
        fields["assignee_type"], fields["assignee_id"] = _resolve_actor(session, ident.space_id, ref)
    if "properties" in args:
        fields["properties"] = {_property(session, ident, k).id: v for k, v in args["properties"].items()}
    if args.get("duplicate_of"):
        fields["duplicate_of_issue_id"] = _issue(session, ctx, ident, args["duplicate_of"]).id
    unblock = _unblock_fields(session, ctx, ident, args)
    if unblock is not None:
        fields["unblock"] = unblock
    return fields


def _unblock_fields(session: Session, ctx: TeamContext, ident: RunIdentity,
                    args: dict[str, Any]) -> dict[str, Any] | None:
    """``unblock_*`` / ``waiting_issue_ids`` → 服务层的 ``unblock``；名字解析成 id，其余校验在 issues.update_issue。"""
    owner_keys = [k for k in ("unblock_owner_type", "unblock_owner_id", "unblock_ask") if args.get(k)]
    if "waiting_issue_ids" in args:
        if owner_keys:
            raise _bad("give either unblock_owner_type + unblock_owner_id + unblock_ask, or waiting_issue_ids, not both")
        return {"issue_ids": [_issue(session, ctx, ident, ref).id for ref in args["waiting_issue_ids"]]}
    if not owner_keys:
        return None
    owner_type, owner_id = args.get("unblock_owner_type"), ""
    if args.get("unblock_owner_id"):
        kind, owner_id = _resolve_actor(session, ident.space_id, args["unblock_owner_id"])
        if kind not in (ACTOR_MEMBER, ACTOR_EMPLOYEE) or (owner_type and kind != owner_type):
            raise _bad(f"unblock_owner_id {args['unblock_owner_id']!r} is a {kind}, not a "
                       f"{owner_type or 'member or digital employee'}")
        owner_type = kind
    return {"owner_type": owner_type, "owner_id": owner_id, "ask": args.get("unblock_ask") or ""}


def _issue_result(session: Session, ctx: TeamContext, ident: RunIdentity, issue: tm.TeamIssue, outcomes: list[Any]) -> dict[str, Any]:
    return {**_svc(ctx, "issues", "issue_view")(session, issue, access.for_identity(session, ident)), "trigger_outcomes": outcomes}


def _update(session: Session, ctx: TeamContext, ident: RunIdentity, issue: tm.TeamIssue, fields: dict[str, Any],
            no_start: bool = False, *, expected_revision: int | None = None) -> dict[str, Any]:
    outcomes: list[Any] = []
    _svc(ctx, "issues", "update_issue")(session, ctx, issue.id, fields=fields, suppress_run=bool(no_start),
                                        run_id=ident.run_id, outcomes=outcomes, expected_revision=expected_revision, **_actor(ident))
    return _issue_result(session, ctx, ident, issue, outcomes)


def _property_filter(session: Session, ident: RunIdentity, item: str) -> str:
    """``Name=Value`` → 服务层的 ``<属性 id>:<值>``：选项名换成选项 id，成员名换成 ``member:<id>``。"""
    name, sep, raw = item.partition("=")
    if not sep or not name.strip():
        raise _bad('property filters must look like "Name=Value"')
    prop, value = _property(session, ident, name.strip()), raw.strip()
    if value == "__none__":
        return f"{prop.id}:{value}"
    if prop.type in ("select", "multi_select"):
        options = (prop.config_json or {}).get("options", [])
        hit = next((o["id"] for o in options if value in (o["id"], o["name"]) or o["name"].lower() == value.lower()),
                   None)
        if hit is None:
            raise _bad(f"property {prop.name} has no option {value!r}; options: "
                       + ", ".join(o["name"] for o in options))
        value = hit
    elif prop.type in ("actor", "multi_actor"):
        kind, actor_id = _resolve_actor(session, ident.space_id, value)
        if kind != ACTOR_MEMBER:
            raise _bad(f"property {prop.name} holds team members, {value!r} is a {kind}")
        value = f"{kind}:{actor_id}"
    return f"{prop.id}:{value}"


@_tool("issue_list", "issue", "List issues in this team space (multica issue list). Filters are comma-separated; "
       "descriptions are omitted, use issue_get for the full issue.", {
           "status": _p("string", "Status keys, comma-separated"),
           "priority": _p("string", "Priorities, comma-separated"),
           "assignee": _p("string", "Assignee name or id; 'none' for unassigned"),
           "created_by_user_id": _p("string", "Member user id. Includes issues the member created or directly asked a digital employee to create", maxLength=64),
           "project": _p("string", "Project id or title; 'none' for issues without a project"),
           "label": _p("string", "Label name or id"),
           "unlabeled": _p("boolean", "Include issues without labels, in addition to label matches if a label is given"),
           "parent": _p("string", "Parent issue (S-12 or id); 'none' for top-level issues only"),
           "q": _p("string", "Title words or issue number"),
           "metadata": _p("array", "Metadata filters \"key=value\" (all must match; value is JSON-parsed: true / 42 "
                                   "/ text, wrap as '\"42\"' to force a string)", items={"type": "string"}),
           "property": _p("array", "Custom property filters \"Name=Value\" (a property name or id; select value is an "
                                   "option name or id, actor value a member name / username / id, checkbox true / "
                                   "false; __none__ = unset). Repeating a property matches ANY of its values; "
                                   "different properties must ALL match", items={"type": "string"}),
           "subscribed": _p("boolean", "Only issues the viewer is subscribed to (the viewer is you; inside an "
                                       "employee run, its owner)"),
           "my_work": _p("boolean", "Only issues assigned to the viewer, their digital employees, or their related "
                                    "squads. The viewer is you, or the human behind an employee run."),
           "working": _p("boolean", "Only issues with a digital employee currently running on them"),
           "idle": _p("boolean", "Only issues with no queued, dispatched, running, or waiting-for-directory run; cannot combine with working"),
           "archived": _p("string", "Archived issues: exclude (default), include, or only", enum=[
               "exclude", "include", "only"]),
           "sort": _p("string", "Sort field: position, priority, created_at, updated_at, due_date, start_date, title, "
                                "status, or property:<name or id> to sort by a custom property"),
           "direction": _p("string", "asc or desc", enum=["asc", "desc"]),
           "limit": _p("integer", "Page size (default 100, max 500)", minimum=1),
           "offset": _p("integer", "Offset", minimum=0),
       })
def issue_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    params: dict[str, Any] = {k: args[k] for k in ("status", "priority", "q", "sort", "direction", "limit", "offset",
                                                   "archived", "created_by_user_id", "subscribed", "my_work",
                                                   "working", "idle") if k in args}
    if args.get("assignee"):
        params["assignee"] = "none" if args["assignee"] == "none" else \
            "%s:%s" % _resolve_actor(session, ident.space_id, args["assignee"])
    if args.get("project"):
        params["project"] = "none" if args["project"] == "none" else _project(session, ident, args["project"]).id
    labels = [_label(session, ident, args["label"]).id] if args.get("label") else []
    if args.get("unlabeled"):
        labels.append("none")
    if labels:
        params["label"] = ",".join(labels)
    if args.get("parent"):
        params["parent_id"] = "none" if args["parent"] == "none" else _issue(session, ctx, ident, args["parent"]).id
    if args.get("metadata"):
        params["metadata"] = args["metadata"]
    if args.get("property"):
        params["property"] = [_property_filter(session, ident, item) for item in args["property"]]
    if str(args.get("sort") or "").startswith("property:"):
        params["sort"] = "property:" + _property(session, ident, args["sort"].removeprefix("property:")).id
    viewer = _owner(session, ident) if args.get("my_work") or args.get("subscribed") else None
    result = _svc(ctx, "issues", "query_issues")(session, ident.space_id, params, user_id=viewer,
                                                 principals=access.for_identity(session, ident))
    return {"issues": [{k: v for k, v in i.items() if k != "description"} for i in result["issues"]],
            "total": result["total"]}


def _saved_view(session: Session, ident: RunIdentity, ref: Any) -> tm.TeamIssueView:
    """按 id 或名字（不分大小写）找保存的任务视图，只在调用者（员工的所有者 / Solo 里的用户本人）看得见的里面找。"""
    ref = str(ref or "").strip()
    rows = issue_views_for(session, ident.space_id, _owner(session, ident))
    hit = [r for r in rows if r.id == ref] or [r for r in rows if r.name.lower() == ref.lower()]
    if not hit:
        raise TeamNotFound("view not found", "team_issue_view_not_found")
    if len(hit) > 1:
        raise TeamError("several views have this name; pass the view id", "team_issue_view_ambiguous")
    return hit[0]


@_tool("view_list", "view", "List the saved issue views you can open: your own and the ones shared with the space "
       "(multica view list).")
def view_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return [{"id": r.id, "name": r.name, "shared": bool(r.shared), "user_id": r.user_id}
            for r in issue_views_for(session, ident.space_id, _owner(session, ident))]


@_tool("view_get", "view", "A saved issue view's definition: filters, sort, view mode (multica view get). The view "
       "is a view id or exact name.", {"view": _p("string", "View id or exact name")}, required=("view",))
def view_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _saved_view(session, ident, args["view"])
    return {"id": row.id, "name": row.name, "shared": bool(row.shared), "config": row.config_json or {}, "revision": row.revision}


_VIEW_WRITABLE = {
    "name": _p("string", "View name"),
    "config": _p("object", "Saved issue view configuration from view_get"),
    "shared": _p("boolean", "Share with the team space; defaults to private on creation"),
}
_VIEW_REF = _p("string", "Saved view ID or exact name")


@_tool("view_create", "view", "Create a saved issue view for the current user.", _VIEW_WRITABLE, required=("name",),
       visible=lambda _s, ident: ident.actor_type == ACTOR_MEMBER)
def view_create(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return create_saved_view(session, ident.space_id, args, ident.employee_id)


@_tool("view_update", "view", "Update a saved issue view using its current revision. The Issues / My Issues scope "
       "is fixed at creation; use config.my_scope to change the tab of a personal view.",
       {"view": _VIEW_REF, "expected_revision": _p("integer", "Revision from view_get", minimum=1), **_VIEW_WRITABLE},
       required=("view", "expected_revision"), visible=lambda _s, ident: ident.actor_type == ACTOR_MEMBER)
def view_update(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _saved_view(session, ident, args["view"])
    return update_saved_view(session, row.id, {key: val for key, val in args.items() if key != "view"}, ident.employee_id)


@_tool("view_duplicate", "view", "Copy a visible saved issue view to a new personal view.",
       {"view": _VIEW_REF, "name": _VIEW_WRITABLE["name"]}, required=("view", "name"),
       visible=lambda _s, ident: ident.actor_type == ACTOR_MEMBER)
def view_duplicate(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _saved_view(session, ident, args["view"])
    return create_saved_view(session, ident.space_id, {"name": args["name"], "config": row.config_json}, ident.employee_id)


@_tool("view_delete", "view", "Delete a saved issue view you may manage.",
       {"view": _VIEW_REF}, required=("view",), visible=lambda _s, ident: ident.actor_type == ACTOR_MEMBER)
def view_delete(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return delete_saved_view(session, _saved_view(session, ident, args["view"]).id, ident.employee_id)


@_tool("view_issues", "view", "List the issues a saved issue view shows, in its saved order, with every filter the "
       "view saves applied by the server (multica view issues). Descriptions are omitted, use issue_get for the full "
       "issue. Inside an employee run the view and any 'subscribed' condition are the owner's. One call returns at "
       "most 100 issues: while next_offset is not null, call again with offset=next_offset to get the rest.", {
           "view": _p("string", "View id or exact name"),
           "limit": _p("integer", "Page size (default 100, max 100)", minimum=1),
           "offset": _p("integer", "Offset", minimum=0),
       }, required=("view",))
def view_issues(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _saved_view(session, ident, args["view"])
    offset = args.get("offset") or 0
    viewer = _owner(session, ident)
    # 视图里的日期筛选是本地日期：按这个人在个人资料里设的时区算；没设过按 UTC（服务端不知道他电脑的时区）
    profile = session.get(tm.TeamUserProfile, viewer) if viewer else None
    params: dict[str, Any] = {**view_query_params(session, row), "tz": (profile.timezone if profile else "") or "UTC",
                              "limit": min(args.get("limit") or 100, 100), "offset": offset}
    result = _svc(ctx, "issues", "query_issues")(session, ident.space_id, params, user_id=viewer,
                                                 principals=access.for_identity(session, ident))
    end = offset + len(result["issues"])
    return {"view": {"id": row.id, "name": row.name},
            "issues": [{k: v for k, v in i.items() if k != "description"} for i in result["issues"]],
            "total": result["total"], "next_offset": end if result["issues"] and end < result["total"] else None}


@_tool("issue_reorder", "issue", "Move an issue inside its current status column (multica issue reorder): give "
       "exactly one of before / after (another issue of the same column), top or bottom. To change column use "
       "issue_status, which lands the issue on top of the new column.", {
           "issue_id": _ISSUE_REF,
           "before": _p("string", "Place it directly above this issue (same column)"),
           "after": _p("string", "Place it directly below this issue (same column)"),
           "top": _p("boolean", "Move it to the top of its column"),
           "bottom": _p("boolean", "Move it to the bottom of its column")}, required=("issue_id",))
def issue_reorder(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    picked = [k for k in ("before", "after", "top", "bottom") if args.get(k)]
    if len(picked) != 1:
        raise _bad("give exactly one of before, after, top, bottom")
    other = _issue(session, ctx, ident, args[picked[0]]) if picked[0] in ("before", "after") else None
    if other is not None and other.id == issue.id:
        raise _bad("cannot reorder an issue relative to itself")
    column = select(tm.TeamIssue).where(tm.TeamIssue.space_id == ident.space_id, tm.TeamIssue.status == issue.status,
                                       access.project_reference(ident.space_id, tm.TeamIssue.project_id,
                                                                access.for_identity(session, ident)))
    if issue.project_id:  # 同 Multica：有项目就只看这个项目的列
        column = column.where(tm.TeamIssue.project_id == issue.project_id)
    rows = list(session.scalars(column.order_by(tm.TeamIssue.position, tm.TeamIssue.created_at.desc(),
                                                tm.TeamIssue.id.desc())))
    ordered = [r for r in rows if r.id != issue.id]
    if other is not None and other.id not in {r.id for r in ordered}:
        raise _bad(f"{args[picked[0]]} is not in the {issue.status} column of {args['issue_id']}")
    if not ordered:
        return _issue_result(session, ctx, ident, issue, [])
    index = {"top": 0, "bottom": len(ordered)}.get(picked[0])
    if index is None:
        index = next(i for i, r in enumerate(ordered) if r.id == other.id) + (picked[0] == "after")
    if index == 0:
        position = ordered[0].position - 1
    elif index == len(ordered):
        position = ordered[-1].position + 1
    else:
        position = (ordered[index - 1].position + ordered[index].position) / 2
    if position == issue.position:
        return _issue_result(session, ctx, ident, issue, [])
    return _update(session, ctx, ident, issue, {"position": position})


@_tool("issue_search", "issue", "Search issues by number, title, description or comments (multica issue search).", {
    "query": _p("string", "Search text"),
    "project": _p("string", "Limit the search to one project by id or exact title"),
    "limit": _p("integer", "Max results (default 20)", minimum=1),
    "include_closed": _p("boolean", "Also return done / cancelled issues"),
}, required=("query",))
def issue_search(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.issue_extras import search

    project_id = _project(session, ident, args["project"]).id if args.get("project") else None
    return search(session, ident.space_id, args["query"], limit=min(int(args.get("limit", 20)), 500),
                  project_id=project_id, include_closed=bool(args.get("include_closed")), issues_only=True,
                  principals=access.for_identity(session, ident))



_BATCH_ISSUE_PROPS = {name: _ISSUE_WRITE_PROPS[name] for name in (
    "status", "priority", "assignee", "assignee_id", "parent", "project", "start_date", "due_date", "stage", "properties",
)}
_BATCH_ISSUE_PROPS.update({
    "add_label_ids": _p("array", "Add these label IDs to each issue", items={"type": "string"}),
    "remove_label_ids": _p("array", "Remove these label IDs from each issue", items={"type": "string"}),
})


@_tool("issue_batch_update", "issue", "Update multiple issues. Returns each issue's result. validate_only checks field values without saving.",
       {"issue_ids": _p("array", "Issue ids or identifiers", items={"type": "string"}),
        "fields": {"type": "object", "properties": _BATCH_ISSUE_PROPS, "additionalProperties": False},
        "validate_only": _p("boolean", "Check the requested field edits without writing"),
        "no_start": _NO_START}, required=("issue_ids", "fields"))
def issue_batch_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    ids = [_issue(session, ctx, ident, ref).id for ref in args["issue_ids"]]
    fields = _issue_fields(session, ctx, ident, args["fields"])
    for name in ("add_label_ids", "remove_label_ids"):
        if name in args["fields"]:
            fields[name] = args["fields"][name]
    return _svc(ctx, "issues", "batch_update")(session, ctx, ident.space_id, ids, fields,
        run_id=ident.run_id, suppress_run=bool(args.get("no_start")), validate_only=bool(args.get("validate_only")), **_actor(ident))


@_tool("issue_delete", "issue",
       "Check deletion eligibility with dry_run, or permanently delete the exact issues the user confirmed. "
       "Current creator, owner and admin permissions apply to every issue; results report which issues were deleted or skipped.",
       {"issue_ids": _p("array", "Exact issue IDs or identifiers", items={"type": "string"}, minItems=1, maxItems=100),
        "dry_run": _p("boolean", "Validate each reference and its deletion permission without deleting"),
        "confirmed": _p("boolean", "The user has confirmed these exact issues should be deleted")},
       required=("issue_ids",), visible=lambda _s, ident: ident.actor_type == ACTOR_MEMBER)
def issue_delete(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    if ident.actor_type != ACTOR_MEMBER:
        raise TeamForbidden("issue deletion is restricted to member accounts", "team_issue_delete_forbidden")
    refs = args["issue_ids"]
    if not 1 <= len(refs) <= 100:
        raise _bad("issue_ids must contain 1 to 100 references")
    if args.get("dry_run"):
        allowed = _svc(ctx, "issues", "can_delete_issue")
        results = []
        for ref in dict.fromkeys(refs):
            try:
                issue = _issue(session, ctx, ident, ref)
            except TeamError as error:
                results.append({"reference": ref, "can_delete": False, "code": error.code})
            else:
                eligible = allowed(session, issue, **_actor(ident))
                results.append({"reference": ref, "issue_id": issue.id, "can_delete": eligible,
                                **({} if eligible else {"code": "team_issue_delete_forbidden"})})
        return {"dry_run": True, "results": results}
    if args.get("confirmed") is not True:
        raise TeamForbidden("issue deletion requires explicit confirmation from the user", "team_issue_delete_forbidden")
    ids = [_issue(session, ctx, ident, ref).id for ref in refs]
    return _svc(ctx, "issues", "batch_delete")(session, ctx, ident.space_id, ids, **_actor(ident))


def _property_display(session: Session, prop: tm.TeamProperty | None, value: Any) -> Any:
    """``--resolve-properties``：存的 id 旁边附上选项名 / 成员名，其余类型原样。"""
    if prop is None:
        return value
    if prop.type in ("select", "multi_select"):
        names = {o["id"]: o["name"] for o in (prop.config_json or {}).get("options", [])}
        return [names.get(v, v) for v in value] if isinstance(value, list) else names.get(value, value)
    if prop.type in ("actor", "multi_actor"):
        def name(ref: Any) -> Any:
            user = session.get(cm.User, str(ref).partition(":")[2]) if isinstance(ref, str) else None
            return (user.display_name or user.username) if user else ref

        return [name(v) for v in value] if isinstance(value, list) else name(value)
    return value


@_tool("issue_get", "issue", "Full issue: status, assignee, labels, custom properties (with names), parent, "
       "sub-issues by stage, project, attachments, and the requesting member for an employee-created issue "
       "(multica issue get).", {"issue_id": _ISSUE_REF},
       required=("issue_id",))
def issue_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    principals = access.for_identity(session, ident)
    view = _svc(ctx, "issues", "issue_detail")(session, issue, principals)
    source_context = _svc(ctx, "source_context", "detail")(session, issue, principals)
    if source_context:
        view["source_context"] = source_context
    view["assignee_name"] = _actor_name(session, issue.assignee_type, issue.assignee_id)
    view["creator_name"] = _actor_name(session, issue.creator_type, issue.creator_id)
    parent = session.get(tm.TeamIssue, view["parent_id"]) if view["parent_id"] else None
    view["parent"] = _compact_issue(_svc(ctx, "issues", "issue_view")(session, parent, principals)) if parent else None
    kids = _svc(ctx, "issues", "children")(session, issue, principals)
    view["children"] = {"issues": [_compact_issue(i) for i in kids["issues"]], "groups": kids["groups"]}
    project = session.get(tm.TeamProject, issue.project_id) if issue.project_id else None
    view["project"] = {"id": project.id, "title": project.title, "status": project.status,
                       "description": project.description} if project else None
    props = {p.id: p for p in session.scalars(select(tm.TeamProperty).where(
        tm.TeamProperty.space_id == ident.space_id))}
    view["properties_resolved"] = [
        {"id": pid, "name": props[pid].name if pid in props else "", "type": props[pid].type if pid in props else "",
         "value": value, "display": _property_display(session, props.get(pid), value)}
        for pid, value in (issue.properties_json or {}).items()]
    return view


@_tool("issue_create", "issue", "Create an issue or sub-issue (multica issue create). status defaults to todo; "
       "an issue assigned to a digital employee or squad starts unless it is in backlog, has open prerequisite tasks, or no_start is set. "
       "The server attributes direct human requests in private chat and quick create to the requesting member. "
       "A local image in the description, `![name](path)` with a file in your working directory, is uploaded and shown as an attachment automatically. "
       "An open issue with the same title in the same project and parent blocks it (409 active_duplicate_issue with "
       "that issue): use it instead, or pass allow_duplicate when another one is really wanted.",
       {**_ISSUE_WRITE_PROPS, "allow_duplicate": _p("boolean", "Create it even if an open issue with the same title "
                                                               "exists in the same project and parent (Multica "
                                                               "--allow-duplicate)")}, required=("title",))
def issue_create(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    outcomes: list[Any] = []
    fields = _issue_fields(session, ctx, ident, args)
    run = session.get(tm.TeamRun, ident.run_id) if ident.actor_type == ACTOR_EMPLOYEE and ident.run_id else None
    if run is not None and (run.space_id != ident.space_id or run.employee_id != ident.employee_id):
        run = None
    requester_id = None
    if run is not None and run.chat_id and run.kind == "chat" and run.originator_user_id:
        chat = session.get(tm.TeamChat, run.chat_id)
        message_id = (run.context_json or {}).get("member_chat_message_id")
        message = session.get(tm.TeamChatMessage, message_id) if isinstance(message_id, str) and message_id else None
        if (chat is not None and chat.space_id == ident.space_id and chat.user_id == run.originator_user_id
                and message is not None and message.chat_id == chat.id and message.run_id == run.id
                and message.role == "user"):
            fields["origin_type"], fields["origin_id"] = "chat", run.id
            requester_id = run.originator_user_id
    if run is not None and run.kind == "quick_create":
        # 快速创建：打上来源，结束时据此找到建出的任务；只许建一个（Multica CLI 的 MULTICA_QUICK_CREATE_TASK_ID）
        made = session.scalars(select(tm.TeamIssue).where(
            tm.TeamIssue.space_id == ident.space_id, tm.TeamIssue.origin_type == "quick_create",
            tm.TeamIssue.origin_id == run.id)).first()
        if made is not None:
            raise _bad(f"this quick-create run already created issue {made.id}; do not create another")
        fields["origin_type"], fields["origin_id"] = "quick_create", run.id
        ctx_json = run.context_json or {}
        if ctx_json.get("requester_id") == run.originator_user_id:
            requester_id = run.originator_user_id
        picked = ctx_json.get("attachment_ids") or []
        # 粘贴进输入框的图：数字员工写的描述里还留着引用的才标「从正文嵌入」，被它删掉的按普通附件挂，不丢
        inline = ctx_json.get("inline_attachment_ids") or []
        desc = str(fields.get("description") or "")
        kept = [b for b in inline if f"attachment://{b}" in desc]
        picked = [*picked, *(b for b in inline if b not in kept)]
        if kept:
            fields["inline_attachment_ids"] = kept
        if picked:
            fields["attachment_ids"] = list(dict.fromkeys([*picked, *(fields.get("attachment_ids") or [])]))
    issue = _svc(ctx, "issues", "create_issue")(
        session, ctx, space_id=ident.space_id, fields=fields, allow_duplicate=bool(args.get("allow_duplicate")),
        run_id=ident.run_id, requester_user_id=requester_id, suppress_run=bool(args.get("no_start")), outcomes=outcomes,
        **_actor(ident))
    if run is not None and run.kind == "quick_create":
        _svc(ctx, "source_context", "attach_pending")(session, run, issue)
    return _issue_result(session, ctx, ident, issue, outcomes)


@_tool("issue_update", "issue", "Update issue fields; only the given fields change (multica issue update). Setting "
       "status blocked must also say who unblocks it and what they must do, or which issue it waits on. "
       "When changing description, pass expected_revision from the issue_get response that supplied the description. "
       "If it conflicts, re-read and reconcile the latest text before retrying. "
       "A local image in the description, `![name](path)` with a file in your working directory, is uploaded and shown as an attachment automatically.", {
    "issue_id": _ISSUE_REF, **_ISSUE_WRITE_PROPS, "position": _p("number", "Board position"),
    "expected_revision": _p("integer", "Revision from issue_get; required when changing description", minimum=1),
    "duplicate_of": _DUPLICATE_OF},
    required=("issue_id",))
def issue_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    revision = args.get("expected_revision")
    if "description" in args and revision is None:
        raise _bad("expected_revision from issue_get is required to update the description")
    return _update(session, ctx, ident, issue, _issue_fields(session, ctx, ident, args),
                   args.get("no_start", False), expected_revision=revision)


@_tool("issue_assign", "issue", "Assign or unassign (multica issue assign). Give exactly one of to / to_id / "
       "unassign. Assigning a digital employee or squad can start its run. Tasks waiting on prerequisites stay waiting until released.", {
           "issue_id": _ISSUE_REF,
           "to": _p("string", "Member, digital employee or squad name (fuzzy) or id"),
           "to_id": _p("string", "Member user id, employee id or squad id"),
           "unassign": _p("boolean", "Remove the assignee"),
           "no_start": _NO_START,
       }, required=("issue_id",))
def issue_assign(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    given = [k for k in ("to", "to_id", "unassign") if args.get(k)]
    if len(given) != 1:
        raise _bad("give exactly one of to, to_id, unassign")
    issue = _issue(session, ctx, ident, args["issue_id"])
    if args.get("unassign"):
        fields: dict[str, Any] = {"assignee_type": None, "assignee_id": None}
    else:
        kind, ref = _resolve_actor(session, ident.space_id, args.get("to_id") or args["to"])
        fields = {"assignee_type": kind, "assignee_id": ref}
    return _update(session, ctx, ident, issue, fields, args.get("no_start", False))


@_tool("issue_status", "issue", "Change an issue's status (multica issue status). Setting blocked must say who "
       "unblocks it and what they must do (unblock_owner_type + unblock_owner_id + unblock_ask) or which issue it "
       "waits on (waiting_issue_ids); a blocked status with only a reason is rejected (unblock_required). A task waits until all prerequisite tasks end or the dependency is removed.", {
    "issue_id": _ISSUE_REF,
    "status": {**_ISSUE_WRITE_PROPS["status"], "description": "Status key (see space_get). Cannot be a done-category "
               "status (done, or a custom one in the done category): delivered work stops in in_review for a person "
               "to confirm. blocked requires unblock_owner_type + unblock_owner_id + unblock_ask, or waiting_issue_ids"},
    "no_start": _NO_START,
    "duplicate_of": _DUPLICATE_OF,
    **_UNBLOCK_PROPS,
}, required=("issue_id", "status"))
def issue_status(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    fields: dict[str, Any] = {"status": args["status"]}
    if args.get("duplicate_of"):
        fields["duplicate_of_issue_id"] = _issue(session, ctx, ident, args["duplicate_of"]).id
    unblock = _unblock_fields(session, ctx, ident, args)
    if unblock is not None:
        fields["unblock"] = unblock
    return _update(session, ctx, ident, issue, fields, args.get("no_start", False))


@_tool("issue_archive", "issue", "Archive a finished (done or cancelled) issue so it drops out of default lists "
       "and search, or unarchive it. Reopening an archived issue unarchives it automatically.", {
    "issue_id": _ISSUE_REF,
    "archived": _p("boolean", "true to archive, false to unarchive"),
}, required=("issue_id", "archived"))
def issue_archive(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    return _update(session, ctx, ident, issue, {"archived": bool(args["archived"])}, True)


@_tool("issue_children", "issue", "Sub-issues grouped by stage (multica issue children).", {"issue_id": _ISSUE_REF},
       required=("issue_id",))
def issue_children(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    kids = _svc(ctx, "issues", "children")(session, _issue(session, ctx, ident, args["issue_id"]), access.for_identity(session, ident))
    return {"issues": [_compact_issue(i) for i in kids["issues"]], "groups": kids["groups"]}


def _private_chat_filter(ident: RunIdentity) -> Any:
    """私聊运行只有对话主人（员工运行里是这次运行所在的对话）看得见，和 HTTP 的 _visible_run 同口径。"""
    if ident.actor_type == ACTOR_MEMBER:
        own = select(tm.TeamChat.id).where(tm.TeamChat.user_id == ident.employee_id)
        return or_(tm.TeamRun.chat_id.is_(None), tm.TeamRun.chat_id.in_(own))
    return or_(tm.TeamRun.chat_id.is_(None), tm.TeamRun.chat_id == ident.chat_id)


def _visible_run(session: Session, ident: RunIdentity, run_id: Any) -> tm.TeamRun:
    """按 id 取本空间的运行；别人的私聊运行当作不存在，不暴露它在不在。"""
    run = _in_space(session, tm.TeamRun, ident, run_id, "run")
    access.require_run(session, run, access.for_identity(session, ident))
    if run.chat_id:
        if ident.actor_type == ACTOR_MEMBER:
            chat = session.get(tm.TeamChat, run.chat_id)
            mine = chat is not None and chat.user_id == ident.employee_id
        else:
            mine = run.chat_id == ident.chat_id
        if not mine:
            raise TeamNotFound("run not found", "team_run_not_found")
    elif not run.issue_id and ident.actor_type == ACTOR_MEMBER:
        # 不挂任务的运行要看得见那个员工（Multica CancelTaskByUser），同 HTTP cancel_run
        employee = session.get(tm.TeamEmployee, run.employee_id)
        if employee is None or not can_view_employee(session, employee, ident.employee_id):
            raise TeamNotFound("run not found", "team_run_not_found")
    return run


@_tool("issue_runs", "issue", "Run history of an issue and optionally its sub-issues, newest first. usage includes the token counts "
       "and estimated USD breakdown (null cost_breakdown when the model is unpriced). trigger_actor identifies "
       "the author of a visible trigger comment when available. timeline_output "
       "is the redacted final output shown in Activity when it could not be posted as a comment. Queued wait_reason "
       "distinguishes employee_busy (no employee slot) and node_busy (node memory pressure). A deferred Kwork quota "
       "retry can start before fire_at when the payer's quota recovers after an admin increase or usage reset.", {
    "issue_id": _ISSUE_REF, "limit": _p("integer", "Max runs (default 50)", minimum=1),
    "include_descendants": _p("boolean", "Include sub-issue runs and identify their source issue."),
}, required=("issue_id",))
def issue_runs(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.runs import issue_run_history

    issue = _issue(session, ctx, ident, args["issue_id"])
    return {"runs": issue_run_history(session, issue, include_descendants=args.get("include_descendants", False),
                                      limit=args.get("limit") or 50, principals=access.for_identity(session, ident))}


@_tool("issue_run_messages", "issue", "Execution log of one run (multica issue run-messages).", {
    "run_id": _p("string", "Run id"), "since": _p("integer", "Only messages after this sequence number", minimum=0)},
    required=("run_id",))
def issue_run_messages(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.runs import message_view

    run = _visible_run(session, ident, args["run_id"])
    rows = session.scalars(select(tm.TeamRunMessage).where(
        tm.TeamRunMessage.run_id == run.id, tm.TeamRunMessage.seq > int(args.get("since") or 0))
        .order_by(tm.TeamRunMessage.seq).limit(500))
    return {"messages": [message_view(r) for r in rows]}


@_tool("issue_usage", "issue", "Aggregated token usage of all runs on an issue (multica issue usage).",
       {"issue_id": _ISSUE_REF}, required=("issue_id",))
def issue_usage(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    runs = list(session.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue.id)))
    fields = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens")
    return {"run_count": len(runs), **{f: sum(int(getattr(r, f) or 0) for r in runs) for f in fields},
            "cost_usd": round(sum(run_cost(r) for r in runs), 6)}


@_tool("issue_timeline", "issue", "Chronological issue history, oldest first (multica issue timeline): activity "
       "records (status / priority / assignee / title / date changes, task_completed / task_failed …) merged with "
       "comments. Use it for 'when did this move to in_review', 'how long has it been stuck', 'what changed since "
       "yesterday'; for the current state use issue_get. truncated names the kinds the server cap cut — then "
       "durations and 'first entered <status>' cannot be concluded.", {
           "issue_id": _ISSUE_REF,
           "activity_only": _p("boolean", "Drop comments, keep every activity record"),
           "action": _p("array", "Only activities with these actions (implies activity_only), e.g. status_changed, "
                                 "assignee_changed, priority_changed, task_completed, task_failed",
                        items={"type": "string"}),
           "since": _p("string", "Only entries created after this RFC3339 timestamp"),
           "tail": _p("integer", "Only the N most recent entries (after the other filters)", minimum=0),
       }, required=("issue_id",))
def issue_timeline(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    page = _svc(ctx, "comments", "timeline")(session, issue, principals=access.for_identity(session, ident))
    entries, truncated = page["entries"], page["next_cursor"]
    actions = set(args.get("action") or [])
    if actions or args.get("activity_only"):
        entries = [e for e in entries if e["type"] == "activity" and (not actions or e["action"] in actions)]
    if args.get("since"):
        entries = [e for e in entries if e["created_at"] > args["since"]]
    if args.get("tail"):
        entries = entries[-args["tail"]:]
    return {"entries": entries, "truncated": truncated}


@_tool("issue_rerun", "issue", "Queue a fresh-session run for the issue's current assignee: the digital employee, "
       "or the squad's leader (multica issue rerun). Its not-yet-started runs on the issue are replaced; a running one "
       "keeps going and the new run waits behind it.", {"issue_id": _ISSUE_REF}, required=("issue_id",))
def issue_rerun(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    return _svc(ctx, "runs", "rerun_issue")(session, issue, originator_user_id=ident.originator_user_id,
                                            **_actor(ident))


@_tool("issue_rerun_task", "issue", "Repeat one failed or cancelled run with the digital employee and trigger "
       "context it had, even if the issue has since been reassigned (multica issue rerun-task). By default the new run "
       "resumes the old session and working directory; fresh starts both anew. Repeating the same run again while "
       "its repeat is still going returns that repeat (status coalesced).", {
           "run_id": _p("string", "Run id (from issue_runs)"),
           "fresh": _p("boolean", "New session and working directory"),
       }, required=("run_id",))
def issue_rerun_task(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    run = _visible_run(session, ident, args["run_id"])
    return _svc(ctx, "runs", "retry_run")(session, run, fresh=bool(args.get("fresh")),
                                          originator_user_id=ident.originator_user_id, **_actor(ident))


@_tool("issue_cancel_task", "issue", "Stop a queued or running run (multica issue cancel-task). The stop is "
       "recorded publicly on the issue.", {"run_id": _p("string", "Run id")}, required=("run_id",))
def issue_cancel_task(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    run = _visible_run(session, ident, args["run_id"])
    return {"cancelled": bool(_svc(ctx, "runs", "cancel")(session, run.id, **_actor(ident)))}


# ---------------------------------------------------------------------------
# comment（multica issue comment …）
# ---------------------------------------------------------------------------


def _clip(text: str) -> tuple[str, bool]:
    return (text[:SUMMARY_CHARS] + "…", True) if len(text) > SUMMARY_CHARS else (text, False)


def _cursor_before(row: dict[str, Any], key: str, before: str | None, before_id: str | None) -> bool:
    return not before or (row[key], row["id"]) < (before, before_id or "")


@_tool("issue_comment_list", "comment", "Thread-aware comment reads (multica issue comment list). Bound a wide read "
       "with roots_only + summary (roots with reply_count / last_activity_at, clipped bodies); bound a deep one with "
       "thread + tail. recent caps THREADS, not comments. Resolved threads are folded to root + conclusion unless "
       "full is set. compact drops null / empty / echoed fields.", {
           "issue_id": _ISSUE_REF,
           "roots_only": _p("boolean", "Only top-level comments, each with reply_count and last_activity_at"),
           "summary": _p("boolean", f"Clip every body to {SUMMARY_CHARS} characters (sets content_truncated)"),
           "compact": _p("boolean", "Drop null-valued fields, empty arrays and fields echoed from the request"),
           "thread": _p("string", "A comment id: return its whole thread (root + every reply)"),
           "tail": _p("integer", "With thread: only the N most recent replies (root always included)", minimum=0),
           "recent": _p("integer", "The N most recently active threads, every comment in each", minimum=1),
           "since": _p("string", "Only comments created after this RFC3339 timestamp"),
           "before": _p("string", "Cursor from next_before (with recent, or thread + tail)"),
           "before_id": _p("string", "Cursor from next_before_id; pair with before"),
           "full": _p("boolean", "Don't fold resolved threads"),
       }, required=("issue_id",))
def issue_comment_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    a = args
    if a.get("thread") and "recent" in a:
        raise _bad("thread and recent are mutually exclusive")
    if a.get("roots_only") and (a.get("thread") or "recent" in a or "tail" in a or a.get("before")):
        raise _bad("roots_only cannot be combined with thread, recent, tail or before")
    if "tail" in a and not a.get("thread"):
        raise _bad("tail requires thread")
    if bool(a.get("before")) != bool(a.get("before_id")):
        raise _bad("before and before_id must be given together")
    if a.get("before") and "recent" not in a and not (a.get("thread") and "tail" in a):
        raise _bad("before / before_id require recent, or thread + tail")
    issue = _issue(session, ctx, ident, a["issue_id"])
    rows_db = _svc(ctx, "comments", "list_comments")(session, issue.id)
    comments = _svc(ctx, "comments", "comment_views")(session, rows_db)
    threads: dict[str, list[dict[str, Any]]] = {}
    for c in comments:
        threads.setdefault(c["thread_root_id"], []).append(c)
    by_id = {c["id"]: c for c in comments}
    last_activity = {rid: max(c["created_at"] for c in rows) for rid, rows in threads.items()}
    out: dict[str, Any] = {"issue_id": issue.id}
    fold = not a.get("full")

    def folded(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        root = by_id.get(rows[0]["thread_root_id"])
        if not fold or root is None or not root.get("resolved_at") or len(rows) == 1:
            return rows
        keep = [r for r in rows if r["id"] in (root["id"], root.get("conclusion_comment_id"))]
        return [{**r, "folded_count": len(rows) - len(keep)} if r["id"] == root["id"] else r for r in keep]

    if a.get("thread"):
        target = by_id.get(a["thread"])
        if target is None:
            raise TeamNotFound("comment not found on this issue", "team_comment_not_found")
        rows = threads[target["thread_root_id"]]
        if "tail" in a:
            root, replies = rows[0], [r for r in rows[1:] if _cursor_before(r, "created_at", a.get("before"),
                                                                              a.get("before_id"))]
            shown = replies[len(replies) - a["tail"]:] if a["tail"] else []
            if len(shown) < len(replies) and shown:
                out["next_before"], out["next_before_id"] = shown[0]["created_at"], shown[0]["id"]
            rows = [root, *shown]
        else:
            rows = folded(rows)
    elif a.get("roots_only"):
        rows = [{**t[0], "reply_count": len(t) - 1, "last_activity_at": last_activity[rid]}
                for rid, t in threads.items()]
    elif "recent" in a:
        order = sorted(threads, key=lambda rid: (last_activity[rid], rid), reverse=True)
        if a.get("before"):
            order = [rid for rid in order if (last_activity[rid], rid) < (a["before"], a["before_id"])]
        picked = order[:a["recent"]]
        if len(order) > len(picked):
            out["next_before"], out["next_before_id"] = last_activity[picked[-1]], picked[-1]
        rows = [c for rid in sorted(picked, key=lambda r: threads[r][0]["created_at"]) for c in folded(threads[rid])]
    else:
        rows = [c for t in threads.values() for c in (t if a.get("since") else folded(t))]
        rows.sort(key=lambda c: (c["created_at"], c["id"]))
    if a.get("since"):
        rows = [c for c in rows if c["created_at"] > a["since"]]
    if a.get("summary"):
        rows = [{**c, "content": _clip(c["content"])[0], "content_truncated": _clip(c["content"])[1]} for c in rows]
    if a.get("compact"):
        rows = [{k: v for k, v in c.items()
                 if v not in (None, [], {}) and k not in ("issue_id", "space_id", "source_run_id")
                 and not (k == "updated_at" and v == c.get("created_at"))} for c in rows]
    out["comments"] = rows
    return out


@_tool("issue_comment_add", "comment", "Post a comment or reply on an issue (multica issue comment add). When this "
       "run was triggered by a comment on the same issue, parent must be that triggering comment (or one merged "
       "into this run). Mentions [@Name](mention://employee/<id>) start that employee's run, or, if that employee is already running a turn on this issue, add this comment to that running turn instead (at most 10 comments per turn, and 3 from you per turn; beyond that it queues a run). Mentions inside code blocks or inline code do not count. A local image in the body, `![name](path)` with a file in your working directory, is uploaded and shown as an attachment automatically.", {
           "issue_id": _ISSUE_REF,
           "content": _p("string", "Markdown body"),
           "parent": _p("string", "Comment id to reply to"),
           "request_id": _p("string", "Stable ID for this submission. Reuse it only when retrying the same comment", maxLength=128),
           "type": _p("string", "comment (default) or progress_update", enum=["comment", "progress_update"]),
           "attachment_ids": _ISSUE_WRITE_PROPS["attachment_ids"],
       }, required=("issue_id", "content"))
def issue_comment_add(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    parent = args.get("parent") or None
    run = session.get(tm.TeamRun, ident.run_id) if ident.run_id else None
    # Multica agent reply guard：评论触发的运行在同一任务上只能回复触发它（或合并进来）的评论
    if run is not None and run.issue_id == issue.id and run.trigger_comment_id:
        allowed = [run.trigger_comment_id, *(run.coalesced_comment_ids_json or [])]
        if parent not in allowed:
            fix = f"set parent to {run.trigger_comment_id} or a coalesced comment id"
            message = (f"parent {parent} is not a comment this run may reply under; {fix}" if parent else
                       f"comment-triggered runs cannot create top-level comments; {fix}")
            raise TeamConflict(message, "REPLY_PARENT_REQUIRED",
                               data={"trigger_comment_id": run.trigger_comment_id, "allowed_parent_ids": allowed})
    outcomes: list[Any] = []
    comment = _svc(ctx, "comments", "create_comment")(
        session, ctx, issue_id=issue.id, content=args["content"], type=args.get("type") or "comment",
        parent_id=parent, attachment_ids=args.get("attachment_ids"), run_id=ident.run_id, outcomes=outcomes,
        request_id=args.get("request_id"),
        **_actor(ident))
    return {**_svc(ctx, "comments", "comment_view")(session, comment), "trigger_outcomes": outcomes}


_COMMENT_ID = _p("string", "Comment id")


@_tool("issue_comment_update", "comment", "Edit your own comment. New mentions use the editing run's permissions; "
       "a digital employee cannot trigger itself again on the same issue.", {
    "comment_id": _COMMENT_ID, "content": _p("string", "New Markdown body"),
    "expected_revision": _p("integer", "Fail with a conflict if the comment changed since this revision"),
}, required=("comment_id", "content"))
def issue_comment_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    comment = _comment(session, ctx, ident, args["comment_id"])
    outcomes: list[Any] = []
    comment = _svc(ctx, "comments", "update_comment")(
        session, ctx, comment.id, content=args["content"], expected_revision=args.get("expected_revision"),
        outcomes=outcomes, run_id=ident.run_id, **_actor(ident))
    return {**_svc(ctx, "comments", "comment_view")(session, comment), "trigger_outcomes": outcomes}


@_tool("issue_comment_delete", "comment", "Delete your own comment (multica issue comment delete).",
       {"comment_id": _COMMENT_ID}, required=("comment_id",))
def issue_comment_delete(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    comment = _comment(session, ctx, ident, args["comment_id"])
    _svc(ctx, "comments", "delete_comment")(session, ctx, comment.id, run_id=ident.run_id, **_actor(ident))
    return {"deleted": True}


@_tool("issue_comment_resolve", "comment", "Resolve a discussion (multica issue comment resolve): a thread root "
       "resolves the whole thread, a reply becomes its conclusion.", {"comment_id": _COMMENT_ID},
       required=("comment_id",))
def issue_comment_resolve(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    comment = _comment(session, ctx, ident, args["comment_id"])
    root = _svc(ctx, "comments", "resolve_comment")(session, ctx, comment.id, run_id=ident.run_id, **_actor(ident))
    return _svc(ctx, "comments", "comment_view")(session, root)


@_tool("issue_comment_unresolve", "comment", "Reopen a resolved discussion (multica issue comment unresolve).",
       {"comment_id": _COMMENT_ID}, required=("comment_id",))
def issue_comment_unresolve(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    comment = _comment(session, ctx, ident, args["comment_id"])
    root = _svc(ctx, "comments", "unresolve_comment")(session, ctx, comment.id, run_id=ident.run_id,
                                                      **_actor(ident))
    return _svc(ctx, "comments", "comment_view")(session, root)


# ---------------------------------------------------------------------------
# label / property
# ---------------------------------------------------------------------------


def _label_view(row: tm.TeamLabel) -> dict[str, Any]:
    return {"id": row.id, "name": row.name, "color": row.color, "description": row.description,
            "resource_type": row.resource_type or "issue"}


def _property_view(row: tm.TeamProperty) -> dict[str, Any]:
    return {"id": row.id, "name": row.name, "type": row.type, "description": row.description,
            "config": row.config_json or {}, "archived_at": row.archived_at}


_LABEL_RESOURCE = _p("string", "What the label is for: issue (default) or skill (multica --resource-type)",
                     enum=["issue", "skill"])


@_tool("label_list", "label", "Labels of this team space (multica label list).", {"resource_type": _LABEL_RESOURCE})
def label_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    rows = session.scalars(select(tm.TeamLabel).where(tm.TeamLabel.space_id == ident.space_id,
                                                      tm.TeamLabel.resource_type == args.get("resource_type", "issue"))
                           .order_by(tm.TeamLabel.name))
    return {"labels": [_label_view(r) for r in rows]}


_LABEL_REF = _p("string", "Label name or id")


@_tool("label_get", "label", "One label (multica label get).", {"label_id": _LABEL_REF,
                                                                  "resource_type": _LABEL_RESOURCE},
       required=("label_id",))
def label_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return _label_view(_label(session, ident, args["label_id"], args.get("resource_type", "issue")))


_LABEL_PROPS = {"name": _p("string", "Label name (at most 64 characters)"), "color": _p("string", "#rrggbb"),
                "description": _p("string", "Description")}


@_tool("label_create", "label", "Create a team-space label (multica label create).",
       {**_LABEL_PROPS, "resource_type": _LABEL_RESOURCE}, required=("name", "color"))
def label_create(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _svc(ctx, "issues", "create_label")(session, ctx, space_id=ident.space_id, fields=dict(args),
                                              **_actor(ident))
    return _label_view(row)


@_tool("label_update", "label", "Rename or recolor a label (multica label update).",
       {"label_id": _LABEL_REF, "resource_type": _LABEL_RESOURCE, **_LABEL_PROPS}, required=("label_id",))
def label_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    label = _label(session, ident, args["label_id"], args.get("resource_type", "issue"))
    fields = {k: v for k, v in args.items() if k not in ("label_id", "resource_type")}
    return _label_view(_svc(ctx, "issues", "update_label")(session, ctx, label.id, fields=fields, **_actor(ident)))


@_tool("label_delete", "label", "Delete a label and remove it from every issue (multica label delete).",
       {"label_id": _LABEL_REF, "resource_type": _LABEL_RESOURCE}, required=("label_id",))
def label_delete(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    label = _label(session, ident, args["label_id"], args.get("resource_type", "issue"))
    _svc(ctx, "issues", "delete_label")(session, ctx, label.id, **_actor(ident))
    return {"deleted": True}


def _issue_labels(session: Session, issue: tm.TeamIssue) -> list[tm.TeamLabel]:
    q = select(tm.TeamLabel).join(tm.TeamIssueLabel, tm.TeamIssueLabel.label_id == tm.TeamLabel.id)
    return list(session.scalars(q.where(tm.TeamIssueLabel.issue_id == issue.id).order_by(tm.TeamLabel.name)))


@_tool("issue_label_list", "label", "Labels on an issue (multica issue label list).", {"issue_id": _ISSUE_REF},
       required=("issue_id",))
def issue_label_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return {"labels": [_label_view(r) for r in _issue_labels(session, _issue(session, ctx, ident, args["issue_id"]))]}


def _relabel(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any], add: bool) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    label = _label(session, ident, args["label"])
    ids = {r.id for r in _issue_labels(session, issue)}
    ids = ids | {label.id} if add else ids - {label.id}
    result = _update(session, ctx, ident, issue, {"label_ids": sorted(ids)})
    return {"issue_id": issue.id, "labels": result.get("labels", [])}


@_tool("issue_label_add", "label", "Add a label to an issue (multica issue label add).",
       {"issue_id": _ISSUE_REF, "label": _LABEL_REF}, required=("issue_id", "label"))
def issue_label_add(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return _relabel(session, ctx, ident, args, True)


@_tool("issue_label_remove", "label", "Remove a label from an issue (multica issue label remove).",
       {"issue_id": _ISSUE_REF, "label": _LABEL_REF}, required=("issue_id", "label"))
def issue_label_remove(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return _relabel(session, ctx, ident, args, False)


_METADATA_KEY = _p("string", "Metadata key, ^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$")


def _metadata(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any], **kw: Any) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    if kw:
        _svc(ctx, "issues", "set_metadata")(session, ctx, issue.id, args["key"], args.get("value"), run_id=ident.run_id,
                                            **kw, **_actor(ident))
    return {"issue_id": issue.id, "metadata": issue.metadata_json or {}, "issue_revision": int(issue.revision)}


@_tool("issue_metadata_list", "issue", "Per-issue metadata: a flat key/value map for pipeline state such as a PR "
       "number or waiting_on (multica issue metadata list).", {"issue_id": _ISSUE_REF}, required=("issue_id",))
def issue_metadata_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return _metadata(session, ctx, ident, args)


@_tool("issue_metadata_get", "issue", "Read one metadata key (multica issue metadata get); value is null when the key "
       "is not set.", {"issue_id": _ISSUE_REF, "key": _METADATA_KEY}, required=("issue_id", "key"))
def issue_metadata_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    metadata = issue.metadata_json or {}
    return {"issue_id": issue.id, "key": args["key"], "value": metadata.get(args["key"]), "found": args["key"] in metadata}


@_tool("issue_metadata_set", "issue", "Set one metadata key (multica issue metadata set). Values are a string, "
       "number or boolean; at most 50 keys and 8KB per issue.", {
           "issue_id": _ISSUE_REF, "key": _METADATA_KEY,
           "value": _p(["string", "number", "boolean"], "Value to store")}, required=("issue_id", "key", "value"))
def issue_metadata_set(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return _metadata(session, ctx, ident, args, delete=False)


@_tool("issue_metadata_delete", "issue", "Delete one metadata key (multica issue metadata delete).",
       {"issue_id": _ISSUE_REF, "key": _METADATA_KEY}, required=("issue_id", "key"))
def issue_metadata_delete(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return _metadata(session, ctx, ident, args, delete=True)


@_tool("property_list", "property", "Custom property definitions of this team space (multica property list).",
       {"include_archived": _p("boolean", "Include archived properties")})
def property_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    q = select(tm.TeamProperty).where(tm.TeamProperty.space_id == ident.space_id, tm.TeamProperty.deleted_at.is_(None))
    if not args.get("include_archived"):
        q = q.where(tm.TeamProperty.archived_at.is_(None))
    return {"properties": [_property_view(r) for r in session.scalars(q.order_by(tm.TeamProperty.position))]}


_PROPERTY_REF = _p("string", "Property name or id")


@_tool("property_get", "property", "One custom property definition with its options (multica property get).",
       {"property_id": _PROPERTY_REF}, required=("property_id",))
def property_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return _property_view(_property(session, ident, args["property_id"]))


def _property_admin(session: Session, ident: RunIdentity) -> None:
    if _owner_role(session, ident)[1] not in (ROLE_OWNER, ROLE_ADMIN):
        raise TeamForbidden("only team-space owners or admins can manage custom properties", "team_admin_required")


def _options(raw: list[str], existing: list[dict[str, Any]]) -> dict[str, Any]:
    """``"Name"`` / ``"Name:#rrggbb"`` → 选项表；同名（不分大小写）的沿用原选项 id，任务上的值不丢（Multica parseOptionFlags）。"""
    ids = {str(o.get("name", "")).lower(): o["id"] for o in existing}
    out = []
    for item in raw:
        name, sep, color = item.rpartition(":#")
        name, color = (name, "#" + color) if sep and name else (item, None)
        opt: dict[str, Any] = {"name": name.strip(), "color": color}
        if name.strip().lower() in ids:
            opt["id"] = ids[name.strip().lower()]
        out.append(opt)
    return {"options": out}


_OPTIONS = _p("array", "select / multi_select only: options as \"Name\" or \"Name:#rrggbb\"", items={"type": "string"})


@_tool("property_create", "property", "Create a custom property definition (multica property create). Needs the "
       "employee owner to be a team-space owner or admin.", {
           "name": _p("string", "Property name (at most 32 characters)"),
           "type": _p("string", "Property type; it cannot be changed later", enum=list(PROPERTY_TYPES)),
           "description": _p("string", "Description"),
           "options": _OPTIONS,
       }, required=("name", "type"))
def property_create(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    _property_admin(session, ident)
    body = {k: args[k] for k in ("name", "type", "description") if k in args}
    if "options" in args:
        body["config"] = _options(args["options"], [])
    return _property_view(_svc(ctx, "issues", "new_property")(session, ident.space_id, body, **_actor(ident)))


def _live_property(session: Session, ident: RunIdentity, ref: Any) -> tm.TeamProperty:
    row = _property(session, ident, ref)
    if row.deleted_at:
        raise TeamNotFound(f"property not found: {ref}", "team_property_not_found")
    return row


@_tool("property_update", "property", "Change a property definition's name, description or options; the type is "
       "fixed (multica property update). options REPLACES the whole option list; options are matched by name so "
       "issue values keep pointing at them. Needs the employee owner to be a team-space owner or admin.", {
           "property_id": _PROPERTY_REF, "name": _p("string", "New name"), "description": _p("string", "Description"),
           "options": _OPTIONS,
       }, required=("property_id",))
def property_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    _property_admin(session, ident)
    row = _live_property(session, ident, args["property_id"])
    body = {k: args[k] for k in ("name", "description") if k in args}
    if "options" in args:
        body["config"] = _options(args["options"], (row.config_json or {}).get("options", []))
    if not body:
        raise _bad("nothing to update; give name, description or options")
    _svc(ctx, "issues", "edit_property")(session, row, body, **_actor(ident))
    return _property_view(row)


def _archive_property(archived: bool) -> Handler:
    def handler(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        _property_admin(session, ident)
        row = _live_property(session, ident, args["property_id"])
        _svc(ctx, "issues", "edit_property")(session, row, {"archived": archived}, **_actor(ident))
        return _property_view(row)

    return handler


_tool("property_archive", "property", "Archive a property definition: hidden from pickers, issue values kept "
      "(multica property archive). Needs the employee owner to be a team-space owner or admin.",
      {"property_id": _PROPERTY_REF}, required=("property_id",))(_archive_property(True))
_tool("property_unarchive", "property", "Restore an archived property definition (multica property unarchive). "
      "Needs the employee owner to be a team-space owner or admin.",
      {"property_id": _PROPERTY_REF}, required=("property_id",))(_archive_property(False))


@_tool("issue_property_list", "property", "Custom property values on an issue (multica issue property list).",
       {"issue_id": _ISSUE_REF}, required=("issue_id",))
def issue_property_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return {"properties": issue_get(session, ctx, ident, args)["properties_resolved"]}


@_tool("issue_property_set", "property", "Set a custom property value on an issue (multica issue property set). "
       "select types take option ids, actor types take \"member:<user id>\".", {
           "issue_id": _ISSUE_REF, "name": _PROPERTY_REF,
           "value": _p(["string", "number", "boolean", "array"], "Value for the property type")},
       required=("issue_id", "name", "value"))
def issue_property_set(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    prop = _property(session, ident, args["name"])
    return _update(session, ctx, ident, issue, {"properties": {prop.id: args["value"]}})


@_tool("issue_property_unset", "property", "Clear a custom property value on an issue (multica issue property unset).",
       {"issue_id": _ISSUE_REF, "name": _PROPERTY_REF}, required=("issue_id", "name"))
def issue_property_unset(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    issue = _issue(session, ctx, ident, args["issue_id"])
    prop = _property(session, ident, args["name"])
    return _update(session, ctx, ident, issue, {"properties": {prop.id: None}})


# ---------------------------------------------------------------------------
# project
# ---------------------------------------------------------------------------

_PROJECT_REF = _p("string", "Project id or title")
_PROJECT_PROPS = {
    "visibility": _p("string", "Project access (people can change it)", enum=["workspace", "private"]),
    "member_ids": _p("array", "Team member IDs to add to a private project", items={"type": "string", "maxLength": 64}),
    "title": _p("string", "Project title"),
    "description": _p("string", "Description (included in the context of runs on its issues)"),
    "icon": _p("string", "Emoji icon"),
    "status": _p("string", "Status", enum=["planned", "in_progress", "paused", "completed", "cancelled"]),
    "priority": _p("string", "Priority", enum=["urgent", "high", "medium", "low", "none"]),
    "lead": _p(["string", "null"], "Lead: member or digital employee name / id"),
    "start_date": _p(["string", "null"], "YYYY-MM-DD"),
    "due_date": _p(["string", "null"], "YYYY-MM-DD"),
}


def _project_fields(session: Session, ident: RunIdentity, args: dict[str, Any]) -> dict[str, Any]:
    fields = {k: v for k, v in args.items() if k in _PROJECT_PROPS and k != "lead"}
    if "lead" in args:
        if args["lead"]:
            kind, ref = _resolve_actor(session, ident.space_id, args["lead"])
            if kind == ACTOR_SQUAD:
                raise _bad("a project lead must be a member or a digital employee")
            fields["lead_type"], fields["lead_id"] = kind, ref
        else:
            fields["lead_type"] = fields["lead_id"] = None
    return fields


def _project_view(session: Session, ctx: TeamContext, row: tm.TeamProject) -> dict[str, Any]:
    return _svc(ctx, "projects", "project_view")(session, row)


@_tool("project_list", "project", "List projects you can access in this team space. Filters support comma-separated values.",
       {"status": _p("string", "Filter by status"), "priority": _p("string", "Filter by priority"),
        "lead": _p("string", "Filter by member:<id>, employee:<id>, or none"),
        "q": _p("string", "Title or description contains"),
        "sort": _p("string", "Sort field", enum=["name", "priority", "status", "progress", "start_date", "due_date",
                                                   "created_at", "last_activity_at"]),
        "direction": _p("string", "Sort direction", enum=["asc", "desc"]),
        "limit": _p("integer", "Max projects to return", minimum=1, maximum=200),
        "offset": _p("integer", "Projects to skip", minimum=0),
        "archived": _p("boolean", "List only archived projects"),
        "include_archived": _p("boolean", "Include archived projects along with active projects")})
def project_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return {"projects": _svc(ctx, "projects", "list_projects")(session, ident.space_id,
                                                             access.for_identity(session, ident), args)}


@_tool("project_progress", "project", "Read a visible project's progress, weekly history, estimated completion date "
       "and completed and total task counts by assignee and label. Excludes cancelled tasks from scope and distribution.",
       {"project_id": _PROJECT_REF}, required=("project_id",))
def project_progress(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.project_progress import project_progress as progress

    return progress(session, _project(session, ident, args["project_id"]))


@_tool("project_activity", "project", "Read recent task activity in a visible project, with historical changes and the task’s current status.",
       {"project_id": _p("string", "Project ID."),
        "before": _p("string", "next_cursor from the preceding activity page.")}, ("project_id",))
def project_activity(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.projects import project_activity as activity

    row = _project(session, ident, args["project_id"])
    return activity(session, row, access.for_identity(session, ident), args.get("before"))


@_tool("project_get", "project", "One project with its resources (multica project get).", {"project_id": _PROJECT_REF},
       required=("project_id",))
def project_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _project(session, ident, args["project_id"])
    resources = _svc(ctx, "projects", "project_resources")(session, row.id)
    return {**_project_view(session, ctx, row),
            "resources": [_svc(ctx, "projects", "resource_view")(r) for r in resources]}


@_tool("project_member_list", "project", "List project members and the access manager.",
       {"project_id": _PROJECT_REF}, required=("project_id",))
def project_member_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.projects import _member_payload, _members

    project = _project(session, ident, args["project_id"])
    return _member_payload(project, _members(session, project))


@_tool("project_member_add", "project", "Add team members to a project you can manage as a person.",
       {"project_id": _PROJECT_REF, "user_ids": _PROJECT_PROPS["member_ids"]},
       required=("project_id", "user_ids"), visible=lambda _session, ident: ident.actor_type == ACTOR_MEMBER)
def project_member_add(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.projects import add_members

    return add_members(session, _project(session, ident, args["project_id"]).id, args["user_ids"], ident.employee_id)


@_tool("project_member_remove", "project", "Remove a project member as a person who manages access.",
       {"project_id": _PROJECT_REF, "user_id": _p("string", "Project member ID", maxLength=64)},
       required=("project_id", "user_id"), visible=lambda _session, ident: ident.actor_type == ACTOR_MEMBER)
def project_member_remove(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.projects import remove_member

    return remove_member(session, _project(session, ident, args["project_id"]).id, args["user_id"], ident.employee_id)


@_tool("project_resource_list", "project", "Resources attached to a project (multica project resource list).",
       {"project_id": _PROJECT_REF}, required=("project_id",))
def project_resource_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return {"resources": project_get(session, ctx, ident, args)["resources"]}


@_tool("project_create", "project", "Create a project (multica project create).", dict(_PROJECT_PROPS),
       required=("title",))
def project_create(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _svc(ctx, "projects", "create_project")(session, ctx, space_id=ident.space_id,
                                                  fields=_project_fields(session, ident, args), **_actor(ident))
    return _project_view(session, ctx, row)


@_tool("project_update", "project", "Update project fields (multica project update).",
       {"project_id": _PROJECT_REF, **_PROJECT_PROPS}, required=("project_id",))
def project_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _project(session, ident, args["project_id"])
    fields = _project_fields(session, ident, {k: v for k, v in args.items() if k != "project_id"})
    row = _svc(ctx, "projects", "update_project")(session, ctx, row.id, fields=fields, **_actor(ident))
    return _project_view(session, ctx, row)


@_tool("project_status", "project", "Change a project's status (multica project status).",
       {"project_id": _PROJECT_REF, "status": _PROJECT_PROPS["status"]}, required=("project_id", "status"))
def project_status(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return project_update(session, ctx, ident, args)


@_tool("project_set_archived", "project", "Archive or restore a team project. Returns paused_autopilot_ids for automations "
       "paused by this archive. Restoring a project leaves those automations paused.",
       {"project_id": _PROJECT_REF, "archived": _p("boolean", "True to archive; false to restore")},
       required=("project_id", "archived"))
def project_set_archived(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _project(session, ident, args["project_id"])
    return _svc(ctx, "projects", "set_project_archived")(session, ctx, row, args["archived"], **_actor(ident))


@_tool("project_delete", "project", "Delete a project; its issues stay and lose the project (multica project "
       "delete). Needs the employee owner to be a team-space owner or admin.", {"project_id": _PROJECT_REF},
       required=("project_id",))
def project_delete(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _project(session, ident, args["project_id"])
    if _owner_role(session, ident)[1] not in (ROLE_OWNER, ROLE_ADMIN):
        raise TeamForbidden("only team-space owners or admins can delete projects", "team_admin_required")
    _svc(ctx, "projects", "delete_project")(session, ctx, row.id, **_actor(ident))
    return {"deleted": True}


_RESOURCE_PROPS = {
    # SVN 暂时隐藏（ADR-0039）：员工不能挂 SVN 仓库
    "kind": _p("string", "awb (a shared folder kept by Kwork, or a Git repository checked out per task on its own "
               "branch) or ssh (a remote machine every digital employee working in this project can reach with "
               "kwork_ssh during its runs, with the login stored on the project; authorized owners, admins, and project "
               "leads can browse it read-only in the project Files page; it is not a working directory)",
               enum=["awb", "ssh"]),
    "ref": _p("object", "awb: {source: shared} for the project's shared folder (one per project; files are managed "
              "with the project_file_* tools), {source: git, git_url, ref?} for an existing repository, or {source: "
              "new, name?} to create a new private repository on the team space's GitLab (add only); ssh: {host, port?, user, auth (password or key), dir?} "
              "where dir is the usual absolute directory employees start in (people can choose it in the resource form); the machine's id in kwork_ssh "
              "becomes user@host (with :port when not 22)"),
    "secret": _p("string", "ssh only: the password, or the private key text. Required when adding, and when changing "
                 "the host, port, user or auth; leave it out to keep the saved one. Never returned. Only team-space "
                 "owners / admins and the project's lead when that lead is a person (a digital employee lead cannot) "
                 "can add or change an ssh machine; it logs in once with these "
                 "details and saves nothing if that fails (team_ssh_login_failed)"),
    "label": _p("string", "Display label"),
}


@_tool("project_resource_add", "project", "Attach a resource to a project. To copy an SSH host from your personal Solo settings, use the desktop project resource form.",
       {"project_id": _PROJECT_REF, **_RESOURCE_PROPS}, required=("project_id", "kind", "ref"))
def project_resource_add(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _project(session, ident, args["project_id"])
    fields = {k: v for k, v in args.items() if k != "project_id"}
    res = _svc(ctx, "projects", "add_resource")(session, ctx, row.id, fields=fields, **_actor(ident))
    return _svc(ctx, "projects", "resource_view")(res)


_RESOURCE_ID = _p("string", "Project resource id")


@_tool("project_resource_update", "project", "Change a project resource (multica project resource update).",
       {"resource_id": _RESOURCE_ID, "ref": _RESOURCE_PROPS["ref"], "secret": _RESOURCE_PROPS["secret"],
        "label": _RESOURCE_PROPS["label"]},
       required=("resource_id",))
def project_resource_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    res = _in_space(session, tm.TeamProjectResource, ident, args["resource_id"], "project resource")
    fields = {k: v for k, v in args.items() if k != "resource_id"}
    res = _svc(ctx, "projects", "update_resource")(session, ctx, res.id, fields=fields, **_actor(ident))
    return _svc(ctx, "projects", "resource_view")(res)


@_tool("project_resource_remove", "project", "Detach a resource from its project (multica project resource remove).",
       {"resource_id": _RESOURCE_ID}, required=("resource_id",))
def project_resource_remove(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    res = _in_space(session, tm.TeamProjectResource, ident, args["resource_id"], "project resource")
    _svc(ctx, "projects", "remove_resource")(session, ctx, res.id, **_actor(ident))
    return {"deleted": True}


_SHARED_ID = _p("string", "Project resource id of a shared folder (see project_get)")
_SHARED_PATH = _p("string", "Path inside the shared folder, e.g. `reports/2026/q1.xlsx`")


def _shared(session: Session, ident: RunIdentity, resource_id: Any) -> tm.TeamProjectResource:
    from awb_cp.team import project_files

    res = _in_space(session, tm.TeamProjectResource, ident, resource_id, "project resource")
    if not project_files.is_shared(res):
        raise TeamError("this resource is not a shared folder", "team_invalid")
    return res


@_tool("project_file_list", "project", "List one folder of a project's shared folder: sub-folders and files with "
       "size, who changed them last and in which issue.", {
           "resource_id": _SHARED_ID, "path": _p("string", "Folder inside the shared folder; empty for the top")},
       required=("resource_id",))
def project_file_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team import project_files

    res = _shared(session, ident, args["resource_id"])
    where = project_files.norm_path(args.get("path"), allow_root=True)
    return {"path": where, "entries": project_files.list_dir(session, res, where)}


@_tool("project_file_download", "project", "Download a file from a project's shared folder into output_dir (default: "
       "your working directory); a folder path downloads the folder as a .zip. Returns the saved path.", {
           "resource_id": _SHARED_ID, "path": _SHARED_PATH,
           "output_dir": _p("string", "Directory to save into, relative to your working directory")},
       required=("resource_id", "path"))
def project_file_download(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    import io
    import posixpath
    import zipfile

    from awb_cp.team import project_files

    res = _shared(session, ident, args["resource_id"])
    where = project_files.norm_path(args["path"])
    rows = [r for r in project_files._subtree(session, res.id, where) if r.kind == "file"]  # noqa: SLF001
    if not rows:
        raise TeamNotFound(f"{where!r} not found", "team_project_file_not_found")
    if sum(int(r.size_bytes) for r in rows) > MAX_TOOL_BYTES:
        raise TeamError(f"more than {MAX_TOOL_BYTES // (1024 * 1024)} MiB; download single files", "TOO_LARGE")
    try:
        if len(rows) == 1 and rows[0].path == where:
            data, name = ctx.objects.get_bytes(rows[0].object_key), posixpath.basename(where)
        else:
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
                for r in rows:
                    archive.writestr(r.path[len(where) + 1:], ctx.objects.get_bytes(r.object_key))
            data, name = buf.getvalue(), posixpath.basename(where) + ".zip"
    except ObjectNotFound:
        raise TeamNotFound("file content is missing", "team_project_file_not_found") from None
    return {"filename": name, "size_bytes": len(data), "content_base64": base64.b64encode(data).decode("ascii")}


@_tool("project_file_upload", "project", "Write a file into a project's shared folder (creates it, or replaces it; "
       "the old version stays in its history). Give local_path (a file in your working directory, read by the tool "
       "bridge) or content / content_base64.", {
           "resource_id": _SHARED_ID, "path": _SHARED_PATH,
           "local_path": _p("string", "Local file to upload, relative to your working directory"),
           "content": _p("string", "Text file content"), "content_base64": _p("string", "File content, base64")},
       required=("resource_id", "path"))
def project_file_upload(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team import project_files

    res = _shared(session, ident, args["resource_id"])
    where = project_files.norm_path(args["path"])
    if args.get("content_base64") is not None:
        data = base64.b64decode(str(args["content_base64"]))
    elif args.get("content") is not None:
        data = str(args["content"]).encode("utf-8")
    else:
        raise TeamError("give local_path, content or content_base64", "INVALID_ARGS")
    if len(data) > MAX_TOOL_BYTES:
        raise TeamError(f"file is larger than {MAX_TOOL_BYTES // (1024 * 1024)} MiB", "TOO_LARGE")
    project_files.save_bytes(session, ctx, res, where, data, base=None, run_id=ident.run_id, issue_id=ident.issue_id,
                             **_actor(ident))
    project_files.notify(session, res, [where], **_actor(ident))
    return project_files.file_view(project_files._row(session, res.id, where))  # noqa: SLF001


@_tool("project_file_delete", "project", "Delete a file or folder from a project's shared folder (it can be restored "
       "from its history in the app).", {"resource_id": _SHARED_ID, "path": _SHARED_PATH},
       required=("resource_id", "path"))
def project_file_delete(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team import project_files

    res = _shared(session, ident, args["resource_id"])
    where = project_files.norm_path(args["path"])
    removed = project_files.delete_path(session, res, where, base=None, run_id=ident.run_id, issue_id=ident.issue_id,
                                        **_actor(ident))
    project_files.notify(session, res, removed or [where], **_actor(ident))
    return {"deleted": removed}


# ---------------------------------------------------------------------------
# workflow（multica workflow … / project workflow get|set）
# ---------------------------------------------------------------------------

_WORKFLOW_REF = _p("string", "Workflow id, exact name, or default (the team space's Default workflow)")
_HANDLER = _p("string", "Who takes the issue when it enters this status: none (keep the assignee), project_lead, "
                        "or a member, digital employee or squad name or id. For a squad, its current leader runs the step.")
_STATUS_ICON = _p("string", "Status display icon. An empty string uses the category default.", enum=list(ICONS))
_STATUS_REF = _p("string", "Status catalog ID, key, or exact name. Name matches prefer active statuses.")
_STATUS_FIELDS = {
    "name": _p("string", "Status name (1–64 characters)", maxLength=64),
    "description": _p("string", "Status description (up to 256 characters)", maxLength=256),
    "color": _p("string", "Hex color #rrggbb"),
    "icon": _STATUS_ICON,
}
_STEP_ITEM = {"type": "object", "additionalProperties": False, "properties": {
    "status_key": _p("string", "An existing status key (see space_get statuses)"),
    "new_status": {"type": "object", "additionalProperties": False, "required": ["name"],
                   "description": "Instead of status_key: reuse the status with this name, or create it (creating "
                                  "needs a team-space owner / admin)",
                   "properties": {"name": {"type": "string"},
                                  "category": {"type": "string", "enum": list(CATEGORIES)},
                                  "color": {"type": "string", "description": "#rrggbb"}, "icon": _STATUS_ICON}},
    "handler": _HANDLER,
    "instructions": _p("string", "What the handler should do in this step"),
    "next_status_key": _p("string", "Where the handler moves the issue when done (default: the next column)"),
    "back_status_key": _p("string", "Where the issue goes back when this step rejects the work")}}
_STATUS_MAPPING = _p("object", "{removed status key: destination status key} for issues sitting on statuses the "
                               "workflow no longer lists; a dry_run tells you which ones need a destination")
_DRY_RUN = _p("boolean", "Only return the status migration plan, change nothing")


def _workflows(ctx: TeamContext) -> Any:
    return ctx.services["workflows"]


def _workflow(session: Session, ctx: TeamContext, ident: RunIdentity, ref: Any) -> tm.TeamWorkflow:
    if str(ref or "").strip().lower() == "default":
        return _workflows(ctx).ensure_default(session, ident.space_id)
    return _by_id_or_name(session, tm.TeamWorkflow, ident, ref, "workflow", tm.TeamWorkflow.name)


def _handler(session: Session, ident: RunIdentity, ref: Any) -> dict[str, Any]:
    ref = str(ref or "").strip()
    if ref in ("", "none", "project_lead"):
        return {"type": ref or "none"}
    kind, actor_id = _resolve_actor(session, ident.space_id, ref)
    return {"type": kind, "id": actor_id}


def _steps_in(session: Session, ident: RunIdentity, steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{**s, "handler": _handler(session, ident, s.get("handler"))} for s in steps]


def _workflow_body(session: Session, ident: RunIdentity, args: dict[str, Any]) -> dict[str, Any]:
    body = {k: args[k] for k in ("name", "description", "status_mapping", "dry_run") if k in args}
    if "steps" in args:
        body["steps"] = _steps_in(session, ident, args["steps"])
    return body


@_tool("workflow_list", "workflow", "Workflows of this team space with the projects using each (multica workflow "
       "list). Default applies to projects that chose no workflow.")
def workflow_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return _workflows(ctx).list_for(session, ident.space_id, _owner(session, ident), access.for_identity(session, ident))


@_tool("workflow_get", "workflow", "One workflow: its statuses in order and who each one hands the issue to "
       "(multica workflow get).", {"workflow": _WORKFLOW_REF}, required=("workflow",))
def workflow_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return _workflows(ctx)._view_one(session, _workflow(session, ctx, ident, args["workflow"]), access.for_identity(session, ident))  # noqa: SLF001


@_tool("workflow_create", "workflow", "Create a workflow; you (or your owner) become its owner (multica workflow "
       "create). backlog / todo come first and blocked / done / cancelled last whatever the order given; todo, done "
       "and cancelled are added when missing. Projects keep their workflow until switched with "
       "project_workflow_set.", {
           "name": _p("string", "Name (1-64 characters, not Default)"),
           "description": _p("string", "Description"),
           "steps": _p("array", "The statuses (columns) and their handoffs", items=_STEP_ITEM),
       }, required=("name", "steps"))
def workflow_create(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return _workflows(ctx).create_for(session, ident.space_id, _owner(session, ident),
                                      _workflow_body(session, ident, args))


@_tool("workflow_update", "workflow", "Change a workflow's name, description or steps; steps replaces every step "
       "(multica workflow update). Issues of projects using it that sit on a removed status need status_mapping; "
       "try dry_run first. Only the workflow's owner and team-space owners / admins (Default: owners / admins).", {
           "workflow": _WORKFLOW_REF, "name": _p("string", "New name"), "description": _p("string", "Description"),
           "steps": _p("array", "All steps, replacing the current ones", items=_STEP_ITEM),
           "status_mapping": _STATUS_MAPPING, "dry_run": _DRY_RUN,
       }, required=("workflow",))
def workflow_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _workflow(session, ctx, ident, args["workflow"])
    return _workflows(ctx).update_for(session, row.id, _owner(session, ident), _workflow_body(session, ident, args))


@_tool("workflow_delete", "workflow", "Delete a workflow no project uses (multica workflow delete). Default cannot be "
       "deleted.", {"workflow": _WORKFLOW_REF}, required=("workflow",))
def workflow_delete(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    row = _workflow(session, ctx, ident, args["workflow"])
    return _workflows(ctx).delete_for(session, row.id, _owner(session, ident))


@_tool("workflow_handoff_set", "workflow", "Set one step's handoff (multica workflow handoff set): who takes the "
       "issue, the instructions, where it goes next or back. Fields you leave out keep their value; an empty string "
       "clears next_status_key / back_status_key. With copy_for_project the workflow stays as it is and the change "
       "goes to a copy only that project switches to.", {
           "workflow": _WORKFLOW_REF, "status_key": _p("string", "The step's status key"), "handler": _HANDLER,
           "instructions": _p("string", "What the handler should do in this step"),
           "next_status_key": _p("string", "Where the handler moves the issue when done"),
           "back_status_key": _p("string", "Where the issue goes back when the step rejects the work"),
           "copy_for_project": _p("string", "Project id or title: change a copy of the workflow for this project only"),
       }, required=("workflow", "status_key"))
def workflow_handoff_set(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    wf = _workflows(ctx)
    row = _workflow(session, ctx, ident, args["workflow"])
    current = wf.flow_of(row).step(args["status_key"]) or {}
    body: dict[str, Any] = {k: current[k] for k in ("handler", "instructions", "next_status_key", "back_status_key")
                            if k in current}
    body.update({k: args[k] for k in ("instructions", "next_status_key", "back_status_key") if k in args})
    if "handler" in args:
        body["handler"] = _handler(session, ident, args["handler"])
    if args.get("copy_for_project"):
        body["copy_for_project_id"] = _project(session, ident, args["copy_for_project"]).id
    return wf.set_handoff_for(session, ctx, row.id, args["status_key"], _owner(session, ident), body)


@_tool("issue_status_list", "workflow", "List the team space's status catalog by lifecycle category and position. "
       "Use issue_status to move an issue between statuses.",
       {"include_archived": _p("boolean", "Include archived statuses alongside active statuses")})
def issue_status_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    statuses = _workflows(ctx).list_statuses_for(session, ident.space_id, _owner(session, ident),
                                                include_archived=args.get("include_archived", False))
    return {"statuses": statuses}


@_tool("issue_status_get", "workflow", "Read a status definition, including archived entries.",
       {"status": _STATUS_REF}, required=("status",))
def issue_status_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return _workflows(ctx).get_status_for(session, ident.space_id, _owner(session, ident), args["status"])


@_tool("issue_status_create", "workflow", "Create a custom catalog status and add it to the Default workflow. "
       "Requires a team space owner or admin.", {
           **_STATUS_FIELDS,
           "category": _p("string", "Lifecycle category", enum=list(CATEGORIES)),
           "key": _p("string", "Stable key, derived from the name when left out", maxLength=32),
       }, required=("name", "category", "color"))
def issue_status_create(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    if not args["color"].strip():
        raise _bad("color is required; use #rrggbb")
    return _workflows(ctx).create_status_for(session, ident.space_id, _owner(session, ident), args)


@_tool("issue_status_update", "workflow", "Update the name, description, color, icon, or position of an active custom "
       "status. Requires a team space owner or admin.", {
           "status": _STATUS_REF,
           **_STATUS_FIELDS,
           "position": _p("number", "Sort position within the lifecycle category"),
       }, required=("status",))
def issue_status_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    body = {key: value for key, value in args.items() if key != "status"}
    if not body:
        raise _bad("give a name, description, color, icon, or position to update")
    wf = _workflows(ctx)
    status = wf.resolve_status(session, ident.space_id, args["status"])
    return wf.update_status_for(session, status.id, _owner(session, ident), body)


@_tool("issue_status_archive", "workflow", "Archive a custom status once no issues or named workflows use it. "
       "Requires a team space owner or admin.", {"status": _STATUS_REF}, required=("status",))
def issue_status_archive(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    wf = _workflows(ctx)
    status = wf.resolve_status(session, ident.space_id, args["status"])
    return wf.archive_status_for(session, status.id, _owner(session, ident))


@_tool("workflow_status_set_icon", "workflow", "Change a custom status's display icon. Needs a team-space "
       "owner / admin. To move an issue to another status, use issue_status.", {
           "status_key": _p("string", "Custom status key from space_get statuses"),
           "icon": _STATUS_ICON,
       }, required=("status_key", "icon"))
def workflow_status_set_icon(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return _workflows(ctx).set_status_icon_for(session, ident.space_id, args["status_key"], _owner(session, ident),
                                              args["icon"])


@_tool("project_workflow_get", "workflow", "The workflow a project uses now (multica project workflow get).",
       {"project": _PROJECT_REF}, required=("project",))
def project_workflow_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    wf = _workflows(ctx)
    project = _project(session, ident, args["project"])
    row = session.get(tm.TeamWorkflow, project.workflow_id) if project.workflow_id else None
    if row is None or row.space_id != ident.space_id:
        row = wf.ensure_default(session, ident.space_id)
    return {"project_id": project.id, "workflow": wf._view_one(session, row, access.for_identity(session, ident))}  # noqa: SLF001


@_tool("project_workflow_set", "workflow", "Switch a project to another workflow, or back to default (multica "
       "project workflow set). Issues on statuses the new workflow lacks need status_mapping; try dry_run first. "
       "Nothing is reassigned and no run starts. Team-space owners / admins, or the project's lead when that lead is "
       "a person (a digital employee lead cannot switch it).", {
           "project": _PROJECT_REF, "workflow": _WORKFLOW_REF, "status_mapping": _STATUS_MAPPING, "dry_run": _DRY_RUN,
       }, required=("project", "workflow"))
def project_workflow_set(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    project = _project(session, ident, args["project"])
    row = _workflow(session, ctx, ident, args["workflow"])
    body = {"workflow_id": None if row.is_default else row.id,
            **{k: args[k] for k in ("status_mapping", "dry_run") if k in args}}
    return _workflows(ctx).set_project_workflow_for(session, ctx, project.id, _owner(session, ident), body)


# ---------------------------------------------------------------------------
# space（multica workspace get / member list）
# ---------------------------------------------------------------------------


@_tool("space_list", "space", "Team spaces you are a member of: id, slug, name, issue prefix and your role. Every other "
       "tool takes `space` (id, slug or name); it may be left out when you are in a single space.",
       visible=lambda _s, ident: ident.actor_type == ACTOR_MEMBER)
def space_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.spaces import list_member_spaces

    keys = ("id", "slug", "name", "issue_prefix", "role", "pinned_at")
    return {"spaces": [{key: space[key] for key in keys} for space in list_member_spaces(session, ident.employee_id)]}


@_tool("space_pin", "space", "Pin or unpin this team space in your own space switcher.",
       {"pinned": _p("boolean", "Whether to pin this space")}, required=("pinned",),
       visible=lambda _s, ident: ident.actor_type == ACTOR_MEMBER)
def space_pin(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.spaces import set_space_pinned

    return set_space_pinned(session, ident.space_id, ident.employee_id, args["pinned"])


@_tool("space_get", "space", "This team space: name, issue prefix, context, and the status catalog "
       "(multica workspace get).")
def space_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.spaces import space_view

    space = session.get(tm.TeamSpace, ident.space_id)
    if space is None:
        raise TeamNotFound("team space not found", "team_space_not_found")
    statuses = _workflows(ctx).ordered_statuses(session, ident.space_id)
    return {**space_view(space), "statuses": [{"key": s.key, "name": s.name, "category": s.category,
                                               "description": s.description} for s in statuses]}


@_tool("space_member_list", "space", "Human members of this team space with their roles (multica workspace member "
       "list). Mention a member as [@Name](mention://member/<user_id>).")
def space_member_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.spaces import member_view

    rows = session.execute(select(tm.TeamMember, cm.User).outerjoin(cm.User, cm.User.id == tm.TeamMember.user_id)
                           .where(tm.TeamMember.space_id == ident.space_id).order_by(tm.TeamMember.created_at))
    return {"members": [member_view(m, u) for m, u in rows]}


_SPACE_PROPS = {
    "name": _p("string", "Team space name"),
    "description": _p("string", "Short description"),
    "context": _p("string", "Shared context every digital employee reads"),
    "issue_prefix": _p("string", "Issue identifier prefix, e.g. ENG"),
    "icon": _p("string", "Icon (emoji)"),
}


def _owner(session: Session, ident: RunIdentity) -> str:
    """写操作算在谁头上：令牌背后的人（员工 = 它的所有者，Solo = 用户本人）。"""
    owner = _owner_role(session, ident)[0]
    if not owner:
        raise TeamForbidden("this digital employee has no owner", "team_forbidden")
    return owner


@_tool("space_create", "space", "Create a team space; you become its owner (multica workspace create). For a "
       "digital employee the owner is its owner. The new space is not the one this session is working in.",
       {**_SPACE_PROPS, "slug": _p("string", "URL slug: lowercase letters, numbers and hyphens")},
       required=("name", "slug"))
def space_create(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.spaces import create_space_row

    return create_space_row(session, _owner(session, ident), args)


@_tool("space_update", "space", "Change this team space's name, description, context, issue prefix or icon "
       "(multica workspace update). Owner or admin only.", _SPACE_PROPS)
def space_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.spaces import update_space_row

    return update_space_row(session, ident.space_id, _owner(session, ident), args)


@_tool("space_member_invite", "space", "Add a person to this team space (multica workspace member invite). Kwork "
       "has no invitation step: the person is added at once. Find them by account name or user id; role is member "
       "(default) or admin. Owner or admin only.", {
           "user": _p("string", "Account name (username) or user id"),
           "role": _p("string", "member or admin", enum=["member", "admin"])}, required=("user",))
def space_member_invite(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.spaces import add_member_row

    ref = str(args["user"]).strip()
    target = session.get(cm.User, ref) or session.scalar(
        select(cm.User).where(func.lower(cm.User.username) == ref.lower(), cm.User.kind == USER_KIND_HUMAN))
    if target is None:
        raise TeamNotFound(f"user {ref!r} not found; use their account name or user id", "team_user_not_found")
    return add_member_row(session, ident.space_id, _owner(session, ident), target.id, args.get("role") or "member")


@_tool("space_share_link_list", "space", "The team space's current share link (multica workspace share-links): anyone "
       "with a Kwork account who opens it joins with its role. Owner or admin only; only for a person acting as "
       "themselves.", visible=lambda _s, ident: ident.actor_type == ACTOR_MEMBER)
def space_share_link_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.share_links import list_links

    _person_only(ident, "manage share links")
    return {"links": list_links(ctx, session, ident.space_id, _owner(session, ident))}


@_tool("space_share_link_create", "space", "Create a share link for this team space and invalidate the previous one "
       "(a space has at most one). Give the person `url` to forward. Owner or admin only; only for a person acting "
       "as themselves.", {
           "role": _p("string", "Role people join with", enum=["member", "admin"]),
           "expires_in": _p("integer", "Hours until the link expires (24, 168 or 720 in the UI); omit for never")},
       required=("role",), visible=lambda _s, ident: ident.actor_type == ACTOR_MEMBER)
def space_share_link_create(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.share_links import create_link

    _person_only(ident, "manage share links")
    return create_link(ctx, session, ident.space_id, _owner(session, ident), args)


@_tool("space_share_link_revoke", "space", "Revoke a share link so nobody can join with it any more. Owner or admin "
       "only; only for a person acting as themselves.", {"link_id": _p("string", "Share link id")},
       required=("link_id",), visible=lambda _s, ident: ident.actor_type == ACTOR_MEMBER)
def space_share_link_revoke(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.share_links import revoke_link

    _person_only(ident, "manage share links")
    return revoke_link(session, ident.space_id, _owner(session, ident), str(args["link_id"]))


# ---------------------------------------------------------------------------
# user（multica user profile）
# ---------------------------------------------------------------------------


def _owner_user(session: Session, ident: RunIdentity) -> dict[str, Any]:
    user = session.get(cm.User, _owner(session, ident))
    if user is None:
        raise TeamNotFound("user not found", "team_user_not_found")
    return {"id": user.id, "username": user.username, "display_name": user.display_name}


@_tool("node_usage_get", "user", "Read your node's usage as its currently assigned leader. Human sessions only; "
       "quota is each member's current budget window (Claude and Codex combined; administrator schedule), history includes this node's daily totals by engine and model and a member usage table. "
       "Read-only; never exposes conversations or grants quota editing. Use view=quota, or history with both dates.", {
    "view": _p("string", "Report type", enum=["quota", "history"]),
    "start_date": _p("string", "History start, YYYY-MM-DD", maxLength=10),
    "end_date": _p("string", "History end, YYYY-MM-DD", maxLength=10),
}, required=("view",), visible=lambda session, ident: ident.actor_type == ACTOR_MEMBER)
def node_usage_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.node_usage import read
    if ident.actor_type != ACTOR_MEMBER:
        raise TeamForbidden("node usage is for human leaders only", "node_usage_forbidden")
    user = ctx.store.get_user(ident.employee_id)
    if user is None:
        raise TeamForbidden("user is unavailable", "node_usage_forbidden")
    return read(ctx.service, user, args, lambda nid, method, params: ctx.node_call(nid, method, params, timeout=120))


@_tool("user_profile_get", "user", "The profile of the person behind this session (multica user profile get): "
       "display name, profile description, timezone. For a digital employee that is its owner.")
def user_profile_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.issue_extras import me_view

    view = me_view(session, _owner_user(session, ident))
    return {k: v for k, v in view.items() if k not in ("solo_team_tools", "onboarded_at")}


@_tool("user_profile_update", "user", "Change display name, profile description or timezone of the person behind "
       "this session (multica user profile update). Timezone is an IANA name; empty = follow the system.", {
           "display_name": _p("string", "Display name. Accounts bound to a domain (LDAP) account get it from AD and cannot change it here"),
           "profile_description": _p("string", "Short self description"),
           "timezone": _p("string", "IANA timezone, e.g. Asia/Shanghai; empty = follow the system")})
def user_profile_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.issue_extras import update_me
    from awb_cp.team.spaces import update_profile_row

    user = _owner_user(session, ident)
    if not args:
        raise _bad("give at least one of display_name, profile_description, timezone")
    if "display_name" in args:
        user["display_name"] = update_profile_row(session, user["id"], {"display_name": args["display_name"]})["display_name"]
    view = update_me(session, user, {k: v for k, v in args.items() if k != "display_name"})
    return {k: v for k, v in view.items() if k not in ("solo_team_tools", "onboarded_at")}


# ---------------------------------------------------------------------------
# employee（multica agent …）
# ---------------------------------------------------------------------------

_EMPLOYEE_REF = _p("string", "Digital employee id or name")


@_tool("employee_list", "employee", "Digital employees of this team space (multica agent list). Mention one as "
       "[@Name](mention://employee/<id>) to start its run.",
       {"include_archived": _p("boolean", "Include archived employees")})
def employee_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.employees import employee_view

    q = select(tm.TeamEmployee).where(tm.TeamEmployee.space_id == ident.space_id, tm.TeamEmployee.deleted_at.is_(None))
    if not args.get("include_archived"):
        q = q.where(tm.TeamEmployee.archived_at.is_(None))
    viewer = _viewer(ident)
    rows = [r for r in session.scalars(q.order_by(tm.TeamEmployee.created_at))
            if viewer is None or can_view_employee(session, r, viewer)]
    return {"employees": [employee_view(session, r, viewer) for r in rows]}


@_tool("employee_get", "employee", "One digital employee (multica agent get).", {"employee_id": _EMPLOYEE_REF},
       required=("employee_id",))
def employee_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.employees import employee_view

    return employee_view(session, _employee(session, ident, args["employee_id"]), _viewer(ident))


@_tool("employee_update", "employee", "Update a digital employee's profile (multica agent update). Allowed when "
       "your owner may manage that employee (its owner, or a team-space owner / admin); access only when your owner "
       "is also its owner. MCP config and environment variables are left to humans.", {
           "employee_id": _EMPLOYEE_REF,
           "name": _p("string", "Name"),
           "description": _p("string", "Description (display only)"),
           "instructions": _p("string", "Instructions included in every run "
                              f"(up to {MAX_INSTRUCTIONS:,} characters after trimming surrounding whitespace)"),
           "conversation_starters": _p("array", "Up to 3 chat starters", items={"type": "object"}),
           "model": _p("string", "Model id"),
           "thinking_level": _p("string", "Reasoning effort"),
           "max_concurrent_tasks": _p("integer", "Max concurrent runs for this employee; the node may still queue runs while its memory is busy", minimum=1),
           "access": _p("string", "Who may invoke it: private (owner only) / members / space"),
           "access_members": _p("array", "User ids allowed when access is members", items={"type": "string"}),
           "engine": _p("string", "Switch the engine; give model (from the new engine's catalog) in the same call, "
                                  "thinking_level is reset unless given", enum=["claude", "codex"]),
           "ssh_enabled": _p("boolean", "SSH tool switch: whether it can reach the hosts registered for it "
                                        "(employee_ssh_host_*). Only a person acting as themselves"),
           "memory_enabled": _p("boolean", "Memory switch. Only a person acting as themselves"),
           "host_enabled": _p("boolean", "Full access to host tools on the run originator’s desktop. Only a person acting as themselves"),
           "docs_enabled": _p("boolean", "Document tools switch (Word / Excel / PPT / PDF). Only a person acting as "
                                         "themselves"),
           "allow_manage_employees": _p("boolean", "Whether it may create / copy / manage digital employees. Only a "
                                                   "person acting as themselves who is a team-space owner / admin"),
       }, required=("employee_id",))
def employee_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.employees import employee_view

    target = _employee(session, ident, args["employee_id"])
    owner, _ = _owner_role(session, ident)
    if not owner or not can_manage_employee(session, target, owner):
        raise TeamForbidden("only the employee's owner or a team-space owner / admin can manage it",
                            "team_employee_manage_forbidden")
    rename = {"conversation_starters": "starters", "thinking_level": "effort", "max_concurrent_tasks": "max_concurrent"}
    fields = {rename.get(k, k): v for k, v in args.items() if k != "employee_id"}
    person = _svc(ctx, "employees", "PERSON_FIELDS")
    if person & set(fields):
        _person_only(ident, "turn its switches on or off")
    if ("allow_manage_employees" in fields and fields["allow_manage_employees"] != bool(target.allow_manage_employees)
            and member_role(session, ident.space_id, owner) not in (ROLE_OWNER, ROLE_ADMIN)):
        raise TeamForbidden("only a team space owner/admin can change whether this employee may manage employees",
                            "team_employee_manage_employees_admin_only")
    row = _svc(ctx, "employees", "update_employee")(session, ctx, target.user_id, actor_user_id=owner, fields=fields,
                                                     **_actor(ident), run_id=ident.run_id,
                                                     allowed=_svc(ctx, "employees", "SERVICE_FIELDS") | person)
    return employee_view(session, row, _viewer(ident))


@_tool("employee_runs", "employee", "Runs of a digital employee, newest first (multica agent tasks).", {
    "employee_id": _EMPLOYEE_REF,
    "status": _p("string", "Only runs in this status (queued / running / completed / failed / cancelled …)"),
    "limit": _p("integer", "Max runs (default 50)", minimum=1),
}, required=("employee_id",))
def employee_runs(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    emp = _employee(session, ident, args["employee_id"])
    where = [tm.TeamRun.employee_id == emp.user_id, tm.TeamRun.space_id == ident.space_id,
             _private_chat_filter(ident)]
    if args.get("status"):
        where.append(tm.TeamRun.status == args["status"])
    ids = select(tm.TeamRun.id).where(*where).order_by(tm.TeamRun.created_at.desc(), tm.TeamRun.id.desc())
    rows = ordered_runs(session, ids.limit(args.get("limit") or 50))
    from awb_cp.team.runs import run_view
    hidden = access.hidden_projects(session, ident.space_id, access.for_identity(session, ident))
    return {"runs": [access.restricted_run(run_view(session, row)) if hidden and not hidden.isdisjoint(access.run_projects(session, row))
                     else run_view(session, row) for row in rows]}


@_tool("employee_skills_list", "employee", "Skills bound to a digital employee (multica agent skills list).",
       {"employee_id": _EMPLOYEE_REF}, required=("employee_id",))
def employee_skills_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    emp = _employee(session, ident, args["employee_id"])
    rows = session.execute(select(tm.TeamEmployeeSkill, tm.TeamSkill)
                           .join(tm.TeamSkill, tm.TeamSkill.id == tm.TeamEmployeeSkill.skill_id)
                           .where(tm.TeamEmployeeSkill.employee_id == emp.user_id).order_by(tm.TeamSkill.name))
    return {"skills": [{"id": s.id, "name": s.name, "description": s.description, "enabled": bool(link.enabled)}
                       for link, s in rows]}


def _person(_session: Session, ident: RunIdentity) -> bool:
    return ident.actor_type == ACTOR_MEMBER


def _person_only(ident: RunIdentity, what: str) -> None:
    """删除、转交、开关、它自己那份 MCP 这类：只有人自己（Solo 会话）能经工具做，数字员工调用一律拒。"""
    if ident.actor_type != ACTOR_MEMBER:
        raise TeamForbidden(f"digital employees cannot {what}; ask a person to do it in Kwork",
                            "team_employee_person_only")


def _manageable(session: Session, ctx: TeamContext, ident: RunIdentity, ref: Any) -> tuple[tm.TeamEmployee, str]:
    """归档、恢复、改头像：照 Multica canManageAgent，令牌背后的人（员工的所有者）得能管目标员工。"""
    target = _employee(session, ident, ref)
    owner, _ = _owner_role(session, ident)
    if target.deleted_at:
        raise TeamNotFound(f"employee not found: {ref}", "team_employee_not_found")
    if not owner or not can_manage_employee(session, target, owner):
        raise TeamForbidden("only the employee's owner or a team-space owner / admin can manage it",
                            "team_employee_manage_forbidden")
    return target, owner


@_tool("employee_archive", "employee", "Archive a digital employee: its queued and running runs are cancelled and it "
       "can no longer be assigned or mentioned (multica agent archive). Same permission as employee_update.",
       {"employee_id": _EMPLOYEE_REF}, required=("employee_id",))
def employee_archive(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.employees import employee_view

    target, owner = _manageable(session, ctx, ident, args["employee_id"])
    if target.archived_at:
        raise TeamConflict("employee is already archived", "team_employee_already_archived")
    _svc(ctx, "employees", "_require_not_leading")(session, target)
    _svc(ctx, "employees", "archive_row")(ctx, session, target, owner)
    return employee_view(session, target, _viewer(ident))


@_tool("employee_restore", "employee", "Restore an archived digital employee (multica agent restore). Same permission "
       "as employee_update.", {"employee_id": _EMPLOYEE_REF}, required=("employee_id",))
def employee_restore(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.employees import employee_view

    target, owner = _manageable(session, ctx, ident, args["employee_id"])
    if not target.archived_at:
        raise TeamConflict("employee is not archived", "team_employee_not_archived")
    _svc(ctx, "employees", "restore_row")(session, target, owner)
    return employee_view(session, target, _viewer(ident))


#: 认得的图片格式（按文件头判，不信文件名）；大小和格式校验用 awb_common.avatar
_IMAGE_MAGIC = ((b"\x89PNG\r\n\x1a\n", "image/png"), (b"\xff\xd8\xff", "image/jpeg"), (b"GIF8", "image/gif"))


def _image_type(data: bytes) -> str | None:
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return next((mime for magic, mime in _IMAGE_MAGIC if data.startswith(magic)), None)


@_tool("employee_avatar", "employee", "Set a digital employee's avatar from an image file (multica agent avatar). "
       "PNG / JPEG / GIF / WebP, at most 256 KiB. Same permission as employee_update.", {
           "employee_id": _EMPLOYEE_REF,
           "path": _p("string", "Local image file, relative to your working directory"),
           "content_base64": _p("string", "Image content, base64"),
       }, required=("employee_id",))
def employee_avatar(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.employees import employee_view

    if args.get("path"):
        raise _bad("path is read by the MCP bridge; send content_base64 instead")
    if not args.get("content_base64"):
        raise _bad("give path or content_base64")
    target, owner = _manageable(session, ctx, ident, args["employee_id"])
    try:
        data = base64.b64decode(args["content_base64"], validate=True)
    except (binascii.Error, ValueError) as error:
        raise _bad("content_base64 is not valid base64") from error
    mime = _image_type(data)
    if mime is None:
        raise _bad("avatar must be a PNG, JPEG, GIF or WebP image")
    avatar = f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"
    try:
        check_image_data_url(avatar)
    except AvatarTooLarge as error:
        raise TeamError("avatar is larger than 256 KiB; shrink the image first", "TOO_LARGE") from error
    row = _svc(ctx, "employees", "update_employee")(
        session, ctx, target.user_id, actor_user_id=owner, **_actor(ident),
        run_id=ident.run_id, fields={"avatar": avatar})
    return employee_view(session, row, _viewer(ident))


def _may_manage_employees(session: Session, ident: RunIdentity) -> bool:
    if ident.actor_type == ACTOR_MEMBER:  # 用户本人：和界面一样，空间成员都能新建 / 复制
        return True
    me = session.get(tm.TeamEmployee, ident.employee_id)
    return bool(me and me.allow_manage_employees)


def target_space(session: Session, ident: RunIdentity, ref: str) -> str:
    """复制的目标团队空间（id、slug 或名字）：只有人自己（Solo 里）能跨空间复制，且要是那个空间的成员。"""
    from awb_cp.team.solo_tokens import user_spaces

    if ident.actor_type != ACTOR_MEMBER:
        raise TeamForbidden("a digital employee cannot copy into another team space; ask a person to do it",
                            "team_copy_cross_space_forbidden")
    ref = str(ref).strip()
    for space, _role in user_spaces(session, ident.employee_id):
        if ref in (space.id, space.slug) or space.name.lower() == ref.lower():
            if space.id == ident.space_id:
                raise _bad("target_space is this team space; leave it out to copy here")
            return space.id
    raise TeamNotFound(f"team space not found among yours: {ref}", "team_space_not_found")


def _creator(session: Session, ident: RunIdentity) -> str:
    """新员工的所有者 = 令牌背后的人；他得还在这个空间里。"""
    owner, role = _owner_role(session, ident)
    if not owner or role is None:
        raise TeamForbidden("your owner is no longer a member of this team space", "team_employee_manage_forbidden")
    return owner


_CREATE_NOTE = (" It takes disk and quota on the execution node, so it only exists for employees whose "
                "\"allow managing employees\" switch a team-space owner / admin turned on. The new employee is "
                "owned by your owner, private, and cannot manage employees itself.")


@_tool("employee_create", "employee", "Create a new digital employee in this team space (multica agent create)."
       + _CREATE_NOTE, {
           "name": _p("string", "Name (unique in the space)"),
           "description": _p("string", "Description (display only)"),
           "instructions": _p("string", "Instructions included in every run "
                              f"(up to {MAX_INSTRUCTIONS:,} characters after trimming surrounding whitespace)"),
           "conversation_starters": _p("array", "Up to 3 chat starters", items={"type": "object"}),
           "engine": _p("string", "claude or codex", enum=["claude", "codex"]),
           "model": _p("string", "Model id in your owner's catalog for the selected engine"),
           "thinking_level": _p("string", "Reasoning effort"),
           "max_concurrent_tasks": _p("integer", "Max concurrent runs for this employee; the node may still queue runs while its memory is busy", minimum=1),
           "skill_ids": _p("array", "Space skill ids to bind", items={"type": "string"}),
       }, required=("name", "engine", "model"), visible=_may_manage_employees)
def employee_create(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.employees import employee_view

    owner = _creator(session, ident)
    rename = {"conversation_starters": "starters", "thinking_level": "effort", "max_concurrent_tasks": "max_concurrent"}
    row = _svc(ctx, "employees", "create_from_body")(
        ctx, session, space_id=ident.space_id, owner_id=owner, body={rename.get(k, k): v for k, v in args.items()})
    _svc(ctx, "employees", "push_after_commit")(ctx, session, [row.user_id])
    return employee_view(session, row, _viewer(ident))


@_tool("employee_assistant_enable", "employee", "Enable this team space's built-in assistant Kwork (Multica's "
       "Mika set-up). A space has at most one: if it exists (even renamed) it is returned unchanged with created=false, "
       "otherwise it is created, owned by your owner, open to the whole space and allowed to manage employees. "
       "space_create does not add it; call this right after creating a space when the person wants the assistant. "
       "Give model and thinking_level together, or neither to take the owner's default model for the engine.", {
           "engine": _p("string", "claude or codex", enum=["claude", "codex"]),
           "language": _p("string", "Language of its description and chat starters: the person's language",
                          enum=["zh", "en"]),
           "model": _p("string", "Model id from the engine's model catalog"),
           "thinking_level": _p("string", "Reasoning effort (may be empty for models without levels)"),
       }, required=("engine", "language"), visible=_may_manage_employees)
def employee_assistant_enable(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.employees import employee_view

    owner = _creator(session, ident)
    body = {("effort" if k == "thinking_level" else k): v for k, v in args.items()}
    row, created = _svc(ctx, "employees", "ensure_kwork_in")(ctx, session, space_id=ident.space_id,
                                                                 owner_id=owner, body=body)
    if created:
        _svc(ctx, "employees", "push_after_commit")(ctx, session, [row.user_id])
    return {**employee_view(session, row, _viewer(ident)), "created": created}


@_tool("employee_copy", "employee", "Copy a digital employee into a new one (multica agent copy), in this team space "
       "or, for a person acting as themselves, into another team space they belong to (target_space). "
       "Instructions, model, avatar, access and skills are copied (into another space a skill with the same name is "
       "reused, otherwise copied); environment variables, MCP config and memory never are." + _CREATE_NOTE, {
           "employee_id": _EMPLOYEE_REF,
           "name": _p("string", "Name of the copy (default: \"<source name>（副本）\"; in another space the source "
                                "name when free)"),
           "with_skills": _p("boolean", "Also copy the skill bindings (default true)"),
           "target_space": _p("string", "Another team space (id, slug or name) to copy into; see space_list"),
       }, required=("employee_id",), visible=_may_manage_employees)
def employee_copy(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.employees import employee_view

    owner = _creator(session, ident)
    src = _employee(session, ident, args["employee_id"])
    if src.deleted_at or not can_view_employee(session, src, owner):
        raise TeamNotFound(f"employee not found: {args['employee_id']}", "team_employee_not_found")
    target = target_space(session, ident, args["target_space"]) if args.get("target_space") else None
    row = _svc(ctx, "employees", "copy_row")(ctx, session, src, owner_id=owner, name=args.get("name"),
                                             with_skills=args.get("with_skills", True), space_id=target)
    _svc(ctx, "employees", "push_after_commit")(ctx, session, [row.user_id])
    return employee_view(session, row, _viewer(ident))


def _env_denied(ident: RunIdentity) -> TeamForbidden:
    return TeamForbidden("digital employees cannot read or write environment variables; ask the owner to change "
                         "them in Kwork", "team_employee_env_forbidden")


@_tool("employee_env_get", "employee", "An employee's environment variables (multica agent env get). Only for a "
       "person acting as themselves, and only for the employee's owner or a team-space owner / admin; digital "
       "employees are always refused.", {"employee_id": _EMPLOYEE_REF}, required=("employee_id",))
def employee_env_get(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    if ident.actor_type != ACTOR_MEMBER:
        raise _env_denied(ident)
    target, owner = _manageable(session, ctx, ident, args["employee_id"])
    return {"env": _svc(ctx, "employees", "read_env")(session, target, owner)}


@_tool("employee_env_set", "employee", "Replace an employee's environment variables with exactly `env` (multica "
       "agent env set). Same permission as employee_env_get.",
       {"employee_id": _EMPLOYEE_REF, "env": _p("object", "All variables {NAME: value}")},
       required=("employee_id", "env"))
def employee_env_set(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    if ident.actor_type != ACTOR_MEMBER:
        raise _env_denied(ident)
    target, owner = _manageable(session, ctx, ident, args["employee_id"])
    return {"env": _svc(ctx, "employees", "write_env")(session, target, owner, args["env"])}


_SSH_HOST_ID = _p("string", "Host id: the name the host is listed under (no spaces, at most 64 characters)")
_SSH_CONN = {
    "host": _p("string", "Hostname or IP"),
    "port": _p("integer", "SSH port (default 22)", minimum=1),
    "user": _p("string", "Login user on that host"),
    "auth": _p("string", "password, or key (secret is a private key in PEM / OpenSSH format)", enum=["password", "key"]),
}
_SSH_NOTE = (" Hosts belong to that employee alone (its own ~/.ssh), not to its owner or to the team space; a person's "
             "own hosts in Kwork Settings → Remote hosts are separate. It reaches them with kwork_ssh only while "
             "its ssh_enabled switch is on. Same permission as employee_update.")


def _ssh_host(method: str, fields: dict[str, str]) -> Handler:
    def handler(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        target, _owner_id = _manageable(session, ctx, ident, args["employee_id"])
        user_id = target.user_id
        session.commit()  # 添加 / 测试会实际连一次，最长几十秒，不占着事务（同 skill_import）
        params = {fields.get(k, k): v for k, v in args.items() if k != "employee_id"}
        return _svc(ctx, "employees", "ssh_host_call")(ctx, user_id, f"team_ssh_host_{method}", params)

    return handler


_tool("employee_ssh_host_list", "employee", "SSH hosts registered for a digital employee: id, host, port, user and "
      "auth method; passwords and keys are never returned." + _SSH_NOTE,
      {"employee_id": _EMPLOYEE_REF}, required=("employee_id",))(_ssh_host("list", {}))
_tool("employee_ssh_host_add", "employee", "Register an SSH host for a digital employee. It connects once with these "
      "credentials as that employee and saves the host only if the login works; on a failure nothing is saved and "
      "the error says why. To copy an SSH host from your personal Solo settings, use the desktop employee SSH settings." + _SSH_NOTE,
      {"employee_id": _EMPLOYEE_REF, "host_id": _SSH_HOST_ID, **_SSH_CONN,
       "secret": _p("string", "Password, or the private key text")},
      required=("employee_id", "host_id", "host", "user", "auth", "secret"))(_ssh_host("add", {"host_id": "id"}))
_tool("employee_ssh_host_test", "employee", "Try logging in to an SSH host as a digital employee without saving "
      "anything: give host_id alone to re-check a registered host with its saved credentials, or the full "
      "connection details to check before adding. A changed fingerprint returns host_key_unverified. "
      "Verify it with the host administrator before retesting." + _SSH_NOTE,
      {"employee_id": _EMPLOYEE_REF, "host_id": _SSH_HOST_ID, **_SSH_CONN,
       "secret": _p("string", "Password, or the private key text")},
      required=("employee_id",))(_ssh_host("test", {"host_id": "id"}))
_tool("employee_ssh_host_update", "employee", "Change a registered SSH host of a digital employee. Give the full "
      "host / port / user / auth (read them with employee_ssh_host_list first); leave out secret to keep the saved "
      "one. It logs in once with the new settings and keeps the old ones if that fails." + _SSH_NOTE,
      {"employee_id": _EMPLOYEE_REF, "host_id": _SSH_HOST_ID,
       "new_host_id": _p("string", "Rename the host to this id"), **_SSH_CONN,
       "secret": _p("string", "New password or private key text")},
      required=("employee_id", "host_id", "host", "user", "auth"))(
    _ssh_host("update", {"host_id": "id", "new_host_id": "new_id"}))
_tool("employee_ssh_host_remove", "employee", "Remove an SSH host from a digital employee; its saved password or key "
      "is deleted too." + _SSH_NOTE,
      {"employee_id": _EMPLOYEE_REF, "host_id": _SSH_HOST_ID},
      required=("employee_id", "host_id"))(_ssh_host("remove", {"host_id": "id"}))


@_tool("employee_transfer", "employee", "Hand a digital employee over to another member of this team space (multica "
       "agent transfer): only the owner changes; its workspace, memory, quota, SSH hosts and access stay. Only for a "
       "person acting as themselves who may manage it.", {
           "employee_id": _EMPLOYEE_REF,
           "to": _p("string", "The new owner: member name, username or user id"),
       }, required=("employee_id", "to"), visible=_person)
def employee_transfer(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.employees import employee_view

    _person_only(ident, "hand an employee over")
    target, _owner_id = _manageable(session, ctx, ident, args["employee_id"])
    kind, user_id = _resolve_actor(session, ident.space_id, args["to"])
    if kind != ACTOR_MEMBER:
        raise _bad("to must be a member of this team space")
    _svc(ctx, "employees", "transfer_row")(session, target, user_id, actor_type=ACTOR_MEMBER, actor_id=ident.employee_id)
    return employee_view(session, target, _viewer(ident))


@_tool("employee_delete", "employee", "Delete a digital employee for good: its runs are cancelled, its Linux account "
       "and everything in its workspace and home are removed from the node, and it cannot be restored (archive it "
       "instead to keep them; see employee_disk_usage for how much is freed). An employee leading a squad and the "
       "built-in assistant cannot be deleted. Only for a person acting as themselves who may manage it; confirm "
       "with the person before calling.", {"employee_id": _EMPLOYEE_REF}, required=("employee_id",), visible=_person)
def employee_delete(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    _person_only(ident, "delete an employee")
    target, _owner_id = _manageable(session, ctx, ident, args["employee_id"])
    user_id = target.user_id
    session.commit()  # 删除要等节点删 Linux 用户和个人目录，不占着事务
    _svc(ctx, "employees", "delete_employee_flow")(ctx, user_id, actor_type=ACTOR_MEMBER, actor_id=ident.employee_id)
    return {"id": user_id, "deleted": True}


@_tool("employee_disk_usage", "employee", "How much disk a digital employee's workspace and home take on its node "
       "(what deleting it would free); bytes is null when the node cannot tell. Same permission as employee_update.",
       {"employee_id": _EMPLOYEE_REF}, required=("employee_id",))
def employee_disk_usage(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    target, _owner_id = _manageable(session, ctx, ident, args["employee_id"])
    user_id = target.user_id
    session.commit()  # 节点上算目录大小，不占着事务
    try:
        size = _svc(ctx, "employees", "_node")(ctx, user_id, "user_data_size", {}, timeout=15)
    except TeamError:
        return {"bytes": None}
    return {"bytes": size.get("bytes") if isinstance(size, dict) else None}


@_tool("employee_cancel_runs", "employee", "Stop all queued and running runs of a digital employee (multica agent "
       "cancel-tasks); each affected issue records it. Private chats are excluded. Same permission as employee_update.",
       {"employee_id": _EMPLOYEE_REF}, required=("employee_id",))
def employee_cancel_runs(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    target, _owner_id = _manageable(session, ctx, ident, args["employee_id"])
    return {"cancelled": ctx.services["runs"].cancel_for(session, employee_id=target.user_id, **_actor(ident),
                                                         trail=True, principals=access.for_identity(session, ident),
                                                         exclude_chats=True)}


@_tool("employee_usage", "employee", "Token usage and cost of a digital employee's finished runs: totals and per "
       "day (multica agent usage). Private chats are included only for their creator.", {
           "employee_id": _EMPLOYEE_REF,
           "days": _p("integer", "Look back this many days including today (default 30)", minimum=1),
           "tz": _p("string", "IANA time zone for the day boundaries (default UTC)"),
       }, required=("employee_id",))
def employee_usage(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team import usage

    emp = _employee(session, ident, args["employee_id"])
    n, zone = usage._days(args.get("days")), usage._tz(args.get("tz"))  # noqa: SLF001 - 同 HTTP 的口径
    viewer = ident.employee_id if ident.actor_type == ACTOR_MEMBER else ""
    runs = usage.ended_runs(session, employee_id=emp.user_id, cutoff=usage._cutoff(n, zone), viewer_id=viewer)  # noqa: SLF001
    return {"employee_id": emp.user_id, "days": n, "totals": usage.totals(runs), "daily": usage.daily(runs, zone)}


@_tool("employee_revisions", "employee", "Change history of a digital employee's configuration, newest first: who "
       "changed which field from what to what (instructions, model, skills, switches, owner…).", {
           "employee_id": _EMPLOYEE_REF,
           "limit": _p("integer", "Page size", minimum=1),
           "before": _p("string", "next_cursor from the previous page"),
       }, required=("employee_id",))
def employee_revisions(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    emp = _employee(session, ident, args["employee_id"])
    viewer = ident.employee_id if ident.actor_type == ACTOR_MEMBER else ""
    return _svc(ctx, "revisions", "history_page")(session, emp.user_id, user_id=viewer,
                                                  before=args.get("before") or None, limit=args.get("limit") or 0)


# ---------------------------------------------------------------------------
# attachment
# ---------------------------------------------------------------------------


@_tool("attachment_download", "attachment", "Download an attachment from a task, comment, or Team chat message. "
       "A digital employee can download private attachments from its current chat. "
       "The file is saved into output_dir (default: your working directory) and its path is returned. "
       "Images and files embedded in an issue description or comment appear in its Markdown as "
       "`![name](attachment://<id>)` / `[name](attachment://<id>)`: pass that <id> as attachment_id to read them.", {
           "attachment_id": _p("string", "Attachment id (or blob id) from a task, comment, or chat message; the <id> of an `attachment://<id>` link"),
           "output_dir": _p("string", "Directory to save into, relative to your working directory"),
       }, required=("attachment_id",))
def attachment_download(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    ref = args["attachment_id"]
    att = session.get(tm.TeamAttachment, ref)
    blob = session.get(tm.TeamBlob, att.blob_id if att else ref)
    if blob is None or blob.space_id != ident.space_id or (att is not None and att.space_id != ident.space_id):
        raise TeamNotFound("attachment not found", "team_attachment_not_found")
    run = session.get(tm.TeamRun, ident.run_id) if ident.run_id else None
    actor = ident.employee_id if ident.actor_type == ACTOR_MEMBER else access.chat_creator_for_run(session, run)
    message = session.get(tm.TeamChatMessage, att.chat_message_id) if run and att and att.chat_message_id else None
    if run and att and att.chat_message_id and (message is None or message.chat_id != run.chat_id):
        raise TeamNotFound("attachment not found", "team_attachment_not_found")
    if not access.allows_blob(session, blob, access.for_identity(session, ident), chat_user_id=actor,
                              upload_user_id=ident.originator_user_id, chat_run=run):
        raise TeamNotFound("attachment not found", "team_attachment_not_found")
    if int(blob.size_bytes) > MAX_TOOL_BYTES:
        raise TeamError(f"attachment is larger than {MAX_TOOL_BYTES // (1024 * 1024)} MiB", "TOO_LARGE")
    data = read_blob(ctx, blob.id)
    return {"attachment_id": att.id if att else None, "blob_id": blob.id,
            "filename": att.filename if att else blob.filename, "content_type": blob.content_type,
            "size_bytes": len(data), "content_base64": base64.b64encode(data).decode("ascii")}


@_tool("attachment_upload", "attachment", "Upload a file (multica attachment upload). Give path (a file in your "
       "working directory, read by the tool bridge) or content_base64 / content. Paste the returned markdown into "
       "a task description to embed the image or link the file. Pass blob_id in attachment_ids of "
       "issue_create / issue_update / issue_comment_add, or give issue_id here to attach the file directly to the task.", {
           "path": _p("string", "Local file path, relative to your working directory"),
           "content_base64": _p("string", "File content, base64"),
           "content": _p("string", "Text file content"),
           "filename": _p("string", "File name (defaults to the basename of path)"),
           "content_type": _p("string", "MIME type"),
           "issue_id": _p("string", "Attach to this issue right away (S-12 or id)"),
       })
def attachment_upload(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    if args.get("path"):
        raise _bad("path is read by the MCP bridge; send content_base64 instead")
    if ("content_base64" in args) == ("content" in args):
        raise _bad("give exactly one of path, content_base64, content")
    if not args.get("filename"):
        raise _bad("filename is required")
    if "content" in args:
        data = args["content"].encode("utf-8")
    else:
        try:
            data = base64.b64decode(args["content_base64"], validate=True)
        except (binascii.Error, ValueError) as error:
            raise _bad("content_base64 is not valid base64") from error
    if len(data) > MAX_TOOL_BYTES:
        raise TeamError(f"file is larger than {MAX_TOOL_BYTES // (1024 * 1024)} MiB", "TOO_LARGE")
    issue = _issue(session, ctx, ident, args["issue_id"]) if args.get("issue_id") else None
    blob_run_id = None if issue is not None and ident.chat_id else ident.run_id
    blob = save_blob(session, ctx, space_id=ident.space_id, filename=args["filename"],
                     content_type=args.get("content_type") or ("text/plain" if "content" in args else ""),
                     data=data, created_by_type=ident.actor_type, created_by_id=ident.employee_id,
                     run_id=blob_run_id)
    session.flush()
    if issue is not None:
        _update(session, ctx, ident, issue, {"attachment_ids": [blob.id]})
    label = " ".join(blob.filename.splitlines()).strip() or "file"
    label = re.sub(r"([\\\[\]`*_~<&])", r"\\\1", label)
    filename_type, _ = mimetypes.guess_type(blob.filename)
    is_image = blob.content_type.strip().lower().startswith("image/") or (filename_type or "").startswith("image/")
    markdown = f"{'!' if is_image else ''}[{label}](attachment://{blob.id})"
    return {**blob_view(blob), "blob_id": blob.id, "markdown": markdown, "attached_to_issue": issue.id if issue else None}


# ---------------------------------------------------------------------------
# repo
# ---------------------------------------------------------------------------


def _git_resources(session: Session, ident: RunIdentity) -> list[dict[str, Any]]:
    rows = session.execute(select(tm.TeamProjectResource, tm.TeamProject)
                           .join(tm.TeamProject, tm.TeamProject.id == tm.TeamProjectResource.project_id)
                           .where(tm.TeamProjectResource.space_id == ident.space_id,
                                  tm.TeamProjectResource.kind == "awb", access.predicate(access.for_identity(session, ident)))
                           .order_by(tm.TeamProject.title, tm.TeamProjectResource.position))
    out = []
    for res, project in rows:
        ref = res.ref_json or {}
        if ref.get("source") == "git" and ref.get("git_url"):
            out.append({"url": ref["git_url"], "ref": ref.get("ref") or ref.get("default_branch_hint") or "",
                        "label": res.label, "project_id": project.id, "project_title": project.title,
                        "resource_id": res.id})
    return out


@_tool("repo_list", "repo", "Git repositories attached to projects this session can access (multica repo list).")
def repo_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    return {"repos": _git_resources(session, ident)}


@_tool("repo_add", "repo", "Register a git repository on a project (multica repo add). Kwork keeps repositories "
       "per project: they are the project's git resources.", {
           "project_id": _PROJECT_REF, "url": _p("string", "http(s) or ssh git URL, no embedded password"),
           "ref": _p("string", "Branch, tag or commit to check out"), "label": _p("string", "Display label")},
       required=("project_id", "url"))
def repo_add(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    ref = {"source": "git", "git_url": args["url"], **({"ref": args["ref"]} if args.get("ref") else {})}
    fields = {"kind": "awb", "ref": ref, **({"label": args["label"]} if args.get("label") else {})}
    res = _svc(ctx, "projects", "add_resource")(session, ctx, _project(session, ident, args["project_id"]).id,
                                                fields=fields, **_actor(ident))
    return _svc(ctx, "projects", "resource_view")(res)


@_tool("repo_remove", "repo", "Unregister a git repository from its project (multica repo remove). Give the "
       "resource_id from repo_list, or the url (every project carrying it loses it).", {
           "resource_id": _RESOURCE_ID, "url": _p("string", "Git URL as shown by repo_list")})
def repo_remove(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    if bool(args.get("resource_id")) == bool(args.get("url")):
        raise _bad("give exactly one of resource_id, url")
    repos = [r for r in _git_resources(session, ident)
             if r["resource_id"] == args.get("resource_id") or r["url"].rstrip("/") == str(args.get("url")).rstrip("/")]
    if not repos:
        raise TeamNotFound("repository not found; see repo_list", "team_resource_not_found")
    for repo in repos:
        _svc(ctx, "projects", "remove_resource")(session, ctx, repo["resource_id"], **_actor(ident))
    return {"deleted": len(repos)}


@_tool("repo_checkout", "repo", "Get a registered repository's code (multica repo checkout). In a team-space run, "
       "calling it with the URL of the Git project you are working in checks that repository out into your working "
       "directory on this task's own branch (re-running keeps the checkout and only fetches); other repositories you "
       "clone with git yourself, outside your working directory. In your own session the repository is cloned into "
       "the current directory for you.",
       {"url": _p("string", "Registered Git URL or its equivalent HTTPS or SSH form"),
        "ref": _p("string", "Branch, tag or commit"),
        "dir": _p("string", "Own session only: directory name to clone into (default: the repository name)")},
       required=("url",))
def repo_checkout(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    url, ref = args["url"], args.get("ref") or ""
    repos = _git_resources(session, ident)
    match = next((r for r in repos if r["url"].rstrip("/") == url.rstrip("/")), None)
    if match is None:
        match = min((r for r in repos if same_git_repository(r["url"], url)),
                    key=lambda r: (r["url"], r["resource_id"]), default=None)
    if match is None and isinstance(access.for_identity(session, ident), access.ProjectRunMembers):
        raise TeamNotFound("repository not available to this project", "team_resource_not_found")
    if ident.actor_type == ACTOR_MEMBER:
        # 脚本拿到 checkout 后在会话工作目录里 git clone（awb:// 与 ssh:// 项目的 agent 都跑在节点工作区）
        if match is None:
            raise TeamNotFound("repository is not registered in this team space; add it with repo_add first",
                               "team_resource_not_found")
        return {"url": match["url"], "ref": ref or match["ref"], "project_resource": match,
                "checkout": {"url": match["url"], "ref": ref or match["ref"]}}
    branch = ""
    if ident.issue_id:
        issue = session.get(tm.TeamIssue, ident.issue_id)
        if issue is not None:
            branch = _svc(ctx, "projects", "issue_branch")(
                session, ident.employee_id, _svc(ctx, "issues", "identifier")(session, issue))
    steps = [f"git clone {url} <dir>", f"cd <dir> && git checkout {ref}" if ref else "",
             f"git checkout -b {branch}" if branch else ""]
    # 这次运行所在 Git 项目的仓库由节点在工作目录里检出（节点拦下这个结果），走到这里的是别的仓库
    return {
        "url": url, "ref": ref or (match or {}).get("ref", ""), "project_resource": match, "suggested_branch": branch,
        "instructions": "This is not the Git project of your working directory, so clone it yourself into a "
        "directory outside your working directory (anything inside it is committed to your task branch): "
        + "; ".join(s for s in steps if s),
    }


# ---------------------------------------------------------------------------
# mcp（multica workspace mcp / agent mcp）：库和分配读两种身份都能用，写只给用户本人；
# 数字员工自己那份 MCP 由它经 my_mcp_* 自己改（ADR-0024 第 10 条）
# ---------------------------------------------------------------------------


def _mcp_writer(_session: Session, ident: RunIdentity) -> bool:
    # Multica requireWorkspaceMcpWriter / requireAgentMcpWriter 拒绝智能体令牌；ADR-0024 第 10 条同口径
    return ident.actor_type == ACTOR_MEMBER


def _mcp_write_guard(ident: RunIdentity) -> None:
    if ident.actor_type != ACTOR_MEMBER:
        raise TeamForbidden("MCP configuration can only be changed by a person, not by a digital employee",
                            "team_mcp_agent_forbidden")


_MCP_SERVER_REF = _p("string", "MCP library entry id or name")


@_tool("space_mcp_list", "mcp", "MCP servers in this team space's library with how many employees use each "
       "(multica workspace mcp list). Connection details are never returned.")
def space_mcp_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import list_library

    return {"servers": list_library(session, ident.space_id, _owner(session, ident))}


@_tool("space_mcp_add", "mcp", "Add an MCP server to the team-space library (multica workspace mcp add). Owner or "
       "admin only. The config is write-only: it is never shown again. Assign it with employee_mcp_add.", {
           "name": _p("string", "Letters, numbers, - and _; not mcpServers (reserved)"),
           "config": _p("object", "stdio {command, args?, env?} or remote {url, headers?, type?}. SSE (type=sse) requires Claude; Codex requires Streamable HTTP")},
       required=("name", "config"), visible=_mcp_writer)
def space_mcp_add(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import create_library

    _mcp_write_guard(ident)
    return create_library(session, ident.space_id, _owner(session, ident), args)


@_tool("space_mcp_update", "mcp", "Rename a library MCP server or replace its config as a whole (multica workspace "
       "mcp update). Owner or admin only.", {
           "server": _MCP_SERVER_REF, "name": _p("string", "New name"),
           "config": _p("object", "Complete new config (replaces the old one). SSE requires Claude; use Streamable HTTP for Codex")},
       required=("server",), visible=_mcp_writer)
def space_mcp_update(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import update_library

    _mcp_write_guard(ident)
    return update_library(session, ident.space_id, _owner(session, ident), args["server"], args)


@_tool("space_mcp_remove", "mcp", "Delete a library MCP server together with every assignment (multica workspace "
       "mcp remove). Owner or admin only.", {"server": _MCP_SERVER_REF}, required=("server",), visible=_mcp_writer)
def space_mcp_remove(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import delete_library

    _mcp_write_guard(ident)
    return delete_library(session, ident.space_id, _owner(session, ident), args["server"])


_MCP_EMPLOYEE_REF = {"employee": _EMPLOYEE_REF}


@_tool("employee_mcp_list", "mcp", "Library MCP servers assigned to a digital employee and whether each is enabled "
       "(multica agent mcp list).", _MCP_EMPLOYEE_REF, required=("employee",))
def employee_mcp_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import list_assigned

    emp = _employee(session, ident, args["employee"])
    return {"servers": list_assigned(session, emp.user_id, _owner(session, ident))}


@_tool("employee_mcp_add", "mcp", "Assign a library MCP server to a digital employee, enabled (multica agent mcp "
       "add). You must be allowed to manage that employee.", {**_MCP_EMPLOYEE_REF, "server": _MCP_SERVER_REF},
       required=("employee", "server"), visible=_mcp_writer)
def employee_mcp_add(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import assign

    _mcp_write_guard(ident)
    emp = _employee(session, ident, args["employee"])
    return {"servers": assign(session, emp.user_id, _owner(session, ident), args["server"])}


def _mcp_switch(enabled: bool) -> Handler:
    def handler(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        from awb_cp.team.mcp import set_assignment_enabled

        _mcp_write_guard(ident)
        emp = _employee(session, ident, args["employee"])
        return {"servers": set_assignment_enabled(session, emp.user_id, _owner(session, ident), args["server"], enabled)}

    return handler


for _verb, _on, _what in (("enable", True, "Turn an assigned MCP server on"),
                          ("disable", False, "Turn an assigned MCP server off (keeps the assignment)")):
    _tool(f"employee_mcp_{_verb}", "mcp", f"{_what} for a digital employee (multica agent mcp {_verb}).",
          {**_MCP_EMPLOYEE_REF, "server": _MCP_SERVER_REF}, required=("employee", "server"),
          visible=_mcp_writer)(_mcp_switch(_on))


def _self_only(_session: Session, ident: RunIdentity) -> bool:
    return ident.actor_type == ACTOR_EMPLOYEE


@_tool("my_mcp_list", "mcp", "Your own MCP servers (the ones you or your owner added to your configuration), "
       "with transport and whether each is on. Connection details are never returned. Library servers assigned "
       "to you are listed by employee_mcp_list.", visible=_self_only)
def my_mcp_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import own_server_views

    return {"servers": own_server_views(_employee(session, ident, ident.employee_id).mcp_config_json)}


@_tool("my_mcp_set", "mcp", "Add an MCP server to your own configuration, or replace the one with the same name "
       "as a whole. Always install MCP servers this way, never with `claude mcp add` / `codex mcp add` or by "
       "editing ~/.claude.json / ~/.codex/config.toml: only servers saved here show up for your owner in Kwork "
       "and can be managed there. Takes effect from your next run.", {
           "name": _p("string", "Letters, numbers, - and _; not mcpServers (reserved)"),
           "config": _p("object", "stdio {command, args?, env?} or remote {url, headers?, type?}. SSE (type=sse) requires Claude; Codex requires Streamable HTTP")},
       required=("name", "config"), visible=_self_only)
def my_mcp_set(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import own_server_views, with_own_server

    me = _employee(session, ident, ident.employee_id)
    row = _svc(ctx, "employees", "update_own_mcp")(session, ctx, me.user_id,
                                                   with_own_server(me.mcp_config_json, args["name"], args["config"]),
                                                   run_id=ident.run_id)
    return {"servers": own_server_views(row.mcp_config_json)}


@_tool("my_mcp_remove", "mcp", "Remove an MCP server from your own configuration. Takes effect from your next run.",
       {"name": _p("string", "Name of the server")}, required=("name",), visible=_self_only)
def my_mcp_remove(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import own_server_views, without_own_server

    me = _employee(session, ident, ident.employee_id)
    row = _svc(ctx, "employees", "update_own_mcp")(session, ctx, me.user_id,
                                                   without_own_server(me.mcp_config_json, args["name"]),
                                                   run_id=ident.run_id)
    return {"servers": own_server_views(row.mcp_config_json)}


@_tool("employee_mcp_remove", "mcp", "Take an MCP server away from a digital employee; the library entry stays "
       "(multica agent mcp remove).", {**_MCP_EMPLOYEE_REF, "server": _MCP_SERVER_REF},
       required=("employee", "server"), visible=_mcp_writer)
def employee_mcp_remove(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import unassign

    _mcp_write_guard(ident)
    emp = _employee(session, ident, args["employee"])
    return {"servers": unassign(session, emp.user_id, _owner(session, ident), args["server"])}


@_tool("employee_own_mcp_list", "mcp", "MCP servers in a digital employee's own configuration (added by its owner or "
       "by itself with my_mcp_set), with transport and whether each is on; connection details are never returned. "
       "Library servers assigned to it are listed by employee_mcp_list.", _MCP_EMPLOYEE_REF, required=("employee",))
def employee_own_mcp_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import own_server_views

    return {"servers": own_server_views(_employee(session, ident, args["employee"]).mcp_config_json)}


def _own_mcp_write(session: Session, ctx: TeamContext, ident: RunIdentity, ref: Any,
                   change: Callable[[Any], dict[str, Any]]) -> Any:
    from awb_cp.team.mcp import own_server_views

    _person_only(ident, "change another employee's MCP configuration")
    target, owner = _manageable(session, ctx, ident, ref)
    row = _svc(ctx, "employees", "update_employee")(
        session, ctx, target.user_id, actor_user_id=owner, fields={"mcp_config": change(target.mcp_config_json)},
        **_actor(ident), run_id=ident.run_id, allowed=_svc(ctx, "employees", "PERSON_FIELDS"))
    return {"servers": own_server_views(row.mcp_config_json)}


@_tool("employee_own_mcp_set", "mcp", "Add an MCP server to a digital employee's own configuration, or replace the "
       "one with the same name as a whole; takes effect from its next run. For a server the whole team space shares, "
       "use space_mcp_add + employee_mcp_add instead. Only for a person acting as themselves who may manage it.", {
           **_MCP_EMPLOYEE_REF,
           "name": _p("string", "Letters, numbers, - and _; not mcpServers (reserved)"),
           "config": _p("object", "stdio {command, args?, env?} or remote {url, headers?, type?}. SSE (type=sse) requires Claude; Codex requires Streamable HTTP")},
       required=("employee", "name", "config"), visible=_person)
def employee_own_mcp_set(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import with_own_server

    return _own_mcp_write(session, ctx, ident, args["employee"],
                          lambda doc: with_own_server(doc, args["name"], args["config"]))


@_tool("employee_own_mcp_remove", "mcp", "Remove an MCP server from a digital employee's own configuration; takes "
       "effect from its next run. Same permission as employee_own_mcp_set.",
       {**_MCP_EMPLOYEE_REF, "name": _p("string", "Name of the server")}, required=("employee", "name"), visible=_person)
def employee_own_mcp_remove(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    from awb_cp.team.mcp import without_own_server

    return _own_mcp_write(session, ctx, ident, args["employee"], lambda doc: without_own_server(doc, args["name"]))


@_tool("employee_local_mcp_list", "mcp", "MCP servers a digital employee installed in its own workspace with the "
       "engine's CLI (outside Kwork's configuration); read only.", _MCP_EMPLOYEE_REF, required=("employee",))
def employee_local_mcp_list(session: Session, ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
    emp = _employee(session, ident, args["employee"])
    user_id, engine = emp.user_id, emp.engine
    session.commit()  # 在节点上读它的引擎配置，不占着事务
    result = _svc(ctx, "employees", "_node")(ctx, user_id, "team_mcp_list_local", {"engine": engine})
    return {"servers": (result or {}).get("servers") or []}
