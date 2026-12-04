"""Check desktop interruption candidates against the operator's engines and native history."""

from __future__ import annotations

import logging
import time
from pathlib import Path
from typing import Any

from awb_common import json_codec
from awb_common.store.types import Operator

from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX
from awb_common.resume_id import normalize_claude_resume_id, normalize_codex_resume_id
from awb_node.session.ccmgr import CcMgrError
from awb_node.session.codex_host import CodexError
from awb_node.workspace import fs

log = logging.getLogger(__name__)
_TAIL_BYTES = 512 * 1024


def _settled_in_transcript(agent: str, content: str) -> bool | None:
    """Read the last native turn boundary, ignoring unrelated and partial lines."""
    for line in reversed(content.splitlines()):
        try:
            row = json_codec.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict):
            continue
        if agent == "codex":
            payload = row.get("payload")
            if row.get("type") != "event_msg" or not isinstance(payload, dict):
                continue
            kind = payload.get("type")
            if kind in ("task_complete", "turn_complete"):
                return True
            if kind in ("task_started", "turn_started", "turn_aborted"):
                return False
        elif not row.get("isSidechain"):
            message = row.get("message")
            if not isinstance(message, dict):
                continue
            if row.get("type") == "user":
                return False
            if row.get("type") == "assistant":
                reason = message.get("stop_reason")
                if reason in ("end_turn", "stop_sequence", "refusal", "max_tokens"):
                    return True
                if reason == "tool_use":
                    return False
    return None


def _can_resume_from_history(
    operator: Operator,
    agent: str,
    native_id: str | None,
    files: list[dict[str, Any]],
) -> bool:
    if not native_id:
        return False
    suffix = f"-{native_id}.jsonl" if agent == "codex" else f"/{native_id}.jsonl"
    matches = [file for file in files if file["path"].endswith(suffix)]
    if agent == "claude-code":
        # Claude's main conversation is projects/<project>/<id>.jsonl.
        matches = [file for file in matches if Path(file["path"]).parent.parent.name == "projects"]
    if len(matches) != 1:
        return False
    file = matches[0]
    offset = max(0, file["size"] - _TAIL_BYTES)
    transcript = fs.read_agent_transcript(
        file["path"], agent=agent, home_dir=operator.home_dir, personal_root=operator.personal_root,
        offset=offset, max_bytes=_TAIL_BYTES,
    )
    if not transcript or not transcript["eof"] or transcript["reset"]:
        return False
    content = transcript["content"]
    if offset:
        content = content.partition("\n")[2]
    if content and not content.endswith("\n"):
        content = content.rpartition("\n")[0]
    settled = _settled_in_transcript(agent, content)
    return settled is False


def _claude_live_sessions(operator: Operator, host: Any) -> list[dict[str, Any]]:
    try:
        listing = host.request(operator, "session/list", {}, timeout=2.0)
    except CcMgrError as error:
        if error.code == "ccmgr_not_running":
            return []
        raise
    sessions = listing.get("sessions") if isinstance(listing, dict) else None
    if not isinstance(sessions, list):
        raise ValueError("invalid cc-mgr session list")
    return [item for item in sessions if item["alive"] or item["killing"]]


def _codex_loaded_threads(operator: Operator, host: Any) -> set[str]:
    try:
        listing = host.request(operator, "thread/loaded/list", {}, timeout=2.0)
    except CodexError as error:
        if error.code == "codex_not_running":
            return set()
        raise
    threads = listing.get("data") if isinstance(listing, dict) else None
    if not isinstance(threads, list) or not all(isinstance(tid, str) for tid in threads):
        raise ValueError("invalid Codex thread list")
    return set(threads)


def _codex_thread_is_inactive(operator: Operator, host: Any, thread_id: str) -> bool:
    result = host.request(
        operator, "thread/read", {"threadId": thread_id, "includeTurns": False}, timeout=1.0,
    )
    thread = result.get("thread") if isinstance(result, dict) else None
    status = thread.get("status") if isinstance(thread, dict) else None
    return isinstance(status, dict) and status.get("type") in ("idle", "notLoaded", "systemError")


def resumable_session_ids(
    operator: Operator, rows: list[dict[str, Any]], ccmgr: Any, codex: Any,
) -> tuple[list[str], bool]:
    """Return confirmed candidates and whether any node probe failed."""
    resumable: list[str] = []
    unavailable = False
    for engine, agent, host in (
        (ENGINE_CLAUDE, "claude-code", ccmgr),
        (ENGINE_CODEX, "codex", codex),
    ):
        candidates = [row for row in rows if row["engine"] == engine]
        if not candidates or host is None:
            continue
        try:
            if engine == ENGINE_CLAUDE:
                live = _claude_live_sessions(operator, host)
                live_ids = {item["sessionId"] for item in live}
                live_native_ids = {item.get("sdkSessionId") for item in live}
                # The execution binding is created with the desktop id as its title.
                # Exclude a live idle query too: it may have completed after the desktop disconnected.
                eligible = [
                    (row["id"], native_id)
                    for row in candidates
                    if (native_id := normalize_claude_resume_id(row.get("resume_id"))) not in live_native_ids
                    and row["title"] not in live_ids
                ]
            else:
                loaded = _codex_loaded_threads(operator, host)
                eligible = []
                deadline = time.monotonic() + 3.0
                for row in candidates:
                    native_id = normalize_codex_resume_id(row.get("resume_id"))
                    if native_id and native_id in loaded:
                        if time.monotonic() >= deadline:
                            unavailable = True
                            continue
                        try:
                            if not _codex_thread_is_inactive(operator, host, native_id):
                                continue
                        except CodexError:
                            unavailable = True
                            continue
                    eligible.append((row["id"], native_id))
            if not eligible:
                continue
            listing = fs.list_agent_transcripts(
                agent=agent, home_dir=operator.home_dir, personal_root=operator.personal_root,
            ) if any(native_id for _, native_id in eligible) else {"files": []}
        except (CcMgrError, CodexError, fs.FsError, OSError, ValueError, KeyError, TypeError):
            unavailable = True
            log.warning("could not check startup continuation candidates for %s", engine, exc_info=True)
            continue
        for sid, native_id in eligible:
            try:
                if _can_resume_from_history(operator, agent, native_id, listing["files"]):
                    resumable.append(sid)
            except (fs.FsError, OSError):
                unavailable = True
                log.warning("could not check native transcript for startup continuation", exc_info=True)
    return resumable, unavailable
