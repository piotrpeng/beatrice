"""Codex Team 问答生产接线：工具注册、挂起、原生响应和共享 daemon 归属。"""
from __future__ import annotations

import copy
import json
import time
from threading import Thread
from types import SimpleNamespace

import pytest

from awb_node.team.engines import ClaudeTurn, CodexTurn, EngineError, TurnRequest


class Sink:
    def __init__(self):
        self.raw = []
        self.interactions = []
        self.sessions = []

    def raw_event(self, event, *, direction="inbound"):
        self.raw.append((direction, copy.deepcopy(event)))

    def interaction(self, request_id, kind, request, *, status):
        self.interactions.append((request_id, kind, copy.deepcopy(request), status))

    def session(self, sid):
        self.sessions.append(sid)

    def message(self, *args, **kwargs):
        pass


def turn(*, engine="codex", chat_id="chat-1", cwd="/operators/op/workspaces/project"):
    req = TurnRequest(session_key="team-run", cwd=cwd, model="model", prompt="hello", brief="brief",
                      env={}, mcp_servers={}, chat_id=chat_id)
    sink = Sink()
    args = dict(operator=SimpleNamespace(id="op"), req=req, sink=sink)
    if engine == "claude":
        obj = ClaudeTurn(ccmgr=None, **args)
    else:
        obj = CodexTurn(codex=None, shell_env={"PATH": "/bin", "TOKEN": "ENV-SECRET"}, **args)
        obj._thread_id = "root"
    sent = []
    # 保留真实 _send 与 _call，只有 socket 传输被替换。
    transport = SimpleNamespace(send=lambda raw: sent.append(json.loads(raw)))
    if engine == "claude":
        obj._conn = SimpleNamespace(sendall=lambda raw: sent.append(json.loads(raw)))
    else:
        obj._ws = transport
    return obj, sink, sent


def question(*, request_id=71, thread_id="root", namespace=None, tool="cindy__ask_user_question", questions=None):
    return {"id": request_id, "method": "item/tool/call", "params": {
        "threadId": thread_id, "turnId": "turn-1", "callId": "call-1", "namespace": namespace,
        "tool": tool, "arguments": {"questions": questions if questions is not None else [
            {"id": "scope", "header": "Scope", "question": "Which scope?", "options": [{"label": "Both"}]}]}}}


@pytest.mark.parametrize("resume_id", [None, "root"])
@pytest.mark.parametrize("cwd", ["/operators/op/workspaces/awb", "/operators/op/workspaces/ssh-scratch"])
def test_start_and_resume_register_solo_dynamic_tool_through_rpc(resume_id, cwd):
    obj, sink, sent = turn(cwd=cwd)
    obj.req.resume_id = resume_id
    obj.req.mcp_servers = {"kwork_ssh": {"command": "python3", "args": ["ssh.py"], "env": {"KEY": "MCP-SECRET"}}}

    def send(raw):
        frame = json.loads(raw)
        sent.append(frame)
        if "id" not in frame:
            return
        result = {"thread": {"id": "root", "source": "appServer"}} if frame["method"].startswith("thread/") else {}
        def deliver():
            obj._on_message({"id": frame["id"], "result": result})
            if frame["method"] == "turn/start":
                obj._on_message({"method": "turn/completed", "params": {
                    "threadId": "root", "turn": {"id": "turn-1", "status": "completed"}}})

        # Like the real socket, deliver replies on a reader thread.
        Thread(target=deliver, daemon=True).start()

    obj._ws.send = send
    obj._run_turn()
    method = "thread/resume" if resume_id else "thread/start"
    start = next(frame["params"] for frame in sent if frame.get("method") == method)
    tool = start["dynamicTools"][0]
    assert tool["name"] == "cindy__ask_user_question" and tool["type"] == "function"
    schema = tool["inputSchema"]
    assert schema["required"] == ["questions"] and schema["additionalProperties"] is False
    qs = schema["properties"]["questions"]
    assert (qs["minItems"], qs["maxItems"]) == (1, 3)
    assert qs["items"]["required"] == ["question"]
    assert qs["items"]["properties"]["options"]["maxItems"] == 10
    assert "isSecret" not in qs["items"]["properties"]
    assert start["cwd"] == cwd and start["approvalPolicy"] == "never"
    assert start["sandbox"] == "danger-full-access"
    assert start["config"]["mcp_servers.kwork_ssh.command"] == "python3"
    assert start["config"]["mcp_servers.kwork_ssh.env"] == {"KEY": "MCP-SECRET"}
    assert start["config"]["shell_environment_policy"]["set"] == obj.shell_env
    assert "SECRET" not in json.dumps(sink.raw)
    assert sink.sessions == ["root"]


