"""Export independent conversation workspaces and safe registered history.

The command/anchor must come from the control plane. Every resource forks into
an operator-owned workspace; SSH keeps its connection configuration while only
the Server scratch files are exported. Git exports the selected savepoint and
non-git sources report ``file_state='current'``.
"""
from __future__ import annotations

import os
import re
import stat
import tempfile
from collections.abc import Callable
from pathlib import Path, PurePosixPath
from typing import Any

from awb_node.git import savepoints


class ForkWorkspaceError(RuntimeError):
    def __init__(self, message: str, reason: str = "file_rewind_unavailable") -> None:
        super().__init__(f"{reason}: {message}")
        self.reason = self.code = reason


_MAX_FILE_BYTES = 64 * 1024 * 1024
_MAX_TOTAL_BYTES = 512 * 1024 * 1024


class _Budget:
    def __init__(self) -> None:
        self.total = 0

    def check_file(self, size: int) -> None:
        if size < 0 or size > _MAX_FILE_BYTES or self.total + size > _MAX_TOTAL_BYTES:
            raise ForkWorkspaceError("fork workspace exceeds the file or total size limit", "fork_workspace_too_large")

    def consume(self, size: int, file_size: int) -> None:
        if file_size > _MAX_FILE_BYTES or self.total + size > _MAX_TOTAL_BYTES:
            raise ForkWorkspaceError("fork workspace exceeds the file or total size limit", "fork_workspace_too_large")
        self.total += size


# These are operator state/credentials, never conversation fork artifacts.
_PRIVATE_NAMES = frozenset({
    ".git", ".ssh", ".aws", ".azure", ".gnupg", ".kube", ".claude", ".codex",
    ".agents", ".kwork", "state", "credentials", "credentials.json", "auth.json",
    ".npmrc", ".pypirc", ".netrc", "id_rsa", "id_ed25519", "id_ecdsa",
})


def _private(parts: tuple[str, ...]) -> bool:
    return any(p.lower() in _PRIVATE_NAMES or p.lower() == ".env" or
               p.lower().startswith(".env.") or p.lower().endswith((".pem", ".key"))
               for p in parts)


