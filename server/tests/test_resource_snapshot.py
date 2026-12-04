from __future__ import annotations

import json
import socket
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from awb_node.session.ccmgr import CcMgrHost
from awb_common.config import Settings
from awb_common.quota import disk as quota_disk
from awb_node import resources
from awb_node.resources import ResourceSnapshotService, _PAGE_SIZE, _proc_cpu_total
from awb_node.rpc import RpcRouter
from awb_common.store.types import AuthContext, Operator, Workspace


class FakeProc:
    def __init__(self, pid: int, alive: bool = True) -> None:
        self.pid = pid
        self._alive = alive

    def poll(self):
        return None if self._alive else 1


class FakeStore:
    def __init__(self, operator: Operator, workspace: Workspace) -> None:
        self.operator = operator
        self.workspace = workspace
        self.operator_calls = 0

    def list_operators(self):
        self.operator_calls += 1
        return [self.operator]

    def list_workspaces(self, operator):
        assert operator.id == self.operator.id
        return [self.workspace]


class FakeCcMgr:
    def __init__(self, pid: int, *, fail_sessions: bool = False) -> None:
        self.pid = pid
        self.fail_sessions = fail_sessions
        self.status_args = []

    def status(self, only_operator_id=None):
        self.status_args.append(only_operator_id)
        rows = [{"operator": "op_1", "pid": self.pid, "alive": True, "socket": "/tmp/a"}]
        if only_operator_id is not None:
            rows = [row for row in rows if row["operator"] == only_operator_id]
        return {"enabled": True, "daemons": rows}

    def request(self, operator_id, method, params, *, timeout):
        assert operator_id == "op_1"
        assert method == "session/list"
        assert timeout < 1
        if self.fail_sessions:
            raise TimeoutError("daemon slow")
        return {
            "sessions": [
                {
                    "sessionId": "live",
                    "alive": True,
                    "startedAt": "2026-01-01T00:00:00Z",
                    "lastEventAt": "2026-01-01T00:01:00Z",
                },
                {"sessionId": "dead", "alive": False},
            ]
        }


def _operator(root: Path) -> Operator:
    return Operator(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root=str(root),
        created_at="2026-01-01T00:00:00+00:00",
        workspace_quota_bytes=1000,
    )


def _write_proc_stat(proc_root: Path, total_ticks: int) -> None:
    (proc_root / "stat").write_text(f"cpu  {total_ticks} 0 0 0 0 0 0 0 0 0\n", encoding="utf-8")


def _write_pid_stat(proc_root: Path, pid: int, ppid: int, ticks: int, rss_pages: int) -> None:
    folder = proc_root / str(pid)
    folder.mkdir(parents=True)
    fields = ["S", str(ppid)] + ["0"] * 9 + [str(ticks), "0"] + ["0"] * 8 + [str(rss_pages)]
    (folder / "stat").write_text(f"{pid} (claude worker) " + " ".join(fields), encoding="utf-8")


def _write_pid_smaps(proc_root: Path, pid: int, pss_kb: int) -> None:
    (proc_root / str(pid) / "smaps_rollup").write_text(
        f"Rss:       {pss_kb * 4} kB\nPss:       {pss_kb} kB\n", encoding="utf-8"
    )


