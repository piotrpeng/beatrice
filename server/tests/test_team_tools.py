"""第 7 项控制面：数字员工的 MCP 工具（身份、空间隔离、参数校验、回复守卫、评论读取、附件）。"""

from __future__ import annotations

import base64
import uuid
from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_token, sha256_hex
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob = h.add_user("alice"), h.add_user("bob")
        self.space = self.new_space("Acme", "acme", "ACM")
        self.emp = self.employee(self.space, "Eve")

    def new_space(self, name: str, slug: str, prefix: str) -> str:
        r = self.h.client.post("/team/v1/spaces", json={"name": name, "slug": slug, "issue_prefix": prefix},
                               headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]["id"]

    def employee(self, space: str, name: str) -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        self.h.store.assign_user(ai["id"], self.h.default_node["id"])
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=space, owner_id=self.alice["id"], name=name,
                                  engine="claude", access="space", access_members_json=[], starters_json=[],
                                  custom_env_json={"SECRET": "x"}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def issue(self, space: str | None = None, **body: Any) -> dict:
        r = self.h.client.post(f"/team/v1/spaces/{space or self.space}/issues", json={"title": "T", "allow_duplicate": True, **body},
                               headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def comment(self, issue_id: str, content: str = "hi", parent: str | None = None) -> str:
        r = self.h.client.post(f"/team/v1/issues/{issue_id}/comments", json={"content": content, "parent_id": parent},
                               headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]["id"]

    def token(self, *, issue_id: str | None = None, trigger_comment_id: str | None = None,
              employee: str | None = None, space: str | None = None,
              chat_id: str | None = None) -> tuple[str, str]:
        run_id, token = f"trun_{uuid.uuid4().hex}", new_token("trt")
        with self.h.ctx.session() as s:
            owner_id = s.get(tm.TeamEmployee, employee or self.emp).owner_id
            s.add(tm.TeamRun(id=run_id, space_id=space or self.space, employee_id=employee or self.emp, kind="chat" if chat_id else "issue",
                             chat_id=chat_id, issue_id=issue_id, node_id=self.h.default_node["id"], status="running", trigger_source="mention" if trigger_comment_id
                             else "assign", trigger_comment_id=trigger_comment_id, coalesced_comment_ids_json=[],
                             delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                             originator_user_id=owner_id, created_at=iso()))
            s.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=employee or self.emp,
                                  space_id=space or self.space, expires_at=iso_after(3600), created_at=iso()))
        return token, run_id

    def call(self, token: str, name: str, args: dict | None = None) -> Any:
        return self.h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args or {}},
                                  headers=self.h.default_node["headers"])

    def ok(self, token: str, name: str, args: dict | None = None) -> Any:
        r = self.call(token, name, args)
        assert r.status_code == 200, r.text
        return r.json()["result"]


def test_identity_only_from_token() -> None:
    e = Env()
    issue = e.issue()
    token, run_id = e.token(issue_id=issue["id"])
    bad = e.call(token, "issue_comment_add", {"issue_id": issue["identifier"], "content": "x", "employee_id": "u"})
    assert bad.status_code == 400 and bad.json()["code"] == "INVALID_ARGS"
    assert "employee_id" in bad.json()["error"]
    c = e.ok(token, "issue_comment_add", {"issue_id": issue["identifier"], "content": "done"})
    assert (c["author_type"], c["author_id"], c["source_run_id"]) == ("employee", e.emp, run_id)
    e.ok(token, "issue_status", {"issue_id": issue["identifier"], "status": "in_review"})
    with e.h.ctx.session() as s:
        act = s.query(tm.TeamActivity).filter(tm.TeamActivity.action == "status_changed").one()
        assert (act.actor_type, act.actor_id) == ("employee", e.emp)
        assert s.get(tm.TeamIssue, issue["id"]).status == "in_review"
    assert e.call("trt_forged", "issue_get", {"issue_id": issue["id"]}).status_code == 403


