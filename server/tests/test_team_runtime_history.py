import json
import os
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from awb_node.team.native_history import transfer


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_only_authorized_native_history_enters_the_new_home(tmp_path, engine):
    src, dst, cwd = (tmp_path / n for n in ("old", "new", "work"))
    for p in (src, dst, cwd):
        p.mkdir()
    op = SimpleNamespace(unix_uid=os.getuid(), unix_gid=os.getgid())
    sid = str(uuid4())
    engine_home = Path(".xdt-server/v1") / (engine + "-home")
    if engine == "claude":
        import re
        rel = engine_home / "projects" / re.sub("[^a-zA-Z0-9]", "-", str(cwd)) / f"{sid}.jsonl"
        lines = [{"type": "assistant", "uuid": "boundary", "sessionId": sid, "cwd": str(cwd)},
                 {"type": "assistant", "uuid": "later", "sessionId": sid, "cwd": str(cwd)}]
    else:
        rel = engine_home / "sessions/2026/11/25" / f"rollout-2026-11-25T10-11-12-{sid}.jsonl"
        lines = [{"type": "session_meta", "payload": {"id": sid, "cwd": str(cwd)}}]
    history = src / rel
    history.parent.mkdir(parents=True)
    history.write_text("".join(json.dumps(line) + "\n" for line in lines))
    other = history.with_name(history.name.replace(sid, str(uuid4())))
    other.write_text("unrelated fixture")
    assert not transfer(op, engine, sid, src, tmp_path / "elsewhere", dst, cwd, legacy=True)
    assert transfer(op, engine, sid, src, cwd, dst, cwd,
                    through_assistant="boundary" if engine == "claude" else None)
    assert list(dst.rglob("*.jsonl")) == [dst / rel]
    assert json.loads((dst / rel).read_text()) == lines[0]
    (dst / rel).write_text("continued")
    assert transfer(op, engine, sid, src, cwd, dst, cwd)
    assert (dst / rel).read_text() == "continued"


def test_claude_migration_backfills_checkpoints_and_fork_only_uses_retained_snapshots(tmp_path):
    import re

    source, continuation, fork, cwd = (tmp_path / name for name in ("old", "new", "fork", "work"))
    for root in (source, continuation, fork, cwd):
        root.mkdir()
    op = SimpleNamespace(unix_uid=os.getuid(), unix_gid=os.getgid())
    sid = str(uuid4())
    base = Path(".xdt-server/v1/claude-home")
    relative_transcript = base / "projects" / re.sub("[^a-zA-Z0-9]", "-", str(cwd)) / f"{sid}.jsonl"
    transcript = source / relative_transcript
    transcript.parent.mkdir(parents=True)
    backups = base / "file-history" / sid
    old_checkpoints = source / backups
    old_checkpoints.mkdir(parents=True)
    for name in ("keep@v1", "later@v2", "unreferenced", "hardlink-source"):
        (old_checkpoints / name).write_text(name)
    (old_checkpoints / "symbolic").symlink_to(transcript)
    (old_checkpoints / "hardlink").hardlink_to(old_checkpoints / "hardlink-source")
    (old_checkpoints.parent / str(uuid4())).mkdir()
    records = [
        {"type": "user", "uuid": "user-1", "sessionId": sid, "cwd": str(cwd)},
        {"type": "file-history-snapshot", "snapshot": {"trackedFileBackups": {
            "keep": {"backupFileName": "keep@v1"}, "bad": {"backupFileName": "symbolic"},
            "outside": {"backupFileName": "../other"}, "hard": {"backupFileName": "hardlink"},
        }}},
        {"type": "assistant", "uuid": "boundary", "sessionId": sid, "cwd": str(cwd)},
        {"type": "file-history-snapshot", "snapshot": {"trackedFileBackups": {
            "keep": {"backupFileName": "later@v2"},
        }}},
    ]
    transcript.write_text("".join(json.dumps(row) + "\n" for row in records))
    continued = continuation / relative_transcript
    continued.parent.mkdir(parents=True)
    continued.write_text("a newer scoped transcript")
    assert transfer(op, "claude", sid, source, cwd, continuation, cwd, legacy=True)
    assert continued.read_text() == "a newer scoped transcript"
    assert sorted(p.name for p in (continuation / backups).iterdir()) == ["keep@v1", "later@v2"]

    assert transfer(op, "claude", sid, source, cwd, fork, cwd, through_assistant="boundary")
    assert [json.loads(line) for line in (fork / relative_transcript).read_text().splitlines()] == records[:3]
    assert sorted(p.name for p in (fork / backups).iterdir()) == ["keep@v1"]
    assert (fork / backups / "keep@v1").stat().st_uid == op.unix_uid
    assert (fork / backups / "keep@v1").stat().st_mode & 0o777 == 0o600


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_control_migrates_old_native_session_before_any_resume(tmp_path, engine):
    import re

    from awb_node.team.engines import EngineError
    from awb_node.team.runner import TeamRunner

    src, dst, cwd = (tmp_path / name for name in ("old", "new", "work"))
    for root in (src, dst, cwd):
        root.mkdir()
    op = SimpleNamespace(unix_uid=os.getuid(), unix_gid=os.getgid(), home_dir=str(src))
    sid = str(uuid4())
    base = Path(".xdt-server/v1") / (engine + "-home")
    if engine == "claude":
        path = base / "projects" / re.sub("[^a-zA-Z0-9]", "-", str(cwd)) / f"{sid}.jsonl"
        row = {"type": "assistant", "uuid": "anchor", "sessionId": sid, "cwd": str(cwd)}
    else:
        path = base / "archived_sessions" / f"rollout-2026-11-25T10-11-12-{sid}.jsonl"
        row = {"type": "session_meta", "payload": {"id": sid, "cwd": str(cwd)}}
    history = src / path
    history.parent.mkdir(parents=True)
    history.write_text(json.dumps(row) + "\n")
    req = SimpleNamespace(runtime_scope=SimpleNamespace(home=dst, cwd=cwd), resume_id=None)
    payload = {"chat_id": "chat", "run_id": "run", "engine": engine, "workspace": {"project_id": "project"}}
    legacy = {"run_id": "run", "session_id": sid, "work_dir": str(cwd), "project_id": "project"}
    envelope = {"chat_id": "chat", "run_id": "run", "command": {
        "anchor": {"run_id": "run", "session_id": sid}, "legacy_native_history": legacy,
    }}
    with pytest.raises(EngineError, match="does not belong"):
        TeamRunner.migrate_control_history(op, {**payload, "workspace": {"project_id": "other"}}, req, envelope)
    assert not list(dst.rglob("*.jsonl"))
    TeamRunner.migrate_control_history(op, payload, req, envelope)
    assert json.loads((dst / path).read_text()) == row
