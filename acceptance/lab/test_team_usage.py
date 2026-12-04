"""Team · 用量：W-71、W-72、W-98、W-360。只经控制面 /team/v1 对外接口。

W-71、W-360 用一次马上停掉的运行（已结束、不花钱）看接口口径与可见性；W-72、W-98 让数字员工在节点上跑完一次（[双]，模型回话是假的）。
"""

from __future__ import annotations

import time
from contextlib import contextmanager
from typing import Any, Iterator

import pytest

from lab import HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, fake
from test_team_employees import add_member, must, new_employee, space_with_employees, team
from test_team_squads import runs, stop_all

RESTRICTED = "__restricted__"
TERMINAL = ("completed", "failed", "cancelled")
RUN_TIMEOUT = 480
#: 运行的用量来自节点记账（约 10 秒一轮），运行结束后要等这么久才补齐
USAGE_SETTLE_TIMEOUT = 90


def usage(node: Node, path: str) -> Any:
    return must(team("GET", path, node), f"读用量 {path}")


def wait_ended(node: Node, issue_id: str, timeout: float = RUN_TIMEOUT) -> dict[str, Any]:
    deadline, seen = time.time() + timeout, []
    while time.time() < deadline:
        seen = runs(node, issue_id)
        if seen and seen[0]["status"] in TERMINAL:
            return seen[0]
        time.sleep(3)
    raise AssertionError(f"运行 {timeout:.0f}s 内没结束: {seen[:1]!r:.400}")


@pytest.mark.case("W-71")
def test_usage_counts_ended_runs_and_folds_hidden_employees(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member, outsider = acct.login(), tmp_account().login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        secret = new_employee(me, sid, made, access="private")
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {"title": acc_name("usage"), "assignee_type": "employee",
                                                                "assignee_id": secret["id"]}), "建任务")
        stop_all(me, issue["id"])
        wait_ended(me, issue["id"], timeout=60)
        got = usage(me, f"/issues/{issue['id']}/usage")
        assert [(r["employee_id"], r["status"]) for r in got["runs"]] == [(secret["id"], "cancelled")]
        assert (got["totals"]["run_count"], got["totals"]["cancelled_count"]) == (1, 1)
        page = usage(me, f"/spaces/{sid}/usage/overview")
        daily = page["daily"]
        assert daily and daily[-1]["run_count"] >= 1
        outcomes = page["failures_daily"]
        assert any(r["status"] == "cancelled" for r in outcomes), outcomes
        mine = page["by_employee"]
        assert [(r["employee_id"], r["name"]) for r in mine] == [(secret["id"], secret["name"])]
        theirs_page = usage(member, f"/spaces/{sid}/usage/overview")
        theirs = theirs_page["by_employee"]
        assert [r["employee_id"] for r in theirs] == [RESTRICTED] and theirs[0]["run_count"] == 1
        fails = theirs_page["failures_by_employee"]
        assert {r["employee_id"] for r in fails} == {RESTRICTED}
        denied = team("GET", f"/employees/{secret['id']}/usage", member)
        assert (denied.status, denied.code) == (403, "team_employee_access_forbidden"), denied.body
        assert team("GET", f"/spaces/{sid}/usage/overview", outsider).status == 404
        for days in (0, 366):
            assert team("GET", f"/spaces/{sid}/usage/overview?days={days}", me).status == 400


@pytest.mark.case("W-360")
def test_employee_activity_and_run_counts_hide_unseen_employees(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member, outsider = acct.login(), tmp_account().login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        secret = new_employee(me, sid, made, access="private")
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {"title": acc_name("activity"), "assignee_type": "employee",
                                                                "assignee_id": secret["id"]}), "建任务")
        stop_all(me, issue["id"])
        wait_ended(me, issue["id"], timeout=60)
        activity = usage(me, f"/spaces/{sid}/usage/employee-activity?days=30")
        assert [(r["employee_id"], r["run_count"], r["cancelled_count"]) for r in activity] == [(secret["id"], 1, 1)], activity
        assert usage(me, f"/spaces/{sid}/usage/employee-run-counts") == [{"employee_id": secret["id"], "run_count": 1}]
        assert usage(member, f"/spaces/{sid}/usage/employee-activity?days=30") == []
        assert usage(member, f"/spaces/{sid}/usage/employee-run-counts") == []
        for path in ("employee-activity", "employee-run-counts"):
            assert team("GET", f"/spaces/{sid}/usage/{path}", outsider).status == 404
        totals = usage(me, f"/employees/{secret['id']}/usage")["totals"]
        assert 0 <= totals["duration_count"] <= totals["run_count"] == 1, totals


