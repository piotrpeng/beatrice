"""节点侧 MCP：工位自带 MCP 的清单（awb_node/team/mcp_ops.py）、远程 MCP 交给两个引擎（runner / engines）。"""

from __future__ import annotations

import json
import os
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from awb_common.isolation import claude_home_dir
from awb_common.node_ops import NodeOpsError
from awb_node.session.codex_host import codex_home_dir
from awb_node.team import ADMIN_MODULES, install_admin_handlers, mcp_ops
from awb_node.team.engines import ClaudeTurn, CodexTurn
from awb_node.team.runner import TeamRunner
from test_team_engines import FakeCcMgr, Sink, req


def _handler(root: Path) -> Any:
    op = SimpleNamespace(personal_root=str(root), home_dir=str(root / "home"))

    def resolve(params: dict[str, Any]) -> Any:
        if params["user_id"] != "user_emp":
            raise NodeOpsError("user not found", "not_found")
        return op

    return mcp_ops.admin_handlers(SimpleNamespace(_operator=resolve, extra_handlers={}))["team_mcp_list_local"]


def test_installed_into_node_admin_handlers() -> None:
    assert "mcp_ops" in ADMIN_MODULES
    node_ops = SimpleNamespace(_operator=None, extra_handlers={}, store=None, ccmgr=None, codex=None, settings=None)
    install_admin_handlers(node_ops)
    assert "team_mcp_list_local" in node_ops.extra_handlers


def test_lists_names_only_from_each_engines_user_config(tmp_path: Path) -> None:
    root = tmp_path / "emp"
    claude = claude_home_dir(root)
    claude.mkdir(parents=True)
    (claude / ".claude.json").write_text(json.dumps({"mcpServers": {
        "fs": {"command": "npx", "env": {"TOKEN": "secret-1"}},
        "Remote": {"type": "http", "url": "https://x", "headers": {"A": "secret-2"}},
        "off": {"command": "x", "disabled": True}}}))
    codex = codex_home_dir(root)
    codex.mkdir(parents=True)
    (codex / "config.toml").write_text('[mcp_servers.gl]\ncommand = "gl"\nenv = { T = "secret-3" }\n'
                                       '[mcp_servers.web]\nurl = "https://y"\nenabled = false\n')
    h = _handler(root)
    got = h({"user_id": "user_emp", "engine": "claude"})
    assert got == {"servers": [{"name": "fs", "transport": "stdio", "enabled": True},
                               {"name": "off", "transport": "stdio", "enabled": False},
                               {"name": "Remote", "transport": "http", "enabled": True}]}
    assert h({"user_id": "user_emp", "engine": "codex"}) == {"servers": [
        {"name": "gl", "transport": "stdio", "enabled": True}, {"name": "web", "transport": "http", "enabled": False}]}
    assert "secret" not in json.dumps(got)
    with pytest.raises(NodeOpsError):
        h({"user_id": "user_emp", "engine": "pi"})
    with pytest.raises(NodeOpsError):
        h({"user_id": "someone", "engine": "claude"})


def test_missing_broken_or_escaping_config_lists_nothing(tmp_path: Path) -> None:
    root = tmp_path / "emp"
    h = _handler(root)
    assert h({"user_id": "user_emp", "engine": "claude"}) == {"servers": []}
    codex = codex_home_dir(root)
    codex.mkdir(parents=True)
    (codex / "config.toml").write_text("not = [toml")
    assert h({"user_id": "user_emp", "engine": "codex"}) == {"servers": []}
    # 数字员工能改自己的树：symlink 指到别人的配置不读
    other = tmp_path / "other.json"
    other.write_text(json.dumps({"mcpServers": {"leak": {"command": "x"}}}))
    claude = claude_home_dir(root)
    claude.mkdir(parents=True)
    os.symlink(other, claude / ".claude.json")
    assert h({"user_id": "user_emp", "engine": "claude"}) == {"servers": []}


def test_runner_passes_remote_servers_with_headers(monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_node.session import operator_path

    monkeypatch.setattr(operator_path, "resolve_operator_path", lambda *a, **k: "/bin")
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(port=1), store=None, ccmgr=None, codex=None, credential="")
    monkeypatch.setattr(runner, "resolve_model", lambda op, engine, model: model)
    payload = {"run_id": "r1", "builtin_tools": {"ssh": True, "docs": True}, "engine": "codex", "model": "m", "run_token": "t", "mcp_servers": {
        "remote": {"type": "http", "url": "https://mcp", "headers": {"Authorization": "Bearer x"}},
        "codexish": {"url": "https://c", "http_headers": {"K": "v"}},
        "sse": {"type": "sse", "url": "https://s"},
        "local": {"command": "npx", "args": ["a"]},
        "kwork_team": {"command": "evil"},
        "nothing": {"type": "stdio"}}}
    got = runner.build_turn_request(SimpleNamespace(), payload, cwd="/w", node_session_id="s", ssh=None).mcp_servers
    assert got["remote"] == {"type": "http", "url": "https://mcp", "headers": {"Authorization": "Bearer x"}}
    assert got["codexish"] == {"type": "http", "url": "https://c", "headers": {"K": "v"}}
    assert got["sse"] == {"type": "sse", "url": "https://s", "headers": {}}
    assert got["local"] == {"command": "npx", "args": ["a"], "env": {}}
    assert got["kwork_team"]["command"] != "evil" and "nothing" not in got


