"""Operator-identity git execution for the desktop review panel.

The desktop review panel (右侧栏「审查」) runs a fixed set of git commands on the
session workdir; worktree creation also uses it to fetch the remote default
branch as the new worktree's base. Local / SSH sessions run them on the controller side; AWB
sessions live on the Server, so the desktop sends the argv here instead.

Two hard rules:

- **Always as the operator.** ``git_status`` / ``review_evidence`` are read-only
  and run in-process, but this module also writes (``add`` / ``commit`` /
  ``push``). A root-written ``.git/index`` or ``ORIG_HEAD`` would break every
  later git call from cc-mgr and /term, so every command goes through
  ``spawn_as_operator`` with the same isolation as /term, except
  ``new_session=False`` so short-lived git does not become a session-leader
  zombie under a Python PID 1.
- **Fixed command allowlist.** argv is a positional array (never a shell line);
  the subcommand must be on the read or write allowlist and side-effect options
  (``--upload-pack``, ``--exec``, ``--output``, external diff/textconv) are
  rejected.

stdout is returned base64 so binary blobs (``cat-file``, image diffs) survive
JSON. It is intentionally **not** secret-filtered: it carries the operator's own
diff/patch bytes and the desktop feeds them straight back into ``git apply``.
"""

from __future__ import annotations

import base64
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from awb_common import json_codec
from awb_node.workspace import fs as fsmod
from awb_common.config import Settings
from awb_common.isolation import IsolationError, operator_identity, spawn_as_operator
from awb_common.store.types import Operator
from awb_node.session.term import build_term_env, discover_term_hide_paths

#: Read-only subcommands used by the review panel's readers.
READ_COMMANDS = frozenset(
    {
        "cat-file",
        "check-attr",
        "check-ref-format",
        "config",
        "diff",
        "diff-tree",
        "for-each-ref",
        "log",
        "ls-files",
        "ls-remote",
        "merge-base",
        "remote",
        "rev-list",
        "rev-parse",
        "status",
        "symbolic-ref",
    }
)

#: Write subcommands used by stage / discard / commit / push / switch.
WRITE_COMMANDS = frozenset(
    {
        "add",
        "apply",
        "clean",
        "commit",
        "fetch",
        "push",
        "reset",
        "restore",
        "rm",
        "switch",
    }
)

ALLOWED_COMMANDS = READ_COMMANDS | WRITE_COMMANDS

#: Options that would run an external program or write outside the repo.
_FORBIDDEN_EXACT = frozenset(
    {
        "--ext-diff",
        "--textconv",
        "--filters",
        "--output",
        "--config-env",
        "--exec",
        "--upload-pack",
        "--receive-pack",
    }
)
_FORBIDDEN_PREFIXES = (
    "--output=",
    "--config-env=",
    "--exec=",
    "--upload-pack=",
    "--receive-pack=",
    "--extcmd=",
)

MAX_ARGS = 256
MAX_ARG_CHARS = 8192
MAX_ARGV_CHARS = 128 * 1024
MAX_STDIN_BYTES = 8 * 1024 * 1024
MAX_STDOUT_BYTES_HARD = 64 * 1024 * 1024
DEFAULT_STDOUT_BYTES = 32 * 1024 * 1024
MAX_STDERR_BYTES = 64 * 1024
DEFAULT_TIMEOUT_SEC = 30.0
MAX_TIMEOUT_SEC = 180.0
KILL_GRACE_SEC = 5.0
MAX_BATCH_COMMANDS = 32

