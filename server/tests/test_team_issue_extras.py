"""标为重复、交付物、全局搜索、当前用户。"""

from __future__ import annotations

import uuid
from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_token, sha256_hex
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        self.space = self.new_space("Acme", "acme", "ACM")
        h.client.post(f"/team/v1/spaces/{self.space}/members", json={"user_id": self.bob["id"], "role": "member"},
                      headers=self.alice["headers"])

    def new_space(self, name: str, slug: str, prefix: str) -> str:
        r = self.h.client.post("/team/v1/spaces", json={"name": name, "slug": slug, "issue_prefix": prefix},
                               headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]["id"]

    def req(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        headers = {**(user or self.alice)["headers"], **kw.pop("headers", {})}
        return self.h.client.request(method, f"/team/v1{path}", headers=headers, **kw)

    def ok(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.req(method, path, user, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def issue(self, space: str | None = None, **body: Any) -> dict:
        return self.ok("POST", f"/spaces/{space or self.space}/issues", json={"title": "T", "allow_duplicate": True, **body})

    def actions(self, issue_id: str) -> list[tuple[str, dict]]:
        entries = self.ok("GET", f"/issues/{issue_id}/timeline")["entries"]
        return [(e["action"], e["details"]) for e in entries if e["type"] == "activity"]

    def events(self) -> list[dict]:
        return self.h.events_for(self.alice)

    def employee(self, name: str = "Eve") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=self.alice["id"], name=name,
                                  engine="claude", access="space", access_members_json=[], starters_json=[],
                                  custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]


def test_me() -> None:
    e = Env()
    assert e.ok("GET", "/me", e.bob) == {"id": e.bob["id"], "username": "bob", "display_name": "Bob",
                                         "profile_description": "", "timezone": "", "onboarded_at": None,
                                         "solo_team_tools": True, "solo_quota_auto_resume": True,
                                         "team_quota_auto_retry": True}
    assert e.h.client.get("/team/v1/me").status_code == 401


def test_onboarding_complete_is_per_user_and_idempotent() -> None:
    e = Env()
    e.ok("PATCH", "/me", e.bob, json={"profile_description": "Ops"})
    first = e.ok("POST", "/me/onboarding/complete", e.bob)
    assert first["onboarded_at"] and first["profile_description"] == "Ops"  # 不动资料
    assert e.ok("POST", "/me/onboarding/complete", e.bob)["onboarded_at"] == first["onboarded_at"]  # 再调不改时间
    assert e.ok("GET", "/me", e.bob)["onboarded_at"] == first["onboarded_at"]
    assert e.ok("GET", "/me", e.carol)["onboarded_at"] is None  # 按人存；没有资料行的人也能完成
    assert e.ok("POST", "/me/onboarding/complete", e.carol)["onboarded_at"]
    assert e.h.client.post("/team/v1/me/onboarding/complete").status_code == 401


def test_creating_a_team_space_counts_as_onboarded() -> None:
    e = Env()  # alice 建了 Acme
    assert e.ok("GET", "/me", e.alice)["onboarded_at"]
    assert e.ok("GET", "/me", e.bob)["onboarded_at"] is None  # 只是被拉进来的不算


def test_me_profile_patch_only_touches_given_keys_and_validates() -> None:
    e = Env()
    got = e.ok("PATCH", "/me", e.bob, json={"profile_description": "  Backend engineer (Go).  "})
    assert got["profile_description"] == "Backend engineer (Go)." and got["timezone"] == ""
    got = e.ok("PATCH", "/me", e.bob, json={"timezone": "Asia/Tokyo"})
    assert got["profile_description"] == "Backend engineer (Go)." and got["timezone"] == "Asia/Tokyo"
    assert e.ok("GET", "/me", e.bob)["timezone"] == "Asia/Tokyo"
    assert e.ok("GET", "/me", e.alice)["profile_description"] == ""  # 按人存
    assert e.ok("PATCH", "/me", e.bob, json={"timezone": ""})["timezone"] == ""  # 回到跟随系统
    r = e.req("PATCH", "/me", e.bob, json={"timezone": "Mars/Olympus"})
    assert r.status_code == 400 and r.json()["code"] == "team_invalid_timezone"
    r = e.req("PATCH", "/me", e.bob, json={"profile_description": "x" * 2001})
    assert r.status_code == 400 and r.json()["code"] == "team_profile_too_long"
    assert e.ok("PATCH", "/me", e.bob, json={"profile_description": "x" * 2000})["profile_description"] == "x" * 2000
    got = e.ok("PATCH", "/me", e.bob, json={"solo_quota_auto_resume": False, "team_quota_auto_retry": False})
    assert got["solo_quota_auto_resume"] is False and got["team_quota_auto_retry"] is False
    assert e.ok("GET", "/me", e.bob)["solo_quota_auto_resume"] is False


def test_duplicate_mark_unmark_and_rules() -> None:
    e = Env()
    orig, dup, third = e.issue(title="orig"), e.issue(title="dup"), e.issue(title="third")
    r = e.req("PATCH", f"/issues/{dup['id']}", json={"duplicate_of_issue_id": orig["id"]})
    marked = r.json()["result"]
    assert marked["status"] == "cancelled" and marked["duplicate_of_issue_id"] == orig["id"]
    assert marked["duplicate_of"] == {"id": orig["id"], "identifier": "ACM-1", "title": "orig", "status": "todo"}
    assert e.ok("GET", f"/issues/{orig['id']}/duplicates")["duplicates"][0]["id"] == dup["id"]
    assert e.ok("GET", f"/issues/{dup['id']}/duplicates")["duplicate_of"]["id"] == orig["id"]
    acts = e.actions(dup["id"])
    assert ("duplicate_marked", {"original_id": orig["id"], "original_identifier": "ACM-1", "from": "todo"}) in acts
    assert not [a for a, _ in acts if a == "status_changed"]  # 重复动态替代状态动态
    assert ("duplicate_added", {"duplicate_id": dup["id"], "duplicate_identifier": "ACM-2"}) in e.actions(orig["id"])

    def code(issue_id: str, **body: Any) -> str:
        return e.req("PATCH", f"/issues/{issue_id}", json=body).json().get("code", "")

    assert code(third["id"], duplicate_of_issue_id=third["id"]) == "team_issue_invalid"
    assert code(third["id"], duplicate_of_issue_id=orig["id"], status="done") == "team_issue_invalid"
    assert code(third["id"], duplicate_of_issue_id=None) == "team_issue_invalid"
    assert code(third["id"], duplicate_of_issue_id="tiss_nope") == "team_issue_duplicate_target_not_found"
    # 只有一层：目标不能是重复，被标过的任务不能再标
    assert code(third["id"], duplicate_of_issue_id=dup["id"]) == "team_issue_duplicate_target_is_duplicate"
    assert code(orig["id"], duplicate_of_issue_id=third["id"]) == "team_issue_has_duplicates"
    # POST 新建不接受
    assert e.issue(title="x", duplicate_of_issue_id=orig["id"])["duplicate_of"] is None

    # 改离 cancelled = 取消标记
    reopened = e.ok("PATCH", f"/issues/{dup['id']}", json={"status": "todo"})
    assert reopened["duplicate_of"] is None and reopened["duplicate_of_issue_id"] is None
    assert ("duplicate_unmarked", {"original_id": orig["id"], "original_identifier": "ACM-1", "from": "cancelled", "to": "todo"}) \
        in e.actions(dup["id"])
    assert ("duplicate_removed", {"duplicate_id": dup["id"], "duplicate_identifier": "ACM-2"}) in e.actions(orig["id"])
    assert e.ok("GET", f"/issues/{orig['id']}/duplicates")["duplicates"] == []

    # 原任务删了：标记清掉并留痕
    e.ok("PATCH", f"/issues/{dup['id']}", json={"duplicate_of_issue_id": orig["id"]})
    e.ok("DELETE", f"/issues/{orig['id']}")
    after = e.ok("GET", f"/issues/{dup['id']}")
    assert after["status"] == "cancelled" and after["duplicate_of"] is None
    assert ("duplicate_unmarked", {"reason": "original_deleted"}) in e.actions(dup["id"])


def test_issue_status_tool_duplicate_of() -> None:
    e = Env()
    emp = e.employee()
    orig, dup = e.issue(title="orig"), e.issue(title="dup")
    run_id, token = f"trun_{uuid.uuid4().hex}", new_token("trt")
    with e.h.ctx.session() as s:
        s.add(tm.TeamRun(id=run_id, space_id=e.space, employee_id=emp, kind="issue", issue_id=dup["id"],
                         status="running", trigger_source="assign", coalesced_comment_ids_json=[],
                         delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                         originator_user_id=e.alice["id"], created_at=iso()))
        s.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=emp, space_id=e.space,
                              expires_at=iso_after(3600), created_at=iso()))

    def call(args: dict) -> Any:
        return e.h.client.post("/team/node/v1/tool", json={"token": token, "name": "issue_status", "args": args},
                               headers=e.h.default_node["headers"])

    assert call({"issue_id": "ACM-2", "status": "done", "duplicate_of": "ACM-1"}).status_code == 400
    r = call({"issue_id": "ACM-2", "status": "cancelled", "duplicate_of": "ACM-1"})
    assert r.status_code == 200, r.text
    assert r.json()["result"]["duplicate_of"]["id"] == orig["id"]


