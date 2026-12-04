"""Durable reminders and follow-ups scoped to the conversation that asked."""
from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.orm import Session

from awb_cp.team import models as tm, project_access as access
from awb_cp.team.chat import TERMINAL, _channel_binding, _publish_chat, _str, _user_messages_of, own_chat, require_chat_writable
from awb_cp.team.core import (
    RunIdentity, TeamConflict, TeamContext, TeamError, TeamForbidden, TeamNotFound, can_view_employee,
    deadline_delay, iso, new_id, now_dt, ok, parse_iso, require_member, user_dependency, wake_job,
)
from awb_cp.team.runs import will_retry
from awb_cp.team.statuses import effective_status, status_category
from awb_cp.team.vcs import require_pull_request

POLL_SECONDS = 30
MIN_CHECK_SECONDS = 600
MAX_REMINDER_SECONDS = 30 * 86400
MAX_WAIT_SECONDS = 7 * 86400
MAX_CHECKS = 100
MAX_PER_CHAT = 10
MAX_PER_REQUESTER = 50
STATES = {"done", "ended", "in_review", "blocked"}
log = logging.getLogger("awb.cp.team.chat_wakeups")


def _invalid(message: str) -> TeamError:
    return TeamError(message, "team_chat_wakeup_invalid")


def _time(value: Any, name: str) -> datetime:
    try:
        parsed = parse_iso(value) if isinstance(value, str) and value else None
    except ValueError:
        parsed = None
    if parsed is None or parsed.tzinfo is None:
        raise _invalid(f"{name} must be an ISO 8601 date and time")
    return parsed


def _seconds(value: Any, name: str, lo: int, hi: int) -> int:
    if type(value) is not int or not lo <= value <= hi:
        raise _invalid(f"{name} must be between {lo} and {hi} seconds")
    return value


def _schedule(args: dict[str, Any], now: datetime) -> tuple[str, str, str, int | None]:
    choices = sum(args.get(k) is not None for k in ("condition", "at", "after_seconds", "interval_seconds"))
    if choices != 1:
        raise _invalid("choose a condition, a reminder time or a check interval")
    has_deadline = args.get("expires_at") is not None or args.get("expires_in_seconds") is not None
    if args.get("at") is not None or args.get("after_seconds") is not None:
        if has_deadline:
            raise _invalid("a reminder ends when it fires")
        when = (_time(args["at"], "at") if args.get("at") is not None else now + timedelta(seconds=_seconds(
            args["after_seconds"], "after_seconds", 1, MAX_REMINDER_SECONDS)))
        if not now < when <= now + timedelta(seconds=MAX_REMINDER_SECONDS):
            raise _invalid("the reminder must be in the next 30 days")
        return "time", iso(when), iso(when), None
    if args.get("expires_at") is not None and args.get("expires_in_seconds") is not None:
        raise _invalid("choose an expiry time or duration")
    deadline = (_time(args["expires_at"], "expires_at") if args.get("expires_at") is not None else
                now + timedelta(seconds=_seconds(args.get("expires_in_seconds", 86400),
                                                 "expires_in_seconds", 1, MAX_WAIT_SECONDS)))
    if not now < deadline <= now + timedelta(seconds=MAX_WAIT_SECONDS):
        raise _invalid("the deadline must be in the next 7 days")
    if args.get("condition") is not None:
        return "condition", iso(now), iso(deadline), None
    interval = _seconds(args["interval_seconds"], "interval_seconds", MIN_CHECK_SECONDS, MAX_WAIT_SECONDS)
    if (deadline - now).total_seconds() // interval > MAX_CHECKS:
        raise _invalid("a wakeup can run at most 100 checks")
    return "check", iso(min(now + timedelta(seconds=interval), deadline)), iso(deadline), interval


def _watched_run(session: Session, chat: tm.TeamChat, requester: str, run_id: str,
                 principals: access.Principals) -> tm.TeamRun | None:
    run = session.get(tm.TeamRun, run_id)
    if run is None:
        return None
    target = session.get(tm.TeamChat, run.chat_id) if run.chat_id else None
    employee = session.get(tm.TeamEmployee, run.employee_id)
    if (run.space_id != chat.space_id or (employee is not None and not can_view_employee(session, employee, requester))
            or (run.chat_id and (target is None or (target.id != chat.id and target.user_id != requester)))):
        raise TeamNotFound("run not found", "team_run_not_found")
    access.require_run(session, run, principals)
    return run


