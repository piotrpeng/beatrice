"""Per-operator personal workspace disk quota.

The sandbox is ``data/operators/<name>/`` (``personal_root`` = home + workspaces
+ state). Quota enforcement is layered:

- L1: RPC / multipart-upload write paths check ``ensure_can_write`` before
  writing (covers desktop file browser / import / upload);
- L2: ``isolation.spawn_as_operator`` refuses to start agent/cc-mgr processes
  once the workspace is over quota (no new turns);
- L3: bwrap mounts ``personal_root`` read-only for interactive /term when over
  quota, so in-sandbox writes fail with EROFS while the user can still clean up.

Usage is computed with ``os.walk`` (cross-platform, no FS-quota dependency) and
cached briefly so spawn/write checks do not re-walk huge trees on every call.

记账语义（B3b,冻结决策）：

- **平台写立即记账**：server 侧写/删盘的路径调 :func:`invalidate` 立即清缓存,
  下一次判定重算（既有 invalidate 调用点全部保留）；
- **平台外改动 ≤30 秒重算**：缓存有效期缩到 :data:`CACHE_MAX_AGE_SEC` = 30 秒,
  用户在沙箱里自己改盘最多 30 秒后被计入；
- **写入前缓存不确定先重算**：缓存过期且没有平台写入记录时,判额前同步重算
  （per-root singleflight）,绝不拿可能过期的值放行可能超额的写入;重算等不到
  （超时/失败）按 fail-closed 拒绝写入,不猜；
- **per-root singleflight + 全局有界并发**：同一 root 过期瞬间的并发判定只 walk
  一次,其余等同一份结果;不同 root 的并发 walk 数有全局上限
  （:data:`WALK_MAX_CONCURRENCY`）,不再出现「N 个 operator 同时过期 =
  N 个并发整树 walk」的风暴。
"""

from __future__ import annotations

import os
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from awb_common.store.types import Operator

from awb_common.admin import platform_settings as platset
from awb_common.team_runtime import employee_published_root, employee_runtime_root


# personal_root -> (checked_at_monotonic, bytes)
_usage_cache: dict[str, tuple[float, int]] = {}
# personal_root -> (checked_at_monotonic, (total, {workspace 目录名: bytes}))
# 心跳/资源页要同时报总量和每个工作区的用量：一次遍历算齐，不再逐个 workspace
# walk 完再 walk 一次 personal_root。
_breakdown_cache: dict[str, tuple[float, tuple[int, dict[str, int]]]] = {}
_cache_lock = threading.RLock()
# 用量缓存有效期：server 侧写盘后立即 invalidate（平台写立即记账）；平台外
# 改动靠过期兜底,冻结决策定 30 秒（旧值 60 秒）。
CACHE_MAX_AGE_SEC = 30.0

# 全局并发 walk 上限：不同 root 同时重算的线程数上限。配额检查是写路径的前置
# 闸,每个写请求都可能触发一次重算——不设全局上限的话,N 个 operator 同时过期
# 就是 N 个并发 os.walk 整树扫,大工作区时磁盘和 CPU 一起抖。同 root 有
# singleflight 合并,不同 root 同时重算的典型也就个位数（几十账号、30 秒窗口）。
WALK_MAX_CONCURRENCY = 4

# 写前判额要等 walk 出结果（不能拿旧值放行）;等待方最长阻塞这么久,超时按
# 「缓存不确定」处理——ensure_can_write fail-closed 拒绝,展示读路径退旧值。
_WALK_WAIT_TIMEOUT_SEC = 10.0

# per-root singleflight:同一 root 的并发重算只跑一次,其余等同一个 Future。
_inflight: dict[str, Future[int]] = {}
_inflight_lock = threading.Lock()
_executor = ThreadPoolExecutor(
    max_workers=WALK_MAX_CONCURRENCY, thread_name_prefix="quota-walk"
)


class QuotaError(Exception):
    """Workspace over quota; carries a stable machine code."""

    def __init__(self, message: str, code: str = "workspace_quota_exceeded") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


def usage_bytes(root: str | Path) -> int:
    """Total bytes under ``root`` (no symlink follow; best-effort per entry)."""
    return _walk_usage(Path(root))[0]


def _walk_usage(root: Path) -> tuple[int, dict[str, int]]:
    """遍历一次 personal_root，返回 (总字节, {workspaces/<name>: 字节})。

    personal_root 下 ``workspaces/`` 的子目录就是工作区；其它内容（home/state）
    只计入总量。这样资源页拿每个工作区用量时不用再各走一遍。
    """
    if not root.is_dir():
        return 0, {}
    workspaces_dir = root / "workspaces"
    ws_prefix = str(workspaces_dir)
    total = 0
    per_workspace: dict[str, int] = {}
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        workspace = ""
        if dirpath == ws_prefix or dirpath.startswith(ws_prefix + os.sep):
            rel = os.path.relpath(dirpath, ws_prefix)
            if rel != ".":
                workspace = rel.split(os.sep, 1)[0]
        for name in filenames:
            try:
                size = os.lstat(os.path.join(dirpath, name)).st_size
            except OSError:
                continue
            total += size
            if workspace:
                per_workspace[workspace] = per_workspace.get(workspace, 0) + size
    return total, per_workspace


