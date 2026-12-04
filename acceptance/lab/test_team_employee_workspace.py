"""Team · 数字员工的工位（ADR-0028）：W-958 管理者拿一张只够工位的票进数字员工跑任务的工作区、开终端，够不着它的 HOME
和别的能力；W-959 SSH 项目：用同一张票看靶机上的目录、开远程终端；W-965 没跑过的 SSH 项目和登记的主机也在清单里，
进了哪个目录、在哪开了终端记进改动记录。

只经控制面 /team/v1、管理端 RPC 和节点对外接口；节点上的属主 docker exec 进节点容器、靶机上的属主 ssh 上去独立核对。
W-958 要 docker exec，只在测试机上跑。
"""

from __future__ import annotations

import asyncio
import json
import re
import time
import urllib.parse
from typing import Any

import pytest
import websockets

from lab import CP_URL, Cp, Node, acc_name, fake, http, target_sh
from test_isolation import _open_term, _run_shell
from test_team_employees import (
    TARGET_HOST,
    TARGET_PASSWORD,
    TARGET_USER,
    active_runs,
    add_member,
    must,
    need_docker,
    new_employee,
    on_node,
    space_with_employees,
    team,
    wait_owner,
)
from test_team_wakeups import until


def open_workspace(owner: Node, emp: dict[str, Any], **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/employees/{emp['id']}/workspace-access", owner, body), "打开工位")


def ticket(access: dict[str, Any]) -> Node:
    """拿着工位票的「节点」：地址是数字员工的归属节点。"""
    return Node(str(access["node"]["url"]), str(access["token"]))


def refused(r: Any) -> bool:
    return r.status in (401, 403) or r.code == "auth_workspace_scope"


@pytest.mark.case("W-958")
def test_manager_works_in_employee_workspace_and_nothing_else(cp: Cp, me: Node, tmp_account) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        # 员工的工作目录是它跑任务时在节点上建的（管理端不替数字员工建工作区）：派一条任务，跑着的时候进它的工位
        emp = new_employee(me, sid, made, access="space", instructions=fake({"bash": "sleep 600"}, {"text": "OK"}))
        home = f"/data/operators/{emp['username']}/home"
        owner = wait_owner(node_id, home)
        must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("issue"), "assignee_type": "employee", "assignee_id": emp["id"]}), "建任务派给它")
        try:
            run_id = until(lambda: next((r["id"] for r in active_runs(me, sid, emp) if r["status"] == "running"), None),
                           "派给它的任务开跑")
            access = until(lambda: (a := open_workspace(me, emp, run_id=run_id))["focus"] and a, "这次运行的工作目录出现在工位里")
            ws = access["focus"]["workspace"]
            assert access["node"]["id"] == node_id
            assert ws in [w["name"] for w in access["workspaces"]], "工作目录清单里没有它的工作区"
            n = ticket(access)

            n.must("fs_mkdir", {"workspace": ws, "path": "acc-dir"})
            n.must("fs_write", {"workspace": ws, "path": "acc-dir/acc-note.txt", "content": "由管理者写入"})
            assert n.must("fs_read", {"workspace": ws, "path": "acc-dir/acc-note.txt"})["content"] == "由管理者写入"
            assert "acc-note.txt" in [e["name"] for e in n.must("fs_list", {"workspace": ws, "path": "acc-dir"})["entries"]]
            root = f"/data/operators/{emp['username']}/workspaces/{ws}"
            assert on_node(node_id, f"stat -c %U {root}/acc-dir/acc-note.txt") == owner, "文件属主不是数字员工"
            assert "由管理者写入" in on_node(node_id, f"cat {root}/acc-dir/acc-note.txt", user=owner)

            sock, _ready = _open_term(n, ws)
            try:
                out = _run_shell(sock, "echo acc-who-$((1+1))-$(whoami)", wait_s=3)
                hit = re.search(r"acc-who-2-(\S+)", out)
                assert hit and hit.group(1) == owner, f"终端里不是数字员工自己的 Linux 用户: {out!r:.300}"
            finally:
                sock.close()

            # 工作区以外的文件、文件和终端以外的能力一律够不着
            on_node(node_id, f"echo acc-secret > {home}/acc-home.txt && chown {owner} {home}/acc-home.txt")
            q = urllib.parse.urlencode({"path": f"{home}/acc-home.txt"})
            assert refused(n.get(f"/fs/download?{q}")), "工位票下载到了 HOME 里的文件"
            assert refused(n.get(f"/fs/operator/get?{q}")), "工位票经 /fs/operator 读到了 HOME"
            for method, params in (
                ("personal_stat", {"path": f"{home}/acc-home.txt"}),
                ("workspace_exec", {"workspace": ws, "command": "cat ~/acc-home.txt"}),
                ("workspace_create", {"name": acc_name("ws")}),
                ("session_create", {"workspace": ws, "engine": "claude", "title": "acc-x"}),
                ("ssh_host_list", {}),
            ):
                assert refused(n.rpc(method, params)), f"工位票能调 {method}"
            r = http("POST", f"{CP_URL}/auth/node-token", token=n.token)
            assert r.status != 200, "工位票在控制面换出了一张票"

            revs = must(team("GET", f"/employees/{emp['id']}/revisions", me), "改动记录")["revisions"]
            opens = [x for x in revs if x["action"] == "workspace_open"]
            assert [x["actor_id"] for x in opens] == [me.login["user"]["id"]], "改动记录里没有这次打开"
            open_workspace(me, emp)
            revs = must(team("GET", f"/employees/{emp['id']}/revisions", me), "改动记录")["revisions"]
            assert len([x for x in revs if x["action"] == "workspace_open"]) == 1, "一小时内再开记了两条"

            r = team("POST", f"/employees/{emp['id']}/workspace-access", member, {})
            assert (r.status, r.code) == (403, "team_employee_manage_forbidden")
        finally:
            must(team("POST", f"/employees/{emp['id']}/cancel-tasks", me), "停止全部运行")


