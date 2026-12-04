"""claude-home/{skills,commands,agents,plugins} → ~/.claude/* 链接桥接。

Claude Code 的 $CLAUDE_CONFIG_DIR 被钉在 claude-home，SkillHub 装到
~/.claude，两边靠这组相对链接对齐。这里守住三件事：链接形状正确、重复调用
幂等、已有真实目录不会被删。
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from awb_common.isolation import (
    CLAUDE_HOME_LINKED_DIRS,
    _link_claude_home_customizations,
    claude_home_dir,
    claude_home_link_target,
)


def _tree(root: Path) -> Path:
    for name in CLAUDE_HOME_LINKED_DIRS:
        (root / "home" / ".claude" / name).mkdir(parents=True, exist_ok=True)
    claude_home_dir(root).mkdir(parents=True, exist_ok=True)
    return root


def _me() -> tuple[int, int]:
    return os.getuid(), os.getgid()


@pytest.mark.skipif(os.name == "nt", reason="POSIX only")
def test_links_created_and_resolve_to_claude_dir(tmp_path: Path) -> None:
    root = _tree(tmp_path / "op")
    (root / "home" / ".claude" / "skills" / "grill-me").mkdir()

    _link_claude_home_customizations(root, *_me())

    for name in CLAUDE_HOME_LINKED_DIRS:
        link = claude_home_dir(root) / name
        assert link.is_symlink()
        assert os.readlink(link) == claude_home_link_target(name)
        assert link.resolve() == (root / "home" / ".claude" / name).resolve()
    # 技能通过链接可见 —— 这正是 /grill-me 失效的那一环。
    assert (claude_home_dir(root) / "skills" / "grill-me").is_dir()


@pytest.mark.skipif(os.name == "nt", reason="POSIX only")
def test_idempotent(tmp_path: Path) -> None:
    root = _tree(tmp_path / "op")
    _link_claude_home_customizations(root, *_me())
    before = {n: os.readlink(claude_home_dir(root) / n) for n in CLAUDE_HOME_LINKED_DIRS}

    _link_claude_home_customizations(root, *_me())

    after = {n: os.readlink(claude_home_dir(root) / n) for n in CLAUDE_HOME_LINKED_DIRS}
    assert before == after
    assert not list(claude_home_dir(root).glob("*.pre-link"))


@pytest.mark.skipif(os.name == "nt", reason="POSIX only")
def test_existing_real_dir_migrates_instead_of_deleting(tmp_path: Path) -> None:
    root = _tree(tmp_path / "op")
    # Claude Code 自己在 CLAUDE_CONFIG_DIR/plugins 下建过 cache
    stray = claude_home_dir(root) / "plugins" / "cache"
    stray.mkdir(parents=True)
    (stray / "x.json").write_text("{}", encoding="utf8")

    _link_claude_home_customizations(root, *_me())

    link = claude_home_dir(root) / "plugins"
    assert link.is_symlink()
    moved = root / "home" / ".claude" / "plugins" / "cache" / "x.json"
    assert moved.read_text(encoding="utf8") == "{}"
    assert not (claude_home_dir(root) / "plugins.pre-link").exists()


@pytest.mark.skipif(os.name == "nt", reason="POSIX only")
def test_name_collision_is_parked_not_deleted(tmp_path: Path) -> None:
    root = _tree(tmp_path / "op")
    (root / "home" / ".claude" / "skills" / "dup").mkdir()
    (root / "home" / ".claude" / "skills" / "dup" / "SKILL.md").write_text("keep", encoding="utf8")
    stray = claude_home_dir(root) / "skills" / "dup"
    stray.mkdir(parents=True)
    (stray / "SKILL.md").write_text("stray", encoding="utf8")

    _link_claude_home_customizations(root, *_me())

    link = claude_home_dir(root) / "skills"
    assert link.is_symlink()
    # 目标里的原件没被覆盖，冲突件也没被删
    assert (root / "home" / ".claude" / "skills" / "dup" / "SKILL.md").read_text(encoding="utf8") == "keep"
    parked = claude_home_dir(root) / "skills.pre-link" / "dup" / "SKILL.md"
    assert parked.read_text(encoding="utf8") == "stray"


@pytest.mark.skipif(os.name == "nt", reason="POSIX only")
def test_wrong_target_symlink_is_replaced(tmp_path: Path) -> None:
    root = _tree(tmp_path / "op")
    bogus = tmp_path / "elsewhere"
    bogus.mkdir()
    os.symlink(bogus, claude_home_dir(root) / "skills")

    _link_claude_home_customizations(root, *_me())

    assert os.readlink(claude_home_dir(root) / "skills") == claude_home_link_target("skills")


@pytest.mark.skipif(os.name == "nt", reason="POSIX only")
def test_chown_does_not_follow_link_into_target(tmp_path: Path) -> None:
    root = _tree(tmp_path / "op")
    target = root / "home" / ".claude" / "skills"
    target.chmod(0o755)
    before = target.stat()

    _link_claude_home_customizations(root, *_me())

    after = target.stat()
    assert (after.st_mode & 0o777) == (before.st_mode & 0o777) == 0o755
    assert after.st_uid == before.st_uid