def test_unattended_turn_does_not_advertise_question_tool():
    obj, _, _ = turn(chat_id=None)
    assert "dynamicTools" not in obj._thread_params()


@pytest.mark.parametrize("namespace,tool", [(None, "cindy__ask_user_question"), ("cindy", "ask_user_question")])
def test_dynamic_request_holds_original_frame_and_maps_reply(namespace, tool):
    obj, sink, sent = turn()
    frame = question(namespace=namespace, tool=tool)
    original = copy.deepcopy(frame)
    obj._on_message(frame)
    assert frame == original
    assert obj._waiting() and not sent
    assert sink.interactions == [(71, "ask_user_question", original, "pending")]
    assert sink.raw == [("inbound", original)]
    obj._last_activity = obj._turn_started_at = time.monotonic() - 100000
    assert obj._stalled() is None
    # 挂起不堵 reader；控制 RPC 仍能完成。
    def steer(raw):
        frame = json.loads(raw)
        sent.append(frame)
        Thread(target=obj._on_message, args=({"id": frame["id"], "result": {"ok": True}},), daemon=True).start()

    obj._ws.send = steer
    assert obj._call("turn/steer", {"threadId": "root"}, 0.1) == {"ok": True}
    obj._ws.send = lambda raw: sent.append(json.loads(raw))
    obj.reply(71, {"answers": {"scope": {"answers": ["Both"]}}})
    assert sent[-1] == {"id": 71, "result": {"success": True, "contentItems": [
        {"type": "inputText", "text": '{"scope":{"answers":["Both"]}}'}]}}
    assert sink.raw[-1] == ("outbound", sent[-1])
    assert sum(direction == "outbound" and frame.get("id") == 71 for direction, frame in sink.raw) == 1
    assert not obj._waiting() and sink.interactions[-1][-1] == "resolved"
    assert obj._stalled() is None
    with pytest.raises(EngineError, match="no longer pending"):
        obj.reply(71, {"answers": {}})


@pytest.mark.parametrize("answer_key", ["Which scope?", "Scope", "question-1"])
def test_missing_question_id_and_text_or_header_answers_follow_solo_mapping(answer_key):
    obj, _, sent = turn()
    obj._on_message(question(questions=[{"question": "Which scope?", "header": "Scope"}]))
    obj.reply(71, {"answers": {answer_key: {"answers": ["Custom answer"]}}})
    assert json.loads(sent[-1]["result"]["contentItems"][0]["text"]) == {
        "question-1": {"answers": ["Custom answer"]}}


@pytest.mark.parametrize("answer,expected", [("Both", ["Both"]), ('["One","Two",3]', ["One", "Two"]),
                                            ({"answers": [3]}, None), ("", []),
                                            ({"answers": ["x" * 2001]}, ["x" * 2000])])
