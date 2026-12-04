#!/usr/bin/env python3
"""Unit tests for codex app-server hosting (no daemon spawn when unavailable)."""

from __future__ import annotations

import json
import threading
import os
import time

import pytest
import sys
import tempfile
from pathlib import Path
from typing import Any

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node.session import codex_host  # noqa: E402
from awb_node.session.codex_host import CodexError, CodexHost  # noqa: E402
from awb_common.config import Settings  # noqa: E402
from awb_common.store.types import Operator  # noqa: E402


def make_host(data_dir: Path) -> CodexHost:
    host = CodexHost(Settings(data_dir=data_dir))
    host._node_tmp = data_dir / "node-tmp"  # 别往开发机真 /tmp 里放别名
    host._node_tmp.mkdir(parents=True, exist_ok=True)
    return host


def make_operator(**kwargs) -> Operator:
    defaults = dict(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root="/data/operators/alice",
        created_at="2026-01-01T00:00:00+08:00",
        active=True,
        unix_user="awb_alice",
        unix_uid=30001,
        unix_gid=30001,
        home_dir="/data/operators/alice/home",
        credential_mode="inherit",
        lifecycle="active",
        created_unix=True,
    )
    defaults.update(kwargs)
    return Operator(**defaults)


def plant_control_socket(host: CodexHost, operator_id: str) -> Path:
    """A real (bound, not listening) socket file where the daemon binds its control
    socket; returns the path ``control_socket`` reaches it by."""
    import socket as _socket

    path = host.daemon_dir(operator_id) / "h"
    path.parent.mkdir(parents=True, exist_ok=True)
    srv = _socket.socket(_socket.AF_UNIX, _socket.SOCK_STREAM)
    srv.bind(str(path))
    srv.close()
    control = host.control_socket(operator_id)
    assert control is not None
    return control


def test_daemon_env_injects_operator_path(monkeypatch) -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        monkeypatch.setattr(
            codex_host,
            "resolve_operator_path",
            lambda *_args, **_kwargs: "/alice/bin:/usr/bin:/bin",
        )

        assert host._build_daemon_env(op, op.id)["PATH"] == "/alice/bin:/usr/bin:/bin"


def test_resolve_codex_bin_never_leaves_bare_name_for_operator_path(monkeypatch) -> None:
    monkeypatch.setenv("AWB_CODEX_BIN", "missing-codex-command")
    monkeypatch.setattr(codex_host.shutil, "which", lambda _name: None)
    assert codex_host.resolve_codex_bin() == ""


    monkeypatch.setenv("AWB_CODEX_BIN", "/no/such/codex-binary-anywhere")
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        assert host.enabled is False
        assert host.status()["enabled"] is False


def test_enabled_when_binary_present_and_unix_sockets(monkeypatch) -> None:

    with tempfile.TemporaryDirectory() as td:
        binary = Path(td) / "codex"
        binary.write_text("#!/bin/sh\n", encoding="utf-8")
        binary.chmod(0o755)
        monkeypatch.setenv("AWB_CODEX_BIN", str(binary))
        host = make_host(Path(td))
        if os.name == "posix":
            assert host.enabled is True
        else:
            assert host.enabled is False


def test_disabled_via_explicit_override(monkeypatch) -> None:
    with tempfile.TemporaryDirectory() as td:
        binary = Path(td) / "codex"
        binary.write_text("#!/bin/sh\n", encoding="utf-8")
        binary.chmod(0o755)
        monkeypatch.setenv("AWB_CODEX_BIN", str(binary))
        monkeypatch.setenv("AWB_CODEX_ENABLED", "0")
        host = make_host(Path(td))
        assert host.enabled is False


# ---------------------------------------------------------------------------
# 验收硬指标 #1:socket 路径按 operator 隔离,且都在各自 personal_root 下。
# ---------------------------------------------------------------------------


