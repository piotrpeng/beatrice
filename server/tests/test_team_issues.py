"""第 4 项（控制面）：任务、标签、自定义属性、状态库只读。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import ACTOR_EMPLOYEE, ACTOR_MEMBER, iso
from awb_cp.team.issues import can_delete_issue
from awb_cp.team.issue_attachment_refs import repair_description_attachment_ids
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        r = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"},
                          headers=self.alice["headers"])
        self.space = r.json()["result"]["id"]
        h.client.post(f"/team/v1/spaces/{self.space}/members", json={"user_id": self.bob["id"], "role": "member"},
                      headers=self.alice["headers"])
        self.bus: list[tuple[str, dict[str, Any]]] = []
        for name in ("issue.created", "issue.updated", "issue.deleted"):
            h.ctx.bus.on(name, lambda session, _n=name, **kw: self.bus.append((_n, kw)))

    def req(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def create(self, user: dict | None = None, **body: Any) -> dict:
        r = self.req("POST", f"/spaces/{self.space}/issues", user, json={"title": "T", "allow_duplicate": True, **body})
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def patch(self, issue_id: str, user: dict | None = None, **body: Any) -> Any:
        return self.req("PATCH", f"/issues/{issue_id}", user, json=body)

    def list(self, query: str = "", path: str = "issues") -> dict:
        r = self.req("GET", f"/spaces/{self.space}/{path}?{query}")
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def employee(self, owner: dict, *, access: str = "private", archived: bool = False) -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=owner["id"], name="Bot",
                                  engine="claude", access=access, access_members_json=[], starters_json=[],
                                  custom_env_json={}, mcp_config_json={},
                                  archived_at=iso() if archived else None, created_at=iso(), updated_at=iso()))
        return ai["id"]

    def events(self, user: dict | None = None) -> list[dict]:
        return self.h.events_for(user or self.alice)


def test_numbering_prefix_defaults_and_status_validation() -> None:
    e = Env()
    a, b = e.create(title="first"), e.create(title="second", status="backlog", priority="high")
    assert (a["identifier"], b["identifier"]) == ("ACM-1", "ACM-2")
    assert a["status"] == "todo" and a["status_category"] == "unstarted" and a["priority"] == "none"
    assert a["creator_type"] == "member" and a["creator_id"] == e.alice["id"] and a["revision"] == 1
    assert e.req("POST", f"/spaces/{e.space}/issues", json={"title": " "}).json()["code"] == "team_issue_invalid"
    assert e.req("POST", f"/spaces/{e.space}/issues", json={"title": "x", "status": "nope"}).json()["code"] \
        == "team_status_invalid"
    with e.h.ctx.session() as s:
        for key, archived in (("qa", None), ("old", iso())):
            s.add(tm.TeamStatus(id=f"tst_{key}", space_id=e.space, key=key, name=key.upper(), category="started",
                                color="#000000", position=10.0, archived_at=archived, created_at=iso(),
                                updated_at=iso()))
    assert e.patch(a["id"], status="old").status_code == 400
    custom = e.patch(b["id"], status="qa").json()["result"]
    assert (custom["status_category"], custom["status_name"]) == ("started", "QA")
    statuses = e.req("GET", f"/spaces/{e.space}/statuses").json()["result"]
    assert [s["key"] for s in statuses] == ["backlog", "todo", "in_progress", "in_review", "blocked", "qa",
                                            "done", "cancelled"]
    # 新任务排在同状态列最前
    c = e.create(title="third")
    assert c["position"] < a["position"]


def test_repairs_space_number_counter_on_a_real_collision() -> None:
    e = Env()
    assert e.create(title="First")["identifier"] == "ACM-1"
    last = e.create(title="Second")
    with e.h.ctx.session() as session:
        session.get(tm.TeamIssue, last["id"]).number = 100
        session.get(tm.TeamSpace, e.space).issue_counter = 0
    assert e.create(title="Third")["identifier"] == "ACM-101"
    assert e.create(title="Fourth")["identifier"] == "ACM-102"


def test_description_attachment_links_are_validated_and_repaired() -> None:
    e = Env()

    def upload(name: str, mime: str) -> str:
        response = e.h.client.post(f"/team/v1/spaces/{e.space}/blobs", content=b"data",
                                   headers={**e.alice["headers"], "X-Filename": name, "Content-Type": mime})
        assert response.status_code == 200, response.text
        return response.json()["result"]["id"]

    png = upload("shot.png", "image/png")
    doc = upload("readme.txt", "text/plain")
    issue = e.create(description=f"![PNG](attachment://{png})", attachment_ids=[png, doc])
    record = next(attachment["id"] for attachment in issue["attachments"] if attachment["blob_id"] == png)
    original = (
        f"[Screenshot `name`](attachment://{record})\n\n"
        f"`![example](attachment://missing)`\n\n"
        f"    [Indented code](attachment://{record})\n\n"
        f'<!-- [Comment](attachment://{record}) -->\n\n'
        f'<pre>\n[HTML code](attachment://{record})\n</pre>\n\n'
        f'[Example](/guide "[Title](attachment://{record})")'
    )
    fixed = original.replace(record, png, 1)
    saved = e.patch(issue["id"], description=original)
    assert saved.status_code == 200, saved.text
    assert saved.json()["result"]["description"] == fixed
    assert len(saved.json()["result"]["attachments"]) == 2
    metadata = e.req("GET", f"/blobs/{png}/metadata").json()["result"]
    assert metadata == {"blob_id": png, "filename": "shot.png", "content_type": "image/png", "size_bytes": 4}

    for description, expected in (
        ("[missing](attachment://tblob_missing)", "team_attachment_not_found"),
        (f"![text](attachment://{doc})", "team_attachment_not_image"),
        (f"![text][ref]\n\n[ref]: attachment://{doc}", "team_attachment_not_image"),
    ):
        rejected = e.patch(issue["id"], description=description)
        assert rejected.status_code == 400 and rejected.json()["code"] == expected
    other = e.create()
    assert e.patch(other["id"], description=f"[foreign](attachment://{record})").json()["code"] == "team_attachment_not_found"

    unresolvable = "[foreign](attachment://tatt_missing)"
    with e.h.ctx.session() as session:
        row = session.get(tm.TeamIssue, issue["id"])
        row.description = f"{original}\n\n{unresolvable}"
        revision = row.revision
        assert repair_description_attachment_ids(session) == 1
        assert row.description == f"{fixed}\n\n{unresolvable}"
        assert row.revision == revision + 1
        assert repair_description_attachment_ids(session) == 0
    own_edit = f"{fixed}\n\n{unresolvable}\n\nNew text"
    assert e.patch(issue["id"], description=own_edit).json()["result"]["description"] == own_edit
    assert e.patch(issue["id"], description=f"{own_edit}\n\n{unresolvable}").json()["code"] == "team_attachment_not_found"


def test_filters_sort_pagination_and_my_issues() -> None:
    e = Env()
    with e.h.ctx.session() as s:
        s.add(tm.TeamProject(id="tprj_1", space_id=e.space, title="P", created_by=e.alice["id"],
                             created_at=iso(), updated_at=iso()))
    label = e.req("POST", f"/spaces/{e.space}/labels", json={"name": "bug", "color": "#FF0000"}).json()["result"]
    assert label["color"] == "#ff0000"
    emp = e.employee(e.alice, access="space")
    i1 = e.create(title="Fix login bug", priority="urgent", assignee_type="member", assignee_id=e.bob["id"],
                  label_ids=[label["id"]], due_date="2026-11-02")
    i2 = e.create(title="Write docs", priority="low", project_id="tprj_1", due_date="2026-11-01")
    i3 = e.create(e.bob, title="Login page polish", status="in_progress", assignee_type="employee", assignee_id=emp)

    def ids(query: str, path: str = "issues") -> list[str]:
        return [i["identifier"] for i in e.list(query, path)["issues"]]

    assert ids("priority=urgent,low&sort=priority") == ["ACM-1", "ACM-2"]
    assert ids("assignee=none") == ["ACM-2"]
    assert set(ids(f"assignee=member:{e.bob['id']},none")) == {"ACM-1", "ACM-2"}
    assert ids("assignee_types=employee") == ["ACM-3"]
    assert ids(f"creator=member:{e.bob['id']}") == ["ACM-3"]
    assert ids("project=tprj_1") == ["ACM-2"] and set(ids("project=none")) == {"ACM-1", "ACM-3"}
    assert ids(f"label={label['id']}") == ["ACM-1"]
    assert ids("status_category=started") == ["ACM-3"] and ids("status=in_progress") == ["ACM-3"]
    assert set(ids("q=LOGIN")) == {"ACM-1", "ACM-3"} and ids("q=login bug") == ["ACM-1"]
    assert ids("q=ACM-2") == ["ACM-2"] and ids("q=%232") == ["ACM-2"]
    assert ids("sort=title&direction=desc") == ["ACM-2", "ACM-3", "ACM-1"]
    assert ids("sort=due_date") == ["ACM-2", "ACM-1", "ACM-3"]  # 没截止日期的排最后
    assert ids("sort=due_date&direction=desc") == ["ACM-1", "ACM-2", "ACM-3"]
    page = e.list("sort=created_at&limit=2&offset=1")
    assert page["total"] == 3 and [i["identifier"] for i in page["issues"]] == ["ACM-2", "ACM-3"]
    assert next(i for i in e.list()["issues"] if i["id"] == i1["id"])["labels"][0]["name"] == "bug"
    assert e.req("GET", f"/spaces/{e.space}/issues?sort=bogus").status_code == 400
    # 我的任务：alice 创建了 1、2；数字员工是 alice 的 → 3 是 alice「参与的」；bob 被分配了 1
    assert set(ids("scope=created", "my-issues")) == {"ACM-1", "ACM-2"}
    assert ids("scope=involved", "my-issues") == ["ACM-3"]
    assert ids("scope=assigned", "my-issues") == []
    assert set(ids("scope=all", "my-issues")) == {"ACM-1", "ACM-2", "ACM-3"}  # 三类的并集
    bob_all = e.req("GET", f"/spaces/{e.space}/my-issues?scope=all", e.bob).json()["result"]["issues"]
    assert {i["identifier"] for i in bob_all} == {"ACM-1", "ACM-3"}  # 分给 bob 的 1 + bob 创建的 3
    assert e.req("GET", f"/spaces/{e.space}/my-issues?scope=bogus").status_code == 400
    bob_assigned = e.req("GET", f"/spaces/{e.space}/my-issues?scope=assigned", e.bob).json()["result"]["issues"]
    assert [i["id"] for i in bob_assigned] == [i1["id"]]
    # 「我的工作」只含分给本人和关联员工 / 小队的，不含仅由本人创建的任务。
    assert ids("my_work=true") == ["ACM-3"]
    bob_work = e.req("GET", f"/spaces/{e.space}/issues?my_work=true", e.bob).json()["result"]["issues"]
    assert [i["id"] for i in bob_work] == [i1["id"]]
    squad = e.req("POST", f"/spaces/{e.space}/squads", json={"name": "Review", "leader_id": emp}).json()["result"]
    e.create(assignee_type="squad", assignee_id=squad["id"])
    assert set(ids("my_work=true")) == {"ACM-3", "ACM-4"}
    assert e.list("my_work=true", "issues/facets")["total"] == 2
    assert i2 and i3


def test_facet_counts_drop_own_dimension() -> None:
    """筛选菜单每项的任务数：每一维去掉自己的条件，其余维度照常 AND。"""
    e = Env()
    label = e.req("POST", f"/spaces/{e.space}/labels", json={"name": "bug", "color": "#FF0000"}).json()["result"]
    e.create(priority="urgent", assignee_type="member", assignee_id=e.bob["id"], label_ids=[label["id"]])
    e.create(priority="urgent", status="in_progress")
    e.create(e.bob, priority="low", status="in_progress", label_ids=[label["id"]])

    def facets(query: str = "", path: str = "issues/facets") -> dict:
        return e.list(query, path)

    r = facets()
    assert r["total"] == 3
    assert r["facets"]["status"] == {"todo": 1, "in_progress": 2}
    assert r["facets"]["priority"] == {"urgent": 2, "low": 1}
    assert r["facets"]["assignee"] == {f"member:{e.bob['id']}": 1, "none": 2}
    assert r["facets"]["creator"] == {f"member:{e.alice['id']}": 2, f"member:{e.bob['id']}": 1}
    assert r["facets"]["project"] == {"none": 3} and r["facets"]["label"] == {label["id"]: 2, "none": 1}
    # 已选 priority=urgent：priority 这一维不受自己限制（low 仍有 1），其余维度只算 urgent 的
    r = facets("priority=urgent")
    assert r["total"] == 2 and r["facets"]["priority"] == {"urgent": 2, "low": 1}
    assert r["facets"]["label"] == {label["id"]: 1, "none": 1}
    assert sum(r["facets"]["status"].values()) == 2
    # 我的任务口径：scope 跟列表一致
    mine = facets("scope=created")
    assert mine["total"] == 2
    # 数字和列表同口径：同样的条件，列表条数 = 分面里对应的计数
    listed = e.list("priority=urgent&status=todo")["issues"]
    assert len(listed) == 1 == e.list("priority=urgent", "issues/facets")["facets"]["status"]["todo"]
    assert e.req("GET", f"/spaces/{e.space}/issues/facets", e.carol).status_code == 404


def test_facet_counts_scan_properties_and_metadata_once(monkeypatch) -> None:
    """属性 / metadata 筛选在 Python 里扫空间：一次筛选计数请求只扫一遍，不按 7 个维度 + 总数各扫一遍。"""
    from awb_cp.team import issues as issues_mod

    e = Env()
    e.create(priority="urgent")
    calls = {"properties": 0, "metadata": 0}
    real_props, real_md = issues_mod._property_matches, issues_mod._metadata_matches  # noqa: SLF001

    def props(*a):
        calls["properties"] += 1
        return real_props(*a)

    def md(*a):
        calls["metadata"] += 1
        return real_md(*a)

    monkeypatch.setattr(issues_mod, "_property_matches", props)
    monkeypatch.setattr(issues_mod, "_metadata_matches", md)
    r = e.list("property=prop_missing:x&metadata=k=1", "issues/facets")
    assert r["total"] == 0 and calls == {"properties": 1, "metadata": 1}


def test_project_status_filter_and_facets() -> None:
    """筛选「项目状态」：按任务所属项目的状态命中，没有项目的任务不算；facets 里这一维去掉自己的条件。"""
    e = Env()
    with e.h.ctx.session() as s:
        for pid, status in (("tprj_a", "in_progress"), ("tprj_b", "paused")):
            s.add(tm.TeamProject(id=pid, space_id=e.space, title=pid, status=status,
                                 created_by=e.alice["id"], created_at=iso(), updated_at=iso()))
    a1, a2 = e.create(project_id="tprj_a"), e.create(project_id="tprj_a", priority="high")
    b1, free = e.create(project_id="tprj_b"), e.create()
    got = {i["id"] for i in e.list("project_status=in_progress")["issues"]}
    assert got == {a1["id"], a2["id"]}
    got = {i["id"] for i in e.list("project_status=in_progress,paused")["issues"]}
    assert got == {a1["id"], a2["id"], b1["id"]} and free["id"] not in got
    r = e.list("project_status=paused&priority=high", "issues/facets")
    # 项目状态这一维不受自己限制：priority=high 只剩 a2，仍显示 in_progress:1
    assert r["facets"]["project_status"] == {"in_progress": 1}
    assert e.list("", "issues/facets")["facets"]["project_status"] == {"in_progress": 2, "paused": 1}


def test_parent_cycle_stage_and_children_groups() -> None:
    e = Env()
    with e.h.ctx.session() as s:
        s.add(tm.TeamProject(id="tprj_1", space_id=e.space, title="P", created_by=e.alice["id"],
                             created_at=iso(), updated_at=iso()))
    parent = e.create(title="parent", project_id="tprj_1")
    c1 = e.create(title="c1", parent_id=parent["id"], stage=1)
    c2 = e.create(title="c2", parent_id=parent["id"], stage=2)
    c3 = e.create(title="c3", parent_id=parent["id"])
    assert c1["project_id"] == "tprj_1"  # 子任务继承父任务的项目
    assert e.patch(parent["id"], parent_id=parent["id"]).json()["error"] == "an issue cannot be its own parent"
    grand = e.create(title="g", parent_id=c1["id"])
    r = e.patch(parent["id"], parent_id=grand["id"])
    assert r.status_code == 400 and r.json()["code"] == "team_issue_parent_cycle"
    assert e.req("POST", f"/spaces/{e.space}/issues", json={"title": "x", "stage": 1}).status_code == 400
    assert e.patch(c3["id"], stage=0).status_code == 400
    assert e.patch(c1["id"], status="done").status_code == 200
    kids = e.req("GET", f"/issues/{parent['id']}/children").json()["result"]
    assert [g["stage"] for g in kids["groups"]] == [1, 2, None]
    assert kids["groups"][0] == {"stage": 1, "issue_ids": [c1["id"]], "total": 1, "closed": 1}
    assert [i["id"] for i in kids["issues"]] == [c1["id"], c2["id"], c3["id"]]
    # 脱离父任务后阶段一并清掉
    detached = e.patch(c2["id"], parent_id=None).json()["result"]
    assert detached["parent_id"] is None and detached["stage"] is None
    other = Env()
    foreign = other.create(title="foreign")
    assert e.patch(c3["id"], parent_id=foreign["id"]).status_code == 400


def test_delete_property_hides_it_everywhere() -> None:
    e = Env()
    prop = e.req("POST", f"/spaces/{e.space}/properties", json={"name": "Points", "type": "number"}).json()["result"]
    issue = e.create()
    assert e.patch(issue["id"], properties={prop["id"]: 3}).status_code == 200
    assert e.req("DELETE", f"/properties/{prop['id']}", e.bob).status_code == 403
    assert e.req("DELETE", f"/properties/{prop['id']}").json()["result"] == {"id": prop["id"], "deleted": True}
    assert e.req("GET", f"/spaces/{e.space}/properties?include_archived=true").json()["result"] == []
    assert e.req("PATCH", f"/properties/{prop['id']}", json={"name": "x"}).status_code == 404
    assert e.req("DELETE", f"/properties/{prop['id']}").status_code == 404
    assert e.patch(issue["id"], properties={prop["id"]: 4}).json()["code"] == "team_property_archived"
    assert "property:deleted" in [ev["type"] for ev in e.events()]


def test_labels_and_properties_validation() -> None:
    e = Env()
    other = Env()
    foreign_label = other.req("POST", f"/spaces/{other.space}/labels",
                              json={"name": "x", "color": "#000000"}).json()["result"]
    label = e.req("POST", f"/spaces/{e.space}/labels", e.bob, json={"name": "bug", "color": "#00ff00"})
    assert label.status_code == 200  # 标签任何成员都能管
    assert e.req("POST", f"/spaces/{e.space}/labels", json={"name": "BUG", "color": "#00ff00"}).status_code == 409
    assert e.req("POST", f"/spaces/{e.space}/labels", json={"name": "y", "color": "red"}).status_code == 400
    issue = e.create()
    r = e.patch(issue["id"], label_ids=[foreign_label["id"]])
    assert r.status_code == 400 and r.json()["code"] == "team_label_not_found"
    lid = label.json()["result"]["id"]
    assert e.req("POST", f"/issues/{issue['id']}/labels", json={"label_id": lid}).json()["result"]["labels"][0]["id"] == lid
    kinds = [ev["type"] for ev in e.events()]
    assert "issue_labels:changed" in kinds and "label:created" in kinds
    assert e.req("DELETE", f"/issues/{issue['id']}/labels/{lid}").json()["result"]["labels"] == []
    acts = [a for a in e.req("GET", f"/issues/{issue['id']}/timeline").json()["result"]["entries"]
            if a.get("action") == "labels_changed"]
    assert [(a["details"]["from"], a["details"]["to"]) for a in acts] == [([], [lid]), ([lid], [])]
    assert acts[0]["details"]["names"] == {lid: "bug"} and acts[0]["actor_id"] == e.alice["id"]

    # 属性定义：只有 owner/admin
    body = {"name": "Severity", "type": "select",
            "config": {"options": [{"name": "S1", "color": "#ff0000"}, {"name": "S2", "color": "#00ff00"}]}}
    assert e.req("POST", f"/spaces/{e.space}/properties", e.bob, json=body).status_code == 403
    sev = e.req("POST", f"/spaces/{e.space}/properties", json=body).json()["result"]
    s1, s2 = (o["id"] for o in sev["config"]["options"])
    pts = e.req("POST", f"/spaces/{e.space}/properties", json={"name": "Points", "type": "number"}).json()["result"]
    owner = e.req("POST", f"/spaces/{e.space}/properties", json={"name": "Owner", "type": "actor"}).json()["result"]
    tags = e.req("POST", f"/spaces/{e.space}/properties",
                 json={"name": "Tags", "type": "multi_select", "config": body["config"]}).json()["result"]
    t1, t2 = (o["id"] for o in tags["config"]["options"])
    assert e.req("POST", f"/spaces/{e.space}/properties", json={"name": "Bad", "type": "nope"}).status_code == 400
    assert e.req("POST", f"/spaces/{e.space}/properties", json={"name": "Bad", "type": "select"}).status_code == 400

    def code(props: dict) -> int:
        return e.patch(issue["id"], properties=props).status_code

    assert code({sev["id"]: "nope"}) == 400
    assert code({pts["id"]: "3"}) == 400 and code({pts["id"]: True}) == 400
    assert code({owner["id"]: f"member:{e.carol['id']}"}) == 400  # 不是成员
    assert code({"tprop_missing": 1}) == 400
    r = e.patch(issue["id"], properties={sev["id"]: s1, pts["id"]: 3, owner["id"]: f"member:{e.bob['id']}",
                                         tags["id"]: [t2, t1, t2]})
    assert r.status_code == 200, r.text
    props = r.json()["result"]["properties"]
    assert props == {sev["id"]: s1, pts["id"]: 3, owner["id"]: f"member:{e.bob['id']}", tags["id"]: [t1, t2]}
    # null 删除单个值；在用的选项不能删
    assert e.req("PATCH", f"/properties/{sev['id']}", json={"config": {"options": [
        {"id": s2, "name": "S2", "color": "#00ff00"}]}}).status_code == 409
    assert pts["id"] not in e.patch(issue["id"], properties={pts["id"]: None}).json()["result"]["properties"]
    e.req("PATCH", f"/properties/{pts['id']}", json={"archived": True})
    assert code({pts["id"]: 1}) == 400
    assert [p["name"] for p in e.req("GET", f"/spaces/{e.space}/properties").json()["result"]] \
        == ["Severity", "Owner", "Tags"]


def test_label_list_reports_usage_count() -> None:
    e = Env()
    used = e.req("POST", f"/spaces/{e.space}/labels", json={"name": "used", "color": "#00ff00"}).json()["result"]
    e.req("POST", f"/spaces/{e.space}/labels", json={"name": "idle", "color": "#00ff00"})
    issues = [e.create() for _ in range(2)]
    for issue in issues:
        e.req("POST", f"/issues/{issue['id']}/labels", json={"label_id": used["id"]})
    counts = lambda: {x["name"]: x["usage_count"] for x in e.req("GET", f"/spaces/{e.space}/labels").json()["result"]}
    assert counts() == {"used": 2, "idle": 0}
    e.req("DELETE", f"/issues/{issues[0]['id']}/labels/{used['id']}")
    assert counts() == {"used": 1, "idle": 0}
    e.req("DELETE", f"/issues/{issues[1]['id']}")  # 删任务后标签使用数归零
    assert counts() == {"used": 0, "idle": 0}


def test_list_property_types_multi_text_and_multi_url() -> None:
    """multi_text / multi_url（照 Multica）：非空字符串数组，去重保序，最多 20 项，逐项按 text / url 校验；筛选命中任一项。"""
    e = Env()
    issue = e.create()
    other = e.create()
    notes = e.req("POST", f"/spaces/{e.space}/properties", json={"name": "Notes", "type": "multi_text"}).json()["result"]
    links = e.req("POST", f"/spaces/{e.space}/properties", json={"name": "Links", "type": "multi_url"}).json()["result"]
    assert notes["type"] == "multi_text" and links["type"] == "multi_url"

    def code(props: dict) -> int:
        return e.patch(issue["id"], properties=props).status_code

    for bad in ("a", [], [1], ["  "], ["x" * 2001], [str(i) for i in range(21)]):
        assert code({notes["id"]: bad}) == 400, bad
    for bad in ("https://a.com", [], ["ftp://a.com"], ["not a url"], ["https://a.com/" + "x" * 2048]):
        assert code({links["id"]: bad}) == 400, bad
    r = e.patch(issue["id"], properties={notes["id"]: ["b", "a", "b"], links["id"]: [" https://a.com ", "http://b.com", "https://a.com"]})
    assert r.status_code == 200, r.text
    assert r.json()["result"]["properties"] == {notes["id"]: ["b", "a"], links["id"]: ["https://a.com", "http://b.com"]}
    e.patch(other["id"], properties={notes["id"]: ["z"]})

    def found(query: str) -> list[str]:
        res = e.req("GET", f"/spaces/{e.space}/issues?{query}").json()["result"]["issues"]
        return sorted(i["id"] for i in res)

    assert found(f"property={notes['id']}:a") == [issue["id"]]
    assert found(f"property={notes['id']}:a&property={notes['id']}:z") == sorted([issue["id"], other["id"]])
    assert found(f"property={links['id']}:__none__") == [other["id"]]


def test_revision_bus_events_activity_and_outcomes() -> None:
    e = Env()

    def fake_trigger(session, outcomes, **kw):  # 第 9 项的订阅方会这样填触发结果
        outcomes.append({"target_type": "employee", "target_id": "x", "status": "queued", "reason_code": "queued"})

    e.h.ctx.bus.on("issue.updated", fake_trigger)
    issue = e.create(suppress_run=True)
    name, kw = e.bus[-1]
    assert name == "issue.created" and kw["suppress_run"] is True and kw["actor_type"] == "member"
    assert kw["issue"].id == issue["id"] and kw["run_id"] is None
    r = e.patch(issue["id"], title="T2", status="in_progress", assignee_type="member", assignee_id=e.bob["id"],
                description="hello", due_date="2026-12-01")
    res = r.json()["result"]
    assert res["revision"] == 2 and res["trigger_outcomes"][0]["status"] == "queued"
    name, kw = e.bus[-1]
    assert name == "issue.updated" and kw["suppress_run"] is False
    assert {"title", "status", "assignee_type", "assignee_id", "description", "due_date"} <= kw["changes"]
    assert kw["prev"]["status"] == "todo" and kw["prev"]["title"] == "T" and kw["prev"]["assignee_id"] is None
    # 没有变化：不写库、不发事件
    n = len(e.bus)
    assert e.patch(issue["id"], title="T2").json()["result"]["revision"] == 2 and len(e.bus) == n
    conflict = e.patch(issue["id"], title="T3", expected_revision=1)
    assert conflict.status_code == 409 and conflict.json()["data"]["issue"]["revision"] == 2
    actions = [a["action"] for a in e.req("GET", f"/issues/{issue['id']}/timeline").json()["result"]["entries"]]
    assert actions[0] == "created"
    assert {"title_changed", "status_changed", "assignee_changed", "description_updated", "due_date_changed"} \
        <= set(actions)
    upd = [ev for ev in e.events() if ev["type"] == "issue:updated"][-1]
    assert upd["payload"]["issue_revision"] == 2 and upd["payload"]["issue"]["title"] == "T2"
    # 广播的 prev 不带标题 / 描述原文（进程内 bus 的 prev 仍是全量，上面已断言），客户端读的字段都在
    assert "title" not in upd["payload"]["prev"] and "description" not in upd["payload"]["prev"]
    assert upd["payload"]["prev"]["status"] == "todo" and upd["payload"]["prev"]["assignee_id"] is None
    # 数字员工经服务函数写入
    emp = e.employee(e.alice, access="space")
    with e.h.ctx.session() as s:
        svc = e.h.ctx.services["issues"]
        row = svc.create_issue(s, e.h.ctx, space_id=e.space, allow_duplicate=True, actor_type=ACTOR_EMPLOYEE, actor_id=emp,
                               fields={"title": "by bot", "parent_id": issue["id"]}, run_id="trun_x")
        assert svc.identifier(s, row) == "ACM-2" and svc.issue_view(s, row)["creator_type"] == "employee"
        svc.update_issue(s, e.h.ctx, row.id, actor_type="system", actor_id="", fields={"status": "in_progress"},
                         suppress_run=True, run_id="trun_x")
    assert [(n, kw["run_id"]) for n, kw in e.bus[-2:]] == [("issue.created", "trun_x"), ("issue.updated", "trun_x")]
    assert e.bus[-1][1]["suppress_run"] is True


def test_assignee_validation_and_access() -> None:
    e = Env()
    private = e.employee(e.alice)
    archived = e.employee(e.alice, access="space", archived=True)
    issue = e.create()
    assert e.patch(issue["id"], e.bob, assignee_type="employee", assignee_id=private).status_code == 403
    assert e.patch(issue["id"], assignee_type="employee", assignee_id=private).status_code == 200
    assert e.patch(issue["id"], assignee_type="employee", assignee_id=archived).status_code == 400
    assert e.patch(issue["id"], assignee_type="member", assignee_id=e.carol["id"]).status_code == 400
    assert e.patch(issue["id"], assignee_type="member", assignee_id=None).status_code == 400
    assert e.patch(issue["id"], assignee_type="robot", assignee_id="x").status_code == 400
    with e.h.ctx.session() as s:
        s.add(tm.TeamSquad(id="tsq_1", space_id=e.space, name="Sq", leader_id=private, creator_id=e.alice["id"],
                           created_at=iso(), updated_at=iso()))
    assert e.patch(issue["id"], assignee_type="squad", assignee_id="tsq_1").status_code == 200
    cleared = e.patch(issue["id"], assignee_type=None, assignee_id=None).json()["result"]
    assert cleared["assignee_type"] is None


def test_delete_cascades_and_detaches_children() -> None:
    e = Env()
    parent, other = e.create(title="p"), e.create(title="other")
    child = e.create(title="c", parent_id=parent["id"], stage=1)
    blob = e.h.client.post(f"/team/v1/spaces/{e.space}/blobs", content=b"x",
                           headers={**e.alice["headers"], "X-Filename": "a.txt"}).json()["result"]
    c = e.req("POST", f"/issues/{parent['id']}/comments", json={"content": "hi", "attachment_ids": [blob["id"]]})
    e.req("POST", f"/comments/{c.json()['result']['id']}/reactions", json={"emoji": "👍"})
    e.req("POST", f"/issues/{parent['id']}/reactions", json={"emoji": "🎉"})
    assert e.req("DELETE", f"/issues/{parent['id']}", e.bob).status_code == 403  # 普通成员删别人建的不行
    assert e.req("DELETE", f"/issues/{parent['id']}").status_code == 200  # 创建者（也是 owner）可以删
    assert e.bus[-1][0] == "issue.deleted" and e.bus[-1][1]["issue"].id == parent["id"]
    assert e.req("GET", f"/issues/{parent['id']}").status_code == 404
    kid = e.req("GET", f"/issues/{child['id']}").json()["result"]
    assert kid["parent_id"] is None and kid["stage"] is None
    with e.h.ctx.session() as s:
        for model in (tm.TeamComment, tm.TeamAttachment, tm.TeamActivity):
            assert s.scalars(select(model).where(model.issue_id == parent["id"])).all() == []
        assert s.scalars(select(tm.TeamReaction)).all() == []
    assert any(ev["type"] == "issue:deleted" and ev["payload"]["issue_id"] == parent["id"] for ev in e.events())
    assert other


def test_delete_permission_creator_employee_owner_and_batch_all_or_nothing() -> None:
    e = Env()
    mine, theirs, emp_issue = e.create(e.bob, title="bob's"), e.create(title="alice's"), e.create(title="emp's")
    emp = e.employee(e.bob)
    with e.h.ctx.session() as s:
        s.get(tm.TeamIssue, emp_issue["id"]).creator_type, s.get(tm.TeamIssue, emp_issue["id"]).creator_id = (
            ACTOR_EMPLOYEE, emp)
    assert e.req("DELETE", f"/issues/{theirs['id']}", e.bob).status_code == 403
    # 批量：有一条不许删 → 整批 403，自己那条也不删
    assert e.req("POST", f"/spaces/{e.space}/issues/batch-delete", e.bob,
                 json={"issue_ids": [mine["id"], theirs["id"]]}).status_code == 403
    assert e.req("GET", f"/issues/{mine['id']}", e.bob).status_code == 200
    # 自己名下数字员工建的任务可删
    assert e.req("DELETE", f"/issues/{emp_issue['id']}", e.bob).status_code == 200
    deleted = e.req("POST", f"/spaces/{e.space}/issues/batch-delete", e.bob,
                    json={"issue_ids": [mine["id"], emp_issue["id"]]}).json()["result"]
    assert deleted["deleted"] == 1
    assert deleted["results"][0] == {"issue_id": mine["id"], "outcome": "deleted"}
    assert deleted["results"][1]["issue_id"] == emp_issue["id"]
    assert deleted["results"][1]["outcome"] == "skipped"
    assert deleted["results"][1]["code"] == "team_issue_not_found"
    # 空间 owner 删任意任务
    assert e.req("DELETE", f"/issues/{theirs['id']}").status_code == 200
    with e.h.ctx.session() as s:
        issue = s.get(tm.TeamIssue, e.create(title="x")["id"])
        assert can_delete_issue(s, issue, actor_type=ACTOR_MEMBER, actor_id=e.alice["id"])
        assert not can_delete_issue(s, issue, actor_type=ACTOR_MEMBER, actor_id=e.bob["id"])
        assert not can_delete_issue(s, issue, actor_type=ACTOR_EMPLOYEE, actor_id=emp)


def test_outsider_gets_404_everywhere() -> None:
    e = Env()
    issue = e.create()
    label = e.req("POST", f"/spaces/{e.space}/labels", json={"name": "l", "color": "#000000"}).json()["result"]
    mine = e.req("POST", f"/issues/{issue['id']}/comments", json={"content": "owner says"}).json()["result"]
    c = e.carol
    for method, path, body in (
        ("GET", f"/spaces/{e.space}/issues", None),
        ("GET", f"/spaces/{e.space}/my-issues", None),
        ("POST", f"/spaces/{e.space}/issues", {"title": "x"}),
        ("GET", f"/issues/{issue['id']}", None),
        ("PATCH", f"/issues/{issue['id']}", {"title": "x"}),
        ("DELETE", f"/issues/{issue['id']}", None),
        ("GET", f"/issues/{issue['id']}/children", None),
        ("GET", f"/spaces/{e.space}/labels", None),
        ("PATCH", f"/labels/{label['id']}", {"name": "z"}),
        ("GET", f"/issues/{issue['id']}/comments", None),
        ("POST", f"/issues/{issue['id']}/comments", {"content": "x"}),
        ("GET", f"/issues/{issue['id']}/timeline", None),
        ("PATCH", f"/comments/{mine['id']}", {"content": "z"}),
        ("GET", f"/spaces/{e.space}/properties", None),
        ("GET", f"/spaces/{e.space}/statuses", None),
        ("GET", "/issues/tiss_missing", None),
    ):
        assert e.req(method, path, c, json=body).status_code == 404, (method, path)
    assert e.req("GET", f"/issues/{issue['id']}").json()["result"]["title"] == "T"


def test_comment_edit_is_author_or_space_owner() -> None:
    e = Env()
    issue = e.create()
    theirs = e.req("POST", f"/issues/{issue['id']}/comments", e.alice, json={"content": "owner says"}).json()["result"]
    r = e.req("PATCH", f"/comments/{theirs['id']}", e.bob, json={"content": "bob edits"})
    assert r.status_code == 403, r.text
    mine = e.req("POST", f"/issues/{issue['id']}/comments", e.bob, json={"content": "bob says"}).json()["result"]
    r = e.req("PATCH", f"/comments/{mine['id']}", e.alice, json={"content": "edited by owner"})
    assert r.status_code == 200 and r.json()["result"]["content"] == "edited by owner", r.text


def test_expected_revision_is_validated_and_multiselect_option_removal() -> None:
    e = Env()
    issue = e.create()
    r = e.patch(issue["id"], title="T2", expected_revision="x")
    assert r.status_code == 400
    assert e.patch(issue["id"], title="T2", expected_revision=issue["revision"]).status_code == 200
    assert e.patch(issue["id"], title="T3", expected_revision=issue["revision"]).status_code == 409
    # 多选属性：值是 list，删掉在用的选项报 409，删掉没人用的选项正常
    body = {"name": "Tags", "type": "multi_select",
            "config": {"options": [{"name": "A", "color": "#ff0000"}, {"name": "B", "color": "#00ff00"}]}}
    tags = e.req("POST", f"/spaces/{e.space}/properties", json=body).json()["result"]
    a, b = (o["id"] for o in tags["config"]["options"])
    assert e.patch(issue["id"], properties={tags["id"]: [a]}).status_code == 200
    only_a = {"config": {"options": [{"id": a, "name": "A", "color": "#ff0000"}]}}
    only_b = {"config": {"options": [{"id": b, "name": "B", "color": "#00ff00"}]}}
    denied = e.req("PATCH", f"/properties/{tags['id']}", json=only_b)
    assert denied.status_code == 409 and denied.json()["code"] == "team_property_option_in_use"
    # 409 后选项没被改、任务上的属性值没被改
    props = e.req("GET", f"/spaces/{e.space}/properties").json()["result"]
    assert [o["id"] for p in props if p["id"] == tags["id"] for o in p["config"]["options"]] == [a, b]
    assert e.req("GET", f"/issues/{issue['id']}").json()["result"]["properties"] == {tags["id"]: [a]}
    assert e.req("PATCH", f"/properties/{tags['id']}", json=only_a).status_code == 200
    assert e.req("PATCH", f"/properties/{tags['id']}", json={"position": "x"}).status_code == 400


def test_date_and_number_search_inputs_are_validated() -> None:
    e = Env()
    issue = e.create()
    for bad in ("2026-W45-1", "20261102", "2026-1-2", "0001-01-01", "9999-12-31"):
        assert e.patch(issue["id"], due_date=bad).status_code == 400, bad
    assert e.patch(issue["id"], due_date="2026-11-02").status_code == 200
    assert e.patch(issue["id"], due_date="1900-01-01").status_code == 200
    assert e.patch(issue["id"], due_date="2200-12-31").status_code == 200
    assert e.patch(issue["id"], position="x").status_code == 400
    r = e.req("GET", f"/spaces/{e.space}/issues?q=ACM-99999999999999999999")
    assert r.status_code == 200 and r.json()["result"]["issues"] == []


def test_select_property_takes_up_to_200_options() -> None:
    """照 Multica #9712：下拉选项上限 200；201 个报 400，单选和多选都适用。"""
    e = Env()
    opts = [{"name": f"o{i}", "color": "#ff0000"} for i in range(200)]
    for kind in ("select", "multi_select"):
        prop = e.req("POST", f"/spaces/{e.space}/properties", json={"name": f"Big {kind}", "type": kind,
                                                                    "config": {"options": opts}}).json()["result"]
        assert len(prop["config"]["options"]) == 200
        over = e.req("POST", f"/spaces/{e.space}/properties", json={
            "name": f"Over {kind}", "type": kind,
            "config": {"options": opts + [{"name": "one more", "color": "#00ff00"}]}})
        assert over.status_code == 400 and "1 to 200 options" in over.text