@pytest.mark.case("W-959")
def test_manager_sees_employee_ssh_project_on_the_target(cp: Cp, me: Node) -> None:
    host_id = acc_name("sshhost")
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made)
        base = f"/employees/{emp['id']}/ssh-hosts"
        must(team("POST", base, me, {"id": host_id, "host": TARGET_HOST, "port": 22, "user": TARGET_USER,
                                     "auth": "password", "secret": TARGET_PASSWORD}), "登记 SSH 主机")
        root = f"/home/{TARGET_USER}/{acc_name('emp-ws')}"
        target_sh(f"mkdir -p {root}")
        try:
            n = ticket(open_workspace(me, emp))
            n.must("ssh_fs_write", {"host": host_id, "path": f"{root}/acc-note.txt", "content": "远程写入"})
            assert n.must("ssh_fs_read", {"host": host_id, "path": f"{root}/acc-note.txt"})["content"] == "远程写入"
            assert "acc-note.txt" in [e["name"] for e in n.must("ssh_fs_list", {"host": host_id, "path": root})["entries"]]
            code, out = target_sh(f"stat -c %U {root}/acc-note.txt && cat {root}/acc-note.txt")
            assert code == 0 and TARGET_USER in out and "远程写入" in out, f"靶机上核对不到: {out!r:.300}"

            assert ssh_term_whoami(n, host_id, root) == TARGET_USER, "远程终端不是靶机账号"
            for method, params in (("ssh_host_list", {}), ("ssh_host_add", {"id": acc_name("x"), "host": "h"}),
                                   ("ssh_host_remove", {"id": host_id})):
                assert refused(n.rpc(method, params)), f"工位票能调 {method}"
            assert host_id in [h["id"] for h in must(team("GET", base, me), "列主机")["hosts"]]
        finally:
            target_sh(f"rm -rf {root}")
            must(team("DELETE", f"{base}/{host_id}", me), "删 SSH 主机")


