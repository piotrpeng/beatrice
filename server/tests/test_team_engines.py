"""第 6 项节点侧：引擎驱动对 cc-mgr / codex app-server 协议的用法（用假 daemon 驱动）。"""

from __future__ import annotations

import json
import os
import socket
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_node.team.engines import ClaudeTurn, CodexTurn, EngineError, SelectedSkill, SkillContextPackage, TurnRequest, classify_error


class Sink:
    def __init__(self) -> None:
        self.messages: list[dict] = []
        self.sessions: list[str] = []

    def message(self, type, **kw):  # noqa: A002, ANN001, ANN003
        self.messages.append({"type": type, **kw})

    def session(self, sid):  # noqa: ANN001
        self.sessions.append(sid)


def req(**kw) -> TurnRequest:  # noqa: ANN003
    base = dict(session_key="team-run1", cwd="/w", model="m", prompt="do it", brief="BRIEF", env={"PATH": "/bin"},
                mcp_servers={"kwork_team": {"command": "python3", "args": ["x.py"], "env": {"T": "1"}}})
    base.update(kw)
    return TurnRequest(**base)


class FakeCcMgr:
    """最小 cc-mgr：hello / query/start / query/send / query/close，回放一轮 SDK 事件。"""

    def __init__(self, *, steer_followup: bool = False, resume_error: bool = False,
                 partial_events: list[dict] | None = None) -> None:
        self.resume_error = resume_error
        self.partial_events = partial_events or []
        self.start_options: dict = {}
        self.tmp = tempfile.mkdtemp()
        self.path = Path(self.tmp) / "cc.sock"
        self.received: list[dict] = []
        self.steer_followup = steer_followup
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(str(self.path))
        self.server.listen(1)
        threading.Thread(target=self._serve, daemon=True).start()

    def ensure_daemon(self, op):  # noqa: ANN001
        return self.path

    def _serve(self) -> None:
        conn, _ = self.server.accept()
        buf = b""
        sends = 0

        def send(obj):  # noqa: ANN001
            conn.sendall(json.dumps(obj).encode() + b"\n")

        def event(message):  # noqa: ANN001
            send({"type": "notification", "method": "query/event",
                  "params": {"sessionId": "team-run1", "seq": 1, "message": message}})

        while True:
            chunk = conn.recv(65536)
            if not chunk:
                return
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                msg = json.loads(line)
                self.received.append(msg)
                if msg.get("type") == "response":
                    continue
                send({"type": "response", "id": msg["id"], "result": {"ok": True}})
                if msg["method"] == "query/start":
                    self.start_options = msg["params"].get("extraOptions", {})
                    event({"type": "system", "subtype": "init", "session_id": "sdk-123"})
                if msg["method"] == "query/send":
                    sends += 1
                    if self.resume_error:
                        event({"type": "result", "subtype": "error_during_execution", "is_error": True,
                               "errors": ["No conversation found with session ID: 01a177d4-4030-7950-b231-cc2f8b226025"],
                               "session_id": "sdk-phantom", "usage": {}})
                        continue
                    if sends == 1:
                        if self.start_options.get("includePartialMessages") is True:
                            for partial in self.partial_events:
                                event(partial)
                        send({"type": "request", "id": 900, "method": "approval/request",
                              "params": {"sessionId": "team-run1", "kind": "permission", "toolName": "Bash"}})
                        event({"type": "assistant", "message": {"content": [
                            {"type": "text", "text": "working"},
                            {"type": "tool_use", "id": "tu1", "name": "Bash", "input": {"command": "ls"}}]}})
                        event({"type": "user", "message": {"content": [
                            {"type": "tool_result", "tool_use_id": "tu1", "content": [{"type": "text", "text": "a.txt"}]}]}})
                        if not self.steer_followup:
                            event({"type": "result", "subtype": "success", "result": "final", "session_id": "sdk-123",
                                   "usage": {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 2},
                                   "total_cost_usd": 0.01})
                    elif sends == 2:
                        event({"type": "assistant", "message": {"content": [{"type": "text", "text": "steered"}]}})
                        event({"type": "result", "subtype": "success", "result": "after steer", "session_id": "sdk-123",
                               "usage": {"input_tokens": 1, "output_tokens": 1}})


