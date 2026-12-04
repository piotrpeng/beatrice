"""第 26 项：数字员工配置改动记录。"""

from __future__ import annotations

import base64
import json
import uuid
from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_token, sha256_hex
from team_harness import TeamHarness

SECRET = "glpat-very-secret-value"
MCP_SECRET = "mcp-header-token-xyz"


def _catalog(node_id: str, method: str, params: dict) -> Any:
    return {"models": [{"id": "m1"}, {"id": "m2"}], "default_model": "m1"} if method == "team_models" else {"ok": True}


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness(node_handler=_catalog)
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        r = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"},
                          headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        self.space = r.json()["result"]["id"]
        for u in (self.bob, self.carol):
            self.ok("POST", f"/team/v1/spaces/{self.space}/members", self.alice, {"user_id": u["id"], "role": "member"})
        self.emp = self.employee("Eve")

    def req(self, method: str, path: str, user: dict, body: Any = None) -> Any:
        return self.h.client.request(method, path, json=body, headers=user["headers"])

    def ok(self, method: str, path: str, user: dict, body: Any = None) -> Any:
        r = self.req(method, path, user, body)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def employee(self, name: str, **body: Any) -> str:
        return self.ok("POST", f"/team/v1/spaces/{self.space}/employees", self.alice,
                       {"name": name, "engine": "claude", "model": "m1", "instructions": "a\nb",
                        "custom_env": {"GITLAB_TOKEN": SECRET}, **body})["id"]

    def revs(self, emp: str | None = None, user: dict | None = None, **q: Any) -> list[dict]:
        qs = "&".join(f"{k}={v}" for k, v in q.items())
        return self.ok("GET", f"/team/v1/employees/{emp or self.emp}/revisions?{qs}", user or self.alice)["revisions"]

    def token(self, employee: str) -> tuple[str, str]:
        run_id, token = f"trun_{uuid.uuid4().hex}", new_token("trt")
        with self.h.ctx.session() as s:
            s.add(tm.TeamRun(id=run_id, space_id=self.space, employee_id=employee, kind="issue", status="running",
                             trigger_source="assign", coalesced_comment_ids_json=[], delivered_comment_ids_json=[],
                             context_json={}, issue_snapshot_json={}, engine="claude",
                             originator_user_id=self.alice["id"], created_at=iso()))
            s.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=employee,
                                  space_id=self.space, expires_at=iso_after(3600), created_at=iso()))
        return token, run_id

    def tool(self, token: str, name: str, args: dict) -> Any:
        r = self.h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args},
                               headers=self.h.default_node["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]


def test_each_field_change_is_recorded_once_with_old_and_new() -> None:
    e = Env()
    assert e.revs() == []  # 新建不算改动
    path = f"/team/v1/employees/{e.emp}"
    e.ok("PATCH", path, e.alice, {"instructions": "a\nc", "model": "m2", "effort": "high", "max_concurrent": 3,
                                  "name": "Eve2", "memory_enabled": False})
    e.ok("PATCH", path, e.alice, {"access": "members", "access_members": [e.carol["id"], e.bob["id"]]})
    e.ok("PATCH", path, e.alice, {"mcp_config": {"gl": {"command": "x", "env": {"TOKEN": MCP_SECRET}}}})
    e.ok("PUT", f"{path}/env", e.alice, {"env": {"GITLAB_TOKEN": SECRET + "2", "NEW": "v"}})
    e.ok("POST", f"{path}/transfer", e.alice, {"owner_id": e.bob["id"]})
    got = {r["field"]: (r["old"], r["new"]) for r in e.revs(user=e.bob)}
    assert got["instructions"] == ("a\nb", "a\nc")
    assert got["model"] == ("m1", "m2")
    assert got["effort"] == ("", "high")
    assert got["max_concurrent"] == (6, 3)
    assert got["name"] == ("Eve", "Eve2")
    assert got["memory_enabled"] == (True, False)
    assert got["access"] == ("private", "members")
    assert got["access_members"] == ([], sorted([e.bob["id"], e.carol["id"]]))
    assert got["mcp_config"] == ({"keys": []}, {"keys": ["gl"], "added": ["gl"], "removed": [], "changed": []})
    assert got["custom_env"] == ({"keys": ["GITLAB_TOKEN"]},
                                 {"keys": ["GITLAB_TOKEN", "NEW"], "added": ["NEW"], "removed": [],
                                  "changed": ["GITLAB_TOKEN"]})
    assert got["owner"] == (e.alice["id"], e.bob["id"])
    rows = e.revs(user=e.bob)
    assert len(rows) == 11 and all(r["actor_type"] == "member" and r["action"] == "update" for r in rows)
    owner = next(r for r in rows if r["field"] == "owner")
    assert owner["actor_name"] == "Alice" and owner["users"] == {e.alice["id"]: "Alice", e.bob["id"]: "Bob"}


def test_unchanged_values_are_not_recorded() -> None:
    e = Env()
    path = f"/team/v1/employees/{e.emp}"
    e.ok("PATCH", path, e.alice, {"instructions": "a\nb", "model": "m1", "access": "private"})
    e.ok("PUT", f"{path}/env", e.alice, {"env": {"GITLAB_TOKEN": SECRET}})
    e.ok("POST", f"{path}/transfer", e.alice, {"owner_id": e.alice["id"]})
    assert e.revs() == []


def test_skill_mounts_are_recorded() -> None:
    e = Env()
    s1 = e.ok("POST", f"/team/v1/spaces/{e.space}/skills", e.alice, {"name": "review", "content": "# r"})["id"]
    s2 = e.ok("POST", f"/team/v1/spaces/{e.space}/skills", e.alice, {"name": "deploy", "content": "# d"})["id"]
    base = f"/team/v1/employees/{e.emp}/skills"
    e.ok("POST", f"{base}/add", e.alice, {"skill_ids": [s1]})
    e.ok("POST", f"{base}/add", e.alice, {"skill_ids": [s1]})  # 已挂着，不算改
    e.ok("PUT", f"{base}/{s1}/enabled", e.alice, {"enabled": False})
    e.ok("PUT", base, e.alice, {"skill_ids": [s1, s2]})
    e.ok("DELETE", f"{base}/{s1}", e.alice)
    e.ok("DELETE", f"/team/v1/skills/{s2}", e.alice)
    e.ok("PUT", f"/team/v1/employees/{e.emp}/runtime-skills/enabled", e.alice, {"name": "local", "enabled": False})
    rows = list(reversed(e.revs()))
    assert [r["field"] for r in rows] == ["skills"] * 5 + ["runtime_skills"]
    assert [[(s["name"], s["enabled"]) for s in r["new"]] for r in rows[:5]] == [
        [("review", True)], [("review", False)], [("deploy", True), ("review", False)], [("deploy", True)], []]
    assert rows[5]["old"] == [] and rows[5]["new"] == ["local"]


def test_employee_update_tool_records_employee_actor_and_run() -> None:
    e = Env()
    other = e.employee("Otto")
    token, run_id = e.token(e.emp)
    e.tool(token, "employee_update", {"employee_id": other, "instructions": "new rules", "thinking_level": "low"})
    e.tool(token, "employee_update", {"employee_id": other, "instructions": "new rules"})  # 没变
    rows = {r["field"]: r for r in e.revs(other)}
    assert set(rows) == {"instructions", "effort"}
    ins = rows["instructions"]
    assert (ins["actor_type"], ins["actor_id"], ins["run_id"]) == ("employee", e.emp, run_id)
    assert ins["actor_name"] == "Eve" and ins["run"]["id"] == run_id
    assert (ins["old"], ins["new"]) == ("a\nb", "new rules")


def test_skill_tool_mount_records_employee_actor() -> None:
    e = Env()
    other = e.employee("Otto")
    e.ok("POST", f"/team/v1/spaces/{e.space}/skills", e.alice, {"name": "review", "content": "# r"})
    token, run_id = e.token(e.emp)
    e.tool(token, "employee_skills_add", {"employee_id": other, "skill_ids": ["review"]})
    [row] = e.revs(other)
    assert (row["field"], row["actor_type"], row["run_id"]) == ("skills", "employee", run_id)


def test_env_read_is_recorded_but_key_list_is_not() -> None:
    e = Env()
    e.ok("GET", f"/team/v1/employees/{e.emp}", e.alice)  # 只看到个数
    assert e.revs() == []
    assert e.ok("GET", f"/team/v1/employees/{e.emp}/env", e.alice)["env"] == {"GITLAB_TOKEN": SECRET}
    [row] = e.revs()
    assert (row["action"], row["field"], row["new"], row["actor_id"]) == (
        "env_read", "custom_env", {"keys": ["GITLAB_TOKEN"]}, e.alice["id"])
    # 数字员工经工具读一律拒绝，不算读到
    token, _ = e.token(e.emp)
    r = e.h.client.post("/team/node/v1/tool", json={"token": token, "name": "employee_env_get",
                                                    "args": {"employee_id": e.emp}},
                        headers=e.h.default_node["headers"])
    assert r.status_code == 403 and len(e.revs()) == 1


def test_secrets_never_reach_storage_or_events() -> None:
    e = Env()
    path = f"/team/v1/employees/{e.emp}"
    mcp = {"gl": {"command": "x", "args": ["--token", MCP_SECRET], "headers": {"Authorization": MCP_SECRET},
                  "env": {"T": MCP_SECRET}}}
    e.ok("PATCH", path, e.alice, {"mcp_config": mcp})
    mcp["gl"]["env"]["T"] = MCP_SECRET + "2"
    e.ok("PATCH", path, e.alice, {"mcp_config": mcp})
    e.ok("PUT", f"{path}/env", e.alice, {"env": {"GITLAB_TOKEN": SECRET + "2"}})
    e.ok("GET", f"{path}/env", e.alice)
    with e.h.ctx.session() as s:
        rows = s.query(tm.TeamEmployeeRevision).all()
        assert len(rows) == 4
        stored = json.dumps([(r.old_json, r.new_json) for r in rows])
    events = e.h.events_for(e.alice)
    revs = [ev for ev in events if ev["type"] == "employee_revision:created"]
    assert len(revs) == 4
    for blob in (stored, json.dumps(revs), json.dumps(e.revs())):
        assert SECRET not in blob and MCP_SECRET not in blob
    assert next(r for r in e.revs() if r["field"] == "mcp_config" and r["new"]["changed"])["new"]["changed"] == ["gl"]


def test_permissions_and_paging() -> None:
    e = Env()
    zed = e.h.add_user("zed")
    path = f"/team/v1/employees/{e.emp}"
    for i in range(5):
        e.ok("PATCH", path, e.alice, {"instructions": f"v{i}"})
    # private：同空间的普通成员看不见（403），团队空间外的人 404
    assert e.req("GET", f"{path}/revisions", e.bob).status_code == 403
    assert e.req("GET", f"{path}/revisions", zed).status_code == 404
    e.ok("PATCH", path, e.alice, {"access": "space"})
    assert len(e.revs(user=e.bob)) == 6
    page = e.ok("GET", f"{path}/revisions?limit=4", e.bob)
    assert page["has_more"] and len(page["revisions"]) == 4
    rest = e.ok("GET", f"{path}/revisions?limit=4&before={page['next_cursor']}", e.bob)
    assert not rest["has_more"] and rest["next_cursor"] is None
    assert [r["new"] for r in page["revisions"] + rest["revisions"]] == ["space", "v4", "v3", "v2", "v1", "v0"]
    assert e.req("GET", f"{path}/revisions?before=nope", e.bob).status_code == 400


def test_avatar_change_is_recorded_as_fingerprint_only() -> None:
    e = Env()
    path = f"/team/v1/employees/{e.emp}"
    # 真 PNG 文件头 + 内容：头像要过魔数校验；内容里不能出现 x / y 串，好检查记录里没有原图
    png = b"\x89PNG\r\n\x1a\n"
    first = "data:image/png;base64," + base64.b64encode(png + b"x" * 4000).decode()
    second = "data:image/png;base64," + base64.b64encode(png + b"y" * 4000).decode()
    e.ok("PATCH", path, e.alice, {"avatar": first})
    e.ok("PATCH", path, e.alice, {"avatar": first})  # 原样再存：不记
    e.ok("PATCH", path, e.alice, {"avatar": second})
    rows = [r for r in e.revs() if r["field"] == "avatar"]
    assert len(rows) == 2, rows
    assert rows[0]["old"] != rows[0]["new"] and rows[0]["old"] and rows[0]["new"]
    blob = json.dumps(rows) + json.dumps([ev for ev in e.h.events_for(e.alice) if ev["type"] == "employee_revision:created"])
    assert "base64" not in blob and first not in blob and second not in blob


def test_library_mcp_changes_are_recorded_by_name_without_config() -> None:
    e = Env()
    emp = f"/team/v1/employees/{e.emp}"
    srv = e.ok("POST", f"/team/v1/spaces/{e.space}/mcp-servers", e.alice,
               {"name": "gitlab-mcp", "config": {"command": "x", "env": {"T": MCP_SECRET}}})
    e.ok("POST", f"{emp}/mcp-servers", e.alice, {"server_id": srv["id"]})
    e.ok("POST", f"{emp}/mcp-servers", e.alice, {"server_id": srv["id"]})  # 已挂着：不记
    e.ok("PUT", f"{emp}/mcp-servers/{srv['id']}/enabled", e.alice, {"enabled": False})
    e.ok("DELETE", f"{emp}/mcp-servers/{srv['id']}", e.alice)
    rows = [r for r in e.revs() if r["field"] == "mcp_library"]
    assert [r["new"] for r in rows] == [[], [{"name": "gitlab-mcp", "enabled": False}],
                                        [{"name": "gitlab-mcp", "enabled": True}]], rows
    assert all(r["actor_type"] == "member" and r["actor_id"] == e.alice["id"] for r in rows)
    assert MCP_SECRET not in json.dumps(rows)


def test_library_delete_records_every_holder() -> None:
    e = Env()
    other = e.employee("Frank")
    srv = e.ok("POST", f"/team/v1/spaces/{e.space}/mcp-servers", e.alice,
               {"name": "shared-mcp", "config": {"command": "x"}})
    for emp in (e.emp, other):
        e.ok("POST", f"/team/v1/employees/{emp}/mcp-servers", e.alice, {"server_id": srv["id"]})
    e.ok("DELETE", f"/team/v1/spaces/{e.space}/mcp-servers/{srv['id']}", e.alice)
    for emp in (e.emp, other):
        last = [r for r in e.revs(emp) if r["field"] == "mcp_library"][0]
        assert last["new"] == [] and last["old"] == [{"name": "shared-mcp", "enabled": True}], last


def test_mcp_servers_container_records_server_names_not_values() -> None:
    """BEAT-52：``mcpServers`` 容器写法下，改动记录按服务名记 added / removed / changed，值一律不记。"""
    e = Env()
    path = f"/team/v1/employees/{e.emp}"
    e.ok("PATCH", path, e.alice, {"mcp_config": {"mcpServers": {
        "gl": {"command": "x", "env": {"TOKEN": MCP_SECRET}}, "fs": {"command": "y"}}}})
    e.ok("PATCH", path, e.alice, {"mcp_config": {"mcpServers": {
        "gl": {"command": "x", "env": {"TOKEN": MCP_SECRET + "2"}}, "git": {"command": "z"}}}})
    mcp_rows = [r for r in e.revs() if r["field"] == "mcp_config"]
    assert len(mcp_rows) == 2
    last = mcp_rows[0]["new"]
    assert last == {"keys": ["git", "gl"], "added": ["git"], "removed": ["fs"], "changed": ["gl"]}
    assert mcp_rows[0]["old"] == {"keys": ["fs", "gl"]}
    blob = json.dumps(e.revs())
    assert MCP_SECRET not in blob and MCP_SECRET + "2" not in blob and '"command"' not in blob
