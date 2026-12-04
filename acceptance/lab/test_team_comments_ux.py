"""Team · 评论框补齐 Multica：W-420 编辑评论（取消叫醒、加附件）、W-421 @项目、W-422 停止并重新开始、W-600 删评论留不留痕。只经控制面 /team/v1 对外接口。

触发出来的运行会被 lab 节点领走真跑；用例断言完立刻停掉。
"""

from __future__ import annotations

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import must, new_employee, space_with_employees, team
from test_team_issue_core import upload
from test_team_triggers import UNFINISHED, comment, m, new_issue, preview_comment, runs, stop_all, targets


@pytest.mark.case("W-420")
def test_edit_comment_suppress_and_attachments(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        a = new_employee(me, sid, made, access="space")["id"]
        b = new_employee(me, sid, made, access="space")["id"]
        iid = new_issue(me, sid)["id"]
        try:
            c = comment(me, iid, "/note acc draft")
            edited = must(team("PATCH", f"/comments/{c['id']}", me, {
                "content": f"{m('employee', a)} {m('employee', b)} acc edit",
                "suppress_employee_ids": [b],
                "attachment_ids": [upload(me, sid, "acc-edit.txt")],
                "expected_revision": c["revision"],
            }), "改评论")
            assert targets(edited["trigger_outcomes"]) == [(a, "queued")]
            assert edited["suppressed_employee_ids"] == [b]
            assert [x["filename"] for x in edited["attachments"]] == ["acc-edit.txt"]
            assert [r["employee_id"] for r in runs(me, iid) if r["status"] in UNFINISHED] == [a]
            stop_all(me, iid)
            # 再编辑不带名单：沿用记着的，b 仍不叫醒；a 早就 @ 过，也不再叫醒
            again = must(team("PATCH", f"/comments/{c['id']}", me, {
                "content": f"{m('employee', a)} {m('employee', b)} acc edit 2"}), "再改评论")
            assert again["trigger_outcomes"] == [] and again["suppressed_employee_ids"] == [b]
            assert [r for r in runs(me, iid) if r["status"] in UNFINISHED] == []
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-421")
def test_project_mention_is_a_link(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")
        ref = f"[{project['title']}](mention://project/{project['id']})"
        loose = new_issue(me, sid)["id"]
        owned = new_issue(me, sid, assignee_type="employee", assignee_id=emp, suppress_run=True)["id"]
        try:
            assert preview_comment(me, loose, f"acc see {ref}") == {"employees": [], "blocked": []}
            sent = comment(me, loose, f"acc see {ref}")
            assert sent["trigger_outcomes"] == [] and runs(me, loose) == []
            assert ref in sent["content"]
            # 和任务提及一样只是链接：负责人照常接到这条评论
            assert targets(comment(me, owned, f"acc see {ref}")["trigger_outcomes"]) == [(emp, "queued")]
        finally:
            stop_all(me, owned)


@pytest.mark.case("W-422")
def test_stop_then_comment_starts_fresh(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp)
        iid = issue["id"]
        try:
            (first,) = runs(me, iid)
            must(team("POST", f"/runs/{first['id']}/cancel", me), "停止运行")
            c = comment(me, iid, "acc start over with this")
            # 先停再发：直接排一次新运行，不是 deferred 排在旧的后面
            assert [(o["target_id"], o["status"]) for o in c["trigger_outcomes"]] == [(emp, "queued")]
            after = {r["id"]: r for r in runs(me, iid)}
            assert after[first["id"]]["status"] == "cancelled"
            assert [r["trigger_comment_id"] for r in after.values() if r["id"] != first["id"]] == [c["id"]]
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-600")
def test_delete_comment_leaves_tombstone_only_when_it_has_replies(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, _made):
        iid = new_issue(me, sid)["id"]

        def timeline() -> dict[str, dict]:
            entries = must(team("GET", f"/issues/{iid}/timeline", me), "读时间线")["entries"]
            return {e["id"]: e for e in entries if e["type"] == "comment"}

        root = comment(me, iid, "acc 首条")
        a = comment(me, iid, "acc 回复 A", parent_id=root["id"])
        b = comment(me, iid, "acc 回复 B", parent_id=a["id"])
        # 没有回复的回复：直接移除，不留「已删除」
        must(team("DELETE", f"/comments/{b['id']}", me), "删 B")
        assert set(timeline()) == {root["id"], a["id"]}
        # 有回复的回复：留墓碑（内容清空、带 deleted_at），回复还在
        b = comment(me, iid, "acc 回复 B", parent_id=a["id"])
        must(team("DELETE", f"/comments/{a['id']}", me), "删 A")
        tl = timeline()
        assert tl[a["id"]]["deleted_at"] and tl[a["id"]]["content"] == "" and tl[b["id"]]["content"] == "acc 回复 B"
        # 删掉最后一条回复：它和因此没了回复的墓碑一并消失，首条还在
        must(team("DELETE", f"/comments/{b['id']}", me), "删 B")
        assert set(timeline()) == {root["id"]}
        # 有回复的首条：留墓碑；没有回复的首条：移除
        c = comment(me, iid, "acc 回复 C", parent_id=root["id"])
        must(team("DELETE", f"/comments/{root['id']}", me), "删首条")
        assert timeline()[root["id"]]["deleted_at"]
        must(team("DELETE", f"/comments/{c['id']}", me), "删 C")
        assert timeline() == {}
