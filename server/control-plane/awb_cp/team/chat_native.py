"""私人对话原始事件、交互与控制命令。对象批次不可变，数据库游标在同一事务提交。"""
from __future__ import annotations

import json
import logging
import posixpath
import re
import uuid
from types import SimpleNamespace
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Body, Depends, Header, Query, Request
from sqlalchemy import event, func, or_, select
from sqlalchemy.orm import Session

from awb_common import json_codec
from awb_cp.team import desktop_host, models as tm, project_access as access
from awb_cp.team.usage import TOKEN_FIELDS
from awb_cp.team.core import (ACTOR_MEMBER, TeamConflict, TeamContext, TeamError, TeamForbidden, TeamNotFound, after_commit,
                              authenticate_node, iso, iso_after, new_id, ok, user_dependency)
from awb_common.objectstore import ObjectNotFound


log = logging.getLogger(__name__)
_UPLOADS = "team_native_chat_uploads"
_FORK_BATCH_MAX_EVENTS = 2000
_FORK_BATCH_MAX_BYTES = 1024 * 1024


@event.listens_for(Session, "after_soft_rollback")
def _rollback_uploads(session, previous_transaction):
    pending = session.info.get(_UPLOADS, [])
    retained = []
    for store, key, chain in pending:
        if previous_transaction in chain or (previous_transaction.parent is None and not chain):
            store.delete(key)
        else:
            retained.append((store, key, chain))
    session.info[_UPLOADS] = retained


@event.listens_for(Session, "after_commit")
def _commit_uploads(session):
    # 保存点 release 也发 after_commit；外层还可能回滚，因此只在根事务提交时清空。
    if session.get_nested_transaction() is None:
        session.info.pop(_UPLOADS, None)


def locked_chat(session, chat_id: str) -> tm.TeamChat:
    chat = session.get(tm.TeamChat, chat_id, with_for_update=True, populate_existing=True)
    if chat is None:
        raise TeamNotFound("chat not found", "team_chat_not_found")
    if not chat.generation:
        chat.generation = uuid.uuid4().hex
    return chat


def run_generation(run: tm.TeamRun) -> str | None:
    return (run.context_json or {}).get("generation")


def validate_report(session, run: tm.TeamRun, body: dict) -> tm.TeamChat | None:
    if not run.chat_id:
        return None
    chat = locked_chat(session, run.chat_id)
    generation = body.get("generation")
    if not isinstance(generation, str) or not generation:
        raise TeamError("generation is required", "team_chat_generation_required")
    if generation != chat.generation or generation != run_generation(run):
        raise TeamConflict("chat generation changed", "team_chat_stale_generation")
    if "chat_temp_dir" in body:
        root = body["chat_temp_dir"]
        suffix = "/tmp/chats/" + chat.id
        if not isinstance(root, str) or not root.startswith("/") or posixpath.normpath(root) != root or not root.endswith(suffix):
            raise TeamError("invalid chat_temp_dir", "team_chat_invalid_root")
        # 归属节点经鉴权上报其实际 personal_root；root 只在该节点的专属只读接口使用。
        chat.chat_temp_dir = root
    return chat


def visible_event(envelope: dict) -> bool:
    if envelope.get("direction") != "inbound":
        return False
    event = envelope.get("event") or {}
    kind = event.get("type", "")
    method = event.get("method", "")
    if kind in {"system", "team_run_started", "team_run_finished", "result", "control_request", "control_response"}:
        return False
    if kind == "team_history_message":
        return event.get("message", {}).get("type") in {"text", "thinking", "tool_use", "tool_result", "error"}
    if kind == "user":
        content = (event.get("message") or {}).get("content")
        return isinstance(content, list) and any(isinstance(c, dict) and c.get("type") == "tool_result" for c in content)
    if kind in {"assistant", "stream_event"}:
        return bool(event.get("message") or event.get("event"))
    return method in {"item/started", "item/completed", "item/agentMessage/delta", "item/reasoning/textDelta",
                      "item/commandExecution/outputDelta", "item/fileChange/outputDelta"}


def _publish(session, chat, name, payload):
    from awb_cp.team.chat import _publish_chat
    _publish_chat(session, chat, name, payload)


def _write_batch(ctx, session, chat, run, envelopes):
    if not envelopes:
        return
    first = int(chat.high_watermark or 0) + 1
    for seq, envelope in enumerate(envelopes, first):
        envelope["seq"] = seq
    key = f"team/chat-events/{chat.id}/{first}-{uuid.uuid4().hex}.json"
    ctx.objects.put_bytes(key, json_codec.dump_bytes(envelopes),
                          content_type="application/json")
    chain, transaction = [], session.get_nested_transaction() or session.get_transaction()
    while transaction is not None:
        chain.append(transaction)
        transaction = transaction.parent
    session.info.setdefault(_UPLOADS, []).append((ctx.objects, key, chain))
    session.add(tm.TeamChatEventBatch(
        chat_id=chat.id, first_seq=first, last_seq=envelopes[-1]["seq"], run_id=run.id,
        first_run_seq=envelopes[0]["run_seq"], last_run_seq=envelopes[-1]["run_seq"], object_key=key,
        visible_output=any(visible_event(e) for e in envelopes), created_at=iso()))
    chat.high_watermark = envelopes[-1]["seq"]
    for envelope in envelopes:
        _publish(session, chat, "chat:engine_event", envelope)
    session.flush()


def _write_fork_batches(ctx, session, chat, envelopes):
    """Bound immutable objects by contiguous run, event count and encoded JSON bytes.

    A single oversized SDK event must remain intact; write it alone rather than drop it.
    Size the final seq-bearing envelope, including JSON array separators, before flushing.
    """
    for seq, envelope in enumerate(envelopes, int(chat.high_watermark or 0) + 1):
        envelope["seq"] = seq
    for batch in _chunks(envelopes):
        _write_batch(ctx, session, chat, SimpleNamespace(id=batch[0]["run_id"]), batch)


def _chunks(envelopes):
    """按「同一轮连续、不超过条数和编码后字节数」切成一个个对象；单条超大的事件独占一个对象，不丢。"""
    batch, size = [], 2
    for envelope in envelopes:
        encoded_size = len(json_codec.dump_bytes(envelope))
        if batch and (batch[-1]["run_id"] != envelope["run_id"] or
                      len(batch) >= _FORK_BATCH_MAX_EVENTS or
                      size + 1 + encoded_size > _FORK_BATCH_MAX_BYTES):
            yield batch
            batch, size = [], 2
        size += encoded_size + bool(batch)
        batch.append(envelope)
    if batch:
        yield batch


def migrate_history(ctx, session, chat):
    """首次回放迁移旧数据，明确标识历史投影，不把投影冒充 SDK 消息。"""
    if chat.raw_migrated:
        return
    runs = {r.id: r for r in session.scalars(select(tm.TeamRun).where(tm.TeamRun.chat_id == chat.id))
            if not run_generation(r)}
    counts: dict[str, int] = {}
    legacy = list(session.scalars(select(tm.TeamChatMessage).where(tm.TeamChatMessage.chat_id == chat.id)
                                  .order_by(tm.TeamChatMessage.created_at, tm.TeamChatMessage.id)))
    logs = {rid: list(session.scalars(select(tm.TeamRunMessage).where(tm.TeamRunMessage.run_id == rid)
                                     .order_by(tm.TeamRunMessage.seq))) for rid in runs}
    migrated_logs = set()
    for message in legacy:
        run = runs.get(message.run_id)
        if run is None:
            continue
        items = []
        # 用户消息在前；有执行输出时最终文本留在原表，不重复加入回放。
        if message.role == "user" or not logs[run.id]:
            items.append((message.role == "user", {"role": message.role, "content": message.content,
                          "type": "text", "id": message.id}, message.created_at))
        if message.role == "assistant" and run.id not in migrated_logs:
            items.extend((False, {"type": m.type, "tool": m.tool, "call_id": m.call_id,
                                  "content": m.content, "input": m.input_json, "output": m.output,
                                  "output_truncated": m.output_truncated}, m.created_at) for m in logs[run.id])
            migrated_logs.add(run.id)
        envelopes = []
        for inbound, data, created in items:
            counts[run.id] = counts.get(run.id, 0) + 1
            envelopes.append({"chat_id": chat.id, "run_id": run.id, "engine": run.engine,
                              "run_seq": counts[run.id], "generation": run_generation(run) or chat.generation,
                              "direction": "outbound" if inbound else "inbound",
                              "event": {"type": "team_history_message", "message": data}, "created_at": created})
        _write_batch(ctx, session, chat, run, envelopes)
    for rid, rows in logs.items():
        if rid in migrated_logs or not rows:
            continue
        run = runs[rid]
        envelopes = []
        for row in rows:
            counts[rid] = counts.get(rid, 0) + 1
            envelopes.append({"chat_id": chat.id, "run_id": rid, "engine": run.engine,
                              "run_seq": counts[rid], "generation": run_generation(run) or chat.generation,
                              "direction": "inbound", "created_at": row.created_at,
                              "event": {"type": "team_history_message", "message": {
                                  "type": row.type, "content": row.content, "input": row.input_json,
                                  "tool": row.tool, "call_id": row.call_id, "output": row.output,
                                  "output_truncated": row.output_truncated}}})
        _write_batch(ctx, session, chat, run, envelopes)
    chat.raw_migrated = True
    session.flush()


