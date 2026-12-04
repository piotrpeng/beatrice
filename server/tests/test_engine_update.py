from __future__ import annotations

import contextlib
import json
import urllib.error
from unittest.mock import patch
import subprocess
import threading
import time
from pathlib import Path
import os

import pytest

from awb_node.engine_update import EngineRuntimeManager, EngineUpdateError, _version, claude_installation_kind
from awb_node.session.ccmgr import CcMgrHost
from awb_node.session.codex_host import CodexHost
from awb_node.session.spawn_locks import OperatorSpawnLocks
from awb_common.node_ops import NodeOperations, NodeOpsError


def test_version_rejects_shell_path() -> None:
    with pytest.raises(EngineUpdateError, match="invalid engine version"):
        _version("../../bin/sh")


def test_claude_installation_kind_distinguishes_native_and_npm(tmp_path: Path) -> None:
    native = tmp_path / ".local" / "bin" / "claude"
    npm = tmp_path / "lib" / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude"
    native.parent.mkdir(parents=True)
    npm.parent.mkdir(parents=True)
    native.write_text("", encoding="utf-8")
    npm.write_text("", encoding="utf-8")
    assert claude_installation_kind(native) == "native"
    assert claude_installation_kind(npm) == "npm"


def test_native_claude_update_uses_official_updater(tmp_path: Path) -> None:
    binary = tmp_path / ".local" / "bin" / "claude"
    binary.parent.mkdir(parents=True)
    binary.write_text("", encoding="utf-8")
    calls: list[list[str]] = []

    def run(args, **kwargs):  # noqa: ANN001, ANN003
        calls.append(args)
        if args[-1] == "--version":
            return subprocess.CompletedProcess(args, 0, stdout="2.1.314 (Claude Code)", stderr="")
        return subprocess.CompletedProcess(args, 0, stdout="Successfully updated to 2.1.314", stderr="")

    manager = EngineRuntimeManager(tmp_path, claude_binary=binary, command_runner=run)
    result = manager.apply("claude", "2.1.314", takeover=lambda _: {"stopped_daemons": 1})
    assert result["installation"] == "native"
    assert calls == [[str(binary), "--update"], [str(binary), "--version"]]


def test_status_starts_empty(tmp_path: Path) -> None:
    status = EngineRuntimeManager(tmp_path).status()
    assert status["engines"]["claude"].get("current_version") is None
    assert status["engines"]["codex"].get("current_version") is None


def _codex_npm_tarball(tmp_path: Path, *members: str) -> bytes:
    import io
    import tarfile

    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as bundle:
        for member in members:
            data = f"#!/bin/sh\necho {member}\n".encode()
            info = tarfile.TarInfo(member)
            info.size = len(data)
            bundle.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def _npm_manager(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, tarball: bytes, *, integrity: str | None = None):  # noqa: ANN202
    import base64
    import hashlib

    requests: list[str] = []
    digest = integrity or "sha512-" + base64.b64encode(hashlib.sha512(tarball).digest()).decode()

    class Body:
        def __init__(self, data: bytes) -> None:
            self.data = data

        def __enter__(self) -> "Body":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, size: int = -1) -> bytes:
            chunk, self.data = (self.data, b"") if size < 0 else (self.data[:size], self.data[size:])
            return chunk

    def urlopen(request, timeout=None):  # noqa: ANN001
        url = request if isinstance(request, str) else request.full_url
        requests.append(url)
        if url.endswith(".tgz"):
            return Body(tarball)
        return Body(json.dumps({"dist": {"tarball": "https://registry.npmjs.org/@openai/codex/-/codex.tgz", "integrity": digest}}).encode())

    def run(args, **kwargs):  # noqa: ANN001, ANN003
        return subprocess.CompletedProcess(args, 0, stdout="codex-cli 0.9.1", stderr="")

    monkeypatch.setattr("awb_node.engine_update.platform.machine", lambda: "x86_64")
    return EngineRuntimeManager(tmp_path, urlopen=urlopen, command_runner=run), requests


