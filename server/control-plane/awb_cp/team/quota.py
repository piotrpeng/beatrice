"""数字员工的用量记到叫它干活的人头上（Kwork 5 小时额度）。

数字员工自己没有额度。它的每次运行都算在「叫它干活的人」（``payer``：运行的发起人，没有就是员工所有者）
头上，和这个人自己在 Solo 里的用量共用一个 5 小时桶。所以多建几个员工不会多出额度，同事叫你的员工干活
也不花你的额度。

这个人可能在别的节点，所以由控制面转：员工所在的节点开跑前和每轮记账后调
``POST /node/v1/runs/{id}/payer-quota``（带这次运行到目前的累计四个分项，记成运行的用量），比已记的多出来的部分
再去这个人的归属节点
``team_quota_charge``。他用完了，
节点只停这一次运行（同一个员工可能同时在给别人干活），报错尾巴带 ``payer=<user_id>``；
``runs.fail`` 排一条等额度的重跑，这里给他发一条「额度已用完」的通知。
他的节点连不上时放行：额度检查坏了不该让正在跑的任务停下。
"""

from __future__ import annotations

import logging
import re
import threading
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import APIRouter
from sqlalchemy import select

from awb_cp.models import UserNodeAssignment
from awb_cp.service import call_nodes
from awb_cp.team import models as tm
from awb_common.store.usage_metering import TOKEN_FIELDS
from awb_cp.team.core import ACTOR_EMPLOYEE, TeamContext, TeamError, TeamNotFound, publish

log = logging.getLogger("awb.cp.team.quota")

WINDOW_EXHAUSTED = "quota.window_exhausted"
# 与桌面 Solo 的额度轮询一致：用量不超过上限的 90% 才提前续跑。
QUOTA_RECOVERED_RATIO = 0.9
#: 节点那边的时区（``awb_common.quota.token._TZ``），通知正文里的「几点恢复」按它写
_TZ = ZoneInfo("Asia/Shanghai")
_RESETS_AT_RE = re.compile(r"\[quota\.window_exhausted resets_at=([^\]\s]+)[^\]]*\]")
_PAYER_RE = re.compile(r"\[quota\.window_exhausted[^\]]* payer=([^\]\s]+)\]")


def parse_resets_at(error: str | None) -> str | None:
    """从 ``quota.window_exhausted`` 的报错尾巴里取 ``resets_at``（节点 ``window_exhausted_error`` 写的）。"""
    m = _RESETS_AT_RE.search(error or "")
    return m.group(1) if m else None


def parse_payer(error: str | None) -> str | None:
    """报错尾巴里额度用完的那个人的 user id。"""
    m = _PAYER_RE.search(error or "")
    return m.group(1) if m else None


def payer_of(session: Any, run: tm.TeamRun) -> str:
    """这次运行的用量记到谁头上：发起人（整条链最上游的人），没有（钉钉渠道之类）就是员工所有者。"""
    if run.originator_user_id:
        return run.originator_user_id
    employee = session.get(tm.TeamEmployee, run.employee_id)
    return employee.owner_id if employee is not None else ""


def recovered_payers(ctx: TeamContext, payer_ids: set[str]) -> set[str]:
    """按归属节点批量查正在等额度的发起人；节点不可用时等下次检查。"""
    if not payer_ids:
        return set()
    by_node: dict[str, list[str]] = {}
    with ctx.session() as session:
        for payer_id, node_id in session.execute(
            select(UserNodeAssignment.user_id, UserNodeAssignment.node_id)
            .where(UserNodeAssignment.user_id.in_(payer_ids))
        ):
            by_node.setdefault(node_id, []).append(payer_id)
    responses = call_nodes(list(by_node), lambda node_id: ctx.node_call(
        node_id, "user_token_quota_status", {"user_ids": by_node[node_id]}, timeout=5
    ))
    recovered = set()
    for payer_group, (statuses, error) in zip(by_node.values(), responses):
        if error is not None or not isinstance(statuses, dict):
            continue
        for payer_id in payer_group:
            status = statuses.get(payer_id)
            if not isinstance(status, dict) or status.get("exceeded") is not False:
                continue
            limit, used = status["limit"], status["used"]
            if limit is None or used <= QUOTA_RECOVERED_RATIO * limit:
                recovered.add(payer_id)
    return recovered


