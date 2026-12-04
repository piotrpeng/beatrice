#!/usr/bin/env python3
"""节点侧跨引擎会话回收的单元测试。

被测对象是 ``awb_node.session.reclaim.SessionReclaimer`` 的定时扫描 ``scan_once``:
只依赖两个 host 的 ``status()`` / ``request()`` / ``loaded_thread_states`` 接口,
所以用最小 fake host 驱动, 不 spawn 任何真 daemon。

判据只有一条:闲置时长(两引擎共用)。没有条数上限。
"""

from __future__ import annotations

import sys
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node.session import reclaim as reclaim_mod  # noqa: E402
from awb_node.session.reclaim import SessionReclaimer, scan_interval_s  # noqa: E402


class FakeCcMgr:
    def __init__(self, live: dict[str, list[dict]]) -> None:
        self._live = live
        self.requests: list[tuple[str, str, dict]] = []

    def status(self) -> dict:
        return {
            "enabled": True,
            "daemons": [
                {"operator": op, "pid": 1, "alive": True, "socket": f"/tmp/{op}.sock"}
                for op in self._live
            ],
        }

    def request(self, operator_id: str, method: str, params: dict, *, timeout: float = 1.0):
        if method != "session/list":  # 只记真正的回收动作, 不记候选枚举
            self.requests.append((operator_id, method, dict(params)))
        if method == "session/list":
            return {"sessions": self._live.get(operator_id, [])}
        return {"ok": True}


class FakeCodex:
    def __init__(self, live: dict[str, list[dict]]) -> None:
        self._live = live
        self.requests: list[tuple[str, str, dict]] = []

    def status(self) -> dict:
        return {
            "enabled": True,
            "daemons": [
                {"operator": op, "pid": 2, "alive": True, "socket": f"/tmp/{op}-codex.sock"}
                for op in self._live
            ],
        }

    def loaded_thread_states(self, operator_id: str, *, timeout: float = 3.0):
        return self._live.get(operator_id, [])

    def request(self, operator_id: str, method: str, params: dict, *, timeout: float = 1.0):
        self.requests.append((operator_id, method, dict(params)))
        return {}


def _claude(session_id: str, *, last_ms: int, turn_active: bool = False) -> dict:
    return {
        "sessionId": session_id,
        "alive": True,
        "lastActivityAtMs": last_ms,
        "turnActive": turn_active,
        "killing": False,
    }


def _codex(thread_id: str, *, last_ms: int, turn_active: bool = False) -> dict:
    return {"threadId": thread_id, "lastActivityMs": last_ms, "turnActive": turn_active}


IDLE_MS = 60_000
NOW = 1_000_000
STALE = NOW - IDLE_MS  # 恰好到阈值 → 回收
FRESH = NOW - IDLE_MS + 1  # 差 1ms → 留着


def _patch_policy(monkeypatch) -> None:
    monkeypatch.setattr(reclaim_mod.platset, "sessions_idle_ms", lambda: IDLE_MS)


def _scan(ccmgr, codex) -> dict:
    return SessionReclaimer(ccmgr, codex).scan_once(now_ms=NOW)


def test_evicts_only_idle_sessions_across_engines(monkeypatch) -> None:
    _patch_policy(monkeypatch)
    ccmgr = FakeCcMgr({"alice": [_claude("c-stale", last_ms=STALE), _claude("c-fresh", last_ms=FRESH)]})
    codex = FakeCodex({"alice": [_codex("x-stale", last_ms=STALE), _codex("x-fresh", last_ms=FRESH)]})
    out = _scan(ccmgr, codex)

    assert out == {"evicted": 2}
    assert ccmgr.requests == [("alice", "session/kill", {"sessionId": "c-stale"})]
    assert codex.requests == [("alice", "thread/archive", {"threadId": "x-stale"})]


def test_schedules_the_closest_idle_deadline(monkeypatch) -> None:
    _patch_policy(monkeypatch)
    idle_ms = reclaim_mod.platset.sessions_idle_ms()
    ccmgr = FakeCcMgr({"alice": [_claude("c", last_ms=NOW - idle_ms + 7_000)]})
    codex = FakeCodex({"alice": [_codex("x", last_ms=NOW - idle_ms + 11_000)]})
    reclaimer = SessionReclaimer(ccmgr, codex)
    assert reclaimer.scan_once(now_ms=NOW, operator_ids={"alice"}) == {"evicted": 0}
    assert reclaimer.next_check_s == 7