def _normalize(session: Session, ctx: TeamContext, chat: tm.TeamChat, ident: RunIdentity,
               value: Any, now: datetime) -> dict[str, Any]:
    from awb_cp.team.tools import _issue

    if not isinstance(value, dict):
        raise _invalid("condition must be an object")
    principals = access.for_identity(session, ident)
    kind = value.get("type")
    if kind == "run":
        run_id = _str(value.get("run_id"), "run_id", 64, required=True)
        if _watched_run(session, chat, ident.originator_user_id or "", run_id, principals) is None or run_id == ident.run_id:
            raise _invalid("choose a known run other than the current run")
        return {"type": kind, "run_id": run_id}
    if kind == "pull_request":
        repo = _str(value.get("repo"), "repo", 512, required=True)
        number = _seconds(value.get("number"), "number", 1, 2**31 - 1)
        event = value.get("event")
        if event not in ("merged", "closed", "checks_finished"):
            raise _invalid("event must be merged, closed or checks_finished")
        pr = session.scalars(select(tm.TeamPullRequest).where(
            tm.TeamPullRequest.space_id == chat.space_id, tm.TeamPullRequest.repo == repo,
            tm.TeamPullRequest.number == number,
        ).order_by(tm.TeamPullRequest.updated_at.desc())).first()
        if pr is None:
            raise _invalid("choose a merge request already synced into this team space")
        require_pull_request(session, pr, chat.space_id, principals)
        baseline = _pr_check(pr) if event == "checks_finished" else ""
        return {"type": kind, "pull_request_id": pr.id, "event": event, "baseline": baseline}
    if kind not in ("issue", "children_done", "issue_reply"):
        raise _invalid("condition type must be issue, children_done, run, issue_reply or pull_request")
    issue = _issue(session, ctx, ident, _str(value.get("issue_id"), "issue_id", 64, required=True))
    condition = {"type": kind, "issue_id": issue.id}
    if kind == "issue":
        state, status = value.get("state"), value.get("status")
        if (state is None) == (status is None):
            raise _invalid("choose either a state or an exact issue status")
        if state is not None:
            if not isinstance(state, str) or state not in STATES:
                raise _invalid("state must be done, ended, in_review or blocked")
            condition["state"] = state
        else:
            status = _str(status, "status", 64, required=True)
            if status_category(session, chat.space_id, status) is None:
                raise _invalid("unknown issue status")
            condition["status"] = status
    elif kind == "children_done" and value.get("stage") is not None:
        condition["stage"] = _seconds(value["stage"], "stage", 1, 1000)
    elif kind == "issue_reply":
        author = _str(value.get("author_id"), "author_id", 64)
        if author:
            require_member(session, chat.space_id, author)
        condition.update(author_id=author, since=iso(now))
    return condition


def _pr_check(pr: tm.TeamPullRequest) -> str:
    if pr.head_sha and pr.head_sha == pr.ci_sha and pr.ci_state in ("passed", "failed"):
        return f"{pr.head_sha}:{pr.ci_state}"
    return ""


