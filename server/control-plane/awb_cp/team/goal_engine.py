"""目标闭环（ADR-0032、ADR-0036、ADR-0047）：负责人有事才醒，达成由独立评估判，人只在被等、碰到停止条件、硬边界时出现。

一轮（``team_goal_iterations``）：

1. 开轮：running 的目标没有进行中的一轮、到了 ``next_iteration_at``（或来过事件）→ 给负责人入队一次 ``kind="goal"`` 运行。
   负责人在自己的空工作区里拆任务、验收任务，不直接改项目代码。
2. ``running``：等这次运行结束；重试沿 ``retry_of_run_id`` 往下跟。环境类失败（节点掉线、额度……）这一轮作废、隔一会儿重开，
   不算无进展。
3. ``work``：等目标下其它排队 / 在跑的运行（负责人派出的任务）清空。
4. ``evaluating``：负责人本轮 ``goal_submit`` 交了完成审计 → 用负责人那名员工的全新会话开一次评估运行（``goal_role=evaluate``），
   它读代码、跑命令，用 ``goal_evaluation_report`` 交结论。
5. 结算：``met`` → 直接 achieved；``stop`` → 暂停；``not_met`` → 逐条理由记进账本、立即开下一轮，连续
   :data:`~awb_cp.team.goals.EVALUATION_CAP` 次不过就暂停。进展 = 本轮有里程碑完成或评估满足的条数超过历史最好。
   负责人用 ``goal_ledger_update.next`` 交代下一步（``next_json``），没交代算接着干：有进展或来过事件立即开下一轮；
   没进展就是卡住了，不定时重开，停下等目标下任何动静（``wait_json.stuck``）。换路阶梯：连续 3 轮
   无进展升一级（1 不接旧会话、只凭账本清空重来，2 收窄找人），有进展回 0。在等（等哪几个任务、等到哪天）记到目标上（``wait_json``），不定时开轮、
   不计无进展，等的任务变了或有人在上面回话、有交付 / 失败 / 评估结果、人在目标上留言或到了 ``until`` 才叫醒。
   等人走任务阻塞：任务标 blocked、写明找谁做什么，那个人收「解阻请求」。

合并请求的审查（``goal_role=review_merge``）也走评估运行，结论交给 merge_requests.review_done。

事件（任务状态、留言、合并……）只经 :meth:`GoalEngine.mark_event` 记下原因、把下一轮拉到现在（在等时只有叫得醒它的
才算），一轮里来再多事件也只开一轮。另外：截止日暂停、每日摘要；额度在每次运行结束时查（``goals.enforce_after_run``）。
"""

from __future__ import annotations

import logging
from datetime import date, datetime, time, timedelta, timezone
from typing import Any

from fastapi import APIRouter
from sqlalchemy import Select, func, select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    ACTOR_MEMBER,
    member_role,
    ACTOR_EMPLOYEE,
    ACTOR_SQUAD,
    ACTOR_SYSTEM,
    TeamContext,
    can_invoke_employee,
    display_name,
    deadline_delay,
    iso,
    iso_after,
    parse_iso,
    now_dt,
    wake_job,
)

log = logging.getLogger("awb.cp.team.goal_engine")

#: 运行没跑成（节点掉线、额度……）、开轮入队失败时，隔这么久重开
RETRY_SECONDS = 300
#: 连续这么多轮都没跑成就暂停找人
ABANDON_CAP = 3
#: 连续这么多轮没进展就升一级
STALL_ROUNDS = 3
#: ponytail: 每个目标每小时最多自动开这么多轮（事件风暴兜底）；人发起的不受限
AUTO_STARTS_PER_HOUR = 6
#: 「在等」最多等多久再看一次（until 不能比这更远）
WAIT_MAX_SECONDS = 30 * 86400
DIGEST_SECONDS = 86400
FALLBACK_MAX = 8000
LADDER_TEXT = {1: "start over in a fresh session", 2: "narrow down and hand to a human"}


def ladder_text(threshold: int, level: int, why: str) -> str:
    """换路阶梯的时间线句子（英文原文，员工读它）。"""
    return f"No progress for {threshold} iterations: escalation level {level} " \
           f"({LADDER_TEXT.get(level, '')})" + (f"; {why}" if why else "") + "."


def ladder_details(threshold: int, level: int, why: str) -> dict[str, Any]:
    return {"text": "ladder", "threshold": threshold, "level": level, "why": why or ""}


REASON_TEXT = {
    "created": "The goal was just created and handed to you.",
    "comment": "A human left a message on the goal.",
    "reopened": "A human reopened the goal after it was achieved: it is not achieved yet.",
    "resumed": "A human resumed the goal after it was paused (or answered your question).",
    "goal_changed": "A human changed the goal (one of its sections, the due date or the budget).",
    "issue_in_review": "An issue under this goal was delivered and waits for your acceptance.",
    "issue_done": "An issue under this goal was completed.",
    "issue_blocked": "An issue under this goal is blocked.",
    "issue_failed": "A run on an issue under this goal failed for good.",
    "merged": "The platform merged a merge request you opened.",
    "merge_failed": "The platform could not merge a merge request.",
    "merge_review_failed": "The review of a merge request found problems; it was not merged (see the timeline).",
    "evaluation_failed": "The independent evaluation found the goal not achieved yet. Its findings are in the "
                         "ledger and below: fix what it found, then submit again.",
    "issue_unblocked": "An issue under this goal is no longer blocked.",
    "issue_changed": "An issue you were waiting on changed.",
    "issue_comment": "Someone replied on an issue you were waiting on.",
    "wait_until": "The time you set to look again has come.",
}


# ---------------------------------------------------------------------------
# 负责人
# ---------------------------------------------------------------------------


def owner_target(session: Session, goal: tm.TeamGoal) -> tuple[str, bool, str | None] | None:
    """负责人落到哪名数字员工：(employee_id, 是不是小队 leader, squad_id)。"""
    if goal.owner_type == ACTOR_EMPLOYEE:
        return goal.owner_id, False, None
    if goal.owner_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, goal.owner_id)
        if squad is not None and not squad.archived_at:
            return squad.leader_id, True, squad.id
    return None


def owner_name(session: Session, goal: tm.TeamGoal) -> str:
    if goal.owner_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, goal.owner_id)
        return squad.name if squad else ""
    return display_name(session, goal.owner_id)


def owner_owners(session: Session, goal: tm.TeamGoal) -> list[str]:
    """负责人（数字员工 / 小队 leader）的所有者：暂停时一并通知。"""
    target = owner_target(session, goal)
    emp = session.get(tm.TeamEmployee, target[0]) if target else None
    return [emp.owner_id] if emp is not None and emp.owner_id else []


# ---------------------------------------------------------------------------
# 读：现在在等什么
# ---------------------------------------------------------------------------


def latest_iteration(session: Session, goal_id: str) -> tm.TeamGoalIteration | None:
    I = tm.TeamGoalIteration
    return session.scalar(select(I).where(I.goal_id == goal_id).order_by(I.seq.desc()).limit(1))


def open_iteration(session: Session, goal_id: str) -> tm.TeamGoalIteration | None:
    it = latest_iteration(session, goal_id)
    return it if it is not None and it.phase not in ("done", "abandoned") else None


def _follow(session: Session, run_id: str | None) -> tm.TeamRun | None:
    """这一轮的运行；失败自动重试了就跟到最新那次。"""
    run = session.get(tm.TeamRun, run_id) if run_id else None
    while run is not None:
        nxt = session.scalar(select(tm.TeamRun).where(tm.TeamRun.retry_of_run_id == run.id)
                             .order_by(tm.TeamRun.created_at.desc()).limit(1))
        if nxt is None:
            return run
        run = nxt
    return None


def iteration_runs(session: Session, it: tm.TeamGoalIteration) -> set[str]:
    """这一轮负责人的运行，连同自动重试出来的那几次。"""
    out: set[str] = set()
    run = session.get(tm.TeamRun, it.run_id) if it.run_id else None
    while run is not None and run.id not in out:
        out.add(run.id)
        run = session.scalar(select(tm.TeamRun).where(tm.TeamRun.retry_of_run_id == run.id)
                             .order_by(tm.TeamRun.created_at.desc()).limit(1))
    return out


def _outstanding(session: Session, goal: tm.TeamGoal, exclude: str | None,
                 principals: access.Principals = None) -> int:
    from awb_cp.team.runs import ACTIVE, PENDING

    R = tm.TeamRun
    scope = (R.goal_id == goal.id, R.status.in_((*PENDING, *ACTIVE)), R.id != (exclude or ""))
    hidden = access.hidden_projects(session, goal.space_id, principals) if principals is not None else set()
    if hidden:
        return sum(hidden.isdisjoint(access.run_projects(session, run)) for run in session.scalars(select(R).where(*scope)))
    return int(session.scalar(select(func.count()).select_from(R).where(*scope)) or 0)