def test_deliverables_are_comment_files_only() -> None:
    e = Env()
    emp = e.employee()
    issue = e.issue()

    def upload(name: str, data: bytes = b"x") -> str:
        return e.ok("POST", f"/spaces/{e.space}/blobs", content=data,
                    headers={"X-Filename": name, "Content-Type": "text/plain"})["id"]

    v1, v2, other, desc = upload("report.md"), upload("report.md", b"yy"), upload("log.txt"), upload("brief.md")
    e.ok("PATCH", f"/issues/{issue['id']}", json={"attachment_ids": [desc]})  # 描述附件是输入，不算
    e.ok("POST", f"/issues/{issue['id']}/comments", json={"content": "v1", "attachment_ids": [v1]})
    e.ok("POST", f"/issues/{issue['id']}/comments", json={"content": "log", "attachment_ids": [other]})
    e.ok("POST", f"/issues/{issue['id']}/comments", json={"content": "v2", "attachment_ids": [v2]})
    with e.h.ctx.session() as s:
        for i, branch in enumerate(("agent/eve/ACM-1", "agent/eve/ACM-1", None)):
            s.add(tm.TeamRun(id=f"trun_{i}", space_id=e.space, employee_id=emp, kind="issue", issue_id=issue["id"],
                             status="completed", trigger_source="assign", coalesced_comment_ids_json=[],
                             delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                             branch_name=branch, created_at=f"2026-01-0{i + 1}T00:00:00Z"))
    got = e.ok("GET", f"/issues/{issue['id']}/deliverables")
    assert [f["latest"]["filename"] for f in got["files"]] == ["report.md", "log.txt"]
    assert all(f["has_thumbnail"] is False for f in got["files"])
    assert [v["blob_id"] for v in got["files"][0]["versions"]] == [v1, v2]
    assert set(got) == {"files"}  # 照 Multica：运行分支不算产物
    assert e.req("GET", f"/issues/{issue['id']}/deliverables", e.carol).status_code == 404