def _condition(session: Session, chat: tm.TeamChat, row: tm.TeamChatWakeup,
               principals: access.Principals, project_ids: set[str]) -> tuple[bool, dict[str, Any]]:
    c = row.condition_json or {}
    kind = c["type"]
    if kind == "run":
        run = session.get(tm.TeamRun, c["run_id"])
        if run is None:
            return True, {"run_id": c["run_id"], "deleted": True}
        status = run.status
        if status == "failed" and will_retry(session, run):
            retry = session.scalars(select(tm.TeamRun).where(tm.TeamRun.retry_of_run_id == run.id)
                                    .order_by(tm.TeamRun.created_at.desc())).first()
            # Find the retained end of the retry chain before reporting a result.
            while retry is not None:
                if not access.allows_run(session, retry, principals):
                    return False, {}
                project_ids.update(access.run_projects(session, retry))
                status = retry.status
                if status != "failed" or not will_retry(session, retry):
                    break
                retry = session.scalars(select(tm.TeamRun).where(tm.TeamRun.retry_of_run_id == retry.id)
                                        .order_by(tm.TeamRun.created_at.desc())).first()
            if retry is None:
                return False, {}
        return status in TERMINAL, {"run_id": c["run_id"], "status": status}
    if kind == "pull_request":
        pr = session.get(tm.TeamPullRequest, c["pull_request_id"])
        if pr is None or pr.space_id != chat.space_id:
            return False, {}
        event = c["event"]
        checks = _pr_check(pr)
        met = ((pr.state == "merged" if event == "merged" else pr.state in ("merged", "closed")) if
               event != "checks_finished" else bool(checks and checks != c["baseline"]))
        return met, {"repo": pr.repo, "number": pr.number, "state": pr.state, "checks": pr.ci_state}
    issue = session.get(tm.TeamIssue, c["issue_id"])
    if issue is None or issue.space_id != chat.space_id:
        return True, {"issue_id": c["issue_id"], "deleted": True}
    if kind == "issue":
        actual = issue.status
        effective = effective_status(session, issue.space_id, actual)
        met = {"done": effective == "done", "ended": effective in ("done", "cancelled"),
               "in_review": actual == "in_review", "blocked": actual == "blocked"}
        return (actual == c["status"] if "status" in c else met[c["state"]]), {"issue_id": issue.id, "status": actual}
    if kind == "children_done":
        query = select(tm.TeamIssue.stage, tm.TeamIssue.status, tm.TeamIssue.project_id).where(
            tm.TeamIssue.space_id == chat.space_id, tm.TeamIssue.parent_id == issue.id,
            access.project_reference(chat.space_id, tm.TeamIssue.project_id, principals),
        )
        stage = c.get("stage")
        if stage is not None:
            query = query.where(tm.TeamIssue.stage <= stage)
        children = session.execute(query).all()
        project_ids.update(project_id for _, _, project_id in children if project_id)
        done = sum(effective_status(session, issue.space_id, status) in ("done", "cancelled") for _, status, _ in children)
        met = done == len(children) and bool(children) and (stage is None or any(s == stage for s, _, _ in children))
        return met, {"issue_id": issue.id, "finished": done, "total": len(children)}
    query = select(tm.TeamComment).where(
        tm.TeamComment.issue_id == issue.id, tm.TeamComment.author_type == "member",
        tm.TeamComment.deleted_at.is_(None), tm.TeamComment.created_at > c["since"],
    )
    if c["author_id"]:
        query = query.where(tm.TeamComment.author_id == c["author_id"])
    reply = session.scalars(query.order_by(tm.TeamComment.created_at, tm.TeamComment.id)).first()
    return bool(reply), ({"issue_id": issue.id, "comment_id": reply.id, "excerpt": reply.content[:500]} if reply else {})


def _last_run(session: Session, row: tm.TeamChatWakeup) -> tm.TeamRun | None:
    run = session.get(tm.TeamRun, row.last_run_id) if row.last_run_id else None
    visited: set[str] = set()
    while run is not None and run.status == "failed" and run.id not in visited:
        visited.add(run.id)
        retry = session.scalars(select(tm.TeamRun).where(
            tm.TeamRun.retry_of_run_id == run.id, tm.TeamRun.chat_id == row.chat_id,
        ).order_by(tm.TeamRun.created_at.desc(), tm.TeamRun.id.desc()).limit(1)).first()
        if retry is None:
            break
        run = retry
    return run


def view(session: Session, row: tm.TeamChatWakeup) -> dict[str, Any]:
    run = _last_run(session, row)
    return {
        "id": row.id, "status": row.status, "kind": row.kind, "title": row.title,
        "source_message_id": row.source_message_id, "last_run_id": run.id if run else None,
        "last_run_status": run.status if run else None, "next_eval_at": row.next_eval_at,
        "expires_at": row.expires_at, "end_reason": row.end_reason,
    }


def _emit(session: Session, chat: tm.TeamChat, row: tm.TeamChatWakeup) -> None:
    wake_job(session, "chat-wakeups")
    _publish_chat(session, chat, "chat:wakeup", {"chat_id": chat.id, "wakeup": view(session, row)})


def _origin(session: Session, source: tm.TeamRun) -> tuple[str, str | None]:
    wakeup_id = (source.context_json or {}).get("chat_wakeup_id")
    ancestor = session.get(tm.TeamChatWakeup, wakeup_id) if wakeup_id else None
    if ancestor is not None:
        return ancestor.source_run_id, ancestor.source_message_id
    messages = _user_messages_of(session, source.id)
    return source.id, messages[0].id if messages else None


