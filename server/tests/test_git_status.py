"""git_status.py — porcelain map for file-tree decorations."""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from awb_node.git.git_status import (
    collect_git_check_ignore,
    collect_git_status,
    merge_status_files,
    parse_status_porcelain_z,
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


def test_parse_untracked_and_modified() -> None:
    blob = b"?? new.txt\0 M tracked.py\0"
    pairs = parse_status_porcelain_z(blob)
    assert ("new.txt", "untracked") in pairs
    assert ("tracked.py", "modified") in pairs


def test_parse_renamed_z() -> None:
    blob = b"R  new.txt\0old.txt\0"
    pairs = parse_status_porcelain_z(blob)
    assert pairs == [("new.txt", "renamed")]


def test_merge_keeps_higher_priority() -> None:
    files = merge_status_files(
        [("a.ts", "modified"), ("a.ts", "untracked"), ("b.ts", "deleted")]
    )
    by_path = {f["path"]: f["kind"] for f in files}
    assert by_path["a.ts"] == "untracked"
    assert by_path["b.ts"] == "deleted"


def test_non_git_dir(tmp_path: Path) -> None:
    out = collect_git_status(tmp_path)
    assert out["is_git_repo"] is False
    assert out["files"] == []


def test_clean_repo(git_repo: Path) -> None:
    out = collect_git_status(git_repo)
    assert out["is_git_repo"] is True
    assert out["files"] == []
    assert out["truncated"] is False


def test_untracked_and_modified_repo(git_repo: Path) -> None:
    (git_repo / "README.md").write_text("changed", encoding="utf-8")
    (git_repo / "fresh.txt").write_text("new", encoding="utf-8")
    nested = git_repo / "desktop-deploy-test"
    nested.mkdir()
    (nested / "x.py").write_text("print(1)\n", encoding="utf-8")
    out = collect_git_status(git_repo)
    by_path = {f["path"]: f["kind"] for f in out["files"]}
    assert by_path["README.md"] == "modified"
    assert by_path["fresh.txt"] == "untracked"
    assert by_path["desktop-deploy-test"] == "untracked"
    assert "desktop-deploy-test/x.py" not in by_path


def test_deleted_file(git_repo: Path) -> None:
    (git_repo / "README.md").unlink()
    out = collect_git_status(git_repo)
    by_path = {f["path"]: f["kind"] for f in out["files"]}
    assert by_path["README.md"] == "deleted"


def test_added_staged(git_repo: Path) -> None:
    (git_repo / "app.py").write_text("print(1)\n", encoding="utf-8")
    _git(git_repo, "add", "app.py")
    out = collect_git_status(git_repo)
    by_path = {f["path"]: f["kind"] for f in out["files"]}
    assert by_path["app.py"] == "added"


def test_renamed_file(git_repo: Path) -> None:
    _git(git_repo, "mv", "README.md", "README.txt")
    out = collect_git_status(git_repo)
    by_path = {f["path"]: f["kind"] for f in out["files"]}
    assert "README.txt" in by_path
    assert by_path["README.txt"] == "renamed"
    assert "README.md" not in by_path


def test_check_ignore_marks_gitignore_paths(git_repo: Path) -> None:
    (git_repo / ".gitignore").write_text("build/\n*.log\n", encoding="utf-8")
    (git_repo / "build").mkdir()
    (git_repo / "build" / "out.bin").write_text("x", encoding="utf-8")
    (git_repo / "app.log").write_text("log", encoding="utf-8")
    (git_repo / "keep.txt").write_text("ok", encoding="utf-8")
    out = collect_git_check_ignore(
        git_repo,
        ["build", "build/out.bin", "app.log", "keep.txt", "README.md"],
    )
    assert set(out["paths"]) == {"build", "build/out.bin", "app.log"}
    assert out["truncated"] is False


def test_check_ignore_skips_paths_beyond_symlink(git_repo: Path) -> None:
    (git_repo / ".gitignore").write_text("*.log\n", encoding="utf-8")
    (git_repo / "app.log").write_text("log", encoding="utf-8")
    (git_repo / "real" / "sub").mkdir(parents=True)
    (git_repo / "real" / "sub" / "x.log").write_text("x", encoding="utf-8")
    (git_repo / "link").symlink_to("real")
    out = collect_git_check_ignore(
        git_repo,
        ["app.log", "link", "link/sub", "link/sub/x.log", "real/sub/x.log"],
    )
    assert set(out["paths"]) == {"app.log", "real/sub/x.log"}


def test_check_ignore_non_git_dir(tmp_path: Path) -> None:
    out = collect_git_check_ignore(tmp_path, ["foo.txt"])
    assert out["paths"] == []
    assert out["truncated"] is False


def test_check_ignore_drops_escapes(git_repo: Path) -> None:
    out = collect_git_check_ignore(git_repo, ["../secret", "/etc/passwd", "a/../../b"])
    assert out["paths"] == []
