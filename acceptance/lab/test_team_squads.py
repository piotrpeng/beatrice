"""Team · 小队：W-50 ~ W-52。只经控制面 /team/v1 对外接口。

W-50、W-51 只看接口的结果，触发出来的运行断言完立刻停掉；W-52 让 leader 和成员在节点上真跑（[双]，模型回话是假的）。
"""

from __future__ import annotations

import time
from typing import Any

import pytest

from lab import ASSIGNED_ISSUE, HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, fake
from test_team_employees import add_member, must, new_employee, space_with_employees, team

UNFINISHED = ("deferred", "queued", "dispatched", "running", "waiting_local_directory")
TERMINAL = ("completed", "failed", "cancelled")
RUN_TIMEOUT = 600


def new_squad(node: Node, sid: str, leader: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/squads", node, {"name": acc_name("squad"), "leader_id": leader, **body}),
                "建小队")


def runs(node: Node, issue_id: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/issues/{issue_id}/runs", node), "列运行")


def stop_all(node: Node, issue_id: str) -> None:
    for run in runs(node, issue_id):
        if run["status"] in UNFINISHED:
            must(team("POST", f"/runs/{run['id']}/cancel", node), "停止运行")


@pytest.mark.case("W-50")
def test_squad_permissions_and_leader_rules(cp: Cp, me: Node, tmp_account) -> None:
    acct, other_acct = tmp_account(), tmp_account()
    member, other = acct.login(), other_acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        add_member(me, sid, other_acct.user_id)
        open_ = new_employee(me, sid, made, access="space")["id"]
        private = new_employee(me, sid, made, access="private")["id"]
        # 成员用自己调用不了的数字员工当 leader → 403；用整个团队空间可调用的 → 建成，leader 自动成为成员
        r = team("POST", f"/spaces/{sid}/squads", member, {"name": acc_name("squad"), "leader_id": private})
        assert (r.status, r.code) == (403, "team_squad_employee_forbidden"), r.body
        sq = new_squad(member, sid, open_)
        members = must(team("GET", f"/squads/{sq['id']}/members", member), "列成员")
        assert [(x["member_type"], x["member_id"], x["role"]) for x in members] == [("employee", open_, "leader")]
        # 另一个普通成员改不了别人建的小队
        assert team("PATCH", f"/squads/{sq['id']}", other, {"name": "acc-hack"}).status == 403
        # 不能直接移除 leader；换 leader 后新 leader 自动加入
        r = team("DELETE", f"/squads/{sq['id']}/members/employee/{open_}", member)
        assert (r.status, r.code) == (400, "team_squad_remove_leader"), r.body
        second = new_employee(me, sid, made, access="space")["id"]
        assert must(team("PATCH", f"/squads/{sq['id']}", member, {"leader_id": second}), "换 leader")["leader_id"] == second
        ids = [x["member_id"] for x in must(team("GET", f"/squads/{sq['id']}/members", member), "列成员")]
        assert ids[0] == second and open_ in ids
        # 无权调用 leader 的人不能把任务分配给小队
        owned = new_squad(me, sid, private)
        r = team("POST", f"/spaces/{sid}/issues", member, {"title": "acc-x", "assignee_type": "squad",
                                                           "assignee_id": owned["id"]})
        assert (r.status, r.code) == (403, "team_invoke_forbidden"), r.body


@pytest.mark.case("W-51")
def test_assign_runs_leader_and_archive_hands_back(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        lead = new_employee(me, sid, made, access="space")["id"]
        sq = new_squad(me, sid, lead)
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-squad", "assignee_type": "squad",
                                                                "assignee_id": sq["id"]}), "建任务")
        try:
            assert [(o["target_type"], o["status"]) for o in issue["trigger_outcomes"]] == [("squad", "queued")]
            assert [r["employee_id"] for r in runs(me, issue["id"])] == [lead]
        finally:
            stop_all(me, issue["id"])
        before = len(runs(me, issue["id"]))
        archived = must(team("DELETE", f"/squads/{sq['id']}", me), "归档小队")
        assert archived["archived_at"]
        got = must(team("GET", f"/issues/{issue['id']}", me), "读任务")
        assert (got["assignee_type"], got["assignee_id"]) == ("employee", lead)
        assert len(runs(me, issue["id"])) == before, "归档转交不该触发运行"
        assert sq["id"] not in [s["id"] for s in must(team("GET", f"/spaces/{sid}/squads", me), "列小队")]
        r = team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-y", "assignee_type": "squad",
                                                       "assignee_id": sq["id"]})
        assert r.status == 400