def _fixture(tmp_path: Path, *, fail_sessions: bool = False):
    data = tmp_path / "data"
    workspace_path = data / "operators" / "alice" / "workspaces" / "project"
    workspace_path.mkdir(parents=True)
    (workspace_path / "file.bin").write_bytes(b"x" * 100)
    (data / "operators" / "alice" / "state").mkdir(parents=True)
    (data / "operators" / "alice" / "state" / "state.bin").write_bytes(b"y" * 50)
    op = _operator(data / "operators" / "alice")
    ws = Workspace("ws_1", op.id, "project", str(workspace_path), "2026-01-01")

    proc_root = tmp_path / "proc"
    (proc_root / "self").mkdir(parents=True)
    _write_proc_stat(proc_root, 1000)
    (proc_root / "meminfo").write_text(
        "MemTotal: 8000 kB\nMemAvailable: 3000 kB\n", encoding="utf-8"
    )
    _write_pid_stat(proc_root, 100, 1, 20, 10)
    _write_pid_stat(proc_root, 101, 100, 30, 20)
    _write_pid_stat(proc_root, 999, 1, 500, 100)
    # 100/101 给 smaps_rollup（走 PSS 口径）；999 故意不给，验证退回 stat 的 RSS。
    _write_pid_smaps(proc_root, 100, 5)
    _write_pid_smaps(proc_root, 101, 8)
    (proc_root / "self" / "cgroup").write_text("0::/awb\n", encoding="utf-8")

    cgroup_root = tmp_path / "cgroup"
    cg = cgroup_root / "awb"
    cg.mkdir(parents=True)
    (cgroup_root / "cgroup.controllers").write_text("cpu memory", encoding="utf-8")
    (cg / "cpu.max").write_text("200000 100000", encoding="utf-8")
    (cg / "cpu.stat").write_text("usage_usec 1000000\n", encoding="utf-8")
    (cg / "memory.current").write_text("4000", encoding="utf-8")
    (cg / "memory.max").write_text("10000", encoding="utf-8")

    store = FakeStore(op, ws)
    ccmgr = FakeCcMgr(100, fail_sessions=fail_sessions)
    settings = Settings(data_dir=data)
    service = ResourceSnapshotService(
        store, settings, ccmgr, proc_root=proc_root, cgroup_root=cgroup_root, cache_ttl=10
    )
    return service, store, ccmgr, cg


def test_resource_snapshot_uses_cgroup_and_aggregates_operator(tmp_path: Path) -> None:
    service, store, _ccmgr, cg = _fixture(tmp_path)
    with patch("awb_common.quota.disk.platset.workspace_quota_enabled", return_value=False):
        first = service.snapshot()
        assert first["system"]["cpu"]["source"] == "cgroup_v2"
        assert first["system"]["cpu"]["capacity_cores"] == 2.0
        assert first["system"]["cpu"]["usage_percent"] is None
        assert first["system"]["memory"] == {
            "available": True,
            "source": "cgroup_v2",
            "total_bytes": 10000,
            "used_bytes": 4000,
            "available_bytes": 6000,
        }
        op = first["operators"][0]
        assert op["claude"]["process_count"] == 2
        # PSS 口径：100+101 的 Pss 加总 13 kB，不是 stat RSS 直加的 30 页——
        # 回退成 RSS 直加这条断言立刻红。
        assert op["claude"]["rss_bytes"] == 13 * 1024
        assert op["claude"]["live_sessions"]["count"] == 1
        assert op["display_name"] == "Alice"
        assert op["last_activity_at"] == "2026-01-01T00:01:00Z"
        assert op["disk"]["total_usage_bytes"] == 150
        assert op["disk"]["quota_bytes"] == 1000
        assert op["disk"]["workspaces"][0]["usage_bytes"] == 100

        assert service.snapshot() is first
        assert store.operator_calls == 1
        (cg / "cpu.stat").write_text("usage_usec 3000000\n", encoding="utf-8")
        with patch("awb_node.resources.time.monotonic", return_value=2.0):
            service._cpu_sample = (1.0, 1_000_000, "cgroup_v2")
            refreshed = service.snapshot(refresh=True)
        assert refreshed["system"]["cpu"]["usage_percent"] == 100.0


class FakeCodexHost:
    """只提供 _daemon_pids_for / _live_codex_sessions 要的那两个方法。"""

    def __init__(self, pid: int) -> None:
        self.pid = pid

    def status(self, only_operator_id=None):
        rows = [{"operator": "op_1", "pid": self.pid, "alive": True, "socket": "/tmp/c"}]
        if only_operator_id is not None:
            rows = [row for row in rows if row["operator"] == only_operator_id]
        return {"enabled": True, "daemons": rows}

    def loaded_thread_states(self, operator_id, *, timeout=3.0):
        return [{"threadId": "thread-1", "lastActivityMs": 0, "turnActive": False}]


