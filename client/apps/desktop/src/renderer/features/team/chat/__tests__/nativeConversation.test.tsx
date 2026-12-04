// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamConversationEvent, TeamConversationReplayResult } from '../../../../../shared/teamConversation';
const bus = vi.hoisted(() => ({ emit: (_event: unknown) => {} }));
vi.mock('../../events', () => ({ useTeamEvents: (handler: typeof bus.emit) => { bus.emit = handler; } }));
import { createInitialState, reduceConversationEvent } from '@/lib/makerChatStore';
import { __resetComposerTypingActivityForTest, markComposerTypingActivity } from '@/lib/composerTypingActivity';
import { conversationMessages, conversationTurnChangeSets, useTeamConversation, useConversationRunMetadata } from '../useTeamConversation';
import { teamQueryClient } from '../../query/client';
const runApi = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../api', () => ({ teamApi: runApi }));

const entry = (seq: number, event: TeamConversationEvent['event'], overrides: Partial<TeamConversationEvent> = {}): TeamConversationEvent => ({ event, persistId: `m${seq}`, createdAt: 1700000000000 + seq, runId: 'r1', seq, eventIndex: 0, generation: 'g1', engine: 'codex', ...overrides });
const page = (events: TeamConversationEvent[], overrides: Partial<TeamConversationReplayResult> = {}): TeamConversationReplayResult => ({ events, anchors: [], media: [], turnChangeSets: [], visibleRunIds: ['r1'], next_cursor: Math.max(0, ...events.map((event) => event.seq)), high_watermark: Math.max(0, ...events.map((event) => event.seq)), generation: 'g1', revision: 1, ...overrides });
const replay = vi.fn();
beforeEach(() => { replay.mockReset(); window.electronAPI = { team: { replayConversation: replay } } as never; });

