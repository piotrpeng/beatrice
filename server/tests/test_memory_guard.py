#!/usr/bin/env python3
"""节点内存保护：用假的 /proc 驱动，不碰真进程。"""

from __future__ import annotations

import json
import logging
import os
import signal
import sys
import threading
from dataclasses import replace
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node import memory_guard as mg  # noqa: E402

GIB_KB = 1024 * 1024


def write_system(proc: Path, *, total_kb=16 * GIB_KB, available_kb=GIB_KB, psi_full=30.0, oom_kill=5) -> None:
    (proc / "pressure").mkdir(parents=True, exist_ok=True)
    (proc / "meminfo").write_text(
        f"MemTotal: {total_kb} kB\nMemAvailable: {available_kb} kB\nSwapTotal: {4 * GIB_KB} kB\nSwapFree: {GIB_KB} kB\n"
    )
    full = f"some avg10=1.00 avg60=1.00 avg300=1.00 total=1\nfull avg10={psi_full} avg60={psi_full} avg300=0.00 total=1\n"
    (proc / "pressure" / "memory").write_text(full)
    (proc / "pressure" / "io").write_text(full)
    (proc / "vmstat").write_text(f"pswpin 1\noom_kill {oom_kill}\n")


def write_process(
    proc: Path, pid: int, *, uid=30004, rss_kb=0, swap_kb=0, argv=("node", "tsc"), name="node", ppid=1
) -> None:
    entry = proc / str(pid)
    entry.mkdir(parents=True)
    (entry / "status").write_text(
        f"Name:\t{name}\nPPid:\t{ppid}\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\nGid:\t{uid}\t{uid}\t{uid}\t{uid}\n"
        f"VmRSS:\t{rss_kb} kB\nVmSwap:\t{swap_kb} kB\n"
    )
    (entry / "cmdline").write_text("\0".join(argv) + "\0")


def make_guard(tmp_path: Path, proc: Path, *, enabled=True) -> tuple[mg.MemoryGuard, list[tuple[int, int]]]:
    killed: list[tuple[int, int]] = []
    guard = mg.MemoryGuard(
        tmp_path, enabled=enabled, uid_min=30003, uid_max=39999, proc_root=proc,
        kill=lambda pid, sig: killed.append((pid, sig)),
        notify=lambda path, uid, gid, message: guard.notices.append((path, uid, gid, message)),
    )
    guard.notices = []
    return guard, killed


def write_tool_tree(proc: Path) -> None:
    """cc-mgr 下的 Claude CLI 拉起 bash，bash 再跑一个吃内存的构建。"""
    write_process(proc, 5, uid=30004, argv=("/usr/local/bin/node", "/opt/awb/cc-mgr/cc-mgr.mjs", "daemon"))
    write_process(proc, 6, uid=30004, ppid=5, argv=("/data/engine-runtimes/claude/current/claude", "--print"))
    write_process(proc, 7, uid=30004, ppid=6, argv=("/bin/bash", "-c", "make -j16 > build.log 2>&1"), name="bash")
    write_process(proc, 8, uid=30004, ppid=7, argv=("make", "-j16"), name="make")
    write_process(proc, 9, uid=30004, ppid=8, rss_kb=6 * GIB_KB, argv=("cc1plus", "big.cpp"), name="cc1plus")


@pytest.fixture
def proc(tmp_path: Path) -> Path:
    root = tmp_path / "proc"
    write_system(root)
    return root


@pytest.fixture(autouse=True)
def propagate_guard_logs(caplog: pytest.LogCaptureFixture) -> None:
    mg.log.propagate = True
    caplog.set_level(logging.INFO, logger=mg.log.name)


@pytest.mark.parametrize(
    ("available_kb", "psi_full", "expected"),
    [
        (GIB_KB, 30.0, True),
        (6 * GIB_KB, 30.0, False),  # 可用内存还够：换页压力不是内存耗尽造成的
        (GIB_KB, 5.0, False),  # 内存紧但没卡住：缓存用得满很正常
    ],
)
def test_under_pressure_needs_low_memory_and_stall(proc, available_kb, psi_full, expected):
    write_system(proc, available_kb=available_kb, psi_full=psi_full)
    assert mg.under_pressure(mg.read_sample(proc)) is expected


