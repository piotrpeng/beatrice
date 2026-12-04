#!/usr/bin/env python3
"""Unit tests for cc-mgr hosting (no daemon spawn when unavailable)."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node.session import ccmgr  # noqa: E402
from awb_node.session.ccmgr import CcMgrError, CcMgrHost, scrub_ndjson_block  # noqa: E402
from awb_common.config import Settings  # noqa: E402
from awb_node.app import _safe_ccmgr_close_reason  # noqa: E402
from awb_common.store.types import Operator  # noqa: E402


@pytest.fixture(autouse=True)
def _windows_pwd_for_daemon_policy_tests(monkeypatch):
    """Exercise credential decisions on Windows without requiring a Unix account DB."""
    if os.name == "nt":
        import types

        def getpwnam(_name):
            raise KeyError(_name)

        monkeypatch.setitem(sys.modules, "pwd", types.SimpleNamespace(getpwnam=getpwnam))


def make_host(data_dir: Path, *, bundle: Path | None = None, enabled: bool = True) -> CcMgrHost:
    settings = Settings(
        data_dir=data_dir,
        cc_mgr_bundle=bundle,
        cc_mgr_node="node",
        cc_mgr_enabled=enabled,
    )
    return CcMgrHost(settings)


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


def test_disabled_when_no_bundle() -> None:
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td), bundle=None)
        assert host.enabled is False
        assert host.status()["enabled"] is False


def test_disabled_when_explicitly_off() -> None:
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td), bundle=Path(td) / "cc-mgr.mjs", enabled=False)
        assert host.enabled is False


def test_enabled_when_bundle_present_and_unix_sockets() -> None:
    with tempfile.TemporaryDirectory() as td:
        bundle = Path(td) / "cc-mgr.mjs"
        bundle.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        host = make_host(Path(td), bundle=bundle)
        # Only assert capability on POSIX (unix sockets); on Windows the host
        # intentionally reports disabled even with a bundle present.
        import os

        if os.name == "posix":
            assert host.enabled is True
        else:
            assert host.enabled is False


def test_socket_and_log_paths_scoped_by_operator() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root, bundle=root / "cc-mgr.mjs")
        assert host.socket_path("alice") == root / "ccmgr" / "alice.sock"
        assert host.socket_path("bob") == root / "ccmgr" / "bob.sock"
        assert host.socket_path("alice") != host.socket_path("bob")
        # 退化路径（没有 Operator 行）落在**共享**目录，那里不止一个 operator，所以名字
        # 里必须留 id，否则两个账号会往同一份文件写。
        assert host.log_path("alice") == root / "ccmgr-logs" / "ccmgr-alice.log"


def test_log_path_uses_subsystem_name_with_operator_row() -> None:
    """有 Operator 行时日志归 operator 自己的 state 树，目录已说明是谁的，名字换成子系统名
    ——这样归档主干（``ccmgr-<日期>.log``）跟当前文件（``ccmgr.log``）同一主干。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root, bundle=root / "cc-mgr.mjs")
        op = make_operator(id="op_1", home_dir=str(root / "operators" / "alice" / "home"))
        assert host.log_path(op.id, op) == root / "operators" / "alice" / "state" / "ccmgr" / "ccmgr.log"


def test_socket_path_per_operator_state_when_os_user() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root, bundle=root / "cc-mgr.mjs")
        op = make_operator(
            id="op_1",
            home_dir=str(root / "operators" / "alice" / "home"),
            )
        sock = host.socket_path(op.id, op)
        # os_user daemon socket lives under the operator's own state tree
        assert str(sock) == str(root / "operators" / "alice" / "state" / "ccmgr" / "op_1.sock")
        assert host.socket_path("alice") != sock  # legacy shared path differs


class _AlwaysEnabledHost(CcMgrHost):
    @property
    def enabled(self) -> bool:
        return True


def test_daemon_running_uses_live_socket_not_proc_table() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        bundle = root / "cc-mgr.mjs"
        bundle.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        host = _AlwaysEnabledHost(
            Settings(data_dir=root, cc_mgr_bundle=bundle, cc_mgr_node="node", cc_mgr_enabled=True)
        )
        op = make_operator(home_dir=str(root / "operators" / "alice" / "home"))
        sock = host.socket_path(op.id, op)
        sock.parent.mkdir(parents=True)
        sock.write_text("", encoding="utf-8")

        host._daemon_socket_alive = lambda path: path == sock  # type: ignore[method-assign]
        assert host._daemon_running(op.id, op) is True
        assert host._procs == {}


def test_ensure_daemon_reuses_live_socket_without_kill() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        bundle = root / "cc-mgr.mjs"
        bundle.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        host = _AlwaysEnabledHost(
            Settings(data_dir=root, cc_mgr_bundle=bundle, cc_mgr_node="node", cc_mgr_enabled=True)
        )
        op = make_operator(home_dir=str(root / "operators" / "alice" / "home"))
        sock = host.socket_path(op.id, op)
        calls: list[str] = []
        host._daemon_socket_alive = lambda path: path == sock  # type: ignore[method-assign]
        host.stop_daemon = lambda operator_id: calls.append(f"stop:{operator_id}") or False  # type: ignore[method-assign]
        host._kill_stale_daemons = lambda operator_id, path: calls.append(  # type: ignore[method-assign]
            f"kill:{operator_id}"
        )
        host._spawn_daemon = lambda operator_id, operator, path, **_kw: calls.append("spawn") or path  # type: ignore[method-assign]

        assert host.ensure_daemon(op) == sock
        assert calls == []


