"""从评论创建子任务（Multica source_context.go）：捕获来源任务 + 锚点评论所在讨论到它为止的只读快照，挂到新子任务上；
子任务详情里能看快照、看捕获后来源变了什么。

- ``GET  /team/v1/comments/{id}/sub-issue-preview`` → ``{source_issue, comment_thread, anchor_comment_id, capture_token, limits}``
- ``POST /team/v1/comments/{id}/sub-issues`` ``{mode: manual|agent, capture_token, issue?, quick_create?}``：
  手动 → 201 任务详情（父任务固定是来源任务）；数字员工 → 202 ``{run_id}``（一次 quick_create 运行，提示词里带快照）
- ``POST /team/v1/runs/{id}/retry-source-context`` 带上下文的快速创建失败后，发起人原样重试 → 202 ``{run_id}``
- 任务详情 ``GET /team/v1/issues/{id}`` 多 ``source_context``（见 :func:`detail`）

快照里的 token 是内容摘要：预览后来源变了（评论改了、讨论里多了回复……），创建时 409 ``source_context_changed``，
客户端刷新预览再提交。和 Multica 的差异（ADR-0024）：附件不复制，快照直接引用 blob——附件摘掉、任务删掉后 blob 仍在。
"""

from __future__ import annotations

import hashlib
import json
import sys
from typing import Any

from fastapi import APIRouter, Body, Depends
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from awb_common.json_response import JSONResponse
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    can_invoke_employee,
    display_name,
    iso,
    member_role,
    new_id,
    ok,
    user_dependency,
)
from awb_cp.team.issues import _issue_body, create_issue, identifier, issue_detail, quick_create

VERSION = 1
USAGE = "read_only_historical_background"
MAX_COMMENTS = 256
MAX_TEXT_BYTES = 1 << 20
#: 数字员工模式把快照原样引进提示词，上限更低（Multica SourceContextMaxAgentSnapshotBytes / InputBytes）
MAX_AGENT_SNAPSHOT_BYTES = 64 << 10
MAX_AGENT_INPUT_BYTES = 72 << 10
MAX_ATTACHMENTS = 100
MAX_ATTACHMENT_BYTES = 500 << 20


def _err(code: str, message: str, status: int = 409, data: Any = None) -> TeamError:
    return TeamError(message, code, status=status, data=data)


def _too_large(limits: dict[str, int]) -> TeamError:
    return _err("source_context_too_large", "source context too large", 422, {"limits": limits})


def _dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


# ---------------------------------------------------------------------------
# 快照
# ---------------------------------------------------------------------------


def _attachment(row: tm.TeamAttachment, owner_type: str, owner_id: str) -> dict[str, Any]:
    out = {"id": row.id, "blob_id": row.blob_id, "owner_type": owner_type, "owner_id": owner_id,
           "filename": row.filename, "content_type": row.content_type, "size_bytes": int(row.size_bytes),
           "created_at": row.created_at}
    if row.embedded:  # 从正文嵌入的，来源上下文里只在正文原位显示、不单列；没嵌入的不带这个键，旧快照的摘要不变
        out["embedded"] = True
    return out


def issue_snapshot(session: Session, issue: tm.TeamIssue) -> dict[str, Any]:
    rows = session.scalars(select(tm.TeamAttachment).where(
        tm.TeamAttachment.issue_id == issue.id, tm.TeamAttachment.comment_id.is_(None)).order_by(tm.TeamAttachment.id))
    return {"id": issue.id, "identifier": identifier(session, issue), "number": issue.number, "title": issue.title,
            "description": issue.description or None, "created_at": issue.created_at, "updated_at": issue.updated_at,
            "revision": int(issue.revision), "attachments": [_attachment(a, "issue", issue.id) for a in rows]}


def _author_name(session: Session, author_type: str, author_id: str) -> str:
    if author_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, author_id)
        return emp.name if emp else ""
    return display_name(session, author_id) if author_type == ACTOR_MEMBER else ""


