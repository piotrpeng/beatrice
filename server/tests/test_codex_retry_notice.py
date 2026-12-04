import os
import sqlite3

from awb_node.session.codex_retry_notice import CodexRetryNotice


def test_retry_notice_targets_active_turn_and_emits_once(tmp_path, monkeypatch):
    monkeypatch.setattr("awb_node.session.codex_retry_notice.time.time", lambda: 1001)
    reader = CodexRetryNotice(tmp_path, "thread-a", "turn-a", os.getuid(), os.getgid())
    assert reader.read() is None
    with sqlite3.connect(tmp_path / "logs_2.sqlite") as db:
        db.execute("CREATE TABLE logs(id INTEGER PRIMARY KEY, thread_id, ts, ts_nanos, target, feedback_log_body)")
        def log(thread, turn, status, seconds):
            db.execute("INSERT INTO logs VALUES(NULL,?,1000,0,'codex_core::responses_retry',?)",
                       (thread, f"retrying sampling request (1/5 in {seconds}s)... turn_id={turn} retries=1 "
                                f"sampling_error=exceeded retry limit, last status: {status}"))
        log("thread-a", "other", 429, 219)
        log("thread-b", "turn-a", 429, 219)
        db.commit()
        assert reader.read() is None
        log("thread-a", "turn-a", 502, 219)
        db.commit()
        assert reader.read() is None
        log("thread-a", "turn-a", 429, 219)
        db.commit()
        params = reader.read()["params"]
        assert params["threadId"] == "thread-a" and params["turnId"] == "turn-a"
        assert params["willRetry"] and params["error"]["retrySeconds"] == 218
        assert reader.read() is None