def test_claude_turn_drives_ccmgr_and_collects_events() -> None:
    fake = FakeCcMgr()
    sink = Sink()
    skill = SelectedSkill("team-review", "/operator/.agents/skills/team-review/SKILL.md", "Review the tests first.")
    result = ClaudeTurn(ccmgr=fake, operator=SimpleNamespace(id="op"),
                        req=req(resume_id="old", selected_skills=[skill]), sink=sink).run()
    assert result.failure_reason is None and result.output == "final" and result.session_id == "sdk-123"
    start = next(m for m in fake.received if m.get("method") == "query/start")["params"]
    assert start["permissionMode"] == "bypassPermissions" and start["resumeSdkSessionId"] == "old"
    assert start["systemPrompt"] == {"type": "preset", "preset": "claude_code", "append": "BRIEF"}
    assert start["mcpServers"]["kwork_team"]["type"] == "stdio"
    assert start["extraOptions"]["settings"]["autoMemoryEnabled"] is False
    content = next(m for m in fake.received if m.get("method") == "query/send")["params"]["message"]["message"]["content"]
    assert content.startswith("do it\n\n") and skill.path in content and skill.content in content
    approval = next(m for m in fake.received if m.get("type") == "response" and m.get("id") == 900)
    assert approval["result"]["behavior"] == "allow"
    types = [m["type"] for m in sink.messages]
    assert types == ["text", "tool_use", "tool_result"] and sink.sessions == ["sdk-123"]
    assert any(m.get("method") == "query/close" for m in fake.received)


def test_claude_chat_start_enables_partial_messages_and_preserves_stream_events() -> None:
    partials = [
        {"type": "stream_event", "uuid": "thinking-delta", "session_id": "sdk-123",
         "parent_tool_use_id": None, "event": {"type": "content_block_delta", "index": 0,
         "delta": {"type": "thinking_delta", "thinking": "思考" + "x" * 25000}}},
        {"type": "stream_event", "uuid": "text-delta", "session_id": "sdk-123",
         "parent_tool_use_id": None, "event": {"type": "content_block_delta", "index": 1,
         "delta": {"type": "text_delta", "text": "增量正文"}}},
        {"type": "stream_event", "uuid": "input-delta", "session_id": "sdk-123",
         "parent_tool_use_id": None, "event": {"type": "content_block_delta", "index": 2,
         "delta": {"type": "input_json_delta", "partial_json": '{"command":"pwd"}'}}},
    ]

    class NativeSink(Sink):
        def __init__(self) -> None:
            super().__init__()
            self.raw: list[tuple[str, dict]] = []

        def raw_event(self, event, *, direction="inbound") -> None:
            self.raw.append((direction, event))

    fake = FakeCcMgr(partial_events=partials)
    sink = NativeSink()
    request = req(chat_id="chat-1", extra_options={"includePartialMessages": False})
    result = ClaudeTurn(ccmgr=fake, operator=SimpleNamespace(id="op"), req=request, sink=sink).run()
    start = next(m for m in fake.received if m.get("method") == "query/start")["params"]
    assert start["extraOptions"]["includePartialMessages"] is True
    inbound = [event for direction, event in sink.raw if direction == "inbound"]
    assert [event for event in inbound if event.get("type") == "stream_event"] == partials
    assert inbound.index(partials[-1]) < next(i for i, event in enumerate(inbound) if event.get("type") == "result")
    assert result.failure_reason is None and result.output == "final"


