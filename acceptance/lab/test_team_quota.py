"""Team · 追加 · 额度（第 25 项）：W-116、W-732。只经控制面对外接口（/team/v1 与管理端 RPC）。

数字员工没有自己的额度，用量记在叫它干活的人头上。压额度只压用例临时建的临时号（同空间成员，由它叫我的员工
干活），不碰 marcus 和全局默认值：改 marcus 的额度会挡住同时在跑的别的用例。两条都要员工真跑（[双]，周档）。
"""

from __future__ import annotations

import re
import time
from datetime import datetime
from typing import Any, Callable

import pytest

from lab import HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, fake
from test_team_employees import add_member, must, new_employee, space_with_employees, team
from test_team_squads import runs, stop_all
from test_team_usage import settled_run_usage, wait_ended

TAIL_RE = re.compile(r"\[quota\.window_exhausted(?: resets_at=([^\]\s]+))?(?: payer=([^\]\s]+))?\]")
HUGE = 9_876_000_000_000  # 远大于任何用例的用量：只为让临时号的额度开始记账


def set_limit(cp: Cp, user_id: str, limit: int | None) -> None:
    cp.must("admin_operator_node_quota_set", {"user_id": user_id, "token_quota_5h": limit})


def quota_row(cp: Cp, user_id: str) -> dict[str, Any]:
    return next(r for r in cp.must("admin_token_quota_list")["operators"] if r["user_id"] == user_id)


def inbox_of(node: Node, sid: str, kind: str) -> list[dict[str, Any]]:
    return [i for i in must(team("GET", f"/spaces/{sid}/inbox", node), "列收件箱")["items"] if i["type"] == kind]


def until(pred: Callable[[], Any], what: str, timeout: float = 45) -> Any:
    deadline = time.time() + timeout
    while time.time() < deadline:
        got = pred()
        if got:
            return got
        time.sleep(2)
    raise AssertionError(what)


def used_tokens(node: Node, emp_id: str) -> int:
    t = must(team("GET", f"/employees/{emp_id}/usage", node), "读数字员工用量")["totals"]
    return int(t["input_tokens"] + t["output_tokens"] + t["cache_read_tokens"] + t["cache_creation_tokens"])


def first_ended(node: Node, issue_id: str, timeout: float = 120) -> dict[str, Any]:
    """这个任务第一次运行的终态。额度用完会紧跟着排一条重跑，列表最前面是那条还没跑的重跑。"""
    return until(lambda: next((r for r in runs(node, issue_id)
                               if not r.get("retry_of_run_id") and r["status"] in ("completed", "failed", "cancelled")),
                              None), f"运行 {timeout:.0f}s 内没结束", timeout=timeout)


def assign(node: Node, sid: str, emp_id: str, title: str, description: str = "") -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/issues", node, {"title": title, "assignee_type": "employee",
                                                            "assignee_id": emp_id, "description": description}), "建任务")


def wait_recovered_retry(node: Node, issue_id: str, retry: dict[str, Any]) -> None:
    fire = datetime.fromisoformat(retry["fire_at"].replace("Z", "+00:00"))
    resumed = until(lambda: next(
        (r for r in runs(node, issue_id) if r["id"] == retry["id"] and r["started_at"]), None),
        "额度恢复后，之前排好的重跑没有开始", timeout=120)
    assert resumed["attempt"] == retry["attempt"]
    if datetime.now(fire.tzinfo) < fire:
        assert resumed["fire_at"] is None, "原定重试时间还没到，应由额度恢复提前唤醒"


