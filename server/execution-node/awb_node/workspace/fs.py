from __future__ import annotations

import asyncio
import errno
import contextlib
import hashlib
import io
import json
import os
import re
import stat
import subprocess
import tempfile
import threading
import time
import uuid
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any, Callable

try:
    import tomllib  # py311+
except ModuleNotFoundError:  # pragma: no cover - py<3.11
    import tomli as tomllib  # type: ignore

from awb_common import json_codec
from awb_common.isolation import merge_legacy_claude_enabled_plugins
from awb_common.ownership import (
    _DIR_FLAGS,
    SSH_KEYS_DIR,
    chown_fd_to_operator,
    chown_name_to_operator,
    chown_path_to_operator,
    chown_tree_to_operator,
    open_operator_dir,
    open_operator_parent,
    read_operator_file,
    remove_operator_entry,
    rename_operator_entry,
    replace_operator_file,
    repair_ssh_tree_to_operator,
    symlink_operator_entry,
    write_operator_file,
)
from awb_common.skill_md import ensure_frontmatter
from awb_node.git.git_probe import drop_privileges_preexec, run_git
from awb_node.session.workflow_progress import REMOTE_CLAUDE_CONFIG_SEGMENTS


class FsError(Exception):
    def __init__(self, message: str, code: str = "fs_error") -> None:
        super().__init__(message)
        self.code = code
        self.message = message


# Runtime dir under personal_root. Daemon/PTY 可写，用户文件 API / 个人目录不可见。
OPERATOR_RUNTIME_DIR_NAME = "state"


def operator_state_dir(personal_root: Path | str) -> Path:
    return Path(personal_root).expanduser().resolve() / OPERATOR_RUNTIME_DIR_NAME


def is_under_operator_state(target: Path | str, personal_root: Path | str) -> bool:
    """True when target is personal_root/state or anything inside it."""
    try:
        Path(target).resolve().relative_to(operator_state_dir(personal_root))
        return True
    except (OSError, ValueError, RuntimeError):
        # RuntimeError is a symlink loop (Python 3.11+); a path we cannot
        # resolve is not inside state, so the caller's own checks decide.
        return False


def assert_not_operator_state(target: Path | str, personal_root: Path | str) -> None:
    if is_under_operator_state(target, personal_root):
        raise FsError("runtime state is not accessible", "fs_path_forbidden")


def _is_relative_safe(rel: str) -> bool:
    if rel is None:
        return False
    # empty = root of workspace — allowed
    if rel == "" or rel == ".":
        return True
    if rel.startswith("/") or rel.startswith("\\"):
        return False
    # drive letter / UNC
    if len(rel) >= 2 and rel[1] == ":":
        return False
    if rel.startswith("\\\\") or rel.startswith("//"):
        return False
    parts = Path(rel.replace("\\", "/")).parts
    for p in parts:
        if p in ("..",):
            return False
        # reject empty weirdness already handled by Path
    return True


def resolve_under(
    root: Path,
    rel: str,
    *,
    personal_root: Path | str | None = None,
) -> Path:
    """Resolve rel under root; raise FsError on escape.

    Follows symlinks (so a symlink pointing outside the workspace resolves to a
    path outside root and is rejected by ``relative_to``). The resolved path is
    returned — callers operate on the *real* target, never a dangling link.

    ``personal_root`` 若给出，目标不得落在 ``<personal_root>/state``。
    """
    root = root.resolve()
    if not _is_relative_safe(rel):
        raise FsError("path must be relative and must not escape root", "fs_path_invalid")
    # normalize separators only — do NOT lstrip("./") which also strips
    # leading dots from hidden filenames (e.g. ".awb-turn-out.txt" → "awb-turn-out.txt").
    clean = rel.replace("\\", "/").strip()
    while clean.startswith("./"):
        clean = clean[2:]
    clean = clean.lstrip("/")
    if clean in ("", "."):
        target = root
    else:
        target = (root / clean).resolve()
    try:
        target.relative_to(root)
    except ValueError as e:
        raise FsError("path escapes personal root", "fs_path_escape") from e
    if personal_root is not None:
        assert_not_operator_state(target, personal_root)
    return target


def _resolved_rel_parts(root: Path, target: Path) -> tuple[str, ...]:
    """``target``（已由 ``resolve_under`` 解析并验过）相对 ``root`` 的分量。

    解析过的路径里没有软链，之后再用 ``openat(O_NOFOLLOW)`` 逐级打开同样的分量：路上
    某一级被换成软链时打开会失败，而不是把 root 的写入带出 root。
    """
    try:
        rel = Path(target).relative_to(root.resolve())
    except ValueError as e:
        raise FsError("path escapes personal root", "fs_path_escape") from e
    parts = tuple(p for p in rel.parts if p not in ("", "."))
    if not parts:
        raise FsError("cannot write workspace root", "fs_path_invalid")
    return parts


def _open_parent_of(root: Path, parts: tuple[str, ...], *, uid: int | None, gid: int | None, create: bool) -> tuple[int, str]:
    """打开 ``root/parts[:-1]``，返回 ``(父目录 fd, 叶子名)``；软链分量一律打不开。"""
    try:
        return open_operator_parent(
            root.resolve(), parts, uid=uid, gid=gid, create=create, mode=0o755
        )
    except OSError as e:
        raise FsError(f"path is not safe to access: {parts[-1]}", "fs_path_escape") from e


def _prepare_package_dir(
    home: Path,
    parts: tuple[str, ...],
    *,
    overwrite: bool,
    uid: int | None,
    gid: int | None,
    exists_code: str = "package_exists",
) -> tuple[int, int]:
    """在 operator 家里建 / 换一个包目录，返回 ``(父目录 fd, 包目录 fd)``。

    目录逐级 ``openat(O_NOFOLLOW)``：``.claude`` / ``.agents`` / ``.codex`` 被换成
    软链时直接报错，不会把解包内容写到别人家里。``overwrite`` 为假且目录已存在时
    抛 ``package_exists``。
    """
    try:
        parent_fd = open_operator_dir(home, parts[:-1], uid=uid, gid=gid, create=True, mode=0o755)
    except OSError as e:
        raise FsError(f"path is not safe to install into: {parts[-1]}", "fs_path_escape") from e
    name = parts[-1]
    try:
        try:
            st = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        except FileNotFoundError:
            st = None
        if st is not None:
            if not overwrite:
                raise FsError(f"already exists: {name}", exists_code)
            remove_operator_entry(parent_fd, name)
        os.mkdir(name, 0o755, dir_fd=parent_fd)
        fd = os.open(name, _DIR_FLAGS, dir_fd=parent_fd)
        chown_fd_to_operator(fd, uid=uid, gid=gid, mode=0o755)
        return parent_fd, fd
    except BaseException:
        os.close(parent_fd)
        raise


def _remove_path_under(root: Path, parts: tuple[str, ...]) -> None:
    """按分量删掉 ``root/parts`` 这一项（软链只删链接本身），不重新解析路径。"""
    parent_fd, name = _open_parent_of(root, parts, uid=None, gid=None, create=False)
    try:
        remove_operator_entry(parent_fd, name)
    finally:
        os.close(parent_fd)


def _stat_under(root: Path, parts: tuple[str, ...]) -> os.stat_result | None:
    """按分量 lstat ``root/parts``；不存在或路上有软链返回 ``None``。"""
    try:
        parent_fd, name = _open_parent_of(root, parts, uid=None, gid=None, create=False)
    except FsError:
        return None
    try:
        try:
            return os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        except OSError:
            return None
    finally:
        os.close(parent_fd)


def resolve_under_personal(personal_root: Path | str, abs_path: str) -> Path:
    """Resolve an absolute path that must land inside the operator's personal root.

    工作区之外、但仍属于这个 operator 的文件（``~/.claude/skills``、``~/tmp``、
    另一个工作区）没有第二个所有者，聊天里点开它们和点开工作区内的文件是同一件事。
    工作区接口的根钉在单个工作区上，够不着这些路径，所以这里按个人根目录判定：
    符号链接先解析，落在 ``state`` 运行时目录或个人根之外一律拒绝。

    只读路径用。写入仍然只走工作区接口。
    """
    root = Path(personal_root).expanduser().resolve()
    text = (abs_path or "").replace("\\", "/").strip()
    if not text.startswith("/"):
        raise FsError("absolute path required", "fs_path_invalid")
    try:
        target = Path(text).resolve()
        target.relative_to(root)
    except (OSError, ValueError) as e:
        raise FsError("path outside personal root", "fs_path_escape") from e
    assert_not_operator_state(target, root)
    return target


def personal_stat(personal_root: Path | str, abs_path: str) -> dict[str, Any]:
    """Type/size/mtime of one path inside the operator's personal root."""
    target = resolve_under_personal(personal_root, abs_path)
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    _reject_special_file(target, op="read")
    st = target.stat()
    return {
        "path": target.as_posix(),
        "type": "dir" if target.is_dir() else "file",
        "size": int(st.st_size),
        "mtime": st.st_mtime,
    }


def _reject_special_file(target: Path, *, op: str = "access") -> None:
    """Reject FIFOs, device nodes and sockets through the FS API.

    Claude working inside a workspace must not be able to read/write special
    files (which can block forever on FIFOs or expose host devices) through the
    AWB file API. Symlinks are resolved by :func:`resolve_under` first.
    """
    try:
        st = target.stat()
    except OSError:
        return
    mode = st.st_mode
    if stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode) or stat.S_ISCHR(mode) or stat.S_ISBLK(mode):
        raise FsError(f"special files are not allowed ({op})", "fs_special_file")


def _default_archive_max_bytes() -> int:
    """Admin-configurable upload cap; falls back to 500MB when settings are unavailable."""
    try:
        from awb_common.admin import platform_settings as platset

        return platset.upload_max_bytes()
    except Exception:  # noqa: BLE001 - settings not configured yet (tests/bootstrap)
        return DEFAULT_ARCHIVE_MAX_BYTES


DEFAULT_ARCHIVE_MAX_BYTES = 500 * 1024 * 1024
ARCHIVE_ENTRY_SUMMARY_LIMIT = 100

GIT_NORMALIZE_TIMEOUT_SECONDS = 120

# Desktop stages folder uploads through this workspace-relative directory
# (see folderZip.awbTempArchiveRelPath).
AWB_UPLOAD_TMP_DIR_NAME = ".awb-upload-tmp"


def exclude_awb_upload_tmp(
    repo_root: Path,
    *,
    uid: int | None,
    gid: int | None,
) -> bool:
    """Hide our upload staging dir from the imported repo's git status.

    `.awb-upload-tmp/` is Kwork plumbing, not user content — left visible it
    shows up as an untracked entry and can be swept into a `git add -A`.
    Written to `.git/info/exclude` rather than `.gitignore`: the latter is a
    tracked file the user owns, and editing it would itself be a diff.

    Returns True when the rule was added (False if absent repo / already there).
    """
    info_dir = repo_root / ".git" / "info"
    exclude_file = info_dir / "exclude"
    rule = f"/{AWB_UPLOAD_TMP_DIR_NAME}/"
    try:
        if not (repo_root / ".git").is_dir():
            return False
        existing = exclude_file.read_text(encoding="utf-8") if exclude_file.is_file() else ""
        if rule in existing.splitlines():
            return False
        info_dir.mkdir(parents=True, exist_ok=True)
        prefix = "" if not existing or existing.endswith("\n") else "\n"
        with open(exclude_file, "a", encoding="utf-8") as fh:
            fh.write(f"{prefix}# Kwork upload staging\n{rule}\n")
        chown_path_to_operator(info_dir, uid=uid, gid=gid)
        chown_path_to_operator(exclude_file, uid=uid, gid=gid, mode=0o644)
        return True
    except OSError:
        # Import already succeeded; a missing exclude rule is cosmetic.
        return False


def _git_as_operator(
    repo_root: Path,
    *args: str,
    uid: int | None,
    gid: int | None,
) -> subprocess.CompletedProcess[str]:
    """Run git inside repo_root as the operator, never as root.

    Import extracts as root and then chowns the tree; a root ``git checkout``
    would immediately re-create ``.git/index`` and every restored file as
    root:root, so the operator's Claude could no longer write them. Dropping
    privileges here keeps ownership correct without a second full-tree chown.
    """
    return run_git(
        repo_root,
        list(args),
        uid=uid,
        gid=gid,
        timeout=GIT_NORMALIZE_TIMEOUT_SECONDS,
        text=True,
    )


def normalize_imported_git_worktree(
    repo_root: Path,
    *,
    uid: int | None,
    gid: int | None,
) -> dict[str, Any] | None:
    """Drop whitespace-only worktree noise from a freshly imported git repo.

    Windows checkouts store LF blobs but CRLF working files (``core.autocrlf``).
    Import copies both byte-for-byte onto Linux, where autocrlf is off, so every
    tracked line looks modified — thousands of phantom changes, and a careless
    ``git add -A`` would commit CRLF into ``*.sh`` / Dockerfile and break builds.

    Restores the worktree only when the whole unstaged diff is whitespace-only
    and nothing is staged, so real uncommitted edits are never discarded.
    Untracked files are left alone (``git checkout --`` does not touch them).
    Returns None when the repo is clean, unsafe to touch, or git is unusable.
    """
    if not (repo_root / ".git").exists():
        return None
    try:
        probe = _git_as_operator(repo_root, "rev-parse", "--is-inside-work-tree", uid=uid, gid=gid)
        if probe.returncode != 0 or probe.stdout.strip() != "true":
            return None

        status = _git_as_operator(repo_root, "status", "--porcelain", uid=uid, gid=gid)
        if status.returncode != 0 or not status.stdout.strip():
            return None

        # Anything staged means the import carried an index the user may care
        # about — restoring the worktree could silently contradict it.
        staged = _git_as_operator(repo_root, "diff", "--cached", "--quiet", uid=uid, gid=gid)
        if staged.returncode != 0:
            return None

        unstaged = _git_as_operator(repo_root, "diff", "--quiet", uid=uid, gid=gid)
        if unstaged.returncode == 0:
            # Only untracked files differ; nothing to normalize.
            return None

        whitespace_only = _git_as_operator(
            repo_root,
            "diff",
            "--quiet",
            "--ignore-all-space",
            "--ignore-blank-lines",
            uid=uid,
            gid=gid,
        )
        if whitespace_only.returncode != 0:
            # Real content changes are mixed in — leave the worktree untouched.
            return {"normalized": False, "reason": "content_changes_present"}

        changed = len([line for line in status.stdout.splitlines() if line.strip()])
        restore = _git_as_operator(repo_root, "checkout", "--", ".", uid=uid, gid=gid)
        if restore.returncode != 0:
            return {"normalized": False, "reason": "checkout_failed"}
        return {"normalized": True, "restored_entries": changed}
    except (OSError, subprocess.SubprocessError, ValueError):
        # git missing / timeout / unprivileged host: import already succeeded.
        return None


def _open_root_dir_fd(path: Path) -> int:
    """Open an already-resolved directory O_NOFOLLOW.

    The fd every subsequent archive-extraction lookup below is anchored to.
    """
    try:
        return os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError as e:
        raise FsError("workspace root is not accessible", "fs_archive_traversal") from e


def _open_dir_component(parent_fd: int, name: str, *, mode: int = 0o777) -> tuple[int, bool]:
    """Open ``name`` as a directory under ``parent_fd``, creating it if missing.

    Every open (and the mkdir it falls back to when the component doesn't
    exist yet) uses O_NOFOLLOW, so a concurrent process that swaps this path
    component for a symlink between the earlier traversal check
    (``resolve()`` + ``relative_to()``, which only validates a path string)
    and this call gets ELOOP/ENOTDIR here instead of having root follow the
    link and write outside the workspace. Returns ``(fd, created)``.
    """
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        return os.open(name, flags, dir_fd=parent_fd), False
    except FileNotFoundError:
        pass
    except OSError as e:
        raise FsError("archive path escapes workspace", "fs_archive_traversal") from e
    try:
        os.mkdir(name, mode, dir_fd=parent_fd)
    except FileExistsError:
        pass  # lost a mkdir race to another entry of the same archive; reopen below
    except OSError as e:
        raise FsError("archive path escapes workspace", "fs_archive_traversal") from e
    try:
        return os.open(name, flags, dir_fd=parent_fd), True
    except OSError as e:
        raise FsError("archive path escapes workspace", "fs_archive_traversal") from e


def _walk_dir_chain(
    root_fd: int,
    parts: tuple[str, ...],
    cache: dict[tuple[str, ...], int],
    created: list[tuple[int, str, int]],
    *,
    mode: int = 0o777,
) -> int:
    """Return an O_NOFOLLOW dir_fd for ``root_fd/<parts>``, creating missing
    components along the way.

    Every step is anchored to the previous component's own fd rather than a
    re-resolved path string, so nothing along the chain can be swapped for a
    symlink mid-extraction. ``cache`` reuses fds already opened for a shared
    prefix (two entries under the same new subdirectory); ``created`` collects
    the newly-made ``(parent_fd, name, fd)`` so the caller can fchown/rmdir
    them later without ever touching a path string again.
    """
    fd = cache.setdefault((), root_fd)
    prefix: tuple[str, ...] = ()
    for part in parts:
        prefix += (part,)
        cached = cache.get(prefix)
        if cached is not None:
            fd = cached
            continue
        parent_fd = fd
        fd, was_created = _open_dir_component(parent_fd, part, mode=mode)
        cache[prefix] = fd
        if was_created:
            created.append((parent_fd, part, fd))
    return fd


