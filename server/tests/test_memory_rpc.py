from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from unittest import mock

import pytest

from awb_common.config import Settings
from awb_common.store.types import Operator
from awb_node.tools import memory as memmod


def _operator(root: Path) -> Operator:
    personal = root / "alice"
    return Operator(
        id="op_alice",
        name="alice",
        display_name="Alice",
        personal_root=str(personal),
        created_at="2026-01-01T00:00:00+00:00",
        active=True,
        unix_user="awb_alice",
        unix_uid=30001,
        unix_gid=30001,
        home_dir=str(personal / "home"),
        credential_mode="inherit",
        lifecycle="active",
        created_unix=True,
    )


def _fake_spawn(script: str, calls: list[dict]):
    """Stand-in for spawn_as_operator: records the call, runs ``script`` as the CLI."""

    def spawn(settings, op, cmd, **kwargs):
        calls.append({"cmd": cmd, **kwargs})
        return subprocess.Popen(
            [sys.executable, "-c", script],
            stdin=kwargs["stdin"],
            stdout=kwargs["stdout"],
            stderr=kwargs["stderr"],
        )

    return spawn


ECHO = (
    "import json,sys; req=json.load(sys.stdin); "
    "print(json.dumps({'ok': True, 'data': {'echo': req}}))"
)


@pytest.fixture
def env(tmp_path):
    bundle = tmp_path / "kwork-memory.cjs"
    bundle.write_text("// stub", encoding="utf-8")
    op = _operator(tmp_path)
    with mock.patch.object(memmod, "ensure_os_tree"):
        yield Settings(data_dir=tmp_path), op, bundle


def test_runs_bundle_cli_as_operator_with_state_mounted(env) -> None:
    settings, op, bundle = env
    calls: list[dict] = []
    data = memmod.run_memory_cli(
        settings, op, {"op": "index", "scope": "ssh:awb:awb://ws"}, bundle=bundle, spawn=_fake_spawn(ECHO, calls)
    )
    assert data == {"echo": {"op": "index", "scope": "ssh:awb:awb://ws"}}
    (call,) = calls
    assert call["cmd"][-2:] == [str(bundle), "--cli"]
    # state/ 只在 agent 档的沙箱里挂载
    assert call["include_agent_tools"] is True
    assert call["new_session"] is False
    assert call["env"]["HOME"] == op.home_dir
    assert not any(k.startswith(("ANTHROPIC_", "AWB_", "CLAUDE_")) for k in call["env"])


def test_rejects_unknown_op_without_spawning(env) -> None:
    settings, op, bundle = env
    calls: list[dict] = []
    with pytest.raises(memmod.MemoryCliError) as e:
        memmod.run_memory_cli(settings, op, {"op": "rm -rf"}, bundle=bundle, spawn=_fake_spawn(ECHO, calls))
    assert e.value.code == "bad_params"
    assert calls == []


def test_cli_error_keeps_its_code(env) -> None:
    settings, op, bundle = env
    script = "import json; print(json.dumps({'ok': False, 'code': 'memory_not-ready', 'message': 'nope'}))"
    with pytest.raises(memmod.MemoryCliError) as e:
        memmod.run_memory_cli(settings, op, {"op": "reset"}, bundle=bundle, spawn=_fake_spawn(script, []))
    assert (e.value.code, e.value.message) == ("memory_not-ready", "nope")


def test_garbage_output_is_a_failure_not_a_crash(env) -> None:
    settings, op, bundle = env
    script = "import sys; sys.stderr.write('boom'); print('not json')"
    with pytest.raises(memmod.MemoryCliError) as e:
        memmod.run_memory_cli(settings, op, {"op": "export"}, bundle=bundle, spawn=_fake_spawn(script, []))
    assert e.value.code == "memory_failed"


def test_missing_bundle(env, tmp_path) -> None:
    settings, op, _ = env
    with pytest.raises(memmod.MemoryCliError) as e:
        memmod.run_memory_cli(settings, op, {"op": "export"}, bundle=tmp_path / "nope.cjs", spawn=_fake_spawn(ECHO, []))
    assert e.value.code == "memory_bundle_missing"


def test_rpc_maps_errors(env) -> None:
    from awb_common.auth import AuthContext
    from awb_node.rpc import RpcError, RpcRouter

    settings, op, _ = env
    handler = RpcRouter.__new__(RpcRouter)
    handler.settings = settings
    ctx = AuthContext(kind="operator", operator=op)
    with mock.patch.object(memmod, "run_memory_cli", return_value={"index": "x"}) as run:
        assert handler.memory(ctx, {"op": "index", "scope": "s"}) == {"index": "x"}
    run.assert_called_once_with(settings, op, {"op": "index", "scope": "s"})
    with mock.patch.object(memmod, "run_memory_cli", side_effect=memmod.MemoryCliError("bad", "bad_params")):
        with pytest.raises(RpcError) as e:
            handler.memory(ctx, {"op": "x"})
    assert e.value.code == "bad_params"
    assert json.dumps(e.value.args)  # serialisable
