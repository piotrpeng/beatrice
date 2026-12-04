"""第 19 项：事件唤醒（照 Multica issue_wakeup*.go 与 docs/engineering/issue-wakeups.md）。

数字员工或成员在任务上存一条事件订阅、条件或定时；数字员工结束本次运行，条件到了平台再起一次**普通运行**
（``trigger_source="wakeup"``，``context={wakeup_id, wakeup_revision, wakeup_evidence, wakeup_chain}``，
``handoff_note`` 是 ``[WAKEUP]`` 块正文）。平台只比对自己存的事实，业务上做完没做完仍由数字员工读现状后判断。

- 规则存 ``team_wakeups``，待处理输入存 ``team_wakeup_receipts``。子任务阶段完成的系统规则 ``child_done``
  也在这张表里，由第 9 项 triggers.py 同步判定，这里只提供单任务开关 / 指令的接口，不捕获、不调度它
- 捕获：订阅领域事件，在源事务里给匹配的启用规则写待处理回执（同规则同修订同事件类型只留一条，``coalesced_count`` 累加）
- 调度：后台任务每 30 秒处理到点的定时、有输入的事件规则、到期的条件检查与截止时间，原子地消费回执并入队
- 防失控：重复事件规则默认 ``max_fires=20``；同一规则在运行链里第三次出现（loop）、一小时内已起 12 次（rate）即暂停

接口（前缀 ``/team``）：

- ``GET|POST /v1/issues/{id}/wakeups``；``PUT|DELETE /v1/issues/{id}/wakeups/{wid}``
- ``POST /v1/issues/{id}/wakeups/{wid}/disable|enable|trigger|checkin``；``PATCH .../{wid}/instruction``；``GET .../{wid}/runs``
- ``GET /v1/spaces/{id}/wakeups``（``scope=active|paused|ended``）
- ``GET /v1/spaces/{id}/wakeup-summaries?issue_ids=a,b``：看板 / 列表卡片的小标，每个开着的任务最多 3 条启用规则预览
  ``{issue_id: {active_count, event_count, previews}}``（Multica issue-wakeup-summaries）
- ``GET /v1/spaces/{id}/wakeups/paused``：开着的任务上被平台暂停的规则 ``[{issue_id, id, employee_id, paused_reason}]``
- ``GET|PUT /v1/issues/{id}/system-wakeups/child_done``（空间默认值在 spaces 的 ``settings_json``）
"""

from __future__ import annotations

import json
import logging
import re
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Body, Depends, Query
from sqlalchemy import delete, func, or_, select
from sqlalchemy.orm import Session

from awb_common import json_codec
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ACTOR_SYSTEM,
    ROLE_ADMIN,
    ROLE_OWNER,
    RunIdentity,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    can_invoke_employee,
    display_name,
    deadline_delay,
    iso,
    member_role,
    new_id,
    now_dt,
    ok,
    parse_iso,
    publish,
    record_activity,
    require_member,
    user_dependency,
    wake_job,
)
from awb_cp.team.statuses import BUILTIN_CATEGORY, effective_status
from awb_cp.team.squads import leader_squad_for_issue
from awb_cp.team.vcs import OPEN_STATES

log = logging.getLogger("awb.cp.team.wakeups")

RUN_EVENTS = {
    "queued": "task.queued", "dispatched": "task.dispatched", "running": "task.started", "deferred": "task.deferred",
    "waiting_local_directory": "task.waiting_local_directory", "completed": "task.completed",
    "failed": "task.failed", "cancelled": "task.cancelled",
}
#: 能订阅的事件（Multica eventcontract.WakeupTypes，命名照抄）
EVENT_TYPES = (
    *RUN_EVENTS.values(),
    "issue.updated", "issue.status_changed", "issue.assignee_changed", "issue.parent_changed",
    "issue.project_changed", "issue.labels_changed", "issue.properties_changed", "issue.metadata_changed",
    "comment.created", "comment.updated", "comment.deleted", "comment.resolved", "comment.unresolved",
    "reaction.added", "reaction.removed",
    "attachment.attached", "attachment.detached",
)
LIFECYCLE_TYPES = ("issue.created", "issue.deleted")
TIME_DUE = "time.due"
MANUAL = "wakeup.manual"
TIMEOUT = "wakeup.timeout"
CONDITION_MET = "condition.met"
#: 条件规则的提示事件：子任务关闭 / 重开 / 挂上 / 摘下 / 换阶段
CHILDREN_CHANGED = "children.changed"
#: 条件规则里真正算输入的回执；其余都是「提前评估一下」的提示
CONDITION_INPUTS = (CONDITION_MET, TIMEOUT, MANUAL)

MAX_SECONDS = 31536000
NOTE_LIMIT = 40000
INSTRUCTION_MAX = 12000
CHECKIN_MAX = 500
HOURLY_LIMIT = 12
DEFAULT_MAX_FIRES = 20
CHAIN_LIMIT = 32
LOOP_REPEATS = 2
PER_ISSUE_LIMIT = 32
PER_SPACE_LIMIT = 1000
POLL_SEC = 30
TICK_MAX_RULES = 1500
RECEIPT_RETENTION_DAYS = 7
UNFINISHED = ("deferred", "queued", "dispatched", "running", "waiting_local_directory")
TERMINAL_RUN = ("completed", "failed", "cancelled")

OMITTED = ("Some trigger details were omitted to keep this prompt bounded. Read current issue comments, runs and "
           "state before deciding what to do.\n")
CONDITION_PREFIX = "Condition pending: "
DISABLED_ERROR = "Wakeup disabled: issue closed or permission unavailable"
PR_NOT_LINKED = ("No pull request is linked to this issue; link the PR to this issue (a parent issue's PR is not "
                 "included), or wait for the linking webhook")
PR_SNAPSHOT_PENDING = ("PR check snapshot is not available yet; inspect this issue's pull requests and ask the server "
                       "administrator to check the GitLab integration if it persists")


def _pr_key_counts(fingerprint: str) -> Counter[str]:
    """linked-PR 指纹里每个 key 出现几次。checks / merged 的 key 只带 PR 编号，不同仓库的同号 PR 会撞 key，所以要计数。"""
    rest = fingerprint[3:] if fingerprint.startswith("pr:") else ""
    return Counter(key for key in rest.split(",") if key)


def _newly_met(previous: str, current: str) -> bool:
    """这次满足是不是新的。普通条件：指纹变了就是新的。linked-PR 条件：某个 key 出现的次数比规则见过的多才算，
    一个 PR 离开满足集合（合并、关闭、解除关联）不会为其他还在的 PR 再唤醒一次。"""
    if not current.startswith("pr:"):
        return current != previous
    seen = _pr_key_counts(previous)
    return any(count > seen[key] for key, count in _pr_key_counts(current).items())


def _bad(message: str, code: str = "team_wakeup_invalid") -> TeamError:
    return TeamError(message, code)


def _forbidden(message: str = "wakeup permission denied") -> TeamError:
    return TeamForbidden(message, "team_wakeup_forbidden")