def test_ensure_daemon_kills_only_when_socket_dead() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        bundle = root / "cc-mgr.mjs"
        bundle.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        host = _AlwaysEnabledHost(
            Settings(data_dir=root, cc_mgr_bundle=bundle, cc_mgr_node="node", cc_mgr_enabled=True)
        )
        op = make_operator(home_dir=str(root / "operators" / "alice" / "home"))
        sock = host.socket_path(op.id, op)
        calls: list[str] = []
        host._daemon_socket_alive = lambda path: False  # type: ignore[method-assign]
        host.stop_daemon = lambda operator_id: calls.append(f"stop:{operator_id}") or False  # type: ignore[method-assign]
        host._kill_stale_daemons = lambda operator_id, path: calls.append(  # type: ignore[method-assign]
            f"kill:{operator_id}"
        )
        host._spawn_daemon = lambda operator_id, operator, path, **_kw: calls.append("spawn") or path  # type: ignore[method-assign]

        assert host.ensure_daemon(op) == sock
        assert calls == [f"stop:{op.id}", f"kill:{op.id}", "spawn"]


def _ensure_with_real_socket(root: Path, fake_daemon, reply: bytes | None) -> tuple[list[str], list[bytes]]:
    """真 socket 走一遍 ensure_daemon（不替换 ``_daemon_socket_alive``），进程视为已死。"""
    bundle = root / "cc-mgr.mjs"
    bundle.write_text("#!/usr/bin/env node\n", encoding="utf-8")
    host = _AlwaysEnabledHost(
        Settings(data_dir=root, cc_mgr_bundle=bundle, cc_mgr_node="node", cc_mgr_enabled=True)
    )
    op = make_operator(home_dir=str(root / "operators" / "alice" / "home"))
    sock = host.socket_path(op.id, op)
    received = fake_daemon(sock, reply)
    calls: list[str] = []
    host._daemon_process_alive = lambda operator_id, path: False  # type: ignore[method-assign]
    host.stop_daemon = lambda operator_id: calls.append("stop") or False  # type: ignore[method-assign]
    host._kill_stale_daemons = lambda operator_id, path: calls.append("kill")  # type: ignore[method-assign]
    host._spawn_daemon = lambda operator_id, operator, path, **_kw: calls.append("spawn") or path  # type: ignore[method-assign]
    assert host.ensure_daemon(op) == sock
    return calls, received


@pytest.mark.skipif(os.name == "nt", reason="需要 AF_UNIX socket")
def test_ensure_daemon_respawns_when_socket_connects_but_daemon_never_answers(fake_daemon) -> None:
    """被 SIGKILL、还没退干净的 cc-mgr：connect 得上但不会回话。只看 connect 就会把
    它交给新会话，桥接随即断开——与 codex 侧 O-02 同一个坑。"""
    with tempfile.TemporaryDirectory() as td:
        calls, _ = _ensure_with_real_socket(Path(td), fake_daemon, None)
    assert calls == ["stop", "kill", "spawn"]


@pytest.mark.skipif(os.name == "nt", reason="需要 AF_UNIX socket")
def test_ensure_daemon_reuses_daemon_that_answers_protocol_hello(fake_daemon) -> None:
    with tempfile.TemporaryDirectory() as td:
        calls, received = _ensure_with_real_socket(
            Path(td), fake_daemon, b'{"type":"response","id":0,"result":{}}\n'
        )
    assert calls == []
    frame = json.loads(received[0].decode("utf-8"))
    assert frame["type"] == "request"
    assert frame["method"] == "protocol/hello"


def test_ensure_daemon_waits_and_reuses_when_process_alive_but_socket_transiently_unreachable(
    monkeypatch,
) -> None:
    """daemon 进程还活着、socket 只是暂时连不上(事件循环忙/慢一拍):等它自己
    恢复,不杀不重建——否则会牵连杀掉这个 operator 名下所有其它活着的会话。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        bundle = root / "cc-mgr.mjs"
        bundle.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        host = _AlwaysEnabledHost(
            Settings(data_dir=root, cc_mgr_bundle=bundle, cc_mgr_node="node", cc_mgr_enabled=True)
        )
        op = make_operator(home_dir=str(root / "operators" / "alice" / "home"))
        sock = host.socket_path(op.id, op)
        calls: list[str] = []
        host._daemon_socket_alive = lambda path: False  # type: ignore[method-assign]
        host._daemon_process_alive = lambda operator_id, sock: True  # type: ignore[method-assign]
        wait_calls: list[tuple[float, float]] = []
        monkeypatch.setattr(
            ccmgr.daemon_probe,
            "wait_for_socket_alive",
            lambda _sock, *, budget_s, poll_interval_s, **_k: (
                wait_calls.append((budget_s, poll_interval_s)) or (True, 0.7)
            ),
        )
        host.stop_daemon = lambda operator_id: calls.append(f"stop:{operator_id}") or False  # type: ignore[method-assign]
        host._kill_stale_daemons = lambda operator_id, path: calls.append(  # type: ignore[method-assign]
            f"kill:{operator_id}"
        )
        host._spawn_daemon = lambda operator_id, operator, path, **_kw: calls.append("spawn") or path  # type: ignore[method-assign]

        assert host.ensure_daemon(op) == sock
        assert calls == [], "进程还活着、socket 等到了就该直接复用，不该杀/重建"
        assert len(wait_calls) == 1


def test_ensure_daemon_rebuilds_immediately_when_process_is_gone(monkeypatch) -> None:
    """daemon 进程确实不在了(不是暂时忙):保持老行为，立刻清理重建，不额外等待。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        bundle = root / "cc-mgr.mjs"
        bundle.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        host = _AlwaysEnabledHost(
            Settings(data_dir=root, cc_mgr_bundle=bundle, cc_mgr_node="node", cc_mgr_enabled=True)
        )
        op = make_operator(home_dir=str(root / "operators" / "alice" / "home"))
        sock = host.socket_path(op.id, op)
        calls: list[str] = []
        host._daemon_socket_alive = lambda path: False  # type: ignore[method-assign]
        host._daemon_process_alive = lambda operator_id, sock: False  # type: ignore[method-assign]
        wait_calls: list[bool] = []
        monkeypatch.setattr(
            ccmgr.daemon_probe,
            "wait_for_socket_alive",
            lambda *_a, **_k: wait_calls.append(True) or (False, 0.0),
        )
        host.stop_daemon = lambda operator_id: calls.append(f"stop:{operator_id}") or False  # type: ignore[method-assign]
        host._kill_stale_daemons = lambda operator_id, path: calls.append(  # type: ignore[method-assign]
            f"kill:{operator_id}"
        )
        host._spawn_daemon = lambda operator_id, operator, path, **_kw: calls.append("spawn") or path  # type: ignore[method-assign]

        assert host.ensure_daemon(op) == sock
        assert calls == [f"stop:{op.id}", f"kill:{op.id}", "spawn"]
        assert wait_calls == [], "进程都不在了，不该走等待分支"


