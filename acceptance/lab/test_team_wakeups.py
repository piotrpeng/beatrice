"""Team · 事件唤醒：W-65 ~ W-67、W-94。只经控制面 /team/v1 对外接口；调度器每 30 秒一轮，等触发最多两分钟。

唤醒起的运行会被 lab 节点领走真跑；快档用例断言完立刻停掉。
"""

from __future__ import annotations

import time
from datetime import datetime, timedelta, timezone
from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import add_member, must, new_employee, space_with_employees, team

UNFINISHED = ("deferred", "queued", "dispatched", "running", "waiting_local_directory")


def new_issue(node: Node, sid: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/issues", node, {"title": acc_name("issue"), **body}), "建任务")


def wake(node: Node, issue_id: str, emp: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/issues/{issue_id}/wakeups", node,
                     {"employee_id": emp, "instruction": "acc check", **body}), "建唤醒")


def rules(node: Node, issue_id: str) -> dict[str, dict[str, Any]]:
    return {w["id"]: w for w in must(team("GET", f"/issues/{issue_id}/wakeups", node), "列唤醒")}


def wakeup_runs(node: Node, issue_id: str) -> list[dict[str, Any]]:
    return [r for r in must(team("GET", f"/issues/{issue_id}/runs", node), "列运行") if r["trigger_source"] == "wakeup"]


def stop_all(node: Node, issue_id: str) -> None:
    for run in must(team("GET", f"/issues/{issue_id}/runs", node), "列运行"):
        if run["status"] in UNFINISHED:
            must(team("POST", f"/runs/{run['id']}/cancel", node), "停止运行")


def until(pred: Any, what: str, timeout: float = 120) -> Any:
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = pred()
        if value:
            return value
        time.sleep(3)
    raise AssertionError(f"{timeout:.0f} 秒内没等到：{what}")


