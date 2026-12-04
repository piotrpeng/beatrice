"""Real files / Git coverage. POSIX safety tests require Linux, never mocked safe."""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

# Import-only compatibility, matching test_team_fork_workspace. These constants
# are never used to simulate successful POSIX reads on Windows.
with patch.object(os, "O_DIRECTORY", getattr(os, "O_DIRECTORY", 0), create=True), \
        patch.object(os, "O_NOFOLLOW", getattr(os, "O_NOFOLLOW", 0), create=True):
    from awb_node.git import savepoints
    from awb_node.team import turn_changes
    from awb_node.team.turn_changes import TurnChanges


linux = pytest.mark.skipif(os.name != "posix", reason="requires Linux openat/O_NOFOLLOW and real uid/gid")


@pytest.fixture
def workspace(tmp_path):
    root = tmp_path / "operator"
    cwd = root / "workspaces" / "scratch"
    cwd.mkdir(parents=True)
    op = SimpleNamespace(personal_root=str(root), unix_uid=os.getuid() if os.name == "posix" else None,
                         unix_gid=os.getgid() if os.name == "posix" else None,
                         unix_user="test-operator", home_dir=None, name="test-operator")
    return op, cwd


def preimage(capture, path, text="", exists=True, **extra):
    capture.observe({"type": "x-kwork-file-preimage",
                     "data": {"path": str(path), "exists": exists, "text": text, **extra}})


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, check=True).stdout


@pytest.fixture
def repo(workspace):
    if os.name != "posix":
        pytest.skip("real Git/operator capture requires Linux")
    if not shutil.which("git"):
        pytest.skip("requires Git executable")
    op, cwd = workspace
    git(cwd, "init", "-q")
    git(cwd, "config", "user.name", "Test")
    git(cwd, "config", "user.email", "test@example.invalid")
    (cwd / "seed.txt").write_bytes(b"seed\n")
    git(cwd, "add", "-A")
    git(cwd, "commit", "-qm", "seed")
    return op, cwd


def snapshot(op, cwd, kind, run="run-1", sid="team-chat-one"):
    result = savepoints.capture(cwd, op, session_id=sid, kind=kind, anchor=run)
    return {"commit": result["commit"], "run_id": run, "session_id": sid}


@linux
def test_nongit_first_preimage_and_exact_eof(workspace):
    op, cwd = workspace
    path = cwd / "actual.txt"
    path.write_bytes(b"original\nlast")
    capture = TurnChanges(op, str(cwd))
    preimage(capture, path, "original\nlast")
    path.write_bytes(b"intermediate\n")
    preimage(capture, "actual.txt", "intermediate\n")
    path.write_bytes(b"final\n")
    result = capture.complete("native-one", None, None)
    assert result == {"type": "team_turn_change_set", "native_turn_id": "native-one",
                      "provider": "claude-code", "cwd": str(cwd), "phase": "completed",
                      "isComplete": True, "hasOpaqueWrite": False, "incompleteReasons": [],
                      "diff": "diff --git a/actual.txt b/actual.txt\n--- a/actual.txt\n+++ b/actual.txt\n"
                              "@@ -1,2 +1 @@\n-original\n-last\n\\ No newline at end of file\n+final\n"}
    assert capture.complete("native-one", None, None) is None
    assert not (cwd / ".git").exists()


@linux
@pytest.mark.parametrize("before,after", [(None, "created\n"), ("deleted\n", None), (None, ""), ("", None)])
def test_nongit_create_delete_and_empty_files(workspace, before, after):
    op, cwd = workspace
    path = cwd / "file with space.txt"
    if before is not None:
        path.write_text(before, encoding="utf-8")
    capture = TurnChanges(op, str(cwd))
    preimage(capture, path, before or "", exists=before is not None)
    if after is None:
        path.unlink()
    else:
        path.write_text(after, encoding="utf-8")
    event = capture.complete("native", None, None)
    assert event["isComplete"]
    assert ("new file mode" if before is None else "deleted file mode") in event["diff"]
    if before or after:
        assert "/dev/null" in event["diff"]


@linux
@pytest.mark.parametrize("name", ["file with space.txt", "中文 文件.txt", 'quote"file.txt'])
@pytest.mark.parametrize("before,after", [("old\nlast", "new\n"), ("old\r\n", "new\r\n"),
                                         (None, "added"), ("removed", None), (None, "")])
