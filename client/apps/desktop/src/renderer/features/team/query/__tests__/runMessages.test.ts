/**
 * 运行消息缓存：按 seq 并集、没有条目就丢事件（门禁）、窗口外第一条立即写、窗口内攒到 100ms 一并写。
 */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TeamRunMessage } from '../../issues/types';
import { createRunMessageSink, mergeRunMessagesBySeq, RUN_MESSAGE_FLUSH_MS, runMessageKeys, unionRunMessagesBySeq } from '../runMessages';

const msg = (seq: number, over: Partial<TeamRunMessage> = {}): TeamRunMessage => ({
  run_id: 'r1', seq, type: 'text', tool: null, call_id: null, content: `m${seq}`, input: null, output: null, ...over,
});
const seqs = (l?: TeamRunMessage[]) => (l ?? []).map((m) => m.seq);

describe('unionRunMessagesBySeq', () => {
  it('server rows replace local rows with the same seq and nothing local is dropped', () => {
    const old = [msg(1), msg(2), msg(3)];
    const out = unionRunMessagesBySeq(old, [msg(2, { content: 'new' }), msg(4)]);
    expect(seqs(out)).toEqual([1, 2, 3, 4]);
    expect(out[1].content).toBe('new');
  });

  it('returns the previous array when nothing changed so subscribers do not re-render', () => {
    const old = [msg(1), msg(2)];
    expect(unionRunMessagesBySeq(old, [msg(1), msg(2)])).toBe(old);
    expect(unionRunMessagesBySeq(old, [])).toBe(old);
  });

  it('sorts rows that arrive out of order', () => {
    expect(seqs(unionRunMessagesBySeq([msg(5)], [msg(7), msg(1), msg(3)]))).toEqual([1, 3, 5, 7]);
  });
});

describe('mergeRunMessagesBySeq', () => {
  it('appends at the tail, keeps the first copy of a duplicate, inserts stragglers in place', () => {
    const base = [msg(1), msg(2), msg(5)];
    expect(seqs(mergeRunMessagesBySeq(base, [msg(6), msg(7)]))).toEqual([1, 2, 5, 6, 7]);
    expect(seqs(mergeRunMessagesBySeq(base, [msg(4), msg(3)]))).toEqual([1, 2, 3, 4, 5]);
    expect(mergeRunMessagesBySeq(base, [msg(2, { content: 'other' })])).toBe(base);
    expect(seqs(base)).toEqual([1, 2, 5]);
  });

  it('stays linear for a long stream', () => {
    let list: TeamRunMessage[] = [];
    for (let i = 1; i <= 20000; i += 100) list = mergeRunMessagesBySeq(list, Array.from({ length: 100 }, (_, k) => msg(i + k)));
    expect(list).toHaveLength(20000);
  });
});

describe('createRunMessageSink', () => {
  let qc: QueryClient;
  const read = (runId = 'r1') => qc.getQueryData<TeamRunMessage[]>(runMessageKeys.run(runId));
  beforeEach(() => {
    vi.useFakeTimers();
    qc = new QueryClient();
  });
  afterEach(() => vi.useRealTimers());

  it('drops messages for a run with no cache entry', () => {
    const sink = createRunMessageSink(qc);
    sink.push(msg(1));
    vi.advanceTimersByTime(RUN_MESSAGE_FLUSH_MS * 3);
    expect(read()).toBeUndefined();
    expect(qc.getQueryCache().find({ queryKey: runMessageKeys.run('r1') })).toBeUndefined();
    sink.dispose();
  });

  it('writes the first message at once and batches the rest into one write per window', () => {
    qc.setQueryData(runMessageKeys.run('r1'), [msg(1)]);
    const sink = createRunMessageSink(qc);
    const set = vi.spyOn(qc, 'setQueryData');
    sink.push(msg(2));
    expect(seqs(read())).toEqual([1, 2]); // 窗口外的第一条立即写
    sink.push(msg(3));
    sink.push(msg(4));
    expect(seqs(read())).toEqual([1, 2]);
    vi.advanceTimersByTime(RUN_MESSAGE_FLUSH_MS);
    expect(seqs(read())).toEqual([1, 2, 3, 4]);
    expect(set).toHaveBeenCalledTimes(2); // 立即写一次 + 窗口末一次
    sink.dispose();
  });

  it('goes back to writing at once after a quiet window', () => {
    qc.setQueryData(runMessageKeys.run('r1'), []);
    const sink = createRunMessageSink(qc);
    sink.push(msg(1));
    vi.advanceTimersByTime(RUN_MESSAGE_FLUSH_MS * 3);
    sink.push(msg(2));
    expect(seqs(read())).toEqual([1, 2]);
    sink.dispose();
  });

  it('drops the buffer when the entry is gone before the flush', () => {
    qc.setQueryData(runMessageKeys.run('r1'), [msg(1)]);
    const sink = createRunMessageSink(qc);
    sink.push(msg(2));
    sink.push(msg(3));
    qc.removeQueries({ queryKey: runMessageKeys.run('r1') });
    vi.advanceTimersByTime(RUN_MESSAGE_FLUSH_MS * 2);
    expect(read()).toBeUndefined();
    sink.dispose();
  });

  it('keeps each run in its own entry', () => {
    qc.setQueryData(runMessageKeys.run('r1'), []);
    qc.setQueryData(runMessageKeys.run('r2'), []);
    const sink = createRunMessageSink(qc);
    sink.push(msg(1));
    sink.push(msg(1, { run_id: 'r2' }));
    sink.push(msg(2, { run_id: 'r2' }));
    vi.advanceTimersByTime(RUN_MESSAGE_FLUSH_MS);
    expect(seqs(read('r1'))).toEqual([1]);
    expect(seqs(read('r2'))).toEqual([1, 2]);
    sink.dispose();
  });
});
