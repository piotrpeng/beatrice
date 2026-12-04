"""Team 原生聊天验收。仅公共 HTTP/SSE；不导入产品模块，不伪造节点上报。

模型驱动的用例：能由假模型脚本驱动的走快档；W-1002、W-1080 仍要真模型，走每周档。分页冷读是关闭 SSE 后重新 HTTP 读取；不冒充 CP 重启。
任务执行记录保持 run_messages，不能用它作为聊天正文的验证来源。
"""
from __future__ import annotations

import base64
import json
import threading
import time
from datetime import datetime
from typing import Any, Callable
from urllib.parse import urlencode

import pytest

from lab import ASSIGNED_ISSUE, CP_URL, HAND_IN, Cp, Node, acc_name, fake, http
from test_team_chat import new_chat, send
from test_team_employees import TARGET_HOST, TARGET_PASSWORD, TARGET_USER, add_member
from test_team_spaces import listen
from test_team_project_runs import git_daemon
from test_team_tools import ENGINES, RUN_TIMEOUT, TERMINAL, must, new_issue, team, team_space, wait_run


def eventually(read: Callable[[], Any], match: Callable[[Any], bool], label: str,
               timeout: float = RUN_TIMEOUT) -> Any:
    deadline, last = time.monotonic() + timeout, None
    while time.monotonic() < deadline:
        last = read()
        if match(last):
            return last
        time.sleep(1)
    raise AssertionError(f"{label}: {last!r:.1000}")


def page(node: Node, cid: str, after: int = 0, limit: int = 200) -> dict[str, Any]:
    return must(team("GET", f"/chats/{cid}/events?after_seq={after}&limit={limit}", node), "读原始事件")


def replay(node: Node, cid: str, limit: int = 3) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """小页真实翻到 high_watermark，检查 next_cursor 是 seq 而不是数组偏移。"""
    out: list[dict[str, Any]] = []
    cursor = 0
    for _ in range(2000):
        got = page(node, cid, cursor, limit)
        assert isinstance(got["generation"], str) and got["generation"]
        assert type(got["revision"]) is int
        rows = got["events"]
        assert len(rows) <= limit
        assert [r["seq"] for r in rows] == list(range(cursor + 1, cursor + 1 + len(rows)))
        assert got["next_cursor"] == (rows[-1]["seq"] if rows else cursor)
        assert got["high_watermark"] >= got["next_cursor"]
        out.extend(rows)
        if got["next_cursor"] == got["high_watermark"]:
            return out, got
        assert rows, "high_watermark 之后还有事件却返回空页"
        cursor = got["next_cursor"]
    raise AssertionError("分页超过 2000 页仍没到 high_watermark")


def wait_finished(node: Node, cid: str, rid: str) -> dict[str, Any]:
    # 轮询尾端只作等待；完整内容最终统一走 replay，不依赖 /runs/{id}/messages。
    cursor = 0
    deadline = time.monotonic() + RUN_TIMEOUT
    while time.monotonic() < deadline:
        got = page(node, cid, cursor)
        for row in got["events"]:
            if row["run_id"] == rid and row["event"].get("type") == "team_run_finished":
                assert row["event"]["status"] == "completed", row
                return row
        cursor = got["next_cursor"]
        time.sleep(1)
    raise AssertionError(f"没收到 {rid} 的 team_run_finished")


def ssh_exec_output(result: dict[str, Any]) -> str | None:
    """kwork_ssh.ssh_exec 的成功载荷；命令参数、报错、截断输出均不能作证。"""
    if result.get("isError"):
        return None
    content = result.get("content")
    if not isinstance(content, list) or len(content) != 1:
        return None
    block = content[0]
    if not isinstance(block, dict) or block.get("type") != "text" or not isinstance(block.get("text"), str):
        return None
    try:
        payload = json.loads(block["text"])
    except ValueError:
        return None
    if (not isinstance(payload, dict) or payload.get("ok") is not True
            or type(payload.get("exitCode")) is not int or payload["exitCode"] != 0
            or payload.get("truncated") or not isinstance(payload.get("stdout"), str)
            or not isinstance(payload.get("stderr"), str)):
        return None
    return payload["stdout"] + payload["stderr"]