def wait_state(session: Session, goal: tm.TeamGoal, principals: access.Principals = None) -> dict[str, Any] | None:
    """目标现在在干什么 / 等什么（详情页那一行）。"""
    if goal.status in ("achieved", "cancelled"):
        return None
    if goal.paused_at:
        return {"kind": "paused", "reason": goal.pause_reason}
    it = open_iteration(session, goal.id)
    if it is None:
        wait = goal.wait_json or {}
        if wait.get("stuck") and not wait.get("woke"):
            return {"kind": "stalled", "since": wait.get("since")}
        if wait and not wait.get("woke") and not _wait_over(wait):
            watched = list(wait.get("issues") or [])
            issues = [issue_id for issue_id in watched if principals is None or
                      ((issue := session.get(tm.TeamIssue, issue_id)) is not None
                       and access.allows(session, goal.space_id, issue.project_id, principals))]
            return {"kind": "waiting", "issues": issues, "until": wait.get("until"),
                    "reason": (wait.get("reason") or "") if issues == watched else "", "since": wait.get("since")}
        due = parse_iso(goal.next_iteration_at)
        if due is None or due <= now_dt():
            return {"kind": "starting"}
        if goal.pending_reasons_json or wait:
            # 有事要开却还没开：撞上了每小时自动开轮的上限
            return {"kind": "throttled", "until": goal.next_iteration_at, "limit": AUTO_STARTS_PER_HOUR}
        return {"kind": "retry", "until": goal.next_iteration_at}
    base = {"iteration": int(it.seq), "role": it.role}
    if it.phase == "running":
        run = _follow(session, it.run_id)
        if run is not None and principals is not None and not access.allows_run(session, run, principals):
            run = None
        if run is not None and run.status == "deferred" and run.failure_reason is None and run.fire_at:
            return {**base, "kind": "quota", "until": run.fire_at}
        return {**base, "kind": "iterating", "run_id": run.id if run else None, "run_status": run.status if run else None}
    if it.phase == "work":
        return {**base, "kind": "work", "runs": _outstanding(session, goal, it.run_id, principals)}
    evaluation = session.get(tm.TeamRun, it.evaluation_run_id) if it.evaluation_run_id else None
    run_id = it.evaluation_run_id if evaluation is None or access.allows_run(session, evaluation, principals) else None
    return {**base, "kind": "evaluating", "run_id": run_id}


def _wait_over(wait: dict[str, Any]) -> bool:
    until = parse_iso(wait.get("until"))
    return until is not None and until <= now_dt()


#: 在等时也总能叫醒负责人的事件：有交付等它验收、任务最终失败、评估 / 合并有了结果
ALWAYS_WAKE = frozenset({"issue_in_review", "issue_done", "issue_failed", "evaluation_failed", "merge_failed",
                         "merge_review_failed"})


def _wakes(wait: dict[str, Any], reason: str, issue_id: str | None) -> bool:
    """在等时，这个事件叫不叫得醒负责人：人发起的、:data:`ALWAYS_WAKE`、等的任务变了或有人在上面回话。
    卡住（``stuck``：上一轮没进展又没交代在等）的来什么动静都醒。"""
    from awb_cp.team.goals import HUMAN_REASONS

    return bool(wait.get("stuck")) or reason in HUMAN_REASONS or reason in ALWAYS_WAKE or (
        bool(issue_id) and issue_id in (wait.get("issues") or []))


# ---------------------------------------------------------------------------
# 引擎
# ---------------------------------------------------------------------------


def _moved(session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration) -> bool:
    """这一轮动过东西没有（换路阶梯和卡住用的「进展」）：目标下建了任务、目标下有任务运行跑完、或有里程碑完成。
    只写账本、复述计划不算；评估多满足几条在 _settle 里另算。"""
    I, R, L = tm.TeamIssue, tm.TeamRun, tm.TeamGoalLedgerEntry
    checks = (
        select(I.id).where(I.goal_id == goal.id, I.created_at >= it.started_at),
        select(R.id).where(R.goal_id == goal.id, R.issue_id.is_not(None), R.status == "completed",
                           R.created_at >= it.started_at),
        select(L.id).where(L.goal_id == goal.id, L.kind == "milestone", L.status == "done", L.updated_at >= it.started_at),
    )
    return any(session.scalar(q.limit(1)) is not None for q in checks)


