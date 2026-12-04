"""logging_setup：把 root logger 配起来，让 awb.* 的 INFO 真的出得来。

在这之前 ``server/`` 没有任何日志初始化，``awb.*`` 的 effective level 是 WARNING，
28 处 ``log.info`` 一条都没输出过。这里的测试锁住三件事：
1. 配过之后 INFO 真的落到 stdout/stderr 与文件；
2. 行格式固定（UTC 毫秒 + 级别 + logger 名 + op/sess 前缀），管理端按它反解；
3. ``log_context`` 压入的 operator/session 会自动出现在行里，且嵌套不串。

还有一条全仓命名规则：**文件名 = ``<归属>-<日期>.<扩展名>``**，归属可能是角色名，
也可能是 node_id —— 多个节点写同一个角色名就分不出是哪台机器。
"""

from __future__ import annotations

import io
import logging
import tempfile
import unittest
from pathlib import Path

from awb_common import log_context
from awb_common.log_context import bind
from awb_common.config import Settings
from awb_common.logging_setup import (
    AccessLogFilter,
    AwbFormatter,
    DailyFileHandler,
    FillerMessageFilter,
    LibraryNoiseFilter,
    configure_logging,
    log_dir,
    log_file_name,
    log_file_path,
    log_owner,
    normalize_level,
    parse_daily_name,
    parse_log_line,
    prune_daemon_logs,
    prune_daily_logs,
    reset_logging,
    rotate_daemon_log,
)


class NamingTests(unittest.TestCase):
    """规范名 ``<归属>-<日期>.<扩展名>``：归属可以是角色，也可以是「账号-子系统」。"""

    def test_owner_uses_node_id_for_execution_node(self) -> None:
        # 多台节点写同一个角色名（execution-node）就分不出是哪台机器，所以用 node_id。
        cp = Settings(data_dir=Path("."), role="control-plane")
        node = Settings(data_dir=Path("."), role="execution-node", node_id="node_a")
        self.assertEqual(log_owner(cp, "control-plane"), "control-plane")
        self.assertEqual(log_owner(node, "execution-node"), "node_a")

    def test_owner_falls_back_to_role_without_node_id(self) -> None:
        bare = Settings(data_dir=Path("."), role="execution-node")
        self.assertEqual(log_owner(bare, "execution-node"), "execution-node")

    def test_owner_is_filename_safe(self) -> None:
        # node_id 可能带斜杠/空格；进文件名前要洗成安全形状。
        weird = Settings(data_dir=Path("."), role="execution-node", node_id="a/b c")
        self.assertEqual(log_owner(weird, "execution-node"), "a_b_c")

    def test_file_name_puts_date_last_before_extension(self) -> None:
        self.assertEqual(log_file_name("node_a", "2026-09-15"), "node_a-2026-09-15.log")
        self.assertEqual(
            log_file_name("marcus", "2026-09-15", subsystem="ccmgr"),
            "marcus-ccmgr-2026-09-15.log",
        )
        self.assertEqual(
            log_file_name("marcus", "2026-09-15", subsystem="client-AB23-CD45", ext="jsonl"),
            "marcus-client-AB23-CD45-2026-09-15.jsonl",
        )


class ParseLogLineTests(unittest.TestCase):
    def test_parses_operator_and_session(self) -> None:
        row = parse_log_line(
            "2026-09-14T20:34:56.789+08:00 INFO  awb.rpc op=alice sess=s_9f2 hello world"
        )
        assert row is not None
        self.assertEqual(row["ts"], "2026-09-14T20:34:56.789+08:00")
        self.assertEqual(row["level"], "INFO")
        self.assertEqual(row["logger"], "awb.rpc")
        self.assertEqual(row["operator"], "alice")
        self.assertEqual(row["session"], "s_9f2")
        self.assertEqual(row["msg"], "hello world")

    def test_parses_without_context(self) -> None:
        row = parse_log_line("2026-09-14T20:34:56.789+08:00 WARNING awb.node startup banner")
        assert row is not None
        self.assertEqual(row["operator"], "")
        self.assertEqual(row["session"], "")
        self.assertEqual(row["msg"], "startup banner")

    def test_parses_beijing_offset(self) -> None:
        row = parse_log_line("2026-09-14T20:34:56.789+08:00 INFO awb.rpc op=alice hello")
        assert row is not None
        self.assertEqual(row["ts"], "2026-09-14T20:34:56.789+08:00")
        self.assertEqual(row["operator"], "alice")
        self.assertEqual(row["msg"], "hello")

    def test_rejects_continuation_line(self) -> None:
        # Traceback 续行不该被当成一条新记录。
        self.assertIsNone(parse_log_line("  File \"x.py\", line 3, in <module>"))


