"""Team · 触发与路由：W-37 ~ W-42。只经控制面 /team/v1 对外接口。

触发出来的运行会被 lab 节点领走真跑（模型回话是假的）；快档用例断言完立刻停掉，W-42、W-1039 要让运行一直跑着。
"""

from __future__ import annotations

import time
from typing import Any

import pytest

from lab import HAND_IN, REPLY_PARENT, TEAM_FAKE_PRELUDE, Cp, Node, fake, acc_name
from test_team_employees import add_member, must, new_employee, space_with_employees, team

UNFINISHED = ("deferred", "queued", "dispatched", "running", "waiting_local_directory")


def m(kind: str, ident: str) -> str:
    return f"[@acc](mention://{kind}/{ident})"


def new_issue(node: Node, sid: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/issues", node, {"title": acc_name("issue"), **body}), "建任务")


def patch(node: Node, issue_id: str, **body: Any) -> dict[str, Any]:
    return must(team("PATCH", f"/issues/{issue_id}", node, body), "改任务")


def comment(node: Node, issue_id: str, content: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/issues/{issue_id}/comments", node, {"content": content, **body}), "发评论")


def runs(node: Node, issue_id: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/issues/{issue_id}/runs", node), "列运行")


def stop_all(node: Node, issue_id: str) -> None:
    for run in runs(node, issue_id):
        if run["status"] in UNFINISHED:
            must(team("POST", f"/runs/{run['id']}/cancel", node), "停止运行")


def targets(outcomes: list[dict[str, Any]]) -> list[tuple[str, str]]:
    # deferred = 同一员工在这个任务上正有运行在跑，新的排在它后面；lab 节点会马上领走前一条，
    # 两种结果都表示「会跑」，用例不区分
    return [(o["target_id"], "queued" if o["status"] == "deferred" else o["status"]) for o in outcomes]


def preview_comment(node: Node, issue_id: str, content: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/issues/{issue_id}/comments/trigger-preview", node, {"content": content, **body}),
                "评论触发预览")


@pytest.mark.case("W-37")
def test_assignment_backlog_and_dont_start_yet(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        a = new_issue(me, sid, assignee_type="employee", assignee_id=emp)
        try:
            assert targets(a["trigger_outcomes"]) == [(emp, "queued")]
            assert [(r["employee_id"], r["trigger_source"]) for r in runs(me, a["id"])] == [(emp, "assign")]
        finally:
            stop_all(me, a["id"])
        b = new_issue(me, sid, assignee_type="employee", assignee_id=emp, status="backlog")
        assert b["trigger_outcomes"] == [{"target_type": "employee", "target_id": emp, "status": "deferred",
                                          "reason_code": "issue_in_backlog"}]
        assert runs(me, b["id"]) == []
        assert patch(me, b["id"], status="todo", suppress_run=True)["trigger_outcomes"] == [
            {"target_type": "employee", "target_id": emp, "status": "deferred", "reason_code": "run_suppressed"}]
        assert runs(me, b["id"]) == []
        c = new_issue(me, sid, assignee_type="employee", assignee_id=emp, status="backlog")
        try:
            assert targets(patch(me, c["id"], status="todo")["trigger_outcomes"]) == [(emp, "queued")]
            assert [r["trigger_source"] for r in runs(me, c["id"])] == ["status"]
        finally:
            stop_all(me, c["id"])
        owner = next(x["user_id"] for x in must(team("GET", f"/spaces/{sid}/members", me), "列成员"))
        d = new_issue(me, sid, assignee_type="member", assignee_id=owner)
        assert d["trigger_outcomes"] == [] and runs(me, d["id"]) == []


@pytest.mark.case("W-38")
def test_comment_routing_note_all_member_and_threads(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        owner_emp = new_employee(me, sid, made, access="space")["id"]
        other = new_employee(me, sid, made, access="space")["id"]
        member_id = must(team("GET", f"/spaces/{sid}/members", me), "列成员")[0]["user_id"]
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=owner_emp, suppress_run=True)
        iid = issue["id"]
        try:
            for content in (f"/note {m('employee', other)} acc", f"{m('all', 'all')} acc", f"{m('member', member_id)} acc"):
                assert comment(me, iid, content)["trigger_outcomes"] == [], content
            assert runs(me, iid) == []
            assert targets(comment(me, iid, "acc top-level")["trigger_outcomes"]) == [(owner_emp, "queued")]
            stop_all(me, iid)
            out = comment(me, iid, f"{m('all', 'all')} {m('employee', other)}")["trigger_outcomes"]
            assert targets(out) == [(other, "queued")]
            stop_all(me, iid)
            root = comment(me, iid, f"{m('employee', other)} acc look")
            stop_all(me, iid)
            out = comment(me, iid, "acc one more thing", parent_id=root["id"])["trigger_outcomes"]
            assert targets(out) == [(other, "queued")]
            assert runs(me, iid)[0]["trigger_source"] == "conversation_continuation"
            stop_all(me, iid)
            human = comment(me, iid, f"{m('member', member_id)} acc human thread")
            assert comment(me, iid, "acc agreed", parent_id=human["id"])["trigger_outcomes"] == []
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-39")
def test_access_dedupe_suppress_and_edit(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        private = new_employee(me, sid, made, access="private")["id"]
        a = new_employee(me, sid, made, access="space")["id"]
        b = new_employee(me, sid, made, access="space")["id"]
        iid = new_issue(me, sid)["id"]
        try:
            out = comment(member, iid, m("employee", private))["trigger_outcomes"]
            assert out == [{"target_type": "employee", "target_id": private, "status": "blocked",
                            "reason_code": "invocation_not_allowed"}]
            assert runs(me, iid) == []
            assert targets(comment(me, iid, m("employee", private))["trigger_outcomes"]) == [(private, "queued")]
            stop_all(me, iid)
            out = comment(member, iid, f"{m('employee', a)} {m('employee', b)}")["trigger_outcomes"]
            assert sorted(targets(out)) == sorted([(a, "queued"), (b, "queued")])
            stop_all(me, iid)
            out = comment(member, iid, f"{m('employee', a)} {m('employee', b)} acc",
                          suppress_employee_ids=[a])["trigger_outcomes"]
            assert targets(out) == [(b, "queued")]
            stop_all(me, iid)
            c = comment(member, iid, f"{m('employee', a)} acc edit")
            stop_all(me, iid)
            edited = must(team("PATCH", f"/comments/{c['id']}", member,
                               {"content": f"{m('employee', a)} {m('employee', b)} acc edit"}), "改评论")
            assert targets(edited["trigger_outcomes"]) == [(b, "queued")]
            assert [r["employee_id"] for r in runs(me, iid) if r["status"] in UNFINISHED] == [b]
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-40")
def test_previews_match_real_triggers(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, access="space")["id"]
        private = new_employee(me, sid, made, access="private")["id"]
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp, suppress_run=True)
        iid = issue["id"]
        try:
            p = preview_comment(member, iid, f"{m('employee', private)} acc")
            assert p["employees"] == [] and [x["target_id"] for x in p["blocked"]] == [private]
            p = preview_comment(member, iid, "acc plain")
            assert [(x["id"], x["source"]) for x in p["employees"]] == [(emp, "issue_assignee")]
            assert runs(me, iid) == []
            assert targets(comment(member, iid, "acc plain")["trigger_outcomes"]) == [(emp, "queued")]
            stop_all(me, iid)

            def preview_issue(node: Node, **body: Any) -> dict[str, Any]:
                return must(team("POST", f"/spaces/{sid}/issues/trigger-preview", node, body), "任务触发预览")

            fresh = new_issue(me, sid)
            assert preview_issue(member, issue_ids=[fresh["id"]], assignee_type="employee",
                                 assignee_id=private)["total_count"] == 0
            p = preview_issue(me, issue_ids=[fresh["id"]], assignee_type="employee", assignee_id=emp)
            assert p["triggers"] == [{"issue_id": fresh["id"], "employee_id": emp, "source": "assign"}]
            assert targets(patch(me, fresh["id"], assignee_type="employee", assignee_id=emp)["trigger_outcomes"]) \
                == [(emp, "queued")]
            stop_all(me, fresh["id"])
            parked = new_issue(me, sid, assignee_type="employee", assignee_id=emp, status="backlog")
            assert preview_issue(me, issue_ids=[parked["id"]], status="done")["total_count"] == 0
            assert preview_issue(me, issue_ids=[parked["id"]], status="todo")["triggers"][0]["source"] == "status"
            assert preview_issue(me, is_create=True, assignee_type="employee", assignee_id=emp,
                                 status="backlog")["total_count"] == 0
            assert preview_issue(me, is_create=True, assignee_type="employee", assignee_id=emp)["total_count"] == 1
            assert runs(me, parked["id"]) == []
            assert targets(patch(me, parked["id"], status="todo")["trigger_outcomes"]) == [(emp, "queued")]
            stop_all(me, parked["id"])
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-41")
def test_child_done_wakes_parent_once_per_stage(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]

        def wakes(parent_id: str) -> int:
            return sum(1 for r in runs(me, parent_id) if r["trigger_source"] == "child_done")

        parent = new_issue(me, sid, assignee_type="employee", assignee_id=emp, suppress_run=True)
        pid = parent["id"]
        try:
            s1a = new_issue(me, sid, parent_id=pid, stage=1)
            s1b = new_issue(me, sid, parent_id=pid, stage=1)
            s2 = new_issue(me, sid, parent_id=pid, stage=2, status="backlog")
            patch(me, s1a["id"], status="done")
            assert wakes(pid) == 0
            patch(me, s1b["id"], status="cancelled")
            assert wakes(pid) == 1
            stop_all(me, pid)
            patch(me, s1b["id"], status="done")
            assert wakes(pid) == 1
            patch(me, s2["id"], status="done")
            assert wakes(pid) == 2
            stop_all(me, pid)
            must(team("PATCH", f"/spaces/{sid}", me, {"settings": {"system_wakeup_child_done": False}}), "改设置")
            p2 = new_issue(me, sid, assignee_type="employee", assignee_id=emp, suppress_run=True)
            child = new_issue(me, sid, parent_id=p2["id"])
            patch(me, child["id"], status="done")
            assert runs(me, p2["id"]) == []
        finally:
            stop_all(me, pid)


@pytest.mark.case("W-42")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_steer_comment_into_running_turn(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space", engine=engine, instructions=TEAM_FAKE_PRELUDE)["id"]
        # 真的 sleep 120 占住这一轮，期间插入的评论引导进这一轮
        issue = new_issue(me, sid, title="acc-steer",
                          description=fake({"bash": "sleep 120"}, {"text": "done"}),
                          assignee_type="employee", assignee_id=emp)
        iid = issue["id"]
        try:
            run_id = runs(me, iid)[0]["id"]
            deadline = time.time() + 600
            while time.time() < deadline:
                status = must(team("GET", f"/runs/{run_id}", me), "读运行")["status"]
                if status == "running":
                    break
                assert status in UNFINISHED, f"运行没跑起来就结束了: {status}"
                time.sleep(3)
            else:
                pytest.fail("10 分钟内运行没进入 running")
            out = comment(me, iid, "acc also mention the word pineapple in your final comment",
                          steer_run_ids=[run_id])["trigger_outcomes"]
            assert targets(out) == [(emp, "steered")]
            assert [r["id"] for r in runs(me, iid)] == [run_id]
        finally:
            stop_all(me, iid)


def comments_of(node: Node, issue_id: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/issues/{issue_id}/comments", node), "列评论")


@pytest.mark.case("W-1036")
def test_denied_mention_leaves_a_system_reply_under_the_comment(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        private = new_employee(me, sid, made, access="private")["id"]
        open_ = new_employee(me, sid, made, access="space")["id"]
        iid = new_issue(me, sid)["id"]
        try:
            content = (f"[@Hidden](mention://employee/{private}) [@Open](mention://employee/{open_}) "
                       "[@Ghost](mention://employee/acc-nobody)")
            posted = comment(member, iid, content)
            assert [t for t in targets(posted["trigger_outcomes"]) if t[1] != "blocked"] == [(open_, "queued")], posted
            replies = [c for c in comments_of(me, iid) if c.get("parent_id") == posted["id"]]
            assert [(c["author_type"], c["type"]) for c in replies] == [("system", "system")], replies
            text = replies[0]["content"]
            assert "目标不存在或没有权限" in text and "Hidden" in text and "Ghost" in text and "Open" not in text, text
            assert "mention://" not in text, text
            assert private not in text and open_ not in text, "系统回复里泄露了 id"
            # /note 不算被挡，不留回复
            quiet = comment(member, iid, f"/note {m('employee', private)}")
            assert [c for c in comments_of(me, iid) if c.get("parent_id") == quiet["id"]] == []
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-1037")
def test_mentions_in_code_do_not_trigger_employees(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        iid = new_issue(me, sid)["id"]
        mention = m("employee", emp)
        fence = "`" * 3
        try:
            out = comment(me, iid, f"{fence}\n{mention}\n{fence}\nand inline `{mention}` too")["trigger_outcomes"]
            assert out == [] and runs(me, iid) == [], out
            # 把提及挪到代码外面才触发
            assert targets(comment(me, iid, f"now for real {mention}")["trigger_outcomes"]) == [(emp, "queued")]
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-1039")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_employee_mention_steers_running_turn_of_the_mentioned_employee(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made):
        a = new_employee(me, sid, made, access="space", engine=engine, instructions=TEAM_FAKE_PRELUDE)["id"]
        b = new_employee(me, sid, made, access="space", engine=engine)["id"]
        issue = new_issue(me, sid, title="acc-steer-by-employee",
                          # A 这一轮挂着：每步回话前等 60 秒，B 的 @ 到时它还在跑
                          description=fake(*[{"sleep": 60, "bash": "true"}] * 4, HAND_IN, {"text": "done"}),
                          assignee_type="employee", assignee_id=a)
        iid = issue["id"]
        try:
            run_a = runs(me, iid)[0]["id"]
            deadline = time.time() + 600
            while must(team("GET", f"/runs/{run_a}", me), "读运行")["status"] != "running":
                assert time.time() < deadline, "10 分钟内 A 的运行没进入 running"
                time.sleep(3)
            # B 被成员叫起来，在评论里 @ 正在跑的 A
            # B 的脚本在这条评论里：回复这条评论、以 @A 开头。脚本里的 @A 把斜杠写成 JSON 的 \/，
            # 否则成员这条评论本身就 @ 了 A，A 会被它另排一轮（假模型解 JSON 时还原成真的提及）
            script = fake({"tool": "issue_comment_add", "input": {
                "issue_id": iid, "parent": REPLY_PARENT, "content": f"{m('employee', a)} acc steer from B"}},
                {"text": "done"})
            comment(me, iid, f"{m('employee', b)} " + script.replace("mention://", "mention:\\/\\/"))
            deadline = time.time() + 900
            from_b: list[dict[str, Any]] = []
            while not from_b and time.time() < deadline:
                from_b = [c for c in comments_of(me, iid) if c["author_type"] == "employee" and c["author_id"] == b]
                time.sleep(5)
            assert from_b, "15 分钟内 B 没有发出评论"
            run = must(team("GET", f"/runs/{run_a}", me), "读运行")
            assert {c["id"] for c in from_b} & {s["comment_id"] for s in run.get("supplements", [])}, \
                f"B 的 @ 没有插进 A 的这一轮: {run.get('supplements')!r:.300}"
            assert [r["id"] for r in runs(me, iid) if r["employee_id"] == a] == [run_a], "A 另起了运行"
        finally:
            stop_all(me, iid)