class GoalEngine:
    def __init__(self, ctx: TeamContext) -> None:
        self.ctx = ctx
        self._resume_pending = True
        self._deadlines: dict[str, datetime] = {}

    # ---------------- 事件 ----------------

    def mark_event(self, session: Session, goal: tm.TeamGoal, reason: str, *, issue_id: str | None = None) -> None:
        """记一个事件原因。在等时只有叫得醒负责人的（:func:`_wakes`）才把它叫醒，其余只记下，醒来时一并带上。"""
        from awb_cp.team import goals as g

        if goal.status not in g.OPEN:
            return
        prev = g._snapshot(goal)  # noqa: SLF001
        values: dict[str, Any] = {
            "pending_reasons_json": list(dict.fromkeys([*(goal.pending_reasons_json or []), reason])),
            "next_iteration_at": None}
        wait = goal.wait_json
        if wait and not wait.get("woke") and _wakes(wait, reason, issue_id):
            values["wait_json"] = {**wait, "woke": True}
        if reason in g.HUMAN_REASONS:
            values.update({"ladder_level": 0, "no_progress": 0})
        g._save(session, self.ctx, goal, prev, g._assign(goal, values),  # noqa: SLF001
                actor_type=ACTOR_SYSTEM, actor_id="")

    # ---------------- 后台 ----------------

    def tick(self) -> float | None:
        from awb_cp.team import goals as g

        now = now_dt()
        ids = self.ctx.jobs.take_keys("team-goal-engine")
        ids.update(goal_id for goal_id, due in self._deadlines.items() if due <= now)
        if self._resume_pending:
            with self.ctx.session() as session:
                ids.update(session.scalars(select(tm.TeamGoal.id).where(tm.TeamGoal.status.in_(g.OPEN))))
            self._resume_pending = False
        for goal_id in ids:
            due = None
            try:
                with self.ctx.session() as session:
                    goal = session.get(tm.TeamGoal, goal_id, with_for_update=True, populate_existing=True)
                    if goal is not None and goal.status in g.OPEN:
                        self.step(session, goal)
                        due = self._next_step(session, goal)
            except Exception:  # noqa: BLE001 - 一个目标出错不能拖垮别的
                log.exception("goal %s step failed", goal_id)
                due = parse_iso(iso_after(RETRY_SECONDS))
            if due is None:
                self._deadlines.pop(goal_id, None)
            else:
                self._deadlines[goal_id] = due
        return deadline_delay(min(self._deadlines.values(), default=None))

    def _next_step(self, session: Session, goal: tm.TeamGoal) -> datetime | None:
        from awb_cp.team.goals import OPEN

        if goal.status not in OPEN or goal.paused_at:
            return None
        it = open_iteration(session, goal.id)
        if it is not None:
            # 等运行终态由状态事件唤醒。提交后评估暂时入队失败则安排一次重试。
            if it.phase == "work" and it.submission and not _outstanding(session, goal, it.run_id):
                return parse_iso(iso_after(RETRY_SECONDS))
            return None
        wait = goal.wait_json or {}
        if wait and not wait.get("woke") and not _wait_over(wait):
            return parse_iso(wait.get("until"))
        return parse_iso(goal.next_iteration_at) or now_dt()

    def run_housekeeping(self) -> float | None:
        from awb_cp.team.goals import OPEN

        G = tm.TeamGoal
        deadlines = []
        with self.ctx.session() as session:
            self.housekeeping(session, reviews=False)
            oldest_digest = parse_iso(session.scalar(select(func.min(func.coalesce(
                G.last_digest_at, G.created_at))).where(G.status.in_(OPEN))))
            if oldest_digest is not None:
                deadlines.append(oldest_digest + timedelta(seconds=DIGEST_SECONDS))
            for value in session.scalars(select(G.due_date).where(G.status.in_(OPEN),
                                             G.paused_at.is_(None), G.due_date.is_not(None))):
                try:
                    boundary = date.fromisoformat(value) + timedelta(days=1)
                except (ValueError, OverflowError):
                    continue
                deadlines.append(datetime.combine(boundary, time.min, tzinfo=timezone.utc))
        return deadline_delay(min(deadlines, default=None))

    def run_merge_reviews(self) -> float | None:
        from awb_cp.team.merge_requests import sweep_reviews

        with self.ctx.session() as session:
            blocked = sweep_reviews(session, self.ctx)
        return float(RETRY_SECONDS) if blocked else None

    def step(self, session: Session, goal: tm.TeamGoal) -> None:
        """推一个目标往前走一步（可重入：每次 tick 都调，没事可做就什么都不动）。"""
        it = open_iteration(session, goal.id)
        if it is not None:
            self._advance(session, goal, it)
            return
        if goal.paused_at:
            return
        reasons = list(goal.pending_reasons_json or [])
        wait = goal.wait_json
        if wait:
            if not wait.get("woke") and not _wait_over(wait):
                return
            if not wait.get("woke"):
                reasons = list(dict.fromkeys([*reasons, "wait_until"]))
        due = parse_iso(goal.next_iteration_at)
        if not wait and not reasons and due is not None and due > now_dt():
            return
        from awb_cp.team.goals import HUMAN_REASONS

        if not any(r in HUMAN_REASONS for r in reasons):
            I = tm.TeamGoalIteration
            recent = list(session.scalars(select(I.started_at).where(
                I.goal_id == goal.id, I.started_at >= iso_after(-3600)).order_by(I.started_at.desc())
                .limit(AUTO_STARTS_PER_HOUR)))
            if len(recent) >= AUTO_STARTS_PER_HOUR:
                # 最早那轮滑出一小时窗口的时刻
                free = parse_iso(recent[-1])
                goal.next_iteration_at = iso_after(max(0.0, 3600 - (now_dt() - free).total_seconds())) \
                    if free is not None else iso_after(RETRY_SECONDS)
                return
        level = int(goal.ladder_level or 0)
        role = "work"
        if level >= 2:
            role = "escalate"
        elif level == 1 and not self._restarted(session, goal):
            role = "restart"
        goal.wait_json = None
        self._start(session, goal, role, reasons or ["retry" if due is not None else "started"])

    def _restarted(self, session: Session, goal: tm.TeamGoal) -> bool:
        """第 1 级已经清空重来过：上一轮（作废的不算）就在这一级。"""
        I = tm.TeamGoalIteration
        last = session.scalar(select(I).where(I.goal_id == goal.id, I.phase != "abandoned")
                              .order_by(I.seq.desc()).limit(1))
        return last is not None and int(last.ladder_level or 0) >= 1

    def _runner(self, session: Session, goal: tm.TeamGoal) -> tuple[str, bool, str | None] | None:
        """负责人落到的、现在能叫起来的数字员工。叫不起来（员工 / 小队归档或删了、所有者停用、提出人没了调用权限）
        都不是等一等会好的事：暂停目标并告诉提出人换负责人，不在后台空转。"""
        from awb_cp.team import goals as g

        target = owner_target(session, goal)
        employee = session.get(tm.TeamEmployee, target[0]) if target else None
        if employee is None or not can_invoke_employee(session, employee, actor_type=ACTOR_SYSTEM, actor_id="",
                                                       originator_user_id=goal.proposer_id):
            log.info("goal %s: owner %s cannot be run", goal.id, target[0] if target else None)
            g.pause_goal(session, self.ctx, goal, "owner_unavailable",
                         {"owner_type": goal.owner_type, "owner_id": goal.owner_id})
            return None
        return target

    def enqueue_evaluation(self, session: Session, goal: tm.TeamGoal, role: str, context: dict[str, Any]
                           ) -> str | None:
        """开一次评估运行（目标评估 / 合并审查）：负责人那名员工、全新会话，不接干活那边的上下文。"""
        target = self._runner(session, goal)
        if target is None:
            return None
        employee_id, is_leader, squad_id = target
        result = self.ctx.services["runs"].enqueue(
            session, employee_id=employee_id, kind="goal", trigger_source="goal", goal_id=goal.id,
            handoff_note="Evaluate the goal." if role == "evaluate" else "Review a merge request of the goal.",
            context={"goal_role": role, "trigger_summary": f"evaluate: {goal.title}"[:200], **context},
            is_leader=is_leader, squad_id=squad_id, originator_user_id=goal.proposer_id, force_fresh_session=True)
        return result.get("run_id")

    def _start(self, session: Session, goal: tm.TeamGoal, role: str, reasons: list[str]) -> None:
        from awb_cp.team.core import new_id

        target = self._runner(session, goal)
        if target is None:
            return
        employee_id, is_leader, squad_id = target
        seq = int(session.scalar(select(func.max(tm.TeamGoalIteration.seq))
                                 .where(tm.TeamGoalIteration.goal_id == goal.id)) or 0) + 1
        it = tm.TeamGoalIteration(
            id=new_id("tgit"), goal_id=goal.id, space_id=goal.space_id, seq=seq, role=role, reasons_json=reasons,
            phase="running", ladder_level=int(goal.ladder_level or 0), ledger_missing=False, submission="",
            tokens=0, started_at=iso())
        session.add(it)
        session.flush()
        note = "\n".join(REASON_TEXT.get(r, r) for r in reasons)
        result = self.ctx.services["runs"].enqueue(
            session, employee_id=employee_id, kind="goal", trigger_source="goal", goal_id=goal.id, handoff_note=note,
            context={"goal_reasons": reasons, "goal_role": role, "goal_iteration_id": it.id,
                     "trigger_summary": f"goal: {goal.title}"[:200]},
            is_leader=is_leader, squad_id=squad_id, originator_user_id=goal.proposer_id,
            force_fresh_session=role == "restart")
        it.run_id = result.get("run_id")
        if not it.run_id:
            it.phase, it.finished_at = "abandoned", iso()
            goal.next_iteration_at = iso_after(RETRY_SECONDS)
        goal.pending_reasons_json = []
        self._publish(session, goal, it)

    def _publish(self, session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration) -> None:
        from awb_cp.team.core import publish
        from awb_cp.team.goals import iteration_projects, iteration_view

        wait = wait_state(session, goal)
        projects = iteration_projects(session, it)
        if wait and wait["kind"] == "waiting":
            projects.update(issue.project_id for issue_id in wait["issues"]
                            if (issue := session.get(tm.TeamIssue, issue_id)) and issue.project_id)
        publish(session, "goal_iteration:updated", {"goal_id": goal.id, "iteration": iteration_view(it),
                                                    "wait": wait}, space_id=goal.space_id, project_ids=projects)

    # ---------------- 一轮往下走 ----------------

    def _advance(self, session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration) -> None:
        from awb_cp.team import goals as g
        from awb_cp.team.runs import ENV_FAILURES, TERMINAL

        def unusable(run: tm.TeamRun) -> bool:
            return run.status == "cancelled" or (run.status == "failed" and (run.failure_reason or "") in ENV_FAILURES)

        if it.phase == "running":
            run = _follow(session, it.run_id)
            if run is None:
                self._abandon(session, goal, it)
                return
            if run.status not in TERMINAL:
                return
            if unusable(run):
                self._abandon(session, goal, it)
                return
            if it.role == "escalate":
                self._finish(session, goal, it, run, counted=False)
                if not goal.paused_at:
                    output = (run.result_output or "").strip()[:4000]
                    g.pause_goal(session, self.ctx, goal, "escalated",
                                 {"summary": output or "The escalation ladder is exhausted.", "run_id": run.id})
                return
            it.phase = "work"
        if it.phase == "work":
            if _outstanding(session, goal, it.run_id) or goal.paused_at:
                return
            if it.submission:
                # 负责人叫不起来时先不结算：下一次 tick 再开评估，交上来的审计不作废
                it.evaluation_run_id = self.enqueue_evaluation(session, goal, "evaluate",
                                                               {"goal_iteration_id": it.id})
                if it.evaluation_run_id:
                    it.phase = "evaluating"
                    self._publish(session, goal, it)
                return
            self._settle(session, goal, it)
            return
        if it.phase == "evaluating":
            run = _follow(session, it.evaluation_run_id)
            if run is None or (run.status in TERMINAL and unusable(run)):
                self._abandon(session, goal, it)
                return
            if run.status in TERMINAL:
                self._settle(session, goal, it)

    def _abandon(self, session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration) -> None:
        """运行没跑成（环境问题、被取消）：这一轮作废，不算无进展，隔 :data:`RETRY_SECONDS` 重开；
        连续 :data:`ABANDON_CAP` 轮都没跑成就暂停找人（节点一直起不来，再等也没用）。"""
        from awb_cp.team import goals as g

        it.phase, it.finished_at = "abandoned", iso()
        goal.next_iteration_at = iso_after(RETRY_SECONDS)
        self._publish(session, goal, it)
        I, U = tm.TeamGoalIteration, tm.TeamGoalUpdate
        # 人点「继续」后重新计数
        resumed = session.scalar(select(func.max(U.created_at)).where(U.goal_id == goal.id, U.event == "resumed")) or ""
        phases = list(session.scalars(select(I.phase).where(I.goal_id == goal.id, I.started_at > resumed)
                                      .order_by(I.seq.desc()).limit(ABANDON_CAP)))
        if len(phases) == ABANDON_CAP and all(p == "abandoned" for p in phases):
            run = _follow(session, it.run_id)
            g.pause_goal(session, self.ctx, goal, "runs_failed", {
                "count": ABANDON_CAP, "failure_reason": run.failure_reason if run is not None else None,
                "error": ((run.error or "") if run is not None else "")[-2000:]})

    def _finish(self, session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration, run: tm.TeamRun | None, *,
                counted: bool) -> None:
        """收尾一轮：没写账本就用最终输出补一条尝试记录、记 token、排下一轮。"""
        from awb_cp.team.goals import add_ledger
        from awb_cp.team.usage import TOKEN_FIELDS, totals

        if run is not None:
            wrote = session.scalar(select(func.count()).select_from(tm.TeamGoalLedgerEntry).where(
                tm.TeamGoalLedgerEntry.goal_id == goal.id, tm.TeamGoalLedgerEntry.author_id == run.employee_id,
                tm.TeamGoalLedgerEntry.created_at >= it.started_at)) or session.scalar(
                select(func.count()).select_from(tm.TeamGoalLedgerEntry).where(
                    tm.TeamGoalLedgerEntry.goal_id == goal.id, tm.TeamGoalLedgerEntry.iteration_id == it.id))
            if not wrote and it.role in ("work", "restart"):
                output = (run.result_output or "").strip()
                if run.status == "failed":
                    output = f"The run failed ({run.failure_reason or 'unknown'}): {(run.error or '').strip()}\n{output}"
                add_ledger(session, goal, "attempt", author_type=ACTOR_EMPLOYEE, author_id=run.employee_id,
                           iteration_id=it.id, title=(output.splitlines() or ["(no report)"])[0][:200],
                           detail=output[:FALLBACK_MAX], status="partial")
                it.ledger_missing = True
            runs = list(session.scalars(select(tm.TeamRun).where(tm.TeamRun.goal_id == goal.id,
                                                                tm.TeamRun.created_at >= it.started_at)))
            it.tokens = sum(int(totals(runs).get(f) or 0) for f in TOKEN_FIELDS)
        it.phase, it.finished_at = "done", iso()
        if not counted:
            goal.next_iteration_at = iso() if goal.pending_reasons_json else None
        self._publish(session, goal, it)

    def _settle(self, session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration) -> None:
        from awb_cp.team import goals as g

        verdict = dict(it.verdict_json) if it.verdict_json else None
        if it.submission and verdict is None:
            verdict = {"verdict": "not_met", "items": [], "summary": "The evaluation ended without reporting a verdict."}
            it.verdict_json, it.passed, it.total = verdict, 0, 0
        progress = _moved(session, goal, it)
        if it.passed is not None and it.passed > int(goal.best_passed or 0):
            progress, goal.best_passed = True, int(it.passed)
        it.progress = progress
        self._finish(session, goal, it, _follow(session, it.run_id), counted=True)
        if it.ledger_missing:
            progress = it.progress = False
        if verdict is not None:
            if self._apply_verdict(session, goal, it, verdict):
                return
        elif it.role in ("work", "restart") and (it.next_json or {}).get("action") == "wait":
            # 在等：不计无进展、不升阶梯，等的东西变了才醒
            if progress:
                goal.ladder_level, goal.no_progress = 0, 0
            self._begin_wait(session, goal, it)
            g._save(session, self.ctx, goal, {}, {"iteration"}, actor_type=ACTOR_SYSTEM, actor_id="")  # noqa: SLF001
            return
        # 换路阶梯
        climbed = False
        if progress:
            goal.ladder_level, goal.no_progress = 0, 0
        else:
            goal.no_progress = int(goal.no_progress or 0) + 1
            if goal.no_progress >= STALL_ROUNDS and int(goal.ladder_level or 0) < 2:
                goal.ladder_level, goal.no_progress, climbed = int(goal.ladder_level or 0) + 1, 0, True
                self._ladder_note(session, goal, goal.ladder_level, "")
        # 下一轮：有进展、来过事件、刚升一级（要换思路）立即开；没进展又没交代在等 = 卡住了，停下等任何动静
        if progress or climbed or goal.pending_reasons_json:
            goal.next_iteration_at = iso()
        else:
            goal.wait_json = {"issues": [], "until": None, "reason": "", "since": iso(), "woke": False, "stuck": True}
            goal.next_iteration_at = None
        g._save(session, self.ctx, goal, {}, {"iteration"}, actor_type=ACTOR_SYSTEM, actor_id="")  # noqa: SLF001

    def _begin_wait(self, session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration) -> None:
        from awb_cp.team.goals import HUMAN_REASONS

        nxt = it.next_json or {}
        # 这一轮里（含负责人跑完后等它派出的运行时）来过叫得醒它的事件：比如派出的任务刚交付等验收，马上醒
        woke = any(r in HUMAN_REASONS or r in ALWAYS_WAKE for r in goal.pending_reasons_json or [])
        goal.wait_json = {"issues": list(nxt.get("issues") or []), "until": nxt.get("until"), "reason": nxt.get("reason") or "",
                          "since": iso(), "woke": woke}
        goal.next_iteration_at = None

    def _apply_verdict(self, session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration,
                       verdict: dict[str, Any]) -> bool:
        """按评估结论走：达成 / 停下 / 没过（记账本、叫下一轮，连续几次不过就暂停）。返回 True = 这一轮不再排下一轮。"""
        from awb_cp.team import goals as g

        summary = str(verdict.get("summary") or "")
        run_id = it.evaluation_run_id
        if verdict.get("verdict") == "met":
            g.transition(session, self.ctx, goal, "achieved", allowed=("running",), event="achieved",
                         content=summary, actor_type=ACTOR_SYSTEM, actor_id="", run_id=run_id, achieved_at=iso(),
                         next_iteration_at=None, ladder_level=0, no_progress=0, evaluation_streak=0)
            self._notify(session, goal, [goal.proposer_id], type="goal_achieved", severity="info",
                         title=f"Goal \"{goal.title}\" was achieved",
                         body=f"The independent evaluation found every done condition met. {summary}".strip())
            return True
        if verdict.get("verdict") == "stop":
            g.pause_goal(session, self.ctx, goal, "stop_condition",
                         {"condition": "found by the evaluation", "detail": summary, "run_id": run_id})
            return True
        missing = [i for i in verdict.get("items") or [] if not i.get("met")]
        detail = "\n".join(f"- {i.get('condition')}: {i.get('evidence')}" for i in missing) or summary
        g.add_ledger(session, goal, "attempt", author_type=ACTOR_SYSTEM, author_id="", iteration_id=it.id,
                     title=f"Evaluation: not achieved yet. {summary}"[:512], detail=detail, status="failed")
        g.add_timeline(session, goal, kind="system", author_type=ACTOR_SYSTEM, author_id="", event="evaluation_failed",
                       content=f"{summary}\n{detail}".strip()[:8000], run_id=run_id)
        goal.evaluation_streak = int(goal.evaluation_streak or 0) + 1
        if goal.evaluation_streak >= g.EVALUATION_CAP:
            g.pause_goal(session, self.ctx, goal, "evaluation_capped", {"summary": summary, "run_id": run_id})
            return True
        self.mark_event(session, goal, "evaluation_failed")
        return False

    def record_verdict(self, session: Session, ident: Any, args: dict[str, Any]) -> dict[str, Any]:
        """评估运行用 ``goal_evaluation_report`` 交结论：目标评估记到这一轮上，合并审查交给 merge_requests。"""
        from awb_cp.team import goals as g
        from awb_cp.team.core import TeamConflict, TeamError

        run = session.get(tm.TeamRun, ident.run_id) if ident.run_id else None
        context = (run.context_json or {}) if run is not None else {}
        role = context.get("goal_role")
        if role not in g.EVALUATION_ROLES:
            raise TeamConflict("only an evaluation run can report a verdict", "team_goal_not_evaluation")
        if args["verdict"] not in g.VERDICTS:
            raise TeamError("verdict must be met, not_met or stop", "INVALID_ARGS")
        items = [{"condition": str(i["condition"])[:2000], "met": bool(i["met"]),
                  "evidence": str(i["evidence"])[:4000]} for i in args["items"]][:50]
        verdict = {"verdict": args["verdict"], "items": items, "summary": str(args["summary"]).strip()[:4000]}
        if verdict["verdict"] == "met" and any(not i["met"] for i in items):
            verdict["verdict"] = "not_met"
        if role == "review_merge":
            from awb_cp.team.merge_requests import review_done

            row = session.get(tm.TeamMergeRequest, str(context.get("merge_request_id") or ""))
            waited = _follow(session, row.review_run_id) if row is not None else None
            if (row is None or row.space_id != run.space_id or row.goal_id != run.goal_id
                    or waited is None or waited.id != run.id or row.state != "verifying"):
                raise TeamConflict("this review is no longer waited for", "team_goal_not_evaluation")
            review_done(session, self.ctx, row, verdict)
            return {"recorded": True, "message": "Verdict recorded. End this run now."}
        it = session.get(tm.TeamGoalIteration, str(context.get("goal_iteration_id") or ""))
        # 评估因网络 / 节点原因失败后自动重试：等的是重试链上最新的那次，不是最初那次
        waited = _follow(session, it.evaluation_run_id) if it is not None else None
        if it is None or waited is None or waited.id != run.id or it.phase != "evaluating":
            raise TeamConflict("this evaluation is no longer waited for", "team_goal_not_evaluation")
        it.verdict_json = verdict
        it.passed, it.total = sum(1 for i in items if i["met"]), len(items)
        goal = session.get(tm.TeamGoal, it.goal_id)
        if goal is not None:
            self._publish(session, goal, it)
        return {"recorded": True, "message": "Verdict recorded. End this run now."}

    def _ladder_note(self, session: Session, goal: tm.TeamGoal, level: int, why: str) -> None:
        from awb_cp.team.goals import add_timeline

        add_timeline(session, goal, kind="system", author_type=ACTOR_SYSTEM, author_id="", event="ladder",
                     content=ladder_text(STALL_ROUNDS, level, why),
                     details=ladder_details(STALL_ROUNDS, level, why))

    # ---------------- 订阅 ----------------

    def on_run_status_changed(self, session: Session, run: tm.TeamRun, prev_status: str | None, **_: Any) -> None:
        from awb_cp.team.goals import enforce_after_run
        from awb_cp.team.runs import will_retry

        if prev_status == run.status or run.status not in ("completed", "failed", "cancelled"):
            return
        if run.goal_id:
            wake_job(session, "team-goal-engine", key=run.goal_id)
            if (run.context_json or {}).get("merge_request_id"):
                wake_job(session, "team-goal-merge-reviews")
            enforce_after_run(session, self.ctx, run)
        if run.status == "failed" and run.issue_id and run.kind != "goal" and not will_retry(session, run):
            issue = session.get(tm.TeamIssue, run.issue_id)
            goal = session.get(tm.TeamGoal, issue.goal_id) if issue is not None and issue.goal_id else None
            if goal is not None:
                self.mark_event(session, goal, "issue_failed", issue_id=issue.id)

    def on_issue_updated(self, session: Session, issue: tm.TeamIssue, prev: dict[str, Any], changes: set[str],
                         actor_type: str = "", actor_id: str = "", run_id: str | None = None, **_: Any) -> None:
        from awb_cp.team.statuses import effective_status

        if "status" not in changes or not issue.goal_id:
            return
        goal = session.get(tm.TeamGoal, issue.goal_id)
        if goal is None:
            return
        if run_id:  # 负责人在本目标的轮里自己改的，不再叫醒自己
            run = session.get(tm.TeamRun, run_id)
            if run is not None and run.kind == "goal" and run.goal_id == goal.id:
                return
        now = effective_status(session, issue.space_id, issue.status)
        reason = {"in_review": "issue_in_review", "done": "issue_done", "blocked": "issue_blocked"}.get(now)
        if reason is None and prev.get("status") and \
                effective_status(session, issue.space_id, prev["status"]) == "blocked" and now != "cancelled":
            reason = "issue_unblocked"
        wait = goal.wait_json or {}
        if reason is None and issue.id in (wait.get("issues") or []):
            reason = "issue_changed"
        if reason:
            self.mark_event(session, goal, reason, issue_id=issue.id)

    def on_comment_created(self, session: Session, comment: Any, issue: tm.TeamIssue, actor_type: str = "",
                           actor_id: str = "", **_: Any) -> None:
        """在等时：在等的任务上（卡住时目标下任何任务上）有人（不是负责人自己）回话，叫醒负责人。"""
        if not issue.goal_id or (actor_type == ACTOR_MEMBER and not member_role(session, issue.space_id, actor_id)):
            return
        goal = session.get(tm.TeamGoal, issue.goal_id)
        wait = (goal.wait_json if goal is not None else None) or {}
        if not wait or wait.get("woke") or actor_type == ACTOR_SYSTEM:
            return
        target = owner_target(session, goal)
        if target is not None and actor_id == target[0]:
            return
        if wait.get("stuck") or issue.id in (wait.get("issues") or []):
            self.mark_event(session, goal, "issue_comment", issue_id=issue.id)

    def _notify(self, session: Session, goal: tm.TeamGoal, recipients: list[str], **kw: Any) -> None:
        inbox = self.ctx.services.get("inbox")
        if inbox is None:
            return
        details = {"goal_id": goal.id, **kw.pop("details", {})}
        for user_id in dict.fromkeys(r for r in recipients if r):
            inbox.notify(session, space_id=goal.space_id, recipient_id=user_id, details=details, **kw)

    # ---------------- 截止日、每日摘要 ----------------

    def housekeeping(self, session: Session, *, reviews: bool = True) -> None:
        from awb_cp.team import goals as g
        from awb_cp.team.merge_requests import sweep_reviews

        if reviews:
            sweep_reviews(session, self.ctx)
        for goal in session.scalars(select(tm.TeamGoal).where(tm.TeamGoal.status.in_(g.OPEN),
                                                              tm.TeamGoal.paused_at.is_(None),
                                                              tm.TeamGoal.due_date.is_not(None))).all():
            if g.overdue(goal):
                g.pause_goal(session, self.ctx, goal, "deadline", {"due_date": goal.due_date})
        cutoff = iso_after(-DIGEST_SECONDS)
        for goal in session.scalars(select(tm.TeamGoal).where(
                tm.TeamGoal.status.in_(g.OPEN),
                func.coalesce(tm.TeamGoal.last_digest_at, tm.TeamGoal.created_at) <= cutoff)).all():
            self._digest(session, goal)

    def _digest(self, session: Session, goal: tm.TeamGoal) -> None:
        from awb_cp.team import goals as g

        since = goal.last_digest_at or goal.created_at
        goal.last_digest_at = iso()
        I = tm.TeamGoalIteration
        its = list(session.scalars(select(I).where(I.goal_id == goal.id, I.started_at >= since).order_by(I.seq)))
        if not its:
            return
        evaluation = g.last_evaluation(session, goal.id)
        done = list(session.scalars(select(tm.TeamGoalLedgerEntry).where(
            tm.TeamGoalLedgerEntry.goal_id == goal.id, tm.TeamGoalLedgerEntry.kind == "milestone",
            tm.TeamGoalLedgerEntry.status == "done", tm.TeamGoalLedgerEntry.updated_at >= since)))
        usage = g.goal_usage(session, goal)
        lines = [f"{len(its)} iterations"]
        if evaluation is not None:
            met = sum(1 for i in evaluation.get("items") or [] if i.get("met"))
            lines.append(f"Latest evaluation: {met}/{len(evaluation.get('items') or [])} done conditions met. "
                         f"{evaluation.get('summary') or ''}".strip())
        if done:
            lines.append("Milestones done: " + "; ".join(m.title for m in done))
        if usage["budget"]:
            lines.append(f"Budget: {usage['budget']['used']} of {usage['budget']['limit']} tokens"
                         + (f", runs out around {usage['projected_exhaust_at']}" if usage["projected_exhaust_at"] else ""))
        self._notify(session, goal, [goal.proposer_id], type="goal_digest", severity="info",
                     title=f"Goal \"{goal.title}\": daily progress", body="\n".join(lines))