def test_claude_steer_waits_for_followup_result() -> None:
    fake = FakeCcMgr(steer_followup=True)
    sink = Sink()
    turn = ClaudeTurn(ccmgr=fake, operator=SimpleNamespace(id="op"), req=req(), sink=sink)
    out: dict = {}
    t = threading.Thread(target=lambda: out.setdefault("r", turn.run()))
    t.start()
    deadline = time.time() + 5
    while not any(m["type"] == "tool_result" for m in sink.messages) and time.time() < deadline:
        time.sleep(0.05)
    assert turn.steer("[ADDITIONAL GUIDANCE] more")
    t.join(15)
    assert out["r"].output == "after steer"
    sends = [m for m in fake.received if m.get("method") == "query/send"]
    assert sends[1]["params"]["message"]["message"]["content"] == "[ADDITIONAL GUIDANCE] more"


def test_codex_turn_drives_app_server() -> None:
    from websockets.sync.server import unix_serve

    tmp = tempfile.mkdtemp()
    path = os.path.join(tmp, "codex.sock")
    received: list[dict] = []

    def handler(ws):  # noqa: ANN001
        for raw in ws:
            msg = json.loads(raw)
            received.append(msg)
            if "method" not in msg or "id" not in msg:
                continue
            method = msg["method"]
            result: dict = {}
            if method == "thread/start":
                result = {"thread": {"id": "th-1"}}
            if method == "turn/start":
                result = {"turn": {"id": "turn-1"}}
            ws.send(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}))
            if method == "turn/start":
                ws.send(json.dumps({"jsonrpc": "2.0", "id": 77, "method": "account/chatgptAuthTokens/refresh", "params": {}}))
                ws.send(json.dumps({"method": "item/completed", "params": {"threadId": "th-1", "item": {
                    "type": "commandExecution", "id": "c1", "command": "ls", "aggregatedOutput": "a.txt"}}}))
                ws.send(json.dumps({"method": "item/completed", "params": {"threadId": "th-1", "item": {
                    "type": "agentMessage", "id": "m1", "text": "codex done"}}}))
                ws.send(json.dumps({"method": "thread/tokenUsage/updated", "params": {"threadId": "th-1", "turnId": "turn-1",
                    "tokenUsage": {"last": {"inputTokens": 30, "cachedInputTokens": 10, "outputTokens": 7}}}}))
                ws.send(json.dumps({"method": "turn/completed", "params": {"threadId": "th-1",
                                                                           "turn": {"id": "turn-1", "status": "completed"}}}))

    server = unix_serve(handler, path, compression=None)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    codex = SimpleNamespace(ensure_daemon=lambda op: None, control_socket=lambda op_id: Path(path),
                            _refreshed_tokens=lambda op_id: {"accessToken": "x"})
    sink = Sink()
    skill = SelectedSkill("team-review", "/operator/.agents/skills/team-review/SKILL.md", "Review the tests first.")
    result = CodexTurn(codex=codex, operator=SimpleNamespace(id="op"), req=req(selected_skills=[skill], skill_packages=[SkillContextPackage("s", "Review", skill.name, 2, 42)]),
                       sink=sink, shell_env={"PATH": "/bin", "GITLAB_TOKEN": "g"}).run()
    server.shutdown()
    assert result.failure_reason is None and result.output == "codex done" and result.session_id == "th-1"
    start = next(m for m in received if m.get("method") == "thread/start")["params"]
    assert start["approvalPolicy"] == "never" and start["sandbox"] == "danger-full-access"
    assert start["config"]["mcp_servers.kwork_team.command"] == "python3"
    assert start["config"]["shell_environment_policy"]["set"]["GITLAB_TOKEN"] == "g"
    assert start["developerInstructions"] == "BRIEF"
    assert result.context_receipt == {
        "brief_bytes": 5, "input_bytes": 5, "inline_skill_bytes": 0, "model": "m",
        "mcp_servers": ["kwork_team"], "resumed": False,
        "sources": [{"kind": "run_input", "size_bytes": 5, "delivery": "inline"}],
        "packages": [{"id": "s", "name": "Review", "version": 2, "size_bytes": 42, "delivery": "linked"}],
    }
    turn = next(m for m in received if m.get("method") == "turn/start")["params"]
    assert turn["input"] == [{"type": "text", "text": "do it"}, {"type": "skill", "name": skill.name, "path": skill.path}]
    refresh = next(m for m in received if m.get("id") == 77 and "result" in m)
    assert refresh["result"] == {"accessToken": "x"}
    assert [m["type"] for m in sink.messages] == ["tool_use", "tool_result", "text"]
    assert received[-1]["method"] == "thread/unsubscribe"
    assert received[-1]["params"] == {"threadId": "th-1"}