def test_no_count_cap(monkeypatch) -> None:
    # 多少条都不挤:全都没闲置到阈值就一条不动。
    _patch_policy(monkeypatch)
    ccmgr = FakeCcMgr({"alice": [_claude(f"c{i}", last_ms=FRESH) for i in range(30)]})
    codex = FakeCodex({"alice": [_codex(f"x{i}", last_ms=FRESH) for i in range(30)]})
    assert _scan(ccmgr, codex) == {"evicted": 0}
    assert ccmgr.requests == [] and codex.requests == []


def test_skips_session_mid_turn(monkeypatch) -> None:
    _patch_policy(monkeypatch)
    ccmgr = FakeCcMgr({"alice": [_claude("c-busy", last_ms=0, turn_active=True)]})
    codex = FakeCodex({"alice": [_codex("x-busy", last_ms=0, turn_active=True)]})
    assert _scan(ccmgr, codex) == {"evicted": 0}
    assert ccmgr.requests == [] and codex.requests == []


def test_scans_every_operator_with_live_daemon(monkeypatch) -> None:
    _patch_policy(monkeypatch)
    ccmgr = FakeCcMgr({"alice": [_claude("c-a", last_ms=STALE)]})
    codex = FakeCodex({"bob": [_codex("x-b", last_ms=STALE)]})
    assert _scan(ccmgr, codex) == {"evicted": 2}
    assert ccmgr.requests == [("alice", "session/kill", {"sessionId": "c-a"})]
    assert codex.requests == [("bob", "thread/archive", {"threadId": "x-b"})]


def test_eviction_failure_is_isolated(monkeypatch) -> None:
    _patch_policy(monkeypatch)

    class BoomCcMgr(FakeCcMgr):
        def request(self, operator_id, method, params, *, timeout=1.0):
            if method == "session/kill":
                raise RuntimeError("daemon gone")
            return super().request(operator_id, method, params, timeout=timeout)

    ccmgr = BoomCcMgr({"alice": [_claude("c-stale", last_ms=STALE)]})
    codex = FakeCodex({"alice": [_codex("x-stale", last_ms=STALE)]})
    out = _scan(ccmgr, codex)

    assert out == {"evicted": 1}
    assert ("alice", "thread/archive", {"threadId": "x-stale"}) in codex.requests


def test_policy_read_failure_evicts_nothing(monkeypatch) -> None:
    def boom() -> int:
        raise RuntimeError("db down")

    monkeypatch.setattr(reclaim_mod.platset, "sessions_idle_ms", boom)
    ccmgr = FakeCcMgr({"alice": [_claude("c-stale", last_ms=0)]})
    assert _scan(ccmgr, FakeCodex({})) == {"evicted": 0}
    assert ccmgr.requests == []


def test_scan_interval_tracks_idle_threshold() -> None:
    assert scan_interval_s(60_000) == 20.0
    assert scan_interval_s(1_800_000) == 60.0


def test_empty_codex_thread_falls_back_to_delete(monkeypatch) -> None:
    """没跑过轮、磁盘无 rollout 的 thread:archive 报 no rollout found,改用 delete。

    archive 对空 thread 直接失败(实测),于是这种 thread 回收不掉、白占内存。
    delete 能删掉它,所以撞到 no rollout 必须回退;这条正是 L3 走查在真实节点上
    发现的「有 loaded thread 却既无会话行、又无 rollout 文件」的孤儿。
    """
    _patch_policy(monkeypatch)

    class EmptyThreadCodex(FakeCodex):
        def request(self, operator_id, method, params, *, timeout=1.0):
            self.requests.append((operator_id, method, dict(params)))
            if method == "thread/archive":
                raise RuntimeError(
                    f"codex thread/archive error: no rollout found for thread id {params['threadId']}"
                )
            return {}

    codex = EmptyThreadCodex({"alice": [_codex("thread-empty", last_ms=STALE)]})
    out = _scan(FakeCcMgr({}), codex)

    assert out["evicted"] == 1, "空 thread 必须被回收成功, 不能算 evict_failed"
    methods = [m for _, m, _ in codex.requests]
    assert methods == ["thread/archive", "thread/delete"], methods