def _counting_scan(scans: list[Path]):
    real = resources._scan_processes

    def counting(proc_root: Path):
        scans.append(proc_root)
        return real(proc_root)

    return counting


def test_proc_scanned_once_per_snapshot(tmp_path: Path) -> None:
    """一次快照只扫一遍 /proc，两个引擎的进程树共用这一份结果。

    每棵树各扫一遍时，N 个 operator 要扫 2N 遍（claude + codex 各一次），而单遍
    的成本本身又随机器上的进程数增长——合起来是平方级，心跳每 15 秒付一次。
    """
    service, _store, _ccmgr, _cg = _fixture(tmp_path)
    service.codex = FakeCodexHost(999)  # type: ignore[assignment]
    scans: list[Path] = []

    with patch("awb_common.quota.disk.platset.workspace_quota_enabled", return_value=False), patch.object(
        resources, "_scan_processes", _counting_scan(scans)
    ):
        snap = service.snapshot(refresh=True)

    assert len(scans) == 1, f"一次快照扫了 {len(scans)} 遍 /proc"
    op = snap["operators"][0]
    assert op["claude"]["process_count"] == 2  # pid 100 带一个子进程 101
    assert op["codex"]["process_count"] == 1  # pid 999 是独苗
    # 999 没有 smaps_rollup：退回 stat 的 RSS（100 页），不是记 0。
    assert op["codex"]["rss_bytes"] == 100 * _PAGE_SIZE


def test_proc_not_scanned_when_no_daemon_running(tmp_path: Path) -> None:
    """一个 daemon 都没有就没有进程树要求，别白扫。"""
    service, _store, _ccmgr, _cg = _fixture(tmp_path)
    service.ccmgr = None  # type: ignore[assignment]
    scans: list[Path] = []

    with patch("awb_common.quota.disk.platset.workspace_quota_enabled", return_value=False), patch.object(
        resources, "_scan_processes", _counting_scan(scans)
    ):
        snap = service.snapshot(refresh=True)

    assert scans == []
    assert snap["operators"][0]["claude"]["process_count"] == 0


def test_snapshot_lists_only_operators_active_on_this_node(tmp_path: Path) -> None:
    """迁走、删掉的账号在节点库留着 active=0 的行，不进快照，否则快照随删号次数无限变大；
    停用的账号也是 active=0，但仍在册，照常显示。"""
    service, store, _ccmgr, _cg = _fixture(tmp_path)
    base = store.operator.__dict__
    gone = store.operator.__class__(**{**base, "id": "op_gone", "name": "gone", "active": False})
    suspended = store.operator.__class__(
        **{**base, "id": "op_sus", "name": "sus", "active": False, "lifecycle": "suspended"}
    )
    store.list_operators = lambda: [store.operator, gone, suspended]  # type: ignore[method-assign]
    store.list_workspaces = lambda op: [store.workspace] if op.id == store.operator.id else []  # type: ignore[method-assign]

    with patch("awb_common.quota.disk.platset.workspace_quota_enabled", return_value=False):
        snap = service.snapshot(refresh=True)

    assert [row["operator_id"] for row in snap["operators"]] == [store.operator.name, "sus"]


def test_proc_cpu_counter_excludes_idle_and_iowait(tmp_path: Path) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    (proc_root / "stat").write_text("cpu  100 10 20 300 40 5 6 7\n", encoding="utf-8")
    assert _proc_cpu_total(proc_root) == 148


def test_session_list_failure_degrades_per_operator(tmp_path: Path) -> None:
    service, _store, _ccmgr, _cg = _fixture(tmp_path, fail_sessions=True)
    with patch("awb_common.quota.disk.platset.workspace_quota_enabled", return_value=False):
        sessions = service.snapshot()["operators"][0]["claude"]["live_sessions"]
    assert sessions["available"] is False
    assert sessions["count"] is None
    assert "daemon slow" in sessions["error"]


