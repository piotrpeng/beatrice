"""节点内存保护：内存告急时先停最大的工具进程，并留下节点异常退出的现场。

内存耗尽时机器先被换页拖垮：磁盘占满、Node 和两个引擎的 daemon 都跟着超时，所有
会话一起断。等内核 OOM 动手已经晚了，所以这里按「持续卡在内存回收上」提前判定，
杀掉沙箱里占内存最多的工具进程。引擎本体和 daemon 不动，它们一死所有会话都断。

常规判定要求可用内存低于 15%，且最近 10 秒内存 PSI full 不低于 20%。
swap 接近耗尽、可用内存已偏低且快速下降时提前处理，避免等到 PSI 飙升才行动。
容器设了内存上限
（cgroup v2 ``memory.max``）时，总量、可用和 PSI 都按本容器的 cgroup 算：宿主
``/proc/meminfo`` 看不到容器快撞上限，等它告急时容器里的 OOM 早就动手了。

挑人按账号汇总：先找沙箱工具进程合计最大的账号，再杀它名下最大的那个进程。几十个
用户各跑一个中等进程时，逐个进程看谁都不够大，按账号看才杀得动。

杀之前先往引擎直接拉起的那个进程（通常是工具命令的 shell）的 stderr 写一句原因：
引擎读的就是这个 fd，模型在工具结果里看得到为什么被停，不会原样重试；写到 shell
而不是被杀进程自己，是因为 ``make > build.log 2>&1`` 这类重定向会把话写进文件里。
写的时候降到那个进程自己的 uid/gid：生产容器没有 ``CAP_SYS_PTRACE``，root 打不开
别的账号进程的 ``/proc/<pid>/fd``。写不成不影响杀。

采样放在独立线程：事件循环卡住时它正是最该工作的时候。另一个线程把最近几条采样写进状态文件，正常退出时删掉；启动时文件还在，说明上次没走完关停，把现场打到日志。
SIGKILL 和段错误都留不下日志，只能这样事后补。
"""

from __future__ import annotations

import faulthandler
import logging
import os
import pwd
import signal
import subprocess
import sys
import threading
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, TextIO

from awb_common import json_codec


log = logging.getLogger("awb.memory_guard")

INTERVAL_S = 15.0
#: 杀掉的进程要过一会儿才把内存还回来、PSI 才降下来，动手后等这么久再判，避免一次告急连杀几个进程。
COOLDOWN_S = 30.0
AVAILABLE_RATIO = 0.15
PSI_FULL_AVG10 = 20.0
EARLY_AVAILABLE_RATIO = 0.25
EARLY_DROP_RATIO = 0.02
EARLY_SWAP_FREE_RATIO = 0.05
#: 账号的工具进程合计比这小，杀了也救不回来，不值得让用户丢一条命令。
MIN_VICTIM_BYTES = 1024**3
KEPT_SAMPLES = 20
#: 上次致命错误最多打这么多到日志。
FATAL_TAIL_BYTES = 8192

ENGINE_PATHS = ("/opt/awb/cc-mgr/", "/opt/awb/codex/", "/data/engine-runtimes/")


@dataclass
class Sample:
    at: float
    mem_total: int
    mem_available: int
    swap_total: int
    swap_free: int
    psi_memory_full_avg60: float | None
    psi_io_full_avg60: float | None
    oom_kill: int | None
    psi_memory_full_avg10: float | None = None


@dataclass
class Victim:
    pid: int
    uid: int
    name: str
    rss: int
    swap: int
    #: 这个账号所有工具进程合计（含换出）。
    uid_total: int = 0

    @property
    def size(self) -> int:
        return self.rss + self.swap


def _read(path: Path) -> str | None:
    try:
        return path.read_text(errors="replace")
    except OSError:
        return None


