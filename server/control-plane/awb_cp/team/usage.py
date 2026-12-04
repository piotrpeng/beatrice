"""第 21 项：用量统计（照 Multica ``handler/dashboard.go`` 与任务 / 数字员工的用量）。

数据源是 ``team_runs`` 上节点回报的 tokens；费用照 Multica 按模型价目表估算（:mod:`awb_cp.team.pricing`，
Multica 在客户端算，我们在服务端算好下发），表里没有的模型费用记 0、tokens 照计。只统计已结束的运行
（completed / failed / cancelled），按结束时间落到查看者时区（``tz``，IANA 名，默认 UTC）的自然日。

- ``GET /team/v1/issues/{id}/usage``                      总计 + 每次运行（时间正序，含进行中的）+
  ``unpriced_models``（有 tokens 但价目表里没有的模型，照 Multica 执行记录里的「没有维护价格」提示）
- ``GET /team/v1/employees/{id}/usage?days=&tz=``          总计 + 按天
- ``GET /team/v1/spaces/{id}/usage/overview?days=&project_id=&tz=``  用量页一次要的五张图（窗口内的运行只读一遍）：
  - ``daily`` 按天：费用、tokens、运行时长、运行数、任务数、失败数
  - ``by_employee`` 按数字员工排行
  - ``failures_daily`` 按天 × 结果（``status`` + ``failure_reason``）
  - ``failures_by_employee`` 按数字员工 × 结果
  - ``failed_runs`` ``{runs, hidden}``：查看者看得到的失败运行（最新在前，最多 200 条；运行视图 + 任务编号、标题、
    对话名、归类后的 ``reason``，口径同上两张表），用量页「错误」点原因 / 数字员工时列出来；没列出的（私有数字员工、
    别人的私聊、已删除的对话、超出上限）按缘由计数
- ``GET /team/v1/spaces/{id}/usage/employee-activity?days=&tz=``  按数字员工 × 天（照 Multica ``agent-activity-30d``）：
  数字员工列表的「最近活跃」「近 7 天」走势和详情概览的成功率、平均耗时都读它；查看者看不见的数字员工直接不出
- ``GET /team/v1/spaces/{id}/usage/employee-run-counts``  按数字员工近 30 天建出的运行数（照 Multica ``agent-run-counts``：
  按创建时间、含进行中的），列表「运行次数」列；看不见的数字员工同样不出

``days`` 默认 30、最多 365。按员工的两张表里，查看者看不见的数字员工（私有、不在名单）合并成
``employee_id = "__restricted__"`` 一行（照 Multica ``__restricted_agents__``）：不丢行，排行加起来仍等于总数。
"""

from __future__ import annotations

from collections import defaultdict
from datetime import datetime, time, timedelta
from typing import Any, Iterable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Depends
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session, load_only

from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    TeamError,
    TeamContext,
    TeamForbidden,
    TeamNotFound,
    can_view_employee,
    get_kept,
    preload_kept,
    iso,
    now_dt,
    ok,
    parse_iso,
    require_member,
    user_dependency,
)
from awb_cp.team.pricing import price, run_cost
from awb_cp.team.runs import run_view, usage_squad_id

RESTRICTED = "__restricted__"
TERMINAL = ("completed", "failed", "cancelled")
MAX_DAYS = 365
TOKEN_FIELDS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens")


# ---------------------------------------------------------------------------
# 参数
# ---------------------------------------------------------------------------


def _days(raw: int | None) -> int:
    if raw is None:
        return 30
    if raw < 1 or raw > MAX_DAYS:
        raise TeamError(f"days must be between 1 and {MAX_DAYS}", "team_usage_invalid")
    return raw


def _tz(raw: str | None) -> ZoneInfo:
    try:
        return ZoneInfo(raw or "UTC")
    except (ZoneInfoNotFoundError, ValueError) as error:
        raise TeamError("unknown time zone", "team_usage_invalid") from error


def _cutoff(days: int, tz: ZoneInfo) -> str:
    """查看者时区「今天往前 days-1 天」的零点（UTC ISO，可直接和库里的 ISO 字符串比大小）。"""
    start = datetime.combine(now_dt().astimezone(tz).date() - timedelta(days=days - 1), time.min, tzinfo=tz)
    return iso(start)


# ---------------------------------------------------------------------------
# 聚合
# ---------------------------------------------------------------------------


def _ended_at(run: tm.TeamRun) -> str:
    return run.completed_at or run.created_at