class FormatterTests(unittest.TestCase):
    def test_beijing_millisecond_timestamp(self) -> None:
        formatter = AwbFormatter("%(asctime)s %(levelname)s %(name)s %(context_prefix)s%(message)s")
        record = logging.LogRecord("awb.rpc", logging.INFO, __file__, 1, "hi", None, None)
        record.created, record.msecs = 1_700_000_000.25, 250.0  # 2023-11-14 22:13:20.250 UTC
        line = formatter.format(record)
        self.assertEqual(line, "2023-11-15T06:13:20.250+08:00 INFO awb.rpc hi")


class LogContextTests(unittest.TestCase):
    def test_nested_context_restores(self) -> None:
        self.assertIsNone(log_context.current_operator())
        with bind(operator="alice", session="s1"):
            self.assertEqual(log_context.current_operator(), "alice")
            self.assertEqual(log_context.current_session(), "s1")
            with bind(session="s2"):
                # 只覆盖传入的那一维：operator 保持外层值。
                self.assertEqual(log_context.current_operator(), "alice")
                self.assertEqual(log_context.current_session(), "s2")
            self.assertEqual(log_context.current_session(), "s1")
        self.assertIsNone(log_context.current_operator())
        self.assertIsNone(log_context.current_session())


class ConfigureLoggingTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.settings = Settings(data_dir=Path(self._tmp.name))
        self._previous_level = logging.getLogger().level

    def tearDown(self) -> None:
        # close 文件 handler，否则 Windows 上临时目录删不掉（文件仍被占用）。
        reset_logging()
        logging.getLogger().setLevel(self._previous_level)
        self._tmp.cleanup()

    def test_info_reaches_file_and_carries_context(self) -> None:
        configure_logging(self.settings, "execution-node")
        log = logging.getLogger("awb.rpc")
        with bind(operator="alice", session="s_9f2"):
            log.info("session opened")
        # logging 是同步的：写完这里立刻读文件即可。
        text = log_file_path(self.settings, "execution-node").read_text(encoding="utf-8")
        self.assertIn("op=alice sess=s_9f2 session opened", text)
        row = parse_log_line(text.strip().splitlines()[-1])
        assert row is not None
        self.assertEqual(row["operator"], "alice")
        self.assertEqual(row["logger"], "awb.rpc")

    def test_info_is_not_dropped(self) -> None:
        # 回归锁定：没有 root handler 时 INFO 会被静默丢弃（本项目的老毛病）。
        configure_logging(self.settings, "execution-node")
        self.assertTrue(logging.getLogger("awb.rpc").hasHandlers())
        self.assertLessEqual(logging.getLogger().getEffectiveLevel(), logging.INFO)

    def test_credentials_are_redacted(self) -> None:
        """日志既落盘又进管理端页面，请求里带的凭证不能跟着进去。

        真 lab 上 WS 行会带 ``?token=<节点票>``；在 stderr 上是一闪而过，落盘后
        就是一份可抄走的长期凭证。脱敏要覆盖它，且不能碰正常内容。
        """
        configure_logging(self.settings, "execution-node")
        log = logging.getLogger("uvicorn.error")
        log.info('WS /codex-app-server?token=eyJhbGciOiJIUzI1NiJ9.payload.sig [accepted]')
        log.info("normal line: daemon ready session=abc123")
        text = log_file_path(self.settings, "execution-node").read_text(encoding="utf-8")
        self.assertNotIn("eyJhbGciOiJIUzI1NiJ9", text)
        self.assertIn("token=<redacted>", text)
        self.assertIn("normal line: daemon ready session=abc123", text)

    def test_level_from_settings(self) -> None:
        self.settings.log_level = "warning"
        configure_logging(self.settings, "execution-node")
        self.assertEqual(logging.getLogger().getEffectiveLevel(), logging.WARNING)
        self.assertEqual(normalize_level("debug"), logging.DEBUG)
        self.assertEqual(normalize_level("nonsense"), logging.INFO)