def test_real_codex_archive_failure_is_not_deleted(monkeypatch) -> None:
    """非空 thread 的 archive 失败**不**回退 delete:archive 保留历史, delete 不可逆。

    只有 "no rollout found"(空 thread)才值得 delete;其它错误(daemon 掉线、
    超时)一律按失败计,留给下一轮重试,绝不误删真会话的 rollout。
    """
    _patch_policy(monkeypatch)

    class FlakyCodex(FakeCodex):
        def request(self, operator_id, method, params, *, timeout=1.0):
            self.requests.append((operator_id, method, dict(params)))
            if method == "thread/archive":
                raise RuntimeError("codex control request failed: daemon gone")
            return {}

    codex = FlakyCodex({"alice": [_codex("thread-real", last_ms=STALE)]})
    out = _scan(FakeCcMgr({}), codex)

    assert out["evicted"] == 0
    methods = [m for _, m, _ in codex.requests]
    assert methods == ["thread/archive"], methods


# -- 这一轮收尾了、后台还有活 ------------------------------------------------------

CAP = reclaim_mod.BACKGROUND_IDLE_CAP_MS
LATE = 10 * CAP  # 现在时刻放远，好让「超过上限」可表达


def _scan_at(ccmgr, codex, now: int) -> dict:
    return SessionReclaimer(ccmgr, codex).scan_once(now_ms=now)


class FakeCodexWithRollouts(FakeCodex):
    def __init__(self, live, rollouts: dict[str, Path]) -> None:
        super().__init__(live)
        self._rollouts = rollouts

    def rollout_path(self, operator_id: str, thread_id: str):
        return self._rollouts.get(thread_id)


def test_claude_with_background_tasks_waits_until_cap(monkeypatch) -> None:
    _patch_policy(monkeypatch)
    busy = {**_claude("c-bg", last_ms=LATE - CAP + 1), "backgroundTasks": 1}
    ccmgr = FakeCcMgr({"alice": [busy]})
    assert _scan_at(ccmgr, FakeCodex({}), LATE) == {"evicted": 0}
    busy["lastActivityAtMs"] = LATE - CAP  # 挂了 24 小时没动静：照样收，不让它永远占着
    assert _scan_at(ccmgr, FakeCodex({}), LATE) == {"evicted": 1}


def test_codex_parent_kept_while_subagent_thread_runs(monkeypatch) -> None:
    _patch_policy(monkeypatch)
    parent = _codex("x-parent", last_ms=STALE)
    grand = _codex("x-grand", last_ms=STALE)
    child = {**_codex("x-child", last_ms=STALE, turn_active=True), "parentThreadId": "x-parent"}
    grandchild = {**_codex("x-gc", last_ms=STALE, turn_active=True), "parentThreadId": "x-grand"}
    grand["parentThreadId"] = "x-root"
    root = _codex("x-root", last_ms=STALE)
    codex = FakeCodex({"alice": [parent, child, root, grand, grandchild]})
    assert _scan(FakeCcMgr({}), codex) == {"evicted": 0}

    child["turnActive"] = False
    grandchild["turnActive"] = False
    assert _scan(FakeCcMgr({}), codex) == {"evicted": 5}


def _rollout(tmp_path: Path, name: str, *, continued: bool) -> Path:
    import json

    lines = [
        {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "t1"}},
        {"type": "response_item", "payload": {"type": "custom_tool_call_output", "output": "Script running with cell ID 1\nWall time 31.0 seconds\nOutput:\n"}},
        {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t1"}},
    ]
    if continued:
        lines += [
            {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "t2"}},
            {"type": "response_item", "payload": {"type": "custom_tool_call_output", "output": "done\n"}},
            {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t2"}},
        ]
    path = tmp_path / f"rollout-x-{name}.jsonl"
    path.write_text("".join(json.dumps(o) + "\n" for o in lines))
    return path


