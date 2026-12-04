"""第 28 项：节点回收工位前问控制面「这些任务 / 目标 / 对话还在不在、结束没有」（照抄 Multica gc-check）。

``POST /team/node/v1/gc/check``（节点凭证）::

    {"issue_ids": [...], "goal_ids": [...], "chat_ids": [...]}
    → {"issues": {id: {"status", "category", "updated_at"} | null},
       "goals":  {id: {"status", "updated_at"} | null},
       "chats":  {id: {"status", "updated_at"} | null}}

只回这个节点上的数字员工所在团队空间里的对象，其余（不存在、别的团队空间）一律 null，节点拿它探测不出
别人的数据（Multica ``requireDaemonWorkspaceAccess`` 的防枚举口径）。任务状态照 Multica ``issueGCWire``：
自定义状态折回内置状态（``effective_status``），``category`` 是生命周期分类，解析不了给 null。
每类最多 500 个（Multica ``maxIssueGCBatchSize``）。
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Header, Request
from sqlalchemy import select

from awb_cp import models as cm
from awb_cp.team import models as tm
from awb_cp.team.core import TeamContext, TeamError, authenticate_node, ok
from awb_cp.team.statuses import effective_status, status_category

MAX_BATCH = 500
KINDS = (("issue_ids", "issues"), ("goal_ids", "goals"), ("chat_ids", "chats"))


def _ids(body: dict[str, Any], key: str) -> list[str]:
    raw = body.get(key) or []
    if not isinstance(raw, list) or not all(isinstance(i, str) for i in raw):
        raise TeamError(f"{key} must be a list of strings", "bad_params")
    if len(raw) > MAX_BATCH:
        raise TeamError(f"too many {key}", "bad_params")
    return list(dict.fromkeys(raw))


def register(router: APIRouter, ctx: TeamContext) -> None:
    @router.post("/node/v1/gc/check")
    def gc_check(request: Request, body: dict, authorization: str | None = Header(default=None)) -> Any:
        node_id = authenticate_node(ctx, request, authorization)
        wanted = {out: _ids(body or {}, key) for key, out in KINDS}
        result: dict[str, dict[str, Any]] = {out: {i: None for i in ids} for out, ids in wanted.items()}
        with ctx.session() as session:
            # 归档的数字员工也算：它留在节点上的工位还要回收
            spaces = set(session.scalars(
                select(tm.TeamEmployee.space_id)
                .join(cm.UserNodeAssignment, cm.UserNodeAssignment.user_id == tm.TeamEmployee.user_id)
                .where(cm.UserNodeAssignment.node_id == node_id)
            ))
            if not spaces:
                return ok(result)
            if wanted["issues"]:
                for row in session.scalars(select(tm.TeamIssue).where(
                        tm.TeamIssue.id.in_(wanted["issues"]), tm.TeamIssue.space_id.in_(spaces))):
                    result["issues"][row.id] = {
                        "status": effective_status(session, row.space_id, row.status),
                        "category": status_category(session, row.space_id, row.status),
                        "updated_at": row.updated_at,
                    }
            for out, model in (("goals", tm.TeamGoal), ("chats", tm.TeamChat)):
                if wanted[out]:
                    for row in session.scalars(select(model).where(model.id.in_(wanted[out]),
                                                                   model.space_id.in_(spaces))):
                        result[out][row.id] = {"status": row.status, "updated_at": row.updated_at}
        return ok(result)