# Runs inside the operator sandbox. argv is already allowlisted; this only
# sequences subprocesses so one bwrap can cover a review-panel burst.
_BATCH_RUNNER = r"""
import base64, json, subprocess, sys, threading, time

STDERR_CAP = 64 * 1024

def _terminate(proc):
    try:
        proc.terminate()
    except OSError:
        return
    try:
        proc.wait(timeout=5)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        proc.kill()
    except OSError:
        pass
    try:
        proc.wait(timeout=2)
    except Exception:
        pass

def _run(argv, cwd, stdin_b, cap, timeout):
    proc = subprocess.Popen(
        ["git", *argv], cwd=cwd, stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    out, err = bytearray(), bytearray()
    truncated, timed_out = [False], [False]

    # 边读边计数：超过调用方上限立刻 kill，不把整份 diff 收进内存再截。
    def drain_out():
        remaining = cap
        while True:
            chunk = proc.stdout.read(65536)
            if not chunk:
                break
            if remaining <= 0:
                truncated[0] = True
                try:
                    proc.kill()
                except OSError:
                    pass
                break
            take = min(len(chunk), remaining)
            out.extend(chunk[:take])
            remaining -= take
            if take < len(chunk):
                truncated[0] = True
                try:
                    proc.kill()
                except OSError:
                    pass
                break

    def drain_err():
        while True:
            chunk = proc.stderr.read(65536)
            if not chunk:
                break
            err.extend(chunk)
            if len(err) > STDERR_CAP:
                del err[:-STDERR_CAP]

    def feed_stdin():
        try:
            if stdin_b:
                proc.stdin.write(stdin_b)
                proc.stdin.flush()
        except OSError:
            pass
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass

    readers = [
        threading.Thread(target=drain_out, daemon=True),
        threading.Thread(target=drain_err, daemon=True),
        threading.Thread(target=feed_stdin, daemon=True),
    ]
    for thread in readers:
        thread.start()
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out[0] = True
        _terminate(proc)
    if truncated[0]:
        try:
            proc.kill()
        except OSError:
            pass
    for thread in readers:
        thread.join(timeout=5)
    return (bytes(out), bytes(err), proc.returncode, timed_out[0], truncated[0])

spec = json.load(sys.stdin)
out = []
for cmd in spec["commands"]:
    started = time.monotonic()
    cap = int(cmd["stdout_cap"])
    timeout = float(cmd["timeout"])
    stdin_b = base64.b64decode(cmd["stdin_b64"]) if cmd.get("stdin_b64") else b""
    raw_out, raw_err, code, timed_out, truncated = _run(
        cmd["argv"], cmd["cwd"], stdin_b, cap, timeout)
    out.append({
        "exitCode": int(code) if code is not None else -1,
        "stdoutBase64": base64.b64encode(raw_out).decode("ascii"),
        "stderr": raw_err[-STDERR_CAP:].decode("utf-8", "replace"),
        "truncated": truncated,
        "timedOut": timed_out,
        "elapsedMs": int((time.monotonic() - started) * 1000),
        "cwd": cmd["cwd"],
    })
json.dump({"results": out}, sys.stdout, ensure_ascii=False)
"""


class GitExecError(Exception):
    def __init__(self, message: str, code: str = "git_exec_invalid") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


# One writer at a time per repo path: two desktop panes (or two devices) racing
# `git add` on the same workspace would otherwise collide on `.git/index.lock`.
_write_locks: dict[str, threading.Lock] = {}
_write_locks_guard = threading.Lock()


def _write_lock(key: str) -> threading.Lock:
    with _write_locks_guard:
        lock = _write_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _write_locks[key] = lock
        return lock


def validate_argv(argv: Any) -> list[str]:
    """Allowlist check on the positional git argv. Raises GitExecError."""
    if not isinstance(argv, list) or not argv:
        raise GitExecError("argv must be a non-empty array", "git_exec_bad_argv")
    if len(argv) > MAX_ARGS:
        raise GitExecError(f"argv exceeds {MAX_ARGS} entries", "git_exec_bad_argv")
    out: list[str] = []
    total = 0
    for item in argv:
        if not isinstance(item, str):
            raise GitExecError("argv entries must be strings", "git_exec_bad_argv")
        if "\x00" in item:
            raise GitExecError("argv entries must not contain NUL", "git_exec_bad_argv")
        if len(item) > MAX_ARG_CHARS:
            raise GitExecError("argv entry too long", "git_exec_bad_argv")
        total += len(item)
        if total > MAX_ARGV_CHARS:
            raise GitExecError("argv too long", "git_exec_bad_argv")
        out.append(item)

    command = out[0]
    if command not in ALLOWED_COMMANDS:
        raise GitExecError(
            f"git subcommand not allowed for review: {command}",
            "git_exec_command_denied",
        )
    if command == "config" and (len(out) < 2 or out[1] not in ("--get", "--get-all")):
        raise GitExecError(
            "only `git config --get/--get-all` is allowed",
            "git_exec_command_denied",
        )
    if command == "symbolic-ref" and any(a in ("-d", "--delete") for a in out[1:]):
        raise GitExecError("git symbolic-ref --delete is not allowed", "git_exec_command_denied")
    if command == "switch":
        _validate_switch_argv(out)
    for arg in out[1:]:
        if arg in _FORBIDDEN_EXACT or arg.startswith(_FORBIDDEN_PREFIXES):
            raise GitExecError(
                f"git option with external side effects is not allowed: {arg}",
                "git_exec_option_denied",
            )
    return out


