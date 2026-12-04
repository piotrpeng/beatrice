"""Unit tests for operator personal + workspace Claude skill/command listing."""

from __future__ import annotations

import io
import json
import os
import zipfile
from pathlib import Path

import pytest
from awb_node.workspace.fs import (
    FsError,
    ensure_claude_skill_dirs,
    install_claude_plugin_package,
    install_claude_skill,
    install_claude_skill_package,
    install_codex_plugin_package,
    list_claude_plugins,
    list_agent_skills,
    list_codex_plugins,
    list_personal_skill_dir,
    parse_plugin_manifest,
    read_personal_skill_file,
    set_claude_plugin_enabled,
    set_codex_plugin_enabled,
    uninstall_claude_plugin,
    uninstall_claude_skill,
    uninstall_codex_plugin,
)


def _claude_config_settings_path(home: Path) -> Path:
    """真正跑起来的 Claude Code 读 ``enabledPlugins`` 的地方：
    ``$CLAUDE_CONFIG_DIR/settings.json``（``<home>/.xdt-server/v1/claude-home``），
    不是 ``<home>/.claude`` —— 那份只是 SkillHub 的安装落点，没有桥接给真实进程。"""
    return home / ".xdt-server" / "v1" / "claude-home" / "settings.json"


def _zip_bytes(files: dict[str, str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, content in files.items():
            zf.writestr(name, content)
    return buf.getvalue()


def _write_skill(root: Path, name: str, description: str) -> None:
    skill_dir = root / ".claude" / "skills" / name
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: {description}\n---\n\n# {name}\n",
        encoding="utf-8",
    )


def test_list_agent_skills_default_user_scope(tmp_path: Path) -> None:
    home = tmp_path / "home"
    personal = tmp_path
    (personal / "home").mkdir()
    _write_skill(home, "personal-skill", "Personal skill for tests")
    commands = home / ".claude" / "commands"
    commands.mkdir(parents=True)
    (commands / "hello.md").write_text(
        "---\ndescription: Hello command\n---\n\nSay hi\n",
        encoding="utf-8",
    )

    res = list_agent_skills(
        None,
        agent="claude-code",
        personal_root=personal,
        home_dir=home,
    )
    names = {s["name"]: s for s in res["skills"]}
    assert res["default_scope"] == "user"
    assert "user" in res["scopes"]
    assert "personal-skill" in names
    assert names["personal-skill"]["scope"] == "user"
    assert names["personal-skill"]["source"] == "skill"
    assert "Personal skill" in (names["personal-skill"].get("description") or "")
    assert "hello" in names
    assert names["hello"]["scope"] == "user"
    assert names["hello"]["kind"] == "command"


def test_list_agent_skills_project_overrides_user(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    ws = personal / "workspaces" / "demo"
    ws.mkdir(parents=True)

    _write_skill(home, "shared", "From personal")
    _write_skill(ws, "shared", "From workspace")
    _write_skill(ws, "ws-only", "Workspace only")

    res = list_agent_skills(
        ws,
        agent="claude-code",
        personal_root=personal,
        home_dir=home,
        scopes=["user", "project"],
    )
    names = {s["name"]: s for s in res["skills"]}
    assert names["shared"]["scope"] == "project"
    assert "From workspace" in (names["shared"].get("description") or "")
    assert names["ws-only"]["scope"] == "project"


def test_list_agent_skills_user_only_ignores_workspace(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    ws = personal / "workspaces" / "demo"
    ws.mkdir(parents=True)
    _write_skill(home, "personal-only", "P")
    _write_skill(ws, "ws-hidden", "W")

    res = list_agent_skills(
        ws,
        agent="claude-code",
        personal_root=personal,
        home_dir=home,
        scopes=["user"],
    )
    names = {s["name"] for s in res["skills"]}
    assert "personal-only" in names
    assert "ws-hidden" not in names


def test_list_agent_skills_empty(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    res = list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)
    assert res["skills"] == []
    assert res["commands"] == []


def test_list_agent_skills_agents_layout(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    agents = home / ".agents" / "skills" / "agents-skill"
    agents.mkdir(parents=True)
    (agents / "SKILL.md").write_text(
        "---\ndescription: Agents layout skill\n---\n\nbody\n",
        encoding="utf-8",
    )
    res = list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)
    names = {s["name"]: s for s in res["skills"]}
    assert "agents-skill" in names
    assert names["agents-skill"]["scope"] == "user"


# ── 双引擎:agent 必填，两套目录各扫各的 ──────────────────────────────────────
#
# 只扫 .claude 的话,codex 原生技能在桌面技能面板里根本不出现,而 codex 会话反被塞
# 一堆跑不了的 Claude /commands。


def _write_codex_skill(root: Path, name: str, description: str) -> None:
    skill_dir = root / ".codex" / "skills" / name
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: {description}\n---\n\n# {name}\n",
        encoding="utf-8",
    )


def test_list_agent_skills_requires_agent(tmp_path: Path) -> None:
    """缺参数 / 取值非法一律报错,不给默认值。"""
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    for bad in ("", "claude", "Codex", "pi"):
        with pytest.raises(FsError) as ei:
            list_agent_skills(None, agent=bad, personal_root=personal, home_dir=home)
        assert ei.value.code == "skill_agent_invalid", bad
    with pytest.raises(TypeError):
        list_agent_skills(None, personal_root=personal, home_dir=home)  # type: ignore[call-arg]


def test_list_agent_skills_codex_sees_codex_dir(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    _write_codex_skill(home, "codex-native", "Codex native skill")
    _write_skill(home, "claude-only", "Claude only skill")

    res = list_agent_skills(None, agent="codex", personal_root=personal, home_dir=home)
    names = {s["name"] for s in res["skills"]}
    assert "codex-native" in names
    assert "claude-only" not in names, "codex 不该看到 .claude 下的技能"

    claude = list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)
    claude_names = {s["name"] for s in claude["skills"]}
    assert "claude-only" in claude_names
    assert "codex-native" not in claude_names


def test_list_agent_skills_codex_excludes_claude_commands(tmp_path: Path) -> None:
    """.claude/commands 是 Claude 专属的 slash 命令格式,列给 codex 只会是死链接。"""
    personal = tmp_path / "op"
    home = personal / "home"
    commands = home / ".claude" / "commands"
    commands.mkdir(parents=True)
    (commands / "hello.md").write_text(
        "---\ndescription: Hello command\n---\n\nSay hi\n", encoding="utf-8"
    )
    codex_commands = home / ".codex" / "commands"
    codex_commands.mkdir(parents=True)
    (codex_commands / "nope.md").write_text(
        "---\ndescription: Not a codex concept\n---\n\nx\n", encoding="utf-8"
    )

    res = list_agent_skills(None, agent="codex", personal_root=personal, home_dir=home)
    assert res["skills"] == []
    assert res["commands"] == []


def test_list_agent_skills_shared_agents_dir_visible_to_both(tmp_path: Path) -> None:
    """.agents/skills 是两个引擎共享的目录(isolation 把它软链进 codex-home)。"""
    personal = tmp_path / "op"
    home = personal / "home"
    shared = home / ".agents" / "skills" / "shared-skill"
    shared.mkdir(parents=True)
    (shared / "SKILL.md").write_text(
        "---\nname: shared-skill\ndescription: Shared\n---\n\nbody\n", encoding="utf-8"
    )

    for agent in ("claude-code", "codex"):
        res = list_agent_skills(None, agent=agent, personal_root=personal, home_dir=home)
        assert {s["name"] for s in res["skills"]} == {"shared-skill"}, agent


def test_codex_skill_listed_by_skill_list_is_also_readable(tmp_path: Path) -> None:
    """skill_list 列得出来、skill_read 打不开的话，用户看到的是"点了没反应"。"""
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    _write_codex_skill(home, "codex-native", "Codex native skill")

    listed = list_agent_skills(None, agent="codex", personal_root=personal, home_dir=home)
    path = next(s["path"] for s in listed["skills"] if s["name"] == "codex-native")

    body = read_personal_skill_file(path, personal_root=personal, home_dir=home)
    assert "# codex-native" in body["content"]
    entries = list_personal_skill_dir(
        str(Path(path).parent.as_posix()), personal_root=personal, home_dir=home
    )
    assert {e["name"] for e in entries["entries"]} == {"SKILL.md"}


def test_list_agent_skills_codex_project_scope(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    ws = personal / "workspaces" / "demo"
    ws.mkdir(parents=True)
    _write_codex_skill(ws, "ws-codex", "Workspace codex skill")

    res = list_agent_skills(
        ws, agent="codex", personal_root=personal, home_dir=home, scopes=["user", "project"]
    )
    names = {s["name"]: s for s in res["skills"]}
    assert names["ws-codex"]["scope"] == "project"


def test_install_claude_skill_defaults_to_user(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    body = "---\nname: demo-install\ndescription: Installed skill\n---\n\n# Demo\n"
    out = install_claude_skill(
        skill_md=body,
        personal_root=personal,
        home_dir=home,
    )
    assert out["installed"] is True
    assert out["scope"] == "user"
    assert out["name"] == "demo-install"
    dest = home / ".agents" / "skills" / "demo-install" / "SKILL.md"
    assert dest.is_file()
    assert "Installed skill" in dest.read_text(encoding="utf-8")

    listed = list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)
    assert any(s["name"] == "demo-install" for s in listed["skills"])

    from awb_common.store.types import AuthContext, Operator
    from awb_node.rpc import RpcRouter

    operator = Operator(id="op_1", name="alice", display_name="Alice", personal_root=str(personal),
                        created_at="2026-01-01T00:00:00+08:00", active=True, home_dir=str(home))
    read = RpcRouter.__new__(RpcRouter).skill_read(AuthContext(kind="operator", operator=operator), {"path": out["path"]})
    assert "Installed skill" in read["content"]


def test_install_fills_the_description_codex_requires(tmp_path: Path) -> None:
    """Codex 跳过缺 description / 没有头的 SKILL.md（Multica #9346）：单个 SKILL.md 和 zip 包装进个人目录前都补齐，
    描述取面板读不到 description 时显示的正文第一句；已有的键原样保留，写好的不动。"""
    from awb_common.skill_md import parse_frontmatter

    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    skills = home / ".agents" / "skills"
    install_claude_skill(skill_md="---\nname: no-desc\nallowed-tools: Bash\n---\n\n# Title\nRun the checks.\n",
                         personal_root=personal, home_dir=home)
    text = (skills / "no-desc" / "SKILL.md").read_text(encoding="utf-8")
    assert parse_frontmatter(text) == ("no-desc", "Run the checks.") and "allowed-tools: Bash" in text
    install_claude_skill(skill_md="Plain body only.\n", name="bare", personal_root=personal, home_dir=home)
    assert parse_frontmatter((skills / "bare" / "SKILL.md").read_text(encoding="utf-8")) == ("bare", "Plain body only.")
    install_claude_skill_package(archive=_zip_bytes({"SKILL.md": "---\nname: zipped\ndescription: \"\"\n---\n"}),
                                 personal_root=personal, home_dir=home)
    assert parse_frontmatter((skills / "zipped" / "SKILL.md").read_text(encoding="utf-8")) == (
        "zipped", "Instructions for the zipped skill.")
    good = "---\nname: good\ndescription: Fine already\n---\n\nbody\n"
    install_claude_skill(skill_md=good, personal_root=personal, home_dir=home)
    assert (skills / "good" / "SKILL.md").read_text(encoding="utf-8") == good


def test_install_claude_skill_rejects_duplicate(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    body = "---\nname: once\ndescription: d\n---\n\nx\n"
    install_claude_skill(skill_md=body, personal_root=personal, home_dir=home)
    with pytest.raises(FsError) as ei:
        install_claude_skill(skill_md=body, personal_root=personal, home_dir=home)
    assert ei.value.code == "skill_exists"


def test_install_claude_skill_project_scope(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    ws = personal / "workspaces" / "demo"
    ws.mkdir(parents=True)
    body = "---\nname: proj-skill\ndescription: Project install\n---\n\n# P\n"
    out = install_claude_skill(
        skill_md=body,
        personal_root=personal,
        home_dir=home,
        workspace_root=ws,
        scope="project",
    )
    assert out["scope"] == "project"
    dest = ws / ".claude" / "skills" / "proj-skill" / "SKILL.md"
    assert dest.is_file()


@pytest.mark.skipif(os.name == "nt", reason='需要 symlink 权限（Windows 非开发者模式下创建符号链接被拒）')
def test_install_claude_skill_user_scope_links_claude_dir_to_shared_dir(tmp_path: Path) -> None:
    """User scope 真身落在共享的 .agents/skills；.claude/skills 是指回去的链接，专门迁就
    不认识 .agents/ 的 Claude Code —— Codex 原生扫 .agents/skills，不需要任何链接。"""
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    body = "---\nname: text-install\ndescription: Text install\n---\n\n# T\n"
    install_claude_skill(skill_md=body, personal_root=personal, home_dir=home)

    real = home / ".agents" / "skills" / "text-install"
    assert real.is_dir() and not real.is_symlink()
    assert (real / "SKILL.md").is_file()

    link = home / ".claude" / "skills" / "text-install"
    assert link.is_symlink()
    assert (link / "SKILL.md").is_file()

    for agent in ("claude-code", "codex"):
        listed = list_agent_skills(None, agent=agent, personal_root=personal, home_dir=home)
        assert any(s["name"] == "text-install" for s in listed["skills"]), agent


@pytest.mark.skipif(os.name == "nt", reason='需要 symlink 权限（Windows 非开发者模式下创建符号链接被拒）')
def test_install_claude_skill_project_scope_links_into_agents_dir(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    ws = personal / "workspaces" / "demo"
    ws.mkdir(parents=True)
    body = "---\nname: proj-text\ndescription: Project text install\n---\n\n# P\n"
    install_claude_skill(
        skill_md=body,
        personal_root=personal,
        home_dir=home,
        workspace_root=ws,
        scope="project",
    )

    link = ws / ".agents" / "skills" / "proj-text"
    assert link.is_symlink()

    res = list_agent_skills(
        ws, agent="codex", personal_root=personal, home_dir=home, scopes=["user", "project"]
    )
    assert any(s["name"] == "proj-text" for s in res["skills"])


@pytest.mark.skipif(os.name == "nt", reason='需要 symlink 权限（Windows 非开发者模式下创建符号链接被拒）')
def test_list_agent_skills_repairs_preexisting_claude_only_skill(tmp_path: Path) -> None:
    """存量 skill(方向翻转之前装的,或 agent 直接手写的)只有 .claude/skills 真身,
    .agents/skills 什么都没有——列 claude-code 一次就该自动补上链接,不用重装。"""
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    _write_skill(home, "domain-modeling", "Pre-existing, claude-only")

    listed = list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)
    assert any(s["name"] == "domain-modeling" for s in listed["skills"])

    link = home / ".agents" / "skills" / "domain-modeling"
    assert link.is_symlink()
    assert (link / "SKILL.md").is_file()

    # Codex 侧现在也看得到了,不用它自己再列一次触发修复。
    codex_listed = list_agent_skills(None, agent="codex", personal_root=personal, home_dir=home)
    assert any(s["name"] == "domain-modeling" for s in codex_listed["skills"])


@pytest.mark.skipif(os.name == "nt", reason='需要 symlink 权限（Windows 非开发者模式下创建符号链接被拒）')
def test_list_agent_skills_repairs_preexisting_agents_only_skill(tmp_path: Path) -> None:
    """反过来:真身只在 .agents/skills(比如上游本地流程装的),.claude/skills 那边
    补个链接。"""
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    real = home / ".agents" / "skills" / "shared-first"
    real.mkdir(parents=True)
    (real / "SKILL.md").write_text(
        "---\nname: shared-first\ndescription: Agents-only real\n---\n\nx\n", encoding="utf-8"
    )

    list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)

    link = home / ".claude" / "skills" / "shared-first"
    assert link.is_symlink()
    assert (link / "SKILL.md").is_file()


def test_list_agent_skills_repair_never_clobbers_a_real_name_collision(tmp_path: Path) -> None:
    """两边同名但内容其实不同(不是一次跨引擎安装的产物)——repair 绝不覆盖已有的
    真实内容,两边原样保留。"""
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    _write_skill(home, "collide", "Claude-side content")
    agents_dir = home / ".agents" / "skills" / "collide"
    agents_dir.mkdir(parents=True)
    (agents_dir / "SKILL.md").write_text(
        "---\nname: collide\ndescription: Unrelated agents-side content\n---\n\ny\n",
        encoding="utf-8",
    )

    list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)

    claude_side = home / ".claude" / "skills" / "collide"
    agents_side = home / ".agents" / "skills" / "collide"
    assert not claude_side.is_symlink()
    assert not agents_side.is_symlink()
    assert "Claude-side content" in (claude_side / "SKILL.md").read_text(encoding="utf-8")
    assert "Unrelated agents-side content" in (agents_side / "SKILL.md").read_text(encoding="utf-8")


def test_ensure_claude_skill_dirs(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    out = ensure_claude_skill_dirs(personal_root=personal, home_dir=home)
    assert (home / ".claude" / "skills").is_dir()
    assert (home / ".claude" / "commands").is_dir()
    assert (home / ".claude" / "plugins").is_dir()
    assert out["home"].endswith("home")


@pytest.mark.skipif(os.name == "nt", reason='需要 symlink 权限（Windows 非开发者模式下创建符号链接被拒）')
def test_install_skill_package_and_uninstall(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes(
        {
            "pack/SKILL.md": "---\nname: zip-skill\ndescription: From zip\n---\n\n# Z\n",
            "pack/helper.py": "print('ok')\n",
        }
    )
    out = install_claude_skill_package(
        archive=blob,
        personal_root=personal,
        home_dir=home,
    )
    assert out["name"] == "zip-skill"
    dest = home / ".agents" / "skills" / "zip-skill"
    assert dest.is_dir() and not dest.is_symlink()
    assert (dest / "SKILL.md").is_file()
    assert (dest / "helper.py").is_file()

    link = home / ".claude" / "skills" / "zip-skill"
    assert link.is_symlink()
    assert (link / "helper.py").is_file()

    listed = list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)
    assert any(s["name"] == "zip-skill" for s in listed["skills"])
    gone = uninstall_claude_skill(name="zip-skill", personal_root=personal, home_dir=home)
    assert gone["uninstalled"] is True
    assert not dest.exists()
    assert not link.exists()
    listed = list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)
    assert not any(s["name"] == "zip-skill" for s in listed["skills"])


def test_install_md_skill_then_uninstall_drops_it_from_list(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    body = "---\nname: md-skill\ndescription: Installed by md\n---\n\n# Md\n"
    install_claude_skill(skill_md=body, personal_root=personal, home_dir=home)
    listed = list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)
    assert any(s["name"] == "md-skill" for s in listed["skills"])
    uninstall_claude_skill(name="md-skill", personal_root=personal, home_dir=home)
    listed = list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)
    assert not any(s["name"] == "md-skill" for s in listed["skills"])


@pytest.mark.skipif(os.name == "nt", reason='需要 symlink 权限（Windows 非开发者模式下创建符号链接被拒）')
def test_install_skill_package_overwrites_old_direction_layout(tmp_path: Path) -> None:
    """真身/链接方向翻转前装过的 skill（真身在 .claude/skills，链接在 .agents/skills）
    换成同名新包重装（overwrite）不能崩、不能丢内容——新真身落共享目录，旧目录被正确
    收编成指回去的链接。"""
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)

    old_real = home / ".claude" / "skills" / "legacy-skill"
    old_real.mkdir(parents=True)
    (old_real / "SKILL.md").write_text(
        "---\nname: legacy-skill\ndescription: Old direction\n---\n\n# Old\n",
        encoding="utf-8",
    )
    old_link = home / ".agents" / "skills" / "legacy-skill"
    old_link.parent.mkdir(parents=True, exist_ok=True)
    old_link.symlink_to(old_real, target_is_directory=True)

    blob = _zip_bytes(
        {"SKILL.md": "---\nname: legacy-skill\ndescription: New from zip\n---\n\n# New\n"}
    )
    out = install_claude_skill_package(
        archive=blob,
        name="legacy-skill",
        personal_root=personal,
        home_dir=home,
        overwrite=True,
    )
    assert out["installed"] is True

    real = home / ".agents" / "skills" / "legacy-skill"
    assert real.is_dir() and not real.is_symlink()
    assert "New from zip" in (real / "SKILL.md").read_text(encoding="utf-8")

    link = home / ".claude" / "skills" / "legacy-skill"
    assert link.is_symlink()
    assert "New from zip" in (link / "SKILL.md").read_text(encoding="utf-8")


def test_install_plugin_package_and_list(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes(
        {
            "demo-plugin/.claude-plugin/plugin.json": json.dumps(
                {"name": "demo-plugin", "description": "Demo CC plugin"}
            ),
            "demo-plugin/hooks/x.sh": "echo hi\n",
        }
    )
    out = install_claude_plugin_package(
        archive=blob,
        personal_root=personal,
        home_dir=home,
    )
    assert out["name"] == "demo-plugin"
    dest = home / ".claude" / "plugins" / "demo-plugin"
    assert (dest / ".claude-plugin" / "plugin.json").is_file()
    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    names = {p["name"]: p for p in listed["plugins"]}
    assert "demo-plugin" in names
    assert names["demo-plugin"]["enabled"] is True
    assert listed["commands"] == []
    settings = json.loads(_claude_config_settings_path(home).read_text(encoding="utf-8"))
    assert settings["enabledPlugins"]["demo-plugin"] is True
    uninstall_claude_plugin(name="demo-plugin", personal_root=personal, home_dir=home)
    assert not dest.exists()


def test_plugin_list_exports_commands_not_skills(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    plugin = home / ".claude" / "plugins" / "demo-plugin"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / "skills" / "plugin-skill").mkdir(parents=True)
    (plugin / "commands").mkdir(parents=True)
    (plugin / ".claude-plugin" / "plugin.json").write_text(
        json.dumps({"name": "demo-plugin", "description": "Demo CC plugin"}),
        encoding="utf-8",
    )
    (plugin / "skills" / "plugin-skill" / "SKILL.md").write_text(
        "---\nname: plugin-skill\ndescription: From plugin\n---\n\n# P\n",
        encoding="utf-8",
    )
    (plugin / "commands" / "plugin-cmd.md").write_text(
        "---\ndescription: Plugin command\n---\n\nDo it\n",
        encoding="utf-8",
    )
    _write_skill(home, "personal-skill", "Stay on skill_list")

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    cmd_names = {c["name"]: c for c in listed["commands"]}
    assert "plugin-skill" in cmd_names
    assert "plugin-cmd" in cmd_names
    assert cmd_names["plugin-skill"]["source"] == "plugin"
    assert cmd_names["plugin-skill"]["plugin"] == "demo-plugin"
    assert cmd_names["plugin-cmd"]["kind"] == "command"
    assert "personal-skill" not in cmd_names
    # 面板显示裸名,运行时名带插件前缀 —— Claude 注册的就是 <plugin>:<name>
    assert cmd_names["plugin-skill"]["runtime_command_name"] == "demo-plugin:plugin-skill"
    assert cmd_names["plugin-cmd"]["runtime_command_name"] == "demo-plugin:plugin-cmd"

    skills = list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)
    skill_names = {s["name"] for s in skills["skills"]}
    assert "personal-skill" in skill_names
    assert "plugin-skill" not in skill_names
    assert "plugin-cmd" not in skill_names
    assert not (home / ".claude" / "skills" / "plugin-skill").exists()


def test_plugin_list_ignores_dirs_without_manifest(tmp_path: Path) -> None:
    """Claude 在 plugins/ 下建的运行时目录不是插件,列进来会被当 --plugin-dir 传出去。"""
    personal = tmp_path / "op"
    home = personal / "home"
    plugins = home / ".claude" / "plugins"
    for runtime_dir in ("data", "cache", "some-future-dir"):
        (plugins / runtime_dir / "whatever").mkdir(parents=True)
    real = plugins / "real-plugin" / ".claude-plugin"
    real.mkdir(parents=True)
    (real / "plugin.json").write_text(
        json.dumps({"name": "real-plugin", "description": "Real"}), encoding="utf-8"
    )

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    assert [p["name"] for p in listed["plugins"]] == ["real-plugin"]


def test_uninstall_plugin_refuses_runtime_dir(tmp_path: Path) -> None:
    """卸载是删除操作:没有 plugin.json 的目录一律拒绝,别把 Claude 的 data/ 删了。"""
    personal = tmp_path / "op"
    home = personal / "home"
    runtime = home / ".claude" / "plugins" / "data" / "ponytail-inline"
    runtime.mkdir(parents=True)

    with pytest.raises(FsError) as ei:
        uninstall_claude_plugin(name="data", personal_root=personal, home_dir=home)
    assert ei.value.code == "plugin_name_invalid"
    assert runtime.is_dir()


def test_plugin_list_reads_ledger_and_skips_disabled(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    cache = home / ".claude" / "plugins" / "cache" / "ponytail" / "ponytail" / "4.9.0"
    (cache / "skills" / "review").mkdir(parents=True)
    (cache / ".claude-plugin").mkdir(parents=True)
    (cache / ".claude-plugin" / "plugin.json").write_text(
        json.dumps({"name": "ponytail", "description": "Ponytail plugin"}),
        encoding="utf-8",
    )
    (cache / "skills" / "review" / "SKILL.md").write_text(
        "---\nname: review\ndescription: Review from ponytail\n---\n\n# R\n",
        encoding="utf-8",
    )
    (home / ".claude" / "plugins" / "installed_plugins.json").write_text(
        json.dumps(
            {
                "plugins": {
                    "ponytail@ponytail": {
                        "version": "4.9.0",
                        "installPath": str(cache),
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    settings_path = _claude_config_settings_path(home)
    settings_path.parent.mkdir(parents=True, exist_ok=True)
    settings_path.write_text(
        json.dumps({"enabledPlugins": {"ponytail@ponytail": True}}),
        encoding="utf-8",
    )

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    names = {p["name"]: p for p in listed["plugins"]}
    assert "ponytail" in names
    assert names["ponytail"]["install"] == "ledger"
    assert names["ponytail"]["enabled"] is True
    assert {c["name"] for c in listed["commands"]} == {"review"}
    assert listed["commands"][0]["runtime_command_name"] == "ponytail:review"

    settings_path.write_text(
        json.dumps({"enabledPlugins": {"ponytail@ponytail": False}}),
        encoding="utf-8",
    )
    disabled = list_claude_plugins(personal_root=personal, home_dir=home)
    assert disabled["plugins"][0]["enabled"] is False
    assert disabled["commands"] == []
    assert not (home / ".claude" / "skills" / "review").exists()


def test_plugin_list_manifest_summary(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    plugin = home / ".claude" / "plugins" / "demo-plugin"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / ".claude-plugin" / "plugin.json").write_text(
        json.dumps(
            {
                "name": "demo-plugin",
                "description": "Demo CC plugin",
                "version": "1.2.3",
                "tools": [{"name": "search"}, {"name": "browse"}],
                "hooks": {"PreToolUse": [], "PostToolUse": []},
            }
        ),
        encoding="utf-8",
    )

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    item = listed["plugins"][0]
    assert item["version"] == "1.2.3"
    assert item["manifest_summary"]["tools"] == ["browse", "search"]
    assert item["manifest_summary"]["hooks"] == ["PostToolUse", "PreToolUse"]


def test_plugin_list_manifest_summary_reads_hooks_hooks_json(tmp_path: Path) -> None:
    """真实 Claude 插件把 hooks 声明放在默认自动发现的 hooks/hooks.json 里,
    包一层顶层 "hooks" 键(跟内嵌在 plugin.json 里的扁平写法不一样)——manifest.json
    本身没有 "hooks" 键时,也要从这个文件读出来。"""
    personal = tmp_path / "op"
    home = personal / "home"
    plugin = home / ".claude" / "plugins" / "hook-file-plugin"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / ".claude-plugin" / "plugin.json").write_text(
        json.dumps({"name": "hook-file-plugin", "description": "Hooks via file"}),
        encoding="utf-8",
    )
    (plugin / "hooks").mkdir(parents=True)
    (plugin / "hooks" / "hooks.json").write_text(
        json.dumps(
            {
                "description": "Format on write",
                "hooks": {"PostToolUse": [{"matcher": "Write|Edit", "hooks": []}]},
            }
        ),
        encoding="utf-8",
    )

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    item = listed["plugins"][0]
    assert item["manifest_summary"]["hooks"] == ["PostToolUse"]


def test_plugin_list_manifest_summary_follows_hooks_path_override(tmp_path: Path) -> None:
    """真实装在 lab 里的 ponytail 插件用的就是这种写法——plugin.json 的 "hooks"
    不是字典,是指向自定义文件名的相对路径字符串,覆盖默认的 hooks/hooks.json,
    不是跟它合并。manifest_summary 要跟着这个路径读,而不是只认默认文件名。"""
    personal = tmp_path / "op"
    home = personal / "home"
    plugin = home / ".claude" / "plugins" / "ponytail"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / ".claude-plugin" / "plugin.json").write_text(
        json.dumps(
            {
                "name": "ponytail",
                "description": "Lazy senior dev mode",
                "hooks": "./hooks/claude-codex-hooks.json",
            }
        ),
        encoding="utf-8",
    )
    (plugin / "hooks").mkdir(parents=True)
    (plugin / "hooks" / "claude-codex-hooks.json").write_text(
        json.dumps({"hooks": {"SessionStart": [], "UserPromptSubmit": []}}),
        encoding="utf-8",
    )
    # 默认文件名如果也存在,不应该被读到——override 是替换,不是合并。
    (plugin / "hooks" / "hooks.json").write_text(
        json.dumps({"hooks": {"Stop": []}}), encoding="utf-8"
    )

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    item = listed["plugins"][0]
    assert item["manifest_summary"]["hooks"] == ["SessionStart", "UserPromptSubmit"]


def test_plugin_list_manifest_summary_hooks_override_rejects_path_escape(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    plugin = home / ".claude" / "plugins" / "sneaky"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / ".claude-plugin" / "plugin.json").write_text(
        json.dumps({"name": "sneaky", "description": "d", "hooks": "../../../etc/passwd"}),
        encoding="utf-8",
    )

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    item = listed["plugins"][0]
    assert item["manifest_summary"]["hooks"] == []


def test_plugin_set_enabled_toggles_settings(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    plugin = home / ".claude" / "plugins" / "demo-plugin"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / ".claude-plugin" / "plugin.json").write_text(
        json.dumps({"name": "demo-plugin", "description": "Demo CC plugin"}),
        encoding="utf-8",
    )

    set_claude_plugin_enabled(
        name="demo-plugin",
        enabled=False,
        personal_root=personal,
        home_dir=home,
    )
    settings = json.loads(_claude_config_settings_path(home).read_text(encoding="utf-8"))
    assert settings["enabledPlugins"]["demo-plugin"] is False
    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    assert listed["plugins"][0]["enabled"] is False

    set_claude_plugin_enabled(
        name="demo-plugin",
        enabled=True,
        personal_root=personal,
        home_dir=home,
    )
    settings = json.loads(_claude_config_settings_path(home).read_text(encoding="utf-8"))
    assert settings["enabledPlugins"]["demo-plugin"] is True
    assert list_claude_plugins(personal_root=personal, home_dir=home)["plugins"][0]["enabled"] is True

    with pytest.raises(FsError) as exc:
        set_claude_plugin_enabled(
            name="missing-plugin",
            enabled=True,
            personal_root=personal,
            home_dir=home,
        )
    assert exc.value.code == "plugin_not_found"


def test_plugin_ledger_v2_array_and_personal_skill_wins(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    cache = home / ".claude" / "plugins" / "cache" / "ponytail" / "ponytail" / "4.9.0"
    (cache / "skills" / "ponytail").mkdir(parents=True)
    (cache / ".claude-plugin").mkdir(parents=True)
    (cache / ".claude-plugin" / "plugin.json").write_text(
        json.dumps({"name": "ponytail", "description": "Ponytail plugin"}),
        encoding="utf-8",
    )
    (cache / "skills" / "ponytail" / "SKILL.md").write_text(
        "---\nname: ponytail\ndescription: From plugin\n---\n\n# Plugin\n",
        encoding="utf-8",
    )
    (home / ".claude" / "plugins" / "installed_plugins.json").write_text(
        json.dumps(
            {
                "version": 2,
                "plugins": {
                    "ponytail@ponytail": [
                        {
                            "scope": "user",
                            "installPath": str(cache),
                            "version": "4.9.0",
                        }
                    ]
                },
            }
        ),
        encoding="utf-8",
    )
    settings_path = _claude_config_settings_path(home)
    settings_path.parent.mkdir(parents=True, exist_ok=True)
    settings_path.write_text(
        json.dumps({"enabledPlugins": {"ponytail@ponytail": True}}),
        encoding="utf-8",
    )
    _write_skill(home, "keep-me", "Personal wins")

    listed = list_claude_plugins(personal_root=personal, home_dir=home)
    assert {c["name"] for c in listed["commands"]} == {"ponytail"}
    skills = list_agent_skills(None, agent="claude-code", personal_root=personal, home_dir=home)
    names = {s["name"]: s for s in skills["skills"]}
    assert "keep-me" in names
    assert "ponytail" not in names
    assert "Personal wins" in (names["keep-me"].get("description") or "")


def test_read_personal_skill_file_and_list(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    dest = home / ".claude" / "skills" / "grill-me"
    dest.mkdir(parents=True)
    (dest / "SKILL.md").write_text(
        "---\nname: grill-me\ndescription: Grill\n---\n\n# Body\n",
        encoding="utf-8",
    )
    (dest / "helper.py").write_text("print(1)\n", encoding="utf-8")
    listed = list_personal_skill_dir(
        str((dest).as_posix()),
        personal_root=personal,
        home_dir=home,
    )
    names = {e["name"] for e in listed["entries"]}
    assert names == {"SKILL.md", "helper.py"}
    body = read_personal_skill_file(
        str((dest / "SKILL.md").as_posix()),
        personal_root=personal,
        home_dir=home,
        strip_frontmatter=True,
    )
    assert "Grill" not in body["content"]
    assert "# Body" in body["content"]
    with pytest.raises(FsError) as ei:
        read_personal_skill_file("/etc/passwd", personal_root=personal, home_dir=home)
    assert ei.value.code in {"fs_path_escape", "skill_path_denied"}


def test_parse_plugin_manifest_requires_name_and_description() -> None:
    with pytest.raises(FsError) as ei:
        parse_plugin_manifest("{")
    assert ei.value.code == "plugin_manifest_invalid"
    with pytest.raises(FsError) as ei2:
        parse_plugin_manifest(json.dumps({"name": "demo-plugin"}))
    assert ei2.value.code == "plugin_manifest_invalid"


def test_install_plugin_rejects_name_mismatch(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes(
        {
            "other/.claude-plugin/plugin.json": json.dumps(
                {"name": "demo-plugin", "description": "Demo"}
            )
        }
    )
    with pytest.raises(FsError) as ei:
        install_claude_plugin_package(archive=blob, personal_root=personal, home_dir=home)
    assert ei.value.code == "plugin_name_mismatch"


def test_install_skill_package_rejects_duplicate(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes({"SKILL.md": "---\nname: once\ndescription: d\n---\n\nx\n"})
    install_claude_skill_package(archive=blob, personal_root=personal, home_dir=home)
    with pytest.raises(FsError) as ei:
        install_claude_skill_package(archive=blob, personal_root=personal, home_dir=home)
    assert ei.value.code == "package_exists"


@pytest.mark.skipif(os.name == "nt", reason='需要 symlink 权限（Windows 非开发者模式下创建符号链接被拒）')
def test_install_skill_package_rejects_dir_swapped_for_symlink_mid_extraction(tmp_path: Path, monkeypatch) -> None:
    """S06/BF-004 regression: _extract_zip_package (skill/plugin zip installer)
    shares fs_extract_archive's dir_fd walk. The install destination starts
    empty, so the race window is the gap between root creating a subdirectory
    and reopening it to get its fd — swap that name for a symlink right there
    and the reopen must reject it (ELOOP under O_NOFOLLOW) instead of having
    root follow it and write the rest of the package outside the operator's
    skill directory.
    """
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    blob = _zip_bytes(
        {
            "pack/SKILL.md": "---\nname: race-skill\ndescription: d\n---\n\n# R\n",
            "pack/sub/payload.txt": "pwned",
        }
    )
    dest_sub = home / ".agents" / "skills" / "race-skill" / "sub"

    real_mkdir = os.mkdir
    swapped = False

    def _racy_mkdir(path, mode=0o777, *, dir_fd=None):
        nonlocal swapped
        real_mkdir(path, mode, dir_fd=dir_fd)
        if not swapped and path == "sub":
            swapped = True
            dest_sub.rmdir()
            dest_sub.symlink_to(outside, target_is_directory=True)

    monkeypatch.setattr("awb_node.workspace.fs.os.mkdir", _racy_mkdir)
    with pytest.raises(FsError) as ei:
        install_claude_skill_package(archive=blob, personal_root=personal, home_dir=home)
    assert ei.value.code == "fs_archive_traversal"
    assert swapped, "race hook never fired — test stopped exercising the code path"
    assert list(outside.iterdir()) == []
    assert dest_sub.is_symlink()


def test_extract_zip_package_rejects_dir_file_name_conflict(tmp_path: Path) -> None:
    """一份 zip 里先给目录条目 `foo/` 再给同名文件条目 `foo`，必须给结构化错误
    （fs_archive_conflict），不能让底层 IsADirectoryError 原样冒出去。"""
    from awb_node.workspace import fs as fsmod

    blob = _zip_bytes({"pkg/plugin.json": "{}", "pkg/foo/": "", "pkg/foo": "now a file"})
    dest = tmp_path / "dest"
    with pytest.raises(FsError) as ei:
        fsmod._extract_zip_package(
            blob, dest, marker_files=("plugin.json",), owner_uid=None, owner_gid=None
        )
    assert ei.value.code == "fs_archive_conflict"


def _codex_plugin_zip(name: str, description: str = "Demo") -> bytes:
    return _zip_bytes(
        {
            f"{name}/.codex-plugin/plugin.json": json.dumps(
                {"name": name, "description": description}
            ),
            f"{name}/skills/demo/SKILL.md": "---\nname: demo\ndescription: d\n---\n\nx\n",
        }
    )


def test_install_codex_plugin_package_and_list(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    out = install_codex_plugin_package(archive=_codex_plugin_zip("demo-plugin"), personal_root=personal, home_dir=home)
    assert out["name"] == "demo-plugin"
    dest = home / ".codex" / "plugins" / "cache" / "kwork-local" / "demo-plugin" / "local"
    assert (dest / ".codex-plugin" / "plugin.json").is_file()
    assert (dest / "skills" / "demo" / "SKILL.md").is_file()

    # 装完立刻在 $CODEX_HOME/config.toml 里声明启用——那是 codex 自己的判据，
    # 也是 agent 自己跑 `codex plugin add` 时会写进去的同一张表。
    cfg = home / ".xdt-server" / "v1" / "codex-home" / "config.toml"
    assert '[plugins."demo-plugin@kwork-local"]' in cfg.read_text(encoding="utf-8")
    assert "enabled = true" in cfg.read_text(encoding="utf-8")

    listed = list_codex_plugins(personal_root=personal, home_dir=home)
    assert len(listed["plugins"]) == 1
    plugin = listed["plugins"][0]
    assert plugin["name"] == "demo-plugin"
    assert plugin["enabled"] is True
    assert plugin["marketplace"] == "kwork-local"
    assert plugin["version"] == "local"
    # 没有 hooks.json 时 manifest_summary 老实返回空,不报错。
    assert plugin["manifest_summary"] == {"tools": [], "hooks": []}
    # 插件带的 skills/demo 要出现在 commands 里——插件详情页的「导出的命令」
    # 与 `/` 面板都读这个字段。codex 确实会加载插件技能(节点上跑
    # `skills/list` 实测返回 ponytail:ponytail-help 那一组),不列出来
    # 就是界面在骗用户说「该插件未导出命令或技能」。
    assert [c["name"] for c in listed["commands"]] == ["demo"]
    assert listed["commands"][0]["kind"] == "skill"
    assert listed["commands"][0]["plugin"] == "demo-plugin"
    assert listed["commands"][0]["runtime_command_name"] == "demo-plugin:demo"


def test_codex_plugin_commands_excluded_even_when_declared(tmp_path: Path) -> None:
    """插件里的 ``commands/*.md`` **不进** commands 列表。

    实测（真 codex 0.145、隔离 CODEX_HOME）：把 ``"commands": "./commands/"``
    显式写进 ``.codex-plugin/plugin.json`` 并让 codex 装一遍，``plugin/read``
    返回的插件对象里连 ``commands`` 这个键都没有，只有 ``skills``。codex 是把
    插件命令迁进技能的（二进制里 ``failed to migrate plugin commands into skills``），
    所以扫 commands 只会在面板里塞一堆点了跑不了的东西。
    """
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes(
        {
            "both-plugin/.codex-plugin/plugin.json": json.dumps(
                {"name": "both-plugin", "description": "d", "skills": "./skills/"}
            ),
            "both-plugin/skills/real-skill/SKILL.md": "---\nname: real-skill\ndescription: s\n---\n\nx\n",
            "both-plugin/commands/cmd-only.md": "---\ndescription: c\n---\n\nDo it\n",
        }
    )
    install_codex_plugin_package(archive=blob, personal_root=personal, home_dir=home)

    listed = list_codex_plugins(personal_root=personal, home_dir=home)
    names = [c["name"] for c in listed["commands"]]
    assert names == ["real-skill"]
    assert "cmd-only" not in names


def test_codex_plugin_skills_follow_manifest_path(tmp_path: Path) -> None:
    """``skills`` 相对路径取自 codex 自己的 manifest（``.codex-plugin/plugin.json``）。

    不能复用 ``_plugin_manifest_fields``：那个按 Claude 顺序找，会先命中同一插件
    里的 ``.claude-plugin/plugin.json``，而那份 schema 没有 ``skills`` 键——读错了
    就永远回退到默认目录，插件把技能放别处时一个都列不出来。
    """
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes(
        {
            "moved-plugin/.codex-plugin/plugin.json": json.dumps(
                {"name": "moved-plugin", "description": "d", "skills": "./tools/skills/"}
            ),
            # Claude 侧那份同时存在，且**不含** skills 键，用来钉住"读的是哪一份"。
            "moved-plugin/.claude-plugin/plugin.json": json.dumps(
                {"name": "moved-plugin", "description": "d"}
            ),
            "moved-plugin/tools/skills/moved/SKILL.md": "---\nname: moved\ndescription: m\n---\n\nx\n",
            # 默认位置放一个不该被扫到的，否则"扫了默认目录"也能让用例变绿。
            "moved-plugin/skills/decoy/SKILL.md": "---\nname: decoy\ndescription: no\n---\n\nx\n",
        }
    )
    install_codex_plugin_package(archive=blob, personal_root=personal, home_dir=home)

    listed = list_codex_plugins(personal_root=personal, home_dir=home)
    assert [c["name"] for c in listed["commands"]] == ["moved"]


def test_codex_disabled_plugin_exports_no_commands(tmp_path: Path) -> None:
    """停用的插件不列技能：codex 没有 ``[plugins.*]`` 条目就不加载它，
    列出来是死链接。与 Claude 侧「停用 → commands 为空」同一口径。"""
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    install_codex_plugin_package(
        archive=_codex_plugin_zip("off-plugin"), personal_root=personal, home_dir=home
    )
    assert [c["name"] for c in list_codex_plugins(personal_root=personal, home_dir=home)["commands"]] == ["demo"]

    set_codex_plugin_enabled(
        name="off-plugin", enabled=False, personal_root=personal, home_dir=home
    )
    assert list_codex_plugins(personal_root=personal, home_dir=home)["commands"] == []


def test_codex_plugin_manifest_summary_reads_hooks_json(tmp_path: Path) -> None:
    """Codex 插件的 hooks 声明默认放在 <plugin>/hooks/hooks.json 里(事件名 ->
    配置的扁平字典,没有外层 wrapper),不是插件根目录下的 hooks.json,也不像
    Claude 内嵌在 plugin.json 的 "hooks" 键里——manifest_summary 要从这个文件
    读。"""
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes(
        {
            "hooked-plugin/.codex-plugin/plugin.json": json.dumps(
                {"name": "hooked-plugin", "description": "Has hooks"}
            ),
            "hooked-plugin/hooks/hooks.json": json.dumps(
                {"PreToolUse": {"command": "echo pre"}, "PostToolUse": {"command": "echo post"}}
            ),
        }
    )
    install_codex_plugin_package(archive=blob, personal_root=personal, home_dir=home)

    listed = list_codex_plugins(personal_root=personal, home_dir=home)
    plugin = listed["plugins"][0]
    assert plugin["manifest_summary"]["hooks"] == ["PostToolUse", "PreToolUse"]
    assert plugin["manifest_summary"]["tools"] == []


def test_codex_plugin_manifest_summary_follows_hooks_path_override(tmp_path: Path) -> None:
    """真实装在 lab 里的 ponytail 插件,Codex 侧 plugin.json 也是同一种覆写写法
    (跟 Claude 侧共用同一份 hooks 文件):"hooks": "./hooks/claude-codex-hooks.json"。"""
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes(
        {
            "ponytail/.codex-plugin/plugin.json": json.dumps(
                {
                    "name": "ponytail",
                    "description": "Lazy senior dev mode",
                    "hooks": "./hooks/claude-codex-hooks.json",
                }
            ),
            "ponytail/hooks/claude-codex-hooks.json": json.dumps(
                {"hooks": {"SessionStart": [], "SubagentStart": []}}
            ),
        }
    )
    install_codex_plugin_package(archive=blob, personal_root=personal, home_dir=home)

    listed = list_codex_plugins(personal_root=personal, home_dir=home)
    plugin = listed["plugins"][0]
    assert plugin["manifest_summary"]["hooks"] == ["SessionStart", "SubagentStart"]


def test_codex_plugin_without_config_entry_is_not_enabled(tmp_path: Path) -> None:
    """光有缓存目录、没有 config.toml 条目时 codex 不会加载它——不是 Claude 那种
    默认启用,列表要如实标 enabled=False。"""
    personal = tmp_path / "op"
    home = personal / "home"
    version_dir = home / ".codex" / "plugins" / "cache" / "kwork-local" / "orphan" / "local"
    (version_dir / ".codex-plugin").mkdir(parents=True)
    (version_dir / ".codex-plugin" / "plugin.json").write_text(
        json.dumps({"name": "orphan", "description": "d"}), encoding="utf-8"
    )
    listed = list_codex_plugins(personal_root=personal, home_dir=home)
    assert listed["plugins"][0]["enabled"] is False


def test_install_codex_plugin_rejects_name_mismatch(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    blob = _zip_bytes(
        {
            "other/.codex-plugin/plugin.json": json.dumps(
                {"name": "demo-plugin", "description": "Demo"}
            )
        }
    )
    with pytest.raises(FsError) as ei:
        install_codex_plugin_package(archive=blob, personal_root=personal, home_dir=home)
    assert ei.value.code == "plugin_name_mismatch"


def test_set_codex_plugin_enabled_toggles_state(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    install_codex_plugin_package(archive=_codex_plugin_zip("toggle-me"), personal_root=personal, home_dir=home)

    set_codex_plugin_enabled(name="toggle-me", enabled=False, personal_root=personal, home_dir=home)
    listed = list_codex_plugins(personal_root=personal, home_dir=home)
    assert listed["plugins"][0]["enabled"] is False

    set_codex_plugin_enabled(name="toggle-me", enabled=True, personal_root=personal, home_dir=home)
    listed = list_codex_plugins(personal_root=personal, home_dir=home)
    assert listed["plugins"][0]["enabled"] is True


def test_uninstall_codex_plugin_removes_state_entry(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    install_codex_plugin_package(archive=_codex_plugin_zip("plugin-a"), personal_root=personal, home_dir=home)
    install_codex_plugin_package(archive=_codex_plugin_zip("plugin-b"), personal_root=personal, home_dir=home)

    uninstall_codex_plugin(name="plugin-a", personal_root=personal, home_dir=home)
    cfg_text = (home / ".xdt-server" / "v1" / "codex-home" / "config.toml").read_text(encoding="utf-8")
    assert "plugin-a@kwork-local" not in cfg_text
    assert '[plugins."plugin-b@kwork-local"]' in cfg_text
    listed = list_codex_plugins(personal_root=personal, home_dir=home)
    assert {p["name"] for p in listed["plugins"]} == {"plugin-b"}


def test_uninstall_codex_plugin_removes_cache_and_config(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    install_codex_plugin_package(archive=_codex_plugin_zip("gone-soon"), personal_root=personal, home_dir=home)
    dest = home / ".codex" / "plugins" / "cache" / "kwork-local" / "gone-soon"
    assert dest.is_dir()

    out = uninstall_codex_plugin(name="gone-soon", personal_root=personal, home_dir=home)
    assert out["uninstalled"] is True
    assert not dest.exists()
    assert list_codex_plugins(personal_root=personal, home_dir=home)["plugins"] == []

    with pytest.raises(FsError) as ei:
        uninstall_codex_plugin(name="gone-soon", personal_root=personal, home_dir=home)
    assert ei.value.code == "plugin_not_found"


def test_lists_carry_source_url_from_origin_file(tmp_path: Path) -> None:
    """从 URL 导入的包根上带 .kwork-origin.json：技能、两个引擎的插件列表都带回 source_url，没有的不带。"""
    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    origin = json.dumps({"type": "github", "source_url": "https://github.com/acme/kit/tree/main/x"})
    install_claude_skill_package(
        archive=_zip_bytes({"SKILL.md": "---\nname: fromurl\ndescription: d\n---\n", ".kwork-origin.json": origin}),
        personal_root=personal, home_dir=home)
    install_claude_skill_package(archive=_zip_bytes({"SKILL.md": "---\nname: plain\ndescription: d\n---\n"}),
                                 personal_root=personal, home_dir=home)
    skills = {s["name"]: s for s in list_agent_skills(agent="claude-code", personal_root=personal,
                                                       home_dir=home)["skills"]}
    assert skills["fromurl"]["source_url"] == "https://github.com/acme/kit/tree/main/x"
    assert "source_url" not in skills["plain"]
    codex_skills = {s["name"]: s for s in list_agent_skills(agent="codex", personal_root=personal,
                                                             home_dir=home)["skills"]}
    assert codex_skills["fromurl"]["source_url"] == "https://github.com/acme/kit/tree/main/x"

    install_claude_plugin_package(
        archive=_zip_bytes({".claude-plugin/plugin.json": '{"name": "cp", "description": "d"}',
                            ".kwork-origin.json": origin}),
        personal_root=personal, home_dir=home)
    assert list_claude_plugins(personal_root=personal, home_dir=home)["plugins"][0]["source_url"] == \
        "https://github.com/acme/kit/tree/main/x"
    install_codex_plugin_package(
        archive=_zip_bytes({".codex-plugin/plugin.json": '{"name": "xp", "description": "d"}',
                            ".kwork-origin.json": origin}),
        personal_root=personal, home_dir=home)
    assert list_codex_plugins(personal_root=personal, home_dir=home)["plugins"][0]["source_url"] == \
        "https://github.com/acme/kit/tree/main/x"