def _seconds(run: tm.TeamRun) -> int:
    start, end = parse_iso(run.started_at), parse_iso(run.completed_at)
    return max(0, int((end - start).total_seconds())) if start and end else 0


def _empty() -> dict[str, Any]:
    return {"cost_usd": 0.0, **{f: 0 for f in TOKEN_FIELDS}, "total_seconds": 0, "duration_count": 0, "run_count": 0,
            "failed_count": 0, "cancelled_count": 0, "_issues": set()}


def _add(acc: dict[str, Any], run: tm.TeamRun) -> None:
    acc["cost_usd"] += run_cost(run)
    for f in TOKEN_FIELDS:
        acc[f] += int(getattr(run, f) or 0)
    seconds = _seconds(run)
    acc["total_seconds"] += seconds
    # 照 Multica：平均耗时只除以真跑过的（开始、结束都有且结束晚于开始）
    acc["duration_count"] += seconds > 0
    acc["run_count"] += 1
    acc["failed_count"] += run.status == "failed"
    acc["cancelled_count"] += run.status == "cancelled"
    if run.issue_id:
        acc["_issues"].add(run.issue_id)


def _done(acc: dict[str, Any]) -> dict[str, Any]:
    out = {k: v for k, v in acc.items() if k != "_issues"}
    out["cost_usd"] = round(out["cost_usd"], 6)
    out["issue_count"] = len(acc["_issues"])
    return out


def totals(runs: Iterable[tm.TeamRun]) -> dict[str, Any]:
    acc = _empty()
    for run in runs:
        _add(acc, run)
    return _done(acc)


def daily(runs: Iterable[tm.TeamRun], tz: ZoneInfo) -> list[dict[str, Any]]:
    """按查看者时区的自然日（只返回有数据的日子，升序）。"""
    buckets: dict[str, dict[str, Any]] = defaultdict(_empty)
    for run in runs:
        _add(buckets[_day(run, tz)], run)
    return [{"date": d, **_done(acc)} for d, acc in sorted(buckets.items())]


def _day(run: tm.TeamRun, tz: ZoneInfo) -> str:
    return parse_iso(_ended_at(run)).astimezone(tz).date().isoformat()


def _outcome(run: tm.TeamRun) -> tuple[str, str]:
    """(status, failure_reason)：成功的 reason 为空，失败没写原因的记 ``unclassified``。"""
    if run.status == "completed":
        return "completed", ""
    if run.status == "cancelled":
        return "cancelled", run.failure_reason or "cancelled"
    return "failed", run.failure_reason or "unclassified"


#: 用量统计只读这些列：``result_output`` / ``issue_snapshot_json`` / ``changed_files_json`` 这类大字段
#: 不进查询，整行也就不用拖回来。新增字段先确认这里，别让 ORM 再逐行懒加载。
_USAGE_RUN_FIELDS = (
    "id", "space_id", "employee_id", "kind", "issue_id", "chat_id", "autopilot_run_id", "status",
    "goal_id", "handoff_source_run_id", "delegated_from_run_id", "skill_versions_json", "trigger_source",
    "trigger_comment_id", "trigger_summary", "context_json", "is_leader", "squad_id", "attempt",
    "max_attempts", "retry_of_run_id", "rerun_of_run_id", "engine", "model", "branch_name", "wait_reason",
    "failure_reason", "error", "cancelled_by_type", "cancelled_by_id", "input_tokens", "output_tokens",
    "cache_read_tokens", "cache_creation_tokens", "fire_at", "dispatched_at", "started_at",
    "completed_at", "created_at",
)


def visible_usage_runs(user_id: str) -> Any:
    own_chats = select(tm.TeamChat.id).where(tm.TeamChat.user_id == user_id)
    return or_(tm.TeamRun.chat_id.is_(None), tm.TeamRun.chat_id.in_(own_chats))