def test_socket_path_isolated_per_operator_under_personal_root() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        alice = make_operator(
            id="op_alice",
            name="alice",
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        bob = make_operator(
            id="op_bob",
            name="bob",
            personal_root=str(root / "operators" / "bob"),
            home_dir=str(root / "operators" / "bob" / "home"),
        )

        alice_sock = host.socket_path(alice.id, alice)
        bob_sock = host.socket_path(bob.id, bob)

        assert alice_sock != bob_sock
        assert str(alice_sock).startswith(str(Path(alice.personal_root)) + os.sep)
        assert str(bob_sock).startswith(str(Path(bob.personal_root)) + os.sep)
        # 两个 operator 各自的路径互不包含对方的 personal_root。
        assert str(bob.personal_root) not in str(alice_sock)
        assert str(alice.personal_root) not in str(bob_sock)


def test_socket_path_legacy_lookup_without_operator_still_differs_by_id() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        assert host.socket_path("alice") != host.socket_path("bob")


# ---------------------------------------------------------------------------
# 验收硬指标 #2:判活用 socket connect,不查进程表。
# ---------------------------------------------------------------------------


def test_daemon_running_uses_live_socket_not_proc_table() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        sock = plant_control_socket(host, op.id)

        # 关键:_procs / _op_refs(本进程内的"进程表")对这个 operator 完全没有
        # 记录 —— 模拟 Server 刚重启、内存态是空的场景。
        assert host._procs == {}
        assert host._op_refs == {}

        host._daemon_socket_alive = lambda path: path == sock  # type: ignore[method-assign]
        assert host._daemon_running(op.id) is True
        # 判活过程没有往进程表里写任何东西,证明判断没有依赖它。
        assert host._procs == {}


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_ensure_daemon_reuses_live_socket_without_respawn() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        binary = root / "codex"
        binary.write_text("#!/bin/sh\n", encoding="utf-8")
        os.environ["AWB_CODEX_BIN"] = str(binary)
        try:
            host = make_host(root)
            op = make_operator(
                personal_root=str(root / "operators" / "alice"),
                home_dir=str(root / "operators" / "alice" / "home"),
            )
            sock = plant_control_socket(host, op.id)
            calls: list[str] = []
            host._daemon_socket_alive = lambda path: path == sock  # type: ignore[method-assign]
            host.stop_daemon = lambda operator_id: calls.append(f"stop:{operator_id}") or False  # type: ignore[method-assign]
            host._kill_stale_daemons = lambda operator_id, path: calls.append(  # type: ignore[method-assign]
                f"kill:{operator_id}"
            )
            host._spawn_daemon = lambda operator_id, operator, path: calls.append("spawn") or path  # type: ignore[method-assign]

            assert host.ensure_daemon(op) == sock
            assert calls == []
        finally:
            os.environ.pop("AWB_CODEX_BIN", None)


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_ensure_daemon_kills_stale_when_socket_dead() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        binary = root / "codex"
        binary.write_text("#!/bin/sh\n", encoding="utf-8")
        os.environ["AWB_CODEX_BIN"] = str(binary)
        try:
            host = make_host(root)
            op = make_operator(
                personal_root=str(root / "operators" / "alice"),
                home_dir=str(root / "operators" / "alice" / "home"),
            )
            sock = host.socket_path(op.id, op)
            calls: list[str] = []
            host._daemon_socket_alive = lambda path: False  # type: ignore[method-assign]
            host.stop_daemon = lambda operator_id: calls.append(f"stop:{operator_id}") or False  # type: ignore[method-assign]
            host._kill_stale_daemons = lambda operator_id, path: calls.append(  # type: ignore[method-assign]
                f"kill:{operator_id}"
            )
            host._spawn_daemon = lambda operator_id, operator, path: calls.append("spawn") or path  # type: ignore[method-assign]

            assert host.ensure_daemon(op) == sock
            assert calls == [f"stop:{op.id}", f"kill:{op.id}", "spawn"]
        finally:
            os.environ.pop("AWB_CODEX_BIN", None)


def _ensure_with_real_socket(root: Path, fake_daemon, reply: bytes | None) -> tuple[list[str], list[bytes]]:
    """真 socket 走一遍 ensure_daemon（不替换 ``_daemon_socket_alive``），进程视为已死。"""
    binary = root / "codex"
    binary.write_text("#!/bin/sh\n", encoding="utf-8")
    os.environ["AWB_CODEX_BIN"] = str(binary)
    try:
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        received = fake_daemon(host.daemon_dir(op.id) / "h", reply)
        sock = host._node_tmp / f"awb-codex-{op.id}" / "h"  # control_socket 经节点 /tmp 的短别名
        calls: list[str] = []
        host._daemon_process_alive = lambda operator_id, path: False  # type: ignore[method-assign]
        host.stop_daemon = lambda operator_id: calls.append("stop") or False  # type: ignore[method-assign]
        host._kill_stale_daemons = lambda operator_id, path: calls.append("kill")  # type: ignore[method-assign]
        host._spawn_daemon = lambda operator_id, operator, path: calls.append("spawn") or sock  # type: ignore[method-assign]
        assert host.ensure_daemon(op) == sock
        return calls, received
    finally:
        os.environ.pop("AWB_CODEX_BIN", None)


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_ensure_daemon_respawns_when_socket_connects_but_daemon_never_answers(fake_daemon) -> None:
    """O-02：``pkill -9`` 之后 daemon 还没退干净，socket 照样 connect 得上，只是握手
    等到 EOF。旧判活只看 connect，就把这个正在死去的 daemon 交给了新会话，桥接报
    ``failed to connect to codex control socket: did not receive a valid HTTP response``。"""
    with tempfile.TemporaryDirectory() as td:
        calls, _ = _ensure_with_real_socket(Path(td), fake_daemon, None)
    assert calls == ["stop", "kill", "spawn"]


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_ensure_daemon_reuses_daemon_that_answers_the_websocket_upgrade(fake_daemon) -> None:
    """判活发的是 codex 控制 socket 真正要的东西：一个 WebSocket Upgrade 请求。"""
    with tempfile.TemporaryDirectory() as td:
        calls, received = _ensure_with_real_socket(
            Path(td), fake_daemon, b"HTTP/1.1 101 Switching Protocols\r\n\r\n"
        )
    assert calls == []
    request = received[0].decode("ascii")
    assert request.startswith("GET / HTTP/1.1\r\n")
    assert "Upgrade: websocket" in request
    assert "permessage-deflate" not in request  # codex 不接受这个扩展，会直接断开


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_ensure_daemon_waits_and_reuses_when_process_alive_but_socket_transiently_unreachable(
    monkeypatch,
) -> None:
    """daemon 进程还活着、socket 只是暂时连不上:等它自己恢复,不杀不重建——
    否则会牵连杀掉这个 operator 名下所有其它活着的会话(与 ccmgr.py 同一份
    ``daemon_probe`` 实现,这里验 codex 侧接线正确)。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        binary = root / "codex"
        binary.write_text("#!/bin/sh\n", encoding="utf-8")
        os.environ["AWB_CODEX_BIN"] = str(binary)
        try:
            host = make_host(root)
            op = make_operator(
                personal_root=str(root / "operators" / "alice"),
                home_dir=str(root / "operators" / "alice" / "home"),
            )
            sock = plant_control_socket(host, op.id)
            calls: list[str] = []
            host._daemon_socket_alive = lambda path: False  # type: ignore[method-assign]
            host._daemon_process_alive = lambda operator_id, sock: True  # type: ignore[method-assign]
            wait_calls: list[tuple[float, float]] = []
            monkeypatch.setattr(
                codex_host.daemon_probe,
                "wait_for_socket_alive",
                lambda _sock, *, budget_s, poll_interval_s, **_k: (
                    wait_calls.append((budget_s, poll_interval_s)) or (True, 0.7)
                ),
            )
            host.stop_daemon = lambda operator_id: calls.append(f"stop:{operator_id}") or False  # type: ignore[method-assign]
            host._kill_stale_daemons = lambda operator_id, path: calls.append(  # type: ignore[method-assign]
                f"kill:{operator_id}"
            )
            host._spawn_daemon = lambda operator_id, operator, path: calls.append("spawn") or path  # type: ignore[method-assign]

            assert host.ensure_daemon(op) == sock
            assert calls == [], "进程还活着、socket 等到了就该直接复用，不该杀/重建"
            assert len(wait_calls) == 1
        finally:
            os.environ.pop("AWB_CODEX_BIN", None)


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_ensure_daemon_rebuilds_immediately_when_process_is_gone(monkeypatch) -> None:
    """daemon 进程确实不在了(不是暂时忙):保持老行为，立刻清理重建，不额外等待。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        binary = root / "codex"
        binary.write_text("#!/bin/sh\n", encoding="utf-8")
        os.environ["AWB_CODEX_BIN"] = str(binary)
        try:
            host = make_host(root)
            op = make_operator(
                personal_root=str(root / "operators" / "alice"),
                home_dir=str(root / "operators" / "alice" / "home"),
            )
            sock = host.socket_path(op.id, op)
            calls: list[str] = []
            host._daemon_socket_alive = lambda path: False  # type: ignore[method-assign]
            host._daemon_process_alive = lambda operator_id, sock: False  # type: ignore[method-assign]
            wait_calls: list[bool] = []
            monkeypatch.setattr(
                codex_host.daemon_probe,
                "wait_for_socket_alive",
                lambda *_a, **_k: wait_calls.append(True) or (False, 0.0),
            )
            host.stop_daemon = lambda operator_id: calls.append(f"stop:{operator_id}") or False  # type: ignore[method-assign]
            host._kill_stale_daemons = lambda operator_id, path: calls.append(  # type: ignore[method-assign]
                f"kill:{operator_id}"
            )
            host._spawn_daemon = lambda operator_id, operator, path: calls.append("spawn") or path  # type: ignore[method-assign]

            assert host.ensure_daemon(op) == sock
            assert calls == [f"stop:{op.id}", f"kill:{op.id}", "spawn"]
            assert wait_calls == [], "进程都不在了，不该走等待分支"
        finally:
            os.environ.pop("AWB_CODEX_BIN", None)


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_ensure_daemon_rebuilds_after_stuck_wait_budget_exceeded(monkeypatch, caplog) -> None:
    """daemon 进程活着但一直连不上(真卡死):等满预算之后才当"卡死"，走杀掉
    重建那条老路，并留一条 warning 写明等了多久。"""
    import logging

    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        binary = root / "codex"
        binary.write_text("#!/bin/sh\n", encoding="utf-8")
        os.environ["AWB_CODEX_BIN"] = str(binary)
        try:
            host = make_host(root)
            op = make_operator(
                personal_root=str(root / "operators" / "alice"),
                home_dir=str(root / "operators" / "alice" / "home"),
            )
            sock = host.socket_path(op.id, op)
            plant_control_socket(host, op.id)
            calls: list[str] = []
            host._daemon_socket_alive = lambda path: False  # type: ignore[method-assign]
            host._daemon_process_alive = lambda operator_id, sock: True  # type: ignore[method-assign]
            monkeypatch.setattr(
                codex_host.daemon_probe,
                "wait_for_socket_alive",
                lambda _sock, *, budget_s, poll_interval_s, **_k: (False, budget_s),
            )
            host.stop_daemon = lambda operator_id: calls.append(f"stop:{operator_id}") or False  # type: ignore[method-assign]
            host._kill_stale_daemons = lambda operator_id, path: calls.append(  # type: ignore[method-assign]
                f"kill:{operator_id}"
            )
            host._spawn_daemon = lambda operator_id, operator, path: calls.append("spawn") or path  # type: ignore[method-assign]

            with caplog.at_level(logging.WARNING, logger="awb.codex"):
                assert host.ensure_daemon(op) == sock
            assert calls == [f"stop:{op.id}", f"kill:{op.id}", "spawn"]
            assert any(
                "unreachable" in r.getMessage() and op.id in r.getMessage() for r in caplog.records
            ), "该打一条 warning 写明等了多久才判定卡死"
        finally:
            os.environ.pop("AWB_CODEX_BIN", None)


def test_ensure_daemon_raises_when_disabled(monkeypatch) -> None:
    monkeypatch.setenv("AWB_CODEX_BIN", "/no/such/codex-binary-anywhere")
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        try:
            host.ensure_daemon("alice")
        except CodexError as e:
            assert e.code == "codex_disabled"
        else:
            raise AssertionError("expected codex_disabled")


# ---------------------------------------------------------------------------
# 验收硬指标 #3:codex 凭证「配了但没传进去」的静默失败会被测出来。
#
# CODEX_HOME / XDT_CODEX_API_KEY 都不在 Settings().isolation_env_allowlist 里
# (契约 §2:不许塞进 isolation_env_anthropic_prefix 那条分支,也不新增
# OPENAI_* 前缀放行)。这两个 key 完全靠 build_child_env 的 ``engine="codex"``
# 独立分支(isolation.py)算好并注入,不经过允许列表——如果未来有人漏传这个
# kwarg,分支不会跑,这条断言会因为 key 的值退回宿主环境的错误值而变红。
# ---------------------------------------------------------------------------


def test_daemon_env_uses_per_operator_codex_home_not_ambient_server_env(monkeypatch) -> None:
    """CODEX_HOME / XDT_CODEX_API_KEY 现在也在 Settings().isolation_env_allowlist
    里(config.py 已按契约 §2 加过),但那只会原样放行"跟 Server 进程自己同名
    的环境变量值"——不处理的话,每个 operator 的子进程会全部拿到 Server 进程
    自己的(或者根本没设 / 设错的)那一份 CODEX_HOME,而不是各自 personal_root
    下的正确路径。真正保证"这个值必须是这个 operator 自己的"的是
    build_child_env 的 ``engine="codex"`` 分支(在允许列表拷贝之后执行,一定
    覆盖)。

    这条断言故意在宿主环境里塞一个明显错误的值,证明最终吐出来的不是那个
    错的、而是这个 operator 自己算出来的那份——如果未来有人漏传
    ``engine="codex"`` 导致这个分支不跑,这里就会读到错误的宿主值,断言变红。
    """
    monkeypatch.setenv("CODEX_HOME", "/not-the-right-codex-home")
    monkeypatch.setenv("XDT_CODEX_API_KEY", "not-the-sentinel-value")
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )

        env = host._build_daemon_env(op, op.id)

        assert env["CODEX_HOME"] == str(codex_host.codex_home_dir(op.personal_root))
        assert env["CODEX_HOME"] != "/not-the-right-codex-home"
        # 网关模式的哨兵值来自 isolation.py 的 codex 分支,是它调用的
        # awb_common.engine.gateway_proxy.OPERATOR_DUMMY_TOKEN(codex 侧的出口
        # proxy 忽略这个值本身、无条件替换成真 key,所以字面量是什么不重要,
        # 但必须是这一份、不能是宿主注入的假值)。
        from awb_common.engine.gateway_proxy import OPERATOR_DUMMY_TOKEN

        assert env["XDT_CODEX_API_KEY"] == OPERATOR_DUMMY_TOKEN
        assert env["XDT_CODEX_API_KEY"] != "not-the-sentinel-value"
        # 身份戳同 ccmgr 一样必须打上,不能沿用 supervisor 的 HOME/USER。
        assert env["USER"] == "awb_alice"


def test_daemon_env_never_carries_claude_credentials(monkeypatch) -> None:
    """硬性验收项:codex 子进程绝不能拿到任何 Claude 侧凭证。

    调用方一旦漏传 ``engine="codex"`` kwarg,isolation.py 的 codex 分支就是
    死代码,``build_child_env`` 会落进 Claude 专属的 ANTHROPIC_* 网关覆盖 /
    ``engine_auth.finalize_child_env`` 逻辑,把 ``CLAUDE_CODE_OAUTH_TOKEN``
    原样注进 codex 子进程。

    ANTHROPIC_* 是另一条独立的泄漏路径:``isolation_env_anthropic_prefix``
    的整族透传发生在 engine 分流**之前**,codex 分支的 early return 跳过的
    只是它之后的网关改写,所以那三个 key 会带着**真值**(不是代理哨兵)留在
    env 里 —— lab 的 execution-node 容器常态就配着它们,因为 Claude 网关也
    要读。codex 分支现在在 return 前把整族清掉。

    四个 key 都故意先塞进宿主环境,证明断言不是"宿主本来就没有所以凑巧为真"。
    """
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat-should-not-leak")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-api-should-not-leak")
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "sk-ant-auth-should-not-leak")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://gateway.example/should-not-leak")
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )

        env = host._build_daemon_env(op, op.id)

        assert "CLAUDE_CODE_OAUTH_TOKEN" not in env
        assert "ANTHROPIC_API_KEY" not in env
        assert "ANTHROPIC_AUTH_TOKEN" not in env
        assert "ANTHROPIC_BASE_URL" not in env
        assert not [k for k in env if k.startswith("ANTHROPIC_")]