# ---------------------------------------------------------------------------
# 说明与上下文
# ---------------------------------------------------------------------------


GOAL_WORKFLOW = (
    "**This run is one iteration of a goal you own, not a single issue.** The platform drives the goal in a loop: "
    "every iteration you take the next step, the platform waits for the issues you started, and when you submit, an "
    "independent evaluation (a fresh session that does not see your reasoning) checks every done condition against "
    "the real state. The goal is achieved when the evaluation says so — not when you say so.\n\n"
    "- The goal's five sections below are the contract: the objective, the scope (what may change), the constraints "
    "(what must not be done), the done conditions and the stop conditions. Treat them as the task, and keep the full "
    "objective: do not shrink it to something easier, narrower or merely easier to test.\n"
    "- Read the work ledger first. It is your memory: do not repeat attempts that already failed. If the last "
    "evaluation found problems, they are listed; fix those first.\n"
    "- **The work happens in issues.** You run in an empty scratch directory: do not change project code here. Create "
    "issues for the work (assign them to yourself or to other digital employees, never to a person; pick the "
    "project for each; a goal can span projects). Every issue under the goal carries the five sections.\n"
    "- **People hear about this goal only on the goal page.** What a person must do goes as a blocked issue naming "
    "who must do what; the ask reaches them on the goal, and they answer on the goal. Do not mention people in issue "
    "comments.\n"
    "- **Only shared places count.** The evaluation looks at the shared folder of each project, the default branch "
    "of each Git project, the SSH directories and the replies / attachments on issues — never at anyone's working "
    "directory, this scratch directory included. A run's changes reach the shared folder when the run ends; an "
    "issue's branch is pushed when its run ends and reaches the default branch only through a merge request.\n"
    "- **You accept the issues under this goal.** When one is `in_review`, check the delivery against the goal: if it "
    "is good, set it to `done`; if not, comment what is missing and set it back to `in_progress`. Issues a human "
    "created stay for the human.\n"
    "- **Stop conditions are hard.** If one is hit, or going on would mean breaking one, call `goal_stop` and end the "
    "run. Do not look for a way around it.\n"
    "- When something is unclear, make the call yourself, note it and why as a fact in `goal_ledger_update`, and "
    "go on; a human can redirect you with a comment on the goal. Only for something you cannot undo, or outside the "
    "scope or constraints, call `goal_question_ask` and end the run.\n"
    "- **When nothing you can do yourself moves the goal, wait.** If what is left depends on issues in flight, on a "
    "person or on a date, end the iteration with `next` = `wait` in `goal_ledger_update`: the issues you wait on "
    "and / or `until`, when to look again. To wait on a person, set the issue blocked and name who must do what; they "
    "are notified. The platform wakes you when one of those issues changes or gets a reply, when work is delivered or "
    "fails, when a human comments on the goal, or at `until` — not before. Do not fill a wait with documents nobody "
    "asked for, drafts or a restated plan.\n"
    "- **Ask a person once, keep asks current.** Before asking someone for something, check the blocked issues under "
    "this goal: if one already asks for it, do not create another issue or ask again. Every time you wake, go over the "
    "blocked issues: when what one waits on may already be fixed (an environment or platform error, something a "
    "human said on the goal), rerun or recheck it and move it off `blocked` yourself. When a human answers on the "
    "goal, apply the answer to the issues it concerns (unblock, rerun, reassign, or block again with the new ask) so "
    "they never have to answer in each issue.\n"
    "- Never merge into or push to a project's default branch yourself. When a branch is ready, have "
    "`merge_request_create` called; the platform has it reviewed against the goal and merges it if it passes.\n"
    "- **Before you submit, audit.** Treat completion as unproven. For every done condition, find the evidence that "
    "proves it on the current state — merged code, command output you saw this iteration, files that exist — not "
    "intent, memory or a plausible summary. Match the check to the condition's scope. Check that the scope and the "
    "constraints were kept. Uncertain or indirect evidence means not done: keep working. Only when everything is "
    "proven, call `goal_submit` with the audit.\n\n"
)