def _snapshot_entries(raw: bytes) -> list[tuple[tuple[str, ...], str, int]]:
    """Parse ls-tree, rejecting links/gitlinks and traversal before any writes."""
    entries = []
    seen: set[str] = set()
    for record in raw.split(b"\0"):
        if not record:
            continue
        try:
            metadata, name = record.split(b"\t", 1)
            mode, kind, oid = metadata.decode("ascii").split()
            path = name.decode("utf-8", "strict")
        except (ValueError, UnicodeError) as error:
            raise ForkWorkspaceError("invalid snapshot tree") from error
        parts = tuple(path.split("/"))
        if (not parts or any(p in ("", ".", "..") or "\\" in p or ":" in p or
                             any(ord(c) < 32 for c in p) for p in parts) or
                PurePosixPath(path).is_absolute() or not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", oid)):
            raise ForkWorkspaceError("unsafe snapshot path")
        if _private(parts):
            continue
        if mode not in ("100644", "100755") or kind != "blob":
            raise ForkWorkspaceError("snapshot contains a symlink or unsupported entry")
        key = path.casefold()
        if key in seen:
            raise ForkWorkspaceError("snapshot contains conflicting paths")
        seen.add(key)
        entries.append((parts, oid, 0o755 if mode == "100755" else 0o644))
    return entries


def _registered_snapshot(source: Path, op: Any, payload: dict[str, Any],
                         command: dict[str, Any]) -> list[tuple[tuple[str, ...], str, int]]:
    anchor = command.get("anchor") or {}
    snapshot = anchor.get("file_snapshot")
    sid = "team-chat-" + str(payload.get("chat_id") or "")
    if (not isinstance(snapshot, dict) or snapshot.get("session_id") != sid or
            not snapshot.get("run_id") or snapshot.get("run_id") != anchor.get("run_id") or
            not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", str(snapshot.get("commit") or ""))):
        raise ForkWorkspaceError("file snapshot does not belong to the chat anchor", "invalid_anchor")
    registered = savepoints.list_savepoints(source, op, sid)
    if not any(row.get("commit") == snapshot["commit"] and
               row.get("anchor") == snapshot.get("anchor_id", snapshot["run_id"]) for row in registered):
        raise ForkWorkspaceError("file snapshot is not registered for this chat", "invalid_anchor")
    raw = savepoints._run_ok(source, ["ls-tree", "-rz", "--full-tree", snapshot["commit"]], op=op)
    return _snapshot_entries(raw)


def _identity(op: Any) -> tuple[int, int]:
    # No privileged fallback: Windows tests exercise the parser/git reader with
    # mocks; the fd/ownership boundary itself must be verified on real POSIX.
    if os.name != "posix" or op.unix_uid is None or op.unix_gid is None:
        raise ForkWorkspaceError("scratch fork requires a POSIX operator identity")
    from awb_common.isolation import operator_identity

    ident = operator_identity(op)
    return int(ident.unix_uid), int(ident.unix_gid)


def _open_absolute(path: Path) -> int:
    if not path.is_absolute() or ".." in path.parts:
        raise ForkWorkspaceError("workspace path must be absolute")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(path.anchor, flags)
    try:
        for part in path.parts[1:]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def _owned(info: os.stat_result, uid: int, gid: int) -> None:
    if (info.st_uid, info.st_gid) != (uid, gid):
        raise ForkWorkspaceError("workspace entry has a foreign owner")


def _write_file(parent: int, name: str, chunks: Any, mode: int, uid: int, gid: int) -> None:
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=parent)
    try:
        os.fchown(fd, uid, gid)
        os.fchmod(fd, mode)
        for chunk in chunks:
            view = memoryview(chunk)
            while view:
                view = view[os.write(fd, view):]
    finally:
        os.close(fd)


def _mkdir(parent: int, name: str, uid: int, gid: int) -> int:
    # O_EXCL leaf files and fd traversal prevent following concurrent links.
    try:
        os.mkdir(name, 0o700, dir_fd=parent)
    except FileExistsError:
        pass
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        _owned(os.fstat(fd), uid, gid)
    except ForkWorkspaceError:
        # A new directory is root-owned until explicitly handed to the operator.
        os.close(fd)
        raise
    return fd


def _new_dir(parent: int, name: str, uid: int, gid: int) -> int:
    os.mkdir(name, 0o700, dir_fd=parent)
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        info = os.fstat(fd)
        if info.st_uid not in (os.geteuid(), uid):
            raise ForkWorkspaceError("new target directory has a foreign owner")
        os.fchown(fd, uid, gid)
        os.fchmod(fd, 0o700)
        return fd
    except BaseException:
        os.close(fd)
        raise


def _copy_current(source_fd: int, target_fd: int, uid: int, gid: int,
                  budget: _Budget | None = None) -> None:
    budget = budget if budget is not None else _Budget()
    for name in os.listdir(source_fd):
        if _private((name,)):
            continue
        info = os.stat(name, dir_fd=source_fd, follow_symlinks=False)
        _owned(info, uid, gid)
        if stat.S_ISDIR(info.st_mode):
            src = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=source_fd)
            try:
                _owned(os.fstat(src), uid, gid)
                dst = _new_dir(target_fd, name, uid, gid)
                try:
                    _copy_current(src, dst, uid, gid, budget)
                finally:
                    os.close(dst)
            finally:
                os.close(src)
        elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            src = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source_fd)
            try:
                actual = os.fstat(src)
                _owned(actual, uid, gid)
                if not stat.S_ISREG(actual.st_mode) or actual.st_nlink != 1:
                    raise ForkWorkspaceError("source file changed or is hardlinked")
                budget.check_file(actual.st_size)

                def chunks():
                    copied = 0
                    while chunk := os.read(src, 1024 * 1024):
                        copied += len(chunk)
                        budget.consume(len(chunk), copied)
                        yield chunk

                _write_file(target_fd, name, chunks(), 0o755 if actual.st_mode & 0o111 else 0o644, uid, gid)
            finally:
                os.close(src)
        else:
            raise ForkWorkspaceError("source contains a symlink, hardlink or special file")