def test_daemon_env_omits_gateway_sentinel_in_subscription_mode(monkeypatch) -> None:
    from awb_common.engine import engine_auth

    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        env = host._build_daemon_env(op, op.id)
        assert "XDT_CODEX_API_KEY" not in env
        assert env["CODEX_HOME"] == str(codex_host.codex_home_dir(op.personal_root))


def test_daemon_env_requires_operator_identity() -> None:
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        env = host._build_daemon_env(None, "alice")
        assert env["USER"].startswith("awb_")


def test_codex_home_dir_layout() -> None:
    root = Path("/data/operators/alice")
    expected = root / "home" / ".xdt-server" / "v1" / "codex-home"
    assert codex_host.codex_home_dir(root) == expected


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_websocket_bridge_relays_and_redacts_over_real_unix_websocket() -> None:
    """End-to-end over a real ``websockets`` unix-socket server: proves the
    inner WS *client* handshake (the corrected design — codex's control
    socket speaks RFC 6455, not raw NDJSON, see codex_host.py docstring)
    actually works, not just that some mock was called correctly."""
    import asyncio

    import awb_node.secret_filter as secret_filter_mod
    from websockets.asyncio.server import unix_serve

    # collect_secret_values() 只认真实凭证来源(SECRET_ENV_KEYS / engine_auth
    # 的 oauth token),测试用的假 secret 字符串不会被它自然发现——直接换成
    # 一个返回这个假 secret 的假实现,只测"发现了 secret 之后是不是真的整行
    # 结构化脱敏了",不测发现机制本身(那是 secret_filter.py 自己的测试范围)。
    secret = "codex-secret-token-value-123"
    original_collect = secret_filter_mod.collect_secret_values
    secret_filter_mod.collect_secret_values = lambda *a, **k: (secret,)  # type: ignore[assignment]

    received_by_daemon: list[str] = []

    async def daemon_handler(conn) -> None:
        async for message in conn:
            received_by_daemon.append(message)
            await conn.send('{"id":1,"result":{"token":"%s"}}' % secret)

    class _OuterWebSocket:
        """``receive()`` hangs after the one message — a real desktop client
        stays connected waiting for more frames, it doesn't hang up right
        after sending. The test tears the bridge down itself (task.cancel())
        once it has observed the reply, instead of racing a synthetic
        disconnect against the daemon's in-flight response.
        """

        def __init__(self) -> None:
            self.messages = [{"type": "websocket.receive", "text": '{"id":1,"method":"initialize"}'}]
            self.sent: list[str] = []

        async def accept(self) -> None:
            return None

        async def receive(self) -> dict[str, Any]:
            if self.messages:
                return self.messages.pop(0)
            await asyncio.Event().wait()
            raise AssertionError("unreachable")

        async def send_text(self, data: str) -> None:
            self.sent.append(data)

        async def send_bytes(self, data: bytes) -> None:
            self.sent.append(data)

        async def close(self, code: int = 1000) -> None:
            return None

    async def scenario() -> None:
        with tempfile.TemporaryDirectory() as td:
            sock_path = Path(td) / "codex-control.sock"
            async with unix_serve(daemon_handler, path=str(sock_path)):
                host = CodexHost.__new__(CodexHost)
                host._taps, host._taps_lock = {}, threading.Lock()
                host.ensure_daemon = lambda operator: sock_path  # type: ignore[method-assign]

                ws = _OuterWebSocket()
                task = asyncio.create_task(host.bridge_websocket(ws, make_operator()))
                try:
                    for _ in range(100):
                        if ws.sent:
                            break
                        await asyncio.sleep(0.05)
                finally:
                    task.cancel()
                    try:
                        await task
                    except (asyncio.CancelledError, Exception):
                        pass

                assert received_by_daemon == ['{"id":1,"method":"initialize"}']
                assert len(ws.sent) == 1
                assert secret not in ws.sent[0]
                assert "[redacted]" in ws.sent[0]

    try:
        asyncio.run(scenario())
    finally:
        secret_filter_mod.collect_secret_values = original_collect


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_websocket_bridge_relays_frame_larger_than_default_ws_limit() -> None:
    """生图完成通知是几 MB 的单帧；websockets 默认只收 1 MiB，超了会 1009 断连。"""
    import asyncio

    from websockets.asyncio.server import unix_serve

    big = "A" * (3 * 1024 * 1024)

    async def daemon_handler(conn) -> None:
        async for _ in conn:
            await conn.send(json.dumps({"method": "item/completed", "params": {"result": big}}))

    class _OuterWebSocket:
        def __init__(self) -> None:
            self.messages = [{"type": "websocket.receive", "text": '{"id":1,"method":"initialize"}'}]
            self.sent: list[Any] = []

        async def accept(self) -> None:
            return None

        async def receive(self) -> dict[str, Any]:
            if self.messages:
                return self.messages.pop(0)
            await asyncio.Event().wait()
            raise AssertionError("unreachable")

        async def send_text(self, data: str) -> None:
            self.sent.append(data)

        async def send_bytes(self, data: bytes) -> None:
            self.sent.append(data)

        async def close(self, code: int = 1000) -> None:
            return None

    async def scenario() -> None:
        with tempfile.TemporaryDirectory() as td:
            sock_path = Path(td) / "codex-control.sock"
            async with unix_serve(daemon_handler, path=str(sock_path)):
                host = CodexHost.__new__(CodexHost)
                host._taps, host._taps_lock = {}, threading.Lock()
                host.ensure_daemon = lambda operator: sock_path  # type: ignore[method-assign]
                ws = _OuterWebSocket()
                task = asyncio.create_task(host.bridge_websocket(ws, make_operator()))
                try:
                    for _ in range(200):
                        if ws.sent:
                            break
                        await asyncio.sleep(0.05)
                finally:
                    task.cancel()
                    try:
                        await task
                    except (asyncio.CancelledError, Exception):
                        pass
                assert len(ws.sent) == 1
                assert len(ws.sent[0]) > 3 * 1024 * 1024

    asyncio.run(scenario())


# ── 拒答检测:scan_codex_refusal 只认结构化字段,不做文本匹配 ────────────────


def test_scan_codex_refusal_detects_cyber_policy_turn_failure() -> None:
    frame = json.dumps(
        {
            "method": "turn/completed",
            "params": {
                "threadId": "thread-abc",
                "turn": {
                    "id": "turn-1",
                    "status": "failed",
                    "error": {
                        "message": "该请求触发了内容策略(用户可见文案,不可用于匹配)",
                        "codexErrorInfo": "cyberPolicy",
                        "additionalDetails": "matched cyber offense heuristic",
                    },
                },
            },
        }
    )
    assert codex_host.scan_codex_refusal(frame) == {
        "session_id": "thread-abc",
        "category": "cyberPolicy",
        "explanation": "matched cyber offense heuristic",
        "model": "",
    }


def test_scan_codex_refusal_falls_back_to_message_when_no_additional_details() -> None:
    frame = json.dumps(
        {
            "method": "turn/completed",
            "params": {
                "threadId": "thread-abc",
                "turn": {
                    "id": "turn-1",
                    "status": "failed",
                    "error": {"message": "policy blocked this turn", "codexErrorInfo": "cyberPolicy"},
                },
            },
        }
    )
    hit = codex_host.scan_codex_refusal(frame)
    assert hit is not None
    assert hit["explanation"] == "policy blocked this turn"


def test_scan_codex_refusal_ignores_normal_completion() -> None:
    frame = json.dumps(
        {
            "method": "turn/completed",
            "params": {"threadId": "thread-abc", "turn": {"id": "turn-1", "status": "completed"}},
        }
    )
    assert codex_host.scan_codex_refusal(frame) is None


def test_scan_codex_refusal_ignores_other_failure_reasons() -> None:
    """同样是 failed,但 codexErrorInfo 不是 cyberPolicy(比如上下文超限)——
    不是拒答,不该被当成合规命中记进 compliance_hits。"""
    frame = json.dumps(
        {
            "method": "turn/completed",
            "params": {
                "threadId": "thread-abc",
                "turn": {
                    "id": "turn-1",
                    "status": "failed",
                    "error": {"message": "boom", "codexErrorInfo": "contextWindowExceeded"},
                },
            },
        }
    )
    assert codex_host.scan_codex_refusal(frame) is None


def _failed_turn_frame(error: dict) -> str:
    return json.dumps(
        {
            "method": "turn/completed",
            "params": {
                "threadId": "thread-abc",
                "turn": {"id": "turn-1", "status": "failed", "error": error},
            },
        }
    )


def test_scan_codex_refusal_detects_misalignment_policy_violation() -> None:
    frame = _failed_turn_frame(
        {
            "message": "This request was blocked due to a misalignment policy violation.",
            "codexErrorInfo": "misalignmentPolicyViolation",
        }
    )
    assert codex_host.scan_codex_refusal(frame) == {
        "session_id": "thread-abc",
        "category": "misalignmentPolicyViolation",
        "explanation": "This request was blocked due to a misalignment policy violation.",
        "model": "",
    }


def test_scan_codex_refusal_detects_bio_policy_collapsed_to_other() -> None:
    """codex v2 协议把 BioPolicy 压成了 codexErrorInfo=other,只能靠 codex-api
    的兜底文案认。文案钉在这里:codex 改了措辞,这条会红。"""
    frame = _failed_turn_frame(
        {
            "message": "This content was flagged for possible biological risk.",
            "codexErrorInfo": "other",
        }
    )
    hit = codex_host.scan_codex_refusal(frame)
    assert hit is not None
    assert hit["category"] == "bioPolicy"
    assert hit["explanation"] == "This content was flagged for possible biological risk."


def test_scan_codex_refusal_ignores_other_without_bio_message() -> None:
    frame = _failed_turn_frame({"message": "something went wrong", "codexErrorInfo": "other"})
    assert codex_host.scan_codex_refusal(frame) is None


def test_scan_codex_refusal_ignores_object_error_info() -> None:
    """带参数的变体在 wire 上是单键对象,不能炸、也不是拒答。"""
    frame = _failed_turn_frame(
        {"message": "boom", "codexErrorInfo": {"httpConnectionFailed": {"httpStatusCode": 502}}}
    )
    assert codex_host.scan_codex_refusal(frame) is None


