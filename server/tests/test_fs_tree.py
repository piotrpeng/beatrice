"""Unit tests for fs_tree one-shot workspace walk (desktop @ scan)."""

from __future__ import annotations

import json
import shutil
import tempfile
import unittest
from pathlib import Path

import pytest
from awb_node.workspace import fs as fsmod

_needs_fd = pytest.mark.skipif(
    shutil.which(fsmod._fd_bin()) is None,
    reason="需要节点镜像里的 fd 二进制（fdfind，或 AWB_FD_BIN 指定），这里没装",
)


class FsTreeTests(unittest.TestCase):
    @_needs_fd
    def test_walks_nested_and_ignores_noise(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text("hi", encoding="utf-8")
            (root / "src").mkdir()
            (root / "src" / "main.py").write_text("x", encoding="utf-8")
            (root / "node_modules").mkdir()
            (root / "node_modules" / "pkg").mkdir()
            (root / "node_modules" / "pkg" / "index.js").write_text("1", encoding="utf-8")
            (root / ".git").mkdir()
            (root / ".git" / "config").write_text("x", encoding="utf-8")
            (root / ".claude").mkdir()
            (root / ".claude" / "agents").mkdir()
            (root / ".claude" / "agents" / "helper.md").write_text("a", encoding="utf-8")

            res = fsmod.fs_tree(root, cap=2000)
            paths = {item["relPath"] for item in res["items"]}
            self.assertIn("README.md", paths)
            self.assertIn("src", paths)
            self.assertIn("src/main.py", paths)
            self.assertIn(".claude", paths)
            self.assertIn(".claude/agents", paths)
            self.assertIn(".claude/agents/helper.md", paths)
            self.assertNotIn("node_modules", paths)
            self.assertNotIn("node_modules/pkg/index.js", paths)
            self.assertNotIn(".git", paths)
            self.assertFalse(res["truncated"])

    @_needs_fd
    def test_max_depth_truncates_deep_entries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "a" / "b" / "c").mkdir(parents=True)
            (root / "a" / "b" / "c" / "d.txt").write_text("deep", encoding="utf-8")
            (root / "top.txt").write_text("top", encoding="utf-8")

            shallow = {i["relPath"] for i in fsmod.fs_tree(root, cap=2000, max_depth=2)["items"]}
            self.assertIn("a", shallow)
            self.assertIn("top.txt", shallow)
            self.assertNotIn("a/b/c", shallow)
            self.assertNotIn("a/b/c/d.txt", shallow)

            full = {i["relPath"] for i in fsmod.fs_tree(root, cap=2000, max_depth=12)["items"]}
            self.assertLessEqual({"a", "a/b", "a/b/c", "a/b/c/d.txt", "top.txt"}, full)

    @_needs_fd
    def test_surfaces_both_engines_dot_dirs(self) -> None:
        """`@` 扫描必须同时放行两个引擎的点目录与它们共享的 .agents。

        桌面侧走的是 fs_tree 这条路(fsBridge 的白名单只兜 fs_list BFS 那条
        fallback),所以这里漏了就是 Codex 会话在 `@` 里看不到自己的技能目录 ——
        实测过:只放 .claude 时客户端拿到的清单里 .codex / .agents 直接消失。
        """
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for engine_dir in (".claude", ".codex", ".agents"):
                (root / engine_dir / "skills" / "demo").mkdir(parents=True)
                (root / engine_dir / "skills" / "demo" / "SKILL.md").write_text(
                    "x", encoding="utf-8"
                )
            # 其它点目录仍要藏住 —— 放行是白名单,不是"点目录全放开"
            (root / ".awb-upload-tmp").mkdir()
            (root / ".awb-upload-tmp" / "junk").write_text("x", encoding="utf-8")
            (root / ".env").write_text("SECRET=1", encoding="utf-8")

            paths = {item["relPath"] for item in fsmod.fs_tree(root, cap=2000)["items"]}
            for engine_dir in (".claude", ".codex", ".agents"):
                self.assertIn(engine_dir, paths)
                self.assertIn(f"{engine_dir}/skills/demo/SKILL.md", paths)
            self.assertNotIn(".awb-upload-tmp", paths)
            self.assertNotIn(".env", paths)

    @_needs_fd
    def test_cap_truncates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for i in range(30):
                (root / f"f{i}.txt").write_text("x", encoding="utf-8")
            res = fsmod.fs_tree(root, cap=5)
            self.assertEqual(len(res["items"]), 5)
            self.assertTrue(res["truncated"])

    @_needs_fd
    def test_empty_dir_survives(self) -> None:
        """`fd --type d` reports directories directly, so an empty one still
        shows up — unlike a files-only walk (e.g. `rg --files`), which would
        never see a directory with nothing in it."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "empty").mkdir()
            paths = {item["relPath"] for item in fsmod.fs_tree(root, cap=2000)["items"]}
            self.assertIn("empty", paths)

    @_needs_fd
    def test_gitignored_file_still_shown(self) -> None:
        """The file tree shows the workspace as it actually is, not a search
        index — `.gitignore` must not hide anything from it."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".gitignore").write_text("generated/\n", encoding="utf-8")
            (root / "generated").mkdir()
            (root / "generated" / "out.js").write_text("x", encoding="utf-8")
            paths = {item["relPath"] for item in fsmod.fs_tree(root, cap=2000)["items"]}
            self.assertIn("generated", paths)
            self.assertIn("generated/out.js", paths)

    @_needs_fd
    def test_hides_operator_state_and_symlinked_escapes(self) -> None:
        """Workspace == personal root: `state/` stays invisible. Symlinks
        (also into state, or a linked `.claude`) are never walked."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "state" / "daemon").mkdir(parents=True)
            (root / "state" / "daemon" / "secret.sock").write_text("x", encoding="utf-8")
            (root / "statements").mkdir()
            (root / "statements" / "q1.md").write_text("x", encoding="utf-8")
            (root / "link-to-state").symlink_to(root / "state")
            (root / "file-link").symlink_to(root / "state" / "daemon" / "secret.sock")
            outside = root / "state" / "outside-claude"
            outside.mkdir()
            (outside / "leak.md").write_text("x", encoding="utf-8")
            (root / ".claude").symlink_to(outside)

            paths = {item["relPath"] for item in fsmod.fs_tree(root, personal_root=root)["items"]}
            self.assertFalse(any(p == "state" or p.startswith("state/") for p in paths), paths)
            self.assertIn("statements/q1.md", paths)
            self.assertFalse(any("secret" in p or "leak" in p for p in paths), paths)
            self.assertNotIn("link-to-state", paths)
            self.assertNotIn("file-link", paths)

    @_needs_fd
    def test_relpaths_under_subpath(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "pkg" / "src").mkdir(parents=True)
            (root / "pkg" / "src" / "a.py").write_text("x", encoding="utf-8")
            items = fsmod.fs_tree(root, rel="pkg")["items"]
            self.assertEqual(
                {(i["type"], i["name"], i["relPath"]) for i in items},
                {("dir", "src", "pkg/src"), ("file", "a.py", "pkg/src/a.py")},
            )

    @_needs_fd
    def test_byte_budget_truncates_deep_entries_first(self) -> None:
        """长中文路径的项目清单超过调用方给的字节额度时，按额度截断、先丢深层。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            deep = root / "顶层目录" / ("很长的中文子目录名" * 6)
            deep.mkdir(parents=True)
            (root / "浅层文件.md").write_text("x", encoding="utf-8")
            for i in range(400):
                (deep / f"需求说明文档-{i:04d}.md").write_text("x", encoding="utf-8")

            full = fsmod.fs_tree(root)
            self.assertFalse(full["truncated"])
            self.assertEqual(len(full["items"]), 403)

            budget = 20_000
            cut = fsmod.fs_tree(root, max_bytes=budget)
            self.assertTrue(cut["truncated"])
            self.assertLess(len(cut["items"]), 403)
            encoded = json.dumps(cut["items"], ensure_ascii=False, separators=(",", ":")).encode()
            self.assertLessEqual(len(encoded), budget)
            paths = {i["relPath"] for i in cut["items"]}
            self.assertIn("浅层文件.md", paths)
            self.assertIn("顶层目录", paths)

    def test_missing_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(fsmod.FsError) as ctx:
                fsmod.fs_tree(root, rel="nope")
            self.assertEqual(ctx.exception.code, "fs_not_found")


if __name__ == "__main__":
    unittest.main()
