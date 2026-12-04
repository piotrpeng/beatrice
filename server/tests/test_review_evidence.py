"""review_evidence.py 单元测试 — 临时 git 仓库验证 status/diff/脱敏/上限。"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from awb_node.git.review_evidence import (
    collect_git_evidence,
    is_sensitive_path,
    parse_status_porcelain,
)


def _git(repo: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=str(repo), check=True, capture_output=True, text=True)


@pytest.fixture()
def git_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "t@example.com")
    _git(repo, "config", "user.name", "Tester")
    (repo / "README.md").write_text("hello", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "init")
    return repo


def test_is_sensitive_path() -> None:
    assert is_sensitive_path(".env")
    assert is_sensitive_path("src/.env")
    assert is_sensitive_path("keys/id_rsa")
    assert is_sensitive_path("config/secrets.yaml")
    assert not is_sensitive_path("src/app.py")
    assert not is_sensitive_path("tokenizer.py")


def test_parse_status_porcelain_untracked() -> None:
    entries = parse_status_porcelain("?? new.txt\n")
    assert entries[0]["path"] == "new.txt"
    assert entries[0]["untracked"] is True


def test_parse_status_porcelain_renamed() -> None:
    entries = parse_status_porcelain("R  old.txt -> new.txt\n")
    assert entries[0]["path"] == "new.txt"
    assert entries[0]["old_path"] == "old.txt"
    assert entries[0]["index"] == "renamed"


def test_clean_tree_no_evidence(git_repo: Path) -> None:
    ev = collect_git_evidence(git_repo)
    assert ev["is_git_repo"] is True
    assert ev["dirty"] is False
    assert ev["diffs"]["staged"] == []
    assert ev["diffs"]["unstaged"] == []
    assert ev["branch_name"] == "main"


def test_dirty_workspace(git_repo: Path) -> None:
    (git_repo / "app.py").write_text("print(1)\nprint(2)\n", encoding="utf-8")
    ev = collect_git_evidence(git_repo)
    assert ev["dirty"] is True
    assert ev["untracked_files"] == 1
    assert ev["unstaged_files"] == 0
    assert len(ev["diffs"]["unstaged"]) == 1
    assert ev["diffs"]["unstaged"][0]["path"] == "app.py"
    assert "print(1)" in ev["diffs"]["unstaged"][0]["raw_patch"]


def test_staged_diff(git_repo: Path) -> None:
    (git_repo / "app.py").write_text("print(1)\n", encoding="utf-8")
    _git(git_repo, "add", "app.py")
    ev = collect_git_evidence(git_repo)
    assert ev["staged_files"] == 1
    assert ev["diffs"]["staged"][0]["path"] == "app.py"
    assert ev["diffs"]["staged"][0]["source"] == "staged"


def test_sensitive_path_excluded(git_repo: Path) -> None:
    (git_repo / ".env").write_text("TOKEN=abc\n", encoding="utf-8")
    ev = collect_git_evidence(git_repo)
    assert ev["sensitive_files_omitted"] >= 1
    assert all(d["path"] != ".env" for d in ev["diffs"]["unstaged"])


def test_non_git(tmp_path: Path) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    ev = collect_git_evidence(plain)
    assert ev["disabled_reason"] == "non-git"
    assert ev["is_git_repo"] is False


def test_branch_evidence_when_clean(git_repo: Path) -> None:
    (git_repo / "feature.txt").write_text("feature\n", encoding="utf-8")
    _git(git_repo, "add", ".")
    _git(git_repo, "commit", "-m", "feature")
    _git(git_repo, "checkout", "-b", "topic")
    (git_repo / "topic.txt").write_text("topic\n", encoding="utf-8")
    _git(git_repo, "add", ".")
    _git(git_repo, "commit", "-m", "topic")
    ev = collect_git_evidence(git_repo)
    assert ev["dirty"] is False
    assert ev["branch"] is not None
    assert ev["branch"]["base_ref"] == "main"
    assert ev["branch"]["diffs"][0]["path"] == "topic.txt"


def test_branch_evidence_with_uncommitted_changes(git_repo: Path) -> None:
    """分支提交和未提交修改一起返回：未提交修改不能把已提交的部分藏掉。"""
    _git(git_repo, "checkout", "-b", "topic")
    (git_repo / "topic.txt").write_text("topic\n", encoding="utf-8")
    _git(git_repo, "add", ".")
    _git(git_repo, "commit", "-m", "topic")
    (git_repo / "wip.txt").write_text("wip\n", encoding="utf-8")
    ev = collect_git_evidence(git_repo)
    assert ev["dirty"] is True
    assert ev["diffs"]["unstaged"][0]["path"] == "wip.txt"
    assert ev["branch"] is not None
    assert ev["branch"]["base_ref"] == "main"
    assert [d["path"] for d in ev["branch"]["diffs"]] == ["topic.txt"]