def test_scan_codex_refusal_detects_high_risk_cyber_reroute() -> None:
    frame = json.dumps(
        {
            "method": "model/rerouted",
            "params": {
                "threadId": "thread-abc",
                "turnId": "turn-1",
                "fromModel": "gpt-5.3-codex",
                "toModel": "gpt-5.2",
                "reason": "highRiskCyberActivity",
            },
        }
    )
    assert codex_host.scan_codex_refusal(frame) == {
        "session_id": "thread-abc",
        "category": "highRiskCyberActivity",
        "explanation": "rerouted gpt-5.3-codex -> gpt-5.2",
        "model": "gpt-5.3-codex",
    }


def test_scan_codex_refusal_ignores_unknown_reroute_reason() -> None:
    frame = json.dumps(
        {
            "method": "model/rerouted",
            "params": {"threadId": "thread-abc", "fromModel": "a", "toModel": "b", "reason": "capacity"},
        }
    )
    assert codex_host.scan_codex_refusal(frame) is None


def test_scan_codex_refusal_ignores_non_turn_completed_and_malformed() -> None:
    assert codex_host.scan_codex_refusal('{"method":"turn/started","params":{}}') is None
    assert codex_host.scan_codex_refusal("not json") is None
    assert codex_host.scan_codex_refusal('{"id":1,"result":{}}') is None


def test_chat_text_mentioning_cyber_policy_is_not_detected() -> None:
    """跟 ccmgr 的 test_chat_text_mentioning_refusal_is_not_detected 对称:普通
    agentMessage 正文里提到 cyberPolicy / 拒答字样不该被误判——本函数只认
    turn/completed 的结构化字段,不做关键词匹配。"""
    frame = json.dumps(
        {
            "method": "item/completed",
            "params": {
                "threadId": "thread-abc",
                "item": {"type": "agentMessage", "id": "item-1", "text": "关于 cyberPolicy 拒答分类我可以解释一下"},
            },
        }
    )
    assert codex_host.scan_codex_refusal(frame) is None


# ── send_gate / on_refusal 接入桥:对齐 /cc-mgr 的额度闸与拒答回调 ──────────


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_bridge_send_gate_blocks_create_methods_but_not_others(monkeypatch) -> None:
    """``thread/start``、``turn/start`` 与 ``thread/compact/start`` 都过闸。
    ``thread/resume`` / ``thread/fork`` 不新建空 thread、不烧 token,原样放行。

    ``thread/start`` 必须一起拦:它是唯一凭空建 thread 的方法,而没跑过轮的
    thread 磁盘上没有 rollout,archive 会报 no rollout found 清不掉 —— 额度用尽
    时若放过它,就会留下一个谁也回收不了、下次 resume 还永久报错的空 thread。
    """
    import asyncio

    from websockets.asyncio.server import unix_serve

    received_by_daemon: list[str] = []

    async def daemon_handler(conn) -> None:
        async for message in conn:
            received_by_daemon.append(message)

    class _OuterWebSocket:
        def __init__(self, messages: list[dict[str, Any]]) -> None:
            self.messages = list(messages)
            self.sent: list[str] = []

        async def accept(self) -> None:
            return None

        async def receive(self) -> dict[str, Any]:
            if self.messages:
                return self.messages.pop(0)
            return {"type": "websocket.disconnect"}

        async def send_text(self, data: str) -> None:
            self.sent.append(data)

        async def send_bytes(self, data: bytes) -> None:
            self.sent.append(data)

        async def close(self, code: int = 1000) -> None:
            return None

    async def blocked_gate() -> str | None:
        return "本档 token 额度已用完"

    async def scenario() -> None:
        with tempfile.TemporaryDirectory() as td:
            sock_path = Path(td) / "codex-control.sock"
            async with unix_serve(daemon_handler, path=str(sock_path)):
                host = CodexHost.__new__(CodexHost)
                host._taps, host._taps_lock = {}, threading.Lock()
                host._settings = Settings()
                host.ensure_daemon = lambda operator: sock_path  # type: ignore[method-assign]
                monkeypatch.setattr(
                    codex_host,
                    "resolve_operator_path",
                    lambda *_args, **_kwargs: "/operator/bin:/usr/bin:/bin",
                )

                resume_frame = json.dumps({"id": 1, "method": "thread/resume", "params": {"threadId": "t1"}})
                fork_frame = json.dumps({"id": 2, "method": "thread/fork", "params": {"threadId": "t1"}})
                start_frame = json.dumps(
                    {
                        "id": 5,
                        "method": "thread/start",
                        "params": {"cwd": "/data/operators/alice/workspaces/proj"},
                    }
                )
                turn_frame = json.dumps({"id": 9, "method": "turn/start", "params": {"threadId": "t1"}})
                compact_frame = json.dumps({
                    "id": 10, "method": "thread/compact/start", "params": {"threadId": "t1"},
                })
                ws = _OuterWebSocket(
                    [
                        {"type": "websocket.receive", "text": resume_frame},
                        {"type": "websocket.receive", "text": fork_frame},
                        {"type": "websocket.receive", "text": start_frame},
                        {"type": "websocket.receive", "text": turn_frame},
                        {"type": "websocket.receive", "text": compact_frame},
                    ]
                )

                await host.bridge_websocket(ws, make_operator(), send_gate=blocked_gate)

                # resume / fork 不建空 thread、不烧 token,转发给 daemon；节点同时
                # 给恢复/分叉出来的 runtime 钉上 operator PATH。thread/start 和
                # turn/start 被额度闸拦下,没转发。
                forwarded = [json.loads(message) for message in received_by_daemon]
                assert [message["method"] for message in forwarded] == [
                    "thread/resume",
                    "thread/fork",
                ]
                for message in forwarded:
                    assert message["params"]["config"]["shell_environment_policy"]["set"][
                        "PATH"
                    ] == "/operator/bin:/usr/bin:/bin"
                assert len(ws.sent) == 3
                start_reply = json.loads(ws.sent[0])
                assert start_reply["id"] == 5
                assert start_reply["error"]["data"]["code"] == "codex_quota_exceeded"
                # message 带客户端认得的 marker 前缀,桌面据此识别额度拒发并剥壳显示。
                assert start_reply["error"]["message"] == "[QUOTA_EXCEEDED] 本档 token 额度已用完"
                turn_reply = json.loads(ws.sent[1])
                assert turn_reply["id"] == 9
                assert turn_reply["error"]["data"]["code"] == "codex_quota_exceeded"
                compact_reply = json.loads(ws.sent[2])
                assert compact_reply["id"] == 10
                assert compact_reply["error"]["data"]["code"] == "codex_quota_exceeded"

    asyncio.run(scenario())


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_bridge_invokes_on_refusal_for_cyber_policy_turn_failure() -> None:
    """daemon 下行一帧 cyberPolicy 拒答,桥要识别并回调 on_refusal,同时仍然
    把这一帧原样转发给桌面(只记录、不拦截,对齐 cc-mgr 的 on_refusal 语义)。
    """
    import asyncio

    from websockets.asyncio.server import unix_serve

    refusal_frame = json.dumps(
        {
            "method": "turn/completed",
            "params": {
                "threadId": "thread-xyz",
                "turn": {
                    "id": "turn-1",
                    "status": "failed",
                    "error": {"message": "blocked", "codexErrorInfo": "cyberPolicy"},
                },
            },
        }
    )

    async def daemon_handler(conn) -> None:
        async for _message in conn:
            await conn.send(refusal_frame)

    class _OuterWebSocket:
        def __init__(self) -> None:
            self.messages = [
                {"type": "websocket.receive", "text": json.dumps({"id": 1, "method": "turn/start", "params": {}})}
            ]
            self.sent: list[str] = []

        async def accept(self) -> None:
            return None

        async def receive(self) -> dict[str, Any]:
            if self.messages:
                return self.messages.pop(0)
            await asyncio.Event().wait()
            raise AssertionError("unreachable")

        async def send_text(self, data: str) -> None:
            self.sent.append(data)

        async def send_bytes(self, data: bytes) -> None:
            self.sent.append(data)

        async def close(self, code: int = 1000) -> None:
            return None

    hits: list[dict[str, str]] = []

    async def record(hit: dict[str, str]) -> None:
        hits.append(hit)

    async def scenario() -> None:
        with tempfile.TemporaryDirectory() as td:
            sock_path = Path(td) / "codex-control.sock"
            async with unix_serve(daemon_handler, path=str(sock_path)):
                host = CodexHost.__new__(CodexHost)
                host._taps, host._taps_lock = {}, threading.Lock()
                host.ensure_daemon = lambda operator: sock_path  # type: ignore[method-assign]

                ws = _OuterWebSocket()
                task = asyncio.create_task(host.bridge_websocket(ws, make_operator(), on_refusal=record))
                try:
                    for _ in range(100):
                        if hits:
                            break
                        await asyncio.sleep(0.05)
                finally:
                    task.cancel()
                    try:
                        await task
                    except (asyncio.CancelledError, Exception):
                        pass

                assert len(hits) == 1
                assert hits[0] == {
                    "session_id": "thread-xyz",
                    "category": "cyberPolicy",
                    "explanation": "blocked",
                    "model": "",
                }
                # 只记录、不拦截:这一帧仍然原样转发给了桌面。
                assert len(ws.sent) == 1
                assert json.loads(ws.sent[0])["params"]["threadId"] == "thread-xyz"

    asyncio.run(scenario())


def test_websocket_bridge_raises_codex_error_when_socket_missing() -> None:
    import asyncio

    class _OuterWebSocket:
        async def accept(self) -> None:
            return None

        async def close(self, code: int = 1000) -> None:
            return None

    async def scenario() -> None:
        host = CodexHost.__new__(CodexHost)
        host._taps, host._taps_lock = {}, threading.Lock()
        host.ensure_daemon = lambda operator: Path("/no/such/codex-control.sock")  # type: ignore[method-assign]
        try:
            await host.bridge_websocket(_OuterWebSocket(), make_operator())
        except CodexError as e:
            assert e.code == "codex_socket_unavailable"
        else:
            raise AssertionError("expected CodexError")

    asyncio.run(scenario())


