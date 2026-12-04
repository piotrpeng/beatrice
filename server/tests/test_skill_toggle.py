"""技能开关：状态落在两个引擎各自的配置里，skill_list 从那里读回。"""

from __future__ import annotations

import json
import os
import tomllib
from pathlib import Path

import pytest
from awb_node.workspace.fs import FsError, install_claude_skill, list_agent_skills, set_skill_enabled

_USER_TOML = '# operator 自己写的\nmodel = "gpt-5.4"\n\n[[skills.config]]\npath = "/elsewhere/SKILL.md"\nenabled = false\n'


def _setup(tmp_path: Path) -> tuple[Path, Path, Path]:
    home = tmp_path / "home"
    home.mkdir()
    install_claude_skill(
        skill_md="---\nname: demo\ndescription: d\n---\n\nbody\n", home_dir=home
    )
    toml = home / ".xdt-server" / "v1" / "codex-home" / "config.toml"
    toml.parent.mkdir(parents=True)
    toml.write_text(_USER_TOML, encoding="utf-8")
    settings = home / ".xdt-server" / "v1" / "claude-home" / "settings.json"
    settings.parent.mkdir(parents=True)
    settings.write_text(json.dumps({"enabledPlugins": {"x": True}}), encoding="utf-8")
    return home, toml, settings


def _enabled(home: Path, agent: str) -> bool:
    skills = list_agent_skills(agent=agent, home_dir=home)["skills"]
    return next(s for s in skills if s["name"] == "demo")["enabled"]


def test_disable_then_enable_round_trips_both_engines(tmp_path: Path) -> None:
    home, toml, settings = _setup(tmp_path)
    assert _enabled(home, "claude-code") and _enabled(home, "codex")

    out = set_skill_enabled(name="demo", enabled=False, home_dir=home)
    assert sorted(out["engines"]) == ["claude-code", "codex"]
    assert not _enabled(home, "claude-code") and not _enabled(home, "codex")

    data = json.loads(settings.read_text(encoding="utf-8"))
    assert data == {"enabledPlugins": {"x": True}, "skillOverrides": {"demo": "off"}}
    # codex 按真实路径认技能（.claude/skills/demo 是指向 .agents/skills/demo 的软链）
    real = os.path.realpath(home / ".agents" / "skills" / "demo" / "SKILL.md")
    entries = tomllib.loads(toml.read_text(encoding="utf-8"))["skills"]["config"]
    assert {"path": real, "enabled": False} in entries
    assert toml.read_text(encoding="utf-8").startswith(_USER_TOML)

    set_skill_enabled(name="demo", enabled=False, home_dir=home)  # 重复关不叠加
    assert toml.read_text(encoding="utf-8").count(real) == 1

    set_skill_enabled(name="demo", enabled=True, home_dir=home)
    assert _enabled(home, "claude-code") and _enabled(home, "codex")
    assert json.loads(settings.read_text(encoding="utf-8")) == {"enabledPlugins": {"x": True}}
    assert toml.read_text(encoding="utf-8") == _USER_TOML


def test_codex_only_skill_touches_only_codex(tmp_path: Path) -> None:
    home, toml, settings = _setup(tmp_path)
    d = home / ".codex" / "skills" / "solo"
    d.mkdir(parents=True)
    (d / "SKILL.md").write_text("---\nname: solo\ndescription: s\n---\n", encoding="utf-8")

    out = set_skill_enabled(name="solo", enabled=False, home_dir=home)
    assert out["engines"] == ["codex"]
    assert "skillOverrides" not in json.loads(settings.read_text(encoding="utf-8"))


def test_unknown_skill_is_rejected(tmp_path: Path) -> None:
    home, _, _ = _setup(tmp_path)
    with pytest.raises(FsError) as e:
        set_skill_enabled(name="nope", enabled=False, home_dir=home)
    assert e.value.code == "skill_not_found"
