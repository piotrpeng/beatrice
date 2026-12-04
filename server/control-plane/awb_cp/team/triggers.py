"""第 9 项：触发与路由（照 Multica issue_trigger.go / handler/comment.go / issue_wakeup_system.go）。

- 任务写入 → 运行：:meth:`TriggerService.decide_issue` 是写入路径和预览共用的唯一判定（WillEnqueueRun）
- 评论 → 运行：:meth:`TriggerService.comment_targets` 是写入路径和预览共用的唯一路由（computeCommentAgentTriggers）
- 子任务阶段完成唤醒父任务负责人（系统规则 child_done，存在 ``team_wakeups`` 一行里）
- 触发预览：``POST /team/v1/issues/{id}/comments/trigger-preview``、``POST /team/v1/spaces/{id}/issues/trigger-preview``

所有入口都过 Access（``can_invoke_employee``），数字员工 / 系统写入按整条链最上游的人（它当前运行的
``originator_user_id``）校验。扩展点：

- ``issue_hooks``：第 15 项工作流交接。``hook(session, change: IssueChange)`` 在判定前调用，可设
  ``entered_handoff_step`` / ``handoff_note`` / ``workflow_step``，或改 ``change.issue`` 的负责人（预览时它是副本）
- ``employee_comment_routes``：第 14 项小队 leader 回路。数字员工发的、没有显式提及的评论，
  ``route(session, issue, parent, author_id, run_id) -> list[Target]``，第一个返回非空列表的生效
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, Callable

from fastapi import APIRouter, Body, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp import models as cm
from awb_cp.team import models as tm
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ROLE_GUEST,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ACTOR_SYSTEM,
    TeamContext,
    TeamError,
    can_invoke_employee,
    iso,
    new_id,
    ok,
    record_activity,
    member_role,
    require_member,
    user_dependency,
    unblock_issue_ids,
)
from awb_cp.team.mentions import is_note, parse_mentions
from awb_cp.team.statuses import effective_status

log = logging.getLogger(__name__)

TERMINAL_RUN = ("completed", "failed", "cancelled")
PENDING_RUN = ("queued", "dispatched")
UNFINISHED_RUN = ("deferred", "queued", "dispatched", "running", "waiting_local_directory")
MAX_PREVIEW_ISSUES = 500
#: 员工 @ 员工插话的上限（Multica：每轮 10 条，每个员工每轮 3 条）；超了不插话，照常排一次后续运行
STEER_TURN_CAP = 10
STEER_EMPLOYEE_TURN_CAP = 3
#: 数字员工之间连续互相叫醒的上限：沿 delegated_from_run_id 往上数，中间没有人插话就一直累加（ADR-0026 第 33 项）
MAX_AGENT_HOPS = 10
HOP_LIMIT_REASON = "agent_hop_limit"
CHILD_ATTENTION = "child_attention"
#: 子任务进入这些状态时叫醒父任务负责人：等人审 / 卡住了，没人去推就会一直停着（Multica #5464）
CHILD_ATTENTION_STATUSES = ("in_review", "blocked")
CHILD_ATTENTION_NOTE = (
    "[Sub-issue needs attention] Sub-issue {child} ({title}) moved to `{status}`. "
    "Open it and decide: review the result and close or send it back, or unblock it (answer the question, "
    "reassign, or adjust the plan). Then continue coordinating this issue."
)

REASONS = {
    "issue_assignee": "Current issue assignment will trigger this employee.",
    "mention": "This employee was mentioned in the comment.",
    "mention_squad_leader": "A mentioned squad will trigger its leader.",
    "thread_parent": "This reply will trigger the parent comment's author.",
    "conversation_continuation": "This follow-up will continue the recent employee conversation.",
}

CHILD_DONE = "child_done"
CHILD_DONE_CONDITION = {"type": "children_done", "each_stage": True}
CHILD_DONE_CLOSED = ("done", "cancelled")
#: Multica ChildDoneDefaultInstruction 的中文版；设置·唤醒页原样展示给管理员
CHILD_DONE_INSTRUCTION = (
    "这条任务的子任务已经结束，触发信息里列出了每个阶段，以及下一个是哪个阶段。"
    "如果后面还有阶段在等，先检查它的依赖是否满足，再把那个阶段的子任务移出 backlog，让它们开始。"
    "已结束的阶段里如果有子任务是取消而不是完成，先判断它的工作还要不要做，再往下推进。"
    "全部子任务结束后，把结果汇总到这条任务上并推进它；没有剩余工作时，标为待审核。"
)
#: 空间默认指令、单条任务改写的指令都不超过这么多 UTF-8 字节（Multica 同）
CHILD_DONE_INSTRUCTION_MAX = 4000


@dataclass
class Target:
    """一个要被触发的数字员工。``names`` 是它对应的触发目标（显式 @ 的 employee / squad，或隐式路由的负责人），
    每个各出一条 outcome；同一员工被多次指到只跑一次。"""

    employee: tm.TeamEmployee
    source: str
    squad_id: str | None = None
    names: list[tuple[str, str]] = field(default_factory=list)
    handoff_squad_id: str | None = None
    handoff_reason: str | None = None
    handoff_round: int | None = None


@dataclass
class IssueChange:
    """一次任务写入（写后形态），交给 :meth:`TriggerService.decide_issue`。"""

    issue: Any
    prev_status: str
    is_create: bool
    assignee_changed: bool
    status_changed: bool
    actor_type: str
    actor_id: str
    run_id: str | None = None
    project_id: str | None = None
    preview: bool = False
    #: 第 15 项：进入带处理人的工作流步骤（跳过自分配抑制、已有排队运行时不再入队）
    entered_handoff_step: bool = False
    handoff_note: str = ""
    workflow_step: str | None = None
    dependencies_released: bool = False


def _outcome(target_type: str, target_id: str, status: str, reason: str) -> dict[str, str]:
    return {"target_type": target_type, "target_id": target_id, "status": status, "reason_code": reason}


def _log_issue_dispatch_outcome(issue_id: str, outcome: dict[str, str]) -> None:
    if outcome["status"] in ("blocked", "coalesced", "deferred"):
        level = logging.INFO if outcome["status"] == "blocked" else logging.DEBUG
        log.log(level, "issue write did not start a run issue_id=%s target_type=%s target_id=%s reason=%s",
                issue_id, outcome["target_type"], outcome["target_id"], outcome["reason_code"])


def stage_progress(children: list[tuple[int | None, str]]) -> tuple[bool, str, dict[str, Any]]:
    """Multica stageProgress。children 是 (阶段, 生效状态)。最早未完成阶段之前全部关闭且后面还有等待阶段 →
    ``stage:N``；全部关闭 → ``all``；未设阶段的只计入 all。"""
    counts: dict[int, dict[str, int]] = {}
    unstaged = {"total": 0, "closed": 0, "cancelled": 0}
    closed = cancelled = 0
    for stage, status in children:
        sc = unstaged if stage is None else counts.setdefault(stage, {"stage": stage, "total": 0, "closed": 0, "cancelled": 0})
        sc["total"] += 1
        if status in CHILD_DONE_CLOSED:
            sc["closed"] += 1
            closed += 1
        if status == "cancelled":
            sc["cancelled"] += 1
            cancelled += 1
    closed_stage = next_stage = 0
    frontier = waiting = False
    for stage in sorted(counts):
        sc = counts[stage]
        if waiting:
            continue
        if sc["closed"] < sc["total"]:
            next_stage, waiting = stage, True
            continue
        closed_stage, frontier = stage, True
    observed: dict[str, Any] = {"total": len(children), "closed": closed, "cancelled": cancelled,
                                "stages": [counts[s] for s in sorted(counts)]}
    if unstaged["total"]:
        observed["unstaged"] = unstaged
    if children and closed == len(children):
        observed["all"] = True
        return True, "all", observed
    if frontier and waiting:
        observed["stage"], observed["next_stage"] = closed_stage, next_stage
        return True, f"stage:{closed_stage}", observed
    return False, "", observed


class TriggerService:
    def __init__(self, ctx: TeamContext) -> None:
        self.ctx = ctx
        self.issue_hooks: list[Callable[[Session, IssueChange], None]] = []
        self.employee_comment_routes: list[Callable[..., list[Target]]] = []

    # ------------------------------------------------------------------
    # 公共
    # ------------------------------------------------------------------

    @staticmethod
    def originator(session: Session, actor_type: str, actor_id: str, run_id: str | None) -> str | None:
        """整条链最上游的人：人就是自己；数字员工 / 系统取它那次运行的 originator。"""
        if actor_type == ACTOR_MEMBER:
            return actor_id
        run = session.get(tm.TeamRun, run_id) if run_id else None
        return run.originator_user_id if run else None

    @staticmethod
    def _space_employee(session: Session, space_id: str, employee_id: str | None) -> tm.TeamEmployee | None:
        emp = session.get(tm.TeamEmployee, employee_id) if employee_id else None
        return emp if emp is not None and emp.space_id == space_id else None

    @staticmethod
    def _space_squad(session: Session, space_id: str, squad_id: str | None) -> tm.TeamSquad | None:
        squad = session.get(tm.TeamSquad, squad_id) if squad_id else None
        return squad if squad is not None and squad.space_id == space_id and not squad.archived_at else None

    @staticmethod
    def _gate(session: Session, emp: tm.TeamEmployee, actor_type: str, actor_id: str, originator: str | None) -> str | None:
        """None = 可以触发；否则返回阻止原因。先判 Access 再判归档，看不到的员工只会得到 invocation_not_allowed。"""
        if can_invoke_employee(session, emp, actor_type=actor_type, actor_id=actor_id, originator_user_id=originator):
            return None
        if emp.archived_at:
            probe = tm.TeamEmployee(user_id=emp.user_id, space_id=emp.space_id, owner_id=emp.owner_id,
                                    access=emp.access, access_members_json=emp.access_members_json)
            if can_invoke_employee(session, probe, actor_type=actor_type, actor_id=actor_id,
                                   originator_user_id=originator):
                return "target_unavailable"
        return "invocation_not_allowed"

    @staticmethod
    def _has_run(session: Session, issue_id: str, employee_id: str, statuses: tuple[str, ...],
                 head_sha: str = "", *, squad_id: str | None = None) -> bool:
        """这个 (任务, 员工) 上是否已有待处理运行。

        排除带着 ``wakeup_id`` 的排队运行：那是唤醒自己的补齐任务，不该挡住状态 / 交接触发的正常入队。
        给了 ``head_sha`` 时按它去重（TEN-356）：只和入队时盖了同一个 SHA 的待处理运行合并，HEAD 前进之后
        新一轮评审照常入队；没给 SHA（任务没有关联 PR）就退回 (issue_id, employee_id) 的旧口径。
        """
        rows = session.scalars(
            select(tm.TeamRun).where(tm.TeamRun.issue_id == issue_id, tm.TeamRun.employee_id == employee_id,
                                      tm.TeamRun.status.in_(statuses))
            .order_by(tm.TeamRun.created_at.desc())
        )
        for run in rows:
            if squad_id and (not run.is_leader or run.squad_id != squad_id):
                continue
            context = run.context_json or {}
            if context.get("wakeup_id"):
                continue
            if head_sha and str(context.get("head_sha") or "") != head_sha:
                continue
            return True
        return False

    @staticmethod
    def review_head_sha(session: Session, issue: tm.TeamIssue) -> str:
        """这个任务「当前在评审的提交」的 head SHA，没有关联 PR 时为空（Multica ResolveIssueReviewSHA）。

        取最近更新的关联 PR：优先还在 open / draft 的，其次退到最新的有 SHA 的那一个——这样早先合并掉的兄弟 PR
        不会遮住真正在评审的目标。只用来做去重键，不参与任何业务判断。
        """
        rows = session.execute(
            select(tm.TeamPullRequest)
            .join(tm.TeamIssuePullRequest, tm.TeamIssuePullRequest.pull_request_id == tm.TeamPullRequest.id)
            .where(tm.TeamIssuePullRequest.issue_id == issue.id, tm.TeamIssuePullRequest.excluded.is_(False),
                   tm.TeamPullRequest.head_sha != "")
        ).scalars().all()
        if not rows:
            return ""
        live = [pr for pr in rows if pr.state in ("open", "draft")]
        pool = live or rows
        best = max(pool, key=lambda pr: (pr.pr_updated_at or pr.updated_at or "", pr.created_at or "", pr.number))
        return best.head_sha or ""

    # ------------------------------------------------------------------
    # 任务写入 → 运行（WillEnqueueRun）
    # ------------------------------------------------------------------

    def decide_issue(self, session: Session, change: IssueChange) -> Target | dict[str, str] | None:
        """返回派发目标或没有新派发的原因。与运行无关的写入返回 None。"""
        for hook in self.issue_hooks:
            hook(session, change)
        issue = change.issue
        if issue.assignee_type not in (ACTOR_EMPLOYEE, ACTOR_SQUAD) or not issue.assignee_id:
            return None
        current = effective_status(session, issue.space_id, issue.status)
        prev = effective_status(session, issue.space_id, change.prev_status or issue.status)
        if change.is_create or change.assignee_changed:
            source = "assign"
        elif change.dependencies_released and current not in ("backlog", "done", "cancelled"):
            source = "unblock_resolved"
        elif change.status_changed and prev == "backlog" and current not in ("backlog", "done", "cancelled"):
            source = "status"
        else:
            return None
        originator = self.originator(session, change.actor_type, change.actor_id, change.run_id)
        assigned_to = (issue.assignee_type, issue.assignee_id)
        squad_id: str | None = None
        if issue.assignee_type == ACTOR_EMPLOYEE:
            emp = self._space_employee(session, issue.space_id, issue.assignee_id)
        else:
            squad = self._space_squad(session, issue.space_id, issue.assignee_id)
            emp = self._space_employee(session, issue.space_id, squad.leader_id) if squad else None
            squad_id = squad.id if squad else None
        if emp is None:
            return _outcome(*assigned_to, "blocked", "target_unavailable")
        reason = self._gate(session, emp, change.actor_type, change.actor_id, originator)
        if reason:
            return _outcome(*assigned_to, "blocked", reason)
        if current == "backlog":
            return _outcome(*assigned_to, "deferred", "issue_in_backlog")
        if current == "blocked" and unblock_issue_ids(issue.unblock_json):
            return _outcome(*assigned_to, "deferred", "issue_blocked_by_dependencies")
        if (source in ("status", "unblock_resolved") and change.actor_type == ACTOR_EMPLOYEE and change.actor_id == emp.user_id
                and self._is_same_issue_run(session, change.run_id, issue, emp.user_id)):
            return _outcome(*assigned_to, "deferred", "already_active")
        if (squad_id is None and source == "assign" and not change.is_create and not change.entered_handoff_step
                and change.actor_type == ACTOR_EMPLOYEE and change.actor_id == emp.user_id
                and self._has_run(session, issue.id, emp.user_id, UNFINISHED_RUN)):
            return _outcome(*assigned_to, "deferred", "already_active")
        if (source in ("status", "unblock_resolved") or (change.entered_handoff_step and not squad_id)) and issue.id and \
                self._has_run(session, issue.id, emp.user_id, PENDING_RUN,
                             self.review_head_sha(session, issue), squad_id=squad_id):
            return _outcome(*assigned_to, "coalesced", "coalesced")
        return Target(emp, source, squad_id, [assigned_to])

    @staticmethod
    def _is_same_issue_run(session: Session, run_id: str | None, issue: Any, employee_id: str) -> bool:
        run = session.get(tm.TeamRun, run_id) if run_id else None
        return bool(run is not None and run.issue_id == issue.id and run.space_id == issue.space_id
                    and run.employee_id == employee_id)

    def _on_issue_write(self, session: Session, change: IssueChange, suppress_run: bool, outcomes: list[Any]) -> None:
        decision = self.decide_issue(session, change)
        if decision is None:
            return
        if isinstance(decision, dict):
            _log_issue_dispatch_outcome(change.issue.id, decision)
            outcomes.append(decision)
            return
        if suppress_run:
            for kind, target_id in decision.names:
                outcome = _outcome(kind, target_id, "deferred", "run_suppressed")
                _log_issue_dispatch_outcome(change.issue.id, outcome)
                outcomes.append(outcome)
            return
        runs = self.ctx.services.get("runs")
        if runs is None:
            return
        # 工作流的小队交接按进入步骤的这一版任务入队，保留队长处理前一步的排队轮次。
        context: dict[str, Any] = {}
        if head_sha := self.review_head_sha(session, change.issue):
            context["head_sha"] = head_sha
        workflow_step = change.workflow_step
        if change.entered_handoff_step and decision.squad_id:
            workflow_step = change.issue.status
            context["workflow_handoff_revision"] = int(change.issue.revision)
        result = runs.enqueue(
            session, employee_id=decision.employee.user_id, kind="issue", trigger_source=decision.source,
            issue_id=change.issue.id, handoff_note=change.handoff_note, is_leader=decision.squad_id is not None,
            squad_id=decision.squad_id, workflow_step=workflow_step,
            originator_user_id=self.originator(session, change.actor_type, change.actor_id, change.run_id),
            # 第 27 项：数字员工在运行里分配 / 移出 backlog 出来的运行，最终失败时回传给这次运行
            delegated_from_run_id=change.run_id if change.actor_type == ACTOR_EMPLOYEE else None,
            context=context,
        )
        from awb_cp.team.inbox import archive_on_agent_trigger
        archive_on_agent_trigger(session, change.issue, change.actor_type, change.actor_id, result)
        if result.get("reason") == "ssh_disabled":
            # 派单被 SSH 开关拦下：任务时间线留一条，告诉大家这次为什么没启动
            record_activity(session, space_id=change.issue.space_id, issue_id=change.issue.id,
                            actor_type=ACTOR_SYSTEM, actor_id="", action="run_blocked",
                            details={"employee_id": decision.employee.user_id, "reason": "ssh_disabled"})
        for target_type, target_id in decision.names:
            outcome = _outcome(target_type, target_id, result["status"], result["reason"])
            _log_issue_dispatch_outcome(change.issue.id, outcome)
            outcomes.append(outcome)

    def on_issue_created(self, session: Session, issue: tm.TeamIssue, actor_type: str, actor_id: str,
                         suppress_run: bool = False, run_id: str | None = None, outcomes: list[Any] | None = None,
                         **_: Any) -> None:
        change = IssueChange(issue, issue.status, True, False, False, actor_type, actor_id, run_id, issue.project_id)
        self._on_issue_write(session, change, suppress_run, outcomes if outcomes is not None else [])
        if issue.parent_id:
            self.evaluate_child_done(session, issue.parent_id, actor_type, actor_id, run_id, can_wake=False)

    def on_issue_updated(self, session: Session, issue: tm.TeamIssue, prev: dict[str, Any], changes: set[str],
                         actor_type: str, actor_id: str, suppress_run: bool = False, run_id: str | None = None,
                         outcomes: list[Any] | None = None, **_: Any) -> None:
        change = IssueChange(
            issue, prev.get("status") or issue.status, False,
            bool(changes & {"assignee_type", "assignee_id"}), "status" in changes,
            actor_type, actor_id, run_id, issue.project_id,
            dependencies_released=("unblock_json" in changes and bool(unblock_issue_ids(prev.get("unblock_json")))
                                   and not issue.unblock_json),
        )
        self._on_issue_write(session, change, suppress_run, outcomes if outcomes is not None else [])
        previous_status = effective_status(session, issue.space_id, change.prev_status) if change.status_changed else None
        status = effective_status(session, issue.space_id, issue.status) if change.status_changed else None
        closed = change.status_changed and previous_status not in CHILD_DONE_CLOSED and status in CHILD_DONE_CLOSED
        reopened = change.status_changed and previous_status in CHILD_DONE_CLOSED and status not in CHILD_DONE_CLOSED
        # 补建、挂上或重开只更新进度。摘下、换阶段和关闭可完成一个阶段。
        parents: dict[str, bool] = {}
        if closed or reopened or changes & {"parent_id", "stage"}:
            previous_parent = prev.get("parent_id")
            if previous_parent and previous_parent != issue.parent_id:
                parents[previous_parent] = True
            if issue.parent_id:
                parents[issue.parent_id] = previous_parent == issue.parent_id and (closed or "stage" in changes)
        if previous_status == "backlog" and status != "backlog":
            parents[issue.id] = True  # 父任务离开 backlog，放行攒着的阶段完成。
        for parent_id, can_wake in parents.items():
            self.evaluate_child_done(session, parent_id, actor_type, actor_id, run_id, can_wake=can_wake)
        if "status" in changes and issue.parent_id:
            self.on_child_attention(session, issue, prev.get("status") or "", actor_type, actor_id, run_id)

    # ------------------------------------------------------------------
    # 评论 → 运行（computeCommentAgentTriggers）
    # ------------------------------------------------------------------

    def comment_targets(
        self, session: Session, issue: tm.TeamIssue, content: str, parent: tm.TeamComment | None,
        actor_type: str, actor_id: str, *, comment_id: str | None = None, prev_content: str | None = None,
        run_id: str | None = None,
    ) -> tuple[list[Target], list[dict[str, str]]]:
        """返回 (要触发的员工, 显式提及里被挡下的 outcome)。``prev_content`` 给了表示编辑：只认新增的显式提及。"""
        member = session.get(tm.TeamMember, (issue.space_id, actor_id)) if actor_type == ACTOR_MEMBER else None
        if is_note(content) or (member and member.role == ROLE_GUEST):
            return [], []
        mentions = parse_mentions(content)
        if prev_content is not None:
            old = {(m.type, m.id) for m in parse_mentions(prev_content)}
            mentions = [m for m in mentions if (m.type, m.id) not in old and m.type in (ACTOR_EMPLOYEE, ACTOR_SQUAD)]
            if not mentions:
                return [], []
        originator = self.originator(session, actor_type, actor_id, run_id)
        if actor_type == ACTOR_EMPLOYEE and run_id:
            from awb_cp.team.squads import handoff_route, squad_for_member_run

            current_run = session.get(tm.TeamRun, run_id)
            squad = squad_for_member_run(session, issue, current_run)
            if squad and current_run.employee_id == actor_id and squad.collaboration_mode == "direct":
                targets, blocked = self._explicit_targets(session, issue, mentions, actor_type, actor_id, originator, run_id)
                return handoff_route(session, issue, current_run, squad, mentions, targets, blocked, originator, self)
        if any(m.type in (ACTOR_EMPLOYEE, ACTOR_SQUAD) for m in mentions):
            return self._explicit_targets(session, issue, mentions, actor_type, actor_id, originator, run_id)
        if actor_type == ACTOR_MEMBER and any(m.type in ("all", ACTOR_MEMBER) for m in mentions):
            return [], []
        if actor_type != ACTOR_MEMBER:
            for route in self.employee_comment_routes:
                found = route(session, issue, parent, actor_id, run_id)
                if found:
                    return found, []
            return [], []

        def route_to(emp_id: str | None, source: str, squad_id: str | None = None,
                     names: list[tuple[str, str]] | None = None) -> Target | None:
            emp = self._space_employee(session, issue.space_id, emp_id)
            if emp is None or emp.archived_at or self._gate(session, emp, actor_type, actor_id, originator):
                return None
            return Target(emp, source, squad_id, names or [(ACTOR_EMPLOYEE, emp.user_id)])

        if parent is not None and parent.author_type == ACTOR_EMPLOYEE and not parent.deleted_at:
            target = route_to(parent.author_id, "thread_parent", self._leader_role(session, issue, parent))
            return ([target] if target else []), []
        if parent is not None:
            root = session.get(tm.TeamComment, parent.thread_root_id)
            if root is not None and root.author_type == ACTOR_MEMBER:
                for m in parse_mentions(root.content):
                    if m.type == ACTOR_EMPLOYEE:
                        target = route_to(m.id, "conversation_continuation")
                        return ([target] if target else []), []
                    if m.type == ACTOR_SQUAD:
                        squad = self._space_squad(session, issue.space_id, m.id)
                        target = route_to(squad.leader_id, "conversation_continuation", squad.id) if squad else None
                        return ([target] if target else []), []
                if comment_id != root.id:
                    owners = self._root_owners(session, issue.id, root.id)
                    if owners:
                        found = [t for t in (route_to(e, "conversation_continuation", s) for e, s in owners) if t]
                        return found, []
            if parent.author_type == ACTOR_MEMBER or parent.deleted_at:
                return [], []  # 人与人之间的回复不走负责人兜底
        if issue.assignee_type == ACTOR_EMPLOYEE:
            target = route_to(issue.assignee_id, "issue_assignee")
            return ([target] if target else []), []
        if issue.assignee_type == ACTOR_SQUAD:
            squad = self._space_squad(session, issue.space_id, issue.assignee_id)
            target = route_to(squad.leader_id, "issue_assignee", squad.id, [(ACTOR_SQUAD, squad.id)]) if squad else None
            return ([target] if target else []), []
        return [], []

    def _explicit_targets(
        self, session: Session, issue: tm.TeamIssue, mentions: list[Any], actor_type: str, actor_id: str,
        originator: str | None, run_id: str | None,
    ) -> tuple[list[Target], list[dict[str, str]]]:
        targets: dict[str, Target] = {}
        blocked: list[dict[str, str]] = []
        assigned_squad = self._space_squad(session, issue.space_id, issue.assignee_id) \
            if issue.assignee_type == ACTOR_SQUAD else None
        for m in mentions:
            if m.type == ACTOR_SQUAD:
                squad = self._space_squad(session, issue.space_id, m.id)
                emp = self._space_employee(session, issue.space_id, squad.leader_id) if squad else None
                if emp is None:
                    blocked.append(_outcome(ACTOR_SQUAD, m.id, "blocked", "target_unavailable"))
                    continue
                if actor_type == ACTOR_EMPLOYEE and actor_id == emp.user_id:
                    # leader @ 自己的小队不再唤醒自己
                    active = self._has_run(session, issue.id, emp.user_id, UNFINISHED_RUN)
                    blocked.append(_outcome(ACTOR_SQUAD, m.id, *(("deferred", "already_active") if active
                                                                 else ("blocked", "self_trigger_suppressed"))))
                    continue
                source, squad_id = "mention_squad_leader", squad.id
            elif m.type == ACTOR_EMPLOYEE:
                emp = self._space_employee(session, issue.space_id, m.id)
                if emp is None:
                    blocked.append(_outcome(ACTOR_EMPLOYEE, m.id, "blocked", "invocation_not_allowed"))
                    continue
                source = "mention"
                squad_id = assigned_squad.id if assigned_squad and assigned_squad.leader_id == emp.user_id else None
            else:
                continue
            reason = self._gate(session, emp, actor_type, actor_id, originator)
            if reason:
                blocked.append(_outcome(m.type, m.id, "blocked", reason))
                continue
            if (m.type == ACTOR_EMPLOYEE and actor_type == ACTOR_EMPLOYEE and actor_id == emp.user_id
                    and self._is_same_issue_run(session, run_id, issue, emp.user_id)):
                active = self._has_run(session, issue.id, emp.user_id, UNFINISHED_RUN, squad_id=squad_id)
                status, reason = ("deferred", "already_active") if active else ("blocked", "self_trigger_suppressed")
                blocked.append(_outcome(m.type, m.id, status, reason))
                continue
            existing = targets.get(emp.user_id)
            if existing is None:
                targets[emp.user_id] = Target(emp, source, squad_id, [(m.type, m.id)])
                continue
            existing.names.append((m.type, m.id))
            if squad_id and existing.squad_id is None:  # @小队 把同一员工的普通 @ 升级成 leader 运行
                existing.source, existing.squad_id = source, squad_id
        return list(targets.values()), blocked

    @staticmethod
    def _leader_role(session: Session, issue: tm.TeamIssue, parent: tm.TeamComment) -> str | None:
        """回复 leader 以 leader 身份发的评论，继续以 leader 身份跑（squadLeaderRoleOfAuthoringTask）。"""
        run = session.get(tm.TeamRun, parent.source_run_id) if parent.source_run_id else None
        if run is None or not run.is_leader or not run.squad_id:
            return None
        squad = session.get(tm.TeamSquad, run.squad_id)
        if squad is None or squad.archived_at or squad.space_id != issue.space_id or squad.leader_id != parent.author_id:
            return None
        return squad.id

    @staticmethod
    def _root_owners(session: Session, issue_id: str, root_id: str) -> list[tuple[str, str | None]]:
        """曾以该根为触发跑过的员工（含插话已送达、含根被合并进排队运行的），每人取最近一次、优先带小队的（ListConversationRootOwners）。"""
        steered = select(tm.TeamRunSupplement.run_id).where(
            tm.TeamRunSupplement.comment_id == root_id, tm.TeamRunSupplement.status == "delivered")
        steered_ids = set(session.scalars(steered))
        # coalesced_comment_ids_json 是 JSON 列，按 Python 判断，不依赖各数据库的 JSON 包含语法
        rows = session.execute(
            select(tm.TeamRun)
            .where(tm.TeamRun.issue_id == issue_id)
            .order_by(tm.TeamRun.created_at.desc())
        ).scalars().all()
        owners: dict[str, str | None] = {}
        for run in rows:
            if run.id not in steered_ids and not run.covers_comment(root_id):
                continue
            emp_id, squad_id = run.employee_id, run.squad_id
            if emp_id not in owners or (owners[emp_id] is None and squad_id):
                owners[emp_id] = owners.get(emp_id) or squad_id
        return list(owners.items())

    @staticmethod
    def platform_comment(comment: tm.TeamComment) -> bool:
        """平台写的评论不路由（Multica 只有评论接口路由，服务层写的系统评论、运行失败的报错都不起运行）：
        系统作者（委派失败回传等，第 27 项定向派发），或运行失败时以数字员工名义留的 ``system`` 类报错。"""
        return comment.author_type == ACTOR_SYSTEM or comment.type == "system"

    def on_comment_created(
        self, session: Session, comment: tm.TeamComment, issue: tm.TeamIssue, actor_type: str, actor_id: str,
        suppress_employee_ids: list[str] | None = None, steer_run_ids: list[str] | None = None,
        run_id: str | None = None, outcomes: list[Any] | None = None, steer_allowed: bool = True, **_: Any,
    ) -> None:
        """``steer_allowed=False``（带附件）时任何人的评论都不插话，只排运行。"""
        if self.platform_comment(comment):
            return
        parent = session.get(tm.TeamComment, comment.parent_id) if comment.parent_id else None
        run_id = run_id or comment.source_run_id
        targets, blocked = self.comment_targets(session, issue, comment.content, parent, actor_type, actor_id,
                                                comment_id=comment.id, run_id=run_id)
        steer = list(steer_run_ids or []) if actor_type == ACTOR_MEMBER else []
        if actor_type == ACTOR_EMPLOYEE and run_id:
            from awb_cp.team.squads import leader_squad, squad_for_member_run

            author_run = session.get(tm.TeamRun, run_id)
            if author_run and author_run.employee_id == actor_id and author_run.issue_id == issue.id:
                squad = leader_squad(session, author_run)
                if squad and issue.assignee_type == ACTOR_SQUAD and issue.assignee_id == squad.id and squad.collaboration_mode == "direct":
                    for target in targets:
                        if session.get(tm.TeamSquadMember, (squad.id, ACTOR_EMPLOYEE, target.employee.user_id)):
                            target.handoff_squad_id, target.handoff_reason = squad.id, "leader_dispatch"
                elif not targets and not blocked and (squad := squad_for_member_run(session, issue, author_run)) and squad.collaboration_mode == "direct":
                    human = next((m for m in parse_mentions(comment.content) if m.type == ACTOR_MEMBER), None)
                    if human and member_role(session, issue.space_id, human.id):
                        record_activity(session, space_id=issue.space_id, issue_id=issue.id, actor_type=actor_type,
                                        actor_id=actor_id, action="squad_member_handoff",
                                        details={"squad_id": squad.id, "to": human.id, "target_type": ACTOR_MEMBER,
                                                 "reason": "human", "comment_id": comment.id, "run_id": author_run.id})
        self._fire(session, issue, comment, targets, blocked, actor_type, actor_id, run_id,
                   set(suppress_employee_ids or []), steer, outcomes if outcomes is not None else [],
                   steer_by_employee=steer_allowed and actor_type == ACTOR_EMPLOYEE)

    def on_comment_updated(
        self, session: Session, comment: tm.TeamComment, issue: tm.TeamIssue, prev_content: str,
        actor_type: str, actor_id: str, run_id: str | None = None, outcomes: list[Any] | None = None, **_: Any,
    ) -> None:
        if self.platform_comment(comment):
            return
        parent = session.get(tm.TeamComment, comment.parent_id) if comment.parent_id else None
        # 新加的 @ 按这次编辑的运行判断权限和自提及。评论仍保留其首次发表的运行，供查看原执行记录。
        editor_run = session.get(tm.TeamRun, run_id) if run_id and actor_type == ACTOR_EMPLOYEE else None
        if (editor_run is None or (editor_run.space_id, editor_run.employee_id) != (issue.space_id, actor_id)
                or (comment.author_type, comment.author_id) != (actor_type, actor_id)):
            run_id = None
        targets, blocked = self.comment_targets(session, issue, comment.content, parent, actor_type, actor_id,
                                                comment_id=comment.id, prev_content=prev_content, run_id=run_id)
        self._fire(session, issue, comment, targets, blocked, actor_type, actor_id, run_id,
                   set(comment.suppressed_employee_ids_json or []), [], outcomes if outcomes is not None else [])

    @staticmethod
    def _steerable_run(session: Session, issue: tm.TeamIssue, target: Target, actor_id: str) -> tm.TeamRun | None:
        """员工 @ 员工时，被 @ 的那个员工正在这个任务上跑的一轮；没有就返回 None（走排队）。
        只给被显式 @ 的员工插（不给隐式路由的负责人），不插给自己；这一轮总共收过 10 条、这个员工在这一轮已经插过 3 条，就不插。"""
        if target.source not in ("mention", "mention_squad_leader") or target.employee.user_id == actor_id:
            return None
        # ponytail: 没加行锁，两个员工同一瞬间插同一轮可能多插一条；超限到这种程度再加 SELECT FOR UPDATE。
        query = select(tm.TeamRun).where(
            tm.TeamRun.issue_id == issue.id, tm.TeamRun.employee_id == target.employee.user_id,
            tm.TeamRun.status == "running",
        )
        if target.squad_id:
            query = query.where(tm.TeamRun.is_leader.is_(True), tm.TeamRun.squad_id == target.squad_id)
        run = session.scalars(query.order_by(tm.TeamRun.created_at.desc())).first()
        if run is None:
            return None
        received = session.scalars(select(tm.TeamRunSupplement).where(tm.TeamRunSupplement.run_id == run.id)).all()
        if len(received) >= STEER_TURN_CAP or sum(1 for s in received if s.author_id == actor_id) >= STEER_EMPLOYEE_TURN_CAP:
            return None
        return run

    def _notice_denied(self, session: Session, issue: tm.TeamIssue, comment: tm.TeamComment,
                       blocked: list[dict[str, str]]) -> None:
        """显式 @ 因权限或目标不可用被挡，在评论下留一条系统回复。"""
        reasons = {"invocation_not_allowed": "目标不存在或没有权限", "target_unavailable": "目标当前不可用"}
        denied = [b for b in blocked if b["reason_code"] in reasons]
        comments = self.ctx.services.get("comments")
        if not denied or comments is None:
            return
        # 名字只取作者写的标签，不去查对方的名字（那样会泄露对方的信息）
        labels = {(m.type, m.id): m.label for m in parse_mentions(comment.content)}
        lines = "".join(f"\n- **{labels.get((b['target_type'], b['target_id']), b['target_id'])}**：{reasons[b['reason_code']]}"
                        for b in denied)
        comments.create_comment(
            session, self.ctx, issue_id=issue.id, actor_type=ACTOR_SYSTEM, actor_id="", type="system",
            parent_id=comment.id, content=f"以下 @ 没有触发：{lines}")

    @staticmethod
    def hop_limited(session: Session, run_id: str | None) -> bool:
        """``run_id`` 这次运行已经是数字员工之间连续第 MAX_AGENT_HOPS 次互相叫醒：人发起的运行没有
        ``delegated_from_run_id``，链从那里断开重新数。"""
        hops = 0
        run = session.get(tm.TeamRun, run_id) if run_id else None
        while run is not None and run.delegated_from_run_id:
            hops += 1
            if hops >= MAX_AGENT_HOPS:
                return True
            run = session.get(tm.TeamRun, run.delegated_from_run_id)
        return False

    def _notice_hop_limit(self, session: Session, issue: tm.TeamIssue, comment: tm.TeamComment,
                          run_id: str | None) -> None:
        """在被挡下的评论下留一条系统回复，推这条链发起人的收件箱。同一运行只留一次。"""
        comments = self.ctx.services.get("comments")
        if comments is None or session.scalar(select(tm.TeamComment.id).where(
                tm.TeamComment.issue_id == issue.id, tm.TeamComment.author_type == ACTOR_SYSTEM,
                tm.TeamComment.type == "system", tm.TeamComment.source_run_id == run_id).limit(1)):
            return
        content = (f"数字员工之间已经连续互相叫醒了 {MAX_AGENT_HOPS} 次，中间没有人参与，这条评论里的 @ 没有再触发。"
                   "需要继续的话，请人来评论或 @ 相关的数字员工。")
        comments.create_comment(session, self.ctx, issue_id=issue.id, actor_type=ACTOR_SYSTEM, actor_id="",
                                type="system", parent_id=comment.id, content=content, run_id=run_id)
        run = session.get(tm.TeamRun, run_id) if run_id else None
        inbox = self.ctx.services.get("inbox")
        if inbox is not None and run is not None and run.originator_user_id:
            inbox.notify(session, space_id=issue.space_id, recipient_id=run.originator_user_id, type="agent_hop_limit",
                         issue_id=issue.id, title=issue.title, body=content, severity="action_required",
                         actor_type=ACTOR_SYSTEM, actor_id="", details={"run_id": run.id, "max_hops": MAX_AGENT_HOPS})

    def _fire(
        self, session: Session, issue: tm.TeamIssue, comment: tm.TeamComment, targets: list[Target],
        blocked: list[dict[str, str]], actor_type: str, actor_id: str, run_id: str | None,
        suppressed: set[str], steer_run_ids: list[str], outcomes: list[Any], steer_by_employee: bool = False,
    ) -> None:
        outcomes.extend(blocked)
        self._notice_denied(session, issue, comment, blocked)
        runs = self.ctx.services.get("runs")
        if runs is None:
            return
        originator = self.originator(session, actor_type, actor_id, run_id)
        hop_limited = actor_type == ACTOR_EMPLOYEE and bool(targets) and self.hop_limited(session, run_id)
        if hop_limited and any(t.source != "squad_handoff_return" for t in targets):
            self._notice_hop_limit(session, issue, comment, run_id)
        for target in targets:
            emp_id = target.employee.user_id
            if emp_id in suppressed:
                continue
            if hop_limited and target.source != "squad_handoff_return":
                for target_type, target_id in target.names:
                    outcomes.append(_outcome(target_type, target_id, "blocked", HOP_LIMIT_REASON))
                continue
            result = None
            for sid in steer_run_ids:
                run = session.get(tm.TeamRun, sid)
                if run is not None and run.employee_id == emp_id and run.issue_id == issue.id \
                        and run.status == "running" \
                        and (not target.squad_id or (run.is_leader and run.squad_id == target.squad_id)) \
                        and runs.steer(session, run, comment, actor_id) is not None:
                    result = {"status": "steered", "reason": "steered"}
                    break
            if result is None and steer_by_employee:
                run = self._steerable_run(session, issue, target, actor_id)
                if run is not None and runs.steer(session, run, comment, actor_id) is not None:
                    result = {"status": "steered", "reason": "steered"}
            if result is None:
                result = runs.enqueue(
                    session, employee_id=emp_id, kind="issue", trigger_source=target.source, issue_id=issue.id,
                    trigger_comment_id=comment.id, is_leader=target.squad_id is not None, squad_id=target.squad_id,
                    originator_user_id=originator,
                    context={"handoff_squad_id": target.handoff_squad_id} if target.handoff_reason == "direct" else None,
                    handoff_note=("Review this squad handoff: " + target.handoff_reason
                                  if target.source == "squad_handoff_return" and target.handoff_reason else ""),
                    delegated_from_run_id=run_id if actor_type == ACTOR_EMPLOYEE else None,
                )
            if target.handoff_reason and result["status"] in ("queued", "coalesced", "deferred", "steered"):
                activity = tm.TeamActivity
                recorded = session.scalar(select(activity.id).where(
                    activity.issue_id == issue.id, activity.action == "squad_member_handoff",
                    activity.details_json["comment_id"].as_string() == comment.id,
                    activity.details_json["to"].as_string() == emp_id,
                    activity.details_json["reason"].as_string() == target.handoff_reason,
                ).limit(1))
                if not recorded:
                    record_activity(session, space_id=issue.space_id, issue_id=issue.id, actor_type=actor_type,
                                    actor_id=actor_id, action="squad_member_handoff",
                                    details={"squad_id": target.handoff_squad_id, "to": emp_id,
                                             "reason": target.handoff_reason, "comment_id": comment.id,
                                             "round": target.handoff_round, "run_id": run_id})
            from awb_cp.team.inbox import archive_on_agent_trigger
            archive_on_agent_trigger(session, issue, actor_type, actor_id, result)
            for target_type, target_id in target.names:
                outcomes.append(_outcome(target_type, target_id, result["status"], result["reason"]))

    # ------------------------------------------------------------------
    # 预览（与写入路径同一份判定，无副作用）
    # ------------------------------------------------------------------

    def preview_comment(
        self, session: Session, issue: tm.TeamIssue, content: str, parent_id: str | None, actor: tuple[str, str],
        *, editing_comment_id: str | None = None, run_id: str | None = None,
    ) -> dict[str, Any]:
        editing = session.get(tm.TeamComment, editing_comment_id) if editing_comment_id else None
        if editing_comment_id and (editing is None or editing.issue_id != issue.id or editing.deleted_at):
            raise TeamError("invalid editing comment", "team_comment_invalid")
        if editing is not None:
            if parent_id and parent_id != editing.parent_id:
                raise TeamError("parent_id does not match editing comment", "team_comment_invalid")
            parent_id = editing.parent_id
        parent = session.get(tm.TeamComment, parent_id) if parent_id else None
        if parent_id and (parent is None or parent.issue_id != issue.id):
            raise TeamError("invalid parent comment", "team_comment_parent_invalid")
        if not (content or "").strip():
            return {"employees": [], "blocked": []}
        targets, blocked = self.comment_targets(
            session, issue, content, parent, actor[0], actor[1], comment_id=editing.id if editing else None,
            prev_content=editing.content if editing else None, run_id=run_id,
        )
        return {
            "employees": [{"id": t.employee.user_id, "name": t.employee.name,
                           "source": t.source, "reason": REASONS.get(t.source, "")} for t in targets],
            "blocked": [b for b in blocked if b["status"] == "blocked"],
        }

    def preview_issue(
        self, session: Session, space_id: str, issue_ids: list[str], changes: dict[str, Any], actor: tuple[str, str],
        *, run_id: str | None = None,
    ) -> dict[str, Any]:
        if len(issue_ids) > MAX_PREVIEW_ISSUES:
            raise TeamError("too many issue_ids", "team_invalid")
        new_type, new_id_ = changes.get("assignee_type") or None, changes.get("assignee_id") or None
        has_assignee = bool(new_type and new_id_)
        status = changes.get("status") or None
        unblock = changes.get("unblock")
        if unblock is not None and not isinstance(unblock, dict):
            raise TeamError("unblock must be an object", "team_issue_invalid")
        if unblock is not None:
            unblock = {"issue_id": unblock.get("issue_id"), "issue_ids": unblock.get("issue_ids") or []}
        out: list[dict[str, str]] = []

        def add(post: Any, change: IssueChange) -> None:
            decision = self.decide_issue(session, change)
            if isinstance(decision, Target):
                out.append({"issue_id": post.id or "", "employee_id": decision.employee.user_id,
                            "source": decision.source})

        if changes.get("is_create"):
            post = SimpleNamespace(id=None, space_id=space_id, status=status or "todo",
                                   assignee_type=new_type if has_assignee else None,
                                   assignee_id=new_id_ if has_assignee else None, project_id=changes.get("project_id"),
                                   unblock_json=unblock)
            add(post, IssueChange(post, post.status, True, False, False, actor[0], actor[1], run_id,
                                  post.project_id, preview=True))
        else:
            for issue_id in issue_ids:
                loaded = session.get(tm.TeamIssue, issue_id)
                if loaded is None or loaded.space_id != space_id:
                    continue
                post = SimpleNamespace(id=loaded.id, space_id=space_id, status=status or loaded.status,
                                       assignee_type=new_type if has_assignee else loaded.assignee_type,
                                       assignee_id=new_id_ if has_assignee else loaded.assignee_id,
                                       project_id=loaded.project_id,
                                       unblock_json=unblock if "unblock" in changes else loaded.unblock_json)
                add(post, IssueChange(
                    post, loaded.status, False,
                    has_assignee and (loaded.assignee_type, loaded.assignee_id) != (new_type, new_id_),
                    bool(status) and status != loaded.status, actor[0], actor[1], run_id, loaded.project_id,
                    preview=True,
                ))
        return {"triggers": out, "total_count": len(out)}

    # ------------------------------------------------------------------
    # 子任务阶段完成唤醒父任务负责人（系统规则 child_done）
    # ------------------------------------------------------------------

    @staticmethod
    def _new_child_done_rule(session: Session, parent: tm.TeamIssue) -> tm.TeamWakeup:
        now = iso()
        rule = tm.TeamWakeup(
            id=new_id("twk"), space_id=parent.space_id, issue_id=parent.id, instruction="", kind="event",
            mode="continuous", event_types_json=["children.changed"], timezone="UTC",
            condition_json=dict(CHILD_DONE_CONDITION), condition_state="", enabled=True,
            system_rule=CHILD_DONE, fire_count=0, revision=1, created_at=now, updated_at=now,
        )
        session.add(rule)
        session.flush()
        return rule

    def evaluate_child_done(self, session: Session, parent_id: str, actor_type: str, actor_id: str,
                            run_id: str | None, *, can_wake: bool) -> str | None:
        """重算父任务进度；能完成阶段的变化才派发新的进度。"""
        parent = session.get(tm.TeamIssue, parent_id, with_for_update=True, populate_existing=True)
        if parent is None:
            return None
        parent_status = effective_status(session, parent.space_id, parent.status)
        if parent_status in ("done", "cancelled", "backlog"):
            return None  # 父任务关闭：不唤醒；backlog：攒着，离开 backlog 时再算
        # 写入方都先锁空间。MySQL 的普通读仍会沿用旧快照，进度和规则要用当前读。
        children = [(stage, effective_status(session, parent.space_id, status)) for stage, status in session.execute(
            select(tm.TeamIssue.stage, tm.TeamIssue.status).where(tm.TeamIssue.parent_id == parent.id).with_for_update())]
        met, fingerprint, observed = stage_progress(children)
        rule = session.scalar(select(tm.TeamWakeup).where(tm.TeamWakeup.issue_id == parent.id,
                                                          tm.TeamWakeup.system_rule == CHILD_DONE).with_for_update()
                              .execution_options(populate_existing=True))
        if not met:
            if rule is not None:
                rule.condition_state = ""
            return None
        rule = rule or self._new_child_done_rule(session, parent)
        if fingerprint == rule.condition_state:
            return None
        rule.condition_state = fingerprint
        rule.updated_at = iso()
        if not can_wake:
            return None
        space = session.get(tm.TeamSpace, parent.space_id)
        settings = (space.settings_json if space else None) or {}
        if settings.get("system_wakeup_child_done") is False or not rule.enabled:
            return None
        return self._dispatch_child_done(session, parent, rule, settings, fingerprint, observed,
                                         actor_type, actor_id, run_id)

    def _dispatch_child_done(
        self, session: Session, parent: tm.TeamIssue, rule: tm.TeamWakeup, settings: dict[str, Any],
        fingerprint: str, observed: dict[str, Any], actor_type: str, actor_id: str, run_id: str | None,
    ) -> str:
        facts: dict[str, Any] = {"rule": CHILD_DONE, "total": observed["total"]}
        if not observed.get("all") and observed.get("stage") is not None:
            facts["stage"] = observed["stage"]
            facts["total"] = next(s["total"] for s in observed["stages"] if s["stage"] == observed["stage"])
        outcome = "none"
        emp: tm.TeamEmployee | None = None
        squad_id: str | None = None
        if parent.assignee_type and parent.assignee_id:
            facts["target_type"], facts["target_id"] = parent.assignee_type, parent.assignee_id
        if parent.assignee_type == ACTOR_EMPLOYEE:
            emp = self._space_employee(session, parent.space_id, parent.assignee_id)
        elif parent.assignee_type == ACTOR_SQUAD:
            squad = self._space_squad(session, parent.space_id, parent.assignee_id)
            if squad is not None:
                emp, squad_id = self._space_employee(session, parent.space_id, squad.leader_id), squad.id
        elif parent.assignee_type == ACTOR_MEMBER:
            inbox = self.ctx.services.get("inbox")
            if inbox is not None:
                inbox.notify(session, space_id=parent.space_id, recipient_id=parent.assignee_id, type="children_done",
                             issue_id=parent.id, title=parent.title, actor_type=ACTOR_SYSTEM, actor_id="",
                             details=dict(facts))
                outcome = "notified"
        if emp is not None:
            owner = session.get(cm.User, emp.owner_id)
            if emp.archived_at or owner is None or not owner.active:
                emp = None
        runs = self.ctx.services.get("runs")
        if emp is not None and runs is not None:
            own = session.get(tm.TeamRun, run_id) if run_id else None
            if (actor_type == ACTOR_EMPLOYEE and actor_id == emp.user_id and own is not None
                    and own.issue_id == parent.id and own.status not in TERMINAL_RUN):
                outcome = "acknowledged"  # 它自己在父任务上的运行关掉了这一阶段：不再起第二次
            else:
                instruction = (rule.instruction or "").strip() or \
                    str(settings.get("system_wakeup_child_done_instruction") or "").strip() or CHILD_DONE_INSTRUCTION
                evidence = {"condition": CHILD_DONE_CONDITION, "observed": observed, "observed_at": iso()}
                note = (f"Wakeup {rule.id} triggered. Instruction:\n{instruction}\n"
                        "Trigger facts (read current state before deciding what to do):\n"
                        f"condition.met {json.dumps(evidence, sort_keys=True, separators=(',', ':'))}\n")
                result = runs.enqueue(
                    session, employee_id=emp.user_id, kind="issue", trigger_source=CHILD_DONE, issue_id=parent.id,
                    handoff_note=note, is_leader=squad_id is not None, squad_id=squad_id,
                    context={"wakeup_id": rule.id, "wakeup_system": CHILD_DONE, "fingerprint": fingerprint,
                             "trigger_summary": "Wakeup: sub-issues closed"},
                    originator_user_id=self.originator(session, actor_type, actor_id, run_id),
                )
                if result.get("run_id"):
                    outcome, facts["run_id"] = "woke", result["run_id"]
                    rule.fire_count = int(rule.fire_count or 0) + 1
                    rule.last_run_id = result["run_id"]
        facts["outcome"] = outcome
        record_activity(session, space_id=parent.space_id, issue_id=parent.id, actor_type=ACTOR_SYSTEM, actor_id="",
                        action="wakeup_triggered", details=facts)
        return outcome

    # ------------------------------------------------------------------
    # 子任务等审核 / 卡住 → 叫醒父任务负责人（ADR-0026 第 33 项）
    # ------------------------------------------------------------------

    def on_child_attention(self, session: Session, child: tm.TeamIssue, prev_status: str, actor_type: str,
                           actor_id: str, run_id: str | None) -> str | None:
        """返回 woke，没触发返回 None。父任务负责人自己改的子任务状态不叫它。"""
        status = effective_status(session, child.space_id, child.status)
        if status not in CHILD_ATTENTION_STATUSES or effective_status(session, child.space_id, prev_status) == status:
            return None
        parent = session.get(tm.TeamIssue, child.parent_id)
        if parent is None or effective_status(session, parent.space_id, parent.status) in ("done", "cancelled", "backlog"):
            return None
        from awb_cp.team.issues import identifier
        facts = {"rule": CHILD_ATTENTION, "child_id": child.id, "child_identifier": identifier(session, child),
                 "child_title": child.title, "status": status}
        squad_id = None
        if parent.assignee_type == ACTOR_EMPLOYEE:
            emp = self._space_employee(session, parent.space_id, parent.assignee_id)
        elif parent.assignee_type == ACTOR_SQUAD:
            squad = self._space_squad(session, parent.space_id, parent.assignee_id)
            emp = self._space_employee(session, parent.space_id, squad.leader_id) if squad else None
            squad_id = squad.id if squad else None
        else:
            return None  # 负责人是人：子任务的状态通知已经冒泡到父任务的订阅者（inbox PARENT_BUBBLE）
        owner = session.get(cm.User, emp.owner_id) if emp is not None else None
        if emp is None or emp.archived_at or owner is None or not owner.active:
            return None
        if actor_type == ACTOR_EMPLOYEE and actor_id == emp.user_id:
            return None
        if status == "blocked" and (child.unblock_json or {}).get("owner_id") == emp.user_id:
            return None  # 标阻塞时点名要它来解（第 30 项），已经在子任务上叫醒过它
        runs = self.ctx.services.get("runs")
        if runs is None:
            return None
        result = runs.enqueue(
            session, employee_id=emp.user_id, kind="issue", trigger_source=CHILD_ATTENTION, issue_id=parent.id,
            handoff_note=CHILD_ATTENTION_NOTE.format(child=facts["child_identifier"], title=child.title, status=status),
            is_leader=squad_id is not None, squad_id=squad_id,
            context={"trigger_summary": f"Sub-issue {facts['child_identifier']} is {status}"},
            originator_user_id=self.originator(session, actor_type, actor_id, run_id),
        )
        if not result.get("run_id"):
            return None
        facts["run_id"] = result["run_id"]
        outcome = "woke"
        facts["outcome"] = outcome
        record_activity(session, space_id=parent.space_id, issue_id=parent.id, actor_type=ACTOR_SYSTEM, actor_id="",
                        action=CHILD_ATTENTION, details=facts)
        return outcome


def register(router: APIRouter, ctx: TeamContext) -> None:
    service = TriggerService(ctx)
    ctx.services["triggers"] = service
    ctx.bus.on("issue.created", service.on_issue_created)
    ctx.bus.on("issue.updated", service.on_issue_updated)
    ctx.bus.on("comment.created", service.on_comment_created)
    ctx.bus.on("comment.updated", service.on_comment_updated)
    current_user = user_dependency(ctx)

    @router.post("/v1/issues/{issue_id}/comments/trigger-preview")
    def preview_comment(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            issue, _ = ctx.services["issues"].load_issue_for_user(session, issue_id, user["id"])
            return ok(service.preview_comment(
                session, issue, str(body.get("content") or ""), body.get("parent_id") or None,
                (ACTOR_MEMBER, user["id"]), editing_comment_id=body.get("editing_comment_id") or None,
            ))

    @router.post("/v1/spaces/{space_id}/issues/trigger-preview")
    def preview_issue(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            ids = body.get("issue_ids") or []
            if not isinstance(ids, list):
                raise TeamError("issue_ids must be a list", "team_invalid")
            return ok(service.preview_issue(session, space_id, [str(i) for i in ids], body,
                                            (ACTOR_MEMBER, user["id"])))
