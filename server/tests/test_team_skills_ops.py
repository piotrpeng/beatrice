"""节点侧 Skills：从数字员工工位复制（awb_node/team/skills_ops.py）与落地（runner.materialize_skills）。"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from awb_common.node_ops import NodeOpsError
from awb_node.team import ADMIN_MODULES, install_admin_handlers, skills_ops
from awb_node.team.runner import TeamRunner


def _setup(tmp_path: Path) -> tuple[dict[str, Any], Path]:
    home = tmp_path / "operators" / "emp" / "home"
    home.mkdir(parents=True)
    op = SimpleNamespace(home_dir=str(home), personal_root=str(home.parent), unix_uid=os.getuid(),
                         unix_gid=os.getgid())

    def resolve(params: dict[str, Any]) -> Any:
        if params["user_id"] != "user_emp":
            raise NodeOpsError("user not found", "not_found")
        return op

    node_ops = SimpleNamespace(_operator=resolve, extra_handlers={})
    return skills_ops.admin_handlers(node_ops), home


def _skill(base: Path, name: str, body: str = "---\ndescription: D\n---\nbody") -> Path:
    d = base / name
    d.mkdir(parents=True)
    (d / "SKILL.md").write_text(body)
    return d


def test_installed_into_node_admin_handlers() -> None:
    assert "skills_ops" in ADMIN_MODULES
    node_ops = SimpleNamespace(_operator=None, extra_handlers={}, store=None, ccmgr=None, codex=None, settings=None)
    install_admin_handlers(node_ops)
    assert {"team_skill_list_local", "team_skill_read_local"} <= set(node_ops.extra_handlers)


def test_list_local_skips_team_skills_and_symlinked_duplicates(tmp_path: Path) -> None:
    h, home = _setup(tmp_path)
    notes = _skill(home / ".agents" / "skills", "notes")
    _skill(home / ".agents" / "skills", "team-review")
    _skill(home / ".codex" / "skills", "codex-only")
    (home / ".claude" / "skills").mkdir(parents=True)
    (home / ".claude" / "skills" / "notes").symlink_to(notes)
    _skill(home / ".claude" / "skills", "cc-only")
    listed = h["team_skill_list_local"]({"user_id": "user_emp"})["skills"]
    assert [(s["name"], s["provider"], s["path"], s["description"]) for s in listed] == [
        ("cc-only", "claude", ".claude/skills/cc-only", "D"),
        ("notes", "claude", ".claude/skills/notes", "D"),
        ("codex-only", "codex", ".codex/skills/codex-only", "D"),
    ]
    with pytest.raises(NodeOpsError):
        h["team_skill_list_local"]({"user_id": "someone"})


def test_read_local_snapshots_text_files_inside_home_only(tmp_path: Path) -> None:
    h, home = _setup(tmp_path)
    d = _skill(home / ".agents" / "skills", "notes", "Take notes.")
    (d / "templates").mkdir()
    (d / "templates" / "a.md").write_text("A")
    (d / ".hidden").write_text("x")
    (d / "logo.bin").write_bytes(b"\xff\xfe\x00")
    secret = tmp_path / "secret.txt"
    secret.write_text("root only")
    (d / "leak.md").symlink_to(secret)
    got = h["team_skill_read_local"]({"user_id": "user_emp", "path": ".agents/skills/notes"})
    assert (got["name"], got["provider"], got["path"], got["content"]) == (
        "notes", "agents", ".agents/skills/notes", "Take notes.")
    assert got["files"] == [{"path": "templates/a.md", "content": "A"}]
    for bad in ("../../secret.txt", ".ssh", "/etc"):
        with pytest.raises(NodeOpsError):
            h["team_skill_read_local"]({"user_id": "user_emp", "path": bad})
    (home / ".agents" / "skills" / "empty").mkdir()
    with pytest.raises(NodeOpsError):
        h["team_skill_read_local"]({"user_id": "user_emp", "path": ".agents/skills/empty"})


def test_materialize_uses_control_plane_slug(tmp_path: Path) -> None:
    _h, home = _setup(tmp_path)
    op = SimpleNamespace(home_dir=str(home), unix_uid=os.getuid(), unix_gid=os.getgid())
    runner = object.__new__(TeamRunner)
    _skill(home / ".agents" / "skills", "team-stale")
    runner.materialize_skills(op, [
        {"name": "代码审查", "slug": "skill-abc12345", "content": "A", "files": [{"path": "t/x.md", "content": "X"}]},
        {"name": "代码规范", "slug": "skill-def67890", "content": "B", "files": []},
    ])
    agents = home / ".agents" / "skills"
    assert sorted(p.name for p in agents.iterdir()) == ["team-skill-abc12345", "team-skill-def67890"]
    assert (agents / "team-skill-abc12345" / "t" / "x.md").read_text() == "X"
    link = home / ".claude" / "skills" / "team-skill-def67890"
    assert link.is_symlink() and (link / "SKILL.md").read_text() == "B"


def test_disabled_runtime_skills_follow_employee_list(tmp_path: Path) -> None:
    from awb_node.workspace import fs as fsmod

    _h, home = _setup(tmp_path)
    op = SimpleNamespace(home_dir=str(home), unix_uid=os.getuid(), unix_gid=os.getgid())
    runner = object.__new__(TeamRunner)
    runner.codex = None
    _skill(home / ".claude" / "skills", "foo")
    _skill(home / ".agents" / "skills", "bar")
    runner.materialize_skills(op, [{"name": "x", "slug": "x", "content": "A", "files": []}])

    def state(agent: str) -> dict[str, bool]:
        items = fsmod.list_agent_skills(agent=agent, home_dir=home, scopes=["user"])["skills"]
        return {i["name"]: i["enabled"] for i in items if i.get("kind") == "skill"}

    settings = fsmod._claude_settings_json_path(home)
    settings.parent.mkdir(parents=True, exist_ok=True)
    settings.write_text(json.dumps({"permissions": {"deny": ["Bash(rm *)"]}}))

    def deny() -> list[str]:
        return json.loads(settings.read_text()).get("permissions", {}).get("deny", [])

    runner.apply_disabled_skills(op, ["foo", "bar", "team-x"])
    assert state("claude-code") == {"bar": False, "foo": False, "team-x": True}
    assert state("codex") == state("claude-code")
    # Multica prepareClaudeSkillSettings：每个停用名都进 permissions.deny，团队空间 Skills 不进
    assert deny() == ["Bash(rm *)", "Skill(bar)", "Skill(bar *)", "Skill(foo)", "Skill(foo *)"]
    runner.apply_disabled_skills(op, ["bar"])
    assert state("claude-code") == {"bar": False, "foo": True, "team-x": True}
    assert deny() == ["Bash(rm *)", "Skill(bar)", "Skill(bar *)"]
    runner.apply_disabled_skills(op, [])
    assert all(state("claude-code").values()) and all(state("codex").values())
    assert deny() == ["Bash(rm *)"]


def test_materialize_does_not_follow_operator_symlinks(tmp_path: Path) -> None:
    """HOME 归 operator：team-<slug> 被换成指向别处的软链时，root 只删链接本身，不往链接指向的地方写、不改那里的属主。"""
    _h, home = _setup(tmp_path)
    op = SimpleNamespace(home_dir=str(home), unix_uid=os.getuid(), unix_gid=os.getgid())
    runner = object.__new__(TeamRunner)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "keep.txt").write_text("root file")
    agents = home / ".agents" / "skills"
    agents.mkdir(parents=True, exist_ok=True)
    (agents / "team-x").symlink_to(outside)
    (home / ".claude" / "skills").mkdir(parents=True, exist_ok=True)
    (home / ".claude" / "skills" / "team-gone").symlink_to(outside)
    runner.materialize_skills(op, [{"name": "x", "slug": "x", "content": "A", "files": [{"path": "d/f.md", "content": "F"}]}])
    assert sorted(p.name for p in outside.iterdir()) == ["keep.txt"]
    assert not (agents / "team-x").is_symlink() and (agents / "team-x" / "d" / "f.md").read_text() == "F"
    assert not (home / ".claude" / "skills" / "team-gone").exists()

    # 上一级 ~/.agents 本身换成软链：打不开就失败，不写到别处
    shutil.rmtree(home / ".agents")
    (home / ".agents").symlink_to(outside)
    with pytest.raises(OSError):
        runner.materialize_skills(op, [{"name": "x", "slug": "x", "content": "A", "files": []}])
    assert sorted(p.name for p in outside.iterdir()) == ["keep.txt"]


def test_skill_deny_settings_not_written_through_symlink(tmp_path: Path) -> None:
    """Claude settings.json 被换成软链：不读链接指向的内容，写时删掉链接本身，目标文件不变。"""
    from awb_node.workspace import fs as fsmod

    _h, home = _setup(tmp_path)
    op = SimpleNamespace(home_dir=str(home), unix_uid=os.getuid(), unix_gid=os.getgid())
    outside = tmp_path / "secret.json"
    outside.write_text(json.dumps({"secret": "s"}))
    settings = fsmod._claude_settings_json_path(home)
    settings.parent.mkdir(parents=True, exist_ok=True)
    settings.symlink_to(outside)
    TeamRunner._sync_claude_skill_deny(fsmod, op, {"foo"})
    assert json.loads(outside.read_text()) == {"secret": "s"}
    assert not settings.is_symlink()
    assert json.loads(settings.read_text()) == {"permissions": {"deny": ["Skill(foo)", "Skill(foo *)"]}}