@pytest.mark.parametrize("code", ["codex_timeout", "codex_spawn_failed", "engine_updating"])
def test_codex_temporary_daemon_start_failure_can_retry(code: str) -> None:
    from awb_node.session.codex_host import CodexError

    def unavailable(_operator):
        raise CodexError("temporary daemon startup failure", code)

    turn = CodexTurn(codex=SimpleNamespace(ensure_daemon=unavailable), operator=SimpleNamespace(id="op"),
                     req=req(resume_id="old-thread"), sink=Sink(), shell_env={})
    result = turn.run()
    assert result.failure_reason == "runtime_offline"
    assert result.session_id == "old-thread"


@pytest.mark.parametrize("announce_start", [False, True])
def test_codex_does_not_replay_work_when_socket_closes_after_peer_receives_turn(tmp_path, announce_start) -> None:
    from awb_cp.team.runs import retry_wanted
    from websockets.sync.server import unix_serve

    path = tmp_path / "codex.sock"
    work_log = tmp_path / "work.log"

    def handler(ws):
        for raw in ws:
            msg = json.loads(raw)
            if "id" not in msg:
                continue
            method = msg["method"]
            if method == "turn/start":
                if announce_start:
                    ws.send(json.dumps({"id": msg["id"], "result": {"turn": {"id": "turn-1"}}}))
                    ws.send(json.dumps({"method": "turn/started", "params": {
                        "threadId": "th-1", "turn": {"id": "turn-1"}}}))
                with work_log.open("a") as log:
                    log.write("executed\n")
                ws.close()
                return
            result = {"thread": {"id": "th-1"}} if method == "thread/start" else {}
            ws.send(json.dumps({"id": msg["id"], "result": result}))

    codex = SimpleNamespace(ensure_daemon=lambda op: None, control_socket=lambda op_id: path)

    def run_once():
        return CodexTurn(codex=codex, operator=SimpleNamespace(id="op"), req=req(),
                         sink=Sink(), shell_env={}).run()

    with unix_serve(handler, str(path), compression=None) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            result = run_once()
            run = SimpleNamespace(issue_id="task-1", chat_id=None, kind="task", attempt=1, max_attempts=2)
            if retry_wanted(run, result.failure_reason):
                run_once()
        finally:
            server.shutdown()
            worker.join(timeout=3)

    assert work_log.read_text().splitlines() == ["executed"]
    assert result.failure_reason == "codex_dispatch_unconfirmed"


