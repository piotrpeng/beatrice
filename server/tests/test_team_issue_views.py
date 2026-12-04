"""任务视图能力（照 Multica issues 视图）：属性 / 日期 / 在工作筛选、按属性排序、子任务进度、批量操作、保存的视图、置顶视图。"""

from __future__ import annotations

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from test_team_issues import Env


def _ids(e: Env, query: str) -> list[str]:
    return [i["identifier"] for i in e.list(query)["issues"]]


def _prop(e: Env, **body) -> dict:
    r = e.req("POST", f"/spaces/{e.space}/properties", json=body)
    assert r.status_code == 200, r.text
    return r.json()["result"]


def test_property_date_working_filters_property_sort_and_child_progress() -> None:
    e = Env()
    sel = _prop(e, name="Env", type="select", config={"options": [{"name": "prod", "color": "#ff0000"},
                                                                   {"name": "dev", "color": "#00ff00"}]})
    prod, dev = (o["id"] for o in sel["config"]["options"])
    num = _prop(e, name="Points", type="number")
    chk = _prop(e, name="Blocked", type="checkbox")
    a = e.create(title="a", properties={sel["id"]: dev, num["id"]: 5, chk["id"]: True})
    b = e.create(title="b", properties={sel["id"]: prod, num["id"]: 1})
    c = e.create(title="c")
    assert _ids(e, f"property={sel['id']}:{prod}") == ["ACM-2"]
    assert set(_ids(e, f"property={sel['id']}:{prod}&property={sel['id']}:__none__")) == {"ACM-2", "ACM-3"}
    assert _ids(e, f"property={sel['id']}:{dev}&property={num['id']}:5") == ["ACM-1"]  # 不同属性 AND
    assert _ids(e, f"property={sel['id']}:{dev}&property={num['id']}:1") == []
    assert _ids(e, f"property={chk['id']}:true") == ["ACM-1"]
    assert e.req("GET", f"/spaces/{e.space}/issues?property=nocolon").status_code == 400
    # 按属性排序：select 按选项顺序（prod 在前），没填的最后
    assert _ids(e, f"sort=property:{sel['id']}") == ["ACM-2", "ACM-1", "ACM-3"]
    assert _ids(e, f"sort=property:{num['id']}&direction=desc") == ["ACM-1", "ACM-2", "ACM-3"]
    assert e.req("GET", f"/spaces/{e.space}/issues?sort=property:nope").status_code == 400
    # 日期筛选（含两端）
    with e.h.ctx.session() as s:
        s.get(tm.TeamIssue, a["id"]).created_at = "2026-01-05T10:00:00Z"
        s.get(tm.TeamIssue, b["id"]).created_at = "2026-01-10T23:59:59Z"
    assert set(_ids(e, "created_from=2026-01-01&created_to=2026-01-10&tz=UTC")) == {"ACM-1", "ACM-2"}
    assert _ids(e, "created_to=2026-01-09&tz=UTC") == ["ACM-1"]
    # 日期是看的人那天的本地日期：UTC 1-10 23:59 在东八区已经是 1-11 早上
    assert _ids(e, "created_to=2026-01-10&tz=Asia/Shanghai") == ["ACM-1"]
    assert _ids(e, "created_from=2026-01-11&created_to=2026-01-11&tz=Asia/Shanghai") == ["ACM-2"]
    assert e.req("GET", f"/spaces/{e.space}/issues?updated_from=bad&tz=UTC").status_code == 400
    assert e.req("GET", f"/spaces/{e.space}/issues?created_from=2026-01-01").status_code == 400  # 带日期必须带时区
    assert e.req("GET", f"/spaces/{e.space}/issues?created_from=2026-01-01&tz=Mars/Base").status_code == 400
    # 有数字员工在工作：只算 running（照 Multica），排队 / 已派发 / 已结束都不算
    emp = e.employee(e.alice, access="space")
    with e.h.ctx.session() as s:
        for issue_id, status in ((a["id"], "running"), (b["id"], "queued"), (c["id"], "dispatched")):
            s.add(tm.TeamRun(id=f"trun_{status}", space_id=e.space, employee_id=emp, kind="issue", issue_id=issue_id,
                             status=status, trigger_source="assign", engine="claude", created_at=iso()))
    assert _ids(e, "working=true") == ["ACM-1"]
    assert _ids(e, "idle=true") == []
    assert e.req("GET", f"/spaces/{e.space}/issues?working=true&idle=true").status_code == 400
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, "trun_running").status = "completed"
    assert _ids(e, "idle=true") == ["ACM-1"]
    # 子任务进度
    e.create(title="kid1", parent_id=c["id"], status="done")
    e.create(title="kid2", parent_id=c["id"])
    row = next(i for i in e.list()["issues"] if i["id"] == c["id"])
    assert row["child_progress"] == {"total": 2, "done": 1}
    assert next(i for i in e.list()["issues"] if i["id"] == a["id"])["child_progress"] == {"total": 0, "done": 0}
    assert len(_ids(e, "parent_id=none")) == 3  # 只看顶层