def test_ensure_daemon_rebuilds_after_stuck_wait_budget_exceeded(monkeypatch, caplog) -> None:
    """daemon 进程活着但一直连不上(真卡死):等满预算之后才当"卡死"，走杀掉
    重建那条老路，并留一条 warning 写明等了多久。"""
    import logging

    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        bundle = root / "cc-mgr.mjs"
        bundle.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        host = _AlwaysEnabledHost(
            Settings(data_dir=root, cc_mgr_bundle=bundle, cc_mgr_node="node", cc_mgr_enabled=True)
        )
        op = make_operator(home_dir=str(root / "operators" / "alice" / "home"))
        sock = host.socket_path(op.id, op)
        calls: list[str] = []
        host._daemon_socket_alive = lambda path: False  # type: ignore[method-assign]
        host._daemon_process_alive = lambda operator_id, sock: True  # type: ignore[method-assign]
        monkeypatch.setattr(
            ccmgr.daemon_probe,
            "wait_for_socket_alive",
            lambda _sock, *, budget_s, poll_interval_s, **_k: (False, budget_s),
        )
        host.stop_daemon = lambda operator_id: calls.append(f"stop:{operator_id}") or False  # type: ignore[method-assign]
        host._kill_stale_daemons = lambda operator_id, path: calls.append(  # type: ignore[method-assign]
            f"kill:{operator_id}"
        )
        host._spawn_daemon = lambda operator_id, operator, path, **_kw: calls.append("spawn") or path  # type: ignore[method-assign]

        with caplog.at_level(logging.WARNING, logger="awb.ccmgr"):
            assert host.ensure_daemon(op) == sock
        assert calls == [f"stop:{op.id}", f"kill:{op.id}", "spawn"]
        assert any(
            "unreachable" in r.getMessage() and op.id in r.getMessage() for r in caplog.records
        ), "该打一条 warning 写明等了多久才判定卡死"


def test_spawn_daemon_fails_closed_when_subscription_mode_has_no_oauth_token(monkeypatch) -> None:
    """订阅模式下 child env 没有任何 OAuth token 时必须拒绝 spawn（对齐 codex_host
    的 codex_credential_lock_missing）,而不是带着零凭证起一个永远认证失败的 daemon。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        bundle = root / "cc-mgr.mjs"
        bundle.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        host = _AlwaysEnabledHost(
            Settings(data_dir=root, cc_mgr_bundle=bundle, cc_mgr_node="node", cc_mgr_enabled=True)
        )
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        sock = host.socket_path(op.id, op)

        from awb_common.engine import engine_auth

        monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
        monkeypatch.setattr("awb_node.session.ccmgr.ensure_os_tree", lambda *_a, **_k: None)

        def _unexpected_spawn(*_a, **_k):
            raise AssertionError("spawn_as_operator must not be called when credentials are missing")

        monkeypatch.setattr("awb_node.session.ccmgr.spawn_as_operator", _unexpected_spawn)

        try:
            host._spawn_daemon(op.id, op, sock)
        except CcMgrError as e:
            assert e.code == "ccmgr_credential_missing"
        else:
            raise AssertionError("expected ccmgr_credential_missing")


def test_spawn_daemon_gateway_mode_is_not_blocked_by_credential_check(monkeypatch) -> None:
    """网关/API key 模式不查订阅 OAuth token, 闸只对订阅模式生效。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        bundle = root / "cc-mgr.mjs"
        bundle.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        host = _AlwaysEnabledHost(
            Settings(data_dir=root, cc_mgr_bundle=bundle, cc_mgr_node="node", cc_mgr_enabled=True)
        )
        op = make_operator(
            personal_root=str(root / "operators" / "alice"),
            home_dir=str(root / "operators" / "alice" / "home"),
        )
        sock = host.socket_path(op.id, op)

        from awb_common.engine import engine_auth

        monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
        monkeypatch.setattr("awb_node.session.ccmgr.ensure_os_tree", lambda *_a, **_k: None)

        reached: list[bool] = []

        def _fake_spawn(*_a, **_k):
            reached.append(True)
            raise RuntimeError("stop before actually spawning a process")

        monkeypatch.setattr("awb_node.session.ccmgr.spawn_as_operator", _fake_spawn)

        try:
            host._spawn_daemon(op.id, op, sock)
        except CcMgrError as e:
            # 走到了 spawn_as_operator，只是被我们的假实现挡下——证明没有被
            # 订阅凭证检查提前拦截。
            assert e.code == "ccmgr_spawn_failed"
        else:
            raise AssertionError("expected ccmgr_spawn_failed")
        assert reached == [True]


