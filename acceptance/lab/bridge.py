"""Claude / Codex 对话桥接客户端：站在桌面客户端的位置，直连 Server 的
`/cc-mgr`（Claude Code）与 `/codex-app-server`（Codex）两条 WebSocket。

只做「桌面本来就会做的事」：握手、开一轮会话、发一条消息、收事件直到这一轮结束、
应答反向审批请求、断开、resume。不 import 任何产品代码——协议细节抄自
client/packages/maker-cc-manager/src/protocol.ts 与 scripts/smoke/smoke_awb_codex_*.mjs。

两个类都有总超时：任何一步卡住都以 BridgeTimeout / BridgeError 结束，不会挂死。
"""

from __future__ import annotations

import json
import queue
import threading
import time
from typing import Any, Callable, Optional

from lab import Node, acc_name
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

# 与 client/packages/maker-cc-manager/src/protocol.ts 的 PROTOCOL_VERSION 对齐。
# 抄错/漂了的表现就是 hello 报 INVALID_PROTOCOL_VERSION —— 这本身也是我们要能
# 看懂的一种黑盒失败信号，不是要去校验协议实现本身。
CLAUDE_PROTOCOL_VERSION = 5


# 验收客户端与桌面一样，在执行前准备产品会话；按明确的会话号保存恢复关系。
_EXECUTION_SESSIONS: dict[tuple[str, str, str], str] = {}


def _execution_params(node: Node, method: str, params: dict) -> dict:
    native = params.get("resumeSdkSessionId") or params.get("threadId") or params.get("sessionId")
    sid = params.get("awbSessionId") or _EXECUTION_SESSIONS.get((node.url, node.token, native))
    if not sid and isinstance(native, str) and native.startswith("sess_"):
        sid = node.must("session_get", {"session_id": native})["id"]
    if not sid:
        cwd = params.get("cwd") or ""
        workspace = cwd.split("/workspaces/", 1)[-1].split("/", 1)[0] if "/workspaces/" in cwd else "default"
        sid = node.must("session_create", {"workspace": workspace, "title": acc_name("bridge"),
            "engine": "claude" if method in ("query/start", "session/attach") else "codex"})["id"]
    if native:
        _EXECUTION_SESSIONS[node.url, node.token, native] = sid
    return {**params, "awbSessionId": sid}


class BridgeTimeout(RuntimeError):
    """某一步在给定时限内没有响应/没有事件。"""