def _export_snapshot(source: Path, op: Any, target_fd: int,
                     entries: list[tuple[tuple[str, ...], str, int]], uid: int, gid: int) -> None:
    budget = _Budget()
    for parts, oid, mode in entries:
        try:
            size = int(savepoints._run_ok(source, ["cat-file", "-s", oid], op=op))
        except ValueError as error:
            raise ForkWorkspaceError("invalid snapshot blob size") from error
        budget.check_file(size)
        parent = os.dup(target_fd)
        try:
            for part in parts[:-1]:
                try:
                    child = _new_dir(parent, part, uid, gid)
                except FileExistsError:
                    child = _mkdir(parent, part, uid, gid)
                os.close(parent)
                parent = child
            data = savepoints._run_ok(source, ["cat-file", "blob", oid], op=op)
            budget.consume(len(data), len(data))
            if len(data) != size:
                raise ForkWorkspaceError("snapshot blob size mismatch")
            _write_file(parent, parts[-1], (data,), mode, uid, gid)
        finally:
            os.close(parent)


def inherit_snapshots(source: Path, target: Path, op: Any, payload: dict, command: dict) -> list[dict]:
    """Import only CP-selected registered snapshots and register target-owned trees."""
    snapshots = command.get("history_snapshots") or []
    if not snapshots:
        return []
    source_sid = "team-chat-" + payload["chat_id"]
    target_sid = "team-chat-" + command["target_chat_id"]
    registered = savepoints.list_savepoints(source, op, source_sid)
    trusted = []
    for snapshot in snapshots:
        anchor_id = snapshot.get("anchor_id", snapshot.get("run_id"))
        match = next((r for r in registered if r.get("commit") == snapshot.get("commit") and
                      r.get("anchor") == anchor_id), None)
        if snapshot.get("session_id") != source_sid or match is None:
            raise ForkWorkspaceError("inherited snapshot is not registered for source chat", "invalid_anchor")
        entries = _snapshot_entries(savepoints._run_ok(source, ["ls-tree", "-rz", "--full-tree", snapshot["commit"]], op=op))
        trusted.append((snapshot, match, entries))
    same_repo = source.resolve() == target.resolve()
    if not same_repo:
        savepoints._run_ok(target, ["init", "--quiet"], op=op)
        # Import only safe blobs, never a source commit/tree that could carry
        # credentials or operator configuration hidden by the export filter.
        objects = sorted({oid for _, _, entries in trusted for _, oid, _ in entries})
        if objects:
            pack = savepoints._run_ok(source, ["pack-objects", "--stdout"], op=op,
                                      stdin=("\n".join(objects) + "\n").encode())
            savepoints._run_ok(target, ["index-pack", "--stdin"], op=op, stdin=pack)
    copied = []
    for snapshot, match, entries in trusted:
        source_commit = snapshot["commit"]
        if not same_repo:
            fd, index_path = tempfile.mkstemp(prefix="fork-index-", dir=str(savepoints._state_dir(op, target)))
            os.close(fd)
            os.unlink(index_path)
            try:
                env = {"GIT_INDEX_FILE": index_path}
                savepoints._run_ok(target, ["read-tree", "--empty"], op=op, extra_env=env)
                records = b"".join(f"{stat.S_IFREG | mode:o} {oid}\t{'/'.join(parts)}".encode() + b"\0"
                                   for parts, oid, mode in entries)
                savepoints._run_ok(target, ["update-index", "-z", "--index-info"], op=op,
                                   extra_env=env, stdin=records)
                tree = savepoints._run_ok(target, ["write-tree"], op=op, extra_env=env).decode().strip()
                source_commit = savepoints._run_ok(target, ["commit-tree", tree], op=op,
                                                   stdin=b"Fork workspace tree\n").decode().strip()
            finally:
                Path(index_path).unlink(missing_ok=True)
        new = savepoints.register_snapshot(target, op, session_id=target_sid,
            source_commit=source_commit, kind=match["kind"],
            anchor=snapshot.get("anchor_id", snapshot["run_id"]))
        copied.append({"source": snapshot, "target": {**snapshot, "session_id": target_sid, "commit": new["commit"]}})
    return copied


