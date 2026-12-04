"""Read / write any path the operator itself can reach, *as* the operator.

``/fs/upload`` and ``/fs/download`` touch files as root and gate by path prefix
(one workspace, or the personal root read-only). The desktop's host transfer
tools need the agent's own reach instead: whatever the operator's shell could
``cat`` or ``cp``. So the bytes go through ``cat`` / ``mv`` inside the same
sandbox /cmd uses, as the operator's uid — the kernel and the mount table
decide, not a prefix check:

- ``home/`` and ``workspaces/`` are writable; ``state/`` is not mounted
- the ro OS runtime (``/usr``, a few ``/etc`` files) is readable
- ``/tmp`` and ``/var/tmp`` (outside the operator's own tree) are a tmpfs
  private to each sandbox, so nothing put there is ever seen by the agent —
  refused up front with a clear message
"""

from __future__ import annotations

import posixpath
import subprocess
from pathlib import Path
from typing import Any, Callable, Iterator

from awb_common.config import Settings
from awb_common.isolation import IsolationError, operator_identity, spawn_as_operator
from awb_common.store.types import Operator
from awb_node.session.operator_path import resolve_operator_path
from awb_node.session.proc_io import kill_process
from awb_node.session.term import build_term_env, discover_term_hide_paths
from awb_node.workspace import fs as fsmod

PRIVATE_TMP_ROOTS = ("/tmp", "/var/tmp")
CHUNK_BYTES = 256 * 1024
# 只有收尾（stat / mv）在等，正常毫秒级；卡住多半是文件系统出了问题。
FINISH_TIMEOUT_SEC = 60.0

# $1 = path. Header line `OK <size>` then the raw bytes.
GET_SCRIPT = r"""
f=$1
[ -e "$f" ] || { echo "not found or not accessible: $f" >&2; exit 10; }
[ -f "$f" ] || { echo "not a regular file: $f" >&2; exit 11; }
[ -r "$f" ] || { echo "permission denied: $f" >&2; exit 12; }
printf 'OK %s\n' "$(stat -c %s -- "$f")" || exit 13
exec cat -- "$f"
"""

# $1 = path, $2 = expected size, $3 = overwrite (1/0). Bytes on stdin land in a
# same-directory temp file and are renamed over the target only when complete.
PUT_SCRIPT = r"""
f=$1 size=$2 overwrite=$3
if [ -e "$f" ] || [ -L "$f" ]; then
  [ "$overwrite" = 1 ] || { echo "file exists: $f" >&2; exit 20; }
  [ -d "$f" ] && { echo "not a regular file: $f" >&2; exit 11; }
fi
d=$(dirname -- "$f")
mkdir -p -- "$d" || exit 21
t=$(mktemp -- "$d/.kwork-put.XXXXXX") || exit 21
trap 'rm -f -- "$t"' EXIT
cat > "$t" || exit 21
n=$(stat -c %s -- "$t")
[ "$n" = "$size" ] || { echo "incomplete upload: got $n of $size bytes" >&2; exit 22; }
if [ -f "$f" ]; then chmod --reference="$f" -- "$t"; else chmod 0644 -- "$t"; fi || exit 21
mv -f -- "$t" "$f" || exit 21
trap - EXIT
"""

# exit code -> (error code, http status)
_EXIT_CODES: dict[int, tuple[str, int]] = {
    10: ("fs_not_found", 404),
    11: ("fs_not_file", 400),
    12: ("fs_permission_denied", 403),
    20: ("fs_exists", 409),
    21: ("fs_write_failed", 403),
    22: ("fs_incomplete", 400),
}

Spawn = Callable[[list[str]], subprocess.Popen]


class OperatorFsError(Exception):
    def __init__(self, message: str, code: str, http_status: int) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.http_status = http_status


def resolve_target(path: str, workspace_root: Path | None, personal_root: Path | str) -> str:
    """Absolute, normalized target. Relative paths hang off ``workspace_root``.

    No containment check on purpose — the sandbox is the boundary. The private
    tmp refusal skips the operator's own tree: it is bound on top of the tmpfs,
    so it stays reachable even when it lives under /tmp (test setups do).
    """
    text = (path or "").replace("\\", "/").strip()
    if not text:
        raise fsmod.FsError("path required", "fs_path_invalid")
    if not text.startswith("/"):
        if workspace_root is None:
            raise fsmod.FsError("absolute path required (or pass workspace)", "fs_path_invalid")
        text = f"{workspace_root.as_posix().rstrip('/')}/{text}"
    target = posixpath.normpath(text)
    if target == "/":
        raise fsmod.FsError("path required", "fs_path_invalid")
    personal = Path(personal_root).as_posix().rstrip("/")
    if target == personal or target.startswith(personal + "/"):
        return target
    for tmp in PRIVATE_TMP_ROOTS:
        if target == tmp or target.startswith(tmp + "/"):
            raise fsmod.FsError(
                f"{tmp} on the Server is private to each process and cannot be shared; "
                "use a path under your home or a workspace instead",
                "fs_private_tmp",
            )
    return target