def test_cross_space_reads_are_not_found() -> None:
    e = Env()
    other = e.new_space("Other", "other", "OTH")
    foreign = e.issue(other)
    foreign_comment = e.comment(foreign["id"])
    foreign_emp = e.employee(other, "Mallory")
    e.issue()  # ACM-1：同号的本空间任务
    token, _ = e.token()
    for name, args in (("issue_get", {"issue_id": foreign["id"]}), ("issue_get", {"issue_id": "OTH-1"}),
                       ("issue_comment_resolve", {"comment_id": foreign_comment}),
                       ("employee_get", {"employee_id": foreign_emp})):
        r = e.call(token, name, args)
        assert r.status_code == 404, (name, r.text)
    assert e.ok(token, "issue_get", {"issue_id": "1"})["identifier"] == "ACM-1"
    assert [i["identifier"] for i in e.ok(token, "issue_list")["issues"]] == ["ACM-1"]


def test_invalid_args_carry_schema_and_unknown_tool_lists_available() -> None:
    e = Env()
    token, _ = e.token()
    r = e.call(token, "issue_create", {"priority": "asap"})
    body = r.json()
    assert r.status_code == 400 and body["code"] == "INVALID_ARGS"
    assert body["data"]["schema"]["required"] == ["title"] and "title" in body["data"]["schema"]["properties"]
    assert any("priority" in err for err in body["data"]["errors"])
    r = e.call(token, "issue_destroy")
    assert r.status_code == 404 and r.json()["code"] == "UNKNOWN_TOOL" and "issue_get" in r.json()["data"]["available"]


def test_reply_guard_for_comment_triggered_runs() -> None:
    e = Env()
    issue, elsewhere = e.issue(), e.issue()
    trigger = e.comment(issue["id"], "@Eve please look")
    token, _ = e.token(issue_id=issue["id"], trigger_comment_id=trigger)
    r = e.call(token, "issue_comment_add", {"issue_id": issue["id"], "content": "top level"})
    assert r.status_code == 409 and r.json()["code"] == "REPLY_PARENT_REQUIRED"
    assert trigger in r.json()["error"] and r.json()["data"]["trigger_comment_id"] == trigger
    other = e.comment(issue["id"], "unrelated")
    r = e.call(token, "issue_comment_add", {"issue_id": issue["id"], "content": "x", "parent": other})
    assert r.status_code == 409
    reply = e.ok(token, "issue_comment_add", {"issue_id": issue["id"], "content": "on it", "parent": trigger})
    assert reply["thread_root_id"] == trigger
    e.ok(token, "issue_comment_add", {"issue_id": elsewhere["id"], "content": "other issue is fine"})


def test_comment_add_goes_through_service_with_employee_actor() -> None:
    e = Env()
    issue = e.issue()
    token, run_id = e.token(issue_id=issue["id"])
    seen: list[dict] = []
    real = e.h.ctx.services["comments"]

    class Spy:
        def __getattr__(self, name: str) -> Any:
            return getattr(real, name)

        def create_comment(self, session: Any, ctx: Any, **kw: Any) -> Any:
            seen.append(kw)
            return real.create_comment(session, ctx, **kw)

    e.h.ctx.services["comments"] = Spy()
    e.ok(token, "issue_comment_add", {"issue_id": issue["id"], "content": "hello", "type": "progress_update"})
    assert seen[0]["actor_type"] == "employee" and seen[0]["actor_id"] == e.emp and seen[0]["run_id"] == run_id
    assert seen[0]["type"] == "progress_update"
    r = e.call(token, "issue_comment_add", {"issue_id": issue["id"], "content": "x", "type": "system"})
    assert r.status_code == 400 and r.json()["code"] == "INVALID_ARGS"


