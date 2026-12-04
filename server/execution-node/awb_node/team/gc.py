"""第 28 项（节点侧）：数字员工工位里任务 Git 副本、scratch 工作区与产物的回收（照抄 Multica ``daemon/gc.go``）。

受管的「任务目录」（Multica 的 env root）只有两种，都在数字员工 ``<personal_root>/workspaces/`` 下：

- ``team-*``：不挂项目的 scratch 工作区（任务 ``team-<编号>``、对话 ``team-chat-*``、目标 ``team-goal-*``、
  其余运行 ``team-run-*``）
- ``tp-*/worktrees/<员工>/<任务>``：Git 项目里每个任务的独立 Git 副本

项目目录和节点 Git 对象缓存不参与回收。

元数据（Multica ``.gc_meta.json``）：runner 准备工位时写、运行结束补 ``completed_at``，放在节点数据目录
``<data_dir>/team-gc/<operator id>/``（root 0700）——不在工位里，数字员工改不到、也不会被提交进仓库。
只扫有元数据目录的 operator（runner 给它准备过工位 = 数字员工），真人的 Solo 工作区不会被碰到。

每轮（默认 2 小时，启动后先等 30 秒）对每个任务目录：

- 有运行在用 → 不动
- 没有元数据 → 目录 mtime 超过 72 小时按孤儿删
- 任务 / 目标：问控制面 ``gc/check``；没问到（网络、5xx）不动；``null``（不存在或不归本节点）按孤儿 TTL；
  ``done`` / ``cancelled``（目标 ``achieved`` / ``cancelled``）且更新超过 24 小时 → 整个删；
  否则运行结束超过 12 小时 → 只删产物（``node_modules`` / ``.next`` / ``.turbo``）
- 对话：``null``（已删除）立即删；``archived`` 超过 24 小时删；``active`` 不动（Multica gcDecisionChat）
- 其余运行（``team-run-*``，目录不复用）：运行结束就删（Multica autopilot / quick-create）

删除：在锁内确认没有运行在用（同时挡住新运行进来），再经目录 fd（``O_NOFOLLOW``）把目标改名进同一文件系统的
``workspaces/.team-gc-trash/``，然后在回收目录里删。全程不跟随符号链接，路径出不了 operator 的工作区根。
任务目录删除时一起回收独立副本的 Git 元数据。

开关：``AWB_TEAM_GC=0`` 关；``AWB_TEAM_GC_DRY_RUN=1`` 只记日志；``AWB_TEAM_GC_INTERVAL`` / ``_TTL`` /
``_ORPHAN_TTL`` / ``_ARTIFACT_TTL``（``30s`` / ``15m`` / ``2h`` / ``3d`` 或秒数，产物 TTL 给 ``0`` 关掉产物回收）；
``AWB_TEAM_GC_ARTIFACT_PATTERNS``（逗号分隔的目录名，替换默认清单）。
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import secrets
import shutil
import stat
import threading
import time
from collections import Counter
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from awb_common import json_codec
from awb_node.team import repos

log = logging.getLogger("awb.team.gc")

DEFAULT_INTERVAL = 2 * 3600.0
DEFAULT_TTL = 24 * 3600.0
DEFAULT_ORPHAN_TTL = 72 * 3600.0
DEFAULT_ARTIFACT_TTL = 12 * 3600.0
DEFAULT_ARTIFACT_PATTERNS = ("node_modules", ".next", ".turbo")
STARTUP_DELAY = 30.0
CHECK_BATCH = 500
META_DIR = "team-gc"
TRASH_DIR = ".team-gc-trash"
LIFECYCLE_CATEGORIES = ("unstarted", "started", "done", "closed")

SKIP, CLEAN, ORPHAN, ARTIFACTS = "skip", "clean", "orphan", "artifacts"
_UNITS = {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def _duration(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    m = re.fullmatch(r"(\d+(?:\.\d+)?)([smhd]?)", raw)
    if not m:
        log.warning("team gc: ignoring invalid %s=%r", name, raw)
        return default
    return float(m[1]) * _UNITS[m[2]]


def _patterns() -> tuple[str, ...]:
    raw = os.environ.get("AWB_TEAM_GC_ARTIFACT_PATTERNS", "").strip()
    if not raw:
        return DEFAULT_ARTIFACT_PATTERNS
    return tuple(p for p in (s.strip() for s in raw.split(",")) if p and "/" not in p and "\\" not in p)


def _ts(value: Any) -> float | None:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return None


def _now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def workspace_name(payload: dict[str, Any]) -> str:
    return str((payload.get("workspace") or {}).get("workspace") or f"team-run-{str(payload['run_id'])[-12:]}")


def task_dir(op: Any, payload: dict[str, Any]) -> Path:
    """这次运行实际工作的目录：Git 项目是任务副本，其余是工作区根。"""
    spec = payload.get("workspace") or {}
    path = repos._workspaces_root(op) / workspace_name(payload)  # noqa: SLF001
    branch = str(spec.get("branch") or "")
    if spec.get("type") == "git" and branch.startswith("agent/") and not (
        payload.get("chat_id") and path.name.startswith("team-chat-")
    ):
        path = path / repos.WORKTREES_DIR / branch[len("agent/"):]
    return path


def _managed(rel: str) -> bool:
    parts = rel.split("/")
    if len(parts) == 1:
        return parts[0].startswith("team-")
    return len(parts) == 4 and parts[0].startswith("tp-") and parts[1] == repos.WORKTREES_DIR


def _gc_kind(payload: dict[str, Any]) -> str:
    if payload.get("issue_id"):
        return "issue"
    if payload.get("chat_id"):
        return "chat"
    if payload.get("kind") == "goal":
        return "goal"
    return "run"


def _issue_terminal(row: dict[str, Any]) -> bool:
    """Multica issueGCLifecycle：分类认得就按分类，否则退回七个内置状态。"""
    category = row.get("category")
    if category in LIFECYCLE_CATEGORIES:
        return category in ("done", "closed")
    return row.get("status") in ("done", "cancelled")


def _size(path: Path) -> int:
    total = 0
    for dirpath, _, files in os.walk(path):
        for name in files:
            try:
                st = os.lstat(os.path.join(dirpath, name))
            except OSError:
                continue
            if stat.S_ISREG(st.st_mode):
                total += st.st_size
    return total


class GCRefused(Exception):
    pass


class TeamGC:
    def __init__(self, *, settings: Any, store: Any, cp: Any) -> None:
        self.settings = settings
        self.store = store
        self.cp = cp
        data_dir = getattr(settings, "data_dir", None)
        self.meta_root: Path | None = Path(data_dir) / META_DIR if data_dir else None
        self.enabled = os.environ.get("AWB_TEAM_GC", "1").strip().lower() not in ("0", "false")
        self.dry_run = os.environ.get("AWB_TEAM_GC_DRY_RUN", "").strip().lower() in ("1", "true")
        self.interval = _duration("AWB_TEAM_GC_INTERVAL", DEFAULT_INTERVAL)
        self.ttl = _duration("AWB_TEAM_GC_TTL", DEFAULT_TTL)
        self.orphan_ttl = _duration("AWB_TEAM_GC_ORPHAN_TTL", DEFAULT_ORPHAN_TTL)
        self.artifact_ttl = _duration("AWB_TEAM_GC_ARTIFACT_TTL", DEFAULT_ARTIFACT_TTL)
        self.patterns = _patterns()
        self._cond = threading.Condition()
        self._active: dict[str, int] = {}
        self._deleting: set[str] = set()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    # ------------------------------------------------------------------
    # 在用登记（Multica markActiveEnvRoot / reserveEnvRootForGC）
    # ------------------------------------------------------------------

    def mark_active(self, path: str) -> None:
        """运行开始用这个目录；回收正在删它时等删完（之后按新目录重建）。"""
        with self._cond:
            while path in self._deleting:
                self._cond.wait()
            self._active[path] = self._active.get(path, 0) + 1

    def unmark_active(self, path: str) -> None:
        with self._cond:
            n = self._active.get(path, 0) - 1
            if n > 0:
                self._active[path] = n
            else:
                self._active.pop(path, None)

    def is_active(self, path: str) -> bool:
        with self._cond:
            return self._active.get(path, 0) > 0

    @contextmanager
    def _reserved(self, path: str) -> Iterator[bool]:
        """同一把锁里确认没人在用并占住，占住期间新运行进不来。"""
        with self._cond:
            ok = path not in self._active and path not in self._deleting
            if ok:
                self._deleting.add(path)
        try:
            yield ok
        finally:
            if ok:
                with self._cond:
                    self._deleting.discard(path)
                    self._cond.notify_all()

    # ------------------------------------------------------------------
    # 元数据（runner 调）
    # ------------------------------------------------------------------

    def enter(self, op: Any, payload: dict[str, Any]) -> str:
        path = str(task_dir(op, payload))
        self.mark_active(path)
        self._write_meta(op, path, payload, completed=False)
        return path

    def leave(self, op: Any, payload: dict[str, Any], path: str) -> None:
        try:
            self._write_meta(op, path, payload, completed=True)
        finally:
            self.unmark_active(path)

    def _meta_file(self, op_id: str, rel: str) -> Path:
        assert self.meta_root is not None
        return self.meta_root / op_id / f"{hashlib.sha256(rel.encode()).hexdigest()[:32]}.json"

    def _write_meta(self, op: Any, path: str, payload: dict[str, Any], *, completed: bool) -> None:
        if self.meta_root is None:
            return
        try:
            rel = Path(path).relative_to(repos._workspaces_root(op)).as_posix()  # noqa: SLF001
            if not _managed(rel):
                return
            file = self._meta_file(str(op.id), rel)
            try:
                old = json_codec.loads(file.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                old = {}
            meta = {
                "path": rel,
                "kind": _gc_kind(payload),
                "run_id": payload.get("run_id"),
                "issue_id": payload.get("issue_id"),
                "chat_id": payload.get("chat_id"),
                "goal_id": payload.get("goal_id"),
                "space_id": payload.get("space_id"),
                "employee_id": (payload.get("employee") or {}).get("user_id"),
                "prepared_at": old.get("prepared_at") if completed else _now_iso(),
                # 准备时保留上一次的完成时间（Multica 的 meta 只在完成时写，中途崩了仍按上次完成算产物 TTL）
                "completed_at": _now_iso() if completed else old.get("completed_at"),
            }
            workspace = payload.get("workspace") or {}
            if workspace.get("type") == "git" and workspace.get("branch"):
                base = repos._workspaces_root(op) / workspace_name(payload)  # noqa: SLF001
                meta["git_checkout"] = repos.checkout_path(base, str(workspace["branch"])).relative_to(
                    repos._workspaces_root(op)).as_posix()  # noqa: SLF001
            self.meta_root.mkdir(mode=0o700, exist_ok=True)
            file.parent.mkdir(mode=0o700, exist_ok=True)
            tmp = file.with_suffix(f".{secrets.token_hex(4)}.tmp")
            tmp.write_text(json_codec.dump_text(meta), encoding="utf-8")
            os.replace(tmp, file)
        except Exception:  # noqa: BLE001 - 元数据写不上不挡运行；没有元数据的目录走孤儿 TTL
            log.exception("team gc: write meta failed for %s", path)

    def _load_metas(self, op_id: str) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        assert self.meta_root is not None
        for file in (self.meta_root / op_id).glob("*.json"):
            try:
                meta = json_codec.loads(file.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(meta, dict) and isinstance(meta.get("path"), str):
                out[meta["path"]] = meta
        return out

    def _drop_meta(self, op_id: str, rel: str) -> None:
        self._meta_file(op_id, rel).unlink(missing_ok=True)

    # ------------------------------------------------------------------
    # 后台循环
    # ------------------------------------------------------------------

    def start(self) -> None:
        if not self.enabled:
            log.info("team gc: disabled")
            return
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._loop, name="team-gc", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _loop(self) -> None:
        log.info("team gc: started interval=%ss ttl=%ss orphan_ttl=%ss artifact_ttl=%ss patterns=%s dry_run=%s",
                 self.interval, self.ttl, self.orphan_ttl, self.artifact_ttl, ",".join(self.patterns), self.dry_run)
        if self._stop.wait(STARTUP_DELAY):
            return
        while True:
            try:
                self.run_once()
            except Exception:  # noqa: BLE001 - 一轮出错不能停掉回收
                log.exception("team gc: cycle failed")
            if self._stop.wait(self.interval):
                return

    # ------------------------------------------------------------------
    # 一轮
    # ------------------------------------------------------------------

    def _operators(self) -> list[Any]:
        if self.meta_root is None or not self.meta_root.is_dir():
            return []
        ops = []
        for entry in sorted(self.meta_root.iterdir()):
            if not entry.is_dir():
                continue
            op = self.store.get_operator(entry.name)
            if op is None:  # 数字员工已删号，个人目录跟着没了
                shutil.rmtree(entry, ignore_errors=True)
            elif op.personal_root:
                ops.append(op)
        return ops

    def run_once(self, now: float | None = None) -> Counter:
        now = time.time() if now is None else now
        stats: Counter = Counter()
        work: list[tuple[Any, Path, str, dict[str, Any] | None]] = []
        for op in self._operators():
            root = repos._workspaces_root(op)  # noqa: SLF001
            if root.is_symlink() or not root.is_dir():
                continue
            if not self.dry_run:
                self._empty_trash(op, root)
            metas = self._load_metas(str(op.id))
            for rel in self._candidates(root):
                work.append((op, root, rel, metas.pop(rel, None)))
            for rel, meta in metas.items():  # 目录已经没了（运行收尾删掉的空副本、人手删的）
                if not self.is_active(str(root / rel)) and not os.path.lexists(root / rel):
                    self._clear_checkout_view(op, root, meta)
                    self._drop_meta(str(op.id), rel)
            if not self.dry_run:
                try:
                    repos.prune_published_snapshots(self.settings, op, now - 7 * 86400)
                except OSError:
                    log.exception("team gc: failed to prune published Git objects for %s", op.id)
        checks = self._check([m for *_, m in work if m])
        for op, root, rel, meta in work:
            self._apply(op, root, rel, self._decide(root / rel, meta, checks, now), stats, meta)
        if any(v for k, v in stats.items() if k != "skipped"):
            log.info("team gc: cycle complete %s", dict(stats))
        return stats

    @staticmethod
    def _candidates(root: Path) -> list[str]:
        def dirs(path: Path) -> list[str]:
            try:
                return sorted(e.name for e in os.scandir(path)
                              if e.is_dir(follow_symlinks=False) and not e.name.startswith("."))
            except OSError:
                return []

        out: list[str] = []
        for name in dirs(root):
            if name.startswith("team-"):
                out.append(name)
            elif name.startswith("tp-"):
                wt = root / name / repos.WORKTREES_DIR
                if wt.is_symlink() or not wt.is_dir():
                    continue
                for emp in dirs(wt):
                    out.extend(f"{name}/{repos.WORKTREES_DIR}/{emp}/{task}" for task in dirs(wt / emp))
        return out

    def _check(self, metas: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
        """问控制面；某个 id 不在结果里 = 这一轮没问到（不动数据），值为 None = 不存在 / 不归本节点。"""
        ids: dict[str, set[str]] = {"issue_ids": set(), "goal_ids": set(), "chat_ids": set()}
        for meta in metas:
            key = {"issue": "issue_id", "goal": "goal_id", "chat": "chat_id"}.get(str(meta.get("kind")))
            if key and meta.get(key):
                ids[f"{key}s"].add(str(meta[key]))
        lists = {k: sorted(v) for k, v in ids.items()}
        out: dict[str, dict[str, Any]] = {"issues": {}, "goals": {}, "chats": {}}
        for start in range(0, max(len(v) for v in lists.values()), CHECK_BATCH):
            body = {k: v[start:start + CHECK_BATCH] for k, v in lists.items()}
            try:
                result = self.cp.post("/node/v1/gc/check", body) or {}
            except Exception as error:  # noqa: BLE001
                log.warning("team gc: gc-check failed: %s", error)
                continue
            for key in out:
                out[key].update(result.get(key) or {})
        return out

    def _orphan_by_mtime(self, path: Path, now: float, reason: str) -> str:
        try:
            age = now - os.lstat(path).st_mtime
        except OSError:
            return SKIP
        if age > self.orphan_ttl:
            log.info("team gc: orphan %s (%s, idle %.0fh)", path, reason, age / 3600)
            return ORPHAN
        return SKIP

    def _decide(self, path: Path, meta: dict[str, Any] | None, checks: dict[str, dict[str, Any]], now: float) -> str:
        if self.is_active(str(path)):
            return SKIP
        if meta is None:
            return self._orphan_by_mtime(path, now, "no meta")
        kind = meta.get("kind")
        if kind in ("issue", "goal"):
            ident = meta.get(f"{kind}_id")
            if not ident:
                return self._orphan_by_mtime(path, now, f"empty {kind} id")
            bucket = checks[f"{kind}s"]
            if ident not in bucket:
                return SKIP
            row = bucket[ident]
            if row is None:
                return self._orphan_by_mtime(path, now, f"{kind} not accessible")
            terminal = _issue_terminal(row) if kind == "issue" else row.get("status") in ("achieved", "cancelled")
            updated = _ts(row.get("updated_at"))
            if terminal and updated is not None and now - updated > self.ttl:
                log.info("team gc: %s %s is %s, cleaning %s", kind, ident, row.get("status"), path)
                return CLEAN
            completed = _ts(meta.get("completed_at"))
            if self.artifact_ttl > 0 and completed is not None and now - completed > self.artifact_ttl:
                return ARTIFACTS
            return SKIP
        if kind == "chat":
            ident = meta.get("chat_id")
            if not ident:
                return self._orphan_by_mtime(path, now, "empty chat id")
            if ident not in checks["chats"]:
                return SKIP
            row = checks["chats"][ident]
            if row is None:  # 对话已删除：这个 id 是本节点自己写下的，没有跨团队空间探测的问题，立即回收
                log.info("team gc: chat %s deleted, cleaning %s", ident, path)
                return CLEAN
            updated = _ts(row.get("updated_at"))
            if row.get("status") == "archived" and updated is not None and now - updated > self.ttl:
                return CLEAN
            return SKIP
        if kind == "run":  # team-run-* 每次运行一个，不复用：运行结束就是废目录
            return CLEAN if meta.get("completed_at") else self._orphan_by_mtime(path, now, "run never completed")
        return self._orphan_by_mtime(path, now, "unknown kind")

    def _clear_checkout_view(self, op: Any, root: Path, meta: dict[str, Any] | None) -> None:
        rel = (meta or {}).get("git_checkout")
        if not rel or any(part in ("", ".", "..") for part in rel.split("/")):
            return
        try:
            repos.clear_published_view(self.settings, op, root / rel)
        except OSError:
            log.exception("team gc: failed to clear published Git objects for %s", rel)

    def _apply(self, op: Any, root: Path, rel: str, action: str, stats: Counter,
               meta: dict[str, Any] | None = None) -> None:
        if action == SKIP:
            stats["skipped"] += 1
            return
        path = root / rel
        if self.dry_run:
            log.info("team gc (dry-run): would %s %s", action, path)
            stats[f"would_{action}"] += 1
            return
        with self._reserved(str(path)) as ok:
            if not ok:
                stats["skipped"] += 1
                return
            if action == ARTIFACTS:
                removed, size = self._clean_artifacts(op, root, rel)
                if removed:
                    stats["artifact_dirs"] += 1
                    stats["artifacts_removed"] += removed
                    stats["bytes"] += size
                return
            size = _size(path)
            try:
                self._detach(op, root, rel)
            except (OSError, GCRefused) as error:
                log.warning("team gc: remove %s failed: %s", path, error)
                stats["skipped"] += 1
                return
            self._clear_checkout_view(op, root, meta)
            self._drop_meta(str(op.id), rel)
            log.info("team gc: removed %s (%d bytes)", path, size)
            stats["cleaned" if action == CLEAN else "orphaned"] += 1
            stats["bytes"] += size

    # ------------------------------------------------------------------
    # 删除：改名进回收目录再删，全程经目录 fd、不跟随符号链接
    # ------------------------------------------------------------------

    @staticmethod
    def _trash_fd(root_fd: int, op: Any) -> int:
        try:
            os.mkdir(TRASH_DIR, 0o700, dir_fd=root_fd)
        except FileExistsError:
            pass
        fd = os.open(TRASH_DIR, _DIR_FLAGS, dir_fd=root_fd)
        if op.unix_uid is not None:
            os.fchown(fd, op.unix_uid, op.unix_gid if op.unix_gid is not None else -1)
        os.fchmod(fd, 0o700)
        return fd

    def _detach(self, op: Any, root: Path, rel: str) -> None:
        parts = rel.split("/")
        if not rel or any(p in ("", ".", "..") for p in parts):
            raise GCRefused(f"bad relative path {rel!r}")
        fds = [os.open(root, _DIR_FLAGS)]
        try:
            trash = self._trash_fd(fds[0], op)
            fds.append(trash)
            parent = fds[0]
            for part in parts[:-1]:
                parent = os.open(part, _DIR_FLAGS, dir_fd=parent)
                fds.append(parent)
            st = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)
            if not stat.S_ISDIR(st.st_mode):
                raise GCRefused(f"not a directory: {rel}")
            name = f"{int(time.time())}-{secrets.token_hex(4)}-{parts[-1]}"
            os.rename(parts[-1], name, src_dir_fd=parent, dst_dir_fd=trash)
            shutil.rmtree(name, dir_fd=trash)
        finally:
            for fd in fds:
                os.close(fd)

    def _empty_trash(self, op: Any, root: Path) -> None:
        """上一轮删到一半（节点重启）留在回收目录里的。"""
        try:
            st = os.lstat(root / TRASH_DIR)
        except FileNotFoundError:
            return
        if not stat.S_ISDIR(st.st_mode):
            return
        root_fd = os.open(root, _DIR_FLAGS)
        try:
            trash = os.open(TRASH_DIR, _DIR_FLAGS, dir_fd=root_fd)
            try:
                for name in os.listdir(trash):
                    if stat.S_ISDIR(os.stat(name, dir_fd=trash, follow_symlinks=False).st_mode):
                        shutil.rmtree(name, dir_fd=trash)
                    else:
                        os.unlink(name, dir_fd=trash)
            finally:
                os.close(trash)
        except OSError as error:
            log.warning("team gc: empty trash under %s failed: %s", root, error)
        finally:
            os.close(root_fd)

    # ------------------------------------------------------------------
    # 产物（Multica cleanTaskArtifacts）
    # ------------------------------------------------------------------

    def _clean_artifacts(self, op: Any, root: Path, rel: str) -> tuple[int, int]:
        task = root / rel
        removed = total = 0
        for target in self._artifact_targets(task):
            if self._preserve(op, task, target):
                log.debug("team gc: artifact kept (git content): %s", target)
                continue
            size = _size(target)
            try:
                self._detach(op, root, target.relative_to(root).as_posix())
            except (OSError, GCRefused) as error:
                log.warning("team gc: artifact remove %s failed: %s", target, error)
                continue
            log.info("team gc: artifact removed %s (%d bytes)", target, size)
            removed += 1
            total += size
        return removed, total

    def _artifact_targets(self, task: Path) -> list[Path]:
        """按目录名匹配；不进 ``.git``、不跟随也不匹配符号链接，匹配到的不再往下找。"""
        out: list[Path] = []
        for dirpath, dirnames, _ in os.walk(task):
            keep = []
            for d in dirnames:
                full = os.path.join(dirpath, d)
                if d == ".git" or os.path.islink(full):
                    continue
                if d in self.patterns:
                    out.append(Path(full))
                else:
                    keep.append(d)
            dirnames[:] = keep
        return out

    def _preserve(self, op: Any, task: Path, target: Path) -> bool:
        """名字只是惯例：目录本身是 / 含有 Git 检出，或里面有被 Git 跟踪的文件，就留着。查不清也留着。"""
        def fail(error: OSError) -> None:
            raise error

        try:
            for dirpath, dirnames, filenames in os.walk(target, onerror=fail):
                if ".git" in dirnames or ".git" in filenames:
                    return True
                dirnames[:] = [d for d in dirnames if not os.path.islink(os.path.join(dirpath, d))]
        except OSError:
            return True
        cur = target.parent
        while cur.is_relative_to(task):
            if os.path.lexists(cur / ".git"):
                rel = target.relative_to(cur).as_posix()
                code, out = repos._git(self.settings, op, cur, "--literal-pathspecs", "ls-files", "-z", "--", rel,  # noqa: SLF001
                                       check=False)
                return code != 0 or bool(out)
            if cur == task:
                break
            cur = cur.parent
        return False
