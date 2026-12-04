"""保存的任务视图（照 Multica issue_view.go）：把当前的筛选、排序、分组、视图模式、显示属性存下来。

- ``GET    /team/v1/spaces/{id}/issue-views``   我能看到的：自己的 + 团队共享的
- ``POST   /team/v1/spaces/{id}/issue-views``   ``{name, shared?, config}``（任何成员；``config.scope == "my"`` 恒为个人）
- ``PATCH  /team/v1/issue-views/{id}``          ``{expected_revision, name?, shared?, config?, position?}``；
  ``expected_revision`` 必填，和库里的 ``revision`` 对不上 → 409（照 Multica：别人先改了，重新打开再改）
- ``DELETE /team/v1/issue-views/{id}``          连同所有人对它的置顶

个人视图只有创建者看得见、改得了（别人一律 404）；共享视图成员都看得见，创建者或 owner/admin 能改能删。
``config`` 对服务端不透明（桌面解释）：``{scope, mode, filters, sort, direction, group_by, card_props, show_sub_issues,
hidden_columns, ...}``。实时 ``issue_view:created|updated|deleted``：个人视图只推给创建者，共享（或刚取消共享）推给全空间。
"""

from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Body, Depends, Query
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import (
    ACTOR_MEMBER,
    ROLE_ADMIN,
    ROLE_OWNER,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    iso,
    new_id,
    ok,
    parse_bool,
    parse_position,
    publish,
    require_member,
    user_dependency,
)
from awb_cp.team.issues import count_issues, status_map

NAME_MAX = 80
CONFIG_MAX_BYTES = 128 * 1024
VIEWS_PER_OWNER_MAX = 100
CODE = "team_issue_view_invalid"
#: 任务页保存的视图；没有 scope 的旧记录属于任务页。
ISSUES_SCOPE = "issues"


def view_view(row: tm.TeamIssueView) -> dict[str, Any]:
    return {"id": row.id, "space_id": row.space_id, "user_id": row.user_id, "name": row.name,
            "shared": bool(row.shared), "config": row.config_json or {}, "position": row.position,
            "revision": row.revision, "created_at": row.created_at, "updated_at": row.updated_at}


def visible_to(row: tm.TeamIssueView, user_id: str) -> bool:
    return row.user_id == user_id or (bool(row.shared) and (row.config_json or {}).get("scope") != "my")


def load_view(session: Session, view_id: str, user_id: str) -> tuple[tm.TeamIssueView, str]:
    """取视图并校验能看到；看不到与不存在同样 404。返回 (视图, 我在空间里的角色)。"""
    row = session.get(tm.TeamIssueView, view_id) if view_id else None
    if row is None or not visible_to(row, user_id):
        raise TeamNotFound("view not found", "team_issue_view_not_found")
    return row, require_member(session, row.space_id, user_id)


def _name(value: Any) -> str:
    name = str(value or "").strip()
    if not 1 <= len(name) <= NAME_MAX:
        raise TeamError(f"name must be between 1 and {NAME_MAX} characters", "team_issue_view_invalid")
    return name


def _config(value: Any, *, stored_scope: str | None = None) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise TeamError("config must be an object", "team_issue_view_invalid")
    if len(json.dumps(value)) > CONFIG_MAX_BYTES:
        raise TeamError("config is too large", "team_issue_view_invalid")
    scope = value.get("scope", stored_scope or ISSUES_SCOPE)
    if scope not in (ISSUES_SCOPE, "my"):
        raise TeamError("view scope must be issues or my", CODE)
    if stored_scope is not None and scope != stored_scope:
        raise TeamError("view scope cannot be changed", CODE)
    if "my_scope" in value and (scope != "my" or value["my_scope"] not in ("all", "assigned", "created", "involved")):
        raise TeamError("invalid personal view tab", CODE)
    if scope == "my" and "scope" not in value:
        return {**value, "scope": scope}
    return value


def _publish(session: Session, event: str, row: tm.TeamIssueView, payload: dict[str, Any], actor_id: str, *,
             to_space: bool) -> None:
    publish(session, event, payload, space_id=row.space_id, user_id=None if to_space else row.user_id,
            actor_type=ACTOR_MEMBER, actor_id=actor_id)


def issue_views_for(session: Session, space_id: str, user_id: str) -> list[tm.TeamIssueView]:
    """调用者可见的任务和我的任务视图，按排列顺序。"""
    rows = session.scalars(
        select(tm.TeamIssueView)
        .where(tm.TeamIssueView.space_id == space_id,
               or_(tm.TeamIssueView.user_id == user_id, tm.TeamIssueView.shared.is_(True)))
        .order_by(tm.TeamIssueView.position, tm.TeamIssueView.created_at))
    return [r for r in rows if visible_to(r, user_id) and (r.config_json or {}).get("scope", ISSUES_SCOPE) in (ISSUES_SCOPE, "my")]