@contextmanager
def finished_run(cp: Cp, me: Node, engine: str, script: tuple[dict, ...] | None = None,
                 ) -> Iterator[tuple[str, dict[str, Any], str, dict[str, Any]]]:
    """数字员工真跑完一个任务：(空间 id, 数字员工, 任务 id, 这次运行)。
    给了 script 就用假模型按这些步骤回话（员工指令挂开场脚本），不给则真模型照原话跑。"""
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space", engine=engine,
                           **({"instructions": TEAM_FAKE_PRELUDE} if script else {}))
        description = (fake(*script) if script else
                       "Reply with a one-line comment saying OK on this issue, then stop.")
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("usage"), "assignee_type": "employee", "assignee_id": emp["id"],
            "description": description}), "建任务")
        try:
            run = wait_ended(me, issue["id"])
        finally:
            stop_all(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        yield sid, emp, issue["id"], run


def settled_run_usage(node: Node, issue_id: str, run_id: str) -> dict[str, Any]:
    """运行结束后等节点记账把用量补齐：tokens > 0 且连续两次读到的一样，返回任务用量。"""
    deadline, last, got = time.time() + USAGE_SETTLE_TIMEOUT, None, None
    while time.time() < deadline:
        got = usage(node, f"/issues/{issue_id}/usage")
        row = next(r for r in got["runs"] if r["id"] == run_id)
        now = (row["input_tokens"], row["output_tokens"], row["cache_read_tokens"], row["cache_creation_tokens"])
        if sum(now) > 0 and now == last:
            return got
        last = now
        time.sleep(12)
    raise AssertionError(f"运行结束 {USAGE_SETTLE_TIMEOUT}s 后用量还没补齐: {got!r:.600}")


@pytest.mark.case("W-72")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_finished_run_shows_up_consistently(cp: Cp, me: Node, engine: str) -> None:
    # 回话前等 2 秒：假模型秒回，运行时长会取整成 0
    with finished_run(cp, me, engine, script=(dict(HAND_IN, sleep=2), {"text": "OK"})) as (sid, emp, issue_id, run):
        got = settled_run_usage(me, issue_id, run["id"])
        row = next(r for r in got["runs"] if r["id"] == run["id"])
        tokens = row["input_tokens"] + row["output_tokens"] + row["cache_read_tokens"] + row["cache_creation_tokens"]
        assert tokens > 0 and row["duration_seconds"] > 0, row
        t = got["totals"]
        emp_usage = usage(me, f"/employees/{emp['id']}/usage")["totals"]
        page = usage(me, f"/spaces/{sid}/usage/overview")
        daily, board = page["daily"], page["by_employee"]
        day_cost = round(sum(d["cost_usd"] for d in daily), 6)
        day_input = sum(d["input_tokens"] for d in daily)
        (mine,) = [r for r in board if r["employee_id"] == emp["id"]]
        assert emp_usage["cost_usd"] == day_cost == mine["cost_usd"] == t["cost_usd"]
        assert emp_usage["input_tokens"] == day_input == mine["input_tokens"] == t["input_tokens"]


@pytest.mark.case("W-98")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_cost_is_priced_by_model_or_flagged_unpriced(cp: Cp, me: Node, engine: str) -> None:
    """费用照 Multica 按模型价目表估算：价目表里有的模型费用 > 0；没有的费用 0、tokens 照计，任务用量列出它。"""
    with finished_run(cp, me, engine, script=({"text": "OK"},)) as (_sid, _emp, issue_id, run):
        got = settled_run_usage(me, issue_id, run["id"])
        row = next(r for r in got["runs"] if r["id"] == run["id"])
        assert row["model"] and row["input_tokens"] + row["output_tokens"] > 0, row
        if row["model"] in got["unpriced_models"]:
            assert row["cost_usd"] == 0 and got["unpriced_models"] == [row["model"]], got
        else:
            assert row["cost_usd"] > 0 and got["unpriced_models"] == [], got
