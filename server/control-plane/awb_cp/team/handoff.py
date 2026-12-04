"""第 24 项：运行成功结束后检查「下一步谁推」（ADR-0026 第 1 条，Paperclip successful-run-handoff）。

任务运行成功结束、该员工是任务负责人（或负责小队的 leader），任务仍待推进（未交回给人、不是 backlog），且没有
活动或排队的运行、没有启用的事件唤醒、没有未完成的子任务 → 入队一次纠偏运行，让原数字员工把状态推到
``in_review`` / ``blocked`` 或登记唤醒。幂等键（任务, 源运行），只纠一次；纠偏运行结束后仍没交代 → 发系统评论，
推员工所有者和任务创建者（真人）的收件箱。从不改任务状态。

空回复、只说「在后台等」都不算交代：判定只看状态、运行、唤醒、子任务，不看输出说了什么。
"""

from __future__ import annotations

from fastapi import APIRouter
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import ACTOR_EMPLOYEE, ACTOR_MEMBER, ACTOR_SQUAD, ACTOR_SYSTEM, TeamContext
from awb_cp.team.statuses import CATEGORY_CLOSED, CATEGORY_DONE, CATEGORY_STARTED, status_category

TRIGGER = "handoff"

CORRECTION_NOTE = (
    "[Next step check] Your last run on this issue ended, but the issue is still `{status}` and nothing will move it "
    "forward: you have no queued or running work on it, no enabled wakeup, and no open sub-issues.\n\n"
    "Decide the next step now and record it before you finish this turn — exactly one of:\n"
    "- The deliverable is ready for a human to check → set the status to `in_review` and say what to review.\n"
    "- You cannot continue without someone or something → set the status to `blocked`, naming who must unblock it "
    "and what they need to do (or the issue you are waiting on).\n"
    "- You are waiting for something to finish or for a time → register a wakeup on this issue so you are woken "
    "up again.\n"
    "- There is more work to do → do it in this turn, then pick one of the above.\n\n"
    "Saying that you are waiting in the background does not count: nothing will wake you up unless you register "
    "a wakeup."
)

ESCALATION_COMMENT = (
    "This issue is stuck: the digital employee finished its run without moving the issue forward, was asked once "
    "to decide the next step, and still left it `{status}` with nothing scheduled. A human needs to decide what "
    "happens next — reassign it, comment with direction, or change its status."
)


def escalation_details(status: str) -> dict[str, str]:
    return {"text": "escalation", "status": status}


def _needs_push(session: Session, issue: tm.TeamIssue) -> bool:
    """还要人以外的谁来推：不是 backlog，也没交回给人（done / closed 分类，或 started 分类里 in_progress 以外的状态）。"""
    if issue.status == "backlog":
        return False
    category = status_category(session, issue.space_id, issue.status)
    if category in (CATEGORY_DONE, CATEGORY_CLOSED):
        return False
    return not (category == CATEGORY_STARTED and issue.status != "in_progress")


def responsible(session: Session, run: tm.TeamRun, issue: tm.TeamIssue) -> bool:
    if issue.assignee_type == ACTOR_EMPLOYEE:
        return issue.assignee_id == run.employee_id
    if issue.assignee_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, issue.assignee_id)
        return squad is not None and not squad.archived_at and squad.leader_id == run.employee_id
    return False


def _nothing_scheduled(session: Session, run: tm.TeamRun, issue: tm.TeamIssue) -> bool:
    from awb_cp.team.runs import ACTIVE, PENDING

    others = session.scalar(select(func.count()).select_from(tm.TeamRun).where(
        tm.TeamRun.issue_id == issue.id, tm.TeamRun.status.in_(PENDING + ACTIVE), tm.TeamRun.id != run.id))
    if others:
        return False
    wakeups = session.scalar(select(func.count()).select_from(tm.TeamWakeup).where(
        tm.TeamWakeup.issue_id == issue.id, tm.TeamWakeup.employee_id == run.employee_id,
        tm.TeamWakeup.enabled.is_(True), tm.TeamWakeup.system_rule.is_(None)))
    if wakeups:
        return False
    for status in session.scalars(select(tm.TeamIssue.status).where(tm.TeamIssue.parent_id == issue.id)):
        if status_category(session, issue.space_id, status) not in (CATEGORY_DONE, CATEGORY_CLOSED):
            return False
    return True


def stuck(session: Session, run: tm.TeamRun) -> tm.TeamIssue | None:
    """这次运行结束后任务没人推：返回任务，否则 None。"""
    if run.kind != "issue" or not run.issue_id:
        return None
    if (run.context_json or {}).get("squad_no_action"):
        return None
    issue = session.get(tm.TeamIssue, run.issue_id)
    if issue is None or not responsible(session, run, issue) or not _needs_push(session, issue):
        return None
    return issue if _nothing_scheduled(session, run, issue) else None


class HandoffService:
    def __init__(self, ctx: TeamContext) -> None:
        self.ctx = ctx

    def after_run_end(self, session: Session, run: tm.TeamRun) -> None:
        """由 runs 在完成 / 最终失败的收尾之后调用。"""
        if run.trigger_source == TRIGGER:
            if run.status in ("completed", "failed"):
                issue = stuck(session, run)
                if issue is not None:
                    self.escalate(session, run, issue)
            return
        if run.status != "completed":
            return
        issue = stuck(session, run)
        if issue is None:
            return
        done_before = session.scalar(select(func.count()).select_from(tm.TeamRun).where(
            tm.TeamRun.issue_id == issue.id, tm.TeamRun.handoff_source_run_id == run.id))
        if done_before:
            return
        self.ctx.services["runs"].enqueue(
            session, employee_id=run.employee_id, trigger_source=TRIGGER, issue_id=issue.id,
            handoff_note=CORRECTION_NOTE.format(status=issue.status), handoff_source_run_id=run.id,
            originator_user_id=run.originator_user_id, is_leader=run.is_leader, squad_id=run.squad_id,
            max_attempts=1, context={"trigger_summary": "next step check"},
        )

    def escalate(self, session: Session, run: tm.TeamRun, issue: tm.TeamIssue) -> None:
        comments = self.ctx.services.get("comments")
        if comments is not None:
            comments.create_comment(session, self.ctx, issue_id=issue.id, actor_type=ACTOR_SYSTEM, actor_id="",
                                    content=ESCALATION_COMMENT.format(status=issue.status), type="system",
                                    suppress_employee_ids=[run.employee_id], details=escalation_details(issue.status))
        inbox = self.ctx.services.get("inbox")
        if inbox is None:
            return
        employee = session.get(tm.TeamEmployee, run.employee_id)
        recipients = [employee.owner_id] if employee else []
        if issue.creator_type == ACTOR_MEMBER:
            recipients.append(issue.creator_id)
        for user_id in dict.fromkeys(r for r in recipients if r):
            inbox.notify(session, space_id=issue.space_id, recipient_id=user_id, type="handoff_stalled",
                         issue_id=issue.id, severity="action_required",
                         title=f"{employee.name if employee else 'A digital employee'} left this issue without a next step",
                         body="It was asked once to move the issue forward and did not. Decide what happens next.",
                         actor_type=ACTOR_EMPLOYEE, actor_id=run.employee_id,
                         details={"run_id": run.id, "source_run_id": run.handoff_source_run_id})


def register(router: APIRouter, ctx: TeamContext) -> None:
    service = HandoffService(ctx)
    ctx.services["handoff"] = service
