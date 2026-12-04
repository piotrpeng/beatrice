"""Resolve one operator's interactive-shell PATH inside their agent sandbox."""

from __future__ import annotations

import logging
import subprocess
import threading
import time
from pathlib import Path
from typing import BinaryIO

from awb_common.config import Settings
from awb_common.isolation import (
    build_child_env,
    ensure_os_tree,
    spawn_as_operator,
)
from awb_common.store.types import Operator
from awb_node.session.proc_io import kill_process, read_pipes_bounded

log = logging.getLogger("awb.operator_path")

OPERATOR_BASH_RC = r"""[ -f /etc/bash.bashrc ] && . /etc/bash.bashrc
[ -f /etc/bashrc ] && . /etc/bashrc
[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"
"""

_BASH = "/bin/bash"
_MARKER = b"\x00AWB_OPERATOR_PATH_V1\x00"
_TIMEOUT_SEC = 3.0
_MAX_OUTPUT_BYTES = 64 * 1024
_MAX_PATH_BYTES = 32 * 1024
_PROBE_ENV_KEYS = ("PATH", "LANG", "LC_ALL", "TZ")
_CACHE_LOCK = threading.Lock()
_PATH_CACHE: dict[tuple[str, tuple[int, int] | None], str] = {}


class _PathProbeError(RuntimeError):
    def __init__(self, category: str) -> None:
        super().__init__(category)
        self.category = category


def _read_bounded(
    proc: subprocess.Popen[bytes],
    streams: tuple[BinaryIO, BinaryIO],
) -> bytes:
    """Collect stdout/stderr with a combined cap and a wall-clock deadline."""
    deadline = time.monotonic() + _TIMEOUT_SEC
    bufs, stop = read_pipes_bounded(
        proc, streams, deadline=deadline, max_bytes=_MAX_OUTPUT_BYTES, stop_on_overflow=True
    )
    if stop:
        raise _PathProbeError(stop)
    try:
        code = proc.wait(timeout=max(0.0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired as error:
        kill_process(proc)
        raise _PathProbeError("timeout") from error
    if code != 0:
        raise _PathProbeError("nonzero")
    return b"".join(bufs)


def _probe_script() -> str:
    # User rc output is discarded; only the NUL-delimited record is parsed.
    return (
        "set +e\n"
        + "{\n"
        + OPERATOR_BASH_RC
        + "} >/dev/null 2>&1\n"
        + "printf '\\0AWB_OPERATOR_PATH_V1\\0%s\\0' \"$PATH\"\n"
    )


def _parse_path(payload: bytes) -> str:
    start = payload.rfind(_MARKER)
    if start < 0:
        raise _PathProbeError("parse")
    value_start = start + len(_MARKER)
    value_end = payload.find(b"\x00", value_start)
    if value_end < 0:
        raise _PathProbeError("parse")
    try:
        value = payload[value_start:value_end].decode("utf-8")
    except UnicodeDecodeError as error:
        raise _PathProbeError("parse") from error
    if not value or len(value.encode("utf-8")) > _MAX_PATH_BYTES:
        raise _PathProbeError("parse")
    if any(ord(char) < 0x20 or ord(char) == 0x7F for char in value):
        raise _PathProbeError("parse")
    return value


def _probe_env(baseline: dict[str, str], *, unix_user: str, home: Path) -> dict[str, str]:
    """Minimum credential-free env exposed while executing operator rc code."""
    env = {key: baseline[key] for key in _PROBE_ENV_KEYS if baseline.get(key)}
    env.update(
        {
            "HOME": str(home),
            "USER": unix_user,
            "LOGNAME": unix_user,
            "TMPDIR": str(home / "tmp"),
            "TERM": "dumb",
        }
    )
    return env


def _rc_signature(home: Path) -> tuple[int, int] | None:
    try:
        stat = (home / ".bashrc").stat()
    except OSError:
        return None
    return (stat.st_mtime_ns, stat.st_size)


def resolve_operator_path(
    settings: Settings,
    operator: Operator,
    *,
    engine: str = "claude",
) -> str:
    """Return only PATH from the operator's rc, or the allowlisted baseline PATH."""
    home = Path(operator.home_dir) if operator.home_dir else Path(operator.personal_root) / "home"
    unix_user = operator.unix_user or settings.isolation_user_prefix + "op"
    baseline = build_child_env(
        settings,
        unix_user=unix_user,
        home_dir=home,
        engine=engine,
    )
    fallback = baseline.get("PATH") or "/usr/local/bin:/usr/bin:/bin"
    cache_key = (operator.id, _rc_signature(home))
    with _CACHE_LOCK:
        cached = _PATH_CACHE.get(cache_key)
    if cached is not None:
        return cached
    try:
        ensure_os_tree(operator, settings)
        proc = spawn_as_operator(
            settings,
            operator,
            [_BASH, "--noprofile", "--norc", "-i", "-c", _probe_script()],
            cwd=Path(operator.personal_root),
            env=_probe_env(baseline, unix_user=unix_user, home=home),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            include_agent_tools=True,
            new_session=False,
        )
        if proc.stdout is None or proc.stderr is None:
            kill_process(proc)
            raise _PathProbeError("spawn")
        resolved = _parse_path(_read_bounded(proc, (proc.stdout, proc.stderr)))
        with _CACHE_LOCK:
            _PATH_CACHE[cache_key] = resolved
        return resolved
    except _PathProbeError as error:
        category = error.category
    except Exception:
        category = "exception"
    log.error(
        "operator PATH resolve failed operator=%s category=%s",
        operator.id,
        category,
    )
    return fallback