def test_nongit_patch_applies_and_reverses_without_git_repo(workspace, name, before, after):
    if not shutil.which("git"):
        pytest.skip("requires git apply executable, not a repository")
    op, cwd = workspace
    path = cwd / name
    if before is not None:
        path.write_bytes(before.encode())
    capture = TurnChanges(op, str(cwd))
    preimage(capture, path, before or "", exists=before is not None)
    if after is None:
        path.unlink()
    else:
        path.write_bytes(after.encode())
    event = capture.complete("native", None, None)
    assert event["isComplete"]
    if path.exists():
        path.unlink()
    if before is not None:
        path.write_bytes(before.encode())
    raw = event["diff"].encode()
    subprocess.run(["git", "apply", "--check"], cwd=cwd, input=raw, check=True, capture_output=True)
    subprocess.run(["git", "apply"], cwd=cwd, input=raw, check=True, capture_output=True)
    assert (path.read_bytes() if path.exists() else None) == (after.encode() if after is not None else None)
    subprocess.run(["git", "apply", "--reverse"], cwd=cwd, input=raw, check=True, capture_output=True)
    assert (path.read_bytes() if path.exists() else None) == (before.encode() if before is not None else None)
    assert not (cwd / ".git").exists()


@linux
def test_unchanged_returns_none_and_opaque_is_explicit(workspace):
    op, cwd = workspace
    (cwd / "same").write_bytes(b"same\n")
    capture = TurnChanges(op, str(cwd))
    preimage(capture, "same", "same\n")
    assert capture.complete("native", None, None) is None
    capture = TurnChanges(op, str(cwd))
    capture.observe({"type": "x-kwork-opaque-write", "data": {"toolName": "Bash"}})
    event = capture.complete("native", None, None)
    assert event["diff"] == ""
    assert event["hasOpaqueWrite"] and not event["isComplete"]
    assert event["incompleteReasons"] == ["opaque-tool"]


@linux
@pytest.mark.parametrize("data,reason", [({"tooLarge": True}, "file-too-large"),
                                        ({"error": "EACCES"}, "read-failed"),
                                        ({"text": "binary\0data"}, "binary-file"),
                                        ({"exists": False, "text": "invented"}, "read-failed")])
def test_unreadable_preimage_never_replaced_by_later_text(workspace, data, reason):
    op, cwd = workspace
    (cwd / "file").write_bytes(b"original\n")
    capture = TurnChanges(op, str(cwd))
    preimage(capture, "file", "original\n", **{k: v for k, v in data.items() if k not in {"text", "exists"}})
    # Exercise malformed/binary states in their own first observation.
    if "text" in data or "exists" in data:
        capture = TurnChanges(op, str(cwd))
        capture.observe({"type": "x-kwork-file-preimage", "data": {"path": "file", "exists": True, **data}})
    preimage(capture, "file", "later\n")
    (cwd / "file").write_bytes(b"changed\n")
    event = capture.complete("native", None, None)
    assert event["diff"] == ""
    assert reason in event["incompleteReasons"]


@linux
@pytest.mark.parametrize("path", ["../escape", "/etc/passwd", ".ssh/id_rsa", "nested/.env", ".npmrc",
                                 "secrets/data.txt", ".docker/config.json", "auth.json", "token.pfx"])
def test_outside_and_sensitive_paths_never_upload_preimage(workspace, path):
    op, cwd = workspace
    capture = TurnChanges(op, str(cwd))
    preimage(capture, path, "credential-that-must-never-leak")
    event = capture.complete("native", None, None)
    assert not event["isComplete"]
    assert "credential-that-must-never-leak" not in str(event)


@linux
@pytest.mark.parametrize("kind", ["leaf-symlink", "ancestor-symlink", "hardlink"])
def test_real_links_rejected_before_and_after_capture(workspace, tmp_path, kind):
    op, cwd = workspace
    secret = tmp_path / "secret"
    secret.write_bytes(b"private bytes\n")
    path = cwd / "linked"
    if kind == "leaf-symlink":
        path.symlink_to(secret)
    elif kind == "ancestor-symlink":
        path.symlink_to(tmp_path, target_is_directory=True)
        path = path / "secret"
    else:
        os.link(secret, path)
    capture = TurnChanges(op, str(cwd))
    preimage(capture, path, "private bytes\n")
    event = capture.complete("native", None, None)
    assert not event["isComplete"] and event["diff"] == ""
    # Replacement after the first valid observation must also be rejected.
    safe = cwd / "safe"
    safe.write_bytes(b"old\n")
    capture = TurnChanges(op, str(cwd))
    preimage(capture, "safe", "old\n")
    safe.unlink()
    safe.symlink_to(secret)
    event = capture.complete("native", None, None)
    assert not event["isComplete"] and "private bytes" not in event["diff"]


