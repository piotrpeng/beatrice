"""Team · 追加（ADR-0026、ADR-0032、ADR-0036）：W-110（运行结束没人推 → 纠偏一次 → 上报）、W-160（目标走一遍：
拆任务、负责人验收任务、交审计、独立评估判达成，人一次都不点；再把班子发布成团队模板装进另一个团队空间）。
[双]：Claude、Codex 各跑。

只经控制面 /team/v1 对外接口；数字员工在节点上真跑。说明写得很死，让模型每一步只做一件可核对的事。
"""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

import pytest

from lab import ASSIGNED_ISSUE, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, delete_operator, fake
from test_team_employees import lab_model, new_employee, space_with_employees
from test_team_spaces import listen
from test_team_templates import create_all
from test_team_tools import ENGINES, comments, must, new_issue, runs, team

TERMINAL = ("completed", "failed", "cancelled")
STEP_TIMEOUT = 900


def wait_for(what: str, probe: Callable[[], Any], timeout: float = STEP_TIMEOUT) -> Any:
    deadline, last = time.time() + timeout, None
    while time.time() < deadline:
        last = probe()
        if last:
            return last
        time.sleep(5)
    raise AssertionError(f"{timeout:.0f}s 内没等到：{what}")


def when(get: Callable[[], Any], ok: Callable[[Any], bool]) -> Callable[[], Any]:
    """wait_for 的探针：取一次值，满足条件就返回它。"""
    def probe() -> Any:
        value = get()
        return value if ok(value) else None
    return probe


def inbox_types(node: Node, sid: str) -> list[str]:
    return [i["type"] for i in must(team("GET", f"/spaces/{sid}/inbox", node), "列收件箱")["items"]]


# ---------------------------------------------------------------------------
# W-110：运行结束没人推
# ---------------------------------------------------------------------------


@pytest.mark.case("W-110")
@pytest.mark.parametrize("engine", ENGINES)
def test_run_without_next_step_is_corrected_once_then_escalated(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made), listen(me) as tap:
        emp = new_employee(me, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        # 每次运行只评论一句 noted，不改状态、不加唤醒，于是纠偏一次后上报
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content": "noted"}},
            {"text": "noted"}))

        def two_runs_done() -> list[dict[str, Any]] | None:
            seen = runs(me, issue["id"])
            return seen if len(seen) >= 2 and all(r["status"] in TERMINAL for r in seen) else None

        seen = wait_for("首轮运行和一次纠偏运行都结束", two_runs_done)
        first, correction = seen[-1], seen[-2]
        assert first["status"] == "completed", f"首轮没成功: {first!r:.400}"
        assert correction["trigger_source"] == "handoff" and correction["handoff_source_run_id"] == first["id"], \
            f"第二次运行不是对首轮的纠偏: {correction!r:.400}"
        time.sleep(20)  # 纠偏只有一次：不会再排第三次
        assert len(runs(me, issue["id"])) == 2
        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["status"] == "todo"  # 从不改状态
        system = [c for c in comments(me, issue["id"]) if c["author_type"] == "system" and "stuck" in c["content"]]
        assert len(system) == 1, f"没有恰好一条上报评论: {comments(me, issue['id'])!r:.600}"
        # 看推来的通知：收件箱列表一个任务只给最新一条，上报评论的通知会盖住它
        items = [e["payload"]["item"] for e in tap.events() if e["type"] == "inbox:new"
                 and e["payload"]["item"]["type"] == "handoff_stalled" and e["payload"]["item"]["issue_id"] == issue["id"]]
        assert len(items) == 1 and items[0]["severity"] == "action_required", f"{items!r:.400}"


# ---------------------------------------------------------------------------
# W-160：目标走一遍长期推进 + 发布团队模板
# ---------------------------------------------------------------------------


def goal(node: Node, gid: str) -> dict[str, Any]:
    return must(team("GET", f"/goals/{gid}", node), "读目标")


def evaluation_run(node: Node, sid: str, g: dict[str, Any]) -> dict[str, Any]:
    """最近一次评估的那次运行：负责人那名员工、目标运行、触发摘要以 evaluate: 开头，不是干活那一轮的运行。"""
    run_id = g["evaluation"]["run_id"]
    run = next((r for r in must(team("GET", f"/spaces/{sid}/runs?limit=500", node), "列运行") if r["id"] == run_id), None)
    assert run is not None, f"运行列表里没有评估运行 {run_id}"
    assert (run["kind"], run["goal_id"]) == ("goal", g["id"]) and run["trigger_summary"].startswith("evaluate:"), \
        f"{run!r:.400}"
    assert run_id not in {i["run_id"] for i in g["iterations"]}, "评估用的是干活那一轮的运行"
    return run


def assert_achieved_by_evaluation(node: Node, sid: str, g: dict[str, Any]) -> None:
    """目标是评估判达成的：交过审计、评估 met 且逐条满足、达成记在系统名下、提出人收到达成通知、没有待人验收那一套。"""
    assert g["status"] == "achieved", g["status"]
    events = [u["event"] for u in g["updates"] if u["event"] in ("submitted", "achieved")]
    assert "submitted" in events and events[-1] == "achieved", events
    achieved = [u for u in g["updates"] if u["event"] == "achieved"][-1]
    ev = g["evaluation"]
    assert ev["verdict"] == "met" and ev["items"] and all(i["met"] and i["evidence"].strip() for i in ev["items"]), \
        f"{ev!r:.800}"
    assert (achieved["author_type"], achieved["run_id"]) == ("system", ev["run_id"]), achieved
    assert g["evaluated"] == {"met": len(ev["items"]), "total": len(ev["items"])}, g["evaluated"]
    evaluation_run(node, sid, g)
    types = inbox_types(node, sid)
    assert "goal_achieved" in types, types
    assert not {"goal_verified", "goal_verifier_proposed", "merge_approval"} & set(types), types


