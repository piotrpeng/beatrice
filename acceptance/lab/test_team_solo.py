"""Team · Solo 会话以用户本人身份操作团队空间：W-910 ~ W-917、W-1157（经工具给数字员工登记 SSH 主机）、W-1158（经工具管员工的其余能力）。

控制面这头（开关、令牌的签发和吊销）只经 /team/v1 验；工具入口只在节点回环上开放（`/internal/team`，
令牌在请求体里），所以要调工具的用例 docker exec 进节点容器去打回环，只在测试机上跑。
"""

from __future__ import annotations

import json
import subprocess
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import TARGET_HOST, TARGET_PASSWORD, TARGET_USER, lab_model, new_employee, on_node, space_with_employees
from test_team_spaces import new_space
from test_team_tools import NODE_PORT, must, need_docker, team


def code_of(body: dict[str, Any]) -> str:
    err = body.get("error")
    return str(body.get("code") or (err.get("code") if isinstance(err, dict) else err) or "")


def issue_token(node: Node, session_id: str) -> str | None:
    return must(team("POST", "/me/solo-token", node, {"session_id": session_id}), "签令牌")["token"]


def set_toggle(node: Node, on: bool) -> None:
    assert must(team("PATCH", "/me", node, {"solo_team_tools": on}), "改开关")["solo_team_tools"] is on


@contextmanager
def solo_token(node: Node) -> Iterator[str]:
    """marcus 的一枚 Solo 会话令牌；收尾吊销。"""
    session_id = acc_name("solo")
    token = issue_token(node, session_id)
    assert token and token.startswith("tst_"), f"没签出令牌: {token!r}"
    try:
        yield token
    finally:
        must(team("DELETE", f"/me/solo-token/{session_id}", node), "吊销令牌")