def event_page(ctx, session, chat, after_seq=0, limit=200):
    """只读这一页用到的批次对象；不全量扫历史。"""
    migrate_history(ctx, session, chat)
    # 读接口不锁对话行，读到 chat 之后才提交的批次不能越过它的 high_watermark。
    high = int(chat.high_watermark or 0)
    rows = session.scalars(select(tm.TeamChatEventBatch).where(
        tm.TeamChatEventBatch.chat_id == chat.id, tm.TeamChatEventBatch.last_seq > after_seq,
        tm.TeamChatEventBatch.last_seq <= high)
        .order_by(tm.TeamChatEventBatch.first_seq).limit(limit))
    events = []
    reached = after_seq  # 这一页全是丢了的批次时，游标也要越过它们，不然客户端原地反复拉
    for row in rows:
        batch = _read_batch(ctx, row)
        events.extend(e for e in batch if e["seq"] > after_seq)
        reached = row.last_seq
        if len(events) >= limit:
            break
    events = events[:limit]
    return {"events": events, "next_cursor": events[-1]["seq"] if events else reached,
            "high_watermark": high, "generation": chat.generation,
            "revision": chat.revision, "resume_anchor": chat.resume_anchor_json}


def all_events(ctx, session, chat_id):
    events = []
    for row in session.scalars(select(tm.TeamChatEventBatch).where(tm.TeamChatEventBatch.chat_id == chat_id)
                               .order_by(tm.TeamChatEventBatch.first_seq)):
        events.extend(_read_batch(ctx, row))
    return events


def _read_batch(ctx, row):
    """一批事件；对象存储里丢了就跳过这一批（记错误日志），其余记录照常能看。"""
    try:
        return json_codec.loads(ctx.objects.get_bytes(row.object_key))
    except ObjectNotFound:
        log.error("chat %s lost event object %s (seq %s-%s)", row.chat_id, row.object_key, row.first_seq, row.last_seq)
        return []


def branch_events(events):
    visible = []
    for envelope in events:
        event = envelope["event"]
        if event.get("type") == "team_branch_reset":
            cutoff = event["cutoff_seq"]
            before = event["mode"] == "before"
            visible = [e for e in visible if e["seq"] < cutoff or (e["seq"] == cutoff and not before)]
        else:
            visible.append(envelope)
    return visible


def _root_thread(events, run_id):
    return next(((e["event"].get("params") or {}).get("threadId") for e in events
                 if e["run_id"] == run_id and e["direction"] == "outbound" and
                 e["event"].get("method") == "turn/start"), None)


def native_turns(events, run_id, context):
    """Normalize native boundaries using the persisted chat sequence, never run edges."""
    turns, pending = [], []
    for envelope in events:
        if envelope["run_id"] != run_id:
            continue
        raw = envelope["event"]
        method, params = raw.get("method"), raw.get("params") or {}
        is_user = (raw.get("type") == "user" and envelope["direction"] == "outbound" and
                   not raw.get("parent_tool_use_id"))
        if is_user or (method == "turn/start" and envelope["direction"] == "outbound"):
            pending.append(envelope)
        kind = raw.get("type")
        if kind == "team_native_turn_started":
            turn_id = raw["native_turn_id"]
            if any(t["turn_id"] == turn_id for t in turns):
                continue
            user = next((e for e in pending if e["event"].get("uuid") == turn_id),
                        pending[0] if pending else None)
            if user is not None:
                pending.remove(user)
            turns.append({"turn_id": turn_id, "user_seq": user["seq"] if user else None,
                          "completed_seq": None, "before": raw.get("file_snapshot"), "after": None})
        elif kind == "team_native_turn_completed":
            target = next((t for t in reversed(turns) if t["turn_id"] == raw["native_turn_id"]), None)
            if target:
                target.update(completed_seq=envelope["seq"], after=raw.get("file_snapshot"))
    if turns:
        # A branch may hide the completion frame while retaining its assistant.
        # Only a fork's CP-owned metadata can supply that immutable boundary.
        inherited = {t["turn_id"]: t for t in context.get("native_turns", [])}
        for turn in turns:
            prior = inherited.get(turn["turn_id"])
            if prior and prior.get("user_seq") == turn["user_seq"] and turn["completed_seq"] is None:
                turn.update(completed_seq=prior.get("completed_seq"), after=prior.get("after"))
        return turns
    if context.get("ancestry_run_id") and context.get("native_turns"):
        visible_seqs = {e["seq"] for e in events if e["run_id"] == run_id}
        return [dict(t) for t in context["native_turns"] if t.get("user_seq") in visible_seqs]
    # An old run is recoverable only when its complete raw history proves one native turn.
    starts, ends = [], []
    root_thread = _root_thread(events, run_id)
    for envelope in events:
        if envelope["run_id"] != run_id:
            continue
        raw, seq = envelope["event"], envelope["seq"]
        method, params = raw.get("method"), raw.get("params") or {}
        if (raw.get("type") == "user" and envelope["direction"] == "outbound") or (
                method == "turn/start" and envelope["direction"] == "outbound"):
            starts.append(envelope)
        if ((method == "turn/completed" and root_thread and params.get("threadId") == root_thread) or
                (raw.get("type") == "result" and not raw.get("parent_tool_use_id"))):
            ends.append(envelope)
    if len(starts) == len(ends) == 1:
        raw = ends[0]["event"]
        turn_id = ((raw.get("params") or {}).get("turn") or {}).get("id") or starts[0]["event"].get("uuid")
        if turn_id and starts[0]["seq"] < ends[0]["seq"]:
            return [{"turn_id": turn_id, "user_seq": starts[0]["seq"], "completed_seq": ends[0]["seq"],
                     "before": context.get("file_snapshot"), "after": context.get("file_snapshot_end")}]
    return []


def update_native_turns(context, fresh):
    """Maintain node-declared boundaries in O(batch + turns), without reading objects per delta."""
    turns = [dict(turn) for turn in context.get("native_turns", [])]
    pending = list(context.get("native_pending_users", []))
    for envelope in fresh:
        raw = envelope["event"]
        if envelope["direction"] == "outbound" and (raw.get("type") == "user" and
                not raw.get("parent_tool_use_id") or raw.get("method") == "turn/start"):
            pending.append({"seq": envelope["seq"], "uuid": raw.get("uuid")})
        if raw.get("type") == "team_native_turn_started":
            turn_id = raw.get("native_turn_id")
            if any(turn["turn_id"] == turn_id for turn in turns):
                continue
            user = next((item for item in pending if item.get("uuid") == turn_id), pending[0] if pending else None)
            if user:
                pending.remove(user)
            turns.append({"turn_id": turn_id, "user_seq": user["seq"] if user else None,
                          "completed_seq": None, "before": raw.get("file_snapshot"), "after": None})
        elif raw.get("type") == "team_native_turn_completed":
            target = next((turn for turn in reversed(turns) if turn["turn_id"] == raw.get("native_turn_id")), None)
            if target:
                target.update(completed_seq=envelope["seq"], after=raw.get("file_snapshot"))
    return {**context, "native_turns": turns, "native_pending_users": pending}


class _History:
    """One request's immutable source objects, with raw/visible per-run indexes.

    Native boundaries need the full raw run (including hidden completion metadata),
    while authorization and message selection must use only the current branch.
    Never attach this view to the service, context or session across requests.
    """
    def __init__(self, events):
        self.events = list(events)
        self.by_run = {}
        for envelope in self.events:
            self.by_run.setdefault(envelope["run_id"], []).append(envelope)
        self._turns = {}
        self._index_visible()

    def _index_visible(self):
        self.visible = branch_events(self.events)
        self.by_seq = {e["seq"]: e for e in self.visible}
        self.visible_by_run = {}
        for envelope in self.visible:
            self.visible_by_run.setdefault(envelope["run_id"], []).append(envelope)

    def turns(self, run, *, visible=False):
        key = run.id, visible
        if key not in self._turns:
            rows = self.visible_by_run if visible else self.by_run
            self._turns[key] = native_turns(rows.get(run.id, []), run.id, run.context_json or {})
        return self._turns[key]

    def root_thread(self, run_id):
        return _root_thread(self.visible_by_run.get(run_id, []), run_id)

    def append(self, envelopes):
        # A later ACK in this same request must see freshly written state/branch resets,
        # without issuing a second full source GET. No changes escape this local view.
        self.events.extend(envelopes)
        for envelope in envelopes:
            self.by_run.setdefault(envelope["run_id"], []).append(envelope)
        self._turns.clear()
        self._index_visible()


