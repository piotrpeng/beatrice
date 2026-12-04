"""Team · 数字员工的工具：W-30 ~ W-33、W-301 ~ W-303（补齐的属性 / 时间线 / 自动化触发器 / Skill 工具）（[双]：Claude、Codex 各跑）。

只经控制面 /team/v1 建团队空间、数字员工、任务、评论，等数字员工在节点上真跑完再读回结果；
W-33 要 docker exec 进节点容器取 MCP 进程的令牌、从节点回环调工具，只在测试机上跑。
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

from lab import ASSIGNED_ISSUE, CP_URL, TEAM_FAKE_PRELUDE, Cp, Node, Resp, acc_name, delete_operator, fake, http
from test_team_employees import lab_model
from test_team_spaces import listen

ENGINES = ["claude", "codex"]
#: 评论里回工具结果里所有任务编号 / 名字（不分来源：工具结果都在请求里）
IDENT_RECALL = '{{recall:"identifier"\\s*:\\s*"([^"]+)"}}'
NAME_RECALL = '{{recall:"name"\\s*:\\s*"([^"]+)"}}'
#: 翻页：取请求里最后一次 next_offset（后面再没有 next_offset 的那个）
NEXT_OFFSET = '{{recall:"next_offset"\\s*:\\s*(\\d+)(?![\\s\\S]*next_offset)}}'
RUN_TIMEOUT = 480
TERMINAL = ("completed", "failed", "cancelled")
NODE_PORT = int(os.environ.get("ACC_NODE_PORT", "8788"))


def team(method: str, path: str, node: Node, body: Any = None) -> Resp:
    return http(method, f"{CP_URL}/team/v1{path}", json_body=body, token=node.token, timeout=120)


def must(r: Resp, what: str) -> Any:
    assert r.ok, f"{what}失败: {r.status} {r.body!r:.400}"
    return r.result


@contextmanager
def team_space(cp: Cp, owner: Node, engine: str, *, fake: bool = False) -> Iterator[tuple[str, dict[str, Any]]]:
    """团队空间 + 一个「整个团队空间」可调用的数字员工；收尾删空间、删它的 AI 账号。

    fake=True：员工指令里放假模型的开场脚本，任务描述里写 fake(...) 就按脚本跑，不用真模型。"""
    slug = acc_name("tools")
    sid = must(team("POST", "/spaces", owner, {"name": slug, "slug": slug}), "建团队空间")["id"]
    emp: dict[str, Any] | None = None
    try:
        emp = must(team("POST", f"/spaces/{sid}/employees", owner,
                        {"name": acc_name("emp"), "engine": engine, "access": "space",
                         "model": lab_model(owner, sid, engine),
                         **({"instructions": TEAM_FAKE_PRELUDE} if fake else {})}), "建数字员工")
        yield sid, emp
    finally:
        must(team("DELETE", f"/spaces/{sid}", owner), "删团队空间")
        if emp is not None:
            delete_operator(cp, emp["username"])


def new_issue(node: Node, sid: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/issues", node, {"title": acc_name("issue"), **body}), "建任务")


def runs(node: Node, issue_id: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/issues/{issue_id}/runs", node), "列运行")


def wait_run(node: Node, issue_id: str, *, after: int = 0, timeout: float = RUN_TIMEOUT) -> dict[str, Any]:
    """等这个任务上第 after+1 次运行结束（runs 按新到旧）。"""
    deadline, seen = time.time() + timeout, []
    while time.time() < deadline:
        seen = runs(node, issue_id)
        if len(seen) > after and seen[0]["status"] in TERMINAL:
            return seen[0]
        time.sleep(3)
    raise AssertionError(f"运行 {timeout:.0f}s 内没结束: {seen[:1]!r:.400}")


def comments(node: Node, issue_id: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/issues/{issue_id}/comments", node), "列评论")


def by_employee(node: Node, issue_id: str, emp: dict[str, Any]) -> list[dict[str, Any]]:
    return [c for c in comments(node, issue_id) if (c["author_type"], c["author_id"]) == ("employee", emp["id"])]


@pytest.mark.case("W-30")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_comments_and_moves_status_with_tools(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w30")
    with team_space(cp, me, engine) as (sid, emp):
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content": secret}},
            {"tool": "issue_status", "input": {"issue_id": ASSIGNED_ISSUE, "status": "in_review"}},
            {"text": "done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        mine = [c for c in by_employee(me, issue["id"], emp) if secret in c["content"]]
        assert mine, f"任务下没有它带暗号的评论: {comments(me, issue['id'])!r:.600}"
        assert mine[0]["source_run_id"] == run["id"]
        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["status"] == "in_review"
        entries = must(team("GET", f"/issues/{issue['id']}/timeline", me), "读时间线")["entries"]
        moved = [e for e in entries if e["type"] == "activity" and e["action"] == "status_changed"
                 and e["details"].get("to") == "in_review"]
        assert moved and (moved[-1]["actor_type"], moved[-1]["actor_id"]) == ("employee", emp["id"])


@pytest.mark.case("W-31")
@pytest.mark.parametrize("engine", ENGINES)
def test_comment_triggered_reply_stays_in_thread(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w31")
    with team_space(cp, me, engine) as (sid, emp):
        issue = new_issue(me, sid)
        mention = f"[@{emp['name']}](mention://employee/{emp['id']})"
        trigger = must(team("POST", f"/issues/{issue['id']}/comments", me,
                            {"content": f"{mention} " + fake({"text": secret})}), "发评论")
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed" and run["trigger_comment_id"] == trigger["id"], f"{run!r:.400}"
        replies = [c for c in by_employee(me, issue["id"], emp) if secret in c["content"]]
        assert replies, f"没有它带暗号的回复: {comments(me, issue['id'])!r:.600}"
        assert all(c["parent_id"] and c["thread_root_id"] == trigger["id"] for c in replies), \
            f"回复没挂在触发评论的线程里: {replies!r:.400}"


@pytest.mark.case("W-32")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_reads_another_issue_and_creates_sub_issue(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w32")
    with team_space(cp, me, engine) as (sid, emp):
        source = new_issue(me, sid, title=acc_name("source"), status="backlog")
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"tool": "issue_get", "input": {"issue_id": source["identifier"]}},
            {"tool": "issue_create", "input": {"title": f"{source['title']} {secret}", "parent": ASSIGNED_ISSUE,
                                               "stage": 1, "no_start": True, "assignee_id": emp["id"]}},
            {"text": "done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        kids = must(team("GET", f"/issues/{issue['id']}/children", me), "列子任务")["issues"]
        made = [k for k in kids if secret in k["title"]]
        assert made, f"没有带暗号的子任务: {kids!r:.600}"
        child = made[0]
        assert source["title"] in child["title"]
        assert (child["creator_type"], child["creator_id"]) == ("employee", emp["id"])
        assert (child["parent_id"], child["stage"]) == (issue["id"], 1)
        time.sleep(5)
        assert runs(me, child["id"]) == [], "暂不开始的子任务起了运行"


def need_docker() -> None:
    if shutil.which("docker") is None:
        pytest.skip("要 docker exec 进节点容器取令牌，只在测试机上跑")


def on_node(node_id: str, script: str) -> str:
    container = f"kwork-{node_id.replace('_', '-')}"
    p = subprocess.run(["docker", "exec", container, "sh", "-c", script], capture_output=True, text=True, timeout=60)
    return (p.stdout + p.stderr).strip()


def run_token(node_id: str, username: str, timeout: float = 240) -> str:
    """数字员工这次运行的 MCP 进程环境里的 KWORK_TEAM_TOKEN。进程属主是它 home 目录的 Linux 用户。"""
    script = (f"u=$(stat -c %U /data/operators/{username}/home) && for p in $(pgrep -u \"$u\" -f awb-team-mcp.py); do "
              "tr '\\0' '\\n' < /proc/$p/environ | sed -n 's/^KWORK_TEAM_TOKEN=//p'; done | head -n1")
    deadline = time.time() + timeout
    while time.time() < deadline:
        token = on_node(node_id, script)
        if token.startswith("trt_"):
            return token
        time.sleep(2)
    raise AssertionError("运行中没在节点上找到它的 MCP 进程")


def tool_via_node(node_id: str, token: str, name: str, args: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    body = json.dumps({"token": token, "name": name, "args": args})
    py = ("import json,sys,urllib.request,urllib.error\n"
          f"req=urllib.request.Request('http://127.0.0.1:{NODE_PORT}/internal/team/tool',"
          "data=sys.stdin.read().encode(),headers={'Content-Type':'application/json'})\n"
          "try:\n r=urllib.request.urlopen(req,timeout=60);print(r.status);print(r.read().decode())\n"
          "except urllib.error.HTTPError as e:\n print(e.code);print(e.read().decode())\n")
    container = f"kwork-{node_id.replace('_', '-')}"
    p = subprocess.run(["docker", "exec", "-i", container, "python3", "-c", py], input=body,
                       capture_output=True, text=True, timeout=90)
    status, _, rest = p.stdout.strip().partition("\n")
    assert status.isdigit(), f"节点回环调用失败: {p.stdout} {p.stderr}"
    return int(status), json.loads(rest or "{}")


@pytest.mark.case("W-33")
@pytest.mark.parametrize("engine", ENGINES)
def test_run_token_is_space_bound_and_dies_with_the_run(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with team_space(cp, me, engine) as (sid, emp), team_space(cp, me, engine) as (other_sid, _):
        foreign = new_issue(me, other_sid)
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake({"bash": "sleep 60"}, {"text": "done"}))
        token = run_token(node_id, emp["username"])
        status, body = tool_via_node(node_id, token, "issue_get", {"issue_id": foreign["id"]})
        assert status == 404, f"跨团队空间读到了任务: {status} {body!r:.300}"
        status, body = tool_via_node(node_id, token, "issue_get", {"issue_id": issue["identifier"]})
        assert status == 200 and body["result"]["id"] == issue["id"], f"{status} {body!r:.300}"
        wait_run(me, issue["id"])
        status, body = tool_via_node(node_id, token, "space_get", {})
        assert status == 403, f"运行结束后令牌还能用: {status} {body!r:.300}"


@pytest.mark.case("W-84")
@pytest.mark.parametrize("engine", ENGINES)
def test_deleting_employee_mid_run_leaves_no_home_behind(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    slug = acc_name("tools")
    sid = must(team("POST", "/spaces", me, {"name": slug, "slug": slug}), "建团队空间")["id"]
    try:
        emp = must(team("POST", f"/spaces/{sid}/employees", me,
                        {"name": acc_name("emp"), "engine": engine, "access": "space",
                         "model": lab_model(me, sid, engine)}), "建数字员工")
        root = f"/data/operators/{emp['username']}"
        new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake({"bash": "sleep 60"}, {"text": "done"}))
        run_token(node_id, emp["username"])  # 运行已在节点上跑起来
        unix_user = on_node(node_id, f"stat -c %U {root}/home")
        delete_operator(cp, emp["username"])
        time.sleep(10)
        assert on_node(node_id, f"test -e {root} && echo left || echo gone") == "gone", \
            f"删号后个人目录还在: {on_node(node_id, f'ls -la {root}')}"
        assert on_node(node_id, f"id -u {unix_user} >/dev/null 2>&1 && echo left || echo gone") == "gone"
    finally:
        must(team("DELETE", f"/spaces/{sid}", me), "删团队空间")


def quick_create_outcome(tap: Any, emp: dict[str, Any], timeout: float = RUN_TIMEOUT) -> dict[str, Any]:
    """等「用数字员工创建」的结局通知（中途自动重试的也算，等最终那条）。

    看推来的 ``inbox:new`` 而不是列收件箱：收件箱列表一个任务只给最新一条，结局通知之后员工接着干活的通知会盖住它。
    ``tap`` 要在发起快速创建之前连上（``with listen(me) as tap``）。"""
    def outcome(e: dict[str, Any]) -> bool:
        item = (e.get("payload") or {}).get("item") or {}
        return (e["type"] == "inbox:new" and str(item.get("type", "")).startswith("quick_create_")
                and (item.get("details") or {}).get("employee_id") == emp["id"])

    return tap.wait(outcome, "快速创建的结果通知", timeout=timeout)[0]["payload"]["item"]


@pytest.mark.case("W-99")
@pytest.mark.parametrize("engine", ENGINES)
def test_quick_create_employee_files_the_issue(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w99")
    with team_space(cp, me, engine) as (sid, emp):
        prompt = fake({"tool": "issue_create", "input": {"title": f"checklist {secret}",
                                                         "description": f"write a short checklist for {secret}", "assignee_id": emp["id"],
                                                         "priority": "high"}}, {"text": "done"})
        with listen(me) as tap:
            r = team("POST", f"/spaces/{sid}/issues/quick-create", me, {"employee_id": emp["id"], "prompt": prompt})
            assert r.status == 202, f"{r.status} {r.body!r:.400}"
            run_id = r.result["run_id"]
            item = quick_create_outcome(tap, emp)
        assert item["type"] == "quick_create_done", f"没建出任务: {item!r:.600}"
        issue = must(team("GET", f"/issues/{item['issue_id']}", me), "读任务")
        assert (issue["creator_type"], issue["creator_id"]) == ("employee", emp["id"])
        assert (issue["assignee_type"], issue["assignee_id"]) == ("employee", emp["id"])
        assert issue["origin_type"] == "quick_create" and secret in (issue["title"] + issue["description"])
        assert item["details"]["original_prompt"] == prompt and item["details"]["identifier"] == issue["identifier"]
        assert must(team("GET", f"/runs/{run_id}", me), "读运行")["kind"] == "quick_create"
        subs = must(team("GET", f"/issues/{issue['id']}/subscribers", me), "列订阅者")
        assert any(s["user_id"] == item["recipient_id"] and s["reason"] == "creator" for s in subs), subs


@pytest.mark.case("W-100")
@pytest.mark.parametrize("engine", ENGINES)
def test_quick_create_tool_error_lands_as_failed(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        prompt = fake({"tool": "issue_create", "input": {"title": acc_name("w100"), "due_date": "not-a-date"}},
                      {"text": "done"})
        with listen(me) as tap:
            r = team("POST", f"/spaces/{sid}/issues/quick-create", me, {"employee_id": emp["id"], "prompt": prompt})
            assert r.status == 202, f"{r.status} {r.body!r:.400}"
            item = quick_create_outcome(tap, emp)
        assert item["type"] == "quick_create_failed", f"不该建出任务: {item!r:.600}"
        assert item["issue_id"] is None and item["severity"] == "action_required" and item["body"]
        assert item["details"]["original_prompt"] == prompt
        assert not must(team("GET", f"/spaces/{sid}/issues", me), "列任务")["issues"]
        # 不选员工、员工和小队都给 → 400，接口当场拒
        assert team("POST", f"/spaces/{sid}/issues/quick-create", me, {"prompt": "x"}).status == 400
        assert team("POST", f"/spaces/{sid}/issues/quick-create", me,
                    {"prompt": "x", "employee_id": emp["id"], "squad_id": "x"}).status == 400


@pytest.mark.case("W-301")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_manages_properties_and_reads_timeline(cp: Cp, me: Node, engine: str) -> None:
    secret, prop = acc_name("w301"), acc_name("p")
    with team_space(cp, me, engine) as (sid, emp):
        issue = new_issue(me, sid)
        must(team("PATCH", f"/issues/{issue['id']}", me, {"priority": "high"}), "改优先级")
        must(team("PATCH", f"/issues/{issue['id']}", me, {"assignee_type": "employee", "assignee_id": emp["id"],
                                                          "description": fake(
            {"tool": "property_create", "input": {"name": prop, "type": "select", "options": ["A", "B"]}},
            {"tool": "property_update", "input": {"property_id": prop, "options": ["A", "B", "C"]}},
            {"tool": "property_archive", "input": {"property_id": prop}},
            {"tool": "issue_timeline", "input": {"issue_id": ASSIGNED_ISSUE}},
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content": f"{secret} 1"}},
            {"text": "done"})}),
             "派给它")
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        props = [p for p in must(team("GET", f"/spaces/{sid}/properties?include_archived=true", me), "列属性")
                 if p["name"] == prop]
        assert props, "没建出这个属性"
        assert [o["name"] for o in props[0]["config"]["options"]] == ["A", "B", "C"], props[0]
        assert props[0]["archived_at"], "属性没归档"
        mine = [c["content"] for c in by_employee(me, issue["id"], emp) if secret in c["content"]]
        assert mine and f"{secret} 1" in mine[0], f"评论里的条数不对: {mine!r:.300}"


@pytest.mark.case("W-302")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_manages_autopilot_triggers(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w302")
    with team_space(cp, me, engine) as (sid, emp):
        ap = must(team("POST", f"/spaces/{sid}/autopilots", me, {
            "title": acc_name("ap"), "assignee_type": "employee", "assignee_id": emp["id"],
            "execution_mode": "run_only", "description": "acceptance case, do nothing"}), "建自动化")
        sched = must(team("POST", f"/autopilots/{ap['id']}/triggers", me, {
            "kind": "schedule", "cron_expression": "0 9 1 1 *", "timezone": "Asia/Shanghai"}), "加时间表")
        hook = must(team("POST", f"/autopilots/{ap['id']}/triggers", me, {"kind": "webhook"}), "加 Webhook")
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"tool": "autopilot_trigger_update", "input": {"autopilot_id": ap["id"], "trigger_id": sched["id"],
                                                           "cron": "0 10 1 1 *"}},
            {"tool": "autopilot_trigger_rotate_url", "input": {"autopilot_id": ap["id"], "trigger_id": hook["id"]}},
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE,
                                                    "content": secret + " {{recall:(/team/hooks/autopilots/awt_[\\w-]+)}}"}},
            {"tool": "autopilot_delete", "input": {"autopilot_id": ap["id"]}},
            {"text": "done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        got = must(team("GET", f"/autopilots/{ap['id']}", me), "读自动化")
        assert got["status"] == "archived", got["status"]
        cron = {t["id"]: t["cron_expression"] for t in got["triggers"]}
        assert cron.get(sched["id"]) == "0 10 1 1 *", got["triggers"]
        mine = [c["content"] for c in by_employee(me, issue["id"], emp) if secret in c["content"]]
        assert mine and "/team/hooks/autopilots/awt_" in mine[0], f"评论里没有新地址: {mine!r:.300}"
        assert hook["webhook_path"] not in mine[0], "评论里贴的还是旧地址"
        old = http("POST", f"{CP_URL}{hook['webhook_path']}", json_body={}, timeout=30)
        assert old.status == 404, f"旧地址还能用: {old.status}"


@pytest.mark.case("W-303")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_labels_skills_and_deletes_files_and_skills(cp: Cp, me: Node, engine: str) -> None:
    keep, drop, label = acc_name("sk"), acc_name("sk"), acc_name("lb")
    with team_space(cp, me, engine) as (sid, emp):
        kept = must(team("POST", f"/spaces/{sid}/skills", me, {
            "name": keep, "content": "acceptance", "files": [{"path": "notes.md", "content": "x"}]}), "建 skill")
        dropped = must(team("POST", f"/spaces/{sid}/skills", me, {"name": drop, "content": "acceptance"}), "建 skill")
        must(team("POST", f"/spaces/{sid}/labels", me, {"name": label, "color": "#112233", "resource_type": "skill"}),
             "建 skill 标签")
        try:
            issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
                {"tool": "skill_label_add", "input": {"skill_id": kept["id"], "label_id": label}},
                {"tool": "skill_files_delete", "input": {"skill_id": kept["id"], "expected_version": kept["version"],
                                                         "file_id": kept["files"][0]["id"]}},
                {"tool": "skill_delete", "input": {"skill_id": dropped["id"]}},
                {"text": "done"}))
            run = wait_run(me, issue["id"])
            assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
            got = must(team("GET", f"/skills/{kept['id']}", me), "读 skill")
            assert [x["name"] for x in got["labels"]] == [label], got["labels"]
            assert got["files"] == [], got["files"]
            assert team("GET", f"/skills/{dropped['id']}", me).status == 404, "该删的 skill 还在"
        finally:
            for s in (kept, dropped):
                r = team("DELETE", f"/skills/{s['id']}", me)
                assert r.ok or r.status == 404, f"删 skill 失败: {r.status} {r.body!r:.300}"

@pytest.mark.case("W-1044")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_reads_saved_views_and_subscribed_filter(cp: Cp, me: Node, engine: str, tmp_account) -> None:
    """数字员工用团队工具读保存的视图（照 Multica #9855）：view_list 只见我自己的视图，view_issues 按视图列任务，
    隐藏的状态列不出现；issue_list 的 subscribed 按所有者（我）的订阅算。"""
    with team_space(cp, me, engine) as (sid, emp):
        open_name = acc_name("open-view")
        must(team("POST", f"/spaces/{sid}/issue-views", me, {"name": open_name, "config": {
            "scope": "issues", "tab": "all", "mode": "list", "sort": "created_at", "direction": "asc",
            "show_sub_issues": False, "hidden_statuses": ["cancelled"],
            "filters": {"status": ["todo", "in_progress", "cancelled"]}}}), "建视图")
        visible = new_issue(me, sid, title=acc_name("visible"), status="todo")
        hidden = new_issue(me, sid, title=acc_name("hidden"), status="cancelled")
        # 另一位成员的个人视图：数字员工（所有者是我）看不见
        acct = tmp_account()
        must(team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id, "role": "member"}), "加成员")
        theirs = must(team("POST", f"/spaces/{sid}/issue-views", acct.login(), {"name": acc_name("their-view"), "config": {
            "scope": "issues", "filters": {}}}), "别人建个人视图")
        must(team("POST", f"/issues/{visible['id']}/subscribe", me, {}), "订阅可见的那条")
        must(team("POST", f"/issues/{hidden['id']}/unsubscribe", me, {}), "退订隐藏的那条")
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"tool": "view_list", "input": {}},
            {"tool": "view_issues", "input": {"view": open_name}},
            {"tool": "issue_list", "input": {"subscribed": True}},
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content": "\n".join(
                [IDENT_RECALL, IDENT_RECALL, NAME_RECALL])}},
            {"text": "done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        body = "\n".join(c["content"] for c in must(team("GET", f"/issues/{issue['id']}/comments", me), "读评论")
                          if c["author_type"] == "employee")
        assert visible["identifier"] in body and hidden["identifier"] not in body.split("\n")[0]
        assert theirs["name"] not in body, "别人的个人视图列出来了：" + body
        assert open_name in body


@pytest.mark.case("W-1079")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_pages_through_a_saved_view(cp: Cp, me: Node, engine: str) -> None:
    """视图里的任务一页拿不完时，view_issues 给 next_offset，员工照着翻页能拿到全部（参考 Multica #9855 的分页）。"""
    with team_space(cp, me, engine) as (sid, emp):
        view_name = acc_name("paged-view")
        must(team("POST", f"/spaces/{sid}/issue-views", me, {"name": view_name, "config": {
            "scope": "issues", "tab": "all", "mode": "list", "sort": "created_at", "direction": "asc",
            "filters": {"status": ["todo"]}}}), "建视图")
        listed = [new_issue(me, sid, title=acc_name(f"paged-{n}"), status="todo") for n in range(3)]
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], status="in_progress", description=fake(
            {"tool": "view_issues", "input": {"view": view_name, "limit": 1, "offset": 0}},
            {"tool": "view_issues", "input": {"view": view_name, "limit": 1, "offset": NEXT_OFFSET}},
            {"tool": "view_issues", "input": {"view": view_name, "limit": 1, "offset": NEXT_OFFSET}},
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content": IDENT_RECALL}},
            {"text": "done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        body = "\n".join(c["content"] for c in must(team("GET", f"/issues/{issue['id']}/comments", me), "读评论")
                          if c["author_type"] == "employee")
        missing = [i["identifier"] for i in listed if i["identifier"] not in body]
        assert not missing, f"翻页没拿全，缺 {missing}：{body!r:.400}"