def charge_payer(ctx: TeamContext, node_id: str, run_id: str, total: Any) -> dict[str, Any]:
    """节点记账转来这次运行到目前的累计用量：运行的用量记成这个累计（运行用量只有这一个来源），比已记的多出来的部分
    算到叫它干活的人头上，回答他额度用完没有。按累计记，节点没收到回包重发同一个累计也不会重复扣。
    ``total`` 四个分项全是 0 是开跑前的放行检查。他的节点连不上就放行。返回 ``{exhausted, message, resets_at, payer}``。"""
    from awb_cp.models import User
    from awb_cp.team.employees import _node
    from awb_cp.team.runs import _publish_run

    if not isinstance(total, dict) or set(total) != set(TOKEN_FIELDS) or any(
            isinstance(v, bool) or not isinstance(v, int) or v < 0 for v in total.values()):
        raise TeamError(f"total must have non-negative integer {', '.join(TOKEN_FIELDS)}", "invalid_request")
    with ctx.session() as session:
        run = session.get(tm.TeamRun, run_id, with_for_update=True, populate_existing=True)
        if run is None or run.node_id != node_id:
            raise TeamNotFound("run not found", "team_run_not_found")
        tokens = 0
        for f in TOKEN_FIELDS:
            recorded = int(getattr(run, f) or 0)
            if total[f] > recorded:
                tokens += total[f] - recorded
                setattr(run, f, total[f])
        if tokens:
            _publish_run(session, "run:usage", {"run_id": run.id, "chat_id": run.chat_id}, run)
        if tokens and run.goal_id and run.status in ("completed", "failed", "cancelled"):
            # 用量常在运行结束之后才补报到，结束时那次判断数不到它：补报到了再判一次
            from awb_cp.team.goals import enforce_after_run

            enforce_after_run(session, ctx, run)
        payer = payer_of(session, run)
        person = session.get(User, payer) if payer else None
        name = (person.display_name or person.username) if person is not None else payer
    passed = {"exhausted": False, "message": "", "resets_at": None, "payer": payer}
    if not payer:
        return passed
    try:
        hit = _node(ctx, payer, "team_quota_charge", {"tokens": tokens}, timeout=10)
    except Exception as error:  # noqa: BLE001 - 额度检查坏了放行，不让正在跑的任务停下
        log.info("payer quota for run %s (payer %s) unavailable: %s", run_id, payer, error)
        return passed
    if tokens and isinstance(hit, dict):
        with ctx.session() as session:
            publish(session, "personal_quota:changed", {}, space_id=None, user_id=payer)
    if not (isinstance(hit, dict) and hit.get("exhausted")):
        return passed
    return {"exhausted": True, "message": f"{name} 的{hit.get('message') or 'Kwork 5 小时额度已用完'}",
            "resets_at": hit.get("resets_at"), "payer": payer}


def _hhmm(resets_at: str | None) -> str:
    try:
        return datetime.fromisoformat(resets_at).astimezone(_TZ).strftime("%H:%M") if resets_at else ""
    except ValueError:
        return ""


class PayerAlerts:
    """运行因叫它干活的人额度用完而失败 → 通知那个人。同一个人同一档只发一次（一档里可能有好几次运行
    同时被停）；记在进程里，重启后最多再发一次。"""

    def __init__(self, ctx: TeamContext) -> None:
        self.ctx = ctx
        self._lock = threading.Lock()
        self._alerted: set[tuple[str, str | None]] = set()

    def on_run_status_changed(self, session: Any, run: tm.TeamRun, prev_status: str | None, **_: Any) -> None:
        if run.status != "failed" or prev_status == run.status or run.failure_reason != WINDOW_EXHAUSTED:
            return
        payer = parse_payer(run.error)
        inbox = self.ctx.services.get("inbox")
        employee = session.get(tm.TeamEmployee, run.employee_id)
        if not payer or inbox is None or employee is None:
            return
        resets_at = parse_resets_at(run.error)
        with self._lock:
            if (payer, resets_at) in self._alerted:
                return
            self._alerted.add((payer, resets_at))
        from awb_cp.team.runs import retry_planned

        hhmm = _hhmm(resets_at)
        when = f"，{hhmm} 恢复" if hhmm else "，稍后恢复"
        auto = retry_planned(session, run, WINDOW_EXHAUSTED)
        tail = "，额度恢复后自动接着跑" if auto else "，恢复后要手动重试"
        inbox.notify(session, space_id=employee.space_id, recipient_id=payer, type="quota_exhausted",
                     title="你的 Kwork 5 小时额度已用完",
                     body=f"你的 Kwork 5 小时额度已用完{when}。{employee.name} 替你跑的运行已暂停{tail}。",
                     severity="attention", actor_type=ACTOR_EMPLOYEE, actor_id=employee.user_id,
                     details={"employee_id": employee.user_id, "resets_at": resets_at or ""})


def register(router: APIRouter, ctx: TeamContext) -> None:
    ctx.bus.on("run.status_changed", PayerAlerts(ctx).on_run_status_changed)