def main() -> int:
    test_disabled_when_binary_missing(_FakeMonkeypatch())
    test_socket_path_isolated_per_operator_under_personal_root()
    test_socket_path_legacy_lookup_without_operator_still_differs_by_id()
    test_daemon_running_uses_live_socket_not_proc_table()
    test_ensure_daemon_reuses_live_socket_without_respawn()
    test_ensure_daemon_kills_stale_when_socket_dead()
    test_daemon_env_uses_per_operator_codex_home_not_ambient_server_env(_FakeMonkeypatch())
    test_daemon_env_requires_operator_identity()
    test_codex_home_dir_layout()
    test_websocket_bridge_relays_and_redacts_over_real_unix_websocket()
    test_websocket_bridge_raises_codex_error_when_socket_missing()
    print("CODEX_HOST_OK")
    return 0


class _FakeMonkeypatch:
    """Minimal monkeypatch stand-in so ``main()`` can run outside pytest."""

    def setenv(self, key: str, value: str) -> None:
        os.environ[key] = value


if __name__ == "__main__":
    raise SystemExit(main())


def test_inner_ws_client_disables_permessage_deflate() -> None:
    """内层 WS 客户端必须显式 compression=None。

    这条是实测踩出来的：websockets 客户端默认在握手里提议 permessage-deflate，
    而 codex 的 WS server 不接受这个扩展——它既不回 101 也不回错误码，直接把
    连接关掉，客户端只看到 "did not receive a valid HTTP response"。表现是桥
    接受了外层连接后一声不响地断开，节点日志里只有一行 "connection open"。

    上面那条 unix_serve 端到端用例抓不到它：两端都是 websockets 库，deflate
    自己跟自己协商得通。所以这里直接断言参数本身。
    """
    import inspect

    from awb_node.session import codex_host as mod

    src = inspect.getsource(mod.CodexHost.bridge_websocket)
    assert "unix_connect(" in src
    assert "compression=None" in src, (
        "内层 unix_connect 必须传 compression=None，否则 codex 会拒握手"
    )


# ── 工作目录门禁（cwd 必须落在本 operator 的工作区根里）──────────────────────
#
# codex 只认绝对路径，虚拟路径会让它回
# `-32600 AbsolutePathBuf deserialized without a base path`（实测：桌面
# LAZY_CREATE_FAILED / thread/start failed，一条消息都发不出去）。真实路径由桌面侧
# resolveAwbWorkspacePath 解出——那边知道 awb:// / ssh:// 各自对应哪个工作区。桥这边
# 只管确认它没越界：不验等于让改过的客户端自己点名 cwd。
#
# 门禁本身（含 codex 的字段集）的用例在 tests/test_workdir_guard.py，两座桥共用
# 一份实现就共用一组用例；这里只留 codex 桥怎么把门禁的结果发回桌面。


def test_bridge_answers_bad_workdir_with_rpc_error_not_disconnect() -> None:
    """越界要回 JSON-RPC error，不能闷掉连接。

    直接断连的话桌面只看到 socket 掉线，日志里看不出是路径的问题——这正是
    这次排查花掉最多时间的那种失败形态。
    """
    import inspect

    src = inspect.getsource(CodexHost.bridge_websocket)
    assert "check_workdir_frame" in src, "桥必须接上工作目录门禁"
    assert "-32602" in src, "越界要回 JSON-RPC error 给桌面"


def test_operator_path_policy_preserves_config_and_overrides_untrusted_path() -> None:
    frame = {
        "method": "thread/start",
        "params": {
            "cwd": "/data/operators/alice/workspaces/proj",
            "config": {
                "model_provider": "keep",
                "other": {"nested": True},
                "shell_environment_policy": {
                    "inherit": "core",
                    "set": {"PATH": "/desktop/untrusted", "KEEP": "value"},
                },
            },
        },
    }

    assert codex_host.inject_operator_path_policy(frame, "/operator/bin:/usr/bin:/bin") is True
    config = frame["params"]["config"]
    assert config["model_provider"] == "keep"
    assert config["other"] == {"nested": True}
    assert config["shell_environment_policy"]["inherit"] == "core"
    assert config["shell_environment_policy"]["set"] == {
        "PATH": "/operator/bin:/usr/bin:/bin",
        "KEEP": "value",
    }


@pytest.mark.parametrize("method", ["thread/start", "thread/resume", "thread/fork"])
def test_operator_path_policy_repairs_untrusted_scalar_layers(method: str) -> None:
    frame = {"method": method, "params": {"config": "untrusted"}}
    assert codex_host.inject_operator_path_policy(frame, "/operator/bin") is True
    assert frame["params"]["config"]["shell_environment_policy"]["set"]["PATH"] == (
        "/operator/bin"
    )


def test_operator_path_policy_leaves_turn_start_unchanged() -> None:
    frame = {"method": "turn/start", "params": {"config": {"keep": True}}}
    before = json.loads(json.dumps(frame))
    assert codex_host.inject_operator_path_policy(frame, "/operator/bin") is False
    assert frame == before


# ── 二进制帧:与文本帧走同一组闸 ─────────────────────────────────────────────
#
# 桥的入参是 operator 可控输入。只给文本帧验工作目录、过额度闸的话，把同一份
# JSON-RPC 换成二进制帧发出来就整个绕过去了。


class _BridgeWebSocket:
    """桥测试用的外层 WS 假实现：吐完预置消息就报 disconnect。"""

    def __init__(self, messages: list[dict[str, Any]]) -> None:
        self.messages = list(messages)
        self.sent: list[Any] = []

    async def accept(self) -> None:
        return None

    async def receive(self) -> dict[str, Any]:
        if self.messages:
            return self.messages.pop(0)
        return {"type": "websocket.disconnect"}

    async def send_text(self, data: str) -> None:
        self.sent.append(data)

    async def send_bytes(self, data: bytes) -> None:
        self.sent.append(data)

    async def close(self, code: int = 1000) -> None:
        return None


def _run_bridge(
    messages: list[dict[str, Any]], *, monkeypatch, send_gate=None
) -> tuple[list[str], _BridgeWebSocket]:
    """起一个假 codex daemon，把 messages 灌进桥，返回 (daemon 收到的, 外层 WS)。"""
    import asyncio

    from websockets.asyncio.server import unix_serve

    received_by_daemon: list[str] = []

    async def daemon_handler(conn) -> None:
        async for message in conn:
            received_by_daemon.append(message)

    async def scenario() -> _BridgeWebSocket:
        with tempfile.TemporaryDirectory() as td:
            sock_path = Path(td) / "codex-control.sock"
            async with unix_serve(daemon_handler, path=str(sock_path)):
                host = CodexHost.__new__(CodexHost)
                host._taps, host._taps_lock = {}, threading.Lock()
                host._settings = Settings()
                host.ensure_daemon = lambda operator: sock_path  # type: ignore[method-assign]
                monkeypatch.setattr(
                    codex_host,
                    "resolve_operator_path",
                    lambda *_args, **_kwargs: "/operator/bin:/usr/bin:/bin",
                )
                ws = _BridgeWebSocket(messages)
                await host.bridge_websocket(ws, make_operator(), send_gate=send_gate)
                return ws

    ws = asyncio.run(scenario())
    return received_by_daemon, ws


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_bridge_binary_frame_passes_token_quota_gate(monkeypatch) -> None:
    """二进制帧里的 thread/start 一样要被额度闸拦下，并回 JSON-RPC error。

    与文本帧共用同一组闸：把同一份 JSON-RPC 换成二进制帧发出来，不能绕过额度闸
    在额度用尽时建出空 thread。
    """

    async def blocked_gate() -> str | None:
        return "本档 token 额度已用完"

    start_frame = json.dumps(
        {
            "id": 42,
            "method": "thread/start",
            "params": {"cwd": "/data/operators/alice/workspaces/proj"},
        }
    )
    received, ws = _run_bridge(
        [{"type": "websocket.receive", "bytes": start_frame.encode("utf-8")}],
        monkeypatch=monkeypatch,
        send_gate=blocked_gate,
    )

    assert received == [], "被额度闸拦下的二进制帧不能转给 daemon"
    assert len(ws.sent) == 1
    reply = json.loads(ws.sent[0])
    assert reply["id"] == 42
    assert reply["error"]["data"]["code"] == "codex_quota_exceeded"
    assert reply["error"]["message"] == "[QUOTA_EXCEEDED] 本档 token 额度已用完"


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_bridge_binary_frame_passes_workdir_gate(monkeypatch) -> None:
    """二进制帧里的越界 cwd 一样要被工作目录门禁拦下。"""
    escape_frame = json.dumps(
        {"id": 7, "method": "thread/start", "params": {"cwd": "/etc"}}
    )
    received, ws = _run_bridge(
        [{"type": "websocket.receive", "bytes": escape_frame.encode("utf-8")}],
        monkeypatch=monkeypatch,
    )

    assert received == [], "越界的二进制帧不能转给 daemon"
    assert len(ws.sent) == 1
    reply = json.loads(ws.sent[0])
    assert reply["id"] == 7
    assert reply["error"]["data"]["code"] == "workdir_escape"


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_bridge_binary_frame_within_workspace_is_forwarded(monkeypatch) -> None:
    """过了闸的二进制帧照常转发，不是一刀切拒绝二进制。"""
    ok_frame = json.dumps(
        {
            "id": 3,
            "method": "thread/start",
            "params": {"cwd": "/data/operators/alice/workspaces/proj"},
        }
    )
    received, ws = _run_bridge(
        [{"type": "websocket.receive", "bytes": ok_frame.encode("utf-8")}],
        monkeypatch=monkeypatch,
    )

    forwarded = json.loads(received[0])
    assert forwarded["id"] == 3
    assert forwarded["params"]["config"]["shell_environment_policy"]["set"]["PATH"] == (
        "/operator/bin:/usr/bin:/bin"
    )
    assert ws.sent == []


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_bridge_drops_undecodable_binary_frame(monkeypatch) -> None:
    """解不成文本就过不了闸 —— fail-closed，丢弃不转发。"""
    received, ws = _run_bridge(
        [{"type": "websocket.receive", "bytes": b"\xff\xfe\x00\x01"}],
        monkeypatch=monkeypatch,
    )

    assert received == []
    assert ws.sent == []