class BridgeError(RuntimeError):
    """对端返回了结构化错误，或连接在期望之前断开。"""

    def __init__(self, message: str, *, code: str | None = None, raw: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.raw = raw


def _ws_url(base_http_url: str, path: str) -> str:
    return base_http_url.replace("http://", "ws://").replace("https://", "wss://").rstrip("/") + path


# =============================================================================
# Claude（cc-mgr）—— NDJSON RpcRequest / RpcResponse / RpcNotification。
# =============================================================================


class ClaudeBridge:
    """一条到 `/cc-mgr` 的 NDJSON RPC 连接。

    用法::

        b = ClaudeBridge(cp_url, token)
        b.hello()
        b.start(session_id=..., cwd=..., model=...)
        b.send_text("...")
        turn = b.drain_turn(timeout=90)
        b.close()
    """

    def __init__(
        self, cp_url: str, token: str, *, connect_timeout: float = 20.0, path: str = "/cc-mgr"
    ) -> None:
        self._node = Node(cp_url, token)
        self._ws = connect(
            _ws_url(cp_url, path),
            additional_headers={"Authorization": f"Bearer {token}"},
            open_timeout=connect_timeout,
        )
        self._next_id = 1
        self._id_lock = threading.Lock()
        self._pending: dict[int, "queue.Queue[dict]"] = {}
        self._events: "queue.Queue[dict]" = queue.Queue()
        self._approval_handler: Optional[Callable[[dict], dict]] = None
        self._closed = False
        self._close_reason: str | None = None
        self.session_id: Optional[str] = None
        self._recv_thread = threading.Thread(target=self._recv_loop, daemon=True)
        self._recv_thread.start()

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def close_reason(self) -> str | None:
        return self._close_reason

    # -- wire -----------------------------------------------------------
    def _recv_loop(self) -> None:
        buf = ""
        try:
            for raw in self._ws:
                text = raw if isinstance(raw, str) else raw.decode("utf-8")
                buf += text
                while "\n" in buf:
                    line, buf = buf.split("\n", 1)
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    self._handle(msg)
        except ConnectionClosed as e:
            self._close_reason = str(e)
        finally:
            self._closed = True
            for q in list(self._pending.values()):
                q.put({"type": "response", "error": {"code": "CONN_CLOSED", "message": self._close_reason or "connection closed"}})
            self._events.put({"type": "x-bridge-closed", "reason": self._close_reason})

    def _handle(self, msg: dict) -> None:
        t = msg.get("type")
        if t == "response":
            q = self._pending.pop(msg.get("id"), None)
            if q is not None:
                q.put(msg)
            return
        if t == "request":
            method = msg.get("method")
            if method == "approval/request" and self._approval_handler is not None:
                params = msg.get("params") or {}
                try:
                    result = self._approval_handler(params)
                except Exception as e:  # noqa: BLE001 — 处理器自己出错也要回一个合法响应
                    result = {"kind": params.get("kind", "permission"), "behavior": "deny", "reason": str(e)}
                self._send_raw({"type": "response", "id": msg["id"], "result": result})
            elif method == "approval/request":
                # 没装处理器 = 故意不回，用于 P-04 这类「一直挂着」的测试。
                self._events.put({"type": "x-approval-request-unhandled", "params": msg.get("params") or {}})
            return
        if t == "notification":
            method = msg.get("method")
            if method == "query/event":
                native = ((msg.get("params") or {}).get("message") or {}).get("session_id")
                if native and getattr(self, "_execution_session", None):
                    _EXECUTION_SESSIONS[self._node.url, self._node.token, native] = self._execution_session
                self._events.put({"type": "x-query-event", "message": (msg.get("params") or {}).get("message")})
            elif method == "session/closed":
                self._events.put({"type": "x-session-closed", **(msg.get("params") or {})})
            elif method == "client/replaced":
                self._events.put({"type": "x-client-replaced", **(msg.get("params") or {})})
            return

    def _send_raw(self, obj: dict) -> None:
        self._ws.send(json.dumps(obj) + "\n")

    def request(self, method: str, params: dict, *, timeout: float = 30.0) -> Any:
        if method in ("query/start", "session/attach", "thread/start", "thread/resume"):
            params = _execution_params(self._node, method, params)
            self._execution_session = params["awbSessionId"]
        if self._closed:
            raise BridgeError(f"{method}: 连接已经断开（{self._close_reason}）", code="CONN_CLOSED")
        with self._id_lock:
            req_id = self._next_id
            self._next_id += 1
        q: "queue.Queue[dict]" = queue.Queue()
        self._pending[req_id] = q
        self._send_raw({"type": "request", "id": req_id, "method": method, "params": params})
        try:
            msg = q.get(timeout=timeout)
        except queue.Empty:
            self._pending.pop(req_id, None)
            raise BridgeTimeout(f"{method} 在 {timeout}s 内没有响应")
        if msg.get("error"):
            err = msg["error"]
            raise BridgeError(f"{method} 失败: {err}", code=err.get("code"), raw=err)
        result = msg.get("result")
        if method in ("thread/start", "thread/resume"):
            native = result.get("threadId") or (result.get("thread") or {}).get("id")
            if native:
                _EXECUTION_SESSIONS[self._node.url, self._node.token, native] = params["awbSessionId"]
        return result

    # -- high level -------------------------------------------------------
    def hello(self, *, timeout: float = 15.0) -> dict:
        return self.request(
            "protocol/hello",
            {"protocolVersion": CLAUDE_PROTOCOL_VERSION, "clientId": "acceptance-lab"},
            timeout=timeout,
        )

    def start(
        self,
        *,
        session_id: str,
        cwd: str,
        model: str,
        permission_mode: str = "bypassPermissions",
        host_permission_mode: str | None = None,
        resume_sdk_session_id: str | None = None,
        mcp_servers: dict | None = None,
        extra_options: dict | None = None,
        timeout: float = 30.0,
    ) -> dict:
        self.session_id = session_id
        params: dict[str, Any] = {
            "sessionId": session_id,
            "cwd": cwd,
            "model": model,
            "env": {},
            "permissionMode": permission_mode,
        }
        if host_permission_mode:
            params["hostPermissionMode"] = host_permission_mode
        if resume_sdk_session_id:
            params["resumeSdkSessionId"] = resume_sdk_session_id
        if mcp_servers:
            params["mcpServers"] = mcp_servers
        if extra_options:
            params["extraOptions"] = extra_options
        return self.request("query/start", params, timeout=timeout)

    def send_text(self, text: str, *, timeout: float = 30.0) -> None:
        assert self.session_id
        self.request(
            "query/send",
            {
                "sessionId": self.session_id,
                "message": {"type": "user", "message": {"role": "user", "content": text}},
            },
            timeout=timeout,
        )

    def set_permission_mode(self, mode: str, host_permission_mode: str | None = None, *, timeout: float = 30.0) -> None:
        assert self.session_id
        params: dict[str, Any] = {"sessionId": self.session_id, "mode": mode}
        if host_permission_mode:
            params["hostPermissionMode"] = host_permission_mode
        self.request("query/setPermissionMode", params, timeout=timeout)

    def interrupt(self, *, timeout: float = 30.0) -> None:
        assert self.session_id
        self.request("query/interrupt", {"sessionId": self.session_id}, timeout=timeout)

    def close_query(self, *, timeout: float = 15.0) -> None:
        if not self.session_id:
            return
        try:
            self.request("query/close", {"sessionId": self.session_id}, timeout=timeout)
        except (BridgeError, BridgeTimeout):
            pass

    def set_approval_handler(self, handler: Callable[[dict], dict] | None) -> None:
        self._approval_handler = handler

    def next_event(self, *, timeout: float = 30.0) -> dict:
        try:
            return self._events.get(timeout=timeout)
        except queue.Empty:
            raise BridgeTimeout(f"{timeout}s 内没有下一个事件")

    def drain_turn(self, *, timeout: float = 90.0) -> dict:
        """收事件直到这一轮结束（SDK ``result`` 消息，或会话被关闭）。

        返回 ``{"events", "text", "result", "messages"}``：``text`` 是这一轮里
        assistant 文本块拼起来的内容；``messages`` 是所有 SDKMessage（去掉合成
        事件）。
        """
        deadline = time.monotonic() + timeout
        events: list[dict] = []
        messages: list[dict] = []
        text_parts: list[str] = []
        result_msg: dict | None = None
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise BridgeTimeout(
                    f"一轮在 {timeout}s 内没有结束（已收到 {len(events)} 条事件，"
                    f"最后一条 {events[-1] if events else None!r:.300}）"
                )
            evt = self.next_event(timeout=remaining)
            events.append(evt)
            if evt.get("type") == "x-bridge-closed":
                raise BridgeError(f"cc-mgr 连接在这一轮结束前断开（{evt.get('reason')}）", code="CONN_CLOSED")
            if evt.get("type") == "x-session-closed":
                break
            if evt.get("type") == "x-query-event":
                message = evt.get("message")
                if isinstance(message, dict):
                    messages.append(message)
                    mtype = message.get("type")
                    if mtype == "assistant":
                        content = ((message.get("message") or {}).get("content")) or []
                        for block in content:
                            if isinstance(block, dict) and block.get("type") == "text":
                                text_parts.append(block.get("text") or "")
                    if mtype == "result":
                        result_msg = message
                        break
        return {"events": events, "messages": messages, "text": "".join(text_parts), "result": result_msg}

    def close(self) -> None:
        try:
            self._ws.close()
        except Exception:  # noqa: BLE001
            pass


# =============================================================================
# Codex（app-server）—— 每个 WS frame 一条裸 JSON（无 NDJSON 换行、无 jsonrpc 字段）。
# =============================================================================


class CodexBridge:
    """一条到 `/codex-app-server` 的 JSON-RPC-like 连接（每帧一条消息）。"""

    def __init__(self, cp_url: str, token: str, *, connect_timeout: float = 20.0) -> None:
        self._node = Node(cp_url, token)
        self._ws = connect(
            _ws_url(cp_url, "/codex-app-server"),
            additional_headers={"Authorization": f"Bearer {token}"},
            open_timeout=connect_timeout,
        )
        self._next_id = 1
        self._id_lock = threading.Lock()
        self._pending: dict[int, "queue.Queue[dict]"] = {}
        self._notifications: "queue.Queue[dict]" = queue.Queue()
        self._approval_handler: Optional[Callable[[dict], dict]] = None
        self._closed = False
        self._close_reason: str | None = None
        self.thread_id: Optional[str] = None
        self.turn_id: Optional[str] = None
        self._recv_thread = threading.Thread(target=self._recv_loop, daemon=True)
        self._recv_thread.start()

    def _recv_loop(self) -> None:
        try:
            for raw in self._ws:
                text = raw if isinstance(raw, str) else raw.decode("utf-8")
                # 桥可能把多行并进同一个 WS 帧；也可能一帧就是一条 JSON。两种都按
                # 换行切开解析（对齐 scripts/smoke/smoke_awb_codex_*.mjs 的处理）。
                for line in text.split("\n"):
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    self._handle(msg)
        except ConnectionClosed as e:
            self._close_reason = str(e)
        finally:
            self._closed = True
            for q in list(self._pending.values()):
                q.put({"error": {"code": "CONN_CLOSED", "message": self._close_reason or "connection closed"}})
            self._notifications.put({"method": "x-bridge-closed", "params": {"reason": self._close_reason}})

    def _handle(self, msg: dict) -> None:
        if "id" in msg and msg["id"] is not None and "method" not in msg:
            # 响应（带 id，不带 method）。
            q = self._pending.pop(msg["id"], None)
            if q is not None:
                q.put(msg)
            return
        if "id" in msg and msg["id"] is not None and "method" in msg:
            # 反向请求（ServerRequest）：带 id 且带 method，需要我们回 response。
            method = msg.get("method")
            if str(method or "").endswith("/requestApproval") and self._approval_handler is not None:
                try:
                    result = self._approval_handler(msg)
                except Exception as e:  # noqa: BLE001
                    result = {"decision": "reject", "reason": str(e)}
                self._send_raw({"id": msg["id"], "result": result})
            elif str(method or "").endswith("/requestApproval"):
                self._notifications.put({"method": "x-approval-request-unhandled", "params": msg})
            else:
                self._send_raw({"id": msg["id"], "error": {"code": -32601, "message": f"acceptance client declines {method}"}})
            return
        # 通知（无 id）：顺带记一下最新的 turnId —— turn/interrupt 要用它
        # （只传 threadId 会被拒：`Invalid request: missing field 'turnId'`）。
        if msg.get("method") == "turn/started":
            turn = (msg.get("params") or {}).get("turn") or {}
            if turn.get("id"):
                self.turn_id = turn["id"]
        self._notifications.put(msg)

    def _send_raw(self, obj: dict) -> None:
        self._ws.send(json.dumps(obj))

    def request(self, method: str, params: dict, *, timeout: float = 30.0) -> Any:
        if method in ("query/start", "session/attach", "thread/start", "thread/resume"):
            params = _execution_params(self._node, method, params)
            self._execution_session = params["awbSessionId"]
        if self._closed:
            raise BridgeError(f"{method}: 连接已经断开（{self._close_reason}）", code="CONN_CLOSED")
        with self._id_lock:
            req_id = self._next_id
            self._next_id += 1
        q: "queue.Queue[dict]" = queue.Queue()
        self._pending[req_id] = q
        self._send_raw({"id": req_id, "method": method, "params": params})
        try:
            msg = q.get(timeout=timeout)
        except queue.Empty:
            self._pending.pop(req_id, None)
            raise BridgeTimeout(f"{method} 在 {timeout}s 内没有响应")
        if msg.get("error"):
            err = msg["error"]
            raise BridgeError(f"{method} 失败: {err}", code=str(err.get("code")) if isinstance(err, dict) else None, raw=err)
        result = msg.get("result")
        if method in ("thread/start", "thread/resume"):
            native = result.get("threadId") or (result.get("thread") or {}).get("id")
            if native:
                _EXECUTION_SESSIONS[self._node.url, self._node.token, native] = params["awbSessionId"]
        return result

    def initialize(self, *, timeout: float = 20.0) -> dict:
        return self.request(
            "initialize",
            {"clientInfo": {"name": "acceptance-lab", "version": "0.0.0"}, "capabilities": {"experimentalApi": True}},
            timeout=timeout,
        )

    def thread_start(
        self,
        *,
        cwd: str,
        model: str | None = None,
        approval_policy: str = "never",
        sandbox: str = "workspace-write",
        config: dict | None = None,
        awb_session_id: str | None = None,
        timeout: float = 30.0,
    ) -> dict:
        params: dict[str, Any] = {"cwd": cwd, "approvalPolicy": approval_policy, "sandbox": sandbox}
        if model:
            params["model"] = model
        if config:
            params["config"] = config
        if awb_session_id:
            params["awbSessionId"] = awb_session_id
        result = self.request("thread/start", params, timeout=timeout)
        self.thread_id = result.get("threadId") or (result.get("thread") or {}).get("id")
        if not self.thread_id:
            raise BridgeError(f"thread/start 没有返回 threadId: {result!r:.300}")
        return result

    def thread_resume(
        self,
        thread_id: str,
        *,
        cwd: str,
        approval_policy: str = "never",
        sandbox: str = "workspace-write",
        exclude_turns: bool = False,
        timeout: float = 30.0,
    ) -> dict:
        result = self.request(
            "thread/resume",
            {
                "threadId": thread_id,
                "cwd": cwd,
                "approvalPolicy": approval_policy,
                "sandbox": sandbox,
                "excludeTurns": exclude_turns,
            },
            timeout=timeout,
        )
        self.thread_id = (result.get("thread") or {}).get("id") or result.get("threadId") or thread_id
        return result

    def turn_start(self, text: str, *, timeout: float = 30.0) -> None:
        assert self.thread_id
        self.request(
            "turn/start",
            {"threadId": self.thread_id, "input": [{"type": "text", "text": text}], "summary": "auto"},
            timeout=timeout,
        )

    def turn_interrupt(self, *, timeout: float = 15.0) -> Any:
        assert self.thread_id
        assert self.turn_id, "还没见到 turn/started 通知，拿不到 turnId"
        return self.request("turn/interrupt", {"threadId": self.thread_id, "turnId": self.turn_id}, timeout=timeout)

    def set_approval_handler(self, handler: Callable[[dict], dict] | None) -> None:
        self._approval_handler = handler

    def next_notification(self, *, timeout: float = 30.0) -> dict:
        try:
            return self._notifications.get(timeout=timeout)
        except queue.Empty:
            raise BridgeTimeout(f"{timeout}s 内没有下一条通知")

    def drain_turn(self, *, timeout: float = 90.0) -> dict:
        """收通知直到 ``turn/completed``（或桥断开）。

        返回 ``{"text", "status", "raw_turn", "notifications", "token_usage"}``：
        ``token_usage`` 取自最后一条 ``thread/tokenUsage/updated`` 通知的
        ``tokenUsage.last``（该轮增量），turn/completed 本身不带用量字段。
        """
        deadline = time.monotonic() + timeout
        text_parts: list[str] = []
        notifications: list[dict] = []
        status = None
        raw_turn: dict | None = None
        token_usage: dict | None = None
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise BridgeTimeout(
                    f"一轮在 {timeout}s 内没有完成（已收到 {len(notifications)} 条通知，"
                    f"当前文本 {''.join(text_parts)[:200]!r}）"
                )
            n = self.next_notification(timeout=remaining)
            notifications.append(n)
            method = n.get("method")
            if method == "x-bridge-closed":
                raise BridgeError(f"codex 连接在这一轮结束前断开（{(n.get('params') or {}).get('reason')}）", code="CONN_CLOSED")
            if method == "item/agentMessage/delta":
                text_parts.append((n.get("params") or {}).get("delta") or "")
            elif method == "item/completed":
                item = (n.get("params") or {}).get("item") or {}
                t = item.get("text") or item.get("content") or ""
                if isinstance(t, str):
                    text_parts.append(t)
            elif method == "thread/tokenUsage/updated":
                usage = (n.get("params") or {}).get("tokenUsage") or {}
                token_usage = usage.get("last") or usage.get("total")
            elif method == "turn/completed":
                raw_turn = (n.get("params") or {}).get("turn") or {}
                status = raw_turn.get("status")
                break
            elif method == "error":
                raise BridgeError(f"app-server error 通知: {n.get('params')!r:.400}")
        return {
            "text": "".join(text_parts),
            "status": status,
            "raw_turn": raw_turn,
            "notifications": notifications,
            "token_usage": token_usage,
        }

    def close(self) -> None:
        try:
            self._ws.close()
        except Exception:  # noqa: BLE001
            pass


# =============================================================================
# 模型选择：按引擎取目录，挑一个便宜/默认的。
# =============================================================================


def retry_on_disconnect(fn: Callable[[], Any], *, attempts: int = 2, delay: float = 3.0) -> Any:
    """共享账号被多个 agent 并发测试时，cc-mgr / codex daemon 的单连接语义会互相踢线
    （新连接一来，daemon 就把旧的标记关闭）——这是环境噪声，不是被测行为本身。

    ``fn`` 应该是一次性的「连接 → 开会话 → 发消息 → drain → 关闭」全过程；重试时整个
    重来（新 session id），不复用半死的连接。只吞 ``BridgeError(code=CONN_CLOSED)``，
    协议/参数错误照样直接抛出、不重试。
    """
    last: BridgeError | None = None
    for i in range(attempts):
        try:
            return fn()
        except BridgeError as e:
            if e.code != "CONN_CLOSED" or i == attempts - 1:
                raise
            last = e
            time.sleep(delay)
    raise last  # pragma: no cover — attempts >= 1 时上面一定 return 或 raise


def pick_cheap_model(node: Any, agent: str) -> str:
    """从节点 ``agent_capabilities`` 目录里挑一个便宜/默认的模型 id。"""
    caps = node.must("agent_capabilities", {"agent": agent})
    models = caps.get("availableModels") or []
    ids = [m["id"] for m in models if m.get("id")]
    if not ids:
        raise AssertionError(f"agent_capabilities({agent}) 返回了空模型目录: {caps!r:.300}")
    # glm-*-flash 实测比 deepseek-flash 稳(deepseek 网关在这套 lab 里常见 500 重试)。
    for cheap_hint in ("glm", "flash", "mini", "haiku"):
        for mid in ids:
            if cheap_hint in mid.lower():
                return mid
    default_model = caps.get("defaultModel")
    if default_model and default_model in ids:
        return default_model
    return ids[0]