def test_codex_installs_binary_from_npm_platform_package(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    tarball = _codex_npm_tarball(tmp_path, "package/vendor/x86_64-unknown-linux-musl/bin/codex")
    manager, requests = _npm_manager(tmp_path, monkeypatch, tarball)
    staging = tmp_path / "staging"
    staging.mkdir()
    manager._install_codex("0.9.1", staging)
    assert requests[0] == "https://registry.npmjs.org/@openai%2fcodex/0.9.1-linux-x64"
    assert (staging / "release" / "codex").read_bytes().startswith(b"#!/bin/sh")
    assert not (staging / "release" / "codex-code-mode-host").exists()
    assert not any("github" in url for url in requests)


def test_engine_packages_come_from_configured_npm_registry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """内网部署配 AWB_ENGINE_NPM_REGISTRY 指到内网镜像，引擎包从那里下载。"""
    monkeypatch.setenv("AWB_ENGINE_NPM_REGISTRY", "http://npm.internal:4873/")
    tarball = _codex_npm_tarball(tmp_path, "package/vendor/x86_64-unknown-linux-musl/bin/codex")
    manager, requests = _npm_manager(tmp_path, monkeypatch, tarball)
    staging = tmp_path / "staging"
    staging.mkdir()
    manager._install_codex("0.9.1", staging)
    assert requests[0] == "http://npm.internal:4873/@openai%2fcodex/0.9.1-linux-x64"


def test_sessions_are_only_refused_while_switching_not_while_downloading(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """下载可能要好几分钟，这段时间新会话照常能开；只有停旧守护进程、切版本时才拒。"""
    tarball = _codex_npm_tarball(tmp_path, "package/vendor/x86_64-unknown-linux-musl/bin/codex")
    manager, _ = _npm_manager(tmp_path, monkeypatch, tarball)
    gate_while_downloading: list[str | None] = []
    install = manager._install_codex

    def install_and_probe(version: str, staging: Path) -> str:
        gate_while_downloading.append(manager.gate("codex"))
        return install(version, staging)

    monkeypatch.setattr(manager, "_install_codex", install_and_probe)
    gate_while_switching: list[str | None] = []

    def takeover(engine: str) -> dict:
        gate_while_switching.append(manager.gate(engine))
        return {"stopped_daemons": 0}

    result = manager.apply("codex", "0.9.1", takeover=takeover)

    assert result["state"] == "applied"
    assert gate_while_downloading == [None]
    assert gate_while_switching == ["engine_updating"]
    assert manager.gate("codex") is None


def test_codex_installs_code_mode_host_next_to_binary(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """code mode 下的工具调用由同目录的 codex-code-mode-host 执行，漏装则所有工具调用失败。"""
    bin_dir = "package/vendor/x86_64-unknown-linux-musl/bin"
    tarball = _codex_npm_tarball(tmp_path, f"{bin_dir}/codex", f"{bin_dir}/codex-code-mode-host", "package/vendor/x86_64-unknown-linux-musl/codex-resources/zsh/bin/zsh")
    manager, _ = _npm_manager(tmp_path, monkeypatch, tarball)
    staging = tmp_path / "staging"
    staging.mkdir()
    manager._install_codex("0.9.1", staging)
    host = staging / "release" / "codex-code-mode-host"
    assert host.read_bytes().endswith(b"codex-code-mode-host\n")
    assert os.access(host, os.X_OK)
    assert sorted(p.name for p in (staging / "release").iterdir()) == ["codex", "codex-code-mode-host"]


def test_codex_npm_package_integrity_mismatch_rejected(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    tarball = _codex_npm_tarball(tmp_path, "package/vendor/x86_64-unknown-linux-musl/bin/codex")
    manager, _ = _npm_manager(tmp_path, monkeypatch, tarball, integrity="sha512-" + "A" * 88)
    staging = tmp_path / "staging"
    staging.mkdir()
    with pytest.raises(EngineUpdateError, match="integrity mismatch"):
        manager._install_codex("0.9.1", staging)


def test_codex_npm_package_without_binary_rejected(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    manager, _ = _npm_manager(tmp_path, monkeypatch, _codex_npm_tarball(tmp_path, "package/README.md"))
    staging = tmp_path / "staging"
    staging.mkdir()
    with pytest.raises(EngineUpdateError, match="binary missing"):
        manager._install_codex("0.9.1", staging)


def test_install_claude_npm_timeout_fails_closed(tmp_path: Path) -> None:
    """npm install 卡死要能超时失败，而不是无限挂住持有 _update_lock。"""
    import base64
    import hashlib

    tarball = b"placeholder"  # npm install 被打桩，不会真的解包这份 tarball
    digest = "sha512-" + base64.b64encode(hashlib.sha512(tarball).digest()).decode()

    class Body:
        def __init__(self, data: bytes) -> None:
            self.data = data

        def __enter__(self) -> "Body":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, size: int = -1) -> bytes:
            chunk, self.data = (self.data, b"") if size < 0 else (self.data[:size], self.data[size:])
            return chunk

    def urlopen(request, timeout=None):  # noqa: ANN001
        url = request if isinstance(request, str) else request.full_url
        if url.endswith(".tgz"):
            return Body(tarball)
        return Body(json.dumps({"dist": {"tarball": "https://registry.npmjs.org/x.tgz", "integrity": digest}}).encode())

    seen_timeout: list[float | None] = []

    def run(args, **kwargs):  # noqa: ANN001, ANN003
        if args[:2] == ["npm", "install"]:
            seen_timeout.append(kwargs.get("timeout"))
            raise subprocess.TimeoutExpired(cmd=args, timeout=kwargs.get("timeout"))
        return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

    manager = EngineRuntimeManager(tmp_path, urlopen=urlopen, command_runner=run)
    with pytest.raises(EngineUpdateError, match="timed out") as excinfo:
        manager.apply("claude", "2.1.280")
    assert excinfo.value.code == "install_timeout"
    # apply 失败要正常释放锁、结束 drain，进度回到未应用，管理端才能重试。
    assert manager.gate("claude") is None
    assert manager.status()["engines"]["claude"].get("current_version") is None
    assert seen_timeout == [600]


@pytest.mark.skipif(os.name == "nt", reason="Windows symlink privilege is not available in the test runner")
def test_apply_idempotent_without_network(tmp_path: Path) -> None:
    manager = EngineRuntimeManager(tmp_path)

    def fake_install(version: str, staging: Path) -> str:
        binary = staging / "release" / "node_modules" / ".bin" / "claude"
        binary.parent.mkdir(parents=True)
        binary.touch()
        return "a" * 64

    manager._install_claude = fake_install  # type: ignore[method-assign]
    result = manager.apply("claude", "2.1.280")
    assert result["state"] == "applied"
    assert manager.status()["engines"]["claude"]["current_version"] == "2.1.280"
    again = manager.apply("claude", "2.1.280")
    assert again["idempotent"] is True


@pytest.mark.skipif(os.name == "nt", reason="Windows symlink privilege is not available in the test runner")
def test_same_codex_version_reinstalled_when_code_mode_host_missing(tmp_path: Path) -> None:
    """旧安装器只取了 codex；同版本重新下发时要补装，不能按幂等跳过。"""
    manager = EngineRuntimeManager(tmp_path)
    files = [["codex"], ["codex", "codex-code-mode-host"]]

    def install(version: str, staging: Path) -> str:
        release = staging / "release"
        release.mkdir(parents=True)
        for name in files.pop(0):
            (release / name).touch()
        return "a" * 64

    manager._install_codex = install  # type: ignore[method-assign]
    manager.apply("codex", "0.156.1")
    assert manager.incomplete("codex")
    again = manager.apply("codex", "0.156.1")
    assert "idempotent" not in again
    assert not manager.incomplete("codex")
    assert manager.apply("codex", "0.156.1")["idempotent"] is True


@pytest.mark.skipif(os.name == "nt", reason="Windows symlink privilege is not available in the test runner")
def test_takeover_happens_after_validation(tmp_path: Path) -> None:
    manager = EngineRuntimeManager(tmp_path)
    events: list[str] = []

    def install(version: str, staging: Path) -> str:
        events.append("verified")
        binary = staging / "release" / "codex"
        binary.parent.mkdir(parents=True)
        binary.touch()
        return "a" * 64

    manager._install_codex = install  # type: ignore[method-assign]

    def takeover(engine: str) -> dict[str, int]:
        assert engine == "codex"
        assert manager.gate(engine) == "engine_updating"
        events.append("stopped")
        return {"stopped_daemons": 2}

    def activate(engine: str, binary: Path) -> None:
        assert binary.exists()
        events.append("activated")

    result = manager.apply("codex", "0.156.1", takeover=takeover, activate=activate)
    assert events == ["verified", "stopped", "activated"]
    assert result["state"] == "applied"
    assert result["stopped_daemons"] == 2
    assert manager.gate("codex") is None
    assert manager.status()["engines"]["codex"]["current_version"] == "0.156.1"


@pytest.mark.skipif(os.name == "nt", reason="Windows symlink privilege is not available in the test runner")
def test_verification_failure_never_stops_daemon(tmp_path: Path) -> None:
    manager = EngineRuntimeManager(tmp_path)

    def fail_install(version: str, staging: Path) -> str:
        raise EngineUpdateError("invalid package", "verify_failed")

    manager._install_claude = fail_install  # type: ignore[method-assign]
    stopped: list[str] = []
    with pytest.raises(EngineUpdateError, match="invalid package"):
        manager.apply("claude", "2.1.280", takeover=lambda engine: stopped.append(engine) or {})
    assert stopped == []
    assert manager.gate("claude") is None


@pytest.mark.skipif(os.name == "nt", reason="Windows symlink privilege is not available in the test runner")
def test_rollback_stops_daemon_and_activates_previous(tmp_path: Path) -> None:
    manager = EngineRuntimeManager(tmp_path)
    def install(version: str, staging: Path) -> str:
        binary = staging / "release" / "codex"
        binary.parent.mkdir(parents=True)
        binary.touch()
        return "a" * 64
    manager._install_codex = install  # type: ignore[method-assign]
    manager.apply("codex", "0.145.0")
    manager.apply("codex", "0.156.1")
    events: list[str] = []
    result = manager.rollback(
        "codex",
        takeover=lambda engine: events.append("stopped") or {"stopped_daemons": 1},
        activate=lambda engine, binary: events.append(binary.resolve().as_posix()),
    )
    assert result["version"] == "0.145.0"
    assert events[0] == "stopped"
    assert "0.145.0" in events[1]


@pytest.mark.skipif(os.name == "nt", reason="Windows symlink privilege is not available in the test runner")
def test_failed_takeover_keeps_current_version(tmp_path: Path) -> None:
    manager = EngineRuntimeManager(tmp_path)

    def install(version: str, staging: Path) -> str:
        binary = staging / "release" / "codex"
        binary.parent.mkdir(parents=True)
        binary.touch()
        return "a" * 64

    manager._install_codex = install  # type: ignore[method-assign]
    manager.apply("codex", "0.145.0")

    def cannot_stop(engine: str) -> dict[str, int]:
        raise EngineUpdateError("daemon still listening", "engine_takeover_failed")

    with pytest.raises(EngineUpdateError, match="daemon still listening"):
        manager.apply("codex", "0.156.1", takeover=cannot_stop)
    assert manager.status()["engines"]["codex"]["current_version"] == "0.145.0"
    assert manager.gate("codex") is None


def test_node_ops_stops_only_selected_engine() -> None:
    class Host:
        def __init__(self) -> None:
            self.calls = 0

        def stop_for_update(self, operators: list[object]) -> int:
            self.calls += 1
            assert len(operators) == 1
            return 1

    class Store:
        def list_operators(self) -> list[object]:
            return [object()]

    claude, codex = Host(), Host()
    ops = object.__new__(NodeOperations)
    ops.store = Store()
    ops.ccmgr = claude
    ops.codex = codex
    assert ops._stop_engine_for_update("codex") == {"stopped_daemons": 1}
    assert claude.calls == 0
    assert codex.calls == 1


def test_explicit_binary_override_blocks_update() -> None:
    ops = object.__new__(NodeOperations)
    ops.engine_updates = object()
    ops.explicit_engine_binaries = {"claude"}
    ops._engine_progress = {}
    with pytest.raises(ValueError, match="explicitly managed"):
        ops.engine_update_apply({"engine": "claude", "version": "2.1.280"})


@pytest.mark.skipif(os.name == "nt", reason="Windows symlink privilege is not available in the test runner")
def test_existing_version_takeover_runs_once(tmp_path: Path) -> None:
    manager = EngineRuntimeManager(tmp_path)

    def install(version: str, staging: Path) -> str:
        binary = staging / "release" / "codex"
        binary.parent.mkdir(parents=True)
        binary.touch()
        (binary.parent / "codex-code-mode-host").touch()
        return "a" * 64

    manager._install_codex = install  # type: ignore[method-assign]
    manager.apply("codex", "0.145.0")
    manager._state["engines"]["codex"].pop("takeover_complete")
    manager._save_state()
    calls: list[str] = []
    first = manager.apply(
        "codex", "0.145.0",
        takeover=lambda engine: calls.append("stopped") or {"stopped_daemons": 1},
        activate=lambda engine, binary: calls.append("activated"),
    )
    second = manager.apply("codex", "0.145.0", takeover=lambda engine: calls.append("again") or {})
    assert first["state"] == "applied"
    assert second["idempotent"] is True
    assert calls == ["stopped", "activated"]


@pytest.mark.parametrize("host_type", [CcMgrHost, CodexHost])
def test_takeover_stops_untracked_daemon(host_type: type, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    class Operator:
        id = "op_1"

    host = object.__new__(host_type)
    host._spawn_locks = OperatorSpawnLocks()
    host._procs = {}
    host._scopes = {}
    host._op_refs = {}
    alive = {"value": True}
    signals: list[object] = []
    monkeypatch.setattr(host, "socket_path", lambda *_: tmp_path / "daemon.sock")
    monkeypatch.setattr(host, "_daemon_socket_alive", lambda *_: alive["value"])
    if host_type is CodexHost:  # codex 连平台侧目录里的真 socket，不经 socket_path
        monkeypatch.setattr(host, "control_socket", lambda *_: tmp_path / "daemon.sock")

    def kill(*args: object, **kwargs: object) -> None:
        signals.append(kwargs.get("sig", "term"))
        alive["value"] = False

    monkeypatch.setattr(host, "_kill_stale_daemons", kill)
    assert host.stop_for_update([Operator()]) == 1
    assert signals == ["term"]
    assert alive["value"] is False


class _Response:
    def __init__(self, value: dict) -> None:
        self.value = value

    def __enter__(self) -> "_Response":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def read(self) -> bytes:
        import json
        return json.dumps(self.value).encode()



class _Response:
    def __init__(self, payload: dict) -> None:
        self.payload = payload

    def __enter__(self) -> "_Response":
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def read(self) -> bytes:
        return json.dumps(self.payload).encode()


@contextlib.contextmanager
def _control_plane(tmp_path: Path, urlopen):  # noqa: ANN001, ANN202
    from fastapi.testclient import TestClient

    from awb_common.config import Settings
    from awb_cp.app import create_control_plane_app
    from test_control_plane import sqlite_control_store

    settings = Settings(role="control-plane", data_dir=tmp_path, admin_token="admin-test", control_signing_key_path=tmp_path / "signing.key")
    with patch("awb_cp.control_store.ControlStore", return_value=sqlite_control_store()), patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen):
        app = create_control_plane_app(settings)
        client = TestClient(app)

        def rpc(method: str, params: dict | None = None) -> dict:
            response = client.post("/rpc", headers={"Authorization": "Bearer admin-test"}, json={"method": method, "params": params or {}})
            assert response.status_code == 200, response.text
            return response.json()["result"]

        yield rpc, app.state.control_plane


def test_control_plane_check_returns_latest_versions(tmp_path: Path) -> None:
    def urlopen(request, timeout=None):  # noqa: ANN001
        return _Response({"latest": "2.3.4" if "claude-code" in request.full_url else "0.9.1"})

    with _control_plane(tmp_path, urlopen) as (rpc, _):
        result = rpc("admin_engine_update_check")
    assert result["versions"] == {"claude": "2.3.4", "codex": "0.9.1"}
    assert result["checked_at"]


def test_control_plane_check_reuses_latest_versions_until_forced(tmp_path: Path) -> None:
    calls: list[str] = []

    def urlopen(request, timeout=None):  # noqa: ANN001
        calls.append(request.full_url)
        return _Response({"latest": f"{len(calls)}.0.0"})

    with _control_plane(tmp_path, urlopen) as (rpc, _):
        first = rpc("admin_engine_update_check")
        assert rpc("admin_engine_update_check") == first
        assert len(calls) == 2
        time.sleep(1.1)  # checked_at 精确到秒
        forced = rpc("admin_engine_update_check", {"force": True})
    assert len(calls) == 4
    assert forced["versions"] != first["versions"]
    assert forced["checked_at"] != first["checked_at"]


def test_control_plane_node_versions_probe_online_nodes_only(tmp_path: Path) -> None:
    calls: list[str] = []

    def urlopen(request, timeout=None):  # noqa: ANN001
        calls.append(request.full_url)
        if "node-down" in request.full_url:
            raise urllib.error.URLError("refused")
        if "node-bad" in request.full_url:
            import io
            raise urllib.error.HTTPError(request.full_url, 400, "Bad Request", {}, io.BytesIO(b'{"error": "download failed: timed out", "code": "download_failed"}'))
        return _Response({"result": {"engines": {}, "running_versions": {"claude": "2.1.3", "codex": "0.8.0"}}})

    with _control_plane(tmp_path, urlopen) as (rpc, service):
        nodes = {}
        for name in ("node-a", "node-down", "node-bad", "node-off"):
            created = service.create_node(name=name, public_url=f"https://{name}.example")
            if name != "node-off":
                service.heartbeat_node(node_id=created["node"]["id"], credential=created["credential"], metadata={})
            nodes[name] = created["node"]["id"]
        result = rpc("admin_engine_node_versions")["nodes"]
    assert result[nodes["node-a"]] == {"claude": "2.1.3", "codex": "0.8.0"}
    assert "unavailable" in result[nodes["node-down"]]["error"]
    assert result[nodes["node-bad"]]["error"] == "execution node returned HTTP 400: download failed: timed out"
    assert nodes["node-off"] not in result
    assert not any("node-off" in url for url in calls)


def test_node_status_reports_running_versions(monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_common.engine import models

    class Updates:
        def status(self) -> dict:
            return {"engines": {}}

    monkeypatch.setattr(models, "_claude_code_version", lambda: "2.1.3")
    monkeypatch.setattr(models, "_codex_version", lambda: None)
    ops = object.__new__(NodeOperations)
    ops.engine_updates = Updates()
    assert ops.engine_update_status({})["running_versions"] == {"claude": "2.1.3", "codex": None}


def test_apply_skips_when_running_version_is_target(monkeypatch: pytest.MonkeyPatch) -> None:
    class Updates:
        def incomplete(self, engine: str) -> bool:
            return False

        def apply(self, *args: object, **kwargs: object) -> dict:
            raise AssertionError("already on target, must not reinstall or stop daemons")

    monkeypatch.setattr(NodeOperations, "_running_engine_versions", staticmethod(lambda: {"claude": "2.1.3", "codex": "0.8.0"}))
    ops = object.__new__(NodeOperations)
    ops.engine_updates = Updates()
    ops.explicit_engine_binaries = set()
    ops._engine_progress = {}
    assert ops.engine_update_apply({"engine": "codex", "version": "0.8.0"})["idempotent"] is True
    with pytest.raises(NodeOpsError, match="must not reinstall"):
        ops.engine_update_apply({"engine": "claude", "version": "2.1.4"})


def test_apply_reinstalls_running_codex_missing_code_mode_host(monkeypatch: pytest.MonkeyPatch) -> None:
    applied: list[str] = []

    class Updates:
        def incomplete(self, engine: str) -> bool:
            return engine == "codex"

        def apply(self, engine: str, version: str, **kwargs: object) -> dict:
            applied.append(f"{engine}@{version}")
            return {"ok": True, "state": "applied"}

    monkeypatch.setattr(NodeOperations, "_running_engine_versions", staticmethod(lambda: {"claude": "2.1.3", "codex": "0.8.0"}))
    ops = object.__new__(NodeOperations)
    ops.engine_updates = Updates()
    ops.explicit_engine_binaries = set()
    ops._engine_progress = {}
    ops.engine_update_apply({"engine": "codex", "version": "0.8.0"})
    assert applied == ["codex@0.8.0"]


def _progress_ops(monkeypatch: pytest.MonkeyPatch, updates: object) -> NodeOperations:
    monkeypatch.setattr(NodeOperations, "_running_engine_versions", staticmethod(lambda: {"claude": "2.1.3", "codex": "0.8.0"}))
    ops = object.__new__(NodeOperations)
    ops.engine_updates = updates
    ops.explicit_engine_binaries = set()
    ops._engine_progress = {}
    ops._stop_engine_for_update = lambda engine: {"stopped_daemons": 0}  # type: ignore[method-assign]
    ops._activate_engine_binary = lambda engine, binary: None  # type: ignore[method-assign]
    return ops


def test_node_reports_update_progress_through_takeover(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []

    class Updates:
        def apply(self, engine: str, version: str, *, task_id: str, takeover, activate, progress) -> dict:  # noqa: ANN001
            seen.append(ops.engine_update_progress()[engine]["state"])
            progress(stage="downloading", downloaded_bytes=5, total_bytes=10, registry="https://r.example")
            seen.append(ops.engine_update_progress()[engine]["downloaded_bytes"])
            takeover(engine)
            seen.append(ops.engine_update_progress()[engine]["state"])
            return {"ok": True, "state": "applied"}

    ops = _progress_ops(monkeypatch, Updates())
    ops.engine_update_apply({"engine": "codex", "version": "0.9.1", "task_id": "3:codex"})
    assert seen == ["downloading", 5, "takeover"]
    done = ops.engine_update_progress()["codex"]
    assert {key: done[key] for key in ("task_id", "target_version", "state", "error", "stage", "total_bytes", "registry")} == {
        "task_id": "3:codex", "target_version": "0.9.1", "state": "applied", "error": None,
        "stage": "done", "total_bytes": 10, "registry": "https://r.example",
    }
    assert done["started_at"] <= done["updated_at"]


def test_node_reports_update_failure_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    class Updates:
        def apply(self, *args: object, **kwargs: object) -> dict:
            raise EngineUpdateError("download failed: timed out", "download_failed")

    ops = _progress_ops(monkeypatch, Updates())
    with pytest.raises(NodeOpsError):
        ops.engine_update_apply({"engine": "claude", "version": "2.1.4", "task_id": "3:claude"})
    progress = ops.engine_update_progress()["claude"]
    assert progress["state"] == "failed"
    assert progress["error"] == "download failed: timed out"
    assert progress["error_code"] == "download_failed"
    assert progress["retry_at"] - progress["updated_at"] == 5 * 60, "网络类失败告诉管理端节点多久后自动重试"


def test_override_failure_has_no_retry_time(monkeypatch: pytest.MonkeyPatch) -> None:
    ops = _progress_ops(monkeypatch, object())
    ops.explicit_engine_binaries = {"claude"}
    with pytest.raises(NodeOpsError):
        ops.engine_update_apply({"engine": "claude", "version": "2.1.4", "task_id": "3:claude"})
    progress = ops.engine_update_progress()["claude"]
    assert progress["error_code"] == "engine_binary_overridden" and "retry_at" not in progress


def test_heartbeat_carries_engine_update_progress() -> None:
    import asyncio
    from types import SimpleNamespace

    from awb_node.agent import NodeAgent

    sent: list[dict] = []
    settings = SimpleNamespace(node_id="node-a", node_name="node-a", node_public_url="https://node-a.example", control_plane_url="https://control.example", node_credential="credential")
    agent = NodeAgent(
        settings, snapshot=lambda: {},
        engine_update_progress=lambda: {"codex": {"task_id": "3:codex", "state": "downloading"}},
        transport=lambda url, payload, credential: sent.append(payload) or {"result": {}},
    )
    asyncio.run(agent.heartbeat_once())
    assert sent[0]["metadata"]["engine_update"] == {"codex": {"task_id": "3:codex", "state": "downloading"}}


def test_control_plane_update_progress_comes_from_node_heartbeats(tmp_path: Path) -> None:
    node_calls: list[str] = []

    def urlopen(request, timeout=None):  # noqa: ANN001
        if "registry.npmjs.org" not in request.full_url:
            node_calls.append(request.full_url)
        return _Response({"latest": "2.3.4" if "claude-code" in request.full_url else "0.9.1"})

    with _control_plane(tmp_path, urlopen) as (rpc, service):
        ids = {}
        for name in ("node-a", "node-b", "node-off"):
            created = service.create_node(name=name, public_url=f"https://{name}.example")
            ids[name] = (created["node"]["id"], created["credential"])
            if name != "node-off":
                service.heartbeat_node(node_id=ids[name][0], credential=ids[name][1], metadata={})
        started = rpc("admin_engine_update_start")
        generation = started["generation"]
        assert node_calls == []
        assert started["nodes"][ids["node-a"][0]]["codex"]["state"] == "pending"
        assert started["nodes"][ids["node-off"][0]]["codex"]["state"] == "offline"

        service.heartbeat_node(node_id=ids["node-a"][0], credential=ids["node-a"][1], metadata={"engine_update": {
            "claude": {"task_id": f"{generation}:claude", "state": "applied", "error": None},
            "codex": {"task_id": f"{generation}:codex", "state": "failed", "error": "download failed: timed out"},
        }})
        service.heartbeat_node(node_id=ids["node-b"][0], credential=ids["node-b"][1], metadata={"engine_update": {
            "codex": {"task_id": f"{generation - 1}:codex", "state": "applied", "error": None},
        }})
        status = rpc("admin_engine_update_status")
    node_a, node_b = status["nodes"][ids["node-a"][0]], status["nodes"][ids["node-b"][0]]
    assert node_a["claude"]["state"] == "applied"
    assert node_a["codex"] == {"task_id": f"{generation}:codex", "state": "failed", "error": "download failed: timed out", "target_version": "0.9.1"}
    assert node_b["codex"]["state"] == "pending", "上一轮的进度不能算作这一轮已完成"
    assert node_calls == []


def test_download_trickle_hits_total_deadline(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """连接不断、只是一点点往回滴数据时，单次读的 socket 超时永远不触发；必须有总时限。"""
    clock = [0.0]

    class Trickle:
        def __enter__(self) -> "Trickle":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read1(self, size: int = -1) -> bytes:
            clock[0] += 60  # 每分钟只到一小块
            return b"x" if clock[0] < 24 * 3600 else b""

        read = read1

    import time

    monkeypatch.setattr(time, "monotonic", lambda: clock[0])
    manager = EngineRuntimeManager(tmp_path, urlopen=lambda request, timeout=None: Trickle())
    with pytest.raises(EngineUpdateError) as caught:
        manager._download("https://registry.npmjs.org/x.tgz", tmp_path / "x.tgz")
    assert caught.value.code == "download_timeout"
    assert clock[0] <= 11 * 60, "应在总时限到点后立即放弃，而不是等数据流完"


def test_node_restart_reapplies_current_target_for_both_engines(tmp_path: Path) -> None:
    """节点进程重启后没有内存里的进度，报到时拿到的目标版本要按当前 generation 重新执行。"""
    import asyncio
    from types import SimpleNamespace

    from awb_node.agent import NodeAgent

    applied: list[dict] = []
    desired = {"result": {"node": {"id": "node-b"}, "engine_update": {"generation": 7, "targets": {"claude": "2.1.4", "codex": "0.9.1"}}}}
    settings = SimpleNamespace(node_id="node-b", node_name="node-b", node_public_url="https://node-b.example", control_plane_url="https://control.example", node_credential="credential")

    async def run() -> None:
        agent = NodeAgent(settings, snapshot=lambda: {}, apply_engine_update=applied.append, transport=lambda url, payload, credential: desired)
        await agent.register_once()
        await agent.heartbeat_once()
        await asyncio.sleep(0.05)

    asyncio.run(run())
    assert sorted(item["task_id"] for item in applied) == ["7:claude", "7:codex"], "同一进程内同一轮只执行一次"

    staging = tmp_path / "engine-runtimes" / "staging" / "codex-0.9.1-leftover"
    staging.mkdir(parents=True)
    EngineRuntimeManager(tmp_path)
    assert not staging.exists(), "上一个进程中途被停留下的半截下载要在启动时清掉"


def _started_long_ago(service, minutes: int) -> None:  # noqa: ANN001
    from datetime import datetime, timedelta, timezone

    state = service.store.get_platform_setting("engine.update")
    state["started_at"] = (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat().replace("+00:00", "Z")
    service.store.set_platform_setting("engine.update", state, updated_by="test")


def test_control_plane_times_out_update_without_progress(tmp_path: Path) -> None:
    def urlopen(request, timeout=None):  # noqa: ANN001
        if "registry.npmjs.org" in request.full_url:
            return _Response({"latest": "2.3.4" if "claude-code" in request.full_url else "0.9.1"})
        return _Response({"result": {"ok": True}})

    with _control_plane(tmp_path, urlopen) as (rpc, service):
        created = service.create_node(name="node-b", public_url="https://node-b.example")
        node_id, credential = created["node"]["id"], created["credential"]
        service.heartbeat_node(node_id=node_id, credential=credential, metadata={})
        generation = rpc("admin_engine_update_start")["generation"]
        service.heartbeat_node(node_id=node_id, credential=credential, metadata={"engine_update": {
            "codex": {"task_id": f"{generation}:codex", "state": "downloading", "error": None},
        }})

        # 时限内：仍在进行，回滚照旧被拒。
        _started_long_ago(service, 30)
        assert rpc("admin_engine_update_status")["nodes"][node_id]["codex"]["state"] == "downloading"
        with pytest.raises(AssertionError, match="still running"):
            rpc("admin_engine_update_rollback", {"engine": "codex"})

        # 超过时限：节点报的 downloading、以及从没领到任务的 pending 都判失败并带原因。
        _started_long_ago(service, 61)
        entries = rpc("admin_engine_update_status")["nodes"][node_id]
        for engine in ("claude", "codex"):
            assert entries[engine]["state"] == "failed", entries
            assert "60" in entries[engine]["error"]

        # 节点事后真的装好了，以节点的终态为准。
        service.heartbeat_node(node_id=node_id, credential=credential, metadata={"engine_update": {
            "codex": {"task_id": f"{generation}:codex", "state": "applied", "error": None},
        }})
        assert rpc("admin_engine_update_status")["nodes"][node_id]["codex"]["state"] == "applied"

        # 判失败后回滚、重新发起都重新可用。
        _started_long_ago(service, 61)
        rolled = rpc("admin_engine_update_rollback", {"engine": "claude"})
        assert "claude" not in rolled["targets"]
        assert rolled["nodes"][node_id]["codex"]["state"] == "pending", "回滚开了新一轮，计时从这一轮重新算"


def test_control_plane_scopes_update_to_chosen_engine_and_nodes(tmp_path: Path) -> None:
    calls: list[str] = []

    def urlopen(request, timeout=None):  # noqa: ANN001
        if "registry.npmjs.org" in request.full_url:
            return _Response({"latest": "2.3.4" if "claude-code" in request.full_url else "0.9.1"})
        calls.append(request.full_url)
        return _Response({"result": {"ok": True}})

    with _control_plane(tmp_path, urlopen) as (rpc, service):
        ids = {}
        for name in ("node-a", "node-b"):
            created = service.create_node(name=name, public_url=f"https://{name}.example")
            ids[name] = (created["node"]["id"], created["credential"])
            service.heartbeat_node(node_id=ids[name][0], credential=ids[name][1], metadata={})
        node_a, node_b = ids["node-a"][0], ids["node-b"][0]

        with pytest.raises(AssertionError, match="unknown node"):
            rpc("admin_engine_update_start", {"engines": ["codex"], "node_ids": ["node-nope"]})
        with pytest.raises(AssertionError, match="engines must be"):
            rpc("admin_engine_update_start", {"engines": ["gemini"]})

        started = rpc("admin_engine_update_start", {"engines": ["codex"], "node_ids": [node_a]})
        generation = started["generation"]
        assert started["targets"] == {"codex": "0.9.1"}
        assert list(started["nodes"][node_a]) == ["codex"]
        assert started["nodes"][node_b] == {}, "范围外的节点不显示待更新"

        def desired(name: str) -> dict:
            return service.heartbeat_node(node_id=ids[name][0], credential=ids[name][1], metadata={})["engine_update"]

        assert desired("node-a") == {**desired("node-a"), "targets": {"codex": "0.9.1"}}
        assert desired("node-b")["targets"] == {}
        assert "scope" not in desired("node-a")

        with pytest.raises(AssertionError, match="still running"):
            rpc("admin_engine_update_start")

        service.heartbeat_node(node_id=node_a, credential=ids["node-a"][1], metadata={"engine_update": {
            "codex": {"task_id": f"{generation}:codex", "state": "applied", "error": None},
        }})
        everything = rpc("admin_engine_update_start")
        assert everything["targets"] == {"claude": "2.3.4", "codex": "0.9.1"}
        assert "scope" not in everything
        assert desired("node-b")["targets"] == {"claude": "2.3.4", "codex": "0.9.1"}


def test_control_plane_rolls_back_only_chosen_nodes(tmp_path: Path) -> None:
    calls: list[str] = []

    def urlopen(request, timeout=None):  # noqa: ANN001
        if "registry.npmjs.org" in request.full_url:
            return _Response({"latest": "2.3.4" if "claude-code" in request.full_url else "0.9.1"})
        calls.append(request.full_url)
        return _Response({"result": {"ok": True}})

    with _control_plane(tmp_path, urlopen) as (rpc, service):
        ids = {}
        for name in ("node-a", "node-b"):
            created = service.create_node(name=name, public_url=f"https://{name}.example")
            ids[name] = (created["node"]["id"], created["credential"])
            service.heartbeat_node(node_id=ids[name][0], credential=ids[name][1], metadata={})
        rolled = rpc("admin_engine_update_rollback", {"engine": "claude", "node_ids": [ids["node-b"][0]]})
        assert "claude" not in rolled["targets"]
        assert [url for url in calls if "node-a" in url] == []
        assert [url for url in calls if "node-b" in url], calls
        with pytest.raises(AssertionError, match="unknown node"):
            rpc("admin_engine_update_rollback", {"engine": "claude", "node_ids": ["node-nope"]})


def _claude_manager(tmp_path: Path, *, unreachable: tuple[str, ...] = ()):  # noqa: ANN202
    """npm 源按前缀可达/不可达；返回 (manager, 访问过的 url, npm install 的参数)。"""
    import base64
    import hashlib

    tarball = b"placeholder"
    digest = "sha512-" + base64.b64encode(hashlib.sha512(tarball).digest()).decode()
    requests: list[str] = []
    installs: list[list[str]] = []

    class Body:
        def __init__(self, data: bytes) -> None:
            self.data = data

        def __enter__(self) -> "Body":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, size: int = -1) -> bytes:
            chunk, self.data = (self.data, b"") if size < 0 else (self.data[:size], self.data[size:])
            return chunk

    def urlopen(request, timeout=None):  # noqa: ANN001
        url = request if isinstance(request, str) else request.full_url
        requests.append(url)
        if url.startswith(unreachable):
            raise TimeoutError("The read operation timed out")
        if url.endswith(".tgz"):
            return Body(tarball)
        host = url.split("/@")[0]
        return Body(json.dumps({"dist": {"tarball": f"{host}/x.tgz", "integrity": digest}}).encode())

    def run(args, **kwargs):  # noqa: ANN001, ANN003
        if args[:2] == ["npm", "install"]:
            installs.append(list(args))
            raise subprocess.TimeoutExpired(cmd=args, timeout=1)
        return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

    return EngineRuntimeManager(tmp_path, urlopen=urlopen, command_runner=run), requests, installs


def test_npm_falls_back_to_mirror_when_official_registry_unreachable(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AWB_ENGINE_NPM_REGISTRY", raising=False)
    manager, requests, installs = _claude_manager(tmp_path, unreachable=("https://registry.npmjs.org",))
    with pytest.raises(EngineUpdateError) as excinfo:
        manager.apply("claude", "2.1.280")
    assert excinfo.value.code == "install_timeout", "元数据和 tgz 都从镜像取到了，只是桩里的 npm install 超时"
    assert requests[0].startswith("https://registry.npmjs.org/") and requests[1].startswith("https://registry.npmmirror.com/")
    assert installs[0][installs[0].index("--registry") + 1] == "https://registry.npmmirror.com", "npm 拉依赖要走取到元数据的同一个源"


def test_configured_registry_is_used_alone_and_passed_to_npm_install(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AWB_ENGINE_NPM_REGISTRY", "http://npm.internal:4873/")
    manager, requests, installs = _claude_manager(tmp_path)
    with pytest.raises(EngineUpdateError):
        manager.apply("claude", "2.1.280")
    assert all(url.startswith("http://npm.internal:4873/") for url in requests)
    assert installs[0][installs[0].index("--registry") + 1] == "http://npm.internal:4873"

    manager, requests, _ = _claude_manager(tmp_path / "down", unreachable=("http://npm.internal:4873",))
    with pytest.raises(EngineUpdateError, match="metadata unavailable") as excinfo:
        manager.apply("claude", "2.1.280")
    assert excinfo.value.code == "resolve_failed"
    assert len(requests) == 1, "管理员指定了源就不偷偷换别的源"


def test_all_registries_unreachable_reports_every_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AWB_ENGINE_NPM_REGISTRY", raising=False)
    manager, _, _ = _claude_manager(tmp_path, unreachable=("https://",))
    with pytest.raises(EngineUpdateError) as excinfo:
        manager.apply("claude", "2.1.280")
    assert "registry.npmjs.org" in str(excinfo.value) and "registry.npmmirror.com" in str(excinfo.value)


def test_default_engine_binary_names_are_not_explicit_overrides() -> None:
    from awb_node.engine_update import explicit_engine_binaries

    assert explicit_engine_binaries({}) == set()
    assert explicit_engine_binaries({"AWB_CLAUDE_BIN": "claude", "AWB_CODEX_BIN": "/opt/awb/codex/packages/standalone/current/codex"}) == set()
    assert explicit_engine_binaries({"AWB_CLAUDE_BIN": "/usr/local/bin/claude-pinned"}) == {"claude"}
    assert explicit_engine_binaries({"AWB_CODEX_BIN": "/srv/codex"}) == {"codex"}


def test_network_failure_is_retried_later_but_override_failure_is_not(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio
    from types import SimpleNamespace

    from awb_common import node_ops
    from awb_node.agent import NodeAgent

    monkeypatch.setattr(node_ops, "ENGINE_UPDATE_RETRY_SEC", 0.05)
    attempts: list[str] = []

    def apply(payload: dict) -> None:
        attempts.append(payload["engine"])
        if payload["engine"] == "claude":
            raise NodeOpsError("engine binary is explicitly managed on this node", "engine_binary_overridden")
        raise NodeOpsError("metadata unavailable", "resolve_failed")

    desired = {"result": {"node": {"id": "n"}, "engine_update": {"generation": 3, "targets": {"claude": "2.1.4", "codex": "0.9.1"}}}}
    settings = SimpleNamespace(node_id="n", node_name="n", node_public_url="https://n.example", control_plane_url="https://cp.example", node_credential="c")

    async def run() -> None:
        agent = NodeAgent(settings, snapshot=lambda: {}, apply_engine_update=apply, transport=lambda url, payload, credential: desired)
        await agent.register_once()
        await asyncio.sleep(0.2)
        await agent.heartbeat_once()
        await asyncio.sleep(0.2)

    asyncio.run(run())
    assert attempts.count("claude") == 1, "手工指定二进制重试也不会好，同一轮只试一次"
    assert attempts.count("codex") >= 2, "下载 / 解析失败过一阵要自动再试"


def test_manager_reports_stages_and_download_bytes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    tarball = _codex_npm_tarball(tmp_path, "package/vendor/x86_64-unknown-linux-musl/bin/codex")
    manager, _ = _npm_manager(tmp_path, monkeypatch, tarball)
    seen: list[dict] = []
    manager.apply("codex", "0.9.1", progress=lambda **fields: seen.append(fields))
    stages = [item["stage"] for item in seen if "stage" in item]
    assert stages[0] == "queued"
    assert stages[1:5] == ["resolving", "resolving", "downloading", "extracting"], stages
    assert "verifying" in stages
    assert any(item.get("downloaded_bytes") == len(tarball) for item in seen)
    assert any(item.get("registry") == "https://registry.npmjs.org" for item in seen)