def thread_snapshot(session: Session, issue_id: str, root_id: str, boundary: tuple[str, str]) -> list[dict[str, Any]]:
    """讨论 ``root_id`` 里到 ``boundary``（锚点的 created_at, id）为止的评论，时间正序（Multica ListCommentThreadHistory）。
    有回复时删掉的评论是墓碑（``deleted: true``、内容为空），真删的不在里面。"""
    rows = [c for c in session.scalars(select(tm.TeamComment).where(
        tm.TeamComment.issue_id == issue_id, tm.TeamComment.thread_root_id == root_id)
        .order_by(tm.TeamComment.created_at, tm.TeamComment.id)) if (c.created_at, c.id) <= boundary]
    by_comment: dict[str, list[dict[str, Any]]] = {}
    if rows:
        for a in session.scalars(select(tm.TeamAttachment).where(
                tm.TeamAttachment.comment_id.in_([c.id for c in rows])).order_by(tm.TeamAttachment.id)):
            by_comment.setdefault(a.comment_id, []).append(_attachment(a, "comment", a.comment_id))
    out = []
    for c in rows:
        snap = {"id": c.id, "parent_id": c.parent_id, "type": c.type, "content": c.content,
                "author": {"type": c.author_type, "id": c.author_id, "name": _author_name(session, c.author_type, c.author_id)},
                "created_at": c.created_at, "updated_at": c.updated_at, "revision": int(c.revision),
                "attachments": by_comment.get(c.id, [])}
        if c.deleted_at:
            snap["deleted"] = True
        out.append(snap)
    return out


def digest(snapshot: dict[str, Any]) -> str:
    """内容摘要：不含捕获元数据、修订号、更新时间和作者名（改名不算来源变了，Multica sourceContextDigest）。"""
    canon = {"source_issue": {k: v for k, v in snapshot["source_issue"].items() if k not in ("updated_at", "revision")},
             "comment_thread": [{**{k: v for k, v in c.items() if k not in ("updated_at", "revision")},
                                 "author": {**c["author"], "name": ""}} for c in snapshot["comment_thread"]],
             "anchor_comment_id": snapshot["anchor_comment_id"]}
    return hashlib.sha256(_dumps(canon).encode()).hexdigest()


def build(session: Session, space_id: str, anchor_id: str) -> dict[str, Any]:
    """现在的来源快照：``{snapshot, digest, token, limits}``；锚点删了 / 来源任务没了 / 太大时报错（码同 Multica）。"""
    anchor = session.get(tm.TeamComment, anchor_id)
    if anchor is None or anchor.space_id != space_id or anchor.deleted_at:
        raise _err("anchor_comment_deleted", "anchor comment deleted")
    if anchor.type != "comment":
        raise _err("source_context_invalid_path", "source context invalid comment thread")
    issue = session.get(tm.TeamIssue, anchor.issue_id)
    if issue is None:
        raise _err("source_issue_deleted", "source issue deleted")
    thread = thread_snapshot(session, issue.id, anchor.thread_root_id, (anchor.created_at, anchor.id))
    if len(thread) > MAX_COMMENTS:
        raise _too_large({"comment_count": len(thread)})
    snapshot = {"source_issue": issue_snapshot(session, issue), "comment_thread": thread, "anchor_comment_id": anchor.id}
    files = snapshot["source_issue"]["attachments"] + [a for c in thread for a in c["attachments"]]
    limits = {"comment_count": len(thread), "text_bytes": len(_dumps(snapshot).encode()),
              "attachment_count": len(files), "attachment_bytes": sum(a["size_bytes"] for a in files)}
    if (limits["text_bytes"] > MAX_TEXT_BYTES or limits["attachment_count"] > MAX_ATTACHMENTS
            or limits["attachment_bytes"] > MAX_ATTACHMENT_BYTES):
        raise _too_large(limits)
    d = digest(snapshot)
    return {"snapshot": snapshot, "digest": d, "token": f"sha256:{d}:{issue.id}", "limits": limits}