def resolve_anchor(session, history, command):
    anchor = command["anchor"]
    selected = history.by_seq.get(anchor["seq"])
    if selected is None:
        raise TeamConflict("anchor is no longer visible", "team_chat_invalid_anchor")
    raw = selected["event"]
    params = raw.get("params") or {}
    user = ((raw.get("type") == "user" and selected["direction"] == "outbound") or
            (raw.get("method") == "turn/start" and selected["direction"] == "outbound"))
    assistant = selected["direction"] == "inbound" and (
        (raw.get("type") == "assistant" and not raw.get("parent_tool_use_id")) or (
        raw.get("method") in {"item/started", "item/completed", "item/agentMessage/delta"} and
        params.get("threadId") == history.root_thread(selected["run_id"]) and
        params.get("threadId") is not None and
        (raw.get("method") == "item/agentMessage/delta" or
         (params.get("item") or {}).get("type") == "agentMessage")))
    if anchor.get("kind") not in {"user", "assistant"} or not (user if anchor["kind"] == "user" else assistant):
        raise TeamError("anchor.kind does not match the selected message", "team_chat_invalid_anchor")
    if command["type"] == "edit_resend" and not user:
        raise TeamError("edit_resend requires a user message", "team_chat_invalid_anchor")
    run = session.get(tm.TeamRun, selected["run_id"])
    turns = history.turns(run)
    run.context_json = {**(run.context_json or {}), "native_turns": turns}
    if user:
        target = next((t for t in turns if t["user_seq"] == selected["seq"]), None)
    else:
        native_id = params.get("turnId") or (params.get("turn") or {}).get("id")
        target = next((t for t in reversed(turns) if t["user_seq"] is not None and
                       t["user_seq"] < selected["seq"] and t["completed_seq"] is not None and
                       selected["seq"] <= t["completed_seq"] and
                       (not native_id or native_id == t["turn_id"])), None)
    if target is None:
        raise TeamConflict("native turn boundary is unavailable for this history", "team_chat_rewind_unavailable")
    mode = "before" if user else "after"
    normalized = {**{k: v for k, v in anchor.items() if k not in {"commit", "file_snapshot"}},
                  "run_id": run.id, "mode": mode, "file_snapshot": target[mode]}
    normalized["file_restore_available"] = (normalized["file_snapshot"] is not None or
                                               (selected["engine"] == "claude" and mode == "before"))
    if selected["engine"] == "codex":
        completed = []
        for source_id in history.visible_by_run:
            source = session.get(tm.TeamRun, source_id)
            source_thread = history.root_thread(source_id)
            inherited = (source.context_json or {}).get("ancestry_session_ids", []) if source else []
            if (source and source.engine == "codex" and
                    ((source_thread or source.session_id) == anchor["session_id"] or
                     (source.session_id == anchor["session_id"] and source_thread in inherited))):
                completed.extend(t for t in history.turns(source)
                                 if t["completed_seq"] is not None and t["completed_seq"] < target["user_seq"])
        keep = max(completed, key=lambda t: t["completed_seq"], default=None) if user else target
        if keep is not None and keep["completed_seq"] is None:
            raise TeamConflict("native turn has not completed", "team_chat_rewind_unavailable")
        expected = keep["turn_id"] if keep else None
        if anchor.get("turn_id") != expected or bool(anchor.get("thread_start")) != (keep is None):
            raise TeamError("anchor must retain the last completed native turn", "team_chat_invalid_anchor")
        normalized.update(turn_id=expected, thread_start=keep is None)
    else:
        user_event = history.by_seq.get(target["user_seq"])
        users = [user_event["event"].get("uuid")] if user_event else []
        assistants = []
        for e in history.visible:
            event = e["event"]
            if (e["seq"] > selected["seq"] or (user and e["seq"] >= target["user_seq"]) or
                    e["direction"] != "inbound" or event.get("type") != "assistant" or
                    event.get("parent_tool_use_id") or e["engine"] != "claude"):
                continue
            source = session.get(tm.TeamRun, e["run_id"])
            event_session = event.get("session_id") or (source.session_id if source else None)
            inherited_sessions = (source.context_json or {}).get("ancestry_session_ids", []) if source else []
            if event_session == anchor["session_id"] or (source and source.session_id == anchor["session_id"] and
                                                         event_session in inherited_sessions):
                assistants.append(event.get("uuid"))
        normalized.update(user_uuid=users[-1] if users else None,
                          assistant_uuid=assistants[-1] if assistants else None)
        for field in ("user_uuid", "assistant_uuid"):
            if anchor.get(field) != normalized[field]:
                raise TeamError("native UUID does not match message boundary", "team_chat_invalid_anchor")
    return normalized


def fork_history(session, history, anchor):
    """Include host metadata completing the selected native turn, never later SDK prose."""
    visible = history.visible
    inherited = [e for e in visible if e["seq"] <= anchor["seq"]]
    if anchor["mode"] != "after":
        return inherited
    selected_run = session.get(tm.TeamRun, anchor["run_id"])
    turns = history.turns(selected_run, visible=True)
    target = next((t for t in turns if t["user_seq"] is not None and t["user_seq"] < anchor["seq"] and
                   t["completed_seq"] is not None and anchor["seq"] <= t["completed_seq"]), None)
    if target is None:
        return inherited
    first_registration = set()
    root_thread = history.root_thread(anchor["run_id"])
    for e in history.visible_by_run.get(anchor["run_id"], []):
        event = e["event"]
        if e["seq"] <= anchor["seq"]:
            continue
        if (event.get("method") == "turn/diff/updated" and selected_run.engine == "codex" and
                (event.get("params") or {}).get("threadId") == root_thread and
                (event.get("params") or {}).get("turnId") == target["turn_id"]):
            inherited.append(e)
            continue
        if event.get("native_turn_id") != target["turn_id"]:
            continue
        if event.get("type") in {"team_native_turn_completed", "team_turn_change_set"}:
            inherited.append(e)
        elif event.get("type") == "team_turn_change_state" and not event.get("command_id"):
            if event["record_id"] not in first_registration:
                inherited.append(e)
                first_registration.add(event["record_id"])
    return sorted(inherited, key=lambda e: e["seq"])


def resolve_turn_change(session, chat, history, body):
    """Select only node-registered capabilities on this chat's visible branch."""
    selected = body.get("change_set")
    if (not isinstance(selected, dict) or set(selected) != {"run_id", "native_turn_id"} or
            any(not isinstance(value, str) or not value for value in selected.values())):
        raise TeamError("change_set requires run_id and native_turn_id", "team_turn_change_invalid")
    matches = [e for e in history.visible_by_run.get(selected["run_id"], []) if
               e["event"].get("type") == "team_turn_change_state" and
               e["event"].get("native_turn_id") == selected["native_turn_id"]]
    if not matches:
        raise TeamNotFound("registered turn changes not found", "team_turn_change_not_found")
    state = matches[-1]["event"]
    if not state.get("is_reversible"):
        raise TeamConflict("turn changes are not reversible", "team_turn_change_unsupported")
    if state.get("workspace_state") != body.get("expected_state"):
        raise TeamConflict("turn change state changed", "team_turn_change_wrong_state")
    run = session.get(tm.TeamRun, selected["run_id"])
    if run is None or run.chat_id != chat.id:
        raise TeamNotFound("turn run not found", "team_turn_change_not_found")
    return run, {"record_id": state["record_id"], "digest": state["digest"],
                 "native_turn_id": selected["native_turn_id"]}


def interaction_view(row):
    return {"id": row.id, "chat_id": row.chat_id, "run_id": row.run_id, "generation": row.generation,
            "request_id": row.request_id_json, "kind": row.kind, "request": row.request_json,
            "status": row.status, "created_at": row.created_at}


def command_view(row, chat):
    return {"command_id": row.id, "status": row.status, "revision": chat.revision, "generation": chat.generation}


_COMMAND_PROJECT_DENIED = "project access was withdrawn"


def _command_source_projects(run):
    context = run.context_json or {}
    if "runtime_project_id" in context:
        return {context["runtime_project_id"]} - {None}
    workspace = (context.get("chat_dispatch") or {}).get("workspace") or {}
    if workspace.get("project_id"):
        return {workspace["project_id"]}
    return set(context.get("access_project_ids") or ())


def _command_projects_allowed(session, chat, run, inherited=()):
    principals = access.for_run(session, run)
    if principals:
        principals = tuple(dict.fromkeys((*principals, chat.user_id)))
    if not access.allows_run(session, run, principals):
        return False
    for source_id in {e["run_id"] for e in inherited} - {run.id}:
        source = session.get(tm.TeamRun, source_id)
        if source is None or not access.allows_run(session, source, principals):
            return False
    return True


def _publish_command_result(session, chat, row):
    from awb_cp.team.core import wake_job

    wake_job(session, "chat-guidance")
    wake_job(session, "chat-wakeups", key=f"chat:{chat.id}")
    _publish(session, chat, "chat:command_result", {**command_view(row, chat), "chat_id": chat.id,
                                                   "result": row.result_json, "error": row.error})


