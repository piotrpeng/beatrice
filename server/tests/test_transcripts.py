from __future__ import annotations

import os

import pytest
import tempfile
import unittest
from pathlib import Path

from awb_node.workspace import fs as fsmod


class ClaudeTranscriptTests(unittest.TestCase):
    """`list_agent_transcripts` / `read_agent_transcript` 的可读范围与增量语义。

    会话记录在工作区之外(operator HOME 的 claude-home),所以边界完全靠
    「HOME 归属 + projects/**.jsonl 形状」两条 —— 这组用例就是那条边界,
    外加 jsonl 增量读取必须整行对齐。
    """

    agent = "claude-code"

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.projects = self.home / ".xdt-server" / "v1" / "claude-home" / "projects"
        self.projects.mkdir(parents=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write(self, rel: str, text: str) -> Path:
        target = self.projects / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(text.encode("utf-8"))
        return target

    def _list(self, **kwargs):
        return fsmod.list_agent_transcripts(agent=self.agent, home_dir=self.home, **kwargs)

    def _read(self, path, **kwargs):
        return fsmod.read_agent_transcript(
            str(path), agent=self.agent, home_dir=self.home, **kwargs
        )

    # --- list ---

    def test_lists_session_and_subagent_transcripts(self) -> None:
        self._write("-work-proj/aaa.jsonl", '{"a":1}\n')
        self._write("-work-proj/aaa/subagents/bbb.jsonl", '{"b":1}\n')
        self._write("-work-proj/notes.md", "ignored")
        res = self._list()
        names = sorted(Path(item["path"]).name for item in res["files"])
        self.assertEqual(names, ["aaa.jsonl", "bbb.jsonl"])
        self.assertFalse(res["truncated"])

    def test_missing_projects_dir_is_empty_not_error(self) -> None:
        empty_home = Path(self.tmp.name) / "fresh-operator"
        empty_home.mkdir()
        res = fsmod.list_agent_transcripts(agent=self.agent, home_dir=empty_home)
        self.assertEqual(res["files"], [])

    def test_since_ms_filters_old_files(self) -> None:
        old = self._write("-work-proj/old.jsonl", '{"a":1}\n')
        new = self._write("-work-proj/new.jsonl", '{"a":2}\n')
        os.utime(old, (1_000_000, 1_000_000))
        os.utime(new, (2_000_000, 2_000_000))
        res = self._list(since_ms=1_500_000_000)
        self.assertEqual([Path(f["path"]).name for f in res["files"]], ["new.jsonl"])

    def test_max_files_marks_truncated(self) -> None:
        for i in range(5):
            self._write(f"-work-proj/s{i}.jsonl", '{"a":1}\n')
        res = self._list(max_files=3)
        self.assertEqual(len(res["files"]), 3)
        self.assertTrue(res["truncated"])

    def test_symlinked_transcript_is_skipped(self) -> None:
        if os.name == "nt":
            self.skipTest("creating unprivileged symlinks requires Windows developer mode")
        outside = Path(self.tmp.name) / "outside.jsonl"
        outside.write_text('{"secret":1}\n', encoding="utf-8")
        link = self.projects / "-work-proj" / "link.jsonl"
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(outside)
        res = self._list()
        self.assertEqual(res["files"], [])

    # --- read ---

    def test_reads_whole_file(self) -> None:
        target = self._write("-work-proj/aaa.jsonl", '{"a":1}\n{"a":2}\n')
        res = self._read(target)
        assert res is not None
        self.assertEqual(res["content"], '{"a":1}\n{"a":2}\n')
        self.assertTrue(res["eof"])
        self.assertEqual(res["nextOffset"], res["size"])
        self.assertFalse(res["reset"])

    def test_incremental_read_resumes_at_offset(self) -> None:
        target = self._write("-work-proj/aaa.jsonl", '{"a":1}\n')
        first = self._read(target)
        assert first is not None
        target.write_bytes(b'{"a":1}\n{"a":2}\n')
        second = self._read(target, offset=first["nextOffset"])
        assert second is not None
        self.assertEqual(second["content"], '{"a":2}\n')

    def test_partial_line_is_left_for_next_round(self) -> None:
        target = self._write("-work-proj/aaa.jsonl", '{"a":1}\n{"a":2}\n{"a":3}\n')
        res = self._read(target, max_bytes=12)
        assert res is not None
        # max_bytes 被抬到 64KiB 下限,所以这里应当一次读完并对齐到行尾。
        self.assertTrue(res["content"].endswith("\n"))
        self.assertTrue(res["eof"])

    def test_offset_beyond_size_resets(self) -> None:
        target = self._write("-work-proj/aaa.jsonl", '{"a":1}\n')
        res = self._read(target, offset=9999)
        assert res is not None
        self.assertTrue(res["reset"])
        self.assertEqual(res["offset"], 0)
        self.assertEqual(res["content"], '{"a":1}\n')

    def test_missing_file_returns_none(self) -> None:
        res = self._read(self.projects / "-work-proj" / "gone.jsonl")
        self.assertIsNone(res)

    def test_rejects_path_outside_projects_root(self) -> None:
        outside = self.home / ".xdt-server" / "v1" / "claude-home" / "settings.jsonl"
        outside.write_text('{"token":"x"}\n', encoding="utf-8")
        with self.assertRaises(fsmod.FsError) as ctx:
            self._read(outside)
        self.assertEqual(ctx.exception.code, "fs_path_escape")

    def test_rejects_non_jsonl_file(self) -> None:
        target = self._write("-work-proj/notes.md", "hi")
        with self.assertRaises(fsmod.FsError) as ctx:
            self._read(target)
        self.assertEqual(ctx.exception.code, "fs_path_forbidden")

    def test_rejects_symlink_escaping_root(self) -> None:
        if os.name == "nt":
            self.skipTest("creating unprivileged symlinks requires Windows developer mode")
        outside = Path(self.tmp.name) / "outside.jsonl"
        outside.write_text('{"secret":1}\n', encoding="utf-8")
        link = self.projects / "-work-proj" / "link.jsonl"
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(outside)
        with self.assertRaises(fsmod.FsError) as ctx:
            self._read(link)
        self.assertEqual(ctx.exception.code, "fs_path_escape")

    def test_rejects_relative_path(self) -> None:
        with self.assertRaises(fsmod.FsError) as ctx:
            self._read("-work-proj/aaa.jsonl")
        self.assertEqual(ctx.exception.code, "fs_path_invalid")


class CodexTranscriptTests(unittest.TestCase):
    """codex 的 rollout 记录：``codex-home/{sessions,archived_sessions}/**.jsonl``。

    只读 claude-home 的话，AWB / SSH 上 codex 会话的技能用量统计恒为 0 —— 看起来
    像"没人用技能"，而不是像一个 bug。
    """

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        codex_home = self.home / ".xdt-server" / "v1" / "codex-home"
        self.sessions = codex_home / "sessions"
        self.archived = codex_home / "archived_sessions"
        # codex 按 年/月/日 分目录放 rollout
        (self.sessions / "2026" / "06" / "11").mkdir(parents=True)
        self.archived.mkdir(parents=True)
        self.claude_projects = self.home / ".xdt-server" / "v1" / "claude-home" / "projects"
        self.claude_projects.mkdir(parents=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _rollout(self, thread_id: str) -> Path:
        target = self.sessions / "2026" / "06" / "11" / f"rollout-2026-06-11-{thread_id}.jsonl"
        target.write_text('{"type":"session_meta"}\n', encoding="utf-8")
        return target

    def test_lists_nested_rollouts_and_archived(self) -> None:
        live = self._rollout("t1")
        old = self.archived / "rollout-2026-05-01-t0.jsonl"
        old.write_text('{"a":1}\n', encoding="utf-8")
        res = fsmod.list_agent_transcripts(agent="codex", home_dir=self.home)
        names = sorted(Path(f["path"]).name for f in res["files"])
        self.assertEqual(names, [old.name, live.name])

    def test_codex_does_not_see_claude_transcripts(self) -> None:
        (self.claude_projects / "-work-proj").mkdir(parents=True)
        (self.claude_projects / "-work-proj" / "aaa.jsonl").write_text(
            '{"a":1}\n', encoding="utf-8"
        )
        res = fsmod.list_agent_transcripts(agent="codex", home_dir=self.home)
        self.assertEqual(res["files"], [])

    def test_claude_does_not_see_codex_rollouts(self) -> None:
        self._rollout("t1")
        res = fsmod.list_agent_transcripts(agent="claude-code", home_dir=self.home)
        self.assertEqual(res["files"], [])

    @pytest.mark.skipif(os.name == "nt", reason='POSIX 路径与 LF 行尾契约（本机是盘符路径 + CRLF）')
    def test_reads_a_rollout(self) -> None:
        target = self._rollout("t1")
        res = fsmod.read_agent_transcript(str(target), agent="codex", home_dir=self.home)
        assert res is not None
        self.assertEqual(res["content"], '{"type":"session_meta"}\n')

    def test_claude_agent_cannot_read_a_codex_rollout(self) -> None:
        """可读范围按 agent 分,不能拿一个 agent 的名义读另一个的记录。"""
        target = self._rollout("t1")
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_agent_transcript(str(target), agent="claude-code", home_dir=self.home)
        self.assertEqual(ctx.exception.code, "fs_path_escape")

    def test_rejects_path_outside_codex_roots(self) -> None:
        outside = self.home / ".xdt-server" / "v1" / "codex-home" / "history.jsonl"
        outside.write_text('{"token":"x"}\n', encoding="utf-8")
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_agent_transcript(str(outside), agent="codex", home_dir=self.home)
        self.assertEqual(ctx.exception.code, "fs_path_escape")


class TranscriptAgentParamTests(unittest.TestCase):
    """agent 必填,缺参数 / 取值非法一律报错,不给默认值。"""

    def test_list_rejects_missing_or_unknown_agent(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            for bad in ("", "claude", "Codex", "pi"):
                with self.assertRaises(fsmod.FsError) as ctx:
                    fsmod.list_agent_transcripts(agent=bad, home_dir=Path(td))
                self.assertEqual(ctx.exception.code, "transcript_agent_invalid", bad)
            with self.assertRaises(TypeError):
                fsmod.list_agent_transcripts(home_dir=Path(td))  # type: ignore[call-arg]

    def test_read_rejects_missing_or_unknown_agent(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            with self.assertRaises(fsmod.FsError) as ctx:
                fsmod.read_agent_transcript("/x/y.jsonl", agent="", home_dir=Path(td))
            self.assertEqual(ctx.exception.code, "transcript_agent_invalid")

    @pytest.mark.skipif(os.name == "nt", reason='POSIX 路径与 LF 行尾契约（本机是盘符路径 + CRLF）')
    def test_transcript_roots_match_the_dirs_the_engines_actually_use(self) -> None:
        """记录目录与供给 / spawn 时用的那两处必须是同一个目录。

        漂开的失败方式是静默的：列表恒空，桌面判成"这个 operator 没跑过会话"。
        """
        from awb_node.session.codex_host import codex_home_dir

        personal = Path("/data/operators/alice")
        roots = fsmod._agent_transcript_roots("codex", personal / "home", personal)
        for root in roots:
            self.assertEqual(root.parent, codex_home_dir(personal))

        claude_roots = fsmod._agent_transcript_roots("claude-code", personal / "home", personal)
        from awb_node.session.workflow_progress import resolve_claude_config_dir

        self.assertEqual(
            claude_roots, [resolve_claude_config_dir(personal / "home") / "projects"]
        )


if __name__ == "__main__":
    unittest.main()
