"""Recover the first WebSocket 429 retry that release Codex omits from its event stream."""
from __future__ import annotations

import math
import re
import sqlite3
import time
from contextlib import closing
from pathlib import Path

from awb_common import fs_identity

_RETRY_DELAY = re.compile(r'retrying sampling request \(\d+/\d+ in (\d+(?:\.\d+)?)(ms|s)\)')


class CodexRetryNotice:
    def __init__(self, home: Path, thread: str, turn: str, uid: int, gid: int):
        self.uid = uid
        self.gid = gid
        self.db = (home / "logs_2.sqlite").as_uri() + "?mode=ro"
        self.thread = thread
        self.turn = turn
        self.since = int(time.time()) - 60
        self.last_id = 0

    def read(self) -> dict | None:
        try:
            with fs_identity.as_operator(self.uid, self.gid), closing(sqlite3.connect(self.db, uri=True, timeout=0.1)) as db:
                db.execute("PRAGMA trusted_schema=OFF")
                row = db.execute(
                    "SELECT id, ts, ts_nanos, feedback_log_body FROM logs "
                    "WHERE thread_id=? AND ts>=? AND id>? AND target='codex_core::responses_retry' "
                    "ORDER BY ts DESC, ts_nanos DESC, id DESC LIMIT 1",
                    (self.thread, self.since, self.last_id),
                ).fetchone()
        except (sqlite3.Error, OSError):
            return None
        if not row:
            return None
        self.last_id, ts, nanos, body = row
        if not isinstance(ts, int) or not isinstance(nanos, int):
            return None
        if not isinstance(body, str) or f'turn_id={self.turn} ' not in body or not re.search(r'last status: 429\b', body):
            return None
        match = _RETRY_DELAY.search(body)
        seconds = None
        if match:
            delay = float(match[1]) / (1000 if match[2] == "ms" else 1)
            if not math.isfinite(delay):
                return None
            seconds = math.ceil(ts + nanos / 1e9 + delay - time.time())
            if seconds <= 0:
                return None
        return {"method": "error", "params": {
            "threadId": self.thread, "turnId": self.turn, "willRetry": True,
            "error": {"message": "Model rate limited", "awbRateLimitRetry": True,
                      "retrySeconds": seconds},
        }}