def _withdraw_project_command(session, chat, row, reason=_COMMAND_PROJECT_DENIED):
    row.status, row.error, row.completed_at = "failed", reason, iso()
    if row.type == "fork":
        target_id = (row.result_json or {}).get("target_chat_id")
        target = session.get(tm.TeamChat, target_id, with_for_update=True) if target_id else None
        if (target is not None and target.session_id is None and target.work_dir is None
                and target.user_id == chat.user_id and target.employee_id == chat.employee_id
                and not session.scalar(select(tm.TeamRun.id).where(tm.TeamRun.chat_id == target.id).limit(1))
                and not session.scalar(select(tm.TeamChatMessage.id).where(tm.TeamChatMessage.chat_id == target.id).limit(1))):
            session.delete(target)
    _publish_command_result(session, chat, row)


class NativeChatService:
    def __init__(self, ctx):
        self.ctx = ctx

    def report(self, node_id, run_id, body):
        with self.ctx.session() as session:
            run = self.ctx.services["runs"]._node_run(session, node_id, run_id)
            if not run.chat_id:
                raise TeamError("raw events require a chat run", "team_chat_required")
            raw = body.get("raw_events")
            if not isinstance(raw, list) or len(raw) > 2000:
                raise TeamError("raw_events must be an array of at most 2000 events")
            generation = body.get("generation")
            if generation is None and raw:
                generation = raw[0].get("generation") if isinstance(raw[0], dict) else None
            chat = validate_report(session, run, {**body, "generation": generation})
            migrate_history(self.ctx, session, chat)
            last = int(session.scalar(select(func.max(tm.TeamChatEventBatch.last_run_seq)).where(
                tm.TeamChatEventBatch.run_id == run.id)) or 0)
            fresh = []
            for item in raw:
                if not isinstance(item, dict) or not isinstance(item.get("event"), dict):
                    raise TeamError("each raw event must contain a complete event object")
                seq = item.get("run_seq")
                if type(seq) is not int or seq < 1:
                    raise TeamError("run_seq must be a positive integer")
                if item.get("engine") != run.engine or item.get("direction") not in {"inbound", "outbound"}:
                    raise TeamError("invalid raw event engine or direction")
                if item.get("generation") != chat.generation:
                    raise TeamConflict("chat generation changed", "team_chat_stale_generation")
                if item.get("run_id", run.id) != run.id or item.get("chat_id", chat.id) != chat.id:
                    raise TeamError("raw event belongs to another run or chat")
                try:
                    stamp = datetime.fromisoformat(item["created_at"].replace("Z", "+00:00"))
                    if stamp.utcoffset() != timezone.utc.utcoffset(stamp):
                        raise ValueError()
                except (KeyError, AttributeError, TypeError, ValueError):
                    raise TeamError("created_at must be an ISO8601 UTC timestamp")
                if seq <= last:
                    continue
                if seq != last + 1:
                    raise TeamConflict("raw event run_seq has a gap", "team_chat_event_gap")
                last = seq
                fresh.append({"chat_id": chat.id, "run_id": run.id, "engine": run.engine,
                              "run_seq": seq, "generation": chat.generation, "direction": item["direction"],
                              "event": item["event"], "created_at": item["created_at"]})
            _write_batch(self.ctx, session, chat, run, fresh)
            if fresh:
                if any(e["event"].get("type") == "team_turn_change_state" and (
                        not isinstance(e["event"].get("record_id"), str) or
                        not isinstance(e["event"].get("digest"), str) or
                        len(e["event"]["record_id"]) != 64 or len(e["event"]["digest"]) != 64 or
                        e["event"].get("workspace_state") not in {"applied", "undone"} or
                        type(e["event"].get("is_reversible")) is not bool) for e in fresh):
                    raise TeamError("invalid node turn change registration", "team_turn_change_invalid_identity")
                run.context_json = update_native_turns(run.context_json or {}, fresh)
            interactions = body.get("interactions", [])
            if not isinstance(interactions, list):
                raise TeamError("interactions must be an array")
            for item in interactions:
                rid = item.get("request_id") if isinstance(item, dict) else None
                if type(rid) not in (str, int) or (isinstance(rid, str) and not rid):
                    raise TeamError("interaction request_id must be a string or integer")
                key = json.dumps(rid, ensure_ascii=False, separators=(",", ":"))
                if len(key) > 512 or not isinstance(item.get("request"), dict) or not isinstance(item.get("kind"), str):
                    raise TeamError("invalid interaction")
                status = item.get("status", "pending")
                if status not in {"pending", "resolved"}:
                    raise TeamError("invalid interaction status")
                row = session.scalar(select(tm.TeamChatInteraction).where(
                    tm.TeamChatInteraction.run_id == run.id, tm.TeamChatInteraction.request_key == key))
                if row is None:
                    row = tm.TeamChatInteraction(id=new_id("tci"), chat_id=chat.id, run_id=run.id,
                        generation=chat.generation, request_key=key, request_id_json=rid,
                        kind=item["kind"], request_json=item["request"], status="pending", created_at=iso())
                    session.add(row)
                if status == "resolved" or run.status in {"completed", "failed", "cancelled"}:
                    row.status = "replied"
                session.flush()
                _publish(session, chat, "chat:interaction", interaction_view(row))
            run.last_seen_at = iso()
            return {"status": run.status, "cancel": run.status == "cancelled",
                    "next_cursor": int(chat.high_watermark or 0), "generation": chat.generation,
                    "revision": chat.revision}

    def enqueue(self, session, chat, body):
        if "_desktop_host" in body:
            raise TeamError("reserved chat command field")
        request_id = body.get("request_id")
        if not isinstance(request_id, str) or not request_id or len(request_id) > 256:
            raise TeamError("request_id must be a nonempty client idempotency key")
        prior = session.scalar(select(tm.TeamChatCommand).where(
            tm.TeamChatCommand.chat_id == chat.id, tm.TeamChatCommand.request_id == request_id))
        if prior is not None:
            previous = {key: value for key, value in prior.body_json.items() if key != "_desktop_host"}
            if previous != body:
                raise TeamConflict("request_id was used for a different command", "team_chat_command_conflict")
            return command_view(prior, chat)
        if type(body.get("expected_revision")) is not int or body["expected_revision"] != chat.revision:
            raise TeamConflict("chat revision changed", "team_chat_revision_conflict")
        kind = body.get("type")
        if kind not in {"reply", "edit_resend", "rollback", "fork", "turn_change"}:
            raise TeamError("invalid chat command type")
        from awb_cp.team.chat import require_chat_writable
        require_chat_writable(session, chat, chat.user_id, allow_archived_chat=kind == "fork")
        if kind == "turn_change":
            if (set(body) != {"type", "request_id", "expected_revision", "change_set", "action", "expected_state"} or
                    body.get("action") not in {"undo", "reapply"} or
                    body.get("expected_state") != ("applied" if body.get("action") == "undo" else "undone")):
                raise TeamError("invalid turn change command", "team_turn_change_invalid")
        if session.scalar(select(tm.TeamChatCommand.id).where(tm.TeamChatCommand.chat_id == chat.id,
                tm.TeamChatCommand.status == "pending", tm.TeamChatCommand.type != "reply")):
            raise TeamConflict("a chat control command is pending", "team_chat_command_pending")
        if kind == "reply":
            interaction = session.get(tm.TeamChatInteraction, body.get("interaction_id"))
            if interaction is None or interaction.chat_id != chat.id or interaction.generation != chat.generation:
                raise TeamNotFound("interaction not found", "team_chat_interaction_not_found")
            if interaction.status != "pending":
                raise TeamConflict("interaction was already replied", "team_chat_interaction_replied")
            if not isinstance(body.get("response"), dict):
                raise TeamError("response must be a native response object")
            run = session.get(tm.TeamRun, interaction.run_id)
        elif kind == "turn_change":
            history = _History(all_events(self.ctx, session, chat.id))
            run, _ = resolve_turn_change(session, chat, history, body)
            if session.scalar(select(tm.TeamRun.id).where(tm.TeamRun.chat_id == chat.id,
                    tm.TeamRun.status.in_(("queued", "deferred", "dispatched", "running", "waiting_local_directory")))):
                raise TeamConflict("wait for the running turn to finish", "team_turn_change_busy")
        else:
            anchor = body.get("anchor")
            if not isinstance(anchor, dict) or not isinstance(anchor.get("session_id"), str) or not anchor["session_id"]:
                raise TeamError("anchor.session_id is required")
            if kind == "edit_resend" and (not isinstance(body.get("text"), str) or not body["text"].strip()):
                raise TeamError("text is required for edit_resend")
            migrate_history(self.ctx, session, chat)
            seq = anchor.get("seq")
            history = _History(all_events(self.ctx, session, chat.id))
            selected = history.by_seq.get(seq) if type(seq) is int else None
            if selected is None or selected["run_id"] != anchor.get("run_id", selected["run_id"]):
                raise TeamError("anchor.seq must identify an event on the current chat branch", "team_chat_invalid_anchor")
            anchor_run = session.get(tm.TeamRun, selected["run_id"])
            allowed_sessions = ({anchor_run.session_id, *((anchor_run.context_json or {}).get("ancestry_session_ids") or [])}
                                if anchor_run is not None else set())
            if anchor_run is None or anchor_run.chat_id != chat.id or anchor["session_id"] not in allowed_sessions:
                raise TeamError("anchor does not belong to this native session", "team_chat_invalid_anchor")
            run = anchor_run
            normalized_anchor = resolve_anchor(session, history, body)
        if run is None or not run.node_id or not (run.context_json or {}).get("chat_dispatch"):
            raise TeamConflict("chat runtime is not available", "team_chat_runtime_unavailable")
        dispatch = (run.context_json or {})["chat_dispatch"]
        if (run.chat_id != chat.id or run.employee_id != chat.employee_id
                or dispatch.get("chat_id") != chat.id or dispatch.get("run_id") != run.id
                or dispatch.get("engine") != run.engine):
            raise TeamConflict("chat runtime binding is invalid", "team_chat_runtime_unavailable")
        if kind == "reply" and run_generation(run) != chat.generation:
            raise TeamConflict("chat runtime belongs to an old generation", "team_chat_stale_generation")
        inherited = fork_history(session, history, normalized_anchor) if kind == "fork" else ()
        if not _command_projects_allowed(session, chat, run, inherited):
            raise TeamForbidden(_COMMAND_PROJECT_DENIED, "team_project_access_blocked")
        if kind == "fork":
            target_id = body.get("target_chat_id") or new_id("tchat")
            if not isinstance(target_id, str) or len(target_id) > 64 or session.get(tm.TeamChat, target_id):
                raise TeamConflict("target chat already exists", "team_chat_fork_target_exists")
            target = tm.TeamChat(id=target_id, space_id=chat.space_id, employee_id=chat.employee_id,
                user_id=chat.user_id, title=chat.title, project_id=chat.project_id,
                status="active", created_at=iso(), updated_at=iso(), raw_migrated=True)
            session.add(target)
            session.flush()
            target_id_for_node = target.id
        else:
            target_id_for_node = None
        stored_body = dict(body)
        if kind == "edit_resend" and (device := desktop_host.device_for(chat.user_id)):
            stored_body["_desktop_host"] = device
        row = tm.TeamChatCommand(id=new_id("tcc"), chat_id=chat.id, run_id=run.id, node_id=run.node_id,
            request_id=request_id, generation=chat.generation, revision=chat.revision, type=kind,
            body_json=stored_body, status="pending", created_at=iso())
        if target_id_for_node:
            row.result_json = {"target_chat_id": target_id_for_node}
        session.add(row)
        session.flush()
        return command_view(row, chat)

    def _command_allowed(self, session, chat, row, run, history=None):
        from awb_cp.team.chat import own_chat, require_chat_writable

        if (row.generation != chat.generation or row.revision != chat.revision
                or run is None or run.chat_id != chat.id or run.employee_id != chat.employee_id):
            return False
        try:
            own_chat(session, chat.id, chat.user_id)
            require_chat_writable(session, chat, chat.user_id, allow_archived_chat=row.type == "fork")
        except (TeamNotFound, TeamForbidden, TeamConflict):
            return False
        if _command_source_projects(run) != ({chat.project_id} if chat.project_id else set()):
            return False
        inherited = ()
        if row.type == "fork":
            target_id = (row.result_json or {}).get("target_chat_id")
            target = session.get(tm.TeamChat, target_id, with_for_update=True) if target_id else None
            if (target is None or target.project_id != chat.project_id or target.user_id != chat.user_id
                    or target.employee_id != chat.employee_id or target.session_id or target.work_dir):
                return False
            if history is None:
                history = _History(all_events(self.ctx, session, chat.id))
            anchor = resolve_anchor(session, history, row.body_json)
            inherited = fork_history(session, history, anchor)
        return _command_projects_allowed(session, chat, run, inherited)

    def command_permission(self, node_id, command_id):
        with self.ctx.session() as session:
            row = session.get(tm.TeamChatCommand, command_id, with_for_update=True)
            if row is None or row.node_id != node_id or row.status != "pending":
                return {"allowed": False}
            chat = locked_chat(session, row.chat_id)
            run = session.get(tm.TeamRun, row.run_id)
            allowed = self._command_allowed(session, chat, row, run)
            if not allowed:
                _withdraw_project_command(session, chat, row)
            return {"allowed": allowed}

    def commands(self, session, node_id):
        out, histories = [], {}
        for row in session.scalars(select(tm.TeamChatCommand).where(
                tm.TeamChatCommand.node_id == node_id, tm.TeamChatCommand.status == "pending")
                .order_by(tm.TeamChatCommand.created_at, tm.TeamChatCommand.id)):
            run = session.get(tm.TeamRun, row.run_id)
            chat = session.get(tm.TeamChat, row.chat_id)
            if chat is None:
                row.status, row.error, row.completed_at = "failed", "chat deleted", iso()
                continue
            if run is None or row.generation != chat.generation or row.revision != chat.revision:
                _withdraw_project_command(session, chat, row, "chat revision changed")
                continue
            command = {key: value for key, value in row.body_json.items()
                       if key not in ("_desktop_host", "legacy_native_history")}
            command["run"] = {**(run.context_json or {})["chat_dispatch"],
                              "generation": row.generation, "chat_revision": row.revision}
            if row.type != "reply":
                if chat.id not in histories:
                    histories[chat.id] = _History(all_events(self.ctx, session, chat.id))
                history = histories[chat.id]
            if not self._command_allowed(session, chat, row, run, histories.get(chat.id)):
                _withdraw_project_command(session, chat, row)
                continue
            if row.type == "turn_change":
                _, command["record"] = resolve_turn_change(session, chat, history, row.body_json)
            elif row.type != "reply":
                command["anchor"] = resolve_anchor(session, history, row.body_json)
                context = run.context_json or {}
                workspace = command["run"].get("workspace") or {}
                if ("runtime_project_id" not in context
                        and command["anchor"]["session_id"] == run.session_id and run.work_dir):
                    command["legacy_native_history"] = {"run_id": run.id, "session_id": run.session_id,
                                                        "work_dir": run.work_dir, "project_id": chat.project_id}
                    if chat.project_id and not workspace.get("project_id"):
                        command["run"]["workspace"] = {**workspace, "project_id": chat.project_id}
            if row.type == "reply":
                interaction = session.get(tm.TeamChatInteraction, command["interaction_id"])
                command["engine_request_id"] = interaction.request_id_json
            elif row.type == "fork":
                inherited = fork_history(session, history, command["anchor"])
                command["target_chat_id"] = row.result_json["target_chat_id"]
                snapshots = []
                for source_id, rows in history.visible_by_run.items():
                    if not any(e["seq"] <= command["anchor"]["seq"] for e in rows):
                        continue
                    source = session.get(tm.TeamRun, source_id)
                    if source is None:
                        continue
                    for native in history.turns(source):
                        if native["user_seq"] is None or native["user_seq"] > command["anchor"]["seq"]:
                            continue
                        for field in ("before", "after"):
                            if field == "after" and (native["completed_seq"] is None or
                                    (command["anchor"]["mode"] == "before" and
                                     native["completed_seq"] >= command["anchor"]["seq"])):
                                continue
                            snapshot = native.get(field)
                            if snapshot and snapshot not in snapshots:
                                snapshots.append(snapshot)
                command["history_snapshots"] = snapshots
                patches = {}
                for envelope in inherited:
                    event = envelope["event"]
                    if event.get("type") == "team_turn_change_state":
                        patches[event["record_id"]] = {k: event[k] for k in ("record_id", "digest", "native_turn_id")}
                command["history_patches"] = list(patches.values())
                command["history_media"] = [e["event"] for e in inherited if e["event"].get("type") == "team_media"]
            out.append({"type": "chat_command", "command_id": row.id, "run_id": run.id,
                        "chat_id": chat.id, "generation": row.generation, "revision": row.revision,
                        "command": command})
        return out

    def acknowledge(self, node_id, results):
        if not isinstance(results, list):
            raise TeamError("command_results must be an array")
        items: list[dict[str, Any]] = []
        for item in results:
            if not isinstance(item, dict) or item.get("status") not in {"completed", "failed"}:
                raise TeamError("invalid command result")
            if not str(item.get("command_id") or ""):
                raise TeamError("command_id required")
            items.append(item)
        if not items:
            return []
        ids = list(dict.fromkeys(str(item["command_id"]) for item in items))
        # 一个事务、一条 IN ... FOR UPDATE 锁住整批回执；返回给节点的 id 表示「控制面已收下」，
        # 节点据此删掉本地回执，不再每轮 poll 重发。
        with self.ctx.session() as session:
            histories = {}
            rows = {row.id: row for row in session.scalars(
                select(tm.TeamChatCommand).where(tm.TeamChatCommand.id.in_(ids)).with_for_update())}
            for item in items:
                row = rows.get(str(item["command_id"]))
                if row is None:
                    # 已删除对话的节点持久 ACK 可以重复到达；无记录时没有可变更的数据。
                    continue
                if row.node_id != node_id:
                    raise TeamNotFound("command not found", "team_chat_command_not_found")
                if row.status != "pending":
                    continue
                chat = locked_chat(session, row.chat_id)
                if row.generation != chat.generation or row.revision != chat.revision:
                    _withdraw_project_command(session, chat, row, "chat revision changed")
                    continue
                result = item.get("result") or {}
                if not isinstance(result, dict):
                    raise TeamError("command result must be an object")
                if item["status"] == "completed":
                    if row.type != "reply" and chat.id not in histories:
                        histories[chat.id] = _History(all_events(self.ctx, session, chat.id))
                    if not self._command_allowed(session, chat, row, session.get(tm.TeamRun, row.run_id), histories.get(chat.id)):
                        _withdraw_project_command(session, chat, row)
                        continue
                    row.status = "completed"
                    session.flush()
                    self._commit_command(session, row, chat, result, histories.get(chat.id))
                row.status = item["status"]
                row.result_json = {**(row.result_json or {}), **result}
                row.error = str(item.get("error") or "") or None
                row.completed_at = iso()
                _publish_command_result(session, chat, row)
        return ids

    def _commit_command(self, session, row, chat, result, source_history):
        from awb_cp.team.chat import _publish_chat
        if row.type == "reply":
            interaction = session.get(tm.TeamChatInteraction, row.body_json["interaction_id"])
            interaction.status = "replied"
            _publish(session, chat, "chat:interaction", interaction_view(interaction))
            return
        runs = self.ctx.services["runs"]
        if row.type == "turn_change":
            _, identity = resolve_turn_change(session, chat, source_history, row.body_json)
            expected = "undone" if row.body_json["action"] == "undo" else "applied"
            if (any(result.get(k) != value for k, value in identity.items()) or
                    result.get("workspace_state") != expected or result.get("command_id") != row.id or
                    result.get("type") != "team_turn_change_state"):
                raise TeamError("node ACK does not match registered turn changes", "team_turn_change_invalid_identity")
            run = session.get(tm.TeamRun, row.run_id)
            last = int(session.scalar(select(func.max(tm.TeamChatEventBatch.last_run_seq)).where(
                tm.TeamChatEventBatch.run_id == run.id)) or 0)
            fresh = [{"chat_id": chat.id, "run_id": run.id,
                "engine": run.engine, "run_seq": last + 1, "generation": chat.generation,
                "direction": "inbound", "created_at": iso(), "event": result}]
            _write_batch(self.ctx, session, chat, run, fresh)
            source_history.append(fresh)
            chat.revision += 1
            chat.updated_at = iso()
            return
        anchor = resolve_anchor(session, source_history, row.body_json)
        if row.type == "fork":
            target_id = row.result_json["target_chat_id"]
            sid = result.get("session_id")
            resume_anchor = result.get("resume_anchor")
            if result.get("target_chat_id") != target_id or not isinstance(sid, str) or not sid:
                raise TeamError("fork ACK requires session_id and the assigned target_chat_id")
            target = locked_chat(session, target_id)
            target.session_id = sid
            target.work_dir = result.get("work_dir")
            target.chat_temp_dir = result.get("chat_temp_dir")
            target.resume_anchor_json = {**(resume_anchor or {"session_id": sid}),
                                         "workspace_spec": result.get("workspace_spec")}
            history = [dict(e) for e in fork_history(session, source_history, anchor)]
            selected_runs = {e["run_id"] for e in history}
            run_map = {source_id: new_id("trn") for source_id in selected_runs}
            seq_map = {e["seq"]: index for index, e in enumerate(history, 1)}
            snapshot_map = result.get("snapshot_map") or []
            if not isinstance(snapshot_map, list):
                raise TeamError("fork ACK requires a snapshot mapping")

            def copied_snapshot(snapshot):
                if snapshot is None:
                    return None
                pair = next((p for p in snapshot_map if p.get("source") == snapshot), None)
                mapped = pair.get("target") if pair else None
                if (not isinstance(mapped, dict) or mapped.get("session_id") != "team-chat-" + target.id or
                        mapped.get("run_id") != snapshot.get("run_id") or
                        mapped.get("anchor_id") != snapshot.get("anchor_id") or
                        not isinstance(mapped.get("commit"), str) or not mapped["commit"]):
                    raise TeamError("fork ACK is missing a target-owned snapshot", "team_chat_invalid_snapshot")
                return {**mapped, "run_id": run_map[snapshot["run_id"]]}

            def copied_turns(source):
                turns = []
                for turn in source_history.turns(source):
                    if turn["user_seq"] not in seq_map:
                        continue
                    completed = turn["completed_seq"]
                    after = turn["after"] if anchor["mode"] == "after" or (
                        completed is not None and completed < anchor["seq"]) else None
                    turns.append({**turn, "user_seq": seq_map[turn["user_seq"]],
                                  "completed_seq": (seq_map.get(completed, len(history) + 1)
                                                    if completed is not None and (anchor["mode"] == "after" or completed < anchor["seq"]) else None),
                                  "before": copied_snapshot(turn["before"]), "after": copied_snapshot(after)})
                return turns

            for source_id in selected_runs:
                source = session.get(tm.TeamRun, source_id)
                if source is None:
                    continue
                cloned_id = run_map[source_id]
                values = {column.name: getattr(source, column.name) for column in tm.TeamRun.__table__.columns}
                dispatch = dict((source.context_json or {}).get("chat_dispatch") or {})
                dispatch.update(run_id=cloned_id, chat_id=target.id, generation=target.generation,
                                chat_revision=target.revision, resume={"session_id": sid, "work_dir": target.work_dir,
                                                                    "resume_anchor": target.resume_anchor_json})
                workspace = result.get("workspace_spec")
                if not isinstance(workspace, dict) or workspace.get("type") not in {"scratch", "ssh"}:
                    raise TeamError("fork ACK requires an independent workspace specification")
                dispatch["workspace"] = dict(workspace)
                # 克隆只为继承历史，不是又跑了一次：用量清零，不然每分叉一次员工 / 空间用量就多算一遍
                values.update({f: 0 for f in TOKEN_FIELDS})
                values.update(id=cloned_id, chat_id=target.id, session_id=sid, status="completed",
                              work_dir=target.work_dir, node_session_id=None, lock_key=None,
                              context_json={**(source.context_json or {}), "generation": target.generation,
                                            "chat_revision": target.revision, "chat_dispatch": dispatch,
                                            "ancestry_run_id": source_id,
                                            "ancestry_session_ids": sorted({s for s in [source.session_id,
                                                *((source.context_json or {}).get("ancestry_session_ids") or [])] if s}),
                                            "file_snapshot": None, "file_snapshot_end": None,
                                            "native_turns": copied_turns(source)})
                session.add(tm.TeamRun(**values))
                run_map[source_id] = cloned_id
            session.flush()
            copied_run_seqs = {}
            copied_inline: set[tuple[str, str]] = set()
            for envelope in history:
                event = dict(envelope["event"])
                if event.get("type") in {"team_native_turn_started", "team_native_turn_completed"}:
                    event["file_snapshot"] = copied_snapshot(event.get("file_snapshot"))
                if event.get("type") == "team_turn_change_state":
                    pair = next((p for p in result.get("patch_map", []) if
                                 p.get("source", {}).get("record_id") == event.get("record_id")), None)
                    if pair is None:
                        raise TeamError("fork ACK is missing a target-owned patch record")
                    event = dict(pair["event"])
                if event.get("type") == "team_media":
                    pair = next((p for p in result.get("media_map", []) if p.get("source") == event), None)
                    if pair is None:
                        raise TeamError("fork ACK is missing a target-owned media copy")
                    blob_id = event.get("blob_id")
                    if blob_id is not None:
                        if pair["event"].get("blob_id") != blob_id or pair["event"].get("path") != "":
                            raise TeamError("fork ACK changed the inherited media blob")
                        copied_inline.add((envelope["run_id"], blob_id))
                    event = {**pair["event"], "source_path": event["source_path"]}
                if event.get("type") == "team_turn_change_set":
                    event["cwd"] = target.work_dir
                envelope["event"] = event
                envelope["chat_id"] = target.id
                envelope["run_id"] = run_map.get(envelope["run_id"], envelope["run_id"])
                copied_run_seqs[envelope["run_id"]] = copied_run_seqs.get(envelope["run_id"], 0) + 1
                envelope["run_seq"] = copied_run_seqs[envelope["run_id"]]
                envelope["generation"] = target.generation
            _write_fork_batches(self.ctx, session, target, history)
            copied_messages: dict[str, str] = {}
            copied_message_for_run: dict[str, str] = {}
            for message in session.scalars(select(tm.TeamChatMessage).where(
                    tm.TeamChatMessage.chat_id == chat.id, tm.TeamChatMessage.run_id.in_(selected_runs))
                    .order_by(tm.TeamChatMessage.created_at, tm.TeamChatMessage.id)):
                cloned_id = new_id("tcmsg")
                copied_messages[message.id] = cloned_id
                copied_message_for_run[message.run_id] = cloned_id
                copied_inline.update((message.run_id, blob_id) for blob_id in re.findall(
                    r"attachment://([a-zA-Z0-9_-]{1,128})\)", message.content or ""
                ))
                session.add(tm.TeamChatMessage(id=cloned_id, chat_id=target.id, role=message.role,
                    content=message.content, run_id=run_map.get(message.run_id), failure_reason=message.failure_reason,
                    elapsed_ms=message.elapsed_ms, quick_actions_json=message.quick_actions_json,
                    created_at=message.created_at))
            # 附件跟着消息一起派生：只克隆消息行的话，派生对话里用户上传的截图 /
            # zip 卡片会凭空消失。blob 复用（内容不可变），只换 attachment / message id。
            copied_blob_ids: set[str] = set()
            if copied_messages:
                for attachment in session.scalars(select(tm.TeamAttachment).where(
                        tm.TeamAttachment.chat_message_id.in_(list(copied_messages)))):
                    copied_blob_ids.add(attachment.blob_id)
                    session.add(tm.TeamAttachment(
                        id=new_id("tatt"), space_id=target.space_id, blob_id=attachment.blob_id,
                        chat_message_id=copied_messages[attachment.chat_message_id],
                        run_id=run_map.get(attachment.run_id),
                        uploader_type=attachment.uploader_type, uploader_id=attachment.uploader_id,
                        filename=attachment.filename, content_type=attachment.content_type,
                        size_bytes=attachment.size_bytes, embedded=attachment.embedded,
                        image_width=attachment.image_width, image_height=attachment.image_height,
                        created_at=attachment.created_at,
                    ))
            # Inline publications may have no source attachment row. The fork
            # grants just the referenced, authorized blobs in the selected history.
            for source_id, blob_id in sorted(copied_inline):
                if blob_id in copied_blob_ids or source_id not in copied_message_for_run:
                    continue
                blob = session.get(tm.TeamBlob, blob_id)
                source_run = session.get(tm.TeamRun, source_id)
                if (blob is None or source_run is None or blob.space_id != chat.space_id
                        or not access.allows_blob(session, blob, access.for_runtime(session, source_run),
                                                  chat_user_id=chat.user_id, chat_run=source_run,
                                                  upload_user_id=chat.user_id)):
                    continue
                session.add(tm.TeamAttachment(
                    id=new_id("tatt"), space_id=target.space_id, blob_id=blob.id,
                    chat_message_id=copied_message_for_run[source_id], run_id=run_map[source_id],
                    uploader_type=blob.created_by_type, uploader_id=blob.created_by_id,
                    filename=blob.filename, content_type=blob.content_type, size_bytes=blob.size_bytes,
                    image_width=blob.image_width, image_height=blob.image_height, embedded=True,
                    created_at=blob.created_at,
                ))
                copied_blob_ids.add(blob.id)
            _publish_chat(session, target, "chat:session_created")
            return
        # 节点先停止并 flush；现在旧代际彻底封口，排队中的旧轮次也不能再被领取。
        for run in session.scalars(select(tm.TeamRun).where(tm.TeamRun.chat_id == chat.id,
                tm.TeamRun.status.in_(("queued", "deferred", "dispatched", "running", "waiting_local_directory")))):
            run.context_json = {**(run.context_json or {}), "chat_control_retired": True}
            runs.cancel(session, run.id, actor_type="system", actor_id="")
        for interaction in session.scalars(select(tm.TeamChatInteraction).where(
                tm.TeamChatInteraction.chat_id == chat.id, tm.TeamChatInteraction.generation == chat.generation)):
            interaction.status = "replied"
        mode = anchor["mode"]
        chat.generation, chat.revision = uuid.uuid4().hex, chat.revision + 1
        run = session.get(tm.TeamRun, row.run_id)
        marker_run = SimpleNamespace(id="tctrl_" + row.id)
        fresh = [{
            "chat_id": chat.id, "run_id": marker_run.id, "engine": run.engine, "run_seq": 1,
            "generation": chat.generation, "direction": "inbound", "created_at": iso(),
            "event": {"type": "team_branch_reset", "cutoff_seq": anchor["seq"],
                      "anchor_run_id": row.run_id, "mode": mode}}]
        _write_batch(self.ctx, session, chat, marker_run, fresh)
        source_history.append(fresh)
        chat.session_id = result.get("session_id") or anchor["session_id"]
        chat.work_dir = result.get("work_dir") or chat.work_dir
        previous_workspace = (chat.resume_anchor_json or {}).get("workspace_spec")
        chat.resume_anchor_json = {**(result.get("resume_anchor") or anchor),
                                  **({"workspace_spec": previous_workspace} if previous_workspace else {})}
        provenance = {"session_id": chat.session_id, "engine": run.engine, "generation": chat.generation,
                      "revision": chat.revision, "source_run_id": run.id, "command_id": row.id}
        result["session_provenance"] = provenance
        row.result_json = {**(row.result_json or {}), "session_id": chat.session_id,
                           "session_provenance": provenance}
        session.flush()
        if row.type == "edit_resend":
            with desktop_host.restore_device(chat.user_id, row.body_json.get("_desktop_host")):
                self.ctx.services["chat"].send(session, chat, chat.user_id, row.body_json["text"],
                                               _turn_attachments(session, chat, run), member_input=True)
        chat.updated_at = iso()
        _publish_chat(session, chat, "chat:session_updated")


