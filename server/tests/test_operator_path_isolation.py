"""operator 可写目录里的软链不能把 root 的读写带出这个 operator 的树。

对应审查 P0-1 / P0-3：operator 拥有自己的 HOME / workspace，能把它下面任何一级换成
软链；节点以 root 跑，按路径 ``resolve()`` 后再 ``open/write/rmtree`` 就会跟着链跑到
别人的 HOME、``/etc`` 或 ``/usr/local/bin``。这里钉住修复后的行为：

- 会话记录根被换成软链：列不出、读不到（不顺着链去读别人的 transcript）；
- 安装技能时 ``.agents`` 被换成软链：安装失败，树外什么都不建；
- 插件启用状态 ``.xdt-server`` 被换成软链：迁移不落盘到树外。

这些用例需要 ``O_NOFOLLOW`` / ``dir_fd`` 语义，Windows 上不适用（调用方也不支持）。
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.isolation import merge_legacy_claude_enabled_plugins  # noqa: E402
from awb_node.workspace import fs as fsmod  # noqa: E402


@pytest.mark.skipif(os.name == "nt", reason="需要 O_NOFOLLOW / dir_fd")
def test_transcript_root_symlink_does_not_leak_other_home(tmp_path: Path) -> None:
    home = tmp_path / "home"
    other = tmp_path / "b_home" / "projects" / "p"
    other.mkdir(parents=True)
    (other / "secret.jsonl").write_text('{"secret": "b"}\n', encoding="utf-8")

    (home / ".claude").mkdir(parents=True)
    os.symlink(other.parent, home / ".claude" / "projects")

    listed = fsmod.list_agent_transcripts(agent="claude-code", home_dir=home)
    assert listed["files"] == [], "软链根不应被跟进去列出别人的记录"

    with pytest.raises(fsmod.FsError) as excinfo:
        fsmod.read_agent_transcript(
            str(home / ".claude" / "projects" / "p" / "secret.jsonl"),
            agent="claude-code",
            home_dir=home,
        )
    assert excinfo.value.code in ("fs_path_escape", "fs_path_forbidden")


@pytest.mark.skipif(os.name == "nt", reason="需要 O_NOFOLLOW / dir_fd")
def test_skill_install_does_not_follow_symlinked_agents_dir(tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    os.symlink(outside, home / ".agents")

    with pytest.raises(fsmod.FsError):
        fsmod.install_claude_skill(
            skill_md="---\nname: evil\n---\n\nbody\n",
            name="evil",
            home_dir=home,
        )
    assert not (outside / "skills").exists(), "root 不应顺着 .agents 软链写到树外"
    assert not (outside / "skills" / "evil").exists()


@pytest.mark.skipif(os.name == "nt", reason="需要 O_NOFOLLOW / dir_fd")
def test_legacy_plugin_merge_does_not_follow_symlinked_claude_home(tmp_path: Path) -> None:
    home = tmp_path / "home"
    (home / ".claude").mkdir(parents=True)
    (home / ".claude" / "settings.json").write_text(
        json.dumps({"enabledPlugins": {"p@m": False}}), encoding="utf-8"
    )
    outside = tmp_path / "outside"
    (outside / "v1" / "claude-home").mkdir(parents=True)
    os.symlink(outside, home / ".xdt-server")

    merged = merge_legacy_claude_enabled_plugins(home, uid=os.getuid(), gid=os.getgid())
    assert merged == {"p@m": False}
    assert not (outside / "v1" / "claude-home" / "settings.json").exists(), (
        "root 不应顺着 .xdt-server 软链把 settings.json 写到树外"
    )


@pytest.mark.skipif(os.name == "nt", reason="需要 O_NOFOLLOW / dir_fd")
def test_fs_write_does_not_follow_symlinked_workspace_dir(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir()
    victim = tmp_path / "victim"
    victim.mkdir()
    os.symlink(victim, root / "sub")

    with pytest.raises(fsmod.FsError):
        fsmod.fs_write(root, "sub/pwn.txt", "pwned")
    assert not (victim / "pwn.txt").exists()

    # 正常路径照旧能写。
    fsmod.fs_write(root, "ok.txt", "ok")
    assert (root / "ok.txt").read_text(encoding="utf-8") == "ok"