def _validate_switch_argv(argv: list[str]) -> None:
    """Allow only ``git switch --no-guess [--] <branch>`` or ``-c <name>``.

    ``checkout`` stays denied. Force / detach / orphan / pathspecs would either
    clobber the worktree or smuggle extra flags through the review RPC.
    """
    if len(argv) < 3:
        raise GitExecError("git switch requires --no-guess and a branch", "git_exec_command_denied")
    if argv[1] != "--no-guess":
        raise GitExecError("git switch must start with --no-guess", "git_exec_command_denied")
    rest = argv[2:]
    if rest and rest[0] == "-c":
        if len(rest) != 2 or not rest[1] or rest[1].startswith("-"):
            raise GitExecError("git switch -c requires a branch name", "git_exec_command_denied")
        return
    if rest and rest[0] == "--":
        rest = rest[1:]
    if len(rest) != 1 or not rest[0] or rest[0].startswith("-"):
        raise GitExecError("git switch only accepts a local branch name", "git_exec_command_denied")


def is_write_command(argv: list[str]) -> bool:
    return argv[0] in WRITE_COMMANDS


def _hardened(argv: list[str]) -> list[str]:
    """Force external diff / textconv off even when the caller forgot."""
    if argv[0] in ("diff", "diff-tree", "log"):
        return [argv[0], "--no-ext-diff", "--no-textconv", *argv[1:]]
    return list(argv)


def build_git_env(settings: Settings, operator: Operator) -> dict[str, str]:
    ident = operator_identity(operator, settings)
    env = build_term_env(settings, unix_user=ident.unix_user, home_dir=ident.home_dir)
    env.update(
        {
            # Never block on a credential / passphrase prompt — the desktop has
            # no place to type one, so a prompt would just hang the request.
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_ASKPASS": "",
            "SSH_ASKPASS": "",
            "GIT_PAGER": "cat",
            "GIT_EXTERNAL_DIFF": "",
            "GIT_OPTIONAL_LOCKS": "0",
            "LC_ALL": "C",
            # Workspaces are operator-owned but git's ownership check still
            # trips on bind-mounted trees; the sandbox already confines us.
            "GIT_CONFIG_COUNT": "3",
            "GIT_CONFIG_KEY_0": "safe.directory",
            "GIT_CONFIG_VALUE_0": "*",
            # 桌面的「撤销 / 重新应用」把改前改后的原始字节回放成 `git apply`。
            # operator 的 ~/.gitconfig 里若开了 autocrlf,回放会改写行尾,
            # --check 与实际写入还会各判各的。argv 只收子命令,压在这里。
            "GIT_CONFIG_KEY_1": "core.autocrlf",
            "GIT_CONFIG_VALUE_1": "false",
            "GIT_CONFIG_KEY_2": "core.safecrlf",
            "GIT_CONFIG_VALUE_2": "false",
            # Push uses the operator's own ~/.ssh (远程控制页写入的那份).
            "GIT_SSH_COMMAND": "ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new",
        }
    )
    return env


