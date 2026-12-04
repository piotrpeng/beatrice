// @vitest-environment jsdom
import { snapshotOf } from '../../../../../test/vitest/teamConversationReplay';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamConversationEvent, TeamConversationReplaySnapshot } from '../../../../../shared/teamConversation';
import type { ChatMessage } from '../model';
const bus = vi.hoisted(() => ({ emit: (_event: unknown) => {} }));
vi.mock('../../events', () => ({ useTeamEvents: (handler: typeof bus.emit) => { bus.emit = handler; } }));
vi.mock('../../api', () => ({ teamApi: { get: vi.fn() } }));
import { chatMetadataIndex, conversationMessages, conversationTurnChangeSets, messagesByIdMap, useTeamConversation } from '../useTeamConversation';

const replay = vi.fn();
const date = (index: number) => new Date(1700000000000 + index * 1000).toISOString();
const metadata = (index: number, role: 'user' | 'assistant'): ChatMessage => ({
  id: `${role}-${index}`, chat_id: 'chat', role, run_id: `run-${index}`,
  content: `${role} ${index}`, created_at: date(index * 2 + (role === 'assistant' ? 1 : 0)),
  attachments: [], failure_reason: null, elapsed_ms: null, quick_actions: [],
});
function history(engine: 'claude' | 'codex', count = 100): TeamConversationReplaySnapshot {
  const events: TeamConversationEvent[] = Array.from({ length: count }, (_, index) => ({
    event: { type: 'text', data: { text: `assistant ${index}`, isFinal: true } },
    persistId: `raw-${index}`, createdAt: Date.parse(date(index * 2 + 1)),
    runId: `run-${index}`, seq: index + 1, eventIndex: 0, generation: 'g1', engine,
  }));
  return { events, anchors: events.map((entry) => ({ kind: 'user', runId: entry.runId, seq: entry.seq, generation: 'g1', engine })),
    visibleRunIds: events.map((entry) => entry.runId), media: [], turnChangeSets: [],
    next_cursor: count, high_watermark: count, generation: 'g1', revision: 1, reset: true };
}
const rowsFor = (start: number, end: number) => Array.from({ length: end - start }, (_, offset) => [metadata(start + offset, 'user'), metadata(start + offset, 'assistant')]).flat();
beforeEach(() => { replay.mockReset(); window.electronAPI = { team: { replayConversation: replay } } as never; });

