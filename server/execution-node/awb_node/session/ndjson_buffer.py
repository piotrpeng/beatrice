"""Byte framing shared by NDJSON transports; never emit an unfinished record."""
from __future__ import annotations

from collections.abc import Iterator


class NdjsonBuffer:
    """Retain chunks without rescanning/copying the growing unfinished line.

    Completed records are returned as fragments so their one-time join can be
    moved off an event loop. There is deliberately no message length limit.
    """

    def __init__(self) -> None:
        self._parts: list[bytes] = []

    def _complete(self, part: bytes) -> list[bytes]:
        parts, self._parts = self._parts, []
        parts.append(part)
        return parts

    def feed(self, chunk: bytes, *, block: bool = False) -> Iterator[list[bytes]]:
        if block:
            # The whole new chunk is scanned once, never the retained fragments.
            end = chunk.rfind(b"\n") + 1
            if end:
                yield self._complete(chunk if end == len(chunk) else chunk[:end])
                if end < len(chunk):
                    self._parts.append(chunk[end:])
            elif chunk:
                self._parts.append(chunk)
            return

        start = 0
        while (end := chunk.find(b"\n", start) + 1) > 0:
            yield self._complete(chunk[start:end])
            start = end
        if start < len(chunk):
            self._parts.append(chunk if start == 0 else chunk[start:])

    def finish(self) -> list[bytes]:
        parts, self._parts = self._parts, []
        return parts
