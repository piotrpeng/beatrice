import os

from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_node.session import runtime_scope
from awb_node.session.codex_host import CodexHost


def test_runtime_key_scopes_employee_project_subject_and_workspace(tmp_path):
    cwd = tmp_path / "operator" / "workspaces" / "repo"
    cwd.mkdir(parents=True)
    settings = SimpleNamespace(data_dir=tmp_path)
    operator = SimpleNamespace(id="employee", name="user", personal_root=str(cwd.parents[1]))
    payload = {"issue_id": "issue", "run_id": "run-1", "workspace": {"project_id": "project"}}
    scope = runtime_scope.TeamRuntimeScope.for_run(settings, operator, payload, cwd)
    assert scope == runtime_scope.TeamRuntimeScope.for_run(settings, operator, {**payload, "run_id": "run-2"}, cwd)

    paths = {scope.root}
    for additional in ({"issue_id": "other"}, {"chat_id": "issue"},
                       {"workspace": {"project_id": "other"}}):
        paths.add(runtime_scope.TeamRuntimeScope.for_run(settings, operator, {**payload, **additional}, cwd).root)
    paths.add(runtime_scope.TeamRuntimeScope.for_run(settings,
                    SimpleNamespace(id="other-employee", name="other", personal_root=operator.personal_root), payload, cwd).root)
    assert len(paths) == 5
    moved = tmp_path / "replacement" / "workspaces" / "repo"
    moved.mkdir(parents=True)
    reprovisioned = SimpleNamespace(id="new-employee-id", name="user", personal_root=str(moved.parents[1]))
    assert runtime_scope.TeamRuntimeScope.for_run(settings, reprovisioned, payload, moved).key == scope.key

    sibling = cwd.with_name("other-repo")
    sibling.mkdir()
    assert runtime_scope.TeamRuntimeScope.for_run(settings, operator, payload, sibling).root not in paths
    alias = cwd.with_name("alias")
    alias.symlink_to(cwd, target_is_directory=True)
    with pytest.raises(ValueError, match="canonical"):
        runtime_scope.TeamRuntimeScope.for_run(settings, operator, payload, alias)


def test_chat_temp_scope_selects_one_directory_and_detects_replacement(tmp_path):
    personal = tmp_path / "operator"
    cwd = personal / "workspaces" / "repo"
    cwd.mkdir(parents=True)
    settings = SimpleNamespace(data_dir=tmp_path)
    operator = SimpleNamespace(id="employee", name="user", personal_root=str(personal),
                               unix_uid=os.getuid(), unix_gid=os.getgid())
    build = runtime_scope.TeamRuntimeScope.for_run
    chat = build(settings, operator, {"chat_id": "chat_1"}, cwd)
    chat.root.mkdir(parents=True)
    target = personal / "tmp" / "chats" / "chat_1"
    assert chat.chat_dir == target
    for key in ("issue_id", "goal_id"):
        assert build(settings, operator, {key: "task", "chat_id": "chat_1"}, cwd).chat_dir is None
    with pytest.raises(ValueError, match="invalid chat id"):
        build(settings, operator, {"chat_id": "../chat"}, cwd)

    prepare = runtime_scope.prepare_chat_temp_path
    assert prepare(personal, "chat_1", uid=os.getuid(), gid=os.getgid()) == target
    assert not target.with_name("other-chat").exists()
    before = chat.mount_identity()
    target.rename(target.with_name("old"))
    prepare(personal, "chat_1", uid=os.getuid(), gid=os.getgid())
    assert before != chat.mount_identity()

    chat_parent = target.parent
    real_parent = chat_parent.with_name("real-chats")
    chat_parent.rename(real_parent)
    chat_parent.symlink_to(real_parent, target_is_directory=True)
    with pytest.raises(OSError):
        prepare(personal, "chat_1", uid=os.getuid(), gid=os.getgid())
    with pytest.raises(ValueError, match="canonical"):
        chat.mount_identity()


def test_codex_control_socket_alias_fits_linux_unix_address():
    key = runtime_scope.scope_key("1" * 64)
    address = Path("/tmp") / f"awb-codex-{key}" / ("2" * 64)
    assert len(bytes(address)) < 108


def test_idle_lease_reaps_only_after_last_user_and_cancels_when_reused(monkeypatch):
    timers = []

    class Timer:
        def __init__(self, delay, callback):
            assert delay == runtime_scope.IDLE_SECONDS
            self.callback = callback
            timers.append(self)

        def cancel(self):
            pass

        def start(self):
            pass

    monkeypatch.setattr(runtime_scope.threading, "Timer", Timer)
    leases = runtime_scope.ScopedDaemonLeases()
    stopped = []
    leases.acquire("task")
    leases.acquire("task")
    leases.release("task", stopped.append)
    assert not timers
    leases.release("task", stopped.append)
    leases.acquire("task")
    timers[0].callback()
    assert stopped == []
    leases.release("task", stopped.append)
    timers[1].callback()
    assert stopped == ["task"]


def test_codex_quota_covers_scoped_daemons_for_real_operator(monkeypatch):
    host = CodexHost(SimpleNamespace())
    operator = SimpleNamespace(id="employee")
    host._op_refs.update({"employee": operator, "scoped": operator,
                          "other": SimpleNamespace(id="other")})
    stopped = []
    monkeypatch.setattr(host, "_quota_stop_daemon", lambda key, _message, _reset: stopped.append(key) or 1)
    assert host.quota_stop("employee", "quota", 123) == 2
    assert stopped == ["employee", "scoped"]