GOAL_OUTPUT = (
    "## Output\n\n"
    "⚠️ **Every iteration MUST end with one `goal_ledger_update`**: the milestones you moved, what you tried and how "
    "it went (result: worked / failed / partial), facts worth remembering (including calls you made on your own), and "
    "`next`: `wait` with what you wait on when only others or time can move the goal; leave it out (or `continue`) when "
    "there is more you can do yourself. An iteration without the ledger counts as no progress. After `goal_submit` "
    "you do not need `next`.\n\n"
)

EVALUATION_WORKFLOW = (
    "**This run is an independent evaluation, not work.** You do not see the conversations of whoever did the work, "
    "and you must not rely on their claims. Your only job is to decide, from evidence you gather yourself, whether "
    "the goal below is achieved.\n\n"
    "- Do not change anything: no edits to project files, no commits, no pushes, no issue changes, no comments. Read "
    "and run read-only commands only. Work in a temporary directory.\n"
    "- Look only at the shared state: the shared folder of each project named below (`project_file_list`, "
    "`project_file_download`), the default branch of each Git project (clone it), the SSH "
    "directories (open them with the `kwork_ssh` tools), the latest revision of each SVN repository named below "
    "(on its host through the `kwork_ssh` tools: `svn log` / `svn cat`, or `svn export` into a temporary "
    "directory) and the replies / attachments on the goal's issues (`issue_get`, `attachment_download`). Work that "
    "sits only on an unmerged branch or in someone's working directory (including an uncommitted SVN working copy) "
    "is not delivered. Read the code, run the commands the done conditions name, and compare what you see with each "
    "condition.\n"
    "- Go through every done condition one by one. A condition is met only when your evidence proves it; uncertain, "
    "indirect or missing evidence means not met. Do not use a narrow check to support a broad claim.\n"
    "- Check the scope and the constraints too: changes outside the scope, or anything the constraints forbid (for "
    "example a shortcut the constraints rule out), make the verdict not_met; list each as an item.\n"
    "- If a stop condition is hit, the verdict is stop.\n"
    "- A done condition written so vaguely that it cannot be checked is not met; say so in its evidence.\n\n"
)