def test_codex_empty_final_answer_is_not_commentary() -> None:
    """照 Multica #9521：最终回答为空、中途只有 phase 为 commentary 的解说时，交付物给空，解说照常进对话；
    没有 phase 的旧协议仍取最后一条正文。"""
    def run(*items: dict) -> tuple[str, list[str]]:
        sink = Sink()
        turn = CodexTurn(codex=SimpleNamespace(), operator=SimpleNamespace(id="op"), req=req(), sink=sink, shell_env={})
        for item in items:
            turn._handle_item(item)
        turn._finish()
        return turn._result.output, [m["content"] for m in sink.messages if m["type"] == "text"]

    progress = {"type": "agentMessage", "id": "c1", "text": "Working on it", "phase": "commentary"}
    assert run(progress) == ("", ["Working on it"])
    assert run(progress, {"type": "agentMessage", "id": "f1", "text": "  ", "phase": "final_answer"})[0] == ""
    assert run(progress, {"type": "agentMessage", "id": "f1", "text": "Done.", "phase": "final_answer"}) == (
        "Done.", ["Working on it", "Done."])
    assert run({"type": "agentMessage", "id": "m1", "text": "legacy answer"}) == ("legacy answer", ["legacy answer"])
    # 计划审批后同一个 turn 对象会再开一轮：上一轮的 final_answer 不能带进这一轮的结果
    turn = CodexTurn(codex=SimpleNamespace(), operator=SimpleNamespace(id="op"), req=req(), sink=Sink(), shell_env={})
    turn._thread_id = "th"
    turn._call = lambda *a, **k: None  # type: ignore[method-assign]
    turn._prepare_native_turn = lambda: None  # type: ignore[method-assign]
    turn._handle_item({"type": "agentMessage", "id": "f0", "text": "Plan.", "phase": "final_answer"})
    turn._start_turn("implement it")
    turn._handle_item(progress)
    turn._finish()
    assert turn._result.output == ""


def test_codex_disconnect_wakes_turn_start_request(monkeypatch) -> None:
    def closed() -> None:
        raise ConnectionError("connection closed")

    turn = CodexTurn(codex=SimpleNamespace(), operator=SimpleNamespace(id="op"),
                     req=req(), sink=Sink(), shell_env={})
    monkeypatch.setattr(turn, "_ws", SimpleNamespace(recv=closed))
    # The peer drops the connection after the request is registered, before any reply.
    monkeypatch.setattr(turn, "_send", lambda payload: turn._reader())
    with pytest.raises(EngineError, match="codex connection closed") as caught:
        turn._call("turn/start", {"threadId": "th"}, timeout=0)
    assert caught.value.reason == "runtime_offline"
    assert not turn._pending


def test_codex_stop_wins_over_transport_closing_during_interrupt(monkeypatch) -> None:
    def closed() -> None:
        raise ConnectionError("connection closed")

    for user_stopped in (True, False):
        sink = Sink()
        turn = CodexTurn(codex=SimpleNamespace(), operator=SimpleNamespace(id="op"),
                         req=req(), sink=sink, shell_env={})
        monkeypatch.setattr(turn, "_ws", SimpleNamespace(recv=closed))
        if user_stopped:
            # Stop has reached the driver but its interrupt has not been acknowledged.
            monkeypatch.setattr(turn, "_interrupt_active_turns", turn._reader)
            turn.interrupt()
        else:
            turn._reader()
        assert turn._result.interrupted is user_stopped
        assert turn._result.failure_reason == ("cancelled" if user_stopped else "runtime_offline")
        assert [m["content"] for m in sink.messages if m["type"] == "error"] == (
            [] if user_stopped else ["codex connection closed"])


def test_claude_resume_miss_is_resume_invalid() -> None:
    """续接号在 Claude 那边不存在：报 resume_invalid，让控制面作废它、用完整提示词重来；会话号里带 403 之类数字也不能被当成认证失败。"""
    fake = FakeCcMgr(resume_error=True)
    result = ClaudeTurn(ccmgr=fake, operator=SimpleNamespace(id="op"), req=req(resume_id="th-codex"), sink=Sink()).run()
    assert result.failure_reason == "resume_invalid" and "No conversation found" in result.error


