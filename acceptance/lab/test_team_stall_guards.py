"""Team · 卡死防护（ADR-0026 第 33 项）W-1089 ~ W-1090、运行结束收后台进程 W-1092（[双]：Claude、Codex 各跑）。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

import time
from typing import Any

import pytest

from lab import ASSIGNED_ISSUE, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, fake
from test_team_employees import must, new_employee, space_with_employees, team
from test_team_squads import UNFINISHED, runs, stop_all

ENGINES = ["claude", "codex"]
RUN_TIMEOUT = 900


def activities(me: Node, issue_id: str, action: str) -> list[dict[str, Any]]:
    entries = must(team("GET", f"/issues/{issue_id}/timeline", me), "读时间线")["entries"]
    return [e for e in entries if e["type"] == "activity" and e["action"] == action]


def settle(me: Node, issue_id: str, timeout: float = 120) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not [r for r in runs(me, issue_id) if r["status"] in UNFINISHED]:
            return
        time.sleep(3)
    raise AssertionError(f"{timeout}s 内任务上的运行没结束")


@pytest.mark.case("W-1089")
@pytest.mark.parametrize("engine", ENGINES)
def test_worker_finishing_without_mention_wakes_coordinator(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made):
        # 干活员工的脚本放在它的指令里（每次运行都带），协调者的脚本发 @ 它的评论；脚本不嵌套，嵌套会被解成内层那段
        worker_script = fake({"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content": "done"}},
                             {"text": "done"})
        worker = new_employee(me, sid, made, access="space", engine=engine, instructions=(
            "When you are asked to do something, do it and write the result as a comment on the issue. "
            "Never @mention anyone in your comments.\n" + worker_script))
        coord = new_employee(me, sid, made, access="space", engine=engine, instructions=(
            f"You coordinate. For every issue, post one comment that @mentions {worker['name']} and asks them to do "
            "the work, then end your turn. Never do the work yourself.\n" + TEAM_FAKE_PRELUDE))
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("issue"), "assignee_type": "employee", "assignee_id": coord["id"],
            "description": fake({"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content": (
                f"[@{worker['name']}](mention://employee/{worker['id']}) Write a one-line definition.")}},
                {"text": "waiting"})}), "建任务")
        iid = issue["id"]
        try:
            deadline = time.time() + RUN_TIMEOUT
            seen: list[dict[str, Any]] = []
            woken: list[dict[str, Any]] = []
            while time.time() < deadline:
                seen = runs(me, iid)
                woken = [r for r in seen if r["employee_id"] == coord["id"]
                         and r["trigger_source"] == "delegated_completion"]
                if woken:
                    break
                time.sleep(5)
            else:
                raise AssertionError(f"{RUN_TIMEOUT}s 内协调员工没被完成回传叫醒: {seen!r:.1500}")
            done = {r["id"]: r for r in seen if r["employee_id"] == worker["id"] and r["status"] == "completed"}
            cb = woken[0]
            assert cb["delegated_from_run_id"] in done, f"回传运行没指向干活员工完成的那次: {cb!r:.400}"
            assert done[cb["delegated_from_run_id"]]["delegated_from_run_id"], "干活员工的运行不是协调者派的"
            assert cb["trigger_summary"] == "Delegated work finished", f"{cb!r:.400}"
            assert len([r for r in woken if r["delegated_from_run_id"] == cb["delegated_from_run_id"]]) == 1
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-1090")
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ENGINES)
def test_child_in_review_wakes_parent_assignee(cp: Cp, me: Node, engine: str) -> None:
    my_id = me.login["user"]["id"]
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space", engine=engine, instructions=TEAM_FAKE_PRELUDE)
        parent = must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("parent"), "assignee_type": "employee", "assignee_id": emp["id"],
            "description": fake({"text": "done"})}), "建父任务")
        pid = parent["id"]
        child = must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("child"), "parent_id": pid, "assignee_type": "member", "assignee_id": my_id}), "建子任务")
        try:
            settle(me, pid)

            def attention() -> list[dict[str, Any]]:
                return [r for r in runs(me, pid) if r["employee_id"] == emp["id"]
                        and r["trigger_source"] == "child_attention"]

            assert attention() == []
            must(team("PATCH", f"/issues/{child['id']}", me, {"status": "in_review"}), "子任务改待验收")
            (run,) = attention()
            assert child["identifier"] in run["trigger_summary"] and "in_review" in run["trigger_summary"], f"{run!r:.400}"
            (act,) = activities(me, pid, "child_attention")
            assert (act["details"]["child_id"], act["details"]["status"], act["details"]["outcome"]) == (
                child["id"], "in_review", "woke"), f"{act!r:.400}"
            settle(me, pid)
            must(team("PATCH", f"/issues/{child['id']}", me, {"status": "in_progress"}), "子任务改进行中")
            assert len(attention()) == 1
            must(team("PATCH", f"/issues/{pid}", me, {"status": "done"}), "父任务完成")
            must(team("PATCH", f"/issues/{child['id']}", me, {"status": "in_review"}), "子任务再改待验收")
            assert len(attention()) == 1
        finally:
            stop_all(me, pid)
            stop_all(me, child["id"])


@pytest.mark.case("W-1092")
@pytest.mark.parametrize("engine", ENGINES)
def test_run_end_reaps_background_processes(cp: Cp, me: Node, engine: str) -> None:
    import re

    from test_team_tools import by_employee, new_issue, team_space, wait_run

    with team_space(cp, me, engine, fake=True) as (sid, emp):
        # 起后台进程，把它的 PID 行（recall 取自命令输出）发成评论，然后结束、不等它也不杀它
        first = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"bash": "setsid nohup sleep 900 >/dev/null 2>&1 & echo PID=$!"},
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content": "{{recall:(PID=[0-9]+)}}"}},
            {"text": "done"}))
        run = wait_run(me, first["id"])
        assert run["status"] == "completed", f"第一次运行没成功: {run!r:.400}"
        text = " ".join(c["content"] for c in by_employee(me, first["id"], emp))
        found = re.search(r"PID=(\d+)", text)
        assert found, f"评论里没有 PID: {text!r:.400}"
        pid = found.group(1)
        # 输出行带 RESULT: 前缀：命令本身不含这个前缀，recall 只会取到输出里的结果
        second = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"bash": f'echo "R""ESULT:$(ps -p {pid} -o pid= >/dev/null && echo ALIVE || echo GONE)"'},
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE,
                                                   "content": "{{recall:RESULT:(ALIVE|GONE)}}"}},
            {"text": "done"}))
        run = wait_run(me, second["id"])
        assert run["status"] == "completed", f"第二次运行没成功: {run!r:.400}"
        answer = " ".join(c["content"] for c in by_employee(me, second["id"], emp))
        assert "GONE" in answer and "ALIVE" not in answer, f"上一次运行起的后台进程还在: {answer!r:.400}"