def _jdump(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _dt(value: str | None) -> datetime | None:
    return parse_iso(value) if value else None


def _int(body: dict[str, Any], key: str) -> int:
    value = body.get(key)
    if value in (None, ""):
        return 0
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise _bad(f"{key} must be a number")
    try:
        return int(value)
    except (ValueError, OverflowError, TypeError) as error:
        raise _bad(f"{key} must be a number") from error


def _when(value: Any, key: str) -> datetime | None:
    if value in (None, ""):
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError as error:
        raise _bad(f"{key} must be an RFC3339 timestamp") from error
    if parsed.tzinfo is None:
        raise _bad(f"{key} must include a timezone")
    return parsed.astimezone(timezone.utc)


def parse_duration(value: Any, key: str) -> int:
    """``10m`` / ``1h30m`` / ``72h`` / ``2d`` / 纯秒数 → 秒（工具参数照 CLI 的 Go 时长写法）。"""
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    m = re.fullmatch(r"(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?", str(value or "").strip())
    if not m or not any(m.groups()):
        if str(value or "").strip().isdigit():
            return int(str(value).strip())
        raise _bad(f"{key} requires a positive duration such as 10m, 1h or 72h", "INVALID_ARGS")
    d, h, mi, s = (int(x or 0) for x in m.groups())
    return ((d * 24 + h) * 60 + mi) * 60 + s


# ---------------------------------------------------------------------------
# cron（5 段 + 时区）。ponytail: 第 18 项自动化也有一份，主 agent 合并时收拢成一个
# ---------------------------------------------------------------------------


def cron_next(expr: str, tz: str, after: datetime) -> datetime | None:
    """``分 时 日 月 周`` 在 ``tz`` 下严格晚于 ``after`` 的下一次（UTC）；与自动化共用 cron.py。格式错抛 ValueError。"""
    from awb_cp.team.cron import CronError, parse

    try:
        times = parse(expr or "").next_times(tz, after, 1)
    except CronError as error:
        raise ValueError(str(error)) from error
    return times[0].astimezone(timezone.utc) if times else None


# ---------------------------------------------------------------------------
# 视图
# ---------------------------------------------------------------------------


def _employee_name(session: Session, employee_id: str | None) -> str:
    emp = session.get(tm.TeamEmployee, employee_id) if employee_id else None
    return emp.name if emp else ""


def _actor_name(session: Session, actor_type: str | None, actor_id: str | None) -> str:
    if actor_type == ACTOR_EMPLOYEE:
        return _employee_name(session, actor_id)
    return display_name(session, actor_id)


def _source_employee(session: Session, w: tm.TeamWakeup) -> str | None:
    run = session.get(tm.TeamRun, w.source_run_id) if w.source_run_id else None
    return run.employee_id if run else None


def _watched_issue(session: Session, space_id: str, condition: dict[str, Any] | None) -> tm.TeamIssue | None:
    if not condition or condition.get("type") != "other_issue":
        return None
    issue_id = condition.get("issue_id")
    if not isinstance(issue_id, str) or not issue_id:
        return None
    issue = session.get(tm.TeamIssue, issue_id)
    return issue if issue is not None and issue.space_id == space_id else None


def _condition_visible(session: Session, space_id: str, condition: dict[str, Any] | None,
                       principals: access.Principals) -> bool:
    if principals is None or not condition or condition.get("type") != "other_issue":
        return True
    watched = _watched_issue(session, space_id, condition)
    return watched is not None and access.allows(session, space_id, watched.project_id, principals)


def _rule_visible(session: Session, w: tm.TeamWakeup, principals: access.Principals) -> bool:
    return _condition_visible(session, w.space_id, w.condition_json, principals)


def preview(session: Session, w: tm.TeamWakeup) -> dict[str, Any]:
    """动态里存的规则快照：规则改了 / 删了，旧条目照样读得懂（Multica wakeupPreview）。"""
    out: dict[str, Any] = {"id": w.id, "kind": w.kind, "mode": w.mode, "event_types": list(w.event_types_json or []),
                           "employee_id": w.employee_id, "timezone": w.timezone, "created_by": w.created_by,
                           "created_by_employee_id": _source_employee(session, w)}
    if w.system_rule:
        out["system_rule"] = w.system_rule
    if w.condition_json:
        out["condition"] = w.condition_json
    if w.filter_actor_type:
        out["filter_actor_type"], out["filter_actor_id"] = w.filter_actor_type, w.filter_actor_id
    if w.filter_employee_id:
        out["filter_employee_id"] = w.filter_employee_id
    for key in ("interval_seconds", "cron_expression", "expires_at"):
        if getattr(w, key):
            out[key] = getattr(w, key)
    if w.next_fire_at and not w.condition_json:
        out["next_fire_at"] = w.next_fire_at
    return out


def wakeup_view(session: Session, w: tm.TeamWakeup, *, instruction: bool = True) -> dict[str, Any]:
    last = session.get(tm.TeamRun, w.last_run_id) if w.last_run_id else None
    source_emp = _source_employee(session, w)
    out = {
        "id": w.id, "space_id": w.space_id, "issue_id": w.issue_id,
        "employee_id": w.employee_id, "employee_name": _employee_name(session, w.employee_id),
        "created_by": w.created_by, "created_by_name": display_name(session, w.created_by),
        "created_by_employee": bool(w.source_run_id), "source_run_id": w.source_run_id,
        "source_employee_id": source_emp, "source_employee_name": _employee_name(session, source_emp),
        "source": "system" if w.system_rule else ("employee" if w.source_run_id else "member"),
        "parent_comment_id": w.parent_comment_id,
        "kind": w.kind, "mode": w.mode, "event_types": list(w.event_types_json or []),
        "filter_actor_type": w.filter_actor_type, "filter_actor_id": w.filter_actor_id,
        "filter_actor_name": _actor_name(session, w.filter_actor_type, w.filter_actor_id) if w.filter_actor_id else "",
        "filter_employee_id": w.filter_employee_id, "filter_employee_name": _employee_name(session, w.filter_employee_id),
        "filter_run_id": w.filter_run_id,
        "interval_seconds": w.interval_seconds, "cron_expression": w.cron_expression, "timezone": w.timezone,
        "next_fire_at": w.next_fire_at, "condition": w.condition_json,
        "enabled": bool(w.enabled), "disabled_at": w.disabled_at,
        "expires_at": w.expires_at, "expiry_seconds": w.expiry_seconds, "on_timeout": w.on_timeout,
        "timed_out_at": w.timed_out_at, "system_rule": w.system_rule,
        "max_fires": w.max_fires, "fire_count": int(w.fire_count or 0), "paused_reason": w.paused_reason,
        "revision": int(w.revision or 1), "last_run_id": w.last_run_id, "last_run_status": last.status if last else None,
        "last_error": w.last_error, "last_checkin_note": w.last_checkin_note,
        "created_at": w.created_at, "updated_at": w.updated_at,
    }
    if instruction:
        out["instruction"] = w.instruction
    return out


def wakeup_reply(session: Session, w: tm.TeamWakeup) -> dict[str, Any]:
    """员工回复用的人话：唤醒挂在哪个任务（可点）、什么时候叫醒谁，并说明它不是自动化。"""
    from awb_cp.team.autopilots import DEFAULT_TZ, describe_schedule, format_local, tz_city
    from awb_cp.team.issues import identifier

    issue = session.get(tm.TeamIssue, w.issue_id)
    link = f"[{identifier(session, issue)}](mention://issue/{w.issue_id})" if issue is not None else ""
    tz = w.timezone or DEFAULT_TZ
    secs = int(w.interval_seconds or 0)
    if w.kind == "cron" and w.cron_expression:
        when = describe_schedule(w.cron_expression, tz)
    elif w.kind == "every" and secs:
        when = "每小时" if secs == 3600 else f"每 {secs // 3600} 小时" if secs % 3600 == 0 else f"每 {round(secs / 60)} 分钟"
    elif w.kind == "at" and w.next_fire_at:
        when = f"{format_local(w.next_fire_at, tz)}（{tz_city(tz)}）"
    else:
        when = "条件满足时"
    name = _employee_name(session, w.employee_id)
    return {
        "issue_link": link, "employee": name, "when": when,
        "text": f"已在任务 {link} 上设了唤醒，{when}叫醒 {name}；这不是自动化，不会出现在自动化列表里。",
    }


def _publish(session: Session, event: str, w: tm.TeamWakeup) -> None:
    wake_job(session, "wakeups", key=f"rule:{w.id}")
    payload = {"issue_id": w.issue_id, "wakeup_id": w.id}
    watched = _watched_issue(session, w.space_id, w.condition_json)
    if event != "wakeup:deleted" and (watched or (w.condition_json or {}).get("type") != "other_issue"):
        payload["wakeup"] = wakeup_view(session, w, instruction=False)
    publish(session, event, payload, space_id=w.space_id,
            project_ids=(watched.project_id,) if watched and watched.project_id else ())


def _activity(session: Session, w: tm.TeamWakeup, action: str, details: dict[str, Any] | None = None, *,
              actor_type: str = ACTOR_SYSTEM, actor_id: str = "") -> None:
    facts = {**(details or {}), "wakeup": preview(session, w)}
    if (w.condition_json or {}).get("type") == "other_issue":
        watched = _watched_issue(session, w.space_id, w.condition_json)
        if watched is None:
            return
        facts["issue_id"] = watched.id
        if watched.project_id:
            facts["scope_project_ids"] = [watched.project_id]
    record_activity(session, space_id=w.space_id, issue_id=w.issue_id, actor_type=actor_type, actor_id=actor_id,
                    action=action, details=facts)


# ---------------------------------------------------------------------------
# 服务
# ---------------------------------------------------------------------------


def _closed(session: Session, issue: tm.TeamIssue) -> bool:
    return effective_status(session, issue.space_id, issue.status) in ("done", "cancelled")


class WakeupService:
    def __init__(self, ctx: TeamContext) -> None:
        self.ctx = ctx
        self._resume_pending = True

    # ------------------------------------------------------------------
    # 校验（Multica Validate + Expiry + validateCondition）
    # ------------------------------------------------------------------

    def normalize(self, session: Session, issue: tm.TeamIssue, body: dict[str, Any], now: datetime,
                  principals: access.Principals) -> dict[str, Any]:
        """把创建 / 替换请求校验成列值，包括被观察任务的可见性。"""
        instruction = str(body.get("instruction") or "").strip()
        if not instruction or len(instruction.encode("utf-8")) > INSTRUCTION_MAX:
            raise _bad("instruction must contain 1–12000 bytes")
        tz = str(body.get("timezone") or "UTC")
        try:
            ZoneInfo(tz)
        except Exception as error:  # noqa: BLE001 - ZoneInfoNotFoundError / ValueError
            raise _bad("invalid timezone") from error
        kind = str(body.get("kind") or "event")
        mode = str(body.get("mode") or ("continuous" if kind in ("every", "cron") else "once"))
        if mode not in ("once", "continuous"):
            raise _bad("mode must be once or continuous")
        events = body.get("event_types") or []
        if not isinstance(events, list) or not all(isinstance(e, str) for e in events):
            raise _bad("event_types must be a list of event names")
        actor_type = str(body.get("filter_actor_type") or "") or None
        if actor_type == "agent":
            actor_type = ACTOR_EMPLOYEE
        actor_id = str(body.get("filter_actor_id") or "") or None
        filter_emp = str(body.get("filter_employee_id") or "") or None
        filter_run = str(body.get("filter_run_id") or "") or None
        condition = body.get("condition") or None
        after, interval = _int(body, "after_seconds"), _int(body, "interval_seconds")
        at = _when(body.get("at"), "at")
        cron = str(body.get("cron_expression") or "").strip()
        max_fires = _int(body, "max_fires")
        if actor_type or actor_id:
            if kind != "event" or actor_type not in (ACTOR_MEMBER, ACTOR_EMPLOYEE) or not actor_id:
                raise _bad("actor filter requires an event, member or employee type, and actor ID")
            if filter_emp or filter_run:
                raise _bad("choose an actor filter or employee/run filters")
            if any(e.startswith("task.") for e in events):
                raise _bad("actor filters apply to issue, comment, reaction and attachment changes; "
                           "use employee/run filters for run events")
        if max_fires and (max_fires < 1 or max_fires > 1000 or mode != "continuous"):
            raise _bad("max_fires must be 1–1000 on a repeating rule")
        if condition is not None and kind != "event":
            raise _bad("conditions use kind event")
        scheduled = bool(after or at or interval or cron)
        next_fire: datetime | None = None
        normalized_condition = None
        if kind == "event":
            if scheduled:
                raise _bad("event wakeups cannot contain a schedule")
            if condition is not None:
                if events or filter_emp or filter_run or actor_type or actor_id:
                    raise _bad("a condition cannot be combined with events or filters")
                normalized_condition, events = self._condition(session, issue, condition, principals)
                next_fire = now  # 第一次调度就评估
            else:
                if not events or len(events) > len(EVENT_TYPES):
                    raise _bad("select at least one supported event")
                for e in events:
                    if e in LIFECYCLE_TYPES:
                        raise _bad(f"{e} cannot wake its own issue; subscriptions require an existing, open issue")
                    if e not in EVENT_TYPES:
                        raise _bad(f"unsupported event: {e}")
                events = list(dict.fromkeys(events))
                if filter_run and not all(e.startswith("task.") for e in events):
                    raise _bad("run filter requires run events")
                if filter_emp and not filter_run and not any(e.startswith("task.") for e in events):
                    actor_type, actor_id, filter_emp = ACTOR_EMPLOYEE, filter_emp, None  # 旧写法：等价于 actor=employee
        elif kind == "at":
            if mode != "once":
                raise _bad("single time requires once mode")
            if (at is None) == (not after) or after < 0 or after > MAX_SECONDS:
                raise _bad("provide at or after_seconds (1–31536000)")
            if interval or cron:
                raise _bad("incompatible schedule fields")
            if at is not None and at <= now:
                raise _bad("choose a future time")
            next_fire = at or now + timedelta(seconds=after)
        elif kind == "every":
            if mode != "continuous" or interval < 60 or interval > MAX_SECONDS or at or after or cron:
                raise _bad("every requires continuous mode and interval_seconds between 60 and 31536000")
            next_fire = now + timedelta(seconds=interval)
        elif kind == "cron":
            if mode != "continuous" or at or after or interval:
                raise _bad("cron requires continuous mode without other schedule fields")
            try:
                next_fire = cron_next(cron, tz, now)
            except (ValueError, KeyError):
                next_fire = None
            if next_fire is None:
                raise _bad("cron must have a future occurrence")
        else:
            raise _bad("kind must be event, at, every or cron")
        if kind != "event" and (events or filter_emp or filter_run or actor_type):
            raise _bad("time wakeup cannot contain event filters")
        expires_at, expiry_seconds, on_timeout = self._expiry(body, kind, now)
        if not max_fires and kind == "event" and mode == "continuous":
            max_fires = DEFAULT_MAX_FIRES
        return {
            "instruction": instruction, "kind": kind, "mode": mode, "event_types_json": events,
            "filter_actor_type": actor_type, "filter_actor_id": actor_id, "filter_employee_id": filter_emp,
            "filter_run_id": filter_run, "interval_seconds": interval or None, "cron_expression": cron or None,
            "timezone": tz, "next_fire_at": iso(next_fire) if next_fire else None, "condition_json": normalized_condition,
            "expires_at": expires_at, "expiry_seconds": expiry_seconds, "on_timeout": on_timeout,
            "max_fires": max_fires or None, "parent_comment_id": str(body.get("parent_comment_id") or "") or None,
        }

    @staticmethod
    def _expiry(body: dict[str, Any], kind: str, now: datetime) -> tuple[str | None, int | None, str | None]:
        on_timeout = str(body.get("on_timeout") or "") or None
        expires_at = _when(body.get("expires_at"), "expires_at")
        expires_in = _int(body, "expires_in_seconds")
        has = expires_at is not None or bool(expires_in)
        if on_timeout not in (None, "end", "wake"):
            raise _bad("on_timeout must be end or wake")
        if kind == "at" and (has or on_timeout):
            raise _bad("a single-time wakeup ends when it fires; it takes no deadline")
        if expires_at is not None and expires_in:
            raise _bad("provide expires_at or expires_in_seconds, not both")
        if not has and on_timeout:
            raise _bad("on_timeout requires a deadline")
        if on_timeout == "wake" and kind != "event":
            raise _bad("only event wakeups can wake the target on timeout")
        if not has:
            return None, None, None
        on_timeout = on_timeout or "end"
        if expires_in:
            if expires_in < 60 or expires_in > MAX_SECONDS:
                raise _bad("expires_in_seconds must be between 60 and 31536000")
            return iso(now + timedelta(seconds=expires_in)), expires_in, on_timeout
        assert expires_at is not None
        if expires_at <= now or expires_at - now > timedelta(seconds=MAX_SECONDS):
            raise _bad("expires_at must be in the future and within one year")
        return iso(expires_at), None, on_timeout

    @staticmethod
    def _condition(session: Session, issue: tm.TeamIssue, raw: Any,
                   principals: access.Principals) -> tuple[dict[str, Any], list[str]]:
        """规范化条件，返回 (条件, 能提前触发评估的同任务事件)。"""
        def bad(msg: str) -> TeamError:
            return _bad(f"invalid condition: {msg}")

        if not isinstance(raw, dict):
            raise bad("unreadable condition")
        ctype, space_id = raw.get("type"), issue.space_id
        if ctype == "issue_field":
            field = raw.get("field")
            if field == "status":
                value = raw.get("value")
                if not isinstance(value, str) or not value:
                    raise bad("status value must be a status key")
                if value not in BUILTIN_CATEGORY and session.scalar(select(tm.TeamStatus.id).where(
                        tm.TeamStatus.space_id == space_id, tm.TeamStatus.key == value)) is None:
                    raise bad("unknown status")
                return {"type": ctype, "field": field, "value": value}, ["issue.status_changed"]
            if field == "assignee":
                atype = ACTOR_EMPLOYEE if raw.get("assignee_type") == "agent" else raw.get("assignee_type")
                aid = str(raw.get("assignee_id") or "")
                if atype == ACTOR_MEMBER:
                    found = member_role(session, space_id, aid) is not None
                elif atype == ACTOR_EMPLOYEE:
                    emp = session.get(tm.TeamEmployee, aid) if aid else None
                    found = emp is not None and emp.space_id == space_id
                elif atype == ACTOR_SQUAD:
                    squad = session.get(tm.TeamSquad, aid) if aid else None
                    found = squad is not None and squad.space_id == space_id
                else:
                    raise bad("assignee_type must be member, employee or squad")
                if not found:
                    raise bad("unknown assignee")
                return ({"type": ctype, "field": field, "assignee_type": atype, "assignee_id": aid},
                        ["issue.assignee_changed"])
            if field == "label":
                label = session.get(tm.TeamLabel, str(raw.get("label_id") or "")) if raw.get("label_id") else None
                if label is None or label.space_id != space_id:
                    raise bad("unknown label")
                return {"type": ctype, "field": field, "label_id": label.id}, ["issue.labels_changed"]
            if field == "property":
                prop = session.get(tm.TeamProperty, str(raw.get("property_id") or "")) if raw.get("property_id") else None
                if prop is None or prop.space_id != space_id or prop.archived_at:
                    raise bad("unknown property")
                value = raw.get("value")
                if value is None or len(_jdump(value)) > 1024:
                    raise bad("property value must be a JSON value within 1 KB")
                return ({"type": ctype, "field": field, "property_id": prop.id, "value": value},
                        ["issue.properties_changed"])
            raise bad("field must be status, assignee, label or property")
        if ctype == "children_done":
            if raw.get("each_stage"):
                raise bad("each_stage is reserved for the platform's sub-issue rule")
            stage = raw.get("stage")
            if stage is not None and (isinstance(stage, bool) or not isinstance(stage, int) or not 1 <= stage <= 1000):
                raise bad("stage must be a positive number")
            out: dict[str, Any] = {"type": ctype}
            if stage is not None:
                out["stage"] = stage
            return out, [CHILDREN_CHANGED]
        if ctype == "pull_request":
            if raw.get("event") not in ("checks_finished", "merged", "conflicts"):
                raise bad("event must be checks_finished, merged or conflicts")
            return {"type": ctype, "event": raw["event"]}, []
        if ctype == "other_issue":
            other = _watched_issue(session, space_id, raw)
            if other is None or not access.allows(session, space_id, other.project_id, principals):
                raise bad("unknown issue")
            if other.id == issue.id:
                raise bad("watch another issue, not this one")
            if raw.get("state") not in ("done", "ended", "in_review", "blocked"):
                raise bad("state must be done, ended, in_review or blocked")
            space = session.get(tm.TeamSpace, space_id)
            identifier = f"{space.issue_prefix}-{other.number}" if space else str(other.number)
            return {"type": ctype, "issue_id": other.id, "state": raw["state"], "identifier": identifier}, []
        raise bad("type must be issue_field, children_done, pull_request or other_issue")

    # ------------------------------------------------------------------
    # 权限
    # ------------------------------------------------------------------

    @staticmethod
    def authorized(session: Session, space_id: str, principal: str | None, emp: tm.TeamEmployee | None,
                   project_id: str | None = None, condition: dict[str, Any] | None = None) -> bool:
        """登记的人仍是成员、仍能让目标员工干活（Multica authorize）。"""
        if not principal or emp is None or emp.space_id != space_id or emp.archived_at:
            return False
        if member_role(session, space_id, principal) is None:
            return False
        principals = access.employee_principals(emp, principal)
        return (can_invoke_employee(session, emp, actor_type=ACTOR_MEMBER, actor_id=principal)
                and access.allows(session, space_id, project_id, principals)
                and _condition_visible(session, space_id, condition, principals))

    @staticmethod
    def _managed(session: Session, issue: tm.TeamIssue, wakeup_id: str, principal: str | None) -> tm.TeamWakeup:
        """登记人或团队空间 owner/admin 才能改 / 停 / 删；系统规则走单独接口。"""
        if not principal:
            raise _forbidden("a human originator is required")
        role = member_role(session, issue.space_id, principal)
        if role is None:
            raise _forbidden()
        w = session.get(tm.TeamWakeup, wakeup_id, with_for_update=True, populate_existing=True)
        if w is None or w.issue_id != issue.id or not _rule_visible(session, w, access.member(principal)):
            raise TeamNotFound("wakeup not found", "team_wakeup_not_found")
        if w.system_rule:
            raise _forbidden("system rules are managed on the issue's system wakeup")
        if w.created_by != principal and role not in (ROLE_OWNER, ROLE_ADMIN):
            raise _forbidden()
        return w

    # ------------------------------------------------------------------
    # 登记 / 替换 / 重新打开（Multica save）
    # ------------------------------------------------------------------

    @staticmethod
    def _stored_input(w: tm.TeamWakeup) -> dict[str, Any]:
        body: dict[str, Any] = {
            "employee_id": w.employee_id, "instruction": w.instruction, "kind": w.kind, "mode": w.mode,
            "event_types": [] if w.condition_json else list(w.event_types_json or []),
            "filter_actor_type": w.filter_actor_type, "filter_actor_id": w.filter_actor_id,
            "filter_employee_id": w.filter_employee_id, "filter_run_id": w.filter_run_id,
            "parent_comment_id": w.parent_comment_id, "interval_seconds": w.interval_seconds,
            "cron_expression": w.cron_expression, "timezone": w.timezone, "on_timeout": w.on_timeout,
            "condition": w.condition_json, "max_fires": w.max_fires,
        }
        if w.expiry_seconds:
            body["expires_in_seconds"] = w.expiry_seconds
        elif w.expires_at:
            body["expires_at"] = w.expires_at
        return body

    def save(self, session: Session, issue: tm.TeamIssue, *, principal: str | None, body: dict[str, Any] | None,
             source_run_id: str | None = None, existing_id: str | None = None,
             enable: dict[str, Any] | None = None) -> tm.TeamWakeup:
        if not principal:
            raise _forbidden("a human originator is required")
        if _closed(session, issue):
            raise _bad("issue is closed")
        now = now_dt()
        old = self._managed(session, issue, existing_id, principal) if existing_id else None
        if enable is not None:
            assert old is not None
            revision = enable.get("revision")
            if isinstance(revision, bool) or not isinstance(revision, int) or revision < 1:
                raise _bad("revision is required")
            if int(old.revision) != revision:
                raise TeamConflict("wakeup changed; refresh and retry", "team_wakeup_conflict")
            body = self._stored_input(old)
            if enable.get("at") and old.kind != "at":
                raise _bad("only single-time wakeups accept a new time")
            if old.enabled:
                if enable.get("rearm") or enable.get("at"):
                    raise TeamConflict("wakeup changed; refresh and retry", "team_wakeup_conflict")
                return old
            if old.mode == "once" and (not old.disabled_at or old.last_run_id):
                if not enable.get("rearm"):
                    raise _bad("consumed one-shot requires explicit rearm")
                if self._rule_runs(session, old.id, UNFINISHED):
                    raise TeamConflict("previous run is still active", "team_wakeup_conflict")
            if old.kind == "at":
                at = _when(enable.get("at"), "at") or _dt(old.next_fire_at)
                if at is None or at <= now:
                    raise _bad("choose a future time")
                body["at"] = iso(at)
        body = dict(body or {})
        emp_id = str(body.get("employee_id") or "")
        if not emp_id:
            raise _bad("employee_id is required")
        emp = session.get(tm.TeamEmployee, emp_id)
        if not self.authorized(session, issue.space_id, principal, emp, issue.project_id):
            raise _forbidden()
        assert emp is not None
        fields = self.normalize(session, issue, body, now, access.employee_principals(emp, principal))
        if fields["filter_actor_id"]:
            if fields["filter_actor_type"] == ACTOR_MEMBER:
                found = member_role(session, issue.space_id, fields["filter_actor_id"]) is not None
            else:
                fe = session.get(tm.TeamEmployee, fields["filter_actor_id"])
                found = fe is not None and fe.space_id == issue.space_id
            if not found:
                raise _forbidden()
        if fields["filter_employee_id"]:
            fe = session.get(tm.TeamEmployee, fields["filter_employee_id"])
            if fe is None or fe.space_id != issue.space_id:
                raise _forbidden()
        if fields["parent_comment_id"]:
            parent = session.get(tm.TeamComment, fields["parent_comment_id"])
            if parent is None or parent.issue_id != issue.id or parent.deleted_at:
                raise _bad("comment not found")
        target_run = None
        if fields["filter_run_id"]:
            target_run = session.get(tm.TeamRun, fields["filter_run_id"])
            if target_run is None or target_run.issue_id != issue.id:
                raise _bad("run does not belong to this issue")
            if fields["filter_employee_id"] and fields["filter_employee_id"] != target_run.employee_id:
                raise _bad("run and employee filters disagree")
        self._check_capacity(session, issue, exclude=old.id if old else None)
        stamp = iso(now)
        if old is not None:
            self._discard(session, old.id)
            self._cancel_unstarted(session, old.id)
            w = old
            w.revision = int(w.revision or 1) + 1
        else:
            w = tm.TeamWakeup(id=new_id("twk"), space_id=issue.space_id, issue_id=issue.id, revision=1,
                              created_at=stamp)
            session.add(w)
        for key, value in fields.items():
            setattr(w, key, value)
        w.employee_id, w.created_by, w.source_run_id = emp.user_id, principal, source_run_id
        w.enabled, w.disabled_at, w.timed_out_at, w.paused_reason = True, None, None, None
        w.fire_count, w.condition_state, w.last_run_id, w.last_error = 0, "", None, None
        w.updated_at = stamp
        session.flush()
        if w.condition_json and w.condition_json.get("type") == "pull_request" \
                and w.condition_json.get("event") == "checks_finished":
            # 已经跑完的检查多半属于刚被替换掉的提交：记下基线，等更新的结果
            met, fingerprint, _, diagnostic = self.evaluate(session, w)
            self._diagnose(w, diagnostic)
            w.condition_state = fingerprint if met else ""
            w.next_fire_at = None
        if old is None:
            source_emp = _source_employee(session, w)
            _activity(session, w, "wakeup_created", actor_type=ACTOR_EMPLOYEE if source_emp else ACTOR_MEMBER,
                      actor_id=source_emp or principal)
        # 登记时那次运行已经结束：在同一事务里补一条快照回执，不会漏掉刚结束的运行
        if target_run is not None and target_run.status in TERMINAL_RUN \
                and RUN_EVENTS[target_run.status] in (w.event_types_json or []):
            etype = RUN_EVENTS[target_run.status]
            self._add_receipt(session, w, etype, {
                "event_id": f"{target_run.id}:{target_run.status}", "event_type": etype, "version": 1,
                "occurred_at": target_run.completed_at, "observed_at": stamp, "registration_snapshot": True,
                "space_id": issue.space_id, "issue_id": issue.id, "run_id": target_run.id,
                "source_run_id": target_run.id, "status": target_run.status, "employee_id": target_run.employee_id,
                "actor_type": ACTOR_EMPLOYEE, "actor_id": target_run.employee_id,
                "retry_of_run_id": target_run.retry_of_run_id, "rerun_of_run_id": target_run.rerun_of_run_id,
            })
            if w.mode == "once":
                w.enabled = False
        _publish(session, "wakeup:created" if old is None else "wakeup:updated", w)
        return w

    @staticmethod
    def _check_capacity(session: Session, issue: tm.TeamIssue, exclude: str | None) -> None:
        # 上限按空间 / 任务数，锁空间行让并发登记排队，后一个能数到前一个刚启用的规则
        session.get(tm.TeamSpace, issue.space_id, with_for_update=True, populate_existing=True)
        rows = session.execute(select(tm.TeamWakeup.id, tm.TeamWakeup.issue_id).where(
            tm.TeamWakeup.space_id == issue.space_id, tm.TeamWakeup.enabled.is_(True),
            tm.TeamWakeup.system_rule.is_(None))).all()
        rows = [r for r in rows if r[0] != exclude]
        if sum(1 for r in rows if r[1] == issue.id) >= PER_ISSUE_LIMIT or len(rows) >= PER_SPACE_LIMIT:
            raise _bad(f"at most {PER_ISSUE_LIMIT} wakeups per issue and {PER_SPACE_LIMIT} per team space can be "
                       "enabled", "wakeup_capacity_exceeded")

    # ------------------------------------------------------------------
    # 停用 / 删除 / 立即唤醒 / 改指令 / 打卡
    # ------------------------------------------------------------------

    def disable(self, session: Session, issue: tm.TeamIssue, wakeup_id: str, principal: str | None) -> tm.TeamWakeup:
        """只撤回还没领走的工作；已在跑的运行用普通的停止。"""
        w = self._managed(session, issue, wakeup_id, principal)
        w.enabled, w.disabled_at, w.updated_at = False, w.disabled_at or iso(), iso()
        self._discard(session, w.id)
        self._cancel_unstarted(session, w.id)
        _publish(session, "wakeup:updated", w)
        return w

    def delete(self, session: Session, issue: tm.TeamIssue, wakeup_id: str, principal: str | None) -> None:
        w = self._managed(session, issue, wakeup_id, principal)
        self._cancel_unstarted(session, w.id)
        session.execute(delete(tm.TeamWakeupReceipt).where(tm.TeamWakeupReceipt.wakeup_id == w.id))
        _publish(session, "wakeup:deleted", w)
        session.delete(w)

    def trigger(self, session: Session, issue: tm.TeamIssue, wakeup_id: str, principal: str | None) -> tm.TeamWakeup:
        """「立即唤醒」：像规则触发了一样排一次运行，走普通调度；不受防失控限制。"""
        w = self._managed(session, issue, wakeup_id, principal)
        if _closed(session, issue):
            raise _bad("issue is closed")
        if w.disabled_at:
            raise _bad("turn the wakeup on first")
        if w.mode == "once" and w.last_run_id:
            # 只触发一次的规则已经触发过：派发时会丢掉这次输入（同 Multica），不能回 200 却什么都不做
            raise _bad("this one-time wakeup has already fired; turn it on again first")
        if not self.authorized(session, issue.space_id, principal, session.get(tm.TeamEmployee, w.employee_id),
                               issue.project_id, w.condition_json):
            raise _forbidden()
        key = new_id("manual")
        self._add_receipt(session, w, MANUAL, {"event_id": key, "requested_at": iso(), "actor_type": ACTOR_MEMBER,
                                               "actor_id": principal})
        self.dispatch(session, w, now_dt())
        return w

    def edit_instruction(self, session: Session, issue: tm.TeamIssue, wakeup_id: str, principal: str | None,
                         body: dict[str, Any]) -> None:
        """只改指令：不动修订、待处理输入和已排队的运行（Multica EditInstruction）。"""
        instruction = str(body.get("instruction") or "").strip()
        revision = body.get("revision")
        if not instruction or len(instruction.encode("utf-8")) > INSTRUCTION_MAX or not isinstance(revision, int) \
                or isinstance(revision, bool) or revision < 1:
            raise _bad("instruction must be 1–12000 bytes and revision is required")
        w = self._managed(session, issue, wakeup_id, principal)
        if not self.authorized(session, issue.space_id, principal, session.get(tm.TeamEmployee, w.employee_id),
                               issue.project_id, w.condition_json):
            raise _forbidden()
        if int(w.revision) != revision or w.instruction != str(body.get("expected_instruction") or ""):
            raise TeamConflict("wakeup changed; refresh and retry", "team_wakeup_conflict")
        w.instruction, w.updated_at = instruction, iso()
        _publish(session, "wakeup:updated", w)

    def checkin(self, session: Session, issue: tm.TeamIssue, wakeup_id: str, ident: RunIdentity, note: str) -> None:
        """定期检查什么都没发现时安静收尾：记下说明，本次运行不补兜底评论。只认这条规则自己起的、正在跑的运行。"""
        note = (note or "").strip()
        if not note or len(note) > CHECKIN_MAX:
            raise _bad(f"note must contain 1–{CHECKIN_MAX} characters")
        run = session.get(tm.TeamRun, ident.run_id)
        if run is None or run.issue_id != issue.id or run.employee_id != ident.employee_id \
                or (run.context_json or {}).get("wakeup_id") != wakeup_id:
            raise _forbidden()
        if run.status != "running":
            raise TeamConflict("only a running check can check in", "team_wakeup_conflict")
        w = session.get(tm.TeamWakeup, wakeup_id)
        if w is None or w.issue_id != issue.id:
            raise TeamNotFound("wakeup not found", "team_wakeup_not_found")
        if w.kind not in ("every", "cron"):
            raise _bad("check-ins are for scheduled checks; post a comment instead")
        stamp = iso()
        run.context_json = {**(run.context_json or {}), "wakeup_checkin": {"note": note, "at": stamp}}
        w.last_checkin_note, w.updated_at = note, stamp
        _activity(session, w, "wakeup_checkin", {"note": note, "run_id": run.id}, actor_type=ACTOR_EMPLOYEE,
                  actor_id=run.employee_id)
        _publish(session, "wakeup:updated", w)

    def rule_runs(self, session: Session, w: tm.TeamWakeup) -> list[dict[str, Any]]:
        """最近 10 次运行、触发它的事件、打卡说明、有没有发评论。"""
        rows = session.scalars(select(tm.TeamRun).where(tm.TeamRun.comment_thread_id == w.id,
                                                        tm.TeamRun.issue_id == w.issue_id)
                               .order_by(tm.TeamRun.created_at.desc(), tm.TeamRun.id.desc()).limit(10))
        out = []
        for run in rows:
            c = run.context_json or {}
            facts = (c.get("wakeup_evidence") or {}).get("facts") or []
            commented = session.scalar(select(tm.TeamComment.id).where(
                tm.TeamComment.issue_id == run.issue_id, tm.TeamComment.source_run_id == run.id).limit(1))
            out.append({"id": run.id, "status": run.status, "employee_id": run.employee_id,
                        "created_at": run.created_at, "started_at": run.started_at,
                        "completed_at": run.completed_at,
                        "checkin_note": (c.get("wakeup_checkin") or {}).get("note", "")
                        if isinstance(c.get("wakeup_checkin"), dict) else "",
                        "triggers": sorted({f.get("event_type") for f in facts if f.get("event_type")}),
                        "commented": commented is not None})
        return out

    # ------------------------------------------------------------------
    # 回执与运行的小工具
    # ------------------------------------------------------------------

    @staticmethod
    def _rule_runs(session: Session, wakeup_id: str, statuses: tuple[str, ...]) -> list[tm.TeamRun]:
        """这条规则自己起的运行（入队时线程 id 就是规则 id，自动重试继承）。"""
        return list(session.scalars(select(tm.TeamRun).where(tm.TeamRun.comment_thread_id == wakeup_id,
                                                             tm.TeamRun.status.in_(statuses))
                                    .order_by(tm.TeamRun.created_at)))

    def _cancel_unstarted(self, session: Session, wakeup_id: str) -> None:
        runs = self.ctx.services.get("runs")
        for run in self._rule_runs(session, wakeup_id, ("queued", "deferred")):
            if run.started_at is None and runs is not None:
                runs.cancel(session, run.id, actor_type=ACTOR_SYSTEM, actor_id="")

    @staticmethod
    def _pending(session: Session, w: tm.TeamWakeup) -> list[tm.TeamWakeupReceipt]:
        return list(session.scalars(select(tm.TeamWakeupReceipt).where(
            tm.TeamWakeupReceipt.wakeup_id == w.id, tm.TeamWakeupReceipt.revision == w.revision,
            tm.TeamWakeupReceipt.processed_at.is_(None)).order_by(tm.TeamWakeupReceipt.created_at)))

    @staticmethod
    def _discard(session: Session, wakeup_id: str) -> None:
        stamp = iso()
        for r in session.scalars(select(tm.TeamWakeupReceipt).where(
                tm.TeamWakeupReceipt.wakeup_id == wakeup_id, tm.TeamWakeupReceipt.processed_at.is_(None))):
            r.processed_at = stamp

    @staticmethod
    def _add_receipt(session: Session, w: tm.TeamWakeup, event_type: str, payload: dict[str, Any]) -> None:
        """同规则同修订同事件类型只留一条待处理：保留第一次的时间与次数，换成最新的来源引用。"""
        pending = session.scalar(select(tm.TeamWakeupReceipt).where(
            tm.TeamWakeupReceipt.wakeup_id == w.id, tm.TeamWakeupReceipt.revision == w.revision,
            tm.TeamWakeupReceipt.event_type == event_type, tm.TeamWakeupReceipt.processed_at.is_(None),
            tm.TeamWakeupReceipt.run_id.is_(None)).limit(1))
        if pending is None:
            wake_job(session, "wakeups")
            session.add(tm.TeamWakeupReceipt(
                id=new_id("twr"), wakeup_id=w.id, revision=w.revision, event_type=event_type, coalesced_count=1,
                payload_json={**payload, "coalesced_count": 1,
                              "first_occurred_at": payload.get("occurred_at") or payload.get("requested_at")},
                created_at=iso()))
            return
        old = pending.payload_json or {}
        if old.get("event_id") and old.get("event_id") == payload.get("event_id"):
            return
        wake_job(session, "wakeups")
        pending.coalesced_count = int(pending.coalesced_count or 1) + 1
        pending.payload_json = {**payload, "coalesced_count": pending.coalesced_count,
                                "first_occurred_at": old.get("first_occurred_at")}

    # ------------------------------------------------------------------
    # 捕获（Multica capture_issue_wakeup，在源事务里）
    # ------------------------------------------------------------------

    def capture(self, session: Session, issue: tm.TeamIssue | None, event_type: str, *, key: str,
                run_id: str | None = None, employee_id: str | None = None, actor_type: str = ACTOR_SYSTEM,
                actor_id: str = "", handed_to: str | None = None, **extra: Any) -> None:
        if issue is None:
            return
        # ``run.status`` is usually dirty when the bus handler runs from ``_set_status``.  Nothing in this
        # capture may autoflush it (the closed check, the rule lookup and the receipt lookup all SELECT): the
        # extra UPDATE can deadlock with the node poll transaction that is dispatching the same run.
        with session.no_autoflush:
            if _closed(session, issue):
                return
            rules = [w for w in session.scalars(select(tm.TeamWakeup).where(
                tm.TeamWakeup.issue_id == issue.id, tm.TeamWakeup.enabled.is_(True), tm.TeamWakeup.kind == "event",
                tm.TeamWakeup.system_rule.is_(None))) if event_type in (w.event_types_json or [])]
            if not rules:
                return
            source = session.get(tm.TeamRun, run_id) if run_id else None
            if employee_id is None and actor_type == ACTOR_EMPLOYEE:
                employee_id = actor_id or None
            payload = {"event_id": key, "event_type": event_type, "version": 1, "occurred_at": iso(),
                       "space_id": issue.space_id, "issue_id": issue.id, "source_run_id": run_id,
                       "employee_id": employee_id, "actor_type": actor_type or ACTOR_SYSTEM,
                       "actor_id": actor_id or employee_id or "", **extra}
            for w in rules:
                if w.filter_actor_type and (w.filter_actor_type != payload["actor_type"]
                                            or w.filter_actor_id != payload["actor_id"]):
                    continue
                if w.filter_employee_id and w.filter_employee_id != employee_id:
                    continue
                if w.filter_run_id and w.filter_run_id != run_id:
                    continue
                if run_id and (w.source_run_id == run_id or (source is not None and source.comment_thread_id == w.id)):
                    continue  # 登记它的那次运行、它自己起的运行产生的事件不算
                if event_type.startswith("issue.") and handed_to and w.employee_id == handed_to:
                    continue  # 这次写入本身就把任务交给了它，会起一次运行，不重复唤醒
                self._add_receipt(session, w, event_type, payload)

    def _issue_events(self, session: Session, issue: tm.TeamIssue, prev: dict[str, Any], changes: set[str],
                      actor_type: str, actor_id: str, run_id: str | None) -> None:
        if not issue or _closed(session, issue):
            return
        meaningful = sorted({c.removesuffix("_json") for c in changes - {"position", "attachments"}})
        handed_to = None
        if changes & {"assignee_type", "assignee_id"}:
            if issue.assignee_type == ACTOR_EMPLOYEE:
                handed_to = issue.assignee_id
            elif issue.assignee_type == ACTOR_SQUAD:
                squad = session.get(tm.TeamSquad, issue.assignee_id)
                handed_to = squad.leader_id if squad else None
        kw = {"run_id": run_id, "actor_type": actor_type, "actor_id": actor_id, "handed_to": handed_to}
        base = f"{issue.id}:{issue.revision}"
        if meaningful:
            self.capture(session, issue, "issue.updated", key=f"{base}:updated", changed_fields=meaningful, **kw)
        specialized = (("status", "issue.status_changed"), ("parent_id", "issue.parent_changed"),
                       ("project_id", "issue.project_changed"), ("labels", "issue.labels_changed"))
        for field, etype in specialized:
            if field in changes:
                self.capture(session, issue, etype, key=f"{base}:{etype}", **kw)
        if changes & {"assignee_type", "assignee_id"}:
            self.capture(session, issue, "issue.assignee_changed", key=f"{base}:assignee", **kw)
        for bag in ("properties", "metadata"):  # 只带改了哪些键，不带值（Multica capture_issue_collaboration_wakeup）
            if f"{bag}_json" in changes:
                before, after = prev.get(f"{bag}_json") or {}, getattr(issue, f"{bag}_json") or {}
                keys = sorted(k for k in set(before) | set(after) if before.get(k) != after.get(k))
                self.capture(session, issue, f"issue.{bag}_changed", key=f"{base}:{bag}", changed_keys=keys, **kw)
        if "attachments" in changes:
            self.capture(session, issue, "attachment.attached", key=f"{base}:attachments", target_type="issue", **kw)

    def _children_changed(self, session: Session, parent_id: str | None, child: tm.TeamIssue, actor_type: str,
                          actor_id: str, run_id: str | None) -> None:
        if parent_id:
            self.capture(session, session.get(tm.TeamIssue, parent_id), CHILDREN_CHANGED,
                         key=f"{child.id}:{child.revision}:{parent_id}", run_id=run_id, actor_type=actor_type,
                         actor_id=actor_id, child_id=child.id)

    # 领域事件订阅 ------------------------------------------------------

    def on_issue_created(self, session: Session, issue: tm.TeamIssue, actor_type: str, actor_id: str,
                         run_id: str | None = None, **_: Any) -> None:
        self._children_changed(session, issue.parent_id, issue, actor_type, actor_id, run_id)

    def on_issue_updated(self, session: Session, issue: tm.TeamIssue, prev: dict[str, Any], changes: set[str],
                         actor_type: str, actor_id: str, run_id: str | None = None, **_: Any) -> None:
        wake_job(session, "wakeups", key=f"issue:{issue.id}")
        if "status" in changes and _closed(session, issue):
            self.stop_closed(session, issue)
        else:
            self._issue_events(session, issue, prev, changes, actor_type, actor_id, run_id)
        if changes & {"status", "parent_id", "stage"}:
            for parent_id in {issue.parent_id, prev.get("parent_id")} - {None}:
                self._children_changed(session, parent_id, issue, actor_type, actor_id, run_id)

    def on_issue_deleted(self, session: Session, issue: tm.TeamIssue, **_: Any) -> None:
        wake_job(session, "wakeups", key=f"issue:{issue.id}")
        self._children_changed(session, issue.parent_id, issue, ACTOR_SYSTEM, "", None)
        ids = list(session.scalars(select(tm.TeamWakeup.id).where(tm.TeamWakeup.issue_id == issue.id)))
        if ids:
            session.execute(delete(tm.TeamWakeupReceipt).where(tm.TeamWakeupReceipt.wakeup_id.in_(ids)))
            session.execute(delete(tm.TeamWakeup).where(tm.TeamWakeup.id.in_(ids)))

    def on_comment_created(self, session: Session, comment: tm.TeamComment, issue: tm.TeamIssue, actor_type: str,
                           actor_id: str, run_id: str | None = None, **_: Any) -> None:
        if actor_type == ACTOR_MEMBER and not member_role(session, issue.space_id, actor_id):
            return
        run_id = run_id or comment.source_run_id
        refs = {"comment_id": comment.id, "thread_id": comment.thread_root_id or comment.id,
                "parent_id": comment.parent_id, "author_type": comment.author_type, "author_id": comment.author_id}
        self.capture(session, issue, "comment.created", key=f"{comment.id}:created", run_id=run_id,
                     actor_type=actor_type, actor_id=actor_id, **refs)
        attachments = list(session.scalars(select(tm.TeamAttachment.id).where(tm.TeamAttachment.comment_id == comment.id)))
        if attachments:
            self.capture(session, issue, "attachment.attached", key=f"{comment.id}:attachments", run_id=run_id,
                         actor_type=actor_type, actor_id=actor_id, target_type="comment", comment_id=comment.id,
                         attachment_ids=attachments)

    def on_comment_updated(self, session: Session, comment: tm.TeamComment, issue: tm.TeamIssue, actor_type: str,
                           actor_id: str, run_id: str | None = None, **_: Any) -> None:
        self.capture(session, issue, "comment.updated", key=f"{comment.id}:updated:{comment.updated_at}",
                     run_id=run_id, actor_type=actor_type,
                     actor_id=actor_id, comment_id=comment.id, thread_id=comment.thread_root_id or comment.id,
                     author_type=comment.author_type, author_id=comment.author_id)

    def on_comment_deleted(self, session: Session, comment: tm.TeamComment, issue: tm.TeamIssue, actor_type: str = "",
                           actor_id: str = "", run_id: str | None = None, **_: Any) -> None:
        self.capture(session, issue, "comment.deleted", key=f"{comment.id}:deleted", run_id=run_id,
                     actor_type=actor_type, actor_id=actor_id, comment_id=comment.id,
                     thread_id=comment.thread_root_id or comment.id)

    def on_resolution(self, event_type: str) -> Any:
        def handler(session: Session, comment: tm.TeamComment, issue: tm.TeamIssue, actor_type: str, actor_id: str,
                    run_id: str | None = None, **_: Any) -> None:
            self.capture(session, issue, event_type, key=f"{comment.id}:{event_type}:{comment.updated_at}",
                         run_id=run_id, actor_type=actor_type, actor_id=actor_id, comment_id=comment.id,
                         thread_id=comment.thread_root_id or comment.id,
                         conclusion_comment_id=comment.conclusion_comment_id)
        return handler

    def on_reaction(self, event_type: str) -> Any:
        def handler(session: Session, reaction: Any, target: Any, actor_type: str, actor_id: str,
                    run_id: str | None = None, **_: Any) -> None:
            issue_id = target.id if reaction.target_type == "issue" else getattr(target, "issue_id", None)
            self.capture(session, session.get(tm.TeamIssue, issue_id) if issue_id else None, event_type,
                         key=f"{reaction.id}:{event_type}", run_id=run_id, actor_type=actor_type, actor_id=actor_id,
                         target_type=reaction.target_type, target_id=reaction.target_id, reaction_id=reaction.id,
                         emoji=reaction.emoji)
        return handler

    def on_attachment_detached(self, session: Session, attachment: tm.TeamAttachment, issue: tm.TeamIssue,
                               actor_type: str, actor_id: str, run_id: str | None = None, **_: Any) -> None:
        self.capture(session, issue, "attachment.detached", key=f"{attachment.id}:detached", run_id=run_id,
                     actor_type=actor_type, actor_id=actor_id, attachment_id=attachment.id,
                     target_type="comment" if attachment.comment_id else "issue",
                     target_id=attachment.comment_id or attachment.issue_id)

    def on_run_status_changed(self, session: Session, run: tm.TeamRun, prev_status: str | None, **_: Any) -> None:
        etype = RUN_EVENTS.get(run.status)
        if not run.issue_id or etype is None or run.status == prev_status:
            return
        wake_job(session, "wakeups")
        self.capture(session, session.get(tm.TeamIssue, run.issue_id), etype, key=f"{run.id}:{run.status}",
                     run_id=run.id, employee_id=run.employee_id, actor_type=ACTOR_EMPLOYEE, actor_id=run.employee_id,
                     status=run.status, retry_of_run_id=run.retry_of_run_id, rerun_of_run_id=run.rerun_of_run_id)

    def stop_closed(self, session: Session, issue: tm.TeamIssue) -> None:
        """任务进入 done / closed 类状态：停用它全部规则、取消没开始的唤醒运行；重开不自动恢复。系统规则只是歇着。"""
        stamp = iso()
        for w in session.scalars(select(tm.TeamWakeup).where(tm.TeamWakeup.issue_id == issue.id,
                                                             tm.TeamWakeup.system_rule.is_(None))):
            if w.disabled_at is None:
                w.enabled, w.disabled_at, w.updated_at = False, stamp, stamp
                _publish(session, "wakeup:updated", w)
            self._discard(session, w.id)
            self._cancel_unstarted(session, w.id)

    # ------------------------------------------------------------------
    # 条件
    # ------------------------------------------------------------------

    def evaluate(self, session: Session, w: tm.TeamWakeup) -> tuple[bool, str, dict[str, Any], str | None]:
        """返回 (是否满足, 满足时的事实指纹, 给数字员工看的观察, 可恢复的诊断)。"""
        c = w.condition_json or {}
        issue = session.get(tm.TeamIssue, w.issue_id)
        assert issue is not None
        ctype = c.get("type")
        if ctype == "issue_field":
            field = c.get("field")
            if field == "status":
                return issue.status == c.get("value"), f"status:{issue.status}", {"status": issue.status}, None
            if field == "assignee":
                met = (issue.assignee_type, issue.assignee_id) == (c.get("assignee_type"), c.get("assignee_id"))
                return (met, f"assignee:{issue.assignee_type or ''}:{issue.assignee_id or ''}",
                        {"assignee_type": issue.assignee_type, "assignee_id": issue.assignee_id}, None)
            if field == "label":
                attached = session.get(tm.TeamIssueLabel, (issue.id, c.get("label_id"))) is not None
                return attached, "label", {"label_id": c.get("label_id"), "attached": attached}, None
            if field == "property":
                value = (issue.properties_json or {}).get(c.get("property_id"))
                return (_jdump(value) == _jdump(c.get("value")), f"property:{_jdump(value)}",
                        {"property_id": c.get("property_id"), "value": value}, None)
        if ctype == "children_done":
            rows = session.execute(select(tm.TeamIssue.stage, tm.TeamIssue.status).where(
                tm.TeamIssue.parent_id == issue.id)).all()
            stage = c.get("stage")
            total = done = in_stage = 0
            for child_stage, status in rows:
                if stage is not None and (child_stage is None or child_stage > stage):
                    continue
                total += 1
                in_stage += int(stage is not None and child_stage == stage)
                done += int(effective_status(session, issue.space_id, status) in ("done", "cancelled"))
            met = total > 0 and done == total and (stage is None or in_stage > 0)
            return met, f"children:{total}", {"finished": done, "total": total}, None
        if ctype == "pull_request":
            prs = session.execute(
                select(tm.TeamPullRequest).join(tm.TeamIssuePullRequest,
                                                tm.TeamIssuePullRequest.pull_request_id == tm.TeamPullRequest.id)
                .where(tm.TeamIssuePullRequest.issue_id == issue.id, tm.TeamIssuePullRequest.excluded.is_(False))
            ).scalars().all()
            if not prs:
                return False, "", {}, PR_NOT_LINKED
            event = c.get("event")
            keys, seen, missing, unverified = [], [], False, False
            for pr in prs:
                missing = missing or not pr.head_sha
                if event == "merged" and pr.state == "merged":
                    keys.append(str(pr.number))
                    seen.append({"number": pr.number, "state": pr.state})
                elif event == "checks_finished" and pr.head_sha and pr.ci_state in ("passed", "failed"):
                    keys.append(f"{pr.number}@{pr.head_sha}:{pr.ci_state}")
                    seen.append({"number": pr.number, "head_sha": pr.head_sha, "checks": pr.ci_state})
                elif event == "conflicts" and pr.state in OPEN_STATES:
                    # 结论必须查在当前提交上：推了新提交前的结论不算，查还没到当前提交的算「还在等快照」
                    if not (pr.conflict_sha and pr.conflict_sha == pr.head_sha):
                        unverified = True
                    elif pr.conflicted:
                        # 用 PR id：同编号的 fork PR 在同一个 head 上也要分开
                        keys.append(f"{pr.id}@{pr.head_sha}:conflicting")
                        seen.append({"number": pr.number, "head_sha": pr.head_sha, "mergeable": "conflicting"})
            if not keys and ((event == "checks_finished" and missing) or (event == "conflicts" and unverified)):
                return False, "", {}, PR_SNAPSHOT_PENDING
            return bool(keys), "pr:" + ",".join(sorted(keys)), {"pull_requests": seen}, None
        if ctype == "other_issue":
            other = session.get(tm.TeamIssue, c.get("issue_id"))
            if other is None or other.space_id != w.space_id:
                return False, "", {"deleted": True}, None
            eff = effective_status(session, other.space_id, other.status)
            met = {"done": eff == "done", "ended": eff in ("done", "cancelled"),
                   "in_review": other.status == "in_review", "blocked": other.status == "blocked"}.get(c.get("state"), False)
            return met, f"issue:{other.status}", {"issue_id": other.id, "status": other.status}, None
        raise ValueError(f"unknown condition type {ctype!r}")

    @staticmethod
    def _diagnose(w: tm.TeamWakeup, diagnostic: str | None) -> None:
        """一次条件检查跑完就是它的结论（照 Multica #9069）：有诊断写带前缀的，调度失败写的别的错误不覆盖；
        检查通过则清掉上一次留下的错误（条件诊断、tick 异常、起运行失败），「规则已停用」仍然有效，保留。"""
        owned = bool(w.last_error and w.last_error.startswith(CONDITION_PREFIX))
        if diagnostic:
            if not w.last_error or owned:
                w.last_error = CONDITION_PREFIX + diagnostic
        elif w.last_error and w.last_error != DISABLED_ERROR:
            w.last_error = None

    def _consume_hints(self, session: Session, w: tm.TeamWakeup) -> tuple[bool, list[str] | None]:
        """把条件规则的提示事件标为已处理；返回 (有没有提示, 引起它们的运行，来源不全时 None)。"""
        hinted, causes, complete = False, [], True
        stamp = iso()
        for r in session.scalars(select(tm.TeamWakeupReceipt).where(
                tm.TeamWakeupReceipt.wakeup_id == w.id, tm.TeamWakeupReceipt.processed_at.is_(None),
                tm.TeamWakeupReceipt.event_type.notin_(CONDITION_INPUTS))):
            r.processed_at, hinted = stamp, True
            p = r.payload_json or {}
            if int(p.get("coalesced_count") or 1) <= 1 and p.get("source_run_id"):
                causes.append(p["source_run_id"])
            else:
                complete = False
        return hinted, (causes if complete else None)

    def _check_condition(self, session: Session, w: tm.TeamWakeup, now: datetime,
                         *, force: bool = False) -> str | None:
        hinted, causes = self._consume_hints(session, w)
        due = _dt(w.next_fire_at)
        if not force and not hinted and due is not None and due > now:
            return w.next_fire_at
        met, fingerprint, observed, diagnostic = self.evaluate(session, w)
        self._diagnose(w, diagnostic)
        if met:
            if _newly_met(w.condition_state or "", fingerprint):
                facts: dict[str, Any] = {"condition": w.condition_json, "observed": observed, "observed_at": iso(now)}
                if causes:
                    facts["source_run_ids"] = causes
                session.add(tm.TeamWakeupReceipt(id=new_id("twr"), wakeup_id=w.id, revision=w.revision,
                                                 event_type=CONDITION_MET, coalesced_count=1, payload_json=facts,
                                                 created_at=iso()))
                session.flush()
            w.condition_state = fingerprint
        else:
            w.condition_state = ""
        return None

    # ------------------------------------------------------------------
    # 调度（Multica dispatch）
    # ------------------------------------------------------------------

    def prune_receipts(self) -> None:
        cutoff = iso(now_dt() - timedelta(days=RECEIPT_RETENTION_DAYS))
        with self.ctx.session() as session:
            old = list(session.scalars(select(tm.TeamWakeupReceipt.id).where(
                tm.TeamWakeupReceipt.processed_at.is_not(None), tm.TeamWakeupReceipt.processed_at < cutoff).limit(1000)))
            if old:
                session.execute(delete(tm.TeamWakeupReceipt).where(tm.TeamWakeupReceipt.id.in_(old)))

    def _changed_conditions(self, session: Session, keys: set[str]) -> set[str]:
        W = tm.TeamWakeup
        query = select(W.id).where(W.enabled.is_(True), W.system_rule.is_(None),
                                   W.condition_json["type"].as_string().is_not(None))
        if self._resume_pending:
            return set(session.scalars(query))
        if not keys:
            return set()
        by_kind: dict[str, set[str]] = {}
        for key in keys:
            kind, _, value = key.partition(":")
            by_kind.setdefault(kind, set()).add(value)
        pr_issues = by_kind.get("pr_issue", set())
        if pr_ids := by_kind.get("pr"):
            L = tm.TeamIssuePullRequest
            pr_issues.update(session.scalars(select(L.issue_id).where(
                L.pull_request_id.in_(pr_ids), L.excluded.is_(False))))
        return set(session.scalars(query.where(or_(
            W.id.in_(by_kind.get("rule", ())),
            (W.condition_json["type"].as_string() == "other_issue")
            & W.condition_json["issue_id"].as_string().in_(by_kind.get("issue", ())),
            (W.condition_json["type"].as_string() == "pull_request") & W.issue_id.in_(pr_issues),
            W.space_id.in_(by_kind.get("space", ())),
        ))))

    def tick(self) -> float | None:
        now = now_dt()
        changed = self.ctx.jobs.take_keys("wakeups")
        with self.ctx.session() as session:
            forced = self._changed_conditions(session, changed)
            inputs = list(session.scalars(select(tm.TeamWakeupReceipt.wakeup_id).where(
                tm.TeamWakeupReceipt.processed_at.is_(None)).distinct()))
            # ponytail: 到点判断在 Python 里做（TS 列是 ISO 文本），启用规则上万时改成按时间列索引查
            timed = session.execute(select(tm.TeamWakeup.id, tm.TeamWakeup.next_fire_at, tm.TeamWakeup.expires_at).where(
                tm.TeamWakeup.enabled.is_(True), tm.TeamWakeup.system_rule.is_(None))).all()
            due = [wid for wid, nxt, exp in timed
                   if (nxt and _dt(nxt) <= now) or (exp and _dt(exp) <= now)]
        self._resume_pending = False
        waiting = list(dict.fromkeys([*forced, *inputs, *due]))
        for wid in waiting[:TICK_MAX_RULES]:
            try:
                with self.ctx.session() as session:
                    w = session.scalar(select(tm.TeamWakeup).where(tm.TeamWakeup.id == wid).with_for_update()
                                       .execution_options(populate_existing=True))
                    # 到点的规则加锁后再看一眼 enabled：筛选时是启用的，等锁期间可能已被停用
                    if w is not None and not w.system_rule and (w.enabled or wid in inputs):
                        self.dispatch(session, w, now_dt(), force_condition=wid in forced)
            except Exception as error:  # noqa: BLE001 - 一条规则出错，输入留着下一轮再试
                log.exception("wakeup %s dispatch failed", wid)
                with self.ctx.session() as session:
                    w = session.get(tm.TeamWakeup, wid)
                    if w is not None:
                        w.last_error = str(error)[:500]
                        if wid in forced and w.condition_json and w.enabled:
                            w.next_fire_at = iso(now + timedelta(seconds=POLL_SEC))
        for wid in forced.intersection(waiting[TICK_MAX_RULES:]):
            self.ctx.jobs.wake("wakeups", key=f"rule:{wid}")
        W, R = tm.TeamWakeup, tm.TeamWakeupReceipt
        with self.ctx.session() as session:
            remaining = session.scalar(select(R.id).join(W, W.id == R.wakeup_id).where(
                R.processed_at.is_(None)).limit(1))
            next_fire, expiry = session.execute(select(func.min(W.next_fire_at), func.min(W.expires_at))
                .where(W.enabled.is_(True), W.system_rule.is_(None))).one()
        deadlines = [due for value in (next_fire, expiry) if (due := _dt(value)) is not None]
        if remaining is not None:
            deadlines.append(now + timedelta(seconds=POLL_SEC))
        if not deadlines:
            return None
        delay = deadline_delay(min(deadlines))
        return max(0.1, delay) if delay is not None else None

    def dispatch(self, session: Session, w: tm.TeamWakeup, now: datetime, *, force_condition: bool = False) -> None:
        before = (w.enabled, w.next_fire_at, w.last_run_id, w.paused_reason, w.timed_out_at, w.fire_count, w.last_error)
        self._dispatch(session, w, now, force_condition=force_condition)
        if w not in session.deleted and before != (
                w.enabled, w.next_fire_at, w.last_run_id, w.paused_reason, w.timed_out_at, w.fire_count, w.last_error):
            w.updated_at = iso()
            _publish(session, "wakeup:updated", w)

    def _pause(self, session: Session, w: tm.TeamWakeup, reason: str, limit: int, *, block_runs: bool) -> None:
        w.enabled, w.next_fire_at, w.paused_reason = False, None, reason
        if block_runs:
            w.disabled_at = w.disabled_at or iso()
            self._cancel_unstarted(session, w.id)
        _activity(session, w, "wakeup_paused", {"reason": reason, "limit": limit})

    def _mark_timed_out(self, session: Session, w: tm.TeamWakeup) -> None:
        """截止时间到：规则结束。disabled_at 不动（那是「人关掉的」）。"""
        w.enabled, w.next_fire_at, w.timed_out_at = False, None, iso()
        _activity(session, w, "wakeup_timed_out", {"woke": w.kind == "event" and w.on_timeout == "wake"})

    def _dispatch(self, session: Session, w: tm.TeamWakeup, now: datetime, *, force_condition: bool = False) -> None:  # noqa: C901 - 照 Multica 一条直线
        issue = session.get(tm.TeamIssue, w.issue_id)
        if issue is None:
            session.execute(delete(tm.TeamWakeupReceipt).where(tm.TeamWakeupReceipt.wakeup_id == w.id))
            session.delete(w)
            return
        emp = session.get(tm.TeamEmployee, w.employee_id) if w.employee_id else None
        if w.disabled_at or _closed(session, issue) or not self.authorized(
                session, w.space_id, w.created_by, emp, issue.project_id, w.condition_json):
            if not w.disabled_at:
                w.last_error = DISABLED_ERROR
            w.enabled, w.disabled_at = False, w.disabled_at or iso()
            self._discard(session, w.id)
            self._cancel_unstarted(session, w.id)
            return
        assert emp is not None
        stamp = iso(now)
        for r in session.scalars(select(tm.TeamWakeupReceipt).where(
                tm.TeamWakeupReceipt.wakeup_id == w.id, tm.TeamWakeupReceipt.revision != w.revision,
                tm.TeamWakeupReceipt.processed_at.is_(None))):
            r.processed_at = stamp
        if w.mode == "once" and w.last_run_id:
            self._discard(session, w.id)
            return
        enabled, next_fire = bool(w.enabled), w.next_fire_at
        expires = _dt(w.expires_at)
        timed_out = bool(w.enabled and expires is not None and expires <= now)
        if timed_out:
            enabled, next_fire = False, None
            if w.kind == "event" and w.on_timeout == "wake":
                self._add_receipt(session, w, TIMEOUT, {
                    "event_id": f"timeout:{w.expires_at}", "expires_at": w.expires_at,
                    "event_types": list(w.event_types_json or []),
                    "note": "The deadline passed before a subscribed event arrived. Read current state, then escalate, "
                            "extend or stop."})
                session.flush()
        if w.condition_json:
            if w.enabled and not timed_out:
                next_fire = self._check_condition(session, w, now, force=force_condition)
            else:
                self._consume_hints(session, w)
        due = _dt(next_fire)
        if w.enabled and not timed_out and w.kind != "event" and due is not None and due <= now:
            planned = due
            if w.kind == "at":
                enabled, next_fire = False, None
            elif w.kind == "every":
                step = timedelta(seconds=int(w.interval_seconds or 60))
                planned = planned + ((now - planned) // step) * step  # 错过的周期合并成一次，从下一个未来时刻继续
                next_fire = iso(planned + step)
            else:
                nxt = cron_next(w.cron_expression or "", w.timezone, now)
                next_fire = iso(nxt) if nxt else None
                enabled = enabled and nxt is not None
            for r in self._pending(session, w):
                if r.event_type == TIME_DUE and r.run_id is None:
                    session.delete(r)  # 时间信号只留最新的一条
            session.flush()
            self._add_receipt(session, w, TIME_DUE, {"event_id": iso(planned), "planned_at": iso(planned),
                                                     "kind": w.kind})
            session.flush()
        own = self._rule_runs(session, w.id, ("queued", "dispatched"))
        task = own[0] if own else None
        if task is not None and task.status == "dispatched":
            # 领走的 prompt 不再改；新输入留给下一次
            w.next_fire_at = next_fire
            if timed_out:
                self._mark_timed_out(session, w)
            return
        receipts = self._pending(session, w)
        if w.condition_json:
            receipts = [r for r in receipts if r.event_type in CONDITION_INPUTS]
        receipts = self._settle_taken(session, w, receipts)
        if receipts is None:  # 被并进别的运行、已经开跑：算一次触发并收尾
            if timed_out:
                self._mark_timed_out(session, w)
            return
        if not receipts:
            w.next_fire_at = next_fire
            if timed_out:
                self._mark_timed_out(session, w)
            return
        manual = all(r.event_type == MANUAL for r in receipts)
        if w.mode == "once":
            enabled, next_fire = False, None
        chain: list[str] = []
        if task is None:
            if self._acknowledged(session, w, emp.user_id, issue.id, receipts):
                if w.kind == "event" and w.mode == "once" and not w.condition_json and not timed_out:
                    enabled = w.enabled
                for r in receipts:
                    r.processed_at = stamp
                w.enabled, w.next_fire_at = enabled, next_fire
                if timed_out:
                    self._mark_timed_out(session, w)
                _activity(session, w, "wakeup_triggered", {**self._trigger_details(receipts),
                                                           "outcome": "acknowledged"})
                return
            if self._waiting_run(session, issue.id, emp.user_id, w):
                # 同一员工已有排队、以同一个人身份跑的运行：输入留给它领取时并入
                w.next_fire_at = next_fire
                if timed_out:
                    self._mark_timed_out(session, w)
                return
            chain, loop = self._chain(session, w, receipts)
            if not manual and w.kind == "event":
                reason = "loop" if loop else ""
                if not reason:
                    hour_ago = now - timedelta(hours=1)
                    recent = [r for r in session.scalars(select(tm.TeamRun.created_at).where(
                        tm.TeamRun.comment_thread_id == w.id, tm.TeamRun.issue_id == w.issue_id))
                        if _dt(r) and _dt(r) > hour_ago]
                    reason = "rate" if len(recent) >= HOURLY_LIMIT else ""
                if reason:
                    self._pause(session, w, reason, HOURLY_LIMIT, block_runs=True)
                    self._discard(session, w.id)
                    return
        note, evidence = self._merge_evidence(w, task, receipts)
        runs = self.ctx.services.get("runs")
        watched = _watched_issue(session, w.space_id, w.condition_json)
        project_id = watched.project_id if watched else None
        if task is not None:
            task.handoff_note = note
            task.context_json = {**(task.context_json or {}), "wakeup_evidence": evidence}
            if project_id:
                scopes = set(task.context_json.get("access_project_ids") or ()) | {project_id}
                task.context_json = {**task.context_json, "access_project_ids": sorted(scopes)}
            run_id = task.id
        else:
            if runs is None:
                return
            squad = leader_squad_for_issue(session, issue, emp.user_id)
            result = runs.enqueue(
                session, employee_id=emp.user_id, kind="issue", trigger_source="wakeup", issue_id=issue.id,
                trigger_comment_id=w.parent_comment_id, handoff_note=note, originator_user_id=w.created_by,
                is_leader=squad is not None, squad_id=squad.id if squad else None,
                delegated_from_run_id=w.source_run_id,  # 第 27 项：Multica CreateWakeupTask 的 DelegatedFromTaskID
                context={"wakeup_id": w.id, "wakeup_revision": int(w.revision), "wakeup_evidence": evidence,
                         "wakeup_chain": chain, "trigger_summary": "Wakeup: " + w.instruction[:160],
                         **({"access_project_ids": [project_id]} if project_id else {})},
            )
            run_id = result.get("run_id")
            if not run_id:
                w.last_error = f"Wakeup could not start a run: {result.get('reason')}"
                return
        for r in receipts:
            r.processed_at, r.run_id = stamp, run_id
        w.enabled, w.next_fire_at, w.last_run_id, w.last_error = enabled, next_fire, run_id, None
        if timed_out:
            self._mark_timed_out(session, w)
        if task is None:
            w.fire_count = int(w.fire_count or 0) + 1
            if w.kind not in ("every", "cron"):  # 定期检查本身就显示成运行
                _activity(session, w, "wakeup_triggered", {**self._trigger_details(receipts), "run_id": run_id})
            if enabled and w.max_fires and w.fire_count >= w.max_fires:  # 到上限的这次运行照起，之后暂停
                self._pause(session, w, "max_fires", int(w.max_fires), block_runs=False)

    def _settle_taken(self, session: Session, w: tm.TeamWakeup,
                      receipts: list[tm.TeamWakeupReceipt]) -> list[tm.TeamWakeupReceipt] | None:
        """被别的运行领取时预留的输入：那次运行开跑了就算作这条规则的一次触发；没开跑就结束了就还给规则；
        还在等就继续等。返回剩下可用的输入；返回 None 表示已作为一次触发收尾（once 结束或到上限）。"""
        free, taken = [], {}
        for r in receipts:
            if r.run_id is None:
                free.append(r)
                continue
            run = session.get(tm.TeamRun, r.run_id)
            if run is not None and run.started_at:
                taken.setdefault(run.id, []).append(r)
            elif run is None or run.status in TERMINAL_RUN:
                r.run_id = None
                free.append(r)
        if not taken:
            return free
        stamp = iso()
        for run_id, rs in taken.items():
            for r in rs:
                r.processed_at = stamp
            w.fire_count, w.last_run_id = int(w.fire_count or 0) + 1, run_id
            _activity(session, w, "wakeup_triggered", {**self._trigger_details(rs), "run_id": run_id,
                                                       "outcome": "merged"})
        if w.mode == "once":
            self._discard(session, w.id)
            w.enabled = False
            return None
        if w.enabled and w.max_fires and w.fire_count >= w.max_fires:
            self._discard(session, w.id)
            self._pause(session, w, "max_fires", int(w.max_fires), block_runs=False)
            return None
        return free

    @staticmethod
    def _waiting_run(session: Session, issue_id: str, employee_id: str, w: tm.TeamWakeup) -> bool:
        return session.scalar(select(tm.TeamRun.id).where(
            tm.TeamRun.issue_id == issue_id, tm.TeamRun.employee_id == employee_id, tm.TeamRun.status == "queued",
            tm.TeamRun.originator_user_id == w.created_by, tm.TeamRun.comment_thread_id != w.id).limit(1)) is not None

    @staticmethod
    def _acknowledged(session: Session, w: tm.TeamWakeup, employee_id: str, issue_id: str,
                      receipts: list[tm.TeamWakeupReceipt]) -> bool:
        """输入全来自目标员工自己：它已经知道，不再起运行（Multica acknowledgedBySelf）。"""
        if not receipts:
            return False
        own_rule = bool(w.system_rule) or _source_employee(session, w) == employee_id
        causes: set[str] = set()
        for r in receipts:
            p = r.payload_json or {}
            if r.event_type == CONDITION_MET:
                if not own_rule or not p.get("source_run_ids"):
                    return False
                causes.update(p["source_run_ids"])
            elif r.event_type.startswith("task.") or r.event_type in (TIME_DUE, MANUAL, TIMEOUT):
                return False
            else:
                if w.filter_actor_type == ACTOR_EMPLOYEE and w.filter_actor_id == employee_id:
                    return False
                if int(p.get("coalesced_count") or 1) > 1 or p.get("actor_type") != ACTOR_EMPLOYEE \
                        or p.get("actor_id") != employee_id:
                    return False
        if not causes:
            return True
        active = session.scalars(select(tm.TeamRun.id).where(
            tm.TeamRun.id.in_(causes), tm.TeamRun.employee_id == employee_id, tm.TeamRun.issue_id == issue_id,
            tm.TeamRun.status.in_(UNFINISHED))).all()
        return len(active) == len(causes)

    @staticmethod
    def _chain(session: Session, w: tm.TeamWakeup, receipts: list[tm.TeamWakeupReceipt]) -> tuple[list[str], bool]:
        """新运行的因果链：引起这些事件的运行是哪些规则起的，最早的在前、末尾是自己。已经两次经过自己 → loop。"""
        refs = list(dict.fromkeys(ref for r in receipts for ref in (
            (r.payload_json or {}).get("source_run_id"), (r.payload_json or {}).get("run_id")) if ref))
        upstream: list[str] = []
        for run in (session.scalars(select(tm.TeamRun).where(tm.TeamRun.id.in_(refs))) if refs else []):
            c = run.context_json or {}
            chain = list(c.get("wakeup_chain") or [])
            if c.get("wakeup_id") and (not chain or chain[-1] != c["wakeup_id"]):
                chain.append(c["wakeup_id"])
            if (chain.count(w.id), len(chain)) > (upstream.count(w.id), len(upstream)):
                upstream = chain
        if upstream.count(w.id) >= LOOP_REPEATS:
            return upstream, True
        return [*upstream, w.id][-CHAIN_LIMIT:], False

    @staticmethod
    def _trigger_details(receipts: list[tm.TeamWakeupReceipt]) -> dict[str, Any]:
        details: dict[str, Any] = {"events": list(dict.fromkeys(r.event_type for r in receipts)),
                                   "count": sum(max(int((r.payload_json or {}).get("coalesced_count") or 1), 1)
                                                for r in receipts)}
        for r in receipts:
            p = r.payload_json or {}
            if p.get("observed") is not None:
                details["observed"] = p["observed"]
            if p.get("actor_type") in (ACTOR_MEMBER, ACTOR_EMPLOYEE):
                details["actor_type"], details["actor_id"] = p["actor_type"], p.get("actor_id")
        return details

    # ------------------------------------------------------------------
    # [WAKEUP] 正文（Multica mergeWakeupEvidence / wakeupNoteHeader）
    # ------------------------------------------------------------------

    @staticmethod
    def note_header(w: tm.TeamWakeup, instruction: str | None = None) -> str:
        from awb_cp.team.prompts import call

        header = f"Wakeup {w.id} triggered. Instruction:\n{instruction if instruction is not None else w.instruction}\n"
        if w.kind in ("every", "cron"):
            header += (
                "This is a scheduled check. If it finds nothing that needs a reply, end with "
                f"{call('issue_wakeup_checkin', issue_id=w.issue_id, wakeup_id=w.id, note='<what you checked and found>')} "
                "instead of posting a comment; the note is shown on the rule. Post a comment when something changed, "
                "needs attention, or the check is done.\n")
        return header + "Trigger facts (read current state before deciding what to do):\n"

    def render(self, w: tm.TeamWakeup, evidence: dict[str, Any]) -> str:
        out = self.note_header(w, evidence.get("instruction") or None)
        if evidence.get("omitted"):
            out += OMITTED
        for fact in evidence.get("facts") or []:
            out += f"{fact['event_type']} {_jdump(fact['payload'])}\n"
        return out

    def _merge_evidence(self, w: tm.TeamWakeup, task: tm.TeamRun | None,
                        receipts: list[tm.TeamWakeupReceipt]) -> tuple[str, dict[str, Any]]:
        """排队中的运行再并入新输入时，事实按结构合并后整体重画，总长不超过 40000 字节，旧的先丢。"""
        evidence: dict[str, Any] = {"version": 1, "facts": []}
        if task is not None:
            stored = (task.context_json or {}).get("wakeup_evidence") or {}
            if stored.get("version") == 1 and self.render(w, stored) == (task.handoff_note or ""):
                evidence = {**stored, "facts": list(stored.get("facts") or [])}
        if w.kind != "event":
            evidence = {"version": 1, "facts": []}
        budget = max(NOTE_LIMIT - len(self.note_header(w).encode()) - len(OMITTED), 0)

        def size(fact: dict[str, Any]) -> int:
            return len(fact["event_type"]) + len(_jdump(fact["payload"]).encode()) + 2

        def trim() -> None:
            total = sum(size(f) for f in evidence["facts"])
            while total > budget and evidence["facts"]:
                total -= size(evidence["facts"].pop(0))
                evidence["omitted"] = True

        trim()
        for r in receipts:
            payload = dict(r.payload_json or {})
            if int(payload.get("coalesced_count") or 1) > 1:
                evidence["omitted"] = True
            fact = {"event_type": r.event_type, "payload": payload}
            if size(fact) > budget:
                keep = ("event_id", "occurred_at", "first_occurred_at", "coalesced_count", "run_id", "source_run_id",
                        "comment_id", "thread_id", "employee_id", "actor_type", "actor_id")
                fact["payload"] = {k: payload[k] for k in keep if k in payload and len(_jdump(payload[k])) <= 256}
                fact["payload"]["receipt_id"] = r.id
                evidence["omitted"] = True
            evidence["facts"].append(fact)
            trim()
        evidence["instruction"] = w.instruction
        return self.render(w, evidence), evidence

    # ------------------------------------------------------------------
    # 并入排队中的运行（Multica JoinWaitingWakeups；在领取时拼 prompt 的同一事务里）
    # ------------------------------------------------------------------

    def join_turn(self, session: Session, run: tm.TeamRun) -> str | None:
        if run.kind != "issue" or not run.issue_id:
            return None
        ctx_json = dict(run.context_json or {})
        joined: list[dict[str, Any]] = list(ctx_json.get("wakeup_joined") or [])
        issue = session.get(tm.TeamIssue, run.issue_id)
        if issue is not None and run.originator_user_id and not _closed(session, issue):
            emp = session.get(tm.TeamEmployee, run.employee_id)
            have = {j.get("wakeup_id") for j in joined}
            chain = list(ctx_json.get("wakeup_chain") or [])
            projects = set(ctx_json.get("access_project_ids") or ())
            rules = session.scalars(select(tm.TeamWakeup).where(
                tm.TeamWakeup.issue_id == issue.id, tm.TeamWakeup.employee_id == run.employee_id,
                tm.TeamWakeup.disabled_at.is_(None), tm.TeamWakeup.system_rule.is_(None)))
            for w in rules:
                if w.id in have or w.id == ctx_json.get("wakeup_id") or w.created_by != run.originator_user_id:
                    continue
                pending = [r for r in self._pending(session, w) if r.run_id in (None, run.id)
                           and (not w.condition_json or r.event_type in CONDITION_INPUTS)]
                if not pending or self._rule_runs(session, w.id, ("queued", "dispatched")) \
                        or not self.authorized(session, w.space_id, w.created_by, emp, issue.project_id, w.condition_json) \
                        or self._acknowledged(session, w, run.employee_id, issue.id, pending):
                    continue
                rule_chain, loop = self._chain(session, w, pending)
                if loop:
                    continue
                for r in pending:
                    r.run_id = run.id
                note = (f"Wakeup {w.id} fired while this run was waiting to start, so it did not start a run of its "
                        f"own; handle it in this run. Instruction:\n{w.instruction}\n"
                        "Trigger facts (read current state before deciding what to do):\n")
                for r in pending:
                    line = f"{r.event_type} {_jdump(r.payload_json or {})}\n"
                    if len(note) + len(line) > INSTRUCTION_MAX:
                        note += OMITTED
                        break
                    note += line
                joined.append({"wakeup_id": w.id, "wakeup_revision": int(w.revision), "note": note})
                watched = _watched_issue(session, w.space_id, w.condition_json)
                if watched and watched.project_id:
                    projects.add(watched.project_id)
                chain += rule_chain
            if len(joined) != len(ctx_json.get("wakeup_joined") or []):
                run.context_json = {**ctx_json, "wakeup_joined": joined, "wakeup_chain": chain[-CHAIN_LIMIT:],
                                    "access_project_ids": sorted(projects)}
        if not joined:
            return None
        return "\n".join(f"[WAKEUP — joined this run]\n{j['note']}" for j in joined)

    # ------------------------------------------------------------------
    # 系统规则 child_done：单任务开关与指令
    # ------------------------------------------------------------------

    def system_child_done(self, session: Session, issue: tm.TeamIssue) -> dict[str, Any]:
        from awb_cp.team.triggers import CHILD_DONE, CHILD_DONE_INSTRUCTION, stage_progress

        w = session.scalar(select(tm.TeamWakeup).where(tm.TeamWakeup.issue_id == issue.id,
                                                       tm.TeamWakeup.system_rule == CHILD_DONE))
        space = session.get(tm.TeamSpace, issue.space_id)
        settings = (space.settings_json if space else None) or {}
        default = str(settings.get("system_wakeup_child_done_instruction") or "").strip() or CHILD_DONE_INSTRUCTION
        children = [(stage, effective_status(session, issue.space_id, status)) for stage, status in session.execute(
            select(tm.TeamIssue.stage, tm.TeamIssue.status).where(tm.TeamIssue.parent_id == issue.id))]
        _, _, observed = stage_progress(children)
        target: dict[str, Any] | None = None
        if issue.assignee_type and issue.assignee_id:
            name = (_employee_name(session, issue.assignee_id) if issue.assignee_type == ACTOR_EMPLOYEE else
                    (session.get(tm.TeamSquad, issue.assignee_id).name if issue.assignee_type == ACTOR_SQUAD
                     and session.get(tm.TeamSquad, issue.assignee_id) else display_name(session, issue.assignee_id)))
            target = {"type": issue.assignee_type, "id": issue.assignee_id, "name": name}
        # 为什么现在不会起运行（Multica childDoneSystemWakeup 的 blocked）：成员负责人只发收件箱
        blocked = ("no_assignee" if target is None else "member_assignee" if issue.assignee_type == ACTOR_MEMBER
                   else "backlog" if effective_status(session, issue.space_id, issue.status) == "backlog" else "")
        enabled = w.enabled if w is not None else True
        return {
            "id": w.id if w else None, "revision": int(w.revision) if w else 0, "enabled": bool(enabled),
            "space_enabled": settings.get("system_wakeup_child_done") is not False,
            "instruction": (w.instruction if w else "") or "", "default_instruction": default,
            "customized": bool(w and ((w.instruction or "").strip() or not w.enabled)),
            "paused_reason": w.paused_reason if w else None, "fire_count": int(w.fire_count or 0) if w else 0,
            "last_run_id": w.last_run_id if w else None, "observed": observed, "target": target, "blocked": blocked,
            "issue_closed": _closed(session, issue),
        }

    def put_system_child_done(self, session: Session, issue: tm.TeamIssue, body: dict[str, Any]) -> dict[str, Any]:
        from awb_cp.team.triggers import CHILD_DONE, CHILD_DONE_INSTRUCTION_MAX, TriggerService, stage_progress

        w = session.scalar(select(tm.TeamWakeup).where(tm.TeamWakeup.issue_id == issue.id,
                                                       tm.TeamWakeup.system_rule == CHILD_DONE))
        if "instruction" in body:
            instruction = str(body.get("instruction") or "").strip()
            if len(instruction.encode("utf-8")) > CHILD_DONE_INSTRUCTION_MAX:
                raise _bad(f"instruction must be at most {CHILD_DONE_INSTRUCTION_MAX} bytes")
        if "enabled" in body and not isinstance(body["enabled"], bool):
            raise _bad("enabled must be a boolean")
        if w is None:
            w = TriggerService._new_child_done_rule(session, issue)  # noqa: SLF001 - 同一张系统规则表
            children = [(stage, effective_status(session, issue.space_id, status)) for stage, status in session.execute(
                select(tm.TeamIssue.stage, tm.TeamIssue.status).where(tm.TeamIssue.parent_id == issue.id))]
            met, fingerprint, _ = stage_progress(children)
            w.condition_state = fingerprint if met else ""  # 已经成立的不补发
        if "instruction" in body:
            w.instruction = instruction
        if "enabled" in body:
            if body["enabled"] and not w.enabled:
                w.paused_reason = None
            w.enabled = body["enabled"]
        w.revision, w.updated_at = int(w.revision or 1) + 1, iso()
        _publish(session, "wakeup:updated", w)
        return self.system_child_done(session, issue)

    def space_child_done(self, session: Session, space_id: str, principals: access.Principals = None) -> dict[str, Any]:
        """设置·唤醒页（Multica workspace system wakeups）：内置指令原文 + 进行中的任务里有几条单独改过这条规则。
        空间默认开关和默认指令在空间 settings 里，跟空间一起取、一起改。"""
        from awb_cp.team.triggers import CHILD_DONE, CHILD_DONE_INSTRUCTION, CHILD_DONE_INSTRUCTION_MAX

        rows = session.execute(
            select(tm.TeamIssue.status, tm.TeamWakeup.instruction, tm.TeamWakeup.enabled)
            .join(tm.TeamIssue, tm.TeamIssue.id == tm.TeamWakeup.issue_id)
            .where(tm.TeamWakeup.space_id == space_id, tm.TeamWakeup.system_rule == CHILD_DONE,
                   tm.TeamIssue.archived_at.is_(None),
                   access.project_reference(space_id, tm.TeamIssue.project_id, principals)))
        customized = sum(
            1 for status, instruction, enabled in rows
            if ((instruction or "").strip() or not enabled)
            and effective_status(session, space_id, status) not in ("done", "cancelled"))
        return {"builtin_instruction": CHILD_DONE_INSTRUCTION, "customized": customized,
                "instruction_max_bytes": CHILD_DONE_INSTRUCTION_MAX}

    # ------------------------------------------------------------------
    # 空间清单
    # ------------------------------------------------------------------

    def inventory(self, session: Session, space_id: str, *, scope: str, kind: str = "all", source: str = "",
                  employee_id: str = "", search: str = "", offset: int = 0, limit: int = 50,
                  principals: access.Principals = None) -> dict[str, Any]:
        """全空间的规则（不含指令），按 进行中 / 已暂停 / 已结束 分组计数、分页。search 匹配任务编号 / 标题 / 被唤醒的数字员工名。"""
        # ponytail: 全空间读进内存再分组（启用上限 1000 条），历史规则多到拖慢时改成 SQL 分页
        query = select(tm.TeamWakeup).where(tm.TeamWakeup.space_id == space_id,
                                          access.issue_reference(space_id, tm.TeamWakeup.issue_id, principals))
        rules = [w for w in session.scalars(query) if _rule_visible(session, w, principals)]
        issues = {i.id: i for i in session.scalars(select(tm.TeamIssue).where(
            tm.TeamIssue.id.in_({w.issue_id for w in rules})))} if rules else {}
        space = session.get(tm.TeamSpace, space_id)
        settings = (space.settings_json if space else None) or {}
        prefix = space.issue_prefix if space else ""
        week_ago = now_dt() - timedelta(days=7)
        runs_by_rule: dict[str, list[tm.TeamRun]] = {}
        if rules:
            for run in session.scalars(select(tm.TeamRun).where(
                    tm.TeamRun.comment_thread_id.in_([w.id for w in rules]))):
                runs_by_rule.setdefault(run.comment_thread_id, []).append(run)
        counts = {"active": 0, "paused": 0, "ended": 0}
        rows: list[dict[str, Any]] = []
        targets: set[str] = set()  # 清单里出现过的被唤醒数字员工，给筛选下拉用（不受其它筛选影响）
        needle = search.strip().lower()
        for w in rules:
            issue = issues.get(w.issue_id)
            if issue is None:
                continue
            open_ = not _closed(session, issue)
            runs = sorted(runs_by_rule.get(w.id, []), key=lambda r: r.created_at)
            unfinished = any(r.status in UNFINISHED for r in runs)
            if w.system_rule:
                enabled = w.enabled and settings.get("system_wakeup_child_done") is not False
                group = "active" if enabled and open_ else ("paused" if w.paused_reason and open_ else "ended")
            elif (w.enabled and open_) or unfinished:
                group = "active"
            elif w.paused_reason and open_:
                group = "paused"
            else:
                group = "ended"
            row_source = "system" if w.system_rule else ("employee" if w.source_run_id else "member")
            if source and row_source != source:
                continue
            if kind != "all" and (w.kind if kind != "recurring" else ("recurring" if w.kind in ("every", "cron")
                                                                       else w.kind)) != kind:
                continue
            target = w.employee_id or (issue.assignee_id if w.system_rule else None)
            if target:
                targets.add(target)
            if employee_id and target != employee_id:
                continue
            ident = f"{prefix}-{issue.number}"
            if needle and needle not in f"{ident} {issue.title} {_employee_name(session, target) if target else ''}".lower():
                continue
            counts[group] += 1
            if group != scope:
                continue
            row = wakeup_view(session, w, instruction=False)
            if w.system_rule:
                row["employee_id"] = issue.assignee_id if issue.assignee_type == ACTOR_EMPLOYEE else None
                row["employee_name"] = _employee_name(session, row["employee_id"])
            latest = runs[-1] if runs else None
            row.update({"issue_identifier": ident, "issue_title": issue.title, "issue_status": issue.status,
                        "issue_open": open_, "group": group,
                        "run_status": latest.status if latest else None, "run_id": latest.id if latest else None,
                        "runs_7d": sum(1 for r in runs if _dt(r.created_at) and _dt(r.created_at) >= week_ago)})
            rows.append(row)
        rows.sort(key=lambda r: r["updated_at"] or "", reverse=True)
        employees = sorted(({"id": i, "name": _employee_name(session, i)} for i in targets), key=lambda e: e["name"])
        return {"wakeups": rows[offset:offset + limit], "total": len(rows), "counts": counts, "employees": employees,
                "offset": offset, "limit": limit}


    def summaries(self, session: Session, space_id: str, issue_ids: list[str], principals: access.Principals = None) -> dict[str, Any]:
        """每个开着的任务：启用的非系统规则数、事件规则数，按下次触发时间排前 3 条预览（不含指令）。"""
        q = select(tm.TeamWakeup).where(tm.TeamWakeup.space_id == space_id, tm.TeamWakeup.enabled.is_(True),
                                        tm.TeamWakeup.system_rule.is_(None),
                                        access.issue_reference(space_id, tm.TeamWakeup.issue_id, principals))
        if issue_ids:
            q = q.where(tm.TeamWakeup.issue_id.in_(issue_ids))
        by_issue: dict[str, list[tm.TeamWakeup]] = {}
        for w in session.scalars(q):
            if _rule_visible(session, w, principals):
                by_issue.setdefault(w.issue_id, []).append(w)
        out: dict[str, Any] = {}
        for issue_id, rules in by_issue.items():
            issue = session.get(tm.TeamIssue, issue_id)
            if issue is None or _closed(session, issue):
                continue
            rules.sort(key=lambda w: (w.next_fire_at is None, w.next_fire_at or "", w.created_at, w.id))
            out[issue_id] = {"active_count": len(rules), "event_count": sum(w.kind == "event" for w in rules),
                             "previews": [wakeup_view(session, w, instruction=False) for w in rules[:3]]}
        return out

    def paused(self, session: Session, space_id: str, principals: access.Principals = None) -> list[dict[str, Any]]:
        rows = session.scalars(select(tm.TeamWakeup).where(
            tm.TeamWakeup.space_id == space_id, tm.TeamWakeup.enabled.is_(False),
            tm.TeamWakeup.paused_reason.in_(("loop", "rate", "max_fires")),
            access.issue_reference(space_id, tm.TeamWakeup.issue_id, principals)).order_by(tm.TeamWakeup.updated_at.desc()))
        out = []
        for w in rows:
            issue = session.get(tm.TeamIssue, w.issue_id)
            if issue is not None and not _closed(session, issue) and _rule_visible(session, w, principals):
                out.append({"issue_id": w.issue_id, "id": w.id, "employee_id": w.employee_id,
                            "paused_reason": w.paused_reason})
            if len(out) >= 200:
                break
        return out


# ---------------------------------------------------------------------------
# 数字员工工具
# ---------------------------------------------------------------------------


def _tool_body(session: Session, ctx: TeamContext, ident: RunIdentity, issue: tm.TeamIssue,
               args: dict[str, Any]) -> dict[str, Any]:
    """CLI 风格的参数（``after: "10m"``、``until_status`` ……）换成接口请求体（Multica runIssueWakeup）。"""
    from awb_cp.team import tools as tl

    body: dict[str, Any] = {"instruction": args.get("instruction") or "", "kind": args.get("kind") or "event"}
    if args.get("employee_id"):
        body["employee_id"] = tl._employee(session, ident, args["employee_id"]).user_id  # noqa: SLF001
    elif ident.actor_type != ACTOR_MEMBER:
        body["employee_id"] = ident.employee_id
    elif issue.assignee_type == ACTOR_EMPLOYEE and issue.assignee_id:
        body["employee_id"] = issue.assignee_id  # 照 Multica 侧栏：负责人是数字员工时预选它
    else:
        raise TeamError("employee_id is required: the issue is not assigned to a digital employee", "INVALID_ARGS")
    for key, dest in (("mode", "mode"), ("filter_actor_type", "filter_actor_type"), ("parent", "parent_comment_id"),
                      ("at", "at"), ("cron", "cron_expression"), ("timezone", "timezone"),
                      ("expires_at", "expires_at"), ("on_timeout", "on_timeout"), ("max_fires", "max_fires")):
        if args.get(key) not in (None, ""):
            body[dest] = args[key]
    if args.get("filter_actor_id"):
        if (args.get("filter_actor_type") or "") in ("employee", "agent"):
            body["filter_actor_id"] = tl._employee(session, ident, args["filter_actor_id"]).user_id  # noqa: SLF001
        else:
            body["filter_actor_id"] = args["filter_actor_id"]
    if args.get("filter_employee_id"):
        body["filter_employee_id"] = tl._employee(session, ident, args["filter_employee_id"]).user_id  # noqa: SLF001
    if args.get("run_id"):
        body["filter_run_id"] = args["run_id"]
    events = args.get("event")
    if events:
        body["event_types"] = [e.strip() for e in (events.split(",") if isinstance(events, str) else events)
                               if str(e).strip()]
    for key, dest in (("after", "after_seconds"), ("every", "interval_seconds"), ("expires_in", "expires_in_seconds")):
        if args.get(key) not in (None, ""):
            body[dest] = parse_duration(args[key], key)
    conditions: list[dict[str, Any]] = []
    if args.get("until_status"):
        conditions.append({"type": "issue_field", "field": "status", "value": args["until_status"]})
    if args.get("until_assignee"):
        atype, _, aid = str(args["until_assignee"]).partition(":")
        if not aid:
            raise TeamError("until_assignee takes member|employee|squad:ID", "INVALID_ARGS")
        conditions.append({"type": "issue_field", "field": "assignee", "assignee_type": atype, "assignee_id": aid})
    if args.get("until_label"):
        conditions.append({"type": "issue_field", "field": "label",
                           "label_id": tl._label(session, ident, args["until_label"]).id})  # noqa: SLF001
    if args.get("until_property"):
        pid, sep, raw = str(args["until_property"]).partition("=")
        if not sep:
            raise TeamError("until_property takes PROPERTY_ID=VALUE", "INVALID_ARGS")
        try:
            value = json_codec.loads(raw)
        except ValueError:
            value = raw
        conditions.append({"type": "issue_field", "field": "property",
                           "property_id": tl._property(session, ident, pid).id, "value": value})  # noqa: SLF001
    if args.get("until_children_done"):
        cond: dict[str, Any] = {"type": "children_done"}
        if args.get("stage"):
            cond["stage"] = args["stage"]
        conditions.append(cond)
    if args.get("until_pr"):
        pr = {"checks": "checks_finished", "merged": "merged", "conflicts": "conflicts"}.get(str(args["until_pr"]))
        if pr is None:
            raise TeamError("until_pr takes checks, merged or conflicts", "INVALID_ARGS")
        conditions.append({"type": "pull_request", "event": pr})
    if args.get("until_issue"):
        other = tl._issue(session, ctx, ident, args["until_issue"])  # noqa: SLF001
        conditions.append({"type": "other_issue", "issue_id": other.id,
                           "state": args.get("until_issue_state") or "done"})
    if len(conditions) > 1:
        raise TeamError("use one until_* condition", "INVALID_ARGS")
    if conditions:
        body["condition"] = conditions[0]
    return body


def _register_tools(ctx: TeamContext, service: WakeupService) -> None:
    from awb_cp.team import tools as tl

    p = tl._p  # noqa: SLF001
    issue_p = p("string", "Issue identifier (e.g. S-12) or id.")
    wakeup_p = p("string", "Wakeup id.")
    config = {
        "issue_id": issue_p,
        "employee_id": p("string", "Digital employee to wake (id or name). Defaults to yourself; in a person's "
                                    "session, to the issue's assignee when that is a digital employee."),
        "instruction": p("string", "Instruction for the next run."),
        "kind": p("string", "event (default), at, every or cron.", enum=["event", "at", "every", "cron"]),
        "mode": p("string", "once or continuous. Events default to once; every/cron use continuous.",
                  enum=["once", "continuous"]),
        "event": p(["array", "string"], "Event types (list or comma-separated); see issue_wakeup_events."),
        "filter_actor_type": p("string", "Event actor: member or employee (requires filter_actor_id).",
                               enum=["member", "employee"]),
        "filter_actor_id": p("string", "Member user id or digital employee (id or name); change events only."),
        "filter_employee_id": p("string", "Run employee filter for run events (id or name)."),
        "run_id": p("string", "Match this specific run of the issue; its terminal state is checked on registration."),
        "parent": p("string", "Comment thread for result delivery."),
        "after": p(["string", "integer"], "Delay for at, e.g. 10m."),
        "at": p("string", "Single RFC3339 timestamp."),
        "every": p(["string", "integer"], "Fixed interval, e.g. 1h (minimum 1m)."),
        "cron": p("string", "Five-field cron expression."),
        "timezone": p("string", "IANA timezone for cron (default UTC)."),
        "expires_in": p(["string", "integer"], "End the rule after this wait, e.g. 72h; restarts when re-enabled."),
        "expires_at": p("string", "End the rule at this RFC3339 time."),
        "on_timeout": p("string", "At the deadline: end (default) or wake (event rules run the target once).",
                        enum=["end", "wake"]),
        "until_status": p("string", "Condition: this issue's status becomes KEY."),
        "until_assignee": p("string", "Condition: this issue is assigned to member|employee|squad:ID."),
        "until_label": p("string", "Condition: this issue has the label (id or name)."),
        "until_property": p("string", "Condition: property PROPERTY=VALUE (VALUE may be JSON)."),
        "until_children_done": p("boolean", "Condition: every sub-issue is closed (or those up to stage)."),
        "stage": p("integer", "With until_children_done: wait for this stage and earlier ones.", minimum=1),
        "until_pr": p("string", "Condition: a linked PR's checks finish (checks), it merges (merged), or its current "
                                "commit has merge conflicts (conflicts; GitLab is checked periodically, so it can lag "
                                "a few minutes).", enum=["checks", "merged", "conflicts"]),
        "until_issue": p("string", "Condition: another issue in this team space reaches until_issue_state."),
        "until_issue_state": p("string", "With until_issue: done (default), ended, in_review or blocked.",
                               enum=["done", "ended", "in_review", "blocked"]),
        "max_fires": p("integer", "Repeating rules: stop after this many runs (1-1000; continuous event rules "
                                  "default to 20).", minimum=1),
    }

    def tool(name: str, description: str, props: dict[str, Any], required: tuple[str, ...]) -> Any:
        schema = {"type": "object", "properties": props, "required": list(required), "additionalProperties": False}

        def deco(fn: Any) -> Any:
            ctx.tools.register(name, category="wakeup", description=description, input_schema=schema)(
                tl._checked(schema, fn))  # noqa: SLF001
            return fn

        return deco

    def issue_of(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> tm.TeamIssue:
        return tl._issue(session, c, ident, args["issue_id"])  # noqa: SLF001

    def rule_of(session: Session, ident: RunIdentity, issue: tm.TeamIssue, wakeup_id: str) -> tm.TeamWakeup:
        w = session.get(tm.TeamWakeup, wakeup_id)
        if w is None or w.issue_id != issue.id or not _rule_visible(session, w, access.for_identity(session, ident)):
            raise TeamNotFound("wakeup not found", "team_wakeup_not_found")
        return w

    @tool("issue_wakeup_events", "List supported wakeup event types, filters and conditions.", {}, ())
    def events_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return {
            "event_types": list(EVENT_TYPES), "platform_only_event_types": list(LIFECYCLE_TYPES),
            "platform_only_reason": "Creation precedes subscription; deletion withdraws the issue's wakeups. "
                                    "Cross-issue subscriptions are not supported.",
            "scope": "current issue",
            "filters": ["filter_employee_id (run events)", "run_id (run events only)",
                        "filter_actor_type + filter_actor_id (member or employee; change events only)"],
            "modes": ["once (default)", "continuous"],
            "conditions": ["until_status KEY", "until_assignee member|employee|squad:ID", "until_label LABEL",
                           "until_property PROPERTY=VALUE", "until_children_done [stage N]",
                           "until_pr checks|merged|conflicts",
                           "until_issue ISSUE [until_issue_state done|ended|in_review|blocked]"],
            "loop_protection": "Events from the registering run and runs started by the same rule are excluded. "
                               "Repeating rules stop after max_fires runs (default 20 for continuous event rules). "
                               "A rule is paused when its trigger chain passes through it a third time without a "
                               "person in between, or when it starts more than 12 runs in an hour.",
        }

    reply_rule = (" After it succeeds, tell the user exactly `for_reply.text` (it links the issue and says this is "
                  "not an automation); never call a wakeup an automation / 自动化.")

    @tool("issue_wakeup_create", "Persist an event, condition or time wakeup on an EXISTING issue, then finish the "
          "current run; the platform starts an ordinary run when it fires. Only for reminders / check-backs tied to "
          "that issue (\"remind me at …\", \"come back when CI finishes\"). NOT for automations: when the user asks "
          "for an automation or scheduled / recurring work (自动化、定时、每天、每周、每月、每年, every day …) and "
          "names no existing issue, call `autopilot_create` instead, and never create an issue just to hang a "
          "wakeup on it. Events default to once; every/cron use continuous. Use one until_* argument instead of "
          "event for a platform-checked condition. To wait for a person to comment: event comment.created, "
          "filter_actor_type member, filter_actor_id USER_ID." + reply_rule,
          config, ("issue_id", "instruction"))
    def create_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = issue_of(session, c, ident, args)
        w = service.save(session, issue, principal=ident.originator_user_id, source_run_id=ident.run_id,
                         body=_tool_body(session, c, ident, issue, args))
        return {**wakeup_view(session, w), "for_reply": wakeup_reply(session, w)}

    @tool("issue_wakeup_update", "Replace a wakeup's complete configuration (same arguments as create); "
          "re-enables it and withdraws old unclaimed inputs." + reply_rule, {**config, "wakeup_id": wakeup_p},
          ("issue_id", "wakeup_id", "instruction"))
    def update_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = issue_of(session, c, ident, args)
        w = service.save(session, issue, principal=ident.originator_user_id, source_run_id=ident.run_id,
                         body=_tool_body(session, c, ident, issue, {k: v for k, v in args.items() if k != "wakeup_id"}),
                         existing_id=args["wakeup_id"])
        return {**wakeup_view(session, w), "for_reply": wakeup_reply(session, w)}

    @tool("issue_wakeup_list", "List the issue's wakeups.", {"issue_id": issue_p}, ("issue_id",))
    def list_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = issue_of(session, c, ident, args)
        return [wakeup_view(session, w) for w in _issue_rules(session, issue.id, access.for_identity(session, ident))]

    @tool("issue_wakeup_get", "Get one wakeup.", {"issue_id": issue_p, "wakeup_id": wakeup_p},
          ("issue_id", "wakeup_id"))
    def get_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return wakeup_view(session, rule_of(session, ident, issue_of(session, c, ident, args), args["wakeup_id"]))

    @tool("issue_wakeup_disable", "Turn a wakeup off; unstarted runs it queued are withdrawn.",
          {"issue_id": issue_p, "wakeup_id": wakeup_p}, ("issue_id", "wakeup_id"))
    def disable_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = issue_of(session, c, ident, args)
        rule_of(session, ident, issue, args["wakeup_id"])
        return wakeup_view(session, service.disable(session, issue, args["wakeup_id"], ident.originator_user_id))

    @tool("issue_wakeup_trigger", "Wake the target now, as if the rule fired.",
          {"issue_id": issue_p, "wakeup_id": wakeup_p}, ("issue_id", "wakeup_id"))
    def trigger_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = issue_of(session, c, ident, args)
        rule_of(session, ident, issue, args["wakeup_id"])
        service.trigger(session, issue, args["wakeup_id"], ident.originator_user_id)
        return {"id": args["wakeup_id"], "triggered": True}

    @tool("issue_wakeup_delete", "Delete a wakeup and withdraw its runs that have not started.",
          {"issue_id": issue_p, "wakeup_id": wakeup_p}, ("issue_id", "wakeup_id"))
    def delete_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = issue_of(session, c, ident, args)
        rule_of(session, ident, issue, args["wakeup_id"])
        service.delete(session, issue, args["wakeup_id"], ident.originator_user_id)
        return {"id": args["wakeup_id"], "deleted": True}

    @tool("issue_wakeup_runs", "List the latest runs a wakeup started.",
          {"issue_id": issue_p, "wakeup_id": wakeup_p}, ("issue_id", "wakeup_id"))
    def runs_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return service.rule_runs(session, rule_of(session, ident, issue_of(session, c, ident, args), args["wakeup_id"]))

    @tool("issue_wakeup_checkin", "End a scheduled check silently (every/cron runs only): when the check found "
          "nothing that needs a reply, the note is shown on the rule and this run posts no comment.",
          {"issue_id": issue_p, "wakeup_id": wakeup_p,
           "note": p("string", "What the check found, e.g. \"CI still running\" (up to 500 characters).")},
          ("issue_id", "wakeup_id", "note"))
    def checkin_fn(session: Session, c: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        service.checkin(session, issue_of(session, c, ident, args), args["wakeup_id"], ident, args["note"])
        return {"checked_in": True, "message": "Checked in; this run will not post a comment."}


def _issue_rules(session: Session, issue_id: str, principals: access.Principals) -> list[tm.TeamWakeup]:
    query = select(tm.TeamWakeup).where(tm.TeamWakeup.issue_id == issue_id, tm.TeamWakeup.system_rule.is_(None))
    return [w for w in session.scalars(query.order_by(tm.TeamWakeup.created_at)) if _rule_visible(session, w, principals)]


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def register(router: APIRouter, ctx: TeamContext) -> None:
    service = WakeupService(ctx)
    ctx.services["wakeups"] = service
    for name, fn in (("issue.created", service.on_issue_created), ("issue.updated", service.on_issue_updated),
                     ("issue.deleted", service.on_issue_deleted), ("comment.created", service.on_comment_created),
                     ("comment.updated", service.on_comment_updated), ("comment.deleted", service.on_comment_deleted),
                     ("comment.resolved", service.on_resolution("comment.resolved")),
                     ("comment.unresolved", service.on_resolution("comment.unresolved")),
                     ("reaction.added", service.on_reaction("reaction.added")),
                     ("reaction.removed", service.on_reaction("reaction.removed")),
                     ("attachment.detached", service.on_attachment_detached),
                     ("run.status_changed", service.on_run_status_changed)):
        ctx.bus.on(name, fn)
    prompts = ctx.services.get("prompts")
    if prompts is not None:
        prompts.register_turn_extension(service.join_turn)
    ctx.jobs.add_deadline("wakeups", service.tick)
    ctx.jobs.add("wakeup-receipt-prune", 3600.0, service.prune_receipts)
    _register_tools(ctx, service)
    current_user = user_dependency(ctx)

    def load(session: Session, issue_id: str, user: dict) -> tm.TeamIssue:
        return ctx.services["issues"].load_issue_for_user(session, issue_id, user["id"])[0]

    @router.get("/v1/issues/{issue_id}/wakeups")
    def list_route(issue_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            issue = load(session, issue_id, user)
            return ok([wakeup_view(session, w) for w in _issue_rules(session, issue.id, access.member(user["id"]))])

    @router.post("/v1/issues/{issue_id}/wakeups")
    def create_route(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            issue = load(session, issue_id, user)
            return ok(wakeup_view(session, service.save(session, issue, principal=user["id"], body=body)))

    @router.put("/v1/issues/{issue_id}/wakeups/{wakeup_id}")
    def update_route(issue_id: str, wakeup_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            issue = load(session, issue_id, user)
            return ok(wakeup_view(session, service.save(session, issue, principal=user["id"], body=body,
                                                        existing_id=wakeup_id)))

    @router.delete("/v1/issues/{issue_id}/wakeups/{wakeup_id}")
    def delete_route(issue_id: str, wakeup_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            service.delete(session, load(session, issue_id, user), wakeup_id, user["id"])
            return ok({"id": wakeup_id, "deleted": True})

    @router.post("/v1/issues/{issue_id}/wakeups/{wakeup_id}/disable")
    def disable_route(issue_id: str, wakeup_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            w = service.disable(session, load(session, issue_id, user), wakeup_id, user["id"])
            return ok(wakeup_view(session, w))

    @router.post("/v1/issues/{issue_id}/wakeups/{wakeup_id}/enable")
    def enable_route(issue_id: str, wakeup_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            w = service.save(session, load(session, issue_id, user), principal=user["id"], body=None,
                             existing_id=wakeup_id, enable=body)
            return ok(wakeup_view(session, w))

    @router.post("/v1/issues/{issue_id}/wakeups/{wakeup_id}/trigger")
    def trigger_route(issue_id: str, wakeup_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            issue = load(session, issue_id, user)
            existing = session.get(tm.TeamWakeup, wakeup_id)
            previous_run_id = existing.last_run_id if existing is not None else None
            w = service.trigger(session, issue, wakeup_id, user["id"])
            if w.last_run_id and w.last_run_id != previous_run_id:
                from awb_cp.team.inbox import archive_on_agent_trigger
                archive_on_agent_trigger(session, issue, ACTOR_MEMBER, user["id"],
                                         {"status": "queued", "run_id": w.last_run_id})
            return ok(wakeup_view(session, w))

    @router.post("/v1/issues/{issue_id}/wakeups/{wakeup_id}/checkin")
    def checkin_route(issue_id: str, wakeup_id: str, user: dict = Depends(current_user)) -> Any:
        raise _forbidden("check-ins come from the run the rule started (issue_wakeup_checkin)")

    @router.patch("/v1/issues/{issue_id}/wakeups/{wakeup_id}/instruction")
    def instruction_route(issue_id: str, wakeup_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            issue = load(session, issue_id, user)
            service.edit_instruction(session, issue, wakeup_id, user["id"], body)
            return ok(wakeup_view(session, session.get(tm.TeamWakeup, wakeup_id)))

    @router.get("/v1/issues/{issue_id}/wakeups/{wakeup_id}/runs")
    def runs_route(issue_id: str, wakeup_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            issue = load(session, issue_id, user)
            w = session.get(tm.TeamWakeup, wakeup_id)
            if w is None or w.issue_id != issue.id or not _rule_visible(session, w, access.member(user["id"])):
                raise TeamNotFound("wakeup not found", "team_wakeup_not_found")
            return ok(service.rule_runs(session, w))

    @router.get("/v1/spaces/{space_id}/wakeups")
    def inventory_route(space_id: str, scope: str = Query(default="active"), kind: str = Query(default="all"),
                        source: str = Query(default=""), employee_id: str = Query(default=""),
                        search: str = Query(default=""), offset: int = Query(default=0, ge=0),
                        limit: int = Query(default=50, ge=1, le=100), user: dict = Depends(current_user)) -> Any:
        if scope not in ("active", "paused", "ended"):
            raise _bad("invalid wakeup scope")
        if kind not in ("all", "event", "at", "recurring"):
            raise _bad("invalid wakeup kind")
        if source not in ("", "member", "employee", "system"):
            raise _bad("invalid wakeup source")
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(service.inventory(session, space_id, scope=scope, kind=kind, source=source,
                                        employee_id=employee_id, search=search[:256], offset=offset, limit=limit,
                                        principals=access.member(user["id"])))

    @router.get("/v1/spaces/{space_id}/wakeup-summaries")
    def summaries_route(space_id: str, issue_ids: str = Query(default=""), user: dict = Depends(current_user)) -> Any:
        ids = [i for i in dict.fromkeys(x.strip() for x in issue_ids.split(",")) if i][:500]
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(service.summaries(session, space_id, ids, access.member(user["id"])))

    @router.get("/v1/spaces/{space_id}/wakeups/paused")
    def paused_route(space_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(service.paused(session, space_id, access.member(user["id"])))

    @router.get("/v1/spaces/{space_id}/system-wakeups/child_done")
    def space_system_get(space_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(service.space_child_done(session, space_id, access.member(user["id"])))

    @router.get("/v1/issues/{issue_id}/system-wakeups/child_done")
    def system_get(issue_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(service.system_child_done(session, load(session, issue_id, user)))

    @router.put("/v1/issues/{issue_id}/system-wakeups/child_done")
    def system_put(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                   user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(service.put_system_child_done(session, load(session, issue_id, user), body))