def _callback_host(root: Path, monkeypatch) -> tuple[_AlwaysEnabledHost, object, Path, list[str]]:
    """daemon 正在跑的 host；spawn / stop 只记账。"""
    bundle = root / "cc-mgr.mjs"
    bundle.write_text("#!/usr/bin/env node\n", encoding="utf-8")
    host = _AlwaysEnabledHost(
        Settings(data_dir=root, cc_mgr_bundle=bundle, cc_mgr_node="node", cc_mgr_enabled=True)
    )
    op = make_operator(
        personal_root=str(root / "operators" / "alice"),
        home_dir=str(root / "operators" / "alice" / "home"),
    )
    sock = host.socket_path(op.id, op)
    sock.parent.mkdir(parents=True, exist_ok=True)
    calls: list[str] = []
    host._daemon_running = lambda _id, _op: True  # type: ignore[method-assign]
    host._daemon_process_alive = lambda _id, _sock: False  # type: ignore[method-assign]
    host.stop_daemon = lambda _id: calls.append("stop") or True  # type: ignore[method-assign]
    host._kill_stale_daemons = lambda *_a, **_k: calls.append("kill")  # type: ignore[method-assign]
    host._spawn_daemon = lambda _id, _op, path, **_kw: calls.append("spawn") or path  # type: ignore[method-assign]
    return host, op, sock, calls


def _set_claude_token(host: CcMgrHost, monkeypatch, token: str | None) -> None:
    from awb_common.engine import engine_auth

    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
    env = {"CLAUDE_CODE_OAUTH_TOKEN": token} if token else {}
    host._build_daemon_env = lambda _op, _id: dict(env)  # type: ignore[method-assign]


def test_callback_spawn_without_claude_credential_leaves_marker(monkeypatch) -> None:
    """Codex 回连不要 Claude 凭证：照样起 daemon，并标记它没带 token。"""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host, op, sock, _ = _callback_host(root, monkeypatch)
        del host._spawn_daemon  # 走真实的 _spawn_daemon
        sock.parent.mkdir(parents=True, exist_ok=True)
        _set_claude_token(host, monkeypatch, None)
        monkeypatch.setattr("awb_node.session.ccmgr.ensure_os_tree", lambda *_a, **_k: None)
        chowned: list[str] = []
        monkeypatch.setattr("pwd.getpwnam", lambda _name: type("E", (), {"pw_uid": 1234, "pw_gid": 1234})())
        monkeypatch.setattr("os.chown", lambda path, _uid, _gid: chowned.append(str(path)))

        def _stop_at_spawn(*_a, **_k):
            raise RuntimeError("stop before actually spawning a process")

        monkeypatch.setattr("awb_node.session.ccmgr.spawn_as_operator", _stop_at_spawn)
        with pytest.raises(CcMgrError) as err:
            host._spawn_daemon(op.id, op, sock, for_claude=False)
        assert err.value.code == "ccmgr_spawn_failed", "要走到 spawn，不被凭证闸挡下"
        marker = host._no_credential_marker(sock)
        assert marker.stat().st_mode & 0o777 == 0o600
        assert str(marker) in chowned, "root 写进 operator 目录的文件要归 operator"


def test_spawn_with_claude_credential_clears_marker(monkeypatch) -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host, op, sock, _ = _callback_host(root, monkeypatch)
        del host._spawn_daemon
        host._no_credential_marker(sock).touch()
        _set_claude_token(host, monkeypatch, "tok")
        monkeypatch.setattr("awb_node.session.ccmgr.ensure_os_tree", lambda *_a, **_k: None)

        def _stop_at_spawn(*_a, **_k):
            raise RuntimeError("stop before actually spawning a process")

        monkeypatch.setattr("awb_node.session.ccmgr.spawn_as_operator", _stop_at_spawn)
        with pytest.raises(CcMgrError):
            host._spawn_daemon(op.id, op, sock)
        assert not host._no_credential_marker(sock).exists()


def test_claude_is_refused_without_touching_callback_daemon(monkeypatch) -> None:
    """节点没有 Claude 凭证：Claude 连上来要报错，但不能动 Codex 正在用的 daemon。"""
    with tempfile.TemporaryDirectory() as td:
        host, op, sock, calls = _callback_host(Path(td), monkeypatch)
        host._no_credential_marker(sock).touch()
        _set_claude_token(host, monkeypatch, None)
        with pytest.raises(CcMgrError) as err:
            host.ensure_daemon(op)
        assert err.value.code == "ccmgr_credential_missing"
        assert calls == []


def test_claude_restarts_tokenless_daemon_once_credential_arrives(monkeypatch) -> None:
    with tempfile.TemporaryDirectory() as td:
        host, op, sock, calls = _callback_host(Path(td), monkeypatch)
        host._no_credential_marker(sock).touch()
        _set_claude_token(host, monkeypatch, "tok")
        assert host.ensure_daemon(op) == sock
        assert calls == ["stop", "kill", "spawn"]


def test_callback_reuses_tokenless_daemon(monkeypatch) -> None:
    with tempfile.TemporaryDirectory() as td:
        host, op, sock, calls = _callback_host(Path(td), monkeypatch)
        host._no_credential_marker(sock).touch()
        _set_claude_token(host, monkeypatch, "tok")
        assert host.ensure_daemon(op, for_claude=False) == sock
        assert calls == []


def test_callback_is_not_blocked_by_claude_update(monkeypatch) -> None:
    """Claude 升级期间只拒 Claude，回连照常。"""
    with tempfile.TemporaryDirectory() as td:
        host, op, sock, _ = _callback_host(Path(td), monkeypatch)
        host.update_gate = lambda: True
        assert host.ensure_daemon(op, for_claude=False) == sock
        with pytest.raises(CcMgrError) as err:
            host.ensure_daemon(op)
        assert err.value.code == "engine_updating"


