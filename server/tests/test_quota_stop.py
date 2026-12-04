"""账号额度用完时节点叫停在跑的 agent（awb_node.quota_stop / CodexHost.quota_stop / Team 执行器）。"""

from __future__ import annotations

import asyncio
import json
import os
import threading
import time
from typing import Any

import pytest

from awb_common.admin import platform_settings as platset
from awb_common.quota import token as token_quota
from awb_common.store.types import Operator
from awb_node import quota_stop
from awb_node.quota_stop import QuotaEnforcer, exceeded
from awb_node.team.engines import ClaudeTurn, TurnRequest, TurnResult


@pytest.fixture(autouse=True)
def _clean_quota_state():
    env_bak = os.environ.pop("AWB_TOKEN_QUOTA_5H", None)
    platset.configure(store=None, settings=None)
    yield
    platset.configure(store=None, settings=None)
    for op_id in ("op_1", "op_2"):
        token_quota.invalidate(op_id)
    if env_bak is not None:
        os.environ["AWB_TOKEN_QUOTA_5H"] = env_bak


def _op(op_id: str = "op_1", quota: int | None = 1000) -> Operator:
    return Operator(id=op_id, name=op_id, display_name=op_id, personal_root=f"/tmp/{op_id}",
                    created_at="2026-01-01T00:00:00+08:00", token_quota_5h=quota)


class _Store:
    def __init__(self, used: int) -> None:
        self.used = used

    def token_usage_since(self, operator_id: str, since_iso: str) -> int:
        return self.used


def test_exceeded_reports_message_only_when_over_quota() -> None:
    from test_token_quota import _FakeSettingStore

    def check(quota: int, used: int) -> tuple[str, int | None] | None:
        platset.configure(store=_FakeSettingStore(), settings=None)
        token_quota.invalidate("op_1")
        op = _op(quota=quota)
        # 叫停是只读判定，窗口由发送闸开：先按正常发消息开一档，再记入用量。
        if quota:
            token_quota.ensure_can_send(op, _Store(0))
            token_quota.record(op, tokens=used)
        return exceeded(op, _Store(used))

    assert check(1000, 10) is None
    assert check(0, 10_000) is None  # 不限额
    hit = check(1000, 1000)
    assert hit is not None and "额度已用完" in hit[0]


def test_exceeded_is_read_only_and_never_opens_a_window() -> None:
    """叫停不替账号开窗口：没有有效记账桶时就是没超额。"""
    from test_token_quota import _FakeSettingStore

    platset.configure(store=_FakeSettingStore(), settings=None)
    token_quota.invalidate("op_1")
    op = _op()
    assert exceeded(op, _Store(10_000)) is None
    assert token_quota._read_bucket(op.id, time.time()) is None


class _CcMgr:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict]] = []

    def daemon_keys_for(self, operator_id: str) -> list[str]:
        return [operator_id]

    def request(self, operator_id: str, method: str, params: dict, *, timeout: float) -> Any:
        self.calls.append((operator_id, method, params))
        if method == "session/list":
            return {"sessions": [
                {"sessionId": "busy", "alive": True},
                {"sessionId": "idle", "alive": True},
                {"sessionId": "dead", "alive": False},
                {"sessionId": "dying", "alive": True, "killing": True},
            ]}
        return {"stopped": params["sessionId"] == "busy"}


class _Codex:
    def __init__(self) -> None:
        self.calls: list[tuple] = []

    def quota_stop(self, operator_id: str, message: str, reset_at: int | None) -> int:
        self.calls.append((operator_id, message, reset_at))
        return 2