def _copy_channel_delivery(session: Session, source_run_id: str, next_run_id: str) -> None:
    source = session.get(tm.TeamRun, source_run_id)
    while source is not None:
        delivery = session.get(tm.TeamChannelRunDelivery, source.id)
        if delivery is not None:
            fields = ("installation_id", "space_id", "external_chat_id", "thread_id",
                      "reply_to", "chat_type", "sender_id", "sender_name", "quote")
            session.add(tm.TeamChannelRunDelivery(
                run_id=next_run_id, status="pending", created_at=iso(),
                **{key: getattr(delivery, key) for key in fields},
            ))
            return
        source = session.get(tm.TeamRun, source.retry_of_run_id) if source.retry_of_run_id else None


class ChatWakeups:
    def __init__(self, ctx: TeamContext) -> None:
        self.ctx = ctx
        self._resume_pending = True

    def list(self, session: Session, chat: tm.TeamChat, requester: str | None = None) -> list[dict[str, Any]]:
        query = select(tm.TeamChatWakeup).where(tm.TeamChatWakeup.chat_id == chat.id)
        if requester is not None:
            query = query.where(tm.TeamChatWakeup.requester_id == requester)
        rows = session.scalars(query.order_by(tm.TeamChatWakeup.created_at.desc()).limit(100))
        return [view(session, row) for row in rows]

    @staticmethod
    def _requester(session: Session, chat: tm.TeamChat, requester: str) -> tm.TeamEmployee:
        require_member(session, chat.space_id, requester)
        employee = require_chat_writable(session, chat, requester)
        if chat.user_id != requester and _channel_binding(session, chat) is None:
            raise TeamForbidden("conversation access was revoked", "team_chat_access_revoked")
        return employee

    @staticmethod
    def _authorize(session: Session, chat: tm.TeamChat, row: tm.TeamChatWakeup) -> tuple[access.Principals, set[str]]:
        employee = ChatWakeups._requester(session, chat, row.requester_id)
        if row.employee_id != chat.employee_id or row.generation != chat.generation:
            raise TeamConflict("conversation context changed", "team_chat_stale_generation")
        principals = access.employee_principals(employee, row.requester_id)
        projects: set[str] = set()
        if source := session.get(tm.TeamRun, row.source_run_id):
            access.require_run(session, source, principals)
            projects.update(access.run_projects(session, source))
        condition = row.condition_json or {}
        kind = condition.get("type")
        if kind == "run":
            run = _watched_run(session, chat, row.requester_id, condition["run_id"], principals)
            if run:
                projects.update(access.run_projects(session, run))
        elif kind == "pull_request":
            if pr := session.get(tm.TeamPullRequest, condition["pull_request_id"]):
                projects.update(require_pull_request(session, pr, chat.space_id, principals))
        elif issue_id := condition.get("issue_id"):
            if issue := session.get(tm.TeamIssue, issue_id):
                access.require_issue(session, issue, principals)
                if issue.project_id:
                    projects.add(issue.project_id)
        return principals, projects

    def save(self, session: Session, chat: tm.TeamChat, ident: RunIdentity,
             args: dict[str, Any], row: tm.TeamChatWakeup | None = None) -> dict[str, Any]:
        requester = ident.originator_user_id or ""
        self._requester(session, chat, requester)
        now = now_dt()
        title = _str(args.get("title"), "title", 120, required=True)
        instruction = _str(args.get("instruction"), "instruction", 4000, required=True)
        kind, next_at, expires_at, interval = _schedule(args, now)
        condition = _normalize(session, self.ctx, chat, ident, args["condition"], now) if kind == "condition" else None
        if row is None:
            # Serialize per-requester capacity checks across their conversations.
            session.scalar(select(tm.TeamSpace.id).where(tm.TeamSpace.id == chat.space_id).with_for_update())
            active = select(tm.TeamChatWakeup.id).where(tm.TeamChatWakeup.status == "active")
            chat_rows = session.scalars(active.where(tm.TeamChatWakeup.chat_id == chat.id)
                                        .limit(MAX_PER_CHAT)).all()
            requester_rows = session.scalars(active.where(tm.TeamChatWakeup.space_id == chat.space_id,
                                                          tm.TeamChatWakeup.requester_id == requester)
                                              .limit(MAX_PER_REQUESTER)).all()
            if len(chat_rows) >= MAX_PER_CHAT or len(requester_rows) >= MAX_PER_REQUESTER:
                raise _invalid("too many active conversation wakeups")
            run = session.get(tm.TeamRun, ident.run_id)
            if run is None or (run.context_json or {}).get("generation") != chat.generation:
                raise TeamConflict("conversation context changed", "team_chat_stale_generation")
            source_run_id, source_message_id = _origin(session, run)
            row = tm.TeamChatWakeup(
                id=new_id("tcw"), space_id=chat.space_id, chat_id=chat.id, requester_id=requester,
                employee_id=chat.employee_id, generation=chat.generation,
                source_run_id=source_run_id, source_message_id=source_message_id,
                status="active", kind=kind, created_at=iso(now), check_count=0,
            )
            session.add(row)
        elif row.kind != kind:
            raise _invalid("cancel and recreate the wakeup to change its kind")
        row.title, row.instruction, row.condition_json = title, instruction, condition
        row.next_eval_at, row.expires_at, row.interval_seconds = next_at, expires_at, interval
        row.updated_at = iso(now)
        session.flush()
        _emit(session, chat, row)
        return view(session, row)

    def settle(self, session: Session, chat: tm.TeamChat, row: tm.TeamChatWakeup, status: str, reason: str) -> dict[str, Any]:
        row.status, row.end_reason, row.updated_at = status, reason, iso()
        _emit(session, chat, row)
        return view(session, row)

    def archive(self, session: Session, chat: tm.TeamChat) -> None:
        for row in session.scalars(select(tm.TeamChatWakeup).where(
            tm.TeamChatWakeup.chat_id == chat.id, tm.TeamChatWakeup.status == "active",
        ).with_for_update()):
            self.settle(session, chat, row, "cancelled", "session_archived")

    def dispatch(self, session: Session, chat: tm.TeamChat, row: tm.TeamChatWakeup,
                 reason: str, observed: dict[str, Any], project_ids: set[str]) -> bool:
        note = f"Scheduled update for this conversation: {row.title}\nWakeup ID: {row.id}\nReason: {reason}\n"
        if observed:
            note += "Observed facts: " + json.dumps(observed, ensure_ascii=False) + "\n"
        if row.source_message_id:
            source = session.get(tm.TeamChatMessage, row.source_message_id)
            if source is not None and source.chat_id == chat.id:
                note += "Original request (quoted): " + json.dumps(source.content[:1500], ensure_ascii=False) + "\n"
        note += f"Instruction: {row.instruction}\n"
        if reason == "check":
            note += ("If there is nothing new to report, use chat_wakeup_checkin and leave the final answer empty. "
                     "When no more checks are needed, use chat_wakeup_finish.\n")
        if reason == "expired":
            note += "The wait ended. Report clearly what happened and what remains open.\n"
        result = self.ctx.services["runs"].enqueue(
            session, employee_id=chat.employee_id, kind="chat", chat_id=chat.id,
            trigger_source="chat_wakeup", originator_user_id=row.requester_id,
            context={"chat_wakeup_id": row.id, "chat_wakeup_reason": reason, "chat_system_input": note,
                     "trigger_summary": row.title, "access_project_ids": sorted(project_ids)},
        )
        if not result.get("run_id"):
            return False
        row.last_run_id = result["run_id"]
        _copy_channel_delivery(session, row.source_run_id, row.last_run_id)
        return True

    def _changed_conditions(self, session: Session, keys: set[str]) -> list[tuple[str, str]]:
        W = tm.TeamChatWakeup
        rows = select(W.id, W.chat_id).where(W.status == "active", W.kind == "condition")
        if self._resume_pending:
            return list(session.execute(rows).tuples())
        by_kind: dict[str, set[str]] = {}
        for key in keys:
            kind, _, value = key.partition(":")
            by_kind.setdefault(kind, set()).add(value)
        run_ids = by_kind.get("run", set())
        for run_id in list(run_ids):
            cursor = run_id
            while (run := session.get(tm.TeamRun, cursor)) is not None and run.retry_of_run_id:
                cursor = run.retry_of_run_id
                if cursor in run_ids:
                    break
                run_ids.add(cursor)
        clauses = [
            W.condition_json["issue_id"].as_string().in_(by_kind.get("issue", ())),
            W.condition_json["run_id"].as_string().in_(run_ids),
            W.condition_json["pull_request_id"].as_string().in_(by_kind.get("pr", ())),
            W.chat_id.in_(by_kind.get("chat", ())),
            W.space_id.in_(by_kind.get("space", ())),
        ]
        return list(session.execute(rows.where(or_(*clauses))).tuples()) if keys else []

    def tick(self) -> float | None:
        now = now_dt()
        changed = self.ctx.jobs.take_keys("chat-wakeups")
        with self.ctx.session() as session:
            W = tm.TeamChatWakeup
            forced = set(self._changed_conditions(session, changed))
            due = session.execute(select(W.id, W.chat_id).where(
                W.status == "active", W.next_eval_at <= iso(now),
            ).order_by(W.next_eval_at).limit(100)).tuples()
            keys = dict.fromkeys([*due, *forced])
        self._resume_pending = False
        for wakeup_id, chat_id in keys:
            try:
                with self.ctx.session() as session:
                    chat = session.get(tm.TeamChat, chat_id, with_for_update=True, populate_existing=True)
                    if chat is None:
                        session.execute(delete(tm.TeamChatWakeup).where(tm.TeamChatWakeup.id == wakeup_id))
                        continue
                    row = session.get(tm.TeamChatWakeup, wakeup_id, with_for_update=True, populate_existing=True)
                    if row is None or row.status != "active" or (
                            row.next_eval_at > iso(now) and (wakeup_id, chat_id) not in forced):
                        continue
                    self._fire(session, chat, row, now)
            except Exception:  # Other due wakeups still need to be evaluated.
                log.exception("chat wakeup %s could not be evaluated", wakeup_id)
                with self.ctx.session() as session:
                    W = tm.TeamChatWakeup
                    query = update(W).where(W.id == wakeup_id, W.status == "active")
                    if (wakeup_id, chat_id) not in forced:
                        query = query.where(W.next_eval_at <= iso(now))
                    session.execute(query.values(next_eval_at=iso(now + timedelta(seconds=POLL_SECONDS))))
        with self.ctx.session() as session:
            due = session.scalar(select(func.min(tm.TeamChatWakeup.next_eval_at)).where(
                tm.TeamChatWakeup.status == "active"))
        return deadline_delay(due)

    def _fire(self, session: Session, chat: tm.TeamChat, row: tm.TeamChatWakeup, now: datetime) -> None:
        try:
            principals, project_ids = self._authorize(session, chat, row)
        except (TeamConflict, TeamForbidden, TeamNotFound) as err:
            self.settle(session, chat, row, "cancelled", err.code)
            return
        deadline = parse_iso(row.expires_at)
        if row.kind == "check":
            previous = _last_run(session, row)
            if previous is not None and previous.status not in TERMINAL:
                row.next_eval_at = iso(now + timedelta(seconds=POLL_SECONDS))
                return
        reason, observed = row.kind, {}
        if row.kind != "time":
            if now >= deadline or (row.kind == "check" and row.check_count >= MAX_CHECKS):
                reason = "expired"
            elif row.kind == "condition":
                met, observed = _condition(session, chat, row, principals, project_ids)
                if not met:
                    row.next_eval_at = iso(deadline)
                    return
        try:
            queued = self.dispatch(session, chat, row, reason, observed, project_ids)
        except TeamConflict as err:
            if err.code != "team_chat_command_pending":
                raise
            row.next_eval_at = iso(now + timedelta(seconds=POLL_SECONDS))
            return
        if not queued:
            self.settle(session, chat, row, "failed", "dispatch_failed")
            return
        if reason == "check":
            row.check_count += 1
            row.next_eval_at = iso(min(now + timedelta(seconds=row.interval_seconds), deadline))
            row.updated_at = iso(now)
            _emit(session, chat, row)
        else:
            self.settle(session, chat, row, "expired" if reason == "expired" else "fired", reason)

    def can_claim(self, session: Session, run: tm.TeamRun) -> bool:
        wakeup_id = (run.context_json or {}).get("chat_wakeup_id")
        if not wakeup_id:
            return True
        chat = session.get(tm.TeamChat, run.chat_id, with_for_update=True, populate_existing=True)
        row = session.get(tm.TeamChatWakeup, wakeup_id, with_for_update=True, populate_existing=True)
        if chat is None or row is None or row.chat_id != chat.id or row.status == "cancelled":
            return False
        try:
            self._authorize(session, chat, row)
        except (TeamConflict, TeamForbidden, TeamNotFound):
            return False
        return True

    def retry(self, session: Session, chat: tm.TeamChat, row: tm.TeamChatWakeup) -> dict[str, Any]:
        _, project_ids = self._authorize(session, chat, row)
        prior = _last_run(session, row)
        if prior is None or prior.status != "failed" or row.status not in ("fired", "expired", "active"):
            raise TeamConflict("there is no failed update to retry", "team_chat_wakeup_not_retryable")
        if not self.dispatch(session, chat, row, "retry", {}, project_ids):
            raise TeamConflict("the digital employee is unavailable", "team_chat_blocked")
        row.updated_at = iso()
        _emit(session, chat, row)
        return view(session, row)