def test_rollout_pending_yield_detection(tmp_path) -> None:
    assert reclaim_mod.rollout_has_pending_yield(_rollout(tmp_path, "a", continued=False)) is True
    assert reclaim_mod.rollout_has_pending_yield(_rollout(tmp_path, "b", continued=True)) is False
    # 引用到的文案（不在行首、没有 Wall time 帧）不算。
    quoted = tmp_path / "rollout-x-c.jsonl"
    quoted.write_text('{"type":"response_item","payload":{"output":"grep: \\"Script running with cell ID 3\\""}}\n')
    assert reclaim_mod.rollout_has_pending_yield(quoted) is False


def test_codex_thread_with_pending_yield_is_kept(monkeypatch, tmp_path) -> None:
    _patch_policy(monkeypatch)
    rollouts = {
        "x-yield": _rollout(tmp_path, "x-yield", continued=False),
        "x-done": _rollout(tmp_path, "x-done", continued=True),
    }
    codex = FakeCodexWithRollouts(
        {"alice": [_codex("x-yield", last_ms=STALE), _codex("x-done", last_ms=STALE)]}, rollouts
    )
    assert _scan(FakeCcMgr({}), codex) == {"evicted": 1}
    assert codex.requests == [("alice", "thread/archive", {"threadId": "x-done"})]


GIB = 1024**3


def _sample(available_gib: float, total_gib: float = 16) -> dict:
    return {"mem_total": int(total_gib * GIB), "mem_available": int(available_gib * GIB)}


def _scan_with_memory(monkeypatch, sample, *, idle_ms: int, idle_for_ms: int) -> int:
    monkeypatch.setattr(reclaim_mod.platset, "sessions_idle_ms", lambda: idle_ms)
    ccmgr = FakeCcMgr({"alice": [_claude("c1", last_ms=NOW - idle_for_ms)]})
    codex = FakeCodex({"alice": [_codex("x1", last_ms=NOW - idle_for_ms)]})
    return SessionReclaimer(ccmgr, codex, resources=lambda: sample).scan_once(now_ms=NOW)["evicted"]


def test_tight_memory_reclaims_idle_sessions_after_five_minutes(monkeypatch) -> None:
    thirty_min, five_min = 30 * 60_000, reclaim_mod.PRESSURE_IDLE_MS
    # 可用 3G / 16G（不到 25%）：闲了 5 分钟的两个引擎会话都收。
    assert _scan_with_memory(monkeypatch, _sample(3), idle_ms=thirty_min, idle_for_ms=five_min) == 2
    # 差一点不到 5 分钟：不收，免得刚 resume 回来又被收掉。
    assert _scan_with_memory(monkeypatch, _sample(3), idle_ms=thirty_min, idle_for_ms=five_min - 1) == 0
    # 内存够（5G / 16G）或没有采样：照管理端的 30 分钟。
    assert _scan_with_memory(monkeypatch, _sample(5), idle_ms=thirty_min, idle_for_ms=five_min) == 0
    assert _scan_with_memory(monkeypatch, None, idle_ms=thirty_min, idle_for_ms=five_min) == 0


def test_tight_memory_never_lengthens_a_shorter_setting(monkeypatch) -> None:
    assert _scan_with_memory(monkeypatch, _sample(1), idle_ms=60_000, idle_for_ms=60_000) == 2


def test_tight_memory_still_spares_running_and_background_sessions(monkeypatch) -> None:
    monkeypatch.setattr(reclaim_mod.platset, "sessions_idle_ms", lambda: 30 * 60_000)
    old = NOW - reclaim_mod.PRESSURE_IDLE_MS
    background = {**_claude("c-bg", last_ms=old), "backgroundTasks": 1}
    ccmgr = FakeCcMgr({"alice": [_claude("c-busy", last_ms=old, turn_active=True), background]})
    codex = FakeCodex({"alice": [_codex("x-busy", last_ms=old, turn_active=True)]})
    out = SessionReclaimer(ccmgr, codex, resources=lambda: _sample(1)).scan_once(now_ms=NOW)
    assert out == {"evicted": 0}