def test_property_operator_filters() -> None:
    e = Env()
    num = _prop(e, name="Points", type="number")
    txt = _prop(e, name="Note", type="text")
    day = _prop(e, name="When", type="date")
    e.create(title="a", properties={num["id"]: 5, txt["id"]: "Hello World", day["id"]: "2026-03-01"})
    e.create(title="b", properties={num["id"]: 1, txt["id"]: "bye"})
    e.create(title="c")
    n, t, d = num["id"], txt["id"], day["id"]
    assert _ids(e, f"property_op={n}:gt:3") == ["ACM-1"]
    assert set(_ids(e, f"property_op={n}:lte:5")) == {"ACM-1", "ACM-2"}
    assert _ids(e, f"property_op={n}:lt:1") == []
    assert _ids(e, f"property_op={t}:contains:WORLD") == ["ACM-1"]  # 不分大小写
    assert _ids(e, f"property_op={n}:contains:5") == []  # contains 只比文本
    assert _ids(e, f"property_op={d}:before:2026-04-01") == ["ACM-1"]
    assert _ids(e, f"property_op={d}:after:2026-04-01") == []
    # 和同一属性的等值 / 无值 OR，不同属性 AND
    assert set(_ids(e, f"property_op={n}:gt:3&property={n}:__none__")) == {"ACM-1", "ACM-3"}
    assert _ids(e, f"property_op={n}:gt:0&property_op={t}:contains:bye") == ["ACM-2"]
    for bad in (f"{n}:nope:1", f"{n}:gt:abc", f"{n}:gt:", f"{d}:before:03-01", "noparts"):
        assert e.req("GET", f"/spaces/{e.space}/issues?property_op={bad}").status_code == 400, bad