def fs_extract_archive(
    root: Path,
    rel: str,
    *,
    dest_prefix: str = "",
    delete_archive: bool = False,
    max_bytes: int | None = None,
    capacity_check: Callable[[int], None] | None = None,
    personal_root: Path | str | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Safely extract a zip archive into the workspace.

    Guards against zip-slip, absolute paths, symlink entries and oversized
    expanded content. Returns a bounded entry summary.

    ``dest_prefix`` optionally nests every archive entry under a workspace-relative
    directory (used by folder upload: zip entries are relative to the folder root,
    while the browser destination may be ``docs/MyProject``).
    """
    if max_bytes is None:
        max_bytes = _default_archive_max_bytes()
    target = resolve_under(root, rel, personal_root=personal_root)
    if not target.is_file():
        raise FsError("archive not found", "fs_not_found")
    if not rel.lower().endswith(".zip"):
        raise FsError("only .zip archives are supported", "fs_archive_type")
    size = target.stat().st_size
    if size > max_bytes:
        raise FsError(f"archive too large ({size} > {max_bytes})", "fs_too_large")

    prefix = (dest_prefix or "").replace("\\", "/").strip().strip("/")
    if prefix:
        # Validate prefix itself cannot escape.
        resolve_under(root, prefix, personal_root=personal_root)

    dest_root = root.resolve()
    entries: list[tuple[zipfile.ZipInfo, str, Path, bool]] = []
    summary: list[dict[str, Any]] = []
    # All of these are (dir_fd, name, ...) rather than Path strings from here on:
    # the checks above only validate a path string, and a concurrent process in
    # the same workspace (the owning operator's own agent turn, say) can swap an
    # intermediate directory for a symlink between that check and the write below.
    # Every open/mkdir/replace/chown past this point is anchored to a dir_fd
    # opened O_NOFOLLOW, so such a swap makes the next step fail instead of
    # having root follow the link and write outside the workspace.
    staged: list[tuple[int, str, str]] = []  # (parent_fd, temp_name, leaf_name)
    created_dirs: list[tuple[int, str, int]] = []  # (parent_fd, name, fd)
    backups: list[tuple[int, str, str]] = []  # (parent_fd, backup_name, leaf_name)
    committed_new_files: list[tuple[int, str]] = []  # (parent_fd, leaf_name)
    dir_fd_cache: dict[tuple[str, ...], int] = {}
    extracted = 0
    carried_git_dir = False
    declared_bytes = 0
    actual_bytes = 0
    entry_kinds: dict[Path, bool] = {}

    def _cleanup_staged() -> None:
        for parent_fd, temp_name, _leaf_name in staged:
            try:
                os.unlink(temp_name, dir_fd=parent_fd)
            except OSError:
                pass

    def _rollback_committed() -> None:
        for parent_fd, leaf_name in reversed(committed_new_files):
            try:
                os.unlink(leaf_name, dir_fd=parent_fd)
            except OSError:
                pass
        for parent_fd, backup_name, leaf_name in reversed(backups):
            try:
                os.replace(backup_name, leaf_name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
            except OSError:
                pass
        for parent_fd, name, _fd in reversed(created_dirs):
            try:
                os.rmdir(name, dir_fd=parent_fd)
            except OSError:
                pass

    try:
        root_fd = _open_root_dir_fd(dest_root)
        dir_fd_cache[()] = root_fd
        with zipfile.ZipFile(target) as zf:
            for info in zf.infolist():
                # Normalize and reject traversal / absolute entries.
                # Absolute check must happen before stripping leading slashes.
                raw_name = info.filename.replace("\\", "/")
                if not raw_name or raw_name == "/":
                    continue
                if raw_name.startswith("/") or ":" in raw_name.split("/")[0]:
                    raise FsError("archive contains absolute path", "fs_archive_traversal")
                is_dir_entry = info.is_dir() or raw_name.endswith("/")
                name = raw_name.strip("/")
                if not name:
                    continue
                parts = PurePosixPath(name).parts
                if any(p in ("..", "") for p in parts):
                    raise FsError("archive contains traversal path", "fs_archive_traversal")
                out_rel = f"{prefix}/{name}" if prefix else name
                out_path = (dest_root / out_rel).resolve()
                try:
                    out_path.relative_to(dest_root)
                except ValueError as e:
                    raise FsError("archive entry escapes workspace", "fs_archive_traversal") from e
                if stat.S_ISLNK(info.external_attr >> 16):
                    raise FsError("archive symlinks are not allowed", "fs_archive_symlink")
                if out_path in entry_kinds:
                    raise FsError("archive contains duplicate entry paths", "fs_archive_conflict")
                entry_kinds[out_path] = is_dir_entry
                if parts[0] == ".git":
                    carried_git_dir = True
                if not is_dir_entry:
                    declared_bytes += max(0, int(info.file_size))
                    if declared_bytes > max_bytes:
                        raise FsError(
                            f"archive expands beyond size limit ({declared_bytes} > {max_bytes})",
                            "fs_too_large",
                        )
                entries.append((info, out_rel, out_path, is_dir_entry))

            for _info, _out_rel, out_path, is_dir_entry in entries:
                if is_dir_entry and out_path.exists() and not out_path.is_dir():
                    raise FsError("archive directory conflicts with existing file", "fs_archive_conflict")
                if not is_dir_entry and out_path.exists() and not out_path.is_file():
                    raise FsError("archive file conflicts with existing directory", "fs_archive_conflict")
                for parent in out_path.parents:
                    if parent == dest_root:
                        break
                    if entry_kinds.get(parent) is False:
                        raise FsError("archive contains conflicting entry paths", "fs_archive_conflict")

            if capacity_check is not None:
                capacity_check(declared_bytes)

            extracted = len(entries)
            for info, out_rel, _out_path, is_dir_entry in entries[:ARCHIVE_ENTRY_SUMMARY_LIMIT]:
                item: dict[str, Any] = {
                    "path": out_rel,
                    "kind": "dir" if is_dir_entry else "file",
                }
                if not is_dir_entry:
                    item["size"] = info.file_size
                summary.append(item)

            for info, out_rel, _out_path, is_dir_entry in entries:
                if is_dir_entry:
                    continue
                parts = PurePosixPath(out_rel).parts
                parent_fd = _walk_dir_chain(root_fd, parts[:-1], dir_fd_cache, created_dirs)
                leaf_name = parts[-1]
                temp_name = f".awb-extract-{uuid.uuid4().hex}"
                fd = os.open(
                    temp_name,
                    os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                    0o600,
                    dir_fd=parent_fd,
                )
                staged.append((parent_fd, temp_name, leaf_name))
                with zf.open(info) as src, os.fdopen(fd, "wb") as dst:
                    while True:
                        chunk = src.read(1024 * 1024)
                        if not chunk:
                            break
                        actual_bytes += len(chunk)
                        if actual_bytes > max_bytes:
                            raise FsError(
                                f"archive expands beyond size limit ({actual_bytes} > {max_bytes})",
                                "fs_too_large",
                            )
                        if capacity_check is not None:
                            capacity_check(actual_bytes)
                        dst.write(chunk)

            for _info, out_rel, _out_path, is_dir_entry in entries:
                if is_dir_entry:
                    _walk_dir_chain(root_fd, PurePosixPath(out_rel).parts, dir_fd_cache, created_dirs)

            for parent_fd, temp_name, leaf_name in staged:
                try:
                    existing_stat = os.lstat(leaf_name, dir_fd=parent_fd)
                except FileNotFoundError:
                    existing_stat = None
                if existing_stat is not None and stat.S_ISLNK(existing_stat.st_mode):
                    # Swapped for a symlink after the pre-extraction conflict check
                    # above; never follow it to replace whatever it points at.
                    raise FsError("archive entry target is a symlink", "fs_archive_conflict")
                if existing_stat is not None:
                    backup_name = f".awb-extract-backup-{uuid.uuid4().hex}"
                    os.replace(leaf_name, backup_name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
                    backups.append((parent_fd, backup_name, leaf_name))
                else:
                    committed_new_files.append((parent_fd, leaf_name))
                os.replace(temp_name, leaf_name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)

            for parent_fd, backup_name, _leaf_name in backups:
                try:
                    os.unlink(backup_name, dir_fd=parent_fd)
                except OSError:
                    pass
    except zipfile.BadZipFile as e:
        _cleanup_staged()
        _rollback_committed()
        raise FsError("invalid zip archive", "fs_archive_invalid") from e
    except Exception:
        _cleanup_staged()
        _rollback_committed()
        raise
    else:
        # Import/upload extract as root; isolation Claude runs as the operator.
        # Leave mixed ownership and Git 2.35+ will also reject the workspace as
        # "dubious ownership", hiding the create-page branch chip. Only what this
        # call wrote: a whole-tree walk would cost O(workspace), not O(upload),
        # every time a small folder lands in a big repo. Chowns run here, before
        # the fds get closed below, via the still-open fd (directories) or the
        # dir_fd + name with follow_symlinks=False (files) — never by
        # re-resolving a path string, which is what let a symlink swapped in
        # after the write redirect the chown outside the workspace.
        if extracted:
            for _parent_fd, _name, fd in created_dirs:
                chown_fd_to_operator(fd, uid=owner_uid, gid=owner_gid)
            for parent_fd, _temp_name, leaf_name in staged:
                chown_name_to_operator(parent_fd, leaf_name, uid=owner_uid, gid=owner_gid)
    finally:
        for fd in dir_fd_cache.values():
            try:
                os.close(fd)
            except OSError:
                pass

    if delete_archive:
        try:
            target.unlink(missing_ok=True)
        except OSError:
            # Extraction already succeeded; leftover temp zip is non-fatal.
            pass

    # Only when this archive brought its own `.git` — i.e. a repo import, not a
    # plain folder upload into an existing workspace.
    git_normalize: dict[str, Any] | None = None
    if extracted and carried_git_dir:
        repo_root = (dest_root / prefix).resolve() if prefix else dest_root
        # Exclude first so the staging dir never counts as worktree noise below.
        exclude_awb_upload_tmp(repo_root, uid=owner_uid, gid=owner_gid)
        git_normalize = normalize_imported_git_worktree(
            repo_root, uid=owner_uid, gid=owner_gid
        )

    return {
        "archive": rel,
        "dest_prefix": prefix,
        "extracted": extracted,
        "git_normalize": git_normalize,
        "entries": summary,
        "entries_truncated": extracted > len(summary),
        "declared_bytes": declared_bytes,
        "written_bytes": actual_bytes,
        "deleted_archive": bool(delete_archive),
    }


def fs_list(
    root: Path,
    rel: str = "",
    *,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    target = resolve_under(root, rel or "")
    if personal_root is not None:
        assert_not_operator_state(target, personal_root)
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    if not target.is_dir():
        raise FsError("not a directory", "fs_not_dir")
    entries = []
    root_real = Path(root).resolve()
    with os.scandir(target) as it:
        for ent in sorted(it, key=lambda e: e.name.lower()):
            try:
                st = ent.stat(follow_symlinks=False)
                is_dir = ent.is_dir(follow_symlinks=False)
                is_link = ent.is_symlink()
            except OSError:
                continue
            child: Path | None = None
            child_resolved = False
            if is_link or personal_root is not None:
                try:
                    child = Path(ent.path).resolve()
                    child_resolved = True
                except (OSError, RuntimeError):
                    # RuntimeError is a symlink loop (Python 3.11+). Keep the
                    # raw path: the state check only needs a prefix, and the
                    # type resolution below must not re-follow it.
                    child = Path(ent.path)
            if personal_root is not None and child is not None:
                if is_under_operator_state(child, personal_root):
                    continue
            symlink_target = None
            if is_link and child_resolved and child is not None:
                # A symlink browses as whatever it points at. The desktop panel
                # only has file/directory, and a linked directory reported as
                # "link" is collapsed to a file, so right-click → download fails
                # ("not a file"). When the target stays inside the workspace,
                # report its real type and metadata; keep "link" for escapes,
                # broken links, symlink loops, and special-file targets so those
                # stay rejected downstream by resolve_under.
                try:
                    child_rel = child.relative_to(root_real)
                    resolved = child.stat()
                except (ValueError, OSError, RuntimeError):
                    pass
                else:
                    if stat.S_ISDIR(resolved.st_mode):
                        is_dir, is_link, st = True, False, resolved
                        symlink_target = child_rel.as_posix()
                    elif stat.S_ISREG(resolved.st_mode):
                        is_link, st = False, resolved
            entries.append(
                {
                    "name": ent.name,
                    "type": "dir" if is_dir else ("link" if is_link else "file"),
                    "size": 0 if is_dir else int(st.st_size),
                    "mtime": int(st.st_mtime),
                    **({"symlinkTarget": symlink_target} if symlink_target is not None else {}),
                }
            )
    return {"path": rel or "", "entries": entries}


# Match desktop AWB @ scanner ignore set (fsBridge AWB_SCAN_IGNORE_DIRS).
FS_TREE_IGNORE_DIRS = frozenset(
    {
        ".git",
        "node_modules",
        ".venv",
        "venv",
        "target",
        "build",
        "dist",
        "out",
        ".next",
        ".turbo",
        ".vite",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".tox",
        ".cache",
        "coverage",
    }
)

#: `@` 扫描里放行的点目录。两个引擎各自的配置/技能目录都要出现——`.agents`
#: 是它们共享的 skill 目录。只放 `.claude` 会让 Codex 会话在 `@` 里看不到自己的
#: 目录，而桌面侧的 `fs_tree` 路径不做二次过滤（fsBridge 的白名单只兜 fs_list
#: BFS 那条 fallback），这里漏了就是用户可见的功能缺失。
FS_TREE_VISIBLE_DOT_DIRS = frozenset({".claude", ".codex", ".agents"})

FS_TREE_MAX_ITEMS = 20000
FS_TREE_MAX_DEPTH = 12
#: ``items`` 的字节预算上限；调用方不传 ``max_bytes`` 时也按它截断。
FS_TREE_MAX_BYTES = 16 * 1024 * 1024


def _fd_bin() -> str:
    """`fdfind` from PATH (Debian/Ubuntu package name for `fd`); env var escape hatch."""
    return os.environ.get("AWB_FD_BIN") or "fdfind"


def _fd_command(
    targets: list[Path],
    *,
    max_depth: int,
    hidden: bool,
    extra_excludes: tuple[str, ...] = (),
) -> list[str]:
    """argv for one `fd` walk over ``targets``.

    ``--type f --type d`` in a single invocation: the entry kind is recovered
    with one lstat per printed path instead of spawning a separate `fd` for
    files and for directories.
    """
    argv = [
        _fd_bin(),
        "--type",
        "f",
        "--type",
        "d",
        "--no-ignore",  # workspace tree shows gitignored content too, like fs_list
        "--max-depth",
        str(max_depth),
        "--print0",
    ]
    if hidden:
        argv.append("--hidden")
    for name in sorted(FS_TREE_IGNORE_DIRS):
        argv += ["--exclude", name]
    for name in extra_excludes:
        argv += ["--exclude", name]
    argv += [".", *(str(target) for target in targets)]
    return argv


def _fd_paths(
    argv: list[str],
    *,
    cwd: Path,
    uid: int | None,
    gid: int | None,
    limit: int,
) -> tuple[list[str], bool, bool]:
    """Run one `fd`, streaming NUL-separated paths.

    Returns ``(paths, truncated, timed_out)``. The process is killed as soon as
    the caller's item budget is reached (no point walking a huge tree we will
    truncate anyway) and on the overall timeout; in both cases the paths read
    so far are returned, with ``truncated`` set. stderr goes to a temp file so
    a chatty `fd` cannot deadlock on an unread pipe.
    """
    with tempfile.TemporaryFile() as err_file:
        try:
            proc = subprocess.Popen(
                argv,
                cwd=str(cwd),
                stdout=subprocess.PIPE,
                stderr=err_file,
                preexec_fn=drop_privileges_preexec(uid, gid),
            )
        except FileNotFoundError as e:
            raise FsError("fd not installed on this node", "fs_tree_unavailable") from e
        except OSError as e:
            raise FsError(f"could not start fd: {e}", "fs_tree_failed") from e

        assert proc.stdout is not None
        paths: list[str] = []
        truncated = False
        timed_out = threading.Event()

        def _kill() -> None:
            timed_out.set()
            try:
                proc.kill()
            except OSError:
                pass

        timer = threading.Timer(FS_GREP_TIMEOUT_SECONDS, _kill)
        timer.daemon = True
        timer.start()
        buffer = b""
        try:
            while True:
                chunk = proc.stdout.read(65536)
                if not chunk:
                    break
                parts = (buffer + chunk).split(b"\0")
                buffer = parts.pop()
                for raw in parts:
                    if not raw:
                        continue
                    paths.append(raw.decode("utf-8", "replace"))
                    if len(paths) >= limit:
                        truncated = True
                        proc.kill()
                        break
                if truncated:
                    break
            if not truncated and buffer:
                paths.append(buffer.decode("utf-8", "replace"))
                if len(paths) >= limit:
                    truncated = True
        finally:
            timer.cancel()
            if proc.poll() is None:
                proc.kill()
            try:
                proc.wait(timeout=FS_GREP_TIMEOUT_SECONDS)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            err = _read_tail_file(err_file)
        if timed_out.is_set():
            truncated = True
        if not truncated and proc.returncode not in (0, 1, -9):
            raise FsError(
                err.decode("utf-8", "replace").strip() or "fd failed",
                "fs_tree_failed",
            )
        return paths, truncated, timed_out.is_set()


def fs_tree(
    root: Path,
    *,
    rel: str = "",
    cap: int = FS_TREE_MAX_ITEMS,
    max_depth: int = FS_TREE_MAX_DEPTH,
    personal_root: Path | str | None = None,
    uid: int | None = None,
    gid: int | None = None,
    max_bytes: int | None = None,
) -> dict[str, Any]:
    """One-shot workspace walk for desktop @ / RSB, backed by `fd`.

    Returns flattened ``items`` with ``type`` ``file``|``dir`` and posix
    ``relPath``. Dot dirs/files are skipped except
    :data:`FS_TREE_VISIBLE_DOT_DIRS`, whose contents are walked separately with
    ``--hidden`` (the main walk runs without it, so `fd` never wastes time
    descending into unrelated dot dirs like ``.idea``/``.vscode``).

    `fd` runs in parallel and prunes ignored dirs at the traversal level (never
    descends into them), unlike the previous single-threaded `os.scandir` BFS.
    Results are sorted shallowest-first before truncation so a large workspace
    loses deep entries first, matching the old BFS truncation order.

    ``items`` is also cut once its JSON (as the RPC layer encodes it) would
    exceed ``max_bytes`` (default and ceiling :data:`FS_TREE_MAX_BYTES`), so the
    response always fits what the caller can read.
    """
    start = resolve_under(root, rel or "")
    if personal_root is not None:
        assert_not_operator_state(start, personal_root)
    if not start.exists():
        raise FsError("path not found", "fs_not_found")
    if not start.is_dir():
        raise FsError("not a directory", "fs_not_dir")

    max_items = max(0, min(int(cap or FS_TREE_MAX_ITEMS), FS_TREE_MAX_ITEMS))
    depth_limit = max(0, min(int(max_depth or FS_TREE_MAX_DEPTH), FS_TREE_MAX_DEPTH))
    if max_items == 0:
        return {"path": rel or "", "items": [], "truncated": True}

    base = start.resolve()
    start_rel = (rel or "").replace("\\", "/").strip("/")
    # Normalize to posix for prefix comparisons: `fd` prints native separators on
    # Windows, and relPath is always posix.
    base_prefix = base.as_posix().rstrip("/") + "/"
    # `fd` never follows symlinks (no --follow, and --type f/d skips links), so
    # every path it prints sits physically under `base`: relPath and the state
    # check are plain string prefixes. A per-entry realpath cost ~2.5s on a
    # 9k-entry workspace while `fd` itself took 27ms.
    state_prefix = (
        operator_state_dir(personal_root).as_posix().rstrip("/") + "/"
        if personal_root is not None
        else None
    )

    def _to_items(paths: list[str]) -> list[dict[str, str]]:
        out: list[dict[str, str]] = []
        for p in paths:
            p = p.replace("\\", "/").rstrip("/")
            if not p.startswith(base_prefix):
                continue
            if state_prefix is not None and (p + "/").startswith(state_prefix):
                continue
            try:
                mode = os.lstat(p).st_mode
            except OSError:
                continue
            if stat.S_ISDIR(mode):
                kind = "dir"
            elif stat.S_ISREG(mode):
                kind = "file"
            else:
                continue
            child_rel = p[len(base_prefix):]
            name = child_rel.rsplit("/", 1)[-1]
            full_rel = f"{start_rel}/{child_rel}" if start_rel else child_rel
            out.append({"type": kind, "name": name, "relPath": full_rel})
        return out

    items: list[dict[str, str]] = []
    truncated = False
    main_paths, main_truncated, _ = _fd_paths(
        _fd_command([base], max_depth=depth_limit, hidden=False),
        cwd=base,
        uid=uid,
        gid=gid,
        limit=max_items,
    )
    truncated = truncated or main_truncated
    items += _to_items(main_paths)

    # Visible dot dirs (.claude/.codex/.agents) are walked separately with
    # --hidden, scoped to their own subtree so the main walk stays clean. All
    # three go into ONE fd invocation (multiple search paths) instead of six.
    dot_targets: list[Path] = []
    for dot_name in sorted(FS_TREE_VISIBLE_DOT_DIRS):
        dot_dir = base / dot_name
        try:
            if not dot_dir.is_dir():
                continue
            # `fd` follows a symlinked search root, so its output would no
            # longer sit under `base`: list the entry, don't walk the target.
            linked = dot_dir.is_symlink()
        except OSError:
            continue
        items.append({"type": "dir", "name": dot_name, "relPath": f"{start_rel}/{dot_name}" if start_rel else dot_name})
        sub_depth = depth_limit - 1
        if sub_depth > 0 and not linked:
            dot_targets.append(dot_dir)
    if dot_targets:
        dot_paths, dot_truncated, _ = _fd_paths(
            _fd_command(dot_targets, max_depth=depth_limit - 1, hidden=True),
            cwd=base,
            uid=uid,
            gid=gid,
            limit=max_items,
        )
        truncated = truncated or dot_truncated
        items += _to_items(dot_paths)

    # Shallowest-first so truncation drops deep entries before top-level ones —
    # matches the old level-by-level BFS's truncation order.
    items.sort(key=lambda it: (it["relPath"].count("/"), it["relPath"]))
    if len(items) > max_items:
        truncated = True
        items = items[:max_items]
    budget = max(0, min(int(max_bytes or FS_TREE_MAX_BYTES), FS_TREE_MAX_BYTES))
    used = 0
    for index, item in enumerate(items):
        # Same encoding as FastAPI's JSONResponse; +1 for the separating comma.
        used += len(json.dumps(item, ensure_ascii=False, separators=(",", ":")).encode()) + 1
        if used > budget:
            items, truncated = items[:index], True
            break
    return {"path": rel or "", "items": items, "truncated": truncated}


def _ripgrep_bin() -> str:
    """`rg` from PATH; the env var is an escape hatch for odd deployments."""
    return os.environ.get("AWB_RIPGREP_BIN") or "rg"


FS_GREP_MAX_MATCHES = 2000
"""Hard ceiling on returned matches — one RPC carries the whole result."""
FS_GREP_MAX_FILE_BYTES = 2 * 1024 * 1024
"""Files larger than this are skipped (search is for source, not blobs)."""
FS_GREP_MAX_LINE_BYTES = 1000
"""Long lines are cut before being sent — a minified bundle line is useless anyway."""
FS_GREP_MAX_PER_FILE = 200
"""Per-file ceiling, so one hit-dense file cannot eat the whole result budget."""
FS_GREP_TIMEOUT_SECONDS = 30


def _rg_command(pattern: str, target: Path, *, case_sensitive: bool) -> list[str]:
    """argv for one search — never a shell string, the pattern is user input.

    Flags match the desktop's local searcher: literal query, per-file cap,
    hidden files searched, `.gitignore` still honoured. The one deliberate
    difference is that the desktop also restricts the search to a whitelist of
    text extensions; that list's source of truth is TypeScript, and a second
    copy here would drift — rg's own binary detection plus the size cap covers
    a source workspace.
    """
    argv = [
        _ripgrep_bin(),
        "--json",
        "--no-config",
        "--fixed-strings",
        f"--max-count={FS_GREP_MAX_PER_FILE}",
        # Dotfiles are part of the project (.claude/, .env.example) and the file
        # tree lists them; .gitignore stays in effect either way.
        "--hidden",
        "--max-filesize",
        str(FS_GREP_MAX_FILE_BYTES),
    ]
    if not case_sensitive:
        argv.append("--ignore-case")
    # The build dirs a workspace without a .gitignore would otherwise drown in
    # — plus .git itself, which --hidden would now walk into.
    for name in sorted(FS_TREE_IGNORE_DIRS):
        argv += ["--glob", f"!{name}/"]
    argv += ["--regexp", pattern, "--", str(target)]
    return argv


def _read_tail_file(fh: Any, limit: int = 64 * 1024) -> bytes:
    """临时文件里的 stderr：只取最后 ``limit`` 字节（错误行通常在尾部）。"""
    try:
        fh.seek(0, os.SEEK_END)
        size = fh.tell()
        fh.seek(max(0, size - limit))
        return fh.read()
    except (OSError, ValueError):
        return b""


def fs_grep(
    root: Path,
    *,
    rel: str = "",
    pattern: str,
    case_sensitive: bool = False,
    max_matches: int = 200,
    uid: int | None = None,
    gid: int | None = None,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    """Literal content search over a workspace subtree, via ripgrep.

    Returns the desktop search panel's payload: workspace-root relative posix
    path, 1-based line number, the line's text, and **UTF-8 byte** spans for the
    hits inside it (the renderer converts byte offsets to string indices).

    Literal, not regex: the desktop search box is a search box, and a literal
    query can never fail to compile.
    """
    start = resolve_under(root, rel or "")
    if personal_root is not None:
        assert_not_operator_state(start, personal_root)
    if not start.exists():
        raise FsError("path not found", "fs_not_found")
    if not start.is_dir():
        raise FsError("not a directory", "fs_not_dir")
    if not pattern:
        raise FsError("pattern required", "bad_params")

    limit = max(1, min(int(max_matches or 200), FS_GREP_MAX_MATCHES))
    base = start.resolve()
    # Prefix like fs_tree's: paths are workspace-root relative, so the desktop
    # strips the same worktree prefix off both.
    start_rel = (rel or "").replace("\\", "/").strip("/")
    matches: list[dict[str, Any]] = []
    truncated = False

    # stderr 落临时文件：rg 在遍历中报权限错误时可能写很多，留在管道里不读会
    # 和 stdout 互锁（子进程写满 stderr 缓冲后不再产出 stdout，父进程还在等 stdout）。
    with tempfile.TemporaryFile() as err_file:
        try:
            proc = subprocess.Popen(
                _rg_command(pattern, base, case_sensitive=case_sensitive),
                cwd=str(base),
                stdout=subprocess.PIPE,
                stderr=err_file,
                preexec_fn=drop_privileges_preexec(uid, gid),
            )
        except FileNotFoundError as e:
            raise FsError("ripgrep not installed on this node", "fs_grep_unavailable") from e
        except OSError as e:
            raise FsError(f"could not start ripgrep: {e}", "fs_grep_failed") from e

        assert proc.stdout is not None
        completed = False
        timed_out = threading.Event()

        def _kill() -> None:
            timed_out.set()
            try:
                proc.kill()
            except OSError:
                pass

        # 真正的总时限：到点直接杀进程，stdout 迭代自然结束（不用在读取循环里
        # 反复看 deadline，这里也没有逐行超时检查）。
        timer = threading.Timer(FS_GREP_TIMEOUT_SECONDS, _kill)
        timer.daemon = True
        timer.start()
        try:
            for raw in proc.stdout:
                try:
                    evt = json_codec.loads(raw)
                except ValueError:
                    continue
                kind = evt.get("type")
                if kind == "summary":
                    completed = True
                    continue
                if kind != "match":
                    continue
                hit = _rg_match_to_payload(evt.get("data") or {}, base, start_rel)
                if hit is None:
                    continue
                matches.append(hit)
                if len(matches) >= limit:
                    truncated = True
                    break
        finally:
            timer.cancel()
            if proc.poll() is None:
                proc.kill()
            try:
                proc.wait(timeout=FS_GREP_TIMEOUT_SECONDS)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            err = _read_tail_file(err_file)
        if timed_out.is_set():
            truncated = True
    # rg exits 2 for any error, including a single unreadable file in an
    # otherwise fine walk — a workspace with one root-owned file must not fail
    # every search. The final `summary` event is the honest signal that the
    # search itself ran; without it (bad flags, no binary, killed early) the
    # exit code is the whole story.
    if not truncated and not completed and proc.returncode not in (0, 1, -9):
        raise FsError(
            (err or b"").decode("utf-8", "replace").strip() or "ripgrep failed",
            "fs_grep_failed",
        )

    return {"matches": matches, "truncated": truncated}


def _rg_match_to_payload(
    data: dict[str, Any],
    base: Path,
    start_rel: str,
) -> dict[str, Any] | None:
    """One rg ``match`` event → one search-panel row (None when unusable).

    rg reports offsets in bytes within the line, which is exactly what the
    renderer wants; spans are only clamped to the text actually sent so a cut
    long line cannot be highlighted past its end.
    """
    raw_path = ((data.get("path") or {}).get("text") or "").strip()
    line_no = data.get("line_number")
    if not raw_path or not isinstance(line_no, int) or line_no <= 0:
        return None
    try:
        sub = Path(raw_path).resolve().relative_to(base).as_posix()
    except (OSError, ValueError):
        return None
    line = ((data.get("lines") or {}).get("text") or "").encode("utf-8")
    cut = line[:FS_GREP_MAX_LINE_BYTES].rstrip(b"\r\n")
    spans = []
    for s in data.get("submatches") or []:
        try:
            begin = int(s["start"])
            stop = min(int(s["end"]), len(cut))
        except (KeyError, TypeError, ValueError):
            continue
        if begin < stop:
            spans.append({"start": begin, "end": stop})
    if not spans:
        return None
    return {
        "relPath": f"{start_rel}/{sub}" if start_rel else sub,
        "lineNumber": line_no,
        "lineText": cut.decode("utf-8", "replace"),
        "submatches": spans,
    }


def _codex_loadable(text: str, name: str) -> str:
    """装进个人目录前补齐 SKILL.md 的头：Codex 跳过缺 description / 没有头的 skill（Claude 拿正文顶上），
    面板读不到 description 时显示正文第一句，补进去的就是这一句，两边看到的一样。"""
    return ensure_frontmatter(text, name, _read_frontmatter_description(text) or "")


def _read_frontmatter_description(text: str, max_len: int = 200) -> str | None:
    """Best-effort YAML frontmatter / first-line description for skill/command md."""
    if not text:
        return None
    raw = text.lstrip("\ufeff")
    if raw.startswith("---"):
        lines = raw.splitlines()
        if lines and lines[0].strip() == "---":
            end_idx = None
            for i in range(1, len(lines)):
                if lines[i].strip() == "---":
                    end_idx = i
                    break
            if end_idx is not None:
                for line in lines[1:end_idx]:
                    if ":" not in line:
                        continue
                    key, _, value = line.partition(":")
                    if key.strip().lower() != "description":
                        continue
                    desc = value.strip().strip("\"'")
                    if desc in ("|", ">", ">-", "|-", ">+", "|+"):
                        # block scalar: take next non-empty indented lines
                        block: list[str] = []
                        # find this line index in fm slice
                        # simpler: collect remaining fm lines that look like content
                        continue
                    if desc:
                        return desc[:max_len]
                # body first non-empty after frontmatter
                for line in lines[end_idx + 1 :]:
                    s = line.strip()
                    if s and not s.startswith("#"):
                        return s[:max_len]
                return None
    for line in raw.splitlines():
        s = line.strip()
        if s and not s.startswith("#"):
            return s[:max_len]
    return None


def _scan_command_files(commands_dir: Path, scope: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not commands_dir.is_dir():
        return out
    try:
        names = sorted(os.listdir(commands_dir), key=lambda n: n.lower())
    except OSError:
        return out
    for name in names:
        if not name.endswith(".md") or name.startswith("."):
            continue
        path = commands_dir / name
        if not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            text = ""
        out.append(
            {
                "name": name[: -len(".md")],
                "description": _read_frontmatter_description(text),
                "source": "user",
                "scope": scope,
                "path": str(path.as_posix()),
                "kind": "command",
            }
        )
    return out


#: 桌面「从 URL 导入」装的技能 / 插件根上记来源的文件（控制面打包时写入）；列表带回 ``source_url`` 供「从来源更新」
ORIGIN_FILE = ".kwork-origin.json"


def _origin_fields(root: Path) -> dict[str, Any]:
    data = _load_json_object(root / ORIGIN_FILE)
    url = data.get("source_url") if data else None
    return {"source_url": url} if isinstance(url, str) and url.startswith("https://") else {}


def _scan_skill_dirs(skills_dir: Path, scope: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not skills_dir.is_dir():
        return out
    try:
        names = sorted(os.listdir(skills_dir), key=lambda n: n.lower())
    except OSError:
        return out
    for name in names:
        if name.startswith("."):
            continue
        sub = skills_dir / name
        if not sub.is_dir():
            continue
        skill_file = None
        for candidate in ("SKILL.md", "skill.md"):
            p = sub / candidate
            if p.is_file():
                skill_file = p
                break
        if skill_file is None:
            continue
        try:
            text = skill_file.read_text(encoding="utf-8", errors="replace")
        except OSError:
            text = ""
        out.append(
            {
                "name": name,
                "description": _read_frontmatter_description(text),
                "source": "skill",
                "scope": scope,
                "path": str(skill_file.as_posix()),
                "kind": "skill",
                **_origin_fields(sub),
            }
        )
    return out


def _operator_home_dir(personal_root: Path | None, home_dir: Path | None = None) -> Path | None:
    """Resolve operator HOME used for personal Claude skills (not host $HOME)."""
    if home_dir is not None:
        try:
            return Path(home_dir).expanduser().resolve()
        except OSError:
            return Path(home_dir).expanduser()
    if personal_root is None:
        return None
    try:
        return (Path(personal_root).resolve() / "home")
    except OSError:
        return Path(personal_root) / "home"


def _normalize_skill_scopes(scopes: list[str] | tuple[str, ...] | None) -> list[str]:
    """Default: personal (user) first. Optional project when workspace is provided."""
    if not scopes:
        return ["user"]
    out: list[str] = []
    for raw in scopes:
        s = str(raw or "").strip().lower()
        if s in ("user", "global", "personal", "home"):
            token = "user"
        elif s in ("project", "workspace"):
            token = "project"
        else:
            continue
        if token not in out:
            out.append(token)
    return out or ["user"]


#: 每个引擎的技能布局：``(引擎自己的目录名, 是否扫 slash 命令)``。
#:
#: ``commands`` 只属于 Claude —— 那是 Claude Code 的 slash 命令格式，codex 不认，
#: 列给 codex 会话只会在技能面板里塞一堆点了跑不了的东西。``.agents/skills`` 是
#: 两个引擎共享的目录（isolation 供给 codex-home 时把它软链了过去），所以两边都扫。
_AGENT_SKILL_LAYOUT = {
    "claude-code": (".claude", True),
    "codex": (".codex", False),
}


def _agent_skill_layout(agent: str) -> tuple[str, bool]:
    """引擎名 → 技能布局。缺参数 / 不认识一律报错，不给默认值。

    给默认值的代价是静默的：codex 会话拿到一份 Claude 的技能目录，看起来"有技能"
    但一个都跑不了，而调用方永远不知道自己漏传了参数。
    """
    layout = _AGENT_SKILL_LAYOUT.get(str(agent or "").strip())
    if layout is None:
        valid = " | ".join(sorted(_AGENT_SKILL_LAYOUT))
        raise FsError(f"agent required, one of: {valid}", "skill_agent_invalid")
    return layout


def _repair_claude_agents_skill_links(
    claude_skills_dir: Path,
    agents_skills_dir: Path,
    *,
    owner_uid: int | None,
    owner_gid: int | None,
) -> None:
    """Best-effort, fire-and-forget: bridge any skill found on only one side
    so both engines see it — without touching anything already there.

    Mirrors upstream Cindy's own scan-time symlink repair (existing installs
    can predate the cross-engine bridge, or an agent may have hand-written a
    SKILL.md directly into one side without going through either install
    RPC). Only ``.claude/skills`` needs this: Codex's isolation already
    bridges straight into ``.agents/skills``, so content installed there is
    Codex-visible with no repair; only the Claude side can be missing a link.
    """

    def _skill_names(skills_dir: Path) -> list[str]:
        if not skills_dir.is_dir():
            return []
        try:
            names = os.listdir(skills_dir)
        except OSError:
            return []
        out: list[str] = []
        for name in names:
            if name.startswith("."):
                continue
            sub = skills_dir / name
            if sub.is_dir() and any((sub / c).is_file() for c in ("SKILL.md", "skill.md")):
                out.append(name)
        return out

    # Both skill dirs live under the same root (home or workspace): ``<root>/.claude/skills``
    # and ``<root>/.agents/skills``.
    root = claude_skills_dir.parent.parent
    claude_parts = claude_skills_dir.relative_to(root).parts
    agents_parts = agents_skills_dir.relative_to(root).parts
    for name in _skill_names(claude_skills_dir):
        _sync_skill_symlink(
            root,
            (*agents_parts, name),
            claude_skills_dir / name,
            overwrite=False,
            owner_uid=owner_uid,
            owner_gid=owner_gid,
        )
    for name in _skill_names(agents_skills_dir):
        _sync_skill_symlink(
            root,
            (*claude_parts, name),
            agents_skills_dir / name,
            overwrite=False,
            owner_uid=owner_uid,
            owner_gid=owner_gid,
        )


def list_agent_skills(
    workspace_root: Path | None = None,
    *,
    agent: str,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    scopes: list[str] | tuple[str, ...] | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """
    List one engine's skills/commands for an AWB operator.

    Default install/list surface is **personal** (operator HOME)::

        <personal_root>/home/<engine dir>/skills  +  <personal_root>/home/.agents/skills

    Optional project scope (workspace)::

        <workspace>/<engine dir>/skills  +  <workspace>/.agents/skills

    A Claude-code call also repairs any skill missing its cross-engine
    symlink before scanning (``owner_uid``/``owner_gid`` are for that write;
    harmless to omit for a read-only caller, repair then just no-ops on
    ``OSError``). See ``_repair_claude_agents_skill_links``.

    ``agent`` 决定引擎目录与要不要扫 slash 命令，见 ``_AGENT_SKILL_LAYOUT``。

    Scope values in results:
      - ``user``   — operator personal (maps to Claude/desktop palette ``global``)
      - ``project``— workspace

    Merge order (later wins, matches local palette-scanner): user first, then
    project overwrites same name. Within one scope, skills overwrite commands.
    """
    engine_dir, with_commands = _agent_skill_layout(agent)
    wanted = _normalize_skill_scopes(scopes)
    # If caller only asked for project but forgot workspace, still try user so
    # AWB sessions are never left with an empty personal catalog by accident.
    if "project" in wanted and workspace_root is None and "user" not in wanted:
        wanted = ["user", "project"]

    home = _operator_home_dir(personal_root, home_dir)
    discovered: list[dict[str, Any]] = []

    if "user" in wanted and home is not None:
        engine_home = home / engine_dir
        if engine_dir == ".claude":
            _repair_claude_agents_skill_links(
                engine_home / "skills",
                home / ".agents" / "skills",
                owner_uid=owner_uid,
                owner_gid=owner_gid,
            )
        # Personal skills: scan both the engine layout and the shared agents layout.
        if with_commands:
            discovered.extend(_scan_command_files(engine_home / "commands", "user"))
        discovered.extend(_scan_skill_dirs(engine_home / "skills", "user"))
        discovered.extend(_scan_skill_dirs(home / ".agents" / "skills", "user"))

    if "project" in wanted and workspace_root is not None:
        root = Path(workspace_root).resolve()
        engine_ws = root / engine_dir
        if engine_dir == ".claude":
            _repair_claude_agents_skill_links(
                engine_ws / "skills",
                root / ".agents" / "skills",
                owner_uid=owner_uid,
                owner_gid=owner_gid,
            )
        if with_commands:
            discovered.extend(_scan_command_files(engine_ws / "commands", "project"))
        discovered.extend(_scan_skill_dirs(engine_ws / "skills", "project"))
        discovered.extend(_scan_skill_dirs(root / ".agents" / "skills", "project"))

    # Later entries win (project over user; skill over command within push order).
    merged: dict[str, dict[str, Any]] = {}
    for item in discovered:
        merged[str(item["name"])] = item
    items = sorted(merged.values(), key=lambda x: str(x["name"]).lower())
    _annotate_skill_enabled(items, agent, home)
    return {
        "skills": items,
        "commands": [c for c in items if c.get("kind") == "command"],
        "default_scope": "user",
        "scopes": wanted,
    }


_SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,199}$")


def _validate_skill_name(name: str) -> str:
    n = (name or "").strip().lower()
    if not _SKILL_NAME_RE.match(n):
        raise FsError(
            "skill name must match ^[a-z0-9][a-z0-9-]{0,199}$",
            "skill_name_invalid",
        )
    return n


def _parse_skill_frontmatter_name(text: str) -> str | None:
    raw = (text or "").lstrip("\ufeff")
    if not raw.startswith("---"):
        return None
    lines = raw.splitlines()
    if not lines or lines[0].strip() != "---":
        return None
    end_idx = None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end_idx = i
            break
    if end_idx is None:
        return None
    for line in lines[1:end_idx]:
        if ":" not in line:
            continue
        key, _, value = line.partition(":")
        if key.strip().lower() != "name":
            continue
        name = value.strip().strip("\"'")
        return name or None
    return None


def install_claude_skill(
    *,
    name: str | None = None,
    skill_md: str,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    workspace_root: Path | None = None,
    scope: str = "user",
    overwrite: bool = False,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """
    Install a skill package (SKILL.md body) into operator personal HOME by default.

    Default scope ``user`` → ``$HOME/.agents/skills/<name>/SKILL.md``, linked back
    from ``$HOME/.claude/skills/<name>`` (Claude doesn't scan ``.agents/`` itself).
    Optional scope ``project`` → ``<workspace>/.claude/skills/<name>/SKILL.md``,
    linked forward to ``<workspace>/.agents/skills/<name>`` for Codex.
    """
    scope_norm = str(scope or "user").strip().lower()
    if scope_norm in ("global", "personal", "home"):
        scope_norm = "user"
    if scope_norm not in ("user", "project"):
        raise FsError("scope must be user or project", "skill_scope_invalid")

    body = skill_md if isinstance(skill_md, str) else str(skill_md or "")
    if not body.strip():
        raise FsError("skill_md required", "skill_md_required")

    fm_name = _parse_skill_frontmatter_name(body)
    raw_name = (name or fm_name or "").strip()
    if not raw_name:
        raise FsError("skill name required (param or frontmatter)", "skill_name_required")
    skill_name = _validate_skill_name(raw_name)

    if scope_norm == "user":
        root = _operator_home_dir(personal_root, home_dir)
        if root is None:
            raise FsError("operator home not available", "skill_home_missing")
        scope_out = "user"
        # User scope 对齐上游 Cindy 的方向：真身放共享的 .agents/skills（Codex
        # 原生认这个目录），.claude/skills 只是指回去的链接，专门迁就不认识
        # .agents/ 的 Claude Code。
        real_parts = (".agents", "skills", skill_name)
        link_parts = (".claude", "skills", skill_name)
    else:
        if workspace_root is None:
            raise FsError("workspace required for project scope", "skill_workspace_required")
        root = Path(workspace_root).resolve()
        scope_out = "project"
        real_parts = (".claude", "skills", skill_name)
        link_parts = (".agents", "skills", skill_name)

    parent_fd, dest_fd = _prepare_package_dir(
        root, real_parts, overwrite=overwrite, uid=owner_uid, gid=owner_gid, exists_code="skill_exists"
    )
    try:
        write_operator_file(
            dest_fd,
            "SKILL.md",
            _codex_loadable(body, skill_name).encode("utf-8"),
            uid=owner_uid,
            gid=owner_gid,
            mode=0o644,
        )
    finally:
        os.close(dest_fd)
        os.close(parent_fd)

    _sync_skill_symlink(
        root,
        link_parts,
        root.joinpath(*real_parts),
        overwrite=overwrite,
        owner_uid=owner_uid,
        owner_gid=owner_gid,
    )

    return {
        "name": skill_name,
        "scope": scope_out,
        "path": str(root.joinpath(*real_parts, "SKILL.md").as_posix()),
        "installed": True,
        "overwrite": bool(overwrite),
    }


def ensure_claude_skill_dirs(
    *,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Pre-create personal Claude skill/command dirs under operator HOME."""
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    created: list[str] = []
    for rel in (
        ".claude",
        ".claude/skills",
        ".claude/commands",
        ".claude/plugins",
        ".agents",
        ".agents/skills",
    ):
        parts = tuple(rel.split("/"))
        p = home / rel
        was_missing = not p.exists() and not p.is_symlink()
        # 逐级确认 / 创建：某一级被换成软链时直接报错，不跟着链去建目录。
        try:
            fd = open_operator_dir(home, parts, uid=owner_uid, gid=owner_gid, mode=0o755, create=True)
        except OSError as e:
            raise FsError(f"cannot prepare {rel} under operator home", "skill_home_invalid") from e
        os.close(fd)
        if was_missing:
            created.append(str(p.as_posix()))
    return {"home": str(home.as_posix()), "created": created}


_PACKAGE_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,199}$")
_MAX_PACKAGE_BYTES = 200 * 1024 * 1024
#: 对外暴露同一上限（节点 RPC 按路径安装时先判大小）。
MAX_PACKAGE_BYTES = _MAX_PACKAGE_BYTES
_MAX_PACKAGE_UNCOMPRESSED = 80 * 1024 * 1024
_MAX_PACKAGE_ENTRIES = 2_000
# Claude Code writes its own state under $CLAUDE_CONFIG_DIR/plugins, which is a
# symlink onto this directory, so these names are runtime dirs, not plugins.
_PLUGIN_SKIP_DIRS = frozenset(
    {"cache", "asset-cache", "repos", "marketplaces", "known_marketplaces"}
)


