from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from awb_node.workspace import fs as fsmod


class ReadTaskOutputTests(unittest.TestCase):
    """`read_task_output` 的可读范围与尾部截断。

    输出文件在工作区之外(operator HOME 下的 Claude 临时目录),所以校验完全靠
    「HOME 归属 + tasks/<taskId>.output 形状」两条 —— 这组用例就是那条边界。
    """

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.tasks = self.home / "tmp" / "claude-1" / "proj" / "sess" / "tasks"
        self.tasks.mkdir(parents=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write(self, task_id: str, text: str) -> Path:
        target = self.tasks / f"{task_id}.output"
        target.write_bytes(text.encode("utf-8"))
        return target

    def test_reads_whole_small_file(self) -> None:
        target = self._write("abc123", "hello\nworld\n")
        res = fsmod.read_task_output(str(target), "abc123", home_dir=self.home)
        assert res is not None
        self.assertEqual(res["content"], "hello\nworld\n")
        self.assertEqual(res["size"], 12)
        self.assertFalse(res["truncated"])

    def test_reads_only_tail_of_large_file(self) -> None:
        target = self._write("abc123", "x" * 5000 + "TAIL")
        res = fsmod.read_task_output(
            str(target), "abc123", home_dir=self.home, tail_bytes=1024
        )
        assert res is not None
        self.assertTrue(res["truncated"])
        self.assertEqual(len(res["content"]), 1024)
        self.assertTrue(res["content"].endswith("TAIL"))
        self.assertEqual(res["size"], 5004)

    def test_missing_file_returns_none(self) -> None:
        res = fsmod.read_task_output(
            str(self.tasks / "nope.output"), "nope", home_dir=self.home
        )
        self.assertIsNone(res)

    def test_rejects_path_outside_home(self) -> None:
        outside = Path(self.tmp.name) / "tasks"
        outside.mkdir()
        target = outside / "abc123.output"
        target.write_text("secret", encoding="utf-8")
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_task_output(str(target), "abc123", home_dir=self.home)
        self.assertEqual(ctx.exception.code, "fs_path_escape")

    def test_rejects_file_belonging_to_another_task(self) -> None:
        target = self._write("other", "not yours")
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_task_output(str(target), "abc123", home_dir=self.home)
        self.assertEqual(ctx.exception.code, "fs_path_forbidden")

    def test_rejects_file_outside_tasks_dir(self) -> None:
        target = self.home / "abc123.output"
        target.write_text("nope", encoding="utf-8")
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_task_output(str(target), "abc123", home_dir=self.home)
        self.assertEqual(ctx.exception.code, "fs_path_forbidden")

    def test_rejects_relative_path(self) -> None:
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_task_output("tasks/abc123.output", "abc123", home_dir=self.home)
        self.assertEqual(ctx.exception.code, "fs_path_invalid")

    def test_rejects_task_id_with_separator(self) -> None:
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_task_output(
                str(self.tasks / "abc.output"), "../abc", home_dir=self.home
            )
        self.assertEqual(ctx.exception.code, "bad_params")

    def test_symlink_out_of_home_is_rejected(self) -> None:
        if os.name == "nt":
            self.skipTest("creating unprivileged symlinks requires Windows developer mode")
        secret = Path(self.tmp.name) / "secret.txt"
        secret.write_text("credentials", encoding="utf-8")
        link = self.tasks / "abc123.output"
        link.symlink_to(secret)
        # resolve() 跟随符号链接,目标落在 HOME 外 → 归属校验拦下。
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_task_output(str(link), "abc123", home_dir=self.home)
        self.assertEqual(ctx.exception.code, "fs_path_escape")

    def test_symlink_to_other_home_file_is_rejected(self) -> None:
        if os.name == "nt":
            self.skipTest("creating unprivileged symlinks requires Windows developer mode")
        credentials = self.home / ".credentials.json"
        credentials.write_text("token", encoding="utf-8")
        link = self.tasks / "abc123.output"
        link.symlink_to(credentials)
        # 真实路径仍在 HOME 内,但形状校验对 resolve 后的路径再来一遍 → 拦下。
        with self.assertRaises(fsmod.FsError) as ctx:
            fsmod.read_task_output(str(link), "abc123", home_dir=self.home)
        self.assertEqual(ctx.exception.code, "fs_path_forbidden")


if __name__ == "__main__":
    unittest.main()