def _turn_attachments(session, chat, run):
    """被编辑的那一轮用户消息带的附件（截图、zip）：编辑重发只改文字，附件照旧带上。
    锚点可能是自动重试出来的那次运行，用户消息记在最早那次上，沿重试链往回找。"""
    ids = []
    while run is not None:
        ids.append(run.id)
        run = session.get(tm.TeamRun, run.retry_of_run_id) if run.retry_of_run_id else None
    messages = select(tm.TeamChatMessage.id).where(tm.TeamChatMessage.chat_id == chat.id,
                                                   tm.TeamChatMessage.role == "user", tm.TeamChatMessage.run_id.in_(ids))
    return list(dict.fromkeys(session.scalars(select(tm.TeamAttachment.blob_id).where(
        tm.TeamAttachment.chat_message_id.in_(messages)).order_by(tm.TeamAttachment.created_at)))) or None


def cleanup_chat(ctx, session, chat_id):
    from sqlalchemy import delete
    keys = list(session.scalars(select(tm.TeamChatEventBatch.object_key).where(
        tm.TeamChatEventBatch.chat_id == chat_id)))
    for model in (tm.TeamChatEventBatch, tm.TeamChatInteraction, tm.TeamChatCommand):
        session.execute(delete(model).where(model.chat_id == chat_id))
    if keys:
        store = ctx.objects
        def remove_objects():
            for key in keys:
                store.delete(key)
        after_commit(session, remove_objects)