def test_no_psi_never_counts_as_pressure(proc):
    (proc / "pressure" / "memory").unlink()
    assert mg.under_pressure(mg.read_sample(proc)) is False


@pytest.mark.parametrize(("stable", "expected_index"), [(False, 5), (True, None)])
def test_replay_swap_exhaustion_before_psi_spikes(tmp_path, proc, monkeypatch, stable, expected_index):
    # 16:02:25 起，每 15 秒一个样本，按故障现场的 MiB 和 PSI 回放。
    readings = [(9622, 152, 1.63), (8026, 0, 3.08), (7072, 0, 2.02),
                (6371, 0, 1.36), (5189, 0, 3.91), (3253, 0, 4.16),
                (3618, 0, 1.46), (2893, 0, 0.73), (1950, 0, 2.38)]
    base = mg.read_sample(proc)
    write_process(proc, 10, rss_kb=4745 * 1024)
    write_process(proc, 11, rss_kb=3987 * 1024)
    guard, killed = make_guard(tmp_path, proc)
    mib = 1024**2
    for index, (available, swap_free, psi) in enumerate(readings):
        sample = replace(base, at=1000 + index * 15, mem_total=15474 * mib,
                         mem_available=(1950 if stable else available) * mib, swap_free=swap_free * mib,
                         psi_memory_full_avg10=psi)
        monkeypatch.setattr(mg, "read_sample", lambda *_: sample)
        guard.tick()
        if killed:
            assert index == expected_index
            assert killed == [(10, signal.SIGKILL)]
            break
    else:
        assert expected_index is None


def test_slow_history_write_does_not_hold_up_guard(tmp_path, proc, monkeypatch):
    write_system(proc, available_kb=6 * GIB_KB)
    guard, killed = make_guard(tmp_path, proc)
    write_process(proc, 10, rss_kb=4 * GIB_KB)
    started = threading.Event()
    release = threading.Event()
    original = Path.write_text

    def blocked_write(path, *args, **kwargs):
        if path == guard.state_path.with_suffix(".tmp"):
            started.set()
            assert release.wait(5)
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "write_text", blocked_write)
    monkeypatch.setattr(mg, "INTERVAL_S", 0.05)
    try:
        guard.start()
        assert started.wait(2)
        acted = threading.Event()
        guard.kill = lambda pid, sig: (killed.append((pid, sig)), acted.set())
        write_system(proc, available_kb=GIB_KB)
        assert acted.wait(2)
        assert killed == [(10, signal.SIGKILL)]
    finally:
        release.set()
        guard.stop()
    assert not guard.state_path.exists()


def test_victim_is_largest_tool_process_counting_swap(proc):
    write_process(proc, 10, rss_kb=2 * GIB_KB)
    write_process(proc, 11, rss_kb=GIB_KB, swap_kb=3 * GIB_KB)
    assert mg.find_victim(proc, uid_min=30003, uid_max=39999).pid == 11


@pytest.mark.parametrize(
    "process",
    [
        {"uid": 0},  # Node 自己和容器里的 root 进程
        {"argv": ("/usr/local/bin/node", "/opt/awb/cc-mgr/cc-mgr.mjs", "daemon")},
        {"argv": ("/data/engine-runtimes/claude/current/node_modules/.bin/claude", "--output-format")},
        {"argv": ("/opt/awb/codex/codex", "exec")},
        {"argv": ("codex", "app-server", "--listen", "unix:///x.sock")},
    ],
)
def test_node_and_engines_are_never_victims(proc, process):
    write_process(proc, 10, rss_kb=8 * GIB_KB, **process)
    assert mg.find_victim(proc, uid_min=30003, uid_max=39999) is None


def test_configured_engine_binary_is_protected(proc):
    write_process(proc, 10, rss_kb=8 * GIB_KB, argv=("/usr/local/bin/claude", "--print"))
    victim = mg.find_victim(
        proc, uid_min=30003, uid_max=39999, engine_paths=(*mg.ENGINE_PATHS, "/usr/local/bin/claude")
    )
    assert victim is None


def test_small_processes_are_left_alone(proc):
    write_process(proc, 10, rss_kb=GIB_KB - 1)
    assert mg.find_victim(proc, uid_min=30003, uid_max=39999) is None