def ended_runs(session: Session, *, space_id: str | None = None, employee_id: str | None = None,
               cutoff: str, project_id: str | None = None, viewer_id: str | None = None) -> list[tm.TeamRun]:
    """已结束、且在查看窗口内的运行。

    ``completed_at >= cutoff`` 与 ``completed_at IS NULL AND created_at >= cutoff`` 拆成两条
    查询，各自能走 (space_id, completed_at) / (space_id, created_at) 索引；原来的
    ``OR + IS NULL`` 即使有索引也常常退化成整表扫。两段条件互斥，结果直接拼接。
    """
    R = tm.TeamRun
    fields = [getattr(R, field) for field in _USAGE_RUN_FIELDS]

    def build(*where: Any) -> Any:
        q = select(R).options(load_only(*fields)).where(R.status.in_(TERMINAL), *where)
        if space_id:
            q = q.where(R.space_id == space_id)
        if employee_id:
            q = q.where(R.employee_id == employee_id)
        if viewer_id is not None:
            q = q.where(visible_usage_runs(viewer_id))
        if project_id:
            q = q.join(tm.TeamIssue, tm.TeamIssue.id == R.issue_id).where(tm.TeamIssue.project_id == project_id)
        return q

    ended = build(R.completed_at.is_not(None), R.completed_at >= cutoff)
    undated = build(R.completed_at.is_(None), R.created_at >= cutoff)
    return list(session.scalars(ended)) + list(session.scalars(undated))


def restricted_ids(session: Session, space_id: str, user_id: str, employee_ids: Iterable[str]) -> set[str]:
    """查看者看不见的数字员工（含已不存在的）。owner/admin 都看得见（can_view_employee）。"""
    hidden = set()
    for emp_id in set(employee_ids):
        emp = session.get(tm.TeamEmployee, emp_id)
        if emp is None or emp.space_id != space_id or not can_view_employee(session, emp, user_id):
            hidden.add(emp_id)
    return hidden


def by_employee(session: Session, runs: list[tm.TeamRun], space_id: str, user_id: str) -> list[dict[str, Any]]:
    hidden = restricted_ids(session, space_id, user_id, (r.employee_id for r in runs))
    buckets: dict[str, dict[str, Any]] = defaultdict(_empty)
    for run in runs:
        _add(buckets[RESTRICTED if run.employee_id in hidden else run.employee_id], run)
    rows = []
    for emp_id, acc in buckets.items():
        emp = session.get(tm.TeamEmployee, emp_id) if emp_id != RESTRICTED else None
        rows.append({"employee_id": emp_id, "name": emp.name if emp else "",
                     "archived": bool(emp and emp.archived_at), **_done(acc)})
    return sorted(rows, key=lambda r: (-r["cost_usd"], -r["run_count"], r["name"]))


def by_squad(session: Session, runs: list[tm.TeamRun], space_id: str, user_id: str) -> list[dict[str, Any]]:
    principals = access.member(user_id)
    hidden = restricted_ids(session, space_id, user_id, (run.employee_id for run in runs))
    buckets: dict[str, dict[str, Any]] = defaultdict(_empty)
    members: dict[str, dict[str, dict[str, Any]]] = defaultdict(lambda: defaultdict(_empty))
    for run in runs:
        squad_id = usage_squad_id(session, run)
        if squad_id and run.employee_id not in hidden and access.allows_run(session, run, principals):
            _add(buckets[squad_id], run)
            _add(members[squad_id][run.employee_id], run)
    rows = []
    for squad_id, acc in buckets.items():
        squad = session.get(tm.TeamSquad, squad_id)
        if squad is not None and squad.space_id == space_id:
            member_rows = [{"employee_id": employee_id, **_done(totals)}
                           for employee_id, totals in members[squad_id].items()]
            member_rows.sort(key=lambda row: (-row["cost_usd"], -row["run_count"], row["employee_id"]))
            rows.append({"squad_id": squad_id, **_done(acc), "members": member_rows})
    return sorted(rows, key=lambda row: (-row["cost_usd"], -row["run_count"], row["squad_id"]))


def employee_activity(session: Session, runs: list[tm.TeamRun], space_id: str, user_id: str,
                      tz: ZoneInfo) -> list[dict[str, Any]]:
    """按（数字员工, 自然日）汇总，只返回有数据的格子；看不见的数字员工不出（照 Multica 按 accessibleAgentIDs 过滤）。"""
    hidden = restricted_ids(session, space_id, user_id, (r.employee_id for r in runs))
    buckets: dict[tuple[str, str], dict[str, Any]] = defaultdict(_empty)
    for run in runs:
        if run.employee_id not in hidden:
            _add(buckets[(run.employee_id, _day(run, tz))], run)
    return [{"employee_id": e, "date": d, **_done(acc)} for (e, d), acc in sorted(buckets.items())]


