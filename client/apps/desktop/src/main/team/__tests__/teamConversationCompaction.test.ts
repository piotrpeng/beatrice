/**
 * 完整快照压实流式增量后，切回对话的窗口和一直开着、逐条增量对账的窗口拼出的消息必须完全一样。
 * 原始事件走真实的引擎适配器和主进程投影，展示状态走渲染端真实的 reducer。
 */
import { snapshotOf } from '../../../test/vitest/teamConversationReplay';
import { describe, expect, it } from 'vitest';
import { createTeamEngineAdapter } from '@cindy/maker-core';
import { compactStreamDeltas, type TeamConversationEvent, type TeamConversationReplayResult } from '../../../shared/teamConversation';
import { createInitialState, reduceConversationEvent } from '../../../renderer/lib/makerChatStore';
import { TeamConversationReplayService, type TeamRawConversationEvent } from '../teamConversation';

const at = '2026-11-07T12:00:00.000Z';
const TOKENS = ['命运', '石之门', '的', '选择', '，', 'El ', 'Psy ', 'Congroo', '。\n'];

function claudeRun(run: string, round: number): Record<string, unknown>[] {
  const session = { session_id: 'sdk', parent_tool_use_id: null };
  const stream = (event: Record<string, unknown>) => ({ type: 'stream_event', uuid: `${run}-${Math.random()}`, event, ...session });
  const thinking = Array.from({ length: 40 }, (_, i) => `想${i}`);
  const text = Array.from({ length: 120 }, (_, i) => TOKENS[i % TOKENS.length]);
  const tool = round % 2 === 0;
  return [
    { type: 'team_run_started' },
    stream({ type: 'message_start', message: { id: `${run}-m1`, model: 'claude-sonnet-4-6', usage: { input_tokens: 10 } } }),
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    ...thinking.map(thinking => stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } })),
    stream({ type: 'content_block_stop', index: 0 }),
    stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    ...text.map(text => stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } })),
    stream({ type: 'content_block_stop', index: 1 }),
    ...(tool ? [
      stream({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: `${run}-tool`, name: 'Bash', input: {} } }),
      stream({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"command":"pwd"}' } }),
      stream({ type: 'content_block_stop', index: 2 }),
    ] : []),
    stream({ type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 50 } }),
    stream({ type: 'message_stop' }),
    { type: 'assistant', uuid: `${run}-a1`, ...session, message: { id: `${run}-m1`, role: 'assistant', model: 'claude-sonnet-4-6', content: [
      { type: 'thinking', thinking: thinking.join('') }, { type: 'text', text: text.join('') },
      ...(tool ? [{ type: 'tool_use', id: `${run}-tool`, name: 'Bash', input: { command: 'pwd' } }] : []),
    ] } },
    ...(tool ? [
      { type: 'user', uuid: `${run}-u1`, ...session, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${run}-tool`, content: '/workspace' }] } },
      stream({ type: 'message_start', message: { id: `${run}-m2`, model: 'claude-sonnet-4-6', usage: { input_tokens: 10 } } }),
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ...text.map(text => stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })),
      stream({ type: 'content_block_stop', index: 0 }),
      stream({ type: 'message_stop' }),
      { type: 'assistant', uuid: `${run}-a2`, ...session, message: { id: `${run}-m2`, role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: text.join('') }] } },
    ] : []),
    { type: 'result', subtype: 'success', is_error: false, result: text.join(''), usage: { input_tokens: 100, output_tokens: 50 }, total_cost_usd: 0.01, ...session },
    { type: 'team_run_finished', status: 'completed' },
  ];
}

function codexRun(run: string, round: number): Record<string, unknown>[] {
  const turn = `${run}-turn`;
  const base = { threadId: 'thread', turnId: turn };
  const thinking = Array.from({ length: 40 }, (_, i) => `想${i}`);
  const text = Array.from({ length: 120 }, (_, i) => TOKENS[i % TOKENS.length]);
  return [
    { type: 'team_run_started' },
    ...(round === 0 ? [{ method: 'thread/started', params: { thread: { id: 'thread', cwd: '/workspace' } } }] : []),
    { method: 'turn/started', params: { threadId: 'thread', turn: { id: turn } } },
    { method: 'item/started', params: { ...base, item: { id: `${run}-r`, type: 'reasoning', summary: [], content: [] } } },
    ...thinking.map(delta => ({ method: 'item/reasoning/textDelta', params: { ...base, itemId: `${run}-r`, delta } })),
    { method: 'item/completed', params: { ...base, item: { id: `${run}-r`, type: 'reasoning', summary: [], content: [thinking.join('')] } } },
    { method: 'item/started', params: { ...base, item: { id: `${run}-msg`, type: 'agentMessage', text: '' } } },
    ...text.map(delta => ({ method: 'item/agentMessage/delta', params: { ...base, itemId: `${run}-msg`, delta } })),
    { method: 'item/completed', params: { ...base, item: { id: `${run}-msg`, type: 'agentMessage', text: text.join('') } } },
    { method: 'turn/completed', params: { threadId: 'thread', turn: { id: turn, status: 'completed' } } },
    { type: 'team_run_finished', status: 'completed' },
  ];
}

function conversation(engine: 'claude' | 'codex', rounds: number): TeamRawConversationEvent[] {
  const out: TeamRawConversationEvent[] = [];
  for (let round = 0; round <= rounds; round++) {
    const run = `run${round}`;
    const full = engine === 'claude' ? claudeRun(run, round) : codexRun(run, round);
    // 最后一轮停在正文输出到一半：切回来时这一块还没有收尾全文兜底，只能靠拼好的增量
    const events = round < rounds ? full : full.slice(0, Math.floor(full.length * 0.6));
    events.forEach((event, index) => out.push({ chat_id: 'chat', run_id: run, engine, seq: out.length + 1, run_seq: index + 1,
      generation: 'g1', direction: 'inbound', event, created_at: at }));
  }
  return out;
}

/** 和 useTeamConversation 一样：按 seq 排序、按 seq:eventIndex 去重，再逐条交给 reducer。 */
function view(engine: 'claude' | 'codex') {
  let state: ReturnType<typeof createInitialState> | null = null;
  let seen = new Set<string>();
  let cursor = 0;
  let applied = 0;
  return {
    get applied() { return applied; },
    get cursor() { return cursor; },
    get messages() { return state?.messages ?? []; },
    apply(page: TeamConversationReplayResult) {
      if (page.unchanged) { cursor = page.next_cursor; return; }
      if (page.reset) { state = null; seen = new Set(); }
      for (const entry of [...page.events].sort((a, b) => a.seq - b.seq || a.eventIndex - b.eventIndex)) {
        const key = `${entry.generation}:${entry.seq}:${entry.eventIndex}`;
        if (seen.has(key)) continue;
        seen.add(key);
        applied++;
        state = reduceConversationEvent(state ?? createInitialState(engine === 'codex' ? 'codex' : 'claude-code'), entry);
      }
      cursor = page.next_cursor;
    },
  };
}

function service(raw: TeamRawConversationEvent[]) {
  let visible = 0;
  const fetchPage = async (_chatId: string, afterSeq: number) => {
    const events = raw.slice(afterSeq, visible);
    return { events, next_cursor: visible, high_watermark: visible, generation: 'g1', revision: 1 };
  };
  const replay = new TeamConversationReplayService({ createAdapter: () => createTeamEngineAdapter(), fetchPage, getScope: () => 'account' });
  return { replay, advance: (count: number) => { visible = Math.min(raw.length, visible + count); }, done: () => visible >= raw.length };
}

describe.each(['claude', 'codex'] as const)('%s：完整快照压实流式增量', (engine) => {
  it('切回来的窗口和一直开着的窗口拼出同样的消息，事件条数大幅减少', async () => {
    const raw = conversation(engine, 6);
    const { replay, advance, done } = service(raw);
    const live = view(engine);
    advance(1);
    live.apply(await replay.replay({ chatId: 'chat' }));
    // 一直开着的窗口：每来几条原始事件就按游标增量对账一次（拿到的是未压实的切片）
    while (!done()) {
      advance(3);
      live.apply(await replay.replay({ chatId: 'chat', afterSeq: live.cursor }));
    }
    const reopened = view(engine);
    const snapshot = snapshotOf(await replay.replay({ chatId: 'chat', afterSeq: 0 }));
    reopened.apply(snapshot);

    expect(reopened.messages.length).toBeGreaterThan(6);
    expect(reopened.messages).toEqual(live.messages);
    expect(snapshot.events.length * 5).toBeLessThan(live.applied);
  });
});

describe('compactStreamDeltas', () => {
  const entry = (seq: number, type: string, data: Record<string, unknown>, persistId = 'block'): TeamConversationEvent =>
    ({ event: { type, data } as TeamConversationEvent['event'], persistId, createdAt: seq, runId: 'run', seq, eventIndex: 0, generation: 'g1', engine: 'claude' });

  it('只拼同一块相邻的增量，保留第一条的位置和时间，不改原数组', () => {
    const events = [
      entry(1, 'text', { text: 'a', isFinal: false }), entry(2, 'text', { text: 'b', isFinal: false }),
      entry(3, 'thinking', { stage: 'delta', blockId: 't', text: 'x' }, 't'), entry(4, 'thinking', { stage: 'delta', blockId: 't', text: 'y' }, 't'),
      entry(5, 'text', { text: 'c', isFinal: false }), entry(6, 'text', { text: 'd', isFinal: false }, 'other'),
      entry(7, 'text', { text: 'abcd', isFinal: true }),
    ];
    const before = structuredClone(events);
    const out = compactStreamDeltas(events);
    expect(out.map(e => [e.seq, (e.event.data as { text: string }).text])).toEqual([[1, 'ab'], [3, 'xy'], [5, 'c'], [6, 'd'], [7, 'abcd']]);
    expect(out[0].createdAt).toBe(1);
    expect(events).toEqual(before);
  });
});
