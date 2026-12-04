"""Make an imported Codex transcript resumable under the node's model provider."""
from __future__ import annotations

import os
import re
import stat
from pathlib import Path
from typing import Callable
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from awb_common import json_codec
from awb_common.ownership import open_operator_parent

_ROLLOUT_STAMP = re.compile(r"rollout-((\d{4})-(\d{2})-(\d{2})T\d{2}-\d{2}-\d{2})-")


def is_codex_import(session: dict, native: object) -> bool:
    if not isinstance(native, str) or session.get("title") != f"codex-{native}":
        return False
    try:
        return str(UUID(native)) == native and session.get("engine") == "codex"
    except ValueError:
        return False


def migrated_thread_id(session_id: str, native: str, provider: str) -> str:
    return str(uuid5(NAMESPACE_URL, f"kwork:codex-import:{session_id}:{native}:{provider}"))


def copy_imported_rollout(
    root: Path,
    home: Path,
    source: Path,
    native: str,
    provider: str,
    session_id: str,
    *,
    check_space: Callable[[int], None],
) -> str:
    """Publish a separate thread ID so Codex indexes it with the new provider.

    Keep the original and publish the copy atomically. A retry reuses the same
    destination and cannot replace a copy that Codex has already continued.
    """
    stamp = _ROLLOUT_STAMP.match(source.name)
    if not stamp or source.name != f"rollout-{stamp[1]}-{native}.jsonl":
        raise ValueError("invalid imported Codex rollout filename")
    migrated = migrated_thread_id(session_id, native, provider)
    target = home.joinpath("sessions", *stamp.groups()[1:], f"rollout-{stamp[1]}-{migrated}.jsonl")
    target_dir, target_name = open_operator_parent(
        root, target.relative_to(root).parts, uid=None, gid=None, mode=0o700,
    )
    try:
        try:
            existing = os.stat(target_name, dir_fd=target_dir, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            if not stat.S_ISREG(existing.st_mode):
                raise ValueError("invalid destination for imported Codex rollout")
            return migrated
        source_dir, source_name = open_operator_parent(
            root, source.relative_to(root).parts, uid=None, gid=None, create=False,
        )
        try:
            fd = os.open(source_name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source_dir)
        finally:
            os.close(source_dir)
        with os.fdopen(fd, "rb") as history:
            before = os.fstat(history.fileno())
            if not stat.S_ISREG(before.st_mode):
                raise ValueError("imported Codex rollout is not a regular file")
            first = json_codec.loads(history.readline())
            meta = first.get("payload") if isinstance(first, dict) and first.get("type") == "session_meta" else None
            if not isinstance(meta, dict) or meta.get("id") != native:
                raise ValueError("imported Codex rollout does not match the bound thread")
            header_end = history.tell()
            if meta.get("model_provider") == provider and not any(
                event is not None and event[2].get("model_provider_id") != provider
                for event in map(_settings_event, history)
            ):
                return native
            history.seek(header_end)
            meta.update(id=migrated, model_provider=provider)
            check_space(before.st_size)
            temp = f".kwork-import-{uuid4().hex}.tmp"
            fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=target_dir)
            try:
                with os.fdopen(fd, "wb") as output:
                    output.write(_jsonl(first))
                    for raw in history:
                        output.write(_rewrite_settings(raw, native, migrated, provider))
                    after = os.fstat(history.fileno())
                    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                        raise ValueError("imported Codex rollout changed while it was being copied")
                    output.flush()
                    os.fsync(output.fileno())
                try:
                    os.link(temp, target_name, src_dir_fd=target_dir, dst_dir_fd=target_dir, follow_symlinks=False)
                except FileExistsError:
                    existing = os.stat(target_name, dir_fd=target_dir, follow_symlinks=False)
                    if not stat.S_ISREG(existing.st_mode):
                        raise ValueError("invalid destination for imported Codex rollout")
            finally:
                os.unlink(temp, dir_fd=target_dir)
    finally:
        os.close(target_dir)
    return migrated


def _jsonl(record: dict) -> bytes:
    return json_codec.dump_bytes(record) + b"\n"


def _settings_event(raw: bytes) -> tuple[dict, dict, dict] | None:
    if b"thread_settings_applied" not in raw:
        return None
    record = json_codec.loads(raw)
    if not isinstance(record, dict) or record.get("type") != "event_msg":
        return None
    payload = record.get("payload")
    if not isinstance(payload, dict) or payload.get("type") != "thread_settings_applied":
        return None
    settings = payload.get("thread_settings")
    return (record, payload, settings) if isinstance(settings, dict) else None


def _rewrite_settings(raw: bytes, native: str, migrated: str, provider: str) -> bytes:
    parsed = _settings_event(raw)
    if parsed is None:
        return raw
    record, payload, settings = parsed
    settings["model_provider_id"] = provider
    if payload.get("thread_id") == native:
        payload["thread_id"] = migrated
    return _jsonl(record)