def usage_breakdown(
    root: str | Path, *, max_age: float = CACHE_MAX_AGE_SEC
) -> tuple[int, dict[str, int]]:
    """缓存优先的 (总量, 各工作区用量)，一次 walk 算齐。

    结果同时写回 :data:`_usage_cache`（总量 + 每个工作区路径），让随后走
    ``cached_usage`` 的配额判断直接命中，不会为了「工作区明细」再走第二遍。
    """
    path = Path(root)
    key = str(path.resolve())
    now = time.monotonic()
    with _cache_lock:
        hit = _breakdown_cache.get(key)
        if hit is not None and now - hit[0] <= max_age:
            return hit[1]
    total, per_workspace = _walk_usage(path)
    checked = time.monotonic()
    with _cache_lock:
        _breakdown_cache[key] = (checked, (total, per_workspace))
        _usage_cache[key] = (checked, total)
        for name, used in per_workspace.items():
            _usage_cache[str((path / "workspaces" / name).resolve())] = (checked, used)
    return total, dict(per_workspace)


def _recompute(root_key: str) -> int:
    """跑一次 walk 并落缓存。跑在全局有界 executor 里,超限的并发排队而非并行。"""
    used = int(usage_bytes(root_key))
    with _cache_lock:
        _usage_cache[root_key] = (time.monotonic(), used)
    return used


def _enqueue_recompute(root_key: str) -> Future[int]:
    """per-root singleflight:已有同 root 的重算在跑就复用它的 Future。"""
    with _inflight_lock:
        existing = _inflight.get(root_key)
        if existing is not None and not existing.done():
            return existing
        future = _executor.submit(_recompute, root_key)
        _inflight[root_key] = future

    def _cleanup(done: Future[int], *, _key: str = root_key) -> None:
        # 只清自己这一条:期间若有更新的重算顶掉了表项,不能误删。
        with _inflight_lock:
            if _inflight.get(_key) is done:
                _inflight.pop(_key, None)

    # 必须在锁外注册:walk 已经跑完时回调会在本线程当场执行,再拿 _inflight_lock 就自锁死。
    future.add_done_callback(_cleanup)
    return future


def _fresh(key: str, *, max_age: float) -> tuple[int, bool]:
    """读缓存;新鲜返回 (值, True),否则 (-1, False)。"""
    now = time.monotonic()
    with _cache_lock:
        hit = _usage_cache.get(key)
        if hit is not None and now - hit[0] <= max_age:
            return hit[1], True
    return -1, False


def cached_usage(root: str | Path, *, max_age: float = CACHE_MAX_AGE_SEC) -> int:
    """缓存优先的用量读数（展示 / L2 / L3 用）。

    缓存新鲜直接返回;过期触发 per-root singleflight 重算并等结果。等待方最长
    阻塞 :data:`_WALK_WAIT_TIMEOUT_SEC`,超时退回旧值（没有旧值按 0）——展示
    与软闸可以容忍「旧一点」,不该挂死调用方;硬闸（写前判额）走
    :func:`ensure_can_write`,那里 fail-closed。
    """
    key = str(Path(root).resolve())
    value, fresh = _fresh(key, max_age=max_age)
    if fresh:
        return value
    future = _enqueue_recompute(key)
    try:
        return future.result(timeout=_WALK_WAIT_TIMEOUT_SEC)
    except Exception:  # noqa: BLE001 — 排队超时/walk 失败:退回旧值,不阻塞调用方
        with _cache_lock:
            stale = _usage_cache.get(key)
        return stale[1] if stale is not None else 0


def _certain_usage(root: str | Path, *, max_age: float = CACHE_MAX_AGE_SEC) -> int | None:
    """写前判额用的「确定值」:新鲜缓存或重算结果;等不到就是 None（不确定）。"""
    key = str(Path(root).resolve())
    value, fresh = _fresh(key, max_age=max_age)
    if fresh:
        return value
    try:
        return _enqueue_recompute(key).result(timeout=_WALK_WAIT_TIMEOUT_SEC)
    except Exception:  # noqa: BLE001 — 不确定就是不确定,交调用方 fail-closed
        return None