def tool_outputs(rows: list[dict[str, Any]], engine: str) -> list[str]:
    """只取成功的原生命令输出，不能把提示词 / 命令中的标记当成结果。"""
    out = []
    calls = {block["id"]: block.get("name") for row in rows if row["direction"] == "inbound"
             and row["event"].get("type") == "assistant"
             for block in (row["event"].get("message") or {}).get("content", [])
             if block.get("type") == "tool_use" and block.get("id")}
    for row in rows:
        if row["direction"] != "inbound":
            continue
        event = row["event"]
        if engine == "claude" and event.get("type") == "user":
            content = (event.get("message") or {}).get("content")
            if isinstance(content, list):
                for block in content:
                    if block.get("type") != "tool_result" or block.get("is_error"):
                        continue
                    tool = calls.get(block.get("tool_use_id"))
                    value = block.get("content")
                    if tool == "mcp__kwork_ssh__ssh_exec":
                        output = ssh_exec_output({"content": value} if isinstance(value, list)
                                                 else {"content": [{"type": "text", "text": value}]})
                        if output is not None:
                            out.append(output)
                    elif tool == "Bash":
                        if isinstance(value, str):
                            out.append(value)
                        elif isinstance(value, list):
                            out.append("".join(b.get("text", "") for b in value if isinstance(b, dict)))
        if engine == "codex" and event.get("method") == "item/completed":
            item = (event.get("params") or {}).get("item") or {}
            if item.get("status") != "completed":
                continue
            if item.get("type") == "commandExecution" and type(item.get("exitCode")) is int and item["exitCode"] == 0:
                out.append(item.get("aggregatedOutput") or "")
            elif (item.get("type") == "mcpToolCall" and item.get("server") == "kwork_ssh"
                  and item.get("tool") == "ssh_exec" and not item.get("error")
                  and isinstance(item.get("result"), dict)):
                output = ssh_exec_output(item["result"])
                if output is not None:
                    out.append(output)
    return out


def chat_project(node: Node, sid: str, emp: dict[str, Any], kind: str, git_url: str) -> str:
    project = must(team("POST", f"/spaces/{sid}/projects", node, {"title": acc_name("native-project")}), "建项目")
    if kind == "awb":
        resource = {"kind": "awb", "ref": {"source": "git", "git_url": git_url, "ref": "main"}}
    else:
        host_id = acc_name("sshhost")
        must(team("POST", f"/employees/{emp['id']}/ssh-hosts", node,
                  {"id": host_id, "host": TARGET_HOST, "port": 22, "user": TARGET_USER,
                   "auth": "password", "secret": TARGET_PASSWORD}), "登记 SSH 主机")
        # 复用测试靶机现存家目录；此项只读执行，不向靶机写文件或遗留目录。
        resource = {"kind": "ssh", "ref": {"host_id": host_id, "dir": f"/home/{TARGET_USER}"}}
    must(team("POST", f"/projects/{project['id']}/resources", node, resource), "挂项目资源")
    return project["id"]