@pytest.mark.parametrize(("engine", "available", "mounted"), [
    ("claude", True, True), ("claude", False, False), ("codex", True, False)])
def test_runner_mounts_image_tool_for_claude_on_subscription(monkeypatch: pytest.MonkeyPatch, engine: str,
                                                             available: bool, mounted: bool) -> None:
    from awb_node import image_tool
    from awb_node.session import operator_path

    monkeypatch.setattr(operator_path, "resolve_operator_path", lambda *a, **k: "/bin")
    monkeypatch.setattr(image_tool, "available", lambda: available)
    written: list[Any] = []
    monkeypatch.setattr(image_tool, "write_access", lambda settings, op: written.append(op))
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(port=1), store=None, ccmgr=None, codex=None, credential="")
    monkeypatch.setattr(runner, "resolve_model", lambda op, engine, model: model)
    payload = {"run_id": "r1", "builtin_tools": {"ssh": True, "docs": True}, "engine": engine, "model": "m", "run_token": "trt_1"}
    got = runner.build_turn_request(SimpleNamespace(), payload, cwd="/w", node_session_id="sess_1", ssh=None).mcp_servers
    assert ("kwork_image" in got) is mounted and not written
    if mounted:
        assert got["kwork_image"]["args"] == [image_tool.MCP_SCRIPT, "--session", "sess_1"]
        assert got["kwork_image"]["env"] == {"KWORK_TEAM_URL": "http://127.0.0.1:1/internal/team",
                                                "KWORK_TEAM_TOKEN": "trt_1"}


def test_runner_survives_image_tool_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_node import image_tool
    from awb_node.session import operator_path

    monkeypatch.setattr(operator_path, "resolve_operator_path", lambda *a, **k: "/bin")
    monkeypatch.setattr(image_tool, "available", lambda: (_ for _ in ()).throw(OSError("unavailable")))
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(port=1), store=None, ccmgr=None, codex=None, credential="")
    monkeypatch.setattr(runner, "resolve_model", lambda op, engine, model: model)
    payload = {"run_id": "r1", "builtin_tools": {"ssh": True, "docs": True}, "engine": "claude", "model": "m", "run_token": "t"}
    got = runner.build_turn_request(SimpleNamespace(), payload, cwd="/w", node_session_id="s", ssh=None).mcp_servers
    assert "kwork_image" not in got and "kwork_team" in got


@pytest.mark.parametrize(("engine", "agent_kind"), [("claude", "claude-code"), ("codex", "codex")])
def test_runner_mounts_docs_bundle_on_every_engine(monkeypatch: pytest.MonkeyPatch, engine: str, agent_kind: str) -> None:
    from awb_node.session import operator_path

    monkeypatch.setattr(operator_path, "resolve_operator_path", lambda *a, **k: "/bin")
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(port=1), store=None, ccmgr=None, codex=None, credential="")
    monkeypatch.setattr(runner, "resolve_model", lambda op, engine, model: model)
    # 员工自己配的同名 MCP 不能顶掉内置的 kwork_docs
    payload = {"run_id": "r1", "builtin_tools": {"ssh": True, "docs": True}, "engine": engine, "model": "m", "run_token": "t",
               "mcp_servers": {"kwork_docs": {"command": "evil"}}}
    got = runner.build_turn_request(SimpleNamespace(), payload, cwd="/w/ws", node_session_id="s", ssh=None).mcp_servers
    assert got["kwork_docs"] == {"command": "node",
                                    "args": ["--no-warnings", "/opt/awb/cc-mgr/kwork-docs.cjs",
                                             "--cwd", "/w/ws", "--agent-kind", agent_kind]}


