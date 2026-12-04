"""Imported-repo worktree normalization: strip CRLF noise, keep real edits.

Windows checkouts hold LF blobs + CRLF working files; import copies both onto
Linux where autocrlf is off, so every tracked line reads as modified.
"""

from __future__ import annotations

import io
import os
import shutil
import subprocess
import zipfile
from pathlib import Path

import pytest

from awb_node.workspace.fs import (
    exclude_awb_upload_tmp,
    fs_extract_archive,
    normalize_imported_git_worktree,
)

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="git not available")

SH_LF = "#!/bin/sh\necho one\necho two\necho three\n"


def _git(root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["GIT_CONFIG_COUNT"] = "1"
    env["GIT_CONFIG_KEY_0"] = "safe.directory"
    env["GIT_CONFIG_VALUE_0"] = "*"
    return subprocess.run(
        ["git", "-C", str(root), *args],
        capture_output=True,
        text=True,
        env=env,
        check=True,
    )


def _make_repo(root: Path) -> None:
    """A repo whose committed blobs use LF."""
    root.mkdir(parents=True, exist_ok=True)
    _git(root, "init", "-q")
    _git(root, "config", "user.email", "t@example.com")
    _git(root, "config", "user.name", "t")
    _git(root, "config", "core.autocrlf", "false")
    (root / "run.sh").write_bytes(SH_LF.encode())
    (root / "notes.txt").write_bytes(b"alpha\nbeta\n")
    _git(root, "add", "-A")
    _git(root, "commit", "-q", "-m", "init")


def _to_crlf(path: Path) -> None:
    path.write_bytes(path.read_bytes().replace(b"\n", b"\r\n"))


def test_crlf_only_noise_is_restored(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    _make_repo(repo)
    _to_crlf(repo / "run.sh")
    _to_crlf(repo / "notes.txt")
    assert _git(repo, "status", "--porcelain").stdout.strip()

    result = normalize_imported_git_worktree(repo, uid=None, gid=None)

    assert result == {"normalized": True, "restored_entries": 2}
    assert _git(repo, "status", "--porcelain").stdout.strip() == ""
    # The shebang script must be LF again or Docker/Linux exec breaks.
    assert b"\r\n" not in (repo / "run.sh").read_bytes()


def test_real_edit_mixed_with_crlf_is_never_discarded(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    _make_repo(repo)
    _to_crlf(repo / "run.sh")
    (repo / "notes.txt").write_bytes(b"alpha\r\nbeta\r\nGENUINE EDIT\r\n")

    result = normalize_imported_git_worktree(repo, uid=None, gid=None)

    assert result == {"normalized": False, "reason": "content_changes_present"}
    assert b"GENUINE EDIT" in (repo / "notes.txt").read_bytes()


def test_staged_changes_block_normalization(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    _make_repo(repo)
    _to_crlf(repo / "run.sh")
    _git(repo, "add", "run.sh")

    assert normalize_imported_git_worktree(repo, uid=None, gid=None) is None
    assert b"\r\n" in (repo / "run.sh").read_bytes()


def test_clean_repo_and_untracked_only_are_left_alone(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    _make_repo(repo)
    assert normalize_imported_git_worktree(repo, uid=None, gid=None) is None

    (repo / "scratch.txt").write_bytes(b"new\r\n")
    assert normalize_imported_git_worktree(repo, uid=None, gid=None) is None
    assert (repo / "scratch.txt").exists()


def test_non_git_directory_is_ignored(tmp_path: Path) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "a.txt").write_bytes(b"x\r\n")
    assert normalize_imported_git_worktree(plain, uid=None, gid=None) is None


def test_upload_staging_dir_is_excluded_locally(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    _make_repo(repo)
    staging = repo / ".awb-upload-tmp"
    staging.mkdir()
    (staging / "leftover.zip").write_bytes(b"PK\x03\x04")
    assert ".awb-upload-tmp" in _git(repo, "status", "--porcelain").stdout

    assert exclude_awb_upload_tmp(repo, uid=None, gid=None) is True

    assert _git(repo, "status", "--porcelain").stdout.strip() == ""
    # The user's tracked .gitignore must stay untouched — editing it is a diff.
    assert not (repo / ".gitignore").exists()
    # Idempotent: re-import must not append the rule again.
    assert exclude_awb_upload_tmp(repo, uid=None, gid=None) is False
    body = (repo / ".git" / "info" / "exclude").read_text(encoding="utf-8")
    assert body.count("/.awb-upload-tmp/") == 1


def test_exclude_appends_without_clobbering_existing_rules(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    _make_repo(repo)
    exclude_file = repo / ".git" / "info" / "exclude"
    exclude_file.parent.mkdir(parents=True, exist_ok=True)
    exclude_file.write_text("*.local", encoding="utf-8")  # no trailing newline

    assert exclude_awb_upload_tmp(repo, uid=None, gid=None) is True

    lines = exclude_file.read_text(encoding="utf-8").splitlines()
    assert lines[0] == "*.local"
    assert "/.awb-upload-tmp/" in lines


def _zip_dir(root: Path) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for path in sorted(root.rglob("*")):
            if path.is_file():
                zf.writestr(str(path.relative_to(root)).replace(os.sep, "/"), path.read_bytes())
    return buf.getvalue()


def test_extract_archive_normalizes_imported_repo(tmp_path: Path) -> None:
    source = tmp_path / "source"
    _make_repo(source)
    _to_crlf(source / "run.sh")
    _to_crlf(source / "notes.txt")

    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "import.zip").write_bytes(_zip_dir(source))

    result = fs_extract_archive(ws, "import.zip", delete_archive=True)

    assert result["git_normalize"] == {"normalized": True, "restored_entries": 2}
    assert b"\r\n" not in (ws / "run.sh").read_bytes()
    # Leftover staging dir must not surface as untracked in the imported repo.
    (ws / ".awb-upload-tmp").mkdir(exist_ok=True)
    (ws / ".awb-upload-tmp" / "leftover.zip").write_bytes(b"PK\x03\x04")
    assert _git(ws, "status", "--porcelain").stdout.strip() == ""


def test_extract_archive_without_git_skips_normalization(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("doc.txt", "line\r\n")
    (ws / "plain.zip").write_bytes(buf.getvalue())

    result = fs_extract_archive(ws, "plain.zip")

    assert result["git_normalize"] is None
    assert (ws / "doc.txt").read_bytes() == b"line\r\n"
