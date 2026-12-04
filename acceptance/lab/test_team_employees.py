"""Team · 数字员工：W-05 ~ W-09、W-161（删除后节点上的 Linux 用户和个人目录清掉）、W-300（没有自定义参数）、W-1113（工号）、
W-304（停止某员工的全部运行）、W-305（按现任负责人重跑）、W-800（运行列表每行直接带任务编号和标题）、W-640 / W-641（AI 多轮起草、未建完草稿的续接与私有）、W-978（移出成员时他的员工归档）。只经控制面 /team/v1、管理端 RPC；节点上的结果 docker exec 进节点容器独立核对。

W-05、W-08、W-161 要 docker exec，只在测试机上跑。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest

from lab import CP_URL, Cp, Node, Resp, acc_name, fake, http
from test_team_spaces import listen


def operators(cp: Cp) -> list[dict[str, Any]]:
    res = cp.must("admin_operator_list")
    return res.get("operators", []) if isinstance(res, dict) else res

# Team 用例建 Claude 数字员工用的模型：不填会落到网关目录第一个 deepseek-flash，lab 上常 500
TEAM_MODEL = os.environ.get("ACC_TEAM_MODEL", "gpt-6-sol")
TARGET_HOST = "kwork-sshd-lab"
TARGET_USER = "sshtest"
TARGET_PASSWORD = "sshtest123"


def team(method: str, path: str, node: Node, body: Any = None, timeout: float = 120) -> Resp:
    return http(method, f"{CP_URL}/team/v1{path}", json_body=body, token=node.token, timeout=timeout)


def must(r: Resp, what: str) -> Any:
    assert r.ok, f"{what}失败: {r.status} {r.body!r:.400}"
    return r.result


@contextmanager
def space_with_employees(cp: Cp, owner: Node) -> Iterator[tuple[str, list[dict[str, Any]]]]:
    """建团队空间；用例往返回的列表里记下建出来的数字员工，收尾删空间、删它们的 AI 账号和节点数据。"""
    slug = acc_name("team")
    sid = must(team("POST", "/spaces", owner, {"name": slug, "slug": slug}), "建团队空间")["id"]
    made: list[dict[str, Any]] = []
    try:
        yield sid, made
    finally:
        must(team("DELETE", f"/spaces/{sid}", owner), "删团队空间")
        wait_ai_users_gone(cp, made)


def wait_ai_users_gone(cp: Cp, made: list[dict[str, Any]], timeout: float = 300) -> None:
    """删空间后控制面在后台删掉员工在节点上的 Linux 用户和工位、再删 AI 账号；等它们从账号列表里消失。"""
    deadline, left = time.monotonic() + timeout, []
    while time.monotonic() < deadline:
        ids = {u["id"] for u in operators(cp)}
        left = [e["username"] for e in made if e["id"] in ids]
        if not left:
            return
        time.sleep(2)
    raise AssertionError(f"删空间后数字员工的 AI 账号没被自动清掉: {left}")


def lab_model(owner: Node, sid: str, engine: str) -> str:
    """lab 网关上 deepseek-flash 常 500：优先 TEAM_MODEL，目录里没有再挑 glm / flash。"""
    ids = [m["id"] for m in must(team("GET", f"/spaces/{sid}/models?engine={engine}", owner), "列模型")["models"]]
    if not ids:  # marcus 的模型分组可能没绑这个引擎在当前认证模式下的模型；网关两引擎同一份清单
        ids = [m["id"] for m in must(team("GET", f"/spaces/{sid}/models?engine=claude", owner), "列模型")["models"]]
    if TEAM_MODEL in ids:
        return TEAM_MODEL
    for hint in ("glm", "flash", "mini", "haiku"):
        for mid in ids:
            if hint in mid.lower():
                return mid
    return ids[0] if ids else ""


def new_employee(owner: Node, sid: str, made: list[dict[str, Any]], **body: Any) -> dict[str, Any]:
    engine = body.pop("engine", "claude")
    body.setdefault("model", lab_model(owner, sid, engine))
    emp = must(team("POST", f"/spaces/{sid}/employees", owner,
                    {"name": acc_name("emp"), "engine": engine, **body}), "建数字员工")
    made.append(emp)
    return emp


def add_member(owner: Node, sid: str, user_id: str, role: str = "member") -> None:
    must(team("POST", f"/spaces/{sid}/members", owner, {"user_id": user_id, "role": role}), "加成员")


def view(node: Node, emp: dict[str, Any]) -> Resp:
    return team("GET", f"/employees/{emp['id']}", node)


def on_node(node_id: str, script: str, user: str = "root") -> str:
    container = f"kwork-{node_id.replace('_', '-')}"
    p = subprocess.run(["docker", "exec", "-u", user, container, "sh", "-c", script],
                       capture_output=True, text=True, timeout=60)
    return (p.stdout + p.stderr).strip()


def need_docker() -> None:
    if shutil.which("docker") is None:
        pytest.skip("需要 docker exec 进节点容器核对，只在测试机上跑")


def wait_owner(node_id: str, path: str, timeout: float = 60) -> str:
    """等节点 provision 完：返回 path 的属主用户名。"""
    deadline, last = time.time() + timeout, ""
    while time.time() < deadline:
        last = on_node(node_id, f"stat -c %U {path} 2>/dev/null || echo missing")
        if last not in ("missing", "root", ""):
            return last
        time.sleep(2)
    raise AssertionError(f"{path} 在 {timeout:.0f}s 内没有归给数字员工: {last}")


@pytest.mark.case("W-05")
def test_new_employee_is_its_own_linux_user_and_cannot_login(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made)
        assert emp["owner_id"] == me.login["user"]["id"]
        root = f"/data/operators/{emp['username']}"
        owner = wait_owner(node_id, f"{root}/home")
        # 个人目录这一级归 root（operator 不能改名 / 替换 home、workspaces、state），三棵子树归员工自己
        assert on_node(node_id, f"stat -c '%U %a' {root}") == "root 755", "个人目录这一级应归 root 0755"
        assert owner == on_node(node_id, f"stat -c %U {root}/workspaces"), "HOME 与工作区属主不一致"
        assert owner != on_node(node_id, f"stat -c %U /data/operators/{me.login['user']['username']}/home"), \
            "数字员工复用了创建者的 Linux 用户"
        assert on_node(node_id, f"id -u {owner}").isdigit() and on_node(node_id, f"id -u {owner}") != "0"
        for password in ("x", "acc-whatever-password"):
            assert cp.login_raw(emp["username"], password).status != 200, "数字员工能用账号密码登录"


@pytest.mark.case("W-06")
def test_access_tiers_decide_who_can_invoke(cp: Cp, me: Node, tmp_account) -> None:
    admin_acct, member_acct = tmp_account(), tmp_account()
    admin, member = admin_acct.login(), member_acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, admin_acct.user_id, "admin")
        add_member(me, sid, member_acct.user_id)
        emp = new_employee(me, sid, made)
        assert emp["access"] == "private" and emp["can_invoke"] is True
        got = must(view(admin, emp), "admin 读详情")
        assert (got["can_manage"], got["can_invoke"]) == (True, False)
        r = view(member, emp)  # 照 Multica GetAgent：空间成员看不见的私有员工 403，不是 404
        assert (r.status, r.code) == (403, "team_employee_access_forbidden"), r.body
        assert emp["id"] not in [e["id"] for e in must(team("GET", f"/spaces/{sid}/employees", member), "列表")]

        r = team("PATCH", f"/employees/{emp['id']}", admin, {"access": "space"})
        assert (r.status, r.code) == (403, "team_employee_access_owner_only")

        must(team("PATCH", f"/employees/{emp['id']}", me,
                  {"access": "members", "access_members": [member_acct.user_id]}), "改为指定成员")
        assert must(view(member, emp), "名单成员读详情")["can_invoke"] is True
        assert must(view(admin, emp), "admin 读详情")["can_invoke"] is False

        must(team("PATCH", f"/employees/{emp['id']}", me, {"access": "space"}), "改为整个团队空间")
        assert must(view(admin, emp), "admin 读详情")["can_invoke"] is True
        assert must(view(member, emp), "成员读详情")["can_invoke"] is True


@pytest.mark.case("W-1191")
def test_employee_events_refresh_access_without_disclosing_employee_data(cp: Cp, me: Node, tmp_account) -> None:
    from test_team_spaces import listen

    invited, excluded = tmp_account(), tmp_account()
    viewer, other = invited.login(), excluded.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, invited.user_id)
        add_member(me, sid, excluded.user_id)
        with listen(viewer) as allowed, listen(other) as restricted:
            emp = new_employee(me, sid, made, access="members", access_members=[invited.user_id])
            allowed.wait(lambda event: event["type"] == "employee:created"
                         and event["payload"]["employee"]["id"] == emp["id"], "可见员工的创建事件")
            must(team("PATCH", f"/employees/{emp['id']}", me, {"access": "private"}), "收回员工访问")
            events = allowed.wait(lambda event: event["type"] == "employee:access_changed"
                                  and event["space_id"] == sid, "员工访问已刷新")
            assert all(event["payload"] == {} for event in events if event["type"] == "employee:access_changed")
            assert all(event["type"] not in ("employee:created", "employee:updated")
                       for event in restricted.settle(1.0) if event["space_id"] == sid)


@pytest.mark.case("W-07")
def test_transfer_only_changes_owner(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, custom_env={"GITLAB_TOKEN": "acc-token"})
        node_before = next(u["home_node_id"] for u in operators(cp) if u["id"] == emp["id"])
        with listen(me) as tap:
            after = must(team("POST", f"/employees/{emp['id']}/transfer", me, {"owner_id": acct.user_id}), "转交")
            assert after["owner_id"] == acct.user_id
            assert (after["access"], after["access_members"], after["custom_env_count"]) == ("private", [], 1)
            assert next(u["home_node_id"] for u in operators(cp) if u["id"] == emp["id"]) == node_before
            assert must(view(other, emp), "新所有者读详情")["can_invoke"] is True
            assert must(view(me, emp), "原所有者读详情")["can_invoke"] is False
            assert must(team("GET", f"/employees/{emp['id']}/env", other), "新所有者读环境变量") == \
                {"env": {"GITLAB_TOKEN": "acc-token"}}
            trail = [e["payload"]["entry"]["details"] for e in tap.wait(
                lambda e: e["type"] == "activity:created" and e["payload"]["entry"]["action"] == "employee_owner_transferred",
                "employee_owner_transferred 的 activity:created")]
        assert {"employee_id": emp["id"], "from_owner_id": me.login["user"]["id"], "to_owner_id": acct.user_id} in trail


@pytest.mark.case("W-08")
def test_employee_ssh_host_lands_in_its_own_home(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    host_id = acc_name("sshhost")
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made)
        ssh = f"/data/operators/{emp['username']}/home/.ssh"
        owner = wait_owner(node_id, f"/data/operators/{emp['username']}/home")
        base = f"/employees/{emp['id']}/ssh-hosts"
        must(team("POST", base, me, {"id": host_id, "host": TARGET_HOST, "port": 22, "user": TARGET_USER,
                                     "auth": "password", "secret": TARGET_PASSWORD}), "登记 SSH 主机")
        try:
            assert host_id in [h["id"] for h in must(team("GET", base, me), "列主机")["hosts"]]
            assert on_node(node_id, f"stat -c '%U %a' {ssh}") == f"{owner} 700"
            assert on_node(node_id, f"stat -c '%U %a' {ssh}/hosts.json") == f"{owner} 600"
            assert host_id in on_node(node_id, f"cat {ssh}/hosts.json", user=owner), "以数字员工身份读不到主机清单"
            assert TARGET_PASSWORD not in on_node(node_id, f"cat {ssh}/hosts.json")
            assert host_id not in [h["id"] for h in me.must("ssh_host_list")["hosts"]], "主机落进了所有者自己的清单"
        finally:
            must(team("DELETE", f"{base}/{host_id}", me), "删 SSH 主机")
        assert host_id not in [h["id"] for h in must(team("GET", base, me), "列主机")["hosts"]]


@pytest.mark.case("W-09")
def test_admin_operator_list_marks_ai_users(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made)
        kinds = {u["id"]: u.get("kind") for u in operators(cp)}
        assert kinds[emp["id"]] == "ai"
        assert kinds[me.login["user"]["id"]] == "human"


@pytest.mark.case("W-161")
def test_delete_employee_frees_its_disk_on_the_node(cp: Cp, me: Node) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made)
        root = f"/data/operators/{emp['username']}"
        owner = wait_owner(node_id, f"{root}/home")
        on_node(node_id, f"head -c 2097152 /dev/zero > {root}/home/acc-blob", user=owner)
        size = must(team("GET", f"/employees/{emp['id']}/disk-usage", me), "查磁盘占用")["bytes"]
        assert size is not None and size >= 2 * 1024 * 1024, f"磁盘占用没算上写进去的 2 MB: {size}"
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {"title": acc_name("issue"), "assignee_type": "employee",
                                                               "assignee_id": emp["id"]}), "建任务派给它")
        try:
            must(team("DELETE", f"/employees/{emp['id']}", me, timeout=600), "删数字员工")
            made.remove(emp)  # 节点上已经删了，收尾只删控制面的 AI 账号
            assert on_node(node_id, f"test -e {root} && echo left || echo gone") == "gone", "个人目录还在"
            assert not on_node(node_id, f"id -u {owner} 2>/dev/null"), "Linux 用户还在"
            assert view(me, emp).status == 404
            listed = must(team("GET", f"/spaces/{sid}/employees?include_archived=true", me), "列员工")
            assert emp["id"] not in [e["id"] for e in listed], "已删除的员工还在「已归档」里"
            assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["assignee_id"] is None
            again = new_employee(me, sid, made, name=emp["name"])
            assert again["name"] == emp["name"], "删掉后名字没让出来"
        finally:
            if emp not in made:
                cp.admin("admin_operator_delete", {"name": emp["username"]})


@pytest.mark.case("W-300")
def test_employee_has_no_custom_args(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, custom_args=["--dangerously-skip-permissions"])
        assert "custom_args" not in emp, f"新建的员工还带自定义参数: {emp!r:.400}"
        must(team("PATCH", f"/employees/{emp['id']}", me, {"custom_args": ["--x"], "description": "acc"}), "改配置")
        got = must(view(me, emp), "读详情")
        assert "custom_args" not in got and got["description"] == "acc"
        fields = [r["field"] for r in must(team("GET", f"/employees/{emp['id']}/revisions", me), "读改动记录")["revisions"]]
        assert "description" in fields and "custom_args" not in fields, fields


def active_runs(node: Node, sid: str, emp: dict[str, Any]) -> list[dict[str, Any]]:
    return must(team("GET", f"/spaces/{sid}/runs?employee_id={emp['id']}&status=active", node), "列进行中的运行")


@pytest.mark.case("W-304")
def test_cancel_all_runs_of_an_employee(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, access="space", max_concurrent=1,
                           instructions=fake({"bash": "sleep 600"}, {"text": "OK"}))
        issues = [must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("issue"), "assignee_type": "employee", "assignee_id": emp["id"]}), "建任务派给它")
            for _ in range(2)]
        assert len(active_runs(me, sid, emp)) == 2, "两条运行没有都在排队或进行中"
        r = team("POST", f"/employees/{emp['id']}/cancel-tasks", member)
        assert (r.status, r.code) == (403, "team_employee_manage_forbidden"), f"普通成员停了别人的员工: {r.body!r:.300}"
        out = must(team("POST", f"/employees/{emp['id']}/cancel-tasks", me), "停止全部运行")
        assert out == {"cancelled": 2}, out
        assert active_runs(me, sid, emp) == []
        for issue in issues:
            statuses = [x["status"] for x in must(team("GET", f"/issues/{issue['id']}/runs", me), "列运行")]
            assert statuses == ["cancelled"], f"{issue['identifier']}: {statuses}"
            entries = must(team("GET", f"/issues/{issue['id']}/timeline", me), "读时间线")["entries"]
            stops = [e for e in entries if e["type"] == "activity" and e["action"] == "run_cancelled"]
            assert stops and stops[-1]["actor_id"] == me.login["user"]["id"], f"{issue['identifier']} 动态里没有停止留痕"
        assert must(team("POST", f"/employees/{emp['id']}/cancel-tasks", me), "再停一次") == {"cancelled": 0}


@pytest.mark.case("W-800")
def test_space_runs_carry_issue_identifier_and_title(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space", max_concurrent=1,
                           instructions=fake({"bash": "sleep 600"}, {"text": "OK"}))
        issues = [must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("issue"), "assignee_type": "employee", "assignee_id": emp["id"]}), "建任务派给它")
            for _ in range(2)]
        try:
            runs = active_runs(me, sid, emp)
            assert len(runs) == 2, "两条运行没有都在排队或进行中"
            by_issue = {r["issue_id"]: r for r in runs}
            for issue in issues:
                row = by_issue[issue["id"]]
                assert (row["issue_identifier"], row["issue_title"]) == (issue["identifier"], issue["title"]), \
                    f"运行行的任务编号 / 标题不对: {row!r:.300}"
        finally:
            must(team("POST", f"/employees/{emp['id']}/cancel-tasks", me), "停止全部运行")


@pytest.mark.case("W-305")
def test_rerun_issue_with_current_assignee(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made)  # 仅自己
        # backlog 里分配不起运行，也从没失败过：照样能重跑
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("issue"), "status": "backlog", "assignee_type": "employee", "assignee_id": emp["id"]}),
            "建任务")
        assert must(team("GET", f"/issues/{issue['id']}/runs", me), "列运行") == []
        r = team("POST", f"/issues/{issue['id']}/rerun", member)
        assert (r.status, r.code) == (403, "invocation_not_allowed"), f"别人的私有员工被重跑了: {r.body!r:.300}"
        out = must(team("POST", f"/issues/{issue['id']}/rerun", me), "重跑")
        try:
            assert out["status"] == "queued" and out["run_id"], out
            runs = must(team("GET", f"/issues/{issue['id']}/runs", me), "列运行")
            assert [(x["id"], x["trigger_source"], x["employee_id"]) for x in runs] == [(out["run_id"], "rerun", emp["id"])]
        finally:
            must(team("POST", f"/runs/{out['run_id']}/cancel", me), "停掉这次运行")
        must(team("PATCH", f"/issues/{issue['id']}", me, {"assignee_type": None, "assignee_id": None}), "清空负责人")
        r = team("POST", f"/issues/{issue['id']}/rerun", me)
        assert (r.status, r.code) == (409, "team_rerun_no_employee"), f"{r.status} {r.body!r:.300}"


def draft_models(owner: Node, sid: str, engine: str) -> dict[str, Any]:
    """我在这个引擎下能选的模型目录（新建页右栏选模型用的同一份）。"""
    catalog = must(team("GET", f"/spaces/{sid}/models?engine={engine}", owner), "模型目录")
    assert catalog["models"], f"{engine} 没有可选模型: {catalog!r:.300}"
    return catalog


def draft_turn(owner: Node, sid: str, engine: str, message: str, **extra: Any) -> dict[str, Any]:
    """起草一轮；没指定模型就用目录默认的那个（新建页打开时右栏自动选上的）。"""
    if "model" not in extra:
        catalog = draft_models(owner, sid, engine)
        extra["model"] = catalog["default_model"] or catalog["models"][0]["id"]
    return must(team("POST", f"/spaces/{sid}/employees/draft", owner, {"message": message, "engine": engine, **extra}), "AI 起草")


@pytest.mark.case("W-640")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_draft_chat_keeps_hand_edits_and_changes_what_was_asked(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, _made):
        first = draft_turn(me, sid, engine, "审查前端合并请求，只在评论里给结论，不改代码" + draft_reply(
            reply="起草好了：前端 MR 审查员。", name="acc-reviewer", instructions="审查前端合并请求，只在评论里给结论，不改代码。"))
        assert first["session_id"] and first["reply"].strip(), first
        assert first["patch"].get("name") and first["patch"].get("instructions"), f"第一轮没有起草出名称和指令: {first!r:.400}"
        assert [m["role"] for m in first["messages"]] == ["user", "assistant"], first["messages"]

        mine = {**first["patch"], "name": acc_name("hand")}
        # 只回改动的字段：没让它改名，脚本里就不带名称
        second = draft_turn(me, sid, engine, "指令里再加一条：每次评论都先写一句话总结" + draft_reply(
            reply="加上了。", instructions="审查前端合并请求，只在评论里给结论，不改代码。每次评论都先写一句话总结。"),
            session_id=first["session_id"], draft=mine)
        assert second["session_id"] == first["session_id"], "第二轮开了新的草稿"
        assert [m["role"] for m in second["messages"]] == ["user", "assistant", "user", "assistant"], second["messages"]
        assert second["patch"].get("instructions"), f"没有按要求改指令: {second!r:.400}"
        assert second["patch"].get("name", mine["name"]) == mine["name"], second["patch"]

        saved = must(team("GET", f"/employee-draft-sessions/{first['session_id']}", me), "读草稿")
        assert saved["engine"] == engine and len(saved["messages"]) == 4
        assert saved["draft"]["name"] == mine["name"], "手改的名称没有存进草稿"
        assert saved["draft"]["instructions"] == second["patch"]["instructions"]


def draft_reply(**fields: Any) -> str:
    """起草的假模型脚本：照 Server 约定（employees.py 的 _parse_draft）回一段 JSON——reply 加这次要改的字段。"""
    return fake({"text": json.dumps(fields, ensure_ascii=False)})


DRAFT_STANDUP = draft_reply(
    reply="起草好了：每周整理站会纪要，发到任务评论里。", name="acc-standup", description="整理每周站会纪要",
    instructions="每周一整理上周站会纪要，按人分条，发到对应任务的评论里。")


@pytest.mark.case("W-641")
def test_unfinished_draft_resumes_and_stays_private(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with space_with_employees(cp, me) as (sid, _made):
        add_member(me, sid, acct.user_id)
        turn = draft_turn(me, sid, "claude", DRAFT_STANDUP)
        did = turn["session_id"]
        assert [d["id"] for d in must(team("GET", f"/spaces/{sid}/employees/draft-sessions", me), "列未完成草稿")] == [did]

        edited = {**turn["patch"], "name": acc_name("keep")}
        must(team("PUT", f"/employee-draft-sessions/{did}/draft", me, {"draft": edited}), "存草稿")
        listed = must(team("GET", f"/spaces/{sid}/employees/draft-sessions", me), "再列")
        assert listed[0]["name"] == edited["name"] and listed[0]["last_message"].strip(), listed
        got = must(team("GET", f"/employee-draft-sessions/{did}", me), "读草稿")
        assert got["draft"]["name"] == edited["name"] and len(got["messages"]) == 2

        # 草稿是个人的：同空间的其他成员看不到、读不到、改不了、删不掉
        assert must(team("GET", f"/spaces/{sid}/employees/draft-sessions", other), "他人列草稿") == []
        for method, path, body in [("GET", f"/employee-draft-sessions/{did}", None),
                                   ("PUT", f"/employee-draft-sessions/{did}/draft", {"draft": {"name": "x"}}),
                                   ("DELETE", f"/employee-draft-sessions/{did}", None)]:
            r = team(method, path, other, body)
            assert r.status == 404, f"{method} 他人的草稿应该 404: {r.status} {r.body!r:.200}"
        assert must(team("GET", f"/employee-draft-sessions/{did}", me), "他人删除后我的草稿还在")["draft"]["name"] == edited["name"]

        must(team("DELETE", f"/employee-draft-sessions/{did}", me), "丢弃草稿")
        assert must(team("GET", f"/spaces/{sid}/employees/draft-sessions", me), "丢弃后列") == []
        assert team("GET", f"/employee-draft-sessions/{did}", me).status == 404


@pytest.mark.case("W-710")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_cancelled_draft_turn_is_dropped(cp: Cp, me: Node, tmp_account, engine: str) -> None:
    acct = tmp_account()
    other = acct.login()
    with space_with_employees(cp, me) as (sid, _made):
        # 非空间成员不能替别人标取消
        r = team("POST", f"/spaces/{sid}/employees/draft/cancel", other, {"turn_id": "acc-turn-x"})
        assert r.status == 404, f"非成员标取消应 404: {r.status} {r.body!r:.200}"

        must(team("POST", f"/spaces/{sid}/employees/draft/cancel", me, {"turn_id": "acc-turn-1"}), "标取消")
        catalog = draft_models(me, sid, engine)
        r = team("POST", f"/spaces/{sid}/employees/draft", me, {"message": DRAFT_STANDUP, "engine": engine,
                                                              "model": catalog["models"][0]["id"], "turn_id": "acc-turn-1"})
        assert (r.status, r.code) == (409, "team_employee_draft_cancelled"), f"{r.status} {r.body!r:.300}"
        assert must(team("GET", f"/spaces/{sid}/employees/draft-sessions", me), "被放弃的那一轮不该留下草稿") == []

        # 取消只管那一个 turn_id：换一个照常起草并留下草稿
        ok = draft_turn(me, sid, engine, DRAFT_STANDUP, turn_id="acc-turn-2")
        assert ok["session_id"] and ok["reply"].strip(), ok
        assert [d["id"] for d in must(team("GET", f"/spaces/{sid}/employees/draft-sessions", me), "列草稿")] == [ok["session_id"]]


@pytest.mark.case("W-1009")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_draft_runs_on_the_picked_model_and_sets_model_and_access(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, _made):
        catalog = draft_models(me, sid, engine)
        url = f"/spaces/{sid}/employees/draft"
        r = team("POST", url, me, {"message": "整理每周站会纪要", "engine": engine})
        assert (r.status, r.code) == (400, "team_employee_invalid"), f"没带模型也起草了: {r.status} {r.body!r:.300}"
        r = team("POST", url, me, {"message": "整理每周站会纪要", "engine": engine, "model": "acc-no-such-model"})
        assert (r.status, r.code) == (400, "team_employee_model_invalid"), f"{r.status} {r.body!r:.300}"
        assert must(team("GET", f"/spaces/{sid}/employees/draft-sessions", me), "被拒的起草不该留下草稿") == []

        picked = catalog["models"][0]
        long_instructions = "\n".join(
            f"## {sec}\n" + "\n".join(f"- {sec}第 {i} 条：审查前端合并请求时按团队约定逐项核对，结论写进评论，拿不准的点名找人确认。"
                                         for i in range(1, 6))
            for sec in ("职责", "不负责的事", "收到 MR 先查什么", "审查流程", "评论格式", "什么时候找人确认"))
        first = draft_turn(me, sid, engine, "写一个前端代码审查员，团队空间里所有人都能用，指令不少于 1500 字。" + draft_reply(
            reply="起草好了。", name="acc-fe-reviewer", instructions=long_instructions, access="space"), model=picked["id"])
        patch = first["patch"]
        # 起草的回话整段原样存进指令：节点那一跑不截断、服务端也不给指令设字数上限
        assert len(patch.get("instructions") or "") >= 1200, f"指令只有 {len(patch.get('instructions') or '')} 字: {patch!r:.400}"
        assert patch.get("access") == "space", f"没按要求设成团队空间所有人可用: {patch!r:.400}"

        others = [m for m in catalog["models"] if m["id"] != picked["id"]]
        if others:
            target = others[0]
            second = draft_turn(me, sid, engine, f"模型换成 {target['id']}" + draft_reply(reply="换好了。", model=target["id"]),
                                session_id=first["session_id"], draft={**patch}, model=picked["id"])
            assert (second["patch"].get("model"), second["patch"].get("effort")) == (target["id"], target["default_effort"]), \
                f"没换成指定模型或思考强度没跟着换: {second['patch']!r:.300}"


@pytest.mark.case("W-711")
def test_missing_or_foreign_employee_and_squad_are_404(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        emp = must(team("POST", f"/spaces/{sid}/employees", me, {"name": acc_name("emp"), "engine": "claude", "model": TEAM_MODEL}), "建数字员工")
        made.append(emp)
        squad = must(team("POST", f"/spaces/{sid}/squads", me, {"name": acc_name("squad"), "leader_id": emp["id"]}), "建小队")
        for path in ("/employees/acc-no-such-id", "/squads/acc-no-such-id"):
            r = team("GET", path, me)
            assert r.status == 404, f"不存在的 {path} 应 404: {r.status} {r.body!r:.200}"
        # 不在空间里的人读真实存在的详情也是 404（桌面据此显示「未找到」，不暴露它存在）
        for path in (f"/employees/{emp['id']}", f"/squads/{squad['id']}"):
            r = team("GET", path, other)
            assert r.status == 404, f"非成员读 {path} 应 404: {r.status} {r.body!r:.200}"
            assert team("GET", path, me).ok


@pytest.mark.case("W-957")
def test_model_is_required_when_creating_updating_and_switching_engine(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        for body in ({}, {"model": ""}):
            r = team("POST", f"/spaces/{sid}/employees", me, {"name": acc_name("emp"), "engine": "claude", **body})
            assert (r.status, r.code) == (400, "team_employee_invalid"), f"没带模型也建出来了: {r.status} {r.body!r:.300}"
        emp = new_employee(me, sid, made, effort="")
        url = f"/employees/{emp['id']}"
        assert team("PATCH", url, me, {"model": ""}).status == 400, "模型改成空也收了"
        r = team("PATCH", url, me, {"engine": "codex"})
        assert (r.status, r.code) == (400, "team_employee_invalid"), f"换引擎没带模型也收了: {r.status} {r.body!r:.300}"
        model = lab_model(me, sid, "codex")
        after = must(team("PATCH", url, me, {"engine": "codex", "model": model}), "换引擎并带上模型")
        assert (after["engine"], after["model"], after["effort"]) == ("codex", model, "")


@pytest.mark.case("W-978")
def test_removed_members_employees_are_archived_then_restored_and_transferred(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    bob = acct.login()
    my_id = me.login["user"]["id"]
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(bob, sid, made, access="space")
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {
            "title": acc_name("issue"), "description": "acc：这是验收用例，什么都不用做。",
            "assignee_type": "employee", "assignee_id": emp["id"]}), "派任务给他的员工")
        run_id = must(team("GET", f"/issues/{issue['id']}/runs", me), "列运行")[0]["id"]
        # 照 Multica：移出成员时他名下的员工归档，没结束的运行取消
        must(team("DELETE", f"/spaces/{sid}/members/{acct.user_id}", me), "移出成员")
        assert must(view(me, emp), "读员工")["archived_at"], "被移出成员的员工没归档"
        deadline = time.time() + 30
        while (status := must(team("GET", f"/runs/{run_id}", me), "读运行")["status"]) != "cancelled":
            assert time.time() < deadline, f"运行没被取消: {status}"
            time.sleep(1)
        # 管理员恢复后转交给自己
        must(team("POST", f"/employees/{emp['id']}/restore", me), "恢复")
        moved = must(team("POST", f"/employees/{emp['id']}/transfer", me, {"owner_id": my_id}), "转交")
        assert (moved["owner_id"], moved["archived_at"]) == (my_id, None)


@pytest.mark.case("W-1113")
def test_employee_number_is_sequential_and_survives_rename(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        a, b = new_employee(me, sid, made), new_employee(me, sid, made)
        assert a["number"] >= 1 and b["number"] == a["number"] + 1, (a["number"], b["number"])
        renamed = must(team("PATCH", f"/employees/{a['id']}", me, {"name": acc_name("工号员工")}), "改名")
        assert renamed["number"] == a["number"], "改名后工号变了"
        assert must(view(me, a), "读详情")["number"] == a["number"]
        must(team("DELETE", f"/employees/{b['id']}", me), "删员工")
        c = new_employee(me, sid, made)
        assert c["number"] == b["number"] + 1, f"删掉的工号被回收了: {c['number']}"
