"""git 探针的两条不变量：子进程不带 Server 的秘密，且不以 root 跑。

工作区里的 ``.git/config`` 由用户和 Claude 完全掌控，而 git 会执行其中若干配置项。
这两条任何一条破了，工作区里的一句配置就能拿到 root 或拿到控制面凭证——靠人肉
review 盯不住，所以在这里钉死。
"""

from __future__ import annotations

import os

import pytest
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from awb_node.git import git_probe


class GitEnvAllowlistTest(unittest.TestCase):
    def test_server_secrets_never_reach_the_child(self) -> None:
        secrets = {
            "AWB_ADMIN_TOKEN": "admin-secret",
            "AWB_MYSQL_PASSWORD": "db-secret",
            "MYSQL_DSN": "mysql://u:p@h/db",
            "ANTHROPIC_API_KEY": "sk-secret",
            "AWB_CONFIG": "/etc/awb.toml",
        }
        with mock.patch.dict(os.environ, {**secrets, "PATH": "/usr/bin"}, clear=True):
            env = git_probe.git_env()
        for key in secrets:
            self.assertNotIn(key, env)
        self.assertNotIn("admin-secret", "".join(env.values()))
        self.assertEqual(env["PATH"], "/usr/bin")

    def test_only_the_allowlist_passes_through(self) -> None:
        with mock.patch.dict(
            os.environ,
            {"PATH": "/usr/bin", "TZ": "UTC", "SOME_OTHER_VAR": "x"},
            clear=True,
        ):
            env = git_probe.git_env()
        self.assertNotIn("SOME_OTHER_VAR", env)
        self.assertEqual(env["TZ"], "UTC")

    def test_home_is_not_inherited(self) -> None:
        # 宿主 gitconfig(core.autocrlf 之类)不该渗进 operator 的仓库。
        with mock.patch.dict(os.environ, {"PATH": "/usr/bin", "HOME": "/root"}, clear=True):
            env = git_probe.git_env()
        self.assertNotIn("HOME", env)

    def test_safe_directory_is_process_local(self) -> None:
        # 混合属主的导入目录(root 解包、随后 chown)不该报 dubious ownership;
        # 降权之后这个开关不再是安全相关的,但必须仍然只作用于本次子进程。
        with mock.patch.dict(os.environ, {"PATH": "/usr/bin"}, clear=True):
            env = git_probe.git_env()
        self.assertEqual(env["GIT_CONFIG_COUNT"], "1")
        self.assertEqual(env["GIT_CONFIG_KEY_0"], "safe.directory")
        self.assertEqual(env["GIT_CONFIG_VALUE_0"], "*")

    def test_extra_env_is_applied(self) -> None:
        with mock.patch.dict(os.environ, {"PATH": "/usr/bin"}, clear=True):
            env = git_probe.git_env({"GIT_OPTIONAL_LOCKS": "0"})
        self.assertEqual(env["GIT_OPTIONAL_LOCKS"], "0")
        self.assertEqual(env["GIT_TERMINAL_PROMPT"], "0")


class DropPrivilegesTest(unittest.TestCase):
    def test_no_identity_means_no_preexec(self) -> None:
        self.assertIsNone(git_probe.drop_privileges_preexec(None, None))
        self.assertIsNone(git_probe.drop_privileges_preexec(1000, None))
        self.assertIsNone(git_probe.drop_privileges_preexec(None, 1000))

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 setuid/setgid 降权（本机没有 preexec_fn）')
    def test_identity_produces_a_preexec(self) -> None:
        self.assertIsNotNone(git_probe.drop_privileges_preexec(1000, 1000))


class RunGitDemotionTest(unittest.TestCase):
    """run_git 必须把身份交给 subprocess，而不是自己 setuid 或干脆忘了传。"""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    @pytest.mark.skipif(os.name == "nt", reason='需要 POSIX 的 setuid/setgid 降权（本机没有 preexec_fn）')
    def test_passes_preexec_and_scrubbed_env(self) -> None:
        with mock.patch.object(git_probe.subprocess, "run") as run:
            with mock.patch.dict(
                os.environ, {"PATH": "/usr/bin", "AWB_ADMIN_TOKEN": "secret"}, clear=True
            ):
                git_probe.run_git(
                    Path(self.tmp.name), ["status", "--porcelain"], uid=1000, gid=1000, timeout=5
                )
        kwargs = run.call_args.kwargs
        self.assertIsNotNone(kwargs["preexec_fn"])
        self.assertNotIn("AWB_ADMIN_TOKEN", kwargs["env"])
        self.assertEqual(kwargs["cwd"], self.tmp.name)
        self.assertFalse(kwargs["check"])

    def test_missing_identity_still_runs_but_undemoted(self) -> None:
        # 非 POSIX 单测 / 没有 operator 上下文:不降权,但环境白名单照旧生效。
        with mock.patch.object(git_probe.subprocess, "run") as run:
            with mock.patch.dict(
                os.environ, {"PATH": "/usr/bin", "MYSQL_DSN": "secret"}, clear=True
            ):
                git_probe.run_git(Path(self.tmp.name), ["--version"], uid=None, gid=None, timeout=5)
        kwargs = run.call_args.kwargs
        self.assertIsNone(kwargs["preexec_fn"])
        self.assertNotIn("MYSQL_DSN", kwargs["env"])

    def test_real_git_still_works(self) -> None:
        """白名单没削到 git 自己跑不起来(PATH / GIT_EXEC_PATH 都在里面)。"""
        root = Path(self.tmp.name)
        try:
            init = git_probe.run_git(root, ["init", "-q"], uid=None, gid=None, timeout=30, text=True)
        except FileNotFoundError:
            self.skipTest("git not installed")
        self.assertEqual(init.returncode, 0, init.stderr)
        probe = git_probe.run_git(
            root, ["rev-parse", "--is-inside-work-tree"], uid=None, gid=None, timeout=30, text=True
        )
        self.assertEqual(probe.returncode, 0, probe.stderr)
        self.assertEqual(probe.stdout.strip(), "true")


class ProbeCallersUseTheSharedRunnerTest(unittest.TestCase):
    """三处探针都必须走 git_probe，不能各自 subprocess.run 拼环境。

    这条是回归护栏:曾经三个文件各抄一份 os.environ.copy(),漏掉一处就是漏掉
    整条边界。
    """

    def test_no_probe_module_copies_the_server_env(self) -> None:
        pkg = Path(__file__).resolve().parents[1] / "execution-node" / "awb_node"
        for name in ("git/git_status.py", "workspace/worktree.py", "git/review_evidence.py"):
            text = (pkg / name).read_text(encoding="utf-8")
            self.assertNotIn("os.environ.copy()", text, f"{name} 又开始复制 Server 环境了")
            self.assertIn("git_probe", text, f"{name} 没走共用的 git 探针")


if __name__ == "__main__":
    unittest.main()
