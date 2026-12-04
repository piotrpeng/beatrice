#!/usr/bin/env python3
"""``daemon_probe`` 的判活语义，两个引擎的 ``ensure_daemon`` 共用：

- daemon 事件循环偶尔忙一下不该被判成「没在跑」——那会让 ``ensure_daemon``
  SIGTERM 掉整个 operator 共享的 daemon，牵连杀掉所有其它活着的会话。
- 反过来，「connect 得上」不等于活着：被 SIGKILL、还没退干净的 daemon，内核照样
  完成 connect，握手却只等到 EOF。判活必须等对端真回话。
"""

from __future__ import annotations

import os
import sys
import tempfile
import time
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
_SHARED = str(_SERVER / "shared")
if _SHARED not in sys.path:
    sys.path.insert(0, _SHARED)

from awb_common import daemon_probe  # noqa: E402
from awb_common.daemon_probe import unix_socket_alive, wait_for_socket_alive  # noqa: E402

pytestmark = pytest.mark.skipif(os.name == "nt", reason="需要 AF_UNIX socket")

_HELLO = b"ping\n"


def test_missing_socket_file_is_not_alive_and_does_not_retry(monkeypatch) -> None:
    """socket 文件都不存在时直接判死,不浪费重试预算(真死的判定不能被拖慢)。"""
    sleeps: list[float] = []
    monkeypatch.setattr(daemon_probe.time, "sleep", lambda s: sleeps.append(s))
    with tempfile.TemporaryDirectory() as td:
        missing = Path(td) / "nope.sock"
        assert unix_socket_alive(missing, hello=_HELLO) is False
    assert sleeps == []


def test_answering_daemon_is_alive_and_receives_the_hello(fake_daemon) -> None:
    with tempfile.TemporaryDirectory() as td:
        sock_path = Path(td) / "op.sock"
        received = fake_daemon(sock_path, b"pong\n")
        assert unix_socket_alive(sock_path, hello=_HELLO) is True
        assert received == [_HELLO]


def test_listener_that_accepts_but_never_answers_is_not_alive(fake_daemon) -> None:
    """被 SIGKILL、还没退干净的 daemon：connect 成功，随后只有 EOF。

    lab 实测（O-02）：``pkill -9`` 之后紧跟着的新会话探活「连得上」，复用了这个
    正在死去的 daemon，握手报 ``did not receive a valid HTTP response``。
    """
    with tempfile.TemporaryDirectory() as td:
        sock_path = Path(td) / "op.sock"
        fake_daemon(sock_path, None)
        assert unix_socket_alive(sock_path, hello=_HELLO, attempts=2, backoff=0.01) is False


def test_dead_socket_file_with_nothing_listening_is_not_alive() -> None:
    """文件残留但没有监听者(daemon 真的死了):重试几次后仍判死,不误报活。"""
    with tempfile.TemporaryDirectory() as td:
        sock_path = Path(td) / "op.sock"
        sock_path.write_text("", encoding="utf-8")  # 残留文件,没人监听
        assert unix_socket_alive(sock_path, hello=_HELLO, attempts=2, backoff=0.01) is False


def test_transient_connect_failure_is_retried_instead_of_declared_dead(monkeypatch, fake_daemon) -> None:
    """探活第一次没接上、第二次接上了——daemon 只是暂时忙,不是真的死了。"""
    with tempfile.TemporaryDirectory() as td:
        sock_path = Path(td) / "op.sock"
        fake_daemon(sock_path, b"pong\n")
        real_socket_cls = daemon_probe.socket.socket
        calls: list[int] = []

        class FlakyFirstAttempt:
            """第一次 connect 之外的调用全部原样转发给真实 socket。"""

            def __init__(self, *args, **kwargs):
                self._real = real_socket_cls(*args, **kwargs)

            def __getattr__(self, name):
                return getattr(self._real, name)

            def connect(self, address):
                calls.append(1)
                if len(calls) == 1:
                    raise OSError("simulated transient timeout")
                return self._real.connect(address)

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                self._real.close()
                return False

        monkeypatch.setattr(daemon_probe.socket, "socket", FlakyFirstAttempt)
        monkeypatch.setattr(daemon_probe.time, "sleep", lambda _s: None)

        assert unix_socket_alive(sock_path, hello=_HELLO, attempts=3, backoff=0.01) is True
        assert len(calls) == 2, "应该在第二次重试时探活成功,不是第一次就判死"


def test_wait_stops_as_soon_as_the_process_is_gone() -> None:
    """等 socket 恢复的前提是进程还在；进程中途没了就别把预算等满，立刻交回去重建。"""
    with tempfile.TemporaryDirectory() as td:
        sock_path = Path(td) / "op.sock"
        sock_path.write_text("", encoding="utf-8")
        start = time.monotonic()
        settled, _waited = wait_for_socket_alive(
            sock_path, hello=_HELLO, process_alive=lambda: False, budget_s=10.0, poll_interval_s=0.05
        )
        assert settled is False
        assert time.monotonic() - start < 2.0


def test_wait_returns_once_the_daemon_answers(fake_daemon) -> None:
    with tempfile.TemporaryDirectory() as td:
        sock_path = Path(td) / "op.sock"
        fake_daemon(sock_path, b"pong\n")
        settled, _waited = wait_for_socket_alive(
            sock_path, hello=_HELLO, process_alive=lambda: True, budget_s=5.0, poll_interval_s=0.05
        )
        assert settled is True
