"""operator_diagnostics：日志文件的白名单、规范名、按天清单与单文件下载。

锁住的判据：
- **规范名** ``<归属>-<日期>.<扩展名>``：daemon 当前文件不带日期也要补上；
- 越界/猜测的 ``rel`` 查不到（白名单派生，不拼路径）。
"""

from __future__ import annotations

import os
import tempfile
import time
import unittest
from pathlib import Path

from awb_common.admin import operator_diagnostics as diag
from awb_common.logging_setup import log_date


def _today() -> str:
    return log_date()


class HousekeepTests(unittest.TestCase):
    def test_store_failure_does_not_raise(self) -> None:
        class _Store:
            @staticmethod
            def list_operators():
                raise RuntimeError("db down")

        self.assertEqual(
            diag.housekeep_daemon_logs(_Store()),
            {"rotated": 0, "pruned": 0},
        )


class ExportDayTests(unittest.TestCase):
    """「下载这一天」：只收指定日期的原始文件，不把别的日子混进来。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _decoded(self, blob: dict) -> bytes:
        import base64

        return base64.b64decode(blob["b64"])

    def test_service_logs_only_given_day(self) -> None:
        logs = self.data / "logs"
        logs.mkdir(parents=True)
        (logs / "node_a-2026-09-14.log").write_text("day14\n", encoding="utf-8")
        (logs / "node_a-2026-09-14.log.1").write_text("day14 extra\n", encoding="utf-8")
        (logs / "node_a-2026-09-15.log").write_text("day15\n", encoding="utf-8")
        (logs / "control-plane-2026-09-14.log").write_text("cp day14\n", encoding="utf-8")

        files = diag.collect_day_files(self.data, date="2026-09-14", service=True)
        names = sorted(f["name"] for f in files)
        # 只收 09-14；09-15 不进来。
        self.assertEqual(
            names,
            ["control-plane-2026-09-14.log", "node_a-2026-09-14.log", "node_a-2026-09-14.log.1"],
        )
        self.assertIn(b"day14", self._decoded(next(f for f in files if f["name"] == "node_a-2026-09-14.log")))

    def test_operator_daemons_only_given_day(self) -> None:
        root = self.data / "operators" / "alice"
        (root / "state" / "ccmgr").mkdir(parents=True)
        (root / "state" / "codex").mkdir(parents=True)
        (root / "state" / "ccmgr" / "ccmgr.log").write_text("current cc\n", encoding="utf-8")
        (root / "state" / "ccmgr" / "ccmgr-2026-09-14.log").write_text("archived day14\n", encoding="utf-8")
        (root / "state" / "ccmgr" / "ccmgr-2026-09-10.log").write_text("archived day10\n", encoding="utf-8")
        (root / "state" / "codex" / "codex.log").write_text("codex current\n", encoding="utf-8")

        op = _FakeOperator("op-1", "alice", home_dir=str(root / "home"))
        files = diag.collect_day_files(self.data, date="2026-09-14", operator_rows=[op])
        names = sorted(f["name"] for f in files)
        # 当天的归档必在；09-10 的归档不进来。当前文件只承载今天的内容，查过去某天不带它。
        self.assertIn("alice-ccmgr-2026-09-14.log", names)
        self.assertNotIn("alice-ccmgr-2026-09-10.log", names)
        self.assertNotIn("alice-codex-2026-09-14.log", names)

    def test_current_daemon_file_included_for_today(self) -> None:
        """查**今天**时当前文件要在：它承载的就是今天的内容（归档还没发生）。"""
        root = self.data / "operators" / "alice"
        (root / "state" / "ccmgr").mkdir(parents=True)
        (root / "state" / "ccmgr" / "ccmgr.log").write_text("today\n", encoding="utf-8")
        op = _FakeOperator("op-1", "alice", home_dir=str(root / "home"))

        files = diag.collect_day_files(self.data, date=_today(), operator_rows=[op])
        names = [f["name"] for f in files]
        self.assertEqual(names, ["alice-ccmgr-%s.log" % _today()])

    def test_every_account_listed_with_its_own_content(self) -> None:
        """各账号的 daemon 文件同名（``ccmgr/ccmgr.log``）：全部列出，下载各归各，不互相顶掉。"""
        ops = []
        for name in ("alice", "bob"):
            root = self.data / "operators" / name
            (root / "state" / "ccmgr").mkdir(parents=True)
            (root / "state" / "ccmgr" / "ccmgr.log").write_text(f"{name} cc\n", encoding="utf-8")
            ops.append(_FakeOperator(f"op-{name}", name, home_dir=str(root / "home")))

        rows = diag.list_day_files(self.data, date=_today(), operator_rows=ops)
        self.assertEqual(
            sorted(r["name"] for r in rows),
            ["alice-ccmgr-%s.log" % _today(), "bob-ccmgr-%s.log" % _today()],
        )
        for row in rows:
            blob = diag.read_day_file_bytes(self.data, date=_today(), rel=row["rel"], operator_rows=ops)
            assert blob is not None
            self.assertEqual(self._decoded(blob).decode(), f"{row['owner']} cc\n")
        exported = diag.collect_day_files(self.data, date=_today(), operator_rows=ops)
        self.assertEqual(sorted(self._decoded(f).decode() for f in exported), ["alice cc\n", "bob cc\n"])

    def test_current_file_belongs_to_its_last_write_day(self) -> None:
        """当前文件归最后一次写入那天（北京时间）：好几天没写过的不算今天的。"""
        root = self.data / "operators" / "alice"
        (root / "state" / "ccmgr").mkdir(parents=True)
        current = root / "state" / "ccmgr" / "ccmgr.log"
        current.write_text("stale\n", encoding="utf-8")
        written = time.time() - 3 * 86400
        os.utime(current, (written, written))
        op = _FakeOperator("op-1", "alice", home_dir=str(root / "home"))

        self.assertEqual(diag.list_day_files(self.data, date=_today(), operator_rows=[op]), [])
        rows = diag.list_day_files(self.data, date=log_date(written), operator_rows=[op])
        self.assertEqual([r["name"] for r in rows], ["alice-ccmgr-%s.log" % log_date(written)])

    def test_empty_files_not_listed(self) -> None:
        root = self.data / "operators" / "alice"
        (root / "state" / "codex").mkdir(parents=True)
        (root / "state" / "codex" / "codex.log").write_bytes(b"")
        (self.data / "logs").mkdir()
        (self.data / "logs" / f"node_a-{_today()}.log").write_bytes(b"")
        op = _FakeOperator("op-1", "alice", home_dir=str(root / "home"))

        self.assertEqual(diag.list_day_files(self.data, date=_today(), service=True, operator_rows=[op]), [])

    def test_skips_oversize_files(self) -> None:
        from awb_common.admin import operator_diagnostics as d

        logs = self.data / "logs"
        logs.mkdir(parents=True)
        big = logs / "node_a-2026-09-14.log"
        big.write_bytes(b"x" * (d.EXPORT_MAX_BYTES_PER_FILE + 1))
        self.assertEqual(diag.collect_day_files(self.data, date="2026-09-14", service=True), [])


class FileListAndDownloadTests(unittest.TestCase):
    """页面单位是「文件」：先清单，再按 rel 下载某一个。rel 只当查表键，不拼路径。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_list_then_download_service_log(self) -> None:
        logs = self.data / "logs"
        logs.mkdir(parents=True)
        # 用 bytes 写，避免 Windows 文本模式把 \n 翻成 \r\n 影响字节数断言。
        (logs / "node_a-2026-09-14.log").write_bytes(b"hello day14\n")
        (logs / "node_a-2026-09-15.log").write_bytes(b"day15\n")

        rows = diag.list_day_files(self.data, date="2026-09-14", service=True)
        self.assertEqual([r["rel"] for r in rows], ["logs/node_a-2026-09-14.log"])
        self.assertEqual(rows[0]["bytes"], len(b"hello day14\n"))
        self.assertEqual(rows[0]["name"], "node_a-2026-09-14.log")
        self.assertEqual(rows[0]["owner"], "node_a")

        got = diag.read_day_file_bytes(
            self.data, date="2026-09-14", rel="logs/node_a-2026-09-14.log", service=True
        )
        assert got is not None
        self.assertEqual(got["name"], "node_a-2026-09-14.log")
        self.assertIn(b"hello day14", self._decoded(got))

    @staticmethod
    def _decoded(blob: dict) -> bytes:
        import base64

        return base64.b64decode(blob["b64"])

    def test_download_rejects_rel_outside_whitelist(self) -> None:
        logs = self.data / "logs"
        logs.mkdir(parents=True)
        (logs / "node_a-2026-09-14.log").write_text("x\n", encoding="utf-8")
        # 越界路径、其它日期的文件、不存在的名字——都查不到（白名单派生的，不拼路径）。
        for bad in ("../../etc/passwd", "logs/node_a-2026-09-15.log", "logs/nope.log"):
            self.assertIsNone(
                diag.read_day_file_bytes(
                    self.data, date="2026-09-14", rel=bad, service=True
                ),
                bad,
            )

    def test_legacy_current_file_does_not_duplicate_canonical_name(self) -> None:
        """升级前进来的 ``<operator_id>.log`` 与现行 ``<子系统>.log`` 只能出现一次。

        两者内容不同、规范名却相同（都补上同一个子系统段），同时列出会让下载互相覆盖。
        优先现行名。
        """
        root = self.data / "operators" / "alice"
        (root / "state" / "ccmgr").mkdir(parents=True)
        (root / "state" / "ccmgr" / "ccmgr.log").write_text("canonical\n", encoding="utf-8")
        (root / "state" / "ccmgr" / "op-1.log").write_text("legacy\n", encoding="utf-8")
        op = _FakeOperator("op-1", "alice", home_dir=str(root / "home"))

        rows = diag.list_day_files(self.data, date=_today(), operator_rows=[op])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["name"], "alice-ccmgr-%s.log" % _today())
        got = diag.read_day_file_bytes(
            self.data, date=_today(), rel=rows[0]["rel"], operator_rows=[op]
        )
        assert got is not None
        self.assertIn(b"canonical", self._decoded(got))

    def test_legacy_current_file_still_listed_before_migration(self) -> None:
        """还没被迁移合并时（daemon 自升级后没重启过），遗留文件仍要能下到。"""
        root = self.data / "operators" / "alice"
        (root / "state" / "ccmgr").mkdir(parents=True)
        (root / "state" / "ccmgr" / "op-1.log").write_text("legacy only\n", encoding="utf-8")
        op = _FakeOperator("op-1", "alice", home_dir=str(root / "home"))

        rows = diag.list_day_files(self.data, date=_today(), operator_rows=[op])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["name"], "alice-ccmgr-%s.log" % _today())


class _FakeOperator:
    """节点侧 Operator 的最小形状：name 存的是 user_id，username 从 personal_root 推。"""

    def __init__(self, op_id: str, username: str, *, home_dir: str | None = None) -> None:
        self.id = op_id
        self.name = op_id  # 节点侧 name 列 = user_id（历史约定）
        self.username = username
        self.personal_root = f"/data/operators/{username}"
        self.home_dir = home_dir or self.personal_root + "/home"
        self.display_name = "Marcus"


if __name__ == "__main__":
    unittest.main()