def view_query_params(session: Session, row: tm.TeamIssueView) -> dict[str, Any]:
    """保存的任务视图 → :func:`awb_cp.team.issues.query_issues` 的参数，口径照桌面 ``viewConfig.ts``
    （``configToFilters`` / ``effectiveSort``）：视图的筛选、排序、子任务开关、隐藏的状态列都在这里执行。
    ``subscribed`` 的「我」由调用方传给 query_issues 的 ``user_id``（和 ``viewer_id`` 一致）。服务端只在这里解释
    config，别处不再各写一份。"""
    c = row.config_json or {}
    f = c.get("filters") or {}
    params: dict[str, Any] = {}
    if c.get("scope") == "my":
        my_scope = c.get("my_scope")
        params["scope"] = my_scope if my_scope in ("assigned", "created", "involved") else "all"
    for key in ("status", "priority", "assignee", "creator", "project", "project_status", "label"):
        if f.get(key):
            params[key] = ",".join(f[key])
    tab = c.get("tab")
    if tab == "members":
        params["assignee_types"] = "member"
    elif tab == "employees":
        params["assignee_types"] = "employee,squad"
    if not c.get("show_sub_issues"):
        params["parent_id"] = "none"
    if f.get("subscribed"):
        params["subscribed"] = "true"
    if f.get("archived"):
        params["archived"] = "include"
    if f.get("working"):
        params["working"] = "true"
    elif f.get("idle"):
        params["idle"] = "true"
    if f.get("read_state"):
        params["read_state"] = ",".join(f["read_state"])
    date = f.get("date") or {}
    for bound in ("from", "to"):
        if date.get(bound):
            params[f"{date.get('field') or 'created'}_{bound}"] = date[bound]
    properties = f.get("property") or {}
    plain, ops = [], []
    for prop_id, values in properties.items():
        for value in values:
            if isinstance(value, dict):
                ops.append(f"{prop_id}:{value['op']}:{value['value']}")
            else:
                plain.append(f"{prop_id}:{value}")
    if plain:
        params["property"] = plain
    if ops:
        params["property_op"] = ops
    # 隐藏的状态列只在看板 / 列表、且没有显式按状态筛选时生效（桌面 IssuesView 同一口径）：
    # 表格模式不分列，明确筛了「已取消」就要看到已取消的
    hidden = set(c.get("hidden_statuses") or [])
    if hidden and c.get("mode") in ("list", "board") and not f.get("status"):
        params["status"] = ",".join(k for k in status_map(session, row.space_id) if k not in hidden)
    # 手动排序只在看板 / 列表的「状态」分组下有效，其余情况显示成「创建时间」（effectiveSort）
    if c.get("sort") == "position" and c.get("grouping") != "status" and c.get("mode") in ("list", "board"):
        params["sort"], params["direction"] = "created_at", "desc"
    else:
        params["sort"], params["direction"] = c.get("sort") or "position", c.get("direction") or "asc"
    return params


def create_saved_view(session: Session, space_id: str, body: dict[str, Any], user_id: str) -> dict[str, Any]:
    require_member(session, space_id, user_id)
    owned = session.scalar(select(func.count()).select_from(tm.TeamIssueView).where(
        tm.TeamIssueView.space_id == space_id, tm.TeamIssueView.user_id == user_id)) or 0
    if owned >= VIEWS_PER_OWNER_MAX:
        raise TeamError("view limit reached for this team space", "team_issue_view_limit")
    config = _config(body.get("config", {}))
    shared = parse_bool(body["shared"], "shared", CODE) if "shared" in body else False
    top = session.scalar(select(func.max(tm.TeamIssueView.position)).where(
        tm.TeamIssueView.space_id == space_id))
    now = iso()
    row = tm.TeamIssueView(
        id=new_id("tiv"), space_id=space_id, user_id=user_id, name=_name(body.get("name")),
        # 「我的任务」是个人视角，共享没有意义（照 Multica）
        shared=shared and config.get("scope") != "my",
        config_json=config, position=float(top or 0) + 1, revision=1, created_at=now, updated_at=now,
    )
    session.add(row)
    view = view_view(row)
    _publish(session, "issue_view:created", row, {"view": view}, user_id, to_space=row.shared)
    return view