def _parse_token(token: Any) -> tuple[str, str] | None:
    parts = str(token or "").strip().split(":")
    if len(parts) != 3 or parts[0] != "sha256" or len(parts[1]) != 64 or not parts[2]:
        return None
    return parts[1], parts[2]


# ---------------------------------------------------------------------------
# 创建
# ---------------------------------------------------------------------------


def _anchor_space(session: Session, anchor_id: str, user_id: str) -> str:
    """锚点评论所在团队空间；不是成员（或评论不存在）一律 404。"""
    anchor = session.get(tm.TeamComment, anchor_id)
    issue = session.get(tm.TeamIssue, anchor.issue_id) if anchor else None
    if anchor is None or issue is None or member_role(session, anchor.space_id, user_id) is None or not access.allows(
            session, anchor.space_id, issue.project_id, access.member(user_id)):
        raise TeamNotFound("comment not found", "team_comment_not_found")
    return anchor.space_id


def _capture(session: Session, space_id: str, anchor_id: str, user_id: str, token: Any) -> dict[str, Any]:
    """校验预览 token 后拿到现在的快照（带捕获元数据）；来源在预览后变了 → 409 source_context_changed。"""
    parsed = _parse_token(token)
    if parsed is None:
        raise _err("source_context_changed", "source context preview is invalid; refresh and try again")
    try:
        built = build(session, space_id, anchor_id)
    except TeamError as error:
        if error.code == "anchor_comment_deleted" and session.get(tm.TeamIssue, parsed[1]) is None:
            raise _err("source_issue_deleted", "source issue deleted") from error
        raise
    if built["snapshot"]["source_issue"]["id"] != parsed[1] or built["digest"] != parsed[0]:
        raise _err("source_context_changed", "source context changed")
    built["snapshot"] = {**built["snapshot"], "version": VERSION, "captured_by_user_id": user_id, "captured_at": iso()}
    return built


def _persist(session: Session, space_id: str, built: dict[str, Any], user_id: str, *, issue_id: str | None = None,
             origin_run_id: str | None = None, context_id: str | None = None) -> tm.TeamIssueSourceContext:
    snap = built["snapshot"]
    row = tm.TeamIssueSourceContext(
        id=context_id or new_id("tisc"), space_id=space_id, issue_id=issue_id, origin_run_id=origin_run_id,
        source_issue_id=snap["source_issue"]["id"], anchor_comment_id=snap["anchor_comment_id"],
        captured_by_user_id=user_id, snapshot_version=VERSION, snapshot_json=snap, capture_digest=built["digest"],
        state="attached" if issue_id else "pending", captured_at=snap["captured_at"],
        attached_at=iso() if issue_id else None)
    session.add(row)
    session.flush()
    return row