def parse_plugin_manifest(text: str) -> dict[str, str]:
    """Validate Claude plugin.json: object + non-empty name/description."""
    try:
        data = json_codec.loads(text)
    except ValueError as e:
        raise FsError(f"plugin.json 不是合法 JSON：{e}", "plugin_manifest_invalid") from e
    if not isinstance(data, dict):
        raise FsError("plugin.json 必须是对象", "plugin_manifest_invalid")
    name = str(data.get("name") or "").strip()
    description = str(data.get("description") or "").strip()
    if not name or not description:
        raise FsError(
            "plugin.json 必须包含非空的 name 与 description",
            "plugin_manifest_invalid",
        )
    name = _validate_package_name(name, kind="plugin")
    return {"name": name, "description": description[:500]}


def _plugin_manifest_from_zip(blob: bytes) -> dict[str, str]:
    with zipfile.ZipFile(io.BytesIO(blob)) as zf:
        names = [n.replace("\\", "/") for n in zf.namelist()]
        candidates = [
            n
            for n in names
            if n.rstrip("/").split("/")[-1].lower() == "plugin.json"
        ]
        if not candidates:
            raise FsError("package missing plugin.json", "package_manifest_missing")

        def rank(path: str) -> tuple[int, int]:
            parts = [p for p in path.split("/") if p]
            prefer = 0 if len(parts) >= 2 and parts[-2] == ".claude-plugin" else 1
            return (prefer, len(parts))

        candidates.sort(key=rank)
        chosen = candidates[0]
        try:
            text = zf.read(chosen).decode("utf-8")
        except UnicodeDecodeError as e:
            raise FsError("plugin.json 必须是 UTF-8", "plugin_manifest_invalid") from e
        parsed = parse_plugin_manifest(text)
        parts = [p for p in chosen.split("/") if p]
        if len(parts) >= 2 and parts[-2] == ".claude-plugin":
            folder = parts[-3] if len(parts) >= 3 else ""
        else:
            folder = parts[-2] if len(parts) >= 2 else ""
        if folder and folder.lower() != parsed["name"].lower():
            raise FsError(
                f"plugin.json name {parsed['name']!r} 与目录名 {folder!r} 不一致",
                "plugin_name_mismatch",
            )
        return parsed


def _validate_package_name(name: str, *, kind: str) -> str:
    n = (name or "").strip().lower()
    if not _PACKAGE_NAME_RE.match(n):
        raise FsError(
            f"{kind} name must match ^[a-z0-9][a-z0-9._-]{{0,199}}$",
            f"{kind}_name_invalid",
        )
    return n


def _decode_archive_bytes(archive: bytes | str) -> bytes:
    if isinstance(archive, (bytes, bytearray)):
        blob = bytes(archive)
    elif isinstance(archive, str):
        import base64

        raw = archive.strip()
        if raw.startswith("data:") and "," in raw:
            raw = raw.split(",", 1)[1]
        try:
            blob = base64.b64decode(raw, validate=False)
        except Exception as e:
            raise FsError("invalid archive_base64", "package_archive_invalid") from e
    else:
        raise FsError("archive required", "package_archive_required")
    if not blob:
        raise FsError("archive empty", "package_archive_empty")
    if len(blob) > _MAX_PACKAGE_BYTES:
        raise FsError(
            f"archive too large ({len(blob)} > {_MAX_PACKAGE_BYTES})",
            "package_too_large",
        )
    return blob