@pytest.mark.case("W-65")
def test_timed_wakeup_starts_an_ordinary_run_once(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        iid = new_issue(me, sid)["id"]
        try:
            w = wake(me, iid, emp, kind="at", after_seconds=60)
            assert (w["enabled"], w["mode"], w["source"], w["revision"]) == (True, "once", "member", 1)
            assert w["next_fire_at"]
            (run,) = until(lambda: wakeup_runs(me, iid), "到点后起一次唤醒运行")
            assert run["employee_id"] == emp
            got = until(lambda: (r := rules(me, iid)[w["id"]]) and r["last_run_id"] and r, "规则记下这次运行")
            assert (got["enabled"], got["disabled_at"], got["last_run_id"], got["fire_count"]) == (False, None, run["id"], 1)
            timeline = must(team("GET", f"/issues/{iid}/timeline", me), "读时间线")
            entries = timeline["entries"] if isinstance(timeline, dict) else timeline
            actions = [e.get("action") for e in entries]
            assert "wakeup_created" in actions and "wakeup_triggered" in actions
            stop_all(me, iid)
            # 已触发的一次性：不带 rearm 重新打开被拒；带 rearm 和未来时间 → 修订 +1、重新开启
            assert team("POST", f"/issues/{iid}/wakeups/{w['id']}/enable", me, {"revision": 1}).status == 400
            at = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
            again = must(team("POST", f"/issues/{iid}/wakeups/{w['id']}/enable", me,
                              {"revision": 1, "rearm": True, "at": at}), "重新设置时间")
            assert (again["enabled"], again["revision"], again["last_run_id"]) == (True, 2, None)
            must(team("DELETE", f"/issues/{iid}/wakeups/{w['id']}", me), "删唤醒")
            assert rules(me, iid) == {}
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-66")
def test_condition_wakeup_trigger_now_and_closing_issue(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        iid = new_issue(me, sid)["id"]
        try:
            cond = wake(me, iid, emp, condition={"type": "issue_field", "field": "status", "value": "in_review"})
            assert cond["kind"] == "event" and cond["event_types"] == ["issue.status_changed"]
            must(team("PATCH", f"/issues/{iid}", me, {"status": "in_review"}), "改状态")
            (run,) = until(lambda: wakeup_runs(me, iid), "状态变成 in_review 后起一次唤醒运行")
            history = must(team("GET", f"/issues/{iid}/wakeups/{cond['id']}/runs", me), "触发记录")
            assert history[0]["id"] == run["id"] and "condition.met" in history[0]["triggers"]
            stop_all(me, iid)
            # 立即唤醒：马上排一次运行；改指令带错的旧指令 → 409
            every = wake(me, iid, emp, kind="every", interval_seconds=3600)
            must(team("POST", f"/issues/{iid}/wakeups/{every['id']}/trigger", me), "立即唤醒")
            assert len(until(lambda: len(wakeup_runs(me, iid)) >= 2 and wakeup_runs(me, iid), "立即唤醒起运行")) == 2
            stale = team("PATCH", f"/issues/{iid}/wakeups/{every['id']}/instruction", me,
                         {"instruction": "acc new", "expected_instruction": "stale", "revision": every["revision"]})
            assert stale.status == 409
            stop_all(me, iid)
            # 任务关闭：全部规则停用、没开始的唤醒运行被取消；重开不自动恢复
            must(team("PATCH", f"/issues/{iid}", me, {"status": "done"}), "关任务")
            assert all(not r["enabled"] and r["disabled_at"] for r in rules(me, iid).values())
            must(team("PATCH", f"/issues/{iid}", me, {"status": "todo"}), "重开任务")
            assert not rules(me, iid)[every["id"]]["enabled"]
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-67")
def test_validation_access_inventory_and_system_rule(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    outsider = tmp_account().login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, access="space")["id"]
        private = new_employee(me, sid, made, access="private")["id"]
        parent = new_issue(me, sid, assignee_type="employee", assignee_id=emp, suppress_run=True)["id"]
        child = new_issue(me, sid, parent_id=parent, stage=1, suppress_run=True)["id"]
        try:
            for body in ({"kind": "at", "after_seconds": 60, "expires_in_seconds": 600},
                         {"kind": "every", "interval_seconds": 30},
                         {"kind": "cron", "cron_expression": "61 * * * *"},
                         {"kind": "event", "event_types": ["issue.created"]}):
                r = team("POST", f"/issues/{child}/wakeups", me, {"employee_id": emp, "instruction": "x", **body})
                assert r.status == 400, body
            r = team("POST", f"/issues/{child}/wakeups", member,
                     {"employee_id": private, "instruction": "x", "kind": "at", "after_seconds": 600})
            assert r.status == 403
            assert team("GET", f"/issues/{child}/wakeups", outsider).status == 404
            w = wake(member, child, emp, event_types=["comment.created"], mode="continuous")
            assert w["max_fires"] == 20 and w["created_by"] == acct.user_id
            assert team("POST", f"/issues/{child}/wakeups/{w['id']}/disable", me).status == 200  # 空间 owner 能管
            ended = wake(me, child, emp, kind="at", after_seconds=3600)
            inv = must(team("GET", f"/spaces/{sid}/wakeups?scope=active", me), "空间唤醒清单")
            assert [r["id"] for r in inv["wakeups"]] == [ended["id"]]
            assert inv["counts"]["ended"] >= 1 and "instruction" not in inv["wakeups"][0]
            # 系统规则：单任务关掉后子任务结束不唤醒负责人
            sysrule = must(team("PUT", f"/issues/{parent}/system-wakeups/child_done", me,
                                {"enabled": False, "instruction": "acc merge"}), "关系统规则")
            assert (sysrule["enabled"], sysrule["customized"]) == (False, True)
            must(team("PATCH", f"/issues/{child}", me, {"status": "done"}), "关子任务")
            time.sleep(2)
            runs = must(team("GET", f"/issues/{parent}/runs", me), "列父任务运行")
            assert [r for r in runs if r["trigger_source"] == "child_done"] == []
            assert team("POST", f"/issues/{parent}/wakeups/{sysrule['id']}/disable", me).status == 403
        finally:
            stop_all(me, parent)
            stop_all(me, child)


@pytest.mark.case("W-94")
def test_metadata_and_task_events_wake_like_multica(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        iid = new_issue(me, sid)["id"]
        try:
            # 运行事件照 Multica 叫 task.*
            assert team("POST", f"/issues/{iid}/wakeups", me,
                        {"employee_id": emp, "instruction": "acc", "event_types": ["run.completed"]}).status == 400
            ends = ["task.completed", "task.failed", "task.cancelled"]
            ended = wake(me, iid, emp, event_types=ends)
            meta = wake(me, iid, emp, event_types=["issue.metadata_changed"])
            got = must(team("PUT", f"/issues/{iid}/metadata/acc_pr", me, {"value": 7}), "写 metadata")
            assert got["metadata"] == {"acc_pr": 7}
            again = must(team("PUT", f"/issues/{iid}/metadata/acc_pr", me, {"value": 7}), "再写同一个值")
            assert again["issue_revision"] == got["issue_revision"]  # 值没变不算一次改动
            assert must(team("GET", f"/issues/{iid}", me), "读任务")["metadata"] == {"acc_pr": 7}
            assert team("PUT", f"/issues/{iid}/metadata/acc_pr", me, {"value": {"x": 1}}).status == 400
            (run,) = until(lambda: wakeup_runs(me, iid), "metadata 变了起一次唤醒运行")
            history = must(team("GET", f"/issues/{iid}/wakeups/{meta['id']}/runs", me), "metadata 规则的触发记录")
            assert history[0]["id"] == run["id"] and "issue.metadata_changed" in history[0]["triggers"]
            stop_all(me, iid)
            # 那次运行结束（被停掉或跑完）→ 订阅 task.* 的规则再起一次
            until(lambda: len(wakeup_runs(me, iid)) >= 2, "运行结束后订阅 task.* 的规则起运行")
            history = must(team("GET", f"/issues/{iid}/wakeups/{ended['id']}/runs", me), "task.* 规则的触发记录")
            assert history and set(history[0]["triggers"]) <= set(ends), history
            must(team("DELETE", f"/issues/{iid}/metadata/acc_pr", me), "删 metadata")
            assert must(team("GET", f"/issues/{iid}/metadata", me), "读 metadata")["metadata"] == {}
        finally:
            stop_all(me, iid)

@pytest.mark.case("W-1046")
def test_squad_leader_wakeup_run_carries_leader_identity(cp: Cp, me: Node) -> None:
    """照 Multica #9427：任务负责人是小队、唤醒的员工是 leader、小队未归档 → 运行带 leader 身份；归档后不带。"""
    with space_with_employees(cp, me) as (sid, made):
        leader = new_employee(me, sid, made, access="space")["id"]
        member = new_employee(me, sid, made, access="space")["id"]
        iid = new_issue(me, sid)["id"]
        sq = must(team("POST", f"/spaces/{sid}/squads", me, {"name": acc_name("squad"), "leader_id": leader}),
                  "建小队")["id"]
        try:
            wake(me, iid, leader, kind="at", after_seconds=60)
            wake(me, iid, member, kind="at", after_seconds=60)
            must(team("PATCH", f"/issues/{iid}", me, {"assignee_type": "squad", "assignee_id": sq}), "分给小队")
            stop_all(me, iid)  # 分给小队会先排一次 leader 的运行，先停掉，免得唤醒并进它里面
            by_emp = until(lambda: {r["employee_id"]: r for r in wakeup_runs(me, iid)}
                           if len(wakeup_runs(me, iid)) >= 2 else None, "两条唤醒运行", timeout=240)
            assert (by_emp[leader]["is_leader"], by_emp[leader]["squad_id"]) == (True, sq)
            assert (by_emp[member]["is_leader"], by_emp[member]["squad_id"]) == (False, None)
            stop_all(me, iid)
            must(team("DELETE", f"/squads/{sq}", me), "归档小队")  # 归档后负责人回到队长本人
            before = {r["id"] for r in wakeup_runs(me, iid)}
            wake(me, iid, leader, kind="at", after_seconds=60)
            (fresh,) = until(lambda: [r for r in wakeup_runs(me, iid) if r["id"] not in before] or None,
                             "归档后的唤醒运行", timeout=240)
            assert (fresh["is_leader"], fresh["squad_id"]) == (False, None)
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-1047")
def test_other_issue_blocked_condition_fires_only_on_blocked(cp: Cp, me: Node) -> None:
    """照 Multica #9553：「另一任务到 blocked」只认阻塞，待验收不触发；非法状态 400。"""
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        iid = new_issue(me, sid)["id"]
        other = new_issue(me, sid)["id"]
        try:
            bad = team("POST", f"/issues/{iid}/wakeups", me, {"employee_id": emp, "instruction": "acc check",
                                                              "condition": {"type": "other_issue", "issue_id": other,
                                                                            "state": "in_progress"}})
            assert bad.status == 400, bad.body
            cond = wake(me, iid, emp, condition={"type": "other_issue", "issue_id": other, "state": "blocked"})
            assert cond["condition"]["state"] == "blocked"
            must(team("PATCH", f"/issues/{other}", me, {"status": "in_review"}), "改待验收")
            time.sleep(70)  # 调度器约 30 秒一轮，等过一轮
            assert wakeup_runs(me, iid) == [], "待验收不该唤醒"
            must(team("PATCH", f"/issues/{other}", me, {"status": "blocked"}), "改阻塞")
            (run,) = until(lambda: wakeup_runs(me, iid), "阻塞后起一次唤醒运行")
            history = must(team("GET", f"/issues/{iid}/wakeups/{cond['id']}/runs", me), "触发记录")
            assert history[0]["id"] == run["id"] and "condition.met" in history[0]["triggers"]
            stop_all(me, iid)
        finally:
            stop_all(me, iid)