def test_list_tools_categories() -> None:
    e = Env()
    token, _ = e.token()
    r = e.h.client.post("/team/node/v1/tools/list", json={"token": token}, headers=e.h.default_node["headers"])
    cats = {c["name"]: c["tool_count"] for c in r.json()["result"]["categories"]}
    expected = {t.category for t in e.h.ctx.tools.all()}
    # 任务运行使用员工身份，个人快捷操作只在 Solo 工具列表出现。
    assert set(cats) == expected - {"quick_action"}
    assert {"issue", "comment", "project", "label", "property", "space", "employee", "attachment", "repo"} <= expected
    assert cats["comment"] == 6
    tools = e.h.client.post("/team/node/v1/tools/list", json={"token": token, "category": "comment"},
                            headers=e.h.default_node["headers"]).json()["result"]["tools"]
    assert {t["name"] for t in tools} >= {"issue_comment_add", "issue_comment_list"}
    assert all(t["input_schema"]["type"] == "object" for t in tools)


def test_issue_get_detail_and_create_sub_issue() -> None:
    e = Env()
    parent = e.issue(title="Parent")
    token, _ = e.token(issue_id=parent["id"])
    child = e.ok(token, "issue_create", {"title": "Child", "parent": parent["identifier"], "stage": 1,
                                         "assignee": "alice", "no_start": True})
    assert child["creator_type"] == "employee" and child["assignee_id"] == e.alice["id"]
    assert child["parent_id"] == parent["id"] and "trigger_outcomes" in child
    detail = e.ok(token, "issue_get", {"issue_id": parent["identifier"]})
    assert detail["children"]["issues"][0]["identifier"] == child["identifier"]
    assert detail["children"]["groups"][0]["stage"] == 1 and detail["project"] is None
    assert e.ok(token, "issue_get", {"issue_id": child["id"]})["parent"]["identifier"] == parent["identifier"]
    r = e.call(token, "issue_assign", {"issue_id": child["id"], "to": "nobody-here"})
    assert r.status_code == 400 and r.json()["code"] == "INVALID_ARGS"
    assigned = e.ok(token, "issue_assign", {"issue_id": child["id"], "to": "Eve", "no_start": True})
    assert (assigned["assignee_type"], assigned["assignee_id"]) == ("employee", e.emp)


def test_comment_list_filters() -> None:
    e = Env()
    issue = e.issue()
    root1 = e.comment(issue["id"], "first " + "x" * 300)
    replies = [e.comment(issue["id"], f"reply {i}", root1) for i in range(3)]
    root2 = e.comment(issue["id"], "second")
    token, _ = e.token()
    roots = e.ok(token, "issue_comment_list", {"issue_id": issue["id"], "roots_only": True, "summary": True})
    assert [(c["id"], c["reply_count"]) for c in roots["comments"]] == [(root1, 3), (root2, 0)]
    assert roots["comments"][0]["content_truncated"] and len(roots["comments"][0]["content"]) == 201
    tail = e.ok(token, "issue_comment_list", {"issue_id": issue["id"], "thread": replies[0], "tail": 1})
    assert [c["id"] for c in tail["comments"]] == [root1, replies[2]]
    older = e.ok(token, "issue_comment_list", {"issue_id": issue["id"], "thread": root1, "tail": 1,
                                               "before": tail["next_before"], "before_id": tail["next_before_id"]})
    assert [c["id"] for c in older["comments"]] == [root1, replies[1]]
    recent = e.ok(token, "issue_comment_list", {"issue_id": issue["id"], "recent": 1})
    assert [c["id"] for c in recent["comments"]] == [root2] and recent["next_before_id"] == root2
    # 已解决的讨论默认折叠成 根 + 结论
    e.h.client.post(f"/team/v1/comments/{replies[1]}/resolve", headers=e.alice["headers"])
    folded = e.ok(token, "issue_comment_list", {"issue_id": issue["id"], "compact": True})["comments"]
    assert [c["id"] for c in folded] == [root1, replies[1], root2] and folded[0]["folded_count"] == 2
    assert "issue_id" not in folded[0] and "reactions" not in folded[0]
    full = e.ok(token, "issue_comment_list", {"issue_id": issue["id"], "full": True})["comments"]
    assert len(full) == 5
    assert e.call(token, "issue_comment_list", {"issue_id": issue["id"], "tail": 2}).status_code == 400