def _row(session: Session, chat: tm.TeamChat, wakeup_id: str) -> tm.TeamChatWakeup:
    row = session.get(tm.TeamChatWakeup, wakeup_id, with_for_update=True, populate_existing=True)
    if row is None or row.chat_id != chat.id:
        raise TeamNotFound("conversation wakeup not found", "team_chat_wakeup_not_found")
    return row


INPUT = {
    "title": {"type": "string", "minLength": 1, "maxLength": 120},
    "instruction": {"type": "string", "minLength": 1, "maxLength": 4000},
    "at": {"type": "string", "format": "date-time"},
    "after_seconds": {"type": "integer", "minimum": 1, "maximum": MAX_REMINDER_SECONDS},
    "interval_seconds": {"type": "integer", "minimum": MIN_CHECK_SECONDS, "maximum": MAX_WAIT_SECONDS},
    "expires_at": {"type": "string", "format": "date-time"},
    "expires_in_seconds": {"type": "integer", "minimum": 1, "maximum": MAX_WAIT_SECONDS},
    "condition": {"type": "object", "required": ["type"], "properties": {
        "type": {"enum": ["issue", "children_done", "run", "issue_reply", "pull_request"]},
        "issue_id": {"type": "string", "maxLength": 64}, "status": {"type": "string", "maxLength": 64},
        "state": {"enum": sorted(STATES)}, "stage": {"type": "integer", "minimum": 1, "maximum": 1000},
        "run_id": {"type": "string", "maxLength": 64}, "author_id": {"type": "string", "maxLength": 64},
        "repo": {"type": "string", "maxLength": 512}, "number": {"type": "integer", "minimum": 1, "maximum": 2**31 - 1},
        "event": {"enum": ["merged", "closed", "checks_finished"]},
    }},
}
WAKEUP_ID = {"wakeup_id": {"type": "string", "minLength": 1, "maxLength": 64}}