def resolve_exec_cwd(workspace_root: Path, rel: str, personal_root: Path) -> Path:
    """Resolve a workspace-relative cwd. Empty / '.' = workspace root."""
    raw = (rel or "").replace("\\", "/").strip()
    if raw in ("", "."):
        target = workspace_root.resolve()
        fsmod.assert_not_operator_state(target, personal_root)
        if not target.is_dir():
            raise GitExecError("workspace path missing", "workspace_missing")
        return target
    target = fsmod.resolve_under(workspace_root, raw, personal_root=personal_root)
    if not target.is_dir():
        raise GitExecError(f"cwd is not a directory: {raw}", "fs_path_invalid")
    return target


def _clamp_int(value: Any, default: int, lo: int, hi: int) -> int:
    try:
        n = int(value)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def _clamp_float(value: Any, default: float, lo: float, hi: float) -> float:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def _encode_stdin(stdin: str | None) -> bytes:
    if stdin is None:
        return b""
    if not isinstance(stdin, str):
        raise GitExecError("stdin must be a string", "git_exec_bad_stdin")
    stdin_bytes = stdin.encode("utf-8")
    if len(stdin_bytes) > MAX_STDIN_BYTES:
        raise GitExecError("stdin exceeds the review limit", "git_exec_bad_stdin")
    return stdin_bytes


def _spawn_operator(
    settings: Settings,
    operator: Operator,
    cmd: list[str],
    *,
    cwd: Path,
    env: dict[str, str],
    stdin_bytes: bytes,
    timeout: float,
    stdout_cap: int,
    scoped_root: Path | None = None,
    scoped_git_ro_binds: list[str] | None = None,
    scoped_team_git_objects: Path | None = None,
    writable_root: Path | None = None,
    workspace_git_views: tuple[Path, ...] = (),
) -> tuple[bytes, bytes, int | None, bool, bool]:
    scoped = ({"scoped_root": scoped_root, "scoped_git_ro_binds": scoped_git_ro_binds,
               "scoped_team_git_objects": scoped_team_git_objects} if scoped_root is not None else {})
    if writable_root is not None:
        scoped.update(writable_root=writable_root, workspace_git_views=workspace_git_views)
    try:
        proc = spawn_as_operator(
            settings,
            operator,
            cmd,
            cwd=cwd,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            include_agent_tools=False,
            hide_paths=discover_term_hide_paths(operator),
            new_session=False,
            **scoped,
        )
    except IsolationError as e:
        raise GitExecError(e.message, e.code) from e
    except OSError as e:
        raise GitExecError(str(e), "git_exec_spawn_failed") from e

    out = bytearray()
    err = bytearray()
    stdout_truncated = [False]
    timed_out = False

    def _kill() -> None:
        try:
            proc.kill()
        except OSError:
            pass

    # stdout 边读边计数：到上限立刻 kill，和桌面侧 gitRunner 的 stdout 处理一致。
    # 不做 communicate()：它会把整份输出收进内存，上限也就形同虚设。
    def drain_stdout() -> None:
        remaining = stdout_cap
        assert proc.stdout is not None
        while True:
            chunk = proc.stdout.read(65536)
            if not chunk:
                break
            if remaining <= 0:
                stdout_truncated[0] = True
                _kill()
                break
            take = min(len(chunk), remaining)
            out.extend(chunk[:take])
            remaining -= take
            if take < len(chunk):
                stdout_truncated[0] = True
                _kill()
                break

    # stderr 只留尾部 64 KiB：权限 / 传输错误一般都在最后一行。
    def drain_stderr() -> None:
        assert proc.stderr is not None
        while True:
            chunk = proc.stderr.read(65536)
            if not chunk:
                break
            err.extend(chunk)
            if len(err) > MAX_STDERR_BYTES:
                del err[:-MAX_STDERR_BYTES]

    def feed_stdin() -> None:
        try:
            if stdin_bytes:
                assert proc.stdin is not None
                proc.stdin.write(stdin_bytes)
                proc.stdin.flush()
        except (BrokenPipeError, OSError):
            pass
        finally:
            try:
                assert proc.stdin is not None
                proc.stdin.close()
            except OSError:
                pass

    readers = [
        threading.Thread(target=drain_stdout, daemon=True, name="git-stdout"),
        threading.Thread(target=drain_stderr, daemon=True, name="git-stderr"),
        threading.Thread(target=feed_stdin, daemon=True, name="git-stdin"),
    ]
    for thread in readers:
        thread.start()
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            proc.terminate()
        except OSError:
            pass
        try:
            proc.wait(timeout=KILL_GRACE_SEC)
        except subprocess.TimeoutExpired:
            _kill()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
    if stdout_truncated[0]:
        _kill()
    for thread in readers:
        thread.join(timeout=KILL_GRACE_SEC)
    return bytes(out), bytes(err), proc.returncode, timed_out, stdout_truncated[0]


