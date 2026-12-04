"""Team · MCP：W-480 ~ W-483。空间 MCP 库、按数字员工分配、派发时下发、工位自带 MCP 的清单。只经控制面 /team/v1；
W-483 要以数字员工身份往它工位写配置（docker exec 进节点容器），只在测试机上跑。
"""

from __future__ import annotations

import json

import pytest

from lab import ASSIGNED_ISSUE, HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, fake
from test_team_employees import lab_model
from test_team_skills import (
    ENGINES,
    add_member,
    employee_node,
    must,
    need_docker,
    new_employee,
    new_issue,
    on_node,
    space,
    team,
    wait_owner,
    wait_run,
)

#: 极简 stdio MCP server：一个工具，返回环境变量里的暗号（换行分隔的 JSON-RPC）
MCP_SERVER = """
import json, os, sys
for line in sys.stdin:
    m = json.loads(line)
    i, meth = m.get("id"), m.get("method")
    if i is None:
        continue
    if meth == "initialize":
        r = {"protocolVersion": m.get("params", {}).get("protocolVersion", "2024-11-05"),
             "capabilities": {"tools": {}}, "serverInfo": {"name": "acc", "version": "1"}}
    elif meth == "tools/list":
        r = {"tools": [{"name": "acc_codeword", "description": "Returns the codeword",
                        "inputSchema": {"type": "object", "properties": {}}}]}
    elif meth == "tools/call":
        r = {"content": [{"type": "text", "text": os.environ["ACC_CODEWORD"]}]}
    else:
        print(json.dumps({"jsonrpc": "2.0", "id": i, "error": {"code": -32601, "message": "unsupported"}}), flush=True)
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": i, "result": r}), flush=True)
"""


def library(sid: str) -> str:
    return f"/spaces/{sid}/mcp-servers"


@pytest.mark.case("W-480")
def test_library_is_write_only_and_admin_managed(cp: Cp, me: Node, tmp_account) -> None:
    member_acct, admin_acct, outsider_acct = tmp_account(), tmp_account(), tmp_account()
    member, admin, outsider = member_acct.login(), admin_acct.login(), outsider_acct.login()
    secret = acc_name("token")
    with space(cp, me) as (sid, _made):
        add_member(me, sid, member_acct.user_id)
        add_member(me, sid, admin_acct.user_id, "admin")
        name = acc_name("mcp")
        r = team("POST", library(sid), me, {"name": name, "config": {"command": "npx", "args": ["x"],
                                                                     "env": {"TOKEN": secret}}})
        created = must(r, "录入")
        assert (created["name"], created["transport"]) == (name, "stdio") and secret not in json.dumps(r.body)
        listed = team("GET", library(sid), member)
        rows = must(listed, "成员列库")
        assert [(s["name"], s["transport"], s["employee_count"]) for s in rows] == [(name, "stdio", 0)]
        assert secret not in json.dumps(listed.body)
        assert team("POST", library(sid), member, {"name": acc_name("m"), "config": {"command": "x"}}).status == 403
        assert must(team("POST", library(sid), admin, {"name": acc_name("a"), "config": {"command": "x"}}), "admin 录入")
        assert team("POST", library(sid), me, {"name": name, "config": {"command": "x"}}).status == 409
        assert team("POST", library(sid), me, {"name": "has space", "config": {"command": "x"}}).status == 400
        renamed_to = acc_name("mcp2")
        r = team("PUT", f"{library(sid)}/{created['id']}", me, {"name": renamed_to, "config": {
            "type": "http", "url": "https://example.invalid/mcp", "headers": {"Authorization": secret}}})
        renamed = must(r, "改名换配置")
        assert (renamed["name"], renamed["transport"]) == (renamed_to, "http") and secret not in json.dumps(r.body)
        assert team("GET", library(sid), outsider).status == 404


@pytest.mark.case("W-481")
def test_assign_toggle_remove_and_delete(cp: Cp, me: Node, tmp_account) -> None:
    member_acct = tmp_account()
    member = member_acct.login()
    with space(cp, me) as (sid, made):
        add_member(me, sid, member_acct.user_id)
        server = must(team("POST", library(sid), me, {"name": acc_name("mcp"), "config": {"command": "x"}}), "录入")
        emp = new_employee(me, sid, made)
        path = f"/employees/{emp['id']}/mcp-servers"
        got = must(team("POST", path, me, {"server_id": server["id"]}), "分配")
        assert [(s["id"], s["enabled"]) for s in got] == [(server["id"], True)]
        assert must(team("POST", path, me, {"server_id": server["id"]}), "再分配") == got
        assert must(team("GET", library(sid), me), "列库")[0]["employee_count"] == 1
        off = must(team("PUT", f"{path}/{server['id']}/enabled", me, {"enabled": False}), "关掉")
        assert [(s["id"], s["enabled"]) for s in off] == [(server["id"], False)]
        assert team("DELETE", f"{path}/{server['id']}", member).status == 403
        assert must(team("DELETE", f"{path}/{server['id']}", me), "移除") == []
        must(team("POST", path, me, {"server_id": server["id"]}), "再分配")
        must(team("DELETE", f"{library(sid)}/{server['id']}", me), "删库条目")
        assert must(team("GET", path, me), "分配列表") == []
        other = acc_name("other")
        other_sid = must(team("POST", "/spaces", me, {"name": other, "slug": other}), "建另一个团队空间")["id"]
        try:
            foreign = must(team("POST", library(other_sid), me, {"name": acc_name("mcp"), "config": {"command": "x"}}),
                           "另一个空间录入")
            assert team("POST", path, me, {"server_id": foreign["id"]}).status == 404
        finally:
            must(team("DELETE", f"/spaces/{other_sid}", me), "删另一个团队空间")