def loopback(node_id: str, path: str, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """从节点容器里打回环 /internal/team/<path>（令牌在请求体里），和 Solo 会话里的 MCP 进程走同一个入口。"""
    py = ("import sys,urllib.request,urllib.error\n"
          f"req=urllib.request.Request('http://127.0.0.1:{NODE_PORT}/internal/team/{path}',"
          "data=sys.stdin.read().encode(),headers={'Content-Type':'application/json'})\n"
          "try:\n r=urllib.request.urlopen(req,timeout=60);print(r.status);print(r.read().decode())\n"
          "except urllib.error.HTTPError as e:\n print(e.code);print(e.read().decode())\n")
    container = f"kwork-{node_id.replace('_', '-')}"
    p = subprocess.run(["docker", "exec", "-i", container, "python3", "-c", py], input=json.dumps(body),
                       capture_output=True, text=True, timeout=90)
    status, _, rest = p.stdout.strip().partition("\n")
    assert status.isdigit(), f"节点回环调用失败: {p.stdout} {p.stderr}"
    return int(status), json.loads(rest or "{}")


def call(node_id: str, token: str, tool_name: str, **args: Any) -> tuple[int, dict[str, Any]]:
    return loopback(node_id, "tool", {"token": token, "name": tool_name, "args": args})


def listing(node_id: str, token: str, category: str | None = None) -> tuple[int, dict[str, Any]]:
    return loopback(node_id, "tools/list", {"token": token, "list": True, **({"category": category} if category else {})})


@pytest.mark.case("W-910")
def test_toggle_defaults_on_and_persists(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    node = acct.login()
    assert must(team("GET", "/me", node), "读我")["solo_team_tools"] is True
    set_toggle(node, False)
    assert must(team("GET", "/me", acct.login()), "重新登录后读我")["solo_team_tools"] is False
    assert team("PATCH", "/me", node, {"solo_team_tools": "no"}).status == 400
    set_toggle(node, True)
    assert must(team("GET", "/me", node), "读我")["solo_team_tools"] is True


@pytest.mark.case("W-917")
@pytest.mark.weekly
def test_attach_hands_state_file_to_the_operator(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    username = me.login["user"]["username"]
    root, session_id = f"/data/operators/{username}", acc_name("solo")
    state_dir = f"{root}/state/team/solo"
    with new_space(me), solo_token(me) as token:
        me.must("team_solo_attach", {"session_id": session_id, "token": token})
        try:
            owner = on_node(node_id, f"stat -c %U {root}/home")
            assert owner and owner != "root", f"operator 的 Linux 用户异常: {owner!r}"
            for path, mode in ((f"{root}/state/team", "700"), (state_dir, "700"), (f"{state_dir}/{session_id}.json", "600")):
                assert on_node(node_id, f"stat -c '%U %a' {path}") == f"{owner} {mode}", f"{path}: 属主或模式不对"
            # 以 operator 身份实际读一次：MCP 进程就是这个身份
            assert token in on_node(node_id, f"cat {state_dir}/{session_id}.json", user=owner), "operator 读不到状态文件"
            assert session_id in on_node(node_id, f"ls {state_dir}", user=owner), "operator 列不出状态目录"
        finally:
            me.must("team_solo_detach", {"session_id": session_id})
        assert on_node(node_id, f"test -e {state_dir}/{session_id}.json && echo left || echo gone") == "gone"


@pytest.mark.case("W-1157")
def test_register_employee_ssh_host_through_tools(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    host_id = acc_name("sshhost")
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as token:
        emp = new_employee(me, sid, made)
        conn = {"host": TARGET_HOST, "port": 22, "user": TARGET_USER, "auth": "password"}
        status, body = call(node_id, token, "employee_ssh_host_add", space=sid, employee_id=emp["id"], host_id=host_id,
                            **conn, secret="acc-wrong-password")
        assert status >= 400, f"密码错了也登记上了: {status} {body!r:.300}"
        status, body = call(node_id, token, "employee_ssh_host_add", space=sid, employee_id=emp["id"], host_id=host_id,
                            **conn, secret=TARGET_PASSWORD)
        assert status == 200, f"{status} {body!r:.300}"
        try:
            status, body = call(node_id, token, "employee_ssh_host_list", space=sid, employee_id=emp["id"])
            assert status == 200 and host_id in [h["id"] for h in body["result"]["hosts"]], f"{status} {body!r:.300}"
            assert TARGET_PASSWORD not in json.dumps(body), "列表把密码带出来了"
            assert host_id in [h["id"] for h in must(team("GET", f"/employees/{emp['id']}/ssh-hosts", me), "界面列主机")["hosts"]]
            assert host_id not in [h["id"] for h in me.must("ssh_host_list")["hosts"]], "主机落进了我自己的清单"
            status, body = call(node_id, token, "employee_ssh_host_test", space=sid, employee_id=emp["id"], host_id=host_id)
            assert status == 200, f"按已存凭证测连接失败: {status} {body!r:.300}"
            status, body = call(node_id, token, "employee_update", space=sid, employee_id=emp["id"], ssh_enabled=False)
            assert status == 200 and body["result"]["ssh_enabled"] is False, f"{status} {body!r:.300}"
            assert must(team("GET", f"/employees/{emp['id']}", me), "读员工")["ssh_enabled"] is False
        finally:
            status, body = call(node_id, token, "employee_ssh_host_remove", space=sid, employee_id=emp["id"], host_id=host_id)
            assert status == 200, f"删主机失败: {status} {body!r:.300}"
        assert host_id not in [h["id"] for h in must(team("GET", f"/employees/{emp['id']}/ssh-hosts", me), "列主机")["hosts"]]


@pytest.mark.case("W-1185")
def test_solo_updates_personal_inbox_through_node(me: Node, tmp_account) -> None:
    need_docker()
    account = tmp_account()
    member = account.login()
    node_id = str(member.login["node"]["id"])
    with new_space(me) as space, solo_token(member) as token:
        sid = space["id"]
        must(team("POST", f"/spaces/{sid}/members", me, {"user_id": account.user_id, "role": "member"}), "加临时成员")
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("inbox-project")}), "建项目")
        assigned = {"title": acc_name("inbox-item"), "assignee_type": "member", "assignee_id": account.user_id}
        outside = must(team("POST", f"/spaces/{sid}/issues", me, assigned), "建项目外任务")
        inside = must(team("POST", f"/spaces/{sid}/issues", me, {
            **assigned, "title": acc_name("inbox-project-item"), "project_id": project["id"],
        }), "建项目任务")

        def inbox_tool(name: str, **args: Any) -> Any:
            status, body = call(node_id, token, name, space=sid, **args)
            assert status == 200, f"{name}: {status} {body!r:.300}"
            return body["result"]

        items = {i["issue_id"]: i["id"] for i in inbox_tool("inbox_list", read=False)["items"]}
        assert set(items) == {outside["id"], inside["id"]}
        item = items[inside["id"]]
        assert inbox_tool("inbox_update", action="read", item_ids=[item])["count"] == 1
        assert inbox_tool("inbox_update", action="archive-all-read", project=project["id"])["count"] == 1
        active = must(team("GET", f"/spaces/{sid}/inbox", member), "读团队收件箱")
        assert [(i["issue_id"], i["read"]) for i in active["items"]] == [(outside["id"], False)]
        assert inbox_tool("inbox_update", action="unarchive", item_ids=[item])["count"] == 1
        assert inbox_tool("inbox_update", action="unread", item_ids=[item])["count"] == 1
        assert set(i["id"] for i in inbox_tool("inbox_list", read=False)["items"]) == set(items.values())


@pytest.mark.case("W-1158")
def test_manage_employee_through_tools(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as token:
        emp = new_employee(me, sid, made)

        def ok(name: str, **args: Any) -> Any:
            status, body = call(node_id, token, name, space=sid, **args)
            assert status == 200, f"{name}: {status} {body!r:.300}"
            return body["result"]

        ok("employee_update", employee_id=emp["id"], engine="codex", model=lab_model(me, sid, "codex"),
           allow_manage_employees=True)
        got = must(team("GET", f"/employees/{emp['id']}", me), "读员工")
        assert (got["engine"], got["allow_manage_employees"]) == ("codex", True)
        ok("employee_own_mcp_set", employee=emp["id"], name="acc-mcp", config={"command": "acc-cmd", "env": {"T": "acc-secret"}})
        servers = ok("employee_own_mcp_list", employee=emp["id"])["servers"]
        assert [x["name"] for x in servers] == ["acc-mcp"] and "acc-secret" not in json.dumps(servers)
        ok("employee_own_mcp_remove", employee=emp["id"], name="acc-mcp")
        assert isinstance(ok("employee_local_mcp_list", employee=emp["id"])["servers"], list)
        assert isinstance(ok("employee_local_skill_list", employee_id=emp["id"])["skills"], list)
        assert ok("employee_usage", employee_id=emp["id"], days=7)["days"] == 7
        fields = {r["field"] for r in ok("employee_revisions", employee_id=emp["id"])["revisions"]}
        assert {"engine", "allow_manage_employees", "mcp_config"} <= fields, fields
        assert ok("employee_cancel_runs", employee_id=emp["id"])["cancelled"] == 0
        assert ok("employee_disk_usage", employee_id=emp["id"])["bytes"] is not None
        assert ok("employee_delete", employee_id=emp["id"]) == {"id": emp["id"], "deleted": True}
        made.remove(emp)  # 节点上已经删了，收尾只删空间
        status, _body = call(node_id, token, "employee_get", space=sid, employee_id=emp["id"])
        assert status == 404
