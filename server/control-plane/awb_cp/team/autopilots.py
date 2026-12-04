"""第 18 项：自动化（照 Multica ``service/autopilot.go``、``handler/autopilot*.go``、
``scheduler/jobs_autopilot.go``、``cmd/server/autopilot_failure_monitor.go``）。

- 一条自动化 = Runbook + 执行方（数字员工 / 小队）+ 触发器（时间表 / Webhook）+ 输出模式
  （``create_issue`` 每次建一条任务交给执行方；``run_only`` 直接起一次运行、不重试）
- 权限：任何成员可建；创建者、owner/admin、协作者可改 / 运行 / 管理触发器；只有创建者与 owner/admin 能管协作者
- 时间表：后台每 30 秒按 ``(trigger_id, planned_at)`` 幂等派发，只补最近一次错过的、迟到超过 5 分钟就不补
- Webhook（ADR-0009）：``POST /team/hooks/autopilots/<token>``，token 只存哈希、常量时间比对；
  执行方、Runbook、项目都取自自动化本身，请求只提供事件内容；投递记录就是 ``team_autopilot_runs`` 里
  ``source='webhook'`` 的行（被忽略 / 拒收的记成 ``ignored`` / ``rejected``）
- 运行状态跟随任务与运行（SyncRunFromIssue / SyncRunFromTask / SyncRunFromLinkedIssueTask）；
  每天检查一次，过去 7 天完成 + 失败 ≥ 50 次且失败率 ≥ 90% 就自动暂停并通知创建者
- 投递重放 ``POST /team/v1/autopilots/{id}/runs/{run_id}/replay``：同样的 payload 重新派发一次（绕过去重），
  新投递的 ``replayed_from_id`` 指向原投递；签名失败、还在排队的不能重放
- 投递详情 ``GET /team/v1/autopilots/{id}/runs/{run_id}``（照 Multica GetAutopilotDelivery）：列表那份再加上挑出来的请求头
  （签名头只记有没有）、原始请求体、回给发送方的响应体；列表里带签名结果、响应码、收到几次（同一去重键再来 +1）
- Webhook 限流（照 Multica ``webhook_rate_limiter.go``，都是每分钟滑动窗口，超了 429 + ``Retry-After``）：
  来源 IP 每分钟 600 次（每个请求都算）；同一 IP 每分钟 30 次「坏凭证」（token 不存在、签名不对才算，
  满了这个 IP 的所有投递都拒）；同一触发器每分钟派发 60 次
- 规则版本（照 Multica ``RecordAutopilotRuleVersion``）：建自动化、改执行方 / 状态 / 模式 / Runbook / 标题模板、
  加删触发器、改触发器的启用 / 时间表 / 事件过滤、归档、自动暂停时在 ``team_activity``（``issue_id`` 为空、
  ``action='autopilot_rule_version'``）记一条，配置摘要只有执行方、状态、模式（不存 Runbook）；
  详情接口的 ``rule_versions`` 带最近 20 条
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import re
import secrets
import math
import threading
import time
from collections import deque
from datetime import datetime, timedelta
from typing import Any

from fastapi import APIRouter, Body, Depends, Query, Request
from sqlalchemy import case, func, select
from sqlalchemy.orm import Session, defer

from awb_common import json_codec
from awb_common.json_response import JSONResponse
from awb_cp import models as cm
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ACTOR_SYSTEM,
    ROLE_ADMIN,
    LONG_TEXT_MAX,
    ROLE_OWNER,
    RunIdentity,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    deadline_delay,
    wake_job,
    can_invoke_employee,
    check_len,
    display_name,
    iso,
    member_role,
    new_id,
    now_dt,
    ok,
    parse_bool,
    parse_int,
    parse_iso,
    publish,
    record_activity,
    require_member,
    sha256_hex,
    user_dependency,
)
from awb_cp.team.cron import CronError, parse as parse_cron, zone
from awb_cp.team.runs import ACTIVE, PENDING, RETRYABLE, retry_ceiling, run_view as task_view
from awb_cp.team.statuses import effective_status

log = logging.getLogger("awb.cp.team.autopilots")

MODES = ("create_issue", "run_only")
ASSIGNEE_TYPES = (ACTOR_EMPLOYEE, ACTOR_SQUAD)
DEFAULT_TZ = "Asia/Shanghai"
MAX_WEBHOOK_BYTES = 256 * 1024
WEBHOOK_PATH = "/team/hooks/autopilots/"
TOKEN_PREFIX = "awt_"
DUPLICATE_WINDOW = timedelta(seconds=60)
SCHEDULE_LATENESS = timedelta(minutes=5)
FAIL_MONITOR_INTERVAL_SEC = 24 * 3600
FAIL_LOOKBACK = timedelta(days=7)
FAIL_MIN_RUNS = 50
FAIL_RATIO = 0.9
MIN_SIGNING_SECRET = 16
OPEN_RUN = ("issue_created", "running")
#: 运行历史里不算「运行」的投递记录
DELIVERY_ONLY = ("ignored", "rejected")
#: 投递详情里留的请求头（Multica selectedHeadersJSON），其余的（含 Authorization、Cookie）一律不存
SELECTED_HEADERS = ("user-agent", "x-github-event", "x-github-delivery", "x-gitlab-event", "x-event-type",
                    "idempotency-key")
_TITLE_TOKEN = re.compile(r"\{\{\s*([^{}]*?)\s*\}\}")
KNOWN_PROVIDERS = ("github", "gitlab", "bitbucket", "gitea")
#: 每分钟上限（Multica DefaultWebhookRateLimit / DefaultWebhookIPRateLimit / DefaultWebhookAbsoluteIPRateLimit）
WEBHOOK_RATE_LIMIT = 60
WEBHOOK_BAD_IP_RATE_LIMIT = 30
WEBHOOK_IP_RATE_LIMIT = 600
WEBHOOK_RATE_WINDOW = 60.0
RULE_VERSION_ACTION = "autopilot_rule_version"
#: 改了这些就记一条规则版本（Multica autopilotRuleSubstantiveChange）
VERSIONED = ("assignee_type", "assignee_id", "status", "execution_mode", "description", "issue_title_template")
#: 改了这些算触发器的实质改动（Multica UpdateAutopilotTrigger 的 triggerSubstantiveChange）
TRIGGER_VERSIONED = ("enabled", "cron_expression", "timezone", "event_filters_json")


def _bad(message: str, code: str = "team_autopilot_invalid", status: int = 400) -> TeamError:
    return TeamError(message, code, status=status)


# ---------------------------------------------------------------------------
# 纯函数：标题、描述、webhook 解析
# ---------------------------------------------------------------------------


def validate_title_template(template: str) -> None:
    check_len(template, "issue_title_template", 256, "team_autopilot_invalid")
    for name in _TITLE_TOKEN.findall(template or ""):
        if name != "date":
            raise _bad(f"unknown template variable {name!r}; supported: {{{{date}}}}")


def _local(at: str, tz: str) -> datetime:
    return (parse_iso(at) or now_dt()).astimezone(zone(tz))


def render_title(ap: tm.TeamAutopilot, triggered_at: str, tz: str) -> str:
    day = _local(triggered_at, tz).strftime("%Y-%m-%d")
    return _TITLE_TOKEN.sub(lambda m: day if m.group(1) == "date" else m.group(0),
                            ap.issue_title_template or ap.title)


def build_issue_description(ap: tm.TeamAutopilot, run: tm.TeamAutopilotRun, tz: str) -> str:
    """Multica buildIssueDescription，原文照抄。"""
    stamp = _local(run.triggered_at, tz).strftime("%Y-%m-%d %H:%M") + " " + tz
    out = (f"{ap.description}\n\n---\n*Autopilot run triggered at {stamp}. "
           "After starting work, rename this issue to accurately reflect what you are doing.*")
    payload = run.trigger_payload_json
    if run.source == "webhook" and payload not in (None, {}, []):
        event = "webhook.received"
        inner = payload
        if isinstance(payload, dict):
            if isinstance(payload.get("event"), str) and payload["event"]:
                event = payload["event"]
            if "eventPayload" in payload:
                inner = payload["eventPayload"]
        pretty = json.dumps(inner, ensure_ascii=False, indent=2)
        out += f"\n\nWebhook event: {event}\n\nWebhook payload:\n```json\n{pretty}\n```"
    return out


def infer_event(headers: Any, body: Any) -> str:
    gh = headers.get("x-github-event") or ""
    if gh:
        action = body.get("action") if isinstance(body, dict) else None
        return f"github.{gh}.{action}" if isinstance(action, str) and action else f"github.{gh}"
    if headers.get("x-gitlab-event"):
        return "gitlab." + headers["x-gitlab-event"]
    if headers.get("x-event-type"):
        return headers["x-event-type"]
    if isinstance(body, dict):
        for key in ("event", "type", "action"):
            if isinstance(body.get(key), str) and body[key]:
                return body[key]
    return "webhook.received"


def normalize_payload(body: Any, headers: Any) -> dict[str, Any]:
    """Multica normalizeWebhookPayload：调用方给了 ``{event, eventPayload}`` 就原样保留，否则推断事件、整个 body 作 payload。"""
    content_type = (headers.get("content-type") or "").split(";")[0].strip()
    request = {"receivedAt": iso(), **({"contentType": content_type} if content_type else {})}
    if isinstance(body, dict) and isinstance(body.get("event"), str) and body["event"]:
        inner = body["eventPayload"] if "eventPayload" in body else body
        return {"event": body["event"], "eventPayload": inner, "request": request}
    return {"event": infer_event(headers, body), "eventPayload": body, "request": request}


def _split_event(event: str) -> tuple[str, str, str]:
    parts = event.split(".")
    if parts[0] in KNOWN_PROVIDERS:
        return parts[0], parts[1] if len(parts) > 1 else "", ".".join(parts[2:])
    if len(parts) >= 2:
        return "", parts[0], ".".join(parts[1:])
    return "", event, ""


def _payload_values(node: Any, path: list[str]) -> tuple[list[Any], bool]:
    if not path:
        return [node], True
    segment, *rest = path
    if isinstance(node, dict) and segment in node:
        return _payload_values(node[segment], rest)
    if isinstance(node, list):
        if segment == "*":
            values, found = [], not node
            for child in node:
                hits, resolved = _payload_values(child, rest)
                values.extend(hits)
                found = found or resolved
            return values, found
        if segment.isascii() and segment.isdecimal() and len(segment) <= 10 and (index := int(segment)) < len(node):
            return _payload_values(node[index], rest)
    return [], False


def _scalar(value: Any) -> bool:
    return type(value) in (str, bool, int) or (type(value) is float and math.isfinite(value))


def _valid_payload_condition(item: Any) -> bool:
    if not isinstance(item, dict) or item.keys() - {"path", "op", "value", "values", "ignore_case"}:
        return False
    path = item.get("path")
    if not isinstance(path, str) or len(path) > 256 or not all(part.strip() for part in path.split(".")):
        return False
    if not isinstance(item.get("ignore_case", False), bool):
        return False
    op, value, values = item.get("op"), item.get("value"), item.get("values")
    if op in ("equals", "not_equals"):
        return _scalar(value) and values is None
    if op == "contains":
        return isinstance(value, str) and bool(value) and values is None
    if op == "in":
        return value is None and isinstance(values, list) and 0 < len(values) <= 100 and all(map(_scalar, values))
    return op == "exists" and value is None and values is None


def _payload_condition_holds(item: dict[str, Any], payload: Any) -> bool:
    values, found = _payload_values(payload, item["path"].split("."))
    if not found:
        return False

    def equal(got: Any, want: Any) -> bool:
        if isinstance(want, str) and isinstance(got, str) and item.get("ignore_case"):
            return got.casefold() == want.casefold()
        if type(got) in (int, float) and type(want) in (int, float):
            return got == want
        return type(got) is type(want) and got == want

    op = item["op"]
    if op == "exists":
        return any(got is not None for got in values)
    if op == "in":
        return any(equal(got, want) for got in values for want in item["values"])
    want = item["value"]
    if op == "contains":
        if item.get("ignore_case"):
            return any(isinstance(got, str) and want.casefold() in got.casefold() for got in values)
        return any(isinstance(got, str) and want in got for got in values)
    matched = any(equal(got, want) for got in values)
    return not matched if op == "not_equals" else matched


def _event_decision(filters: Any, envelope: dict[str, Any]) -> tuple[str | None, dict[str, Any] | None]:
    """任意一行命中即放行，全部留空接收所有事件；过滤配置坏了一律拒绝（Multica 的 fail closed）。"""
    if filters is None or filters == []:
        return None, None
    if not isinstance(filters, list):
        return "event_filtered", None
    _, name, action = _split_event(str(envelope.get("event") or ""))
    candidates = {action} if action else set()
    payload = envelope.get("eventPayload")
    if isinstance(payload, dict):
        candidates |= {payload[k].strip() for k in ("action", "state", "conclusion", "status")
                       if isinstance(payload.get(k), str) and payload[k].strip()}
        attrs = payload.get("object_attributes")
        if isinstance(attrs, dict):
            keys = ("action", "state", "status") if payload.get("object_kind") == "pipeline" else ("action", "state")
            candidates.update(attrs[k].strip() for k in keys if isinstance(attrs.get(k), str) and attrs[k].strip())
        build_status = payload.get("build_status")
        if payload.get("object_kind") == "build" and isinstance(build_status, str) and build_status.strip():
            candidates.add(build_status.strip())
    reason = "event_filtered"
    failure = None
    for filter_index, f in enumerate(filters):
        if not isinstance(f, dict):
            return "event_filtered", None
        if f.get("event") != name:
            continue
        actions = f.get("actions", [])
        conditions = f.get("conditions", [])
        if not isinstance(actions, list) or not all(isinstance(x, str) for x in actions):
            return "event_filtered", None
        if actions and not candidates.intersection(actions):
            continue
        if not isinstance(conditions, list) or len(conditions) > 20:
            reason = "payload_filtered"
            continue
        for condition_index, condition in enumerate(conditions):
            if not _valid_payload_condition(condition):
                reason = "payload_filtered"
                break
            if not _payload_condition_holds(condition, payload):
                reason = "payload_filtered"
                if failure is None:
                    values, found = _payload_values(payload, condition["path"].split("."))
                    previews = [json.dumps(value, ensure_ascii=False) for value in values[:10]]
                    failure = {"filter_index": filter_index, "condition_index": condition_index, "condition": condition,
                               "actual_values": [value if len(value) <= 256 else value[:255] + "…" for value in previews],
                               "missing": not found,
                               "truncated": len(values) > 10 or any(len(value) > 256 for value in previews)}
                break
        else:
            return None, None
    return reason, failure


def event_allowed(filters: Any, envelope: dict[str, Any]) -> bool:
    return _event_decision(filters, envelope)[0] is None


def verify_signature(secret: str, header: str | None, body: bytes) -> str:
    """``X-Hub-Signature-256: sha256=<hex>``；返回 not_required / valid / invalid / missing。"""
    if not secret:
        return "not_required"
    if not header:
        return "missing"
    if not header.startswith("sha256="):
        return "invalid"
    want = hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()
    return "valid" if hmac.compare_digest(want, header[len("sha256="):].strip().lower()) else "invalid"


def selected_headers(headers: Any) -> dict[str, Any]:
    """投递详情里留的几个请求头（Multica selectedHeadersJSON）：签名头只记有没有，不记值。"""
    out: dict[str, Any] = {name: headers.get(name) for name in SELECTED_HEADERS if headers.get(name)}
    if headers.get("x-hub-signature-256"):
        out["x-hub-signature-256-present"] = True
    return out


def new_webhook_token() -> str:
    return TOKEN_PREFIX + base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode("ascii")


def _validate_filters(value: Any) -> list[dict[str, Any]]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise _bad("event_filters must be an array")
    out = []
    for i, f in enumerate(value):
        if not isinstance(f, dict) or not isinstance(f.get("event"), str) or not f["event"].strip():
            raise _bad(f"event_filters[{i}].event is required")
        actions = f.get("actions", [])
        if not isinstance(actions, list) or not all(isinstance(a, str) and a.strip() for a in actions):
            raise _bad(f"event_filters[{i}].actions must be an array of strings")
        conditions = f.get("conditions", [])
        if not isinstance(conditions, list) or len(conditions) > 20:
            raise _bad(f"event_filters[{i}].conditions must be an array of up to 20 conditions")
        for j, condition in enumerate(conditions):
            if not _valid_payload_condition(condition):
                raise _bad(f"event_filters[{i}].conditions[{j}] has an invalid path, operator or value")
        out.append({"event": f["event"].strip(), **({"actions": [a.strip() for a in actions]} if actions else {}),
                    **({"conditions": conditions} if conditions else {})})
    return out


def _validate_cron(expr: Any, tz: Any) -> tuple[str, str]:
    tz = str(tz or DEFAULT_TZ).strip()
    try:
        sched = parse_cron(str(expr or ""))
        zone(tz)
    except CronError as error:
        raise _bad(str(error), "team_autopilot_cron_invalid") from error
    return sched.expr, tz


def next_run(trigger: tm.TeamAutopilotTrigger, after: datetime | None = None) -> str | None:
    if trigger.kind != "schedule" or not trigger.cron_expression:
        return None
    try:
        hit = parse_cron(trigger.cron_expression).next_times(trigger.timezone, after or now_dt(), 1)
    except CronError:
        return None
    return iso(hit[0]) if hit else None


#: 时区的中文城市名（和桌面 tzCity 同一份），其余取 IANA 最后一段
TZ_CITY = {"Asia/Shanghai": "上海", "Asia/Hong_Kong": "香港", "Asia/Taipei": "台北", "Asia/Tokyo": "东京",
           "Asia/Seoul": "首尔", "Asia/Singapore": "新加坡", "Europe/London": "伦敦", "America/New_York": "纽约",
           "America/Los_Angeles": "洛杉矶", "UTC": "UTC"}
_STEP = re.compile(r"\*(?:/(\d+))?")


def tz_city(tz: str) -> str:
    return TZ_CITY.get(tz) or tz.rsplit("/", 1)[-1].replace("_", " ")


def _day_list(field: str) -> str | None:
    """cron 星期段 → 「周一至周五」「周一、周三」（连着三天以上说区间，照桌面 dayList）。"""
    days: set[int] = set()
    for part in field.split(","):
        m = re.fullmatch(r"(\d)(?:-(\d))?", part)
        if not m or int(m[2] or m[1]) > 7 or int(m[1]) > int(m[2] or m[1]):
            return None
        days.update(d % 7 for d in range(int(m[1]), int(m[2] or m[1]) + 1))
    names, out, ds = "日一二三四五六", [], sorted(days)
    i = 0
    while i < len(ds):
        j = i
        while j + 1 < len(ds) and ds[j + 1] == ds[j] + 1:
            j += 1
        out += [f"周{names[ds[i]]}至周{names[ds[j]]}"] if ds[j] - ds[i] >= 2 else [f"周{names[d]}" for d in ds[i:j + 1]]
        i = j + 1
    return "、".join(out)


def describe_schedule(expr: str, tz: str) -> str:
    """时间表的人话：「每年 1 月 1 日 09:00（上海）」「工作日 09:00（上海）」「每 2 小时（第 0 分）（上海）」；
    超出这套说法的 cron 原样给出。"""
    f = expr.split()
    if len(f) != 5:
        return f"cron {expr}（{tz_city(tz)}）"
    mi, ho, dom, mon, dow = f
    every = False
    if mi.isdigit() and ho.isdigit():
        clock = f"{int(ho):02d}:{int(mi):02d}"
    elif mi.isdigit() and (m := _STEP.fullmatch(ho)):
        every, n = True, int(m[1] or 1)
        clock = f"每小时第 {int(mi)} 分" if n == 1 else f"每 {n} 小时（第 {int(mi)} 分）"
    elif ho == "*" and (m := _STEP.fullmatch(mi)):
        every, n = True, int(m[1] or 1)
        clock = "每分钟" if n == 1 else f"每 {n} 分钟"
    else:
        clock = ""
    days = None
    if dom == "*" and mon == "*":
        days = "每天" if dow == "*" else "工作日" if dow == "1-5" else (f"每{d}" if (d := _day_list(dow)) else None)
    elif dom.isdigit() and dow == "*":
        days = f"每月 {int(dom)} 日" if mon == "*" else f"每年 {int(mon)} 月 {int(dom)} 日" if mon.isdigit() else None
    if not clock or not days:
        return f"cron {expr}（{tz_city(tz)}）"
    text = clock if every and days == "每天" else f"{days} {clock}"
    return f"{text}（{tz_city(tz)}）"


def format_local(at: str | None, tz: str) -> str | None:
    """「2027 年 1 月 1 日 09:00」，按触发器时区。"""
    if not at:
        return None
    t = _local(at, tz)
    return f"{t.year} 年 {t.month} 月 {t.day} 日 {t:%H:%M}"


# ---------------------------------------------------------------------------
# 权限与视图
# ---------------------------------------------------------------------------


def _is_admin(session: Session, space_id: str, user_id: str) -> bool:
    return member_role(session, space_id, user_id) in (ROLE_OWNER, ROLE_ADMIN)


def can_write(session: Session, ap: tm.TeamAutopilot, user_id: str) -> bool:
    return (ap.created_by == user_id or user_id in (ap.collaborator_ids_json or [])
            or _is_admin(session, ap.space_id, user_id))


def can_manage_access(session: Session, ap: tm.TeamAutopilot, user_id: str) -> bool:
    return ap.created_by == user_id or _is_admin(session, ap.space_id, user_id)


def _assignee_name(session: Session, a_type: str, a_id: str) -> str:
    if a_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, a_id)
        return squad.name if squad else ""
    emp = session.get(tm.TeamEmployee, a_id)
    return emp.name if emp else ""


def trigger_view(trigger: tm.TeamAutopilotTrigger) -> dict[str, Any]:
    """不含 webhook token：明文只在创建 / 轮换的响应里出现一次。"""
    webhook = trigger.kind == "webhook"
    return {
        "id": trigger.id,
        "autopilot_id": trigger.autopilot_id,
        "kind": trigger.kind,
        "enabled": bool(trigger.enabled),
        "label": trigger.label,
        "cron_expression": trigger.cron_expression if not webhook else None,
        "timezone": trigger.timezone if not webhook else None,
        "next_run_at": trigger.next_run_at if trigger.enabled else None,
        "last_fired_at": trigger.last_fired_at,
        "has_webhook_token": bool(webhook and trigger.webhook_token_hash),
        "webhook_token_hint": trigger.webhook_token_hint if webhook else None,
        "has_signing_secret": bool(webhook and trigger.signing_secret),
        "signing_secret_hint": trigger.signing_secret[-4:] if webhook and trigger.signing_secret else None,
        "event_filters": list(trigger.event_filters_json or []) if webhook else [],
        "created_by": trigger.created_by,
        "created_at": trigger.created_at,
        "updated_at": trigger.updated_at,
    }


def _triggers(session: Session, autopilot_id: str) -> list[tm.TeamAutopilotTrigger]:
    return list(session.scalars(select(tm.TeamAutopilotTrigger).where(tm.TeamAutopilotTrigger.autopilot_id == autopilot_id)
                                .order_by(tm.TeamAutopilotTrigger.created_at)))


def backfill_project_scope(session: Session) -> None:
    """Recover old delivery scopes from the original task and its project audit trail."""
    R, A, I, H = tm.TeamAutopilotRun, tm.TeamAutopilot, tm.TeamIssue, tm.TeamActivity
    rows = session.execute(select(R, I).join(A, A.id == R.autopilot_id).join(I, I.id == R.issue_id).where(
        R.project_scope_json.is_(None), I.space_id == A.space_id,
        I.origin_type == "autopilot", I.origin_id == A.id,
    ).options(defer(R.raw_body), defer(R.response_body), defer(R.trigger_payload_json)))
    for record, issue in rows:
        created = session.scalar(select(H.id).where(
            H.issue_id == issue.id, H.space_id == issue.space_id, H.action == "created",
        ).limit(1))
        if created is None:
            continue
        moves = list(session.scalars(select(H).where(
            H.issue_id == issue.id, H.space_id == issue.space_id, H.action == "project_changed",
        ).order_by(H.created_at).limit(2)))
        if moves:
            details = moves[0].details_json or {}
            if "from" not in details or (len(moves) > 1 and moves[0].created_at == moves[1].created_at):
                continue
            project_id = details["from"]
        else:
            # Deleting a project clears the relation and bumps the issue revision without a move event.
            if issue.project_id is None and issue.revision != 1:
                continue
            project_id = issue.project_id
        if project_id is None:
            record.project_scope_json = []
        elif isinstance(project_id, str) and project_id:
            record.project_scope_json = [project_id]


def history_visible(session: Session, ap: tm.TeamAutopilot, row: tm.TeamAutopilotRun,
                    principals: access.Principals) -> bool:
    scope = row.project_scope_json
    if not isinstance(scope, list):
        return False
    if any(not access.allows(session, ap.space_id, pid, principals) for pid in scope):
        return False
    issue = session.get(tm.TeamIssue, row.issue_id) if row.issue_id else None
    if issue and not access.allows(session, ap.space_id, issue.project_id, principals):
        return False
    return all(access.allows_run(session, task, principals) for task in _attempts(session, row))


def _history_query(autopilot_id: str) -> Any:
    R = tm.TeamAutopilotRun
    return (select(R).options(defer(R.raw_body), defer(R.response_body), defer(R.selected_headers_json),
                             defer(R.trigger_payload_json))
            .where(R.autopilot_id == autopilot_id, R.project_scope_json.is_not(None))
            .order_by(R.created_at.desc(), R.id.desc()))


def autopilot_view(session: Session, ap: tm.TeamAutopilot, viewer_id: str | None = None,
                   *, principals: access.Principals = None) -> dict[str, Any]:
    triggers = [trigger_view(t) for t in _triggers(session, ap.id)]
    upcoming = sorted(t["next_run_at"] for t in triggers if t["next_run_at"])
    principals = access.member(viewer_id) if principals is None and viewer_id else principals or ()
    runs = session.scalars(_history_query(ap.id).where(tm.TeamAutopilotRun.status.notin_(DELIVERY_ONLY)))
    last = next((r for r in runs if history_visible(session, ap, r, principals)), None)
    last_failed = _failed_task(session, last) if last else None
    last_attempts = _attempts(session, last) if last else []
    project = session.get(tm.TeamProject, ap.project_id) if ap.project_id else None
    people = lambda ids: [{"user_id": uid, "name": display_name(session, uid)} for uid in ids or []]  # noqa: E731
    via = _created_via_employee(session, ap)
    view = {
        "id": ap.id,
        "space_id": ap.space_id,
        "title": ap.title,
        "description": ap.description,
        "assignee_type": ap.assignee_type,
        "assignee_id": ap.assignee_id,
        "assignee_name": _assignee_name(session, ap.assignee_type, ap.assignee_id),
        "status": ap.status,
        "pause_reason": ap.pause_reason,
        "execution_mode": ap.execution_mode,
        "issue_title_template": ap.issue_title_template or None,
        "project_id": ap.project_id,
        "project_title": project.title if project else None,
        "subscribers": people(ap.subscriber_ids_json),
        "collaborators": people(ap.collaborator_ids_json),
        "created_by": ap.created_by,
        "creator_name": display_name(session, ap.created_by),
        "created_via_employee_id": via,
        "created_via_employee_name": _assignee_name(session, ACTOR_EMPLOYEE, via) if via else None,
        "triggers": triggers,
        "next_run_at": upcoming[0] if upcoming and ap.status == "active" else None,
        # 重试过的取最近一次尝试的时间（列表「上次运行」跟着重试走）
        "last_run_at": last_attempts[-1].created_at if last_attempts else last.triggered_at if last else None,
        "last_run_status": last.status if last else None,
        "last_run_active": _active(last, last_attempts) if last else False,
        # 列表「上次运行」：失败时悬停给原因、点了去它的任务
        "last_run_issue_id": last.issue_id if last else None,
        "last_run_failure_reason": last.failure_reason if last else None,
        "last_run_failure_code": last_failed.failure_reason if last_failed is not None else None,
        "created_at": ap.created_at,
        "updated_at": ap.updated_at,
    }
    if viewer_id:
        view["can_write"] = can_write(session, ap, viewer_id)
        view["can_manage_access"] = can_manage_access(session, ap, viewer_id)
    return view


def _failed_task(session: Session, row: tm.TeamAutopilotRun) -> tm.TeamRun | None:
    """这次运行失败是因为哪次任务运行失败（创建任务模式取任务上最后一次失败的）：它的失败分类给客户端套任务页
    同一套文案，它的 id 给运行历史的「重试」（任务页同一个 /runs/{id}/retry）。被停止、任务被改成阻塞的不算。"""
    if row.status != "failed":
        return None
    if row.issue_id:
        return session.scalars(select(tm.TeamRun).where(
            tm.TeamRun.issue_id == row.issue_id, tm.TeamRun.status == "failed")
            .order_by(tm.TeamRun.created_at.desc()).limit(1)).first()
    task = session.get(tm.TeamRun, row.run_id) if row.run_id else None
    return task if task is not None and task.status == "failed" else None


def _attempts(session: Session, row: tm.TeamAutopilotRun) -> list[tm.TeamRun]:
    """这次运行的各次尝试（按时间先后）：最初那次任务运行，加上从它接出去的自动重试和手动「重试」。
    任务上别的运行（评论 @ 出来的）不算。"""
    if not row.run_id:
        return []
    if not row.issue_id:
        task = session.get(tm.TeamRun, row.run_id)
        return [task] if task is not None else []
    chain = {row.run_id}
    out: list[tm.TeamRun] = []
    for task in session.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == row.issue_id)
                                .order_by(tm.TeamRun.created_at, tm.TeamRun.id)):
        if task.id in chain or task.rerun_of_run_id in chain or task.retry_of_run_id in chain:
            chain.add(task.id)
            out.append(task)
    return out


def _active(row: tm.TeamAutopilotRun, attempts: list[tm.TeamRun]) -> bool:
    """还在跑：仅运行的是 running，创建任务的是最近一次尝试还在排队 / 在跑（重试刚点下去也算）。"""
    if row.status not in OPEN_RUN:
        return False
    return row.status == "running" or bool(attempts and attempts[-1].status in PENDING + ACTIVE)


def attempt_view(task: tm.TeamRun) -> dict[str, Any]:
    failed = task.status == "failed"
    return {"run_id": task.id, "status": task.status, "at": task.created_at, "completed_at": task.completed_at,
            "failure_code": task.failure_reason if failed else None,
            "failure_reason": ((task.error or "").strip() or None) if failed else None}


# 「已跳过」原因 → 稳定的 reason_code（原因原文是英文，历史记录也按它归类，不需要迁移）
_SKIP_CODES = (
    ("autopilot is not active", "autopilot_not_active"),
    ("you are not allowed", "invocation_not_allowed"),
    ("this dispatch resolved no authorizing", "attribution_blocked"),
    ("this trigger's owner lacks", "attribution_blocked"),
    ("recent duplicate", "already_active"),
    ("assignee ", "target_unavailable"),
)


def skip_code(reason: str | None) -> str | None:
    """跳过原因的稳定编码，客户端按它显示人话；认不出的是 None。"""
    return next((code for prefix, code in _SKIP_CODES if (reason or "").startswith(prefix)), None)


def run_view(session: Session, ctx: TeamContext, row: tm.TeamAutopilotRun) -> dict[str, Any]:
    issue = session.get(tm.TeamIssue, row.issue_id) if row.issue_id else None
    issues = ctx.services.get("issues")
    task = session.get(tm.TeamRun, row.run_id) if row.run_id else None
    failed = _failed_task(session, row)
    attempts = _attempts(session, row)
    return {
        "id": row.id,
        "autopilot_id": row.autopilot_id,
        "trigger_id": row.trigger_id,
        "source": row.source,
        "status": row.status,
        "issue_id": row.issue_id,
        "issue_identifier": issues.identifier(session, issue) if issue is not None and issues else None,
        "issue_title": issue.title if issue is not None else None,
        "run_id": row.run_id,
        "run_status": task.status if task is not None else None,
        "result": (task.result_output or None) if task is not None and row.issue_id is None else None,
        "planned_at": row.planned_at,
        "dedupe_key": row.dedupe_key,
        "event": row.event,
        "trigger_payload": row.trigger_payload_json,
        "failure_reason": row.failure_reason,
        "reason_code": skip_code(row.failure_reason) if row.status == "skipped" else None,
        "failure_code": failed.failure_reason if failed is not None else None,
        # 仅运行的重试不带回这条运行记录，只给创建任务的（重试落在同一个任务上）
        "retry_run_id": failed.id if failed is not None and row.issue_id else None,
        "replayed_from": row.replayed_from_id,
        # Webhook 投递：签名结果、响应码、收到几次（请求头、请求体、响应体只在单条详情里给）
        "signature_status": row.signature_status,
        "response_status": row.response_status,
        "attempt_count": (row.attempt_count or 1) if row.source == "webhook" else None,
        "last_received_at": row.last_received_at,
        "triggered_at": row.triggered_at,
        "completed_at": row.completed_at,
        "created_at": row.created_at,
        # 运行历史：时间列取最近一次尝试，展开后列出各次尝试；重试刚点下去 / 还在跑的是 active
        "attempts": [attempt_view(a) for a in attempts],
        "last_attempt_at": attempts[-1].created_at if attempts else row.triggered_at,
        "active": _active(row, attempts),
    }


def delivery_view(session: Session, ctx: TeamContext, row: tm.TeamAutopilotRun) -> dict[str, Any]:
    """单条详情（Multica GetAutopilotDelivery）：列表那份再加上请求头、原始请求体、响应体。"""
    payload = row.trigger_payload_json
    diagnostic = payload.get("payload_condition_failure") if isinstance(payload, dict) else None
    return {**run_view(session, ctx, row), "selected_headers": row.selected_headers_json,
            "payload_condition_failure": diagnostic,
            "raw_body": row.raw_body, "response_body": row.response_body}


def _touch(session: Session, ap: tm.TeamAutopilot, event: str = "autopilot:updated", *, actor_type: str = ACTOR_SYSTEM,
           actor_id: str = "", **extra: Any) -> None:
    ap.updated_at = iso()
    wake_job(session, "autopilot_schedule")
    # 事件只带 id，客户端重取；webhook 凭证永远不进广播
    publish(session, event, {"autopilot_id": ap.id, **extra}, space_id=ap.space_id, actor_type=actor_type,
            actor_id=actor_id)


def _publish_run(session: Session, ap: tm.TeamAutopilot, row: tm.TeamAutopilotRun) -> None:
    if row.project_scope_json is not None:
        publish(session, "autopilot:run", {"autopilot_id": ap.id, "run_id": row.id, "status": row.status},
                space_id=ap.space_id, project_ids=tuple(row.project_scope_json))


def _record_version(session: Session, ap: tm.TeamAutopilot, user_id: str | None, changed: list[str], *,
                    via_employee: str | None = None) -> None:
    """配置摘要照 Multica autopilotRuleConfigSummary：执行方、状态、模式，不存 Runbook。``user_id`` 为空是系统。

    数字员工代主人操作时 actor 记员工、``on_behalf_of`` 记主人（详情的「X（代 Y 创建）」从这里推出）。"""
    summary = {"assignee_type": ap.assignee_type, "assignee_id": ap.assignee_id, "status": ap.status,
               "execution_mode": ap.execution_mode}
    details: dict[str, Any] = {"autopilot_id": ap.id, "changed": changed, "config_summary": summary}
    actor_type, actor_id = (ACTOR_MEMBER, user_id) if user_id else (ACTOR_SYSTEM, "")
    if via_employee:
        actor_type, actor_id, details["on_behalf_of"] = ACTOR_EMPLOYEE, via_employee, user_id
    record_activity(session, space_id=ap.space_id, issue_id=None, actor_type=actor_type, actor_id=actor_id,
                    action=RULE_VERSION_ACTION, details=details)


def _created_via_employee(session: Session, ap: tm.TeamAutopilot) -> str | None:
    """数字员工代建的自动化：建它那条规则版本的 actor 是员工（只有新建时会记员工）。"""
    # ponytail: 每条自动化查一次空间里员工记的版本行（量小）；多了就给 team_autopilots 加 created_by_type 列
    rows = session.scalars(select(tm.TeamActivity).where(
        tm.TeamActivity.space_id == ap.space_id, tm.TeamActivity.issue_id.is_(None),
        tm.TeamActivity.action == RULE_VERSION_ACTION, tm.TeamActivity.actor_type == ACTOR_EMPLOYEE))
    return next((row.actor_id for row in rows if (row.details_json or {}).get("autopilot_id") == ap.id), None)


def rule_versions(session: Session, ap: tm.TeamAutopilot, limit: int = 20) -> list[dict[str, Any]]:
    # ponytail: 版本行按空间取再按 autopilot_id 过滤（JSON 列不跨库建索引），量大时给 team_activity 加列
    rows = session.scalars(select(tm.TeamActivity).where(
        tm.TeamActivity.space_id == ap.space_id, tm.TeamActivity.issue_id.is_(None),
        tm.TeamActivity.action == RULE_VERSION_ACTION).order_by(tm.TeamActivity.created_at.desc()).limit(1000))
    out = []
    for row in rows:
        d = row.details_json or {}
        if d.get("autopilot_id") == ap.id:
            out.append({"id": row.id, "created_at": row.created_at, "actor_type": row.actor_type, "actor_id": row.actor_id,
                        "actor_name": _assignee_name(session, ACTOR_EMPLOYEE, row.actor_id)
                        if row.actor_type == ACTOR_EMPLOYEE else display_name(session, row.actor_id),
                        "changed": d.get("changed") or [],
                        "on_behalf_of_name": display_name(session, d.get("on_behalf_of")) or None,
                        "config_summary": d.get("config_summary") or {}})
            if len(out) >= limit:
                break
    return out


# ---------------------------------------------------------------------------
# 服务
# ---------------------------------------------------------------------------


class AutopilotService:
    def __init__(self, ctx: TeamContext) -> None:
        self.ctx = ctx
        # ponytail: 控制面单进程，时间表派发与 webhook 去重共用一把全局锁；多实例时改成唯一索引 + 行锁
        self.lock = threading.RLock()
        # 限流计数在进程内：Multica 配了 Redis 才跨实例共享、没配就是进程内；控制面单进程、不带 Redis
        self._rate_lock = threading.Lock()
        self._hits: dict[str, deque[float]] = {}

    # ------------------------------------------------------------------
    # 读取与校验
    # ------------------------------------------------------------------

    @staticmethod
    def get(session: Session, autopilot_id: str, space_id: str | None = None,
            principals: access.Principals = None) -> tm.TeamAutopilot:
        ap = session.get(tm.TeamAutopilot, autopilot_id) if autopilot_id else None
        if ap is None or (space_id is not None and ap.space_id != space_id) or not access.allows(
                session, ap.space_id, ap.project_id, principals):
            raise TeamNotFound("autopilot not found", "team_autopilot_not_found")
        return ap

    def load(self, session: Session, autopilot_id: str, user_id: str) -> tm.TeamAutopilot:
        ap = self.get(session, autopilot_id, principals=access.member(user_id))
        require_member(session, ap.space_id, user_id)
        return ap

    @staticmethod
    def require_write(session: Session, ap: tm.TeamAutopilot, user_id: str) -> None:
        if not can_write(session, ap, user_id):
            raise TeamForbidden("only the autopilot's creator, collaborators, or a team-space owner / admin can do this",
                                "team_autopilot_write_forbidden")

    @classmethod
    def _writable(cls, session: Session, ap: tm.TeamAutopilot, user_id: str) -> None:
        """改触发器：要有写权限，且 autopilot 没归档（归档的不再接受任何配置改动）。"""
        cls.require_write(session, ap, user_id)
        if ap.status == "archived":
            raise _bad("autopilot is archived", "team_autopilot_archived")

    @staticmethod
    def _validate_assignee(session: Session, space_id: str, a_type: Any, a_id: Any, user_id: str) -> tuple[str, str]:
        a_type, a_id = str(a_type or ACTOR_EMPLOYEE), str(a_id or "")
        if a_type not in ASSIGNEE_TYPES:
            raise _bad("assignee_type must be employee or squad")
        if not a_id:
            raise _bad("assignee_id is required")
        if a_type == ACTOR_SQUAD:
            squad = session.get(tm.TeamSquad, a_id)
            if squad is None or squad.space_id != space_id:
                raise _bad("assignee must be a valid squad in this team space")
            if squad.archived_at:
                raise _bad("squad is archived; pick a different squad", status=422)
            emp = session.get(tm.TeamEmployee, squad.leader_id)
            if emp is None or emp.archived_at:
                raise _bad("squad leader is archived; pick a different squad or rotate the leader", status=422)
        else:
            emp = session.get(tm.TeamEmployee, a_id)
            if emp is None or emp.space_id != space_id:
                raise _bad("assignee must be a valid digital employee in this team space")
            if emp.archived_at:
                raise _bad("assignee digital employee is archived; pick a different one", status=422)
        # 照 Multica validateAutopilotAssigneeForSave：保存时只对小队 leader 判调用权；直接指派的员工到派发时才判
        if a_type == ACTOR_SQUAD and not can_invoke_employee(session, emp, actor_type=ACTOR_MEMBER, actor_id=user_id):
            raise TeamForbidden("cannot assign autopilot to squad with private leader", "team_invoke_forbidden")
        return a_type, a_id

    @staticmethod
    def _validate_people(session: Session, space_id: str, ids: Any, field: str) -> list[str]:
        if ids is None:
            return []
        if not isinstance(ids, list):
            raise _bad(f"{field} must be an array of user ids")
        out = list(dict.fromkeys(str(x) for x in ids))
        for uid in out:
            user = session.get(cm.User, uid)
            if member_role(session, space_id, uid) is None or user is None or user.kind == "ai":
                raise _bad(f"{field}: {uid} is not a member of this team space")
        return out

    @staticmethod
    def _validate_project(session: Session, space_id: str, project_id: Any, user_id: str,
                          principals: access.Principals = None) -> str | None:
        principals = access.member(user_id) if principals is None else principals
        if not project_id:
            if isinstance(principals, access.ProjectRunMembers):
                raise TeamForbidden("the rule must stay in this run's project", "team_project_access_blocked")
            return None
        project = session.get(tm.TeamProject, str(project_id), with_for_update=True, populate_existing=True)
        if project is None or project.space_id != space_id or not access.project_visible(session, project, principals):
            raise _bad("project_id must reference a project in this team space")
        if project.archived_at:
            raise _bad("this project is archived", "team_project_archived")
        return project.id

    # ------------------------------------------------------------------
    # CRUD
    # ------------------------------------------------------------------

    def create(self, session: Session, space_id: str, user_id: str, body: dict[str, Any], *,
               via_employee: str | None = None, principals: access.Principals = None) -> dict[str, Any]:
        title = str(body.get("title") or "").strip()
        if not title:
            raise _bad("title is required")
        mode = body.get("execution_mode") or ""
        if mode not in MODES:
            raise _bad("execution_mode must be create_issue or run_only")
        template = str(body.get("issue_title_template") or "")
        validate_title_template(template)
        a_type, a_id = self._validate_assignee(session, space_id, body.get("assignee_type"), body.get("assignee_id"),
                                               user_id)
        project_id = body.get("project_id", principals.project_id if isinstance(principals, access.ProjectRunMembers) else None)
        now = iso()
        ap = tm.TeamAutopilot(
            id=new_id("tap"), space_id=space_id, title=check_len(title, "title", 256, "team_autopilot_invalid"),
            description=check_len(str(body.get("description") or ""), "description", LONG_TEXT_MAX,
                                  "team_autopilot_invalid"),
            assignee_type=a_type, assignee_id=a_id, status="active", execution_mode=mode,
            issue_title_template=template, project_id=self._validate_project(session, space_id, project_id, user_id, principals),
            subscriber_ids_json=self._validate_people(session, space_id, body.get("subscriber_ids"), "subscriber_ids"),
            collaborator_ids_json=[], created_by=user_id, created_at=now, updated_at=now,
        )
        session.add(ap)
        session.flush()
        created = [self.add_trigger(session, ap, user_id, t, publish_event=False) for t in body.get("triggers") or []]
        _record_version(session, ap, user_id, list(VERSIONED), via_employee=via_employee)
        _touch(session, ap, "autopilot:created", actor_type=ACTOR_EMPLOYEE if via_employee else ACTOR_MEMBER,
               actor_id=via_employee or user_id)
        view = autopilot_view(session, ap, user_id)
        # 新建的 webhook 触发器把一次性明文带回去
        secrets_by_id = {t["id"]: t for t in created if t.get("webhook_token")}
        view["triggers"] = [{**t, **secrets_by_id.get(t["id"], {})} for t in view["triggers"]]
        return view

    def update(self, session: Session, ap: tm.TeamAutopilot, user_id: str, body: dict[str, Any], *,
               history_principals: access.Principals = None) -> dict[str, Any]:
        self.require_write(session, ap, user_id)
        if ap.status == "archived":
            raise _bad("autopilot is archived", "team_autopilot_archived")
        next_project = body.get("project_id", ap.project_id)
        if ("project_id" in body or (body.get("status", ap.status) == "active"
                                     and body.get("execution_mode", ap.execution_mode) == "create_issue")):
            # 项目归档先锁项目、再暂停规则。先验证目标项目，避免刷新规则时倒过来拿锁。
            next_project = self._validate_project(session, ap.space_id, next_project, user_id, history_principals)
        before = {k: getattr(ap, k) for k in VERSIONED}
        if "title" in body:
            title = str(body["title"] or "").strip()
            if not title:
                raise _bad("title is required")
            ap.title = check_len(title, "title", 256, "team_autopilot_invalid")
        if "description" in body:
            ap.description = check_len(str(body["description"] or ""), "description", LONG_TEXT_MAX,
                                       "team_autopilot_invalid")
        if "assignee_type" in body or "assignee_id" in body:
            a_type = body.get("assignee_type", ap.assignee_type)
            a_id = body.get("assignee_id", ap.assignee_id)
            if (a_type, a_id) != (ap.assignee_type, ap.assignee_id):
                ap.assignee_type, ap.assignee_id = self._validate_assignee(session, ap.space_id, a_type, a_id, user_id)
        if "execution_mode" in body:
            if body["execution_mode"] not in MODES:
                raise _bad("execution_mode must be create_issue or run_only")
            ap.execution_mode = body["execution_mode"]
        if "issue_title_template" in body:
            template = str(body["issue_title_template"] or "")
            validate_title_template(template)
            ap.issue_title_template = template
        if "project_id" in body and ap.project_id != next_project:
            ap.project_id = next_project
            self._cancel_moved_runs(session, ap)
        if "subscriber_ids" in body:
            ap.subscriber_ids_json = self._validate_people(session, ap.space_id, body["subscriber_ids"], "subscriber_ids")
        if "status" in body:
            if body["status"] not in ("active", "paused"):
                raise _bad("status must be active or paused")
            if body["status"] != ap.status:
                ap.status = body["status"]
                ap.pause_reason = None if ap.status == "active" else "manual"
                if ap.status == "active":  # 恢复后时间表从现在算起，不补暂停期间的
                    for t in _triggers(session, ap.id):
                        t.next_run_at = next_run(t)
        changed = [k for k in VERSIONED if getattr(ap, k) != before[k]]
        if changed:
            _record_version(session, ap, user_id, changed)
        _touch(session, ap, actor_type=ACTOR_MEMBER, actor_id=user_id)
        return autopilot_view(session, ap, user_id, principals=history_principals)

    def _cancel_moved_runs(self, session: Session, ap: tm.TeamAutopilot) -> None:
        runs = self.ctx.services.get("runs")
        if runs is None:
            return
        R = tm.TeamRun
        ids = list(session.scalars(select(R.id).join(
            tm.TeamAutopilotRun, tm.TeamAutopilotRun.id == R.autopilot_run_id,
        ).where(tm.TeamAutopilotRun.autopilot_id == ap.id, R.status.in_(PENDING + ACTIVE))))
        for run_id in ids:
            runs.cancel(session, run_id, actor_type=ACTOR_SYSTEM, actor_id="", reason="project_access_blocked")

    def archive(self, session: Session, ap: tm.TeamAutopilot, user_id: str, *,
                history_principals: access.Principals = None) -> dict[str, Any]:
        self.require_write(session, ap, user_id)
        if ap.status != "archived":
            ap.status = "archived"
            _record_version(session, ap, user_id, ["status"])
            _touch(session, ap, "autopilot:archived", actor_type=ACTOR_MEMBER, actor_id=user_id)
        return autopilot_view(session, ap, user_id, principals=history_principals)

    def list(self, session: Session, space_id: str, viewer_id: str | None, status: str | None = None,
             principals: access.Principals = None) -> list[dict[str, Any]]:
        if principals is None and viewer_id is not None:
            principals = access.member(viewer_id)
        q = select(tm.TeamAutopilot).where(tm.TeamAutopilot.space_id == space_id,
                                         access.project_reference(space_id, tm.TeamAutopilot.project_id, principals))
        q = q.where(tm.TeamAutopilot.status == status) if status else q.where(tm.TeamAutopilot.status != "archived")
        rows = session.scalars(q.order_by(tm.TeamAutopilot.created_at.desc()))
        return [autopilot_view(session, ap, viewer_id, principals=principals) for ap in rows]

    def set_collaborator(self, session: Session, ap: tm.TeamAutopilot, user_id: str, target: str, add: bool) -> dict[str, Any]:
        if not can_manage_access(session, ap, user_id):
            raise TeamForbidden("only the autopilot's creator or a team-space owner / admin can manage access",
                                "team_autopilot_access_forbidden")
        current = list(ap.collaborator_ids_json or [])
        if add:
            self._validate_people(session, ap.space_id, [target], "user_id")
            if target not in current and target != ap.created_by:
                current.append(target)
        else:
            current = [x for x in current if x != target]
        ap.collaborator_ids_json = current
        _touch(session, ap, actor_type=ACTOR_MEMBER, actor_id=user_id)
        return autopilot_view(session, ap, user_id)

    # ------------------------------------------------------------------
    # 触发器
    # ------------------------------------------------------------------

    def _trigger(self, session: Session, ap: tm.TeamAutopilot, trigger_id: str) -> tm.TeamAutopilotTrigger:
        row = session.get(tm.TeamAutopilotTrigger, trigger_id)
        if row is None or row.autopilot_id != ap.id:
            raise TeamNotFound("trigger not found", "team_autopilot_trigger_not_found")
        return row

    @staticmethod
    def _secret_view(trigger: tm.TeamAutopilotTrigger, token: str) -> dict[str, Any]:
        return {**trigger_view(trigger), "webhook_token": token, "webhook_path": WEBHOOK_PATH + token}

    def add_trigger(self, session: Session, ap: tm.TeamAutopilot, user_id: str, body: dict[str, Any], *,
                    publish_event: bool = True) -> dict[str, Any]:
        self._writable(session, ap, user_id)
        if not isinstance(body, dict):
            raise _bad("trigger must be an object")
        kind = body.get("kind")
        now = iso()
        enabled = parse_bool(body["enabled"], "enabled") if "enabled" in body else True
        row = tm.TeamAutopilotTrigger(
            id=new_id("tapt"), autopilot_id=ap.id, kind=kind or "", enabled=enabled,
            label=check_len(str(body.get("label") or ""), "label", 128, "team_autopilot_invalid"),
            cron_expression="", timezone=DEFAULT_TZ, webhook_token_hint="",
            signing_secret="", event_filters_json=[], created_by=user_id, created_at=now, updated_at=now,
        )
        token = ""
        if kind == "schedule":
            if body.get("event_filters"):
                raise _bad("event_filters is only valid for webhook triggers")
            row.cron_expression, row.timezone = _validate_cron(body.get("cron_expression"), body.get("timezone"))
            row.next_run_at = next_run(row)
        elif kind == "webhook":
            if body.get("cron_expression"):
                raise _bad("cron_expression is only valid for schedule triggers")
            row.event_filters_json = _validate_filters(body.get("event_filters"))
            row.signing_secret = self._signing_secret(body.get("signing_secret"))
            token = new_webhook_token()
            row.webhook_token_hash, row.webhook_token_hint = sha256_hex(token), token[-4:]
        else:
            raise _bad("kind must be schedule or webhook")
        session.add(row)
        session.flush()
        if publish_event:
            _record_version(session, ap, user_id, ["triggers"])
            _touch(session, ap, actor_type=ACTOR_MEMBER, actor_id=user_id)
        return self._secret_view(row, token) if token else trigger_view(row)

    @staticmethod
    def _signing_secret(value: Any) -> str:
        secret = str(value or "")
        if secret and len(secret) < MIN_SIGNING_SECRET:
            raise _bad(f"signing_secret must be at least {MIN_SIGNING_SECRET} characters")
        return check_len(secret, "signing_secret", 256, "team_autopilot_invalid")

    def update_trigger(self, session: Session, ap: tm.TeamAutopilot, trigger_id: str, user_id: str,
                       body: dict[str, Any]) -> dict[str, Any]:
        self._writable(session, ap, user_id)
        row = self._trigger(session, ap, trigger_id)
        before = [getattr(row, k) for k in TRIGGER_VERSIONED]
        if "enabled" in body:
            row.enabled = parse_bool(body["enabled"], "enabled")
        if "label" in body:
            row.label = check_len(str(body["label"] or ""), "label", 128, "team_autopilot_invalid")
        if "cron_expression" in body or "timezone" in body:
            if row.kind != "schedule":
                raise _bad("cron_expression / timezone are only valid for schedule triggers")
            row.cron_expression, row.timezone = _validate_cron(body.get("cron_expression", row.cron_expression),
                                                               body.get("timezone", row.timezone))
        if "event_filters" in body:
            if row.kind != "webhook":
                raise _bad("event_filters is only valid for webhook triggers")
            row.event_filters_json = _validate_filters(body["event_filters"])
        row.next_run_at = next_run(row)
        row.updated_at = iso()
        if [getattr(row, k) for k in TRIGGER_VERSIONED] != before:
            _record_version(session, ap, user_id, ["triggers"])
        _touch(session, ap, actor_type=ACTOR_MEMBER, actor_id=user_id)
        return trigger_view(row)

    def delete_trigger(self, session: Session, ap: tm.TeamAutopilot, trigger_id: str, user_id: str) -> None:
        self._writable(session, ap, user_id)
        session.delete(self._trigger(session, ap, trigger_id))
        _record_version(session, ap, user_id, ["triggers"])
        _touch(session, ap, actor_type=ACTOR_MEMBER, actor_id=user_id)

    def rotate_token(self, session: Session, ap: tm.TeamAutopilot, trigger_id: str, user_id: str) -> dict[str, Any]:
        self._writable(session, ap, user_id)
        row = self._trigger(session, ap, trigger_id)
        if row.kind != "webhook":
            raise _bad("trigger is not a webhook trigger")
        token = new_webhook_token()
        row.webhook_token_hash, row.webhook_token_hint, row.updated_at = sha256_hex(token), token[-4:], iso()
        _touch(session, ap, actor_type=ACTOR_MEMBER, actor_id=user_id)
        return self._secret_view(row, token)

    def set_signing_secret(self, session: Session, ap: tm.TeamAutopilot, trigger_id: str, user_id: str,
                           secret: Any) -> dict[str, Any]:
        self._writable(session, ap, user_id)
        row = self._trigger(session, ap, trigger_id)
        if row.kind != "webhook":
            raise _bad("trigger is not a webhook trigger")
        row.signing_secret, row.updated_at = self._signing_secret(secret), iso()
        _touch(session, ap, actor_type=ACTOR_MEMBER, actor_id=user_id)
        return trigger_view(row)

    # ------------------------------------------------------------------
    # 派发（dispatchAutopilot）
    # ------------------------------------------------------------------

    @staticmethod
    def _resolve_executor(session: Session, ap: tm.TeamAutopilot) -> tuple[tm.TeamEmployee | None, str | None, str]:
        """执行的数字员工（小队取 leader）、小队 id、解析不了的原因。"""
        if ap.assignee_type == ACTOR_SQUAD:
            squad = session.get(tm.TeamSquad, ap.assignee_id)
            if squad is None:
                return None, None, "assignee squad cannot be resolved"
            if squad.archived_at:
                return None, None, "assignee squad is archived"
            emp = session.get(tm.TeamEmployee, squad.leader_id)
            if emp is None:
                return None, None, "assignee squad cannot be resolved"
            return emp, squad.id, ""
        emp = session.get(tm.TeamEmployee, ap.assignee_id)
        return (emp, None, "") if emp is not None else (None, None, "assignee employee no longer exists")

    @staticmethod
    def _admission(session: Session, ap: tm.TeamAutopilot, emp: tm.TeamEmployee, principal: str | None,
                   manual: bool, has_trigger: bool) -> str:
        """shouldSkipDispatch：执行者不可用或「准入的人」调不动它 → 跳过原因。"""
        if ap.status != "active":
            return "autopilot is not active"
        if emp.archived_at:
            return "assignee employee is archived"
        if principal and can_invoke_employee(session, emp, actor_type=ACTOR_MEMBER, actor_id=principal):
            return ""
        if manual:
            return "you are not allowed to trigger this autopilot's assignee employee"
        if not has_trigger:
            return "this dispatch resolved no authorizing human and carries no trigger to resolve one from"
        return "this trigger's owner lacks access to the assignee employee, or the trigger records no owner"

    def _node_reason(self, session: Session, emp: tm.TeamEmployee) -> str:
        """员工的执行节点离线：这次运行要它现在就跑，直接跳过，不排进离线节点的队列（BEAT-58）。
        聊天消息离线排队是设计，不走这里。"""
        runs = self.ctx.services.get("runs")
        assignment = session.get(cm.UserNodeAssignment, emp.user_id)
        if runs is None or assignment is None or not runs.node_offline(assignment.node_id):
            return ""
        return "assignee node is offline"

    def pause_for_archived_project(self, session: Session, ap: tm.TeamAutopilot) -> None:
        ap.status = "paused"
        ap.pause_reason = "project_archived"
        ap.updated_at = iso()
        _touch(session, ap)

    def dispatch(
        self, session: Session, ap: tm.TeamAutopilot, *, source: str, trigger: tm.TeamAutopilotTrigger | None = None,
        payload: Any = None, planned_at: str | None = None, dedupe_key: str | None = None, event: str = "",
        actor_user_id: str | None = None, replayed_from_id: str | None = None,
    ) -> tm.TeamAutopilotRun:
        now = iso()
        row = tm.TeamAutopilotRun(
            id=new_id("tapr"), autopilot_id=ap.id, trigger_id=trigger.id if trigger else None, source=source,
            status="issue_created" if ap.execution_mode == "create_issue" else "running", planned_at=planned_at,
            dedupe_key=dedupe_key, event=event[:256], trigger_payload_json=payload, replayed_from_id=replayed_from_id,
            triggered_at=now, created_at=now, project_scope_json=[ap.project_id] if ap.project_id else [],
        )
        session.add(row)
        session.flush()
        if ap.project_id and ap.execution_mode == "create_issue":
            project = session.get(tm.TeamProject, ap.project_id, with_for_update=True, populate_existing=True)
            if project is not None and project.archived_at:
                row.status, row.failure_reason, row.completed_at = "skipped", "this project is archived", now
                _publish_run(session, ap, row)
                return row
        principal = actor_user_id or (trigger.created_by if trigger else None)
        emp, squad_id, reason = self._resolve_executor(session, ap)
        if emp is not None:
            reason = self._admission(session, ap, emp, principal, bool(actor_user_id), trigger is not None)
            if not reason and not access.allows(session, ap.space_id, ap.project_id, access.employee_principals(emp, principal)):
                reason = "project_access_blocked"
        if not reason and emp is not None:
            reason = self._node_reason(session, emp)
        if not reason:
            tz = trigger.timezone if trigger is not None and trigger.kind == "schedule" else DEFAULT_TZ
            try:
                with session.begin_nested():  # 下游出错只回滚建任务 / 入队，这条运行记成失败
                    if ap.execution_mode == "create_issue":
                        reason = self._create_issue(session, ap, row, emp, squad_id, principal, tz)
                    else:
                        reason = self._run_only(session, ap, row, emp, squad_id, principal, tz)
            except Exception as error:  # noqa: BLE001
                log.warning("autopilot %s dispatch failed: %s", ap.id, error)
                row.status, row.failure_reason, row.completed_at = "failed", str(error)[:256] or "dispatch failed", now
                row.issue_id = row.run_id = None
        if reason:
            row.status, row.failure_reason, row.completed_at = "skipped", reason[:256], now
        ap.last_run_at = now
        _publish_run(session, ap, row)
        _touch(session, ap)
        return row

    def _create_issue(self, session: Session, ap: tm.TeamAutopilot, row: tm.TeamAutopilotRun, emp: tm.TeamEmployee,
                      squad_id: str | None, principal: str | None, tz: str) -> str:
        runs, issues = self.ctx.services.get("runs"), self.ctx.services.get("issues")
        if runs is None or issues is None:
            return "issue service unavailable"
        title = render_title(ap, row.triggered_at, tz)
        since = iso(now_dt() - DUPLICATE_WINDOW)
        project_cond = (tm.TeamIssue.project_id == ap.project_id) if ap.project_id else tm.TeamIssue.project_id.is_(None)
        dup = session.scalar(select(tm.TeamIssue.id).where(
            tm.TeamIssue.space_id == ap.space_id, tm.TeamIssue.origin_type == "autopilot",
            tm.TeamIssue.origin_id == ap.id, project_cond, tm.TeamIssue.title == title,
            tm.TeamIssue.status.notin_(("done", "cancelled")), tm.TeamIssue.created_at >= since).limit(1))
        if dup:
            return f"recent duplicate autopilot issue: {dup}"
        # 先排好运行，再以它的名义建任务：建任务时的 Access 与触发都按「准入的人」（运行的 originator）判，
        # 私有数字员工也能接自动化的活；任务本身的触发照常（suppress_run，入队已在这里做了）
        queued = runs.enqueue(session, employee_id=emp.user_id, kind="issue", trigger_source="autopilot",
                              is_leader=squad_id is not None, squad_id=squad_id, originator_user_id=principal,
                              priority=0, context={"trigger_summary": title})
        if not queued.get("run_id"):
            return f"assignee unavailable: {queued.get('reason') or 'blocked'}"
        issue = issues.create_issue(
            session, self.ctx, space_id=ap.space_id, actor_type=ACTOR_EMPLOYEE, actor_id=emp.user_id,
            # Webhook 载荷最大 256 KB 会拼进描述，超出任务描述上限的部分截掉，不让这次运行失败
            fields={"title": title, "description": build_issue_description(ap, row, tz)[:LONG_TEXT_MAX],
                    "status": "todo",
                    "priority": "none", "assignee_type": ap.assignee_type, "assignee_id": ap.assignee_id,
                    "project_id": ap.project_id, "origin_type": "autopilot", "origin_id": ap.id},
            run_id=queued["run_id"], suppress_run=True,
            allow_duplicate=True,  # 照 Multica：自动化建的任务不走同名检查
        )
        task = session.get(tm.TeamRun, queued["run_id"])
        task.issue_id = issue.id
        publish(session, "run:queued", task_view(session, task), space_id=task.space_id)
        row.issue_id, row.run_id = issue.id, task.id
        inbox = self.ctx.services.get("inbox")
        for uid in ap.subscriber_ids_json or []:
            if inbox is None:
                break
            inbox.subscribe(session, issue.id, uid, "autopilot")
            inbox.notify(session, space_id=ap.space_id, recipient_id=uid, type="issue_subscribed", issue_id=issue.id,
                         title=issue.title, actor_type=ACTOR_EMPLOYEE, actor_id=emp.user_id,
                         details={"autopilot_id": ap.id, "reason": "autopilot"})
        return ""

    def _run_only(self, session: Session, ap: tm.TeamAutopilot, row: tm.TeamAutopilotRun, emp: tm.TeamEmployee,
                  squad_id: str | None, principal: str | None, tz: str) -> str:
        runs = self.ctx.services.get("runs")
        if runs is None:
            return "run service unavailable"
        result = runs.enqueue(session, employee_id=emp.user_id, kind="autopilot", trigger_source="autopilot",
                              autopilot_run_id=row.id, is_leader=squad_id is not None, squad_id=squad_id,
                              originator_user_id=principal, priority=0,
                              context={"trigger_summary": render_title(ap, row.triggered_at, tz)})
        if not result.get("run_id"):
            return f"assignee unavailable: {result.get('reason') or 'blocked'}"
        row.run_id = result["run_id"]
        return ""

    def run_now(self, session: Session, ap: tm.TeamAutopilot, user_id: str) -> dict[str, Any]:
        self.require_write(session, ap, user_id)
        if ap.status != "active":
            raise _bad("autopilot is not active", "team_autopilot_not_active")
        return run_view(session, self.ctx, self.dispatch(session, ap, source="manual", actor_user_id=user_id))

    # ------------------------------------------------------------------
    # 运行状态同步
    # ------------------------------------------------------------------

    def _finish(self, session: Session, row: tm.TeamAutopilotRun, status: str, reason: str | None = None) -> None:
        if row.status not in OPEN_RUN:
            return
        row.status, row.completed_at = status, iso()
        if reason:
            row.failure_reason = reason[:256]
        ap = session.get(tm.TeamAutopilot, row.autopilot_id)
        if ap is not None:
            _publish_run(session, ap, row)
            _touch(session, ap)

    def _open_run_for_issue(self, session: Session, issue_id: str) -> tm.TeamAutopilotRun | None:
        return session.scalars(select(tm.TeamAutopilotRun).where(
            tm.TeamAutopilotRun.issue_id == issue_id, tm.TeamAutopilotRun.status.in_(OPEN_RUN)).limit(1)).first()

    def on_run_status_changed(self, session: Session, run: tm.TeamRun, prev_status: str | None = None, **_: Any) -> None:
        """SyncRunFromTask（仅运行）/ SyncRunFromLinkedIssueTask（创建任务）。"""
        if prev_status is None and run.rerun_of_run_id and run.issue_id:
            self._reopen_for_rerun(session, run.issue_id)
            return
        if run.status not in ("completed", "failed", "cancelled"):
            return
        reason = (run.error or "").strip() or (run.failure_reason or "").strip() or "task failed"
        if run.autopilot_run_id:  # SyncRunFromTask（仅运行）
            row = session.get(tm.TeamAutopilotRun, run.autopilot_run_id)
            if row is not None:
                self._finish(session, row, "completed" if run.status == "completed" else "failed",
                             None if run.status == "completed" else reason)
            return
        if not run.issue_id:  # SyncRunFromLinkedIssueTask（创建任务）
            return
        row = self._open_run_for_issue(session, run.issue_id)
        if row is None:
            return
        # 只认这次自动化自己的派发链（含自动重试）：同一任务上的 @mention、评论回复不说明自动化跑得怎么样
        chain = self._dispatch_chain(session, row)
        if not any(t.id == run.id for t in chain):
            return
        if run.status == "failed":
            # 这条运行会自己重试（重试刚入队、或还在延迟里），或链上还有别的尝试在跑：等最后一次
            retrying = (run.failure_reason in RETRYABLE and run.kind != "autopilot"
                        and run.attempt < retry_ceiling(run.failure_reason, run.max_attempts))
            if retrying or any(t.id != run.id and t.status in PENDING + ACTIVE for t in chain):
                return
            self._finish(session, row, "failed", reason)
            return
        if run.status == "completed":
            # 派发任务跑完了：这就是运行成功。之后的 blocked / cancelled 不再动它。
            self._finish(session, row, "completed")

    def _dispatch_chain(self, session: Session, row: tm.TeamAutopilotRun) -> list[tm.TeamRun]:
        """这次运行自己的派发链：建任务时记下的那次运行，加上它的自动重试后代（按时间从旧到新）。

        Multica loadDispatchChain。根缺失时（旧数据，或补派发发生在记录之前）退回到「执行者在这个任务上最早的那次
        非重试运行」——执行者就是建任务时的数字员工 / 小队 leader，其他人被 @ 进来的运行永远不是根。
        """
        if not row.issue_id:
            return []
        tasks = list(session.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == row.issue_id)
                                     .order_by(tm.TeamRun.created_at, tm.TeamRun.id)))
        root_id = row.run_id
        if not root_id:
            issue = session.get(tm.TeamIssue, row.issue_id)
            emp_id = issue.assignee_id if issue is not None else None
            if not emp_id:
                return []
            root = next((t for t in tasks if t.retry_of_run_id is None and t.employee_id == emp_id), None)
            if root is None:
                return []
            root_id = root.id
            row.run_id = root_id  # 记回去，后面的查询就稳定了
        chain, seen = [], set()
        for t in tasks:
            if t.id == root_id or (t.retry_of_run_id and t.retry_of_run_id in seen) or (t.rerun_of_run_id and t.rerun_of_run_id in seen):
                seen.add(t.id)
                chain.append(t)
        return chain

    def _reopen_for_rerun(self, session: Session, issue_id: str) -> None:
        """有人在任务页或运行历史里点「重试」：这次失败的运行回到「已创建任务」，成败照重试的结果再算，
        列表和详情不再挂着「失败」。"""
        row = session.scalars(select(tm.TeamAutopilotRun).where(tm.TeamAutopilotRun.issue_id == issue_id)
                              .order_by(tm.TeamAutopilotRun.created_at.desc()).limit(1)).first()
        if row is None or row.status != "failed":
            return
        row.status, row.completed_at, row.failure_reason = "issue_created", None, None
        ap = session.get(tm.TeamAutopilot, row.autopilot_id)
        if ap is not None:
            _publish_run(session, ap, row)
            _touch(session, ap)

    def on_issue_updated(self, session: Session, issue: tm.TeamIssue, changes: set[str] | None = None, **_: Any) -> None:
        """SyncRunFromIssue：只有「没人会再被派发」时才按任务状态结算（MUL-8200）。

        create_issue 运行跟的是自动化自己的执行，不是任务的业务结论：派发任务顺利跑完，这次运行就算完成。所以
        ``blocked`` 不再是失败 —— 评审把任务标成受阻是正常结果，不是自动化出错，算成失败还会推高失败率触发自动
        暂停。这里只剩两种任务状态会结算还在跑的运行：

        - ``done`` / ``in_review``：东西交付了。派发任务还在飞（或还没入队）时等着，由任务结果决定；任务已终态就
          用它的成败。只有不会再有派发的任务（改派给人、或派发被取消）才直接用任务状态完成。
        - ``cancelled``：任务在任何任务跑完前就被取消了，运行跟着失败，免得一直挂着。
        """
        if issue.origin_type != "autopilot" or "status" not in (changes or set()):
            return
        row = self._open_run_for_issue(session, issue.id)
        if row is None:
            return
        status = effective_status(session, issue.space_id, issue.status)
        if status in ("done", "in_review"):
            chain = self._dispatch_chain(session, row)
            if any(t.status in PENDING + ACTIVE for t in chain):
                return  # 派发还在飞（多半是数字员工自己中途标的），等任务结果
            if chain:
                last = chain[-1]
                if last.status == "completed":
                    self._finish(session, row, "completed")
                elif last.status == "failed":
                    self._finish(session, row, "failed", _task_failure_reason(last))
                else:
                    # 派发被取消了：不会再有任务结果，按任务状态完成
                    self._finish(session, row, "completed")
                return
            if issue.assignee_type in (ACTOR_EMPLOYEE, ACTOR_SQUAD):
                return  # 还没派发出来（建任务早于入队）或正在补派发，等它的结果
            self._finish(session, row, "completed")
        elif status == "cancelled":
            self._finish(session, row, "failed", f"issue {issue.status}")

    # ------------------------------------------------------------------
    # 后台：时间表、失败自动暂停
    # ------------------------------------------------------------------

    @staticmethod
    def due_plan(trigger: tm.TeamAutopilotTrigger, now: datetime) -> datetime | None:
        """(上次计划, now] 里仍在迟到窗口内的最近一次；错过的多次只补这一次。"""
        anchor = parse_iso(trigger.last_planned_at) or parse_iso(trigger.last_fired_at) or parse_iso(trigger.created_at)
        floor = now - SCHEDULE_LATENESS - timedelta(microseconds=1)
        after = max(anchor, floor) if anchor else floor
        try:
            hits = parse_cron(trigger.cron_expression).between(trigger.timezone, after, now)
        except CronError:
            return None
        if not hits or now - hits[-1] > SCHEDULE_LATENESS:
            return None
        return hits[-1]

    def schedule_tick(self, now: datetime | None = None) -> int:
        now = now or now_dt()
        with self.ctx.session() as session:
            ids = list(session.scalars(select(tm.TeamAutopilotTrigger.id).join(
                tm.TeamAutopilot, tm.TeamAutopilot.id == tm.TeamAutopilotTrigger.autopilot_id).where(
                tm.TeamAutopilotTrigger.kind == "schedule", tm.TeamAutopilotTrigger.enabled.is_(True),
                tm.TeamAutopilot.status == "active")))
        fired = 0
        for trigger_id in ids:
            try:
                with self.lock, self.ctx.session() as session:
                    trigger = session.get(tm.TeamAutopilotTrigger, trigger_id)
                    ap = session.get(tm.TeamAutopilot, trigger.autopilot_id) if trigger else None
                    if trigger is None or ap is None or not trigger.enabled or ap.status != "active":
                        continue
                    plan = self.due_plan(trigger, now)
                    if plan is None:
                        due = parse_iso(trigger.next_run_at)
                        if due is None or due <= now:
                            trigger.next_run_at = next_run(trigger, now)
                        continue
                    planned = iso(plan)
                    trigger.last_planned_at = planned
                    trigger.next_run_at = next_run(trigger, max(now, plan))
                    done = session.scalar(select(tm.TeamAutopilotRun.id).where(
                        tm.TeamAutopilotRun.trigger_id == trigger.id, tm.TeamAutopilotRun.planned_at == planned).limit(1))
                    if done:
                        continue
                    self.dispatch(session, ap, source="schedule", trigger=trigger, planned_at=planned)
                    trigger.last_fired_at = iso(now)
                    fired += 1
            except Exception:  # noqa: BLE001 - 一条坏了不能挡住别的
                log.exception("autopilot schedule dispatch failed for trigger %s", trigger_id)
        return fired

    def run_schedule(self) -> float | None:
        self.schedule_tick()
        with self.ctx.session() as session:
            T, A = tm.TeamAutopilotTrigger, tm.TeamAutopilot
            due = session.scalar(select(func.min(T.next_run_at)).join(A, A.id == T.autopilot_id).where(
                T.kind == "schedule", T.enabled.is_(True), A.status == "active"))
        delay = deadline_delay(due)
        return max(1.0, delay) if delay is not None else None

    def failure_monitor(self, now: datetime | None = None) -> list[str]:
        since = iso((now or now_dt()) - FAIL_LOOKBACK)
        paused: list[str] = []
        with self.ctx.session() as session:
            rows = session.execute(select(
                tm.TeamAutopilotRun.autopilot_id, func.count(),
                func.sum(case((tm.TeamAutopilotRun.status == "failed", 1), else_=0)),
            ).where(tm.TeamAutopilotRun.status.in_(("completed", "failed")), tm.TeamAutopilotRun.triggered_at >= since)
                .group_by(tm.TeamAutopilotRun.autopilot_id)).all()
            for ap_id, total, failed in rows:
                total, failed = int(total or 0), int(failed or 0)
                if total < FAIL_MIN_RUNS or failed / total < FAIL_RATIO:
                    continue
                ap = session.get(tm.TeamAutopilot, ap_id)
                if ap is None or ap.status != "active":
                    continue
                ap.status, ap.pause_reason = "paused", "auto_paused_high_failure_rate"
                _record_version(session, ap, None, ["status"])
                _touch(session, ap, reason="auto_paused_high_failure_rate")
                pct = round(failed / total * 1000) / 10
                inbox = self.ctx.services.get("inbox")
                if inbox is not None:
                    inbox.notify(
                        session, space_id=ap.space_id, recipient_id=ap.created_by, type="autopilot_paused",
                        title=f"Autopilot paused: {ap.title}",
                        body=(f"Auto-paused after {failed} of {total} runs failed ({pct:.1f}%) in the last 7 days. "
                              "Investigate the failures, fix the root cause, then re-enable from the autopilot page."),
                        severity="attention", actor_type=ACTOR_SYSTEM,
                        details={"autopilot_id": ap.id, "autopilot_title": ap.title, "failed_runs": failed,
                                 "total_runs": total, "fail_pct": pct, "reason": "auto_paused_high_failure_rate"},
                    )
                paused.append(ap.id)
        return paused

    # ------------------------------------------------------------------
    # Webhook 入口
    # ------------------------------------------------------------------

    def find_webhook(self, token: str) -> str | None:
        digest = sha256_hex(token or "")
        with self.ctx.session() as session:
            row = session.scalars(select(tm.TeamAutopilotTrigger).where(
                tm.TeamAutopilotTrigger.webhook_token_hash == digest, tm.TeamAutopilotTrigger.kind == "webhook")).first()
            # 库里按哈希定位；再用常量时间比一遍，token 比对不出时序侧信道（ADR-0009）
            if row is None or not hmac.compare_digest(row.webhook_token_hash or "", digest):
                return None
            ap = session.get(tm.TeamAutopilot, row.autopilot_id)
            return row.id if ap is not None else None

    def handle_webhook(self, trigger_id: str, raw: bytes, headers: Any) -> tuple[int, dict[str, Any]]:
        body = raw[3:] if raw.startswith(b"\xef\xbb\xbf") else raw
        if not body.strip():
            return 400, {"error": "empty body"}
        try:
            parsed = json_codec.loads(body)
        except ValueError as error:
            return 400, {"error": f"invalid json: {error}"}
        if not isinstance(parsed, (dict, list)):
            return 400, {"error": "body must be a JSON object or array"}
        envelope = normalize_payload(parsed, headers)
        event = str(envelope["event"])
        dedupe_key = ((headers.get("idempotency-key") or "").strip()
                      or (headers.get("x-github-delivery") or "").strip())[:256] or None
        sig_header = headers.get("x-hub-signature-256")
        with self.lock, self.ctx.session() as session:
            trigger = session.get(tm.TeamAutopilotTrigger, trigger_id)
            ap = session.get(tm.TeamAutopilot, trigger.autopilot_id) if trigger else None
            if trigger is None or ap is None or trigger.kind != "webhook":
                return 404, {"error": "webhook not found"}
            if dedupe_key:
                dup = session.scalars(select(tm.TeamAutopilotRun).where(
                    tm.TeamAutopilotRun.trigger_id == trigger.id, tm.TeamAutopilotRun.dedupe_key == dedupe_key,
                    tm.TeamAutopilotRun.status != "rejected").order_by(tm.TeamAutopilotRun.created_at).limit(1)).first()
                if dup is not None:
                    # Multica：重复投递只给原投递记一次「又收到了」，响应照旧是原投递的
                    dup.attempt_count, dup.last_received_at = (dup.attempt_count or 1) + 1, iso()
                    _publish_run(session, ap, dup)
                    resp: dict[str, Any] = {"status": "duplicate", "delivery_id": dup.id}
                    if dup.status not in DELIVERY_ONLY:
                        resp["run_id"] = dup.id
                    return 200, resp
            sig = verify_signature(trigger.signing_secret, sig_header, body)

            def answer(row: tm.TeamAutopilotRun, status: int, resp: dict[str, Any]) -> tuple[int, dict[str, Any]]:
                """投递详情：签名结果、挑出来的请求头、原始请求体，以及回给发送方的响应。"""
                row.signature_status, row.selected_headers_json = sig, selected_headers(headers)
                row.raw_body = body.decode("utf-8", "replace")
                row.response_status, row.response_body = status, json_codec.dump_text(resp)
                row.attempt_count, row.last_received_at = 1, row.triggered_at
                return status, resp

            def record(status: str, reason: str, failure: dict[str, Any] | None = None) -> tm.TeamAutopilotRun:
                now = iso()
                row = tm.TeamAutopilotRun(
                    id=new_id("tapr"), autopilot_id=ap.id, trigger_id=trigger.id, source="webhook", status=status,
                    dedupe_key=dedupe_key, event=event[:256], trigger_payload_json={**envelope, "payload_condition_failure": failure} if failure else envelope,
                    failure_reason=reason, project_scope_json=[ap.project_id] if ap.project_id else [],
                    triggered_at=now, completed_at=now, created_at=now)
                session.add(row)
                session.flush()
                _publish_run(session, ap, row)
                return row

            if sig in ("missing", "invalid"):
                reason = f"{sig}_signature"
                row = record("rejected", reason)
                return answer(row, 401, {"status": "rejected", "delivery_id": row.id, "reason": reason})
            ignored = ("trigger_disabled" if not trigger.enabled else "autopilot_archived" if ap.status == "archived"
                       else "autopilot_paused" if ap.status != "active" else None)
            failure = None
            if ignored is None:
                ignored, failure = _event_decision(trigger.event_filters_json, envelope)
            if ignored:
                row = record("ignored", ignored, failure)
                resp = {"status": "ignored", "delivery_id": row.id, "reason": ignored}
                if ignored in ("event_filtered", "payload_filtered"):
                    resp["event"] = event
                return answer(row, 200, resp)
            # 每触发器的额度只算真要派发的投递（Multica 在派发 worker 里扣，被忽略 / 拒收 / 重复的不算）
            retry = self.rate_limited(f"trigger:{trigger.id}")
            if retry:
                return 429, {"error": "rate limit exceeded", "retry_after": retry}
            row = self.dispatch(session, ap, source="webhook", trigger=trigger, payload=envelope,
                                dedupe_key=dedupe_key, event=event)
            trigger.last_fired_at = iso()
            if row.status == "skipped":
                return answer(row, 200, {"status": "skipped", "delivery_id": row.id, "run_id": row.id,
                                         "reason": row.failure_reason, "reason_code": skip_code(row.failure_reason)})
            # 派发时下游出错的投递记成 failed，回给发送方的状态也要是 failed（HTTP 仍 200，不让对方无限重投）
            return answer(row, 200, {"status": "failed" if row.status == "failed" else "accepted",
                                     "delivery_id": row.id, "run_id": row.id,
                                     "autopilot_id": ap.id, "trigger_id": trigger.id})

    def rate_limited(self, key: str, limit: int = WEBHOOK_RATE_LIMIT, *, consume: bool = True,
                     now: float | None = None) -> int:
        """滑动窗口：超限返回该等的秒数（Retry-After），没超返回 0；``consume`` 为真时记一次。"""
        now = time.monotonic() if now is None else now
        with self._rate_lock:
            hits = self._hits.setdefault(key, deque())
            while hits and hits[0] <= now - WEBHOOK_RATE_WINDOW:
                hits.popleft()
            if len(hits) >= limit:
                return max(1, math.ceil(hits[0] + WEBHOOK_RATE_WINDOW - now))
            if consume:
                hits.append(now)
            if len(self._hits) > 10000:
                for k in [k for k, v in self._hits.items() if not v or v[-1] <= now - WEBHOOK_RATE_WINDOW]:
                    del self._hits[k]
            return 0

    def replay(self, session: Session, ap: tm.TeamAutopilot, delivery_id: str, user_id: str) -> dict[str, Any]:
        """照 Multica ReplayAutopilotDelivery：同一份 payload 重新派发一次，不带去重键（绕过去重）。"""
        self.require_write(session, ap, user_id)
        row = session.get(tm.TeamAutopilotRun, delivery_id)
        if (row is None or row.autopilot_id != ap.id or row.source != "webhook"
                or not history_visible(session, ap, row, access.member(user_id))):
            raise TeamNotFound("delivery not found", "team_autopilot_delivery_not_found")
        if row.project_scope_json != ([ap.project_id] if ap.project_id else []):
            raise TeamForbidden("the delivery belongs to a different project", "team_autopilot_replay_scope")
        if row.status == "rejected":
            raise _bad("cannot replay a delivery that failed signature verification", "team_autopilot_replay_rejected")
        task = session.get(tm.TeamRun, row.run_id) if row.run_id else None
        if task is not None and task.status in PENDING:
            raise _bad("this delivery's run is still queued", "team_autopilot_replay_queued")
        if ap.status != "active":
            raise _bad("autopilot is not active", "team_autopilot_not_active")
        trigger = session.get(tm.TeamAutopilotTrigger, row.trigger_id) if row.trigger_id else None
        if trigger is None:
            raise TeamNotFound("trigger not found", "team_autopilot_trigger_not_found")
        if not trigger.enabled:
            raise _bad("trigger is disabled", "team_autopilot_trigger_disabled")
        payload = row.trigger_payload_json
        if isinstance(payload, dict):
            payload = {key: value for key, value in payload.items() if key != "payload_condition_failure"}
        new = self.dispatch(session, ap, source="webhook", trigger=trigger, payload=payload,
                            event=row.event, replayed_from_id=row.id)
        # 照 Multica：重放沿用原投递的请求头和请求体，不再验签（not_required），没有回给谁的响应
        new.signature_status, new.selected_headers_json, new.raw_body = "not_required", row.selected_headers_json, row.raw_body
        new.attempt_count, new.last_received_at = 1, new.triggered_at
        trigger.last_fired_at = iso()
        return run_view(session, self.ctx, new)

    def delivery(self, session: Session, ap: tm.TeamAutopilot, delivery_id: str,
                 principals: access.Principals) -> dict[str, Any]:
        row = session.get(tm.TeamAutopilotRun, delivery_id)
        if row is None or row.autopilot_id != ap.id or not history_visible(session, ap, row, principals):
            raise TeamNotFound("run not found", "team_autopilot_run_not_found")
        return delivery_view(session, self.ctx, row)

    def stop_run(self, session: Session, ap: tm.TeamAutopilot, run_id: str, user_id: str,
                 *, actor_type: str = ACTOR_MEMBER, actor_id: str | None = None,
                 principals: access.Principals = None) -> dict[str, Any]:
        self.require_write(session, ap, user_id)
        row = session.get(tm.TeamAutopilotRun, run_id)
        principals = access.member(user_id) if principals is None else principals
        if (row is None or row.autopilot_id != ap.id or row.issue_id or not row.run_id
                or not history_visible(session, ap, row, principals)):
            raise TeamNotFound("standalone autopilot run not found", "team_autopilot_run_not_found")
        runs = self.ctx.services["runs"]
        runs.cancel(session, row.run_id, actor_type=actor_type, actor_id=actor_id or user_id)
        return run_view(session, self.ctx, row)

    # ------------------------------------------------------------------
    # 运行历史
    # ------------------------------------------------------------------

    def runs(self, session: Session, ap: tm.TeamAutopilot, principals: access.Principals, *,
             limit: int = 50, offset: int = 0,
             source: str | None = None) -> list[dict[str, Any]]:
        from itertools import islice

        query = _history_query(ap.id)
        if source:
            query = query.where(tm.TeamAutopilotRun.source == source)
        rows = session.scalars(query)
        visible = (row for row in rows if history_visible(session, ap, row, principals))
        start = max(0, offset)
        return [run_view(session, self.ctx, row) for row in islice(visible, start, start + max(1, min(limit, 200)))]


# ---------------------------------------------------------------------------
# 数字员工工具（multica autopilot …）
# ---------------------------------------------------------------------------


def _owner(session: Session, ident: RunIdentity) -> str:
    from awb_cp.team.tools import _owner_role

    user_id, role = _owner_role(session, ident)
    if not user_id or role is None:
        raise TeamForbidden("the acting person is no longer a member", "team_forbidden")
    return user_id


def _assignee_ref(session: Session, ident: RunIdentity, args: dict[str, Any]) -> tuple[str, str] | None:
    from awb_cp.team.squads import _employee_ref, _squad_ref

    if args.get("squad"):
        return ACTOR_SQUAD, _squad_ref(session, ident, args["squad"]).id
    if args.get("employee"):
        return ACTOR_EMPLOYEE, _employee_ref(session, ident, args["employee"])
    return None


def _member_ref(session: Session, space_id: str, ref: str) -> str:
    ref = str(ref or "").strip()
    if member_role(session, space_id, ref) is not None:
        return ref
    hits = [uid for uid in session.scalars(select(tm.TeamMember.user_id).where(tm.TeamMember.space_id == space_id))
            if (u := session.get(cm.User, uid)) is not None and ref.lower() in (u.username.lower(),
                                                                                 (u.display_name or "").lower())]
    if len(hits) == 1:
        return hits[0]
    raise TeamNotFound(f"member not found: {ref}", "team_member_not_found")


def _task_failure_reason(run: tm.TeamRun) -> str:
    """任务运行上的失败原因（Multica taskFailureReasonForAutopilotRun）。"""
    return ((run.error or "").strip() or (run.failure_reason or "").strip() or "task failed")[:256]


def register_tools(ctx: TeamContext, svc: AutopilotService) -> None:
    from awb_cp.team.tools import _checked, _p, _viewer

    ap_ref = _p("string", "Autopilot id")
    common = {
        "title": _p("string", "Autopilot title"),
        "description": _p("string", "Runbook: what the executor reads on every run"),
        "employee": _p("string", "Executor digital employee (id or exact name)"),
        "squad": _p("string", "Executor squad (id or exact name); work goes to its leader"),
        "mode": _p("string", "Output mode", enum=list(MODES)),
        "project": _p("string", "Project id for created issues"),
        "issue_title_template": _p("string", "Issue title template (create_issue mode); only {{date}} is supported"),
        "subscriber": _p("array", "Members notified about created issues (user id, username or name)",
                         items={"type": "string"}),
    }

    def tool(name: str, description: str, props: dict[str, Any], required: tuple[str, ...] = ()) -> Any:
        schema: dict[str, Any] = {"type": "object", "properties": props, "additionalProperties": False}
        if required:
            schema["required"] = list(required)

        def deco(fn: Any) -> Any:
            ctx.tools.register(name, category="autopilot", description=description, input_schema=schema)(
                _checked(schema, fn))
            return fn

        return deco

    scalar = {"type": ["string", "number", "boolean"]}
    payload_condition = {
        "type": "object", "additionalProperties": False, "required": ["path", "op"],
        "properties": {
            "path": _p("string", "Dot-separated payload path, e.g. object_attributes.target_branch. Use a numeric index or * for arrays.", maxLength=256),
            "op": _p("string", "Condition operator", enum=["equals", "not_equals", "contains", "in", "exists"]),
            "value": scalar,
            "values": {"type": "array", "maxItems": 100, "items": scalar},
            "ignore_case": {"type": "boolean"},
        },
    }
    event_filters_prop = _p("array", "Webhook only: any event row may match; every payload condition in that row must hold.",
                            items={"type": "object", "additionalProperties": False, "required": ["event"],
                                   "properties": {"event": {"type": "string"},
                                                  "actions": {"type": "array", "items": {"type": "string"}},
                                                  "conditions": {"type": "array", "maxItems": 20, "items": payload_condition}}})
    trigger_schema = {
        "type": "object", "additionalProperties": False, "required": ["kind"],
        "properties": {
            "kind": _p("string", "schedule (runs on a cron) or webhook (runs when an external system POSTs to its URL)",
                       enum=["schedule", "webhook"]),
            "cron": _p("string", "Schedule only: standard 5-field cron in the trigger's timezone, e.g. '0 9 1 1 *' "
                                 "for every Jan 1 at 09:00, '0 9 * * 1-5' for weekdays at 09:00"),
            "timezone": _p("string", f"Schedule only: IANA timezone, default {DEFAULT_TZ}"),
            "label": _p("string", "Optional label"),
            "event_filters": event_filters_prop,
        },
    }

    def trigger_body(t: dict[str, Any]) -> dict[str, Any]:
        if t["kind"] == "schedule" and not t.get("cron"):
            raise TeamError("triggers[].cron is required for a schedule trigger", "INVALID_ARGS")
        if t["kind"] == "webhook" and (t.get("cron") or t.get("timezone")):
            raise TeamError("triggers[].cron / timezone are only valid for a schedule trigger", "INVALID_ARGS")
        body = {"kind": t["kind"], "label": t.get("label", "")}
        if "event_filters" in t:
            if t["kind"] != "webhook":
                raise TeamError("event_filters is only valid for webhook triggers", "INVALID_ARGS")
            body["event_filters"] = t["event_filters"]
        return {**body, "cron_expression": t["cron"], "timezone": t.get("timezone") or DEFAULT_TZ} \
            if t["kind"] == "schedule" else body

    def webhook_url(path: str) -> str:
        base = str(getattr(ctx.settings, "public_base_url", "") or "").rstrip("/")
        return base + path

    def for_reply(view: dict[str, Any]) -> dict[str, Any]:
        """员工写回复用的人话：名称链接、执行者、模式、时间表与首次运行、Webhook 地址。"""
        schedules = [{"schedule": describe_schedule(t["cron_expression"], t["timezone"]),
                      "first_run": format_local(t["next_run_at"], t["timezone"]) if view["status"] == "active" else None}
                     for t in view["triggers"] if t["kind"] == "schedule"]
        return {
            "link": f"[{view['title'].replace('[', '').replace(']', '')}](mention://autopilot/{view['id']})",
            "executor": view["assignee_name"] + ("（小队）" if view["assignee_type"] == ACTOR_SQUAD else ""),
            "mode": {"create_issue": "创建任务", "run_only": "仅运行"}[view["execution_mode"]],
            "status": {"active": "启用", "paused": "已暂停", "archived": "已删除"}[view["status"]],
            "schedules": schedules,
            "webhook_urls": [webhook_url(t["webhook_path"]) for t in view["triggers"] if t.get("webhook_path")],
            "has_trigger": bool(view["triggers"]),
        }

    reply_rule = (
        " After it succeeds, answer the user with ONE short paragraph in their language, built only from `for_reply`, "
        "e.g. 已创建自动化 <for_reply.link>：执行者 X，创建任务模式，每年 1 月 1 日 09:00（上海）运行，首次 2027 年 1 月 1 日 09:00。"
        " Paste for_reply.link as-is (it renders as the autopilot's clickable name). If for_reply.webhook_urls is "
        "non-empty, give each URL once and say it is shown only now. Never mention tool names, field names, ids, "
        "cron expressions or internal status words.")

    def body_from(session: Session, ident: RunIdentity, args: dict[str, Any]) -> dict[str, Any]:
        body: dict[str, Any] = {k: args[k] for k in ("title", "description", "issue_title_template") if k in args}
        if "mode" in args:
            body["execution_mode"] = args["mode"]
        if "project" in args:
            body["project_id"] = args["project"] or None
        assignee = _assignee_ref(session, ident, args)
        if assignee:
            body["assignee_type"], body["assignee_id"] = assignee
        if "subscriber" in args:
            body["subscriber_ids"] = [_member_ref(session, ident.space_id, s) for s in args["subscriber"]]
        return body

    @tool("autopilot_list", "Autopilots of this team space (multica autopilot list).",
          {"status": _p("string", "Filter by status", enum=["active", "paused"])})
    def autopilot_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return {"autopilots": svc.list(session, ident.space_id, _viewer(ident), args.get("status"), access.for_identity(session, ident))}

    @tool("autopilot_get", "One autopilot with its triggers (multica autopilot get). Webhook URLs are never returned; "
          "triggers carry has_webhook_token / webhook_token_hint instead.", {"autopilot_id": ap_ref}, ("autopilot_id",))
    def autopilot_get(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        principals = access.for_identity(session, ident)
        return autopilot_view(session, svc.get(session, args["autopilot_id"], ident.space_id, principals),
                              _viewer(ident), principals=principals)

    @tool("autopilot_create", "Create an autopilot together with its triggers in ONE call (multica autopilot create + "
          "trigger-add). An executor is required: provide either employee or squad. Use it whenever the user asks for an automation or scheduled / recurring work (自动化、定时、"
          "每天、每周、每月、每年, every day …) and names no existing issue — not `issue_create` + `issue_wakeup_create`; "
          "wakeups are only for reminders on an existing issue. Uses your acting user and run project permissions. An autopilot "
          "without a trigger never runs by itself: when "
          "the user gives a time or a recurrence, pass it as a schedule trigger here (cron + timezone, default "
          f"{DEFAULT_TZ}); pass a webhook trigger when they want an external system to start it." + reply_rule,
          {**common, "triggers": _p("array", "Triggers to create with the autopilot", items=trigger_schema)},
          ("title", "mode"))
    def autopilot_create(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        body = body_from(session, ident, args)
        if "assignee_id" not in body:
            raise TeamError("employee or squad is required", "INVALID_ARGS")
        body["triggers"] = [trigger_body(t) for t in args.get("triggers") or []]
        view = svc.create(session, ident.space_id, _owner(session, ident), body,
                          via_employee=None if ident.actor_type == ACTOR_MEMBER else ident.employee_id,
                          principals=access.for_identity(session, ident))
        return {**view, "for_reply": for_reply(view)}

    @tool("autopilot_trigger_add", "Add a schedule or webhook trigger to an existing autopilot (multica autopilot "
          "trigger-add)." + reply_rule, {"autopilot_id": ap_ref, **trigger_schema["properties"]}, ("autopilot_id", "kind"))
    def autopilot_trigger_add(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        ap = svc.get(session, args["autopilot_id"], ident.space_id, access.for_identity(session, ident))
        added = svc.add_trigger(session, ap, _owner(session, ident), trigger_body(args))
        view = autopilot_view(session, ap)
        view["triggers"] = [{**t, **added} if t["id"] == added["id"] else t for t in view["triggers"]]
        return {**view, "for_reply": for_reply(view)}

    @tool("autopilot_update", "Update an autopilot (multica autopilot update). Its destination must be allowed by your run project permissions.",
          {"autopilot_id": ap_ref, **common, "status": _p("string", "New status", enum=["active", "paused"]),
           "clear_subscribers": _p("boolean", "Remove all subscribers")}, ("autopilot_id",))
    def autopilot_update(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        ap = svc.get(session, args["autopilot_id"], ident.space_id, access.for_identity(session, ident))
        body = body_from(session, ident, args)
        if "status" in args:
            body["status"] = args["status"]
        if args.get("clear_subscribers"):
            body["subscriber_ids"] = []
        return svc.update(session, ap, _owner(session, ident), body, history_principals=access.for_identity(session, ident))

    @tool("autopilot_delete", "Delete (archive) an autopilot: it stops running and leaves the list; its run history "
          "stays (multica autopilot delete). Allowed when your owner may edit it.", {"autopilot_id": ap_ref},
          ("autopilot_id",))
    def autopilot_delete(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        principals = access.for_identity(session, ident)
        ap = svc.get(session, args["autopilot_id"], ident.space_id, principals)
        return svc.archive(session, ap, _owner(session, ident), history_principals=principals)

    trigger_ref = _p("string", "Trigger id (from autopilot_get triggers[].id)")

    @tool("autopilot_trigger_update", "Change a trigger (multica autopilot trigger-update): enable / disable it, or "
          "change the schedule or webhook event filters. Allowed when your owner may edit the autopilot.",
          {"autopilot_id": ap_ref, "trigger_id": trigger_ref, "enabled": _p("boolean", "Enable or disable the trigger"),
           "cron": trigger_schema["properties"]["cron"], "timezone": _p("string", "Schedule only: IANA timezone"),
           "label": _p("string", "New label"), "event_filters": event_filters_prop}, ("autopilot_id", "trigger_id"))
    def autopilot_trigger_update(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        body = {{"cron": "cron_expression"}.get(k, k): v for k, v in args.items() if k not in ("autopilot_id", "trigger_id")}
        if not body:
            raise TeamError("nothing to update; give enabled, cron, timezone, label or event_filters", "INVALID_ARGS")
        ap = svc.get(session, args["autopilot_id"], ident.space_id, access.for_identity(session, ident))
        return svc.update_trigger(session, ap, args["trigger_id"], _owner(session, ident), body)

    @tool("autopilot_trigger_delete", "Delete a trigger (multica autopilot trigger-delete). A webhook trigger's URL "
          "stops working at once.", {"autopilot_id": ap_ref, "trigger_id": trigger_ref}, ("autopilot_id", "trigger_id"))
    def autopilot_trigger_delete(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        ap = svc.get(session, args["autopilot_id"], ident.space_id, access.for_identity(session, ident))
        svc.delete_trigger(session, ap, args["trigger_id"], _owner(session, ident))
        return {"deleted": True}

    @tool("autopilot_trigger_rotate_url", "Give a webhook trigger a new URL (multica autopilot trigger-rotate-url); the "
          "old URL stops working at once. The new URL is returned only in this response (webhook_url) — the platform "
          "keeps just a hash — so hand it to whoever needs it now.",
          {"autopilot_id": ap_ref, "trigger_id": trigger_ref}, ("autopilot_id", "trigger_id"))
    def autopilot_trigger_rotate_url(session: Session, _ctx: TeamContext, ident: RunIdentity,
                                     args: dict[str, Any]) -> Any:
        ap = svc.get(session, args["autopilot_id"], ident.space_id, access.for_identity(session, ident))
        view = svc.rotate_token(session, ap, args["trigger_id"], _owner(session, ident))
        return {**view, "webhook_url": webhook_url(view["webhook_path"])}

    @tool("autopilot_trigger", "Run an autopilot once now (multica autopilot trigger).", {"autopilot_id": ap_ref},
          ("autopilot_id",))
    def autopilot_trigger(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return svc.run_now(session, svc.get(session, args["autopilot_id"], ident.space_id, access.for_identity(session, ident)), _owner(session, ident))

    @tool("autopilot_runs", "Run history of an autopilot, newest first (multica autopilot runs).",
          {"autopilot_id": ap_ref, "limit": _p("integer", "Max runs (default 20)", minimum=1),
           "offset": _p("integer", "Pagination offset", minimum=0)}, ("autopilot_id",))
    def autopilot_runs(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        ap = svc.get(session, args["autopilot_id"], ident.space_id, access.for_identity(session, ident))
        return {"runs": svc.runs(session, ap, access.for_identity(session, ident), limit=int(args.get("limit", 20)), offset=int(args.get("offset", 0)))}


    @tool("autopilot_run_stop", "Stop a standalone autopilot run. Requires permission to manage its autopilot.",
          {"autopilot_id": ap_ref, "run_id": _p("string", "History entry id from autopilot_runs")}, ("autopilot_id", "run_id"))
    def autopilot_run_stop(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        from awb_cp.team.tools import _actor
        ap = svc.get(session, args["autopilot_id"], ident.space_id, access.for_identity(session, ident))
        actor = _actor(ident)
        return svc.stop_run(session, ap, args["run_id"], _owner(session, ident),
                            actor_type=actor["actor_type"], actor_id=actor["actor_id"], principals=access.for_identity(session, ident))

# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def register(router: APIRouter, ctx: TeamContext) -> None:
    svc = AutopilotService(ctx)
    ctx.services["autopilots"] = svc
    ctx.bus.on("run.status_changed", svc.on_run_status_changed)
    ctx.bus.on("issue.updated", svc.on_issue_updated)
    ctx.jobs.add_deadline("autopilot_schedule", svc.run_schedule)
    ctx.jobs.add("autopilot_failure_monitor", FAIL_MONITOR_INTERVAL_SEC, svc.failure_monitor)
    register_tools(ctx, svc)
    current_user = user_dependency(ctx)

    @router.get("/v1/spaces/{space_id}/autopilots")
    def list_route(space_id: str, status: str | None = Query(default=None), user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(svc.list(session, space_id, user["id"], status))

    @router.post("/v1/spaces/{space_id}/autopilots")
    def create_route(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(svc.create(session, space_id, user["id"], body))

    @router.post("/v1/spaces/{space_id}/autopilots/cron-preview")
    def cron_preview(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
        expr, tz = _validate_cron(body.get("cron_expression"), body.get("timezone"))
        count = parse_int(body.get("count", 5), "count", lo=1, hi=20)
        return ok({"cron_expression": expr, "timezone": tz,
                   "next_runs": [iso(t) for t in parse_cron(expr).next_times(tz, now_dt(), count)]})

    @router.get("/v1/autopilots/{autopilot_id}")
    def get_route(autopilot_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            ap = svc.load(session, autopilot_id, user["id"])
            return ok({**autopilot_view(session, ap, user["id"]), "rule_versions": rule_versions(session, ap)})

    @router.patch("/v1/autopilots/{autopilot_id}")
    def update_route(autopilot_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(svc.update(session, svc.load(session, autopilot_id, user["id"]), user["id"], body))

    @router.delete("/v1/autopilots/{autopilot_id}")
    def archive_route(autopilot_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(svc.archive(session, svc.load(session, autopilot_id, user["id"]), user["id"]))

    @router.post("/v1/autopilots/{autopilot_id}/trigger")
    def run_now_route(autopilot_id: str, user: dict = Depends(current_user)) -> Any:
        with svc.lock, ctx.session() as session:
            return ok(svc.run_now(session, svc.load(session, autopilot_id, user["id"]), user["id"]))

    @router.get("/v1/autopilots/{autopilot_id}/runs")
    def runs_route(autopilot_id: str, limit: int = Query(default=50), offset: int = Query(default=0),
                   source: str | None = Query(default=None), user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            ap = svc.load(session, autopilot_id, user["id"])
            return ok(svc.runs(session, ap, access.member(user["id"]), limit=limit, offset=offset, source=source))

    @router.get("/v1/autopilots/{autopilot_id}/runs/{run_id}")
    def run_route(autopilot_id: str, run_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(svc.delivery(session, svc.load(session, autopilot_id, user["id"]), run_id,
                                   access.member(user["id"])))

    @router.post("/v1/autopilots/{autopilot_id}/runs/{run_id}/stop")
    def stop_run_route(autopilot_id: str, run_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(svc.stop_run(session, svc.load(session, autopilot_id, user["id"]), run_id, user["id"]))

    @router.post("/v1/autopilots/{autopilot_id}/runs/{run_id}/replay")
    def replay_route(autopilot_id: str, run_id: str, user: dict = Depends(current_user)) -> Any:
        with svc.lock, ctx.session() as session:
            return ok(svc.replay(session, svc.load(session, autopilot_id, user["id"]), run_id, user["id"]))

    @router.post("/v1/autopilots/{autopilot_id}/triggers")
    def add_trigger_route(autopilot_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(svc.add_trigger(session, svc.load(session, autopilot_id, user["id"]), user["id"], body))

    @router.patch("/v1/autopilots/{autopilot_id}/triggers/{trigger_id}")
    def update_trigger_route(autopilot_id: str, trigger_id: str, body: dict[str, Any] = Body(default_factory=dict),
                             user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            ap = svc.load(session, autopilot_id, user["id"])
            return ok(svc.update_trigger(session, ap, trigger_id, user["id"], body))

    @router.delete("/v1/autopilots/{autopilot_id}/triggers/{trigger_id}")
    def delete_trigger_route(autopilot_id: str, trigger_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            svc.delete_trigger(session, svc.load(session, autopilot_id, user["id"]), trigger_id, user["id"])
            return ok({"deleted": True})

    @router.post("/v1/autopilots/{autopilot_id}/triggers/{trigger_id}/rotate-webhook-token")
    def rotate_route(autopilot_id: str, trigger_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(svc.rotate_token(session, svc.load(session, autopilot_id, user["id"]), trigger_id, user["id"]))

    @router.put("/v1/autopilots/{autopilot_id}/triggers/{trigger_id}/signing-secret")
    def secret_route(autopilot_id: str, trigger_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            ap = svc.load(session, autopilot_id, user["id"])
            return ok(svc.set_signing_secret(session, ap, trigger_id, user["id"], body.get("signing_secret")))

    @router.post("/v1/autopilots/{autopilot_id}/collaborators")
    def add_collaborator_route(autopilot_id: str, body: dict[str, Any] = Body(default_factory=dict),
                               user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            ap = svc.load(session, autopilot_id, user["id"])
            return ok(svc.set_collaborator(session, ap, user["id"], str(body.get("user_id") or ""), True))

    @router.delete("/v1/autopilots/{autopilot_id}/collaborators/{target_id}")
    def remove_collaborator_route(autopilot_id: str, target_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            ap = svc.load(session, autopilot_id, user["id"])
            return ok(svc.set_collaborator(session, ap, user["id"], target_id, False))

    @router.post("/hooks/autopilots/{token}")
    async def webhook_route(token: str, request: Request) -> Any:
        """公开入口：URL 里的 token 就是凭证。请求只提供事件内容，不能改执行方 / Runbook / 项目。"""
        def limited(retry: int) -> JSONResponse:
            return JSONResponse(status_code=429, content={"error": "rate limit exceeded"},
                                headers={"Retry-After": str(retry)})

        try:
            ip = request.client.host if request.client else ""
            # 照 Multica HandleAutopilotWebhook：先过 IP 总闸（每个请求都扣），再看这个 IP 的坏凭证额度（只看不扣）
            retry = ip and (svc.rate_limited(f"ip:{ip}", WEBHOOK_IP_RATE_LIMIT)
                            or svc.rate_limited(f"bad-ip:{ip}", WEBHOOK_BAD_IP_RATE_LIMIT, consume=False))
            if retry:
                return limited(retry)
            trigger_id = await asyncio.to_thread(svc.find_webhook, token)
            if trigger_id is None:
                if ip:
                    svc.rate_limited(f"bad-ip:{ip}", WEBHOOK_BAD_IP_RATE_LIMIT)
                return JSONResponse(status_code=404, content={"error": "webhook not found"})
            declared = request.headers.get("content-length") or ""
            if declared.isdigit() and int(declared) > MAX_WEBHOOK_BYTES:
                return JSONResponse(status_code=413, content={"error": "payload too large"})
            raw = bytearray()
            async for chunk in request.stream():
                raw += chunk
                if len(raw) > MAX_WEBHOOK_BYTES:
                    return JSONResponse(status_code=413, content={"error": "payload too large"})
            status, content = await asyncio.to_thread(svc.handle_webhook, trigger_id, bytes(raw), request.headers)
            if status == 401 and ip:
                svc.rate_limited(f"bad-ip:{ip}", WEBHOOK_BAD_IP_RATE_LIMIT)
            if status == 429:
                return limited(content["retry_after"])
            return JSONResponse(status_code=status, content=content)
        except Exception:  # noqa: BLE001 - 发送方只看到 500，细节进日志
            log.exception("autopilot webhook failed")
            return JSONResponse(status_code=500, content={"error": "internal error"})
