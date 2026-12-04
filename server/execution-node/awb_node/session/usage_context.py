"""执行桥的产品会话归属；确认归属后才允许启动产生用量的调用。"""
from __future__ import annotations

import json
from typing import Any


class ClaudeUsageContext:
    def __init__(self, store: Any, operator: Any, session_id: str | None = None) -> None:
        self.store, self.operator, self.session_id = store, operator, session_id
        self.sessions: dict[str, str] = {}

    def prepare(self, frame: dict) -> None:
        method = frame.get("method")
        if method not in ("query/start", "session/attach", "query/send"):
            return
        params = frame.get("params") or {}
        if not isinstance(params, dict) or not isinstance(params.get("sessionId"), str) or not params["sessionId"]:
            raise ValueError("sessionId required")
        if method in ("query/start", "session/attach"):
            sid = self.session_id or params.get("awbSessionId")
            if not isinstance(sid, str) or not sid:
                raise ValueError("execution session required")
            self.store.prepare_usage_session(self.operator, sid, "claude")
            self.sessions[params["sessionId"]] = sid
            params["awbSessionId"] = sid
            native = params.get("resumeSdkSessionId")
            if native and not params.get("forkSession"):
                self.store.bind_usage_session(self.operator, sid, native, engine="claude")
                self.store.sync_session_resume(self.operator, sid, "claude", native)
        elif method == "query/send" and params.get("sessionId") not in self.sessions:
            raise ValueError("attach an execution session before sending a message")


class CodexUsageContext:
    def __init__(self, store: Any, operator: Any) -> None:
        self.store, self.operator = store, operator
        self.requests: dict[str, tuple[str, bool]] = {}
        #: 在途的 turn/start：请求 id → 发起它的会话；回包带出 turn 号后登记，入账按 turn 认会话
        self.turns: dict[str, str] = {}

    def prepare(self, frame: dict, *, resume_already_bound: bool = False) -> None:
        method = frame.get("method")
        params = frame.get("params") or {}
        if not isinstance(params, dict):
            raise ValueError("params must be an object")
        sid = params.pop("awbSessionId", None)
        if method in ("thread/start", "thread/resume") or (method == "thread/fork" and sid):
            if not isinstance(sid, str) or not sid:
                raise ValueError("execution session required")
            if resume_already_bound:
                if not self._is_bound(sid, params.get("threadId")):
                    raise ValueError("会话的续接记录已变更，请重试")
            else:
                self.store.prepare_usage_session(self.operator, sid, "codex")
            self.requests[json.dumps(frame.get("id"))] = (sid, resume_already_bound)
        elif method in ("turn/start", "thread/compact/start"):
            native = params.get("threadId")
            bound = self.store.metered_session_ids(self.operator.id, [("codex", native)])
            if ("codex", native) not in bound:
                raise ValueError("thread has no execution session; resume it before starting a turn")
            if method == "turn/start":
                self.turns[json.dumps(frame.get("id"))] = bound[("codex", native)]

    def observe(self, frame: dict) -> None:
        if "method" in frame or "id" not in frame:
            return
        request = json.dumps(frame["id"])
        turn_sid = self.turns.pop(request, None)
        if turn_sid and isinstance(frame.get("result"), dict):
            turn_id = (frame["result"].get("turn") or {}).get("id")
            if isinstance(turn_id, str) and turn_id:
                self.store.bind_usage_turn(self.operator, turn_sid, turn_id, engine="codex")
            return
        binding = self.requests.pop(request, None)
        if binding and "result" in frame:
            sid, resume_already_bound = binding
            native = frame["result"]["thread"]["id"]
            if resume_already_bound and not self._is_bound(sid, native):
                return
            self.store.bind_usage_session(self.operator, sid, native, engine="codex")
            if not resume_already_bound:
                self.store.sync_session_resume(self.operator, sid, "codex", native)

    def _is_bound(self, sid: str, thread_id: str) -> bool:
        session = self.store.get_session(self.operator, sid)
        return bool(session and session.get("engine") == "codex" and session.get("resume_id") == thread_id)