def test_ensure_daemon_raises_when_disabled() -> None:
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td), bundle=None)
        try:
            host.ensure_daemon("alice")
        except Exception as e:  # noqa: BLE001
            assert getattr(e, "code", "") == "ccmgr_disabled"
        else:
            raise AssertionError("expected ccmgr_disabled")


def test_daemon_env_drops_server_secrets() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root, bundle=root / "cc-mgr.mjs")
        saved = {
            name: os.environ.get(name)
            for name in ("AWB_MYSQL_PASSWORD", "AWB_ADMIN_TOKEN")
        }
        os.environ["AWB_MYSQL_PASSWORD"] = "super-secret-db-pass"
        os.environ["AWB_ADMIN_TOKEN"] = "admin-token-secret"
        try:
            op = make_operator()
            env = host._build_daemon_env(op, op.id)
            assert "AWB_MYSQL_PASSWORD" not in env
            assert "AWB_ADMIN_TOKEN" not in env
            assert "AWB_MYSQL_USER" not in env
            # operator identity stamped
            assert env["USER"] == "awb_alice"
            # 带上 operator：节点按这个用户分到的池账号续 token
            assert env["AWB_OAUTH_REFRESH_URL"].endswith(f"/internal/claude/oauth/refresh/{op.id}")
            assert env["AWB_OAUTH_REFRESH_SECRET"]
            # 会话回收由节点按空闲时长统一做，daemon 不收任何会话策略 env。
            assert "CC_MGR_MAX_LIVE_SESSIONS" not in env
        finally:
            for name, value in saved.items():
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value


def test_daemon_env_passes_log_level_only_when_set() -> None:
    """daemon 的日志级别闸只在节点显式设了 AWB_CC_MGR_LOG_LEVEL 时下发。

    默认不下发是刻意的：cc-mgr 缺省就是 info 档，连接/断开那类 debug 行不落盘 ——
    它们在生产里曾把 daemon 日志淹到九成以上。
    """
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root, bundle=root / "cc-mgr.mjs")
        saved = os.environ.get("AWB_CC_MGR_LOG_LEVEL")
        try:
            os.environ.pop("AWB_CC_MGR_LOG_LEVEL", None)
            op = make_operator()
            assert "CC_MGR_LOG_LEVEL" not in host._build_daemon_env(op, op.id)

            os.environ["AWB_CC_MGR_LOG_LEVEL"] = "debug"
            assert host._build_daemon_env(op, op.id)["CC_MGR_LOG_LEVEL"] == "debug"

            os.environ["AWB_CC_MGR_LOG_LEVEL"] = "   "
            assert "CC_MGR_LOG_LEVEL" not in host._build_daemon_env(op, op.id)
        finally:
            if saved is None:
                os.environ.pop("AWB_CC_MGR_LOG_LEVEL", None)
            else:
                os.environ["AWB_CC_MGR_LOG_LEVEL"] = saved


def test_daemon_env_requires_operator_identity() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root, bundle=root / "cc-mgr.mjs")
        env = host._build_daemon_env(None, "alice")
        assert env["USER"].startswith("awb_")


def test_ccmgr_close_reason_is_redacted_single_line_and_utf8_bounded(monkeypatch) -> None:
    secret = "secret-token-value"
    monkeypatch.setenv("ANTHROPIC_API_KEY", secret)
    reason = _safe_ccmgr_close_reason(
        CcMgrError(f"daemon failed\nkey={secret} " + "启动失败" * 40, "ccmgr_exited")
    )

    assert "\n" not in reason
    assert secret not in reason
    assert "[redacted]" in reason
    assert len(reason.encode("utf-8")) <= 123
    reason.encode("utf-8").decode("utf-8")


def test_scrub_block_passes_through_when_no_secret_present() -> None:
    # 快路径：整块没有任何 secret 字节 → 原样返回，不做 JSON 解析/重建。
    block = b'{"a":1}\n{"b":"hello"}\n{"c":[1,2,3]}\n'
    out, scrubbed = scrub_ndjson_block(block, ("secret-token-value",))

    assert out == block
    assert scrubbed == 0


def test_scrub_block_redacts_secret_in_nested_json() -> None:
    secret = "secret-token-value-1234"
    block = (
        b'{"a":1}\n'
        + json.dumps({"env": {"deep": [{"CLAUDE_CODE_OAUTH_TOKEN": secret}]}}).encode("utf-8")
        + b"\n"
        + b'{"b":2}\n'
    )
    out, scrubbed = scrub_ndjson_block(block, (secret,))

    assert secret.encode("utf-8") not in out
    assert b"[redacted]" in out
    # 命中块内的每一行都要过一遍结构化脱敏，不能只处理命中的那一行。
    assert scrubbed == 3
    # 未命中的行内容保持等价。
    lines = [json.loads(x) for x in out.decode("utf-8").splitlines()]
    assert lines[0] == {"a": 1}
    assert lines[2] == {"b": 2}


def test_scrub_block_redacts_secret_split_across_reads() -> None:
    # secret 被 read() 切成两半时，桥只在 rfind('\n') 处切块，所以整行仍落在
    # 同一个 block 里——快路径不会因此漏检。
    secret = "secret-token-value-5678"
    payload = json.dumps({"token": secret}).encode("utf-8") + b"\n"
    head, tail = payload[:20], payload[20:]

    buf = b""
    out_frames: list[bytes] = []
    for chunk in (head, tail):
        buf += chunk
        nl = buf.rfind(b"\n")
        if nl < 0:
            continue
        block, buf = buf[: nl + 1], buf[nl + 1 :]
        out_frames.append(scrub_ndjson_block(block, (secret,))[0])

    joined = b"".join(out_frames)
    assert secret.encode("utf-8") not in joined
    assert b"[redacted]" in joined