describe('D-2211 Team metadata history window', () => {
  it.each(['claude', 'codex'] as const)('presents complete metadata-covered runs without truncating %s replay state or anchors', async (engine) => {
    const raw = history(engine);
    raw.turnChangeSets = [{ id: 'change-50', anchorRunId: 'run-50', anchorClientId: 'raw-50', diffs: [] }] as never;
    replay.mockResolvedValue(raw);
    const hook = renderHook(() => useTeamConversation('chat'));
    try {
      await waitFor(() => expect(hook.result.current.loaded).toBe(true));
      const native = hook.result.current;
      const latest = rowsFor(75, 100);
      const first = conversationMessages(native, latest, [], { hasMore: true });
      expect(first.map((row) => row.content)).toEqual(latest.map((row) => row.content));
      expect(native.state?.messages).toHaveLength(100);
      expect(native.events).toHaveLength(100);
      expect(native.anchors).toHaveLength(100);
      expect(conversationTurnChangeSets(native, latest)).toEqual([]);
      const withAttachment = metadata(50, 'user');
      withAttachment.attachments = [{ id: 'attachment-50', filename: 'acc-history.txt' }] as never;
      const expanded = [...rowsFor(50, 75).map((row) => row.id === withAttachment.id ? withAttachment : row), ...latest];
      const second = conversationMessages(native, expanded, [], { hasMore: true });
      expect(second.map((row) => row.content)).toEqual(expanded.map((row) => row.content));
      expect(new Set(second.map((row) => row.clientId)).size).toBe(second.length);
      expect(chatMetadataIndex(second, messagesByIdMap(expanded), native.messageRuns, native.state?.messages).get('user-50')?.attachments).toEqual(withAttachment.attachments);
      expect(conversationTurnChangeSets(native, expanded)).toMatchObject([{ anchorClientId: 'user-50' }]);
    } finally { hook.unmount(); }
  });

  it('does not render the assistant-only run cut by the oldest metadata page boundary', async () => {
    replay.mockResolvedValue(history('codex', 3));
    const hook = renderHook(() => useTeamConversation('chat'));
    try {
      await waitFor(() => expect(hook.result.current.loaded).toBe(true));
      const partial = [metadata(1, 'assistant'), ...rowsFor(2, 3)];
      expect(conversationMessages(hook.result.current, partial, [], { hasMore: true }).map((row) => row.content)).toEqual(['user 2', 'assistant 2']);
      expect(conversationMessages(hook.result.current, [metadata(1, 'user'), ...partial], [], { hasMore: true }).map((row) => row.content)).toEqual(['user 1', 'assistant 1', 'user 2', 'assistant 2']);
      expect(conversationMessages(hook.result.current, partial, [], { hasMore: false }).map((row) => row.content)).toContain('assistant 0');
    } finally { hook.unmount(); }
  });

  it('defers raw-first prose until pending or user metadata arrives without losing the raw replay', async () => {
    const raw = history('claude', 4);
    replay.mockResolvedValue(raw);
    const hook = renderHook(() => useTeamConversation('chat'));
    try {
      await waitFor(() => expect(hook.result.current.loaded).toBe(true));
      const optimistic = { ...metadata(4, 'user'), id: 'optimistic', run_id: null };
      const page = [...rowsFor(2, 3), optimistic];
      expect(conversationMessages(hook.result.current, page, [], { hasMore: true }).map((row) => row.content)).toEqual(['user 2', 'assistant 2', 'user 4']);
      expect(conversationMessages(hook.result.current, page, ['run-3'], { hasMore: true }).map((row) => row.content)).toEqual(['user 2', 'assistant 2', 'assistant 3', 'user 4']);
      const arrived = [...rowsFor(2, 4), optimistic];
      expect(conversationMessages(hook.result.current, arrived, [], { hasMore: true }).map((row) => row.content)).toEqual(['user 2', 'assistant 2', 'user 3', 'assistant 3', 'user 4']);
      expect(hook.result.current.state?.messages).toHaveLength(4);
    } finally { hook.unmount(); }
  });

  it('does not confuse prioritized execution order with CP user history order', async () => {
    const raw = history('codex', 3);
    // Input run-0 was queued first, but run-2 was prioritized and executed before it.
    raw.events = [raw.events[2], raw.events[1], raw.events[0]].map((entry, index) => ({ ...entry, seq: index + 1 }));
    raw.anchors = raw.events.map((entry) => ({ kind: 'user', runId: entry.runId, seq: entry.seq, generation: 'g1', engine: 'codex' }));
    replay.mockResolvedValue(raw);
    const hook = renderHook(() => useTeamConversation('chat'));
    try {
      await waitFor(() => expect(hook.result.current.loaded).toBe(true));
      expect(conversationMessages(hook.result.current, rowsFor(1, 3), [], { hasMore: true }).map((row) => row.content)).toEqual(rowsFor(1, 3).map((row) => row.content));
    } finally { hook.unmount(); }
  });

  it('keeps failure cards, dismissed failures and empty-history optimistic input within the same window', async () => {
    const raw = history('codex', 3);
    raw.events[2] = { ...raw.events[2], event: { type: 'error', data: { message: 'provider failed', isTerminal: true } } };
    replay.mockResolvedValue(raw);
    const hook = renderHook(() => useTeamConversation('chat'));
    try {
      await waitFor(() => expect(hook.result.current.loaded).toBe(true));
      const failure = { ...metadata(2, 'assistant'), content: 'failure card', failure_reason: 'provider_error' };
      const rows = [...rowsFor(1, 2), metadata(2, 'user'), failure];
      expect(conversationMessages(hook.result.current, rows, [], { hasMore: true }).map((row) => row.content)).toEqual(['user 1', 'assistant 1', 'user 2', 'failure card']);
      expect(conversationMessages(hook.result.current, [...rows.slice(0, -1), { ...failure, failure_dismissed: true }], [], { hasMore: true }).map((row) => row.content)).toEqual(['user 1', 'assistant 1', 'user 2']);
      expect(conversationMessages(hook.result.current, [], [], { hasMore: true })).toEqual([]);
    } finally { hook.unmount(); }
  });

  it('does not resurrect rolled-back metadata when another older page is prepended', async () => {
    replay.mockResolvedValueOnce(history('codex', 4));
    const hook = renderHook(() => useTeamConversation('chat'));
    try {
      await waitFor(() => expect(hook.result.current.loaded).toBe(true));
      const before = rowsFor(2, 4);
      expect(conversationMessages(hook.result.current, before, [], { hasMore: true }).map((row) => row.content)).toContain('assistant 3');
      replay.mockResolvedValueOnce({ ...history('codex', 3), generation: 'g2', events: history('codex', 3).events.map((entry) => ({ ...entry, generation: 'g2' })) });
      act(() => bus.emit({ type: 'reset' }));
      await waitFor(() => expect(hook.result.current.generation).toBe('g2'));
      const after = conversationMessages(hook.result.current, rowsFor(0, 4), [], { hasMore: false });
      expect(after.map((row) => row.content)).toEqual(rowsFor(0, 3).map((row) => row.content));
    } finally { hook.unmount(); }
  });
});
