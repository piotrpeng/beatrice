"""任务未读（照 Multica issue_unread，#9759）：数字员工跑完的任务，订阅它的真人成员侧栏里亮一个圆点，打开任务后熄灭。

- 写：运行结束（完成，或最终失败、不再自动重试）时，给这条任务上每个生效的真人订阅者记一行 ``team_issue_unread``。
  代理人订阅（reason=delegated，数字员工替人建的子任务）不记，照 Multica；数字员工、非成员不记。
  新的运行结果替换原来未读的定位目标。
- 清：``POST /team/v1/issues/{id}/unread/read`` 删掉我这条任务的行；任务删了、我离开团队空间时一并删。
- 有行即未读。没有「手动标未读」。
- 读：任务列表按 ``read_state`` 筛选。置顶视图带未读标记及仍可见的落点。
- 事件：``issue_unread:changed``，个人事件，payload ``{issue_id, unread}``。

和收件箱通知不是一回事：收件箱里的未读由评论、状态、指派等很多事件产生，这里只认运行结束。
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy import delete, select

from awb_common.db import upsert
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    ACTOR_MEMBER,
    ACTOR_SYSTEM,
    TeamContext,
    TeamNotFound,
    iso,
    ok,
    publish,
    require_member,
    user_dependency,
)
from awb_cp.team.inbox import _eligible
from awb_cp.team.runs import will_retry


def unread_issue_ids(user_id: str) -> Any:
    """我未读的任务 id（子查询，用在 ``IN``）。"""
    return select(tm.TeamIssueUnread.issue_id).where(tm.TeamIssueUnread.user_id == user_id)


def mark_issue_read(session: Any, issue: tm.TeamIssue, user_id: str) -> int:
    """清掉我在这条任务上的未读；真的清掉了才发 ``issue_unread:changed``（未读 false）。返回清掉几行（0 或 1）。"""
    count = session.execute(delete(tm.TeamIssueUnread).where(
        tm.TeamIssueUnread.user_id == user_id, tm.TeamIssueUnread.issue_id == issue.id)).rowcount
    if count:
        publish(session, "issue_unread:changed", {"issue_id": issue.id, "unread": False},
                space_id=issue.space_id, user_id=user_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
    return count


def on_run_status_changed(session: Any, run: tm.TeamRun, prev_status: str | None, **_: Any) -> None:
    if run.status not in ("completed", "failed") or prev_status == run.status or not run.issue_id:
        return
    if run.status == "failed" and will_retry(session, run):
        return  # 还会自动重试，等那次的结局
    issue = session.get(tm.TeamIssue, run.issue_id)
    if issue is None:
        return
    subscribers = session.scalars(select(tm.TeamSubscriber).where(
        tm.TeamSubscriber.issue_id == issue.id, tm.TeamSubscriber.unsubscribed_at.is_(None),
        tm.TeamSubscriber.reason != "delegated"))
    projects = access.run_projects(session, run)
    recipients = sorted(sub.user_id for sub in subscribers
                        if _eligible(session, issue.space_id, sub.user_id)
                        and all(access.allows(session, issue.space_id, pid, access.member(sub.user_id))
                                for pid in projects))
    if not recipients:
        return
    stamp = iso()
    upsert(session, tm.TeamIssueUnread, [
        {"user_id": user_id, "issue_id": issue.id, "run_id": run.id, "created_at": stamp}
        for user_id in recipients
    ], ("run_id", "created_at"))
    for user_id in recipients:
        publish(session, "issue_unread:changed", {"issue_id": issue.id, "unread": True},
                space_id=issue.space_id, user_id=user_id, actor_type=ACTOR_SYSTEM)


def on_issue_deleted(session: Any, issue: tm.TeamIssue, **_: Any) -> None:
    session.execute(delete(tm.TeamIssueUnread).where(tm.TeamIssueUnread.issue_id == issue.id))


def on_member_removed(session: Any, space_id: str, user_id: str, **_: Any) -> None:
    issue_ids = select(tm.TeamIssue.id).where(tm.TeamIssue.space_id == space_id)
    session.execute(delete(tm.TeamIssueUnread).where(
        tm.TeamIssueUnread.user_id == user_id, tm.TeamIssueUnread.issue_id.in_(issue_ids)))


def register(router: APIRouter, ctx: TeamContext) -> None:
    for name, fn in (("run.status_changed", on_run_status_changed), ("issue.deleted", on_issue_deleted),
                     ("member.removed", on_member_removed)):
        ctx.bus.on(name, fn)
    current_user = user_dependency(ctx)

    @router.post("/v1/issues/{issue_id}/unread/read")
    def read_issue_unread(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue = session.get(tm.TeamIssue, issue_id)
            if issue is None:
                raise TeamNotFound("issue not found", "team_issue_not_found")
            require_member(session, issue.space_id, user["id"])
            access.require_issue(session, issue, access.member(user["id"]))
            return ok({"count": mark_issue_read(session, issue, user["id"])})