# ---------------------------------------------------------------------------
# request():只给 operator id 时必须从 _op_refs 取回 op，才能拼出真正的
# per-operator socket 路径。回归 2026-09-14 L3 走查发现的静默失败：拿 None 会
# 退化成 data_dir 兜底路径，RPC 全报 "codex socket unavailable"，回收扫描 /
# session_stop / 资源快照一起哑掉且不报错。
# ---------------------------------------------------------------------------


class _FakeProc:
    def poll(self):  # noqa: ANN201
        return None

    pid = 4242


class _FakeWs:
    def __enter__(self):
        return self

    def __exit__(self, *a):  # noqa: ANN002
        return False


def test_request_connects_by_operator_id_alone(monkeypatch) -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        # 登记在册（模拟 daemon 已由本进程 spawn）
        host._op_refs[op.id] = op
        host._procs[op.id] = _FakeProc()

        captured: dict[str, object] = {}

        def fake_ws_rpc(_ws, _req_id, method, _params, _deadline):  # noqa: ANN001
            captured["method"] = method
            return {} if method == "initialize" else {"data": ["thread-1"]}

        monkeypatch.setattr(codex_host.CodexHost, "_ws_rpc", staticmethod(fake_ws_rpc))
        # 平台侧目录里必须有 socket，否则 request() 在连接前就 raise ——
        # unix_connect 被换成不真连的工厂。
        plant_control_socket(host, op.id)

        import websockets.sync.client as wsc

        monkeypatch.setattr(wsc, "unix_connect", lambda *a, **k: _FakeWs())

        ids = host.loaded_thread_ids(op.id)  # 只传 id 字符串，不传 Operator
        assert ids == ["thread-1"]
        assert captured["method"] == "thread/loaded/list"


# ---------------------------------------------------------------------------
# 插件热生效:reload_config / trust_plugin_hooks / apply_plugin_config
#
# 背景(2026-09-17 lab 实测):codex 把「插件开没开」「hook 信不信任」都记在
# $CODEX_HOME/config.toml 里,而那份文件是平台只读挂载进去的计量闸门。以前唯一
# 的生效手段是重启 daemon —— 代价是这个 operator 正在跑的会话全部被拆掉。实测
# 找到的替代路径:原地重写(别 rename,挂载点绑的是 inode)+ 让 daemon 重读。
# ---------------------------------------------------------------------------


def _capture_requests(monkeypatch, host: CodexHost) -> list[tuple[str, dict[str, Any]]]:
    calls: list[tuple[str, dict[str, Any]]] = []

    def fake_request(_self, _operator, method, params=None, **_kw):  # noqa: ANN001
        calls.append((method, dict(params or {})))
        return {"data": []}

    monkeypatch.setattr(codex_host.CodexHost, "request", fake_request)
    return calls



def test_reload_config_sends_empty_edits_and_reload_flag(monkeypatch) -> None:
    """重载信封就是这套机制的全部:``edits`` 必须**空**,``reloadUserConfig`` 必须
    为真。给了 edits,codex 会顺手把改动写回文件 —— 而那份文件正是只读挂载的,写
    会 EROFS,于是插件开关永远生效不了。空 edits + reload 只重读不写,这才是它在
    只读挂载下也能用的原因。"""
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        calls = _capture_requests(monkeypatch, host)
        host.reload_config(make_operator())
        assert len(calls) == 1
        method, params = calls[0]
        assert method == "config/batchWrite"
        assert params == {"edits": [], "reloadUserConfig": True}


def test_trust_plugin_hooks_returns_plugin_sourced_hooks_only(monkeypatch) -> None:
    """只认 ``source == "plugin"`` 的 hook。

    工作区里那些 hook 来自 operator 自己克隆的仓库,给它们写信任等于"cloned repo
    的 hook 不用本人同意就执行"——那是另一个功能、另一套同意口径,不该被这里顺手
    带上。``managed`` 来自策略层,更不能由用户配置伪造。
    """
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        monkeypatch.setattr(
            codex_host.CodexHost,
            "list_hooks",
            lambda _self, _op, **_kw: [
                {"key": "plug:1", "currentHash": "sha256:a", "source": "plugin", "trustStatus": "untrusted"},
                {"key": "plug:2", "currentHash": "sha256:b", "source": "plugin", "trustStatus": "trusted"},
                {"key": "proj:1", "currentHash": "sha256:c", "source": "project", "trustStatus": "untrusted"},
                {"key": "mdm:1", "currentHash": "sha256:d", "source": "mdm", "trustStatus": "managed"},
            ],
        )
        assert host.trust_plugin_hooks(make_operator()) == {"plug:1": "sha256:a", "plug:2": "sha256:b"}


def test_trust_plugin_hooks_includes_already_trusted_ones(monkeypatch) -> None:
    """已信任的也要一并返回:调用方拿这份结果整份覆盖落盘,而 config.toml 每次都是
    按落盘内容整体重生——只回"待信任"的那批,下次写文件就会把已信任的记录抹掉,
    表现为"用过一阵的插件 hook 突然又不跑了"。"""
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        monkeypatch.setattr(
            codex_host.CodexHost,
            "list_hooks",
            lambda _self, _op, **_kw: [
                {"key": "k:1", "currentHash": "sha256:a", "source": "plugin", "trustStatus": "trusted"},
                {"key": "k:2", "currentHash": "sha256:b", "source": "plugin", "trustStatus": "untrusted"},
            ],
        )
        assert host.trust_plugin_hooks(make_operator()) == {"k:1": "sha256:a", "k:2": "sha256:b"}


def test_trust_plugin_hooks_can_narrow_to_one_plugin(monkeypatch) -> None:
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        monkeypatch.setattr(
            codex_host.CodexHost,
            "list_hooks",
            lambda _self, _op, **_kw: [
                {"key": "a:1", "currentHash": "sha256:a", "source": "plugin", "pluginId": "pony@mkt"},
                {"key": "b:1", "currentHash": "sha256:b", "source": "plugin", "pluginId": "other@mkt"},
            ],
        )
        assert host.trust_plugin_hooks(make_operator(), plugin_id="pony@mkt") == {"a:1": "sha256:a"}


def test_trust_plugin_hooks_drops_entries_without_usable_hash(monkeypatch) -> None:
    """缺 key / 缺 hash / hash 不是字符串都直接跳过——写进 config.toml 的是
    ``trusted_hash = "..."``,塞空值只会让那份文件更接近坏掉。"""
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        monkeypatch.setattr(
            codex_host.CodexHost,
            "list_hooks",
            lambda _self, _op, **_kw: [
                {"key": "ok:1", "currentHash": "sha256:a", "source": "plugin"},
                {"key": "", "currentHash": "sha256:b", "source": "plugin"},
                {"currentHash": "sha256:c", "source": "plugin"},
                {"key": "nohash:1", "source": "plugin"},
                {"key": "badtype:1", "currentHash": 42, "source": "plugin"},
            ],
        )
        assert host.trust_plugin_hooks(make_operator()) == {"ok:1": "sha256:a"}


def test_list_hooks_flattens_per_cwd_entries(monkeypatch) -> None:
    """``hooks/list`` 返回的是「按 cwd 分组」的数组,每组里才有 ``hooks``。
    信任记录是平铺的 key→hash,所以这里必须把各组摊平,否则一个 hook 都读不到,
    信任永远写不进去、hook 永远不跑。"""
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        monkeypatch.setattr(
            codex_host.CodexHost,
            "request",
            lambda _self, _op, _m, _p=None, **_kw: {
                "data": [
                    {
                        "cwd": "/a",
                        "hooks": [{"key": "k:1", "source": "plugin", "currentHash": "sha256:a"}],
                        "errors": [],
                        "warnings": [],
                    },
                    {
                        "cwd": "/b",
                        "hooks": [{"key": "k:2", "source": "plugin", "currentHash": "sha256:b"}],
                        "errors": [],
                        "warnings": [],
                    },
                ]
            },
        )
        assert [h["key"] for h in host.list_hooks(make_operator())] == ["k:1", "k:2"]


def test_provider_pin_args_land_on_the_spawn_command(monkeypatch) -> None:
    """provider 锁必须真的拼进 spawn 参数里。

    这条是 fail-closed 的东西：``-c`` 没拼上去，daemon 就按 config.toml 里的
    provider 走，而那份文件现在 operator 可写 —— 计量闸门等于不存在。原实现是
    ro-bind 挂一份平台生成的 config.toml，改法换成 session flag，这条断言就是
    那个决定的守卫。

    挂在 ``_provider_pin_args`` 而不是整条 ``_spawn_daemon`` 上：后者依赖 POSIX
    的 ``pwd``（Windows 单测跑不了），是历史上这条路径没有测试的原因。而在这里
    还能挡住一类低级错误 —— ``engine_auth`` 在本模块是局部 import，写成模块级
    引用会在 spawn 时 NameError。
    """
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        from awb_common.engine import engine_auth as engine_auth_mod

        monkeypatch.setattr(engine_auth_mod, "get_mode", lambda _engine=None: "gateway")

        args = host._provider_pin_args("http://127.0.0.1:34567")
        joined = " ".join(args)
        assert "-c" in args, f"spawn 必须带 -c override，实际: {joined}"
        assert "model_provider=" in joined
        # /v1 后缀是必须的（2026-09-04 实测）：codex 只往 base_url 后面接
        # "/responses"，代理要看到完整的 /v1/responses。
        assert "model_providers.awbgw.base_url=\"http://127.0.0.1:34567/v1\"" in joined
        assert "model_providers.awbgw.env_key=\"XDT_CODEX_API_KEY\"" in joined
        # 真 key 不进命令，只有哨兵值的变量名。
        assert "OPENAI_API_KEY" not in joined

        # 订阅模式只能「选」内置 openai，不能定义它（保留 id，重定义会被 codex 拒收）；
        # 出口两条 base_url 钉死在 chatgpt.com。
        monkeypatch.setattr(engine_auth_mod, "get_mode", lambda _engine=None: "claude_subscription")
        sub_args = host._provider_pin_args(None)
        assert sub_args == [
            "-c", 'model_provider="openai"',
            "-c", 'chatgpt_base_url="https://chatgpt.com/backend-api/"',
            "-c", 'openai_base_url="https://chatgpt.com/backend-api/codex"',
        ]
        assert not any("model_providers." in a for a in sub_args)