def employee_run_counts(session: Session, space_id: str, user_id: str) -> list[dict[str, Any]]:
    """近 30 天建出的运行数（任何状态），按数字员工。"""
    R = tm.TeamRun
    cutoff = iso(now_dt() - timedelta(days=30))
    rows = session.execute(select(R.employee_id, func.count()).where(
        R.space_id == space_id, R.created_at > cutoff, visible_usage_runs(user_id))
                           .group_by(R.employee_id)).all()
    hidden = restricted_ids(session, space_id, user_id, (e for e, _ in rows))
    return [{"employee_id": e, "run_count": int(n)} for e, n in sorted(rows) if e not in hidden]


def failures_daily(runs: list[tm.TeamRun], tz: ZoneInfo) -> list[dict[str, Any]]:
    counts: dict[tuple[str, str, str], int] = defaultdict(int)
    for run in runs:
        counts[(_day(run, tz), *_outcome(run))] += 1
    return [{"date": d, "status": s, "failure_reason": r, "run_count": n} for (d, s, r), n in sorted(counts.items())]


def failures_by_employee(session: Session, runs: list[tm.TeamRun], space_id: str,
                         user_id: str) -> list[dict[str, Any]]:
    hidden = restricted_ids(session, space_id, user_id, (r.employee_id for r in runs))
    counts: dict[tuple[str, str, str], int] = defaultdict(int)
    for run in runs:
        counts[(RESTRICTED if run.employee_id in hidden else run.employee_id, *_outcome(run))] += 1
    names: dict[str, str] = {}
    rows = []
    for (emp_id, status, reason), n in sorted(counts.items()):
        if emp_id not in names:
            emp = session.get(tm.TeamEmployee, emp_id) if emp_id != RESTRICTED else None
            names[emp_id] = emp.name if emp else ""
        rows.append({"employee_id": emp_id, "name": names[emp_id], "status": status, "failure_reason": reason,
                     "run_count": n})
    return rows


FAILED_RUNS_LIMIT = 200
#: 没列出的失败运行按原因分：私有数字员工（查看者看不见）、别人的私聊、已删除的对话、超出条数上限
HIDDEN_CAUSES = ("restricted_employee", "private_chat", "private_project", "deleted_chat", "limit")


def failed_runs(session: Session, runs: list[tm.TeamRun], space_id: str, user_id: str) -> dict[str, Any]:
    """``runs``：查看者看得到的失败运行（最新在前，最多 FAILED_RUNS_LIMIT 条），任务上的带编号 / 标题（任务删了
    ``issue_deleted``），私聊的带 ``chat_title``。``hidden``：没列出的按（员工、原因、缘由）计数，员工口径同
    failures_by_employee（看不见的合并成 RESTRICTED），前端按点开的那组加起来，和表里的失败数对得上。
    查看者能读取运行详情时才列明细。调用方在查询用量时已按私聊创建者筛选。"""
    failed = [r for r in runs if r.status == "failed"]
    failed.sort(key=lambda r: (_ended_at(r), r.id), reverse=True)
    restricted = restricted_ids(session, space_id, user_id, (r.employee_id for r in failed))
    chats = {c.id: c for c in session.scalars(select(tm.TeamChat).where(
        tm.TeamChat.id.in_({r.chat_id for r in failed if r.chat_id})))} if any(r.chat_id for r in failed) else {}
    space = session.get(tm.TeamSpace, space_id)
    preload_kept(session, tm.TeamEmployee, (r.employee_id for r in failed))
    preload_kept(session, tm.TeamIssue, (r.issue_id for r in failed))
    rows: list[dict[str, Any]] = []
    hidden: dict[tuple[str, str, str], int] = defaultdict(int)
    hidden_projects = access.hidden_projects(session, space_id, access.member(user_id))
    for run in failed:
        reason = _outcome(run)[1]
        chat = chats.get(run.chat_id) if run.chat_id else None
        if run.employee_id in restricted:
            cause = "restricted_employee"
        elif run.chat_id and chat is None:
            cause = "deleted_chat"
        elif chat is not None and chat.user_id != user_id:
            cause = "private_chat"
        elif hidden_projects and not hidden_projects.isdisjoint(access.run_projects(session, run)):
            cause = "private_project"
        elif len(rows) >= FAILED_RUNS_LIMIT:
            cause = "limit"
        else:
            issue = get_kept(session, tm.TeamIssue, run.issue_id) if run.issue_id else None
            rows.append({**run_view(session, run), "reason": reason,
                         "issue_identifier": f"{space.issue_prefix}-{issue.number}" if issue and space else None,
                         "issue_title": issue.title if issue else None,
                         "issue_deleted": bool(run.issue_id) and issue is None,
                         "chat_title": chat.title if chat else None})
            continue
        emp = RESTRICTED if run.employee_id in restricted else run.employee_id
        hidden[(emp, reason, cause)] += 1
    return {"runs": rows, "hidden": [{"employee_id": e, "reason": r, "cause": c, "run_count": n}
                                     for (e, r, c), n in sorted(hidden.items())]}