def test_runtime_mount_identity_detects_replaced_workspace_and_memory(tmp_path):
    cwd = tmp_path / "work"
    root = tmp_path / "scope"
    memory = tmp_path / "memory"
    git = tmp_path / "git"
    for directory in (cwd, root, memory, git):
        directory.mkdir()
    scope = runtime_scope.TeamRuntimeScope(
        root, cwd, "task", (str(memory), str(root / "memory")), git_objects=git
    )
    identity = scope.mount_identity()
    assert identity == scope.mount_identity()
    cwd.rename(tmp_path / "old-work")
    cwd.mkdir()
    after_workspace = scope.mount_identity()
    assert identity != after_workspace
    memory.rename(tmp_path / "old-memory")
    memory.mkdir()
    assert scope.mount_identity() != after_workspace
    git.rmdir()
    git.symlink_to(root, target_is_directory=True)
    with pytest.raises(ValueError, match="not a directory"):
        scope.mount_identity()


def test_user_assets_project_only_native_capability_paths(tmp_path):
    import json
    import os

    personal = tmp_path / "employee"
    cwd = personal / "workspaces" / "task"
    cwd.mkdir(parents=True)
    home = personal / "home"
    claude = home / ".xdt-server" / "v1" / "claude-home"
    codex = claude.with_name("codex-home")
    plugin = home / ".claude" / "plugins" / "cache" / "market" / "demo" / "v1"
    skill = home / ".agents" / "skills" / "user-skill"
    for path in (claude, codex, plugin / ".claude-plugin", skill, home / ".codex"):
        path.mkdir(parents=True)
    (skill / "SKILL.md").write_text("user built skill")
    (skill.with_name("team-reserved")).mkdir()
    skill.with_name("symlink").symlink_to(cwd, target_is_directory=True)
    (plugin / ".claude-plugin" / "plugin.json").write_text("{}")
    (plugin.parents[3] / "installed_plugins.json").write_text(json.dumps({
        "plugins": {"demo@market": [
            {"installPath": str(plugin), "scope": "user", "omitted": "credential"},
            {"installPath": str(cwd), "scope": "user"},
        ]}
    }))
    (claude / "settings.json").write_text(json.dumps({
        "enabledPlugins": {"demo@market": True},
        "env": {"ANTHROPIC_API_KEY": "secret"},
    }))
    (claude / "CLAUDE.md").write_text("claude role")
    (home / ".codex" / "AGENTS.md").write_text("codex role")
    (codex / "config.toml").write_text(
        'model_provider = "private"\n'
        '[plugins."example@market"]\nenabled = true\n'
        '[hooks.state."example@market:plugin.json:Stop:0"]\ntrusted_hash = "approved"\n'
        '[hooks.state."unrelated:plugin.json:Stop:0"]\ntrusted_hash = "excluded"\n'
    )
    op = SimpleNamespace(id="op", name="employee", personal_root=str(personal), unix_uid=os.getuid(), unix_gid=os.getgid())
    user_payload = {"chat_id": "chat", "disabled_skills": ["user-skill"]}
    scope = runtime_scope.TeamRuntimeScope.for_run(SimpleNamespace(data_dir=tmp_path), op, user_payload, cwd)

    assert {source for source, _ in scope.user_assets} == {str(skill), str(plugin)}
    assert {Path(target).parent.parent.name for source, target in scope.user_assets if source == str(skill)} == {
        ".claude", ".agents"
    }
    assert len(scope.disabled_paths) == 2
    assert scope.user_settings.claude_role == b"claude role"
    assert scope.user_settings.codex_role == b"codex role"
    assert scope.user_settings.claude_plugins == (("demo@market", True),)
    assert scope.user_settings.codex_plugins == (("example@market", True),)
    assert scope.user_settings.codex_hooks == (("example@market:plugin.json:Stop:0", "approved"),)
    registry = scope.user_settings.claude_registry
    assert b"credential" not in registry and bytes(cwd) not in registry
    assert bytes(scope.home / plugin.relative_to(home)) in registry


def test_codex_preferences_revoke_only_projected_sections(tmp_path, monkeypatch):
    import os
    import tomllib

    from awb_common.engine import codex_auth
    from awb_node.session.runtime_assets import UserRuntimeSettings

    home = tmp_path / "home"
    config = home / ".xdt-server" / "v1" / "codex-home" / "config.toml"
    config.parent.mkdir(parents=True)
    (home / ".codex").mkdir()
    config.write_text('[plugins]\n"employee@market" = false\n"local@market" = true\n'
                      '[hooks.state."workspace:script.sh:Stop:0"]\ntrusted_hash = "workspace-trust"\n')
    monkeypatch.setattr(codex_auth, "_atomic_write", lambda path, text, **_: path.write_text(text))
    operator = SimpleNamespace(unix_uid=os.getuid(), unix_gid=os.getgid())
    skill_path = str(home / ".agents" / "skills" / "demo" / "SKILL.md")
    settings = UserRuntimeSettings(
        codex_role=b"employee role",
        codex_plugins=(("employee@market", True),),
        codex_hooks=(("employee@market:script.sh:Stop:0", "employee-trust"),),
    )
    settings.apply_codex(home, operator, (skill_path,))
    loaded = tomllib.loads(config.read_text())
    assert loaded["plugins"]["employee@market"]["enabled"] is True
    assert loaded["skills"]["config"] == [{"path": skill_path, "enabled": False}]
    assert (home / ".codex" / "AGENTS.md").read_bytes() == b"employee role"

    UserRuntimeSettings().apply_codex(home, operator, ())
    loaded = tomllib.loads(config.read_text())
    assert loaded == {"plugins": {"local@market": True},
                      "hooks": {"state": {"workspace:script.sh:Stop:0": {"trusted_hash": "workspace-trust"}}}}
    assert not (home / ".codex" / "AGENTS.md").exists()