def _command_result(
    *,
    out_b: bytes,
    err_b: bytes,
    code: int | None,
    timed_out: bool,
    truncated: bool,
    started: float,
    workspace_root: Path,
    cwd: Path,
) -> dict[str, Any]:
    return {
        "exitCode": int(code) if code is not None else -1,
        "stdoutBase64": base64.b64encode(out_b).decode("ascii"),
        # _spawn_operator 读的时候已经只留尾部，这里不再按头截断。
        "stderr": err_b.decode("utf-8", errors="replace"),
        "truncated": truncated,
        "timedOut": timed_out,
        "elapsedMs": int((time.monotonic() - started) * 1000),
        "workspaceRoot": str(workspace_root.resolve()),
        "cwd": str(cwd),
    }


def _prepare_command(
    workspace_root: Path,
    personal: Path,
    raw: dict[str, Any],
    *,
    rel_cwd: str = "",
    timeout_sec: Any = None,
    max_stdout_bytes: Any = None,
) -> dict[str, Any]:
    safe_argv = validate_argv(raw.get("argv"))
    cwd = resolve_exec_cwd(
        workspace_root,
        str(raw.get("cwd") or raw.get("path") or rel_cwd or ""),
        personal,
    )
    return {
        "argv": _hardened(safe_argv),
        "cwd": cwd,
        "stdin": _encode_stdin(None if raw.get("stdin") is None else str(raw.get("stdin"))),
        "timeout": _clamp_float(
            raw.get("timeout_sec") if raw.get("timeout_sec") is not None else timeout_sec,
            DEFAULT_TIMEOUT_SEC,
            1.0,
            MAX_TIMEOUT_SEC,
        ),
        "stdout_cap": _clamp_int(
            raw.get("max_stdout_bytes")
            if raw.get("max_stdout_bytes") is not None
            else max_stdout_bytes,
            DEFAULT_STDOUT_BYTES,
            64 * 1024,
            MAX_STDOUT_BYTES_HARD,
        ),
        "write": is_write_command(safe_argv),
    }


def _run_one(
    settings: Settings,
    operator: Operator,
    workspace_root: Path,
    prepared: dict[str, Any],
) -> dict[str, Any]:
    env = build_git_env(settings, operator)
    started = time.monotonic()
    out_b, err_b, code, timed_out, truncated = _spawn_operator(
        settings,
        operator,
        ["git", *prepared["argv"]],
        cwd=prepared["cwd"],
        env=env,
        stdin_bytes=prepared["stdin"],
        timeout=prepared["timeout"],
        stdout_cap=prepared["stdout_cap"],
    )
    return _command_result(
        out_b=out_b,
        err_b=err_b,
        code=code,
        timed_out=timed_out,
        truncated=truncated,
        started=started,
        workspace_root=workspace_root,
        cwd=prepared["cwd"],
    )