def test_batch_update_reports_each_issue_and_applies_extended_fields() -> None:
    e = Env()
    bug = e.req("POST", f"/spaces/{e.space}/labels", json={"name": "bug", "color": "#ff0000"}).json()["result"]
    ui = e.req("POST", f"/spaces/{e.space}/labels", json={"name": "ui", "color": "#00ff00"}).json()["result"]
    a = e.create(title="a", label_ids=[bug["id"]])
    b = e.create(title="b")
    outsider_space = e.req("POST", "/spaces", e.bob, json={"name": "Other", "slug": "other", "issue_prefix": "OTH"})
    foreign = e.req("POST", f"/spaces/{outsider_space.json()['result']['id']}/issues", e.bob,
                    json={"title": "x"}).json()["result"]
    url = f"/spaces/{e.space}/issues/batch"
    for validate_only in (False, True):
        conflict = e.req("POST", url, json={"issue_ids": [a["id"]], "validate_only": validate_only, "fields": {
            "add_label_ids": [bug["id"]], "remove_label_ids": [bug["id"]],
        }})
        assert conflict.status_code == 400
    preflight = e.req("POST", url, json={"issue_ids": [a["id"]], "fields": {"priority": "high"}, "validate_only": True})
    assert preflight.json()["result"]["validated_only"] is True
    assert e.req("GET", f"/issues/{a['id']}").json()["result"]["priority"] != "high"
    # 批量更新逐条返回结果；其它空间的任务无法更新。
    r = e.req("POST", url, json={"issue_ids": [a["id"], b["id"], foreign["id"]],
                                 "fields": {"status": "in_progress", "priority": "high", "due_date": "2026-12-01",
                                            "add_label_ids": [ui["id"]]}})
    assert r.status_code == 200, r.text
    result = r.json()["result"]
    assert result["updated"] == 2
    assert [row["updated"] for row in result["results"]] == [True, True, False]
    same = e.req("POST", url, json={"issue_ids": [a["id"]], "fields": {"priority": "high"}}).json()["result"]
    assert same["updated"] == 0 and same["unchanged"] == 1
    assert same["results"][0]["outcome"] == "unchanged"
    for issue_id in (a["id"], b["id"]):
        got = e.req("GET", f"/issues/{issue_id}").json()["result"]
        assert got["status"] == "in_progress" and got["priority"] == "high" and got["due_date"] == "2026-12-01"
    assert [lb["name"] for lb in e.req("GET", f"/issues/{a['id']}").json()["result"]["labels"]] == ["bug", "ui"]
    # 每条照常留动态、发事件
    with e.h.ctx.session() as s:
        actions = s.scalars(select(tm.TeamActivity.action).where(tm.TeamActivity.issue_id == a["id"])).all()
    assert "status_changed" in actions and "priority_changed" in actions
    assert sum(1 for n, _ in e.bus if n == "issue.updated") == 2
    # 状态、优先级不合法整批 400；没有能改的字段回 0
    assert e.req("POST", url, json={"issue_ids": [a["id"]], "fields": {"status": "nope"}}).status_code == 400
    assert e.req("POST", url, json={"issue_ids": [a["id"]], "fields": {"priority": "nope"}}).status_code == 400
    assert e.req("POST", url, json={"issue_ids": [], "fields": {"priority": "low"}}).status_code == 400
    assert e.req("POST", url, json={"issue_ids": [a["id"]], "fields": {"title": "x"}}).json()["result"]["updated"] == 0
    # 某条改不了（负责人不存在）只跳过它，不影响别的
    assert e.req("POST", url, json={"issue_ids": [a["id"]], "fields": {
        "assignee_type": "member", "assignee_id": "nobody"}}).json()["result"]["updated"] == 0
    # 外人 404
    assert e.req("POST", url, e.carol, json={"issue_ids": [a["id"]], "fields": {"priority": "low"}}).status_code == 404
    r = e.req("POST", f"/spaces/{e.space}/issues/batch-delete", json={"issue_ids": [a["id"], "tiss_missing"]})
    deleted = r.json()["result"]
    assert deleted["deleted"] == 1
    assert [(row["issue_id"], row["outcome"]) for row in deleted["results"]] == [
        (a["id"], "deleted"), ("tiss_missing", "skipped"),
    ]
    assert [i["id"] for i in e.list()["issues"]] == [b["id"]]


def test_batch_updates_and_clears_sub_issue_stages() -> None:
    e = Env()
    parent = e.create(title="parent")
    children = [e.create(title=f"child {i}", parent_id=parent["id"])["id"] for i in range(2)]
    url = f"/spaces/{e.space}/issues/batch"
    for stage in (2, None):
        r = e.req("POST", url, json={"issue_ids": children, "fields": {"stage": stage}})
        assert r.json()["result"]["updated"] == 2
        for child in children:
            assert e.req("GET", f"/issues/{child}").json()["result"]["stage"] == stage