def _zip_package_root(names: list[str], marker_files: tuple[str, ...]) -> str:
    """Return the common directory prefix that contains a marker file, or ''."""
    markers_lower = {m.lower() for m in marker_files}
    hits: list[str] = []
    for raw in names:
        name = raw.replace("\\", "/").strip("/")
        if not name or name.endswith("/"):
            continue
        base = name.rsplit("/", 1)[-1].lower()
        if base not in markers_lower:
            continue
        parent = name[: -len(base)].rstrip("/")
        # plugin.json 常在 <pkg>/.claude-plugin/ 或 <pkg>/.codex-plugin/ 下；包根是上一级。
        parts = [p for p in parent.split("/") if p]
        if parts and parts[-1] in (".claude-plugin", ".claude", ".codex-plugin"):
            parts = parts[:-1]
        hits.append("/".join(parts))
    if not hits:
        raise FsError("package missing required manifest", "package_manifest_missing")
    # Prefer the shallowest marker.
    hits.sort(key=lambda p: (p.count("/"), len(p)))
    return hits[0]


def _extract_zip_package(
    blob: bytes,
    dest_dir: Path,
    *,
    marker_files: tuple[str, ...],
    owner_uid: int | None,
    owner_gid: int | None,
    root_fd: int | None = None,
) -> list[str]:
    """把 zip 解进 ``dest_dir``；``root_fd`` 给定时按该目录 fd 解，不再按路径解析。

    调用方（安装技能 / 插件）从 operator 家目录逐级 ``O_NOFOLLOW`` 打开目标目录后
    把 fd 传进来：``.claude`` / ``.agents`` / ``.codex`` 被换成软链时安装直接失败，
    不会把内容解到别人家里。
    """
    owned_root = root_fd is None
    if root_fd is None:
        dest_dir = dest_dir.resolve()
        dest_dir.mkdir(parents=True, exist_ok=True)
        root_fd = _open_root_dir_fd(dest_dir)
    written: list[str] = []
    uncompressed = 0
    # Same dir_fd + O_NOFOLLOW discipline as fs_extract_archive: every component a
    # concurrent process in the operator's own home (a running agent turn) may
    # swap for a symlink is opened relative to the previous component's fd.
    dir_fd_cache: dict[tuple[str, ...], int] = {}
    created_dirs: list[tuple[int, str, int]] = []
    dir_fd_cache[()] = root_fd
    try:
        with zipfile.ZipFile(io.BytesIO(blob)) as zf:
            infos = zf.infolist()
            if len(infos) > _MAX_PACKAGE_ENTRIES:
                raise FsError("archive has too many entries", "package_too_many_entries")
            names = [i.filename for i in infos]
            root_prefix = _zip_package_root(names, marker_files)
            root_prefix = root_prefix.strip("/")
            for info in infos:
                raw_name = info.filename.replace("\\", "/")
                if not raw_name or raw_name == "/":
                    continue
                if raw_name.startswith("/") or ":" in raw_name.split("/")[0]:
                    raise FsError("archive contains absolute path", "fs_archive_traversal")
                is_dir = info.is_dir() or raw_name.endswith("/")
                name = raw_name.strip("/")
                if not name:
                    continue
                if root_prefix:
                    if name == root_prefix:
                        continue
                    prefix = root_prefix + "/"
                    if not name.startswith(prefix):
                        continue
                    name = name[len(prefix) :]
                if not name:
                    continue
                parts = PurePosixPath(name).parts
                if any(p in ("..", "") for p in parts):
                    raise FsError("archive contains traversal path", "fs_archive_traversal")
                if stat.S_ISLNK(info.external_attr >> 16):
                    raise FsError("archive symlinks are not allowed", "fs_archive_symlink")
                # Cheap path-string filter; the dir_fd walk below is what actually
                # keeps a symlink swapped in mid-extraction from escaping dest.
                if owned_root:
                    out_path = (dest_dir / name).resolve()
                    try:
                        out_path.relative_to(dest_dir)
                    except ValueError as e:
                        raise FsError("archive entry escapes dest", "fs_archive_traversal") from e
                if is_dir:
                    _walk_dir_chain(root_fd, parts, dir_fd_cache, created_dirs, mode=0o755)
                    continue
                uncompressed += max(int(info.file_size), 0)
                if uncompressed > _MAX_PACKAGE_UNCOMPRESSED:
                    raise FsError("uncompressed archive too large", "package_too_large")
                parent_fd = _walk_dir_chain(root_fd, parts[:-1], dir_fd_cache, created_dirs, mode=0o755)
                leaf_name = parts[-1]
                # O_TRUNC (not O_EXCL): a duplicate entry name within the same
                # zip still overwrites, matching the previous open(out_path,
                # "wb") behavior; O_NOFOLLOW still refuses to write through a
                # symlink regardless of whether the name is new or a repeat.
                try:
                    fd = os.open(
                        leaf_name,
                        os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW,
                        0o644,
                        dir_fd=parent_fd,
                    )
                except IsADirectoryError as e:
                    # A directory entry for this same path was extracted earlier
                    # in the archive; a file entry can't land where a directory
                    # already stands.
                    raise FsError(
                        "archive contains conflicting entry paths", "fs_archive_conflict"
                    ) from e
                chown_fd_to_operator(fd, uid=owner_uid, gid=owner_gid, mode=0o644)
                with zf.open(info) as src, os.fdopen(fd, "wb") as dst:
                    while True:
                        chunk = src.read(1024 * 1024)
                        if not chunk:
                            break
                        dst.write(chunk)
                written.append(name)
    except zipfile.BadZipFile as e:
        raise FsError("invalid zip archive", "fs_archive_invalid") from e
    finally:
        # dest_dir itself too: root just made it via mkdir above.
        chown_fd_to_operator(root_fd, uid=owner_uid, gid=owner_gid, mode=0o755)
        for _parent_fd, _name, fd in created_dirs:
            chown_fd_to_operator(fd, uid=owner_uid, gid=owner_gid, mode=0o755)
        for fd in dir_fd_cache.values():
            if not owned_root and fd == root_fd:
                continue
            try:
                os.close(fd)
            except OSError:
                pass
    if not written:
        raise FsError("archive produced no files", "package_empty")
    return written


def _sync_skill_symlink(
    home: Path,
    link_parts: tuple[str, ...],
    real_dir: Path,
    *,
    overwrite: bool,
    owner_uid: int | None,
    owner_gid: int | None,
) -> None:
    """Create/refresh a directory symlink at ``home/<link_parts>`` pointing to ``real_dir``.

    Keeps list_agent_skills's dual-layout scan (``.claude/skills`` + ``.agents/skills``)
    finding the same skill from either directory, regardless of which one holds the
    real content for this particular scope/install path.

    ``real_dir`` and the link can collide across install paths that disagree on
    which side is canonical (e.g. a skill installed before a direction change) — if
    they already resolve to the same place there is nothing to do, and no existing
    content should be touched. 建链按目录 fd 做：``.claude`` / ``.agents`` 被换成软
    链时不会把链接建到别人家里。
    """
    try:
        parent_fd, name = open_operator_parent(
            home, link_parts, uid=owner_uid, gid=owner_gid, create=True, mode=0o755
        )
    except OSError:
        return
    try:
        try:
            st = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        except FileNotFoundError:
            st = None
        if st is not None:
            link_dir = home.joinpath(*link_parts[:-1])
            same_target = False
            if stat.S_ISLNK(st.st_mode):
                try:
                    body = os.readlink(name, dir_fd=parent_fd)
                except OSError:
                    body = ""
                if body:
                    same_target = os.path.realpath(link_dir / body) == os.path.realpath(real_dir)
            if same_target:
                return
            if stat.S_ISDIR(st.st_mode):
                if not overwrite:
                    return
                remove_operator_entry(parent_fd, name)
            else:
                os.unlink(name, dir_fd=parent_fd)
        symlink_operator_entry(parent_fd, name, str(real_dir), uid=owner_uid, gid=owner_gid)
    except OSError:
        pass
    finally:
        os.close(parent_fd)


