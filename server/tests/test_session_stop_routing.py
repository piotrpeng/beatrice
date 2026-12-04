#!/usr/bin/env python3
"""B3-停止:session_stop 的 daemon 请求精确路由。

判据(任务映射「daemon 请求数恒 1」):

- **Claude**:旧实现遍历 ``ccmgr.status()`` 的全部 daemon 逐条发 ``session/kill``
  (广播靠自拒),N 个 operator 有 daemon 就是 N 次 RPC。改为先按会话行里的
  operator 锁定唯一 daemon,单发一次。
- **Codex**:已按 operator 精确命中(基线校正第 2 条),这里补回归:请求次数恒 1
  组(turn/read + turn/interrupt + thread/archive 算一组,只对目标 operator 发)。
- **找会话行**:旧实现 ``list_sessions_all()`` 全表拉回 Python 线性比对;改为
  store 按 PK 直查(``get_session_any``),全表查询调用数为 0。

被测对象是 ``awb_common.node_ops.NodeOperations.session_stop``,全部用 fake
host / fake store 驱动,不 spawn 真 daemon、不连真库。
"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path
from typing import Any

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.config import Settings  # noqa: E402
from awb_common.node_ops import NodeOperations  # noqa: E402


class _FakeProjections:
    def user_ids(self) -> set[str]:
        return set()


class _FakeCcMgr:
    """记录每条 request 落在哪个 operator 上;status() 可配置多个 daemon。"""

    def __init__(self, operators: list[str]) -> None:
        self._operators = operators
        self.requests: list[tuple[str, str, dict]] = []
        self.status_queries: list[str | None] = []

    def status(self, only_operator_id: str | None = None) -> dict[str, Any]:
        self.status_queries.append(only_operator_id)
        rows = [
            {"operator": op, "pid": 100 + i, "alive": True, "socket": f"/tmp/{op}.sock"}
            for i, op in enumerate(self._operators)
        ]
        if only_operator_id is not None:
            rows = [row for row in rows if row["operator"] == only_operator_id]
        return {"enabled": True, "daemons": rows}

    def request(self, operator_id: str, method: str, params: dict | None = None, *, timeout: float = 1.0):
        # 与真 CcMgrHost.request 同口径:目标 operator 没有 daemon 在跑就直接抛
        # (ccmgr_not_running),不会“成功发到空气里”。
        if operator_id not in self._operators:
            raise RuntimeError("cc-mgr daemon not running")
        self.requests.append((operator_id, method, dict(params or {})))
        return {"ok": True}


class _FakeCodex:
    def __init__(self) -> None:
        self.requests: list[tuple[str, str, dict]] = []

    def status(self) -> dict[str, Any]:
        return {"enabled": True, "daemons": []}

    def request(self, operator_id: str, method: str, params: dict | None = None, *, timeout: float = 3.0):
        self.requests.append((operator_id, method, dict(params or {})))
        if method == "thread/read":
            return {
                "thread": {
                    "turns": [{"id": "turn_1", "status": "inProgress"}],
                }
            }
        return {}


class _FakeStore:
    """会话行按 PK 返回;记录 list_sessions_all 是否被调用。"""

    def __init__(self, session_row: dict[str, Any] | None) -> None:
        self._session_row = session_row
        self.list_sessions_all_calls = 0
        self.get_session_any_calls: list[str] = []
        self.updates: list[tuple[str, str]] = []

    def list_sessions_all(self, *a: Any, **k: Any) -> list[dict[str, Any]]:
        self.list_sessions_all_calls += 1
        # 旧实现靠全表扫描找行;新实现绝不调用。故意返回空表:
        # 若新实现还在走这条路径,会误报 not_found 而红。
        return []

    def get_session_any(self, session_id: str) -> dict[str, Any] | None:
        self.get_session_any_calls.append(session_id)
        return self._session_row

    def update_session(self, session_id: str, **k: Any) -> None:
        self.updates.append((session_id, str(k.get("status"))))


def _make_ops(store: _FakeStore, ccmgr: _FakeCcMgr, codex: _FakeCodex) -> NodeOperations:
    return NodeOperations(
        store,  # type: ignore[arg-type]
        projections=_FakeProjections(),  # type: ignore[arg-type]
        resources=None,
        ccmgr=ccmgr,  # type: ignore[arg-type]
        codex=codex,  # type: ignore[arg-type]
        settings=Settings(data_dir=Path(tempfile.mkdtemp())),
        admin=None,
    )


def _claude_session(operator_id: str = "op_a") -> dict[str, Any]:
    return {
        "id": "sess_target",
        "operator_id": operator_id,
        "engine": "claude",
        "resume_id": "uuid-1234",
        "status": "idle",
    }


def _codex_session(operator_id: str = "op_a") -> dict[str, Any]:
    return {
        "id": "sess_target",
        "operator_id": operator_id,
        "engine": "codex",
        "resume_id": "thread-9",
        "status": "idle",
    }


def test_claude_stop_requests_exactly_one_daemon() -> None:
    """Claude:3 个 operator 的 daemon 在跑,停止只对目标 operator 单发一次 kill。"""
    store = _FakeStore(_claude_session("op_b"))
    ccmgr = _FakeCcMgr(["op_a", "op_b", "op_c"])
    ops = _make_ops(store, ccmgr, _FakeCodex())

    result = ops.session_stop("sess_target")

    assert result["ok"] is True
    assert result["engine"] == "claude"
    kill_requests = [r for r in ccmgr.requests if r[1] == "session/kill"]
    assert len(kill_requests) == 1, f"daemon 请求数为 {len(ccmgr.requests)},应恒为 1"
    assert kill_requests[0][0] == "op_b", "kill 打到了别的 operator 的 daemon 上"
    assert kill_requests[0][2] == {"sessionId": "sess_target"}
    assert store.updates == [("sess_target", "interrupted")]


def test_claude_stop_does_not_scan_full_session_table() -> None:
    """Claude:找目标会话按 PK 直查,不拉全表。"""
    store = _FakeStore(_claude_session("op_b"))
    ccmgr = _FakeCcMgr(["op_b"])
    ops = _make_ops(store, ccmgr, _FakeCodex())

    ops.session_stop("sess_target")

    assert store.list_sessions_all_calls == 0, "session_stop 仍在全表扫描找会话行"
    assert store.get_session_any_calls == ["sess_target"]


def test_codex_stop_requests_exactly_one_daemon() -> None:
    """Codex(回归,基线校正第 2 条):请求只落在目标 operator,不碰别的 daemon。"""
    store = _FakeStore(_codex_session("op_b"))
    codex = _FakeCodex()
    ccmgr = _FakeCcMgr(["op_a", "op_b", "op_c"])
    ops = _make_ops(store, ccmgr, codex)

    result = ops.session_stop("sess_target")

    assert result["ok"] is True
    assert result["engine"] == "codex"
    touched = {r[0] for r in codex.requests}
    assert touched == {"op_b"}, f"codex 请求落点 {touched},应只命中 op_b"
    methods = [r[1] for r in codex.requests]
    assert "thread/archive" in methods
    assert "turn/interrupt" in methods
    assert ccmgr.requests == [], "codex 会话的停止不该碰 cc-mgr"
    assert store.list_sessions_all_calls == 0


def test_stop_unknown_session_raises_not_found() -> None:
    """PK 查不到的会话照旧报 not_found,语义不变。"""
    store = _FakeStore(None)
    ops = _make_ops(store, _FakeCcMgr([]), _FakeCodex())

    try:
        ops.session_stop("sess_missing")
        raise AssertionError("expected NodeOpsError")
    except Exception as e:  # noqa: BLE001 — NodeOpsError 是 ValueError 子类
        assert type(e).__name__ == "NodeOpsError"
        assert "not found" in str(e)


def test_claude_stop_without_live_daemon_still_marks_interrupted() -> None:
    """daemon 不在(cc-mgr 无 daemon 或单发失败)时:进程已杀、状态照常落 interrupted。"""
    store = _FakeStore(_claude_session("op_b"))
    ccmgr = _FakeCcMgr([])  # 没有任何 daemon
    ops = _make_ops(store, ccmgr, _FakeCodex())

    result = ops.session_stop("sess_target")

    assert result["ok"] is True
    assert result["notified_daemons"] == 0
    assert store.updates == [("sess_target", "interrupted")]


def test_claude_stop_counts_failed_request_as_not_notified() -> None:
    """单发失败(daemon 掉线)如实报告缺口,不假装成功也不广播别的 daemon。"""
    store = _FakeStore(_claude_session("op_b"))
    ccmgr = _FakeCcMgr(["op_b"])

    def boom(operator_id: str, method: str, params: dict | None = None, *, timeout: float = 1.0):
        raise RuntimeError("daemon gone")

    ccmgr.request = boom  # type: ignore[method-assign]
    ops = _make_ops(store, ccmgr, _FakeCodex())

    result = ops.session_stop("sess_target")

    assert result["ok"] is True
    assert result["notified_daemons"] == 0
    assert store.updates == [("sess_target", "interrupted")]