def test_scrub_block_no_secrets_configured_is_passthrough() -> None:
    block = b'{"a":1}\n'
    assert scrub_ndjson_block(block, ()) == (block, 0)


class _BridgeWebSocket:
    """桥测试用的外层 WS 假实现：吐完预置消息就报 disconnect。"""

    def __init__(self, messages: list[dict]) -> None:
        self.messages = [*messages, {"type": "websocket.disconnect"}]
        self.sent: list[bytes] = []

    async def accept(self) -> None:
        return None

    async def receive(self) -> dict:
        return self.messages.pop(0)

    async def send_bytes(self, data: bytes) -> None:
        self.sent.append(data)

    async def close(self) -> None:
        return None


class _BridgeReader:
    async def read(self, size: int) -> bytes:
        return b""


class _BridgeWriter:
    def __init__(self) -> None:
        self.data = b""

    def write(self, data: bytes) -> None:
        self.data += bytes(data)

    async def drain(self) -> None:
        return None

    def close(self) -> None:
        return None

    async def wait_closed(self) -> None:
        return None


def _run_bridge(monkeypatch, messages: list[dict], *, operator=None, store=None, session_id=None):
    """跑一遍上行桥，返回 (转给 daemon 的字节, 回给桌面的帧)。"""
    writer = _BridgeWriter()

    async def open_connection(path: str):
        return _BridgeReader(), writer

    monkeypatch.setattr(asyncio, "open_unix_connection", open_connection, raising=False)
    host = CcMgrHost.__new__(CcMgrHost)
    host._settings = Settings()
    monkeypatch.setattr(host, "ensure_daemon", lambda operator, **_kw: Path("/tmp/ccmgr.sock"))
    monkeypatch.setattr(
        "awb_node.session.ccmgr.resolve_operator_path",
        lambda *_args, **_kwargs: "/operator/bin:/usr/bin:/bin",
    )
    ws = _BridgeWebSocket(messages)
    asyncio.run(host.bridge_websocket(ws, operator or make_operator(), store=store, usage_session_id=session_id))
    return writer.data, ws.sent


class _CountedBytes(bytes):
    """Count buffer copying/scanning through the real bridge, without wall-clock budgets."""

    copied = 0
    scanned = 0

    def __add__(self, other):
        type(self).copied += len(self) + len(other)
        return type(self)(bytes(self) + bytes(other))

    def __radd__(self, other):
        type(self).copied += len(self) + len(other)
        return type(self)(bytes(other) + bytes(self))

    def __getitem__(self, key):
        value = super().__getitem__(key)
        if isinstance(key, slice):
            type(self).copied += len(value)
            return type(self)(value)
        return value

    def find(self, sub, start=0, end=None):
        type(self).scanned += len(self) - start if end is None else end - start
        return super().find(sub, start, len(self) if end is None else end)

    def rfind(self, sub, start=0, end=None):
        type(self).scanned += len(self) - start if end is None else end - start
        return super().rfind(sub, start, len(self) if end is None else end)


def _run_downstream(monkeypatch, chunks, *, secrets=(), on_refusal=None, on_read=None):
    class Reader:
        async def read(self, size):
            if on_read is not None:
                on_read(ws.sent)
            return next(chunks, b"")

    ws = _BridgeWebSocket([])
    writer = _BridgeWriter()

    async def open_connection(path):
        return Reader(), writer

    monkeypatch.setattr(asyncio, "open_unix_connection", open_connection, raising=False)
    monkeypatch.setattr("awb_node.secret_filter.collect_secret_values", lambda: secrets)
    host = CcMgrHost(Settings())
    monkeypatch.setattr(host, "ensure_daemon", lambda _, **_kw: Path("/tmp/ccmgr.sock"))
    asyncio.run(host.bridge_websocket(ws, make_operator(), on_refusal=on_refusal))
    return ws.sent


def test_bridge_long_downstream_line_scans_and_copies_linearly(monkeypatch):
    payload = json.dumps({"text": "x" * (4 * 1024 * 1024)}).encode() + b"\n"
    chunks = iter(_CountedBytes(payload[i:i + 4096]) for i in range(0, len(payload), 4096))
    _CountedBytes.copied = _CountedBytes.scanned = 0
    sent = _run_downstream(monkeypatch, chunks)
    assert b"".join(sent) == payload
    assert _CountedBytes.scanned <= 2 * len(payload), "不要重复扫描累积的长行"
    assert _CountedBytes.copied <= 4 * len(payload), "不要逐块复制累积的长行"


def test_bridge_many_upstream_lines_does_not_copy_remainder(monkeypatch):
    payload = b'{"method":"noop"}\n' * 2000
    _CountedBytes.copied = _CountedBytes.scanned = 0
    forwarded, _ = _run_bridge(monkeypatch, [{"type": "websocket.receive", "bytes": _CountedBytes(payload)}])
    assert forwarded == payload
    assert _CountedBytes.copied <= 4 * len(payload), "不能每消费一行都复制其后的整块"


def test_bridge_split_secret_utf8_refusal_and_eof_tail(monkeypatch):
    secret = "secret-token-value-5678"
    refusal = {"method": "query/event", "params": {"sessionId": "s1", "message": {"message": {
        "stop_details": {"type": "refusal", "category": "cyber", "explanation": "拒绝"},
        "model": "m", "text": "文" * 1000 + secret,
    }}}}
    line = json.dumps(refusal, ensure_ascii=False).encode() + b"\n"
    tail = json.dumps({"text": "尾" + secret}, ensure_ascii=False).encode()
    chunks = iter([line[:101], line[101:-20], line[-20:] + tail[:10], tail[10:]])
    hits = []

    async def on_refusal(hit):
        hits.append(hit)

    reads = []
    sent = _run_downstream(monkeypatch, chunks, secrets=(secret,), on_refusal=on_refusal,
                           on_read=lambda frames: reads.append(len(frames)))
    assert reads[:3] == [0, 0, 0], "完整行脱敏之前不能输出任何字节"
    out = b"".join(sent)
    assert secret.encode() not in out
    first, last = out.split(b"\n")
    assert json.loads(first)["params"]["message"]["message"]["text"] == "文" * 1000 + "[redacted]"
    assert json.loads(last) == {"text": "尾[redacted]"}
    assert hits == [{"session_id": "s1", "category": "cyber", "explanation": "拒绝", "model": "m"}]


