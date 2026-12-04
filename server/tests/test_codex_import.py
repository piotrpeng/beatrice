import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

import pytest

from awb_common import fs_identity
from awb_node.session.codex_import import copy_imported_rollout, is_codex_import

NATIVE = "00000000-0000-4000-8000-000000000001"
STAMP = "2026-11-19T12-30-00"


def _rollout(home: Path, thread_id: str) -> Path:
    return home / "sessions" / "2026" / "11" / "19" / f"rollout-{STAMP}-{thread_id}.jsonl"


def _history(tmp_path: Path) -> tuple[Path, Path, bytes]:
    home = tmp_path / "home"
    source = _rollout(home, NATIVE)
    source.parent.mkdir(parents=True)
    records = [
        {"type": "session_meta", "payload": {"id": NATIVE, "model_provider": "custom", "cwd": "D:\\demo"}},
        {"type": "event_msg", "payload": {"type": "thread_settings_applied", "thread_id": NATIVE,
            "thread_settings": {"model_provider_id": "custom", "model": "gpt-5.4"}}},
        {"type": "response_item", "payload": {"type": "function_call", "call_id": "call_1", "arguments": "{}"}},
    ]
    raw = "".join(json.dumps(record) + "\n" for record in records).encode()
    source.write_bytes(raw)
    return home, source, raw


@pytest.mark.parametrize("provider", ["awbgw", "openai"])
def test_migrate_metadata_and_preserve_history_on_retry(tmp_path: Path, provider: str) -> None:
    home, source, raw = _history(tmp_path)
    sizes = []
    thread_id = copy_imported_rollout(tmp_path, home, source, NATIVE, provider, "sess_a", check_space=sizes.append)
    assert thread_id != NATIVE
    result = _rollout(home, thread_id)
    lines = result.read_bytes().splitlines()
    assert json.loads(lines[0])["payload"] == {"id": thread_id, "model_provider": provider, "cwd": "D:\\demo"}
    snapshot = json.loads(lines[1])["payload"]
    assert snapshot["thread_id"] == thread_id
    assert snapshot["thread_settings"] == {"model_provider_id": provider, "model": "gpt-5.4"}
    assert lines[2] == raw.splitlines()[2]
    assert source.read_bytes() == raw
    newest = result.read_bytes() + b'{"type":"response_item"}\n'
    result.write_bytes(newest)
    assert copy_imported_rollout(tmp_path, home, source, NATIVE, provider, "sess_a", check_space=sizes.append) == thread_id
    assert result.read_bytes() == newest
    assert sizes == [len(raw)]


def test_header_alone_does_not_decide_the_saved_provider(tmp_path: Path) -> None:
    home, source, raw = _history(tmp_path)
    source.write_bytes(raw.replace(b'"model_provider": "custom"', b'"model_provider": "awbgw"'))
    migrated = copy_imported_rollout(tmp_path, home, source, NATIVE, "awbgw", "sess_a", check_space=lambda _: None)
    assert migrated != NATIVE
    assert b'"model_provider_id":"awbgw"' in _rollout(home, migrated).read_bytes()


def test_current_provider_keeps_native_thread(tmp_path: Path) -> None:
    home, source, raw = _history(tmp_path)
    source.write_bytes(raw.replace(b'"custom"', b'"awbgw"'))
    assert copy_imported_rollout(
        tmp_path, home, source, NATIVE, "awbgw", "sess_a", check_space=lambda _: pytest.fail("no copy needed"),
    ) == NATIVE
    assert list(source.parent.iterdir()) == [source]


def test_only_imported_native_id_matches() -> None:
    row = {"title": f"codex-{NATIVE}", "engine": "codex"}
    assert is_codex_import(row, NATIVE)
    assert not is_codex_import(row, "elsewhere")
    assert not is_codex_import({**row, "engine": "claude"}, NATIVE)
    assert not is_codex_import({"title": "codex-../rollout", "engine": "codex"}, "../rollout")


def test_symlink_source_is_rejected(tmp_path: Path) -> None:
    home, source, raw = _history(tmp_path)
    other = tmp_path / "other"
    other.write_bytes(raw)
    source.unlink()
    source.symlink_to(other)
    with pytest.raises(OSError):
        copy_imported_rollout(tmp_path, home, source, NATIVE, "awbgw", "sess_a", check_space=lambda _: None)
    assert other.read_bytes() == raw
    assert list(source.parent.iterdir()) == [source]


@pytest.mark.skipif(not fs_identity.enabled(), reason="requires Linux root to exercise operator ownership")
def test_operator_can_continue_the_migrated_rollout() -> None:
    uid = gid = 65534
    with TemporaryDirectory(prefix="acc-codex-import-") as directory:
        root = Path(directory)
        os.chown(root, uid, gid)
        with fs_identity.as_operator(uid, gid):
            home, source, _ = _history(root)
            thread_id = copy_imported_rollout(root, home, source, NATIVE, "awbgw", "sess_a", check_space=lambda _: None)
            result = _rollout(home, thread_id)
            assert result.read_bytes()
            with result.open("ab") as f:
                f.write(b"\n")
        metadata = result.stat()
        assert (metadata.st_uid, metadata.st_gid, metadata.st_mode & 0o777) == (uid, gid, 0o600)