def _psi_full(raw: str | None, key: str = "avg60") -> float | None:
    for line in (raw or "").splitlines():
        if line.startswith("full "):
            fields = dict(item.split("=", 1) for item in line.split()[1:])
            return float(fields[key])
    return None


def _oom_kill_count(raw: str | None) -> int | None:
    for line in (raw or "").splitlines():
        key, _, value = line.partition(" ")
        if key == "oom_kill":
            return int(value)
    return None


def _cgroup_memory(cgroup_dir: Path | None) -> tuple[int, int, str | None] | None:
    """容器设了内存上限时返回 (上限, 可用, 内存 PSI 原文)；没设上限或读不到返回 ``None``。

    可用 = 上限 − (memory.current − inactive_file)：不活跃的文件缓存随时能回收，
    跟 MemAvailable 同一个意思。
    """
    if cgroup_dir is None:
        return None
    limit_raw = (_read(cgroup_dir / "memory.max") or "").strip()
    current_raw = (_read(cgroup_dir / "memory.current") or "").strip()
    if not limit_raw.isdigit() or not current_raw.isdigit():
        return None
    inactive_file = 0
    for line in (_read(cgroup_dir / "memory.stat") or "").splitlines():
        key, _, value = line.partition(" ")
        if key == "inactive_file":
            inactive_file = int(value)
    limit = int(limit_raw)
    available = max(0, limit - (int(current_raw) - inactive_file))
    return limit, available, _read(cgroup_dir / "memory.pressure")


def read_sample(proc_root: Path = Path("/proc"), cgroup_dir: Path | None = None) -> Sample | None:
    raw = _read(proc_root / "meminfo")
    if raw is None:
        return None
    mem = {}
    for line in raw.splitlines():
        key, _, value = line.partition(":")
        fields = value.split()
        if fields:
            mem[key] = int(fields[0]) * 1024
    total, available = mem["MemTotal"], mem["MemAvailable"]
    swap_total, swap_free = mem.get("SwapTotal", 0), mem.get("SwapFree", 0)
    psi_memory = _read(proc_root / "pressure" / "memory")
    limited = _cgroup_memory(cgroup_dir)
    if limited is not None and cgroup_dir is not None:
        total, available, psi_memory = limited
        swap_limit = (_read(cgroup_dir / "memory.swap.max") or "").strip()
        if swap_limit.isdigit():
            swap_current = (_read(cgroup_dir / "memory.swap.current") or "").strip()
            limit = int(swap_limit)
            swap_total = min(swap_total, limit)
            swap_free = min(swap_free, max(0, limit - int(swap_current))) if swap_current.isdigit() else swap_total
    return Sample(
        at=time.time(),
        mem_total=total,
        mem_available=available,
        swap_total=swap_total,
        swap_free=swap_free,
        psi_memory_full_avg60=_psi_full(psi_memory),
        psi_io_full_avg60=_psi_full(_read(proc_root / "pressure" / "io")),
        oom_kill=_oom_kill_count(_read(proc_root / "vmstat")),
        psi_memory_full_avg10=_psi_full(psi_memory, "avg10"),
    )


def under_pressure(sample: Sample) -> bool:
    if sample.psi_memory_full_avg10 is None:
        return False
    return (
        sample.mem_available < sample.mem_total * AVAILABLE_RATIO
        and sample.psi_memory_full_avg10 >= PSI_FULL_AVG10
    )


def _rapid_drop_with_exhausted_swap(sample: Sample, previous: Sample | None) -> bool:
    return (
        previous is not None
        and 0 < sample.at - previous.at <= 2 * INTERVAL_S
        and previous.mem_total == sample.mem_total
        and sample.swap_total > 0
        and sample.swap_free <= sample.swap_total * EARLY_SWAP_FREE_RATIO
        and sample.mem_available < sample.mem_total * EARLY_AVAILABLE_RATIO
        and previous.mem_available - sample.mem_available >= sample.mem_total * EARLY_DROP_RATIO
    )