@pytest.mark.case("W-1000")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
@pytest.mark.parametrize("project_kind", ["awb", "ssh"])
def test_raw_incremental_sse_full_tool_output_and_cold_seq_replay(cp: Cp, me: Node, engine: str, project_kind: str) -> None:
    start, end = acc_name("raw-start"), acc_name("raw-end")
    expected = start + "X" * 12000 + end
    with git_daemon() as (git_url, _bare), team_space(cp, me, engine) as (sid, emp):
        project_id = chat_project(me, sid, emp, project_kind, git_url)
        cid = new_chat(me, sid, emp, project_id=project_id)["id"]
        assert page(me, cid)["events"] == []
        with listen(me) as tap:
            rid = send(me, cid, (
                f"先用命令行原样执行 python3 -c \"print('{start}' + 'X' * 12000 + '{end}')\"。"
                "不要重定向、截断或概括工具输出。执行后运行 sleep 4，然后只回复 acc-raw-done。"))["run_id"]
            tap.wait(lambda e: e["type"] == "chat:engine_event" and e["payload"]["chat_id"] == cid,
                     "第一条聊天原始事件", timeout=RUN_TIMEOUT)
            # sleep 为观察增量留窗口；只要求完成之前至少收到一条原生输出。
            eventually(lambda: tap.events(), lambda events: any(
                e["type"] == "chat:engine_event" and e["payload"].get("run_id") == rid
                and (e["payload"]["event"].get("type") in {"assistant", "stream_event"}
                     or e["payload"]["event"].get("method") in {"item/started", "item/agentMessage/delta"})
                for e in events), "运行中没有增量原生输出")
            run = must(team("GET", f"/runs/{rid}", me), "读正在运行的任务")
            assert run["status"] not in TERMINAL, "第一段原生输出直到结束才发到 SSE"
            wait_finished(me, cid, rid)
            rows, snapshot = replay(me, cid)
            live = eventually(lambda: [e["payload"] for e in tap.events()
                                      if e["type"] == "chat:engine_event" and e["payload"].get("chat_id") == cid],
                              lambda got: len(got) >= len(rows), "SSE 没收到全部持久化原始事件")
            assert live == rows, "SSE 原始信封与历史不一致（含重复、截断或顺序变化）"
        # 关闭 SSE；另一次纯 HTTP 小页读取，不能靠刚才连接的内存拼历史。
        cold, cold_snapshot = replay(me, cid, limit=2)
        assert cold == rows
        assert cold_snapshot["high_watermark"] == snapshot["high_watermark"]
        assert cold_snapshot["generation"] == snapshot["generation"]
        assert cold_snapshot["revision"] == snapshot["revision"]
        # 独立客户端沿公共 HTTP 冷开；它没有刚才 SSE / 分页的任何本地状态。
        second_client = Node(me.url, me.token)
        other_rows, other_snapshot = replay(second_client, cid, limit=7)
        assert other_rows == rows and other_snapshot["high_watermark"] == snapshot["high_watermark"]
        assert page(me, cid, snapshot["high_watermark"])["events"] == []
        assert any(expected in output for output in tool_outputs(cold, engine)), "原生工具结果缺少完整 >8KB 正文或尾标记"
        assert any(r["event"].get("type") == "team_run_started" for r in rows)
        assert rows[-1]["event"].get("type") == "team_run_finished"
        assert any(r["event"].get("type") == "stream_event" if engine == "claude"
                   else r["event"].get("method", "").endswith("/delta") for r in rows), "只有完整快照，没有原生增量"
        for row in rows:
            assert row["chat_id"] == cid and row["run_id"] == rid and row["engine"] == engine
            assert row["generation"] == snapshot["generation"]
            assert row["direction"] in {"inbound", "outbound"}
            assert type(row["run_seq"]) is int and isinstance(row["event"], dict)
            assert datetime.fromisoformat(row["created_at"].replace("Z", "+00:00")).tzinfo is not None
        assert [r["run_seq"] for r in rows] == list(range(1, len(rows) + 1))
        # 第二轮全局 seq 递增、run_seq 从 1 开始；同一 session 的历史可续接。
        next_rid = send(me, cid, "只回复 acc-raw-second，不调用工具。")["run_id"]
        wait_finished(me, cid, next_rid)
        later, _ = replay(me, cid)
        assert later[:len(rows)] == rows
        fresh = [r for r in later if r["run_id"] == next_rid]
        assert fresh and fresh[0]["seq"] > rows[-1]["seq"] and fresh[0]["run_seq"] == 1


