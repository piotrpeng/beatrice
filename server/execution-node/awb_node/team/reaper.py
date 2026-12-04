"""运行结束（完成、失败、被停）时收掉这次运行派生出的进程（Multica #8410）。

每次运行给引擎的环境里带 ``KWORK_TEAM_RUN_ID=<run_id>``：Claude 的进程环境、Codex 的
``shell_environment_policy.set`` 都会传给数字员工起的命令，``nohup`` / ``setsid`` 脱离进程组也带着
（``/proc/<pid>/environ`` 是进程启动时的环境）。按「属于这个员工的 Linux 用户 + 环境里是这次运行」找，
同一员工并发的别的运行、常驻的 cc-mgr / codex app-server 都不带这一项，碰不到。
"""

from __future__ import annotations

import logging
import os
import signal
import time
from pathlib import Path

log = logging.getLogger("awb.node.team.reaper")

RUN_ENV = "KWORK_TEAM_RUN_ID"
#: SIGTERM 之后等多久再 SIGKILL
GRACE_SEC = 5.0


def run_processes(uid: int, run_id: str, proc: Path = Path("/proc")) -> list[int]:
    marker = f"{RUN_ENV}={run_id}".encode()
    found: list[int] = []
    for entry in proc.iterdir():
        if not entry.name.isdigit() or int(entry.name) == os.getpid():
            continue
        try:
            if entry.stat().st_uid != uid:
                continue
            if marker in (entry / "environ").read_bytes().split(b"\0"):
                found.append(int(entry.name))
        except OSError:  # 进程刚好退出 / 读不到
            continue
    return found


def reap(uid: int, run_id: str, *, grace: float = GRACE_SEC, proc: Path = Path("/proc")) -> int:
    """先 SIGTERM，``grace`` 秒后还活着的 SIGKILL。返回收掉的进程数。"""
    pids = run_processes(uid, run_id, proc)
    for pid in pids:
        _signal(pid, signal.SIGTERM)
    deadline = time.monotonic() + grace
    alive = pids
    while alive and time.monotonic() < deadline:
        time.sleep(0.2)
        alive = [p for p in alive if _alive(p)]
    for pid in alive:
        _signal(pid, signal.SIGKILL)
    if pids:
        log.info("team run %s: reaped %d leftover process(es), %d needed SIGKILL", run_id, len(pids), len(alive))
    return len(pids)


def _signal(pid: int, sig: int) -> None:
    try:
        os.kill(pid, sig)
    except (ProcessLookupError, PermissionError):
        pass


def _alive(pid: int) -> bool:
    try:
        state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
    except (OSError, IndexError):
        return False
    return state != "Z"  # 僵尸已经死了，只等父进程收
