/**
 * 对话缓存：最新一页并进缓存时保留翻出来的更早消息、chat:* / run:* 事件的增量写入和失效。
 */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chatRowKey } from '../../chat/ChatWindow';
import type { ChatMessage } from '../../chat/model';
import type { TeamEvent } from '../../events';
import { chatDetailKeys, mergeNewestPage, type ChatMessagesData } from '../chatDetail';
import { appendMessage, createChatSync, type ChatSync } from '../chatSync';

vi.mock('../../events', () => ({ useTeamEvents: () => {} }));

const m = (id: string, over: Partial<ChatMessage> = {}) =>
  ({ id, chat_id: 'c1', role: 'user', content: id, run_id: null, failure_reason: null, elapsed_ms: null, created_at: '', attachments: [], quick_actions: [], ...over }) as ChatMessage;
const data = (ids: string[], cursor: string | null = null): ChatMessagesData => ({ messages: ids.map((id) => m(id)), cursor });
const ev = (type: string, payload: unknown): TeamEvent => ({ type, space_id: 'S', payload }) as unknown as TeamEvent;

describe('mergeNewestPage', () => {
  it('keeps the earlier pages and their cursor when the newest page starts inside the cache', () => {
    const out = mergeNewestPage(data(['m1', 'm2', 'm3', 'm4'], 'older'), data(['m3', 'm4', 'm5'], 'ignored'));
    expect(out.messages.map((x) => x.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    expect(out.cursor).toBe('older');
  });

  it('takes the fetched page as is when it starts at the first cached message, or the cache is empty', () => {
    const next = data(['m1', 'm2'], 'c');
    expect(mergeNewestPage(data(['m1']), next)).toBe(next);
    expect(mergeNewestPage(undefined, next)).toBe(next);
  });
});

describe('chatRowKey', () => {
  it('shares one key between a running turn and its saved reply, and keeps the user message apart', () => {
    expect(chatRowKey(0, { kind: 'live', runId: 'r1' })).toBe(chatRowKey(1, { kind: 'msg', m: m('a1', { role: 'assistant', run_id: 'r1' }) }));
    expect(chatRowKey(0, { kind: 'msg', m: m('u1', { role: 'user', run_id: 'r1' }) })).toBe('msg:u1');
  });
});

describe('createChatSync', () => {
  let qc: QueryClient;
  let sync: ChatSync;
  beforeEach(() => {
    vi.useFakeTimers();
    qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    sync = createChatSync(qc);
  });
  afterEach(() => {
    sync.dispose();
    vi.useRealTimers();
  });

  it('appends a pushed message once, and patches quick actions onto its reply', () => {
    qc.setQueryData(chatDetailKeys.messages('c1'), data(['m1']));
    sync.handle(ev('chat:message', { chat_id: 'c1', message: m('m2', { role: 'assistant' }) }));
    sync.handle(ev('chat:message', { chat_id: 'c1', message: m('m2', { role: 'assistant' }) }));
    expect(qc.getQueryData<ChatMessagesData>(chatDetailKeys.messages('c1'))!.messages.map((x) => x.id)).toEqual(['m1', 'm2']);
    sync.handle(ev('chat:quick_actions', { chat_id: 'c1', message_id: 'm2', quick_actions: [{ label: 'x', prompt: 'x' }] }));
    expect(qc.getQueryData<ChatMessagesData>(chatDetailKeys.messages('c1'))!.messages[1].quick_actions).toHaveLength(1);
    expect(appendMessage(data(['m1']), m('m1')).messages).toHaveLength(1);
  });

  it('reconciles unknown raw-first runs once per chat without making a request for every delta', () => {
    qc.setQueryData(chatDetailKeys.messages('c1'), { messages: [m('u1', { run_id: 'known' })], cursor: 'older' });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    sync.handle(ev('chat:engine_event', { chat_id: 'c1', run_id: 'known' }));
    for (let index = 0; index < 100; index++) sync.handle(ev('chat:engine_event', { chat_id: 'c1', run_id: 'new' }));
    vi.advanceTimersByTime(100);
    expect(spy.mock.calls.map((call) => call[0]?.queryKey)).toEqual([chatDetailKeys.pending('c1'), chatDetailKeys.messages('c1')]);
    spy.mockClear();
    for (let index = 0; index < 100; index++) sync.handle(ev('chat:engine_event', { chat_id: 'c1', run_id: 'new' }));
    vi.advanceTimersByTime(1000);
    expect(spy).not.toHaveBeenCalled();
    sync.handle(ev('chat:engine_event', { chat_id: 'c2', run_id: 'new' }));
    vi.advanceTimersByTime(100);
    expect(spy.mock.calls.map((call) => call[0]?.queryKey)).toEqual([chatDetailKeys.pending('c2'), chatDetailKeys.messages('c2')]);
  });

  it('bounds raw-first run memory and drops owner-scoped reconciliation state on dispose', () => {
    const spy = vi.spyOn(qc, 'invalidateQueries');
    for (let index = 0; index < 257; index++) sync.handle(ev('chat:engine_event', { chat_id: 'c1', run_id: `run-${index}` }));
    vi.advanceTimersByTime(100);
    spy.mockClear();
    sync.handle(ev('chat:engine_event', { chat_id: 'c1', run_id: 'run-0' }));
    vi.advanceTimersByTime(100);
    expect(spy).toHaveBeenCalledTimes(2); // oldest entry was evicted at the fixed bound
    qc.setQueryData(chatDetailKeys.messages('c1'), data(['owner-message']));
    qc.clear(); spy.mockClear();
    sync.handle(ev('chat:engine_event', { chat_id: 'c1', run_id: 'run-256' }));
    vi.advanceTimersByTime(100);
    expect(spy).toHaveBeenCalledTimes(2); // account cache clear also clears run reconciliation memory
    sync.dispose(); spy.mockClear();
    sync.handle(ev('chat:engine_event', { chat_id: 'c1', run_id: 'run-256' }));
    vi.advanceTimersByTime(100);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('does not cancel a chat done reconciliation when an unrelated query is garbage collected', () => {
    const other = ['team', 'conversation-run', 'unrelated'];
    qc.setQueryData(other, { id: 'unrelated' });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    sync.handle(ev('chat:done', { chat_id: 'c1', run_id: 'r1', status: 'completed' }));
    qc.removeQueries({ queryKey: other, exact: true });
    vi.advanceTimersByTime(100);
    expect(spy.mock.calls.map((call) => call[0]?.queryKey)).toEqual([
      chatDetailKeys.messages('c1'), chatDetailKeys.pending('c1'), chatDetailKeys.restores('c1'),
      chatDetailKeys.wakeups('c1'),
    ]);
  });

  it('cleans only the removed chat history while keeping other chats scheduled and deduplicated', () => {
    qc.setQueryData(chatDetailKeys.messages('c1'), data(['c1-user']));
    qc.setQueryData(chatDetailKeys.messages('c2'), data(['c2-user']));
    sync.handle(ev('chat:engine_event', { chat_id: 'c1', run_id: 'new-1' }));
    sync.handle(ev('chat:engine_event', { chat_id: 'c2', run_id: 'new-2' }));
    const spy = vi.spyOn(qc, 'invalidateQueries');
    qc.removeQueries({ queryKey: chatDetailKeys.messages('c1'), exact: true });
    vi.advanceTimersByTime(100);
    expect(spy.mock.calls.map((call) => call[0]?.queryKey)).toEqual([chatDetailKeys.pending('c2'), chatDetailKeys.messages('c2')]);
    spy.mockClear();
    sync.handle(ev('chat:engine_event', { chat_id: 'c1', run_id: 'new-1' }));
    sync.handle(ev('chat:engine_event', { chat_id: 'c2', run_id: 'new-2' }));
    vi.advanceTimersByTime(100);
    expect(spy.mock.calls.map((call) => call[0]?.queryKey)).toEqual([chatDetailKeys.pending('c1'), chatDetailKeys.messages('c1')]);
  });

  it('invalidates the pending / history of that chat only, merged within 100ms', () => {
    const spy = vi.spyOn(qc, 'invalidateQueries');
    sync.handle(ev('run:status', { chat_id: 'c1', run_id: 'r1' }));
    sync.handle(ev('run:status', { chat_id: 'c1', run_id: 'r1' }));
    sync.handle(ev('run:status', { run_id: 'r2' })); // 不是对话的运行
    expect(spy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(spy.mock.calls.map((c) => c[0]?.queryKey)).toEqual([chatDetailKeys.pending('c1')]);
    spy.mockClear();
    sync.handle(ev('chat:done', { chat_id: 'c1', run_id: 'r1', status: 'completed' }));
    vi.advanceTimersByTime(100);
    expect(spy.mock.calls.map((c) => c[0]?.queryKey)).toEqual([
      chatDetailKeys.messages('c1'),
      chatDetailKeys.pending('c1'),
      chatDetailKeys.restores('c1'),
      chatDetailKeys.wakeups('c1'),
    ]);
  });

  it('refreshes a missing reply on run completion and coalesces the normal chat completion', () => {
    const messages = chatDetailKeys.messages('c1');
    qc.setQueryData<ChatMessagesData>(messages, { messages: [m('user', { run_id: 'r1' })], cursor: null });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    sync.handle(ev('run:completed', { chat_id: 'c1', id: 'r1' }));
    vi.advanceTimersByTime(100);
    expect(spy.mock.calls.map(([filters]) => filters?.queryKey)).toContainEqual(messages);

    spy.mockClear();
    sync.handle(ev('run:completed', { chat_id: 'c1', id: 'r1' }));
    sync.handle(ev('chat:done', { chat_id: 'c1', run_id: 'r1' }));
    vi.advanceTimersByTime(100);
    expect(spy.mock.calls.filter(([filters]) => String(filters?.queryKey) === String(messages))).toHaveLength(1);

    spy.mockClear();
    sync.handle(ev('chat:message', { chat_id: 'c1', message: m('reply', { role: 'assistant', run_id: 'r1' }) }));
    sync.handle(ev('run:completed', { chat_id: 'c1', id: 'r1' }));
    vi.advanceTimersByTime(100);
    expect(spy.mock.calls.map(([filters]) => filters?.queryKey)).not.toContainEqual(messages);
  });
});
