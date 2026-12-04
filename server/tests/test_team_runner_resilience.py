"""节点 Team 运行的收尾韧性：收尾某步抛错也要上报结果并结束；连不上控制面 / cc-mgr 报可重试的原因；
turn 建好前到的插话等这一轮开始再投；上传解压被打断后能再解压，且不跟 operator 放的软链。"""

from __future__ import annotations

import os
import time
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import awb_node.team.runner as runner_mod
from awb_node.team.engines import ClaudeTurn, TurnRequest, TurnResult
from awb_node.team.runner import CPClient, CPError, RunExecution, TeamRunner


class RecordingCP:
    def __init__(self) -> None:
        self.posts: list[tuple[str, dict[str, Any]]] = []

    def post(self, path: str, body: dict[str, Any], **_: object) -> Any:
        self.posts.append((path, body))
        return {"accepted": True} if path.endswith("/claim") else {}


def _execution(cp: RecordingCP, **runner_attrs: Any) -> RunExecution:
    runner = SimpleNamespace(cp=cp, **runner_attrs)
    return RunExecution(runner, {"run_id": "trn_abcdef123456", "engine": "claude"})  # type: ignore[arg-type]


def test_wrap_up_reports_result_even_if_a_cleanup_step_raises() -> None:
    """记用量这一步抛错：结果照样上报，运行标成 finished（否则节点一直把它报成 running）。"""
    cp = RecordingCP()

    def boom(*_: object) -> None:
        raise RuntimeError("store down")

    ex = _execution(cp, record_usage=boom)
    ex._wrap_up(SimpleNamespace(), TurnResult(failure_reason="timeout", error="x"),
                SimpleNamespace(session_id=None), node_session_id="ns_1", cwd=None, branch=None,
                prepared={}, gc_dir=None)
    assert [p for p, _ in cp.posts] == ["/node/v1/runs/trn_abcdef123456/fail"]


def test_run_marks_finished_when_wrap_up_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    cp = RecordingCP()
    ex = _execution(cp, operator_for=lambda payload: (_ for _ in ()).throw(RuntimeError("no operator")))
    monkeypatch.setattr(RunExecution, "_wrap_up", lambda self, *a, **k: (_ for _ in ()).throw(RuntimeError("x")))
    monkeypatch.setattr(runner_mod, "CLOSE_FLUSH_RETRY_SEC", (0,))
    with pytest.raises(RuntimeError):
        ex.run()
    assert ex.status == "finished"


