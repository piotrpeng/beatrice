"""Unit tests for AWB interactive term (no live PTY required for most cases)."""

from __future__ import annotations

import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from awb_common.store.types import Operator, Workspace
from awb_common.isolation import build_bwrap_command
from awb_node.session.term import (
    CLOSE_REASON_CAPACITY,
    TermError,
    TermHost,
    TermSession,
    _MAX_SESSIONS_PER_OPERATOR,
    _MAX_SESSIONS_PER_WORKSPACE,
    _is_control_json,
    discover_term_hide_paths,
    operator_term_helper_dir,
    pick_shell,
    resolve_workspace_root,
    strip_agent_env,
    write_term_bashrc,
    write_term_deny_bin,
)


def _op(root: Path) -> Operator:
    return Operator(
        id="op_test",
        name="alice",
        display_name="Alice",
        personal_root=str(root),
        created_at="2026-01-01T00:00:00+08:00",
        unix_user="awb_alice",
        unix_uid=30001,
        unix_gid=30001,
        home_dir=str(root / "home"),
    )


class TermHelpersTest(unittest.TestCase):
    def test_control_json_resize(self) -> None:
        obj = _is_control_json('{"type":"resize","cols":120,"rows":40}')
        assert obj is not None
        self.assertEqual(obj["type"], "resize")
        self.assertEqual(obj["cols"], 120)

    def test_control_json_rejects_raw_prompt(self) -> None:
        self.assertIsNone(_is_control_json("echo hello"))
        self.assertIsNone(_is_control_json("{not json"))
        self.assertIsNone(_is_control_json('{"cols":1}'))  # no type

    def test_pick_shell_allowlisted(self) -> None:
        shell = pick_shell()
        self.assertTrue(shell.endswith("bash") or shell.endswith("sh"))

    def test_resolve_workspace_ok(self) -> None:
        with TemporaryDirectory() as td:
            root = Path(td)
            ws_path = root / "workspaces" / "default"
            ws_path.mkdir(parents=True)
            op = _op(root)
            store = MagicMock()
            store.get_workspace.return_value = Workspace(
                id="ws_1",
                operator_id=op.id,
                name="default",
                path=str(ws_path),
                created_at="t",
            )
            resolved = resolve_workspace_root(store, op, "default")
            self.assertEqual(resolved, ws_path.resolve())

    def test_resolve_workspace_escape(self) -> None:
        with TemporaryDirectory() as td:
            root = Path(td) / "op"
            root.mkdir()
            outside = Path(td) / "outside"
            outside.mkdir()
            op = _op(root)
            store = MagicMock()
            store.get_workspace.return_value = Workspace(
                id="ws_1",
                operator_id=op.id,
                name="evil",
                path=str(outside),
                created_at="t",
            )
            with self.assertRaises(TermError) as ctx:
                resolve_workspace_root(store, op, "evil")
            self.assertEqual(ctx.exception.code, "fs_path_escape")

    def test_resolve_workspace_missing_key(self) -> None:
        with TemporaryDirectory() as td:
            op = _op(Path(td))
            store = MagicMock()
            with self.assertRaises(TermError) as ctx:
                resolve_workspace_root(store, op, "")
            self.assertEqual(ctx.exception.code, "bad_params")

    def test_resolve_workspace_not_found(self) -> None:
        with TemporaryDirectory() as td:
            op = _op(Path(td))
            store = MagicMock()
            store.get_workspace.return_value = None
            with self.assertRaises(TermError) as ctx:
                resolve_workspace_root(store, op, "nope")
            self.assertEqual(ctx.exception.code, "not_found")

    def test_resolve_workspace_rejects_state_dir(self) -> None:
        with TemporaryDirectory() as td:
            root = Path(td)
            state = root / "state"
            state.mkdir(parents=True)
            op = _op(root)
            store = MagicMock()
            store.get_workspace.return_value = Workspace(
                id="ws_1",
                operator_id=op.id,
                name="state",
                path=str(state),
                created_at="t",
            )
            with self.assertRaises(TermError) as ctx:
                resolve_workspace_root(store, op, "state")
            self.assertEqual(ctx.exception.code, "fs_path_forbidden")

    def test_strip_agent_env_removes_creds(self) -> None:
        env = {
            "PATH": "/usr/bin",
            "HOME": "/tmp/home",
            "ANTHROPIC_API_KEY": "sk-secret",
            "ANTHROPIC_BASE_URL": "http://127.0.0.1:1",
            "CLAUDE_CODE_OAUTH_TOKEN": "oauth",
            "CC_MGR_FOO": "1",
            "TERM": "xterm-256color",
        }
        out = strip_agent_env(env)
        self.assertEqual(out.get("PATH"), "/usr/bin")
        self.assertEqual(out.get("TERM"), "xterm-256color")
        self.assertNotIn("ANTHROPIC_API_KEY", out)
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", out)
        self.assertNotIn("CC_MGR_FOO", out)

    def test_deny_bin_stubs_exist(self) -> None:
        with TemporaryDirectory() as td:
            bin_dir = write_term_deny_bin(Path(td))
            claude = bin_dir / "claude"
            self.assertTrue(claude.is_file())
            body = claude.read_text(encoding="utf-8")
            self.assertIn("disabled in the interactive terminal", body)

    def test_bwrap_term_mode_skips_ccmgr_and_hides_claude(self) -> None:
        with TemporaryDirectory() as td:
            root = Path(td) / "alice"
            (root / "home").mkdir(parents=True)
            ws = root / "workspaces" / "default"
            ws.mkdir(parents=True)
            state = root / "state"
            (state / "ccmgr").mkdir(parents=True)
            # Fake claude binary to hide.
            fake = Path(td) / "claude-bin"
            fake.write_text("#!/bin/sh\necho real\n", encoding="utf-8")
            op = _op(root)
            op.home_dir = str(root / "home")
            hidden = discover_term_hide_paths(op)
            self.assertTrue(any(Path(p).resolve() == state.resolve() for p in hidden))
            helper = operator_term_helper_dir(
                settings=SimpleNamespace(data_dir=Path(td) / "data"), operator=op
            )
            # 平台侧目录：root 所有，不在 operator HOME 里（HOME 可被 operator 换成软链）。
            self.assertTrue(str(helper).replace("\\", "/").endswith(f"/data/term-helpers/{op.id}"))
            self.assertFalse(str(helper).startswith(str(Path(op.home_dir))))
            argv = build_bwrap_command(
                op,
                ["/bin/bash", "-i"],
                cwd=ws,
                uid=30001,
                gid=30001,
                include_agent_tools=False,
                hide_paths=[str(fake), str(state)],
            )
            joined = " ".join(argv)
            self.assertNotIn("/opt/awb/cc-mgr", joined)
            self.assertIn("/dev/null", joined)
            self.assertIn(str(fake.resolve()), joined)
            # state/ must not be bound or tmpfs-recreated (empty dir is still visible).
            self.assertNotIn(str(state.resolve()), joined)
            self.assertIn(f"--bind {root.resolve() / 'home'}", joined)
            self.assertIn(f"--bind {root.resolve() / 'workspaces'}", joined)
            bind_i = argv.index("--bind")
            null_i = argv.index("/dev/null")
            self.assertGreater(null_i, bind_i)