describe('Team raw conversation projection', () => {
  it('replaces replay turn details and anchors each card to the actual CP user id for its run', async () => {
    const detail = { id: 'set-1', anchorRunId: 'r1', anchorClientId: 'native-event-id', isReversible: true, diffs: [{ id: 'diff-1' }] };
    replay.mockResolvedValueOnce(page([], { turnChangeSets: [detail as never] }));
    const hook = renderHook(() => useTeamConversation('c1'));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    const metadata = [
      { id: 'assistant-metadata', role: 'assistant', run_id: 'r1' },
      { id: 'real-cp-user', role: 'user', run_id: 'r1' },
      { id: 'other-user', role: 'user', run_id: 'r2' },
    ];
    expect(conversationTurnChangeSets(hook.result.current, metadata as never)).toEqual([{ ...detail, anchorClientId: 'real-cp-user', isReversible: true }]);
    expect(conversationTurnChangeSets(hook.result.current, [])).toEqual([]);
    replay.mockResolvedValueOnce(page([], { turnChangeSets: [], reset: true, generation: 'g2' }));
    act(() => bus.emit({ type: 'reset' }));
    await waitFor(() => expect(hook.result.current.generation).toBe('g2'));
    expect(hook.result.current.turnChangeSets).toEqual([]);
    hook.unmount();
  });

  it('consumes stable persist ids and server dates, calibrates final text, and replaces tool summary with full content', () => {
    let state = createInitialState('codex');
    state = reduceConversationEvent(state, entry(1, { type: 'text', data: { text: 'hel', isFinal: false } }));
    state = reduceConversationEvent(state, entry(2, { type: 'text', data: { text: 'hello', isFinal: true, isFullText: true } }, { persistId: 'm1' }));
    state = reduceConversationEvent(state, entry(3, { type: 'tool_result', data: { toolUseIds: ['t1'] } }, { persistId: 'result', resolvedContent: 'summary' }));
    state = reduceConversationEvent(state, entry(4, { type: 'tool_result_full', data: { toolUseId: 't1' } }, { persistId: 'result', resolvedContent: 'full' }));
    expect(state.agentKind).toBe('codex');
    expect(state.messages.map((message) => [message.clientId, message.content])).toEqual([['m1', 'hello'], ['result', 'full']]);
    expect(state.messages[0].createdAt).toBe(new Date(1700000000001).toISOString());
    expect(state.messages[1].createdAt).toBe(new Date(1700000000003).toISOString());
  });

  it('uses persisted event time through thinking start, delta and final', () => {
    let state = createInitialState('codex');
    state = reduceConversationEvent(state, entry(1, { type: 'thinking', data: { stage: 'start', blockId: 'think', startedAt: Date.now() } }));
    state = reduceConversationEvent(state, entry(2, { type: 'thinking', data: { stage: 'delta', blockId: 'think', text: 'reason' } }));
    state = reduceConversationEvent(state, entry(3, { type: 'thinking', data: { stage: 'final', blockId: 'think', text: 'reasoned', durationMs: 2 } }));
    expect(state.messages[0]).toMatchObject({ createdAt: new Date(1700000000001).toISOString(), thinkingStartedAt: 1700000000001, thinkingDurationMs: 2, content: 'reasoned' });
  });

  it('materializes a terminal error for the Team failure card instead of relying on the hidden Solo tail banner', () => {
    const state = reduceConversationEvent(createInitialState('claude-code'), entry(1, { type: 'error', data: { message: 'unavailable', reason: 'provider_error', isTerminal: true } }, { engine: 'claude' }));
    expect(state.messages.at(-1)).toMatchObject({ clientId: 'm1', role: 'error', content: 'unavailable' });
  });

  it('repairs dropped SSE notifications by seq, consumes every projection of one raw seq, and replaces history on reset', async () => {
    replay.mockResolvedValueOnce(page([entry(1, { type: 'text', data: { text: 'a', isFinal: false } })], { reset: true }));
    const hook = renderHook(() => useTeamConversation('c1'));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    replay.mockResolvedValueOnce(page([
      entry(2, { type: 'text', data: { text: 'b', isFinal: false } }, { persistId: 'm1' }),
      entry(2, { type: 'done', data: {} }, { eventIndex: 1 }),
    ]));
    act(() => bus.emit({ type: 'chat:engine_event', payload: { chat_id: 'c1', seq: 2 } }));
    await waitFor(() => expect(hook.result.current.state?.messages[0].content).toBe('ab'));
    expect(hook.result.current.state?.messages[0].isStreaming).toBe(false);
    expect(replay.mock.calls[1][0]).toEqual({ chatId: 'c1', afterSeq: 1 });
    replay.mockResolvedValueOnce(page([entry(3, { type: 'text', data: { text: 'new', isFinal: true } }, { generation: 'g2' })], { reset: true, generation: 'g2' }));
    act(() => bus.emit({ type: 'reset' }));
    await waitFor(() => expect(hook.result.current.state?.messages.map((message) => message.content)).toEqual(['new']));
    hook.unmount();
  });

  it('recovers the completed reply on run completion alone and lets chat:done replace the fallback', async () => {
    vi.useFakeTimers();
    replay.mockResolvedValueOnce(page([]));
    const hook = renderHook(() => useTeamConversation('c1'));
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      replay.mockResolvedValueOnce(page([entry(1, { type: 'text', data: { text: 'saved reply', isFinal: true } })]));
      act(() => bus.emit({ type: 'run:completed', payload: { chat_id: 'c1', id: 'r1' } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(hook.result.current.state?.messages[0].content).toBe('saved reply');

      replay.mockResolvedValueOnce(page([], { next_cursor: 1, high_watermark: 1, unchanged: true }));
      act(() => {
        bus.emit({ type: 'run:completed', payload: { chat_id: 'c1', id: 'r2' } });
        bus.emit({ type: 'chat:done', payload: { chat_id: 'c1', run_id: 'r2' } });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(replay).toHaveBeenCalledTimes(3);

      // 服务端一般先发保存完回复的 chat:done，再发 run:completed。
      replay.mockResolvedValueOnce(page([], { next_cursor: 1, high_watermark: 1, unchanged: true }));
      act(() => {
        bus.emit({ type: 'chat:done', payload: { chat_id: 'c1', run_id: 'r3' } });
        bus.emit({ type: 'run:completed', payload: { chat_id: 'c1', id: 'r3' } });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(replay).toHaveBeenCalledTimes(4);
    } finally {
      hook.unmount();
      vi.useRealTimers();
    }
  });

  it('和 Solo 同一个刷新节奏：文字增量攒到下一拍（32ms），打字时 250ms，结束等控制事件立刻刷新', async () => {
    vi.useFakeTimers();
    __resetComposerTypingActivityForTest();
    const delta = (seq: number, text: string) => entry(seq, { type: 'text', data: { text, isFinal: false } });
    const notify = (seq: number) => act(() => bus.emit({ type: 'chat:engine_event', payload: { chat_id: 'c1', seq } }));
    const content = () => hook.result.current.state?.messages[0].content;
    replay.mockResolvedValueOnce(page([delta(1, 'a')], { reset: true }));
    const hook = renderHook(() => useTeamConversation('c1'));
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(content()).toBe('a'); // 首次加载不攒
      replay.mockResolvedValueOnce(page([delta(2, 'b')]));
      notify(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      expect(content()).toBe('a');
      await act(async () => { await vi.advanceTimersByTimeAsync(30); });
      expect(content()).toBe('ab');

      markComposerTypingActivity();
      replay.mockResolvedValueOnce(page([delta(3, 'c')]));
      notify(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(content()).toBe('ab'); // 打字时让出主线程
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(content()).toBe('abc');

      replay.mockResolvedValueOnce(page([delta(4, 'd'), entry(5, { type: 'done', data: {} })]));
      notify(5);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(hook.result.current.state?.messages[0]).toMatchObject({ content: 'abcd', isStreaming: false });
    } finally {
      hook.unmount();
      __resetComposerTypingActivityForTest();
      vi.useRealTimers();
    }
  });

  it('does not query idle conversations and catches up on reconnect (D-1963)', async () => {
    vi.useFakeTimers();
    const previousVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    replay.mockResolvedValueOnce(page([entry(1, { type: 'text', data: { text: 'partial', isFinal: false } })], { reset: true }))
      .mockResolvedValue(page([entry(2, { type: 'text', data: { text: 'partial complete', isFinal: true, isFullText: true } }, { persistId: 'm1' }), entry(3, { type: 'done', data: {} })]));
    const hook = renderHook(() => useTeamConversation('c1'));
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(hook.result.current.state?.messages[0].content).toBe('partial');
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(replay).toHaveBeenCalledTimes(1);
      replay.mockResolvedValueOnce(page([entry(1, { type: 'text', data: { text: 'partial complete', isFinal: true } }), entry(3, { type: 'done', data: {} })], { reset: true }));
      act(() => bus.emit({ type: 'reset' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(replay).toHaveBeenLastCalledWith({ chatId: 'c1', afterSeq: 1, reset: true });
      expect(hook.result.current.state?.messages[0]).toMatchObject({ content: 'partial complete', isStreaming: false });
      const calls = replay.mock.calls.length;
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(replay).toHaveBeenCalledTimes(calls);
      hook.unmount();
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(replay).toHaveBeenCalledTimes(calls);
    } finally {
      hook.unmount();
      if (previousVisibility) Object.defineProperty(document, 'visibilityState', previousVisibility);
      vi.useRealTimers();
    }
  });

  it('deduplicates run metadata across views and refreshes an active cached run through completion (D-1958)', async () => {
    vi.useFakeTimers();
    teamQueryClient.clear();
    const running = { id: 'r1', model: 'model-a', status: 'running', completed_at: null, usage: { input_tokens: 2, output_tokens: 3, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd: 0 } };
    // 首次批量取，收到状态事件后只重取该运行。
    const single = vi.fn().mockResolvedValue({ ...running, status: 'completed', completed_at: '2026-10-31T00:00:01Z' });
    runApi.get.mockImplementation((path: string) => (path.startsWith('/team/v1/runs?ids=') ? Promise.resolve([running]) : single(path)));
    const first = renderHook(() => useConversationRunMetadata(['r1', 'r1']));
    const second = renderHook(() => useConversationRunMetadata(['r1']));
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      expect(runApi.get).toHaveBeenCalledTimes(1);
      expect(first.result.current.get('r1')?.status).toBe('running');
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(runApi.get).toHaveBeenCalledTimes(1);
      act(() => bus.emit({ type: 'run:completed', payload: { id: 'r1' } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      expect(first.result.current.get('r1')?.status).toBe('completed');
      expect(second.result.current.get('r1')?.completed_at).toBe('2026-10-31T00:00:01Z');
    } finally { first.unmount(); second.unmount(); teamQueryClient.clear(); vi.useRealTimers(); }
  });

  it('keeps an empty branch mask authoritative while retaining optimistic and pending inputs', async () => {
    replay.mockResolvedValueOnce(page([], { high_watermark: 9, next_cursor: 9, visibleRunIds: [], reset: true }));
    const hook = renderHook(() => useTeamConversation('c1'));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    const metadata = [{ id: 'old-user', role: 'user', run_id: 'old', content: 'removed', created_at: '2020-01-01' }, { id: 'old-reply', role: 'assistant', run_id: 'old', content: 'removed reply', created_at: '2020-01-02' }, { id: 'optimistic', role: 'user', run_id: null, content: 'draft', created_at: '' }, { id: 'new-user', role: 'user', run_id: 'pending', content: 'new', created_at: '2026-01-01' }];
    expect(conversationMessages(hook.result.current, metadata as never, ['pending']).map((message) => message.content)).toEqual(['draft', 'new']);
    hook.unmount();
  });

  it('keeps first empty-history metadata visible before any raw events exist', async () => {
    replay.mockResolvedValueOnce(page([], { reset: true, visibleRunIds: [] }));
    const hook = renderHook(() => useTeamConversation('c1'));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    expect(conversationMessages(hook.result.current, [{ id: 'user', role: 'user', run_id: 'new', content: 'first input', created_at: '' }] as never)).toHaveLength(1);
    hook.unmount();
  });

  it('injects user metadata but never duplicates a raw final with the chat final', async () => {
    replay.mockResolvedValueOnce(page([entry(1, { type: 'text', data: { text: 'raw final', isFinal: true } })], { reset: true }));
    const hook = renderHook(() => useTeamConversation('c1'));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    const rows = conversationMessages(hook.result.current, [
      { id: 'user', run_id: 'r1', role: 'user', content: 'question', created_at: '2020-01-01T00:00:00Z', attachments: [] },
      { id: 'final', run_id: 'r1', role: 'assistant', content: 'raw final', created_at: '2024-01-01T00:00:00Z', attachments: [] },
    ] as never);
    expect(rows.map((message) => message.content)).toEqual(['question', 'raw final']);
    hook.unmount();
  });
});