def test_search_issues_and_projects_ranked_like_multica() -> None:
    e = Env()
    done = e.issue(title="login bug old", status="done")
    open_ = e.issue(title="login bug new")
    e.ok("POST", f"/issues/{open_['id']}/comments", json={"content": "the LOGIN page throws 500 after submit"})
    by_desc = e.issue(title="Auth", description="users cannot login with SSO")
    by_comment = e.issue(title="Misc")
    e.ok("POST", f"/issues/{by_comment['id']}/comments", json={"content": "same login thing here"})
    cancelled = e.issue(title="login old dup", status="cancelled")
    e.ok("POST", f"/spaces/{e.space}/projects", json={"title": "Login revamp"})
    e.ok("POST", f"/spaces/{e.space}/projects", json={"title": "Q3", "description": "move login to SSO"})
    other = e.new_space("Other", "other", "OTH")
    e.issue(space=other, title="login elsewhere")

    got = e.ok("GET", f"/spaces/{e.space}/search?q=login")
    assert set(got) == {"issues", "projects"}
    # 标题命中 > 描述 > 评论；同档未完成在已完成前；已取消的垫底
    assert [i["id"] for i in got["issues"]] == [open_["id"], done["id"], by_desc["id"], by_comment["id"],
                                                 cancelled["id"]]
    assert "LOGIN page" in got["issues"][0]["matched_comment_snippet"]
    assert got["issues"][2]["matched_description_snippet"] == "users cannot login with SSO"
    assert [p["title"] for p in got["projects"]] == ["Login revamp", "Q3"]
    assert "matched_snippet" not in got["projects"][0] and got["projects"][1]["matched_snippet"] == "move login to SSO"
    # 编号、标题完全命中时已取消的不垫底
    assert e.ok("GET", f"/spaces/{e.space}/search?q=login old dup")["issues"][0]["id"] == cancelled["id"]
    assert [i["identifier"] for i in e.ok("GET", f"/spaces/{e.space}/search?q=ACM-1")["issues"]][:1] == ["ACM-1"]
    assert e.ok("GET", f"/spaces/{e.space}/search?q=")["issues"] == []
    assert e.req("GET", f"/spaces/{e.space}/search?q=login", e.carol).status_code == 404