class TermHostLruTest(unittest.TestCase):
    def test_caps_are_workspace_scoped(self) -> None:
        """单工作区那道闸是用户实际撞到的;账号级只是内存兜底，必须更宽。"""
        self.assertEqual(_MAX_SESSIONS_PER_WORKSPACE, 8)
        self.assertGreater(_MAX_SESSIONS_PER_OPERATOR, _MAX_SESSIONS_PER_WORKSPACE)

    def _make_session(
        self, fd: int, workspace: str, closed: list[tuple[int, str | None]]
    ) -> TermSession:
        s = TermSession(
            operator_id="op_test",
            workspace=workspace,
            master_fd=fd,
            pid=1000 + fd,
            proc=None,
            cols=80,
            rows=24,
        )

        def _close(reason: str | None = None) -> None:
            if s.closed:
                return
            s.closed = True
            if reason is not None:
                s.close_reason = reason
            closed.append((fd, reason))

        s.close = _close  # type: ignore[method-assign]
        return s

    def test_stop_operator_closes_only_that_operators_shells(self) -> None:
        """账号停用时这个人的终端全断，别人的不动。"""
        host = TermHost(settings=MagicMock(), store=MagicMock())
        closed: list[tuple[int, str | None]] = []
        mine = [self._make_session(fd, "alpha", closed) for fd in (21, 22)]
        other = self._make_session(23, "alpha", closed)
        other.operator_id = "op_other"
        for s in (*mine, other):
            host._register(s)
        host.stop_operator(MagicMock(id="op_test"))
        self.assertEqual(sorted(fd for fd, _ in closed), [21, 22])
        self.assertEqual(list(host._sessions), ["23"])

    def test_evicts_least_recently_active_within_workspace(self) -> None:
        host = TermHost(settings=MagicMock(), store=MagicMock())
        closed: list[tuple[int, str | None]] = []
        with patch("awb_node.session.term._MAX_SESSIONS_PER_WORKSPACE", 3):
            # 注册会把 last_activity 刷成当前时间，之后再钉住以便比较。
            s1 = self._make_session(11, "alpha", closed)
            s2 = self._make_session(12, "alpha", closed)
            s3 = self._make_session(13, "alpha", closed)
            host._register(s1)
            host._register(s2)
            host._register(s3)
            s1.last_activity_at = 1.0
            s2.last_activity_at = 2.0
            s3.last_activity_at = 3.0
            self.assertEqual(len(host._sessions), 3)
            self.assertEqual(closed, [])

            # 第 4 条：淘汰同工作区里最久未活动的 s1，并标记原因。
            s4 = self._make_session(14, "alpha", closed)
            host._register(s4)
            s4.last_activity_at = 4.0
            self.assertEqual(closed, [(11, CLOSE_REASON_CAPACITY)])
            self.assertNotIn("11", host._sessions)
            self.assertIn("14", host._sessions)
            self.assertEqual(len(host._sessions), 3)

            # 把 s2 烫热，下一个被回收的应是 s3。
            s2.last_activity_at = 10.0
            s5 = self._make_session(15, "alpha", closed)
            host._register(s5)
            self.assertEqual(closed, [(11, CLOSE_REASON_CAPACITY), (13, CLOSE_REASON_CAPACITY)])
            self.assertNotIn("13", host._sessions)
            self.assertIn("12", host._sessions)
            self.assertIn("15", host._sessions)

    def test_eviction_never_crosses_workspaces(self) -> None:
        """A 区开满不该杀掉 B 区的终端 —— 这是本次改造的核心判据。"""
        host = TermHost(settings=MagicMock(), store=MagicMock())
        closed: list[tuple[int, str | None]] = []
        with patch("awb_node.session.term._MAX_SESSIONS_PER_WORKSPACE", 2):
            a1 = self._make_session(21, "alpha", closed)
            a2 = self._make_session(22, "alpha", closed)
            b1 = self._make_session(31, "beta", closed)
            host._register(a1)
            host._register(a2)
            host._register(b1)
            a1.last_activity_at = 1.0
            a2.last_activity_at = 2.0
            b1.last_activity_at = 3.0

            # alpha 满员：新开一条 alpha 只淘汰 alpha 自己最旧的那条。
            a3 = self._make_session(23, "alpha", closed)
            host._register(a3)
            self.assertEqual(closed, [(21, CLOSE_REASON_CAPACITY)])
            self.assertIn("31", host._sessions)

            # beta 仍有余量，新开一条 beta 谁都不淘汰。
            b2 = self._make_session(32, "beta", closed)
            host._register(b2)
            self.assertEqual(closed, [(21, CLOSE_REASON_CAPACITY)])
            self.assertIn("31", host._sessions)

    def test_operator_cap_is_the_cross_workspace_backstop(self) -> None:
        """工作区隔离淘汰，但内存仍出自同一个容器 —— 账号级总量必须有底。"""
        host = TermHost(settings=MagicMock(), store=MagicMock())
        closed: list[tuple[int, str | None]] = []
        with patch("awb_node.session.term._MAX_SESSIONS_PER_WORKSPACE", 10), patch(
            "awb_node.session.term._MAX_SESSIONS_PER_OPERATOR", 2
        ):
            s1 = self._make_session(41, "alpha", closed)
            s2 = self._make_session(42, "beta", closed)
            host._register(s1)
            host._register(s2)
            s1.last_activity_at = 1.0
            s2.last_activity_at = 2.0

            # 第三个工作区，谁都没超工作区上限，但账号总量到顶 —— 淘汰最旧的。
            s3 = self._make_session(43, "gamma", closed)
            host._register(s3)
            self.assertEqual(closed, [(41, CLOSE_REASON_CAPACITY)])
            self.assertIn("42", host._sessions)
            self.assertIn("43", host._sessions)

    def test_eviction_reason_is_recorded_on_the_session(self) -> None:
        """退出帧要能说清「是平台关的」，所以原因得落在 session 上。"""
        host = TermHost(settings=MagicMock(), store=MagicMock())
        closed: list[tuple[int, str | None]] = []
        with patch("awb_node.session.term._MAX_SESSIONS_PER_WORKSPACE", 1):
            s1 = self._make_session(51, "alpha", closed)
            host._register(s1)
            s2 = self._make_session(52, "alpha", closed)
            host._register(s2)
            self.assertEqual(s1.close_reason, CLOSE_REASON_CAPACITY)
            self.assertIsNone(s2.close_reason)