@pytest.mark.case("W-160")
@pytest.mark.weekly
@pytest.mark.slow(5400)
@pytest.mark.parametrize("engine", ENGINES)
def test_goal_long_running_flow_then_publish_as_template(cp: Cp, me: Node, engine: str) -> None:
    tag = acc_name("w160")
    task_title = f"acc-task-{tag}"
    installed: list[str] = []
    with space_with_employees(cp, me) as (sid, made), space_with_employees(cp, me) as (sid2, _):
        leader = new_employee(me, sid, made, engine=engine, access="space")
        member = new_employee(me, sid, made, engine=engine, access="space")
        squad = must(team("POST", f"/spaces/{sid}/squads", me, {"name": acc_name("squad"), "leader_id": leader["id"]}),
                     "建小队")
        must(team("POST", f"/squads/{squad['id']}/members", me,
                  {"member_type": "employee", "member_id": member["id"], "role": "worker"}), "加小队成员")
        rules = (
            "This is an acceptance test with exact steps. Follow them literally and do nothing else.\n"
            "- In the first iteration: create exactly one issue titled "
            f"`{task_title}` assigned to employee id `{member['id']}` with the description `Post one comment saying "
            "ok, then set this issue to in_review.`; add one milestone titled `acc-ship` with `goal_ledger_update` "
            "and end the run.\n"
            f"- In later iterations: if `{task_title}` is `in_review`, set it to `done`. When the issue is done, mark "
            "milestone `acc-ship` done, do your completion audit and call `goal_submit` with it. Always end with one "
            "`goal_ledger_update`. Never create other issues.")
        done_when = (f"The issue `{task_title}` under this goal has status `done` and has a comment saying `ok` "
                     "from the employee it was assigned to.")
        g = must(team("POST", f"/spaces/{sid}/goals", me, {
            "title": f"acc-goal-{tag}", "description": rules, "done_when": done_when,
            "scope": "acc-scope: issues of this team space only", "stop_if": "acc-stop-if: any project code must change",
            "owner_type": "squad", "owner_id": squad["id"], "token_budget": 50_000_000}), "建目标")
        gid = g["id"]
        assert g["status"] == "running" and g["proposer_id"] == me.login["user"]["id"]

        # 1. 开工：leader 拆出一个任务，任务树里看得到
        g = wait_for("leader 拆出任务", when(lambda: goal(me, gid), lambda x: any(
            i["title"] == task_title for i in x["issues"])))
        task = next(i for i in g["issues"] if i["title"] == task_title)
        assert (task["creator_type"], task["creator_id"]) == ("employee", leader["id"])
        assert task["assignee_id"] == member["id"] and task["goal"]["id"] == gid

        # 2. 成员交付 → leader 验收任务、交审计 → 独立评估判达成；人一次都不用点
        g = wait_for("评估判目标达成", when(lambda: goal(me, gid), lambda x: x["status"] == "achieved"), timeout=3600)
        task = next(i for i in g["issues"] if i["title"] == task_title)
        assert task["status"] == "done", f"任务没被 leader 验收: {task['status']}"
        assert [m["status"] for m in g["ledger"]["milestones"]] == ["done"], g["ledger"]["milestones"]
        assert g["iteration_count"] >= 2
        assert_achieved_by_evaluation(me, sid, g)
        assert evaluation_run(me, sid, g)["employee_id"] == leader["id"], "评估不是用负责小队 leader 跑的"

        # 3. 把这套班子发布成团队模板，装进另一个团队空间
        tpl = must(team("POST", f"/spaces/{sid}/templates", me, {
            "name": acc_name("tpl"), "description": "W-160",
            "employee_ids": [leader["id"], member["id"]], "squad_ids": [squad["id"]],
        }), "发布模板")
        template_id = tpl["id"]
        try:
            preview = must(team("POST", f"/templates/{template_id}/preview", me, {"space_id": sid2}), "预览")["items"]
            assert {i["kind"] for i in preview} == {"employee", "squad"}
            result = must(team("POST", f"/templates/{template_id}/install", me, {
                "space_id": sid2, "items": create_all(preview, engine, lab_model(me, sid2, engine))}), "安装")
            created = result["created"]
            installed = [e["id"] for e in created["employees"]]
            assert len(installed) == 2 and len(created["squads"]) == 1
            for emp_id in installed:
                emp = must(team("GET", f"/employees/{emp_id}", me), "读装出来的员工")
                assert emp["owner_id"] == me.login["user"]["id"] and emp["engine"] == engine
            goals2 = must(team("GET", f"/spaces/{sid2}/goals", me), "列另一个空间的目标")
            assert goals2 == []
        finally:
            usernames = [must(team("GET", f"/employees/{e}", me), "读员工")["username"] for e in installed]
            must(team("POST", f"/templates/{template_id}/withdraw", me), "撤回模板")
            for name in usernames:
                delete_operator(cp, name)