def test_heartbeat_snapshot_skips_agent_session_probe(tmp_path: Path) -> None:
    """心跳那份快照不许碰 daemon：每个 operator 一条新 unix 连接是纯浪费。"""
    service, _store, ccmgr, _cg = _fixture(tmp_path)
    calls: list[str] = []
    real_request = ccmgr.request

    def spy(operator_id, method, params, *, timeout):
        calls.append(method)
        return real_request(operator_id, method, params, timeout=timeout)

    ccmgr.request = spy
    with patch("awb_common.quota.disk.platset.workspace_quota_enabled", return_value=False):
        snapshot = service.snapshot(refresh=True, probe_agent_sessions=False)

    assert calls == []
    assert snapshot["operators"][0]["claude"]["live_sessions"]["available"] is False
    # 只关掉探测，别的照旧在。
    assert snapshot["operators"][0]["claude"]["process_count"] == 2


def test_on_demand_snapshot_still_probes_agent_sessions(tmp_path: Path) -> None:
    service, _store, ccmgr, _cg = _fixture(tmp_path)
    calls: list[str] = []
    real_request = ccmgr.request

    def spy(operator_id, method, params, *, timeout):
        calls.append(method)
        return real_request(operator_id, method, params, timeout=timeout)

    ccmgr.request = spy
    with patch("awb_common.quota.disk.platset.workspace_quota_enabled", return_value=False):
        snapshot = service.snapshot(refresh=True)

    assert calls == ["session/list"]
    assert snapshot["operators"][0]["claude"]["live_sessions"]["count"] == 1


def test_snapshot_without_probe_never_poisons_the_cache(tmp_path: Path) -> None:
    """不带探测的那份缺 live_sessions，不能进缓存去回答按需路径。"""
    service, _store, _ccmgr, _cg = _fixture(tmp_path)
    with patch("awb_common.quota.disk.platset.workspace_quota_enabled", return_value=False):
        service.snapshot(probe_agent_sessions=False)
        # 缓存仍为空，所以这次是现采的完整快照。
        sessions = service.snapshot()["operators"][0]["claude"]["live_sessions"]
    assert sessions["count"] == 1


def test_ccmgr_request_performs_hello_then_session_list(tmp_path: Path) -> None:
    if not hasattr(socket, "AF_UNIX"):
        pytest.skip("unix sockets unavailable")
    sock_path = tmp_path / "daemon.sock"
    bundle = tmp_path / "cc-mgr.mjs"
    bundle.write_text("bundle", encoding="utf-8")
    host = CcMgrHost(Settings(data_dir=tmp_path, cc_mgr_bundle=bundle))
    op = _operator(tmp_path / "op")
    host._procs[op.id] = FakeProc(123)  # type: ignore[assignment]
    host._op_refs[op.id] = op

    received = []
    ready = threading.Event()

    def server():
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
            listener.bind(str(sock_path))
            listener.listen(1)
            ready.set()
            conn, _ = listener.accept()
            with conn, conn.makefile("rb") as reader:
                for result in ({"protocolVersion": 3}, {"sessions": [{"alive": True}]}):
                    request = json.loads(reader.readline())
                    received.append(request)
                    conn.sendall(
                        (json.dumps({"type": "response", "id": request["id"], "result": result}) + "\n").encode()
                    )

    thread = threading.Thread(target=server)
    thread.start()
    ready.wait(1)
    with patch.object(host, "socket_path", return_value=sock_path):
        result = host.request(op.id, "session/list", timeout=1)
    thread.join(1)
    assert result["sessions"][0]["alive"] is True
    assert [request["method"] for request in received] == ["protocol/hello", "session/list"]


