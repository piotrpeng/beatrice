"""Team · 从评论创建子任务（来源快照）：W-440 手动创建与来源变化对比；W-441 交给数字员工起草（[双]）。
只经控制面 /team/v1 对外接口；W-441 等数字员工在节点上跑完（模型回话是假的）再读回结果。"""

from __future__ import annotations

import time
from typing import Any

import pytest

from lab import Cp, Node, acc_name, fake
from test_team_issues import comment, must, new_issue
from test_team_spaces import new_space, team
from test_team_tools import ENGINES, RUN_TIMEOUT, team_space
from test_team_tools import must as must_what


@pytest.mark.case("W-440")
def test_manual_sub_issue_from_comment_and_source_changes(me: Node, tmp_account) -> None:
    outsider = tmp_account().login()
    with new_space(me) as space:
        sid = space["id"]
        source = new_issue(me, sid, title=acc_name("source"), description="acc 背景")
        root = comment(me, source["id"], content="acc 首条")
        anchor = comment(me, source["id"], content="acc 锚点", parent_id=root["id"])
        comment(me, source["id"], content="acc 锚点之后", parent_id=root["id"])

        preview = must(team("GET", f"/comments/{anchor['id']}/sub-issue-preview", me))
        assert [c["content"] for c in preview["comment_thread"]] == ["acc 首条", "acc 锚点"]
        assert preview["source_issue"]["id"] == source["id"] and preview["capture_token"].startswith("sha256:")
        assert team("GET", f"/comments/{anchor['id']}/sub-issue-preview", outsider).status == 404

        r = team("POST", f"/comments/{anchor['id']}/sub-issues", me,
                 {"mode": "manual", "capture_token": preview["capture_token"], "issue": {"title": acc_name("child")}})
        assert r.status == 201, f"{r.status} {r.body!r:.400}"
        child = r.result
        assert child["parent_id"] == source["id"]
        sc = must(team("GET", f"/issues/{child['id']}", me))["source_context"]
        assert (sc["display_state"], sc["can_open_current_source"]) == ("unchanged", True), sc
        assert sc["current_source"]["anchor_comment_id"] == anchor["id"]

        must(team("PATCH", f"/issues/{source['id']}", me, {"title": acc_name("source-renamed")}))
        must(team("PATCH", f"/comments/{root['id']}", me, {"content": "acc 首条（改）"}))
        must(team("DELETE", f"/comments/{anchor['id']}", me))
        sc = must(team("GET", f"/issues/{child['id']}", me))["source_context"]
        assert sc["display_state"] == "changed" and not sc["can_open_current_source"], sc
        assert {"issue_title", "comment_thread"} <= set(sc["change_reasons"]), sc["change_reasons"]
        assert sc["change_details"]["changed_comment_ids"] == [root["id"]]
        assert sc["change_details"]["removed_comment_ids"] == [anchor["id"]]

        # 预览之后评论被改：旧 token 建不出来
        other = comment(me, source["id"], content="acc 另一条")
        token = must(team("GET", f"/comments/{other['id']}/sub-issue-preview", me))["capture_token"]
        must(team("PATCH", f"/comments/{other['id']}", me, {"content": "acc 另一条（改）"}))
        before = must(team("GET", f"/spaces/{sid}/issues", me))["total"]
        stale = team("POST", f"/comments/{other['id']}/sub-issues", me,
                     {"mode": "manual", "capture_token": token, "issue": {"title": acc_name("stale")}})
        assert (stale.status, stale.body.get("code")) == (409, "source_context_changed"), stale.body
        assert must(team("GET", f"/spaces/{sid}/issues", me))["total"] == before


def _child_of(node: Node, sid: str, parent_id: str, timeout: float = RUN_TIMEOUT) -> dict[str, Any]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        kids = must_what(team("GET", f"/spaces/{sid}/issues?parent_id={parent_id}", node), "列子任务")["issues"]
        kids = [i for i in kids if i["parent_id"] == parent_id and i["origin_type"] == "quick_create"]
        if kids:
            return kids[0]
        time.sleep(3)
    raise AssertionError(f"{timeout:.0f}s 内数字员工没建出子任务")


@pytest.mark.case("W-441")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_drafts_sub_issue_from_comment(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine, fake=True) as (sid, emp):
        source = must_what(team("POST", f"/spaces/{sid}/issues", me, {"title": acc_name("source")}), "建任务")
        anchor = must_what(team("POST", f"/issues/{source['id']}/comments", me,
                                {"content": "acc: we also need a short checklist for the release notes"}), "发评论")
        token = must_what(team("GET", f"/comments/{anchor['id']}/sub-issue-preview", me), "预览")["capture_token"]
        # 快速创建的提示词就是脚本：员工建一条子任务（挂到源任务下），然后结束
        r = team("POST", f"/comments/{anchor['id']}/sub-issues", me, {
            "mode": "agent", "capture_token": token,
            "quick_create": {"employee_id": emp["id"], "prompt": fake(
                {"tool": "issue_create", "input": {"title": acc_name("sub"), "parent": source["id"]}},
                {"text": "done"})}})
        assert r.status == 202, f"{r.status} {r.body!r:.400}"
        child = _child_of(me, sid, source["id"])
        detail = must_what(team("GET", f"/issues/{child['id']}", me), "读子任务")
        assert (detail["creator_type"], detail["creator_id"]) == ("employee", emp["id"])
        assert detail["source_context"]["snapshot"]["anchor_comment_id"] == anchor["id"], detail.get("source_context")