class DailyRotationTests(unittest.TestCase):
    """按天切 / 单日上限续卷 / 按天保留 —— 全仓唯一一套日志治理规则。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _handler(self, **kw):
        h = DailyFileHandler(self.dir, "node", **kw)
        h.setFormatter(AwbFormatter("%(message)s"))
        return h

    @staticmethod
    def _emit(handler, msg, created):
        record = logging.LogRecord("awb.rpc", logging.INFO, "x", 1, msg, None, None)
        record.created = created
        handler.emit(record)

    def test_splits_by_beijing_day(self) -> None:
        handler = self._handler()
        self._emit(handler, "bj-1114-2359", 1_699_977_599.0)  # 2023-11-14 15:59:59 UTC = 北京 11-14 23:59:59
        self._emit(handler, "bj-1115-0000", 1_699_977_601.0)  # 2023-11-14 16:00:01 UTC = 北京 11-15 00:00:01
        self._emit(handler, "bj-1115-0759", 1_700_006_340.0)  # 2023-11-14 23:59 UTC = 北京 11-15 07:59
        self._emit(handler, "bj-1115-0801", 1_700_006_460.0)  # 2023-11-15 00:01 UTC = 北京 11-15 08:01
        handler.close()
        names = sorted(p.name for p in self.dir.glob("*.log*"))
        self.assertEqual(names, ["node-2023-11-14.log", "node-2023-11-15.log"])
        self.assertEqual((self.dir / "node-2023-11-14.log").read_text(encoding="utf-8"), "bj-1114-2359\n")
        self.assertEqual(
            (self.dir / "node-2023-11-15.log").read_text(encoding="utf-8"),
            "bj-1115-0000\nbj-1115-0759\nbj-1115-0801\n",
        )

    def test_rolls_within_day_past_size_cap(self) -> None:
        handler = self._handler(max_bytes_per_day=12, max_daily_backups=3)
        for i in range(6):
            self._emit(handler, f"line{i}-padding", 1_700_000_000.0)
        handler.close()
        names = sorted(p.name for p in self.dir.glob("*.log*"))
        # 单日上限 + 最多 3 卷：不再无限滚。
        self.assertLessEqual(len(names), 4)
        self.assertTrue(any(n.endswith(".log.1") for n in names))

    def test_caps_total_bytes_after_last_volume_fills(self) -> None:
        """写满最后一卷后不再无限增长——单日总字节数真正有上界。"""
        handler = self._handler(max_bytes_per_day=1024, max_daily_backups=1)
        line = "x" * 200
        for _ in range(50):
            self._emit(handler, line, 1_700_000_000.0)
        handler.close()
        total = sum(p.stat().st_size for p in self.dir.glob("*.log*"))
        # 最多两卷（seq 0 + seq 1），每卷上限 1024 字节，外加一行封顶提示。
        self.assertLessEqual(total, 2 * 1024 + 512)

    def test_reopening_full_file_same_day_still_caps(self) -> None:
        """同日重启以 append 打开已经写满的文件：下一次写入要能正确识别已满并封顶。"""
        handler = self._handler(max_bytes_per_day=100, max_daily_backups=1)
        big = "x" * 150
        self._emit(handler, big, 1_700_000_000.0)  # seq0 写满
        self._emit(handler, big, 1_700_000_000.0)  # 滚到 seq1，写满
        handler.close()
        # 模拟同日重启：新 handler 实例，_date 从 None 开始，重新以 append 打开 seq0。
        handler2 = self._handler(max_bytes_per_day=100, max_daily_backups=1)
        for _ in range(10):
            self._emit(handler2, big, 1_700_000_000.0)
        handler2.close()
        total = sum(p.stat().st_size for p in self.dir.glob("*.log*"))
        self.assertLessEqual(total, 3 * 250)

    def test_prune_by_day(self) -> None:
        (self.dir / "node-2020-01-01.log").write_text("old", encoding="utf-8")
        (self.dir / "node-2020-01-02.log.1").write_text("old", encoding="utf-8")
        (self.dir / "node-2026-09-14.log").write_text("new", encoding="utf-8")
        (self.dir / "unrelated-2020-01-01.log").write_text("other role", encoding="utf-8")
        removed = prune_daily_logs(self.dir, "node", retention_days=30, now=1_760_000_000.0)
        self.assertEqual(removed, 2)
        remaining = sorted(p.name for p in self.dir.glob("*.log*"))
        # 别的 role 不归它管。
        self.assertIn("node-2026-09-14.log", remaining)
        self.assertIn("unrelated-2020-01-01.log", remaining)
        self.assertNotIn("node-2020-01-01.log", remaining)

    def test_parse_daily_name(self) -> None:
        self.assertEqual(parse_daily_name("control-plane-2026-09-14.log"), "2026-09-14")
        self.assertEqual(parse_daily_name("execution-node-2026-09-14.log.2"), "2026-09-14")
        self.assertIsNone(parse_daily_name("helper.log"))
        self.assertIsNone(parse_daily_name("op_42.log"))


class DaemonRotationTests(unittest.TestCase):
    """daemon 日志：copytruncate 归档（不能改名，daemon 自己持有 fd）。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.now = 1_760_000_000.0  # 2025-10-09 UTC

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _log(self, name: str, text: str, mtime: float) -> Path:
        p = self.dir / name
        p.write_text(text, encoding="utf-8")
        import os

        os.utime(p, (mtime, mtime))
        return p

    def test_archives_stale_and_clears_current(self) -> None:
        p = self._log("ccmgr.log", "yesterday\n", self.now - 2 * 86400)
        archive = rotate_daemon_log(p, now=self.now)
        assert archive is not None
        # 归档主干跟当前文件同一主干（都是子系统名），operator 目录已经说明是谁的。
        self.assertTrue(archive.name.startswith("ccmgr-"), archive.name)
        self.assertEqual(archive.read_text(encoding="utf-8"), "yesterday\n")
        # 当前文件被清空、但文件本身还在（daemon 的 fd 仍有效）。
        self.assertEqual(p.read_text(encoding="utf-8"), "")

    def test_today_file_untouched(self) -> None:
        p = self._log("ccmgr.log", "today\n", self.now - 60)
        self.assertIsNone(rotate_daemon_log(p, now=self.now))
        self.assertEqual(p.read_text(encoding="utf-8"), "today\n")

    def test_empty_file_skipped(self) -> None:
        p = self._log("ccmgr.log", "", self.now - 2 * 86400)
        self.assertIsNone(rotate_daemon_log(p, now=self.now))

    def test_prune_archives(self) -> None:
        self._log("ccmgr-2020-01-01.log", "old", self.now)
        self._log("ccmgr-2025-10-08.log", "recent", self.now)
        removed = prune_daemon_logs(self.dir, retention_days=30, now=self.now)
        self.assertEqual(removed, 1)
        self.assertFalse((self.dir / "ccmgr-2020-01-01.log").exists())
        self.assertTrue((self.dir / "ccmgr-2025-10-08.log").exists())

    def test_prune_leaves_current_file(self) -> None:
        # 当前日志名是 ccmgr.log，没有日期，不该被保留期误删。
        self._log("ccmgr.log", "live", self.now - 100 * 86400)
        prune_daemon_logs(self.dir, retention_days=30, now=self.now)
        self.assertTrue((self.dir / "ccmgr.log").exists())