@pytest.mark.case("W-1080")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
def test_reading_history_does_not_stall_live_stream(cp: Cp, me: Node, engine: str) -> None:
    """有人反复读历史时，流式事件仍按产生时间及时推到 SSE。

    测试进程和执行节点在同一台 lab 宿主上，事件里节点写的 created_at 与本机收到时间可直接比。
    旧实现读一页会锁住对话行并全量读历史，节点上报排队，事件最长晚到十秒。
    """
    prompt = "不要调用工具。写一篇约 3000 字的中文短文，主题随意，直接输出正文。"
    with team_space(cp, me, engine) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        wait_finished(me, cid, send(me, cid, prompt)["run_id"])  # 先攒一段长历史
        stop, errors = threading.Event(), []

        def reader() -> None:
            # 模拟多个窗口进页面、对账：反复从头读历史
            while not stop.is_set():
                try:
                    page(me, cid, 0, 200)
                except Exception as error:  # noqa: BLE001 — 线程里的失败带回主线程判红
                    errors.append(error)
                    return
                time.sleep(0.2)

        arrived: dict[int, float] = {}
        with listen(me) as tap:
            thread = threading.Thread(target=reader, daemon=True)
            thread.start()
            try:
                rid = send(me, cid, prompt)["run_id"]
                deadline, finished = time.monotonic() + RUN_TIMEOUT, False
                while not finished:
                    assert time.monotonic() < deadline, "第二轮长回复没有完成"
                    now = time.time()
                    for frame in tap.events():
                        body = frame["payload"]
                        if frame["type"] != "chat:engine_event" or body.get("run_id") != rid:
                            continue
                        arrived.setdefault(body["seq"], now)
                        finished = finished or body["event"].get("type") == "team_run_finished"
                    time.sleep(0.05)
            finally:
                stop.set()
                thread.join(10)
        assert not errors, errors
        rows = [r for r in replay(me, cid, limit=2000)[0] if r["run_id"] == rid]
        lags = sorted(arrived[r["seq"]] - datetime.fromisoformat(r["created_at"].replace("Z", "+00:00")).timestamp()
                      for r in rows if r["seq"] in arrived)
        assert len(lags) >= 200, f"第二轮只收到 {len(lags)} 条原始事件，不够看节奏"
        p99 = lags[int(len(lags) * 0.99)]
        assert p99 < 2.0, f"有人读历史时流式事件晚到：p50 {lags[len(lags) // 2]:.2f}s，p99 {p99:.2f}s，最大 {lags[-1]:.2f}s"


@pytest.mark.case("W-1001")
@pytest.mark.parametrize("engine", ENGINES)
def test_private_raw_interactions_commands_and_files_deny_space_admin(cp: Cp, me: Node, tmp_account, engine: str) -> None:
    account = tmp_account()
    other = account.login()
    with team_space(cp, me, engine) as (sid, emp):
        add_member(me, sid, account.user_id, role="admin")
        cid = new_chat(me, sid, emp)["id"]
        with listen(other) as outsider:
            rid = send(me, cid, fake({"text": "acc-private-native"}))["run_id"]
            wait_finished(me, cid, rid)
            before = page(me, cid)
            for method, path, body in (
                ("GET", f"/chats/{cid}/events?after_seq=0&limit=200", None),
                ("GET", f"/chats/{cid}/interactions", None),
                ("POST", f"/chats/{cid}/commands", {"request_id": acc_name("deny"),
                    "expected_revision": before["revision"], "type": "rollback", "anchor": {"session_id": "acc-other"}}),
                ("POST", f"/chats/{cid}/file-access", {"path": "."}),
            ):
                denied = team(method, path, other, body)
                assert (denied.status, denied.code) == (403, "team_chat_forbidden"), (path, denied.body)
            assert not [e for e in outsider.settle() if e["type"].startswith("chat:")
                        and e["payload"].get("chat_id") == cid], "空间管理员收到了私人原生事件"
            assert page(me, cid) == before, "越权命令改变了私人对话"


def native_answer(engine: str, interaction: dict[str, Any], answer: str) -> dict[str, Any]:
    request = interaction["request"]
    params = request["params"]
    if engine == "claude":
        questions = params["input"]["questions"]
        return {"kind": "ask_user_question", "answers": {q["question"]: answer for q in questions}}
    questions = params["arguments"]["questions"] if request.get("method") == "item/tool/call" else params["questions"]
    return {"answers": {q.get("id") or q["question"]: {"answers": [answer]} for q in questions}}


