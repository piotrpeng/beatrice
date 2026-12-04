"""Workspace content search: the rg command built, and its output parsed.

ripgrep itself is not exercised here — the image installs it, and these tests
run wherever. A stub binary stands in for it so the failure modes that matter
(cap reached, rg missing, rg failing) are covered deterministically.
"""

from __future__ import annotations

import json
import os

import pytest
import stat
import sys
import tempfile
import unittest
from pathlib import Path

from awb_node.workspace import fs as fsmod


def write_stub_rg(dirpath: Path, body: str) -> Path:
    """A fake `rg` that prints `body` (already-formatted stdout) and exits 0."""
    stub = dirpath / "rg"
    stub.write_text(f"#!{sys.executable}\nimport sys\nsys.stdout.write({body!r})\n")
    stub.chmod(stub.stat().st_mode | stat.S_IEXEC | stat.S_IXGRP | stat.S_IXOTH)
    return stub


def rg_match_line(path: str, line_no: int, text: str, spans: list[tuple[int, int]]) -> str:
    return (
        json.dumps(
            {
                "type": "match",
                "data": {
                    "path": {"text": path},
                    "line_number": line_no,
                    "lines": {"text": text},
                    "submatches": [{"start": s, "end": e} for s, e in spans],
                },
            }
        )
        + "\n"
    )


class RgCommandTests(unittest.TestCase):
    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 ripgrep 二进制（本机没有，起不来）')
    def test_literal_search_never_passes_the_pattern_to_a_shell(self) -> None:
        argv = fsmod._rg_command("a.b*", Path("/w"), case_sensitive=True)
        self.assertIn("--fixed-strings", argv)
        self.assertEqual(argv[-4:], ["--regexp", "a.b*", "--", "/w"])
        self.assertNotIn("--ignore-case", argv)

    def test_case_insensitive_by_default(self) -> None:
        argv = fsmod._rg_command("x", Path("/w"), case_sensitive=False)
        self.assertIn("--ignore-case", argv)

    def test_excludes_the_file_tree_ignore_dirs(self) -> None:
        argv = fsmod._rg_command("x", Path("/w"), case_sensitive=False)
        self.assertIn("!node_modules/", argv)
        # --hidden would walk into .git without this one.
        self.assertIn("!.git/", argv)

    def test_searches_hidden_files_like_the_desktop_does(self) -> None:
        # .claude/ is a hidden dir the file tree lists; search must reach it.
        self.assertIn("--hidden", fsmod._rg_command("x", Path("/w"), case_sensitive=False))

    def test_caps_matches_per_file_so_one_file_cannot_eat_the_budget(self) -> None:
        argv = fsmod._rg_command("x", Path("/w"), case_sensitive=False)
        self.assertIn(f"--max-count={fsmod.FS_GREP_MAX_PER_FILE}", argv)


class RgMatchParsingTests(unittest.TestCase):
    def parse(self, data: dict, base: str = "/w", start_rel: str = ""):
        return fsmod._rg_match_to_payload(data, Path(base), start_rel)

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 ripgrep 二进制（本机没有，起不来）')
    def test_maps_one_match_to_a_search_panel_row(self) -> None:
        row = self.parse(
            {
                "path": {"text": "/w/src/app.ts"},
                "line_number": 12,
                "lines": {"text": "const needle = 1\n"},
                "submatches": [{"start": 6, "end": 12}],
            }
        )
        self.assertEqual(
            row,
            {
                "relPath": "src/app.ts",
                "lineNumber": 12,
                "lineText": "const needle = 1",
                "submatches": [{"start": 6, "end": 12}],
            },
        )

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 ripgrep 二进制（本机没有，起不来）')
    def test_prefixes_the_worktree_rel_like_fs_tree_does(self) -> None:
        row = self.parse(
            {
                "path": {"text": "/w/src/app.ts"},
                "line_number": 1,
                "lines": {"text": "x"},
                "submatches": [{"start": 0, "end": 1}],
            },
            start_rel="wt",
        )
        self.assertEqual(row["relPath"], "wt/src/app.ts")

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 ripgrep 二进制（本机没有，起不来）')
    def test_long_line_is_cut_and_spans_clamped_to_what_is_sent(self) -> None:
        text = "x" * (fsmod.FS_GREP_MAX_LINE_BYTES - 3) + "needle"
        row = self.parse(
            {
                "path": {"text": "/w/min.js"},
                "line_number": 1,
                "lines": {"text": text},
                "submatches": [{"start": len(text) - 6, "end": len(text)}],
            }
        )
        self.assertEqual(len(row["lineText"]), fsmod.FS_GREP_MAX_LINE_BYTES)
        self.assertEqual(row["submatches"][0]["end"], fsmod.FS_GREP_MAX_LINE_BYTES)

    def test_drops_rows_with_no_usable_path_line_or_span(self) -> None:
        base = {
            "path": {"text": "/w/a.ts"},
            "line_number": 1,
            "lines": {"text": "x"},
            "submatches": [{"start": 0, "end": 1}],
        }
        self.assertIsNone(self.parse({**base, "path": {"text": ""}}))
        self.assertIsNone(self.parse({**base, "line_number": 0}))
        self.assertIsNone(self.parse({**base, "submatches": []}))
        self.assertIsNone(self.parse({**base, "path": {"text": "/elsewhere/a.ts"}}))


class FsGrepProcessTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name).resolve()
        (self.root / "src").mkdir()
        self._prev = os.environ.get("AWB_RIPGREP_BIN")

    def tearDown(self) -> None:
        if self._prev is None:
            os.environ.pop("AWB_RIPGREP_BIN", None)
        else:
            os.environ["AWB_RIPGREP_BIN"] = self._prev
        self._tmp.cleanup()

    def use_stub(self, stdout: str) -> None:
        os.environ["AWB_RIPGREP_BIN"] = str(write_stub_rg(self.root, stdout))

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 ripgrep 二进制（本机没有，起不来）')
    def test_returns_the_matches_ripgrep_reported(self) -> None:
        self.use_stub(
            rg_match_line(f"{self.root}/src/app.ts", 12, "const needle = 1", [(6, 12)])
            + rg_match_line(f"{self.root}/src/app.ts", 20, "needle again", [(0, 6)])
        )
        res = fsmod.fs_grep(self.root, pattern="needle")
        self.assertEqual([m["lineNumber"] for m in res["matches"]], [12, 20])
        self.assertEqual(res["matches"][0]["relPath"], "src/app.ts")
        self.assertFalse(res["truncated"])

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 ripgrep 二进制（本机没有，起不来）')
    def test_stops_at_max_matches_and_reports_truncated(self) -> None:
        self.use_stub(
            "".join(rg_match_line(f"{self.root}/a.ts", i, "needle", [(0, 6)]) for i in range(1, 50))
        )
        res = fsmod.fs_grep(self.root, pattern="needle", max_matches=5)
        self.assertEqual(len(res["matches"]), 5)
        self.assertTrue(res["truncated"])

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 ripgrep 二进制（本机没有，起不来）')
    def test_ignores_non_match_events_and_junk_lines(self) -> None:
        self.use_stub(
            '{"type":"begin","data":{}}\n'
            + "not json at all\n"
            + rg_match_line(f"{self.root}/a.ts", 1, "needle", [(0, 6)])
            + '{"type":"summary","data":{}}\n'
        )
        res = fsmod.fs_grep(self.root, pattern="needle")
        self.assertEqual(len(res["matches"]), 1)

    def test_missing_ripgrep_is_a_named_error(self) -> None:
        os.environ["AWB_RIPGREP_BIN"] = str(self.root / "nope-rg")
        with self.assertRaises(fsmod.FsError) as caught:
            fsmod.fs_grep(self.root, pattern="x")
        self.assertEqual(caught.exception.code, "fs_grep_unavailable")

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 ripgrep 二进制（本机没有，起不来）')
    def test_one_unreadable_file_does_not_fail_the_whole_search(self) -> None:
        # rg exits 2 on a permission error mid-walk but still finishes and emits
        # `summary`; the matches it did find must survive.
        stub = self.root / "rg"
        payload = (
            rg_match_line(f"{self.root}/a.ts", 1, "needle", [(0, 6)])
            + '{"type":"summary","data":{}}\n'
        )
        stub.write_text(
            f"#!{sys.executable}\nimport sys\n"
            f"sys.stdout.write({payload!r})\n"
            "sys.stderr.write('./secret.txt: Permission denied')\nsys.exit(2)\n"
        )
        stub.chmod(stub.stat().st_mode | stat.S_IEXEC)
        os.environ["AWB_RIPGREP_BIN"] = str(stub)
        res = fsmod.fs_grep(self.root, pattern="needle")
        self.assertEqual(len(res["matches"]), 1)

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 ripgrep 二进制（本机没有，起不来）')
    def test_ripgrep_failure_surfaces_its_stderr(self) -> None:
        stub = self.root / "rg"
        stub.write_text(
            f"#!{sys.executable}\nimport sys\nsys.stderr.write('boom')\nsys.exit(2)\n"
        )
        stub.chmod(stub.stat().st_mode | stat.S_IEXEC)
        os.environ["AWB_RIPGREP_BIN"] = str(stub)
        with self.assertRaises(fsmod.FsError) as caught:
            fsmod.fs_grep(self.root, pattern="x")
        self.assertEqual(caught.exception.code, "fs_grep_failed")
        self.assertIn("boom", caught.exception.message)

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 ripgrep 二进制（本机没有，起不来）')
    def test_no_matches_is_not_an_error(self) -> None:
        stub = self.root / "rg"
        stub.write_text(f"#!{sys.executable}\nimport sys\nsys.exit(1)\n")
        stub.chmod(stub.stat().st_mode | stat.S_IEXEC)
        os.environ["AWB_RIPGREP_BIN"] = str(stub)
        self.assertEqual(fsmod.fs_grep(self.root, pattern="x")["matches"], [])

    def test_empty_pattern_and_missing_dir_rejected_before_spawning(self) -> None:
        os.environ["AWB_RIPGREP_BIN"] = str(self.root / "nope-rg")
        with self.assertRaises(fsmod.FsError):
            fsmod.fs_grep(self.root, pattern="")
        with self.assertRaises(fsmod.FsError):
            fsmod.fs_grep(self.root, rel="missing", pattern="x")


if __name__ == "__main__":
    unittest.main()