def peek_usage(root: str | Path, *, max_age: float = CACHE_MAX_AGE_SEC) -> int | None:
    """只读缓存,不触发重算。新鲜返回值,过期/缺失返回 None（缓存不确定）。"""
    value, fresh = _fresh(str(Path(root).resolve()), max_age=max_age)
    return value if fresh else None


def invalidate(root: str | Path) -> None:
    """Drop the cached usage after a server-side write/delete frees or adds bytes."""
    key = str(Path(root).resolve())
    with _cache_lock:
        _usage_cache.pop(key, None)
        _breakdown_cache.pop(key, None)


def resolved_limit(op: "Operator", settings: Any) -> int | None:
    """Effective quota limit in bytes, or None when unlimited.

    Per-operator override (``operators.workspace_quota_bytes``) wins:
    0 = unlimited, >0 = custom. Otherwise fall back to the global platform
    setting, then the bootstrap Settings/env. A global/bootstrap value of 0
    is also unlimited — same meaning as the admin UI copy.
    """
    raw = getattr(op, "workspace_quota_bytes", None)
    if raw is not None:
        try:
            n = int(raw)
        except (TypeError, ValueError):
            n = 0
        if n == 0:
            return None
        if n > 0:
            return n
    if platset.workspace_quota_enabled():
        return _positive_limit(platset.workspace_quota_bytes())
    if getattr(settings, "workspace_quota_enabled", False):
        return _positive_limit(getattr(settings, "workspace_quota_bytes", None))
    return None


def _positive_limit(raw: Any) -> int | None:
    try:
        n = int(raw)
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


def _team_roots(op, settings) -> tuple[Path, ...]:
    if getattr(op, "kind", "") == "ai":
        return (employee_runtime_root(settings.data_dir, op.id),
                employee_published_root(settings.data_dir, op.id) / "snapshots")
    return ()


def quota_status(
    op: "Operator", settings: Any, *, refresh: bool = False, used_bytes: int | None = None
) -> dict[str, Any]:
    """Admin-facing snapshot: limit / used / percent for the operator sandbox.

    ``used_bytes`` 让调用方（资源快照）把一次 personal_root 遍历算出的总量直接传进来，
    避免为了总量再走一遍目录树。
    """
    limit = resolved_limit(op, settings)
    if used_bytes is not None:
        used = used_bytes
    else:
        used = usage_bytes(op.personal_root) if refresh else cached_usage(op.personal_root)
    for team in _team_roots(op, settings):
        used += usage_bytes(team) if refresh else cached_usage(team)
    return {
        "workspace_quota_enabled": limit is not None,
        "workspace_quota_limit": limit,
        "workspace_usage_bytes": used,
        "workspace_quota_used_percent": round(used * 100.0 / limit, 1) if limit else None,
    }


def ensure_can_write(op: "Operator", settings: Any, delta: int = 0) -> None:
    """Raise QuotaError when ``used + delta`` exceeds the limit; no-op when unlimited.

    冻结决策第三条:写入前缓存不确定（过期且无平台写入记录）先重算再判,
    **绝不放行可能超额的写入**。重算结果等不到（超时/失败）时同样 fail-closed
    拒绝——错误码沿用 ``workspace_quota_exceeded``,桌面侧的额度识别链路不变。
    不限额的账号直接放行,不付 walk 成本。
    """
    limit = resolved_limit(op, settings)
    if limit is None or limit <= 0:
        return
    used = _certain_usage(op.personal_root)
    extra = [_certain_usage(str(root)) for root in _team_roots(op, settings)]
    if used is None or None in extra:
        raise QuotaError(
            "个人工作区用量暂时无法确认（重算超时），请稍后重试",
            "workspace_quota_exceeded",
        )
    if used + sum(extra) + max(0, int(delta)) > limit:
        raise QuotaError(
            "个人工作区空间已满（配额用尽），请清理文件或联系管理员扩容",
            "workspace_quota_exceeded",
        )


def over_quota(op: "Operator", settings: Any) -> bool:
    """True when the sandbox is already over its limit (no-op when unlimited)."""
    limit = resolved_limit(op, settings)
    if limit is None or limit <= 0:
        return False
    return cached_usage(op.personal_root) + sum(cached_usage(root) for root in _team_roots(op, settings)) > limit


def _reset_for_tests() -> None:
    """清空缓存 / singleflight / executor,供测试隔离（生产路径不调用）。"""
    global _executor
    _usage_cache.clear()
    _breakdown_cache.clear()
    with _inflight_lock:
        for future in _inflight.values():
            future.cancel()
        _inflight.clear()
    _executor.shutdown(wait=False, cancel_futures=True)
    _executor = ThreadPoolExecutor(
        max_workers=WALK_MAX_CONCURRENCY, thread_name_prefix="quota-walk"
    )