class AccessLogFilterTests(unittest.TestCase):
    """访问日志只留失败：2xx 是正常往返，量大且答不出「谁做了什么」。"""

    @staticmethod
    def _access(path: str, status: int, method: str = "POST") -> logging.LogRecord:
        return logging.LogRecord(
            "uvicorn.access", logging.INFO, "x", 1, '%s - "%s %s HTTP/1.1" %d',
            ("1.2.3.4:1", method, path, "HTTP/1.1", status), None,
        )

    def test_success_dropped(self) -> None:
        f = AccessLogFilter()
        for status in (200, 201, 204, 304):
            self.assertFalse(f.filter(self._access("/rpc", status)), status)

    def test_failures_kept(self) -> None:
        f = AccessLogFilter()
        for status in (400, 401, 403, 404, 409, 500, 503):
            self.assertTrue(f.filter(self._access("/rpc", status)), status)

    def test_noise_paths_dropped_even_when_failing(self) -> None:
        f = AccessLogFilter()
        for path in ("/health", "/ready", "/node/heartbeat", "/health?x=1"):
            self.assertFalse(f.filter(self._access(path, 503, method="GET")), path)

    def test_unexpected_shape_is_kept(self) -> None:
        # uvicorn 换过 args 形状：认不出来时宁可留下，不要吞掉未知的东西。
        f = AccessLogFilter()
        rec = logging.LogRecord("uvicorn.access", logging.INFO, "x", 1, "weird %s", ("only-one",), None)
        self.assertTrue(f.filter(rec))