#: 合并掉的旧对象留多久再删：合并那一刻正在读旧批次的请求（翻页、长轮询取命令）都远短于它
COMPACT_GRACE_SEC = 600
#: 后台每轮最多合并几个对话、删几个旧对象；存量对话升级后分几轮合完
COMPACT_CHATS_PER_TICK = 20
TRASH_PER_TICK = 500


def compact_due(ctx):
    """后台任务：合并已结束轮次的事件批次，删掉宽限期已过的旧对象。

    节点每 0.1 秒上报一次原始事件，每次存一个对象，一轮下来几百个；编辑重发、回滚、分叉要读整段历史，
    每个对象一次往返。轮次结束后把它连续的批次合成按条数 / 字节数切的大对象，读历史的往返数降到每轮一两个。
    """
    from awb_cp.team.runs import TERMINAL
    batch, run = tm.TeamChatEventBatch, tm.TeamRun
    with ctx.session() as session:
        # 标记批次（回滚 / 分叉的 tctrl_）没有运行行，同样算已结束
        chat_ids = list(session.scalars(
            select(batch.chat_id).outerjoin(run, run.id == batch.run_id)
            .where(batch.compacted.is_(False), or_(run.id.is_(None), run.status.in_(TERMINAL)))
            .distinct().limit(COMPACT_CHATS_PER_TICK)))
    for chat_id in chat_ids:
        try:
            compact_chat(ctx, chat_id)
        except Exception:  # noqa: BLE001 - 一个对话合并失败不挡别的对话，下轮再试
            log.exception("compacting chat %s events failed", chat_id)
    purge_trash(ctx)