def test_bridge_large_scrub_does_not_block_event_loop(monkeypatch):
    import threading
    from awb_node.session import ccmgr

    entered = threading.Event()
    released = threading.Event()
    seen = []
    original = ccmgr.scrub_ndjson_block

    def scrub(block, secrets):
        entered.set()
        seen.append(released.wait(0.5))
        return original(block, secrets)

    monkeypatch.setattr(ccmgr, "scrub_ndjson_block", scrub)
    payload = b'{"text":"' + b"x" * (2 * 1024 * 1024) + b'"}\n'
    writer = _BridgeWriter()

    class Reader:
        chunks = iter([payload])
        async def read(self, size):
            return next(self.chunks, b"")

    async def open_connection(path):
        return Reader(), writer

    monkeypatch.setattr(asyncio, "open_unix_connection", open_connection, raising=False)
    monkeypatch.setattr("awb_node.secret_filter.collect_secret_values", lambda: ())
    host = CcMgrHost(Settings())
    monkeypatch.setattr(host, "ensure_daemon", lambda _, **_kw: Path("/tmp/ccmgr.sock"))

    async def run():
        async def probe():
            while not entered.is_set():
                await asyncio.sleep(0)
            released.set()
        await asyncio.gather(host.bridge_websocket(_BridgeWebSocket([]), make_operator()), probe())

    asyncio.run(run())
    assert seen == [True], "超长消息脱敏时其他连接必须能在 loop 上运行"


def test_bridge_fragmented_upstream_preserves_workdir_and_quota_order(monkeypatch):
    secret_line = _query_start("/etc", request_id=9)
    allowed = _query_start("/data/operators/alice/workspaces/proj", request_id=10)
    line = secret_line + allowed
    ws = _BridgeWebSocket([
        {"type": "websocket.receive", "bytes": line[:20]},
        {"type": "websocket.receive", "bytes": line[20:-8]},
        {"type": "websocket.receive", "bytes": line[-8:]},
    ])
    writer = _BridgeWriter()
    calls = []

    async def open_connection(path):
        return _BridgeReader(), writer

    async def gate():
        calls.append("quota")
        return "quota denied"

    monkeypatch.setattr(asyncio, "open_unix_connection", open_connection, raising=False)
    host = CcMgrHost(Settings())
    monkeypatch.setattr(host, "ensure_daemon", lambda _, **_kw: Path("/tmp/ccmgr.sock"))
    asyncio.run(host.bridge_websocket(ws, make_operator(), send_gate=gate))
    assert writer.data == b""
    assert [json.loads(frame)["id"] for frame in ws.sent] == [9, 10]
    assert json.loads(ws.sent[0])["error"]["code"] == "INVALID_PARAMS"
    assert "quota denied" in json.loads(ws.sent[1])["error"]["message"]
    assert calls == ["quota"], "越界先拦，不过额度闸"


def test_bridge_large_upstream_validation_does_not_block_loop(monkeypatch):
    import threading
    from awb_node.session import ccmgr

    entered, released = threading.Event(), threading.Event()
    seen = []
    original = ccmgr.check_workdir_frame

    def check(frame, *args, **kwargs):
        entered.set()
        seen.append(released.wait(0.5))
        return original(frame, *args, **kwargs)

    monkeypatch.setattr(ccmgr, "check_workdir_frame", check)
    payload = json.dumps({"method": "noop", "text": "文" * (256 * 1024)}, ensure_ascii=False).encode() + b"\n"
    writer = _BridgeWriter()

    async def open_connection(path):
        return _BridgeReader(), writer

    monkeypatch.setattr(asyncio, "open_unix_connection", open_connection, raising=False)
    host = CcMgrHost(Settings())
    monkeypatch.setattr(host, "ensure_daemon", lambda _, **_kw: Path("/tmp/ccmgr.sock"))
    ws = _BridgeWebSocket([{"type": "websocket.receive", "bytes": payload}])

    async def run():
        async def probe():
            while not entered.is_set():
                await asyncio.sleep(0)
            released.set()
        await asyncio.gather(host.bridge_websocket(ws, make_operator()), probe())

    asyncio.run(run())
    assert seen == [True]
    assert writer.data == payload


def test_websocket_bridge_preserves_runtime_model_hint(monkeypatch) -> None:
    forwarded, sent = _run_bridge(
        monkeypatch, [{"type": "websocket.receive", "text": '{"model":"foo[1m]"}\n'}]
    )

    assert forwarded == b'{"model":"foo[1m]"}\n'
    assert sent == []


def test_bridge_starts_daemon_off_the_event_loop_thread(monkeypatch) -> None:
    """冷启动 daemon 会阻塞十几秒，必须在线程里跑，不能卡住全节点共用的事件循环。"""
    import threading

    writer = _BridgeWriter()

    async def open_connection(path: str):
        return _BridgeReader(), writer

    monkeypatch.setattr(asyncio, "open_unix_connection", open_connection, raising=False)
    host = CcMgrHost.__new__(CcMgrHost)
    host._settings = Settings()
    seen: dict[str, int] = {}

    def ensure(operator, **_kw):
        seen["ensure"] = threading.get_ident()
        return Path("/tmp/ccmgr.sock")

    monkeypatch.setattr(host, "ensure_daemon", ensure)

    async def run() -> None:
        seen["loop"] = threading.get_ident()
        await host.bridge_websocket(_BridgeWebSocket([]), make_operator())

    asyncio.run(run())
    assert seen["ensure"] != seen["loop"]