EVALUATION_OUTPUT = (
    "## Output\n\n"
    "⚠️ **End by calling `goal_evaluation_report` exactly once** with the verdict, one item per done condition (plus "
    "one per broken scope / constraint) and a one-sentence summary. Without it the evaluation counts as not met.\n\n"
)


def goal_workflow(run: tm.TeamRun) -> str:
    from awb_cp.team.goals import EVALUATION_ROLES

    return EVALUATION_WORKFLOW if (run.context_json or {}).get("goal_role") in EVALUATION_ROLES else GOAL_WORKFLOW


def goal_output(run: tm.TeamRun) -> str:
    from awb_cp.team.goals import EVALUATION_ROLES

    return EVALUATION_OUTPUT if (run.context_json or {}).get("goal_role") in EVALUATION_ROLES else GOAL_OUTPUT


def goal_sections(goal: tm.TeamGoal) -> str:
    """目标的五段原文：负责人、目标下的每次运行、评估都按它来。"""
    out = [f"Objective: {goal.title}"]
    if goal.description.strip():
        out.append(goal.description.strip())
    for label, text in (("Scope (what may be changed)", goal.scope), ("Constraints (what must not be done)",
                        goal.constraints), ("Done conditions", goal.done_when),
                        ("Stop conditions (stop and ask instead of going on)", goal.stop_if)):
        out.append(f"{label}:\n{text.strip() or '(none given)'}")
    return "\n\n".join(out)


def boundary_lines(session: Session, goal: tm.TeamGoal) -> str:
    """平台管的硬边界，给数字员工看的那几行（目标运行和目标下的每次运行都带）。"""
    from awb_cp.team.goals import goal_budget

    out = ["Rules the platform enforces:",
           "- Merging into a default branch: use merge_request_create. The platform has the branch reviewed against "
           "the goal and merges it if the review passes"]
    budget = goal_budget(session, goal)
    if budget is not None:
        out.append(f"- Token budget: {budget['used']} of {budget['limit']} used (the goal pauses at the limit)")
    if goal.due_date:
        out.append(f"- Due {goal.due_date} (the goal pauses after it)")
    if goal.paused_at:
        out.append(f"- PAUSED ({goal.pause_reason}): do not continue the work until a human resumes the goal.")
    return "\n".join(out)


def _ledger_lines(session: Session, goal: tm.TeamGoal, principals: access.Principals,
                  project_ids: set[str]) -> str:
    from awb_cp.team.goals import ledger_rows

    entry_projects: dict[str, set[str]] = {}

    def visible_rows(kind: str, *, newest_first: bool = False) -> list[tm.TeamGoalLedgerEntry]:
        rows = []
        for entry in ledger_rows(session, goal.id, kind, newest_first=newest_first):
            it = session.get(tm.TeamGoalIteration, entry.iteration_id) if entry.iteration_id else None
            if it is not None:
                if it.goal_id != goal.id or it.space_id != goal.space_id:
                    continue
                source_id = it.evaluation_run_id if entry.author_type == ACTOR_SYSTEM else it.run_id
                if source_id:
                    source = _follow(session, source_id)
                    if (scopes := _source_run_projects(session, goal.space_id, source, principals)) is None:
                        continue
                    entry_projects[entry.id] = scopes
            rows.append(entry)
        return rows

    out = []
    milestones = visible_rows("milestone")
    if milestones:
        by_parent: dict[str | None, list[tm.TeamGoalLedgerEntry]] = {}
        visible_ids = {m.id for m in milestones}
        for m in milestones:
            by_parent.setdefault(m.parent_id if m.parent_id in visible_ids else None, []).append(m)

        def walk(parent: str | None, depth: int) -> None:
            for m in by_parent.get(parent, []):
                out.append(f"{'  ' * depth}- [{m.status}] {m.title} (`{m.id}`)"
                           + (f": {m.detail.strip()[:300]}" if m.detail.strip() else ""))
                project_ids.update(entry_projects.get(m.id, ()))
                walk(m.id, depth + 1)

        out.append("Milestones:")
        walk(None, 0)
    attempts = visible_rows("attempt", newest_first=True)[:15]
    failed = [a for a in visible_rows("attempt") if a.status in ("failed", "regressed")
              and a not in attempts][-30:]
    if attempts or failed:
        out.append("Attempts (newest first):")
        out += [f"- [{a.status}] {a.title}" + (f": {a.detail.strip()[:400]}" if a.detail.strip() else "")
                for a in attempts]
        if failed:
            out.append("Older failed attempts: " + "; ".join(a.title for a in failed))
        for a in (*attempts, *failed):
            project_ids.update(entry_projects.get(a.id, ()))
    facts = visible_rows("fact")
    if facts:
        text = ""
        for f in facts:
            if len(text) + bool(text) >= 4000:
                break
            text += ("\n" if text else "") + f"- {f.title} (`{f.id}`)"
            project_ids.update(entry_projects.get(f.id, ()))
        out.append("Facts:\n" + text[:4000])
    return "\n".join(out) if out else "(empty — this is the first iteration)"