def test_project_scoped_search_includes_comment_matches() -> None:
    from awb_cp.team.issue_extras import search

    e = Env()
    one = e.ok("POST", f"/spaces/{e.space}/projects", json={"title": "One"})["id"]
    two = e.ok("POST", f"/spaces/{e.space}/projects", json={"title": "Two"})["id"]
    first = e.issue(title="A", project_id=one)
    e.issue(title="unique breadcrumb", project_id=two)
    e.ok("POST", f"/issues/{first['id']}/comments", json={"content": "unique breadcrumb"})
    with e.h.ctx.session() as session:
        got = search(session, e.space, "unique breadcrumb", project_id=one, include_closed=False, issues_only=True)
    assert got["total"] == 1 and got["issues"][0]["id"] == first["id"]
    assert got["issues"][0]["matched_comment_snippet"] == "unique breadcrumb"


def test_search_catalog_lists_every_issue_of_the_space() -> None:
    e = Env()
    first = e.issue(title="first")
    second = e.issue(title="second", status="cancelled")
    e.ok("PATCH", f"/issues/{first['id']}", json={"title": "first renamed"})
    other = e.new_space("Other", "other", "OTH")
    e.issue(space=other, title="elsewhere")

    got = e.ok("GET", f"/spaces/{e.space}/search/catalog")
    # 最近改的在前；只含本空间；带上命令面板排序要用的状态分类
    assert [(i["identifier"], i["title"], i["status_category"]) for i in got["issues"]] == [
        (first["identifier"], "first renamed", "unstarted"), (second["identifier"], "second", "closed")]
    assert set(got["issues"][0]) == {"id", "identifier", "number", "title", "status_category", "assignee_type", "assignee_id"}
    assert e.req("GET", f"/spaces/{e.space}/search/catalog", e.carol).status_code == 404