def test_saved_views_visibility_management_events_and_pins() -> None:
    e = Env()
    base = f"/spaces/{e.space}/issue-views"
    mine = e.req("POST", base, e.bob, json={"name": "Bob's", "config": {"mode": "table", "filters": {}}}).json()["result"]
    shared = e.req("POST", base, e.bob, json={"name": "Team", "shared": True, "config": {"mode": "board"}}).json()["result"]
    my_scope = e.req("POST", base, e.bob, json={"name": "Mine", "shared": True, "config": {"scope": "my"}}).json()["result"]
    assert my_scope["shared"] is False  # 我的任务视图恒为个人
    assert e.req("POST", base, json={"name": " ", "config": {}}).status_code == 400
    assert e.req("POST", base, json={"name": "x", "config": []}).status_code == 400
    # 可见性：个人只有本人；共享成员都看得见；外人 404
    assert {v["id"] for v in e.req("GET", base, e.bob).json()["result"]} == {mine["id"], shared["id"], my_scope["id"]}
    assert [v["id"] for v in e.req("GET", base).json()["result"]] == [shared["id"]]
    assert e.req("GET", base, e.carol).status_code == 404
    assert e.req("PATCH", f"/issue-views/{mine['id']}", json={"name": "hack", "expected_revision": 1}).status_code \
        == 404
    # 共享视图：alice 是 owner 能改；普通成员不能改别人的
    assert shared["revision"] == 1
    renamed = e.req("PATCH", f"/issue-views/{shared['id']}", json={"name": "Team 2", "expected_revision": 1})
    assert renamed.json()["result"]["name"] == "Team 2" and renamed.json()["result"]["revision"] == 2
    # 照 Multica：expected_revision 必填；拿旧版本来改 → 409，视图不变
    assert e.req("PATCH", f"/issue-views/{shared['id']}", json={"name": "x"}).status_code == 400
    stale = e.req("PATCH", f"/issue-views/{shared['id']}", e.bob, json={"name": "stale", "expected_revision": 1})
    assert stale.status_code == 409 and stale.json()["code"] == "team_issue_view_conflict"
    assert next(v for v in e.req("GET", base).json()["result"] if v["id"] == shared["id"])["name"] == "Team 2"
    dave = e.h.add_user("dave")
    e.req("POST", f"/spaces/{e.space}/members", json={"user_id": dave["id"], "role": "member"})
    assert e.req("PATCH", f"/issue-views/{shared['id']}", dave, json={"name": "x", "expected_revision": 2}).status_code \
        == 403
    assert e.req("PATCH", f"/issue-views/{my_scope['id']}", e.bob,
                 json={"shared": True, "expected_revision": 1}).status_code == 400
    # 事件：个人视图只推给本人
    alice_types = [ev["type"] for ev in e.events()]
    bob_types = [ev["type"] for ev in e.events(e.bob)]
    assert bob_types.count("issue_view:created") == 3 and alice_types.count("issue_view:created") == 1
    # 置顶视图：带视图名；看不到的视图不能置顶
    pin = e.req("POST", f"/spaces/{e.space}/pins", json={"item_type": "view", "item_id": shared["id"]})
    assert pin.status_code == 200 and pin.json()["result"]["title"] == "Team 2"
    assert e.req("POST", f"/spaces/{e.space}/pins", json={"item_type": "view", "item_id": mine["id"]}).status_code \
        == 404
    # 取消共享 → 别人的置顶摘掉、别人看不到了
    assert e.req("PATCH", f"/issue-views/{shared['id']}", e.bob,
                 json={"shared": False, "expected_revision": 2}).status_code == 200
    assert e.req("GET", f"/spaces/{e.space}/pins").json()["result"] == []
    assert e.req("GET", base).json()["result"] == []
    # 删除连同置顶
    e.req("POST", f"/spaces/{e.space}/pins", e.bob, json={"item_type": "view", "item_id": mine["id"]})
    assert e.req("DELETE", f"/issue-views/{mine['id']}", e.bob).json()["result"] == {"deleted": True}
    assert e.req("GET", f"/spaces/{e.space}/pins", e.bob).json()["result"] == []
    assert e.req("GET", f"/issue-views/{mine['id']}", e.bob).status_code in (404, 405)


def test_grouped_listing_counts_all_and_pages_each_group() -> None:
    """照 Multica issue_table groups / rows：每组计数按全量、每组各自往后翻；隐藏的状态只计数不进组。"""
    e = Env()
    for n in range(7):
        e.create(title=f"todo{n}")
    for n in range(3):
        e.create(title=f"wip{n}", status="in_progress", assignee_type="member", assignee_id=e.bob["id"])
    e.create(title="gone", status="cancelled")
    out = e.list("group_by=status&per_group=5&hidden_status=cancelled")
    assert {g["key"]: g["total"] for g in out["groups"]} == {"todo": 7, "in_progress": 3}
    assert out["total"] == 10 and out["hidden_total"] == 1 and out["hidden_statuses"] == ["cancelled"]
    assert len(out["issues"]) == 8  # todo 前 5 条 + in_progress 3 条
    page = e.list("group_by=status&group=todo&offset=5&limit=5")
    assert page["total"] == 7 and len(page["issues"]) == 2
    first = [i["id"] for i in out["issues"] if i["status"] == "todo"]
    assert not {i["id"] for i in page["issues"]} & set(first)
    by_assignee = e.list("group_by=assignee&per_group=1")
    assert {g["key"]: g["total"] for g in by_assignee["groups"]} == {"none": 8, f"member:{e.bob['id']}": 3}
    assert e.list("group_by=project")["groups"] == [{"key": "none", "total": 11}]
    sel = _prop(e, name="Env", type="select", config={"options": [{"name": "prod", "color": "#ff0000"}]})
    prod = sel["config"]["options"][0]["id"]
    e.patch(first[0], properties={sel["id"]: prod})
    grouped = {g["key"]: g["total"] for g in e.list(f"group_by=property:{sel['id']}")["groups"]}
    assert grouped == {prod: 1, "none": 10}
    assert e.req("GET", f"/spaces/{e.space}/issues?group_by=nope").status_code == 400
    # 筛选照常生效；「我的任务」同样能分组
    assert e.list("group_by=status&status=in_progress")["groups"] == [{"key": "in_progress", "total": 3}]
    mine = e.req("GET", f"/spaces/{e.space}/my-issues?scope=assigned&group_by=status", e.bob).json()["result"]
    assert mine["groups"] == [{"key": "in_progress", "total": 3}]
    # 翻过页的组单独取深：group_limit 只加深那一组，别的组还是 per_group
    deep = e.list("group_by=status&per_group=1&group_limit=todo:6&hidden_status=cancelled")
    assert [i["status"] for i in deep["issues"]] == ["todo"] * 6 + ["in_progress"]
    assert [i["id"] for i in deep["issues"]][:5] == first
    assert e.req("GET", f"/spaces/{e.space}/issues?group_by=status&group_limit=todo").status_code == 400


