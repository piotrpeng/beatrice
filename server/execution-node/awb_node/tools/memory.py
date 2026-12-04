"""Kwork 记忆的 Server 侧入口。

记忆存在 operator 自己的 ``state/maker-memory/``，读写只有一份实现：节点镜像里的
``kwork-memory.cjs``（与桌面同一套 maker-core 代码）。agent 会话把它当 stdio MCP
用；桌面要的几件事（会话启动时的索引、设置页重置、learn 画像、本机记忆迁移）走
``memory`` RPC，这里以 operator 身份起一次它的 ``--cli``：stdin 一个 JSON 请求，
stdout 一个 JSON 结果。

以 operator 身份跑，文件天然归 operator 所有，不需要 root 写入再 chown。
请求和结果都是用户的记忆内容，不进日志。
"""

from __future__ import annotations

import logging
import subprocess
from pathlib import Path
from typing import Any, Callable

from awb_common import json_codec
from awb_common.config import Settings
from awb_common.isolation import IsolationError, ensure_os_tree, spawn_as_operator
from awb_common.store.types import Operator
from awb_node.session.proc_io import kill_process

log = logging.getLogger(__name__)

MEMORY_BUNDLE = Path("/opt/awb/cc-mgr/kwork-memory.cjs")
MEMORY_OPS = frozenset({"index", "export", "import", "delete", "reset"})
TIMEOUT_SEC = 60.0
#: export 是全部记忆：一条正文硬上限 8KB，几千条也到不了这个数。
MAX_OUTPUT_BYTES = 32 * 1024 * 1024

Spawn = Callable[..., subprocess.Popen]


class MemoryCliError(Exception):
    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self.message = message
        self.code = code


def memory_env(op: Operator) -> dict[str, str]:
    home = Path(op.home_dir)
    return {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": str(home),
        "USER": op.unix_user or "",
        "LOGNAME": op.unix_user or "",
        "TMPDIR": str(home / "tmp"),
    }


def run_memory_cli(
    settings: Settings,
    op: Operator,
    request: dict[str, Any],
    *,
    bundle: Path = MEMORY_BUNDLE,
    spawn: Spawn = spawn_as_operator,
    runtime_scope: Any = None,
) -> Any:
    if request.get("op") not in MEMORY_OPS:
        raise MemoryCliError(f"unknown memory op: {request.get('op')!r}", "bad_params")
    if not bundle.is_file():
        raise MemoryCliError(f"memory bundle not found: {bundle}", "memory_bundle_missing")
    if runtime_scope is None:
        ensure_os_tree(op, settings)
    env = memory_env(op)
    options = {}
    cwd = Path(op.personal_root)
    if runtime_scope is not None:
        cwd = runtime_scope.cwd
        env.update(HOME=str(runtime_scope.home), TMPDIR=str(runtime_scope.home / "tmp"))
        options = {"scoped_root": runtime_scope.root, "scoped_memory_bind": runtime_scope.memory_bind}
    try:
        # include_agent_tools：要 state/（只有 agent 档才挂整棵 personal_root）和
        # /opt/awb/cc-mgr 里的 bundle。
        proc = spawn(
            settings,
            op,
            [settings.cc_mgr_node, "--no-warnings", str(bundle), "--cli"],
            cwd=cwd,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            include_agent_tools=True,
            new_session=False,
            **options,
        )
    except IsolationError as e:
        raise MemoryCliError(e.message, e.code) from e
    try:
        out, err = proc.communicate(json_codec.dump_bytes(request), timeout=TIMEOUT_SEC)
    except subprocess.TimeoutExpired:
        kill_process(proc)
        raise MemoryCliError("memory command timed out", "memory_timeout") from None
    if len(out) > MAX_OUTPUT_BYTES:
        raise MemoryCliError("memory command output too large", "memory_output_limit")
    try:
        result = json_codec.loads(out.decode("utf-8"))
    except ValueError:
        tail = err.decode("utf-8", "replace")[-2000:]
        log.error(
            "memory command failed operator=%s op=%s exit=%s stderr=%s",
            op.id,
            request.get("op"),
            proc.returncode,
            tail,
        )
        raise MemoryCliError("memory command failed", "memory_failed") from None
    if not isinstance(result, dict) or not result.get("ok"):
        message = str((result or {}).get("message") or "memory command failed")
        raise MemoryCliError(message, str((result or {}).get("code") or "memory_failed"))
    return result.get("data")