def _is_engine(argv: list[str], engine_paths: tuple[str, ...]) -> bool:
    if "app-server" in argv:
        return True
    return any(arg.startswith(engine_paths) for arg in argv[:2])


def _status_fields(raw: str) -> dict[str, str]:
    return {key: value.strip() for key, _, value in (line.partition(":") for line in raw.splitlines())}


def find_victim(
    proc_root: Path,
    *,
    uid_min: int,
    uid_max: int,
    engine_paths: tuple[str, ...] = ENGINE_PATHS,
) -> Victim | None:
    """工具进程合计最大的沙箱账号名下最大的非引擎进程；合计都很小时返回 ``None``。"""
    largest: dict[int, Victim] = {}
    totals: dict[int, int] = {}
    for entry in proc_root.iterdir():
        if not entry.name.isdigit():
            continue
        # 进程随时可能退出，读不到就跳过。
        status = _read(entry / "status")
        cmdline = _read(entry / "cmdline")
        if status is None or not cmdline:
            continue
        fields = _status_fields(status)
        try:
            uid = int(fields["Uid"].split()[0])
            rss = int(fields.get("VmRSS", "0 kB").split()[0]) * 1024
            swap = int(fields.get("VmSwap", "0 kB").split()[0]) * 1024
        except (KeyError, ValueError, IndexError):
            continue
        argv = cmdline.split("\0")
        if not uid_min <= uid <= uid_max or _is_engine(argv, engine_paths):
            continue
        # 只留进程名和脚本名：命令行参数里可能有用户内容，不进日志。
        script = Path(argv[1]).name if len(argv) > 1 and argv[1] else ""
        victim = Victim(int(entry.name), uid, f"{fields.get('Name', '?')} {script}".strip(), rss, swap)
        totals[uid] = totals.get(uid, 0) + victim.size
        if uid not in largest or victim.size > largest[uid].size:
            largest[uid] = victim
    if not totals:
        return None
    uid = max(totals, key=totals.__getitem__)
    if totals[uid] < MIN_VICTIM_BYTES:
        return None
    largest[uid].uid_total = totals[uid]
    return largest[uid]


def tool_root(
    proc_root: Path, pid: int, *, uid_min: int, uid_max: int, engine_paths: tuple[str, ...] = ENGINE_PATHS
) -> tuple[int, int, int] | None:
    """``pid`` 往上、引擎直接拉起的那个沙箱进程 ``(pid, uid, gid)``。

    找不到引擎（父进程已退出、被收养）就停在最上面一个沙箱进程；``pid`` 自己都读不到时返回 None。
    """
    found: tuple[int, int, int] | None = None
    seen: set[int] = set()
    while pid > 1 and pid not in seen:
        seen.add(pid)
        status = _read(proc_root / str(pid) / "status")
        if status is None:
            break
        fields = _status_fields(status)
        try:
            uid = int(fields["Uid"].split()[0])
            gid = int(fields["Gid"].split()[0])
            ppid = int(fields["PPid"])
        except (KeyError, ValueError, IndexError):
            break
        if not uid_min <= uid <= uid_max:
            break
        found = (pid, uid, gid)
        parent = _read(proc_root / str(ppid) / "cmdline")
        if parent and _is_engine(parent.split("\0"), engine_paths):
            break
        pid = ppid
    return found


#: 在目标账号身份下追加一行；非阻塞打开，管道满了宁可不写也不卡住守卫。
_WRITE_NOTICE = (
    "import os, sys\n"
    "fd = os.open(sys.argv[1], os.O_WRONLY | os.O_APPEND | os.O_NONBLOCK)\n"
    "os.write(fd, sys.argv[2].encode() + b'\\n')\n"
)