@linux
def test_symlink_workspace_ancestor_rejected(workspace):
    op, cwd = workspace
    alias = cwd.parent / "alias"
    alias.symlink_to(cwd, target_is_directory=True)
    capture = TurnChanges(op, str(alias))
    preimage(capture, "new", "", exists=False)
    (cwd / "new").write_bytes(b"not exposed\n")
    event = capture.complete("native", None, None)
    assert not event["isComplete"] and not event["diff"]


@linux
@pytest.mark.skipif(not hasattr(os, "geteuid") or (hasattr(os, "geteuid") and os.geteuid() != 0),
                    reason="requires root to create a genuinely foreign-owned file")
def test_foreign_owner_real_chown(workspace):
    op, cwd = workspace
    path = cwd / "foreign"
    path.write_bytes(b"private\n")
    os.chown(path, 65534, 65534)
    capture = TurnChanges(op, str(cwd))
    preimage(capture, path, "private\n")
    event = capture.complete("native", None, None)
    assert not event["isComplete"] and not event["diff"]


@linux
def test_capture_limits_are_whole_patches(workspace, monkeypatch):
    op, cwd = workspace
    monkeypatch.setattr(turn_changes, "MAX_CAPTURE_FILE_BYTES", 8)
    (cwd / "large").write_bytes(b"0123456789")
    capture = TurnChanges(op, str(cwd))
    preimage(capture, "large", "small")
    event = capture.complete("native", None, None)
    assert event["incompleteReasons"] == ["file-too-large"] and not event["diff"]
    (cwd / "file").write_bytes(b"new\n")
    monkeypatch.setattr(turn_changes, "MAX_CAPTURE_TOTAL_BYTES", 5)
    capture = TurnChanges(op, str(cwd))
    preimage(capture, "file", "old\n")
    event = capture.complete("native", None, None)
    assert event["incompleteReasons"] == ["diff-too-large"] and event["diff"] == ""


@linux
def test_after_binary_or_invalid_utf8_degrades(workspace):
    op, cwd = workspace
    for raw in (b"binary\0", b"\xff"):
        (cwd / "file").write_bytes(b"before\n")
        capture = TurnChanges(op, str(cwd))
        preimage(capture, "file", "before\n")
        (cwd / "file").write_bytes(raw)
        event = capture.complete("native", None, None)
        assert not event["isComplete"] and event["diff"] == ""


@linux
def test_real_registered_git_snapshots_ignore_later_worktree(repo):
    op, cwd = repo
    before = snapshot(op, cwd, "turn-start")
    head = git(cwd, "rev-parse", "HEAD")
    index = git(cwd, "ls-files", "--stage")
    (cwd / "seed.txt").write_bytes(b"after\n")
    (cwd / "new.txt").write_bytes(b"new\n")
    after = snapshot(op, cwd, "after-edit")
    capture = TurnChanges(op, str(cwd))
    capture.observe({"type": "x-kwork-opaque-write", "data": {"toolName": "Bash"}})
    (cwd / "seed.txt").write_bytes(b"unrelated later change\n")
    event = capture.complete("native", before, after)
    assert event["isComplete"] and event["hasOpaqueWrite"]
    assert "-seed\n+after\n" in event["diff"]
    assert "new file mode" in event["diff"] and "unrelated later change" not in event["diff"]
    assert git(cwd, "rev-parse", "HEAD") == head
    assert git(cwd, "ls-files", "--stage") == index


@linux
@pytest.mark.parametrize("tamper", ["commit", "run", "session", "missing", "kind"])
def test_unregistered_or_mismatched_snapshots_degrade(repo, tamper):
    op, cwd = repo
    before = snapshot(op, cwd, "turn-start")
    (cwd / "seed.txt").write_bytes(b"changed\n")
    after = snapshot(op, cwd, "after-edit")
    if tamper == "commit":
        after["commit"] = git(cwd, "rev-parse", "HEAD").decode().strip()
    elif tamper == "run":
        after["run_id"] = "another-run"
    elif tamper == "session":
        after["session_id"] = "team-chat-other"
    elif tamper == "kind":
        after = before.copy()
    else:
        after = None
    event = TurnChanges(op, str(cwd)).complete("native", before, after)
    assert not event["isComplete"] and event["diff"] == ""