def test_stale_title_or_description_is_a_conflict_and_each_save_bumps_revision() -> None:
    e = Env()
    issue = e.create(description="acc first")
    rev = issue["revision"]
    assert e.patch(issue["id"], description="acc theirs", expected_revision=rev).status_code == 200
    for body in ({"title": "acc mine"}, {"description": "acc mine"}):
        r = e.patch(issue["id"], expected_revision=rev, **body)
        assert (r.status_code, r.json()["code"]) == (409, "team_issue_revision_conflict"), r.text
    got = e.req("GET", f"/issues/{issue['id']}").json()["result"]
    assert (got["title"], got["description"], got["revision"]) == ("T", "acc theirs", rev + 1)
    saved = e.patch(issue["id"], description="acc mine", expected_revision=got["revision"])
    assert saved.status_code == 200 and saved.json()["result"]["revision"] == rev + 2


def test_each_field_edit_bumps_revision_and_timeline_keeps_order() -> None:
    e = Env()
    issue = e.create()
    assert issue["revision"] == 1
    steps = ({"title": "renamed"}, {"status": "in_progress"}, {"priority": "high"},
             {"assignee_type": "member", "assignee_id": e.alice["id"]})
    for n, body in enumerate(steps, start=2):
        r = e.patch(issue["id"], **body)
        assert r.status_code == 200 and r.json()["result"]["revision"] == n, r.text
    assert e.patch(issue["id"], status="acc-no-such-status").status_code == 400
    detail = e.req("GET", f"/issues/{issue['id']}").json()["result"]
    assert detail["status"] == "in_progress" and detail["revision"] == 5
    entries = e.req("GET", f"/issues/{issue['id']}/timeline").json()["result"]["entries"]
    assert [x["action"] for x in entries if x["type"] == "activity"] == [
        "created", "title_changed", "status_changed", "priority_changed", "assignee_changed"]