def unpriced_models(runs: Iterable[tm.TeamRun]) -> list[str]:
    return sorted({r.model for r in runs if r.model and price(r.model) is None
                   and any(getattr(r, f) for f in TOKEN_FIELDS)})


def run_usage_view(session: Session, run: tm.TeamRun) -> dict[str, Any]:
    emp = get_kept(session, tm.TeamEmployee, run.employee_id)
    return {
        "id": run.id, "employee_id": run.employee_id, "employee_name": emp.name if emp else "",
        "status": run.status, "trigger_source": run.trigger_source, "failure_reason": run.failure_reason,
        "engine": run.engine, "model": run.model, "created_at": run.created_at, "started_at": run.started_at,
        "completed_at": run.completed_at, "duration_seconds": _seconds(run),
        "cost_usd": round(run_cost(run), 6), **{f: int(getattr(run, f) or 0) for f in TOKEN_FIELDS},
    }


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)

    @router.get("/v1/issues/{issue_id}/usage")
    def issue_usage_route(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue, _ = ctx.services["issues"].load_issue_for_user(session, issue_id, user["id"])
            runs = list(session.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue.id)
                                        .order_by(tm.TeamRun.created_at, tm.TeamRun.id)))
            preload_kept(session, tm.TeamEmployee, (r.employee_id for r in runs))
            total = totals(r for r in runs if r.status in TERMINAL)
            return ok({"issue_id": issue.id, "totals": {**total, "all_run_count": len(runs)},
                       "runs": [run_usage_view(session, r) for r in runs], "unpriced_models": unpriced_models(runs)})

    @router.get("/v1/employees/{employee_id}/usage")
    def employee_usage_route(employee_id: str, days: int | None = None, tz: str | None = None,
                             user: dict = Depends(current_user)):
        n, zone = _days(days), _tz(tz)
        with ctx.session() as session:
            emp = session.get(tm.TeamEmployee, employee_id)
            if emp is None:
                raise TeamNotFound("employee not found", "team_employee_not_found")
            require_member(session, emp.space_id, user["id"])
            if not can_view_employee(session, emp, user["id"]):
                raise TeamForbidden("you do not have access to this digital employee", "team_employee_access_forbidden")
            runs = ended_runs(session, employee_id=emp.user_id, cutoff=_cutoff(n, zone), viewer_id=user["id"])
            return ok({"employee_id": emp.user_id, "days": n, "totals": totals(runs), "daily": daily(runs, zone)})

    @router.get("/v1/spaces/{space_id}/usage/employee-run-counts")
    def employee_run_counts_route(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(employee_run_counts(session, space_id, user["id"]))

    def space_route(path: str, build: Any) -> None:
        @router.get(f"/v1/spaces/{{space_id}}/usage/{path}")
        def route(space_id: str, days: int | None = None, project_id: str | None = None, tz: str | None = None,
                  user: dict = Depends(current_user)):
            n, zone = _days(days), _tz(tz)
            with ctx.session() as session:
                require_member(session, space_id, user["id"])
                runs = ended_runs(session, space_id=space_id, cutoff=_cutoff(n, zone),
                                  project_id=project_id or None, viewer_id=user["id"]) \
                    if access.allows(session, space_id, project_id or None, access.member(user["id"])) else []
                return ok(build(session, runs, space_id, user["id"], zone))

        route.__name__ = f"usage_{path.replace('/', '_').replace('-', '_')}"

    # 用量页一次要的全部图表：窗口内的运行只读一遍，几张图共用
    space_route("overview", lambda s, runs, sid, uid, zone: {
        "daily": daily(runs, zone), "by_employee": by_employee(s, runs, sid, uid),
        "by_squad": by_squad(s, runs, sid, uid),
        "failures_daily": failures_daily(runs, zone), "failures_by_employee": failures_by_employee(s, runs, sid, uid),
        "failed_runs": failed_runs(s, runs, sid, uid)})
    space_route("employee-activity", lambda s, runs, sid, uid, zone: employee_activity(s, runs, sid, uid, zone))