def write_notice(path: Path, uid: int, gid: int, message: str) -> None:
    """以 ``uid``/``gid`` 身份往 ``path`` 追加一行。节点不是 root 时换不了身份，按当前身份写。"""
    ids: dict[str, Any] = {"user": uid, "group": gid, "extra_groups": []} if os.geteuid() == 0 else {}
    subprocess.run(
        [sys.executable, "-I", "-c", _WRITE_NOTICE, str(path), message],
        check=True, timeout=2, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        **ids,
    )


def notice_text(victim: Victim) -> str:
    return (
        f"[Kwork] 节点内存告急，已停止 {victim.name}（约 {victim.size / 1024**3:.1f} GB）。"
        "不要原样重试：换占内存更小的做法（减少并行、分批处理），或稍后再跑。"
    )


def _account(uid: int) -> str:
    try:
        return pwd.getpwuid(uid).pw_name
    except KeyError:
        return f"uid={uid}"


def _mb(value: int) -> int:
    return value // (1024 * 1024)


def _describe(sample: Sample) -> str:
    return (
        f"available={_mb(sample.mem_available)}MB/{_mb(sample.mem_total)}MB "
        f"swap_free={_mb(sample.swap_free)}MB/{_mb(sample.swap_total)}MB "
        f"psi_memory_full_avg10={sample.psi_memory_full_avg10} psi_memory_full_avg60={sample.psi_memory_full_avg60} "
        f"psi_io_full_avg60={sample.psi_io_full_avg60} oom_kill={sample.oom_kill}"
    )