@pytest.mark.case("W-965")
def test_workspace_lists_ssh_projects_before_any_run_and_records_where_i_went(cp: Cp, me: Node, tmp_account) -> None:
    # 项目上的 SSH 机器 id 是「账号@地址」；员工自己登记了同一台（同一个 id），工位里才够得着
    host_id = f"{TARGET_USER}@{TARGET_HOST}"
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, access="space")
        base = f"/employees/{emp['id']}/ssh-hosts"
        must(team("POST", base, me, {"id": host_id, "host": TARGET_HOST, "port": 22, "user": TARGET_USER,
                                     "auth": "password", "secret": TARGET_PASSWORD}), "登记 SSH 主机")
        try:
            title = acc_name("proj")
            directory = f"/home/{TARGET_USER}/{acc_name('emp-proj')}"
            project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": title}), "建项目")
            must(team("POST", f"/projects/{project['id']}/resources", me,
                      {"kind": "ssh", "ref": {"host": TARGET_HOST, "port": 22, "user": TARGET_USER, "auth": "password",
                                              "dir": directory}, "secret": TARGET_PASSWORD}), "挂 SSH 资源")

            access = open_workspace(me, emp)
            rows = [w for w in access["workspaces"] if w["kind"] == "project" and w["title"] == title]
            assert len(rows) == 1, f"没跑过的 SSH 项目不在清单里: {access['workspaces']!r:.600}"
            assert rows[0]["ssh"] == {"host": host_id, "dir": directory} and rows[0]["scratch"] is False
            assert host_id in [h["id"] for h in access["ssh_hosts"]], "清单里没有它登记的 SSH 主机"
            assert "default" not in [w["name"] for w in access["workspaces"]], "空的 default 还在清单里"
            home = ticket(access).must("ssh_fs_list", {"host": host_id, "path": "~"})["path"]
            assert home == f"/home/{TARGET_USER}", f"靶机家目录不对: {home}"

            where = {"ssh": {"host": host_id, "dir": directory}}
            for action in ("dir", "terminal", "terminal"):
                must(team("POST", f"/employees/{emp['id']}/workspace-events", me, {"action": action, **where}),
                     "记工位操作")
            revs = must(team("GET", f"/employees/{emp['id']}/revisions", me), "改动记录")["revisions"]
            got = sorted((x["action"], x["actor_id"], x["new"]["host"], x["new"]["dir"]) for x in revs
                         if x["action"] in ("workspace_dir", "workspace_terminal"))
            mine = me.login["user"]["id"]
            assert got == [("workspace_dir", mine, host_id, directory),
                           ("workspace_terminal", mine, host_id, directory)], f"改动记录不对: {got}"

            r = team("POST", f"/employees/{emp['id']}/workspace-events", member, {"action": "dir", **where})
            assert (r.status, r.code) == (403, "team_employee_manage_forbidden")
        finally:
            must(team("DELETE", f"{base}/{host_id}", me), "删 SSH 主机")


def ssh_term_whoami(n: Node, host_id: str, cwd: str) -> str:
    q = urllib.parse.urlencode({"token": n.token, "host": host_id, "cwd": cwd})
    url = n.ws_url(f"/ssh-term?{q}")

    async def run() -> str:
        async with websockets.connect(url) as ws:
            out, sent, deadline = b"", False, time.time() + 20
            while time.time() < deadline:
                try:
                    msg = await asyncio.wait_for(ws.recv(), timeout=2)
                except asyncio.TimeoutError:
                    continue
                if isinstance(msg, str):
                    if json.loads(msg).get("type") == "ready" and not sent:
                        # 命令回显里没有 acc-who-2-，只有真的执行了才有
                        await ws.send("echo acc-who-$((1+1))-$(whoami)\r")
                        sent = True
                    continue
                out += msg
                hit = re.search(r"acc-who-2-(\S+)", out.decode(errors="replace"))
                if hit:
                    return hit.group(1)
            return ""

    return asyncio.run(run())
