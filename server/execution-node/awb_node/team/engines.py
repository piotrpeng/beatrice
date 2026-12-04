"""第 6 项（节点侧）：引擎中立的无人值守一轮执行。

Claude 走 cc-mgr（每 operator 一个 daemon，NDJSON over unix socket），Codex 走 app-server
（每 operator 一个 daemon，WebSocket over unix socket）。两者对外一个形状：

    turn = make_turn(engine, ...); result = turn.run()   # 阻塞到这一轮结束
    turn.steer(text) -> bool                              # 插话织进当前这一轮
    turn.interrupt()                                      # 停止

节点直连 socket（不经桌面那条 WS 桥），所以桥上的几道闸在这里自己做：PATH 注入、
Codex 订阅 token 续期代答、审批代答（数字员工不审批，照 Multica 一律放行）。
额度闸与记账由调用方（runner）做。
"""

from __future__ import annotations

import json
import logging
import re
import socket
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Protocol

from awb_common import json_codec

from awb_node.session.runtime_scope import TeamRuntimeScope

log = logging.getLogger("awb.team.engines")

CCMGR_PROTOCOL_VERSION = 6
_CODEX_WS_MAX_SIZE = 64 * 1024 * 1024
#: Codex 的 MCP 名字拼进 `mcp_servers.<name>.*` 点分键，只放这些字符（同控制面 mcp.NAME_RE）
_CODEX_MCP_NAME_RE = re.compile(r"[A-Za-z0-9_-]{1,128}")
#: 一轮里发过插话后，result 之后再等这么久看有没有接着跑的事件（插话被排成下一轮时要接着收）
STEER_TAIL_GRACE_SEC = 4.0
TOOL_OUTPUT_MAX = 20000
#: 照 Multica 守护进程的默认值（daemon/config.go）：Codex 语义停滞跟空闲看门狗同一个窗口，2 小时没有有效输出
#: （任何 ``item/*`` 通知、报错通知）就停掉这一轮；``turn/started`` 之后 60 秒内一条都没有，按「首轮没进展」同样处理
CODEX_SEMANTIC_INACTIVITY_SEC = 2 * 3600
CODEX_FIRST_TURN_NO_PROGRESS_SEC = 60
CODEX_SEMANTIC_INACTIVITY = "codex_semantic_inactivity"
#: 照 Multica DefaultAgentIdleWatchdog：Claude 一轮里这么久一条事件都没有就停掉，原因 ``idle_watchdog``
IDLE_WATCHDOG_SEC = 2 * 3600
IDLE_WATCHDOG = "idle_watchdog"


class TurnSink(Protocol):
    def message(self, type: str, *, tool: str = "", call_id: str = "", content: str = "",
                input: Any = None, output: str = "") -> None: ...

    def session(self, session_id: str) -> None: ...


@dataclass(frozen=True)
class SelectedSkill:
    name: str
    path: str
    content: str


@dataclass(frozen=True)
class SkillContextPackage:
    id: str
    name: str
    alias: str
    version: int
    size_bytes: int


@dataclass
class TurnRequest:
    session_key: str
    cwd: str
    model: str
    prompt: str
    brief: str
    env: dict[str, str]
    #: name -> {"command", "args", "env"}（stdio）或 {"type": "http"|"sse", "url", "headers"}（远程）
    mcp_servers: dict[str, dict[str, Any]]
    resume_id: str | None = None
    awb_session_id: str | None = None
    effort: str = ""
    #: Claude 的 SDK 额外选项（如 pathToClaudeCodeExecutable）
    extra_options: dict[str, Any] = field(default_factory=dict)
    chat_id: str | None = None
    resume_anchor: dict[str, Any] = field(default_factory=dict)
    selected_skills: list[SelectedSkill] = field(default_factory=list)
    skill_packages: list[SkillContextPackage] = field(default_factory=list)
    context_sources: list[dict[str, Any]] = field(default_factory=list)
    report_context: Callable[[dict[str, Any]], None] | None = None
    runtime_scope: TeamRuntimeScope | None = None


def with_selected_skill_content(prompt: str, skills: list[SelectedSkill]) -> str:
    """Claude's SDK path receives the selected instructions directly in its first user turn."""
    return prompt + "".join(
        f"\n\nThe user explicitly selected the skill {skill.name} for this turn. "
        f"Resolve its relative files from the directory containing {skill.path}.\n"
        f"<selected-skill>\n{skill.content}\n</selected-skill>"
        for skill in skills
    )


def context_receipt(req: TurnRequest, delivered: str, *, inline: bool) -> dict[str, Any]:
    selected = {skill.name for skill in req.selected_skills}
    input_bytes = len(delivered.encode("utf-8"))
    receipt = {
        "brief_bytes": len(req.brief.encode("utf-8")),
        "input_bytes": input_bytes,
        "model": req.model,
        "mcp_servers": sorted(req.mcp_servers),
        "sources": [*req.context_sources, {"kind": "run_input", "size_bytes": input_bytes, "delivery": "inline"}],
        "inline_skill_bytes": sum(len(skill.content.encode("utf-8")) for skill in req.selected_skills) if inline else 0,
        "resumed": bool(req.resume_id),
        "packages": [
            {"id": package.id, "name": package.name, "version": package.version, "size_bytes": package.size_bytes,
             "delivery": ("inline" if inline else "linked") if package.alias in selected else "mounted"}
            for package in req.skill_packages
        ],
    }
    if req.report_context:
        req.report_context(receipt)
    return receipt


@dataclass
class TurnResult:
    output: str = ""
    session_id: str | None = None
    failure_reason: str | None = None
    error: str | None = None
    interrupted: bool = False
    context_receipt: dict[str, Any] | None = None


class EngineError(RuntimeError):
    def __init__(self, message: str, reason: str = "agent_error.process_failure") -> None:
        super().__init__(message)
        self.reason = reason


#: Kwork 自己的 5 小时额度用尽（不是供应商余额不足）；控制面排到恢复时刻重跑、不污染会话
QUOTA_WINDOW_EXHAUSTED = "quota.window_exhausted"


