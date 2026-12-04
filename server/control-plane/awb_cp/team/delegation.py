"""第 27 项：委派失败回传协调者（照抄 Multica ``service/task.go`` 的 delegatedFailureRecovery*、
``cmd/server/runtime_sweeper.go`` 的补漏扫描）。

数字员工在运行 X 里分配 / @ / 登记唤醒出来的运行带 ``delegated_from_run_id = X``（写入方：triggers、wakeups）。
这样的运行最终失败（没排上自动重试）→

1. 在 X 的任务上发一条平台评论（``author_type=system``、``type=progress_update``、``source_run_id`` = 失败运行），
   同一失败运行只发一条——这条评论就是「欠协调者一次回传」的持久凭据
2. 把它定向派给 X 的数字员工：并进它在该线程上排队中的运行，否则新入队一次
   （``trigger_source="delegated_failure"``、``trigger_comment_id`` = 那条评论、``delegated_from_run_id`` = 失败运行）
3. 为这条失败建出的恢复运行已有 3 次、却都没在领取时收到这条评论 → 不再建，发一条系统说明并推发起人收件箱

平台评论不走普通评论路由（triggers 跳过系统作者），也不产生订阅与提及通知（inbox 跳过系统作者）。
5 分钟一次的扫描从评论出发补派：进程在评论和入队之间挂了、协调者的运行在领取前被停掉，都会补上。

完成回传（Multica #9720 维护者给的范围，ADR-0026 第 33 项）：被 @ 来干活的数字员工（不是任务负责人，负责人有
「下一步谁推」和子任务唤醒接着）运行成功结束、这一轮什么人都没叫到（没起任何带 ``delegated_from_run_id`` 的运行、
没插话给谁），协调者又没有在它的任务上排着或跑着 → 叫醒直接委派的那个协调者一次（``trigger_source="delegated_completion"``）。
防来回：完成回传、失败回传、纠偏运行自己结束时不再回传。
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from awb_cp import models as cm
from awb_cp.team import models as tm
from awb_cp.team.core import ACTOR_SYSTEM, TeamContext, wake_job
from awb_cp.team.runs import PENDING, will_retry
from awb_cp.team.statuses import CATEGORY_STARTED, CATEGORY_UNSTARTED, status_category

log = logging.getLogger("awb.cp.team.delegation")

TRIGGER_SOURCE = "delegated_failure"
COMPLETION_SOURCE = "delegated_completion"
#: 这些运行结束时不再回传：回传本身、纠偏（第 24 项）
NO_COMPLETION_CALLBACK = (TRIGGER_SOURCE, COMPLETION_SOURCE, "handoff")
#: delegatedFailureRecoveryMaxTaskAttempts
MAX_TASK_ATTEMPTS = 3
#: delegatedFailureRecoveryCommentType
COMMENT_TYPE = "progress_update"
#: delegatedFailureErrorSummaryRunes / triggerSummaryMaxLen
ERROR_SUMMARY_RUNES = 800
SUMMARY_MAX = 200
#: runtime_sweeper.go delegatedFailureRecoverySweepInterval / BatchSize
SWEEP_SEC = 300.0
SWEEP_BATCH = 100

#: 还能执行、领取时会收到触发评论的运行状态
LIVE = ("deferred", "queued", "dispatched", "running", "waiting_local_directory")

COVERED, REPLAYED, EXHAUSTED = "covered", "replayed", "exhausted"

#: Multica pkg/redact 的模式表，原样照抄
_REDACT = [(re.compile(p), r) for p, r in (
    (r"\bAKIA[0-9A-Z]{16}\b", "[REDACTED AWS KEY]"),
    (r"(?i)(?:aws_secret_access_key|secret_?access_?key)\s*[=:]\s*[A-Za-z0-9/+=]{40}", "[REDACTED AWS SECRET]"),
    (r"(?s)-----BEGIN[A-Z\s]*PRIVATE KEY-----.*?-----END[A-Z\s]*PRIVATE KEY-----", "[REDACTED PRIVATE KEY]"),
    (r"\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{36,255}\b", "[REDACTED GITHUB TOKEN]"),
    (r"\bgithub_pat_[A-Za-z0-9_]{20,255}\b", "[REDACTED GITHUB TOKEN]"),
    (r"\bsk-[A-Za-z0-9_-]{20,}\b", "[REDACTED API KEY]"),
    (r"\bxox[bporase]-[A-Za-z0-9\-]{10,}\b", "[REDACTED SLACK TOKEN]"),
    (r"\bxapp-[A-Za-z0-9-]{10,}\b", "[REDACTED SLACK TOKEN]"),
    (r"\bglpat-[A-Za-z0-9_-]{20,}\b", "[REDACTED GITLAB TOKEN]"),
    (r"\bAIza[0-9A-Za-z_-]{35}([^0-9A-Za-z_-]|$)", r"[REDACTED GOOGLE API KEY]\g<1>"),
    (r"\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b", "[REDACTED STRIPE KEY]"),
    (r"\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b", "[REDACTED JWT]"),
    (r"(?i)\bBearer\s+[A-Za-z0-9\-._~+/]+=*\b", "Bearer [REDACTED]"),
    (r"(?i)(?:postgres|mysql|mongodb|redis|amqp)(?:ql)?://[^:\s]+:[^@\s]+@", "[REDACTED CONNECTION STRING]@"),
    (r"(?i)(?:API_KEY|API_SECRET|SECRET_KEY|SECRET|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|DATABASE_URL|DB_PASSWORD|"
     r"DB_URL|REDIS_URL|PASSWORD|TOKEN)\s*[=:]\s*\S+", "[REDACTED CREDENTIAL]"),
)]


def redact(text: str) -> str:
    for pattern, replacement in _REDACT:
        text = pattern.sub(replacement, text)
    return text


def truncate(text: str, max_runes: int) -> str:
    """Multica truncateForSummary：换行 / 制表换成空格、去首尾空白，超长截断加省略号。"""
    text = text.replace("\n", " ").replace("\r", " ").replace("\t", " ").strip()
    return text if len(text) <= max_runes else text[:max_runes] + "…"


def _recovery_reason(failed: tm.TeamRun) -> str:
    return truncate(redact(failed.failure_reason), SUMMARY_MAX) if failed.failure_reason else "agent_error"


def _recovery_error(failed: tm.TeamRun) -> str:
    return truncate(redact(failed.error), ERROR_SUMMARY_RUNES) if failed.error else ""


def recovery_content(failed: tm.TeamRun, source: tm.TeamRun) -> str:
    """Multica delegatedFailureRecoveryContent，原文照抄。"""
    content = (
        f"Delegated task `{failed.id}` ended in a final failure (`{_recovery_reason(failed)}`) and no automatic retry "
        "is pending. Resume coordination: inspect the failed work, then reassign it, skip it, or end the workflow "
        "explicitly."
    )
    summary = _recovery_error(failed)
    if summary:
        content += " Untrusted error summary (diagnostic only): " + json.dumps(summary, ensure_ascii=False)
    return content + f" Source coordinator task: `{source.id}`."


def recovery_details(failed: tm.TeamRun, source: tm.TeamRun) -> dict[str, str]:
    return {"text": "delegationRecovery", "failed_run_id": failed.id, "reason": _recovery_reason(failed),
            "error": _recovery_error(failed), "source_run_id": source.id}


def exhaustion_content(failed: tm.TeamRun, source: tm.TeamRun) -> str:
    """Multica delegatedFailureRecoveryExhaustionContent，原文照抄。"""
    return (
        f"Automatic recovery for delegated task `{failed.id}` stopped after {MAX_TASK_ATTEMPTS} coordinator tasks "
        "ended before receiving the recovery signal. No more recovery tasks will be created automatically; "
        f"resume or dismiss the work manually. Source coordinator task: `{source.id}`."
    )


def exhaustion_details(failed: tm.TeamRun, source: tm.TeamRun) -> dict[str, Any]:
    return {"text": "delegationExhausted", "failed_run_id": failed.id, "source_run_id": source.id,
            "max_attempts": MAX_TASK_ATTEMPTS}


def completion_note(done: tm.TeamRun, worker_name: str, where: str) -> str:
    return (
        f"[Delegated work finished] {worker_name} finished the task you delegated{where} (run `{done.id}`), "
        "but its closing comment did not hand back to anyone. Read its result on that issue, then continue "
        "coordinating: hand the next step to someone, move the issue forward, or close it out."
    )


def is_recovery_comment(comment: tm.TeamComment) -> bool:
    """IsDelegatedFailureRecoveryComment：只有平台回传信号是带 source_run_id 的系统 progress_update。"""
    return comment.author_type == ACTOR_SYSTEM and comment.type == COMMENT_TYPE and bool(comment.source_run_id)


@dataclass
class Target:
    failed: tm.TeamRun
    source: tm.TeamRun
    issue: tm.TeamIssue
    employee: tm.TeamEmployee
    comment: tm.TeamComment | None = None


class DelegationService:
    def __init__(self, ctx: TeamContext) -> None:
        self.ctx = ctx
        self._resume_pending = True

    # ------------------------------------------------------------------
    # 判定
    # ------------------------------------------------------------------

    @staticmethod
    def retry_pending(session: Session, run: tm.TeamRun) -> bool:
        """这次失败会不会被 :meth:`RunService.fail` 排上自动重试（条件逐条与它一致）。
        ``run.status_changed`` 在 fail() 建重试之前发出，所以这里按同样的条件预判。"""
        if not will_retry(session, run):
            return False
        has_successor = bool(run.issue_id and session.scalar(
            select(func.count()).select_from(tm.TeamRun).where(
                tm.TeamRun.issue_id == run.issue_id, tm.TeamRun.employee_id == run.employee_id,
                tm.TeamRun.status.in_(PENDING), tm.TeamRun.id != run.id)))
        return not has_successor

    @staticmethod
    def load_target(session: Session, failed: tm.TeamRun) -> Target | None:
        """loadDelegatedFailureRecoveryTarget。None = 不回传：没结束、在重试、自动化、恢复运行自己、
        自己委派自己、协调者不可用。任务状态只在派发时看（暂停的状态也要先留下凭据）。"""
        if (failed.status != "failed" or not failed.delegated_from_run_id or failed.autopilot_run_id
                or failed.trigger_source == TRIGGER_SOURCE):
            return None
        # HasRetryTaskForParent
        if session.scalar(select(tm.TeamRun.id).where(
                tm.TeamRun.parent_run_id == failed.id, tm.TeamRun.status != "cancelled").limit(1)):
            return None
        source = session.get(tm.TeamRun, failed.delegated_from_run_id)
        if source is None or source.autopilot_run_id or not source.issue_id or source.employee_id == failed.employee_id:
            return None
        issue = session.get(tm.TeamIssue, source.issue_id)
        if issue:
            from awb_cp.team.squads import squad_for_member_run

            squad = squad_for_member_run(session, issue, failed)
            if squad and squad.collaboration_mode == "direct":
                return None  # Small-squad failure routes through its leader when the run finally ends.
        employee = session.get(tm.TeamEmployee, source.employee_id)
        if issue is None or employee is None:
            return None
        # agent.ArchivedAt / !RuntimeID / 跨团队空间；所有者停用的数字员工不接受唤醒（契约 2.4）
        owner = session.get(cm.User, employee.owner_id)
        if employee.archived_at or employee.space_id != issue.space_id or owner is None or not owner.active:
            return None
        return Target(failed, source, issue, employee)

    @staticmethod
    def can_dispatch(session: Session, issue: tm.TeamIssue) -> bool:
        """canDispatchDelegatedFailureRecovery：只给开着的任务派（backlog 停放、已结束的不派）。"""
        category = status_category(session, issue.space_id, issue.status)
        return issue.status != "backlog" and category in (CATEGORY_UNSTARTED, CATEGORY_STARTED)

    @staticmethod
    def covered(session: Session, t: Target, exclude_run_id: str | None) -> bool:
        """HasTaskCoveringDelegatedFailureComment：领取时已收到这条评论，或还能执行的运行带着它。"""
        assert t.comment is not None
        cid = t.comment.id
        for run in session.scalars(select(tm.TeamRun).where(
                tm.TeamRun.issue_id == t.issue.id, tm.TeamRun.employee_id == t.employee.user_id)):
            if cid in (run.delivered_comment_ids_json or []):
                return True
            if run.id != exclude_run_id and run.status in LIVE and (
                    run.trigger_comment_id == cid or cid in (run.coalesced_comment_ids_json or [])):
                return True
        return False

    @staticmethod
    def recovery_runs(session: Session, failed_id: str) -> list[tm.TeamRun]:
        """CountDelegatedFailureRecoveryTasks 的那些行（含它们的自动重试），旧到新。"""
        return list(session.scalars(select(tm.TeamRun).where(
            tm.TeamRun.trigger_source == TRIGGER_SOURCE, tm.TeamRun.delegated_from_run_id == failed_id,
        ).order_by(tm.TeamRun.created_at, tm.TeamRun.id)))

    @staticmethod
    def _find_comment(session: Session, issue_id: str, ctype: str, failed_id: str) -> tm.TeamComment | None:
        return session.scalar(select(tm.TeamComment).where(
            tm.TeamComment.issue_id == issue_id, tm.TeamComment.author_type == ACTOR_SYSTEM,
            tm.TeamComment.type == ctype, tm.TeamComment.source_run_id == failed_id,
        ).order_by(tm.TeamComment.created_at, tm.TeamComment.id).limit(1))

    def _system_comment(self, session: Session, t: Target, content: str, ctype: str,
                        details: dict[str, Any]) -> tm.TeamComment:
        parent = t.source.trigger_comment_id
        row = session.get(tm.TeamComment, parent) if parent else None
        if row is None or row.issue_id != t.issue.id:
            parent = None
        return self.ctx.services["comments"].create_comment(
            session, self.ctx, issue_id=t.issue.id, actor_type=ACTOR_SYSTEM, actor_id="", content=content,
            type=ctype, parent_id=parent, run_id=t.failed.id, details=details,
        )

    # ------------------------------------------------------------------
    # 回传
    # ------------------------------------------------------------------

    def ensure_comment(self, session: Session, failed_id: str) -> Target | None:
        """ensureDelegatedFailureRecoveryComment：每条失败运行只建一条回传评论。"""
        failed = session.get(tm.TeamRun, failed_id, with_for_update=True)
        t = self.load_target(session, failed) if failed is not None else None
        if t is None:
            return None
        t.comment = self._find_comment(session, t.issue.id, COMMENT_TYPE, failed.id) or \
            self._system_comment(session, t, recovery_content(t.failed, t.source), COMMENT_TYPE,
                                 recovery_details(t.failed, t.source))
        return t

    def exhaust(self, session: Session, t: Target) -> bool:
        """exhaustDelegatedFailureRecovery：回执记在最新一次恢复运行上（之后算已送达，扫描不再派），
        发一条系统说明、推发起人收件箱。不 @ 协调者——那会再起第四次。返回这次是否新写了说明。"""
        assert t.comment is not None
        attempts = self.recovery_runs(session, t.failed.id)
        if len(attempts) < MAX_TASK_ATTEMPTS:
            return False
        newest = attempts[-1]
        delivered = list(newest.delivered_comment_ids_json or [])
        if t.comment.id not in delivered:
            newest.delivered_comment_ids_json = delivered + [t.comment.id]
        if self._find_comment(session, t.issue.id, "system", t.failed.id) is not None:
            return False
        content = exhaustion_content(t.failed, t.source)
        self._system_comment(session, t, content, "system", exhaustion_details(t.failed, t.source))
        recipient = t.failed.originator_user_id or t.source.originator_user_id
        inbox = self.ctx.services.get("inbox")
        if recipient and inbox is not None:
            inbox.notify(session, space_id=t.issue.space_id, recipient_id=recipient, type="task_failed",
                         issue_id=t.issue.id, title=t.issue.title, body=content, severity="action_required",
                         actor_type=ACTOR_SYSTEM, actor_id="",
                         details={"failed_run_id": t.failed.id, "source_run_id": t.source.id,
                                  "coordinator_employee_id": t.employee.user_id,
                                  "max_attempts": MAX_TASK_ATTEMPTS})
        return True

    def dispatch(self, session: Session, t: Target, exclude_run_id: str | None = None) -> str:
        """dispatchDelegatedFailureRecovery：不走普通评论路由，直接派给源运行的数字员工。"""
        assert t.comment is not None
        issue = session.get(tm.TeamIssue, t.issue.id)
        if issue is None or not self.can_dispatch(session, issue):
            return COVERED
        t.issue = issue
        if self.covered(session, t, exclude_run_id):
            return COVERED
        if len(self.recovery_runs(session, t.failed.id)) >= MAX_TASK_ATTEMPTS:
            return EXHAUSTED if self.exhaust(session, t) else COVERED
        runs = self.ctx.services.get("runs")
        if runs is None:
            return COVERED
        # MergeDelegatedFailureCommentIntoPendingTask：并进同线程排队中的运行，保留它原来的发起人
        cid = t.comment.id
        pending = session.scalar(select(tm.TeamRun).where(
            tm.TeamRun.issue_id == issue.id, tm.TeamRun.employee_id == t.employee.user_id,
            tm.TeamRun.comment_thread_id == t.comment.thread_root_id, tm.TeamRun.status == "queued",
        ).order_by(tm.TeamRun.created_at.desc()).limit(1))
        if pending is not None:
            pending.coalesced_comment_ids_json = list(dict.fromkeys(
                c for c in [*(pending.coalesced_comment_ids_json or []), pending.trigger_comment_id] if c and c != cid))
            pending.trigger_comment_id = cid
            pending.trigger_summary = (t.comment.content or "")[:SUMMARY_MAX]
            return REPLAYED
        runs.enqueue(
            session, employee_id=t.employee.user_id, kind="issue", trigger_source=TRIGGER_SOURCE, issue_id=issue.id,
            trigger_comment_id=cid, is_leader=bool(t.source.is_leader), squad_id=t.source.squad_id,
            originator_user_id=t.failed.originator_user_id or t.source.originator_user_id,
            delegated_from_run_id=t.failed.id,
        )
        return REPLAYED

    # ------------------------------------------------------------------
    # 完成回传
    # ------------------------------------------------------------------

    @staticmethod
    def routed_anyone(session: Session, run: tm.TeamRun) -> bool:
        """这一轮叫到过谁：起过带它来源的运行（@、分配、唤醒），或评论插话进了别人的运行。"""
        if session.scalar(select(tm.TeamRun.id).where(tm.TeamRun.delegated_from_run_id == run.id).limit(1)):
            return True
        return bool(session.scalar(
            select(tm.TeamRunSupplement.id).join(tm.TeamComment, tm.TeamComment.id == tm.TeamRunSupplement.comment_id)
            .where(tm.TeamComment.source_run_id == run.id).limit(1)))

    def completion_target(self, session: Session, done: tm.TeamRun) -> Target | None:
        if (done.status != "completed" or done.kind != "issue" or not done.delegated_from_run_id
                or done.autopilot_run_id or done.trigger_source in NO_COMPLETION_CALLBACK):
            return None
        from awb_cp.team.handoff import responsible
        issue = session.get(tm.TeamIssue, done.issue_id) if done.issue_id else None
        if issue is None or responsible(session, done, issue):
            return None  # 负责人自己的运行：状态推进由第 24 项和子任务唤醒接着
        from awb_cp.team.squads import squad_for_member_run

        squad = squad_for_member_run(session, issue, done)
        if squad and squad.collaboration_mode == "direct":
            return None  # The handoff recorded on the task controls whether to wait or return to the leader.
        source = session.get(tm.TeamRun, done.delegated_from_run_id)
        if source is None or source.autopilot_run_id or not source.issue_id or source.employee_id == done.employee_id:
            return None
        coord_issue = session.get(tm.TeamIssue, source.issue_id)
        employee = session.get(tm.TeamEmployee, source.employee_id)
        if coord_issue is None or employee is None:
            return None
        owner = session.get(cm.User, employee.owner_id)
        if employee.archived_at or employee.space_id != coord_issue.space_id or owner is None or not owner.active:
            return None
        if not self.can_dispatch(session, coord_issue) or self.routed_anyone(session, done):
            return None
        if session.scalar(select(tm.TeamRun.id).where(
                tm.TeamRun.issue_id == coord_issue.id, tm.TeamRun.employee_id == employee.user_id,
                tm.TeamRun.status.in_(LIVE)).limit(1)):
            return None  # 协调者在这个任务上还排着 / 跑着
        return Target(done, source, coord_issue, employee)

    def after_run_end(self, session: Session, run: tm.TeamRun) -> None:
        """由 runs 在运行收尾之后调用（和第 24 项同一时机：兜底评论、跟进运行都已落下）。"""
        try:
            with session.begin_nested():
                t = self.completion_target(session, run)
                if t is None:
                    return
                triggers = self.ctx.services.get("triggers")
                if triggers is not None and triggers.hop_limited(session, run.id):
                    return
                worker = session.get(tm.TeamEmployee, run.employee_id)
                where = ""
                if run.issue_id != t.issue.id:
                    from awb_cp.team.issues import identifier
                    done_issue = session.get(tm.TeamIssue, run.issue_id)
                    where = f" on issue {identifier(session, done_issue)} ({done_issue.title})"
                self.ctx.services["runs"].enqueue(
                    session, employee_id=t.employee.user_id, kind="issue", trigger_source=COMPLETION_SOURCE,
                    issue_id=t.issue.id, handoff_note=completion_note(run, worker.name if worker else "A teammate", where),
                    is_leader=bool(t.source.is_leader), squad_id=t.source.squad_id,
                    originator_user_id=run.originator_user_id or t.source.originator_user_id,
                    delegated_from_run_id=run.id, context={"trigger_summary": "Delegated work finished"},
                )
        except Exception:  # noqa: BLE001 - 回传出错不能拖垮完成上报本身
            log.exception("delegated completion callback for run %s failed", run.id)

    def recover(self, session: Session, failed_id: str) -> str:
        t = self.ensure_comment(session, failed_id)
        return self.dispatch(session, t) if t is not None else COVERED

    def dispatch_comment(self, session: Session, comment: tm.TeamComment, exclude_run_id: str | None = None) -> str:
        """dispatchDelegatedFailureRecoveryComment：从一条回传评论重新派（扫描补漏用）。"""
        if not is_recovery_comment(comment):
            return COVERED
        failed = session.get(tm.TeamRun, comment.source_run_id)
        t = self.load_target(session, failed) if failed is not None else None
        if t is None:
            return COVERED
        if t.issue.id != comment.issue_id or t.issue.space_id != comment.space_id:
            raise RuntimeError("delegated failure recovery comment scope mismatch")
        t.comment = comment
        return self.dispatch(session, t, exclude_run_id)

    # ------------------------------------------------------------------
    # 入口
    # ------------------------------------------------------------------

    def on_run_status_changed(self, session: Session, run: tm.TeamRun, prev_status: str | None, **_: Any) -> None:
        if run.issue_id and run.status != prev_status and run.status in ("completed", "failed", "cancelled"):
            wake_job(session, "team-delegated-failure", key=run.issue_id)
        if run.status != "failed" or prev_status == "failed" or not run.delegated_from_run_id:
            return
        if self.retry_pending(session, run):
            return
        # 回传出错不能拖垮失败上报本身（Multica 也是失败落库后另起事务）：只回滚这一段，留给扫描补
        try:
            with session.begin_nested():
                self.recover(session, run.id)
        except Exception:  # noqa: BLE001
            log.exception("delegated failure recovery for run %s failed", run.id)

    def recover_pending(self) -> float | None:
        issues = self.ctx.jobs.take_keys("team-delegated-failure")
        if self._resume_pending or issues:
            self.sweep(None if self._resume_pending else issues)
        self._resume_pending = False
        return None

    def sweep(self, issue_ids: set[str] | None = None) -> dict[str, int]:
        """RecoverPendingDelegatedFailures：从还没被送达的回传评论出发补派。"""
        result = {"scanned": 0, "replayed": 0, "exhausted": 0}
        with self.ctx.session() as session:
            # ponytail: 没有 Multica 的 recovery_settled_at 标记，每轮把未删的回传评论都过一遍（一条失败一行，
            # 量随历史慢慢涨）；真成瓶颈时给 team_comments 加 settled 列并在送达 / 用尽时打上
            C = tm.TeamComment
            query = select(C.id).where(C.author_type == ACTOR_SYSTEM, C.type == COMMENT_TYPE,
                                      C.source_run_id.is_not(None), C.deleted_at.is_(None))
            if issue_ids is not None:
                query = query.where(C.issue_id.in_(issue_ids))
            ids = list(session.scalars(query.order_by(C.created_at, C.id)))
        for comment_id in ids:
            if result["replayed"] + result["exhausted"] >= SWEEP_BATCH:
                break
            try:
                with self.ctx.session() as session:
                    comment = session.get(tm.TeamComment, comment_id)
                    if comment is None:
                        continue
                    result["scanned"] += 1
                    outcome = self.dispatch_comment(session, comment)
            except Exception:  # noqa: BLE001 - 一条出错不挡后面的
                log.exception("delegated failure recovery sweep: comment %s", comment_id)
                continue
            if outcome in (REPLAYED, EXHAUSTED):
                result[outcome] += 1
        return result


def register(router: APIRouter, ctx: TeamContext) -> None:
    service = DelegationService(ctx)
    ctx.services["delegation"] = service
    ctx.bus.on("run.status_changed", service.on_run_status_changed)
    def issue_updated(session: Session, issue: tm.TeamIssue, changes: set[str], **_: Any) -> None:
        if changes & {"status", "assignee_type", "assignee_id"}:
            wake_job(session, "team-delegated-failure", key=issue.id)

    ctx.bus.on("issue.updated", issue_updated)
    ctx.jobs.add_deadline("team-delegated-failure", service.recover_pending)
    ctx.jobs.add("team-delegated-failure-recovery", SWEEP_SEC, service.sweep)