def _since_last(session: Session, goal: tm.TeamGoal, run: tm.TeamRun, principals: access.Principals,
                project_ids: set[str]) -> str:
    """上一轮开始以来的时间线（人的留言、系统记录）。"""
    I = tm.TeamGoalIteration
    it_id = (run.context_json or {}).get("goal_iteration_id")
    this = session.get(I, it_id) if it_id else None
    prev = session.scalar(select(I).where(I.goal_id == goal.id, I.seq < (this.seq if this else 10 ** 9))
                          .order_by(I.seq.desc()).limit(1))
    since = prev.started_at if prev is not None else goal.created_at
    updates = tm.TeamGoalUpdate
    merge_events = ("merge_requested", "merge_review_failed", "merged", "merge_failed")
    lines: list[tuple[str, str, set[str]]] = []
    scoped_mrs: set[str] = set()
    for row in session.scalars(select(updates).where(
            updates.space_id == goal.space_id, updates.goal_id == goal.id, updates.created_at >= since)
            .order_by(updates.created_at, updates.id)):
        details = row.details_json or {}
        source_id = row.run_id or details.get("run_id")
        if row.event in merge_events and not details.get("scope_project_ids") and not source_id:
            continue
        if not access.activity_visible(session, goal.space_id, row.event, details, principals):
            continue
        scopes = access.activity_projects(session, row.event, details)
        if source_id:
            source = session.get(tm.TeamRun, source_id)
            if (allowed := _source_run_projects(session, goal.space_id, source, principals)) is None:
                continue
            scopes.update(allowed)
        if row.event in merge_events and (mr_id := details.get("merge_request_id")):
            scoped_mrs.add(mr_id)
        label = "message from " + display_name(session, row.author_id) if row.kind == "comment" else row.event
        lines.append((row.created_at, f"{label}: {row.content.strip()[:1200]}", scopes))
        if len(lines) == 40:
            break
    # 合并时间线旧记录没有项目关联，直接从仍可见的合并请求读目前状态和已授权的评审理由。
    mr_query = _goal_merge_requests(goal, principals).where(tm.TeamMergeRequest.updated_at >= since)
    if scoped_mrs:
        mr_query = mr_query.where(tm.TeamMergeRequest.id.notin_(scoped_mrs))
    for mr in session.scalars(mr_query.order_by(tm.TeamMergeRequest.updated_at, tm.TeamMergeRequest.id).limit(40)):
        scopes = {mr.project_id}
        line = f"merge request: {_merge_request_line(mr)}"
        if mr.reason:
            source = _follow(session, mr.review_run_id)
            if (allowed := _source_run_projects(session, goal.space_id, source, principals)) is not None:
                line += f"\n  {mr.reason[:1200]}"
                scopes.update(allowed)
        elif mr.error:
            line += f"\n  {mr.error[:1200]}"
        lines.append((mr.updated_at, line, scopes))
    out = []
    for stamp, line, scopes in sorted(lines, key=lambda entry: entry[0])[:40]:
        project_ids.update(scopes)
        out.append(f"- {stamp[:16]} {line}")
    return "\n".join(out)


def _goal_issues(goal: tm.TeamGoal, principals: access.Principals) -> Select[tuple[tm.TeamIssue]]:
    issue = tm.TeamIssue
    return select(issue).where(issue.space_id == goal.space_id, issue.goal_id == goal.id,
                               access.project_reference(goal.space_id, issue.project_id, principals))


def _goal_merge_requests(goal: tm.TeamGoal, principals: access.Principals) -> Select[tuple[tm.TeamMergeRequest]]:
    mr = tm.TeamMergeRequest
    return select(mr).where(mr.space_id == goal.space_id, mr.goal_id == goal.id,
                            access.project_reference(goal.space_id, mr.project_id, principals))


def _merge_request_line(mr: tm.TeamMergeRequest) -> str:
    return f"`{mr.state}` {mr.source_branch} → {mr.target_branch} ({mr.repo})" + (f" {mr.mr_url}" if mr.mr_url else "")


def _source_run_projects(session: Session, space_id: str, source: tm.TeamRun | None,
                         principals: access.Principals) -> set[str] | None:
    if source is None or source.space_id != space_id or not access.allows_run(session, source, principals):
        return None
    return access.run_projects(session, source)


def _blocker_lines(session: Session, goal: tm.TeamGoal, principals: access.Principals,
                   project_ids: set[str]) -> str:
    from awb_cp.team.goals import goal_blockers

    out = []
    issue_ids = set()
    for b in goal_blockers(session, goal, principals):
        who = display_name(session, b["owner_id"]) if b["owner_id"] else "nobody named"
        waiting = f" ({len(b['waiting'])} other issue(s) wait on it)" if b["waiting"] else ""
        out.append(f"- {b['identifier']} {b['title']}: waits on {who}: {b['ask'] or '(no ask given)'}{waiting}")
        issue_ids.update((b["issue_id"], *b["waiting"]))
    if issue_ids:
        I = tm.TeamIssue
        project_ids.update(session.scalars(select(I.project_id).where(
            I.id.in_(issue_ids), I.space_id == goal.space_id, I.project_id.is_not(None)).distinct()))
    return "\n".join(out)


def _work_lines(session: Session, goal: tm.TeamGoal, principals: access.Principals, project_ids: set[str]) -> str:
    """目标下的任务：状态、负责人、所在项目、分支、最近一次运行改过的文件；加上合并请求。评估看这些去核对。"""
    from awb_cp.team.prompts import _format_resource  # noqa: PLC2701
    from awb_cp.team.projects import project_resources

    space = session.get(tm.TeamSpace, goal.space_id)
    prefix = space.issue_prefix if space else ""
    issues = list(session.scalars(_goal_issues(goal, principals).order_by(tm.TeamIssue.number).limit(60)))
    out: list[str] = []
    projects: dict[str, tm.TeamProject] = {}
    for i in issues:
        run = None
        source_projects = set()
        R = tm.TeamRun
        for completed in session.scalars(select(R).where(
                R.space_id == goal.space_id, R.issue_id == i.id, R.status == "completed")
                .order_by(R.completed_at.desc(), R.id.desc())):
            if (scopes := _source_run_projects(session, goal.space_id, completed, principals)) is not None:
                run, source_projects = completed, scopes
                break
        project = session.get(tm.TeamProject, i.project_id) if i.project_id else None
        if project is not None:
            projects[project.id] = project
        line = f"- {prefix}-{i.number} `{i.status}` {i.title}" + (f" (project: {project.title})" if project else "")
        if run is not None and run.branch_name:
            push = run.push_json or {}
            line += f", branch `{run.branch_name}`" + (
                f" (pushed `{str(push.get('sha') or '')[:10]}`)" if push.get("ok")
                else f" (NOT pushed: {str(push.get('error') or '')[:200]})" if push else " (nothing pushed)")
        svn = ((run.context_json or {}).get("svn") or {}) if run is not None else {}
        if svn.get("revisions"):
            line += ", SVN " + ", ".join(f"r{r['revision']}" for r in svn["revisions"][:20])
        if svn.get("uncommitted"):
            line += f" (left uncommitted in the working copy: {', '.join(svn['uncommitted'][:20])})"
        sync = (run.sync_json if run is not None else None) or {}
        if sync:
            copies = [c["copy"] for c in sync.get("copies") or []]
            line += (f", shared folder: {sync.get('applied', 0)} file(s) synced"
                     + (f", saved as copies because someone else changed them: {', '.join(copies[:10])}" if copies else "")
                     if sync.get("ok") else f", shared folder NOT synced: {str(sync.get('error') or '')[:200]}")
        files = list((run.changed_files_json or []) if run is not None else [])
        if files:
            line += f"\n  changed: {', '.join(files[:40])}" + (f" … (+{len(files) - 40})" if len(files) > 40 else "")
        if run is not None and (run.branch_name or svn.get("revisions") or svn.get("uncommitted") or sync or files):
            project_ids.update(source_projects)
        out.append(line)
    mrs = list(session.scalars(_goal_merge_requests(goal, principals).order_by(tm.TeamMergeRequest.created_at)))
    for mr in mrs:
        if mr.project_id not in projects and (project := session.get(tm.TeamProject, mr.project_id)) is not None:
            projects[project.id] = project
    text = "Issues under this goal:\n" + ("\n".join(out) if out else "(none yet)")
    if mrs:
        text += "\n\nMerge requests:\n" + "\n".join(f"- {_merge_request_line(mr)}" for mr in mrs)
    if projects:
        text += "\n\nProjects involved:\n" + "\n".join(
            f"- {p.title}: " + "; ".join(_format_resource(r) for r in project_resources(session, p.id))
            for p in projects.values())
    project_ids.update(projects)
    return text


def _evaluation_lines(session: Session, goal: tm.TeamGoal, principals: access.Principals,
                      project_ids: set[str]) -> str:
    from awb_cp.team.goals import last_evaluation

    ev = last_evaluation(session, goal.id)
    if ev is None or ev.get("verdict") == "met":
        return ""
    source = _follow(session, ev.get("run_id"))
    scopes = _source_run_projects(session, goal.space_id, source, principals)
    if scopes is None:
        return ""
    project_ids.update(scopes)
    missing = [i for i in ev.get("items") or [] if not i.get("met")]
    return (f"The last evaluation (iteration {ev['iteration']}) found the goal not achieved: {ev.get('summary') or ''}\n"
            + "\n".join(f"- {i.get('condition')}: {i.get('evidence')}" for i in missing))


