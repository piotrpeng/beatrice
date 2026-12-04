"""Team · 任务视图：W-76 ~ W-77、W-85 ~ W-86、W-1055（保存的视图带「在工作」筛选）、W-501（按组分页）、W-502（负责人常用度）、W-750（任务拖到别处的位置）、W-751（管理视图拖动排序）、W-890（泳道顺序存在视图配置里）。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import new_employee, space_with_employees
from test_team_issues import must, new_issue, owner_id
from test_team_spaces import listen, new_space, team


def ids(node: Node, sid: str, query: str) -> list[str]:
    return [i["id"] for i in must(team("GET", f"/spaces/{sid}/issues?{query}", node))["issues"]]


@pytest.mark.case("W-76")
def test_view_filters_property_sort_and_batch(me: Node) -> None:
    with new_space(me) as space, new_space(me) as other:
        sid = space["id"]
        prop = must(team("POST", f"/spaces/{sid}/properties", me, {
            "name": "acc-env", "type": "select",
            "config": {"options": [{"name": "prod", "color": "#ff0000"}, {"name": "dev", "color": "#00ff00"}]}}))
        prod, dev = (o["id"] for o in prop["config"]["options"])
        a = new_issue(me, sid, title="acc-a", properties={prop["id"]: prod})
        b = new_issue(me, sid, title="acc-b", properties={prop["id"]: dev})
        c = new_issue(me, sid, title="acc-c")
        pid = prop["id"]
        assert ids(me, sid, f"property={pid}:{prod}") == [a["id"]]
        assert set(ids(me, sid, f"property={pid}:{prod}&property={pid}:__none__")) == {a["id"], c["id"]}
        assert ids(me, sid, f"sort=property:{pid}") == [a["id"], b["id"], c["id"]]
        today = datetime.now(timezone.utc).date().isoformat()
        assert len(ids(me, sid, f"created_from={today}&created_to={today}")) == 3
        assert ids(me, sid, "created_to=2000-01-01") == []
        assert ids(me, sid, "working=true") == []
        new_issue(me, sid, title="acc-kid1", parent_id=c["id"], status="done")
        new_issue(me, sid, title="acc-kid2", parent_id=c["id"])
        assert set(ids(me, sid, "parent_id=none")) == {a["id"], b["id"], c["id"]}
        row = next(i for i in must(team("GET", f"/spaces/{sid}/issues", me))["issues"] if i["id"] == c["id"])
        assert row["child_progress"] == {"total": 2, "done": 1}

        foreign = new_issue(me, other["id"], title="acc-foreign")
        res = must(team("POST", f"/spaces/{sid}/issues/batch", me, {
            "issue_ids": [a["id"], b["id"], foreign["id"]],
            "fields": {"status": "in_progress", "priority": "high", "due_date": "2030-01-01"}}))
        assert res == {"updated": 2}
        for issue_id in (a["id"], b["id"]):
            got = must(team("GET", f"/issues/{issue_id}", me))
            assert (got["status"], got["priority"], got["due_date"]) == ("in_progress", "high", None)
            entries = must(team("GET", f"/issues/{issue_id}/timeline", me))["entries"]
            assert "status_changed" in [x.get("action") for x in entries]
        assert must(team("GET", f"/issues/{foreign['id']}", me))["status"] != "in_progress"
        bad = team("POST", f"/spaces/{sid}/issues/batch", me,
                   {"issue_ids": [a["id"]], "fields": {"status": "acc-no-such-status"}})
        assert bad.status == 400
        assert must(team("GET", f"/issues/{a['id']}", me))["status"] == "in_progress"
        gone = must(team("POST", f"/spaces/{sid}/issues/batch-delete", me, {"issue_ids": [a["id"], b["id"]]}))
        assert gone == {"deleted": 2}
        assert a["id"] not in ids(me, sid, "") and b["id"] not in ids(me, sid, "")


@pytest.mark.case("W-77")
def test_saved_views_visibility_and_pins(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        assert team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id, "role": "member"}).ok
        base = f"/spaces/{sid}/issue-views"
        with listen(other) as tap:
            mine = must(team("POST", base, me, {"name": "acc-mine", "config": {"scope": "issues", "mode": "table"}}))
            shared = must(team("POST", base, me, {"name": "acc-shared", "shared": True,
                                                  "config": {"scope": "issues", "mode": "board"}}))
            tap.wait(lambda e: e["type"] == "issue_view:created" and e["payload"]["view"]["id"] == shared["id"],
                     "共享视图的 issue_view:created")  # 共享的推得到，私有的推不到
            seen = tap.settle(1.0)
        my_scope = must(team("POST", base, me, {"name": "acc-my", "shared": True, "config": {"scope": "my"}}))
        assert my_scope["shared"] is False
        assert [v["id"] for v in must(team("GET", base, other))] == [shared["id"]]
        assert team("PATCH", f"/issue-views/{shared['id']}", other, {"name": "x", "expected_revision": 1}).status == 403
        assert team("PATCH", f"/issue-views/{mine['id']}", other, {"name": "x", "expected_revision": 1}).status == 404
        assert not any(e["type"] == "issue_view:created" and e["payload"]["view"]["id"] == mine["id"] for e in seen)

        pin = must(team("POST", f"/spaces/{sid}/pins", me, {"item_type": "view", "item_id": shared["id"]}))
        assert pin["title"] == "acc-shared"
        assert team("POST", f"/spaces/{sid}/pins", other, {"item_type": "view", "item_id": shared["id"]}).ok
        must(team("PATCH", f"/issue-views/{shared['id']}", me, {"shared": False, "expected_revision": 1}))
        assert must(team("GET", f"/spaces/{sid}/pins", other)) == []
        assert must(team("GET", base, other)) == []
        assert must(team("DELETE", f"/issue-views/{shared['id']}", me)) == {"deleted": True}
        assert all(p["item_id"] != shared["id"] for p in must(team("GET", f"/spaces/{sid}/pins", me)))
        for v in (mine, my_scope):
            must(team("DELETE", f"/issue-views/{v['id']}", me))


@pytest.mark.case("W-85")
def test_property_operator_filters(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        num = must(team("POST", f"/spaces/{sid}/properties", me, {"name": "acc-points", "type": "number"}))
        txt = must(team("POST", f"/spaces/{sid}/properties", me, {"name": "acc-note", "type": "text"}))
        day = must(team("POST", f"/spaces/{sid}/properties", me, {"name": "acc-when", "type": "date"}))
        n, t, d = num["id"], txt["id"], day["id"]
        a = new_issue(me, sid, title="acc-a", properties={n: 5, t: "Hello World", d: "2026-03-01"})
        b = new_issue(me, sid, title="acc-b", properties={n: 1, t: "bye"})
        c = new_issue(me, sid, title="acc-c")
        assert ids(me, sid, f"property_op={n}:gt:3") == [a["id"]]
        assert set(ids(me, sid, f"property_op={n}:lte:5")) == {a["id"], b["id"]}
        assert ids(me, sid, f"property_op={t}:contains:world") == [a["id"]]
        assert ids(me, sid, f"property_op={d}:before:2026-04-01") == [a["id"]]
        assert set(ids(me, sid, f"property_op={n}:gt:3&property={n}:__none__")) == {a["id"], c["id"]}
        assert ids(me, sid, f"property_op={n}:gt:0&property_op={t}:contains:bye") == [b["id"]]
        assert team("GET", f"/spaces/{sid}/issues?property_op={n}:gt:abc", me).status == 400
        assert team("GET", f"/spaces/{sid}/issues?property_op={n}:nope:1", me).status == 400


@pytest.mark.case("W-86")
def test_saved_view_revision_conflict(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        view = must(team("POST", f"/spaces/{sid}/issue-views", me,
                         {"name": "acc-rev", "config": {"scope": "issues", "mode": "list"}}))
        try:
            assert view["revision"] == 1
            assert team("PATCH", f"/issue-views/{view['id']}", me, {"name": "acc-x"}).status == 400
            renamed = must(team("PATCH", f"/issue-views/{view['id']}", me,
                                {"name": "acc-rev2", "expected_revision": 1}))
            assert renamed["revision"] == 2
            stale = team("PATCH", f"/issue-views/{view['id']}", me, {"name": "acc-stale", "expected_revision": 1})
            assert stale.status == 409
            listed = must(team("GET", f"/spaces/{sid}/issue-views", me))
            assert [(v["name"], v["revision"]) for v in listed if v["id"] == view["id"]] == [("acc-rev2", 2)]
        finally:
            must(team("DELETE", f"/issue-views/{view['id']}", me))


@pytest.mark.case("W-1055")
def test_saved_view_keeps_working_filter(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        base = f"/spaces/{sid}/issue-views"
        view = must(team("POST", base, me, {"name": "acc-working", "config": {
            "scope": "issues", "mode": "list", "filters": {"working": True}}}))
        try:
            assert view["config"]["filters"]["working"] is True
            renamed = must(team("PATCH", f"/issue-views/{view['id']}", me, {"name": "acc-working2", "expected_revision": 1}))
            assert renamed["revision"] == 2
            listed = next(v for v in must(team("GET", base, me)) if v["id"] == view["id"])
            assert listed["config"]["filters"]["working"] is True
            must(team("PATCH", f"/issue-views/{view['id']}", me, {"expected_revision": 2, "config": {
                "scope": "issues", "mode": "list", "filters": {}}}))
            listed = next(v for v in must(team("GET", base, me)) if v["id"] == view["id"])
            assert "working" not in listed["config"]["filters"]
        finally:
            must(team("DELETE", f"/issue-views/{view['id']}", me))


@pytest.mark.case("W-501")
def test_grouped_listing_counts_all_and_pages_each_group(me: Node) -> None:
    with new_space(me) as space:
        sid = space["id"]
        mine = owner_id(me, sid)
        for n in range(55):
            new_issue(me, sid, title=f"acc-todo-{n}")
        for n in range(2):
            new_issue(me, sid, title=f"acc-wip-{n}", status="in_progress", assignee_type="member", assignee_id=mine)
        new_issue(me, sid, title="acc-gone", status="cancelled")
        out = must(team("GET", f"/spaces/{sid}/issues?group_by=status&per_group=50&hidden_status=cancelled", me))
        assert {g["key"]: g["total"] for g in out["groups"]} == {"todo": 55, "in_progress": 2}
        assert (out["total"], len(out["issues"])) == (57, 52)
        assert (out["hidden_total"], out["hidden_statuses"]) == (1, ["cancelled"])
        page = must(team("GET", f"/spaces/{sid}/issues?group_by=status&hidden_status=cancelled&group=todo"
                                f"&offset=50&limit=50", me))
        assert (page["total"], len(page["issues"])) == (55, 5)
        assert not {i["id"] for i in page["issues"]} & {i["id"] for i in out["issues"]}
        by_assignee = must(team("GET", f"/spaces/{sid}/issues?group_by=assignee&per_group=1", me))
        assert {g["key"]: g["total"] for g in by_assignee["groups"]} == {f"member:{mine}": 2, "none": 56}
        only = must(team("GET", f"/spaces/{sid}/issues?group_by=status&status=in_progress", me))
        assert only["groups"] == [{"key": "in_progress", "total": 2}]
        deep = must(team("GET", f"/spaces/{sid}/issues?group_by=status&per_group=1&group_limit=todo:52"
                                f"&hidden_status=cancelled", me))
        assert [i["status"] for i in deep["issues"]] == ["todo"] * 52 + ["in_progress"]
        assert [i["id"] for i in deep["issues"]][:50] == [i["id"] for i in out["issues"] if i["status"] == "todo"]


@pytest.mark.case("W-502")
def test_assignee_frequency(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made), new_space(me) as other:
        emp = new_employee(me, sid, made)
        for _ in range(2):
            new_issue(me, sid, title="acc-to-emp", status="backlog", assignee_type="employee", assignee_id=emp["id"])
        mine = new_issue(me, sid, title="acc-to-me", status="backlog", assignee_type="member",
                         assignee_id=owner_id(me, sid))
        must(team("PATCH", f"/issues/{mine['id']}", me, {"assignee_type": "employee", "assignee_id": emp["id"]}))
        freq = must(team("GET", f"/spaces/{sid}/assignee-frequency", me))
        assert freq == [{"assignee_type": "employee", "assignee_id": emp["id"], "frequency": 4}]
        assert must(team("GET", f"/spaces/{other['id']}/assignee-frequency", me)) == []


@pytest.mark.case("W-750")
def test_issue_drag_lands_between_neighbours(me: Node) -> None:
    """看板 / 列表拖动：被拖的任务一次 PATCH 带上新状态和夹在邻居之间的 position，按位置排的列表立刻是新顺序，其余任务不动。"""
    with new_space(me) as space:
        sid = space["id"]
        a, b, c = (new_issue(me, sid, title=f"acc-{n}", status="todo") for n in "abc")
        d = new_issue(me, sid, title="acc-d", status="in_progress")
        by_pos = lambda status: [i["id"] for i in must(team("GET", f"/spaces/{sid}/issues?status={status}&sort=position", me))["issues"]]
        order = by_pos("todo")
        assert set(order) == {a["id"], b["id"], c["id"]}
        rows = {i["id"]: i for i in must(team("GET", f"/spaces/{sid}/issues?status=todo&sort=position", me))["issues"]}
        # 同一列：把最后一张拖到第一张和第二张之间
        mid = (rows[order[0]]["position"] + rows[order[1]]["position"]) / 2
        must(team("PATCH", f"/issues/{order[2]}", me, {"position": mid}))
        assert by_pos("todo") == [order[0], order[2], order[1]]
        # 跨列：状态和位置一次改，落到目标列最前
        top = must(team("GET", f"/issues/{d['id']}", me))["position"]
        moved = must(team("PATCH", f"/issues/{order[0]}", me, {"status": "in_progress", "position": top - 1}))
        assert moved["status"] == "in_progress" and moved["position"] == top - 1
        assert by_pos("in_progress") == [order[0], d["id"]]
        assert by_pos("todo") == [order[2], order[1]]


@pytest.mark.case("W-751")
def test_saved_view_reorder_by_position(me: Node) -> None:
    """管理视图拖动排序：只改被拖那一个视图的 position，列表按它排；版本号照常 +1，旧版本号再改 409。"""
    with new_space(me) as space:
        sid = space["id"]
        base = f"/spaces/{sid}/issue-views"
        views = [must(team("POST", base, me, {"name": f"acc-v{n}", "config": {"scope": "issues", "mode": "list"}})) for n in "123"]
        names = lambda: [v["name"] for v in must(team("GET", base, me))]
        assert names() == ["acc-v1", "acc-v2", "acc-v3"]
        first, second, third = views
        moved = must(team("PATCH", f"/issue-views/{third['id']}", me,
                          {"position": (first["position"] + second["position"]) / 2, "expected_revision": third["revision"]}))
        assert moved["revision"] == third["revision"] + 1
        assert names() == ["acc-v1", "acc-v3", "acc-v2"]
        must(team("PATCH", f"/issue-views/{first['id']}", me, {"position": third["position"] + 10, "expected_revision": first["revision"]}))
        assert names() == ["acc-v3", "acc-v2", "acc-v1"]
        stale = team("PATCH", f"/issue-views/{third['id']}", me, {"position": 0, "expected_revision": third["revision"]})
        assert stale.status == 409
        assert team("PATCH", f"/issue-views/{second['id']}", me, {"position": "x", "expected_revision": second["revision"]}).status == 400
        for v in views:
            must(team("DELETE", f"/issue-views/{v['id']}", me))


@pytest.mark.case("W-890")
def test_saved_view_keeps_swimlane_order(me: Node) -> None:
    """泳道整条拖动改的顺序存在视图配置的 swimlane_order 里：服务端原样存、原样读，改顺序再存以新版本为准，旧版本号 409。"""
    with new_space(me) as space:
        sid = space["id"]
        order = {"project": ["p-b", "p-a"], "assignee": ["member:u1", "employee:e1"]}
        view = must(team("POST", f"/spaces/{sid}/issue-views", me, {
            "name": "acc-lane", "config": {"scope": "issues", "mode": "swimlane", "swimlane": "project", "swimlane_order": order}}))
        read = lambda: next(v for v in must(team("GET", f"/spaces/{sid}/issue-views", me)) if v["id"] == view["id"])
        assert read()["config"]["swimlane_order"] == order
        flipped = {**order, "project": ["p-a", "p-b"]}
        moved = must(team("PATCH", f"/issue-views/{view['id']}", me, {
            "expected_revision": view["revision"],
            "config": {"scope": "issues", "mode": "swimlane", "swimlane": "project", "swimlane_order": flipped}}))
        assert moved["revision"] == view["revision"] + 1
        assert read()["config"]["swimlane_order"] == flipped
        stale = team("PATCH", f"/issue-views/{view['id']}", me, {"expected_revision": view["revision"], "config": {"scope": "issues"}})
        assert stale.status == 409
        must(team("DELETE", f"/issue-views/{view['id']}", me))

@pytest.mark.case("W-1043")
def test_subscribed_by_me_filter_in_list_board_and_saved_view(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        must(team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id, "role": "member"}))
        a = new_issue(me, sid, title="acc-sub-a")
        b = new_issue(me, sid, title="acc-sub-b")
        must(team("POST", f"/issues/{a['id']}/subscribe", me, {}))
        must(team("POST", f"/issues/{b['id']}/unsubscribe", me, {}))
        assert ids(me, sid, "subscribed=true") == [a["id"]]
        board = must(team("GET", f"/spaces/{sid}/issues?subscribed=true&group_by=status", me))
        blob = repr(board)
        assert a["id"] in blob and b["id"] not in blob
        assert ids(other, sid, "subscribed=true") == []  # 别人的订阅不算我的
        view = must(team("POST", f"/spaces/{sid}/issue-views", me, {
            "name": acc_name("sub-view"), "config": {"scope": "issues", "filters": {"subscribed": True}}}))
        assert view["config"]["filters"]["subscribed"] is True