def compact_chat(ctx, chat_id):
    """合并一个对话里已结束轮次的连续批次。读对象、写新对象都不锁对话，最后锁住核对批次没变再换。"""
    from awb_cp.team.runs import TERMINAL
    store = ctx.objects
    with ctx.session() as session:
        rows = list(session.scalars(select(tm.TeamChatEventBatch).where(tm.TeamChatEventBatch.chat_id == chat_id)
                                    .order_by(tm.TeamChatEventBatch.first_seq)))
        live = set(session.scalars(select(tm.TeamRun.id).where(
            tm.TeamRun.id.in_({r.run_id for r in rows}), tm.TeamRun.status.not_in(TERMINAL))))
        snapshot = [(r.first_seq, r.last_seq, r.run_id, r.object_key, r.compacted, r.created_at) for r in rows]
    # 连续、同一轮、轮次已结束、还没合并过的批次分成一组
    done = {first: key for first, _, run_id, key, compacted, _ in snapshot if not compacted and run_id not in live}
    groups = []
    for row in snapshot:
        prev = groups[-1][-1] if groups else None
        if row[0] in done and prev and prev[0] in done and prev[2] == row[2] and prev[1] + 1 == row[0]:
            groups[-1].append(row)
        else:
            groups.append([row])
    plans = []  # (旧批次, 新对象 [(key, events)])
    try:
        for group in groups:
            if len(group) < 2 or group[0][0] not in done:
                continue
            try:
                events = [e for row in group for e in json_codec.loads(store.get_bytes(row[3]))]
            except ObjectNotFound:
                log.warning("chat %s has a missing event object; leaving its batches as they are", chat_id)
                continue
            chunks = list(_chunks(events))
            if len(chunks) >= len(group):
                continue
            written = []
            for chunk in chunks:
                key = f"team/chat-events/{chat_id}/{chunk[0]['seq']}-{uuid.uuid4().hex}.json"
                store.put_bytes(key, json_codec.dump_bytes(chunk),
                                content_type="application/json")
                written.append((key, chunk))
            plans.append((group, written))
        applied = _swap_compacted(ctx, chat_id, done, plans)
    except BaseException:
        for _, written in plans:
            for key, _ in written:
                store.delete(key)
        raise
    for index, (_, written) in enumerate(plans):
        if index not in applied:
            for key, _ in written:
                store.delete(key)


