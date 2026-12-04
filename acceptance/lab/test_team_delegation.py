"""Team · 委派失败回传协调者：W-125 ~ W-126（[双]：Claude、Codex 各跑）。只经控制面 /team/v1 对外接口。

成员数字员工的运行由假模型脚本里的「报错」步骤制造最终失败（[双]：Claude、Codex 各跑）。
"""

from __future__ import annotations

import time
from typing import Any

import pytest

from lab import ASSIGNED_ISSUE, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, fake
from test_team_employees import must, new_employee, space_with_employees, team
from test_team_squads import UNFINISHED, new_squad, runs, stop_all

ENGINES = ["claude", "codex"]
RUN_TIMEOUT = 600


def comments(node: Node, issue_id: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/issues/{issue_id}/comments", node), "列评论")


def recovery_comments(node: Node, issue_id: str) -> list[dict[str, Any]]:
    return [c for c in comments(node, issue_id)
            if c["author_type"] == "system" and c["type"] == "progress_update" and c["source_run_id"]]


@pytest.mark.case("W-125")
@pytest.mark.parametrize("engine", ENGINES)
def test_member_final_failure_wakes_leader(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made):
        lead = new_employee(me, sid, made, access="space", engine=engine)
        worker = new_employee(me, sid, made, access="space", engine=engine)
        # 成员的运行由 leader 的评论 @ 起来：评论原文带上成员的假模型脚本，成员第一步就报错，这次运行最终失败
        worker_script = fake({"error": "acc: deliberate failure"})
        leader_script = fake(
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content":
                f"[@{worker['name']}](mention://employee/{worker['id']}) {worker_script}"}},
            {"text": "delegated to the worker"})
        sq = new_squad(me, sid, lead["id"], instructions=leader_script)
        must(team("POST", f"/squads/{sq['id']}/members", me, {"member_type": "employee", "member_id": worker["id"],
                                                             "role": "does all the work"}), "加成员")
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("issue"), "assignee_type": "squad", "assignee_id": sq["id"],
            "description": "Write a one-line summary of what a squad is as a comment on this issue."}), "建任务")
        iid = issue["id"]
        try:
            deadline = time.time() + RUN_TIMEOUT
            seen: list[dict[str, Any]] = []
            signals: list[dict[str, Any]] = []
            woken: list[dict[str, Any]] = []
            while time.time() < deadline:
                seen = runs(me, iid)
                signals = recovery_comments(me, iid)
                woken = [r for r in seen
                         if r["employee_id"] == lead["id"] and r["trigger_source"] == "delegated_failure"]
                if signals and woken:
                    break
                time.sleep(5)
            else:
                raise AssertionError(f"{RUN_TIMEOUT}s 内没等到回传评论和 leader 的恢复运行: {seen!r:.1200}")
            failed = {r["id"]: r for r in seen if r["employee_id"] == worker["id"] and r["status"] == "failed"}
            # 每条回传评论指向成员一次最终失败的运行，同一失败只有一条
            sources = [c["source_run_id"] for c in signals]
            assert len(sources) == len(set(sources)) and set(sources) <= set(failed), f"{signals!r:.800}"
            first = signals[0]
            bad = failed[first["source_run_id"]]
            assert bad["delegated_from_run_id"], f"成员的运行没记派活的那次运行: {bad!r:.400}"
            assert bad["trigger_source"] == "mention", f"成员不是被 leader @ 起来的: {bad!r:.400}"
            assert first["author_id"] == "" and first["content"].startswith(
                f"Delegated task `{bad['id']}` ended in a final failure"), f"{first!r:.600}"
            assert f"Source coordinator task: `{bad['delegated_from_run_id']}`" in first["content"]
            rec = next(r for r in woken if r["trigger_comment_id"] == first["id"])
            assert rec["delegated_from_run_id"] == bad["id"], f"{rec!r:.400}"
            assert rec["is_leader"] and rec["squad_id"] == sq["id"], f"{rec!r:.400}"
            # 同一失败只叫醒 leader 一次
            assert len([r for r in woken if r["delegated_from_run_id"] == bad["id"]]) == 1
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-126")
@pytest.mark.parametrize("engine", ENGINES)
def test_human_assigned_failure_is_not_handed_back(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made):
        worker = new_employee(me, sid, made, access="space", engine=engine, instructions=TEAM_FAKE_PRELUDE)
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("issue"), "assignee_type": "employee", "assignee_id": worker["id"],
            "description": fake({"error": "acc: deliberate failure"})}), "建任务")
        iid = issue["id"]
        try:
            deadline = time.time() + 300
            seen: list[dict[str, Any]] = []
            while time.time() < deadline:
                seen = runs(me, iid)
                if seen and not any(r["status"] in UNFINISHED for r in seen):
                    break
                time.sleep(5)
            else:
                raise AssertionError(f"300s 内运行没结束: {seen!r:.800}")
            assert all(r["status"] == "failed" and r["delegated_from_run_id"] is None for r in seen), f"{seen!r:.800}"
            assert recovery_comments(me, iid) == []
            assert not [r for r in seen if r["trigger_source"] == "delegated_failure"]
        finally:
            stop_all(me, iid)