def test_dynamic_answers_are_bounded_and_invalid_reply_stays_pending(answer, expected):
    obj, _, sent = turn()
    obj._on_message(question())
    if expected is None:
        with pytest.raises(EngineError, match="invalid question answers"):
            obj.reply(71, {"answers": {"scope": answer}})
        assert obj._waiting() and not sent
    else:
        obj.reply(71, {"answers": {"scope": answer}})
        assert json.loads(sent[-1]["result"]["contentItems"][0]["text"]) == {"scope": {"answers": expected}}


@pytest.mark.parametrize("source", ["appServer", "cli", {"subAgent": "review"}, {"subAgent": {"thread_spawn": "bad"}}, None])
def test_thread_source_union_preserves_trusted_parent_lineage(source):
    obj, sink, _ = turn()
    obj._on_message({"method": "thread/started", "params": {"thread": {
        "id": "child", "parentThreadId": "root", "source": source}}})
    obj._on_message({"method": "thread/started", "params": {"thread": {
        "id": "foreign", "parentThreadId": "other-root", "source": source}}})
    obj._on_message({"method": "item/completed", "params": {"threadId": "child", "item": {
        "type": "subAgentActivity", "kind": "started", "agentThreadId": "grandchild"}}})
    obj._on_message({"method": "turn/completed", "params": {"threadId": "grandchild", "turn": {
        "id": "child-turn", "status": "completed"}}})
    assert obj._descendants == {"child", "grandchild"}
    assert not obj._done.is_set()
    assert "foreign" not in json.dumps(sink.raw)


def test_source_does_not_establish_root_or_adopt_parentless_and_foreign_spawns():
    obj, sink, sent = turn()
    obj._thread_id = None
    obj._on_message({"method": "thread/started", "params": {"thread": {"id": "untrusted", "source": "appServer"}}})
    obj._on_message(question(thread_id="untrusted"))
    assert obj._thread_id is None and not obj._descendants and not sent and not sink.raw
    obj._thread_id = "root"
    obj._on_message({"method": "thread/started", "params": {"thread": {"id": "foreign", "source": "appServer"}}})
    obj._on_message({"method": "item/completed", "params": {"threadId": "foreign", "item": {
        "type": "collabAgentToolCall", "tool": "spawnAgent", "receiverThreadIds": ["injected"]}}})
    obj._on_message(question(thread_id="injected"))
    assert not obj._descendants and not sent and not sink.raw


@pytest.mark.parametrize("dynamic", [True, False])
def test_child_question_cannot_open_root_owned_interaction(dynamic):
    obj, sink, sent = turn()
    obj._on_message({"method": "thread/started", "params": {"thread": {
        "id": "child", "source": {"subAgent": {"thread_spawn": {"parent_thread_id": "root"}}}}}})
    frame = question(thread_id="child") if dynamic else {"id": 71, "method": "item/tool/requestUserInput",
                                                          "params": {"threadId": "child", "questions": []}}
    obj._on_message(frame)
    assert not obj._waiting() and not sink.interactions
    assert sent[-1]["id"] == 71
    if dynamic:
        assert sent[-1]["result"]["success"] is False
        assert "root agent" in sent[-1]["result"]["contentItems"][0]["text"]
    else:
        assert sent[-1]["result"] == {"answers": {}}


@pytest.mark.parametrize("frame", [question(thread_id="other"), question(thread_id=None),
                                    question(namespace="untrusted", tool="ask_user_question"),
                                    question(tool="shell")])
def test_foreign_missing_thread_and_unknown_tool_never_hold(frame):
    obj, sink, sent = turn()
    obj._on_message(frame)
    assert not obj._waiting() and not sink.interactions
    if frame["params"]["threadId"] == "root":
        assert sent[-1]["error"]["code"] == -32601
    else:
        assert not sink.raw and not sent


def test_invalid_dynamic_question_returns_failure_without_waiting():
    obj, sink, sent = turn()
    obj._on_message(question(questions=[]))
    assert sent[-1]["result"]["success"] is False
    assert not obj._waiting() and not sink.interactions