def create_sub_issue(session: Session, ctx: TeamContext, anchor_id: str, user_id: str,
                     body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """``POST /comments/{id}/sub-issues``：返回 (HTTP 状态, 结果)。"""
    space_id = _anchor_space(session, anchor_id, user_id)
    built = _capture(session, space_id, anchor_id, user_id, body.get("capture_token"))
    source_id = built["snapshot"]["source_issue"]["id"]
    mode = body.get("mode")
    if mode == "manual":
        req = body.get("issue")
        if not isinstance(req, dict) or not str(req.get("title") or "").strip():
            raise TeamError("title is required", "invalid_request")
        outcomes: list[Any] = []
        issue = create_issue(session, ctx, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user_id,
                             fields={**_issue_body(req), "parent_id": source_id}, allow_duplicate=False,
                             outcomes=outcomes)
        _persist(session, space_id, built, user_id, issue_id=issue.id)
        return 201, {**issue_detail(session, issue), "source_context": detail(session, issue, access.member(user_id)),
                     "trigger_outcomes": outcomes}
    if mode == "agent":
        req = body.get("quick_create")
        if not isinstance(req, dict):
            raise TeamError("quick_create is required for agent mode", "invalid_request")
        snap_bytes = len(_dumps(built["snapshot"]).encode())
        if snap_bytes > MAX_AGENT_SNAPSHOT_BYTES or snap_bytes + len(str(req.get("prompt") or "").encode()) > MAX_AGENT_INPUT_BYTES:
            raise _too_large({**built["limits"], "text_bytes": snap_bytes})
        context_id = new_id("tisc")
        run_id = quick_create(session, ctx, space_id, user_id, {**req, "parent_issue_id": source_id},
                              extra_context={"source_context": built["snapshot"], "source_context_id": context_id})
        _persist(session, space_id, built, user_id, origin_run_id=run_id, context_id=context_id)
        return 202, {"run_id": run_id}
    raise TeamError("mode must be manual or agent", "invalid_request")


def attach_pending(session: Session, run: tm.TeamRun, issue: tm.TeamIssue) -> None:
    """数字员工在带上下文的快速创建运行里建出任务：把还 pending 的上下文挂上去（Multica AttachIssueSourceContext）。"""
    context_id = (run.context_json or {}).get("source_context_id")
    row = session.get(tm.TeamIssueSourceContext, context_id) if context_id else None
    if row is None or row.state != "pending" or row.space_id != issue.space_id:
        return
    row.issue_id, row.state, row.attached_at = issue.id, "attached", iso()


def _retries_origin(session: Session, run: tm.TeamRun, origin_run_id: str | None) -> bool:
    """``run`` 是这份上下文当前那条快速创建运行（或它的自动重试链上最新的一条）：顺着 ``retry_of_run_id``
    往回能走到 ``origin_run_id``，且它自己还没有被自动重试过。手动重试过的旧运行走不到新的 origin，被拒。"""
    if not origin_run_id or session.scalar(
            select(tm.TeamRun.id).where(tm.TeamRun.retry_of_run_id == run.id).limit(1)) is not None:
        return False
    cur: tm.TeamRun | None = run
    seen: set[str] = set()
    while cur is not None and cur.id not in seen:
        if cur.id == origin_run_id:
            return True
        seen.add(cur.id)
        cur = session.get(tm.TeamRun, cur.retry_of_run_id) if cur.retry_of_run_id else None
    return False


def retry(session: Session, ctx: TeamContext, run_id: str, user_id: str) -> str:
    """带上下文的快速创建失败后原样重试（Multica RetrySourceContextQuickCreate）：只有发起人能重试、上下文还没挂上任务。"""
    run = session.get(tm.TeamRun, run_id)
    if run is None or member_role(session, run.space_id, user_id) is None:
        raise TeamNotFound("run not found", "team_run_not_found")
    access.require_run(session, run, access.member(user_id))
    c = run.context_json or {}
    # 加锁后再判：两次并发重试排队，后一个看到 origin_run_id 已指向新运行，就不会再起第二个
    row = session.get(tm.TeamIssueSourceContext, c.get("source_context_id") or "", with_for_update=True,
                      populate_existing=True)
    if (run.kind != "quick_create" or run.status != "failed" or c.get("requester_id") != user_id
            or row is None or row.state != "pending" or not _retries_origin(session, run, row.origin_run_id)):
        raise _err("source_context_retry_unavailable", "source context retry unavailable")
    employee = session.get(tm.TeamEmployee, run.employee_id)
    if employee is None or employee.archived_at:
        raise _err("source_context_retry_unavailable", "source context retry unavailable")
    if not can_invoke_employee(session, employee, actor_type=ACTOR_MEMBER, actor_id=user_id):
        raise TeamForbidden("you cannot invoke this digital employee", "invocation_not_allowed")
    result = ctx.services["runs"].enqueue(
        session, employee_id=run.employee_id, kind="quick_create", trigger_source="rerun", context=dict(c),
        is_leader=run.is_leader, squad_id=run.squad_id, originator_user_id=user_id, rerun_of_run_id=run.id)
    if not result.get("run_id"):
        raise TeamError("this digital employee cannot take the request right now", "agent_unavailable", status=422,
                        data={"reason_code": result.get("reason") or "target_unavailable"})
    row.origin_run_id = result["run_id"]
    return result["run_id"]


# ---------------------------------------------------------------------------
# 详情：捕获后来源变了什么
# ---------------------------------------------------------------------------


def _visible(thread: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """墓碑只占位，比较时当作不在（捕获后删掉的评论算「删除」不算「清空」）。"""
    return {c["id"]: c for c in thread if not c.get("deleted")}


def _files(items: list[dict[str, Any]]) -> list[tuple[Any, ...]]:
    return [(a["id"], a["filename"], a["content_type"], a["size_bytes"]) for a in items]


def thread_changes(captured: list[dict[str, Any]], current: list[dict[str, Any]]) -> dict[str, Any]:
    """Multica sourceContextThreadChangeDetails：结构变了、捕获时那些评论改了内容 / 附件 / 位置、新增、删除。"""
    was, now = _visible(captured), _visible(current)
    shape = lambda m: [(c["id"], c["parent_id"], c["type"]) for c in m.values()]  # noqa: E731
    changed = [cid for cid, c in was.items() if cid in now and (
        c["content"] != now[cid]["content"] or _files(c["attachments"]) != _files(now[cid]["attachments"])
        or (c["type"], c["parent_id"]) != (now[cid]["type"], now[cid]["parent_id"]))]
    return {"changed": bool(changed) or shape(was) != shape(now), "changed_comment_ids": changed,
            "added_comments": [c for cid, c in now.items() if cid not in was],
            "removed_comment_ids": [cid for cid in was if cid not in now]}


def _issue_changes(captured: dict[str, Any], current: dict[str, Any]) -> tuple[list[str], list[dict[str, Any]]]:
    reasons = []
    if captured["title"] != current["title"]:
        reasons.append("issue_title")
    norm = lambda s: (s or "").replace("\r\n", "\n").strip()  # noqa: E731
    if norm(captured["description"]) != norm(current["description"]):
        reasons.append("issue_description")
    was = {a["id"]: a for a in captured["attachments"]}
    now = {a["id"]: a for a in current["attachments"]}
    files = ([{"kind": "added", "attachment_id": i, "filename": a["filename"]} for i, a in now.items() if i not in was]
             + [{"kind": "removed", "attachment_id": i, "filename": a["filename"]} for i, a in was.items() if i not in now])
    if files:
        reasons.append("issue_description_attachments")
    return reasons, files


def _author_states(session: Session, space_id: str, thread: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out, seen = [], set()
    for c in thread:
        a = c["author"]
        if (a["type"], a["id"]) in seen:
            continue
        seen.add((a["type"], a["id"]))
        state: dict[str, Any] = {"type": a["type"], "id": a["id"], "captured_name": a["name"], "state": "unavailable"}
        if a["type"] == ACTOR_MEMBER:
            if member_role(session, space_id, a["id"]) is None:
                state["state"] = "no_longer_in_workspace"
            else:
                state["current_name"] = display_name(session, a["id"])
                state["state"] = "unchanged" if state["current_name"] == a["name"] else "renamed"
        elif a["type"] == ACTOR_EMPLOYEE:
            emp = session.get(tm.TeamEmployee, a["id"])
            if emp is None or emp.deleted_at:
                state["state"] = "deleted_agent"
            else:
                state["current_name"] = emp.name
                state["state"] = "archived" if emp.archived_at else "unchanged" if emp.name == a["name"] else "renamed"
        out.append(state)
    return out


def detail(session: Session, issue: tm.TeamIssue, principals: access.Principals = None) -> dict[str, Any] | None:
    """任务挂着的来源上下文 + 现在对比捕获时的变化（Multica issueSourceContextDetail）；没有时 None。"""
    row = session.scalars(select(tm.TeamIssueSourceContext).where(
        tm.TeamIssueSourceContext.issue_id == issue.id, tm.TeamIssueSourceContext.state == "attached")).first()
    if row is None:
        return None
    captured = row.snapshot_json or {}
    out: dict[str, Any] = {
        "id": row.id, "version": int(row.snapshot_version), "usage": USAGE, "captured_at": row.captured_at,
        "display_state": "unchanged", "source_issue_state": "unchanged", "comment_thread_state": "unchanged",
        "anchor_comment_state": "deleted", "can_open_current_source": False, "change_reasons": [],
        "change_details": {"changed_comment_ids": [], "added_comments": [], "removed_comment_ids": [],
                           "description_attachment_changes": []},
        "snapshot": captured, "current_source": None,
        "source_author_state": _author_states(session, issue.space_id, captured.get("comment_thread") or []),
    }
    anchor = session.get(tm.TeamComment, row.anchor_comment_id)
    anchor_ok = anchor is not None and anchor.type == "comment" and not anchor.deleted_at
    source = session.get(tm.TeamIssue, anchor.issue_id if anchor_ok else row.source_issue_id)
    if source is None:
        out.update(source_issue_state="deleted", comment_thread_state="unavailable", display_state="deleted")
        return out
    if not access.allows(session, source.space_id, source.project_id, principals):
        out.update(source_issue_state="unavailable", comment_thread_state="unavailable",
                   anchor_comment_state="unavailable", display_state="unavailable")
        return out
    current = issue_snapshot(session, source)
    reasons, files = _issue_changes(captured["source_issue"], current)
    out["change_reasons"] += reasons
    out["change_details"]["description_attachment_changes"] = files
    if reasons:
        out["source_issue_state"] = "changed"
    if anchor_ok:
        out.update(anchor_comment_state="available", can_open_current_source=True, current_source={
            "issue_id": source.id, "anchor_comment_id": row.anchor_comment_id, "identifier": current["identifier"]})
    # 锚点删了也按捕获时的边界重取（讨论根、锚点时间不变），逐条比
    thread = captured.get("comment_thread") or []
    boundary = next(((c["created_at"], c["id"]) for c in thread if c["id"] == row.anchor_comment_id), None)
    if not thread or boundary is None:
        out["comment_thread_state"] = "unavailable"
    else:
        changes = thread_changes(thread, thread_snapshot(session, source.id, thread[0]["id"], boundary))
        if changes.pop("changed"):
            out["comment_thread_state"] = "changed"
            out["change_reasons"].append("comment_thread")
        out["change_details"].update(changes)
    if out["comment_thread_state"] == "unavailable":
        out["display_state"] = "unavailable"
    elif out["source_issue_state"] != "unchanged" or out["comment_thread_state"] != "unchanged":
        out["display_state"] = "changed"
    return out


def register(router: APIRouter, ctx: TeamContext) -> None:
    ctx.services["source_context"] = sys.modules[__name__]
    current_user = user_dependency(ctx)

    def on_issue_deleted(session: Session, issue: Any, **_: Any) -> None:
        session.execute(delete(tm.TeamIssueSourceContext).where(tm.TeamIssueSourceContext.issue_id == issue.id))

    ctx.bus.on("issue.deleted", on_issue_deleted)

    @router.get("/v1/comments/{comment_id}/sub-issue-preview")
    def preview_route(comment_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            built = build(session, _anchor_space(session, comment_id, user["id"]), comment_id)
            snap = built["snapshot"]
            return ok({"source_issue": snap["source_issue"], "comment_thread": snap["comment_thread"],
                       "anchor_comment_id": snap["anchor_comment_id"], "capture_token": built["token"],
                       "limits": built["limits"]})

    @router.post("/v1/comments/{comment_id}/sub-issues")
    def create_route(comment_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            status, result = create_sub_issue(session, ctx, comment_id, user["id"], body)
        return JSONResponse(status_code=status, content=ok(result))

    @router.post("/v1/runs/{run_id}/retry-source-context", status_code=202)
    def retry_route(run_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok({"run_id": retry(session, ctx, run_id, user["id"])})