def install_claude_skill_package(
    *,
    archive: bytes | str,
    name: str | None = None,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    overwrite: bool = False,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Install a zip skill package into operator personal ``~/.agents/skills/<name>/``,
    linked back from ``~/.claude/skills/<name>`` (Claude doesn't scan ``.agents/`` itself)."""
    blob = _decode_archive_bytes(archive)
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    ensure_claude_skill_dirs(
        personal_root=personal_root,
        home_dir=home,
        owner_uid=owner_uid,
        owner_gid=owner_gid,
    )
    # Peek SKILL.md for name when caller omitted it.
    skill_name = (name or "").strip()
    if not skill_name:
        with zipfile.ZipFile(io.BytesIO(blob)) as zf:
            root = _zip_package_root(zf.namelist(), ("SKILL.md", "skill.md"))
            md_rel = f"{root}/SKILL.md" if root else "SKILL.md"
            alt = f"{root}/skill.md" if root else "skill.md"
            md_name = md_rel if md_rel in zf.namelist() else alt
            try:
                text = zf.read(md_name).decode("utf-8", errors="replace")
            except KeyError as e:
                raise FsError("SKILL.md not found in archive", "package_manifest_missing") from e
            skill_name = _parse_skill_frontmatter_name(text) or (root.rsplit("/", 1)[-1] if root else "")
    skill_name = _validate_skill_name(skill_name)
    dest_parts = (".agents", "skills", skill_name)
    dest = home.joinpath(*dest_parts)
    parent_fd, dest_fd = _prepare_package_dir(
        home, dest_parts, overwrite=overwrite, uid=owner_uid, gid=owner_gid
    )
    try:
        files = _extract_zip_package(
            blob,
            dest,
            marker_files=("SKILL.md", "skill.md"),
            owner_uid=owner_uid,
            owner_gid=owner_gid,
            root_fd=dest_fd,
        )
        for main_name in ("SKILL.md", "skill.md"):
            raw = read_operator_file(dest_fd, main_name)
            if raw is None:
                continue
            text = raw.decode("utf-8", errors="replace")
            fixed = _codex_loadable(text, skill_name)
            if fixed != text:
                replace_operator_file(
                    dest_fd, main_name, fixed.encode("utf-8"), uid=owner_uid, gid=owner_gid, mode=0o644
                )
            break
    finally:
        os.close(dest_fd)
        os.close(parent_fd)
    _sync_skill_symlink(
        home,
        (".claude", "skills", skill_name),
        dest,
        overwrite=overwrite,
        owner_uid=owner_uid,
        owner_gid=owner_gid,
    )
    return {
        "name": skill_name,
        "scope": "user",
        "kind": "skill",
        "path": str((dest / "SKILL.md").as_posix()),
        "files": files,
        "installed": True,
        "overwrite": bool(overwrite),
    }


def uninstall_claude_skill(
    *,
    name: str,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
) -> dict[str, Any]:
    skill_name = _validate_skill_name(name)
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    dests = [
        (".claude", "skills", skill_name),
        (".agents", "skills", skill_name),
    ]
    removed: list[str] = []
    for parts in dests:
        if _stat_under(home, parts) is None:
            continue
        _remove_path_under(home, parts)
        removed.append(str(home.joinpath(*parts).as_posix()))
    if not removed:
        raise FsError(f"skill not found: {skill_name}", "skill_not_found")
    return {"name": skill_name, "removed": removed, "uninstalled": True}


def _load_json_object(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        data = json_codec.loads(path.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _safe_plugin_child(root: Path, rel: str) -> Path | None:
    text = (rel or "").replace("\\", "/").strip().lstrip("/")
    if not text:
        return None
    parts = PurePosixPath(text).parts
    if not parts or any(p in ("", "..") for p in parts):
        return None
    try:
        root_r = root.resolve()
        target = (root / text).resolve()
        target.relative_to(root_r)
    except (OSError, ValueError):
        return None
    return target


def _find_plugin_manifest(root: Path) -> Path | None:
    for candidate in (
        root / ".claude-plugin" / "plugin.json",
        root / "plugin.json",
        root / ".claude-plugin" / "marketplace.json",
    ):
        if candidate.is_file():
            return candidate
    return None


def _plugin_manifest_fields(root: Path) -> tuple[Path | None, dict[str, Any]]:
    manifest = _find_plugin_manifest(root)
    if manifest is None:
        return None, {}
    data = _load_json_object(manifest) or {}
    return manifest, data


def _manifest_summary(manifest: dict[str, Any], plugin_root: Path | None = None) -> dict[str, list[str]]:
    """Compact declaration surface of a plugin manifest (detail views).

    Slash commands/skills live in the ``commands`` catalog (dir scan); this
    only carries what the manifest itself declares: SDK tools (Claude only —
    Codex has no static tool declaration, its tools come from .mcp.json and
    aren't enumerable without connecting to the server) plus hook event names.

    Hooks declaration has three shapes in the wild, confirmed against a real
    installed plugin (ponytail) rather than guessed:
      1. Inline dict directly under manifest["hooks"].
      2. Manifest override — manifest["hooks"] is a ``./``-relative path
         string (or a list mixing path strings and inline dicts) naming the
         actual hooks file; this replaces the default file entirely, it does
         not merge with it. ponytail's own plugin.json uses exactly this:
         ``"hooks": "./hooks/claude-codex-hooks.json"``.
      3. No "hooks" key at all → fall back to the default file, which both
         engines auto-discover at ``hooks/hooks.json`` under the plugin root.

    Whatever dict is finally loaded may itself be wrapped (Claude: top-level
    ``"hooks"`` key, e.g. ``{"hooks": {"PreToolUse": [...]}}``) or flat
    (Codex: event names at the root, e.g. ``{"PreToolUse": [...]}}``).
    ``_collect_from_dict`` unwraps a ``"hooks"`` key when present, otherwise
    reads the dict as-is, so either shape yields the same event names.
    """
    tools: list[str] = []
    raw_tools = manifest.get("tools")
    if isinstance(raw_tools, list):
        for item in raw_tools:
            name = str(item.get("name") if isinstance(item, dict) else item).strip()
            if name and name not in tools:
                tools.append(name)

    hooks: list[str] = []

    def _collect_from_dict(raw: dict[str, Any]) -> None:
        events = raw.get("hooks") if isinstance(raw.get("hooks"), dict) else raw
        for event in events:
            name = str(event).strip()
            if name and name not in hooks:
                hooks.append(name)

    def _collect_hooks_value(value: Any) -> None:
        if isinstance(value, dict):
            _collect_from_dict(value)
        elif isinstance(value, list):
            for item in value:
                _collect_hooks_value(item)
        elif isinstance(value, str) and plugin_root is not None:
            rel = value[2:] if value.startswith("./") else value
            try:
                root = plugin_root.resolve()
                target = (root / rel).resolve()
                target.relative_to(root)
            except (OSError, ValueError):
                return
            data = _load_json_object(target)
            if isinstance(data, dict):
                _collect_from_dict(data)

    raw_hooks = manifest.get("hooks")
    if raw_hooks is not None:
        _collect_hooks_value(raw_hooks)
    elif plugin_root is not None:
        default = _load_json_object(plugin_root / "hooks" / "hooks.json")
        if isinstance(default, dict):
            _collect_from_dict(default)

    return {"tools": sorted(tools), "hooks": sorted(hooks)}


def _plugin_export_roots(plugin_root: Path, manifest: dict[str, Any]) -> list[tuple[str, Path]]:
    """Return (kind, dir) pairs to scan: skill dirs and command dirs."""
    roots: list[tuple[str, Path]] = []
    seen: set[str] = set()

    def add(kind: str, rel: str) -> None:
        child = _safe_plugin_child(plugin_root, rel)
        if child is None:
            return
        key = f"{kind}:{child.as_posix()}"
        if key in seen:
            return
        seen.add(key)
        roots.append((kind, child))

    # Defaults first; plugin.json skills/commands paths win on same export name.
    for rel in ("skills", ".claude/skills"):
        add("skills", rel)
    for rel in ("commands", ".claude/commands"):
        add("commands", rel)
    skills_rel = manifest.get("skills")
    commands_rel = manifest.get("commands")
    if isinstance(skills_rel, str) and skills_rel.strip():
        add("skills", skills_rel)
    if isinstance(commands_rel, str) and commands_rel.strip():
        add("commands", commands_rel)
    return roots


def _scan_plugin_exports(plugin_root: Path, plugin_name: str) -> list[dict[str, Any]]:
    _manifest_path, manifest = _plugin_manifest_fields(plugin_root)
    exported: list[dict[str, Any]] = []
    for kind, directory in _plugin_export_roots(plugin_root, manifest):
        if kind == "commands":
            items = _scan_command_files(directory, "user")
        else:
            items = _scan_skill_dirs(directory, "user")
        for item in items:
            name = str(item.get("name") or "").strip()
            if not name:
                continue
            exported.append(
                {
                    "name": name,
                    "description": item.get("description"),
                    "source": "plugin",
                    "scope": "user",
                    "path": item.get("path"),
                    "kind": item.get("kind") or ("command" if kind == "commands" else "skill"),
                    "plugin": plugin_name,
                    # Claude 给插件导出的命令加插件名前缀(实测 ponytail 注册的是
                    # ponytail:ponytail-help)。面板显示裸名,发出去必须带前缀,
                    # 否则用户点到的名字在运行时根本不存在。
                    "runtime_command_name": f"{plugin_name}:{name}",
                }
            )
    # Later dirs win on same export name inside one plugin (skill over command).
    merged: dict[str, dict[str, Any]] = {}
    for item in exported:
        merged[str(item["name"])] = item
    return sorted(merged.values(), key=lambda x: str(x["name"]).lower())


def _parse_plugin_id(raw: str) -> tuple[str, str | None]:
    text = (raw or "").strip()
    if not text:
        return "", None
    if "@" in text:
        name, _, marketplace = text.partition("@")
        name = name.strip()
        marketplace = marketplace.strip() or None
        return name, marketplace
    return text, None


def _plugin_enabled(
    settings: dict[str, Any] | None,
    *,
    plugin_name: str,
    plugin_id: str | None = None,
    marketplace: str | None = None,
) -> bool:
    if not settings:
        return True
    enabled = settings.get("enabledPlugins")
    if not isinstance(enabled, dict) or not enabled:
        return True
    keys: list[str] = []
    if plugin_id:
        keys.append(plugin_id)
    keys.append(plugin_name)
    if marketplace:
        keys.append(f"{plugin_name}@{marketplace}")
    elif plugin_name:
        keys.append(f"{plugin_name}@{plugin_name}")
    found: bool | None = None
    for key in keys:
        if key in enabled:
            found = bool(enabled[key])
            break
    return True if found is None else found


def _iter_installed_ledger(plugins_root: Path) -> list[dict[str, Any]]:
    data = _load_json_object(plugins_root / "installed_plugins.json")
    if not data:
        return []
    raw = data.get("plugins")
    if raw is None:
        raw = data.get("installedPlugins")
    entries: list[tuple[str, dict[str, Any]]] = []
    if isinstance(raw, dict):
        for key, meta in raw.items():
            if isinstance(meta, dict):
                entries.append((str(key), meta))
            elif isinstance(meta, list):
                picked = next(
                    (item for item in reversed(meta) if isinstance(item, dict)),
                    None,
                )
                entries.append((str(key), picked or {}))
            elif meta:
                entries.append((str(key), {}))
    elif isinstance(raw, list):
        for meta in raw:
            if not isinstance(meta, dict):
                continue
            key = str(meta.get("id") or meta.get("plugin") or meta.get("name") or "").strip()
            if key:
                entries.append((key, meta))
    out: list[dict[str, Any]] = []
    for key, meta in entries:
        name, marketplace = _parse_plugin_id(key)
        if not name:
            name = str(meta.get("name") or "").strip()
        if not name:
            continue
        version = str(meta.get("version") or meta.get("installedVersion") or "").strip() or None
        marketplace = marketplace or (
            str(meta.get("marketplace") or meta.get("marketplaceName") or "").strip() or None
        )
        install = (
            meta.get("installPath")
            or meta.get("install_path")
            or meta.get("path")
            or meta.get("root")
        )
        install_path: Path | None = None
        if isinstance(install, str) and install.strip():
            candidate = Path(install.strip())
            # 账本由 operator 自己写；路径越出插件目录就不认，否则 root 会去读、删别人的目录。
            if candidate.is_dir() and _is_within(candidate.resolve(), plugins_root):
                install_path = candidate
        if install_path is None and marketplace and version:
            cached = plugins_root / "cache" / marketplace / name / version
            if cached.is_dir():
                install_path = cached
        if install_path is None and marketplace:
            cache_parent = plugins_root / "cache" / marketplace / name
            if cache_parent.is_dir():
                try:
                    versions = sorted(
                        (p for p in cache_parent.iterdir() if p.is_dir()),
                        key=lambda p: p.name,
                    )
                except OSError:
                    versions = []
                if versions:
                    install_path = versions[-1]
                    if version is None:
                        version = install_path.name
        out.append(
            {
                "name": name,
                "plugin_id": key if "@" in key else (f"{name}@{marketplace}" if marketplace else name),
                "marketplace": marketplace,
                "version": version,
                "path": install_path,
                "install": "ledger",
            }
        )
    return out


def _resolve_claude_plugin_root(
    home: Path,
    name: str,
    *,
    marketplace: str | None = None,
) -> Path | None:
    """Claude 插件内容所在的目录——**与 ``list_claude_plugins`` 同一套判据**。

    三种安装方式落在三个地方，列表都认，增删启停过去只认第一种：

    1. 目录导入：``<home>/.claude/plugins/<name>``（平台自己上传的）
    2. 官方 ledger：``installed_plugins.json`` 里的 ``installPath``
       （``claude plugin install`` / AI 自己装的，落在 ``claude-home/plugins/cache/...``）
    3. marketplace cache：``<plugins_root>/cache/<marketplace>/<name>/<version>``

    只认第一种的后果就是「列表里看得见、一点就报 plugin not found」——用户装的
    恰恰多是后两种。三者顺序与列表一致：目录导入优先，它是本地改过的版本。

    ``marketplace`` 用于消歧：同名插件可能来自不同 marketplace，带上它才能选中
    用户点的那一个。
    """
    root = home / ".claude" / "plugins"
    direct = root / name
    if name not in _PLUGIN_SKIP_DIRS and direct.is_dir() and _find_plugin_manifest(direct) is not None:
        return direct

    for entry in _iter_installed_ledger(root):
        if str(entry["name"]) != name:
            continue
        entry_market = entry.get("marketplace")
        if marketplace and entry_market and str(entry_market) != marketplace:
            continue
        path = entry.get("path")
        if isinstance(path, Path) and path.is_dir():
            return path

    markets = [marketplace] if marketplace else _subdirs(root / "cache")
    for market in markets:
        if not market:
            continue
        parent = root / "cache" / str(market) / name
        if not parent.is_dir():
            continue
        versions = sorted(
            (p for p in parent.iterdir() if p.is_dir() and _find_plugin_manifest(p) is not None),
            key=lambda p: p.name,
        )
        if versions:
            return versions[-1]
        if _find_plugin_manifest(parent) is not None:
            return parent
    return None


def _subdirs(path: Path) -> list[str]:
    try:
        return sorted((p.name for p in path.iterdir() if p.is_dir()), key=str.lower)
    except OSError:
        return []


def _prune_plugin_ledger_entry(
    home: Path,
    name: str,
    *,
    marketplace: str | None = None,
) -> None:
    """摘掉 ``installed_plugins.json`` 里这个插件的那条记录。

    ledger 装的插件，目录删了记录还在，列表就会继续把它列出来——点进去是个已经
    不存在的东西。只动命中的那一条，别的插件记录原样保留。

    写不进去不报错：内容已经删了，留一条孤儿记录是列表脏一点，而把删除操作报成
    失败会让用户以为没删掉、反复点。
    """
    root = home / ".claude" / "plugins"
    path = root / "installed_plugins.json"
    data = _load_json_object(path)
    if not data:
        return
    raw = data.get("plugins")
    if not isinstance(raw, dict):
        return
    removed = False
    for key in list(raw):
        key_name, key_market = _parse_plugin_id(str(key))
        if key_name != name:
            continue
        if marketplace and key_market and key_market != marketplace:
            continue
        del raw[key]
        removed = True
    if not removed:
        return
    data["plugins"] = raw
    try:
        path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except OSError:
        return


def _prune_empty_plugin_dirs(dest: Path, plugins_root: Path) -> None:
    """把删空了的 ``<marketplace>/<name>/<version>`` 空壳逐级收掉。

    只删空目录、绝不递归删有内容的，且绝不越过 ``plugins_root``。codex 的删除走
    的也是这条：版本目录收走后 ``<name>`` 和 ``<marketplace>`` 两级就空了，留着
    列表还会扫到它们（扫到但没 manifest 会跳过，只是白扫一遍，不如收干净）。
    """
    try:
        root = plugins_root.resolve()
    except OSError:
        return
    parent = dest.parent
    while parent != root:
        try:
            if parent.resolve() == root or not parent.is_dir():
                break
            if any(parent.iterdir()):
                break
            parent.rmdir()
        except OSError:
            break
        parent = parent.parent


def _resolve_codex_plugin_root(
    home: Path,
    name: str,
    *,
    marketplace: str | None = None,
) -> Path | None:
    """Codex 插件内容所在的目录——**与 ``list_codex_plugins`` 同一套判据**。

    与 Claude 侧的差别只在落点：codex 的插件一律在
    ``<home>/.codex/plugins/cache/<marketplace>/<name>/<version>`` 下，没有
    「目录导入」那种平铺形态。平台自己 zip 装的那个 marketplace 固定是
    ``kwork-local``，但 AI 自己跑 ``codex plugin add`` 装的是它自己的
    marketplace 名——所以这里必须按 marketplace 目录遍历，不能写死一个。

    返回的是**版本目录**（codex 加载的正是这一层），不是 ``<name>`` 那一级：
    删除要连版本目录一起收走，否则留下一个空壳让列表继续显示。
    """
    cache = _codex_plugin_cache_root(home)
    markets = [marketplace] if marketplace else _subdirs(cache)
    for market in markets:
        if not market:
            continue
        parent = cache / str(market) / name
        if not parent.is_dir():
            continue
        versions = sorted(
            (p for p in parent.iterdir() if p.is_dir() and _find_codex_plugin_manifest(p) is not None),
            key=lambda p: p.name,
        )
        if versions:
            return versions[-1]
        if _find_codex_plugin_manifest(parent) is not None:
            return parent
    return None


def _claude_settings_json_path(home: Path) -> Path:
    """真正的 ``$CLAUDE_CONFIG_DIR/settings.json``——Claude Code 读 ``enabledPlugins``
    的地方。

    ``<home>/.claude/`` 只是 SkillHub 的安装落点，``isolation.py`` 的
    ``_link_claude_home_customizations`` 只把 ``skills/commands/agents/plugins``
    四个目录桥接到 ``$CLAUDE_CONFIG_DIR``（``<home>/.xdt-server/v1/claude-home``），
    ``settings.json`` 不在这张桥接名单里——写到 ``.claude/settings.json`` 只是平台
    自己看得到，真正跑起来的 Claude Code 进程（``CLAUDE_CONFIG_DIR`` 由
    cc-mgr 钉死在 ``.xdt-server/v1/claude-home``，见
    ``remote-claude-env.ts``）永远读不到，等价于开关没接线。必须直接写这里，
    与 Codex 侧 ``_codex_config_toml_path`` 同一个道理。
    """
    return home.joinpath(*REMOTE_CLAUDE_CONFIG_SEGMENTS) / "settings.json"


def _mark_plugin_enabled(
    home: Path,
    plugin_name: str,
    *,
    marketplace: str | None = None,
    enabled: bool = True,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> None:
    try:
        dir_fd = open_operator_dir(
            home, REMOTE_CLAUDE_CONFIG_SEGMENTS, uid=owner_uid, gid=owner_gid, create=True
        )
    except OSError as e:
        raise FsError("claude settings.json is not writable", "settings_write_failed") from e
    try:
        raw = read_operator_file(dir_fd, "settings.json")
        try:
            parsed = json_codec.loads(raw) if raw else {}
        except ValueError:
            parsed = {}
        data = parsed if isinstance(parsed, dict) else {}
        enabled_plugins = data.get("enabledPlugins")
        if not isinstance(enabled_plugins, dict):
            enabled_plugins = {}
        key = f"{plugin_name}@{marketplace}" if marketplace else plugin_name
        enabled_plugins[key] = bool(enabled)
        if plugin_name not in enabled_plugins:
            enabled_plugins[plugin_name] = bool(enabled)
        data["enabledPlugins"] = enabled_plugins
        # Server writes as root; keep settings.json operator-owned so Claude can
        # read/update its own config under isolation.
        replace_operator_file(
            dir_fd,
            "settings.json",
            (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
            uid=owner_uid,
            gid=owner_gid,
            mode=0o644,
        )
    finally:
        os.close(dir_fd)


def list_claude_plugins(
    *,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """List Claude-native plugins and the slash commands they export.

    ``plugins`` is the management catalog (directory import + official ledger).
    ``commands`` is the ``/`` palette catalog: enabled plugins' skills/commands.
    This is intentionally separate from ``list_agent_skills``.

    ``owner_uid``/``owner_gid`` let this double as the one-time legacy
    ``enabledPlugins`` migration point (see ``merge_legacy_claude_enabled_plugins``):
    session provisioning (``ensure_os_tree``) already runs it before any new
    session can start, but a stale still-running cc-mgr daemon means that may
    not have happened yet for this operator — passing owner ids here lets the
    plugin page persist the same merge instead of just showing it once and
    forgetting. Without them (ids unavailable to the caller) the merge still
    happens, just in memory, so the list is never wrong even when it can't
    write.
    """
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        return {"plugins": [], "commands": [], "default_scope": "user"}
    root = home / ".claude" / "plugins"
    settings = {
        "enabledPlugins": merge_legacy_claude_enabled_plugins(home, uid=owner_uid, gid=owner_gid)
    }
    by_name: dict[str, dict[str, Any]] = {}

    if root.is_dir():
        try:
            names = sorted(os.listdir(root), key=lambda n: n.lower())
        except OSError:
            names = []
        for name in names:
            if name.startswith(".") or name in _PLUGIN_SKIP_DIRS:
                continue
            sub = root / name
            if not sub.is_dir():
                continue
            manifest, fields = _plugin_manifest_fields(sub)
            if manifest is None:
                # Claude 在 CLAUDE_CONFIG_DIR/plugins 下建自己的运行时目录
                # (cache / data / marketplaces …),没有 plugin.json 就不是插件。
                # 列进来会让桌面把它当 --plugin-dir 传给 Claude。
                continue
            description = str(fields.get("description") or fields.get("name") or "").strip()[:300] or None
            by_name[name] = {
                "name": name,
                "description": description,
                "scope": "user",
                "kind": "plugin",
                "path": str(sub.as_posix()),
                "manifest": str(manifest.as_posix()) if manifest else None,
                "manifest_summary": _manifest_summary(fields, sub),
                "install": "directory",
                "plugin_id": name,
                "marketplace": None,
                "version": str(fields.get("version") or "").strip() or None,
                "enabled": _plugin_enabled(settings, plugin_name=name),
                **_origin_fields(sub),
            }

    for entry in _iter_installed_ledger(root):
        name = str(entry["name"])
        path: Path | None = entry.get("path")
        manifest = None
        fields: dict[str, Any] = {}
        if path is not None:
            manifest, fields = _plugin_manifest_fields(path)
        current = by_name.get(name)
        description = (
            str(fields.get("description") or fields.get("name") or "").strip()[:300]
            or (current.get("description") if current else None)
        )
        plugin_id = str(entry.get("plugin_id") or name)
        marketplace = entry.get("marketplace")
        enabled = _plugin_enabled(
            settings,
            plugin_name=name,
            plugin_id=plugin_id,
            marketplace=str(marketplace) if marketplace else None,
        )
        summary = _manifest_summary(fields, path)
        if not any(summary.values()) and current is not None:
            summary = current.get("manifest_summary") or summary
        item = {
            "name": name,
            "description": description,
            "scope": "user",
            "kind": "plugin",
            "path": str(path.as_posix()) if path is not None else (current.get("path") if current else None),
            "manifest": str(manifest.as_posix()) if manifest else (current.get("manifest") if current else None),
            "manifest_summary": summary,
            "install": "ledger",
            "plugin_id": plugin_id,
            "marketplace": marketplace,
            "version": entry.get("version") or (current.get("version") if current else None),
            "enabled": enabled,
        }
        by_name[name] = item

    plugins = sorted(by_name.values(), key=lambda x: str(x["name"]).lower())
    commands: list[dict[str, Any]] = []
    seen_cmd: dict[str, dict[str, Any]] = {}
    for plugin in plugins:
        if not plugin.get("enabled"):
            continue
        raw_path = plugin.get("path")
        if not raw_path:
            continue
        plugin_root = Path(str(raw_path))
        if not plugin_root.is_dir():
            continue
        for item in _scan_plugin_exports(plugin_root, str(plugin["name"])):
            seen_cmd[str(item["name"])] = item
    commands = sorted(seen_cmd.values(), key=lambda x: str(x["name"]).lower())
    return {"plugins": plugins, "commands": commands, "default_scope": "user"}


def install_claude_plugin_package(
    *,
    archive: bytes | str,
    name: str | None = None,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    overwrite: bool = False,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Install a Claude-native plugin zip into ``$HOME/.claude/plugins/<name>/``."""
    blob = _decode_archive_bytes(archive)
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    ensure_claude_skill_dirs(
        personal_root=personal_root,
        home_dir=home,
        owner_uid=owner_uid,
        owner_gid=owner_gid,
    )
    parsed = _plugin_manifest_from_zip(blob)
    plugin_name = parsed["name"]
    override = (name or "").strip()
    if override:
        override = _validate_package_name(override, kind="plugin")
        if override != plugin_name:
            raise FsError(
                f"name 参数 {override!r} 与 plugin.json name {plugin_name!r} 不一致",
                "plugin_name_mismatch",
            )
    dest_parts = (".claude", "plugins", plugin_name)
    dest = home.joinpath(*dest_parts)
    parent_fd, dest_fd = _prepare_package_dir(
        home, dest_parts, overwrite=overwrite, uid=owner_uid, gid=owner_gid
    )
    try:
        files = _extract_zip_package(
            blob,
            dest,
            marker_files=("plugin.json",),
            owner_uid=owner_uid,
            owner_gid=owner_gid,
            root_fd=dest_fd,
        )
    finally:
        os.close(dest_fd)
        os.close(parent_fd)
    try:
        _mark_plugin_enabled(
            home,
            plugin_name,
            owner_uid=owner_uid,
            owner_gid=owner_gid,
        )
    except (OSError, FsError):
        pass
    return {
        "name": plugin_name,
        "description": parsed["description"],
        "scope": "user",
        "kind": "plugin",
        "path": str(dest.as_posix()),
        "files": files,
        "installed": True,
        "overwrite": bool(overwrite),
    }


def uninstall_claude_plugin(
    *,
    name: str,
    marketplace: str | None = None,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Remove a Claude plugin's content, whichever of the three ways it arrived.

    ``marketplace`` 用来在多个 marketplace 有同名插件时选中用户点的那个；
    不带就按列表顺序取第一个匹配（与列表显示的一致）。
    """
    plugin_name = _validate_package_name(name, kind="plugin")
    if plugin_name in _PLUGIN_SKIP_DIRS:
        raise FsError("refusing to remove reserved plugin dir", "plugin_name_invalid")
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    # Claude 在 plugins/ 下建自己的运行时目录（``data/`` 存每个插件的持久化数据等），
    # 它们没有 plugin.json，列表不显示。但这是删除操作，必须单独兜底：解析器找不到
    # 插件时不能一律说"不存在"，否则用户点到一个运行时目录的名字会收到误导性的
    # not_found，而真正的语义是"这目录不是插件，拒绝删"。
    direct = home / ".claude" / "plugins" / plugin_name
    if direct.is_dir() and not direct.is_symlink() and _find_plugin_manifest(direct) is None:
        raise FsError("refusing to remove non-plugin dir", "plugin_name_invalid")
    dest = _resolve_claude_plugin_root(home, plugin_name, marketplace=marketplace)
    if dest is None:
        raise FsError(f"plugin not found: {plugin_name}", "plugin_not_found")
    # ledger 装的插件，光删目录不够：记录还在，列表会继续显示一个已经不存在的
    # 插件，点进去什么都没有。记录先摘，再删内容——反过来的话中途失败就留下
    # 一条指向空目录的记录。
    plugins_root = home / ".claude" / "plugins"
    # 删除以 root 执行：目标（符号链接只看链接本身）必须落在本人插件目录内。
    real = dest.parent.resolve() / dest.name if dest.is_symlink() else dest.resolve()
    if not _is_within(real, plugins_root):
        raise FsError("plugin path escapes plugins dir", "plugin_name_invalid")
    try:
        # 用解析后的真实路径拆分量：生产里 ``claude-home/plugins`` 是指向
        # ``~/.claude/plugins`` 的软链，按账本原样的拼法走 O_NOFOLLOW 会打不开。
        dest_parts = real.relative_to(home.resolve()).parts
    except ValueError as e:
        raise FsError("plugin path escapes plugins dir", "plugin_name_invalid") from e
    if not dest_parts:
        raise FsError("plugin path escapes plugins dir", "plugin_name_invalid")
    _prune_plugin_ledger_entry(home, plugin_name, marketplace=marketplace)
    # 按名字在父目录 fd 上删：dest 是软链时只删链接本身，不跟到链接目标。
    _remove_path_under(home, tuple(dest_parts))
    _prune_empty_plugin_dirs(dest, plugins_root)
    return {"name": plugin_name, "removed": [str(dest.as_posix())], "uninstalled": True}


def set_claude_plugin_enabled(
    *,
    name: str,
    enabled: bool,
    marketplace: str | None = None,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Toggle a Claude plugin's enabledPlugins entry in the real
    ``$CLAUDE_CONFIG_DIR/settings.json`` (see ``_claude_settings_json_path``).

    ``enabledPlugins`` 的键是 ``<name>@<marketplace>``（ledger 装的）或裸 ``<name>``
    （目录导入的）。两种都写：列表的判据是「带 marketplace 的键优先、裸名兜底」，
    只写一种就会在另一种形态下读不到自己刚写的值。
    """
    plugin_name = _validate_package_name(name, kind="plugin")
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    dest = _resolve_claude_plugin_root(home, plugin_name, marketplace=marketplace)
    if dest is None:
        raise FsError(f"plugin not found: {plugin_name}", "plugin_not_found")
    market = marketplace
    if not market:
        for entry in _iter_installed_ledger(home / ".claude" / "plugins"):
            if str(entry["name"]) == plugin_name and entry.get("marketplace"):
                market = str(entry["marketplace"])
                break
    try:
        _mark_plugin_enabled(
            home,
            plugin_name,
            marketplace=market,
            enabled=bool(enabled),
            owner_uid=owner_uid,
            owner_gid=owner_gid,
        )
    except (OSError, FsError):
        pass
    return {"name": plugin_name, "enabled": bool(enabled)}


# ── Codex 插件 ──────────────────────────────────────────────────────────────
#
# Codex 插件和 Claude 插件是两套完全不同的格式，不套用同一份实现：manifest 位置
# 不同（``.codex-plugin/plugin.json`` vs ``.claude-plugin/plugin.json``），启用
# 状态记账的地方也不同——Claude 记在真正的 ``$CLAUDE_CONFIG_DIR/settings.json``
# （``<home>/.xdt-server/v1/claude-home/settings.json``，见
# ``_claude_settings_json_path``；不是 ``<home>/.claude/settings.json``，那份
# 只是 SkillHub 的安装落点，没有桥接给真正跑起来的 Claude Code 进程），Codex 记在
# ``$CODEX_HOME/config.toml``。
#
# codex 加载一个本地插件只认两件事（桌面 codex-global-plugins.ts 桥接真实 codex
# CLI 实测得出，本轮在节点上用 0.145.0 复核）：
#   1. ``$CODEX_HOME/plugins/cache/<marketplace>/<name>/<version>/`` 的内容；
#   2. ``$CODEX_HOME/config.toml`` 里的 ``[plugins."<name>@<marketplace>"]`` 条目
#      （只看 ``enabled`` 布尔）。
# ``[marketplaces.*]`` 只影响安装/更新，不影响加载——所以平台自己把 zip 解进
# cache 时不需要注册市场（本轮实测确认）。
#
# 两个 $CODEX_HOME 路径的落点不一样，这层代码要分别对待：
#   - 插件内容落在 ``<home>/.codex/plugins/``（这里管），``isolation.py`` 的
#     ``ensure_os_tree`` 负责在隔离目录里建软链接桥过去（``codex_home_links``），
#     codex 进程才看得见。
#   - 启用状态与 hook 信任落在真正的 ``$CODEX_HOME/config.toml``
#     （``<home>/.xdt-server/v1/codex-home/config.toml``，见 ``_codex_config_toml_path``）
#     ——那是**盘的路径**，不是 ``<home>/.codex/config.toml``，也没有软链桥接。
#     这个文件归 operator 与 codex 自己所有：codex 会往里写 ``[plugins.*]``、
#     ``[hooks.state.*]``、``[projects.*]``、``[marketplaces.*]``，agent 自己跑
#     ``codex plugin add`` 也落在这里。平台只在用户走插件页时补同一份内容，两边
#     写的是同一个文件，因此不存在"平台一套记账、codex 另一套"的分家。
#
# hook 信任同理是 ``[hooks.state."<key>"] trusted_hash = "..."``：codex 只跑它
# 信得过的 hook，而插件的 hook 默认是 ``untrusted``（本轮实测：不写信任条目，
# hook 装上了但永不执行）。hash 由 codex 自己算，平台从 daemon 的 ``hooks/list``
# 拿 ``currentHash`` 原样写回去，绝不在这层重算——那个摘要函数是 codex 的内部
# 实现，抄一份第二天就过期。
_CODEX_PLUGIN_LOCAL_MARKETPLACE = "kwork-local"
_CODEX_PLUGIN_LOCAL_VERSION = "local"
#: $CODEX_HOME 相对 operator home 的落点（与 session/codex_host.py 的
#: ``_CODEX_HOME_REL`` 同源；那边相对 personal_root，这边相对 home）。
_CODEX_HOME_SEGMENTS = (".xdt-server", "v1", "codex-home")


def _codex_plugin_cache_root(home: Path) -> Path:
    return home / ".codex" / "plugins" / "cache"


def _find_codex_plugin_manifest(root: Path) -> Path | None:
    candidate = root / ".codex-plugin" / "plugin.json"
    return candidate if candidate.is_file() else None


def _codex_plugin_manifest_from_zip(blob: bytes) -> dict[str, str]:
    with zipfile.ZipFile(io.BytesIO(blob)) as zf:
        names = [n.replace("\\", "/") for n in zf.namelist()]
        candidates = [
            n for n in names if n.rstrip("/").lower().endswith(".codex-plugin/plugin.json")
        ]
        if not candidates:
            raise FsError("package missing .codex-plugin/plugin.json", "package_manifest_missing")
        candidates.sort(key=lambda p: len([x for x in p.split("/") if x]))
        chosen = candidates[0]
        try:
            text = zf.read(chosen).decode("utf-8")
        except UnicodeDecodeError as e:
            raise FsError("plugin.json 必须是 UTF-8", "plugin_manifest_invalid") from e
        parsed = parse_plugin_manifest(text)
        parts = [p for p in chosen.split("/") if p]
        folder = parts[-3] if len(parts) >= 3 else ""
        if folder and folder.lower() != parsed["name"].lower():
            raise FsError(
                f"plugin.json name {parsed['name']!r} 与目录名 {folder!r} 不一致",
                "plugin_name_mismatch",
            )
        return parsed


def _codex_config_toml_path(home: Path) -> Path:
    """真正的 ``$CODEX_HOME/config.toml``——codex 读写插件启用与 hook 信任的地方。"""
    return home.joinpath(*_CODEX_HOME_SEGMENTS) / "config.toml"


def _toml_basic_string(raw: str) -> str:
    """把一段文本渲染成 TOML basic string。

    键一律加引号：插件 id 里带 ``@``、hook key 里带 ``:`` 和 ``/``，不加引号会被
    当成点分路径或直接解析失败。含换行的值直接拒绝——那种内容拼进 TOML 只会把
    整个文件搞坏，而 config.toml 一坏 codex 就再也起不来。
    """
    if "\n" in raw or "\r" in raw:
        raise FsError("refusing to write a TOML string containing a newline", "plugin_name_invalid")
    escaped = raw.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _toml_parse(text: str) -> dict[str, Any]:
    """解析 TOML；坏了返回空 dict（调用方只拿它做"读不到就当没有"的判断）。"""
    try:
        return tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return {}


def _toml_string_starts(lines: list[str]) -> list[bool]:
    """每一行开头是否仍处在一段未闭合的三引号字符串（``\"\"\"`` / ``'''``）内部。

    只数行内三引号出现的次数来翻转状态，够用来跳过多行字符串内容行——不是
    完整的 TOML 词法分析器。
    """
    flags: list[bool] = []
    in_string = False
    for line in lines:
        flags.append(in_string)
        markers = line.count('"""') + line.count("'''")
        if markers % 2 == 1:
            in_string = not in_string
    return flags


def _toml_table_span(lines: list[str], header: str) -> tuple[int, int] | None:
    """``header`` 这张表的 ``[起, 止)`` 行号区间；表不存在返回 None。

    止于下一个表头（``[x]`` 或 ``[[x]]``）——TOML 里键属于离它最近的那个表头。
    多行字符串内部、恰好以 ``[`` 开头的内容行不算表头。
    """
    start: int | None = None
    in_string_starts = _toml_string_starts(lines)
    for index, line in enumerate(lines):
        if in_string_starts[index]:
            continue
        stripped = line.strip()
        is_header = stripped.startswith("[") and not stripped.startswith("#")
        if not is_header:
            continue
        if start is not None:
            return (start, index)
        if stripped == header:
            start = index
    return (start, len(lines)) if start is not None else None


def _toml_key_lhs_matches(line: str, key: str) -> bool:
    """这一行是不是在给 ``key`` 赋值。只认裸标识符与两种引号写法。"""
    stripped = line.strip()
    if not stripped or stripped.startswith("#") or "=" not in stripped:
        return False
    lhs = stripped.split("=", 1)[0].strip()
    return lhs in (key, f'"{key}"', f"'{key}'")


def _toml_set_in_table(text: str, header: str, key: str, value_literal: str) -> str:
    """在 ``header`` 表里把 ``key`` 设成 ``value_literal``；表/键不存在就建。

    外科式改写：只动这一张表里这一行，其余原文（含 codex 自己写的表和注释）
    逐字节保留。整份重新序列化会把 codex 的格式和注释抹掉，还可能在我们没覆盖
    的语法上出错，所以不做。
    """
    lines = text.splitlines()
    span = _toml_table_span(lines, header)
    if span is None:
        body = text if (not text or text.endswith("\n")) else text + "\n"
        return f"{body}\n{header}\n{key} = {value_literal}\n"
    start, end = span
    in_string_starts = _toml_string_starts(lines)
    for index in range(start + 1, end):
        if in_string_starts[index]:
            continue
        if _toml_key_lhs_matches(lines[index], key):
            lines[index] = f"{key} = {value_literal}"
            return "\n".join(lines) + "\n"
    lines.insert(start + 1, f"{key} = {value_literal}")
    return "\n".join(lines) + "\n"


def _toml_remove_table(text: str, header: str) -> str:
    """整张 ``header`` 表（含表头行）删掉；不存在就原样返回。"""
    lines = text.splitlines()
    span = _toml_table_span(lines, header)
    if span is None:
        return text
    start, end = span
    del lines[start:end]
    out = "\n".join(lines)
    return out if (not out or out.endswith("\n")) else out + "\n"


def _read_codex_config_toml(home: Path) -> str:
    try:
        fd = open_operator_dir(home, _CODEX_HOME_SEGMENTS, uid=None, gid=None, create=False)
    except OSError:
        return ""
    try:
        raw = read_operator_file(fd, "config.toml")
    finally:
        os.close(fd)
    if raw is None:
        return ""
    return raw.decode("utf-8", errors="replace")


def write_codex_config_toml(
    home: Path,
    text: str,
    *,
    owner_uid: int | None,
    owner_gid: int | None,
) -> None:
    """写回 config.toml，**写前必验**：解析不出来就抛错，不落盘。

    这张文件一坏 codex 整个起不来，而这层代码是在用文本改写操作一份 codex 自己
    也在写的文件，所以落盘前拿 tomllib 复核一遍，宁可报错也不留下一份读不动的
    配置。写入同样逐级 ``O_NOFOLLOW``：``.xdt-server`` 被换成软链时拒绝落盘。
    """
    if text.strip() and not _toml_parse(text):
        raise FsError("refusing to write an unparseable codex config.toml", "config_toml_invalid")
    try:
        dir_fd = open_operator_dir(home, _CODEX_HOME_SEGMENTS, uid=owner_uid, gid=owner_gid, create=True)
    except OSError as e:
        raise FsError("codex config.toml is not writable", "config_toml_write_failed") from e
    try:
        # config.toml 归 operator：codex 自己（以及 agent 跑 codex CLI）必须能接着改它。
        replace_operator_file(
            dir_fd, "config.toml", text.encode("utf-8"), uid=owner_uid, gid=owner_gid, mode=0o600
        )
    finally:
        os.close(dir_fd)


def _config_plugins_map(text: str) -> dict[str, bool]:
    """config.toml 里的 ``{plugin_id: enabled}``。"""
    plugins = _toml_parse(text).get("plugins")
    if not isinstance(plugins, dict):
        return {}
    out: dict[str, bool] = {}
    for key, value in plugins.items():
        if isinstance(value, dict):
            out[str(key)] = bool(value.get("enabled"))
        elif isinstance(value, bool):
            # ``[plugins] "x@y" = true`` 这种简写 codex 也认。
            out[str(key)] = bool(value)
    return out


def set_codex_plugin_enabled_in_config(
    home: Path,
    plugin_id: str,
    enabled: bool,
    *,
    owner_uid: int | None,
    owner_gid: int | None,
) -> None:
    """在 config.toml 里写 ``[plugins."<plugin_id>"] enabled = <bool>``。"""
    header = f"[plugins.{_toml_basic_string(plugin_id)}]"
    text = _read_codex_config_toml(home)
    updated = _toml_set_in_table(text, header, "enabled", "true" if enabled else "false")
    if _config_plugins_map(updated).get(plugin_id) is not bool(enabled):
        raise FsError("codex config.toml plugin entry did not take", "config_toml_write_failed")
    write_codex_config_toml(home, updated, owner_uid=owner_uid, owner_gid=owner_gid)

def read_codex_hook_trust(home: Path, *, text: str | None = None) -> dict[str, str]:
    """config.toml 里的 ``{hook key: trusted_hash}``；读不到当空。"""
    raw = _toml_parse(_read_codex_config_toml(home) if text is None else text)
    hooks = raw.get("hooks")
    state = hooks.get("state") if isinstance(hooks, dict) else None
    if not isinstance(state, dict):
        return {}
    out: dict[str, str] = {}
    for key, value in state.items():
        if isinstance(value, dict) and isinstance(value.get("trusted_hash"), str):
            out[str(key)] = str(value["trusted_hash"])
    return out


def _remove_codex_hook_trust_for_plugin(home: Path, plugin_id: str, *, text: str) -> str:
    """删掉 ``<plugin_id>:`` 前缀的所有 hook 信任记录，返回改后的文本。

    返回文本而不是直接落盘：调用方（卸载）还要接着改同一份文件，一次写入更安全。
    """
    prefix = f"{plugin_id}:"
    current = text
    for key in list(read_codex_hook_trust(home, text=current)):
        if key.startswith(prefix):
            current = _toml_remove_table(current, f"[hooks.state.{_toml_basic_string(key)}]")
    return current


def remove_codex_plugin_from_config(
    home: Path,
    plugin_id: str,
    *,
    owner_uid: int | None,
    owner_gid: int | None,
) -> None:
    """删掉插件的 ``[plugins.*]`` 条目和它名下的 ``[hooks.state.*]`` 信任记录。

    hook key 的形状是 ``<plugin_id>:<相对路径>:<事件>:<序号>``，按前缀认领；插件
    没了还留着指向不存在 hook 的信任条目只是垃圾，但也是能一眼看出来的垃圾。
    """
    header = f"[plugins.{_toml_basic_string(plugin_id)}]"
    updated = _toml_remove_table(_read_codex_config_toml(home), header)
    updated = _remove_codex_hook_trust_for_plugin(home, plugin_id, text=updated)
    if plugin_id in _config_plugins_map(updated):
        raise FsError("codex config.toml plugin entry did not go away", "config_toml_write_failed")
    write_codex_config_toml(home, updated, owner_uid=owner_uid, owner_gid=owner_gid)


def write_codex_hook_trust(
    home: Path,
    trust: dict[str, str],
    *,
    owner_uid: int | None,
    owner_gid: int | None,
) -> None:
    """把 ``{hook key: hash}`` 逐条 upsert 进 ``[hooks.state.*]``。

    只 upsert 不整表替换：``hooks.state`` 里可能还有 operator 自己在界面上信过的
    项目 hook，那份信任不归我们管，抹掉就是替用户做决定。
    """
    text = _read_codex_config_toml(home)
    for key, digest in sorted(trust.items()):
        header = f"[hooks.state.{_toml_basic_string(key)}]"
        text = _toml_set_in_table(text, header, "trusted_hash", _toml_basic_string(digest))
    landed = read_codex_hook_trust(home, text=text)
    missing = [k for k in trust if landed.get(k) != trust[k]]
    if missing:
        raise FsError(
            f"codex hook trust entries did not take: {len(missing)}",
            "config_toml_write_failed",
        )
    write_codex_config_toml(home, text, owner_uid=owner_uid, owner_gid=owner_gid)


def _scan_codex_plugin_skills(version_dir: Path, plugin_name: str) -> list[dict[str, Any]]:
    """Skills a Codex plugin actually exports, in the shape the panel consumes.

    Only ``skills/`` — see ``list_codex_plugins`` for why plugin ``commands/``
    is deliberately not scanned here. The relative path comes from the codex
    manifest's own ``skills`` key (``.codex-plugin/plugin.json``), which is
    what codex reads; ``_plugin_manifest_fields`` is NOT used because it would
    resolve the sibling ``.claude-plugin/plugin.json`` instead, whose schema
    has no ``skills`` key.

    ``runtime_command_name`` keeps the ``<plugin>:<skill>`` form Claude uses —
    codex namespaces plugin skills the same way (``skills/list`` reports
    ``ponytail:ponytail-help``), so one convention covers both engines.
    """
    manifest = _find_codex_plugin_manifest(version_dir)
    fields = (_load_json_object(manifest) if manifest else None) or {}
    rel = fields.get("skills")
    skills_dir = (
        _safe_plugin_child(version_dir, rel)
        if isinstance(rel, str) and rel.strip()
        else version_dir / "skills"
    )
    if skills_dir is None:
        return []
    return [
        {
            "name": item["name"],
            "description": item.get("description"),
            "source": "plugin",
            "scope": "user",
            "path": item.get("path"),
            "kind": "skill",
            "plugin": plugin_name,
            "runtime_command_name": f"{plugin_name}:{item['name']}",
        }
        for item in _scan_skill_dirs(skills_dir, "user")
    ]


def list_codex_plugins(
    *,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
) -> dict[str, Any]:
    """List Codex-native plugins under ``$HOME/.codex/plugins/cache/<marketplace>/<name>/<version>/``.

    ``enabled`` 直接读 config.toml 的 ``[plugins.*]``——那是 codex 自己的判据，
    不是平台的记账。插件页装的、agent 自己跑 ``codex plugin add`` 装的、codex 从
    远端 marketplace 装的，都在这张表里，因此列表能看见全部三条路的结果，而不只
    是平台记得的那一条。

    ``commands`` 是这个插件实际加载出来的技能，两个消费者共用：插件详情页展示，
    以及 ``/`` 面板（两个引擎都走这一路——codex 自己的 ``skills/list`` 里，
    ``isPaletteVisibleCodexSkill`` 按 ``plugins/cache`` 路径把插件技能整体挡掉，
    那条正则分不清用户装的插件和 codex 自带的 computer-use / browser）。
    codex 侧**只扫 skills**：插件的 ``commands/*.md`` 不是它的运行面——实测把
    ``"commands": "./commands/"`` 显式写进 ``.codex-plugin/plugin.json``、再让
    codex 装一遍，``plugin/read`` 仍不返回任何命令（连 ``commands`` 这个键都没有），
    只有 ``skills`` 有值。codex 自己也是把插件命令迁进技能的（二进制里的
    ``failed to migrate plugin commands into skills``），所以扫 commands 只会在
    面板里塞一堆点了跑不了的东西。
    """
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        return {"plugins": [], "commands": [], "default_scope": "user"}
    cache_root = _codex_plugin_cache_root(home)
    enabled_map = _config_plugins_map(_read_codex_config_toml(home))
    plugins: list[dict[str, Any]] = []
    if cache_root.is_dir():
        try:
            marketplaces = sorted(os.listdir(cache_root), key=lambda n: n.lower())
        except OSError:
            marketplaces = []
        for marketplace in marketplaces:
            market_dir = cache_root / marketplace
            if not market_dir.is_dir():
                continue
            try:
                names = sorted(os.listdir(market_dir), key=lambda n: n.lower())
            except OSError:
                names = []
            for name in names:
                plugin_dir = market_dir / name
                if not plugin_dir.is_dir():
                    continue
                try:
                    versions = sorted(os.listdir(plugin_dir), key=lambda n: n.lower())
                except OSError:
                    versions = []
                version_dir: Path | None = None
                version_name = ""
                for version in versions:
                    candidate = plugin_dir / version
                    manifest = _find_codex_plugin_manifest(candidate)
                    if candidate.is_dir() and manifest is not None:
                        version_dir, version_name = candidate, version
                        break
                if version_dir is None:
                    continue
                manifest_path = _find_codex_plugin_manifest(version_dir)
                fields = _load_json_object(manifest_path) if manifest_path else None
                fields = fields or {}
                description = str(fields.get("description") or fields.get("name") or "").strip()[:300] or None
                key = f"{name}@{marketplace}"
                # 没有 [plugins.*] 条目 = codex 不会加载它 —— 不是 Claude 那种
                # "未显式禁用就默认启用"。
                enabled = enabled_map.get(key, False)
                # hooks 默认放在 <plugin>/hooks/hooks.json（Codex 官方约定，扁平
                # 字典，不像 Claude 那样再包一层 "hooks" 键）；_manifest_summary
                # 两种形状都认，见其 docstring。
                manifest_summary = _manifest_summary(fields, version_dir)
                plugins.append(
                    {
                        "name": name,
                        "description": description,
                        "scope": "user",
                        "kind": "plugin",
                        "path": str(version_dir.as_posix()),
                        "manifest": str(manifest_path.as_posix()) if manifest_path else None,
                        "manifest_summary": manifest_summary,
                        "install": "directory",
                        "plugin_id": key,
                        "marketplace": marketplace,
                        "version": version_name,
                        "enabled": enabled,
                        **_origin_fields(version_dir),
                    }
                )
    plugins.sort(key=lambda x: str(x["name"]).lower())
    # 只列启用插件的技能：codex 对没有 ``[plugins.*]`` 条目的插件根本不加载，
    # 列出来就是死链接。与 Claude 侧「停用 → commands 为空」同一口径。
    commands: list[dict[str, Any]] = []
    for plugin in plugins:
        if not plugin.get("enabled"):
            continue
        version_dir = Path(str(plugin["path"]))
        if version_dir.is_dir():
            commands.extend(_scan_codex_plugin_skills(version_dir, str(plugin["name"])))
    commands.sort(key=lambda x: str(x["name"]).lower())
    return {"plugins": plugins, "commands": commands, "default_scope": "user"}

def install_codex_plugin_package(
    *,
    archive: bytes | str,
    name: str | None = None,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    overwrite: bool = False,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Install a Codex-native plugin zip into
    ``$HOME/.codex/plugins/cache/<marketplace>/<name>/local/``."""
    blob = _decode_archive_bytes(archive)
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    parsed = _codex_plugin_manifest_from_zip(blob)
    plugin_name = parsed["name"]
    override = (name or "").strip()
    if override:
        override = _validate_package_name(override, kind="plugin")
        if override != plugin_name:
            raise FsError(
                f"name 参数 {override!r} 与 plugin.json name {plugin_name!r} 不一致",
                "plugin_name_mismatch",
            )
    dest_parts = (
        ".codex",
        "plugins",
        "cache",
        _CODEX_PLUGIN_LOCAL_MARKETPLACE,
        plugin_name,
        _CODEX_PLUGIN_LOCAL_VERSION,
    )
    dest = home.joinpath(*dest_parts)
    parent_fd, dest_fd = _prepare_package_dir(
        home, dest_parts, overwrite=overwrite, uid=owner_uid, gid=owner_gid
    )
    try:
        files = _extract_zip_package(
            blob,
            dest,
            marker_files=("plugin.json",),
            owner_uid=owner_uid,
            owner_gid=owner_gid,
            root_fd=dest_fd,
        )
    finally:
        os.close(dest_fd)
        os.close(parent_fd)
    # 内容落进 cache 之后再声明启用：声明在前而解包失败的话，config.toml 里就留下
    # 一条指向空 cache 的条目，codex 会去找一个不存在的插件。
    set_codex_plugin_enabled_in_config(
        home,
        f"{plugin_name}@{_CODEX_PLUGIN_LOCAL_MARKETPLACE}",
        True,
        owner_uid=owner_uid,
        owner_gid=owner_gid,
    )
    return {
        "name": plugin_name,
        "description": parsed["description"],
        "scope": "user",
        "kind": "plugin",
        "path": str(dest.as_posix()),
        "files": files,
        "installed": True,
        "overwrite": bool(overwrite),
    }


def uninstall_codex_plugin(
    *,
    name: str,
    marketplace: str | None = None,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Remove a Codex plugin, whichever marketplace it came from.

    ``marketplace`` 必须尽量传：同名插件可能同时存在于 ``kwork-local``（平台
    zip 装的）和别的 marketplace（AI 自己 ``codex plugin add`` 装的），不带就按
    列表顺序取第一个，可能删错那一个。
    """
    plugin_name = _validate_package_name(name, kind="plugin")
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    dest = _resolve_codex_plugin_root(home, plugin_name, marketplace=marketplace)
    if dest is None:
        raise FsError(f"plugin not found: {plugin_name}", "plugin_not_found")
    market = marketplace
    if not market:
        # 从落点反推 marketplace：cache/<market>/<name>/<version>，dest.parent.parent
        # 就是 <market>。config.toml 里那条启用记录按 <name>@<market> 记，市场名错了
        # 就清不掉它，插件会以「已启用」的样子留在列表里。
        try:
            market = dest.parent.parent.name
        except (AttributeError, IndexError):
            market = _CODEX_PLUGIN_LOCAL_MARKETPLACE
    real = dest.parent.resolve() / dest.name if dest.is_symlink() else dest.resolve()
    cache_root = _codex_plugin_cache_root(home)
    if not _is_within(real, cache_root):
        raise FsError("plugin path escapes codex cache", "plugin_name_invalid")
    try:
        dest_parts = real.relative_to(home.resolve()).parts
    except ValueError as e:
        raise FsError("plugin path escapes operator home", "plugin_name_invalid") from e
    if not dest_parts:
        raise FsError("plugin path escapes operator home", "plugin_name_invalid")
    _remove_path_under(home, tuple(dest_parts))
    _prune_empty_plugin_dirs(dest, _codex_plugin_cache_root(home))
    # 启用条目与 hook 信任一起清掉：信任记录的 key 以 ``<plugin_id>:`` 开头
    # (codex 的 key 形状)，插件没了还留着指向不存在 hook 的信任条目只是垃圾。
    remove_codex_plugin_from_config(
        home,
        f"{plugin_name}@{market}",
        owner_uid=owner_uid,
        owner_gid=owner_gid,
    )
    return {"name": plugin_name, "removed": [str(dest.as_posix())], "uninstalled": True}


def set_codex_plugin_enabled(
    *,
    name: str,
    enabled: bool,
    marketplace: str | None = None,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """Toggle a Codex plugin's ``[plugins.*]`` entry in ``$CODEX_HOME/config.toml``
    — the same entry codex itself reads and writes."""
    plugin_name = _validate_package_name(name, kind="plugin")
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    dest = _resolve_codex_plugin_root(home, plugin_name, marketplace=marketplace)
    if dest is None:
        raise FsError(f"plugin not found: {plugin_name}", "plugin_not_found")
    market = marketplace or dest.parent.parent.name
    set_codex_plugin_enabled_in_config(
        home,
        f"{plugin_name}@{market}",
        bool(enabled),
        owner_uid=owner_uid,
        owner_gid=owner_gid,
    )
    return {"name": plugin_name, "enabled": bool(enabled)}


# ---------------------------------------------------------------------------
# 技能开关
#
# 开关状态不另存，直接落在两个引擎各自读的那份配置里，列表也从那里读回：
#
# - Claude：``$CLAUDE_CONFIG_DIR/settings.json`` 的 ``skillOverrides``，按技能名，
#   ``"off"`` 对模型和 ``/name`` 都隐藏；打开就删掉这一项。
# - Codex：``$CODEX_HOME/config.toml`` 的 ``[[skills.config]] path=… enabled=false``。
#   codex 按 SKILL.md 的真实路径认（``.agents/skills/x`` 软链到 ``.claude/skills/x``
#   时它报的是后者），打开就删掉这一段——与 codex 自己的 ``skills/config/write``
#   写法一致（0.158.0 实测）。
#
# 只管个人目录（user scope）里的技能；插件带的技能由插件开关管。
# ---------------------------------------------------------------------------

_SKILLS_CONFIG_HEADER = "[[skills.config]]"


def _claude_skill_overrides(home: Path) -> dict[str, Any]:
    data = _load_json_object(_claude_settings_json_path(home)) or {}
    overrides = data.get("skillOverrides")
    return overrides if isinstance(overrides, dict) else {}


def _codex_disabled_skill_paths(text: str) -> set[str]:
    skills = _toml_parse(text).get("skills")
    entries = skills.get("config") if isinstance(skills, dict) else None
    if not isinstance(entries, list):
        return set()
    return {
        str(e["path"])
        for e in entries
        if isinstance(e, dict) and isinstance(e.get("path"), str) and e.get("enabled") is False
    }


def _skill_real_path(path: str) -> str:
    try:
        return os.path.realpath(path)
    except OSError:
        return path


def _annotate_skill_enabled(items: list[dict[str, Any]], agent: str, home: Path | None) -> None:
    if home is None:
        return
    if agent == "codex":
        disabled = _codex_disabled_skill_paths(_read_codex_config_toml(home))
        is_off = lambda item: _skill_real_path(str(item["path"])) in disabled  # noqa: E731
    else:
        overrides = _claude_skill_overrides(home)
        is_off = lambda item: overrides.get(str(item["name"])) == "off"  # noqa: E731
    for item in items:
        if item.get("kind") == "skill":
            item["enabled"] = not is_off(item)


def _set_claude_skill_enabled(
    home: Path, name: str, enabled: bool, *, owner_uid: int | None, owner_gid: int | None
) -> None:
    settings_path = _claude_settings_json_path(home)
    data = _load_json_object(settings_path) or {}
    overrides = data.get("skillOverrides")
    overrides = dict(overrides) if isinstance(overrides, dict) else {}
    if enabled:
        overrides.pop(name, None)
    else:
        overrides[name] = "off"
    if overrides:
        data["skillOverrides"] = overrides
    else:
        data.pop("skillOverrides", None)
    settings_path.parent.mkdir(parents=True, exist_ok=True)
    settings_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    chown_path_to_operator(settings_path, uid=owner_uid, gid=owner_gid, mode=0o644)


def _toml_drop_skill_config(text: str, skill_path: str) -> str:
    """删掉 ``path`` 等于 ``skill_path`` 的所有 ``[[skills.config]]`` 段。"""
    lines = text.splitlines()
    in_string_starts = _toml_string_starts(lines)
    headers = [
        i for i, line in enumerate(lines)
        if not in_string_starts[i] and line.strip().startswith("[")
    ]
    drop: list[tuple[int, int]] = []
    for n, start in enumerate(headers):
        if lines[start].strip() != _SKILLS_CONFIG_HEADER:
            continue
        end = headers[n + 1] if n + 1 < len(headers) else len(lines)
        body = _toml_parse("\n".join(lines[start + 1:end]))
        if body.get("path") == skill_path:
            drop.append((start, end))
    for start, end in reversed(drop):
        del lines[start:end]
    out = "\n".join(lines).rstrip("\n")
    return out + "\n" if out else ""


def _set_codex_skill_enabled(
    home: Path, skill_path: str, enabled: bool, *, owner_uid: int | None, owner_gid: int | None
) -> None:
    updated = _toml_drop_skill_config(_read_codex_config_toml(home), skill_path)
    if not enabled:
        prefix = updated + "\n" if updated else ""
        updated = (
            f"{prefix}{_SKILLS_CONFIG_HEADER}\npath = {_toml_basic_string(skill_path)}\nenabled = false\n"
        )
    if (skill_path in _codex_disabled_skill_paths(updated)) is enabled:
        raise FsError("codex config.toml skill entry did not take", "config_toml_write_failed")
    write_codex_config_toml(home, updated, owner_uid=owner_uid, owner_gid=owner_gid)


def set_skill_enabled(
    *,
    name: str,
    enabled: bool,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    """打开 / 关闭个人目录里的一个技能，对看得到它的每个引擎都生效。

    返回 ``engines``：实际改了哪些引擎的配置（调用方据此决定要不要让 codex
    daemon 重读）。
    """
    skill_name = str(name or "").strip()
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    engines: list[str] = []
    for agent in _AGENT_SKILL_LAYOUT:
        listed = list_agent_skills(
            agent=agent, home_dir=home, scopes=["user"], owner_uid=owner_uid, owner_gid=owner_gid
        )["skills"]
        item = next((s for s in listed if s["name"] == skill_name and s.get("kind") == "skill"), None)
        if item is None:
            continue
        if agent == "codex":
            _set_codex_skill_enabled(
                home, _skill_real_path(str(item["path"])), bool(enabled),
                owner_uid=owner_uid, owner_gid=owner_gid,
            )
        else:
            _set_claude_skill_enabled(
                home, skill_name, bool(enabled), owner_uid=owner_uid, owner_gid=owner_gid
            )
        engines.append(agent)
    if not engines:
        raise FsError(f"skill not found: {skill_name}", "skill_not_found")
    return {"name": skill_name, "enabled": bool(enabled), "engines": engines}


#: 技能面板能打开 / 编辑的个人目录。必须覆盖 ``list_agent_skills`` 会列出来的每一
#: 处 —— 列得出来却打不开，用户看到的是"点了没反应"。``.codex/commands`` 不在其中：
#: codex 没有 slash 命令这个概念，skill_list 也不列它。
_PERSONAL_SKILL_PREFIXES = (
    ".claude/skills/",
    ".claude/commands/",
    ".codex/skills/",
    ".agents/skills/",
)


def _resolve_personal_skill_path(
    raw_path: str,
    *,
    personal_root: Path | None,
    home_dir: Path | None,
) -> Path:
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    home_r = home.resolve()
    text = (raw_path or "").replace("\\", "/").strip()
    if not text:
        raise FsError("path required", "fs_path_invalid")
    if text.startswith("/"):
        target = Path(text)
    else:
        target = home / text.lstrip("./")
    try:
        target = target.resolve()
        rel = target.relative_to(home_r).as_posix()
    except (OSError, ValueError) as e:
        raise FsError("path outside operator home", "fs_path_escape") from e
    if rel.startswith("../") or rel == "..":
        raise FsError("path outside operator home", "fs_path_escape")
    allowed = any(rel == p.rstrip("/") or rel.startswith(p) for p in _PERSONAL_SKILL_PREFIXES)
    if not allowed:
        raise FsError("path is not a personal skill/command", "skill_path_denied")
    return target


def read_personal_skill_file(
    raw_path: str,
    *,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    max_bytes: int = 2 * 1024 * 1024,
    strip_frontmatter: bool = False,
) -> dict[str, Any]:
    target = _resolve_personal_skill_path(
        raw_path, personal_root=personal_root, home_dir=home_dir
    )
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    _reject_special_file(target, op="read")
    if not target.is_file():
        raise FsError("not a file", "fs_not_file")
    size = target.stat().st_size
    if size > max_bytes:
        raise FsError(f"file too large ({size} > {max_bytes})", "fs_too_large")
    text = target.read_text(encoding="utf-8", errors="replace")
    if strip_frontmatter:
        raw = text.lstrip("\ufeff")
        if raw.startswith("---"):
            lines = raw.splitlines()
            end_idx = None
            for i in range(1, len(lines)):
                if lines[i].strip() == "---":
                    end_idx = i
                    break
            if end_idx is not None:
                text = "\n".join(lines[end_idx + 1 :]).lstrip("\n")
    return {
        "path": str(target.as_posix()),
        "size": size,
        "content": text,
    }


def list_personal_skill_dir(
    raw_path: str,
    *,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
) -> dict[str, Any]:
    target = _resolve_personal_skill_path(
        raw_path, personal_root=personal_root, home_dir=home_dir
    )
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    if not target.is_dir():
        raise FsError("not a directory", "fs_not_dir")
    entries: list[dict[str, Any]] = []
    try:
        names = sorted(os.listdir(target), key=lambda n: n.lower())
    except OSError as e:
        raise FsError("cannot list directory", "fs_error") from e
    for name in names:
        if name.startswith("."):
            continue
        p = target / name
        kind = "dir" if p.is_dir() else "file"
        entries.append({"name": name, "kind": kind})
    entries.sort(key=lambda e: (0 if e["kind"] == "dir" else 1, str(e["name"]).lower()))
    return {"path": str(target.as_posix()), "entries": entries}


def write_personal_skill_file(
    raw_path: str,
    content: str,
    *,
    personal_root: Path | None = None,
    home_dir: Path | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> dict[str, Any]:
    target = _resolve_personal_skill_path(
        raw_path, personal_root=personal_root, home_dir=home_dir
    )
    if not target.exists() or not target.is_file():
        raise FsError("can only overwrite an existing skill file", "fs_not_file")
    _reject_special_file(target, op="write")
    home = _operator_home_dir(personal_root, home_dir)
    if home is None:
        raise FsError("operator home not available", "skill_home_missing")
    data = content.encode("utf-8")
    # 写的是 operator 家目录里她自己能改的文件：仍按 fd 逐级 O_NOFOLLOW 打开，
    # 免得目标在解析之后被换成软链、让 root 写到别处。
    parent_fd, name = _open_parent_of(
        home, _resolved_rel_parts(home, target), uid=owner_uid, gid=owner_gid, create=False
    )
    try:
        write_operator_file(parent_fd, name, data, uid=owner_uid, gid=owner_gid, mode=0o644)
    finally:
        os.close(parent_fd)
    return {"path": str(target.as_posix()), "size": len(data), "written": True}


def _editor_target_id(target: Path) -> str:
    import hashlib

    return hashlib.sha256(os.fsencode(target)).hexdigest()


def fs_read(
    root: Path,
    rel: str,
    *,
    max_bytes: int = 2 * 1024 * 1024,
    as_text: bool = True,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    target = resolve_under(root, rel, personal_root=personal_root)
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    _reject_special_file(target, op="read")
    if not target.is_file():
        raise FsError("not a file", "fs_not_file")
    target_id = _editor_target_id(target)
    size = target.stat().st_size
    if size > max_bytes:
        raise FsError(f"file too large ({size} > {max_bytes})", "fs_too_large")
    data = target.read_bytes()
    if as_text:
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as e:
            raise FsError("binary file rejected (utf-8 only in MVP)", "fs_binary") from e
        return {"path": rel, "size": size, "encoding": "utf-8", "content": text, "targetId": target_id}
    import base64

    return {
        "path": rel,
        "size": size,
        "encoding": "base64",
        "content": base64.b64encode(data).decode("ascii"),
    }


TASK_OUTPUT_TAIL_BYTES = 64 * 1024


def read_task_output(
    abs_path: str,
    task_id: str,
    *,
    home_dir: Path | str | None,
    personal_root: Path | str | None = None,
    tail_bytes: int = TASK_OUTPUT_TAIL_BYTES,
) -> dict[str, Any] | None:
    """Read the tail of a Claude background task output file.

    ``run_in_background`` 的 Bash 任务把 stdout/stderr 写在 operator HOME 下的
    ``<claude tmp>/<project>/<session>/tasks/<taskId>.output``——工作区之外，
    所以 :func:`fs_read` 够不着。桌面把任务事件里的绝对路径原样交上来，这里做
    形状校验后只读**尾部**：长驻任务（dev server 等）的输出可以涨到几百 MB。

    可读范围被钉死在「某个真实后台任务自己的输出文件」：路径必须落在 operator
    HOME 内，父目录名为 ``tasks``，文件名恰为 ``<task_id>.output``。形状不符一律
    ``fs_path_forbidden``，不构成任意文件读取。文件不存在返回 ``None``（任务刚
    启动尚未落盘是常态，不是错误）。
    """
    task_id = str(task_id or "").strip()
    if not task_id or "/" in task_id or "\\" in task_id or task_id in (".", ".."):
        raise FsError("task_id required", "bad_params")
    raw = str(abs_path or "").strip()
    if not raw:
        raise FsError("path required", "bad_params")

    home = _operator_home_dir(
        Path(personal_root) if personal_root is not None else None,
        Path(home_dir) if home_dir is not None else None,
    )
    if home is None:
        raise FsError("operator home unavailable", "fs_path_forbidden")

    target = Path(raw)
    if not target.is_absolute():
        raise FsError("path must be absolute", "fs_path_invalid")
    try:
        target = target.resolve()
    except OSError as e:
        raise FsError("path not resolvable", "fs_path_invalid") from e
    try:
        target.relative_to(home)
    except ValueError as e:
        raise FsError("path escapes operator home", "fs_path_escape") from e
    if target.name != f"{task_id}.output" or target.parent.name != "tasks":
        raise FsError("not a task output file", "fs_path_forbidden")
    if personal_root is not None:
        assert_not_operator_state(target, personal_root)

    if not target.exists():
        return None
    _reject_special_file(target, op="read")
    if not target.is_file():
        raise FsError("not a file", "fs_not_file")

    size = target.stat().st_size
    cap = max(1024, int(tail_bytes))
    start = max(0, size - cap)
    with target.open("rb") as fh:
        if start:
            fh.seek(start)
        data = fh.read(cap)
    # 尾部截断会切断多字节字符，输出本身也未必是干净 utf-8 —— 用 replace 而不是
    # 拒绝：这是给人看的日志尾巴，少数坏字节不该让整次读取失败。
    return {
        "path": str(target),
        "size": size,
        "truncated": start > 0,
        "content": data.decode("utf-8", errors="replace"),
    }


TRANSCRIPT_LIST_MAX_FILES = 2000
TRANSCRIPT_READ_MAX_BYTES = 4 * 1024 * 1024


#: ``$CODEX_HOME`` 相对 operator HOME 的落点，与 ``session/codex_host.py`` 的
#: ``_CODEX_HOME_REL``（那份相对 personal_root，多一段 ``home``）同一处目录。
_CODEX_HOME_SEGMENTS = (".xdt-server", "v1", "codex-home")

#: 每个引擎的会话记录（transcript / rollout）目录，相对 operator HOME。
#:
#: Claude Code 写 ``<claude config dir>/projects/<slug>/<uuid>.jsonl``，子代理在
#: ``<uuid>/subagents/*.jsonl``；codex 写 ``$CODEX_HOME/sessions/<年>/<月>/<日>/
#: rollout-<日期>-<threadId>.jsonl``，归档的挪到 ``archived_sessions/`` 下同样形状
#: （见 maker-core codex agent 的 findRolloutPath 与 codex-local-sessions）。所以
#: codex 是两个根，不是一个。
_AGENT_TRANSCRIPT_DIRS = {
    "claude-code": ((*REMOTE_CLAUDE_CONFIG_SEGMENTS, "projects"),),
    "codex": (
        (*_CODEX_HOME_SEGMENTS, "sessions"),
        (*_CODEX_HOME_SEGMENTS, "archived_sessions"),
    ),
}


def _is_within(target: Path, root: Path) -> bool:
    """``target`` 是否落在 ``root`` 里。root 还不存在时按字面路径比。"""
    try:
        target.relative_to(root.resolve() if root.exists() else root)
        return True
    except (OSError, ValueError):
        return False


def _agent_transcript_roots(
    agent: str,
    home_dir: Path | str | None,
    personal_root: Path | str | None,
) -> list[Path]:
    """一个引擎的会话记录根目录们。operator HOME 取不到时返回空 list。

    ``agent`` 缺失 / 不认识一律报错，不给默认值：默认成 claude 的话，codex 会话的
    技能用量统计会静默地恒为 0，看起来像"没人用技能"而不是像一个 bug。
    """
    dirs = _AGENT_TRANSCRIPT_DIRS.get(str(agent or "").strip())
    if dirs is None:
        valid = " | ".join(sorted(_AGENT_TRANSCRIPT_DIRS))
        raise FsError(f"agent required, one of: {valid}", "transcript_agent_invalid")
    home = _operator_home_dir(
        Path(personal_root) if personal_root is not None else None,
        Path(home_dir) if home_dir is not None else None,
    )
    if home is None:
        return []
    return [home.joinpath(*segments) for segments in dirs]


def _lexical_parts_under(target: Path, root: Path) -> tuple[str, ...] | None:
    """``target`` 相对 ``root`` 的字面分量；不做 ``resolve()``（不跟软链）。

    只用规范化的路径字符串做前缀判断，随后由 ``openat(O_NOFOLLOW)`` 逐级打开；
    路上某级是软链时打开失败，因此这里就算看走眼也走不出 ``root``。
    """
    root_text = os.path.normpath(str(root))
    target_text = os.path.normpath(str(target))
    if target_text == root_text:
        return ()
    prefix = root_text.rstrip("/") + "/"
    if not target_text.startswith(prefix):
        return None
    return tuple(target_text[len(prefix):].split("/"))


def _transcript_segments(agent: str) -> tuple[tuple[str, ...], ...]:
    dirs = _AGENT_TRANSCRIPT_DIRS.get(str(agent or "").strip())
    if dirs is None:
        valid = " | ".join(sorted(_AGENT_TRANSCRIPT_DIRS))
        raise FsError(f"agent required, one of: {valid}", "transcript_agent_invalid")
    return dirs


def _collect_transcript_files(
    dir_fd: int,
    base: Path,
    *,
    floor_ms: int,
    cap: int,
    files: list[dict[str, Any]],
) -> bool:
    """在已打开的目录 fd 下递归收集 ``.jsonl``；返回是否因 ``cap`` 截断。

    目录按名字在父 fd 上打开（``O_NOFOLLOW``），软链目录 / 软链文件都不会被跟进。
    """
    stack: list[tuple[int, Path]] = [(dir_fd, base)]
    try:
        while stack:
            fd, current = stack.pop()
            try:
                names = sorted(os.listdir(fd))
            except OSError:
                close_fd = fd != dir_fd
                if close_fd:
                    os.close(fd)
                continue
            for name in names:
                if len(files) >= cap:
                    if fd != dir_fd:
                        os.close(fd)
                    return True
                try:
                    st = os.stat(name, dir_fd=fd, follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISDIR(st.st_mode):
                    try:
                        child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                    except OSError:
                        continue
                    stack.append((child, current / name))
                    continue
                if not stat.S_ISREG(st.st_mode) or not name.endswith(".jsonl"):
                    continue
                mtime_ms = int(st.st_mtime * 1000)
                if floor_ms and mtime_ms < floor_ms:
                    continue
                files.append({"path": str(current / name), "size": st.st_size, "mtimeMs": mtime_ms})
            if fd != dir_fd:
                os.close(fd)
    finally:
        for fd, _base in stack:
            if fd != dir_fd:
                try:
                    os.close(fd)
                except OSError:
                    pass
    return False


def list_agent_transcripts(
    *,
    agent: str,
    home_dir: Path | str | None,
    personal_root: Path | str | None = None,
    since_ms: int = 0,
    max_files: int = TRANSCRIPT_LIST_MAX_FILES,
) -> dict[str, Any]:
    """列出 operator 自己的某个引擎的会话记录文件（skill 用量统计的样本源）。

    桌面的 skill 用量索引器要按 ``(path, size, mtime)`` 做增量，所以这里只返回
    元信息，不返回内容。

    可读范围钉死在 operator 自己 HOME 里的引擎记录目录（见
    ``_AGENT_TRANSCRIPT_DIRS``）：目录不存在时返回空列表而不是报错（新 operator
    还没跑过会话是常态）。记录目录本身也必须是真目录——``.claude`` /
    ``.xdt-server`` 被换成软链时这一路直接跳过，不会顺着链接去读别人的记录。
    """
    segments_list = _transcript_segments(agent)
    home = _operator_home_dir(
        Path(personal_root) if personal_root is not None else None,
        Path(home_dir) if home_dir is not None else None,
    )
    if home is None:
        raise FsError("operator home unavailable", "fs_path_forbidden")

    cap = max(1, min(int(max_files or TRANSCRIPT_LIST_MAX_FILES), TRANSCRIPT_LIST_MAX_FILES))
    floor_ms = max(0, int(since_ms or 0))
    files: list[dict[str, Any]] = []
    truncated = False
    roots = [home.joinpath(*segments) for segments in segments_list]
    for root, segments in zip(roots, segments_list):
        if truncated:
            break
        try:
            fd = open_operator_dir(home, segments, uid=None, gid=None, create=False)
        except (FileNotFoundError, NotADirectoryError):
            continue
        except OSError:
            continue
        try:
            truncated = _collect_transcript_files(
                fd, root, floor_ms=floor_ms, cap=cap, files=files
            )
        finally:
            os.close(fd)
    files.sort(key=lambda item: item["mtimeMs"], reverse=True)
    if len(files) > cap:
        files = files[:cap]
        truncated = True
    return {"roots": [str(r) for r in roots], "files": files, "truncated": truncated}


def read_agent_transcript(
    abs_path: str,
    *,
    agent: str,
    home_dir: Path | str | None,
    personal_root: Path | str | None = None,
    offset: int = 0,
    max_bytes: int = TRANSCRIPT_READ_MAX_BYTES,
) -> dict[str, Any] | None:
    """从 ``offset`` 起增量读取一个会话记录文件。

    jsonl 是 append-only，桌面记住上次读到的字节位置，之后每轮只取新增部分。
    返回的内容按最后一个换行截断，``nextOffset`` 指向下一次的起点，保证客户端
    永远拿到整行、不会把半行喂给解析器。

    可读范围与 :func:`list_agent_transcripts` 相同：必须是 operator 自己该引擎
    记录目录下的 ``.jsonl`` 常规文件，形状不符一律 ``fs_path_forbidden``，不构成
    任意文件读取。文件不存在返回 ``None``。

    路径按调用方给的字符串做字面判定，再用 ``openat(O_NOFOLLOW)`` 逐级打开：
    记录目录或文件被换成软链时打开失败，因此「A 把 projects 指到 B 的目录」这条路
    走不通。

    ``offset`` 大于当前大小说明文件被重写/轮转过，此时从 0 重读并置
    ``reset=True``，让桌面丢掉该文件的旧解析结果。
    """
    raw = str(abs_path or "").strip()
    if not raw:
        raise FsError("path required", "bad_params")
    segments_list = _transcript_segments(agent)
    home = _operator_home_dir(
        Path(personal_root) if personal_root is not None else None,
        Path(home_dir) if home_dir is not None else None,
    )
    if home is None:
        raise FsError("operator home unavailable", "fs_path_forbidden")

    raw_path = Path(raw)
    if not raw_path.is_absolute():
        raise FsError("path must be absolute", "fs_path_invalid")

    matched: tuple[tuple[str, ...], tuple[str, ...]] | None = None
    for segments in segments_list:
        rel = _lexical_parts_under(raw_path, home.joinpath(*segments))
        if rel is None:
            continue
        if not rel or any(part in ("", ".", "..") for part in rel):
            break
        matched = (segments, rel)
        break
    if matched is None:
        raise FsError("path escapes agent transcripts root", "fs_path_escape")
    segments, rel = matched
    if not rel[-1].endswith(".jsonl"):
        raise FsError("not a transcript file", "fs_path_forbidden")

    try:
        parent_fd, name = open_operator_parent(
            home, (*segments, *rel), uid=None, gid=None, create=False
        )
    except FileNotFoundError:
        return None
    except OSError as e:
        raise FsError("path escapes agent transcripts root", "fs_path_escape") from e

    try:
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent_fd)
        except FileNotFoundError:
            return None
        except OSError as e:
            # O_NOFOLLOW 命中叶子软链：链接指向根外，按越界处理
            if e.errno == errno.ELOOP:
                raise FsError("path escapes agent transcripts root", "fs_path_escape") from e
            raise FsError("not a transcript file", "fs_path_forbidden") from e
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise FsError("not a transcript file", "fs_path_forbidden")
            size = st.st_size
            start = max(0, int(offset or 0))
            reset = start > size
            if reset:
                start = 0
            cap = max(64 * 1024, min(int(max_bytes or TRANSCRIPT_READ_MAX_BYTES), TRANSCRIPT_READ_MAX_BYTES))
            with os.fdopen(os.dup(fd), "rb") as fh:
                if start:
                    fh.seek(start)
                data = fh.read(cap)
        finally:
            os.close(fd)
    finally:
        os.close(parent_fd)

    end = start + len(data)
    if end < size:
        # 没读到文件尾：按最后一个换行截断，半行留给下一轮。
        cut = data.rfind(b"\n")
        data = data[: cut + 1] if cut >= 0 else b""
        end = start + len(data)
    return {
        "path": raw,
        "size": size,
        "mtimeMs": int(st.st_mtime * 1000),
        "offset": start,
        "nextOffset": end,
        "eof": end >= size,
        "reset": reset,
        # 记录文件本身可能夹带坏字节，单个坏字节不该让整次索引失败。
        "content": data.decode("utf-8", errors="replace"),
    }


def fs_write(
    root: Path,
    rel: str,
    content: str,
    *,
    encoding: str = "utf-8",
    expected_target_id: str | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    target = resolve_under(root, rel, personal_root=personal_root)
    if expected_target_id is not None and expected_target_id != _editor_target_id(target):
        raise FsError("file target changed; reload before saving", "fs_target_changed")
    if not rel or rel in (".", "/"):
        raise FsError("cannot write workspace root", "fs_path_invalid")
    if target.exists():
        _reject_special_file(target, op="write")
    data = content.encode(encoding) if isinstance(content, str) else content
    parts = _resolved_rel_parts(root, target)
    parent_fd, name = _open_parent_of(root, parts, uid=owner_uid, gid=owner_gid, create=True)
    try:
        try:
            write_operator_file(parent_fd, name, data, uid=owner_uid, gid=owner_gid, mode=0o644)
        except OSError as e:
            raise FsError(f"failed to write path: {rel}", "fs_write_failed") from e
    finally:
        os.close(parent_fd)
    return {"path": rel, "size": len(data), "written": True}


def fs_write_bytes(
    root: Path,
    rel: str,
    data: bytes,
    *,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    """Write raw bytes (binary upload path)."""
    target = resolve_under(root, rel, personal_root=personal_root)
    if not rel or rel in (".", "/"):
        raise FsError("cannot write workspace root", "fs_path_invalid")
    if not isinstance(data, (bytes, bytearray)):
        raise FsError("content must be bytes", "fs_bad_content")
    if target.exists():
        _reject_special_file(target, op="write")
    blob = bytes(data)
    parts = _resolved_rel_parts(root, target)
    parent_fd, name = _open_parent_of(root, parts, uid=owner_uid, gid=owner_gid, create=True)
    try:
        try:
            write_operator_file(parent_fd, name, blob, uid=owner_uid, gid=owner_gid, mode=0o644)
        except OSError as e:
            raise FsError(f"failed to write path: {rel}", "fs_write_failed") from e
    finally:
        os.close(parent_fd)
    return {"path": rel, "size": len(blob), "written": True}


# 上传落盘的临时文件前缀：同目录 ``.upload-<uuid>.tmp``，崩溃后可按前缀辨认清理。
UPLOAD_TMP_PREFIX = ".upload-"


async def fs_stream_to_file(
    root: Path,
    rel: str,
    chunks: Any,
    *,
    personal_root: Path | str | None = None,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
) -> int:
    """把 async 字节块迭代器流式落盘到 ``root/rel``，原子落位（B2）。

    旧路径把整个上传攒成 list + ``join``、``fs_write_bytes`` 内部再拷贝一次，
    峰值 ≈ 2× 上限（默认 500MB）。这里改为：同目录临时文件逐块写 →
    ``flush + os.fsync`` → 显式 chown/chmod（mode 0o644，与
    :func:`fs_write_bytes` 一致）→ 原子落位。临时文件建在目标同目录，任何一步
    失败（超限/断连/磁盘满/取消）都在 ``finally`` 清理临时文件，原目标文件保持不变。

    目录打开沿用 ``openat(O_NOFOLLOW)`` 逐级锚定：调用方给的 ``rel`` 先按路径规则
    解析、验过在 ``root`` 内，再用解析后的分量逐级打开；解压/写入的任何一步都不会
    顺着 operator 中途换上的软链写到个人根之外。

    ``chunks`` 是 ``async for chunk in ...`` 的字节块迭代器，禁止一次读全。
    返回写入字节数。所有磁盘操作都走 ``asyncio.to_thread``：慢盘上的 write/fsync
    留在事件循环上会冻住节点上所有人的会话流。
    """
    target = resolve_under(root, rel, personal_root=personal_root)
    if not rel or rel in (".", "/"):
        raise FsError("cannot write workspace root", "fs_path_invalid")
    if target.exists():
        _reject_special_file(target, op="write")
    parts = _resolved_rel_parts(root, target)
    parent_fd, name = await asyncio.to_thread(
        _open_parent_of, root, parts, uid=owner_uid, gid=owner_gid, create=True
    )
    tmp_name = f"{UPLOAD_TMP_PREFIX}{uuid.uuid4().hex}.tmp"
    fd = -1

    def prepare() -> int:
        return os.open(
            tmp_name,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o600,
            dir_fd=parent_fd,
        )

    def write_all(data: bytes) -> None:
        view = memoryview(data)
        while view:
            view = view[os.write(fd, view):]

    def seal() -> None:
        os.fsync(fd)
        chown_fd_to_operator(fd, uid=owner_uid, gid=owner_gid, mode=0o644)
        if owner_uid is None or owner_gid is None:
            os.fchmod(fd, 0o644)
        os.close(fd)
        # 临时文件与最终文件同目录，rename 原子落位；目标是软链时替换的是链接本身。
        os.rename(tmp_name, name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)

    def discard() -> None:
        nonlocal fd
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
            fd = -1
        try:
            os.unlink(tmp_name, dir_fd=parent_fd)
        except FileNotFoundError:
            pass
        try:
            os.close(parent_fd)
        except OSError:
            pass

    total = 0
    try:
        fd = await asyncio.to_thread(prepare)
        async for chunk in chunks:
            await asyncio.to_thread(write_all, chunk)
            total += len(chunk)
        await asyncio.to_thread(seal)
        fd = -1
        return total
    finally:
        await asyncio.to_thread(discard)


def fs_mkdir(
    root: Path,
    rel: str,
    *,
    owner_uid: int | None = None,
    owner_gid: int | None = None,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    target = resolve_under(root, rel, personal_root=personal_root)
    if not rel or rel in (".",):
        raise FsError("invalid mkdir path", "fs_path_invalid")
    parts = _resolved_rel_parts(root, target)
    try:
        fd = open_operator_dir(
            root.resolve(), parts, uid=owner_uid, gid=owner_gid, mode=0o755, create=True
        )
    except OSError as e:
        raise FsError(f"cannot create directory: {rel}", "fs_path_escape") from e
    try:
        chown_fd_to_operator(fd, uid=owner_uid, gid=owner_gid, mode=0o755)
    finally:
        os.close(fd)
    return {"path": rel, "created": True}


def fs_rename(
    root: Path,
    from_rel: str,
    to_rel: str,
    *,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    """Rename or move one workspace entry without overwriting another entry."""
    source = resolve_under(root, from_rel, personal_root=personal_root)
    target = resolve_under(root, to_rel, personal_root=personal_root)
    resolved_root = root.resolve()
    if source == resolved_root or target == resolved_root:
        raise FsError("cannot rename workspace root", "fs_path_invalid")
    src_fd, src_name = _open_parent_of(
        root, _resolved_rel_parts(root, source), uid=None, gid=None, create=False
    )
    try:
        try:
            src_stat = os.stat(src_name, dir_fd=src_fd, follow_symlinks=False)
        except FileNotFoundError as e:
            raise FsError("source path not found", "fs_not_found") from e
        if not (stat.S_ISREG(src_stat.st_mode) or stat.S_ISDIR(src_stat.st_mode) or stat.S_ISLNK(src_stat.st_mode)):
            raise FsError("special files are not allowed (rename)", "fs_special_file")
        try:
            dst_fd, dst_name = _open_parent_of(
                root, _resolved_rel_parts(root, target), uid=None, gid=None, create=False
            )
        except FsError:
            # 目标父目录不存在 / 不是目录：保持与旧实现一致的错误码。
            raise FsError("target parent not found", "fs_not_found")
        try:
            try:
                os.stat(dst_name, dir_fd=dst_fd, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise FsError("target path already exists", "fs_target_exists")
            try:
                rename_operator_entry(src_fd, src_name, dst_fd, dst_name)
            except OSError as e:
                raise FsError("failed to rename path", "fs_rename_failed") from e
            try:
                new_stat = os.stat(dst_name, dir_fd=dst_fd, follow_symlinks=False)
            except OSError as e:
                raise FsError("failed to rename path", "fs_rename_failed") from e
        finally:
            os.close(dst_fd)
    finally:
        os.close(src_fd)
    is_dir = stat.S_ISDIR(new_stat.st_mode)
    return {
        "path": to_rel,
        "type": "dir" if is_dir else "file",
        "size": 0 if is_dir else int(new_stat.st_size),
        "mtime": int(new_stat.st_mtime),
        "renamed": True,
    }


def fs_delete(
    root: Path,
    rel: str,
    *,
    personal_root: Path | str | None = None,
) -> dict[str, Any]:
    target = resolve_under(root, rel, personal_root=personal_root)
    if target == root.resolve():
        raise FsError("cannot delete workspace root", "fs_path_invalid")
    # 删除按调用方给的名字定位，不用解析后的目标：``rel`` 是软链时删链接本身，
    # 不能把链接指向的真实目录整棵删掉。
    clean = PurePosixPath(rel.replace("\\", "/").strip().strip("/"))
    parts = tuple(p for p in clean.parts if p not in ("", "."))
    if not parts or any(p == ".." for p in parts):
        raise FsError("path not found", "fs_not_found")
    parent_fd, name = _open_parent_of(root, parts, uid=None, gid=None, create=False)
    try:
        try:
            st = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        except FileNotFoundError as e:
            raise FsError("path not found", "fs_not_found") from e
        if not (stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode)):
            raise FsError("special files are not allowed (delete)", "fs_special_file")
        try:
            remove_operator_entry(parent_fd, name)
        except OSError as e:
            raise FsError("failed to delete path", "fs_delete_failed") from e
    finally:
        os.close(parent_fd)
    return {"path": rel, "deleted": True}


# ── kwork_ssh: per-operator SSH host inventory ───────────────────────────

SSH_HOSTS_FILE = "hosts.json"




@contextlib.contextmanager
def ssh_dir_fd(ssh_dir: Path, *, create: bool = False, uid: int | None = None, gid: int | None = None):
    """``~/.ssh`` 的目录 fd：从 personal root 起逐级 ``O_NOFOLLOW`` 打开（``home`` 不替它建，``.ssh`` 按需建成
    0700）。operator 能把自己家里任何一级换成软链，节点以 root 读写这里时按名字在 fd 上操作，不会被带出去。
    还没有 ``.ssh`` 且 ``create`` 为假时给 ``None``。"""
    ssh_dir = Path(ssh_dir)
    home, root = ssh_dir.parent, ssh_dir.parent.parent
    try:
        home_fd = open_operator_dir(root, (home.name,), uid=uid, gid=gid, create=False)
    except FileNotFoundError:
        if create:
            raise FsError("home is not provisioned yet", "fs_not_found") from None
        yield None
        return
    except OSError as e:
        raise FsError("~/.ssh is not a safe directory", "fs_path_escape") from e
    try:
        try:
            fd = open_operator_dir(home_fd, (ssh_dir.name,), uid=uid, gid=gid, mode=0o700, create=create)
        except FileNotFoundError:
            yield None
            return
        except OSError as e:
            raise FsError("~/.ssh is not a safe directory", "fs_path_escape") from e
        try:
            yield fd
        finally:
            os.close(fd)
    finally:
        os.close(home_fd)


def _load_ssh_hosts(fd: int | None) -> list[dict[str, Any]]:
    raw = read_operator_file(fd, SSH_HOSTS_FILE) if fd is not None else None
    if raw is None:
        return []
    try:
        data = json_codec.loads(raw.decode("utf-8", errors="replace"))
    except ValueError:
        return []
    if not isinstance(data, list):
        return []
    return [h for h in data if isinstance(h, dict) and h.get("id")]


def _save_ssh_hosts(fd: int, hosts: list[dict[str, Any]], *, uid: int | None = None, gid: int | None = None) -> None:
    replace_operator_file(fd, SSH_HOSTS_FILE, json.dumps(hosts, ensure_ascii=False, indent=2).encode("utf-8"),
                          uid=uid, gid=gid, mode=0o600)


def _ssh_secret_filename(host_id: str) -> str:
    """Map a display alias to a filesystem-safe secret filename."""
    digest = hashlib.sha1(host_id.encode("utf-8")).hexdigest()[:16]
    return f"id-{digest}"


def _keys_fd(fd: int, *, create: bool, uid: int | None = None, gid: int | None = None) -> int | None:
    try:
        return open_operator_dir(fd, (SSH_KEYS_DIR,), uid=uid, gid=gid, mode=0o700, create=create)
    except FileNotFoundError:
        return None
    except OSError as e:
        raise FsError("~/.ssh/keys is not a safe directory", "fs_path_escape") from e


def _read_ssh_secret(fd: int | None, host_id: str) -> str:
    keys = _keys_fd(fd, create=False) if fd is not None else None
    if keys is None:
        return ""
    try:
        raw = read_operator_file(keys, _ssh_secret_filename(host_id))
    finally:
        os.close(keys)
    return raw.decode("utf-8") if raw is not None else ""


def _drop_ssh_secret(fd: int, *names: str) -> None:
    try:
        keys = _keys_fd(fd, create=False)
    except FsError:  # keys/ 被换成软链：不删，也不顺着链接删到别处
        return
    if keys is None:
        return
    try:
        for name in names:
            try:
                os.unlink(name, dir_fd=keys)  # 按名字在 keys 的 fd 上删，软链也只删链接本身
            except OSError:
                pass
    finally:
        os.close(keys)


def _write_ssh_secret(
    fd: int,
    host_id: str,
    secret: str,
    *,
    uid: int | None = None,
    gid: int | None = None,
) -> None:
    """Write a per-host secret (private key OR password) to keys/<safe-id>.

    The filename is a hash of the alias, so Chinese / punctuation aliases are
    allowed while the secret file stays filesystem-safe. ``hosts.json`` never
    contains the secret material.
    """
    if not secret:
        return
    keys = _keys_fd(fd, create=True, uid=uid, gid=gid)
    assert keys is not None
    try:
        replace_operator_file(keys, _ssh_secret_filename(host_id), secret.encode("utf-8"), uid=uid, gid=gid, mode=0o600)
    finally:
        os.close(keys)


def read_ssh_host_secret(ssh_dir: Path, host_id: str) -> str:
    """一台主机存着的密钥 / 密码；没有就是空串。"""
    with ssh_dir_fd(ssh_dir) as fd:
        return _read_ssh_secret(fd, host_id)


def _validate_ssh_host(host_id: str, host: str, port: int, user: str) -> None:
    alias = (host_id or "").strip()
    if not alias or re.search(r"[\s*?!]", alias) or len(alias) > 64:  # 和桌面端的别名规则一致
        raise FsError("invalid host id", "ssh_bad_id")
    if not host or not host.strip():
        raise FsError("host required", "ssh_bad_host")
    if user and not user.strip():
        raise FsError("invalid user", "ssh_bad_user")
    if not (1 <= int(port or 22) <= 65535):
        raise FsError("invalid port", "ssh_bad_port")


def _is_valid_auth(auth: str, secret: str) -> bool:
    """Validate a host entry's auth+secret before persisting."""
    if auth == "key":
        return bool(secret and secret.strip())
    if auth == "password":
        return bool(secret and secret.strip())
    return False


def _ssh_project_basename(directory: str) -> str:
    """Default sidebar label: last segment of the remote path."""
    cleaned = str(directory or "").strip().rstrip("/") or "/"
    if cleaned == "/":
        return "/"
    return cleaned.rsplit("/", 1)[-1] or "/"


def _host_projects(h: dict[str, Any]) -> list[dict[str, str]]:
    """Directories on this host the user opened as sidebar projects."""
    raw = h.get("projects")
    if not isinstance(raw, list):
        return []
    out: list[dict[str, str]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        directory = str(item.get("dir") or "").strip()
        if not directory.startswith("/"):
            continue
        name = str(item.get("name") or "").strip()
        if not name or name == directory:
            name = _ssh_project_basename(directory)
        out.append({"dir": directory, "name": name})
    return out


def _host_brief(h: dict[str, Any]) -> dict[str, Any]:
    """Public view of a host: metadata + auth method, never secrets."""
    return {
        "id": h.get("id"),
        "host": h.get("host"),
        "port": int(h.get("port") or 22),
        "user": h.get("user"),
        "auth": h.get("auth") or "key",
        "projects": _host_projects(h),
    }


def _require_host(hosts: list[dict[str, Any]], host_id: str) -> dict[str, Any]:
    entry = next((h for h in hosts if h.get("id") == host_id), None)
    if entry is None:
        raise FsError("host not found", "ssh_host_not_found")
    return entry


def add_ssh_project(
    ssh_dir: Path,
    *,
    host_id: str,
    directory: str,
    name: str = "",
    uid: int | None = None,
    gid: int | None = None,
) -> dict[str, Any]:
    """Open a directory on a configured host as a sidebar project."""
    directory = str(directory or "").strip().rstrip("/") or "/"
    if not directory.startswith("/"):
        raise FsError("project dir must be an absolute path", "bad_params")
    with ssh_dir_fd(ssh_dir) as fd:
        hosts = _load_ssh_hosts(fd)
        entry = _require_host(hosts, host_id)
        projects = _host_projects(entry)
        if any(p["dir"] == directory for p in projects):
            raise FsError("project already exists for this directory", "ssh_duplicate_project")
        projects.append({"dir": directory, "name": (name or "").strip() or _ssh_project_basename(directory)})
        entry["projects"] = projects
        _save_ssh_hosts(fd, hosts, uid=uid, gid=gid)
    return {"host": host_id, "dir": directory, "name": projects[-1]["name"]}


def remove_ssh_project(
    ssh_dir: Path,
    *,
    host_id: str,
    directory: str,
    uid: int | None = None,
    gid: int | None = None,
) -> dict[str, Any]:
    directory = str(directory or "").strip().rstrip("/") or "/"
    with ssh_dir_fd(ssh_dir) as fd:
        hosts = _load_ssh_hosts(fd)
        entry = _require_host(hosts, host_id)
        projects = [p for p in _host_projects(entry) if p["dir"] != directory]
        entry["projects"] = projects
        _save_ssh_hosts(fd, hosts, uid=uid, gid=gid)
    return {"host": host_id, "dir": directory, "removed": True}


def list_ssh_hosts(ssh_dir: Path) -> list[dict[str, Any]]:
    """Return host metadata only (never secret content)."""
    with ssh_dir_fd(ssh_dir) as fd:
        hosts = _load_ssh_hosts(fd)
    return [_host_brief(h) for h in hosts]


def get_ssh_host_secret(ssh_dir: Path, *, id: str) -> dict[str, Any]:
    """Return one host plus its saved secret for the edit form."""
    with ssh_dir_fd(ssh_dir) as fd:
        host = next((_host_brief(h) for h in _load_ssh_hosts(fd) if h["id"] == id), None)
        if host is None:
            raise FsError("host not found", "ssh_not_found")
        return {**host, "secret": _read_ssh_secret(fd, id)}


def add_ssh_host(
    ssh_dir: Path,
    *,
    id: str,
    host: str,
    port: int,
    user: str,
    auth: str,
    secret: str,
    login_shell: str | None = None,
    uid: int | None = None,
    gid: int | None = None,
) -> dict[str, Any]:
    _validate_ssh_host(id, host, port, user)
    if not _is_valid_auth(auth, secret):
        raise FsError("secret required for chosen auth method", "ssh_missing_secret")
    with ssh_dir_fd(ssh_dir, create=True, uid=uid, gid=gid) as fd:
        hosts = _load_ssh_hosts(fd)
        if any(h["id"] == id for h in hosts):
            raise FsError("host id already exists", "ssh_duplicate_id")
        _write_ssh_secret(fd, id, secret, uid=uid, gid=gid)
        entry = {
            "id": id,
            "host": host.strip(),
            "port": int(port or 22),
            "user": user.strip(),
            "auth": auth or "key",
        }
        if login_shell:
            entry["loginShell"] = login_shell
        hosts.append(entry)
        _save_ssh_hosts(fd, hosts, uid=uid, gid=gid)
    return {"id": id, "added": True}


def update_ssh_host(
    ssh_dir: Path,
    *,
    id: str,
    host: str,
    port: int,
    user: str,
    auth: str,
    secret: str,
    new_id: str | None = None,
    login_shell: str | None = None,
    uid: int | None = None,
    gid: int | None = None,
) -> dict[str, Any]:
    next_id = (new_id or id).strip()
    _validate_ssh_host(next_id, host, port, user)
    with ssh_dir_fd(ssh_dir) as fd:
        hosts = _load_ssh_hosts(fd)
        target = next((h for h in hosts if h["id"] == id), None)
        if target is None or fd is None:
            raise FsError("host not found", "ssh_not_found")
        if next_id != id and any(h["id"] == next_id for h in hosts):
            raise FsError("host id already exists", "ssh_duplicate_id")
        if secret and secret.strip():
            if not _is_valid_auth(auth, secret):
                raise FsError("secret required for chosen auth method", "ssh_missing_secret")
            _write_ssh_secret(fd, next_id, secret, uid=uid, gid=gid)
            if next_id != id:
                _drop_ssh_secret(fd, _ssh_secret_filename(id))
        elif next_id != id:
            secret_text = _read_ssh_secret(fd, id)
            if secret_text:
                _write_ssh_secret(fd, next_id, secret_text, uid=uid, gid=gid)
            _drop_ssh_secret(fd, _ssh_secret_filename(id))
        target["id"] = next_id
        target["host"] = host.strip()
        target["port"] = int(port or 22)
        target["user"] = user.strip()
        target["auth"] = auth or target.get("auth") or "key"
        if login_shell:
            target["loginShell"] = login_shell
        _save_ssh_hosts(fd, hosts, uid=uid, gid=gid)
    return {"id": next_id, "updated": True}


def remove_ssh_host(
    ssh_dir: Path,
    *,
    id: str,
    uid: int | None = None,
    gid: int | None = None,
) -> dict[str, Any]:
    """Delete a host by id. Idempotent: an absent host is not an error.

    The row the user just clicked on may already be gone — the list they saw
    was a stale render, or the delete went out twice (removal first tears down
    the remote file-service, which is slow enough to invite a second click).
    Treating that as failure reports an error for work that already succeeded.
    """
    with ssh_dir_fd(ssh_dir) as fd:
        if fd is None:
            return {"id": id, "removed": False}
        hosts = _load_ssh_hosts(fd)
        remaining = [h for h in hosts if h["id"] != id]
        removed = len(remaining) != len(hosts)
        if removed:
            _save_ssh_hosts(fd, remaining, uid=uid, gid=gid)
        # 旧版按原始 id 命名的密钥也删；id 来自客户端，只在是单个普通文件名时才当名字用
        names = [_ssh_secret_filename(id)]
        if id not in ("", ".", "..") and "/" not in id and "\\" not in id:
            names.append(id)
        _drop_ssh_secret(fd, *names)
    return {"id": id, "removed": removed}