class TermBashrcTest(unittest.TestCase):
    """The rcfile loads the operator's own rc but keeps the deny stub in front."""

    @pytest.mark.skipif(os.name == "nt", reason='POSIX 路径契约（本机 /tmp 解析成盘符路径）')
    def test_user_rc_runs_and_deny_bin_stays_first_on_path(self) -> None:
        import os
        import shutil
        import subprocess

        bash = shutil.which("bash")
        if not bash:
            self.skipTest("bash not available")
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            home = root / "home"
            home.mkdir()
            # A user rc that both adds a dir and shoves PATH around.
            (home / ".bashrc").write_text(
                'export AWB_USER_RC_RAN=1\nPATH="/user/bin:$PATH"\n', encoding="utf-8"
            )
            deny_bin = write_term_deny_bin(root / "state")
            rcfile = write_term_bashrc(root / "state")
            env = {
                "HOME": str(home),
                "PATH": f"{deny_bin}:/usr/bin:/bin",
                "TERM": "xterm-256color",
            }
            out = subprocess.run(
                [bash, "--rcfile", str(rcfile), "-i", "-c",
                 'printf "%s|%s" "${PATH%%:*}" "${AWB_USER_RC_RAN:-0}"'],
                capture_output=True, text=True, env=env, timeout=20,
            ).stdout
            first_path, user_rc_ran = out.split("|")
            self.assertEqual(first_path, str(deny_bin))
            self.assertEqual(user_rc_ran, "1")