@linux
def test_git_sensitive_blobs_excluded_without_truncating_safe_patch(repo):
    op, cwd = repo
    before = snapshot(op, cwd, "turn-start")
    # A tracked secret can predate snapshot exclusions; never expose its blob.
    (cwd / "credentials.json").write_bytes(b'{"token":"secret"}\n')
    git(cwd, "add", "credentials.json")
    (cwd / "seed.txt").write_bytes(b"safe change\n")
    after = snapshot(op, cwd, "after-edit")
    event = TurnChanges(op, str(cwd)).complete("native", before, after)
    assert "safe change" in event["diff"]
    assert "token" not in event["diff"] and "secret" not in event["diff"]


@linux
def test_git_no_change_and_deleted_file(repo):
    op, cwd = repo
    before = snapshot(op, cwd, "turn-start")
    after = snapshot(op, cwd, "after-edit")
    assert TurnChanges(op, str(cwd)).complete("native", before, after) is None
    before = snapshot(op, cwd, "turn-start", run="run-2")
    (cwd / "seed.txt").unlink()
    after = snapshot(op, cwd, "after-edit", run="run-2")
    event = TurnChanges(op, str(cwd)).complete("native", before, after)
    assert event["isComplete"] and "deleted file mode" in event["diff"]
    assert "-seed\n" in event["diff"]


@pytest.mark.skipif(os.name == "posix", reason="exercises explicit non-POSIX rejection")
def test_windows_capture_is_not_reported_as_posix_verified(workspace):
    op, cwd = workspace
    (cwd / "file").write_bytes(b"new\n")
    capture = TurnChanges(op, str(cwd))
    preimage(capture, "file", "old\n")
    event = capture.complete("native", None, None)
    assert not event["isComplete"] and event["diff"] == ""


def test_opaque_metadata_requires_no_filesystem_or_git(workspace):
    op, cwd = workspace
    capture = TurnChanges(op, str(cwd))
    capture.observe({"type": "assistant", "content": []})
    capture.observe({"type": "x-kwork-opaque-write", "data": {"toolName": "mcp__write"}})
    event = capture.complete("native", None, None)
    assert event["incompleteReasons"] == ["opaque-tool"] and not event["isComplete"]


@linux
def test_git_patch_uses_a_fixed_number_of_git_calls_and_keeps_per_file_checks(repo, monkeypatch):
    """改动文件再多，取 diff 也只起固定几个 git（以前每个文件 5 个）；二进制、超大、软链照旧按文件跳过并记原因。"""
    from awb_node.team import turn_changes

    op, cwd = repo
    before = snapshot(op, cwd, "turn-start")
    for n in range(40):
        (cwd / f"f{n:02d}.txt").write_bytes(f"line {n}\n".encode())
    (cwd / "seed.txt").write_bytes(b"seed changed\n")
    (cwd / "blob.bin").write_bytes(b"\x00\x01binary")
    (cwd / "huge.txt").write_bytes(b"x" * 64)
    os.symlink("seed.txt", cwd / "link")
    after = snapshot(op, cwd, "after-edit")
    monkeypatch.setattr(turn_changes, "MAX_CAPTURE_FILE_BYTES", 32)
    calls = []
    real = savepoints._run_ok
    monkeypatch.setattr(savepoints, "_run_ok", lambda root, args, **kw: calls.append(args[0]) or real(root, args, **kw))
    event = TurnChanges(op, str(cwd)).complete("native", before, after)
    git_calls = [c for c in calls if c != "log"]  # 核对快照登记的那次 log 不算
    assert len(git_calls) <= 4, git_calls
    assert event["diff"].count("diff --git ") == 41
    assert "+line 39\n" in event["diff"] and "-seed\n+seed changed\n" in event["diff"]
    assert "blob.bin" not in event["diff"] and "huge.txt" not in event["diff"] and "a/link" not in event["diff"]
    # 软链在打开那一步就被拒（O_NOFOLLOW），和以前一样记 read-failed
    assert set(event["incompleteReasons"]) == {"binary-file", "file-too-large", "read-failed"}
