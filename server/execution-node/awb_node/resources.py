from __future__ import annotations

import os
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from awb_common.quota import disk as quota
from awb_node.session.ccmgr import CcMgrHost
from awb_node.session.codex_host import CodexHost
from awb_common.config import Settings
from awb_common.store.base import Store
from awb_common.store.types import Operator

_CACHE_TTL_SEC = 2.0
_SESSION_TIMEOUT_SEC = 0.8
_PAGE_SIZE = os.sysconf("SC_PAGE_SIZE") if hasattr(os, "sysconf") else 4096
_CLOCK_TICKS = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100

# 一次 /proc 扫描的结果：(pid → (ppid, ticks, rss_pages), ppid → 子 pid)。
ProcessTable = tuple[dict[int, tuple[int, int, int]], dict[int, list[int]]]
_EMPTY_PROCESSES: ProcessTable = ({}, {})


def _read_text(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return None


def _read_int(path: Path) -> int | None:
    raw = _read_text(path)
    try:
        return int(raw) if raw is not None else None
    except ValueError:
        return None


def _proc_cpu_total(proc_root: Path) -> int | None:
    raw = _read_text(proc_root / "stat")
    if not raw:
        return None
    first = raw.splitlines()[0].split()
    if len(first) < 6 or first[0] != "cpu":
        return None
    try:
        ticks = [int(value) for value in first[1:]]
        return sum(ticks) - ticks[3] - ticks[4]
    except ValueError:
        return None


def _proc_memory(proc_root: Path) -> tuple[int | None, int | None]:
    raw = _read_text(proc_root / "meminfo")
    if not raw:
        return None, None
    values: dict[str, int] = {}
    for line in raw.splitlines():
        key, _, value = line.partition(":")
        try:
            values[key] = int(value.strip().split()[0]) * 1024
        except (ValueError, IndexError):
            continue
    total = values.get("MemTotal")
    available = values.get("MemAvailable")
    return total, (total - available if total is not None and available is not None else None)


def cgroup_v2_dir(proc_root: Path, cgroup_root: Path) -> Path | None:
    if not (cgroup_root / "cgroup.controllers").exists():
        return None
    raw = _read_text(proc_root / "self" / "cgroup")
    if not raw:
        return None
    for line in raw.splitlines():
        if line.startswith("0::"):
            relative = line[3:].lstrip("/")
            return cgroup_root / relative
    return None


def _cpu_limit_cores(cgroup_dir: Path | None) -> float | None:
    if cgroup_dir is None:
        return None
    raw = _read_text(cgroup_dir / "cpu.max")
    if not raw:
        return None
    parts = raw.split()
    if len(parts) != 2 or parts[0] == "max":
        return None
    try:
        quota_us, period_us = int(parts[0]), int(parts[1])
        return quota_us / period_us if quota_us > 0 and period_us > 0 else None
    except ValueError:
        return None


def _cgroup_cpu_usage(cgroup_dir: Path | None) -> int | None:
    if cgroup_dir is None:
        return None
    raw = _read_text(cgroup_dir / "cpu.stat")
    if not raw:
        return None
    for line in raw.splitlines():
        key, _, value = line.partition(" ")
        if key == "usage_usec":
            try:
                return int(value)
            except ValueError:
                return None
    return None


def _process_stat(proc_root: Path, pid: int) -> tuple[int, int, int] | None:
    raw = _read_text(proc_root / str(pid) / "stat")
    if not raw:
        return None
    end = raw.rfind(")")
    if end < 0:
        return None
    fields = raw[end + 2 :].split()
    try:
        return int(fields[1]), int(fields[11]) + int(fields[12]), int(fields[21])
    except (ValueError, IndexError):
        return None


def _process_pss(proc_root: Path, pid: int) -> int | None:
    """读 ``/proc/<pid>/smaps_rollup`` 的 Pss，kB 转 bytes。

    PSS 把进程映射到的共享页按共享者数量摊派，各进程树加总才与机器实际物理
    占用同口径；逐进程 RSS 直加会把同一份共享二进制在每个进程里重复计一遍，
    进程越多虚得越狠。读不到（进程刚好退出、内核 < 4.14、或当前进程对目标
    没有 PTRACE_MODE_READ 权限——容器里即缺 CAP_SYS_PTRACE）返回 None，
    调用方退回 stat 的 RSS，能力缺失时指标退化为旧口径，不会没数。
    """
    raw = _read_text(proc_root / str(pid) / "smaps_rollup")
    if raw is None:
        return None
    for line in raw.splitlines():
        if line.startswith("Pss:"):
            try:
                return int(line.split()[1]) * 1024
            except (ValueError, IndexError):
                return None
    return None


def _scan_processes(proc_root: Path) -> ProcessTable:
    """扫一遍 /proc，返回 (pid → (ppid, ticks, rss_pages), ppid → 子 pid)。

    **一次快照只扫一遍，结果给所有 operator 复用。** 原来是每个进程树各扫一遍，
    N 个 operator 要扫 2N 遍（claude + codex 各一次）；而单遍的成本本身又随机器上
    的进程数增长，operator 越多每遍越慢、遍数还越多，合起来是平方级。
    """
    stats: dict[int, tuple[int, int, int]] = {}
    try:
        entries = list(proc_root.iterdir())
    except OSError:
        return {}, {}
    for entry in entries:
        if entry.name.isdigit():
            stat = _process_stat(proc_root, int(entry.name))
            if stat is not None:
                stats[int(entry.name)] = stat
    children: dict[int, list[int]] = {}
    for pid, (ppid, _ticks, _rss_pages) in stats.items():
        children.setdefault(ppid, []).append(pid)
    return stats, children


def _process_tree(
    processes: ProcessTable, root_pid: int, proc_root: Path
) -> tuple[int, int, int]:
    """从 :func:`_scan_processes` 的结果里求某棵进程树的 (ticks, 常驻内存, 进程数)。

    内存口径 PSS 优先、stat 的 RSS 兜底（见 :func:`_process_pss`）。PSS 只对树里
    的 pid 现读：机器上的 pid 只有树里这几十个用得上，扫描阶段就别全量读 rollup。
    """
    stats, children = processes
    pending = [root_pid]
    seen: set[int] = set()
    ticks = mem_bytes = 0
    while pending:
        pid = pending.pop()
        if pid in seen or pid not in stats:
            continue
        seen.add(pid)
        _ppid, proc_ticks, proc_rss = stats[pid]
        ticks += proc_ticks
        pss = _process_pss(proc_root, pid)
        mem_bytes += pss if pss is not None else max(0, proc_rss) * _PAGE_SIZE
        pending.extend(children.get(pid, ()))
    return ticks, mem_bytes, len(seen)


class ResourceSnapshotService:
    def __init__(
        self,
        store: Store,
        settings: Settings,
        ccmgr: CcMgrHost | None,
        *,
        codex: CodexHost | None = None,
        proc_root: Path = Path("/proc"),
        cgroup_root: Path = Path("/sys/fs/cgroup"),
        cache_ttl: float = _CACHE_TTL_SEC,
    ) -> None:
        self.store = store
        self.settings = settings
        self.ccmgr = ccmgr
        self.codex = codex
        self.proc_root = proc_root
        self.cgroup_root = cgroup_root
        self.cache_ttl = cache_ttl
        self._lock = threading.Lock()
        self._cached: tuple[float, dict[str, Any]] | None = None
        self._cpu_sample: tuple[float, int, str] | None = None
        self._process_samples: dict[str, tuple[float, int]] = {}
        # codex 用独立的 CPU tick 采样表,不能跟 claude(ccmgr)的共用一份——
        # 否则两条进程树的 delta 会互相污染,CPU% 全乱套。
        self._codex_process_samples: dict[str, tuple[float, int]] = {}

    def snapshot(
        self,
        *,
        refresh: bool = False,
        probe_agent_sessions: bool = True,
        disk_max_age: float = quota.CACHE_MAX_AGE_SEC,
    ) -> dict[str, Any]:
        """采集一次资源快照。

        ``probe_agent_sessions`` 决定要不要逐个 operator 去问引擎 daemon 要活会话
        清单。那是这份快照里唯一的跨进程开销：每个 operator 一条新 unix 连接加一次
        完整握手，Codex 侧还要按线程各来一次 ``thread/read``。这份明细只喂管理端
        展示，没有第二个消费方，所以周期心跳传 False —— 心跳每 15 秒一次，而它只有
        人打开资源页/节点详情时才有人看，那条按需路径走 ``probe_agent_sessions=True``。

        只有带会话探测的那份进缓存：不带的那份缺 live_sessions，不能拿去回答按需
        路径的 cache 命中。

        ``disk_max_age`` 是各 operator 磁盘用量的缓存有效期。用量要整树遍历 personal_root，
        周期心跳只拿它做展示，传得比配额判断的 30 秒长。
        """
        with self._lock:
            now = time.monotonic()
            if (
                probe_agent_sessions
                and not refresh
                and self._cached
                and now - self._cached[0] <= self.cache_ttl
            ):
                return self._cached[1]
            result = self._collect(now, probe_agent_sessions=probe_agent_sessions, disk_max_age=disk_max_age)
            if probe_agent_sessions:
                self._cached = (time.monotonic(), result)
            return result

    def _collect(
        self, now: float, *, probe_agent_sessions: bool = True, disk_max_age: float = quota.CACHE_MAX_AGE_SEC
    ) -> dict[str, Any]:
        cgroup_dir = cgroup_v2_dir(self.proc_root, self.cgroup_root)
        cpu_limit = _cpu_limit_cores(cgroup_dir)
        host_cpus = os.cpu_count() or 1
        cpu_capacity = cpu_limit or float(host_cpus)
        cgroup_cpu = _cgroup_cpu_usage(cgroup_dir)
        host_cpu = _proc_cpu_total(self.proc_root)
        cpu_counter = cgroup_cpu if cgroup_cpu is not None else host_cpu
        cpu_source = "cgroup_v2" if cgroup_cpu is not None else "proc"
        cpu_percent = self._cpu_percent(now, cpu_counter, cpu_source, cpu_capacity)

        host_mem_total, host_mem_used = _proc_memory(self.proc_root)
        cg_mem_used = _read_int(cgroup_dir / "memory.current") if cgroup_dir else None
        cg_mem_max_raw = _read_text(cgroup_dir / "memory.max") if cgroup_dir else None
        try:
            cg_mem_total = int(cg_mem_max_raw) if cg_mem_max_raw and cg_mem_max_raw != "max" else None
        except ValueError:
            cg_mem_total = None
        memory_source = "cgroup_v2" if cg_mem_used is not None else "proc"
        memory_total = cg_mem_total or host_mem_total
        memory_used = cg_mem_used if cg_mem_used is not None else host_mem_used

        try:
            disk = shutil.disk_usage(self.settings.data_dir)
            disk_info: dict[str, Any] = {
                "available": True,
                "path": str(self.settings.data_dir),
                "total_bytes": disk.total,
                "used_bytes": disk.used,
                "free_bytes": disk.free,
            }
        except OSError as e:
            disk_info = {"available": False, "path": str(self.settings.data_dir), "error": str(e)}

        # 只报本节点在册的账号。迁走、删号的账号节点库里留着 active=0 的行，全报上去快照
        # 会越积越大（它整份存进控制面 nodes 表，超过 MySQL 排序缓冲就连节点列表都查不了）。
        # 停用 / 归档的账号同样 active=0，但 lifecycle 不是 active，仍在册，照常报。
        operators = [op for op in self.store.list_operators() if op.active or op.lifecycle != "active"]
        daemon_by_operator = self._daemon_pids()
        codex_daemon_by_operator = self._daemon_pids_for(self.codex)
        sessions = self._live_sessions(daemon_by_operator) if probe_agent_sessions else {}
        codex_sessions = (
            self._live_codex_sessions(codex_daemon_by_operator) if probe_agent_sessions else {}
        )
        # 没有任何 daemon 就没有进程树要求，别白扫一遍 /proc。
        processes = (
            _scan_processes(self.proc_root)
            if daemon_by_operator or codex_daemon_by_operator
            else _EMPTY_PROCESSES
        )
        operator_rows = [
            self._operator_snapshot(
                op,
                daemon_by_operator.get(op.id),
                sessions.get(op.id),
                now,
                cpu_capacity,
                codex_root_pid=codex_daemon_by_operator.get(op.id),
                codex_sessions=codex_sessions.get(op.id),
                processes=processes,
                disk_max_age=disk_max_age,
            )
            for op in operators
        ]
        return {
            "cached_at": datetime.now(timezone.utc).isoformat(),
            "system": {
                "cpu": {
                    "available": cpu_counter is not None,
                    "source": cpu_source,
                    "usage_percent": cpu_percent,
                    "capacity_cores": round(cpu_capacity, 3),
                    "host_logical_cpus": host_cpus,
                },
                "memory": {
                    "available": memory_total is not None and memory_used is not None,
                    "source": memory_source,
                    "total_bytes": memory_total,
                    "used_bytes": memory_used,
                    "available_bytes": (
                        memory_total - memory_used
                        if memory_total is not None and memory_used is not None
                        else None
                    ),
                },
                "disk": disk_info,
            },
            "operators": operator_rows,
        }

    def _cpu_percent(
        self, now: float, counter: int | None, source: str, capacity_cores: float
    ) -> float | None:
        previous = self._cpu_sample
        self._cpu_sample = (now, counter, source) if counter is not None else None
        if counter is None or previous is None or previous[2] != source:
            return None
        elapsed = now - previous[0]
        delta = counter - previous[1]
        if elapsed <= 0 or delta < 0:
            return None
        if source == "cgroup_v2":
            return round(min(100.0, delta / 1_000_000 / elapsed / capacity_cores * 100), 1)
        return round(min(100.0, delta / _CLOCK_TICKS / elapsed / capacity_cores * 100), 1)

    def _daemon_pids(self) -> dict[str, int]:
        return self._daemon_pids_for(self.ccmgr)

    def _daemon_pids_for(self, host: CcMgrHost | CodexHost | None) -> dict[str, int]:
        """Shared by ccmgr (claude) and codex — both hosts' ``status()`` share
        the same ``{"daemons": [{"operator","pid","alive","socket"}]}`` shape."""
        if host is None:
            return {}
        status = host.status()
        return {
            str(row["operator"]): int(row["pid"])
            for row in status.get("daemons", [])
            if row.get("alive") and row.get("pid") is not None
        }

    def _live_sessions(self, daemon_by_operator: dict[str, int]) -> dict[str, dict[str, Any]]:
        if self.ccmgr is None or not daemon_by_operator:
            return {}
        results: dict[str, dict[str, Any]] = {}
        workers = min(8, len(daemon_by_operator))
        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="resource-sessions") as pool:
            futures = {
                pool.submit(self.ccmgr.request, op_id, "session/list", {}, timeout=_SESSION_TIMEOUT_SEC): op_id
                for op_id in daemon_by_operator
            }
            for future in as_completed(futures):
                op_id = futures[future]
                try:
                    payload = future.result()
                    listed = payload.get("sessions", []) if isinstance(payload, dict) else []
                    live = [row for row in listed if isinstance(row, dict) and row.get("alive", True)]
                    results[op_id] = {"available": True, "count": len(live), "sessions": live}
                except Exception as e:  # per-daemon degradation is part of the API
                    results[op_id] = {"available": False, "count": None, "sessions": [], "error": str(e)}
        return results

    def _live_codex_sessions(
        self, codex_daemon_by_operator: dict[str, int]
    ) -> dict[str, dict[str, Any]]:
        """Codex 的活跃 thread 清单,形态对齐 ``_live_sessions``(Claude)。

        数据源是 app-server 的 ``thread/loaded/list`` + 每线程 ``thread/read``(取状态
        与活动时间),不是订阅数——实测 ``thread/unsubscribe``/断连都不释放内存,只有
        ``thread/archive`` 才会让 thread 从 loaded 列表消失。
        """
        if self.codex is None or not codex_daemon_by_operator:
            return {}
        results: dict[str, dict[str, Any]] = {}
        workers = min(8, len(codex_daemon_by_operator))
        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="resource-codex") as pool:
            futures = {
                pool.submit(self.codex.loaded_thread_states, op_id, timeout=_SESSION_TIMEOUT_SEC): op_id
                for op_id in codex_daemon_by_operator
            }
            for future in as_completed(futures):
                op_id = futures[future]
                try:
                    rows = future.result()
                    results[op_id] = {"available": True, "count": len(rows), "sessions": rows}
                except Exception as e:  # per-daemon degradation is part of the API
                    results[op_id] = {"available": False, "count": None, "sessions": [], "error": str(e)}
        return results

    def _operator_snapshot(
        self,
        op: Operator,
        root_pid: int | None,
        sessions: dict[str, Any] | None,
        now: float,
        cpu_capacity: float,
        *,
        codex_root_pid: int | None = None,
        codex_sessions: dict[str, Any] | None = None,
        processes: ProcessTable = _EMPTY_PROCESSES,
        disk_max_age: float = quota.CACHE_MAX_AGE_SEC,
    ) -> dict[str, Any]:
        ticks, rss_bytes, process_count = (
            _process_tree(processes, root_pid, self.proc_root)
            if root_pid is not None
            else (0, 0, 0)
        )
        previous = self._process_samples.get(op.id)
        self._process_samples[op.id] = (now, ticks)
        cpu_percent = None
        if previous and now > previous[0] and ticks >= previous[1]:
            cpu_percent = round(
                min(
                    100.0,
                    (ticks - previous[1])
                    / _CLOCK_TICKS
                    / (now - previous[0])
                    / cpu_capacity
                    * 100,
                ),
                1,
            )

        codex_ticks, codex_rss_bytes, codex_process_count = (
            _process_tree(processes, codex_root_pid, self.proc_root)
            if codex_root_pid is not None
            else (0, 0, 0)
        )
        codex_previous = self._codex_process_samples.get(op.id)
        self._codex_process_samples[op.id] = (now, codex_ticks)
        codex_cpu_percent = None
        if codex_previous and now > codex_previous[0] and codex_ticks >= codex_previous[1]:
            codex_cpu_percent = round(
                min(
                    100.0,
                    (codex_ticks - codex_previous[1])
                    / _CLOCK_TICKS
                    / (now - codex_previous[0])
                    / cpu_capacity
                    * 100,
                ),
                1,
            )

        # 一次遍历 personal_root 同时得到总量和 workspaces/ 下每个子目录的用量：
        # 以前每个 workspace 各 walk 一遍、再为总量 walk 一遍 personal_root。
        used_bytes, workspace_usage = quota.usage_breakdown(op.personal_root, max_age=disk_max_age)
        workspaces = [
            {"id": ws.id, "name": ws.name, "path": ws.path,
             "usage_bytes": workspace_usage.get(Path(ws.path).name, 0)}
            for ws in self.store.list_workspaces(op)
        ]
        quota_info = quota.quota_status(op, self.settings, used_bytes=used_bytes)
        session_rows = sessions.get("sessions", []) if sessions else []
        last_activity = max(
            (
                str(row.get("lastEventAt") or row.get("startedAt"))
                for row in session_rows
                if row.get("lastEventAt") or row.get("startedAt")
            ),
            default=None,
        )
        return {
            "operator_id": op.name,
            "local_id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "unix_user": op.unix_user,
            "unix_uid": op.unix_uid,
            "unix_gid": op.unix_gid,
            "active": op.active,
            "last_activity_at": last_activity,
            "claude": {
                "daemon_pid": root_pid,
                "cpu_percent": cpu_percent,
                # 字段名沿用旧 wire；内容是 PSS 优先、RSS 兜底的常驻内存（_process_tree）。
                "rss_bytes": rss_bytes,
                "process_count": process_count,
                "live_sessions": sessions
                or {"available": root_pid is None, "count": 0, "sessions": []},
            },
            "codex": {
                "daemon_pid": codex_root_pid,
                "cpu_percent": codex_cpu_percent,
                "rss_bytes": codex_rss_bytes,
                "process_count": codex_process_count,
                # 数据源是 app-server 的 thread/loaded/list + 每线程 thread/read。
                "live_sessions": codex_sessions
                or {"available": codex_root_pid is None, "count": 0, "sessions": []},
            },
            "disk": {
                "total_usage_bytes": quota_info["workspace_usage_bytes"],
                "quota_enabled": quota_info["workspace_quota_enabled"],
                "quota_bytes": quota_info["workspace_quota_limit"],
                "quota_used_percent": quota_info["workspace_quota_used_percent"],
                "workspaces": workspaces,
            },
        }