@pytest.mark.skipif(os.name == "nt", reason="POSIX pipe / fd 行为")
def test_write_backpressure_releases_lock_and_close_wins() -> None:
    """PTY 写满时不能占着锁空转：resize / close 必须能在有限时间内拿到锁。

    旧实现遇 EAGAIN 在锁内 ``continue``：一段大粘贴就能让 resize 在事件循环线程
    上无限等锁；close 也永远轮不到，桥和 fd 一起泄漏。
    """
    import threading
    import time

    read_fd, write_fd = os.pipe()
    os.set_blocking(write_fd, False)
    session = TermSession(
        operator_id="op_test",
        workspace="alpha",
        master_fd=write_fd,
        pid=0,  # 不让 close 去 kill 进程组
        proc=None,
        cols=80,
        rows=24,
    )
    try:
        # 先把管道写满，后面的 write 一定拿 EAGAIN。
        try:
            while True:
                os.write(write_fd, b"x" * 65536)
        except BlockingIOError:
            pass

        writer = threading.Thread(target=session.write, args=(b"y" * (1024 * 1024),), daemon=True)
        writer.start()
        time.sleep(0.1)
        assert writer.is_alive(), "写满的 PTY 上 write 应该还卡着"

        began = time.monotonic()
        session.resize(100, 50)  # 旧实现会在这里一直等锁
        assert time.monotonic() - began < 0.5, "resize 不应被写满的 PTY 卡住"

        began = time.monotonic()
        session.close()
        assert time.monotonic() - began < 0.5, "close 不应被写满的 PTY 卡住"
        writer.join(timeout=2)
        assert not writer.is_alive(), "close 之后 write 应退出"
    finally:
        try:
            os.close(read_fd)
        except OSError:
            pass
        try:
            os.close(write_fd)
        except OSError:
            pass


if __name__ == "__main__":
    unittest.main()