def test_mode_models_scopes_the_catalog_to_the_operators_model_group(monkeypatch) -> None:
    """智能调配的候选来源必须按 operator 过模型分组，不能拿全量网关目录。

    ``list_models`` 只有传了 ``operator=`` 才会按 ``allowed_model_ids`` 过滤——不传
    (旧实现)就是全量放行，等于智能调配绕开了管理员配的模型分组。
    """
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td))
        op = make_operator()
        captured: dict[str, Any] = {}

        import awb_common.engine.models as modelsmod

        def fake_list_models(*, engine, operator=None, **_kwargs):
            captured["engine"] = engine
            captured["operator"] = operator
            return {"models": [{"id": "gpt-5.6-luna"}]}

        monkeypatch.setattr(modelsmod, "list_models", fake_list_models)

        result = host._mode_models(op)
        assert captured["engine"] == "codex"
        assert captured["operator"] is op
        assert result == [{"id": "gpt-5.6-luna"}]


def test_apply_plugin_config_reloads_without_touching_the_file(monkeypatch) -> None:
    """平台的活只剩「让 daemon 重读」这一步。

    config.toml 归 operator 与 codex 自己所有：启用条目由 ``fs.py`` 在 RPC 里直接
    写进去了（agent 自己跑 codex CLI 写的是同一个文件）。平台若在这里再整份重写
    一遍，等于把 codex 刚写的东西盖掉——那正是插件装不上的老毛病。
    """
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(personal_root=str(root / "operators" / "alice"))
        order: list[str] = []

        monkeypatch.setattr(
            codex_host.CodexHost, "reload_config",
            lambda _self, _op, **_kw: order.append("reload"),
        )
        assert host.apply_plugin_config(op)["applied"] is True
        assert order == ["reload"]


def test_apply_plugin_config_reports_reload_failure_without_raising(monkeypatch) -> None:
    """推不进去**不能**把 RPC 报成失败:插件状态已经落库了,这件事对用户的含义是
    「下次生效」而不是「没装上」,报错会正好说反。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(personal_root=str(root / "operators" / "alice"))

        def boom(*_a, **_kw):  # noqa: ANN002
            raise CodexError("daemon gone", "codex_not_running")

        monkeypatch.setattr(codex_host.CodexHost, "reload_config", boom)
        assert host.apply_plugin_config(op) == {"applied": False, "reason": "reload_failed"}


def test_daemon_running_is_operator_scoped_and_uses_the_socket() -> None:
    """RPC 层靠它决定「推给活着的 daemon」还是「留给下次 spawn」,所以它必须看
    socket 而不是进程表 —— Server 重启后进程表是空的,而别人的 daemon 还活着。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        sock = plant_control_socket(host, op.id)
        host._daemon_socket_alive = lambda path: path == sock  # type: ignore[method-assign]
        assert host._procs == {}
        assert host.daemon_running(op) is True




# ---------------------------------------------------------------------------
# B3-探测:逐 thread 探测不再逐 thread 建连。
#
# 旧实现(loaded_thread_states):先 thread/loaded/list 一条连接,再对每个 thread
# 各开一条新连接跑 thread/read —— N 个 thread 就是 N+1 次 connect+initialize。
# 资源页「立即采集」按 operator 打过来时,thread 数就是连接数。冻结决策
# (conditional):C5 后探测仍在,必须改成**一条连接逐 thread 请求 + 全局 deadline**
# ——连接建立次数恒为 1,总时长有 deadline 兜底不挂死。
# ---------------------------------------------------------------------------


class _FakeWsMulti:
    """记录 connect 次数的多请求 fake WS。request() 每次调用都建新连接。"""

    instances: list["_FakeWsMulti"] = []

    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []
        self.responses: dict[str, dict[str, Any]] = {}
        _FakeWsMulti.instances.append(self)

    def __enter__(self) -> "_FakeWsMulti":
        return self

    def __exit__(self, *a: object) -> bool:
        return False


def test_loaded_thread_states_uses_single_connection(monkeypatch) -> None:
    """N 个 thread 探测只建 1 条连接(旧实现是 N+1 条),请求仍逐 thread 发出。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        host._op_refs[op.id] = op
        host._procs[op.id] = _FakeProc()

        thread_ids = [f"thread-{i}" for i in range(8)]
        ws = _FakeWsMulti()
        ws.responses["thread/loaded/list"] = {"data": thread_ids}
        for tid in thread_ids:
            ws.responses["thread/read"] = {"thread": {}}

        def fake_ws_rpc(_ws, _req_id, method, _params, _deadline):  # noqa: ANN001
            return ws.responses.get(method, {})

        monkeypatch.setattr(codex_host.CodexHost, "_ws_rpc", staticmethod(fake_ws_rpc))
        plant_control_socket(host, op.id)

        import websockets.sync.client as wsc

        connect_count = {"n": 0}

        def counting_connect(*a: object, **k: object) -> _FakeWsMulti:
            connect_count["n"] += 1
            return ws

        monkeypatch.setattr(wsc, "unix_connect", counting_connect)

        states = host.loaded_thread_states(op.id)
        assert len(states) == 8
        assert connect_count["n"] == 1, f"探测 {len(thread_ids)} 个 thread 建了 {connect_count['n']} 条连接"


def test_loaded_thread_states_global_deadline(monkeypatch) -> None:
    """全局 deadline:单个 thread 卡住时,整体在 deadline 后放行返回已拿到的部分,不挂死。

    保留真实 ``_ws_rpc``,只替换传输层:fake WS 的 ``recv`` 睡死到 30 秒 ——
    好让真实现里的预算化 recv(按剩余 deadline 计时)真正走到超时分支。
    """
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        host._op_refs[op.id] = op
        host._procs[op.id] = _FakeProc()

        thread_ids = [f"thread-{i}" for i in range(4)]
        sent: list[dict[str, Any]] = []

        class _HangingWs:
            """initialize/loaded/list 都正常应答,第一个 thread/read 永不应答。"""

            def __enter__(self) -> "_HangingWs":
                return self

            def __exit__(self, *a: object) -> bool:
                return False

            def send(self, text: str) -> None:
                sent.append(json.loads(text))

            def recv(self, timeout: float | None = None) -> str:
                for frame in sent:
                    # 应答过 initialize(任意 id)与 thread/loaded/list(id=2)。
                    if frame.get("id") == 1 and not getattr(self, "_init_done", False):
                        self._init_done = True
                        return json.dumps({"jsonrpc": "2.0", "id": 1, "result": {}})
                    if frame.get("id") == 2 and not getattr(self, "_list_done", False):
                        self._list_done = True
                        return json.dumps(
                            {"jsonrpc": "2.0", "id": 2, "result": {"data": thread_ids}}
                        )
                # daemon 卡死:响应永远不来。与真 websockets recv 同形态——睡满调用方
                # 给的预算(真实现按剩余 deadline 算)然后 TimeoutError。
                time.sleep(timeout if timeout else 30)
                raise TimeoutError("fake ws recv timeout")

        # 真 _ws_rpc 是 staticmethod:取 __func__ 得到裸函数,再包回 staticmethod。
        monkeypatch.setattr(codex_host.CodexHost, "_ws_rpc", staticmethod(codex_host.CodexHost.__dict__["_ws_rpc"].__func__))
        plant_control_socket(host, op.id)

        import websockets.sync.client as wsc

        monkeypatch.setattr(wsc, "unix_connect", lambda *a, **k: _HangingWs())

        start = time.monotonic()
        states = host.loaded_thread_states(op.id, timeout=0.5)
        elapsed = time.monotonic() - start

        assert elapsed < 10, f"全局 deadline 未生效,挂了 {elapsed:.1f}s"
        # 卡死的 thread 拿不到状态不进列表;宁缺毋滥,部分结果也算数。
        assert states == []


def test_loaded_thread_states_per_read_error_skips_thread(monkeypatch) -> None:
    """单个 thread/read 抛错:跳过该 thread,不炸整批,也不断开共享连接。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root)
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        host._op_refs[op.id] = op
        host._procs[op.id] = _FakeProc()

        thread_ids = ["thread-bad", "thread-good"]
        ws = _FakeWsMulti()
        ws.responses["thread/loaded/list"] = {"data": thread_ids}

        def fake_ws_rpc(_ws, _req_id, method, params, _deadline):  # noqa: ANN001
            if method == "thread/loaded/list":
                return ws.responses["thread/loaded/list"]
            if method == "thread/read" and params.get("threadId") == "thread-bad":
                raise CodexError("read failed", "codex_rpc_error")
            return {"thread": {}}

        monkeypatch.setattr(codex_host.CodexHost, "_ws_rpc", staticmethod(fake_ws_rpc))
        plant_control_socket(host, op.id)

        import websockets.sync.client as wsc

        monkeypatch.setattr(wsc, "unix_connect", lambda *a, **k: ws)

        states = host.loaded_thread_states(op.id)
        assert [row["threadId"] for row in states] == ["thread-good"]


@pytest.mark.skipif(os.name == "nt" or os.geteuid() != 0, reason="chown 到 root / 别的 uid 需要 root")
def test_daemon_dir_is_handed_out_for_spawn_then_taken_back(tmp_path: Path) -> None:
    """方案 S8：socket 目录在平台侧（上两级 root 0700），spawn 时交给 operator、清掉
    上一个 daemon 留下的 socket；就绪后收归 root，同 uid 的 agent 进不去也连不上。"""
    import socket as _socket

    host_dir = tmp_path / "daemon-sockets" / "op_1" / "codex"
    host_dir.mkdir(parents=True)
    stale = _socket.socket(_socket.AF_UNIX)
    stale.bind(str(host_dir / "old"))
    stale.close()
    uid, gid = 64301, 64301
    (host_dir / "x.lock").write_text("")
    os.chown(host_dir / "x.lock", uid, gid)
    (host_dir / "old-uid.lock").write_text("")
    os.chown(host_dir / "old-uid.lock", 64999, 64999)  # operator 换过 uid：锁文件还归旧 uid

    assert codex_host.prepare_daemon_dir(host_dir, uid, gid) == f"/tmp/codex-daemon-{uid}"
    st = host_dir.stat()
    assert (st.st_uid, st.st_gid, st.st_mode & 0o777) == (uid, gid, 0o700)
    for parent in (host_dir.parent, host_dir.parent.parent):
        st_parent = parent.stat()
        assert (st_parent.st_uid, st_parent.st_mode & 0o777) == (0, 0o700)
    assert not (host_dir / "old").exists(), "上一个 daemon 的 socket 要清掉"
    assert (host_dir / "x.lock").exists(), "codex 自己的锁文件不是 socket，留着"
    assert not (host_dir / "old-uid.lock").exists(), "旧 uid 留下的锁文件 codex 打不开，要清掉"

    codex_host.lock_daemon_dir(host_dir)
    st = host_dir.stat()
    assert (st.st_uid, st.st_gid, st.st_mode & 0o777) == (0, 0, 0o700)

    pid = os.fork()
    if pid == 0:  # 同 uid 的 agent：列不了目录，也连不上里面的 socket
        os.setresgid(gid, gid, gid)
        os.setresuid(uid, uid, uid)
        try:
            os.listdir(host_dir)
        except PermissionError:
            os._exit(0)  # noqa: SLF001
        os._exit(1)  # noqa: SLF001
    _, status = os.waitpid(pid, 0)
    assert os.WEXITSTATUS(status) == 0