def prepare_fork_workspace(*, op: Any, payload: dict[str, Any], command: dict[str, Any],
                           source_prepared: dict[str, Any],
                           prepare_workspace: Callable[[Any, dict[str, Any]], dict[str, Any]]) -> dict[str, Any]:
    """Return target ``cwd/workspace/file_state`` for a trusted CP fork command.

    Existing nonempty targets are refused, including retries after partial export;
    no cleanup ever deletes a target's existing data. ``workspace_spec`` is the
    persisted dispatch override for the target conversation.
    """
    spec = payload.get("workspace") or {}
    kind = spec.get("type") or "scratch"
    if kind not in ("scratch", "git", "shared", "ssh"):
        raise ForkWorkspaceError("unsupported fork resource")
    target_id = command.get("target_chat_id")
    if (not isinstance(target_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", target_id) or
            target_id == payload.get("chat_id")):
        raise ForkWorkspaceError("invalid fork target chat", "invalid_anchor")
    uid, gid = _identity(op)
    root = Path(op.personal_root) / "workspaces"
    source = Path(source_prepared["cwd"])
    name = "team-chat-" + target_id[-12:]
    target = root / name
    try:
        relative = source.relative_to(root)
    except ValueError as error:
        raise ForkWorkspaceError("source must belong to the operator workspaces") from error
    if (not relative.parts or any(part in (".", "..") for part in relative.parts) or
            _private(relative.parts) or source == target or target in source.parents):
        raise ForkWorkspaceError("source must be a separate operator workspace")
    root_fd = _open_absolute(root)
    source_fd = target_fd = None
    try:
        _owned(os.fstat(root_fd), uid, gid)
        source_fd = os.dup(root_fd)
        for part in relative.parts:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=source_fd)
            os.close(source_fd)
            source_fd = child
            _owned(os.fstat(source_fd), uid, gid)
        anchor = command.get("anchor") or {}
        entries = None
        if anchor.get("file_snapshot") is not None:
            entries = _registered_snapshot(source, op, payload, command)
        else:
            try:
                savepoints._ensure_ready(source, op)
            except savepoints.SavepointError as error:
                if error.code != "not_a_git_repo":
                    raise
            else:
                raise ForkWorkspaceError("git fork has no selected file snapshot")
        # Check before invoking the injected preparer as well as after it.
        try:
            existing = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
        except FileNotFoundError:
            pass
        else:
            try:
                _owned(os.fstat(existing), uid, gid)
                if os.listdir(existing):
                    raise ForkWorkspaceError("target workspace is not empty", "fork_workspace_not_empty")
            finally:
                os.close(existing)
        workspace_spec = {"type": "ssh" if kind == "ssh" else "scratch", "workspace": name}
        if spec.get("project_id"):
            workspace_spec["project_id"] = spec["project_id"]
        if kind == "ssh":
            workspace_spec["ssh"] = dict(spec.get("ssh") or {})
        target_payload = {**payload, "chat_id": target_id, "workspace": workspace_spec}
        resume = payload.get("resume") or {}
        resume_anchor = resume.get("resume_anchor") or {}
        if "workspace_spec" in resume_anchor:
            # The preparer prioritizes inherited workspace overrides. Replace
            # only that routing hint; native source-session context stays intact.
            target_payload["resume"] = {**resume, "resume_anchor": {
                **resume_anchor, "workspace_spec": workspace_spec}}
        prepared = prepare_workspace(op, target_payload)
        if (Path(prepared["cwd"]) != target or
                (kind != "ssh" and prepared.get("ssh")) or
                (kind == "ssh" and prepared.get("ssh") != workspace_spec["ssh"])):
            raise ForkWorkspaceError("prepared target does not match the assigned workspace")
        target_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
        _owned(os.fstat(target_fd), uid, gid)
        os.fchmod(target_fd, 0o700)
        if os.listdir(target_fd):
            raise ForkWorkspaceError("target workspace is not empty", "fork_workspace_not_empty")
        if entries is None:
            _copy_current(source_fd, target_fd, uid, gid)
        else:
            _export_snapshot(source, op, target_fd, entries, uid, gid)
        return {**prepared, "workspace_spec": workspace_spec,
                "file_state": "current" if entries is None else "snapshot"}
    except (OSError, savepoints.SavepointError) as error:
        raise ForkWorkspaceError(str(error)) from error
    finally:
        for fd in (target_fd, source_fd, root_fd):
            if fd is not None:
                os.close(fd)
