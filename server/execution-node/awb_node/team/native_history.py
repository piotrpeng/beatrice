"""Carry one control-plane-authorized engine transcript into a Team runtime."""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
from pathlib import Path
from collections.abc import Callable
from uuid import UUID, uuid4

from awb_common.ownership import open_operator_dir, open_operator_parent


def transfer(operator, engine: str, session_id: str, source_home: Path, source_cwd: Path,
             target_home: Path, target_cwd: Path, *, through_assistant: str | None = None, legacy: bool = False) -> bool:
    """Publish without replacing a transcript already continued in the destination."""
    try:
        if str(UUID(session_id)) != session_id:
            return False
    except (TypeError, ValueError):
        return False
    base = (".xdt-server", "v1", engine + "-home")
    if engine == "claude":
        roots = ("projects",)
        slug = re.sub("[^a-zA-Z0-9]", "-", str(source_cwd))
    elif engine == "codex":
        roots = ("sessions", "archived_sessions")
    else:
        raise ValueError("unknown engine")
    for name in roots:
        try:
            top = open_operator_dir(source_home, (*base, name), uid=None, gid=None, create=False)
        except FileNotFoundError:
            continue
        try:
            for rel, dirs, files, directory in os.fwalk(".", dir_fd=top, follow_symlinks=False):
                parts = Path(rel).parts
                if engine == "claude":
                    if not parts:
                        dirs[:] = [d for d in dirs if d == slug or (len(slug) > 200 and d.startswith(slug[:200]))]
                    else:
                        dirs.clear()
                    matches = [f for f in files if parts and f == session_id + ".jsonl"]
                else:
                    dirs[:] = [d for d in dirs if d.isdigit() and len(parts) < 3]
                    matches = [f for f in files if (len(parts) == 3 or (name == "archived_sessions" and not parts))
                               and f.startswith("rollout-")
                               and f.endswith("-" + session_id + ".jsonl")]
                for filename in matches:
                    dest = parts
                    if engine == "claude" and source_cwd != target_cwd:
                        key = re.sub("[^a-zA-Z0-9]", "-", str(target_cwd))
                        if len(key) > 200:
                            raise ValueError("cannot safely relocate Claude transcript to a long path")
                        dest = (key,)
                    target, leaf = open_operator_parent(target_home, (*base, name, *dest, filename),
                                                        uid=operator.unix_uid, gid=operator.unix_gid, mode=0o700)
                    try:
                        return _copy(operator, directory, filename, target, leaf, engine, session_id,
                                     source_cwd, through_assistant, legacy,
                                     lambda names: _copy_checkpoints(operator, source_home, target_home,
                                                                     base, session_id, names))
                    finally:
                        os.close(target)
        finally:
            os.close(top)
    return False


def _copy(operator, directory, filename, target, leaf, engine, session_id, cwd, through_assistant, legacy,
          copy_checkpoints: Callable[[set[str]], None]):
    already_present = _owned_file(target, leaf, operator.unix_uid)
    if already_present or already_present is None:
        # A pre-upgrade migration may have copied only the transcript. Validate
        # its source before backfilling the checkpoints, without rewriting it.
        if not (already_present and legacy and engine == "claude"):
            return already_present is True
    source = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    temp = ".transfer-" + uuid4().hex
    with os.fdopen(source, "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_uid != operator.unix_uid or before.st_nlink != 1:
            return False
        output = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=target)
        try:
            with os.fdopen(output, "wb") as sink:
                os.fchown(sink.fileno(), operator.unix_uid, operator.unix_gid)
                identity_seen = boundary_seen = False
                checkpoint_names: set[str] = set()
                for index, line in enumerate(stream):
                    if engine == "codex" and index == 0:
                        row = json.loads(line)
                        meta = row.get("payload") or {}
                        if (row.get("type") != "session_meta" or meta.get("id") != session_id
                                or (legacy and meta.get("cwd") != str(cwd))):
                            return False
                        identity_seen = True
                    elif engine == "claude" and (not identity_seen or legacy or through_assistant):
                        row = json.loads(line)
                        if row.get("sessionId") == session_id and row.get("cwd") == str(cwd):
                            identity_seen = True
                        if row.get("type") == "file-history-snapshot":
                            backups = (row.get("snapshot") or {}).get("trackedFileBackups") or {}
                            for backup in backups.values():
                                if isinstance(backup, dict) and _safe_name(backup.get("backupFileName")):
                                    checkpoint_names.add(backup["backupFileName"])
                        boundary_seen = bool(through_assistant and row.get("type") == "assistant"
                                             and row.get("uuid") == through_assistant)
                    sink.write(line)
                    if boundary_seen:
                        break
                after = os.fstat(stream.fileno())
                if (not identity_seen or (through_assistant and not boundary_seen)
                        or (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns)):
                    return False
                sink.flush()
                os.fsync(sink.fileno())
            if engine == "claude" and (legacy or through_assistant):
                copy_checkpoints(checkpoint_names)
            if already_present:
                return True
            return _publish(target, temp, leaf, operator.unix_uid)
        finally:
            os.unlink(temp, dir_fd=target)



def _safe_name(name) -> bool:
    return isinstance(name, str) and name not in ("", ".", "..") and "/" not in name and "\x00" not in name


def _owned_file(directory: int, name: str, uid: int) -> bool | None:
    try:
        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return False
    return True if stat.S_ISREG(info.st_mode) and info.st_uid == uid and info.st_nlink == 1 else None


def _publish(target: int, temporary: str, name: str, uid: int) -> bool:
    try:
        os.link(temporary, name, src_dir_fd=target, dst_dir_fd=target, follow_symlinks=False)
    except FileExistsError:
        return _owned_file(target, name, uid) is True
    return True


def _copy_checkpoints(operator, source_home, target_home, base, session_id, names: set[str]) -> None:
    if not names:
        return
    parts = (*base, "file-history", session_id)
    try:
        source = open_operator_dir(source_home, parts, uid=None, gid=None, create=False)
    except (FileNotFoundError, NotADirectoryError):
        return
    try:
        if os.fstat(source).st_uid != operator.unix_uid:
            return
        target = open_operator_dir(target_home, parts, uid=operator.unix_uid, gid=operator.unix_gid, mode=0o700)
        try:
            for name in sorted(names):
                _copy_checkpoint(operator, source, target, name)
        finally:
            os.close(target)
    finally:
        os.close(source)


def _copy_checkpoint(operator, source: int, target: int, name: str) -> None:
    if _owned_file(target, name, operator.unix_uid) is not False:
        return
    if _owned_file(source, name, operator.unix_uid) is not True:
        return
    try:
        file = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source)
    except OSError:
        return
    temporary = ".transfer-" + uuid4().hex
    with os.fdopen(file, "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_uid != operator.unix_uid or before.st_nlink != 1:
            return
        output = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=target)
        try:
            with os.fdopen(output, "wb") as sink:
                os.fchown(sink.fileno(), operator.unix_uid, operator.unix_gid)
                shutil.copyfileobj(stream, sink)
                after = os.fstat(stream.fileno())
                if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                    return
                sink.flush()
                os.fsync(sink.fileno())
            _publish(target, temporary, name, operator.unix_uid)
        finally:
            os.unlink(temporary, dir_fd=target)