class MemoryGuard:
    def __init__(
        self,
        data_dir: Path,
        *,
        enabled: bool,
        uid_min: int,
        uid_max: int,
        cgroup_dir: Path | None = None,
        engine_paths: tuple[str, ...] = ENGINE_PATHS,
        proc_root: Path = Path("/proc"),
        kill: Callable[[int, int], None] = os.kill,
        notify: Callable[[Path, int, int, str], None] = write_notice,
    ) -> None:
        self.enabled = enabled
        self.uid_min = uid_min
        self.uid_max = uid_max
        self.engine_paths = engine_paths
        self.cgroup_dir = cgroup_dir
        self.proc_root = proc_root
        self.kill = kill
        self.notify = notify
        self.state_path = data_dir / "memory-guard-samples.json"
        self.fatal_path = data_dir / "node-fatal.log"
        self._samples: list[dict[str, Any]] = []
        self._previous: Sample | None = None
        self.on_sample: Callable[[dict[str, Any]], None] | None = None
        self._next_action_at = 0.0
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._history_ready = threading.Event()
        self._history_thread: threading.Thread | None = None
        self._fatal_file: TextIO | None = None

    def report_previous_run(self) -> None:
        """上次没走完关停时，把最后的采样和致命错误打到日志。"""
        raw = _read(self.state_path)
        if raw is None:
            return
        samples = json_codec.loads(raw)["samples"]
        current = read_sample(self.proc_root, self.cgroup_dir)
        last = Sample(**samples[-1])
        log.warning(
            "node did not shut down cleanly: last sample %.0fs ago, oom_kill since then=%s, %s; samples=%s",
            time.time() - last.at,
            current.oom_kill - last.oom_kill if current and current.oom_kill is not None and last.oom_kill is not None else "?",
            _describe(last),
            json_codec.dump_text([[round(s["at"]), _mb(s["mem_available"]), _mb(s["swap_free"]), s.get("psi_memory_full_avg10")] for s in samples]),
        )
        fatal = _read(self.fatal_path)
        if fatal:
            log.error("node fatal error from previous run:\n%s", fatal[-FATAL_TAIL_BYTES:])

    def tick(self) -> None:
        sample = read_sample(self.proc_root, self.cgroup_dir)
        if sample is None:
            return
        pressured = under_pressure(sample) or _rapid_drop_with_exhausted_swap(sample, self._previous)
        self._previous = sample
        if pressured and time.time() >= self._next_action_at:
            self._next_action_at = time.time() + COOLDOWN_S
            self._relieve(sample)
        latest = asdict(sample)
        self._samples = [*self._samples[-(KEPT_SAMPLES - 1):], latest]
        if on_sample := self.on_sample:
            on_sample(latest)
        self._history_ready.set()

    def _write_history(self) -> None:
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json_codec.dump_text({"samples": self._samples}))
        os.replace(tmp, self.state_path)

    def _persist_history(self) -> None:
        while True:
            self._history_ready.wait()
            self._history_ready.clear()
            if self._stop.is_set():
                break
            try:
                self._write_history()
            except OSError:
                log.exception("memory guard: failed to write sample history")
        # 只有持久化线程接触这些文件，防止最后一次写入覆盖关停清理。
        try:
            self.state_path.with_suffix(".tmp").unlink(missing_ok=True)
            self.state_path.unlink(missing_ok=True)
        except OSError:
            log.exception("memory guard: failed to remove sample history")

    def latest(self) -> dict[str, Any] | None:
        """最近一次采样，长轮询时报给控制面决定还能不能放新运行；还没采过或读不到 /proc 时为 ``None``。"""
        samples = self._samples
        return dict(samples[-1]) if samples else None

    def _relieve(self, sample: Sample) -> None:
        victim = find_victim(
            self.proc_root, uid_min=self.uid_min, uid_max=self.uid_max, engine_paths=self.engine_paths
        )
        if victim is None:
            log.warning("memory guard: pressure high, no process to stop; %s", _describe(sample))
            return
        action = "would kill" if not self.enabled else "killed"
        if self.enabled:
            self._tell(victim)
            try:
                self.kill(victim.pid, signal.SIGKILL)
            except OSError as error:
                log.warning("memory guard: failed to kill pid=%d: %s", victim.pid, error)
                return
        log.warning(
            "memory guard: %s pid=%d user=%s %s rss=%dMB swap=%dMB uid_total=%dMB; %s",
            action, victim.pid, _account(victim.uid), victim.name, _mb(victim.rss), _mb(victim.swap),
            _mb(victim.uid_total), _describe(sample),
        )

    def _tell(self, victim: Victim) -> None:
        root = tool_root(
            self.proc_root, victim.pid, uid_min=self.uid_min, uid_max=self.uid_max, engine_paths=self.engine_paths
        )
        if root is None:
            return
        pid, uid, gid = root
        try:
            self.notify(self.proc_root / str(pid) / "fd" / "2", uid, gid, notice_text(victim))
        except Exception as error:  # noqa: BLE001 — 写不成照样杀，进程还在吃内存
            log.warning("memory guard: notice to pid=%d failed: %s", pid, error)

    def _run(self) -> None:
        while not self._stop.wait(INTERVAL_S):
            try:
                self.tick()
            except Exception:  # noqa: BLE001 — 保护线程不能因为一次采样失败就退出
                log.exception("memory guard tick failed")

    def start(self) -> None:
        try:
            self.report_previous_run()
        except Exception:  # noqa: BLE001 — 现场读不出来不能挡节点启动
            log.exception("memory guard: failed to read previous run state")
        self._fatal_file = self.fatal_path.open("w")
        faulthandler.enable(file=self._fatal_file, all_threads=True)
        sample = read_sample(self.proc_root, self.cgroup_dir)
        if sample is None or sample.psi_memory_full_avg10 is None:
            log.warning("memory guard: kernel PSI unavailable, using swap and memory trend only")
        self._history_thread = threading.Thread(target=self._persist_history, name="memory-guard-history", daemon=True)
        self._history_thread.start()
        self.tick()
        self._thread = threading.Thread(target=self._run, name="memory-guard", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._history_ready.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
        if self._fatal_file is not None:
            faulthandler.disable()
            self._fatal_file.close()
        if self._history_thread is not None:
            self._history_thread.join(timeout=2.0)
            if self._history_thread.is_alive():
                log.warning("memory guard: sample history cleanup timed out")