@pytest.mark.case("W-1002")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
def test_question_survives_reopen_native_reply_is_idempotent_and_reanswer_conflicts(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        tool = "AskUserQuestion" if engine == "claude" else "cindy__ask_user_question"
        rid = send(me, cid, f"必须调用原生 {tool} 向用户提问：选择颜色，选项 Red 和 Blue。"
                   "必须等待用户回答；不要代用户选择，不要改用文本问题。收到回答后只回复所选颜色。")["run_id"]
        read = lambda: must(team("GET", f"/chats/{cid}/interactions", me), "读交互")
        state = eventually(read, lambda s: any(i["status"] == "pending" for i in s["interactions"]), "没出现挂起问答")
        interaction = next(i for i in state["interactions"] if i["status"] == "pending")
        assert interaction["run_id"] == rid and interaction["generation"] == state["generation"]
        assert type(interaction["request_id"]) in (str, int)
        assert read() == state, "冷读交互丢失或自动回答"
        assert must(team("GET", f"/runs/{rid}", me), "读挂起运行")["status"] not in TERMINAL
        body = {"request_id": acc_name("reply"), "expected_revision": state["revision"], "type": "reply",
                "interaction_id": interaction["id"], "response": native_answer(engine, interaction, "Blue")}
        accepted = must(team("POST", f"/chats/{cid}/commands", me, body), "回答")
        assert must(team("POST", f"/chats/{cid}/commands", me, body), "幂等重送")["command_id"] == accepted["command_id"]
        ack = eventually(lambda: must(team("GET", f"/chats/{cid}/commands/{accepted['command_id']}", me), "读命令结果"),
                         lambda c: c["status"] in {"completed", "failed"}, "回答命令没被节点 ACK")
        assert ack["status"] == "completed", ack
        eventually(read, lambda s: next(i for i in s["interactions"] if i["id"] == interaction["id"])["status"] == "replied",
                   "原生回答后交互仍挂起")
        again = team("POST", f"/chats/{cid}/commands", me, {**body, "request_id": acc_name("reanswer")})
        assert again.status == 409, again.body
        wait_finished(me, cid, rid)
        rows, _ = replay(me, cid)
        assert any(r["direction"] == "outbound" and "Blue" in json.dumps(r["event"]) for r in rows), "回答未进入原生流"
        assert "Blue" in assistant_text(rows, rid, engine), "引擎没有根据原生回答继续回复"


def assistant_text(rows: list[dict[str, Any]], rid: str, engine: str) -> str:
    texts = []
    for row in rows:
        if row["run_id"] != rid:
            continue
        event = row["event"]
        if engine == "claude" and event.get("type") == "assistant":
            texts.extend(block["text"] for block in (event.get("message") or {}).get("content", [])
                         if block.get("type") == "text")
        if engine == "codex" and event.get("method") == "item/completed":
            item = (event.get("params") or {}).get("item") or {}
            if item.get("type") == "agentMessage":
                texts.append(item["text"])
    return "\n".join(texts)


def anchor_from(rows: list[dict[str, Any]], engine: str, kind: str = "user") -> dict[str, Any]:
    """从公共原始根事件选 session 和消息；用户保留前一轮，助手保留自身轮。"""
    assert kind in {"user", "assistant"}
    root_users = [r for r in rows if r["direction"] == "outbound" and r["engine"] == engine
                  and ((engine == "claude" and r["event"].get("type") == "user"
                        and not r["event"].get("parent_tool_use_id"))
                       or (engine == "codex" and r["event"].get("method") == "turn/start"))]
    assert root_users, "原始事件缺少根用户消息"
    run_id = root_users[-1]["run_id"]
    if engine == "claude":
        sessions = {r["event"]["session_id"] for r in rows if r["run_id"] == run_id
                    and r["direction"] == "inbound" and not r["event"].get("parent_tool_use_id")
                    and (r["event"].get("type") in {"assistant", "result"}
                         or (r["event"].get("type") == "system" and r["event"].get("subtype") == "init"))
                    and isinstance(r["event"].get("session_id"), str) and r["event"]["session_id"]}
    else:
        sessions = {r["event"]["params"]["threadId"] for r in root_users if r["run_id"] == run_id
                    and isinstance(r["event"].get("params", {}).get("threadId"), str)
                    and r["event"]["params"]["threadId"]}
    assert len(sessions) == 1, f"原始事件必须提供唯一根 session: {sessions!r}"
    session_id = sessions.pop()
    if engine == "claude":
        users = [r for r in rows if r["direction"] == "outbound"
                 and r["event"].get("type") == "user" and not r["event"].get("parent_tool_use_id")
                 and r["event"].get("uuid")]
        assert users, "原生事件缺少可操作的用户 UUID"
        user = users[-1]
        assistants = [r for r in rows if r["direction"] == "inbound"
                      and r["event"].get("type") == "assistant" and r["event"].get("uuid")
                      and not r["event"].get("parent_tool_use_id")
                      and (r["event"].get("session_id") in (None, session_id))]
        eligible = [r for r in assistants if r["seq"] < user["seq"]] if kind == "user" else [
            r for r in assistants if r["run_id"] == user["run_id"] and r["seq"] > user["seq"]]
        assert eligible, "缺少选定消息对应的原生助手恢复锚点"
        selected = user if kind == "user" else eligible[-1]
        return {"kind": kind, "session_id": session_id, "user_uuid": user["event"]["uuid"],
                "assistant_uuid": eligible[-1]["event"]["uuid"], "seq": selected["seq"],
                "run_id": selected["run_id"]}
    users = [r for r in rows if r["direction"] == "outbound" and r["event"].get("method") == "turn/start"
             and r["event"].get("params", {}).get("threadId") == session_id]
    assert users, "原生事件缺少根 thread 的 turn/start 用户边界"
    user = users[-1]
    completed = [r for r in rows if r["direction"] == "inbound" and r["event"].get("method") == "turn/completed"
                 and r["event"].get("params", {}).get("threadId") == session_id]
    if kind == "user":
        prior = [r for r in completed if r["seq"] < user["seq"]]
        turn_id = prior[-1]["event"]["params"]["turn"]["id"] if prior else None
        selected = user
    else:
        ends = [r for r in completed if r["run_id"] == user["run_id"] and r["seq"] > user["seq"]]
        assert ends, "根 thread 的助手轮尚未完成"
        end = ends[-1]
        turn_id = end["event"]["params"]["turn"]["id"]
        assistants = [r for r in rows if r["run_id"] == user["run_id"] and user["seq"] < r["seq"] < end["seq"]
                      and r["direction"] == "inbound" and r["event"].get("method") == "item/completed"
                      and r["event"].get("params", {}).get("threadId") == session_id
                      and r["event"].get("params", {}).get("turnId") == turn_id
                      and r["event"].get("params", {}).get("item", {}).get("type") == "agentMessage"]
        assert assistants, "完成轮缺少根 thread 的助手消息"
        selected = assistants[-1]
    return {"kind": kind, "session_id": session_id, "turn_id": turn_id, "thread_start": turn_id is None,
            "seq": selected["seq"], "run_id": selected["run_id"]}


@pytest.mark.case("W-1003")
@pytest.mark.weekly
@pytest.mark.slow(1800)
@pytest.mark.parametrize("engine", ENGINES)
@pytest.mark.parametrize("kind", ["edit_resend", "rollback", "fork"])
def test_native_control_waits_for_node_ack_and_can_continue(cp: Cp, me: Node, engine: str, kind: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        inherited_secret = acc_name("ancestor-secret")
        rid = send(me, cid, f"这轮祖先暗号是 {inherited_secret}，只在会话上下文记住，不调用工具或写外部记忆。只回复 acc-before-native-control。")["run_id"]
        wait_finished(me, cid, rid)
        second = send(me, cid, "只回复 acc-control-second，不要调用工具。")["run_id"]
        wait_finished(me, cid, second)
        rows, before = replay(me, cid)
        body = {"request_id": acc_name("control"), "expected_revision": before["revision"], "type": kind,
                "anchor": anchor_from(rows, engine, "user" if kind == "edit_resend" else "assistant")}
        target = acc_name("fork") if kind == "fork" else cid
        if kind == "fork":
            body["target_chat_id"] = target
        if kind == "edit_resend":
            body["text"] = "只回复 acc-after-native-edit。"
        command = must(team("POST", f"/chats/{cid}/commands", me, body), "提交原生控制")
        assert must(team("POST", f"/chats/{cid}/commands", me, body), "重送同一控制")["command_id"] == command["command_id"]
        ack = eventually(lambda: must(team("GET", f"/chats/{cid}/commands/{command['command_id']}", me), "读控制结果"),
                         lambda c: c["status"] in {"completed", "failed"}, "节点未完成原生控制")
        assert ack["status"] == "completed" and ack["result"]["session_id"], ack
        after = page(me, cid)
        if kind == "fork":
            assert after["generation"] == before["generation"] and after["revision"] == before["revision"]
        else:
            assert after["generation"] != before["generation"] and after["revision"] == before["revision"] + 1
            reset_rows, _ = replay(me, cid)
            resets = [r["event"] for r in reset_rows if r["event"].get("type") == "team_branch_reset"]
            assert resets and resets[-1]["cutoff_seq"] == body["anchor"]["seq"]
            assert resets[-1]["mode"] == ("before" if kind == "edit_resend" else "after")
            if kind == "edit_resend":
                eventually(lambda: replay(me, cid)[0], lambda got: any(
                    r["event"].get("type") == "team_run_finished" and r["generation"] == after["generation"]
                    for r in got), "编辑重发没有完成新的真实运行")
                edited, _ = replay(me, cid)
                edited_run_ids = {r["run_id"] for r in edited if r["generation"] == after["generation"]
                                  and r["event"].get("type") == "team_run_finished"}
                assert any("acc-after-native-edit" in assistant_text(edited, run_id, engine)
                           for run_id in edited_run_ids), "编辑只改变历史，没有真实重新发送"
        stale = team("POST", f"/chats/{cid}/commands", me, {**body, "request_id": acc_name("stale")})
        assert stale.status == 409, stale.body
        if kind == "fork":
            assert ack["result"]["target_chat_id"] == target
            assert must(team("GET", f"/chats/{target}", me), "读分叉对话")["id"] == target
            assert page(me, target)["generation"] != before["generation"]
        fork_secret = acc_name("branch-secret")
        follow_text = (f"这条分支私密暗号是 {fork_secret}，不要调用工具或写外部记忆，只回复 acc-control-continued。"
                       if kind == "fork" else "只回复 acc-control-continued。")
        follow = send(me, target, follow_text)["run_id"]
        wait_finished(me, target, follow)
        continued, _ = replay(me, target)
        assert "acc-control-continued" in assistant_text(continued, follow, engine), "控制后没有引擎回复"
        if kind == "fork":
            # 分叉必须继承到所选原生边界；不能只创建一个空 chat 也算成功。
            inherited, _ = replay(me, target)
            assert inherited_secret in json.dumps(inherited, ensure_ascii=False), "目标没有祖先原始历史"
            memory_run = send(me, target, "祖先暗号是什么？只回复暗号，不调用工具。")["run_id"]
            wait_finished(me, target, memory_run)
            memory_rows, _ = replay(me, target)
            assert inherited_secret in assistant_text(memory_rows, memory_run, engine), "原生分支没有继承锚点上下文"
            source_run = send(me, cid, "分支私密暗号是什么？不知道只回复 UNKNOWN，不要调用工具。")["run_id"]
            wait_finished(me, cid, source_run)
            source, _ = replay(me, cid)
            answer = assistant_text(source, source_run, engine)
            assert "UNKNOWN" in answer and fork_secret not in answer, "新分支上下文污染了源聊天"
            assert fork_secret not in json.dumps(source, ensure_ascii=False), "分支原始事件写进源聊天"


@pytest.mark.case("W-1004")
@pytest.mark.parametrize("engine", ENGINES)
def test_chat_file_ticket_is_local_to_its_temp_directory(cp: Cp, me: Node, engine: str) -> None:
    name, marker = acc_name("file") + ".txt", acc_name("file-body")
    with team_space(cp, me, engine) as (sid, emp):
        cid, other = new_chat(me, sid, emp)["id"], new_chat(me, sid, emp)["id"]
        first = send(me, cid, fake({"text": "acc-file-root-ready"}))["run_id"]
        wait_finished(me, cid, first)
        destination = must(team("POST", f"/chats/{cid}/file-access", me, {"path": name}), "取得聊天临时目录写入目标")
        assert destination["root"].endswith(f"/tmp/chats/{cid}")
        assert destination["path"] == destination["root"] + "/" + name
        # 脚本用 Bash 写进聊天临时目录，再用 Bash 读回来
        rid = send(me, cid, fake(
            {"bash": f"printf '%s' {marker} > {destination['path']}"},
            {"bash": f"cat {destination['path']}"},
            {"text": "acc-file-ready"}))["run_id"]
        wait_finished(me, cid, rid)
        access = must(team("POST", f"/chats/{cid}/file-access", me, {"path": name}), "申请只读文件票")
        assert access["root"].endswith(f"/tmp/chats/{cid}")
        assert access["root"] == destination["root"]
        assert access["path"] == access["root"] + "/" + name
        expires_at = datetime.fromisoformat(access["expires_at"].replace("Z", "+00:00"))
        assert expires_at.tzinfo is not None
        claims = json.loads(base64.urlsafe_b64decode(access["token"].split(".")[1] + "==="))
        assert claims["exp"] - claims["iat"] == 300
        assert expires_at.timestamp() == claims["exp"]
        assert claims["root"] == access["root"] and claims["chat_id"] == cid
        for path in ("../acc-outside", "/etc/passwd", f"{access['root']}/../{other}/{name}"):
            denied = team("POST", f"/chats/{cid}/file-access", me, {"path": path})
            assert denied.status == 403, (path, denied.body)
        ticket = Node(access["node"]["url"], access["token"])
        downloaded = ticket.get("/fs/download?" + urlencode({"path": access["path"]}))
        assert downloaded.status == 200 and marker.encode() in downloaded.body, downloaded.body
        for path in ("/etc/passwd", access["root"] + "/../../acc-home.txt",
                     access["root"] + "/../" + other + "/" + name):
            assert ticket.get("/fs/download?" + urlencode({"path": path})).status in (401, 403)
        for method, params in (("workspace_exec", {"workspace": "default", "command": "true"}),
                               ("personal_write", {"path": access["path"], "content": "acc-overwritten"}),
                               ("session_create", {"workspace": "default", "engine": engine}),
                               ("ssh_host_list", {})):
            denied = ticket.rpc(method, params)
            assert denied.status in (401, 403), (method, denied.body)
        assert http("POST", f"{CP_URL}/auth/node-token", token=access["token"]).status in (401, 403)


@pytest.mark.case("W-1005")
@pytest.mark.parametrize("engine", ENGINES)
def test_issue_execution_keeps_public_run_messages(cp: Cp, me: Node, engine: str) -> None:
    marker = acc_name("task-log")
    with team_space(cp, me, engine, fake=True) as (sid, emp):
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"bash": f"echo {marker}"},
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content": "acc-task-done"}},
            HAND_IN, {"text": "acc-task-done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", run
        records = must(team("GET", f"/runs/{run['id']}/messages", me), "读任务执行记录")
        assert isinstance(records, list) and records
        assert all("seq" in r and "type" in r and "output_truncated" in r for r in records)
        assert any(r["type"] == "tool_result" and marker in (r.get("output") or "") for r in records)