# ── 工作目录门禁（Claude 侧）───────────────────────────────────────────────
#
# cc-mgr 桥转发的是 operator 可控输入。帧级不验的话，改过的桌面可以把会话 cwd
# 指向沙箱内任意路径 —— 包括 fs RPC 明令拒绝的 state/ 运行时树 —— 也绕开工作区
# 配额与改动集口径。门禁本身的用例在 test_workdir_guard.py，这里验的是「桥确实
# 接上了它，而且拒绝时回的是可读的 error 帧而不是断流」。


def _query_start(cwd: str, request_id: int = 1) -> bytes:
    frame = {
        "type": "request",
        "id": request_id,
        "method": "query/start",
        "params": {"sessionId": "s1", "cwd": cwd, "model": "m", "env": {}},
    }
    return (json.dumps(frame) + "\n").encode("utf-8")


def test_bridge_injects_operator_path_into_query_start(monkeypatch) -> None:
    line = _query_start("/data/operators/alice/workspaces/proj")
    forwarded, sent = _run_bridge(
        monkeypatch, [{"type": "websocket.receive", "bytes": line}]
    )

    frame = json.loads(forwarded)
    assert frame["params"]["env"] == {"PATH": "/operator/bin:/usr/bin:/bin"}
    assert frame["params"]["cwd"] == "/data/operators/alice/workspaces/proj"
    assert sent == []


def test_bridge_replaces_untrusted_query_start_path(monkeypatch) -> None:
    frame = json.loads(_query_start("/data/operators/alice/workspaces/proj"))
    frame["params"]["env"] = {"PATH": "/desktop/path", "KEEP": "value"}
    forwarded, _ = _run_bridge(
        monkeypatch,
        [{"type": "websocket.receive", "bytes": (json.dumps(frame) + "\n").encode()}],
    )

    env = json.loads(forwarded)["params"]["env"]
    assert env == {"PATH": "/operator/bin:/usr/bin:/bin", "KEEP": "value"}


def test_bridge_rejects_query_start_outside_workspaces(monkeypatch) -> None:
    forwarded, sent = _run_bridge(
        monkeypatch,
        [{"type": "websocket.receive", "bytes": _query_start("/etc", request_id=9)}],
    )

    assert forwarded == b"", "越界的 cwd 不能转给 daemon"
    assert len(sent) == 1
    reply = json.loads(sent[0])
    # 信封必须是 protocol.ts 的 RpcResponse，error.code 是字符串枚举 —— 发成
    # JSON-RPC 2.0 的形状客户端不认，会一路等到超时。
    assert reply["type"] == "response"
    assert reply["id"] == 9
    assert reply["error"]["code"] == "INVALID_PARAMS"
    assert "/etc" in reply["error"]["message"]


def test_bridge_rejects_query_start_pointing_at_operator_state(monkeypatch) -> None:
    """state/ 是运行时树（socket / 日志），fs RPC 已经明令拒绝，会话 cwd 同样不许进。"""
    forwarded, sent = _run_bridge(
        monkeypatch,
        [
            {
                "type": "websocket.receive",
                "bytes": _query_start("/data/operators/alice/state/ccmgr", request_id=5),
            }
        ],
    )

    assert forwarded == b""
    assert json.loads(sent[0])["id"] == 5


def main() -> int:
    test_disabled_when_no_bundle()
    test_disabled_when_explicitly_off()
    test_enabled_when_bundle_present_and_unix_sockets()
    test_socket_and_log_paths_scoped_by_operator()
    test_log_path_uses_subsystem_name_with_operator_row()
    test_ensure_daemon_raises_when_disabled()
    test_daemon_env_drops_server_secrets()
    test_daemon_env_off_mode_uses_shared_prefix()
    test_scrub_block_passes_through_when_no_secret_present()
    test_scrub_block_redacts_secret_in_nested_json()
    test_scrub_block_redacts_secret_split_across_reads()
    test_scrub_block_no_secrets_configured_is_passthrough()
    print("CCMGR_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())


def test_protocol_version_matches_cc_mgr_bundle() -> None:
    """Python 侧的 hello 版本必须与 cc-mgr bundle 的 PROTOCOL_VERSION 相等。

    两个数字由同一次镜像构建产出(bundle 烘焙在 deploy/docker/Dockerfile),却各
    写各的字面量。握手是等值校验,对不上就是 INVALID_PROTOCOL_VERSION——而且只在
    重 build 镜像之后才暴露,线上跑着旧 bundle 时完全看不出来。这条守卫把漂移
    提前到提交期。
    """
    import re

    from awb_node.session import ccmgr

    protocol_ts = (
        _SERVER.parent / "client" / "packages" / "maker-cc-manager" / "src" / "protocol.ts"
    )
    assert protocol_ts.is_file(), f"找不到 cc-mgr 协议定义: {protocol_ts}"
    match = re.search(
        r"^export const PROTOCOL_VERSION = (\d+) as const;$",
        protocol_ts.read_text(encoding="utf-8"),
        re.MULTILINE,
    )
    assert match, "protocol.ts 里没找到 PROTOCOL_VERSION —— 声明形状变了就得同步改这条守卫"
    assert ccmgr._PROTOCOL_VERSION == int(match.group(1)), (
        f"ccmgr.py 的 _PROTOCOL_VERSION={ccmgr._PROTOCOL_VERSION} 与 "
        f"protocol.ts 的 PROTOCOL_VERSION={match.group(1)} 不一致；"
        "两边必须同时改,否则重 build 镜像后资源快照握手会失败"
    )