def test_codex_resume_miss_is_resume_invalid_not_silent_fresh() -> None:
    from websockets.sync.server import unix_serve

    path = os.path.join(tempfile.mkdtemp(), "codex.sock")
    received: list[dict] = []

    def handler(ws):  # noqa: ANN001
        for raw in ws:
            msg = json.loads(raw)
            received.append(msg)
            if "method" in msg and "id" in msg:
                reply = ({"error": {"message": "no rollout found for thread id th-old"}}
                         if msg["method"] == "thread/resume" else {"result": {}})
                ws.send(json.dumps({"jsonrpc": "2.0", "id": msg["id"], **reply}))

    server = unix_serve(handler, path, compression=None)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    codex = SimpleNamespace(ensure_daemon=lambda op: None, control_socket=lambda op_id: Path(path))
    result = CodexTurn(codex=codex, operator=SimpleNamespace(id="op"), req=req(resume_id="th-old"), sink=Sink(),
                       shell_env={}).run()
    server.shutdown()
    assert result.failure_reason == "resume_invalid"
    assert not any(m.get("method") in ("thread/start", "turn/start") for m in received)


def test_classify_error() -> None:
    assert classify_error("Quota exceeded for tokens per minute (TPM)") == "agent_error.provider_capacity_or_rate_limit"
    assert classify_error("429 Request too large for this model (TPM)") == "agent_error.context_overflow"
    assert classify_error("No conversation found with session ID: 01a177d4-4030-7950-b231-cc2f8b226025") == "resume_invalid"
    assert classify_error('["No conversation found with session ID: x-502-y"]') == "resume_invalid"
    assert classify_error("API Error: 529 overloaded") == "agent_error.provider_capacity_or_rate_limit"
    assert classify_error("socket hang up") == "agent_error.provider_network"
    assert classify_error("weird") == "agent_error.unknown"
    # 会话被毒化（#6066）：归成不能续接
    assert classify_error("Invalid request: the message at position 37 with role 'assistant' must not be empty") \
        == "api_invalid_request"
    assert classify_error('{"type":"invalid_request_error","message":"bad"}') == "api_invalid_request"
    assert classify_error("Invalid request: model gpt-x does not exist") == "agent_error.model_not_found_or_unavailable"
    # 余额不足带着 403：归额度不足，不是认证失败
    assert classify_error("Failed to authenticate. API Error: 403 Insufficient account balance") == "agent_error.provider_quota_limit"
    assert classify_error("403 余额不足") == "agent_error.provider_quota_limit"
    assert classify_error("API Error: 403 forbidden") == "agent_error.provider_auth_or_access"
    assert classify_error("401 invalid x-api-key") == "agent_error.provider_auth_or_access"
    # hex 路径（工作区 / 任务 id）里的状态码数字不算（照 Multica #9150）；前后是空格、标点的真状态码照常认
    for hexy in ("refusing to write /users/u/ws-0000c429f4b/worktree", "artifact stored at /tmp/run-00be401d7c/output.log",
                 "cache dir /var/cache/ws-0000d402aa9f removed", "log at /ws/branch-c503ba4e/worktree",
                 "artifact model-pack qwen3-500b saved"):
        assert classify_error(hexy) == "agent_error.unknown", hexy
    assert classify_error("commit e8574f2b retry failed: HTTP 429 too many requests") == "agent_error.provider_capacity_or_rate_limit"
    assert classify_error("model qwen3-500b request died with HTTP 503") == "agent_error.provider_server_error"


def _codex_server(after_turn_start):  # noqa: ANN001, ANN202
    """假 app-server：thread/start、turn/start 照常应答，之后按 ``after_turn_start(ws)`` 发通知；记下收到的请求。"""
    from websockets.sync.server import unix_serve

    path = os.path.join(tempfile.mkdtemp(), "codex.sock")
    received: list[dict] = []

    def handler(ws):  # noqa: ANN001
        for raw in ws:
            msg = json.loads(raw)
            received.append(msg)
            if "method" not in msg or "id" not in msg:
                continue
            result = {"thread/start": {"thread": {"id": "th-1"}}, "turn/start": {"turn": {"id": "turn-1"}}}.get(
                msg["method"], {})
            ws.send(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}))
            if msg["method"] == "turn/start":
                after_turn_start(ws)
            if msg["method"] == "turn/interrupt":
                ws.send(json.dumps({"method": "turn/completed", "params": {
                    "threadId": "th-1", "turn": {"id": "turn-1", "status": "interrupted"}}}))

    server = unix_serve(handler, path, compression=None)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    codex = SimpleNamespace(ensure_daemon=lambda op: None, control_socket=lambda op_id: Path(path))
    return server, codex, received