def window_exhausted_error(message: str, resets_at: int | None, *, payer: str | None = None) -> str:
    """额度用尽的报错：人话 + 可解析的尾巴 ``[quota.window_exhausted resets_at=<ISO> payer=<user_id>]``。

    拿不到重置时刻时不带 ``resets_at``。``payer`` 只在用完的是叫它干活的那个人的额度时带（不是员工自己的），
    控制面据此把通知发给那个人，桌面据此写「谁的额度用完了」。
    """
    from datetime import datetime
    from zoneinfo import ZoneInfo

    tail = QUOTA_WINDOW_EXHAUSTED
    if resets_at:
        tail += " resets_at=" + datetime.fromtimestamp(resets_at, ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds")
    if payer:
        tail += " payer=" + payer
    return f"{message} [{tail}]"


def _has_code(low: str, *codes: str) -> bool:
    """状态码前后都不能紧邻字母或数字：hex 路径里的 …c429f4b… 不算 429（照 Multica #9150）。"""
    return re.search(rf"(?<![0-9a-z])(?:{'|'.join(codes)})(?![0-9a-z])", low) is not None


def classify_error(text: str) -> str:
    """把引擎报错归到 Multica 的 agent_error.* 原因码（决定能不能自动重试）。"""
    low = (text or "").lower()
    # 会话号里的数字串（如 …-4030-…）会撞上下面的状态码关键字，先认
    if "no conversation found" in low:
        return "resume_invalid"
    # An oversized request needs a smaller prompt even if the provider wraps it with HTTP 429.
    if any(mark in low for mark in ("prompt is too long", "request too large", "context window", "context_length",
                                    "context length")):
        return "agent_error.context_overflow"
    # Providers can describe a per-minute rate limit as a quota without a status code.
    if re.search(r"\b(?:tpm|rpm|(?:tokens?|requests?) per min(?:ute)?)\b", low) or "token rate limit" in low:
        return "agent_error.provider_capacity_or_rate_limit"
    # 余额 / 额度不足常带着 403 回来（「403 Insufficient account balance」），先认额度，免得让人去查凭证
    if any(k in low for k in ("quota", "account balance", "insufficient balance", "credit balance", "余额", "额度")) \
            or _has_code(low, "402"):
        return "agent_error.provider_quota_limit"
    if _has_code(low, "401", "403") or any(k in low for k in ("authentication", "unauthorized", "forbidden", "oauth")):
        return "agent_error.provider_auth_or_access"
    if "insufficient" in low:
        return "agent_error.provider_quota_limit"
    if _has_code(low, "429", "529") or any(k in low for k in ("overloaded", "rate limit", "rate_limit", "capacity")):
        return "agent_error.provider_capacity_or_rate_limit"
    if any(k in low for k in ("model not found", "model_not_found", "does not exist", "unknown model")):
        return "agent_error.model_not_found_or_unavailable"
    # 会话被毒化（#6066：被打断的那轮留下一条空的 assistant 消息，之后每次续接都被网关拒）：归成不能续接，
    # 下一次运行丢掉这个会话用完整提示词重开（控制面 RESUME_UNSAFE）
    if ("must not be empty" in low and "assistant" in low) or "invalid request" in low \
            or "invalid_request_error" in low:
        return "api_invalid_request"
    if any(k in low for k in ("econnreset", "etimedout", "network", "socket hang up", "connection reset", "fetch failed")):
        return "agent_error.provider_network"
    if _has_code(low, "500", "502", "503") or any(k in low for k in ("internal server error", "bad gateway")):
        return "agent_error.provider_server_error"
    return "agent_error.unknown"


def _clip(text: Any, limit: int = TOOL_OUTPUT_MAX) -> str:
    if not isinstance(text, str):
        try:
            text = json.dumps(text, ensure_ascii=False)
        except (TypeError, ValueError):
            text = str(text)
    return text if len(text) <= limit else text[:limit] + "\n…(truncated)"


def _tool_result_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                parts.append(str(block.get("text") or ""))
            elif isinstance(block, dict):
                parts.append(f"[{block.get('type')}]")
        return "\n".join(parts)
    return _clip(content)


# ---------------------------------------------------------------------------
# Claude（cc-mgr）
# ---------------------------------------------------------------------------


class NativeConversation:
    """仅 chat 输出原生内容；交互登记不等待，reader 可以继续处理控制响应。"""

    def _native_init(self) -> None:
        self._interactions: dict[Any, dict[str, Any]] = {}
        self._interaction_lock = threading.Lock()
        self._raw_calls: dict[Any, str] = {}
        self._published_media: set[str] = set()
        self._steering_changed = threading.Condition()
        self._steering_ready = False

    def _set_steering_ready(self, ready: bool) -> None:
        with self._steering_changed:
            self._steering_ready = ready
            self._steering_changed.notify_all()

    def wait_for_steer(self, timeout: float) -> bool:
        """Wait for an engine turn to accept steering, or for the execution to end."""
        with self._steering_changed:
            self._steering_changed.wait_for(lambda: self._steering_ready or self._done.is_set(), timeout)
            return self._steering_ready and not self._done.is_set()

    def _raw(self, event: dict[str, Any], direction: str = "inbound") -> None:
        if self.req.chat_id:
            if direction == "inbound":
                from awb_node.team.media import publish_media

                for media in publish_media(event, op=self.operator, cwd=self.req.cwd, chat_id=self.req.chat_id,
                                           chat_temp_dir=getattr(self.sink, "chat_temp_dir", ""),
                                           published=self._published_media):
                    self.sink.raw_event(media, direction="inbound")
            self.sink.raw_event(event, direction=direction)

    def _prepare_native_turn(self) -> None:
        prepare = getattr(self.sink, "prepare_native_turn", None)
        if self.req.chat_id and prepare:
            prepare()

    def _start_native_turn(self, turn_id: str) -> None:
        start = getattr(self.sink, "start_native_turn", None)
        if self.req.chat_id and start:
            start(turn_id)

    def _complete_native_turn(self, turn_id: str) -> None:
        complete = getattr(self.sink, "complete_native_turn", None)
        if self.req.chat_id and complete:
            complete(turn_id)

    def _hold(self, request_id: Any, kind: str, request: dict[str, Any]) -> None:
        with self._interaction_lock:
            self._interactions[request_id] = request
        self.sink.interaction(request_id, kind, request, status="pending")

    def _interaction_result(self, request: dict[str, Any], response: Any) -> Any:
        return response

    def reply(self, request_id: Any, response: Any) -> dict[str, Any]:
        with self._interaction_lock:
            if request_id not in self._interactions:
                raise EngineError("interaction is no longer pending", "interaction_not_pending")
            request = self._interactions[request_id]
            payload = {"id": request_id, "result": self._interaction_result(request, response)}
            if isinstance(self, ClaudeTurn):
                payload["type"] = "response"
            if hasattr(self, "_native_server_requests"):
                self._native_server_requests.discard(request_id)
            self._send(payload)
            self._raw(payload, "outbound")
            self._interactions.pop(request_id)
        self._last_event_at = self._last_activity = time.monotonic()
        self._turn_started_at = time.monotonic()
        self.sink.interaction(request_id, str((request.get("params") or {}).get("kind") or request.get("method")),
                              request, status="resolved")
        return {"session_id": self._result.session_id}

    def _cancel_interactions(self) -> None:
        with self._interaction_lock:
            pending, self._interactions = self._interactions, {}
        for request_id, request in pending.items():
            response: dict[str, Any] = {"id": request_id,
                "error": {"code": -32800, "message": "chat run cancelled"}}
            if isinstance(self, ClaudeTurn):
                response["type"] = "response"
                response["error"]["code"] = "CANCELLED"
            try:
                if hasattr(self, "_native_server_requests"):
                    self._native_server_requests.discard(request_id)
                self._send(response)
                self._raw(response, "outbound")
            except Exception:
                pass
            self.sink.interaction(request_id, str((request.get("params") or {}).get("kind") or request.get("method")),
                                  request, status="resolved")

    def _waiting(self) -> bool:
        with self._interaction_lock:
            return bool(self._interactions)


def _conversation_frame(frame: dict[str, Any]) -> dict[str, Any]:
    """保留引擎内容，剥掉启动配置里的平台凭证载体。"""
    hidden = {"config", "env", "mcpServers", "mcp_servers", "headers", "http_headers", "accessToken",
              "refreshToken", "idToken", "access_token", "refresh_token", "apiKey", "api_key", "auth"}

    def clean(value: Any) -> Any:
        if isinstance(value, dict):
            return {k: clean(v) for k, v in value.items() if k not in hidden}
        if isinstance(value, list):
            return [clean(v) for v in value]
        return value

    return clean(frame)


def _with_daemon_lease(host_attr: str):
    from functools import wraps

    def decorate(operation):
        @wraps(operation)
        def wrapped(turn, *args, **kwargs):
            scope = turn.req.runtime_scope
            if scope is None:
                return operation(turn, *args, **kwargs)
            host = getattr(turn, host_attr)
            host.scoped_leases.acquire(scope.key)
            try:
                return operation(turn, *args, **kwargs)
            finally:
                host.scoped_leases.release(scope.key, host.stop_scoped_daemon)
        return wrapped
    return decorate


class ClaudeTurn(NativeConversation):
    def __init__(self, *, ccmgr: Any, operator: Any, req: TurnRequest, sink: TurnSink) -> None:
        self.ccmgr = ccmgr
        self.operator = operator
        self.req = req
        self.sink = sink
        self._native_init()
        self._conn: socket.socket | None = None
        self._send_lock = threading.Lock()
        self._next_id = 0
        self._pending: dict[int, tuple[threading.Event, dict[str, Any]]] = {}
        self._done = threading.Event()
        self._result = TurnResult(session_id=req.resume_id)
        self._last_text = ""
        self._steered_at: float | None = None
        self._last_event_at = time.monotonic()
        #: 节点因 Kwork 账号额度用完叫停了这一轮（cc-mgr 合成的错误信封）。
        self._quota_stopped = False
        #: system/init 里的 claude_code_version，只用于失败诊断
        self._cli_version = ""
        self._result_seen_at: float | None = None
        self._turn_active = False
        self._native_user_ids: list[str] = []

    # -- wire --

    def _send(self, payload: dict[str, Any]) -> None:
        data = json_codec.dump_bytes(payload) + b"\n"
        with self._send_lock:
            assert self._conn is not None
            self._conn.sendall(data)

    def _call(self, method: str, params: dict[str, Any], timeout: float = 60.0) -> Any:
        with self._send_lock:
            self._next_id += 1
            req_id = self._next_id
        event = threading.Event()
        box: dict[str, Any] = {}
        self._pending[req_id] = (event, box)
        self._send({"type": "request", "id": req_id, "method": method, "params": params})
        if not event.wait(timeout):
            self._pending.pop(req_id, None)
            raise EngineError(f"cc-mgr {method} timed out", "timeout")
        error = box.get("error")
        if error:
            message = str(error.get("message") or method)
            reason = "resume_invalid" if classify_error(message) == "resume_invalid" else str(
                error.get("code") or "agent_error.process_failure")
            raise EngineError(message, reason)
        return box.get("result")

    def _reader(self) -> None:
        assert self._conn is not None
        buf = b""
        try:
            while True:
                chunk = self._conn.recv(65536)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    if line.strip():
                        try:
                            self._on_message(json_codec.loads(line))
                        except Exception:  # noqa: BLE001 - 一帧坏了不拖垮整轮
                            log.exception("cc-mgr frame handling failed")
        except OSError:
            pass
        if not self._done.is_set():
            self._fail("cc-mgr connection closed", "runtime_recovery")

    def _on_message(self, msg: dict[str, Any]) -> None:
        kind = msg.get("type")
        if kind == "response":
            entry = self._pending.pop(int(msg.get("id") or 0), None)
            if entry is not None:
                entry[1].update(msg)
                entry[0].set()
            return
        if kind == "request":
            params = msg.get("params") or {}
            if params.get("sessionId") != self.req.session_key:
                return
            self._answer_reverse(msg)
            return
        if kind != "notification":
            return
        method = msg.get("method")
        params = msg.get("params") or {}
        if params.get("sessionId") not in (None, self.req.session_key):
            return
        if method == "query/event":
            if self.req.chat_id and params.get("sessionId") != self.req.session_key:
                return
            self._last_event_at = time.monotonic()
            message = params.get("message") or {}
            self._raw(message)
            self._handle_sdk(message)
        elif method == "session/closed" and not self._done.is_set():
            reason = str(params.get("reason") or "")
            if self._result_seen_at is not None:
                self._finish()
            else:
                self._fail(f"session closed: {reason} {params.get('detail') or ''}".strip(), "agent_error.process_failure")
        elif method == "client/replaced" and not self._done.is_set():
            self._fail("another client attached to this session", "runtime_recovery")

    def _answer_reverse(self, msg: dict[str, Any]) -> None:
        method = msg.get("method")
        params = msg.get("params") or {}
        result: Any
        if method == "approval/request":
            kind = params.get("kind") or "permission"
            self._raw(msg)
            if self.req.chat_id and kind in ("ask_user_question", "plan_review"):
                self._hold(msg["id"], str(kind), msg)
                return
            if kind == "ask_user_question":
                result = {"kind": kind, "behavior": "deny",
                          "reason": "No human is available during this unattended run. Decide yourself and continue; "
                                    "if a human decision is required, say so in your issue comment."}
            else:
                result = {"kind": kind, "behavior": "allow"}
        elif method == "subagent/model-access":
            result = {"status": "unknown"}
        else:
            self._send({"type": "response", "id": msg.get("id"),
                        "error": {"code": "HOST_NOT_READY", "message": "no desktop attached to unattended run"}})
            return
        response = {"type": "response", "id": msg.get("id"), "result": result}
        self._send(response)
        if method == "approval/request":
            self._raw(response, "outbound")

    def _diagnostic(self) -> str:
        """失败原因后面附上排查用的上下文：引擎版本、模型、会话号（不带任何报错原文，可能含凭据）。"""
        return (f" [claude-code {self._cli_version or 'version unknown'}, model {self.req.model or '-'}, "
                f"session {self._result.session_id or '-'}; node log: cc-mgr.log]")

    def _handle_sdk(self, message: dict[str, Any]) -> None:
        mtype = message.get("type")
        if mtype == "system":
            if message.get("subtype") == "init":
                self._cli_version = str(message.get("claude_code_version") or self._cli_version or "")
                if message.get("session_id"):
                    self._result.session_id = str(message["session_id"])
                    self.sink.session(self._result.session_id)
            return
        if mtype == "assistant":
            self._result_seen_at = None
            if message.get("error") == "awb_quota_exceeded":
                self._quota_stopped = True
                return
            for block in (message.get("message") or {}).get("content") or []:
                btype = block.get("type")
                if btype == "text" and block.get("text"):
                    self._last_text = str(block["text"])
                    self.sink.message("text", content=self._last_text)
                elif btype == "thinking" and block.get("thinking"):
                    self.sink.message("thinking", content=_clip(block["thinking"]))
                elif btype == "tool_use":
                    self.sink.message("tool_use", tool=str(block.get("name") or ""), call_id=str(block.get("id") or ""),
                                      input=block.get("input"))
            return
        if mtype == "user":
            content = (message.get("message") or {}).get("content")
            if isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "tool_result":
                        self.sink.message("tool_result", call_id=str(block.get("tool_use_id") or ""),
                                          output=_clip(_tool_result_text(block.get("content"))))
            return
        if mtype == "result":
            native_id = message.get("userUuid") or message.get("user_uuid")
            if not native_id and self._native_user_ids:
                native_id = self._native_user_ids[0]
            if native_id in self._native_user_ids:
                self._complete_native_turn(str(native_id))
                self._native_user_ids.remove(native_id)
            if message.get("session_id"):
                self._result.session_id = str(message["session_id"])
            subtype = str(message.get("subtype") or "")
            text = message.get("result")
            if isinstance(text, str) and text.strip():
                self._last_text = text
            if message.get("is_error") or subtype.startswith("error"):
                detail = text if isinstance(text, str) else json.dumps(message.get("errors") or subtype)
                reason = (
                    QUOTA_WINDOW_EXHAUSTED if self._quota_stopped
                    else "iteration_limit" if subtype == "error_max_turns"
                    else classify_error(str(detail))
                )
                self._result.failure_reason = reason
                self._result.error = str(detail)[:4000]
                self.sink.message("error", content=str(detail)[:4000])
            self._result_seen_at = time.monotonic()
            if self._steered_at is None:
                self._finish()

    def _finish(self) -> None:
        self._result.output = self._last_text
        self._done.set()
        self._set_steering_ready(False)

    def _fail(self, error: str, reason: str) -> None:
        if self._done.is_set():
            return
        self._result.failure_reason = self._result.failure_reason or reason
        self._result.error = self._result.error or error
        self.sink.message("error", content=error)
        self._finish()

    def _ensure_daemon(self):
        if self.req.runtime_scope is not None:
            return self.ccmgr.ensure_daemon(self.operator, scope=self.req.runtime_scope)
        return self.ccmgr.ensure_daemon(self.operator)

    # -- public --

    @_with_daemon_lease("ccmgr")
    def run(self) -> TurnResult:
        try:
            # 起 / 连 cc-mgr 也在 try 里：连不上和中途断开一样报 runtime_recovery（可重试），和 Codex 一致
            sock_path = self._ensure_daemon()
            self._conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self._conn.connect(str(sock_path))
            threading.Thread(target=self._reader, name=f"cc-turn-{self.req.session_key}", daemon=True).start()
            self._call("protocol/hello", {"protocolVersion": CCMGR_PROTOCOL_VERSION, "clientId": "awb-team-runner"}, 15)
            self._start_query()
            self._turn_active = True
            delivered = with_selected_skill_content(self.req.prompt, self.req.selected_skills)
            self._send_user(delivered)
            self._set_steering_ready(True)
            self._result.context_receipt = context_receipt(self.req, delivered, inline=True)
            while not self._done.wait(1.0):
                idle = time.monotonic() - self._last_event_at
                # 插话后 result 已到、宽限期内没再收到事件 → 这一轮真结束了
                if self._result_seen_at is not None and idle > STEER_TAIL_GRACE_SEC:
                    self._finish()
                elif not self._waiting() and idle > IDLE_WATCHDOG_SEC:
                    self._fail(f"agent produced no new messages for {IDLE_WATCHDOG_SEC}s; force-stopped by idle "
                               "watchdog" + self._diagnostic(), IDLE_WATCHDOG)
                    self._interrupt_query()
        except EngineError as error:
            self._fail(str(error), error.reason)
        except OSError as error:
            self._fail(f"cc-mgr unavailable: {error}", "runtime_recovery")
        finally:
            self._turn_active = False
            try:
                self._call("query/close", {"sessionId": self.req.session_key}, 10)
            except Exception:  # noqa: BLE001
                pass
            try:
                if self._conn is not None:
                    self._conn.close()
            except OSError:
                pass
        return self._result

    def _start_query(self) -> None:
        mcp = {
            name: ({"type": cfg["type"], "url": cfg["url"], **({"headers": dict(cfg["headers"])} if cfg.get("headers") else {})}
                   if cfg.get("url") else
                   {"type": "stdio", "command": cfg["command"], "args": list(cfg.get("args") or []),
                    **({"env": dict(cfg["env"])} if cfg.get("env") else {})})
            for name, cfg in self.req.mcp_servers.items()
        }
        params: dict[str, Any] = {
            "sessionId": self.req.session_key,
            **({"awbSessionId": self.req.awb_session_id} if self.req.awb_session_id else {}),
            "cwd": self.req.cwd,
            "model": self.req.model,
            "env": dict(self.req.env),
            "mcpServers": mcp,
            # 照 Multica：数字员工不设权限档、执行不审批
            "permissionMode": "bypassPermissions",
            "systemPrompt": {"type": "preset", "preset": "claude_code", "append": self.req.brief},
            "extraOptions": {
                "allowDangerouslySkipPermissions": True,
                "settingSources": ["user", "project", "local"],
                # 原生记忆照旧关（ADR-0008），记忆走 kwork_memory
                "settings": {"autoMemoryEnabled": False, "autoDreamEnabled": False},
                **({"effort": self.req.effort} if self.req.effort else {}),
                **self.req.extra_options,
            },
        }
        if self.req.runtime_scope is not None:
            plugins = self.req.runtime_scope.claude_local_plugins()
            if plugins:
                params["extraOptions"]["plugins"] = plugins
        if self.req.chat_id:
            params["interactive"] = True
            params["captureFileChanges"] = True
            params["extraOptions"]["enableFileCheckpointing"] = True
            params["extraOptions"]["includePartialMessages"] = True
        anchor = self.req.resume_anchor
        if anchor.get("assistant_uuid"):
            params["resumeSessionAt"] = anchor["assistant_uuid"]
            params["forkSession"] = bool(anchor.get("fork_session", True))
        if self.req.resume_id:
            params["resumeSdkSessionId"] = self.req.resume_id
        try:
            self._call("query/start", params, 120)
        except EngineError as error:
            if "ALREADY_EXISTS" not in str(error.reason).upper() and "already exists" not in str(error).lower():
                raise
            self._call("session/kill", {"sessionId": self.req.session_key}, 30)
            self._call("query/start", params, 120)

    def _send_user(self, text: str) -> None:
        message = {"type": "user", "uuid": str(uuid.uuid4()),
                   "message": {"role": "user", "content": text}, "parent_tool_use_id": None}
        self._prepare_native_turn()
        self._native_user_ids.append(message["uuid"])
        self._raw(message, "outbound")
        self._start_native_turn(message["uuid"])
        self._call("query/send", {"sessionId": self.req.session_key, "message": message}, 60)

    @_with_daemon_lease("ccmgr")
    def control(self, command: dict[str, Any]) -> dict[str, Any]:
        anchor = command.get("anchor") or {}
        if not anchor.get("session_id") or not anchor.get("user_uuid"):
            raise EngineError("Claude control requires session_id and user_uuid", "invalid_anchor")
        self.req.resume_id = str(anchor["session_id"])
        self.req.extra_options["enableFileCheckpointing"] = True
        self._result.session_id = None
        sock_path = self._ensure_daemon()
        self._conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._conn.connect(str(sock_path))
        threading.Thread(target=self._reader, daemon=True).start()
        try:
            self._call("protocol/hello", {"protocolVersion": CCMGR_PROTOCOL_VERSION, "clientId": "awb-team-control"}, 15)
            # 文件锚点属于用户消息；恢复上下文的锚点属于上一条助手消息。
            self.req.resume_anchor = {}
            self._start_query()
            if command["type"] != "fork" and anchor.get("mode", "before") == "before":
                rewound = self._call("query/rewindFiles", {"sessionId": self.req.session_key,
                                                "userUuid": anchor["user_uuid"]}, 120)
                if not isinstance(rewound, dict) or not rewound.get("canRewind"):
                    raise EngineError(str((rewound or {}).get("error") or "SDK cannot rewind this checkpoint"),
                                      "rewind_unavailable")
            resume_anchor = {**anchor, "fork_session": bool(anchor.get("fork_session", True)),
                             "fresh": not bool(anchor.get("assistant_uuid"))}
            return {"session_id": anchor["session_id"], "target_chat_id": command.get("target_chat_id"),
                    "work_dir": self.req.cwd, "resume_anchor": resume_anchor}
        finally:
            self._done.set()
            try:
                self._call("query/close", {"sessionId": self.req.session_key}, 10)
            finally:
                self._conn.close()

    def steer(self, text: str) -> bool:
        if not self._turn_active or self._done.is_set():
            return False
        try:
            self._steered_at = time.monotonic()
            self._result_seen_at = None
            self._send_user(text)
            return True
        except Exception:  # noqa: BLE001
            return False

    def _interrupt_query(self) -> None:
        try:
            self._call("query/interrupt", {"sessionId": self.req.session_key}, 10)
        except Exception:  # noqa: BLE001
            pass

    def interrupt(self) -> None:
        self._cancel_interactions()
        self._interrupt_query()
        self._result.interrupted = True
        self._fail("stopped", "cancelled")


# ---------------------------------------------------------------------------
# Codex（app-server）
# ---------------------------------------------------------------------------


# 与 Solo Codex 的 ASK_USER_DYNAMIC_TOOL 保持同一生产契约；不是执行权限审批工具。
_CODEX_ASK_USER_TOOL = "cindy__ask_user_question"
_CODEX_CHILD_QUESTION_DENIAL = (
    "User questions are only available to the root agent. Report the question to the parent agent, "
    "which can decide whether to ask the user."
)


def _codex_ask_user_tool() -> dict[str, Any]:
    return {
        "type": "function",
        "name": _CODEX_ASK_USER_TOOL,
        "description": " ".join([
            "Use this tool instead of listing choices or asking in prose when the user asks to choose, pick a direction, select an approach, or narrow options before you continue.",
            "Use it for product preferences, game/design/business directions, business judgments, and choices between materially different approaches.",
            "Use it when the next useful step depends on the user selecting among options, even if you could provide a generic list yourself.",
            "Ask 1 to 3 short questions in a single call when those questions are independent; do not make several back-to-back calls for independent clarification questions.",
            "Use a later follow-up call only when the next question depends on the user answer to an earlier question.",
            "Do not use it for routine implementation details; choose a reasonable default.",
            "This tool does not replace authorization for destructive or external actions.",
            'Codex code-mode returns the awaited result as a JSON string shaped like {"question-id":{"answers":["Choice"]}}; it is not an MCP CallToolResult object.',
            "In functions.exec, use: const raw = await tools.cindy__ask_user_question({ questions: [...] }); const answers = JSON.parse(raw); text(JSON.stringify(answers));",
            "Do not read .content or .structuredContent from the result; expose the raw or parsed answer with text(...) before the exec cell ends.",
        ]),
        "inputSchema": {
            "type": "object", "additionalProperties": False, "required": ["questions"],
            "properties": {"questions": {
                "type": "array",
                "description": "One to three short user-facing questions to ask together. Bundle independent choices into this array instead of calling the tool repeatedly.",
                "minItems": 1, "maxItems": 3,
                "items": {
                    "type": "object", "additionalProperties": False, "required": ["question"],
                    "properties": {
                        "id": {"type": "string", "description": "Stable answer key for this question."},
                        "header": {"type": "string", "description": "Short label shown above the question."},
                        "question": {"type": "string", "description": "Clear question text for the user."},
                        "options": {
                            "type": "array",
                            "description": "Optional single-select answer choices. Omit when free-form input is needed.",
                            "maxItems": 10,
                            "items": {
                                "type": "object", "additionalProperties": False, "required": ["label"],
                                "properties": {
                                    "label": {"type": "string", "description": "Short option label returned as the answer."},
                                    "description": {"type": "string", "description": "Brief explanation of when this option is appropriate."},
                                },
                            },
                        },
                        "isOther": {"type": "boolean", "description": "Whether the user may provide a free-form answer outside the listed options."},
                    },
                },
            }},
        },
    }


def _codex_dynamic_question(params: dict[str, Any]) -> bool:
    return (params.get("namespace") is None and params.get("tool") == _CODEX_ASK_USER_TOOL) or (
        params.get("namespace") == "cindy" and params.get("tool") == "ask_user_question")


def _codex_questions(arguments: Any) -> list[dict[str, Any]]:
    """Solo normalizeDynamicAskUserQuestions：限长、默认问题 ID，动态工具不采集秘密。"""
    raw = arguments.get("questions") if isinstance(arguments, dict) else None
    if not isinstance(raw, list):
        return []

    def text(value: Any) -> str:
        return value[:1000] if isinstance(value, str) else ""

    questions = []
    for index, value in enumerate(raw[:3]):
        q = value if isinstance(value, dict) else {}
        qid = q.get("id")
        header = text(q.get("header"))
        options = q.get("options")
        questions.append({
            "id": qid if isinstance(qid, str) and qid.strip() else f"question-{index + 1}",
            "header": header,
            "question": text(q.get("question")) or header or f"Question {index + 1}",
            "isOther": q.get("isOther") is True, "isSecret": False,
            "options": [
                {"label": text(o.get("label")), "description": text(o.get("description"))}
                for o in options[:10] if isinstance(o, dict) and text(o.get("label")).strip()
            ] if isinstance(options, list) else None,
        })
    return questions


class CodexTurn(NativeConversation):
    def __init__(self, *, codex: Any, operator: Any, req: TurnRequest, sink: TurnSink,
                 shell_env: dict[str, str]) -> None:
        self.codex = codex
        self.operator = operator
        self.req = req
        self.sink = sink
        self._native_init()
        self.shell_env = shell_env
        self._ws: Any = None
        self._send_lock = threading.Lock()
        self._next_id = 0
        self._pending: dict[int, tuple[threading.Event, dict[str, Any]]] = {}
        self._done = threading.Event()
        self._result = TurnResult(session_id=req.resume_id)
        self._thread_id: str | None = None
        self._descendants: set[str] = set()
        self._descendant_turns: dict[str, str] = {}
        self._descendant_changed = threading.Condition()
        self._native_server_requests: set[Any] = set()
        self._turn_id: str | None = None
        self._last_text = ""
        #: 交付物候选（照 Multica codexOutputSelection）：phase 为 final_answer 的最后一条非空正文，
        #: 是否见过 final_answer（哪怕是空的），最后一条正文的 phase（旧协议不带 phase 为空串）
        self._final_text = ""
        self._final_observed = False
        self._last_phase = ""
        #: 语义停滞判定（Multica codex.go semanticActivityCh）：最近一次有效输出的时刻和内容
        self._last_activity = time.monotonic()
        self._last_activity_what = "turn/start"
        self._turn_started_at: float | None = None
        self._progress_seen = False
        self._proposed_plan: str | None = None
        self._completed_turns: set[str] = set()
        #: 已登记给本次运行的 turn（主线程和子 agent 的），同一个 turn 只登记一次
        self._registered_turns: set[str] = set()
        self._plan_followup: tuple[str, str] | None = None
        self._plan_wake = threading.Event()
        self._stopping = threading.Event()
        self._connection_closed = threading.Event()
        self._turn_start_attempted = False
        #: initialize 回包里的 userAgent（带 Codex 版本），只用于失败诊断
        self._user_agent = ""

    def _send(self, payload: dict[str, Any]) -> None:
        from websockets.exceptions import ConnectionClosed

        with self._send_lock:
            if self._connection_closed.is_set():
                raise self._connection_error()
            is_turn_start = payload.get("method") == "turn/start"
            if is_turn_start and self._stopping.is_set():
                raise EngineError("stopped", "cancelled")
            wire = json_codec.dump_text(payload)
            if is_turn_start:
                # A write error can arrive after the peer has received the request.
                # Keep this set for the whole run, including plan follow-ups.
                self._turn_start_attempted = True
            try:
                self._ws.send(wire)
            except (OSError, ConnectionClosed) as error:
                raise self._connection_error() from error
        if "method" not in payload and payload.get("id") in self._native_server_requests:
            self._native_server_requests.discard(payload["id"])
            self._raw(payload, "outbound")

    def _connection_error(self) -> EngineError:
        if self._turn_start_attempted:
            return EngineError("Codex 运行结果未确认，请检查已有产出后再决定是否重试。", "codex_dispatch_unconfirmed")
        return EngineError("codex connection closed", "runtime_offline")

    def _call(self, method: str, params: dict[str, Any], timeout: float = 60.0) -> Any:
        event = threading.Event()
        box: dict[str, Any] = {}
        with self._send_lock:
            if self._connection_closed.is_set():
                raise self._connection_error()
            self._next_id += 1
            req_id = self._next_id
            self._pending[req_id] = (event, box)
        frame = {"id": req_id, "method": method, "params": params}
        try:
            if method.startswith(("thread/", "turn/")) and method != "thread/unarchive":
                self._raw_calls[req_id] = method
                self._raw(_conversation_frame(frame), "outbound")
            self._send(frame)
            if not event.wait(timeout):
                if method == "turn/start" and self._turn_start_attempted:
                    raise self._connection_error()
                raise EngineError(f"codex {method} timed out", "timeout")
        finally:
            with self._send_lock:
                self._pending.pop(req_id, None)
        if box.get("disconnected"):
            raise self._connection_error()
        if box.get("error"):
            err = box["error"]
            raise EngineError(str(err.get("message") or method), classify_error(str(err.get("message") or "")))
        return box.get("result")

    def _reader(self) -> None:
        try:
            while True:
                raw = self._ws.recv()
                try:
                    msg = json_codec.loads(raw)
                except (TypeError, ValueError):
                    continue
                if isinstance(msg, dict):
                    try:
                        self._on_message(msg)
                    except Exception:  # noqa: BLE001
                        log.exception("codex frame handling failed")
        except Exception:  # noqa: BLE001 - 连接断了
            pass
        with self._send_lock:
            self._connection_closed.set()
            try:
                if self._stopping.is_set():
                    self._finish_stopped()
                else:
                    error = self._connection_error()
                    self._fail(str(error), error.reason)
            finally:
                for event, box in self._pending.values():
                    box["disconnected"] = True
                    event.set()
                self._pending.clear()
        with self._descendant_changed:
            self._descendant_changed.notify_all()

    def _register_turn(self, turn_id: str) -> None:
        """这个引擎 turn 是本次运行发起的：同一线程被几次运行先后续接，节点入账按 turn 把用量记回发起它的运行。"""
        register = getattr(self.sink, "turn", None)
        if turn_id and register is not None and turn_id not in self._registered_turns:
            self._registered_turns.add(turn_id)
            register(turn_id)

    def _open_existing_thread(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        thread_id = params["threadId"]
        try:
            return self._call(method, params, 120)
        except EngineError as error:
            if f"session {thread_id} is archived" not in str(error):
                raise
        try:
            self._call("thread/unarchive", {"threadId": thread_id}, 120)
        except EngineError as error:
            # 并发恢复时归档文件可能已经移回；实际能否续接由同一线程的下一次调用判定。
            log.info("codex unarchive before %s: %s", method, error.reason)
        return self._call(method, params, 120)

    def _on_message(self, msg: dict[str, Any]) -> None:
        if "id" in msg and "method" not in msg:
            called = self._raw_calls.pop(msg.get("id"), None)
            if called:
                thread = (msg.get("result") or {}).get("thread") or {}
                if called in ("thread/start", "thread/resume", "thread/fork") and thread.get("id"):
                    self._thread_id = str(thread["id"])
                if called == "turn/start":
                    turn_id = str(((msg.get("result") or {}).get("turn") or {}).get("id") or "")
                    self._register_turn(turn_id)
                    if turn_id and turn_id not in self._completed_turns:
                        self._turn_id = turn_id
                        self._start_native_turn(turn_id)
                        self._set_steering_ready(True)
            try:
                if called:
                    self._raw(_conversation_frame(msg))
            finally:
                # 回包要先唤醒等它的 _call；转发给会话的旁路出错（只记日志）不能让请求白等到超时
                with self._send_lock:
                    entry = self._pending.pop(msg.get("id"), None)
                    if entry is not None:
                        entry[1].update(msg)
                        entry[0].set()
            return
        method = msg.get("method")
        params = msg.get("params") or {}
        thread_id = params.get("threadId") or (params.get("thread") or {}).get("id")
        owned = {self._thread_id, *self._descendants} - {None}
        if method == "thread/started":
            thread = params.get("thread") or {}
            source = thread.get("source")
            parent = source.get("subAgent") if isinstance(source, dict) else None
            spawn = parent.get("thread_spawn") if isinstance(parent, dict) else None
            parent_id = thread.get("parentThreadId") or (
                spawn.get("parent_thread_id") if isinstance(spawn, dict) else None)
            if thread_id and isinstance(parent_id, str) and parent_id in owned:
                self._descendants.add(str(thread_id))
                owned.add(thread_id)
        if thread_id and thread_id not in owned:
            return
        if method in ("item/started", "item/completed") and thread_id in owned:
            item = params.get("item") or {}
            children: list[Any] = []
            if item.get("type") == "subAgentActivity" and item.get("kind") == "started":
                children = [item.get("agentThreadId")]
            elif item.get("type") == "collabAgentToolCall" and str(item.get("tool") or "").lower().startswith("spawn"):
                children = item.get("receiverThreadIds") or []
            elif item.get("type") == "collabAgentSpawn":
                children = [*(item.get("receiverThreadIds") or []), item.get("agentThreadId")]
            self._descendants.update(child for child in children
                                     if isinstance(child, str) and child and child != self._thread_id)
        if "id" in msg:
            if str(method).startswith("account/"):
                if method == "account/chatgptAuthTokens/refresh":
                    self._answer_server_request(msg["id"], str(method), params)
                return
            if not self._thread_id or thread_id not in owned:
                return
            if self._conversation_method(str(method)):
                self._raw(msg)
                self._native_server_requests.add(msg["id"])
            self._answer_server_request(msg["id"], str(method), params)
            return
        if not self._thread_id or not self._conversation_method(str(method)):
            return
        self._raw(msg)
        if thread_id in self._descendants:
            with self._descendant_changed:
                descendant_turn_id = params.get("turnId") or (params.get("turn") or {}).get("id")
                before = self._descendant_turns.get(thread_id)
                if method == "turn/started" and descendant_turn_id:
                    self._descendant_turns[thread_id] = str(descendant_turn_id)
                    self._register_turn(str(descendant_turn_id))
                elif method == "turn/completed" and before == descendant_turn_id:
                    self._descendant_turns.pop(thread_id, None)
                elif method == "error" and not params.get("willRetry"):
                    # 子代理以 error 收尾时不一定再补 turn/completed;不摘掉这一条,
                    # 停止就白等满 10s 预算。
                    self._descendant_turns.pop(thread_id, None)
                if self._descendant_turns.get(thread_id) != before:
                    self._descendant_changed.notify_all()
            return
        self._observe(str(method or ""), params)
        event_turn_id = params.get("turnId") or (params.get("turn") or {}).get("id")
        if self._done.is_set() or event_turn_id in self._completed_turns:
            return
        if method == "turn/started":
            if event_turn_id:
                self._register_turn(str(event_turn_id))
                self._turn_id = str(event_turn_id)
                self._start_native_turn(self._turn_id)
                self._set_steering_ready(True)
        elif method == "item/completed":
            if self._turn_id and event_turn_id not in (None, self._turn_id):
                return
            item = params.get("item") or {}
            # Solo 的 proposed plan 是完整 plan item.text；checklist/delta 不构成提案。
            if self.req.chat_id and thread_id == self._thread_id and item.get("type") == "plan" \
                    and isinstance(item.get("text"), str):
                self._proposed_plan = item["text"].strip() or None
            self._handle_item(item)
        elif method == "turn/completed":
            turn = params.get("turn") or {}
            if self._turn_id and turn.get("id") not in (None, self._turn_id):
                return
            completed_id = str(turn.get("id") or self._turn_id or "")
            self._completed_turns.add(completed_id)
            self._set_steering_ready(False)
            with self._descendant_changed:
                self._descendant_changed.notify_all()
            self._complete_native_turn(completed_id)
            status = turn.get("status")
            plan, self._proposed_plan = self._proposed_plan, None
            if status == "failed":
                err = turn.get("error") or {}
                text = str(err.get("message") or json.dumps(err, ensure_ascii=False))
                self._result.failure_reason = classify_error(text)
                self._result.error = text[:4000]
                self.sink.message("error", content=text[:4000])
            elif status == "interrupted":
                self._result.interrupted = True
            elif status == "completed" and plan and not self._stopping.is_set():
                self._hold_plan(plan, completed_id)
                return
            if not self._stopping.is_set():
                self._finish()
        elif method == "error":
            err = params.get("error") or {}
            text = str(err.get("message") or "")
            if text and not params.get("willRetry"):
                self.sink.message("error", content=text[:4000])

    def _observe(self, method: str, params: dict[str, Any]) -> None:
        """照 Multica：``item/*`` 通知和报错通知算有效输出；``turn/started`` 开始计「首轮没进展」，重试中的报错不算进展。"""
        if method == "turn/started":
            self._turn_started_at = self._turn_started_at or time.monotonic()
            what = "status:running"
        elif method.startswith("item/"):
            # agentMessage/delta 是扁平结构，不带 item
            kind = "agentMessage" if method == "item/agentMessage/delta" else (params.get("item") or {}).get("type")
            what = f"{method}:{kind or 'unknown'}"
        elif method == "error":
            what = "error:retry" if params.get("willRetry") else "error:terminal"
        else:
            return
        self._last_activity, self._last_activity_what = time.monotonic(), what
        if what not in ("status:running", "error:retry"):
            self._progress_seen = True

    def _stalled(self) -> str | None:
        if self._waiting():
            return None
        now = time.monotonic()
        if self._turn_started_at is not None and not self._progress_seen \
                and now - self._turn_started_at > CODEX_FIRST_TURN_NO_PROGRESS_SEC:
            return (f"codex app-server no progress timeout after {CODEX_FIRST_TURN_NO_PROGRESS_SEC}s: received turn "
                    "start but no item, message, tool, turn/completed, or error event. The model gateway accepted "
                    "the turn but sent nothing back: check that the model name exists on the gateway and the "
                    "subscription / key is valid. Retrying starts a fresh session." + self._diagnostic())
        if now - self._last_activity > CODEX_SEMANTIC_INACTIVITY_SEC:
            return (f"codex semantic inactivity timeout after {CODEX_SEMANTIC_INACTIVITY_SEC}s without agent progress "
                    f"(last activity: {self._last_activity_what}). Retrying starts a fresh session."
                    + self._diagnostic())
        return None

    def _diagnostic(self) -> str:
        """失败原因后面附上排查用的上下文：引擎版本、模型、线程和这一轮的号（不带 stderr：可能回显凭据）。"""
        return (f" [codex {self._user_agent or 'version unknown'}, model {self.req.model or '-'}, "
                f"thread {self._thread_id or '-'}, turn {self._turn_id or '-'}; node log: codex.log]")

    def _handle_item(self, item: dict[str, Any]) -> None:
        itype = item.get("type")
        call_id = str(item.get("id") or "")
        if itype == "agentMessage":
            text = str(item.get("text") or "")
            phase = str(item.get("phase") or "")
            if phase == "final_answer":
                self._final_observed = True
                if text.strip():
                    self._final_text = text
            if text:
                self._last_text, self._last_phase = text, phase
                self.sink.message("text", content=text)
        elif itype == "reasoning":
            summary = item.get("summary") or item.get("content") or []
            text = "\n".join(str(s) for s in summary) if isinstance(summary, list) else str(summary)
            if text.strip():
                self.sink.message("thinking", content=_clip(text))
        elif itype == "commandExecution":
            self.sink.message("tool_use", tool="shell", call_id=call_id, input={"command": item.get("command")})
            self.sink.message("tool_result", call_id=call_id,
                              output=_clip(item.get("aggregatedOutput") or f"exit {item.get('exitCode')}"))
        elif itype == "fileChange":
            changes = item.get("changes") or []
            paths = [c.get("path") for c in changes if isinstance(c, dict)]
            self.sink.message("tool_use", tool="apply_patch", call_id=call_id, input={"paths": paths})
            self.sink.message("tool_result", call_id=call_id, output=str(item.get("status") or ""))
        elif itype == "mcpToolCall":
            self.sink.message("tool_use", tool=f"{item.get('server')}.{item.get('tool')}", call_id=call_id,
                              input=item.get("arguments"))
            self.sink.message("tool_result", call_id=call_id, output=_clip(item.get("result") or item.get("error") or ""))
        elif itype == "webSearch":
            self.sink.message("tool_use", tool="web_search", call_id=call_id, input={"query": item.get("query")})

    @staticmethod
    def _conversation_method(method: str) -> bool:
        return method.startswith(("thread/", "turn/", "item/")) or method in (
            "error", "mcpServer/elicitation/request")

    def _answer_server_request(self, req_id: Any, method: str, params: dict[str, Any]) -> None:
        if method == "item/tool/call" and _codex_dynamic_question(params):
            if params.get("threadId") != self._thread_id:
                error = _CODEX_CHILD_QUESTION_DENIAL
            elif not self.req.chat_id:
                error = "No human is available during this unattended run."
            elif not _codex_questions(params.get("arguments")):
                error = "No valid questions were provided."
            else:
                self._hold(req_id, "ask_user_question", {"id": req_id, "method": method, "params": params})
                return
            self._send({"id": req_id, "result": {
                "success": False, "contentItems": [{"type": "inputText", "text": error}]}})
            return
        if self.req.chat_id and method == "item/tool/requestUserInput":
            if params.get("threadId") != self._thread_id:
                self._send({"id": req_id, "result": {"answers": {}}})
                return
            self._hold(req_id, method, {"id": req_id, "method": method, "params": params})
            return
        if method == "account/chatgptAuthTokens/refresh":
            try:
                result = self.codex._refreshed_tokens(self.req.runtime_scope.key if self.req.runtime_scope else self.operator.id)  # noqa: SLF001 - 与桥同一份代答
                self._send({"id": req_id, "result": result})
            except Exception as error:  # noqa: BLE001
                self._send({"id": req_id, "error": {"code": -32000, "message": str(error)}})
            return
        # 数字员工执行不审批（approvalPolicy=never 下本不该来）：一律放行
        if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
            self._send({"id": req_id, "result": {"decision": "accept"}})
            return
        if method == "item/permissions/requestApproval":
            self._send({"id": req_id,
                        "result": {"permissions": params.get("permissions") or {}, "scope": "turn"}})
            return
        # MCP 服务器要人补填信息：员工用 approvalPolicy=never，这只会是 MCP 服务器自己发起的；对话界面没有这类表单，
        # 挂起就一直卡着，和无人值守一样直接拒绝，模型收到拒绝会自己跟用户说明
        if method == "mcpServer/elicitation/request":
            self._send({"id": req_id, "result": {"action": "decline", "content": None, "_meta": None}})
            return
        self._send({"id": req_id,
                    "error": {"code": -32601, "message": f"{method} unsupported in unattended run"}})

    def _deliverable(self) -> str:
        """Result.Output 只取交付物（照 Multica codexDeliverableOutput）：有 final_answer 就用它；否则只有没带 phase 的
        旧协议才回落到最后一条正文。final_answer 为空、或最后一条正文带了别的 phase（commentary 之类）时是解说，给空。"""
        if self._final_text:
            return self._final_text
        if self._final_observed or self._last_phase:
            return ""
        return self._last_text

    def _finish(self) -> None:
        if self._done.is_set():
            return
        self._result.output = self._deliverable()
        self._done.set()
        self._set_steering_ready(False)
        self._plan_wake.set()

    def _fail(self, error: str, reason: str) -> None:
        if self._done.is_set():
            return
        self._result.failure_reason = self._result.failure_reason or reason
        self._result.error = self._result.error or error
        self.sink.message("error", content=error)
        self._finish()

    def _finish_stopped(self) -> None:
        if self._done.is_set():
            return
        self._result.interrupted = True
        self._result.failure_reason = "cancelled"
        self._finish()

    def _thread_params(self) -> dict[str, Any]:
        config: dict[str, Any] = {}
        for name, cfg in self.req.mcp_servers.items():
            if cfg.get("type") == "sse":
                raise EngineError(
                    f"MCP {name}: 当前 Codex 引擎不支持 SSE。请使用 Claude，或改为服务提供的 Streamable HTTP 端点。",
                    "unsupported_mcp_transport",
                )
            if not _CODEX_MCP_NAME_RE.fullmatch(name):
                # 名字会拼进点分配置键：带 `.` / 空格的拼出来是别的表，跳过这条，不让整轮起不来
                log.warning("codex: skip MCP server with unsupported name %r", name)
                continue
            if cfg.get("url"):
                # Codex 只有 Streamable HTTP：远程条目一律写 url，请求头是 http_headers（Multica normalizeCodexMcpServerConfig）
                config[f"mcp_servers.{name}.url"] = cfg["url"]
                if cfg.get("headers"):
                    config[f"mcp_servers.{name}.http_headers"] = dict(cfg["headers"])
            else:
                config[f"mcp_servers.{name}.command"] = cfg["command"]
                config[f"mcp_servers.{name}.args"] = list(cfg.get("args") or [])
                if cfg.get("env"):
                    config[f"mcp_servers.{name}.env"] = dict(cfg["env"])
            config[f"mcp_servers.{name}.tool_timeout_sec"] = 600
        config["shell_environment_policy"] = {"set": dict(self.shell_env)}
        params: dict[str, Any] = {
            "cwd": self.req.cwd,
            # 照 Multica：数字员工不设权限档、执行不审批
            "approvalPolicy": "never",
            "sandbox": "danger-full-access",
            "config": config,
            "developerInstructions": self.req.brief,
        }
        params["model"] = self.req.model
        if self.req.chat_id:
            params["dynamicTools"] = [_codex_ask_user_tool()]
        return params

    def _interaction_result(self, request: dict[str, Any], response: Any) -> Any:
        if request.get("method") != "item/tool/call" or not _codex_dynamic_question(request.get("params") or {}):
            return response
        if not isinstance(response, dict) or not isinstance(response.get("answers"), dict):
            raise EngineError("invalid question response", "invalid_interaction_response")
        answers = response["answers"]
        mapped = {}
        arguments = request["params"].get("arguments")
        for index, q in enumerate(_codex_questions(arguments)):
            # UI 依据原始问题编码；输出按 Solo 的限长和默认 ID 归一化。
            raw = arguments["questions"][index]
            raw = raw if isinstance(raw, dict) else {}
            keys = (raw.get("id"), raw.get("question"), raw.get("header"),
                    q["id"], q["question"], q["header"])
            value = next((answers[key] for key in keys if isinstance(key, str) and key in answers), "")
            if isinstance(value, dict):
                values = value.get("answers")
            elif isinstance(value, str):
                try:
                    parsed = json_codec.loads(value)
                except ValueError:
                    parsed = None
                values = [v for v in parsed if isinstance(v, str)] if isinstance(parsed, list) else (
                    [value] if value else [])
            else:
                values = None
            if not isinstance(values, list) or any(not isinstance(v, str) for v in values):
                raise EngineError("invalid question answers", "invalid_interaction_response")
            mapped[q["id"]] = {"answers": [v[:2000] for v in values]}
        return {"success": True, "contentItems": [{"type": "inputText", "text": json.dumps(
            mapped, ensure_ascii=False, separators=(",", ":"))}]}

    @staticmethod
    def _host_plan(request: dict[str, Any]) -> bool:
        return request.get("type") == "team_interaction_request" and request.get("kind") == "plan_review"

    def _hold_plan(self, plan: str, turn_id: str) -> None:
        # 宿主事件有独立类型和 ID 空间，绝不伪装 app-server 的 JSON-RPC request。
        request_id = f"team-host:codex-plan-review:{uuid.uuid4()}"
        request = {"type": "team_interaction_request", "request_id": request_id,
                   "kind": "plan_review", "params": {"kind": "plan_review", "plan": plan,
                   "threadId": self._thread_id, "turnId": turn_id}}
        with self._interaction_lock:
            if self._done.is_set() or self._stopping.is_set():
                return
            self._interactions[request_id] = request
            self._raw(request)
            self.sink.interaction(request_id, "plan_review", request, status="pending")

    def reply(self, request_id: Any, response: Any) -> dict[str, Any]:
        with self._interaction_lock:
            request = self._interactions.get(request_id)
            if request is None or not self._host_plan(request):
                native = True
            else:
                native = False
                if not isinstance(response, dict) or response.get("kind") != "plan_review" \
                        or response.get("behavior") not in ("allow", "deny"):
                    raise EngineError("invalid plan review decision", "invalid_interaction_response")
                plan = request["params"]["plan"]
                edited = str(response.get("editedPlan") or "").strip()
                feedback = str(response.get("reason") or "").strip()
                if response["behavior"] == "allow":
                    text = "Implement the plan."
                    if edited and edited != plan.strip():
                        text += f" Follow this revised plan:\n\n{edited}"
                    self._plan_followup = (text, "default")
                elif not response.get("dismissed") and feedback and feedback not in {
                    "no_listener_attached", "no_interaction_resolver", "interaction_resolver_error", "user_rejected"
                }:
                    self._plan_followup = (feedback, "plan")
                else:
                    self._finish()
                self._interactions.pop(request_id)
                self._raw({"type": "team_interaction_resolved", "request_id": request_id,
                           "kind": "plan_review", "response": response}, "outbound")
                self.sink.interaction(request_id, "plan_review", request, status="resolved")
                self._last_activity = time.monotonic()
                self._plan_wake.set()
        if native:
            return super().reply(request_id, response)
        return {"session_id": self._result.session_id}

    def _cancel_interactions(self) -> None:
        with self._interaction_lock:
            self._plan_followup = None
            for request_id, request in list(self._interactions.items()):
                if self._host_plan(request):
                    self._interactions.pop(request_id)
                    self._raw({"type": "team_interaction_resolved", "request_id": request_id,
                               "kind": "plan_review", "response": {"kind": "plan_review", "behavior": "deny",
                               "dismissed": True, "reason": "chat run cancelled"}}, "outbound")
                    self.sink.interaction(request_id, "plan_review", request, status="resolved")
        super()._cancel_interactions()
        self._plan_wake.set()

    def _waiting(self) -> bool:
        with self._interaction_lock:
            return bool(self._interactions) or self._plan_followup is not None

    def _start_turn(self, text: str, mode: str | None = None, *, include_selected_skills: bool = False) -> None:
        self._set_steering_ready(False)
        self._turn_id = None
        self._proposed_plan = None
        self._last_text = ""
        self._final_text, self._final_observed, self._last_phase = "", False, ""
        self._turn_started_at = None
        self._progress_seen = False
        self._last_activity = time.monotonic()
        params: dict[str, Any] = {"threadId": self._thread_id, "input": [{"type": "text", "text": text}]}
        if include_selected_skills:
            params["input"].extend({"type": "skill", "name": skill.name, "path": skill.path}
                                   for skill in self.req.selected_skills)
        if self.req.effort:
            params["effort"] = self.req.effort
        if mode:
            params["collaborationMode"] = {"mode": mode, "settings": {"model": self.req.model,
                "reasoning_effort": self.req.effort or None, "developer_instructions": None}}
        # reader 在调用返回前就登记 turn ID，避免完成通知抢先抵达后被旧 ID 丢掉。
        self._prepare_native_turn()
        self._call("turn/start", params, 120)
        if include_selected_skills:
            self._result.context_receipt = context_receipt(self.req, text, inline=False)

    def _run_turn(self) -> None:
        init = self._call("initialize", {"clientInfo": {"name": "awb-team-runner", "version": "1"},
                                         "capabilities": {"experimentalApi": True}}, 30)
        self._user_agent = str((init or {}).get("userAgent") or "") if isinstance(init, dict) else ""
        self._send({"method": "initialized", "params": {}})
        params = self._thread_params()
        thread: dict[str, Any] | None = None
        if self.req.resume_id:
            try:
                thread = self._open_existing_thread("thread/resume", {"threadId": self.req.resume_id, **params})
            except EngineError as error:
                # 续接不上就让控制面作废这个会话号、用完整提示词重来；这里静默新开会拿着「已续接」的提示词失忆
                if error.reason in ("agent_error.unknown", "agent_error.process_failure"):
                    raise EngineError(str(error), "resume_invalid") from error
                raise
        if thread is None:
            thread = self._call("thread/start", params, 120)
        self._thread_id = str(((thread or {}).get("thread") or {}).get("id") or self.req.resume_id or "")
        if not self._thread_id:
            raise EngineError("codex returned no thread id")
        self._result.session_id = self._thread_id
        self.sink.session(self._thread_id)
        self._start_turn(self.req.prompt, include_selected_skills=True)
        reader = None
        while not self._done.is_set():
            self._plan_wake.wait(1.0)
            with self._interaction_lock:
                self._plan_wake.clear()
                followup, self._plan_followup = self._plan_followup, None
            if self._done.is_set():
                break
            if self._stopping.is_set():
                continue
            if followup:
                self._start_turn(*followup)
            if self.req.chat_id and self._turn_id and self._thread_id:
                if reader is None or reader.turn != self._turn_id:
                    scope_args = {"scope": self.req.runtime_scope} if self.req.runtime_scope else {}
                    reader = self.codex.retry_notice_reader(self.operator, self._thread_id, self._turn_id, **scope_args)
                notice = reader.read()
                if notice and not self._done.is_set() and reader.turn == self._turn_id:
                    self._raw(notice)
                    self._progress_seen = True
            stalled = self._stalled()
            if stalled:
                # 先记下停滞再打断：打断后回来的 turn/completed(interrupted) 不能把它改成「已停止」
                self._fail(stalled, CODEX_SEMANTIC_INACTIVITY)
                self._interrupt_turn()

    def _ensure_daemon(self):
        if self.req.runtime_scope is not None:
            return self.codex.ensure_daemon(self.operator, scope=self.req.runtime_scope)
        self.codex.ensure_daemon(self.operator)
        return self.codex.control_socket(self.operator.id)

    @_with_daemon_lease("codex")
    def run(self) -> TurnResult:
        from websockets.sync.client import unix_connect

        from awb_node.session.codex_host import CodexError

        try:
            control = self._ensure_daemon()
        except CodexError as error:
            if error.code not in {"codex_timeout", "codex_spawn_failed", "engine_updating"}:
                raise
            self._fail(f"Codex 暂时无法启动（{error.code}）", "runtime_offline")
            return self._result
        if control is None:
            self._fail("codex control socket unavailable", "runtime_offline")
            return self._result
        try:
            conn = unix_connect(str(control), uri="ws://localhost/", compression=None, ping_interval=None,
                                max_size=_CODEX_WS_MAX_SIZE, open_timeout=30, close_timeout=2)
        except Exception as error:  # noqa: BLE001
            self._fail(f"codex unavailable: {error}", "runtime_offline")
            return self._result
        with conn as ws:
            self._ws = ws
            threading.Thread(target=self._reader, name=f"codex-turn-{self.req.session_key}", daemon=True).start()
            try:
                self._run_turn()
            except EngineError as error:
                self._fail(str(error), error.reason)
            finally:
                # Keep the rollout, but make the next run initialize its own MCP catalog.
                # Only release after Codex confirms the current turn is terminal.
                with self._descendant_changed:
                    idle = not self._descendant_turns and self._turn_id in self._completed_turns
                if self._thread_id and idle:
                    try:
                        self._call("thread/unsubscribe", {"threadId": self._thread_id}, 3)
                    except EngineError as error:
                        log.debug("codex team thread release failed: %s", error.reason)
        return self._result

    @_with_daemon_lease("codex")
    def control(self, command: dict[str, Any]) -> dict[str, Any]:
        from websockets.sync.client import unix_connect

        anchor = command.get("anchor") or {}
        if not anchor.get("session_id"):
            raise EngineError("Codex control requires session_id", "invalid_anchor")
        if not anchor.get("turn_id") and not anchor.get("thread_start"):
            raise EngineError("Codex control requires a native turn boundary", "invalid_anchor")
        path = self._ensure_daemon()
        if path is None:
            raise EngineError("codex control socket unavailable", "runtime_recovery")
        with unix_connect(str(path), uri="ws://localhost/", compression=None, ping_interval=None,
                          max_size=_CODEX_WS_MAX_SIZE, open_timeout=30, close_timeout=2) as ws:
            self._ws = ws
            threading.Thread(target=self._reader, daemon=True).start()
            try:
                self._call("initialize", {"clientInfo": {"name": "awb-team-control", "version": "1"},
                                           "capabilities": {"experimentalApi": True}}, 30)
                self._send({"method": "initialized", "params": {}})
                if anchor.get("thread_start"):
                    reply = self._call("thread/start", self._thread_params(), 120)
                else:
                    reply = self._open_existing_thread("thread/fork", {"threadId": anchor["session_id"],
                        "lastTurnId": anchor["turn_id"], "excludeTurns": True, "cwd": self.req.cwd})
                sid = str(((reply or {}).get("thread") or {}).get("id") or "")
                if not sid:
                    raise EngineError("codex control returned no thread id")
                return {"session_id": sid, "target_chat_id": command.get("target_chat_id"),
                        "work_dir": self.req.cwd}
            finally:
                self._done.set()

    def steer(self, text: str) -> bool:
        if not self._thread_id or not self._turn_id or self._done.is_set():
            return False
        try:
            self._call("turn/steer", {"threadId": self._thread_id, "input": [{"type": "text", "text": text}],
                                      "expectedTurnId": self._turn_id}, 30)
            return True
        except Exception:  # noqa: BLE001
            return False

    def _interrupt_turn(self) -> None:
        if self._thread_id and self._turn_id:
            try:
                self._call("turn/interrupt", {"threadId": self._thread_id, "turnId": self._turn_id}, 10)
            except Exception:  # noqa: BLE001
                pass

    def _interrupt_active_turns(self) -> None:
        # 先把整批 interrupt 发出去,再等真实终态:谁先回都不影响其他线程被通知到。
        # 不发 _call,因为它在调用线程上等回执,一个不回的 RPC 会吃掉 10s 预算;
        # 这里只登记 _raw_calls 让回包走 reader 的转发路径。
        deadline = time.monotonic() + 10
        interrupted: set[tuple[str, str]] = set()
        while time.monotonic() < deadline:
            with self._descendant_changed:
                if self._connection_closed.is_set():
                    return
                active = set(self._descendant_turns.items())
                if self._thread_id and self._turn_id and self._turn_id not in self._completed_turns:
                    active.add((self._thread_id, self._turn_id))
                if not active:
                    return
                pending = active - interrupted
                if not pending:
                    self._descendant_changed.wait(max(0, deadline - time.monotonic()))
                    continue
            for thread_id, turn_id in pending:
                interrupted.add((thread_id, turn_id))
                with self._send_lock:
                    self._next_id += 1
                    req_id = self._next_id
                frame = {"id": req_id, "method": "turn/interrupt",
                         "params": {"threadId": thread_id, "turnId": turn_id}}
                self._raw_calls[req_id] = "turn/interrupt"
                self._raw(_conversation_frame(frame), "outbound")
                try:
                    self._send(frame)
                except Exception:  # noqa: BLE001 - 断连时仍然收尾停止
                    self._raw_calls.pop(req_id, None)

    def interrupt(self) -> None:
        with self._send_lock:
            self._stopping.set()
        self._cancel_interactions()
        self._interrupt_active_turns()
        with self._send_lock:
            self._finish_stopped()


EngineTurn = ClaudeTurn | CodexTurn


def make_turn(engine: str, *, ccmgr: Any, codex: Any, operator: Any, req: TurnRequest, sink: TurnSink,
              shell_env: dict[str, str]) -> EngineTurn:
    if engine == "claude":
        return ClaudeTurn(ccmgr=ccmgr, operator=operator, req=req, sink=sink)
    if engine == "codex":
        return CodexTurn(codex=codex, operator=operator, req=req, sink=sink, shell_env=shell_env)
    raise EngineError(f"unknown engine: {engine}", "missing_config")