def _swap_compacted(ctx, chat_id, done, plans):
    """锁住对话，核对每组批次还和读的时候一样，换成新对象；旧对象进待删表。返回换成功的组号。"""
    applied = set()
    with ctx.session() as session:
        try:
            locked_chat(session, chat_id)
        except TeamNotFound:
            return applied  # 对话刚被删了
        current = {r.first_seq: r for r in session.scalars(select(tm.TeamChatEventBatch).where(
            tm.TeamChatEventBatch.chat_id == chat_id))}
        delete_after = iso_after(COMPACT_GRACE_SEC)
        for index, (group, written) in enumerate(plans):
            if any(current.get(row[0]) is None or current[row[0]].object_key != row[3] for row in group):
                continue
            for row in group:
                session.delete(current.pop(row[0]))
                session.add(tm.TeamChatEventTrash(id=new_id("tcet"), object_key=row[3], delete_after=delete_after))
            session.flush()
            for key, chunk in written:
                session.add(tm.TeamChatEventBatch(
                    chat_id=chat_id, first_seq=chunk[0]["seq"], last_seq=chunk[-1]["seq"], run_id=chunk[0]["run_id"],
                    first_run_seq=chunk[0]["run_seq"], last_run_seq=chunk[-1]["run_seq"], object_key=key,
                    visible_output=any(visible_event(e) for e in chunk), compacted=True, created_at=group[0][5]))
            applied.add(index)
        # 这一轮看过的批次都标上，单个的、对象缺了的不再反复挑出来
        for first, key in done.items():
            if first in current and current[first].object_key == key:
                current[first].compacted = True
    return applied


def purge_trash(ctx):
    with ctx.session() as session:
        rows = list(session.scalars(select(tm.TeamChatEventTrash).where(tm.TeamChatEventTrash.delete_after <= iso())
                                    .order_by(tm.TeamChatEventTrash.delete_after).limit(TRASH_PER_TICK)))
        for row in rows:
            try:
                ctx.objects.delete(row.object_key)
            except ObjectNotFound:
                pass
            session.delete(row)


def register(router: APIRouter, ctx: TeamContext):
    service = NativeChatService(ctx)
    ctx.services["chat_native"] = service
    ctx.jobs.add("team-chat-event-compact", 60.0, lambda: compact_due(ctx), threaded=True)
    def space_deleted(session, space_id, **_):
        for chat_id in session.scalars(select(tm.TeamChat.id).where(tm.TeamChat.space_id == space_id)):
            cleanup_chat(ctx, session, chat_id)
    ctx.bus.on("space.deleted", space_deleted)
    current_user = user_dependency(ctx)

    def own(session, chat_id, user_id):
        from awb_cp.team.chat import own_chat
        own_chat(session, chat_id, user_id)
        return locked_chat(session, chat_id)

    @router.get("/v1/chats/{chat_id}/events")
    def events(chat_id: str, after_seq: int = Query(default=0, ge=0), limit: int = Query(default=200, ge=1, le=2000),
               user: dict = Depends(current_user)):
        with ctx.session() as session:
            from awb_cp.team.chat import own_chat
            chat = own_chat(session, chat_id, user["id"])
            # 节点上报事件要锁同一行；只读一页时锁着会让正在流式输出的事件在节点上排队。
            # 只有首次迁移旧数据、补 generation 这两种要写库的情况才加锁。
            if not chat.raw_migrated or not chat.generation:
                chat = locked_chat(session, chat_id)
            return ok(event_page(ctx, session, chat, after_seq, limit))

    @router.get("/v1/chats/{chat_id}/interactions")
    def interactions(chat_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            chat = own(session, chat_id, user["id"])
            rows = session.scalars(select(tm.TeamChatInteraction).where(
                tm.TeamChatInteraction.chat_id == chat.id, tm.TeamChatInteraction.generation == chat.generation)
                .order_by(tm.TeamChatInteraction.created_at, tm.TeamChatInteraction.id))
            return ok({"interactions": [interaction_view(r) for r in rows],
                       "generation": chat.generation, "revision": chat.revision})

    @router.post("/v1/chats/{chat_id}/commands")
    def commands(chat_id: str, body: dict = Body(), user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(service.enqueue(session, own(session, chat_id, user["id"]), body))

    @router.get("/v1/chats/{chat_id}/commands/{command_id}")
    def command_status(chat_id: str, command_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            chat = own(session, chat_id, user["id"])
            row = session.get(tm.TeamChatCommand, command_id)
            if row is None or row.chat_id != chat.id:
                raise TeamNotFound("command not found", "team_chat_command_not_found")
            return ok({**command_view(row, chat), "result": row.result_json, "error": row.error})

    @router.post("/node/v1/chat-commands/{command_id}/permission")
    def command_permission(command_id: str, request: Request, authorization: str | None = Header(default=None)):
        return ok(service.command_permission(authenticate_node(ctx, request, authorization), command_id))

    @router.post("/node/v1/runs/{run_id}/raw-events")
    def raw_events(run_id: str, request: Request, body: dict = Body(), authorization: str | None = Header(default=None)):
        return ok(service.report(authenticate_node(ctx, request, authorization), run_id, body))

    @router.post("/v1/chats/{chat_id}/file-access")
    def file_access(chat_id: str, body: dict = Body(), user: dict = Depends(current_user)):
        with ctx.session() as session:
            chat = own(session, chat_id, user["id"])
            root, path = chat.chat_temp_dir, body.get("path")
            if not root:
                raise TeamConflict("chat file directory is not confirmed by the node", "team_chat_files_unavailable")
            if not isinstance(path, str) or "\x00" in path or "\\" in path or not path:
                raise TeamError("path is required")
            absolute = posixpath.normpath(path if path.startswith("/") else posixpath.join(root, path))
            if absolute != root and not absolute.startswith(root + "/"):
                raise TeamError("path is outside this chat directory", "team_chat_file_forbidden", status=403)
            employee = ctx.store.get_user(chat.employee_id)
            assignment = ctx.store.get_user_assignment(chat.employee_id)
            if not employee or not assignment:
                raise TeamConflict("employee has no execution node", "team_chat_files_unavailable")
            node = ctx.store.get_node(assignment["node_id"])
            if not node:
                raise TeamConflict("execution node is unavailable", "team_chat_files_unavailable")
            token, expires = ctx.signer.issue_chat_files_token(user_id=chat.employee_id, actor_id=user["id"],
                node_id=node["id"], chat_id=chat.id, root=root, ttl_seconds=300,
                assignment_revision=int(assignment["revision"]), session_epoch=int(employee.get("session_epoch") or 1))
            return ok({"node": {"id": node["id"], "url": node["public_url"]}, "token": token,
                       "expires_at": ctx.service._timestamp(expires), "root": root, "path": absolute})
