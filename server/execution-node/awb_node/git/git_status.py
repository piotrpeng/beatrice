"""Lightweight git status for AWB file-tree decorations.

Returns a per-path kind map only. Does not collect diffs — that stays on
``review_evidence`` for /review. Failures collapse to an empty non-git
result so the file tree never depends on this RPC.
"""

from __future__ import annotations

import subprocess
from collections.abc import Callable
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Any

from awb_node.git.git_probe import run_git

MAX_STDOUT_BYTES = 512 * 1024
MAX_FILES = 4000
MAX_CHECK_IGNORE_PATHS = 4000
STATUS_TIMEOUT_SEC = 15
CHECK_IGNORE_TIMEOUT_SEC = 15
PROBE_TIMEOUT_SEC = 8

KIND_PRIORITY = {
    "untracked": 5,
    "added": 4,
    "deleted": 3,
    "renamed": 2,
    "modified": 1,
}

_EMPTY = {"is_git_repo": False, "files": [], "truncated": False}
_runner = ContextVar("_runner", default=None)


@contextmanager
def using_runner(runner: Callable[..., subprocess.CompletedProcess[bytes]] | None):
    token = _runner.set(runner)
    try:
        yield
    finally:
        _runner.reset(token)


def _run(
    root: Path,
    args: list[str],
    timeout: int,
    *,
    uid: int | None,
    gid: int | None,
    stdin: bytes | None = None,
) -> subprocess.CompletedProcess[bytes]:
    """以 operator 身份跑一条只读 git（降权与环境白名单见 git_probe)。

    ``GIT_OPTIONAL_LOCKS=0``：文件树装饰是旁路读，不该为了刷新 index 去抢仓库锁。
    """
    runner = _runner.get() or run_git
    return runner(
        root,
        args,
        uid=uid,
        gid=gid,
        timeout=timeout,
        stdin=stdin,
        extra_env={"GIT_OPTIONAL_LOCKS": "0"},
    )


def _kind_from_xy(xy: str) -> str | None:
    if len(xy) < 2:
        return None
    if xy == "??" or xy == "!!":
        return "untracked" if xy == "??" else None
    x, y = xy[0], xy[1]
    if x == "A" or y == "A":
        return "added"
    if x == "D" or y == "D":
        return "deleted"
    if x in ("R", "C") or y in ("R", "C"):
        return "renamed"
    if x in ("M", "T", "U") or y in ("M", "T", "U"):
        return "modified"
    if x == "?" or y == "?":
        return "untracked"
    if xy.strip():
        return "modified"
    return None


def _norm_path(raw: str) -> str:
    path = raw.strip().replace("\\", "/")
    if len(path) >= 2 and path[0] == '"' and path[-1] == '"':
        path = path[1:-1]
    return path.removeprefix("./").rstrip("/")


def parse_status_porcelain_z(blob: bytes) -> list[tuple[str, str]]:
    """Parse ``git status --porcelain=v1 -z`` into (path, kind) pairs."""
    if not blob:
        return []
    records = blob.split(b"\0")
    out: list[tuple[str, str]] = []
    i = 0
    while i < len(records):
        raw = records[i]
        i += 1
        if not raw:
            continue
        try:
            line = raw.decode("utf-8")
        except UnicodeDecodeError:
            line = raw.decode("utf-8", errors="replace")
        if len(line) < 3:
            continue
        xy = line[:2]
        path = _norm_path(line[3:] if line[2:3] == " " else line[2:])
        if xy[0] in ("R", "C") and i < len(records):
            # porcelain v1 -z: `R  <new>\0<old>\0`. Keep the first path, skip old.
            i += 1
        kind = _kind_from_xy(xy)
        if not path or not kind:
            continue
        out.append((path, kind))
    return out


def _pick(left: str, right: str) -> str:
    return left if KIND_PRIORITY.get(left, 0) >= KIND_PRIORITY.get(right, 0) else right


def merge_status_files(pairs: list[tuple[str, str]]) -> list[dict[str, str]]:
    by_path: dict[str, str] = {}
    for path, kind in pairs:
        prev = by_path.get(path)
        by_path[path] = kind if prev is None else _pick(prev, kind)
    return [{"path": path, "kind": kind} for path, kind in sorted(by_path.items())]


def _status_bytes(root: Path, untracked: str, *, uid: int | None, gid: int | None) -> bytes:
    proc = _run(
        root,
        ["status", "--porcelain=v1", f"--untracked-files={untracked}", "-z"],
        STATUS_TIMEOUT_SEC,
        uid=uid,
        gid=gid,
    )
    if proc.returncode not in (0, 1):
        return b""
    return proc.stdout or b""