def test_labels_properties_and_space_reads() -> None:
    e = Env()
    issue = e.issue()
    r = e.h.client.post(f"/team/v1/spaces/{e.space}/labels", json={"name": "bug", "color": "#ff0000"},
                        headers=e.alice["headers"])
    assert r.status_code == 200, r.text
    token, _ = e.token()
    labels = e.ok(token, "issue_label_add", {"issue_id": issue["identifier"], "label": "Bug"})["labels"]
    assert [l["name"] for l in labels] == ["bug"]
    assert e.ok(token, "issue_label_list", {"issue_id": issue["id"]})["labels"][0]["name"] == "bug"
    assert e.ok(token, "issue_label_remove", {"issue_id": issue["id"], "label": "bug"})["labels"] == []
    tagged = e.issue(title="Tagged")
    e.ok(token, "label_create", {"name": "none", "color": "#123456"})
    e.ok(token, "issue_label_add", {"issue_id": tagged["id"], "label": "none"})
    assert [r["id"] for r in e.ok(token, "issue_list", {"label": "none"})["issues"]] == [tagged["id"]]
    assert [r["id"] for r in e.ok(token, "issue_list", {"unlabeled": True})["issues"]] == [issue["id"]]
    space = e.ok(token, "space_get")
    assert space["issue_prefix"] == "ACM" and "in_review" in [s["key"] for s in space["statuses"]]
    assert [m["user_id"] for m in e.ok(token, "space_member_list")["members"]] == [e.alice["id"]]
    emps = e.ok(token, "employee_list")["employees"]
    assert [x["id"] for x in emps] == [e.emp] and "SECRET" not in str(emps)
    r = e.call(token, "employee_env_get", {"employee_id": e.emp})
    assert r.status_code == 403


def test_property_definition_tools_need_owner_admin() -> None:
    """照 multica property create / update / archive / unarchive：员工的所有者是空间 owner / admin 才能管定义。"""
    e = Env()
    token, _ = e.token()
    made = e.ok(token, "property_create", {"name": "Severity", "type": "select",
                                           "options": ["Critical:#ef4444", "Minor"]})
    critical = made["config"]["options"][0]
    assert (made["type"], critical["name"], critical["color"]) == ("select", "Critical", "#ef4444")
    issue = e.issue()
    e.ok(token, "issue_property_set", {"issue_id": issue["id"], "name": "Severity", "value": critical["id"]})
    # 选项按名字对上原 id：任务上的值不丢；删掉还在用的选项被拒
    upd = e.ok(token, "property_update", {"property_id": "severity", "name": "Sev",
                                          "options": ["critical:#000000", "Major"]})
    assert upd["name"] == "Sev" and upd["config"]["options"][0]["id"] == critical["id"]
    assert e.call(token, "property_update", {"property_id": "Sev", "options": ["Major"]}).status_code == 409
    assert e.call(token, "property_update", {"property_id": "Sev"}).status_code == 400
    assert e.ok(token, "property_archive", {"property_id": "Sev"})["archived_at"]
    assert e.ok(token, "property_list")["properties"] == []
    assert e.ok(token, "property_unarchive", {"property_id": "Sev"})["archived_at"] is None
    # 所有者降为普通成员 → 403，读照常
    e.h.client.post(f"/team/v1/spaces/{e.space}/members", json={"user_id": e.bob["id"], "role": "member"},
                    headers=e.alice["headers"])
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, e.emp).owner_id = e.bob["id"]
    for name, args in (("property_create", {"name": "X", "type": "text"}), ("property_archive", {"property_id": "Sev"}),
                       ("property_update", {"property_id": "Sev", "name": "Y"})):
        assert e.call(token, name, args).status_code == 403, name
    assert [p["name"] for p in e.ok(token, "property_list")["properties"]] == ["Sev"]