def test_assignee_frequency_counts_assignments_and_created_issues() -> None:
    """照 Multica GetAssigneeFrequency：我改负责人改成谁 + 我建的任务派给谁，按次数降序。"""
    e = Env()
    bot = e.employee(e.alice, access="space")
    e.create(assignee_type="member", assignee_id=e.bob["id"])
    issue = e.create()
    for who in (("employee", bot), ("member", e.alice["id"]), ("employee", bot)):
        assert e.patch(issue["id"], assignee_type=who[0], assignee_id=who[1]).status_code == 200
    e.create(e.bob, assignee_type="member", assignee_id=e.bob["id"])  # 别人建的不算
    r = e.req("GET", f"/spaces/{e.space}/assignee-frequency")
    assert r.status_code == 200, r.text
    rows = r.json()["result"]
    # bot：两次改派 + 我建的那条现在派给它
    assert rows[0] == {"assignee_type": "employee", "assignee_id": bot, "frequency": 3}
    assert {(x["assignee_id"], x["frequency"]) for x in rows[1:]} == {(e.bob["id"], 1), (e.alice["id"], 1)}
    assert e.req("GET", f"/spaces/{e.space}/assignee-frequency", e.carol).status_code == 404


def test_saved_view_shared_and_position_validated() -> None:
    e = Env()
    base = f"/spaces/{e.space}/issue-views"
    for shared in ("yes", 1, [True]):
        assert e.req("POST", base, json={"name": "x", "shared": shared, "config": {}}).status_code == 400
    view = e.req("POST", base, json={"name": "v", "config": {}}).json()["result"]
    for body in ({"shared": "no"}, {"position": "x"}, {"position": [1]}):
        r = e.req("PATCH", f"/issue-views/{view['id']}", json={**body, "expected_revision": 1})
        assert r.status_code == 400, (body, r.text)


def test_subscribed_filter_follows_active_subscriptions_and_drops_unsubscribed() -> None:
    """筛选「我订阅的」：只看我当前订阅着的（退订的墓碑不算），列表接口生效（照 Multica #9877）。"""
    e = Env()
    a, b = e.create(title="a"), e.create(title="b")
    e.req("POST", f"/issues/{a['id']}/subscribe", e.bob, json={})

    def get(path: str) -> list[str]:
        r = e.req("GET", path, e.bob)
        assert r.status_code == 200, r.text
        return [i["id"] for i in r.json()["result"]["issues"]]

    assert get(f"/spaces/{e.space}/issues?subscribed=true") == [a["id"]]
    assert b["id"] not in get(f"/spaces/{e.space}/issues?subscribed=true")
    e.req("POST", f"/issues/{a['id']}/unsubscribe", e.bob, json={})
    assert get(f"/spaces/{e.space}/issues?subscribed=true") == []


def test_sidebar_counts_use_saved_filters_and_personal_view_visibility() -> None:
    e = Env()
    e.create(title="urgent", priority="urgent")
    e.create(title="not urgent", priority="low")
    views = f"/spaces/{e.space}/issue-views"
    saved = e.req("POST", views, json={
        "name": "Urgent", "config": {"mode": "list", "show_sub_issues": True, "filters": {"priority": ["urgent"]}},
    }).json()["result"]
    counts = e.req("GET", views + "/counts?tz=UTC").json()["result"]
    assert counts["builtin"]["all_issues"] == 2
    assert counts["saved"] == {saved["id"]: 1}