def _run_batch(
    settings: Settings,
    operator: Operator,
    workspace_root: Path,
    prepared: list[dict[str, Any]],
) -> dict[str, Any]:
    env = build_git_env(settings, operator)
    payload = {
        "commands": [
            {
                "argv": item["argv"],
                "cwd": str(item["cwd"]),
                "timeout": item["timeout"],
                "stdout_cap": item["stdout_cap"],
                **(
                    {"stdin_b64": base64.b64encode(item["stdin"]).decode("ascii")}
                    if item["stdin"]
                    else {}
                ),
            }
            for item in prepared
        ]
    }
    outer_timeout = min(
        MAX_TIMEOUT_SEC,
        sum(item["timeout"] for item in prepared) + KILL_GRACE_SEC,
    )
    started = time.monotonic()
    # 外层是 JSON（内含每条命令的 base64 stdout），预算按 base64 膨胀 + JSON 留余量。
    outer_cap = sum(item["stdout_cap"] for item in prepared) * 2 + 1024 * 1024
    out_b, err_b, code, timed_out, truncated = _spawn_operator(
        settings,
        operator,
        [sys.executable, "-c", _BATCH_RUNNER],
        cwd=workspace_root,
        env=env,
        stdin_bytes=json_codec.dump_bytes(payload),
        timeout=outer_timeout,
        stdout_cap=outer_cap,
    )
    if timed_out:
        raise GitExecError("git batch timed out", "git_exec_timeout")
    if truncated:
        raise GitExecError("git batch output exceeded its size limit", "git_exec_failed")
    if code not in (0, None):
        raise GitExecError(
            err_b.decode("utf-8", "replace") or f"git batch exited {code}",
            "git_exec_spawn_failed",
        )
    try:
        parsed = json_codec.loads(out_b.decode("utf-8"))
        rows = parsed["results"]
    except (ValueError, KeyError, TypeError) as e:
        raise GitExecError("git batch returned malformed output", "git_exec_failed") from e
    if not isinstance(rows, list) or len(rows) != len(prepared):
        raise GitExecError("git batch result count mismatch", "git_exec_failed")
    results = []
    for item, row in zip(prepared, rows, strict=True):
        if not isinstance(row, dict):
            raise GitExecError("git batch returned malformed output", "git_exec_failed")
        results.append(
            {
                "exitCode": int(row.get("exitCode") if row.get("exitCode") is not None else -1),
                "stdoutBase64": str(row.get("stdoutBase64") or ""),
                "stderr": str(row.get("stderr") or "")[-MAX_STDERR_BYTES:],
                "truncated": bool(row.get("truncated")),
                "timedOut": bool(row.get("timedOut")),
                "elapsedMs": int(row.get("elapsedMs") or int((time.monotonic() - started) * 1000)),
                "workspaceRoot": str(workspace_root.resolve()),
                "cwd": str(item["cwd"]),
            }
        )
    return {"results": results, "workspaceRoot": str(workspace_root.resolve())}


def run_git_exec(
    settings: Settings,
    operator: Operator,
    workspace_root: Path,
    *,
    argv: Any = None,
    commands: Any = None,
    rel_cwd: str = "",
    stdin: str | None = None,
    timeout_sec: Any = None,
    max_stdout_bytes: Any = None,
) -> dict[str, Any]:
    """Run one or more allowlisted git commands as the operator."""
    personal = Path(operator.personal_root).resolve()
    if commands is not None:
        if not isinstance(commands, list) or not commands:
            raise GitExecError("commands must be a non-empty array", "git_exec_bad_argv")
        if len(commands) > MAX_BATCH_COMMANDS:
            raise GitExecError(
                f"commands exceeds {MAX_BATCH_COMMANDS} entries",
                "git_exec_bad_argv",
            )
        prepared = [
            _prepare_command(
                workspace_root,
                personal,
                item if isinstance(item, dict) else {},
                timeout_sec=timeout_sec,
                max_stdout_bytes=max_stdout_bytes,
            )
            for item in commands
        ]
        if len(prepared) == 1:
            one = prepared[0]
            if one["write"]:
                with _write_lock(str(workspace_root.resolve())):
                    return _run_one(settings, operator, workspace_root, one)
            return _run_one(settings, operator, workspace_root, one)
        if any(item["write"] for item in prepared):
            with _write_lock(str(workspace_root.resolve())):
                return _run_batch(settings, operator, workspace_root, prepared)
        return _run_batch(settings, operator, workspace_root, prepared)

    prepared = _prepare_command(
        workspace_root,
        personal,
        {"argv": argv, "stdin": stdin},
        rel_cwd=rel_cwd,
        timeout_sec=timeout_sec,
        max_stdout_bytes=max_stdout_bytes,
    )
    if prepared["write"]:
        with _write_lock(str(workspace_root.resolve())):
            return _run_one(settings, operator, workspace_root, prepared)
    return _run_one(settings, operator, workspace_root, prepared)