def collect_git_status(root: Path, *, uid: int | None = None, gid: int | None = None) -> dict[str, Any]:
    """Read-only porcelain map for file-tree decorations."""
    root = Path(root).resolve()
    try:
        probe = _run(root, ["rev-parse", "--is-inside-work-tree"], PROBE_TIMEOUT_SEC, uid=uid, gid=gid)
    except (OSError, subprocess.TimeoutExpired):
        return dict(_EMPTY)
    if probe.returncode != 0 or probe.stdout.strip() != b"true":
        return dict(_EMPTY)

    truncated = False
    # --untracked-files=normal：未跟踪目录收成一条 `?? dir/`，跟踪目录不会
    # 被合成 U（ZCode 同款：跟踪父目录只有子文件脏时着色+圆点）。
    try:
        blob = _status_bytes(root, "normal", uid=uid, gid=gid)
    except (OSError, subprocess.TimeoutExpired):
        return {"is_git_repo": True, "files": [], "truncated": True}

    if len(blob) > MAX_STDOUT_BYTES:
        truncated = True
        blob = blob[:MAX_STDOUT_BYTES]

    files = merge_status_files(parse_status_porcelain_z(blob))
    if len(files) > MAX_FILES:
        files = files[:MAX_FILES]
        truncated = True
    return {"is_git_repo": True, "files": files, "truncated": truncated}


def _norm_ignore_path(raw: str) -> str:
    """Workspace-relative POSIX path; drop escapes and empties."""
    path = raw.strip().replace("\\", "/")
    if not path or path.startswith("/") or (len(path) >= 2 and path[1] == ":"):
        return ""
    parts = [part for part in path.split("/") if part not in ("", ".")]
    if not parts or any(part == ".." for part in parts):
        return ""
    return "/".join(parts)


def _beyond_symlink(root: Path, path: str, cache: dict[str, bool]) -> bool:
    """Any parent of ``path`` is a symlink — git check-ignore dies (128) on such a pathspec."""
    parent = ""
    for part in path.split("/")[:-1]:
        parent = f"{parent}/{part}" if parent else part
        hit = cache.get(parent)
        if hit is None:
            hit = cache[parent] = (root / parent).is_symlink()
        if hit:
            return True
    return False


def _is_git_work_tree(root: Path, *, uid: int | None, gid: int | None) -> bool:
    try:
        probe = _run(root, ["rev-parse", "--is-inside-work-tree"], PROBE_TIMEOUT_SEC, uid=uid, gid=gid)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return probe.returncode == 0 and probe.stdout.strip() == b"true"


def collect_git_check_ignore(
    root: Path,
    paths: list[str],
    *,
    uid: int | None = None,
    gid: int | None = None,
) -> dict[str, Any]:
    """Return which listed paths ``git check-ignore`` marks ignored.

    Same contract as ZCode ``getIgnoredPaths``: porcelain status is a
    separate map; this only answers ignore. Failures collapse to empty.
    """
    root = Path(root).resolve()
    if not _is_git_work_tree(root, uid=uid, gid=gid):
        return {"paths": [], "truncated": False}

    seen: set[str] = set()
    cleaned: list[str] = []
    truncated = False
    symlinks: dict[str, bool] = {}
    for raw in paths:
        if not isinstance(raw, str):
            continue
        path = _norm_ignore_path(raw)
        # 符号链接目录下的路径 git 不跟踪、也不判 ignore；混进 stdin 会让整批 fatal。
        if not path or path in seen or _beyond_symlink(root, path, symlinks):
            continue
        if len(cleaned) >= MAX_CHECK_IGNORE_PATHS:
            truncated = True
            break
        seen.add(path)
        cleaned.append(path)
    if not cleaned:
        return {"paths": [], "truncated": truncated}

    payload = b"\0".join(path.encode("utf-8") for path in cleaned) + b"\0"
    if len(payload) > MAX_STDOUT_BYTES:
        truncated = True
        kept: list[str] = []
        size = 0
        for path in cleaned:
            extra = len(path.encode("utf-8")) + (1 if kept else 0)
            if kept and size + extra + 1 > MAX_STDOUT_BYTES:
                break
            kept.append(path)
            size += extra
        cleaned = kept
        seen = set(cleaned)
        payload = b"\0".join(path.encode("utf-8") for path in cleaned) + b"\0"
        if not cleaned:
            return {"paths": [], "truncated": True}

    try:
        proc = _run(
            root,
            ["check-ignore", "-z", "--stdin"],
            CHECK_IGNORE_TIMEOUT_SEC,
            uid=uid,
            gid=gid,
            stdin=payload,
        )
    except (OSError, subprocess.TimeoutExpired):
        return {"paths": [], "truncated": True}

    # 0 = some ignored, 1 = none ignored. Anything else is fail-empty.
    if proc.returncode not in (0, 1):
        return {"paths": [], "truncated": truncated}
    if proc.returncode == 1 or not proc.stdout:
        return {"paths": [], "truncated": truncated}

    ignored: list[str] = []
    seen_out: set[str] = set()
    for raw in proc.stdout.split(b"\0"):
        if not raw:
            continue
        try:
            line = raw.decode("utf-8")
        except UnicodeDecodeError:
            line = raw.decode("utf-8", errors="replace")
        path = _norm_ignore_path(line)
        if not path or path not in seen or path in seen_out:
            continue
        seen_out.add(path)
        ignored.append(path)
    return {"paths": ignored, "truncated": truncated}