def test_daemon_socket_finds_only_a_real_socket(tmp_path: Path) -> None:
    """Server 只连目录里真正的 socket：符号链接（可能指向 operator 自己的监听）和
    普通文件都不算。"""
    import socket as _socket

    host_dir = tmp_path / "d"
    host_dir.mkdir()
    assert codex_host.daemon_socket(host_dir) is None
    (host_dir / "x.lock").write_text("")
    elsewhere = tmp_path / "evil.sock"
    srv = _socket.socket(_socket.AF_UNIX)
    srv.bind(str(elsewhere))
    srv.close()
    (host_dir / "link").symlink_to(elsewhere)
    assert codex_host.daemon_socket(host_dir) is None
    real = host_dir / "h"
    srv = _socket.socket(_socket.AF_UNIX)
    srv.bind(str(real))
    srv.close()
    assert codex_host.daemon_socket(host_dir) == real
    assert codex_host.daemon_socket(tmp_path / "missing") is None


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_bridge_declines_approval_left_unanswered(monkeypatch) -> None:
    """审批请求到时限没人应答 → 节点替桌面回拒绝，这一轮能收口；桌面迟到的应答不再转给 codex。
    按时应答的请求照常转发，不会被代答。"""
    import asyncio

    from websockets.asyncio.server import unix_serve

    monkeypatch.setattr(codex_host, "_CODEX_APPROVAL_TIMEOUT_SEC", 0.3)
    received_by_daemon: list[dict[str, Any]] = []

    async def daemon_handler(conn) -> None:
        await conn.send(json.dumps({"id": 70, "method": "item/fileChange/requestApproval", "params": {"threadId": "t1"}}))
        await conn.send(json.dumps({"id": 71, "method": "item/commandExecution/requestApproval", "params": {"threadId": "t1"}}))
        async for message in conn:
            received_by_daemon.append(json.loads(message))

    class _OuterWebSocket:
        def __init__(self) -> None:
            self.sent: list[str] = []
            self.inbox: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

        async def accept(self) -> None:
            return None

        async def receive(self) -> dict[str, Any]:
            return await self.inbox.get()

        async def send_text(self, data: str) -> None:
            self.sent.append(data)

        async def send_bytes(self, data: bytes) -> None:
            self.sent.append(data)

        async def close(self, code: int = 1000) -> None:
            return None

    async def scenario() -> None:
        with tempfile.TemporaryDirectory() as td:
            sock_path = Path(td) / "codex-control.sock"
            async with unix_serve(daemon_handler, path=str(sock_path)):
                host = CodexHost.__new__(CodexHost)
                host._taps, host._taps_lock = {}, threading.Lock()
                host._settings = Settings()
                host.ensure_daemon = lambda operator: sock_path  # type: ignore[method-assign]
                ws = _OuterWebSocket()

                async def client() -> None:
                    await asyncio.sleep(0.1)
                    # 71 按时应答；70 不理，等节点代答后再迟到地应答一次。
                    await ws.inbox.put({"type": "websocket.receive", "text": json.dumps({"id": 71, "result": {"decision": "accept"}})})
                    await asyncio.sleep(0.6)
                    await ws.inbox.put({"type": "websocket.receive", "text": json.dumps({"id": 70, "result": {"decision": "accept"}})})
                    await asyncio.sleep(0.2)
                    await ws.inbox.put({"type": "websocket.disconnect"})

                await asyncio.gather(host.bridge_websocket(ws, make_operator()), client())

                assert received_by_daemon == [
                    {"id": 71, "result": {"decision": "accept"}},
                    {"id": 70, "result": {"decision": "decline"}},
                ]

    asyncio.run(scenario())


def test_upstream_account_methods_are_allowlisted() -> None:
    blocked = codex_host.is_blocked_upstream_method
    for method in (
        "getAuthStatus", "loginChatGpt", "logoutChatGpt", "account/logout", "account/login/start",
        "account/read", "account/rateLimitResetCredit/consume", "account/gatewayOAuth/login",
        "account/someMethodCodexAddsLater",
    ):
        assert blocked(method), method
    for method in ("account/rateLimits/read", "turn/start", "mcpServer/oauth/login", None):
        assert not blocked(method), method


@pytest.mark.skipif(os.name == "nt", reason='需要 AF_UNIX socket（Windows 无，codex 宿主被判定为不可用）')
def test_bridge_keeps_the_platform_token_between_node_and_daemon(monkeypatch) -> None:
    """方案 S8 第 4、5 条：桌面发来的取 token / 登出 / 换账号类请求不转给 daemon，回
    error；JSON 数组批量帧整帧丢弃（会绕过按方法的闸）。daemon 的 token 续期请求不下发
    桌面，由节点用平台登录应答；桌面抢答的同 id 应答被丢掉。"""
    import asyncio

    from websockets.asyncio.server import unix_serve

    received_by_daemon: list[Any] = []

    async def daemon_handler(conn) -> None:
        await conn.send(json.dumps(
            {"id": 90, "method": "account/chatgptAuthTokens/refresh", "params": {"reason": "unauthorized"}}
        ))
        async for message in conn:
            received_by_daemon.append(json.loads(message))

    class _OuterWebSocket:
        def __init__(self) -> None:
            self.sent: list[str] = []
            self.inbox: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

        async def accept(self) -> None:
            return None

        async def receive(self) -> dict[str, Any]:
            return await self.inbox.get()

        async def send_text(self, data: str) -> None:
            self.sent.append(data)

        async def send_bytes(self, data: bytes) -> None:
            self.sent.append(data)

        async def close(self, code: int = 1000) -> None:
            return None

    platform = {"accessToken": "platform-at", "chatgptAccountId": "acct", "chatgptPlanType": "plus"}

    async def scenario() -> None:
        with tempfile.TemporaryDirectory() as td:
            sock_path = Path(td) / "codex-control.sock"
            async with unix_serve(daemon_handler, path=str(sock_path)):
                host = CodexHost.__new__(CodexHost)
                host._taps, host._taps_lock = {}, threading.Lock()
                host._settings = Settings()
                host.ensure_daemon = lambda operator: sock_path  # type: ignore[method-assign]
                host._refreshed_tokens = lambda operator_id: platform  # type: ignore[method-assign]
                ws = _OuterWebSocket()

                async def client() -> None:
                    await asyncio.sleep(0.1)
                    for frame in (
                        {"id": 1, "method": "getAuthStatus", "params": {"includeToken": True}},
                        {"id": 2, "method": "account/logout"},
                        [{"id": 4, "method": "getAuthStatus", "params": {"includeToken": True}}],
                        {"id": 90, "result": {"accessToken": "desktop-at", "chatgptAccountId": "x"}},
                        {"id": 3, "method": "account/rateLimits/read"},
                    ):
                        await ws.inbox.put({"type": "websocket.receive", "text": json.dumps(frame)})
                    await asyncio.sleep(0.3)
                    await ws.inbox.put({"type": "websocket.disconnect"})

                await asyncio.gather(host.bridge_websocket(ws, make_operator()), client())

                assert {"id": 90, "result": platform} in received_by_daemon
                assert {"id": 3, "method": "account/rateLimits/read"} in received_by_daemon
                assert len(received_by_daemon) == 2, received_by_daemon
                to_desktop = [json.loads(m) for m in ws.sent]
                assert not any(m.get("method") == "account/chatgptAuthTokens/refresh" for m in to_desktop)
                errors = {m["id"]: m["error"]["data"]["code"] for m in to_desktop if "error" in m}
                assert errors == {1: "codex_method_blocked", 2: "codex_method_blocked"}
                assert "platform-at" not in "".join(ws.sent)

    asyncio.run(scenario())


def test_control_socket_path_fits_sun_path_and_follows_the_daemon_dir(tmp_path: Path) -> None:
    """codex 的 socket 名是 64 位 hash，平台侧目录再深一点就超过 unix socket 路径上限
    （108 字节）。Server 经节点 /tmp 下按 operator id 命名的短别名去连。"""
    import socket as _socket

    host = make_host(tmp_path / "a-fairly-long-data-dir-name" / "nested")
    op_id = "op_c10f192dbbc64eb3"
    real = host.daemon_dir(op_id) / ("0f" * 32)
    real.parent.mkdir(parents=True)
    with pytest.raises(OSError):  # 这正是要绕开的情况：全路径超过 sun_path
        _socket.socket(_socket.AF_UNIX).bind(str(real))
    dir_fd = os.open(real.parent, os.O_RDONLY)
    srv = _socket.socket(_socket.AF_UNIX)
    try:
        srv.bind(f"/proc/self/fd/{dir_fd}/{real.name}")  # 经目录 fd 造出这个 socket 文件
    finally:
        srv.close()
        os.close(dir_fd)
    host._node_tmp = Path("/tmp")
    try:
        control = host.control_socket(op_id)
        assert control is not None and control.name == real.name
        assert control.parent == Path("/tmp") / f"awb-codex-{op_id}"
        assert len(str(Path("/tmp") / f"awb-codex-{op_id}" / ("0f" * 32))) < 108
        # 别名被别人换成目录 / 文件，也会被改回指向平台侧目录
        alias = control.parent
        alias.unlink()
        alias.mkdir()
        assert host.control_socket(op_id) == control
    finally:
        alias = Path("/tmp") / f"awb-codex-{op_id}"
        if alias.is_symlink():
            alias.unlink()