def test_issue_timeline_filters() -> None:
    """照 multica issue timeline：动态与评论按时间合并，activity_only / action / since / tail 在取回后筛。"""
    e = Env()
    issue = e.issue()
    for status in ("in_progress", "in_review"):
        e.h.client.patch(f"/team/v1/issues/{issue['id']}", json={"status": status}, headers=e.alice["headers"])
    comment = e.comment(issue["id"], "note")
    token, _ = e.token()
    full = e.ok(token, "issue_timeline", {"issue_id": issue["identifier"]})
    assert full["truncated"] is None
    assert [x["type"] for x in full["entries"]][-1] == "comment" and full["entries"][-1]["id"] == comment
    acts = e.ok(token, "issue_timeline", {"issue_id": issue["id"], "activity_only": True})["entries"]
    assert acts and all(x["type"] == "activity" for x in acts)
    moves = e.ok(token, "issue_timeline", {"issue_id": issue["id"], "action": ["status_changed"]})["entries"]
    assert [x["details"]["to"] for x in moves] == ["in_progress", "in_review"]
    assert len(e.ok(token, "issue_timeline", {"issue_id": issue["id"], "action": ["status_changed"],
                                              "tail": 1})["entries"]) == 1
    assert e.ok(token, "issue_timeline", {"issue_id": issue["id"], "since": full["entries"][-1]["created_at"]})[
        "entries"] == []


def test_attachment_upload_and_download() -> None:
    e = Env()
    issue = e.issue()
    token, _ = e.token()
    up = e.ok(token, "attachment_upload", {"filename": "notes.txt", "content": "hello", "issue_id": issue["id"]})
    assert up["attached_to_issue"] == issue["id"] and up["size_bytes"] == 5
    assert up["markdown"] == f"[notes.txt](attachment://{up['blob_id']})"
    att = e.ok(token, "issue_get", {"issue_id": issue["id"]})["attachments"][0]
    down = e.ok(token, "attachment_download", {"attachment_id": att["id"]})
    assert base64.b64decode(down["content_base64"]) == b"hello" and down["filename"] == "notes.txt"
    other = e.new_space("Other", "other", "OTH")
    token2, _ = e.token(employee=e.employee(other, "Mallory"), space=other)
    assert e.call(token2, "attachment_download", {"attachment_id": att["id"]}).status_code == 404


def test_attachment_download_takes_the_id_of_an_embedded_attachment_link() -> None:
    """描述里的 ![x](attachment://<blob_id>)：员工拿链接里的 id（blob id）就能取到文件，别的空间取不到。"""
    e = Env()
    issue = e.issue()
    token, _ = e.token()
    up = e.ok(token, "attachment_upload", {"filename": "shot.png", "content": "png-bytes", "issue_id": issue["id"]})
    assert up["markdown"] == f"![shot.png](attachment://{up['blob_id']})"
    description = f"see {up['markdown']}"
    e.h.client.patch(f"/team/v1/issues/{issue['id']}", json={"description": description}, headers=e.alice["headers"])
    got = e.ok(token, "issue_get", {"issue_id": issue["id"]})
    assert got["description"] == description
    down = e.ok(token, "attachment_download", {"attachment_id": up["blob_id"]})
    assert base64.b64decode(down["content_base64"]) == b"png-bytes" and down["filename"] == "shot.png"
    other = e.new_space("Other", "other", "OTH")
    token2, _ = e.token(employee=e.employee(other, "Mallory"), space=other)
    assert e.call(token2, "attachment_download", {"attachment_id": up["blob_id"]}).status_code == 404


def test_project_description_embedded_attachment_is_readable_by_employee() -> None:
    """项目描述里 attachment://<blob_id>：project_get 带回原文，员工用链接里的 id 取到文件，别的空间取不到。"""
    e = Env()
    issue = e.issue()
    token, _ = e.token()
    up = e.ok(token, "attachment_upload", {"filename": "spec.png", "content": "spec-bytes", "issue_id": issue["id"]})
    created = e.h.client.post(f"/team/v1/spaces/{e.space}/projects", json={"title": "P"}, headers=e.alice["headers"])
    pid = created.json()["result"]["id"]
    description = f"layout: ![spec.png](attachment://{up['blob_id']})"
    saved = e.h.client.patch(f"/team/v1/projects/{pid}", json={"description": description}, headers=e.alice["headers"])
    assert saved.status_code == 200 and saved.json()["result"]["description"] == description
    got = e.ok(token, "project_get", {"project_id": pid})
    assert f"attachment://{up['blob_id']}" in got["description"]
    down = e.ok(token, "attachment_download", {"attachment_id": up["blob_id"]})
    assert base64.b64decode(down["content_base64"]) == b"spec-bytes"


