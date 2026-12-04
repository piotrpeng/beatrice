"""空间级 MCP 库、按数字员工分配、派发时合并（awb_cp/team/mcp.py）。"""

from __future__ import annotations

from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.mcp import own_servers, transport_of
from test_team_runs import poll
from test_team_skills import Env

SECRET = "glpat-very-secret"


def _lib(e: Env, user: dict, name: str = "gitlab", config: Any = None) -> Any:
    return e.req("POST", f"/team/v1/spaces/{e.space}/mcp-servers", user,
                 {"name": name, "config": {"command": "npx", "args": ["gl"], "env": {"TOKEN": SECRET}} if config is None
                  else config})


def test_library_is_admin_write_member_read_and_never_returns_config() -> None:
    e = Env()
    assert _lib(e, e.bob).status_code == 403  # member 不能录入
    r = _lib(e, e.carol)  # admin 可以
    assert r.status_code == 200, r.text
    server = r.json()["result"]
    assert server["name"] == "gitlab" and server["transport"] == "stdio" and SECRET not in r.text
    assert _lib(e, e.alice).status_code == 409  # 同名
    assert _lib(e, e.alice, "bad name").status_code == 400
    assert _lib(e, e.alice, "empty", {}).status_code == 400
    listed = e.req("GET", f"/team/v1/spaces/{e.space}/mcp-servers", e.bob)
    assert listed.status_code == 200 and SECRET not in listed.text
    assert listed.json()["result"][0] | {"employee_count": 0} == listed.json()["result"][0]
    base = f"/team/v1/spaces/{e.space}/mcp-servers/{server['id']}"
    assert e.req("PUT", base, e.bob, {"name": "x"}).status_code == 403
    renamed = e.ok("PUT", base, e.alice, {"name": "gl", "config": {"type": "http", "url": "https://x", "headers": {
        "Authorization": SECRET}}})
    assert renamed["name"] == "gl" and renamed["transport"] == "http" and "config" not in renamed


def test_assign_toggle_remove_and_delete_sweeps_bindings() -> None:
    e = Env()
    server = _lib(e, e.alice).json()["result"]
    emp = e.employee(e.bob)  # bob 是所有者（member）
    path = f"/team/v1/employees/{emp['id']}/mcp-servers"
    assert e.ok("GET", path, e.bob) == []
    got = e.ok("POST", path, e.bob, {"server_id": server["id"]})
    assert [(s["name"], s["enabled"]) for s in got] == [("gitlab", True)] and SECRET not in str(got)
    assert e.ok("POST", path, e.bob, {"server_id": server["id"]}) == got  # 重复分配不出第二条
    assert e.req("POST", path, e.bob, {"server_id": "tmcp_nope"}).status_code == 404
    counts = e.ok("GET", f"/team/v1/spaces/{e.space}/mcp-servers", e.bob)
    assert counts[0]["employee_count"] == 1
    off = e.ok("PUT", f"{path}/{server['id']}/enabled", e.bob, {"enabled": False})
    assert off[0]["enabled"] is False  # 停用保留分配
    assert e.req("PUT", f"{path}/{server['id']}/enabled", e.bob, {}).status_code == 400
    # 普通成员（不是所有者）改不了别人的数字员工
    dave = e.h.add_user("dave")
    e.ok("POST", f"/team/v1/spaces/{e.space}/members", e.alice, {"user_id": dave["id"], "role": "member"})
    assert e.req("DELETE", f"{path}/{server['id']}", dave).status_code == 403
    assert e.ok("DELETE", f"{path}/{server['id']}", e.carol) == []  # 空间 admin 可以
    assert e.req("DELETE", f"{path}/{server['id']}", e.carol).status_code == 404
    e.ok("POST", path, e.bob, {"server_id": server["id"]})
    e.ok("DELETE", f"/team/v1/spaces/{e.space}/mcp-servers/{server['id']}", e.alice)
    assert e.ok("GET", path, e.bob) == []
    with e.h.ctx.session() as s:
        assert s.query(tm.TeamEmployeeMcpServer).count() == 0


def test_cannot_assign_another_spaces_server() -> None:
    e = Env()
    other = e.ok("POST", "/team/v1/spaces", e.alice, {"name": "Other", "slug": "other"})
    foreign = e.ok("POST", f"/team/v1/spaces/{other['id']}/mcp-servers", e.alice,
                   {"name": "x", "config": {"command": "y"}})
    emp = e.employee(e.alice)
    r = e.req("POST", f"/team/v1/employees/{emp['id']}/mcp-servers", e.alice, {"server_id": foreign["id"]})
    assert r.status_code == 404


def test_claim_merges_enabled_library_servers_under_own_config() -> None:
    e = Env()
    shared = _lib(e, e.alice, "shared", {"type": "http", "url": "https://mcp", "headers": {"X": "1"}}).json()["result"]
    clash = _lib(e, e.alice, "mine", {"command": "from-library"}).json()["result"]
    off = _lib(e, e.alice, "off", {"command": "off"}).json()["result"]
    _lib(e, e.alice, "unassigned", {"command": "nobody"})
    emp = e.employee(e.alice, mcp_config={"mcpServers": {"mine": {"command": "own"}}, "flat": {"command": "f"}})
    path = f"/team/v1/employees/{emp['id']}/mcp-servers"
    for s in (shared, clash, off):
        e.ok("POST", path, e.alice, {"server_id": s["id"]})
    e.ok("PUT", f"{path}/{off['id']}/enabled", e.alice, {"enabled": False})
    with e.h.ctx.session() as s:
        s.add(tm.TeamIssue(id="tis", space_id=e.space, number=1, title="T", status="todo", priority="none",
                           creator_type="member", creator_id=e.alice["id"], properties_json={}, last_activity_at="x",
                           created_at="x", updated_at="x", assignee_type="employee", assignee_id=emp["id"]))
        e.h.ctx.services["runs"].enqueue(s, employee_id=emp["id"], trigger_source="assign", issue_id="tis")
    servers = poll(e.h)[0]["run"]["mcp_servers"]
    assert servers == {"shared": {"type": "http", "url": "https://mcp", "headers": {"X": "1"}},
                       "mine": {"command": "own"}, "flat": {"command": "f"}}


def test_local_servers_come_from_the_home_node_by_engine() -> None:
    calls: list[tuple[str, dict]] = []

    def node(_node_id: str, method: str, params: dict) -> Any:
        calls.append((method, params))
        if method == "team_models":
            return {"models": [{"id": "m1"}], "default_model": "m1"}
        assert method == "team_mcp_list_local"
        return {"servers": [{"name": "fs", "transport": "stdio", "enabled": True}]}

    e = Env(node)
    emp = e.employee(e.alice, engine="codex")
    assert e.ok("GET", f"/team/v1/employees/{emp['id']}/local-mcp-servers", e.bob)[0]["name"] == "fs"
    assert calls[-1] == ("team_mcp_list_local", {"engine": "codex", "user_id": emp["id"]})


def test_transport_and_own_servers() -> None:
    assert transport_of({"command": "x"}) == "stdio"
    assert transport_of({"url": "https://x"}) == "http"
    assert transport_of({"type": "sse", "url": "https://x"}) == "sse"
    assert transport_of({"type": "websocket", "url": "wss://x"}) == "websocket"  # 不认识的原样，不猜成 http
    assert own_servers({"a": {"command": "1"}, "mcpServers": {"a": {"command": "2"}, "b": {"url": "u"}}}) == {
        "a": {"command": "2"}, "b": {"url": "u"}}
    assert own_servers(None) == {}