def test_auth_refresh_and_config_frames_never_enter_question_stream():
    obj, sink, sent = turn()
    obj.codex = SimpleNamespace(_refreshed_tokens=lambda _: {"accessToken": "AUTH-SECRET"})
    obj._on_message({"id": "refresh", "method": "account/chatgptAuthTokens/refresh", "params": {}})
    obj._on_message({"method": "account/updated", "params": {"accessToken": "AUTH-SECRET"}})
    obj._on_message({"method": "config/updated", "params": {"secret": "AUTH-SECRET"}})
    obj._on_message(question())
    assert sent == [{"id": "refresh", "result": {"accessToken": "AUTH-SECRET"}}]
    assert "AUTH-SECRET" not in json.dumps(sink.raw + sink.interactions)
    assert obj._waiting()


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_existing_native_question_roundtrip_remains_unchanged(engine):
    obj, sink, sent = turn(engine=engine)
    if engine == "claude":
        frame = {"type": "request", "id": "question", "method": "approval/request",
                 "params": {"sessionId": "team-run", "kind": "ask_user_question"}}
        response = {"kind": "ask_user_question", "answers": {"Which scope?": "Both"}}
        expected = {"type": "response", "id": "question", "result": response}
    else:
        frame = {"id": "question", "method": "item/tool/requestUserInput", "params": {"threadId": "root"}}
        response = {"answers": {"scope": {"answers": ["Both"]}}}
        expected = {"id": "question", "result": response}
    obj._on_message(frame)
    assert obj._waiting() and not sent
    obj.reply("question", response)
    assert sent == [expected]
    assert sink.raw[-1] == ("outbound", expected)
    assert not obj._waiting()


@pytest.mark.parametrize("raw_question,answer_key", [
    ({"question": "Long?" + "x" * 1100}, "Long?" + "x" * 1100),
    ({"id": "", "question": "Choose?"}, ""),
    ({"header": "Header" + "x" * 1100}, "Header" + "x" * 1100),
])
def test_raw_question_keys_survive_solo_normalization(raw_question, answer_key):
    obj, sink, sent = turn()
    frame = question(questions=[raw_question])
    obj._on_message(frame)
    assert sink.interactions[-1][2] == frame
    obj.reply(71, {"answers": {answer_key: {"answers": ["User choice"]}}})
    assert json.loads(sent[-1]["result"]["contentItems"][0]["text"]) == {
        "question-1": {"answers": ["User choice"]}}


@pytest.mark.parametrize("chat_id", ["chat-1", None])
def test_mcp_elicitation_is_declined_instead_of_held_forever(chat_id):
    """MCP 服务器要人补填信息：对话界面没有这类表单，对话里也直接拒绝，不挂起（挂起会一直卡着这一轮）。"""
    obj, sink, sent = turn(chat_id=chat_id)
    obj._on_message({"id": 88, "method": "mcpServer/elicitation/request",
                     "params": {"threadId": "root", "message": "Pick a region", "requestedSchema": {}}})
    assert not obj._waiting() and not sink.interactions
    assert sent[-1] == {"id": 88, "result": {"action": "decline", "content": None, "_meta": None}}


def test_codex_turn_registers_every_turn_it_starts_for_usage_attribution():
    """主线程的 turn（回包和 turn/started 都可能先到）和子 agent 的 turn 都登记给本次运行，同一个只登记一次。"""
    obj, sink, _sent = turn(chat_id=None)
    registered: list[str] = []
    sink.turn = registered.append
    obj._raw_calls[9] = "turn/start"
    obj._on_message({"id": 9, "result": {"turn": {"id": "turn-1"}}})
    obj._on_message({"method": "turn/started", "params": {"threadId": "root", "turn": {"id": "turn-1"}}})
    obj._descendants.add("child")
    obj._on_message({"method": "turn/started", "params": {"threadId": "child", "turn": {"id": "child-turn"}}})
    assert registered == ["turn-1", "child-turn"]