def _note(ws, method, **params):  # noqa: ANN001, ANN003, ANN202
    ws.send(json.dumps({"method": method, "params": {"threadId": "th-1", **params}}))


def test_codex_first_turn_without_progress_is_semantic_inactivity(monkeypatch) -> None:  # noqa: ANN001
    """照 Multica：turn/started 之后一条 item / 报错都没有，到首轮时限就打断，报 codex_semantic_inactivity（不是已停止）。"""
    from awb_node.team import engines

    monkeypatch.setattr(engines, "CODEX_FIRST_TURN_NO_PROGRESS_SEC", 0.5)
    server, codex, received = _codex_server(lambda ws: (_note(ws, "turn/started", turn={"id": "turn-1"}),
                                                         _note(ws, "error", willRetry=True, error={"message": "retry"})))
    sink = Sink()
    result = CodexTurn(codex=codex, operator=SimpleNamespace(id="op"), req=req(), sink=sink, shell_env={}).run()
    server.shutdown()
    assert result.failure_reason == "codex_semantic_inactivity" and not result.interrupted
    assert "no progress timeout" in result.error
    # 排查用的上下文：模型、线程、这一轮的号、去哪看日志
    assert "thread th-1" in result.error and "turn turn-1" in result.error and "codex.log" in result.error
    assert any(m.get("method") == "turn/interrupt" for m in received)


def test_codex_goes_quiet_after_progress_is_semantic_inactivity(monkeypatch) -> None:  # noqa: ANN001
    """有过进展后长时间没有任何 item/* 通知 → 语义停滞；只有用量之类的非 item 通知不算有效输出。"""
    from awb_node.team import engines

    monkeypatch.setattr(engines, "CODEX_SEMANTIC_INACTIVITY_SEC", 1.5)

    def chatter(ws):  # noqa: ANN001, ANN202
        _note(ws, "turn/started", turn={"id": "turn-1"})
        _note(ws, "item/started", item={"type": "commandExecution", "id": "c1"})
        for _ in range(3):
            time.sleep(0.6)
            _note(ws, "thread/tokenUsage/updated", turnId="turn-1", tokenUsage={"last": {"inputTokens": 1}})

    server, codex, _ = _codex_server(lambda ws: threading.Thread(target=chatter, args=(ws,), daemon=True).start())
    result = CodexTurn(codex=codex, operator=SimpleNamespace(id="op"), req=req(), sink=Sink(), shell_env={}).run()
    server.shutdown()
    assert result.failure_reason == "codex_semantic_inactivity" and not result.interrupted
    assert "last activity: item/started:commandExecution" in result.error


def test_codex_steady_items_keep_the_turn_alive(monkeypatch) -> None:  # noqa: ANN001
    from awb_node.team import engines

    monkeypatch.setattr(engines, "CODEX_FIRST_TURN_NO_PROGRESS_SEC", 0.5)
    monkeypatch.setattr(engines, "CODEX_SEMANTIC_INACTIVITY_SEC", 1.5)

    def work(ws):  # noqa: ANN001, ANN202
        _note(ws, "turn/started", turn={"id": "turn-1"})
        for i in range(5):
            time.sleep(0.5)
            _note(ws, "item/agentMessage/delta", turnId="turn-1", itemId="m1", delta=str(i))
        _note(ws, "item/completed", item={"type": "agentMessage", "id": "m1", "text": "done"})
        _note(ws, "turn/completed", turn={"id": "turn-1", "status": "completed"})

    server, codex, _ = _codex_server(lambda ws: threading.Thread(target=work, args=(ws,), daemon=True).start())
    result = CodexTurn(codex=codex, operator=SimpleNamespace(id="op"), req=req(), sink=Sink(), shell_env={}).run()
    server.shutdown()
    assert result.failure_reason is None and result.output == "done"