@pytest.mark.case("W-52")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_leader_delegates_and_is_woken_by_member(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w52")
    with space_with_employees(cp, me) as (sid, made):
        # leader 要先读任务（挂开场脚本）；成员由 @ 它的评论触发，评论原文进提示词，不挂（否则会读到 leader 的脚本）
        # 成员的脚本放在它的指令里（每次运行都带）；leader 的脚本是 @ 成员的评论（脚本不嵌套，嵌套会被解成内层那段）
        # 成员这一轮由评论叫起，收尾的话就是挂在那条评论下的回复
        worker_script = fake({"text": f"delivered {secret}"})
        lead = new_employee(me, sid, made, access="space", engine=engine, instructions=TEAM_FAKE_PRELUDE)
        worker = new_employee(me, sid, made, access="space", engine=engine, instructions=worker_script)
        sq = new_squad(me, sid, lead["id"], instructions=f"Delegate every issue to {worker['name']}.")
        must(team("POST", f"/squads/{sq['id']}/members", me, {"member_type": "employee", "member_id": worker["id"],
                                                             "role": "does all the work"}), "加成员")
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("issue"), "assignee_type": "squad", "assignee_id": sq["id"],
            # leader 第一轮：@ 成员派活、记一次评估；被成员唤醒的第二轮续接同一会话，接着脚本往下：再记一次评估、交给人看
            "description": fake({"tool": "issue_comment_add", "input": {
                "issue_id": ASSIGNED_ISSUE,
                "content": f"[@{worker['name']}](mention://employee/{worker['id']}) Please deliver."}},
                {"tool": "squad_activity", "input": {"issue_id": ASSIGNED_ISSUE, "outcome": "action", "reason": "acc delegated"}},
                {"text": "delegated"},
                {"tool": "squad_activity", "input": {"issue_id": ASSIGNED_ISSUE, "outcome": "action", "reason": "acc accepted"}},
                HAND_IN, {"text": "accepted"})}), "建任务")
        iid = issue["id"]
        try:
            deadline = time.time() + RUN_TIMEOUT
            seen: list[dict[str, Any]] = []
            while time.time() < deadline:
                seen = runs(me, iid)
                by = [(r["employee_id"], r["status"]) for r in seen]
                # leader 派活 → 成员跑完发评论 → leader 被再次唤醒并跑完
                leader_done = [r for r in seen if r["employee_id"] == lead["id"] and r["status"] in TERMINAL]
                worker_done = [r for r in seen if r["employee_id"] == worker["id"] and r["status"] in TERMINAL]
                if len(leader_done) >= 2 and worker_done and not any(s in UNFINISHED for _, s in by):
                    break
                time.sleep(5)
            else:
                raise AssertionError(f"{RUN_TIMEOUT}s 内没走完 leader→成员→leader: {seen!r:.800}")
            worker_runs = [r for r in seen if r["employee_id"] == worker["id"]]
            assert worker_runs[-1]["trigger_source"] == "mention", f"成员不是被 leader @ 起来的: {worker_runs!r:.400}"
            leader_runs = [r for r in seen if r["employee_id"] == lead["id"]]
            assert all(r["is_leader"] and r["squad_id"] == sq["id"] for r in leader_runs), f"{leader_runs!r:.400}"
            entries = must(team("GET", f"/issues/{iid}/timeline", me), "读时间线")["entries"]
            evals = [e for e in entries if e["type"] == "activity" and e["action"] == "squad_leader_evaluated"]
            assert evals and all(e["actor_id"] == lead["id"] for e in evals), f"没有 leader 的评估记录: {entries!r:.800}"
            texts = [c["content"] for c in must(team("GET", f"/issues/{iid}/comments", me), "列评论")
                     if c["author_id"] == worker["id"]]
            assert any(secret in t for t in texts), f"成员没交付暗号评论: {texts!r:.400}"
        finally:
            stop_all(me, iid)