def test_token_dies_with_the_run() -> None:
    e = Env()
    token, run_id = e.token()
    assert e.call(token, "space_get").status_code == 200
    with e.h.ctx.session() as s:
        assert e.h.ctx.services["runs"].cancel(s, run_id, actor_type="member", actor_id=e.alice["id"])
    assert e.call(token, "space_get").status_code == 403


def test_employee_ref_by_name_skips_deleted_and_prefers_unarchived() -> None:
    import pytest
    from awb_cp.team import tools
    from awb_cp.team.core import RunIdentity, TeamNotFound

    e = Env()
    old, new, gone = e.emp, e.employee(e.space, "Eve"), e.employee(e.space, "Gone")
    ident = RunIdentity(run_id=None, employee_id=e.emp, space_id=e.space, issue_id=None, chat_id=None,
                        originator_user_id=e.alice["id"])
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, old).created_at = "2026-01-01T00:00:00Z"
        s.get(tm.TeamEmployee, new).created_at = "2026-02-01T00:00:00Z"
        s.get(tm.TeamEmployee, gone).deleted_at = iso()
    with e.h.ctx.session() as s:
        assert tools._employee(s, ident, "eve").user_id == new  # 同名取最新建的
        s.get(tm.TeamEmployee, new).archived_at = iso()
        assert tools._employee(s, ident, "eve").user_id == old  # 未归档的优先
        for ref in ("Gone", gone):  # 已删除的按名字、按 id 都当不存在
            with pytest.raises(TeamNotFound):
                tools._employee(s, ident, ref)