def evaluation_prompt(session: Session, run: tm.TeamRun, goal: tm.TeamGoal, principals: access.Principals,
                      project_ids: set[str]) -> str:
    context = run.context_json or {}
    out = (f"Evaluate goal **{goal.title}** (goal ID: `{goal.id}`).\n\n"
           f"The goal, as its proposer wrote it:\n\n{goal_sections(goal)}\n\n")
    if context.get("goal_role") == "review_merge":
        mr = session.get(tm.TeamMergeRequest, str(context.get("merge_request_id") or ""))
        if (mr is None or mr.space_id != goal.space_id or mr.goal_id != goal.id
                or not access.allows(session, goal.space_id, mr.project_id, principals)):
            return out + "The merge request no longer exists. Report not_met and stop.\n"
        project_ids.add(mr.project_id)
        project = session.get(tm.TeamProject, mr.project_id)
        out += (f"**Review this merge request, not the whole goal:** `{mr.source_branch}` → `{mr.target_branch}` in "
                f"{mr.repo}" + (f" (project {project.title})" if project else "") + (f", {mr.mr_url}" if mr.mr_url
                else "") + f".\nTitle: {mr.title}\n{mr.description.strip()[:3000]}\n\n"
                + (f"Review exactly commit `{mr.reviewed_sha}` of the source branch (`git checkout {mr.reviewed_sha}`); "
                   "the platform merges that commit only, so newer pushes are not what you are judging.\n\n"
                   if mr.reviewed_sha else "") +
                "Clone the repository, diff the source branch against the target branch and judge the change: it "
                "must stay inside the scope, break none of the constraints, and must not make any done condition "
                "that held on the target branch fail (run the commands the done conditions name on both). It does "
                "not have to finish the goal. Verdict met = safe to merge; not_met = do not merge (list why); stop = "
                "it hits a stop condition.\n\n")
        return out + _work_lines(session, goal, principals, project_ids) + "\n"
    it = session.get(tm.TeamGoalIteration, str(context.get("goal_iteration_id") or ""))
    if it is not None and it.goal_id == goal.id and it.space_id == goal.space_id and it.submission:
        U = tm.TeamGoalUpdate
        submitted_by = session.scalar(select(U.run_id).where(U.goal_id == goal.id, U.event == "submitted",
                                      U.created_at >= it.started_at, U.created_at <= run.created_at)
                                      .order_by(U.created_at.desc(), U.id.desc()).limit(1))
        source = session.get(tm.TeamRun, submitted_by) if submitted_by else _follow(session, it.run_id)
        if (scopes := _source_run_projects(session, goal.space_id, source, principals)) is not None:
            project_ids.update(scopes)
            out += ("The owner believes the goal is achieved and submitted this audit. Treat it as claims to verify, not "
                    f"as evidence:\n\n{it.submission.strip()[:8000]}\n\n")
    return out + _work_lines(session, goal, principals, project_ids) + "\n"


def _record_prompt_projects(run: tm.TeamRun, project_ids: set[str]) -> None:
    if project_ids:
        context = run.context_json or {}
        projects = set(context.get("access_project_ids") or ()) | project_ids
        run.context_json = {**context, "access_project_ids": sorted(projects)}


def goal_prompt(session: Session, run: tm.TeamRun) -> str:
    from awb_cp.team.goals import EVALUATION_ROLES
    from awb_cp.team.issues import issue_views

    goal = session.get(tm.TeamGoal, run.goal_id) if run.goal_id else None
    if goal is None or goal.space_id != run.space_id:
        return run.handoff_note or "The goal for this run no longer exists. Stop."
    role = (run.context_json or {}).get("goal_role") or "work"
    principals = access.for_run(session, run)
    project_ids: set[str] = set()
    if role in EVALUATION_ROLES:
        prompt = evaluation_prompt(session, run, goal, principals, project_ids)
        _record_prompt_projects(run, project_ids)
        return prompt
    squad_line = ""
    if goal.owner_type == ACTOR_SQUAD:
        squad_line = f" You lead squad **{owner_name(session, goal)}**, which owns this goal; use your squad members."
    out = (f"You are the owner of goal **{goal.title}** (goal ID: `{goal.id}`).{squad_line}\n\n"
           f"Why this iteration started:\n{run.handoff_note or 'Scheduled iteration.'}\n\n")
    out += f"Status: `{goal.status}`. Proposer: {display_name(session, goal.proposer_id)}.\n\n"
    out += goal_sections(goal) + "\n\n" + boundary_lines(session, goal) + "\n\n"
    evaluation = _evaluation_lines(session, goal, principals, project_ids)
    if evaluation:
        out += evaluation + "\n\n"
    out += f"Work ledger:\n{_ledger_lines(session, goal, principals, project_ids)}\n\n"
    since = _since_last(session, goal, run, principals, project_ids)
    if since:
        out += f"Since the last iteration:\n{since}\n\n"
    blockers = _blocker_lines(session, goal, principals, project_ids)
    if blockers:
        out += f"The goal is blocked on (root causes; the other blocked issues wait on these):\n{blockers}\n\n"
    issues = list(session.scalars(_goal_issues(goal, principals).order_by(tm.TeamIssue.created_at.desc()).limit(40)))
    if issues:
        project_ids.update(i.project_id for i in issues if i.project_id)
        space = session.get(tm.TeamSpace, goal.space_id)
        prefix = space.issue_prefix if space else ""
        views = {v["id"]: v for v in issue_views(session, issues)}
        out += "Issues under this goal (newest first):\n" + "\n".join(
            f"- {prefix}-{i.number} `{i.status}` {i.title}"
            + (" — waits for your acceptance" if i.status == "in_review" and views.get(i.id, {}).get("creator_type")
               == ACTOR_EMPLOYEE else "")
            for i in issues) + "\n\n"
    if role == "escalate":
        out += ("**Escalation level 2.** The goal has not moved for several iterations, even after starting over "
                "in a fresh session. Do not try again. Call `goal_escalate` with where things stand, what was tried, "
                "2–3 ways forward, your recommendation and anything that can be delivered now, then end the run.\n")
    else:
        if role == "restart":
            out += (f"**Starting over.** The last {STALL_ROUNDS} iterations made no progress, so this "
                    "is a fresh session: you do not see the earlier conversations, only the ledger above. Do not "
                    "continue or vary the attempts recorded there. First write down why they did not work, then choose "
                    "a clearly different approach, record it as an attempt and restructure the milestones if needed. "
                    "If this approach does not move the goal either, it goes to a human.\n")
        out += ("Take the next step now: plan and create issues, accept delivered ones, wait when only others or time "
                "can move it, or — when your audit proves every done condition — submit with `goal_submit`.\n")
    _record_prompt_projects(run, project_ids)
    return out


def goal_context_extension(session: Session, run: tm.TeamRun) -> str | None:
    """目标下所有运行（任务运行、子任务运行）每轮都带目标五段和平台边界；目标运行自己的 prompt 里已有。"""
    if run.kind == "goal" or not run.goal_id:
        return None
    goal = session.get(tm.TeamGoal, run.goal_id)
    if goal is None or goal.status in ("achieved", "cancelled"):
        return None
    return (f"[Goal context] This work is part of goal **{goal.title}** (`{goal.status}`, owner: "
            f"{owner_name(session, goal)}). Keep to its scope and constraints; if a stop condition is hit, stop and "
            f"say so in the issue instead of going on. When you need a person, set the issue blocked and name who "
            f"must do what (they answer on the goal page); do not mention people in comments or assign issues to them."
            f"\n\n{goal_sections(goal)}\n\n{boundary_lines(session, goal)}\n")


def register(router: APIRouter, ctx: TeamContext) -> None:
    engine = GoalEngine(ctx)
    ctx.services["goal_engine"] = engine
    ctx.bus.on("issue.updated", engine.on_issue_updated)
    ctx.bus.on("run.status_changed", engine.on_run_status_changed)
    ctx.bus.on("comment.created", engine.on_comment_created)
    def wake_goal(session: Session, goal: tm.TeamGoal, changes: set[str] | None = None, **_: Any) -> None:
        wake_job(session, "team-goal-engine", key=goal.id)
        if changes is None or changes & {"status", "paused_at", "due_date"}:
            wake_job(session, "team-goal-housekeeping")
        if changes and changes & {"status", "paused_at", "owner_id", "owner_type"}:
            wake_job(session, "team-goal-merge-reviews")

    ctx.bus.on("goal.created", wake_goal)
    ctx.bus.on("goal.updated", wake_goal)
    ctx.jobs.add_deadline("team-goal-engine", engine.tick)
    ctx.jobs.add_deadline("team-goal-housekeeping", engine.run_housekeeping)
    ctx.jobs.add_deadline("team-goal-merge-reviews", engine.run_merge_reviews, threaded=True)
    prompts = ctx.services.get("prompts")
    if prompts is not None:
        prompts.register_turn_extension(goal_context_extension)
