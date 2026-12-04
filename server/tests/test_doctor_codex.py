#!/usr/bin/env python3
"""``doctor_operator`` 的 codex 检查项。

体检此前只有 Claude 那一半：codex-home 的软链断了、$CODEX_HOME 被 root 拿走，
体检照报 ok，而 codex 那侧的表现是「看不见 skills」或「一起手 Permission denied」，
都不带明确报错。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

import awb_common.isolation as iso  # noqa: E402
from awb_common.config import Settings  # noqa: E402
from awb_common.isolation import (  # noqa: E402
    _link_codex_home_customizations,
    codex_home_dir,
    codex_home_links,
    doctor_operator,
)
from awb_common.store.types import Operator  # noqa: E402

_CODEX_DIR_CHECKS = (
    "dir_home_codex",
    "dir_home_codex_skills",
    "dir_home_codex_plugins",
    "dir_home_agents",
    "dir_home_agents_skills",
    "dir_state_codex",
    "dir_home_xdt_codex_home",
    "dir_home_xdt_codex_home_skills",
)

_CODEX_LINK_CHECKS = (
    "link_codex_home_AGENTS.md",
    "link_codex_home_plugins",
    "link_codex_home_xdt-codex",
    "link_codex_home_xdt-agents",
)


def _build_tree(root: Path) -> None:
    """按 ensure_os_tree 的 managed_dirs 造一棵最小的、属主 / 权限都对的树。"""
    for rel in (
        "home",
        "workspaces",
        "state",
        "state/codex",
        "home/tmp",
        "home/.claude",
        "home/.claude/skills",
        "home/.claude/commands",
        "home/.claude/agents",
        "home/.claude/plugins",
        "home/.codex",
        "home/.codex/skills",
        "home/.codex/plugins",
        "home/.agents",
        "home/.agents/skills",
        "home/.ssh",
        "home/.ssh/keys",
        "home/.xdt-server",
        "home/.xdt-server/v1",
        "home/.xdt-server/v1/claude-home",
        "home/.xdt-server/v1/codex-home",
        "home/.xdt-server/v1/codex-home/skills",
    ):
        p = root / rel
        p.mkdir(parents=True, exist_ok=True)
        p.chmod(0o700)
    root.chmod(0o700)
    _link_codex_home_customizations(root, os.getuid(), os.getgid())


def _run_doctor(root: Path, monkeypatch) -> dict[str, bool]:
    op = Operator(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root=str(root),
        created_at="2026-01-01T00:00:00+08:00",
        active=True,
        unix_user="awb_alice",
        unix_uid=os.getuid(),
        unix_gid=os.getgid(),
        home_dir=str(root / "home"),
        credential_mode="inherit",
        lifecycle="active",
        created_unix=True,
    )

    class _Passwd:
        pw_uid = os.getuid()
        pw_gid = os.getgid()
        pw_name = "awb_alice"

    class _Proc:
        returncode = 0

        def communicate(self, timeout: float | None = None) -> tuple[bytes, bytes]:
            return b"sandbox-ok\n", b""

    monkeypatch.setattr(iso, "is_posix", lambda: True)
    monkeypatch.setattr(
        iso, "pwd", type("Pwd", (), {"getpwnam": lambda _u: _Passwd()}), raising=False
    )
    monkeypatch.setattr(iso, "spawn_as_operator", lambda *a, **k: _Proc())

    res = doctor_operator(op, Settings(data_dir=root.parent / "data"))
    return {c["name"]: bool(c["ok"]) for c in res["checks"]}


@pytest.mark.skipif(os.name == "nt", reason="POSIX only")
def test_doctor_reports_codex_dirs_and_links(tmp_path: Path, monkeypatch) -> None:
    root = tmp_path / "alice"
    _build_tree(root)

    checks = _run_doctor(root, monkeypatch)

    for name in _CODEX_DIR_CHECKS + _CODEX_LINK_CHECKS:
        assert name in checks, f"体检缺少 {name}"
        assert checks[name] is True, f"{name} 在正常的树上应当通过"


@pytest.mark.skipif(os.name == "nt", reason="POSIX only")
def test_doctor_catches_broken_codex_home_link(tmp_path: Path, monkeypatch) -> None:
    """软链被换成指向别处，体检必须报出来 —— 这正是「照报 ok」的那种失败。"""
    root = tmp_path / "alice"
    _build_tree(root)
    link = codex_home_dir(root) / "skills" / "xdt-codex"
    link.unlink()
    os.symlink("../../../../.claude/skills", link)

    checks = _run_doctor(root, monkeypatch)

    assert checks["link_codex_home_xdt-codex"] is False
    assert checks["link_codex_home_xdt-agents"] is True


@pytest.mark.skipif(os.name == "nt", reason="POSIX only")
def test_doctor_catches_missing_codex_home(tmp_path: Path, monkeypatch) -> None:
    """$CODEX_HOME 不在了，codex 一起手就 Permission denied，体检不能沉默。"""
    root = tmp_path / "alice"
    _build_tree(root)
    for link, _ in codex_home_links(root):
        link.unlink()
    (codex_home_dir(root) / "skills").rmdir()
    codex_home_dir(root).rmdir()

    checks = _run_doctor(root, monkeypatch)

    assert checks["dir_home_xdt_codex_home"] is False
    assert checks["dir_home_xdt_codex_home_skills"] is False


def test_codex_home_links_is_the_single_source(tmp_path: Path) -> None:
    """建链和体检共用同一份链接清单，改了一处另一处不会落下。"""
    root = tmp_path / "alice"
    names = [link.name for link, _ in codex_home_links(root)]
    assert names == ["AGENTS.md", "plugins", "xdt-codex", "xdt-agents"]
    for link, target in codex_home_links(root):
        assert link.is_relative_to(codex_home_dir(root))
        assert target.startswith("../")


if __name__ == "__main__":
    print("run via pytest")