def test_saved_view_tools_follow_the_view_and_the_caller_sees_only_their_views() -> None:
    """数字员工读保存的任务视图（照 Multica #9855）：视图的筛选 / 隐藏状态 / 订阅都由服务端执行；
    只看得见所有者自己的和共享的视图；「我订阅的」按员工所有者算。"""
    e = Env()
    a = e.issue(title="alpha", status="in_progress")
    b = e.issue(title="beta", status="todo")
    gone = e.issue(title="gamma", status="cancelled")
    h = e.h.client
    open_view = h.post(f"/team/v1/spaces/{e.space}/issue-views", headers=e.alice["headers"], json={
        "name": "Open", "config": {"scope": "issues", "tab": "all", "mode": "list", "sort": "created_at",
                                   "direction": "asc", "show_sub_issues": False, "hidden_statuses": ["cancelled"],
                                   "filters": {}}}).json()["result"]
    h.post(f"/team/v1/spaces/{e.space}/members", headers=e.alice["headers"], json={"user_id": e.bob["id"], "role": "member"})
    bob_view = h.post(f"/team/v1/spaces/{e.space}/issue-views", headers=e.bob["headers"], json={
        "name": "Bob only", "config": {"scope": "issues", "filters": {}}}).json()["result"]
    token, _ = e.token(issue_id=a["id"])
    assert [v["name"] for v in e.ok(token, "view_list")] == ["Open"]  # bob 的个人视图看不见
    h.post(f"/team/v1/spaces/{e.space}/issue-views", headers=e.bob["headers"], json={
        "name": "Bob shared", "shared": True, "config": {"scope": "issues", "filters": {}}})
    assert sorted(v["name"] for v in e.ok(token, "view_list")) == ["Bob shared", "Open"]  # 共享的别人的也看得见
    listed = e.ok(token, "view_issues", {"view": "open"})  # 按名字，不分大小写
    assert [i["id"] for i in listed["issues"]] == [a["id"], b["id"]]  # 隐藏的 cancelled 不在，按保存的排序
    assert listed["next_offset"] is None
    first = e.ok(token, "view_issues", {"view": "open", "limit": 1})  # 没取完给下一页的 offset，取完为空
    assert [i["id"] for i in first["issues"]] == [a["id"]] and first["total"] == 2 and first["next_offset"] == 1
    rest = e.ok(token, "view_issues", {"view": "open", "limit": 1, "offset": first["next_offset"]})
    assert [i["id"] for i in rest["issues"]] == [b["id"]] and rest["next_offset"] is None
    assert gone["id"] not in [i["id"] for i in listed["issues"]]
    assert e.call(token, "view_get", {"view": bob_view["id"]}).status_code == 404
    assert e.ok(token, "view_get", {"view": open_view["id"]})["config"]["sort"] == "created_at"
    # 创建时创建者自动订阅：先把所有者从 a、gone 退订，只剩 b 被订阅
    for issue in (a, gone):
        e.h.client.post(f"/team/v1/issues/{issue['id']}/unsubscribe", headers=e.alice["headers"], json={})
    assert [i["id"] for i in e.ok(token, "issue_list", {"subscribed": True})["issues"]] == [b["id"]]
    sub_view = h.post(f"/team/v1/spaces/{e.space}/issue-views", headers=e.alice["headers"], json={
        "name": "Subscribed", "config": {"scope": "issues", "filters": {"subscribed": True}}}).json()["result"]
    assert [i["id"] for i in e.ok(token, "view_issues", {"view": sub_view["id"]})["issues"]] == [b["id"]]
    # 「在工作」存进视图后服务端也执行：只列有数字员工正在跑的（发工具令牌的这次运行在 a 上）
    working_view = h.post(f"/team/v1/spaces/{e.space}/issue-views", headers=e.alice["headers"], json={
        "name": "Working", "config": {"scope": "issues", "filters": {"working": True}}}).json()["result"]
    assert [i["id"] for i in e.ok(token, "view_issues", {"view": working_view["id"]})["issues"]] == [a["id"]]


def test_employees_cannot_attach_svn_while_it_is_hidden() -> None:
    """SVN 暂时隐藏（ADR-0039）：员工的 project_resource_add 不收 svn，界面也不出这个页签。"""
    e = Env()
    token, _ = e.token()
    r = e.call(token, "project_resource_add", {"project_id": "p", "kind": "svn", "ref": {"host_id": "h", "url": "svn://x/y"}})
    assert r.status_code == 400 and r.json()["code"] == "INVALID_ARGS", r.text
    assert r.json()["data"]["schema"]["properties"]["kind"]["enum"] == ["awb", "ssh"]


def test_issue_update_description_requires_current_revision() -> None:
    e = Env()
    issue = e.issue(description="initial")
    token, _ = e.token(issue_id=issue["id"])
    reference = {"issue_id": issue["id"]}
    initial = e.ok(token, "issue_get", reference)
    changed = e.h.client.patch(f"/team/v1/issues/{issue['id']}", json={"description": "human update"},
                               headers=e.alice["headers"])
    assert changed.status_code == 200
    payload = {**reference, "description": "employee update"}
    assert e.call(token, "issue_update", payload).status_code == 400
    assert e.call(token, "issue_update", {**payload, "expected_revision": initial["revision"]}).status_code == 409
    latest = e.ok(token, "issue_get", reference)
    assert latest["description"] == "human update"
    assert e.ok(token, "issue_update", {**payload, "expected_revision": latest["revision"]})["description"] == "employee update"