def register(router: APIRouter, ctx: TeamContext) -> None:
    svc = ChatWakeups(ctx)
    ctx.services["chat_wakeups"] = svc
    ctx.jobs.add_deadline("chat-wakeups", svc.tick, threaded=True)

    def issue_changed(session: Session, issue: tm.TeamIssue, prev: dict | None = None, **_: Any) -> None:
        for issue_id in {issue.id, issue.parent_id, (prev or {}).get("parent_id")} - {None}:
            wake_job(session, "chat-wakeups", key=f"issue:{issue_id}")

    def issue_deleted(session: Session, issue: tm.TeamIssue, **kwargs: Any) -> None:
        issue_changed(session, issue, **kwargs)
        # Deleting an issue can also delete a run followed by a condition.
        wake_job(session, "chat-wakeups", key=f"space:{issue.space_id}")

    def run_finished(session: Session, run: tm.TeamRun, **_: Any) -> None:
        if run.status in TERMINAL:
            wake_job(session, "chat-wakeups", key=f"run:{run.id}")

    def member_removed(session: Session, space_id: str, **_: Any) -> None:
        wake_job(session, "chat-wakeups", key=f"space:{space_id}")

    ctx.bus.on("issue.created", issue_changed)
    ctx.bus.on("issue.updated", issue_changed)
    ctx.bus.on("issue.deleted", issue_deleted)
    ctx.bus.on("comment.created", issue_changed)
    ctx.bus.on("run.status_changed", run_finished)
    ctx.bus.on("member.removed", member_removed)
    current_user = user_dependency(ctx)

    @router.get("/v1/spaces/{space_id}/chats/wakeups-summary")
    def active_by_conversation(space_id: str, user: dict = Depends(current_user)) -> Any:
        uid = user["id"]
        with ctx.session() as session:
            require_member(session, space_id, uid)
            rows = session.execute(
                select(tm.TeamChatWakeup.chat_id, func.count())
                .join(tm.TeamChat, tm.TeamChat.id == tm.TeamChatWakeup.chat_id)
                .where(tm.TeamChat.space_id == space_id, tm.TeamChat.user_id == uid,
                       tm.TeamChat.status == "active", tm.TeamChatWakeup.status == "active")
                .group_by(tm.TeamChatWakeup.chat_id)
            )
            return ok(dict(rows.all()))

    @router.get("/v1/chats/{chat_id}/wakeups")
    def list_wakeups(chat_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            chat = own_chat(session, chat_id, user["id"])
            return ok(svc.list(session, chat))

    @router.post("/v1/chats/{chat_id}/wakeups/{wakeup_id}/cancel")
    def cancel(chat_id: str, wakeup_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            chat = own_chat(session, chat_id, user["id"], for_update=True)
            row = _row(session, chat, wakeup_id)
            return ok(svc.settle(session, chat, row, "cancelled", "user") if row.status == "active" else view(session, row))

    @router.post("/v1/chats/{chat_id}/wakeups/{wakeup_id}/retry")
    def retry(chat_id: str, wakeup_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            chat = own_chat(session, chat_id, user["id"], for_update=True)
            return ok(svc.retry(session, chat, _row(session, chat, wakeup_id)))

    def active_chat(session: Session, ident: RunIdentity) -> tm.TeamChat:
        chat = session.get(tm.TeamChat, ident.chat_id, with_for_update=True, populate_existing=True)
        if chat is None or chat.employee_id != ident.employee_id or chat.space_id != ident.space_id:
            raise TeamForbidden("wakeups are only available in the current chat turn", "team_chat_wakeup_forbidden")
        svc._requester(session, chat, ident.originator_user_id or "")
        return chat

    def own_active_row(session: Session, chat: tm.TeamChat, ident: RunIdentity, args: dict) -> tm.TeamChatWakeup:
        row = _row(session, chat, _str(args.get("wakeup_id"), "wakeup_id", 64, required=True))
        if row.requester_id != ident.originator_user_id:
            raise TeamForbidden("this wakeup belongs to a different requester", "team_chat_wakeup_forbidden")
        if row.status != "active":
            raise TeamConflict("this wakeup has ended", "team_chat_wakeup_ended")
        return row

    def tool(name: str, desc: str, props: dict | None = None, required: tuple = ()):
        return ctx.tools.register(name, category="chat", description=desc,
            input_schema={"type": "object", "properties": props or {}, "required": list(required)},
            visible=lambda _session, identity: bool(identity.chat_id and identity.originator_user_id))

    @tool("chat_wakeup_list", "List the follow-ups scheduled for this requester in the current conversation.")
    def list_tool(session, _ctx, ident, _args):
        return svc.list(session, active_chat(session, ident), ident.originator_user_id)

    @tool("chat_wakeup_create", "Schedule a follow-up in this conversation. Choose one page- or task-related "
          "condition evaluated when its source changes, a time, or an interval with a deadline. "
          "The platform starts another run when the trigger fires. Work from the current run still has to finish "
          "within this turn. Use this before promising to report back.",
          INPUT, ("title", "instruction"))
    def create_tool(session, _ctx, ident, args):
        return svc.save(session, active_chat(session, ident), ident, args)

    @tool("chat_wakeup_update", "Replace the schedule and instructions for one of the current conversation's wakeups.",
          {**WAKEUP_ID, **INPUT}, ("wakeup_id", "title", "instruction"))
    def update_tool(session, _ctx, ident, args):
        chat = active_chat(session, ident)
        return svc.save(session, chat, ident, args, own_active_row(session, chat, ident, args))

    @tool("chat_wakeup_cancel", "Cancel one of this conversation's wakeups.", WAKEUP_ID, ("wakeup_id",))
    def cancel_tool(session, _ctx, ident, args):
        chat = active_chat(session, ident)
        return svc.settle(session, chat, own_active_row(session, chat, ident, args), "cancelled", "agent")

    @tool("chat_wakeup_finish", "End a repeating check because the requested follow-up has been completed.",
          WAKEUP_ID, ("wakeup_id",))
    def finish_tool(session, _ctx, ident, args):
        chat = active_chat(session, ident)
        return svc.settle(session, chat, own_active_row(session, chat, ident, args), "fired", "agent_finished")

    @tool("chat_wakeup_checkin", "Record a quiet check when nothing needs to be reported to the user.",
          {**WAKEUP_ID, "note": {"type": "string", "maxLength": 500}}, ("wakeup_id",))
    def checkin_tool(session, _ctx, ident, args):
        chat = active_chat(session, ident)
        row = own_active_row(session, chat, ident, args)
        run = session.get(tm.TeamRun, ident.run_id)
        if row.kind != "check" or (run.context_json or {}).get("chat_wakeup_id") != row.id:
            raise _invalid("only this wakeup's check turn can check in")
        row.last_note = _str(args.get("note"), "note", 500)
        row.updated_at = iso()
        run.context_json = {**(run.context_json or {}), "silent_chat_wakeup": True}
        _emit(session, chat, row)
        return view(session, row)
