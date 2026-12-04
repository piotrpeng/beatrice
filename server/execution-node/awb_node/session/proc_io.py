"""Collect a child's stdout/stderr without letting its output grow node memory.

The node is one root process shared by every operator; ``communicate()`` buffers
whatever the child prints, so one chatty command could exhaust it.
"""

from __future__ import annotations

import os
import select
import subprocess
import time
from typing import BinaryIO, Callable


def kill_process(proc: subprocess.Popen[bytes]) -> None:
    try:
        proc.terminate()
        proc.wait(timeout=0.2)
        return
    except Exception:
        pass
    try:
        proc.kill()
    except Exception:
        pass
    try:
        proc.wait(timeout=1.0)
    except Exception:
        pass


def read_pipes_bounded(
    proc: subprocess.Popen[bytes],
    streams: tuple[BinaryIO, ...],
    *,
    deadline: float,
    max_bytes: int,
    stop_on_overflow: bool,
    on_chunk: Callable[[int, bytes], None] | None = None,
) -> tuple[list[bytes], str | None]:
    """Read every stream to EOF, keeping at most ``max_bytes`` in total.

    Returns one buffer per stream plus why reading stopped early: ``"timeout"``
    or ``"output_limit"`` (the process has been killed), or ``None``. With
    ``stop_on_overflow=False`` bytes past the cap are drained and dropped, so the
    command still runs to completion.
    """
    bufs = [bytearray() for _ in streams]
    index = {stream.fileno(): i for i, stream in enumerate(streams)}
    live = set(index)
    kept = 0
    while live:
        remaining = deadline - time.monotonic()
        readable = select.select(list(live), [], [], remaining)[0] if remaining > 0 else []
        if not readable:
            kill_process(proc)
            return [bytes(b) for b in bufs], "timeout"
        for fd in readable:
            chunk = os.read(fd, 4096)
            if not chunk:
                live.discard(fd)
                continue
            if on_chunk is not None:
                on_chunk(index[fd], chunk)
            room = max_bytes - kept
            if len(chunk) > room:
                if stop_on_overflow:
                    kill_process(proc)
                    return [bytes(b) for b in bufs], "output_limit"
                chunk = chunk[:room]
            bufs[index[fd]] += chunk
            kept += len(chunk)
    return [bytes(b) for b in bufs], None


def read_tail_bounded(
    proc: subprocess.Popen[bytes], stream: BinaryIO, *, deadline: float, tail_bytes: int
) -> tuple[bytes, bool]:
    """Read one stream to EOF keeping only its last ``tail_bytes``; the bool is "timed out" (process killed)."""
    buf = bytearray()
    fd = stream.fileno()
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
            kill_process(proc)
            return bytes(buf[-tail_bytes:]), True
        chunk = os.read(fd, 65536)
        if not chunk:
            return bytes(buf[-tail_bytes:]), False
        buf += chunk
        if len(buf) > 2 * tail_bytes:
            del buf[:-tail_bytes]