@pytest.mark.case("W-116")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_employee_usage_goes_to_the_caller_and_their_quota_stops_it(cp: Cp, me: Node, tmp_account,
                                                                    engine: str) -> None:
    acct = tmp_account()
    member = acct.login()
    issues: list[dict[str, Any]] = []
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, access="space", engine=engine, instructions=TEAM_FAKE_PRELUDE)
        description = fake(HAND_IN, {"text": "OK"})
        try:
            set_limit(cp, acct.user_id, HUGE)
            issues.append(assign(member, sid, emp["id"], "acc-quota-billed", description))
            run = wait_ended(me, issues[0]["id"])
            assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
            settled_run_usage(me, issues[0]["id"], run["id"])
            spent = used_tokens(me, emp["id"])
            assert spent > 0, "真跑完的运行没有记下用量"
            # 用量记在叫它干活的临时号头上（最后几轮在运行结束后才转过去，等一会儿）
            until(lambda: quota_row(cp, acct.user_id)["token_quota_used"] >= spent,
                  f"临时号的本档已用量没涨到员工这次的用量 {spent}", timeout=90)
            assert quota_row(cp, emp["id"])["token_quota_limit"] is None, "数字员工不该有自己的额度"

            # 用已经入账的用量把本档压满，让重置后留出足够额度给最后几轮延迟入账的用量。
            set_limit(cp, acct.user_id, spent)
            issues.append(assign(member, sid, emp["id"], "acc-quota-exhausted", description))
            run = first_ended(me, issues[1]["id"])
            assert run["status"] == "failed" and run["failure_reason"] == "quota.window_exhausted", f"{run!r:.400}"
            m = TAIL_RE.search(run["error"] or "")
            assert m and m.group(2) == acct.user_id, f"报错尾巴没带 payer=临时号：{run['error']!r:.300}"
            resets = quota_row(cp, acct.user_id)["token_quota_resets_at"]
            if m.group(1) and resets:
                assert datetime.fromisoformat(m.group(1)).timestamp() == resets, (
                    f"报错里的恢复时间和临时号的额度不一致：{m.group(1)} vs {resets}")
            retry = until(lambda: [r for r in runs(me, issues[1]["id"]) if r.get("retry_of_run_id") == run["id"]],
                          "额度用完后没有排上重跑")[0]
            assert retry["status"] == "deferred" and retry["attempt"] == run["attempt"], f"{retry!r:.400}"
            fire = datetime.fromisoformat(retry["fire_at"].replace("Z", "+00:00"))
            if m.group(1):
                assert abs((fire - datetime.fromisoformat(m.group(1))).total_seconds()) < 5, (
                    f"重跑时刻和恢复时间不一致：{retry['fire_at']} vs {m.group(1)}")
            else:
                wait = (fire - datetime.now(fire.tzinfo)).total_seconds()
                assert 13 * 60 < wait <= 15 * 60, f"没有恢复时间时应约 15 分钟后重跑：{retry['fire_at']}"
            items = until(lambda: inbox_of(member, sid, "quota_exhausted"), "临时号收件箱没收到额度用完的通知")
            assert len(items) == 1 and items[0]["severity"] == "attention", items
            body = items[0]["body"]
            assert "恢复" in body and "替你跑的运行已暂停" in body and "自动接着跑" in body, items[0]
            assert "充值" not in body and "换模型" not in body, items[0]
            assert inbox_of(me, sid, "quota_exhausted") == [], "员工所有者不该收到别人额度用完的通知"

            issues.append(assign(member, sid, emp["id"], "acc-quota-exhausted-2", description))
            assert first_ended(me, issues[2]["id"])["failure_reason"] == "quota.window_exhausted"
            time.sleep(5)
            assert len(inbox_of(member, sid, "quota_exhausted")) == 1, "同一档额度用完只该通知一次"
            stop_all(me, issues[2]["id"])
            reset = cp.must("admin_token_quota_reset", {"user_ids": [acct.user_id]})
            assert reset["results"][0]["ok"], reset
            wait_recovered_retry(me, issues[1]["id"], retry)
        finally:
            for issue in issues:
                stop_all(me, issue["id"])  # 收掉排着的重跑
            set_limit(cp, acct.user_id, None)


@pytest.mark.case("W-732")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_run_stopped_mid_way_when_callers_quota_runs_out(cp: Cp, me: Node, tmp_account, engine: str) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, access="space", engine=engine)
        set_limit(cp, acct.user_id, 1_000)  # 开跑时没超，第一次模型调用就超
        issue: dict[str, Any] | None = None
        try:
            issue = assign(member, sid, emp["id"], "acc-quota-mid-run",
                           "Run the shell command `sleep 20` six times, each as a separate command, one after "
                           "another. Then comment DONE on this issue.")
            run = first_ended(me, issue["id"], timeout=300)
            assert run["status"] == "failed" and run["failure_reason"] == "quota.window_exhausted", f"{run!r:.400}"
            m = TAIL_RE.search(run["error"] or "")
            assert m and m.group(2) == acct.user_id, f"报错尾巴没带 payer=临时号：{run['error']!r:.300}"
            retry = until(lambda: [r for r in runs(me, issue["id"]) if r.get("retry_of_run_id") == run["id"]],
                          "跑到一半被额度叫停后没有排上重跑")[0]
            assert retry["status"] == "deferred" and retry["attempt"] == run["attempt"], f"{retry!r:.400}"
            set_limit(cp, acct.user_id, HUGE)
            wait_recovered_retry(me, issue["id"], retry)
        finally:
            if issue:
                stop_all(me, issue["id"])
            set_limit(cp, acct.user_id, None)