def test_cp_unreachable_is_a_retryable_cp_error(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(*_: object, **__: object) -> Any:
        raise urllib.error.URLError(ConnectionRefusedError("refused"))

    monkeypatch.setattr(runner_mod.urllib.request, "urlopen", refuse)
    client = CPClient(SimpleNamespace(control_plane_url="http://cp", node_id="n1"), "cred")
    with pytest.raises(CPError) as info:
        client.post("/node/v1/poll", {})
    assert info.value.code == "cp_unreachable"


def test_claude_turn_reports_runtime_recovery_when_ccmgr_unreachable() -> None:
    """cc-mgr 起不来 / 连不上：和中途断开一样报 runtime_recovery（可重试），和 Codex 一致。"""

    def down(_op: object) -> Path:
        raise OSError("no daemon socket")

    req = TurnRequest(session_key="k", cwd="/tmp", model="m", prompt="p", brief="", env={}, mcp_servers={})
    sink = SimpleNamespace(message=lambda *a, **k: None)
    result = ClaudeTurn(ccmgr=SimpleNamespace(ensure_daemon=down), operator=None, req=req, sink=sink).run()
    assert result.failure_reason == "runtime_recovery"


def test_steer_before_turn_waits_until_turn_accepts() -> None:
    """建 turn 前的插话收到就绪通知后只投递、确认一次。"""
    cp = RecordingCP()
    ex = _execution(cp)
    ex.steer("sup_1", "补充一句")
    assert ex._pending_steers == [("sup_1", "补充一句")]
    calls = []
    ex.turn = SimpleNamespace(wait_for_steer=lambda timeout: calls.append(timeout) or True,
                              steer=lambda text: calls.append(text) or True)
    ex._steer_when_ready("sup_1", "补充一句")
    assert calls == [runner_mod.PENDING_STEER_WAIT_SEC, "补充一句"]
    assert cp.posts == [("/node/v1/supplements/sup_1/ack", {"delivered": True, "error": None})]


def test_poll_reports_latest_memory_sample():
    """长轮询带上最近一次内存采样：控制面按它决定还能放几条新运行。"""
    sample = {"at": time.time() - 5, "mem_total": 16, "mem_available": 9, "psi_memory_full_avg10": 0.0}
    runner = TeamRunner(resources=lambda: sample, settings=SimpleNamespace(), store=None, ccmgr=None, codex=None,
                        credential="")
    sent = []

    def post(path, body, timeout):
        sent.append((path, body))
        runner._stop.set()
        return {}

    runner.cp.post = post
    runner._loop()
    (path, body), = sent
    assert path == "/node/v1/poll" and body["runs"] == [] and body["command_results"] == []
    assert {k: v for k, v in body["resources"].items() if k != "age_sec"} == sample
    assert 4 <= body["resources"]["age_sec"] < 30


def test_wrap_up_logs_rejected_report_in_one_line(caplog: pytest.LogCaptureFixture) -> None:
    """CP 拒收回报（运行已不存在）只记一行带错误码的 WARNING，不带堆栈。"""
    class RejectingCP(RecordingCP):
        def post(self, path: str, body: dict[str, Any], **_: object) -> Any:
            raise CPError("run not found", "team_run_not_found", 404)

    ex = _execution(RejectingCP(), record_usage=lambda *a: None)
    with caplog.at_level("WARNING", logger="awb.team.runner"):
        ex._wrap_up(SimpleNamespace(), TurnResult(failure_reason="timeout", error="x"),
                    SimpleNamespace(session_id=None), node_session_id="ns_1", cwd=None, branch=None,
                    prepared={}, gc_dir=None)
    rejected = [r for r in caplog.records if "final report rejected" in r.getMessage()]
    assert len(rejected) == 1 and rejected[0].levelname == "WARNING" and not rejected[0].exc_info
    assert "404" in rejected[0].getMessage() and "team_run_not_found" in rejected[0].getMessage()


def test_final_report_retries_when_control_plane_unreachable(monkeypatch: pytest.MonkeyPatch) -> None:
    """控制面闪断：完成上报退避重发，报上去为止；明确拒收（4xx）不重发。"""
    import threading

    class FlakyCP(RecordingCP):
        def __init__(self) -> None:
            super().__init__()
            self.failures = [CPError("down", "cp_unreachable"), CPError("busy", "", 429), CPError("oops", "", 502)]

        def post(self, path: str, body: dict[str, Any], **kw: object) -> Any:
            if self.failures:
                raise self.failures.pop(0)
            return super().post(path, body, **kw)

    monkeypatch.setattr(runner_mod, "backoff_delay", lambda attempt: 0.0)
    cp = FlakyCP()
    ex = _execution(cp, record_usage=lambda *a: None, _stop=threading.Event())
    ex._wrap_up(SimpleNamespace(), TurnResult(output="ok"), SimpleNamespace(session_id=None),
                node_session_id="ns_1", cwd=None, branch=None, prepared={}, gc_dir=None)
    assert [p for p, _ in cp.posts] == ["/node/v1/runs/trn_abcdef123456/complete"] and not cp.failures


def test_backoff_delay_is_capped_and_jittered() -> None:
    from awb_node.team.runner import backoff_delay, retryable_cp_error

    assert all(0 <= backoff_delay(n) <= min(60, 2 ** (n - 1)) for n in range(1, 12) for _ in range(20))
    assert retryable_cp_error(CPError("x", "cp_unreachable")) and retryable_cp_error(CPError("x", "", 503))
    assert not retryable_cp_error(CPError("x", "team_run_not_found", 404))


def test_reaper_kills_only_processes_of_this_run() -> None:
    """带这次运行标记的进程（含 setsid 脱离进程组的）被收掉；别的运行的、没标记的不动。"""
    import subprocess

    from awb_node.team import reaper

    import sys

    base = {k: v for k, v in os.environ.items() if k != reaper.RUN_ENV}
    # Popen may return before exec has installed the child's environment in /proc.
    # Wait for a child-owned ready signal instead of racing fork/exec or sleeping.
    child = [sys.executable, "-c", "import time; print('ready', flush=True); time.sleep(60)"]
    mine = subprocess.Popen(child, env={**base, reaper.RUN_ENV: "trn_me"}, start_new_session=True,
                            stdout=subprocess.PIPE, text=True)
    other = subprocess.Popen(child, env={**base, reaper.RUN_ENV: "trn_other"}, stdout=subprocess.PIPE, text=True)
    plain = subprocess.Popen(child, env=base, stdout=subprocess.PIPE, text=True)
    try:
        import select
        for process in (mine, other, plain):
            assert select.select([process.stdout], [], [], 5)[0], "child readiness timed out"
            assert process.stdout.readline().strip() == "ready"
        assert reaper.run_processes(os.getuid(), "trn_me") == [mine.pid]
        assert reaper.reap(os.getuid(), "trn_me", grace=2) == 1
        assert mine.wait(5) is not None
        assert other.poll() is None and plain.poll() is None
    finally:
        for p in (mine, other, plain):
            if p.poll() is None:
                p.kill()
            p.wait(timeout=5)
            p.stdout.close()


def test_turn_env_carries_run_marker(monkeypatch: pytest.MonkeyPatch) -> None:
    """两个引擎的环境都带这次运行号，自定义环境变量里写同名键盖不掉。"""
    from awb_node.session import operator_path
    from awb_node.team import reaper

    monkeypatch.setattr(operator_path, "resolve_operator_path", lambda *a, **k: "/bin")
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(port=1), store=None, ccmgr=None, codex=None,
                        credential="")
    monkeypatch.setattr(runner, "resolve_model", lambda op, engine, model: model)
    for engine in ("claude", "codex"):
        payload = {"run_id": "trn_real", "builtin_tools": {"ssh": False, "docs": False}, "engine": engine,
                   "model": "m", "run_token": "t", "env": {reaper.RUN_ENV: "spoof"}}
        monkeypatch.setattr(runner, "_claude_options", lambda: {})
        env = runner.build_turn_request(SimpleNamespace(), payload, cwd="/w", node_session_id="s", ssh=None).env
        assert env[reaper.RUN_ENV] == "trn_real"