def test_ccmgr_status_scoping(tmp_path: Path) -> None:
    op = _operator(tmp_path / "op")
    store = SimpleNamespace()
    ccmgr = FakeCcMgr(100)
    router = RpcRouter(store, ccmgr=ccmgr, settings=Settings(data_dir=tmp_path))  # type: ignore[arg-type]
    operator_ctx = AuthContext(kind="operator", operator=op)
    admin_ctx = AuthContext(kind="admin")

    assert router.ccmgr_status(operator_ctx, {})["daemons"][0]["operator"] == op.id
    assert ccmgr.status_args[-1] == op.id
    router.ccmgr_status(admin_ctx, {})
    assert ccmgr.status_args[-1] is None


class FakeCcMgrTwoOperators:
    """两个 operator 各有一个 daemon，用来验证 ccmgr_ensure 不会把全节点状态还给调用方。"""

    def __init__(self) -> None:
        self.enabled = True
        self.status_args: list[str | None] = []

    def ensure_daemon(self, operator):
        return Path(f"/tmp/{operator.id}.sock")

    def status(self, only_operator_id=None):
        self.status_args.append(only_operator_id)
        rows = [
            {"operator": "op_1", "pid": 100, "alive": True, "socket": "/tmp/op_1.sock"},
            {"operator": "op_2", "pid": 200, "alive": True, "socket": "/tmp/op_2.sock"},
        ]
        if only_operator_id is not None:
            rows = [row for row in rows if row["operator"] == only_operator_id]
        return {"enabled": True, "daemons": rows}


def test_ccmgr_ensure_only_returns_callers_own_status(tmp_path: Path) -> None:
    op_a = _operator(tmp_path / "op_a")
    op_b = Operator(
        id="op_2",
        name="bob",
        display_name="Bob",
        personal_root=str(tmp_path / "op_b"),
        created_at="2026-01-01T00:00:00+00:00",
    )
    store = SimpleNamespace()
    ccmgr = FakeCcMgrTwoOperators()
    router = RpcRouter(store, ccmgr=ccmgr, settings=Settings(data_dir=tmp_path))  # type: ignore[arg-type]

    result = router.ccmgr_ensure(AuthContext(kind="operator", operator=op_a), {})
    daemons = result["status"]["daemons"]
    assert [row["operator"] for row in daemons] == ["op_1"]
    assert ccmgr.status_args[-1] == "op_1"

    result_b = router.ccmgr_ensure(AuthContext(kind="operator", operator=op_b), {})
    assert [row["operator"] for row in result_b["status"]["daemons"]] == ["op_2"]


@pytest.mark.parametrize("sid", ["../../other", "/etc", "a/b"])
def test_workflow_progress_get_rejects_path_like_sdk_session_id(tmp_path: Path, sid: str) -> None:
    from awb_node.rpc import RpcError

    op = _operator(tmp_path / "op")
    router = RpcRouter(SimpleNamespace(), settings=Settings(data_dir=tmp_path))  # type: ignore[arg-type]
    with pytest.raises(RpcError) as exc:
        router.workflow_progress_get(
            AuthContext(kind="operator", operator=op),
            {"task_id": "t1", "working_dir": "/w", "sdk_session_id": sid},
        )
    assert exc.value.code == "bad_params"


def test_heartbeat_disk_usage_uses_longer_cache_age(tmp_path: Path) -> None:
    """磁盘用量要整树遍历：心跳只做展示，按传进来的缓存期取，不跟着配额的 30 秒走。"""
    service, _store, _ccmgr, _cg = _fixture(tmp_path)
    ages: list[float] = []

    def fake_breakdown(root, *, max_age):
        ages.append(max_age)
        return 0, {}

    with patch("awb_common.quota.disk.platset.workspace_quota_enabled", return_value=False), patch(
        "awb_node.resources.quota.usage_breakdown", side_effect=fake_breakdown
    ):
        service.snapshot(refresh=True, probe_agent_sessions=False, disk_max_age=300.0)
        service.snapshot(refresh=True)

    assert ages == [300.0, quota_disk.CACHE_MAX_AGE_SEC]
