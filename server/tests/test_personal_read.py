"""个人根目录内的只读访问：桌面聊天里点开工作区之外的文件走这条路。

覆盖的是归属判定本身——哪些路径算「还在你自己的地盘上」，哪些必须拒绝。
写入不在这里，个人根目录只开只读。
"""

from __future__ import annotations

import os

import pytest
import tempfile
import unittest
from pathlib import Path

from awb_node.workspace import fs as fsmod


class PersonalPathScopeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "operators" / "alice"
        (self.root / "home" / ".claude" / "skills" / "foo").mkdir(parents=True)
        (self.root / "workspaces" / "proj").mkdir(parents=True)
        (self.root / "state" / "ssh").mkdir(parents=True)
        self.skill = self.root / "home" / ".claude" / "skills" / "foo" / "SKILL.md"
        self.skill.write_text("hello\n", encoding="utf-8")
        self.addCleanup(self.tmp.cleanup)

    @pytest.mark.skipif(os.name == "nt", reason='Windows 路径带盘符，绝对路径契约（以 / 开头）只在 POSIX 成立')
    def test_home_file_outside_any_workspace_resolves(self) -> None:
        target = fsmod.resolve_under_personal(self.root, str(self.skill))
        self.assertEqual(target, self.skill.resolve())

    @pytest.mark.skipif(os.name == "nt", reason='Windows 路径带盘符，绝对路径契约（以 / 开头）只在 POSIX 成立')
    def test_other_workspace_resolves(self) -> None:
        other = self.root / "workspaces" / "proj" / "a.txt"
        other.write_text("x", encoding="utf-8")
        self.assertEqual(fsmod.resolve_under_personal(self.root, str(other)), other.resolve())

    def test_outside_personal_root_rejected(self) -> None:
        with self.assertRaises(fsmod.FsError) as cm:
            fsmod.resolve_under_personal(self.root, "/etc/passwd")
        self.assertEqual(cm.exception.code, "fs_path_escape")

    @pytest.mark.skipif(os.name == "nt", reason='Windows 路径带盘符，绝对路径契约（以 / 开头）只在 POSIX 成立')
    def test_sibling_operator_rejected(self) -> None:
        bob = Path(self.tmp.name) / "operators" / "bob" / "home"
        bob.mkdir(parents=True)
        secret = bob / "notes.txt"
        secret.write_text("nope", encoding="utf-8")
        with self.assertRaises(fsmod.FsError) as cm:
            fsmod.resolve_under_personal(self.root, str(secret))
        self.assertEqual(cm.exception.code, "fs_path_escape")

    @pytest.mark.skipif(os.name == "nt", reason='Windows 路径带盘符，绝对路径契约（以 / 开头）只在 POSIX 成立')
    def test_runtime_state_rejected(self) -> None:
        target = self.root / "state" / "ssh" / "targets.json"
        target.write_text("{}", encoding="utf-8")
        with self.assertRaises(fsmod.FsError) as cm:
            fsmod.resolve_under_personal(self.root, str(target))
        self.assertEqual(cm.exception.code, "fs_path_forbidden")

    @pytest.mark.skipif(os.name == "nt", reason='Windows 路径带盘符，绝对路径契约（以 / 开头）只在 POSIX 成立')
    def test_symlink_pointing_out_rejected(self) -> None:
        link = self.root / "home" / "escape"
        os.symlink("/etc", link)
        with self.assertRaises(fsmod.FsError) as cm:
            fsmod.resolve_under_personal(self.root, str(link / "passwd"))
        self.assertEqual(cm.exception.code, "fs_path_escape")

    def test_relative_path_rejected(self) -> None:
        with self.assertRaises(fsmod.FsError) as cm:
            fsmod.resolve_under_personal(self.root, "home/.claude/skills/foo/SKILL.md")
        self.assertEqual(cm.exception.code, "fs_path_invalid")

    @pytest.mark.skipif(os.name == "nt", reason='Windows 路径带盘符，绝对路径契约（以 / 开头）只在 POSIX 成立')
    def test_traversal_back_inside_is_fine(self) -> None:
        # `..` 本身不是罪名——解析完还在个人根里就照常放行。
        weird = f"{self.root}/workspaces/../home/.claude/skills/foo/SKILL.md"
        self.assertEqual(fsmod.resolve_under_personal(self.root, weird), self.skill.resolve())

    def test_traversal_escaping_rejected(self) -> None:
        with self.assertRaises(fsmod.FsError):
            fsmod.resolve_under_personal(self.root, f"{self.root}/../bob/home/notes.txt")


class PersonalStatTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "home").mkdir()
        self.file = self.root / "home" / "a.txt"
        self.file.write_text("12345", encoding="utf-8")
        self.addCleanup(self.tmp.cleanup)

    @pytest.mark.skipif(os.name == "nt", reason='Windows 路径带盘符，绝对路径契约（以 / 开头）只在 POSIX 成立')
    def test_file(self) -> None:
        res = fsmod.personal_stat(self.root, str(self.file))
        self.assertEqual(res["type"], "file")
        self.assertEqual(res["size"], 5)
        self.assertGreater(res["mtime"], 0)

    @pytest.mark.skipif(os.name == "nt", reason='Windows 路径带盘符，绝对路径契约（以 / 开头）只在 POSIX 成立')
    def test_directory(self) -> None:
        self.assertEqual(fsmod.personal_stat(self.root, str(self.root / "home"))["type"], "dir")

    @pytest.mark.skipif(os.name == "nt", reason='Windows 路径带盘符，绝对路径契约（以 / 开头）只在 POSIX 成立')
    def test_missing(self) -> None:
        with self.assertRaises(fsmod.FsError) as cm:
            fsmod.personal_stat(self.root, str(self.root / "home" / "nope.txt"))
        self.assertEqual(cm.exception.code, "fs_not_found")

    @pytest.mark.skipif(os.name == "nt", reason='Windows 路径带盘符，绝对路径契约（以 / 开头）只在 POSIX 成立')
    def test_fifo_rejected(self) -> None:
        fifo = self.root / "home" / "pipe"
        os.mkfifo(fifo)
        with self.assertRaises(fsmod.FsError) as cm:
            fsmod.personal_stat(self.root, str(fifo))
        self.assertEqual(cm.exception.code, "fs_special_file")


if __name__ == "__main__":
    unittest.main()