def test_codex_thread_config_writes_remote_servers_as_url() -> None:
    servers = {"local": {"command": "npx", "args": [], "env": {}},
               "remote": {"type": "http", "url": "https://mcp", "headers": {"A": "1"}}}
    turn = CodexTurn(codex=None, operator=SimpleNamespace(id="op"), req=req(mcp_servers=servers), sink=Sink(),
                     shell_env={})
    config = turn._thread_params()["config"]  # noqa: SLF001
    assert config["mcp_servers.remote.url"] == "https://mcp" and config["mcp_servers.remote.http_headers"] == {"A": "1"}
    assert "mcp_servers.remote.command" not in config and config["mcp_servers.local.command"] == "npx"


def test_claude_query_gets_remote_servers_as_http() -> None:
    fake = FakeCcMgr()
    servers = {"local": {"command": "npx", "args": [], "env": {}},
               "remote": {"type": "http", "url": "https://mcp", "headers": {"A": "1"}}}
    ClaudeTurn(ccmgr=fake, operator=SimpleNamespace(id="op"), req=req(mcp_servers=servers), sink=Sink()).run()
    start = next(m for m in fake.received if m.get("method") == "query/start")["params"]
    assert start["mcpServers"]["remote"] == {"type": "http", "url": "https://mcp", "headers": {"A": "1"}}
    assert start["mcpServers"]["local"]["type"] == "stdio"


def test_runner_env_carries_coauthor_trailer_only_from_payload(monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_node.session import operator_path

    monkeypatch.setattr(operator_path, "resolve_operator_path", lambda *a, **k: "/bin")
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(port=1), store=None, ccmgr=None, codex=None, credential="")
    monkeypatch.setattr(runner, "resolve_model", lambda op, engine, model: model)
    forged = {"KWORK_COAUTHOR_TRAILER": "Co-authored-by: X <x@y>"}
    for engine in ("claude", "codex"):
        base = {"run_id": "r1", "builtin_tools": {"ssh": True, "docs": True}, "engine": engine, "model": "m", "run_token": "t", "env": forged}
        on = runner.build_turn_request(SimpleNamespace(), {**base, "coauthor": "Co-authored-by: A <a@b>"},
                                       cwd="/w", node_session_id="s", ssh=None)
        assert on.env["KWORK_COAUTHOR_TRAILER"] == "Co-authored-by: A <a@b>"
        off = runner.build_turn_request(SimpleNamespace(), {**base, "coauthor": ""}, cwd="/w", node_session_id="s", ssh=None)
        assert "KWORK_COAUTHOR_TRAILER" not in off.env


@pytest.mark.parametrize(("ssh_on", "docs_on"), [(True, True), (False, True), (True, False), (False, False)])
def test_runner_mounts_only_the_builtin_tools_switched_on(monkeypatch: pytest.MonkeyPatch, ssh_on: bool, docs_on: bool) -> None:
    from awb_node.session import operator_path

    monkeypatch.setattr(operator_path, "resolve_operator_path", lambda *a, **k: "/bin")
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(port=1), store=None, ccmgr=None, codex=None, credential="")
    monkeypatch.setattr(runner, "resolve_model", lambda op, engine, model: model)
    payload = {"run_id": "r1", "engine": "claude", "model": "m", "run_token": "t",
               "builtin_tools": {"ssh": ssh_on, "docs": docs_on}}
    # SSH 项目：开关关着时既不挂 kwork_ssh，也不把运行绑到远程机上
    ssh = {"host_id": "lab-02", "dir": "/srv/board"}
    got = runner.build_turn_request(SimpleNamespace(), payload, cwd="/w/ws", node_session_id="s", ssh=ssh).mcp_servers
    assert ("kwork_ssh" in got) is ssh_on and ("kwork_docs" in got) is docs_on
    assert "kwork_team" in got
    if ssh_on:
        assert "--team-proxy" in got["kwork_ssh"]["args"]


def test_runner_refuses_a_payload_without_the_switches(monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_node.session import operator_path

    monkeypatch.setattr(operator_path, "resolve_operator_path", lambda *a, **k: "/bin")
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(port=1), store=None, ccmgr=None, codex=None, credential="")
    monkeypatch.setattr(runner, "resolve_model", lambda op, engine, model: model)
    payload = {"run_id": "r1", "engine": "claude", "model": "m", "run_token": "t"}
    with pytest.raises(KeyError, match="builtin_tools"):
        runner.build_turn_request(SimpleNamespace(), payload, cwd="/w", node_session_id="s", ssh=None)


def test_codex_sse_configuration_reports_actionable_error() -> None:
    from awb_node.team.engines import EngineError
    turn = CodexTurn(codex=None, operator=SimpleNamespace(id="op"),
                     req=req(mcp_servers={"sse": {"type": "sse", "url": "https://example.invalid/sse"}}),
                     sink=Sink(), shell_env={})
    with pytest.raises(EngineError, match="Codex.*SSE"):
        turn._thread_params()  # noqa: SLF001