def test_private_attachment_is_scoped_to_the_exact_chat() -> None:
    e = Env()
    h = e.h

    def chat() -> str:
        response = h.client.post(f"/team/v1/spaces/{e.space}/chats", json={"employee_id": e.emp},
                                 headers=e.alice["headers"])
        assert response.status_code == 200, response.text
        return response.json()["result"]["id"]

    source, sibling = chat(), chat()
    source_token, source_run = e.token(chat_id=source)
    sibling_token, sibling_run = e.token(chat_id=sibling)
    attachment = e.ok(source_token, "attachment_upload", {"filename": "private.txt", "content": "private"})
    blob_id = attachment["blob_id"]
    route = f"/team/node/v1/blobs/{blob_id}"

    assert e.ok(source_token, "attachment_download", {"attachment_id": blob_id})["blob_id"] == blob_id
    assert e.call(sibling_token, "attachment_download", {"attachment_id": blob_id}).status_code == 404
    assert h.client.get(route, params={"run_id": source_run}, headers=h.default_node["headers"]).content == b"private"
    assert h.client.get(route, params={"run_id": sibling_run}, headers=h.default_node["headers"]).status_code == 404
    assert h.client.get(f"/team/v1/blobs/{blob_id}", headers=e.alice["headers"]).content == b"private"

    # An explicit fork stores a new attachment to the same immutable blob.
    with h.ctx.session() as s:
        for chat_id, run_id, suffix in ((source, source_run, "source"), (sibling, sibling_run, "fork")):
            message_id = f"tcmsg_{suffix}"
            s.add(tm.TeamChatMessage(id=message_id, chat_id=chat_id, role="user", content="attached",
                                    run_id=run_id, created_at=iso()))
            s.add(tm.TeamAttachment(id=f"tatt_{suffix}", space_id=e.space, blob_id=blob_id,
                                    chat_message_id=message_id, run_id=run_id, uploader_type="member",
                                    uploader_id=e.alice["id"], filename="private.txt", content_type="text/plain",
                                    size_bytes=7, created_at=iso()))
    assert e.ok(sibling_token, "attachment_download", {"attachment_id": "tatt_fork"})["blob_id"] == blob_id
    assert e.call(sibling_token, "attachment_download", {"attachment_id": "tatt_source"}).status_code == 404
    assert h.client.get(route, params={"run_id": sibling_run}, headers=h.default_node["headers"]).content == b"private"

    orphan_id = e.ok(source_token, "attachment_upload", {"filename": "orphan.txt", "content": "private"})["blob_id"]
    with h.ctx.session() as s:
        s.get(tm.TeamBlob, orphan_id).run_id = "missing-run"
    assert e.call(sibling_token, "attachment_download", {"attachment_id": orphan_id}).status_code == 404


def test_project_bound_issue_cannot_clear_or_reroute_its_project() -> None:
    e = Env()

    def project(title: str) -> str:
        response = e.h.client.post(f"/team/v1/spaces/{e.space}/projects", json={"title": title},
                                   headers=e.alice["headers"])
        assert response.status_code == 200, response.text
        return response.json()["result"]["id"]

    assigned, unrelated = project("Assigned"), project("Unrelated")
    issue = e.issue(project_id=assigned)
    foreign_issue = e.issue(project_id=unrelated)
    token, run_id = e.token(issue_id=issue["id"])
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id)
        run.context_json = {"runtime_project_id": assigned, "access_project_ids": [assigned]}
    for proposed, expected in ((None, 403), ("", 403), (unrelated, 404)):
        assert e.call(token, "issue_update", {"issue_id": issue["id"], "project": proposed}).status_code == expected
    assert e.ok(token, "issue_get", {"issue_id": issue["id"]})["project_id"] == assigned
    assert e.call(token, "issue_get", {"issue_id": foreign_issue["id"]}).status_code == 404

    created = e.ok(token, "issue_create", {"title": "Scoped child", "no_start": True})
    assert created["project_id"] == assigned
    assert e.call(token, "issue_create", {"title": "Projectless child", "project": None, "no_start": True}).status_code == 403
    # A signed-in member can still move an issue through the usual UI path.
    response = e.h.client.patch(f"/team/v1/issues/{issue['id']}", json={"project_id": None},
                                headers=e.alice["headers"])
    assert response.status_code == 200, response.text
    assert response.json()["result"]["project_id"] is None
    assert e.call(token, "issue_get", {"issue_id": issue["id"]}).status_code == 403