def test_many_mid_size_processes_of_one_account_are_stoppable(proc):
    # 每个都不到 1G，但同一个账号合计 3G：逐个看谁都不够大，按账号看要杀它最大的那个。
    write_process(proc, 10, rss_kb=700 * 1024)
    write_process(proc, 11, rss_kb=800 * 1024)
    write_process(proc, 12, rss_kb=600 * 1024)
    write_process(proc, 13, rss_kb=900 * 1024)
    victim = mg.find_victim(proc, uid_min=30003, uid_max=39999)
    assert victim.pid == 13
    assert victim.uid_total == 3000 * 1024 * 1024


def test_heaviest_account_is_chosen_over_single_largest_process(proc):
    write_process(proc, 10, uid=30004, rss_kb=2 * GIB_KB)
    for pid in (20, 21, 22):
        write_process(proc, pid, uid=30005, rss_kb=GIB_KB)
    assert mg.find_victim(proc, uid_min=30003, uid_max=39999).uid == 30005


def test_engines_do_not_count_toward_account_total(proc):
    write_process(proc, 10, rss_kb=8 * GIB_KB, argv=("codex", "app-server"))
    write_process(proc, 11, rss_kb=100 * 1024)
    assert mg.find_victim(proc, uid_min=30003, uid_max=39999) is None


def write_cgroup(cg: Path, *, limit=8 * GIB_KB * 1024, current, inactive_file=0, psi_full=30.0) -> Path:
    cg.mkdir(parents=True, exist_ok=True)
    (cg / "memory.max").write_text(f"{limit}\n")
    (cg / "memory.current").write_text(f"{current}\n")
    (cg / "memory.stat").write_text(f"anon 1\ninactive_file {inactive_file}\nactive_file 1\n")
    (cg / "memory.pressure").write_text(f"some avg10=0 avg60=0 avg300=0 total=0\nfull avg10={psi_full} avg60={psi_full} avg300=0 total=0\n")
    return cg


def test_container_limit_is_judged_by_cgroup_not_host(tmp_path, proc):
    # 宿主还剩一大半，但容器离 8G 上限只差 0.5G：要按容器判告急。
    write_system(proc, available_kb=12 * GIB_KB, psi_full=0.0)
    cg = write_cgroup(tmp_path / "cg", current=int(7.5 * 1024**3), psi_full=30.0)
    sample = mg.read_sample(proc, cg)
    assert sample.mem_total == 8 * 1024**3
    assert sample.mem_available == 512 * 1024**2
    assert mg.under_pressure(sample) is True


def test_container_without_swap_ignores_host_swap_exhaustion(tmp_path, proc):
    meminfo = proc / "meminfo"
    meminfo.write_text(meminfo.read_text().replace(f"SwapFree: {GIB_KB}", "SwapFree: 0"))
    cg = write_cgroup(tmp_path / "cg", current=4 * 1024**3, psi_full=1.0)
    (cg / "memory.swap.max").write_text("0\n")
    previous = mg.read_sample(proc, cg)
    (cg / "memory.current").write_text(str(7 * 1024**3))
    sample = replace(mg.read_sample(proc, cg), at=previous.at + 15)
    assert not mg._rapid_drop_with_exhausted_swap(sample, previous)
    assert sample.swap_total == sample.swap_free == 0


def test_reclaimable_page_cache_counts_as_available(tmp_path, proc):
    cg = write_cgroup(tmp_path / "cg", current=int(7.5 * 1024**3), inactive_file=4 * 1024**3)
    assert mg.under_pressure(mg.read_sample(proc, cg)) is False


def test_unlimited_container_falls_back_to_host(tmp_path, proc):
    cg = write_cgroup(tmp_path / "cg", current=1)
    (cg / "memory.max").write_text("max\n")
    write_system(proc, available_kb=12 * GIB_KB, psi_full=30.0)
    sample = mg.read_sample(proc, cg)
    assert sample.mem_total == 16 * GIB_KB * 1024
    assert mg.under_pressure(sample) is False