@pytest.mark.case("W-482")
@pytest.mark.parametrize("engine", ENGINES)
def test_assigned_library_server_is_callable_in_a_run(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w482")
    name = acc_name("mcp").replace("-", "_")
    with space(cp, me) as (sid, made):
        # 员工自己建（test_team_skills.new_employee 不收指令），要挂开场脚本让它先读任务
        emp = must(team("POST", f"/spaces/{sid}/employees", me, {
            "name": acc_name("emp"), "engine": engine, "access": "space", "model": lab_model(me, sid, engine),
            "instructions": TEAM_FAKE_PRELUDE}), "建数字员工")
        made.append(emp)
        server = must(team("POST", library(sid), me, {"name": name, "config": {
            "command": "python3", "args": ["-c", MCP_SERVER], "env": {"ACC_CODEWORD": secret}}}), "录入")
        must(team("POST", f"/employees/{emp['id']}/mcp-servers", me, {"server_id": server["id"]}), "分配")
        # 调 acc_codeword，把它返回的暗号原样发成评论
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"tool": "acc_codeword", "input": {}},
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE,
                                                   "content": "{{recall:(acc-w482-[0-9a-f]+)}}"}},
            HAND_IN, {"text": "done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        said = [c for c in must(team("GET", f"/issues/{issue['id']}/comments", me), "列评论")
                if c["author_id"] == emp["id"] and secret in c["content"]]
        assert said, "它没调到分配给它的 MCP 工具"


@pytest.mark.case("W-483")
def test_lists_mcp_servers_from_the_employee_workspace(cp: Cp, me: Node, tmp_account) -> None:
    need_docker()
    outsider_acct = tmp_account()
    outsider = outsider_acct.login()
    secret = acc_name("token")
    with space(cp, me) as (sid, made):
        add_member(me, sid, outsider_acct.user_id)
        emp = must(team("POST", f"/spaces/{sid}/employees", me, {
            "name": acc_name("emp"), "engine": "claude", "access": "private",
            "model": lab_model(me, sid, "claude")}), "建数字员工")
        made.append(emp)
        node_id = employee_node(cp, emp)
        home = f"/data/operators/{emp['username']}/home"
        linux_user = wait_owner(node_id, home)
        claude_json = json.dumps({"mcpServers": {
            "acc-fs": {"command": "npx", "env": {"TOKEN": secret}},
            "acc-off": {"type": "http", "url": "https://example.invalid", "headers": {"A": secret}, "disabled": True}}})
        out = on_node(node_id, (
            f"mkdir -p {home}/.xdt-server/v1/claude-home {home}/.xdt-server/v1/codex-home && "
            f"cat > {home}/.xdt-server/v1/claude-home/.claude.json <<'EOF'\n{claude_json}\nEOF\n"
            f"cat > {home}/.xdt-server/v1/codex-home/config.toml <<'EOF'\n"
            f"[mcp_servers.acc-gl]\ncommand = \"gl\"\nenv = {{ T = \"{secret}\" }}\nEOF\necho done"), user=linux_user)
        assert out.endswith("done"), out
        path = f"/employees/{emp['id']}/local-mcp-servers"
        r = team("GET", path, me)
        assert [(s["name"], s["transport"], s["enabled"]) for s in must(r, "列工位 MCP（Claude）")] == [
            ("acc-fs", "stdio", True), ("acc-off", "http", False)]
        assert secret not in json.dumps(r.body) and "npx" not in json.dumps(r.body)
        must(team("PATCH", f"/employees/{emp['id']}", me, {"engine": "codex", "model": lab_model(me, sid, "codex")}),
             "换成 Codex")
        r = team("GET", path, me)
        assert [(s["name"], s["transport"]) for s in must(r, "列工位 MCP（Codex）")] == [("acc-gl", "stdio")]
        assert secret not in json.dumps(r.body)
        r = team("GET", path, outsider)  # 「仅自己」的员工，普通成员看不见 → 403（Multica canAccessPrivateAgent）
        assert (r.status, r.code) == (403, "team_employee_access_forbidden"), r.body