def team_transfer_path(path: str, workspace: Path, personal_root: str) -> str:
    target = Path(resolve_target(path, workspace, personal_root))
    if (workspace != workspace.resolve(strict=True) or target == workspace
            or not target.is_relative_to(workspace) or not target.resolve().is_relative_to(workspace)):
        raise fsmod.FsError("文件必须位于本次运行的工作目录中。", "fs_path_forbidden")
    return str(target)


def operator_spawn(settings: Settings, operator: Operator, *, enforce_quota: bool = True, workspace: Path | None = None) -> Spawn:
    """Spawn inside the /cmd sandbox (whole home + workspaces, no state/).

    ``enforce_quota=False`` keeps the tree writable when the operator is over
    quota (space cleanup must still be able to delete).
    """
    ident = operator_identity(operator, settings)
    env = build_term_env(settings, unix_user=ident.unix_user, home_dir=ident.home_dir)
    env["PATH"] = ("/usr/local/bin:/usr/bin:/bin" if workspace else
                   resolve_operator_path(settings, operator, engine="claude"))

    def spawn(argv: list[str]) -> subprocess.Popen:
        return spawn_as_operator(
            settings,
            operator,
            argv,
            cwd=workspace or Path(ident.home_dir),
            writable_root=workspace,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            include_agent_tools=False,
            hide_paths=[] if workspace else discover_term_hide_paths(operator),
            enforce_workspace_quota=enforce_quota,
            new_session=False,
        )

    return spawn


def _start(spawn: Spawn, script: str, *args: str) -> subprocess.Popen:
    try:
        return spawn(["sh", "-c", script, "sh", *args])
    except IsolationError as e:
        raise OperatorFsError(e.message, e.code, 500) from e
    except OSError as e:
        raise OperatorFsError(str(e), "fs_transfer_failed", 500) from e


def _failure(proc: subprocess.Popen) -> OperatorFsError:
    # stdin 已关；失败时脚本只往 stderr 写一行，不会因管道写满卡住。
    try:
        proc.wait(timeout=FINISH_TIMEOUT_SEC)
    except subprocess.TimeoutExpired:
        kill_process(proc)
        return OperatorFsError("transfer timed out", "fs_transfer_failed", 500)
    err = proc.stderr.read() if proc.stderr else b""
    message = err.decode("utf-8", "replace").strip() or f"exit {proc.returncode}"
    code, status = _EXIT_CODES.get(proc.returncode or 0, ("fs_transfer_failed", 500))
    return OperatorFsError(message, code, status)


def open_read(spawn: Spawn, target: str) -> tuple[int, Iterator[bytes]]:
    """Start reading ``target``; returns (size, byte iterator).

    Errors that can be known up front (missing, not a file, no permission)
    raise here, before any byte is sent.
    """
    proc = _start(spawn, GET_SCRIPT, target)
    assert proc.stdin is not None and proc.stdout is not None
    proc.stdin.close()
    header = proc.stdout.readline()
    if not header.startswith(b"OK "):
        raise _failure(proc)
    size = int(header[3:].strip() or 0)

    def body() -> Iterator[bytes]:
        try:
            while True:
                chunk = proc.stdout.read(CHUNK_BYTES)  # type: ignore[union-attr]
                if not chunk:
                    break
                yield chunk
        finally:
            if proc.poll() is None:
                kill_process(proc)
            proc.wait()

    return size, body()


class PutSession:
    """Feed bytes to the operator-side writer; ``finish`` commits atomically."""

    def __init__(self, spawn: Spawn, target: str, size: int, overwrite: bool) -> None:
        self.proc = _start(spawn, PUT_SCRIPT, target, str(size), "1" if overwrite else "0")
        self.target = target
        self.size = size

    def write(self, chunk: bytes) -> None:
        assert self.proc.stdin is not None
        try:
            self.proc.stdin.write(chunk)
        except BrokenPipeError:
            # The writer already quit (exists / permission); finish() reports why.
            pass

    def finish(self) -> dict[str, Any]:
        assert self.proc.stdin is not None
        try:
            self.proc.stdin.close()
        except BrokenPipeError:
            pass
        try:
            self.proc.wait(timeout=FINISH_TIMEOUT_SEC)
        except subprocess.TimeoutExpired:
            kill_process(self.proc)
            raise OperatorFsError("transfer timed out", "fs_transfer_failed", 500) from None
        if self.proc.returncode != 0:
            raise _failure(self.proc)
        return {"path": self.target, "size": self.size, "written": True}

    def abort(self) -> None:
        """Close stdin short; the size check makes the writer drop its temp file."""
        try:
            self.finish()
        except OperatorFsError:
            pass