def test_slow_issue_list_logs_phases_under_its_request_id(monkeypatch, caplog) -> None:
    from awb_cp.team import issues

    env = Env()
    monkeypatch.setattr(issues, "ISSUE_LIST_SLOW_SEC", 0)
    response = env.h.client.get(f"/team/v1/spaces/{env.space}/issues", headers=env.alice["headers"])
    assert response.status_code == 200
    request_id = response.headers["x-request-id"]
    line = next(r.message for r in caplog.records if f"request_id={request_id}" in r.message)
    assert all(field in line for field in ("before_handler_ms=", "checkout_ms=", "sql_ms=", "assembly_ms=", "json_ms="))


def test_my_work_filters_squads_without_changing_my_issues_all_union() -> None:
    e = Env()
    leader = e.employee(e.alice, access="space")
    sq = e.req("POST", f"/spaces/{e.space}/squads", json={"name": "Review", "leader_id": leader}).json()["result"]
    assert e.req("POST", f"/squads/{sq['id']}/members",
                 json={"member_type": "member", "member_id": e.bob["id"]}).status_code == 200
    issue = e.create(assignee_type="squad", assignee_id=sq["id"])

    def ids(path):
        response = e.req("GET", f"/spaces/{e.space}/{path}", e.bob)
        return {row["id"] for row in response.json()["result"]["issues"]}

    assert issue["id"] not in ids("issues?my_work=true")
    assert issue["id"] in ids("my-issues?scope=involved")
    assert issue["id"] in ids("my-issues?scope=all")