def test_guard_with_cgroup_kills_under_container_pressure(tmp_path, proc, caplog):
    write_system(proc, available_kb=12 * GIB_KB, psi_full=0.0)
    cg = write_cgroup(tmp_path / "cg", current=int(7.5 * 1024**3))
    write_process(proc, 10, rss_kb=3 * GIB_KB)
    killed: list[tuple[int, int]] = []
    guard = mg.MemoryGuard(
        tmp_path, enabled=True, uid_min=30003, uid_max=39999, cgroup_dir=cg, proc_root=proc,
        kill=lambda pid, sig: killed.append((pid, sig)),
    )
    guard.tick()
    assert killed == [(10, signal.SIGKILL)]
    assert "uid_total=3072MB" in caplog.text


def test_engine_named_only_in_arguments_can_still_be_stopped(proc):
    write_process(proc, 10, rss_kb=8 * GIB_KB, argv=("node", "vitest", "run", "/opt/awb/cc-mgr/x.test.ts"))
    assert mg.find_victim(proc, uid_min=30003, uid_max=39999).pid == 10


def test_tick_kills_once_during_cooldown(tmp_path, proc, caplog):
    write_process(proc, 10, rss_kb=6 * GIB_KB, argv=("node", "/w/node_modules/.bin/tsc", "--project", "secret-arg"))
    write_process(proc, 11, rss_kb=5 * GIB_KB)
    guard, killed = make_guard(tmp_path, proc)

    guard.tick()
    guard.tick()

    assert killed == [(10, signal.SIGKILL)]
    assert f"killed pid=10 user={mg._account(30004)} node tsc" in caplog.text
    assert "oom_kill=5" in caplog.text
    assert "secret-arg" not in caplog.text


def test_disabled_guard_only_records(tmp_path, proc, caplog):
    write_process(proc, 10, rss_kb=6 * GIB_KB)
    guard, killed = make_guard(tmp_path, proc, enabled=False)

    guard.tick()

    assert killed == []
    assert "would kill pid=10" in caplog.text


def test_no_candidate_is_logged_without_killing(tmp_path, proc, caplog):
    guard, killed = make_guard(tmp_path, proc)
    guard.tick()
    assert killed == []
    assert "no process to stop" in caplog.text


def test_process_gone_before_kill_does_not_raise(tmp_path, proc):
    write_process(proc, 10, rss_kb=6 * GIB_KB)
    guard, _ = make_guard(tmp_path, proc)

    def gone(pid, sig):
        raise ProcessLookupError

    guard.kill = gone
    guard.tick()
    assert guard.latest() is not None


def test_clean_stop_leaves_nothing_to_report(tmp_path, proc, caplog):
    guard, _ = make_guard(tmp_path, proc)
    guard.start()
    guard.stop()

    assert not guard.state_path.exists()
    make_guard(tmp_path, proc)[0].report_previous_run()
    assert "did not shut down cleanly" not in caplog.text


def test_abnormal_exit_is_reported_on_next_start(tmp_path, proc, caplog):
    write_system(proc, psi_full=1.0, oom_kill=5)
    dead, _ = make_guard(tmp_path, proc)
    dead.tick()
    dead._write_history()  # 已保存采样，进程未走关停清理
    dead.fatal_path.write_text("Fatal Python error: Segmentation fault\n")
    write_system(proc, psi_full=1.0, oom_kill=8)

    next_run, _ = make_guard(tmp_path, proc)
    next_run.start()
    next_run.stop()

    assert "did not shut down cleanly" in caplog.text
    assert "oom_kill since then=3" in caplog.text
    assert "Segmentation fault" in caplog.text
    assert next_run.fatal_path.read_text() == ""


def test_corrupt_state_does_not_block_start(tmp_path, proc, caplog):
    guard, _ = make_guard(tmp_path, proc)
    guard.state_path.write_text("{broken")

    guard.start()
    guard.stop()

    assert "failed to read previous run state" in caplog.text


def test_samples_keep_only_recent_window(tmp_path, proc):
    write_system(proc, psi_full=1.0)
    guard, _ = make_guard(tmp_path, proc)
    for _ in range(mg.KEPT_SAMPLES + 5):
        guard.tick()
    guard._write_history()
    assert len(json.loads(guard.state_path.read_text())["samples"]) == mg.KEPT_SAMPLES


def test_missing_psi_is_announced(tmp_path, proc, caplog):
    (proc / "pressure" / "memory").unlink()
    guard, _ = make_guard(tmp_path, proc)
    guard.start()
    guard.stop()
    assert "kernel PSI unavailable" in caplog.text