def test_claude_idle_watchdog_stops_a_silent_turn(monkeypatch) -> None:  # noqa: ANN001
    """照 Multica 空闲看门狗：Claude 一轮里一直没有事件 → 打断，原因 idle_watchdog。"""
    from awb_node.team import engines

    monkeypatch.setattr(engines, "IDLE_WATCHDOG_SEC", 1.0)
    fake = FakeCcMgr(steer_followup=True)  # 发完第一批事件就不再出声
    result = ClaudeTurn(ccmgr=fake, operator=SimpleNamespace(id="op"), req=req(), sink=Sink()).run()
    assert result.failure_reason == "idle_watchdog" and not result.interrupted
    assert any(m.get("method") == "query/interrupt" for m in fake.received)


@pytest.mark.parametrize("archived", [False, True])
def test_codex_resume_reply_with_list_type_still_resolves(archived: bool) -> None:
    """thread/resume 的回包里历史条目带列表型 ``type``：回包照常唤醒等待方，这一轮照常完成，不等满 120 秒超时。"""
    from websockets.sync.server import unix_serve

    path = os.path.join(tempfile.mkdtemp(), "codex.sock")

    calls = []

    def handler(ws):  # noqa: ANN001
        for raw in ws:
            msg = json.loads(raw)
            if "method" not in msg or "id" not in msg:
                continue
            method = msg["method"]
            calls.append(method)
            if archived and method == "thread/resume" and "thread/unarchive" not in calls:
                ws.send(json.dumps({"id": msg["id"], "error": {"message": "session th-old is archived. Run `codex unarchive th-old` to unarchive it first."}}))
                continue
            if method == "thread/unarchive":
                assert msg["params"] == {"threadId": "th-old"}
            if method == "thread/resume":
                result = {"thread": {"id": "th-old", "turns": [{"items": [{"type": ["agentMessage"], "text": "old"}]}]}}
            elif method == "turn/start":
                result = {"turn": {"id": "turn-1"}}
            else:
                result = {}
            ws.send(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}))
            if method == "turn/start":
                ws.send(json.dumps({"method": "item/completed", "params": {"threadId": "th-old", "item": {
                    "type": "agentMessage", "id": "m1", "text": "resumed"}}}))
                ws.send(json.dumps({"method": "turn/completed", "params": {"threadId": "th-old",
                                                                           "turn": {"id": "turn-1", "status": "completed"}}}))

    server = unix_serve(handler, path, compression=None)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    codex = SimpleNamespace(ensure_daemon=lambda op: None, control_socket=lambda op_id: Path(path),
                            _refreshed_tokens=lambda op_id: {"accessToken": "x"})
    raw: list[dict] = []
    sink = Sink()
    sink.chat_temp_dir = tempfile.mkdtemp()
    sink.raw_event = lambda event, direction="inbound": raw.append(event)  # noqa: ARG005
    started = time.monotonic()
    result = CodexTurn(codex=codex, operator=SimpleNamespace(id="op"), req=req(resume_id="th-old", chat_id="chat-1"),
                       sink=sink, shell_env={}).run()
    server.shutdown()
    assert result.failure_reason is None and result.output == "resumed" and result.session_id == "th-old"
    assert time.monotonic() - started < 60
    assert calls.count("thread/resume") == (2 if archived else 1)
    assert calls.count("thread/unarchive") == int(archived)
    assert "thread/start" not in calls
    assert any((e.get("result") or {}).get("thread", {}).get("id") == "th-old" for e in raw)  # thread/resume 的回包照常转发给会话
