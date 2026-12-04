"""One-shot workspace shell for desktop /cmd (not the interactive /term PTY).

Reuses /term isolation: same operator spawn, workspace cwd, no Claude/gateway
credentials. Returns a desktop CmdExecutionResult-shaped dict.
"""

from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from awb_node.workspace import fs as fsmod
from awb_common.config import Settings
from awb_common.isolation import IsolationError, operator_identity, spawn_as_operator
from awb_common.store.types import Operator
from awb_node.session.operator_path import resolve_operator_path
from awb_node.session.proc_io import kill_process, read_pipes_bounded, read_tail_bounded
from awb_node.session.term import (
    build_term_env,
    discover_term_hide_paths,
    pick_shell,
)

CMD_TIMEOUT_SEC = 30.0
MAX_OUTPUT_BYTES = 64 * 1024
MAX_CMD_CHARS = 8 * 1024


def decode_output_buffer(buf: bytes) -> str:
    if sys.platform != "win32":
        return buf.decode("utf-8", errors="replace")
    try:
        return buf.decode("utf-8")
    except UnicodeDecodeError:
        return buf.decode("gb18030", errors="replace")


def clip_output(buf: bytes) -> tuple[str, bool]:
    truncated = len(buf) > MAX_OUTPUT_BYTES
    text = decode_output_buffer(buf[:MAX_OUTPUT_BYTES] if truncated else buf)
    if truncated:
        text = f"{text}\n... (truncated, {MAX_OUTPUT_BYTES}B cap)"
    return text, truncated


def resolve_exec_cwd(workspace_root: Path, rel: str, personal_root: Path) -> Path:
    """Resolve an optional workspace-relative cwd. Empty / '.' = workspace root."""
    raw = (rel or "").replace("\\", "/").strip()
    if raw in ("", "."):
        target = workspace_root.resolve()
        fsmod.assert_not_operator_state(target, personal_root)
        if not target.is_dir():
            raise fsmod.FsError("workspace path missing", "workspace_missing")
        return target
    target = fsmod.resolve_under(workspace_root, raw, personal_root=personal_root)
    if not target.is_dir():
        raise fsmod.FsError(f"cwd is not a directory: {raw}", "fs_path_invalid")
    return target


def _shell_argv(cmd_line: str, *, syntax_only: bool = False) -> list[str]:
    if syntax_only:
        # 与真实执行同一个 shell，`-n` 只解析不执行。
        return [pick_shell(), "-n", "-c", cmd_line]
    if sys.platform == "win32":
        return ["cmd.exe", "/d", "/s", "/c", f"chcp 65001 >nul && {cmd_line}"]
    return [pick_shell(), "-c", cmd_line]


def _result(
    *,
    cmd_line: str,
    cwd: str,
    exit_code: int,
    stdout: str = "",
    stderr: str = "",
    elapsed_ms: int = 0,
    timed_out: bool = False,
    spawn_error: str | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "cmdLine": cmd_line,
        "cwd": cwd,
        "exitCode": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "elapsedMs": elapsed_ms,
        "timedOut": timed_out,
    }
    if spawn_error:
        out["spawnError"] = spawn_error
    return out