class LibraryNoiseFilterTests(unittest.TestCase):
    """第三方库的 INFO 不是我们的信号；WARNING 起照留。"""

    @staticmethod
    def _rec(logger: str, level: int) -> logging.LogRecord:
        return logging.LogRecord(logger, level, "x", 1, "noise", (), None)

    def test_library_info_dropped(self) -> None:
        f = LibraryNoiseFilter()
        for name in ("watchfiles", "watchfiles.main", "websockets", "websockets.server"):
            self.assertFalse(f.filter(self._rec(name, logging.INFO)), name)

    def test_library_warning_kept(self) -> None:
        f = LibraryNoiseFilter()
        self.assertTrue(f.filter(self._rec("watchfiles", logging.WARNING)))

    def test_uvicorn_error_not_filtered(self) -> None:
        """uvicorn.error 刻意不丢：它带 WS 握手行（排查会话异常要的可见性），
        且那行 URL 里带 ``?token=``、要靠脱敏而不是靠丢弃来兜底。"""
        f = LibraryNoiseFilter()
        self.assertTrue(f.filter(self._rec("uvicorn.error", logging.INFO)))

    def test_our_own_loggers_untouched(self) -> None:
        f = LibraryNoiseFilter()
        for name in ("awb.rpc", "awb.ccmgr", "awb.cp", "uvicorn.access"):
            self.assertTrue(f.filter(self._rec(name, logging.INFO)), name)


class ConfigureLoggingFiltersTests(unittest.TestCase):
    """`configure_logging` 必须把这两道闸真装上（handler 上，uvicorn 覆盖不掉）。"""

    def test_filters_attached_to_handlers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            settings = Settings(data_dir=Path(tmp), role="execution-node", node_id="node_x")
            configure_logging(settings, "execution-node")
            try:
                root = logging.getLogger()
                library = [f for h in root.handlers for f in h.filters if isinstance(f, LibraryNoiseFilter)]
                access = logging.getLogger("uvicorn.access")
                self.assertTrue(library, "LibraryNoiseFilter 没挂在 handler 上")
                self.assertTrue(
                    any(isinstance(f, AccessLogFilter) for f in access.filters),
                    "AccessLogFilter 没挂在 uvicorn.access 上",
                )
                # 访问 logger 仍然 propagate 到 root，非 2xx 才走得到 handler。
                self.assertTrue(access.propagate)
            finally:
                reset_logging()


class FillerMessageFilterTests(unittest.TestCase):
    """整条零信息的填充行按精确串丢掉；近似但正常的行必须留。"""

    @staticmethod
    def _rec(msg: str, args: tuple = (), logger: str = "uvicorn.error") -> logging.LogRecord:
        return logging.LogRecord(logger, logging.INFO, "x", 1, msg, args, None)

    def test_known_filler_dropped(self) -> None:
        f = FillerMessageFilter()
        for msg in ("connection open", "Waiting for application startup.", "Waiting for application shutdown."):
            self.assertFalse(f.filter(self._rec(msg)), msg)

    def test_diagnostic_lines_kept(self) -> None:
        f = FillerMessageFilter()
        for msg in (
            "Started server process [7]",
            "Finished server process [7]",
            "Application startup complete.",
            "Shutting down",
            "Uvicorn running on http://0.0.0.0:8788 (Press CTRL+C to quit)",
        ):
            self.assertTrue(f.filter(self._rec(msg)), msg)

    def test_only_exact_match(self) -> None:
        """精确比对：消息里含 'connection open' 的正常日志不能被吞。"""
        f = FillerMessageFilter()
        self.assertTrue(f.filter(self._rec("connection opened for session abc")))
        self.assertTrue(f.filter(self._rec("cc-mgr connection open operator=alice")))
        # 带 args 的行渲染后才比对（uvicorn 的 WS 握手行就走 args）。
        self.assertTrue(f.filter(self._rec('%s - "WebSocket %s" [accepted]', ("1.2.3.4:1", "/cc-mgr"))))


if __name__ == "__main__":
    unittest.main()