def update_saved_view(session: Session, view_id: str, body: dict[str, Any], user_id: str) -> dict[str, Any]:
    row, role = load_view(session, view_id, user_id)
    if not can_manage(row, user_id, role):
        raise TeamForbidden("only the creator or a team space owner/admin can change this view",
                            "team_issue_view_forbidden")
    expected = body.get("expected_revision")
    if isinstance(expected, bool) or not isinstance(expected, int) or expected <= 0:
        raise TeamError("expected_revision is required", "team_issue_view_invalid")
    # 条件更新占住这一版：两个人同时拿同一版来改，只有一个成功（照 Multica UpdateIssueView 的 WHERE revision）
    claimed = session.execute(update(tm.TeamIssueView).where(
        tm.TeamIssueView.id == row.id, tm.TeamIssueView.revision == expected).values(revision=expected + 1))
    if claimed.rowcount != 1:
        raise TeamConflict("view was modified by someone else", "team_issue_view_conflict")
    row.revision = expected + 1
    was_shared = bool(row.shared)
    if "name" in body:
        row.name = _name(body["name"])
    if "config" in body:
        row.config_json = _config(body["config"], stored_scope=(row.config_json or {}).get("scope", ISSUES_SCOPE))
    if "shared" in body:
        shared = parse_bool(body["shared"], "shared", CODE)
        if shared and (row.config_json or {}).get("scope") == "my":
            raise TeamError("my-issues views are always personal", CODE)
        row.shared = shared
    if "position" in body:
        row.position = parse_position(body["position"], code=CODE)
    row.updated_at = iso()
    if was_shared and not row.shared:
        # 取消共享：别人对它的置顶一并摘掉
        session.execute(delete(tm.TeamPin).where(tm.TeamPin.item_type == "view", tm.TeamPin.item_id == row.id,
                                                 tm.TeamPin.user_id != row.user_id))
    view = view_view(row)
    _publish(session, "issue_view:updated", row, {"view": view}, user_id,
             to_space=was_shared or row.shared)
    return view


def delete_saved_view(session: Session, view_id: str, user_id: str) -> dict[str, Any]:
    row, role = load_view(session, view_id, user_id)
    if not can_manage(row, user_id, role):
        raise TeamForbidden("only the creator or a team space owner/admin can delete this view",
                            "team_issue_view_forbidden")
    session.execute(delete(tm.TeamPin).where(tm.TeamPin.item_type == "view", tm.TeamPin.item_id == row.id))
    _publish(session, "issue_view:deleted", row, {"view_id": row.id}, user_id, to_space=bool(row.shared))
    session.delete(row)
    return {"deleted": True}


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)

    @router.get("/v1/spaces/{space_id}/issue-views")
    def list_views(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok([view_view(row) for row in issue_views_for(session, space_id, user["id"])])

    @router.get("/v1/spaces/{space_id}/issue-views/counts")
    def sidebar_counts(space_id: str, tz: str = Query(...), user: dict = Depends(current_user)):
        from awb_cp.team.inbox import _snooze_view

        uid = user["id"]
        with ctx.session() as session:
            require_member(session, space_id, uid)
            filters = {"all_issues": {}, "my_work": {"my_work": "true"},
                       "working": {"working": "true"}, "subscribed": {"subscribed": "true"}}
            builtin = {view_id: count_issues(session, space_id, params, user_id=uid)
                       for view_id, params in filters.items()}
            builtin["snoozed"] = len(_snooze_view(session, uid, space_id))
            saved: dict[str, int] = {}
            for row in issue_views_for(session, space_id, uid):
                try:
                    params = {**view_query_params(session, row), "tz": tz}
                    saved[row.id] = count_issues(session, space_id, params, user_id=uid, scope=params.get("scope"))
                except (TeamError, ValueError, TypeError, KeyError):
                    # 老视图的属性或状态已经删除时，这一行不给错误的计数，其它视图照常。
                    continue
            return ok({"builtin": builtin, "saved": saved})

    @router.post("/v1/spaces/{space_id}/issue-views")
    def create_view(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                    user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(create_saved_view(session, space_id, body, user["id"]))

    @router.patch("/v1/issue-views/{view_id}")
    def update_view(view_id: str, body: dict[str, Any] = Body(default_factory=dict),
                    user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(update_saved_view(session, view_id, body, user["id"]))

    @router.delete("/v1/issue-views/{view_id}")
    def delete_view(view_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(delete_saved_view(session, view_id, user["id"]))



def can_manage(row: tm.TeamIssueView, user_id: str, role: str) -> bool:
    """创建者；共享视图另加 owner/admin（个人视图别人看不见，管理权也到不了）。"""
    return row.user_id == user_id or (bool(row.shared) and role in (ROLE_OWNER, ROLE_ADMIN))