def test_stall_counts_before_minute_average_catches_up(proc):
    """卡顿刚开始：10 秒均值已经很高、60 秒均值还没涨上来，也要算告急（60 秒均值滞后，等它时可用内存早回升了）。"""
    write_system(proc, available_kb=GIB_KB, psi_full=0)
    (proc / "pressure" / "memory").write_text(
        "some avg10=50.00 avg60=8.00 avg300=1.00 total=1\nfull avg10=40.00 avg60=6.00 avg300=1.00 total=1\n")
    assert mg.under_pressure(mg.read_sample(proc)) is True


def test_state_file_from_before_avg10_still_reports(tmp_path, proc, caplog):
    """升级前留下的采样文件没有 10 秒均值：照样能读出来报现场。"""
    write_system(proc, available_kb=GIB_KB, psi_full=0)
    old = {"at": 1.0, "mem_total": 1, "mem_available": 1, "swap_total": 0, "swap_free": 0,
           "psi_memory_full_avg60": 1.0, "psi_io_full_avg60": 0.0, "oom_kill": 0}
    (tmp_path / "memory-guard-samples.json").write_text(json.dumps({"samples": [old]}))
    mg.MemoryGuard(tmp_path, enabled=True, uid_min=30000, uid_max=39999, proc_root=proc).report_previous_run()
    assert "did not shut down cleanly" in caplog.text


def test_notice_goes_to_the_shell_the_engine_started_before_kill(tmp_path, proc, caplog):
    write_tool_tree(proc)
    guard, killed = make_guard(tmp_path, proc)
    order: list[str] = []
    guard.kill = lambda pid, sig: order.append(f"kill {pid}")
    notify = guard.notify
    guard.notify = lambda *args: (order.append("notice"), notify(*args))

    guard.tick()

    assert order == ["notice", "kill 9"]
    path, uid, gid, message = guard.notices[0]
    assert (path, uid, gid) == (proc / "7" / "fd" / "2", 30004, 30004)
    assert "节点内存告急" in message and "cc1plus" in message and "不要原样重试" in message


@pytest.mark.parametrize("engine_argv", [("codex", "app-server"), ("/opt/awb/codex/codex", "app-server")])
def test_codex_tool_root_is_the_engine_child(proc, engine_argv):
    write_process(proc, 6, argv=engine_argv)
    write_process(proc, 7, ppid=6, argv=("/bin/bash", "-lc", "bun run test"), name="bash")
    write_process(proc, 9, ppid=7, rss_kb=6 * GIB_KB)
    assert mg.tool_root(proc, 9, uid_min=30003, uid_max=39999) == (7, 30004, 30004)


def test_tool_root_stops_before_leaving_the_sandbox(proc):
    # 父进程是 root（节点自己），或者已经退出被收养：停在最上面一个沙箱进程，不往节点日志里写。
    write_process(proc, 6, uid=0, argv=("python", "-m", "awb_node"))
    write_process(proc, 7, ppid=6, name="bash")
    write_process(proc, 9, ppid=7, rss_kb=6 * GIB_KB)
    assert mg.tool_root(proc, 9, uid_min=30003, uid_max=39999) == (7, 30004, 30004)
    assert mg.tool_root(proc, 404, uid_min=30003, uid_max=39999) is None


def test_failed_notice_still_kills(tmp_path, proc, caplog):
    write_tool_tree(proc)
    guard, killed = make_guard(tmp_path, proc)

    def broken(*args):
        raise PermissionError("denied")

    guard.notify = broken
    guard.tick()

    assert killed == [(9, signal.SIGKILL)]
    assert "notice to pid=7 failed" in caplog.text


def test_disabled_guard_does_not_notify(tmp_path, proc):
    write_tool_tree(proc)
    guard, _ = make_guard(tmp_path, proc, enabled=False)
    guard.tick()
    assert guard.notices == []


def test_write_notice_appends_a_line(tmp_path):
    target = tmp_path / "stderr"
    target.write_text("compiling...\n")
    mg.write_notice(target, os.getuid(), os.getgid(), "[Kwork] 节点内存告急")
    assert target.read_text() == "compiling...\n[Kwork] 节点内存告急\n"