def run_workspace_command(
    settings: Settings,
    operator: Operator,
    workspace_root: Path,
    cmd_line: str,
    *,
    rel_cwd: str = "",
    syntax_only: bool = False,
    timeout: float | None = None,
    tail_bytes: int | None = None,
    stderr_tail_bytes: int = 0,
) -> dict[str, Any]:
    """Run one shell command in the operator workspace. Never raises for spawn/timeout.

    ``tail_bytes``: stderr 并进 stdout，只留输出末尾这么多字节（检查类命令要看最后的报错）；
    不给就是 stdout / stderr 各自保头、64KB 封顶。定时脚本还可请求有界的
    stderrTail，失败记录需要最后一段报错。

    ``syntax_only``: 只让 shell 解析命令（``-n``），不执行；语法错误时退出码非 0、
    报错在 stderr。定时任务前置检查保存前和运行前用它把写错的命令拦下，否则 shell
    语法错误的退出码 2 会被当成「跳过本轮」。
    """
    started = time.monotonic()
    line = (cmd_line or "").strip()
    if not line:
        return _result(
            cmd_line="",
            cwd=str(workspace_root),
            exit_code=-1,
            stderr="usage: /cmd <shell command>",
            spawn_error="empty command",
        )
    if len(line) > MAX_CMD_CHARS:
        return _result(
            cmd_line=line[:MAX_CMD_CHARS],
            cwd=str(workspace_root),
            exit_code=-1,
            spawn_error=f"command exceeds {MAX_CMD_CHARS} characters",
        )

    personal = Path(operator.personal_root).resolve()
    try:
        cwd = resolve_exec_cwd(workspace_root, rel_cwd, personal)
    except fsmod.FsError as e:
        return _result(
            cmd_line=line,
            cwd=str(workspace_root),
            exit_code=-1,
            spawn_error=e.message,
        )

    ident = operator_identity(operator, settings)
    env = build_term_env(
        settings,
        unix_user=ident.unix_user,
        home_dir=ident.home_dir,
    )
    env["PATH"] = resolve_operator_path(settings, operator, engine="claude")
    argv = _shell_argv(line, syntax_only=syntax_only)
    cwd_s = str(cwd)

    try:
        proc = spawn_as_operator(
            settings,
            operator,
            argv,
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT if tail_bytes else subprocess.PIPE,
            include_agent_tools=False,
            hide_paths=discover_term_hide_paths(operator),
            new_session=False,
        )
    except IsolationError as e:
        return _result(
            cmd_line=line,
            cwd=cwd_s,
            exit_code=-1,
            elapsed_ms=int((time.monotonic() - started) * 1000),
            spawn_error=e.message,
        )
    except OSError as e:
        return _result(
            cmd_line=line,
            cwd=cwd_s,
            exit_code=-1,
            elapsed_ms=int((time.monotonic() - started) * 1000),
            spawn_error=str(e),
        )

    # 边读边限：超出上限的输出直接丢弃，命令照常跑完，节点内存不随输出增长。
    deadline = time.monotonic() + (CMD_TIMEOUT_SEC if timeout is None else timeout)
    stderr_tail = bytearray()

    def collect_stderr_tail(index: int, chunk: bytes) -> None:
        if index == 1:
            stderr_tail.extend(chunk)
            del stderr_tail[:-stderr_tail_bytes]

    if tail_bytes:
        out_b, timed_out = read_tail_bounded(proc, proc.stdout, deadline=deadline, tail_bytes=tail_bytes)
        stdout, stderr = decode_output_buffer(out_b), ""
    else:
        (out_b, err_b), stop = read_pipes_bounded(
            proc,
            (proc.stdout, proc.stderr),
            deadline=deadline,
            max_bytes=2 * MAX_OUTPUT_BYTES + 1,
            stop_on_overflow=False,
            on_chunk=collect_stderr_tail if stderr_tail_bytes else None,
        )
        timed_out = stop == "timeout"
        stdout, _ = clip_output(out_b or b"")
        stderr, _ = clip_output(err_b or b"")
    if not timed_out:
        try:
            proc.wait(timeout=max(0.0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            kill_process(proc)
            timed_out = True

    code = proc.returncode
    if code is None:
        code = -1
    result = _result(
        cmd_line=line,
        cwd=cwd_s,
        exit_code=int(code),
        stdout=stdout,
        stderr=stderr,
        elapsed_ms=int((time.monotonic() - started) * 1000),
        timed_out=timed_out,
    )
    if stderr_tail_bytes and not tail_bytes:
        result["stderrTail"] = decode_output_buffer(bytes(stderr_tail))
    return result
