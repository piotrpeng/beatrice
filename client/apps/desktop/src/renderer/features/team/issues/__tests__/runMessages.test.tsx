// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get } }));

import { teamQueryClient } from '../../query/client';
import { createRealtimeSync } from '../../query/realtime';
import { mergeRunMessagesBySeq } from '../../query/runMessages';
import { buildTranscript, reuseItems } from '../detail/ExecutionLog';
import { useRunMessages } from '../detail/runMessages';
import type { TeamRunMessage } from '../types';

const msg = (seq: number, over: Partial<TeamRunMessage> = {}): TeamRunMessage => ({
  run_id: 'r1', seq, type: 'text', tool: null, call_id: null, content: `m${seq}`, input: null, output: null, ...over,
});
const seqs = (l: TeamRunMessage[]) => l.map((m) => m.seq);
const sync = createRealtimeSync(teamQueryClient);
/** 服务端每条消息一个 run:message 事件 */
const push = (...messages: TeamRunMessage[]) =>
  act(() => {
    for (const m of messages) sync.handle({ type: 'run:message', space_id: 'S', payload: { ...m, issue_id: 'i1', chat_id: null } } as never);
  });

describe('useRunMessages', () => {
  beforeEach(() => {
    get.mockReset();
    teamQueryClient.clear();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('loads once, then takes run:message events for its own run only', async () => {
    get.mockResolvedValue([msg(1), msg(2)]);
    const { result } = renderHook(() => useRunMessages('r1'));
    await waitFor(() => expect(result.current.load).toBe('done'));
    expect(get).toHaveBeenCalledWith('/team/v1/runs/r1/messages?after=0');
    push(msg(3), msg(4), msg(9, { run_id: 'other' }), msg(2), msg(5));
    await waitFor(() => expect(seqs(result.current.messages)).toEqual([1, 2, 3, 4, 5]));
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('does not fetch while disabled and drops events for a run nobody reads', () => {
    const { result } = renderHook(() => useRunMessages('r1', false));
    push(msg(1));
    expect(get).not.toHaveBeenCalled();
    expect(result.current.messages).toEqual([]);
  });

  it('keeps events that land while the first fetch is still in flight', async () => {
    let resolve!: (v: TeamRunMessage[]) => void;
    get.mockReturnValue(new Promise((r) => (resolve = r)));
    const { result } = renderHook(() => useRunMessages('r1'));
    await waitFor(() => expect(get).toHaveBeenCalled());
    push(msg(3));
    await act(async () => resolve([msg(1), msg(2)]));
    await waitFor(() => expect(seqs(result.current.messages)).toEqual([1, 2, 3]));
  });

  it('refetches once when the run stops being live', async () => {
    get.mockResolvedValue([msg(1)]);
    const { result, rerender } = renderHook(({ live }) => useRunMessages('r1', true, live), { initialProps: { live: true } });
    await waitFor(() => expect(result.current.load).toBe('done'));
    expect(get).toHaveBeenCalledTimes(1);
    get.mockResolvedValue([msg(1), msg(2)]);
    rerender({ live: false });
    await waitFor(() => expect(seqs(result.current.messages)).toEqual([1, 2]));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('keeps the truncation flag the server sent and never asks for the full text', async () => {
    get.mockResolvedValue([msg(1, { type: 'tool_result', output: 'head', output_truncated: true })]);
    const { result } = renderHook(() => useRunMessages('r1'));
    await waitFor(() => expect(result.current.load).toBe('done'));
    push(msg(2, { type: 'tool_result', output: 'x'.repeat(8000), output_truncated: true }));
    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    expect(result.current.messages.map((m) => m.output_truncated)).toEqual([true, true]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('shows nothing from the previous run after switching', async () => {
    get.mockResolvedValue([msg(1)]);
    const { result, rerender } = renderHook(({ id }) => useRunMessages(id), { initialProps: { id: 'r1' } });
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    get.mockResolvedValue([msg(7, { run_id: 'r2' })]);
    rerender({ id: 'r2' });
    expect(result.current.messages).toHaveLength(0);
    await waitFor(() => expect(seqs(result.current.messages)).toEqual([7]));
  });
});

describe('transcript item reuse', () => {
  const t = ((k: string) => k) as never;
  it('keeps untouched items by identity across a rebuild so memoized rows skip rendering', () => {
    const a = [msg(1, { type: 'thinking', content: 'plan' }), msg(2, { type: 'tool_use', tool: 'Bash', call_id: 'c1', input: { command: 'ls' } })];
    const first = buildTranscript(a, null, t);
    const b = mergeRunMessagesBySeq(a, [msg(3, { type: 'tool_result', call_id: 'c1', output: 'ok' }), msg(4)]);
    const second = reuseItems(first, buildTranscript(b, null, t));
    expect(second[0]).toBe(first[0]); // 没变
    expect(second[1]).not.toBe(first[1]); // 工具结果回来了，输出变了
    expect(second[1].output).toBe('ok');
    expect(second).toHaveLength(3);
  });

  it('carries output_truncated from the result onto the tool row', () => {
    const items = buildTranscript(
      [msg(1, { type: 'tool_use', tool: 'Bash', call_id: 'c1' }), msg(2, { type: 'tool_result', call_id: 'c1', output: 'head', output_truncated: true })],
      null,
      t,
    );
    expect(items).toHaveLength(1);
    expect(items[0].outputTruncated).toBe(true);
  });
});