def test_enforcer_stops_only_over_quota_operators(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(quota_stop, "exceeded",
                        lambda op, store: ("用完了", 1_800_000_000_000) if op.id == "op_1" else None)
    ccmgr, codex = _CcMgr(), _Codex()
    stopped = QuotaEnforcer(object(), ccmgr, codex).enforce([_op("op_1"), _op("op_2")])

    assert stopped == 3  # Claude 一个在跑 + Codex 两个 thread
    stop_calls = [c for c in ccmgr.calls if c[1] == "session/quotaStop"]
    assert [c[2]["sessionId"] for c in stop_calls] == ["busy", "idle"]
    assert stop_calls[0][2] == {"sessionId": "busy", "message": "用完了", "resetAt": 1_800_000_000_000}
    assert all(c[0] == "op_1" for c in ccmgr.calls)
    assert codex.calls == [("op_1", "用完了", 1_800_000_000_000)]


def test_enforcer_stops_scoped_claude_daemons(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(quota_stop, "exceeded", lambda op, store: ("用完了", None))

    class ScopedCcMgr(_CcMgr):
        def daemon_keys_for(self, operator_id: str) -> list[str]:
            return [operator_id, "task-daemon", "chat-daemon"]

        def request(self, operator_id: str, method: str, params: dict, *, timeout: float) -> Any:
            if operator_id == "op_1":
                raise RuntimeError("personal daemon not running")
            return super().request(operator_id, method, params, timeout=timeout)

    ccmgr = ScopedCcMgr()
    assert QuotaEnforcer(object(), ccmgr, _Codex()).enforce([_op("op_1")]) == 4
    assert {key for key, method, _ in ccmgr.calls if method == "session/quotaStop"} == {
        "task-daemon", "chat-daemon"
    }


def test_enforcer_survives_daemon_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(quota_stop, "exceeded", lambda op, store: ("用完了", None))

    class Broken(_CcMgr):
        def request(self, *a: Any, **k: Any) -> Any:
            raise RuntimeError("daemon not running")

        def quota_stop(self, *a: Any) -> int:
            raise RuntimeError("daemon not running")

    assert QuotaEnforcer(object(), Broken(), Broken()).enforce([_op()]) == 0


def test_codex_quota_stop_pushes_error_to_bridge_then_interrupts() -> None:
    from awb_node.session.codex_host import CodexHost, _BridgeTap

    host = CodexHost.__new__(CodexHost)
    host._taps, host._taps_lock = {}, threading.Lock()
    host._op_refs, host._lock = {}, threading.Lock()
    requests: list[tuple[str, dict]] = []
    host.loaded_thread_states = lambda op_id: [  # type: ignore[method-assign]
        {"threadId": "root", "turnActive": True, "parentThreadId": None},
        {"threadId": "child", "turnActive": True, "parentThreadId": "root"},
        {"threadId": "idle", "turnActive": False, "parentThreadId": None},
    ]

    def request(op_id: str, method: str, params: dict, **_: Any) -> Any:
        requests.append((method, params))
        if method == "thread/turns/list":
            return {"data": [{"id": f"turn-{params['threadId']}", "status": "inProgress"}]}
        return {}

    host.request = request  # type: ignore[method-assign]

    loop = asyncio.new_event_loop()
    threading.Thread(target=loop.run_forever, daemon=True).start()
    sent: list[str] = []
    other: list[str] = []

    async def send(text: str) -> None:
        sent.append(text)

    async def send_other(text: str) -> None:
        other.append(text)

    host._taps["op_1"] = [_BridgeTap(loop=loop, send=send, threads={"root"}),
                          _BridgeTap(loop=loop, send=send_other, threads={"elsewhere"})]
    try:
        assert host.quota_stop("op_1", "用完了", 1_800_000_000_000) == 2
    finally:
        loop.call_soon_threadsafe(loop.stop)

    assert [m for m, _ in requests if m == "turn/interrupt"] == ["turn/interrupt"] * 2
    assert {p["threadId"]: p["turnId"] for m, p in requests if m == "turn/interrupt"} == {
        "root": "turn-root", "child": "turn-child"}
    assert other == []
    assert [json.loads(t) for t in sent] == [{
        "method": "error",
        "params": {"threadId": "root", "turnId": "turn-root", "willRetry": False,
                   "error": {"message": "用完了", "awbQuota": {"code": "QUOTA_EXCEEDED", "resetAt": 1_800_000_000_000}}},
    }]


def test_team_claude_turn_marks_quota_stop() -> None:
    texts: list[Any] = []

    class Sink:
        def message(self, type: str, **k: Any) -> None:  # noqa: A002
            if type == "text":
                texts.append(k)

        def session(self, sid: str) -> None:
            pass

    turn = ClaudeTurn(ccmgr=None, operator=None, sink=Sink(),
                      req=TurnRequest(session_key="k", cwd="/w", model="m", prompt="p", brief="", env={},
                                      mcp_servers={}))
    turn._handle_sdk({"type": "assistant", "error": "awb_quota_exceeded",
                      "awb_quota": {"code": "QUOTA_EXCEEDED", "resetAt": None},
                      "message": {"content": [{"type": "text", "text": "用完了"}]}})
    turn._handle_sdk({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": "用完了"})
    assert turn._result.failure_reason == "quota.window_exhausted"
    assert texts == []  # 额度说明不当成员工的回复


def test_team_runner_only_binds_native_session_at_completion() -> None:
    from awb_node.team.runner import TeamRunner

    calls: list[tuple] = []

    class Store:
        def bind_usage_session(self, *a: Any, **k: Any) -> None:
            calls.append(("bind", *a[1:], k["engine"]))

        def sync_session_resume(self, *a: Any) -> None:
            calls.append(("sync", *a[1:]))

        def record_usage(self, *a: Any, **k: Any) -> None:
            calls.append(("record",))

    runner = TeamRunner.__new__(TeamRunner)
    runner.store = Store()
    runner.record_usage(_op(), "sess_1", {"engine": "claude", "run_id": "r"},
                        TurnResult(session_id="sdk-1"))
    assert calls == [("bind", "sess_1", "sdk-1", "claude"), ("sync", "sess_1", "claude", "sdk-1")]


def test_window_refresher_refreshes_after_reset_and_while_quota_in_use(monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_node.quota_stop import WindowRefresher

    refreshed: list[bool] = []
    monkeypatch.setattr(WindowRefresher, "_refresh", staticmethod(lambda *, force: refreshed.append(force)))
    clock = [1000.0]
    monkeypatch.setattr(quota_stop.time, "monotonic", lambda: clock[0])
    passed = [False]
    monkeypatch.setattr(token_quota, "reset_passed", lambda: passed[0])
    r = WindowRefresher()

    r.tick([_op(quota=None)])  # 没人设上限：不拉
    assert refreshed == []
    r.tick([_op()])
    r.tick([_op()])  # 180 秒内不再拉
    assert refreshed == [False]

    passed[0] = True  # 重置点过了：马上强制拉，之后至少隔 60 秒
    r.tick([])
    r.tick([])
    clock[0] += 61
    r.tick([])
    assert refreshed == [False, True, True]
