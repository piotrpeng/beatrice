import { describe, expect, it, vi } from 'vitest';
import { snapshotOf } from '../../../test/vitest/teamConversationReplay';
import { createTeamEngineAdapter } from '@cindy/maker-core';
import type { AgentEvent, TeamEngineAdapter } from '@cindy/maker-core';
import { safeRelativeTarget } from '../../turn-change-set/projection.js';
import { createGeneratedImageDelivery } from '../../cindy-media/generatedImageDelivery.js';
import { firstEventAfterSeq, MAX_CACHED_TEAM_CHATS, parseTeamConversationReplayInput, TeamConversationReplayService, TEAM_CHAT_ACTIVE_MS, type TeamRawConversationEvent, type TeamRawConversationPage } from '../teamConversation';

const at = '2026-10-30T12:00:00.000Z';
function raw(seq: number, event: Record<string, unknown> = { type: 'sdk' }, overrides: Partial<TeamRawConversationEvent> = {}): TeamRawConversationEvent {
  return { chat_id: 'chat', run_id: 'run', engine: 'claude', seq, run_seq: seq, generation: 'g1', direction: 'inbound', event, created_at: at, ...overrides };
}
function page(events: TeamRawConversationEvent[], high = events.at(-1)?.seq ?? 0, generation = 'g1'): TeamRawConversationPage {
  return { events, next_cursor: events.at(-1)?.seq ?? 0, high_watermark: high, generation, revision: 1 };
}
/** TeamEngineInput.event 是 unknown；fixture 事件都是对象，收窄后再取字段。 */
function isEventRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function fixtureEvent(input: { event: unknown }): Record<string, unknown> {
  if (!isEventRecord(input.event)) throw new Error('fixture event must be a record');
  return input.event;
}

function harness(pages: TeamRawConversationPage[], translate: (event: Record<string, unknown>) => AgentEvent[] = () => []) {
  const adapter: TeamEngineAdapter = {
    start: vi.fn(() => []), accept: vi.fn(input => translate(input.event as Record<string, unknown>)),
    finish: vi.fn<TeamEngineAdapter['finish']>(() => [{ type: 'done', data: {} }]), reset: vi.fn(), dispose: vi.fn(),
  };
  let scope = 'account';
  const fetchPage = vi.fn(async (_chatId: string, _afterSeq: number) => { const next = pages.shift(); if (!next) throw new Error('No page'); return next; });
  const service = new TeamConversationReplayService({ createAdapter: () => adapter, fetchPage, getScope: () => scope });
  return { service, adapter, fetchPage, setScope: (value: string) => { scope = value; } };
}

describe('Team replay boundary', () => {
  it('只接收聊天和非负安全整数游标，拒绝 SDK 注入和非法 id', () => {
    expect(parseTeamConversationReplayInput({ chatId: 'a-b_1', afterSeq: 0, reset: true })).toEqual({ chatId: 'a-b_1', afterSeq: 0, reset: true });
    for (const input of [{ chatId: '../a' }, { chatId: 'a', event: {} }, { chatId: 'a', afterSeq: -1 },
      { chatId: 'a', afterSeq: 1.2 }, { chatId: 'a', reset: 'yes' }, { chatId: 'a', afterSeq: Number.MAX_SAFE_INTEGER + 1 }]) {
      expect(() => parseTeamConversationReplayInput(input)).toThrow();
    }
  });

  it('从0分页重建固定高水位，并拦截真实生命周期', async () => {
    const h = harness([page([raw(1, { type: 'team_run_started', model: 'model', context_window: 200000, fresh_execution: false })], 3),
      page([raw(2), raw(3, { type: 'team_run_finished', status: 'completed' }), raw(4)], 4)]);
    const result = snapshotOf(await h.service.replay({ chatId: 'chat', reset: true }));
    expect(result).toMatchObject({ reset: true, next_cursor: 3, high_watermark: 3, generation: 'g1', revision: 1 });
    expect(h.fetchPage.mock.calls).toEqual([['chat', 0], ['chat', 1]]);
    expect(h.adapter.start).toHaveBeenCalledWith({ run_id: 'run', generation: 'g1', engine: 'claude', model: 'model', contextWindow: 200000, freshExecution: false });
    expect(h.adapter.accept).toHaveBeenCalledTimes(1);
    expect(h.adapter.finish).toHaveBeenCalledWith({ run_id: 'run', generation: 'g1', status: 'completed' });
    expect(result.events[0].createdAt).toBe(Date.parse(at));
  });

  it('重新进页面不带reset时复用已有投影：只从游标往后补，返回完整快照，不重新转换旧事件', async () => {
    const h = harness([page([raw(1), raw(2)]), page([raw(3)], 3)], () => [{ type: 'text', data: { text: 'hello', isFinal: true } }]);
    await h.service.replay({ chatId: 'chat', reset: true });
    const again = snapshotOf(await h.service.replay({ chatId: 'chat', afterSeq: 0 }));
    expect(h.fetchPage.mock.calls).toEqual([['chat', 0], ['chat', 2]]);
    expect(h.adapter.reset).toHaveBeenCalledTimes(1);
    expect(h.adapter.accept).toHaveBeenCalledTimes(3);
    expect(again).toMatchObject({ reset: true, next_cursor: 3, high_watermark: 3 });
    expect(again.events.map(event => event.seq)).toEqual([1, 2, 3]);
  });

  it('多窗口同时reset只转换一次，同seq多个UI事件完整返回', async () => {
    const h = harness([page([raw(1)]), { ...page([]), next_cursor: 1, high_watermark: 1 }],
      () => [{ type: 'text', data: { text: 'hello', isFinal: false } }, { type: 'text', data: { text: 'hello', isFinal: true } }]);
    const [a, b] = await Promise.all([h.service.replay({ chatId: 'chat', reset: true }).then(snapshotOf), h.service.replay({ chatId: 'chat', reset: true }).then(snapshotOf)]);
    expect(h.adapter.accept).toHaveBeenCalledTimes(1);
    expect(a.events).toHaveLength(2);
    expect(b.events).toEqual(a.events);
    expect(a.events[0].persistId).toBe(a.events[1].persistId);
    expect(b.reset).toBe(true);
  });

  it('合并summary/full并保留稳定resultId，full后到summary不覆盖完整内容', async () => {
    const full = 'complete '.repeat(2000);
    const h = harness([page([raw(1), raw(2), raw(3)]), page([raw(4)], 4)],
      () => vi.mocked(h.adapter.accept).mock.calls.length === 1 ? [{ type: 'tool_result', data: { toolUseIds: ['tool'], summary: 'summary' } }] :
        vi.mocked(h.adapter.accept).mock.calls.length === 2 ? [{ type: 'tool_result_full', data: { toolUseId: 'tool', fullText: full } }] :
        [{ type: 'tool_result', data: { toolUseIds: ['tool'], summary: 'late summary' } }]);
    const snapshot = snapshotOf(await h.service.replay({ chatId: 'chat' }));
    expect(new Set(snapshot.events.map(event => event.persistId)).size).toBe(1);
    expect(snapshot.events.map(event => event.resolvedContent)).toEqual(['summary', full, full]);
    const delta = snapshotOf(await h.service.replay({ chatId: 'chat', afterSeq: 3 }));
    expect(delta.reset).toBeUndefined();
    expect(delta.events).toHaveLength(1);
    expect(delta.events[0].resolvedContent).toBe(full);
    expect(delta.events[0].persistId).toBe(snapshot.events[0].persistId);
  });

  it('raw缺口从0重放并显式reset，不从任意delta重启adapter', async () => {
    const h = harness([page([raw(1)]), page([raw(3)], 3), page([raw(1), raw(2), raw(3)], 3)],
      () => [{ type: 'text', data: { text: 'x', isFinal: false } }]);
    await h.service.replay({ chatId: 'chat' });
    const result = snapshotOf(await h.service.replay({ chatId: 'chat', afterSeq: 1 }));
    expect(h.fetchPage.mock.calls).toEqual([['chat', 0], ['chat', 1], ['chat', 0]]);
    expect(result.reset).toBe(true);
    // 三条原始事件都重放了；完整快照把同一块的增量拼成一条
    expect(result.events.map(entry => (entry.event.data as { text: string }).text)).toEqual(['xxx']);
    expect(h.adapter.start).toHaveBeenCalledTimes(2);
  });

  it('generation变化重建，但保留历史各run原始generation', async () => {
    const g2 = raw(2, {}, { run_id: 'run2', run_seq: 1, generation: 'g2' });
    const h = harness([page([raw(1)]), page([g2], 2, 'g2'), page([raw(1), g2], 2, 'g2')]);
    await h.service.replay({ chatId: 'chat' });
    const result = snapshotOf(await h.service.replay({ chatId: 'chat', afterSeq: 1 }));
    expect(result).toMatchObject({ reset: true, generation: 'g2', next_cursor: 2 });
    expect(h.adapter.start).toHaveBeenLastCalledWith({ run_id: 'run2', generation: 'g2', engine: 'claude' });
  });

  it('坏页不返回半份投影，失败重试从0开始', async () => {
    const h = harness([page([raw(2)], 2), page([raw(1), raw(2)], 2)]);
    await expect(h.service.replay({ chatId: 'chat' })).rejects.toThrow('incomplete run');
    expect((await h.service.replay({ chatId: 'chat' })).next_cursor).toBe(2);
    expect(h.fetchPage.mock.calls).toEqual([['chat', 0], ['chat', 0]]);
  });

  it('账号切换期间的在途旧响应不能回到窗口', async () => {
    const h = harness([page([raw(1)])]);
    h.fetchPage.mockImplementationOnce(async () => { h.setScope('other'); return page([raw(1)]); });
    await expect(h.service.replay({ chatId: 'chat' })).rejects.toThrow('account changed');
    await h.service.replay({ chatId: 'chat' });
    expect(h.adapter.dispose).toHaveBeenCalledTimes(1);
  });

  it('显式投影存量历史，不把legacy喂进SDK adapter', async () => {
    const h = harness([page([
      raw(1, { type: 'team_history_message', message: { role: 'user', type: 'text', content: 'user' } }),
      raw(2, { type: 'team_history_message', message: { type: 'text', content: 'answer' } }),
      raw(3, { type: 'team_history_message', message: { type: 'tool_use', call_id: 'call', tool: 'Read', input: { path: 'a' } } }),
      raw(4, { type: 'team_history_message', message: { type: 'tool_result', call_id: 'call', output: 'full historical result' } }),
    ])]);
    const result = snapshotOf(await h.service.replay({ chatId: 'chat' }));
    expect(result.events.map(row => row.event.type)).toEqual(['text', 'tool_use', 'tool_result_full']);
    expect(result.events[2].resolvedContent).toBe('full historical result');
    expect(h.adapter.start).not.toHaveBeenCalled();
    expect(h.adapter.accept).not.toHaveBeenCalled();
  });

  it('持久分支marker裁掉旧未来和用户run，不造control run状态', async () => {
    const h = harness([page([
      raw(1, { type: 'sdk' }), raw(2, { type: 'sdk' }, { run_id: 'future', run_seq: 1 }),
    ]), page([raw(3, { type: 'team_branch_reset', cutoff_seq: 1, anchor_run_id: 'run', mode: 'after' },
      { run_id: 'tctrl_command', run_seq: 1 })], 3)], () => [{ type: 'text', data: { text: 'x', isFinal: true } }]);
    await h.service.replay({ chatId: 'chat' });
    const reset = snapshotOf(await h.service.replay({ chatId: 'chat', afterSeq: 2 }));
    expect(reset).toMatchObject({ reset: true, next_cursor: 3, visibleRunIds: ['run'] });
    expect(reset.events.map(row => row.seq)).toEqual([1]);
    expect(h.adapter.start).toHaveBeenCalledTimes(2);
    expect(h.adapter.accept).toHaveBeenCalledTimes(2);
    expect(h.adapter.reset).toHaveBeenCalledTimes(2);
  });

  it('media只生成受控映射并随分支裁剪，旧窗口同样收到reset', async () => {
    const h = harness([page([
      raw(1), raw(2, { type: 'team_media', source_path: '/work/image.png', path: '/tmp/chats/chat/image.png', mime: 'image/png' }),
    ]), page([raw(3, { type: 'team_branch_reset', cutoff_seq: 1, anchor_run_id: 'run', mode: 'after' },
      { run_id: 'tctrl_command', run_seq: 1 })], 3), { ...page([]), next_cursor: 3, high_watermark: 3 }]);
    const first = snapshotOf(await h.service.replay({ chatId: 'chat' }));
    expect(first.media).toEqual([{ runId: 'run', seq: 2, sourcePath: '/work/image.png', path: '/tmp/chats/chat/image.png', mime: 'image/png' }]);
    expect(h.adapter.accept).toHaveBeenCalledTimes(1);
    const reset = snapshotOf(await h.service.replay({ chatId: 'chat', afterSeq: 2 }));
    expect(reset.media).toEqual([]);
    const otherWindow = snapshotOf(await h.service.replay({ chatId: 'chat', afterSeq: 2 }));
    expect(otherWindow.reset).toBe(true);
    expect(otherWindow.media).toEqual([]);
  });

  it.each(['before', 'after'] as const)('分支 %s 对 events/anchors/media/run 可见性使用同一 cutoff 边界', async mode => {
    const events = [
      raw(1, { type: 'user', uuid: 'old-user', session_id: 'session' }, { run_id: 'old', run_seq: 1 }),
      raw(2, { type: 'assistant', uuid: 'cutoff-assistant', session_id: 'session' }, { run_id: 'cutoff', run_seq: 1 }),
      raw(3, { type: 'team_branch_reset', cutoff_seq: 2, anchor_run_id: 'cutoff', mode }, { run_id: 'tctrl_command', run_seq: 1 }),
    ];
    const h = harness([page(events)], event => [{ type: 'text', data: { text: String(event.uuid), isFinal: true } }]);
    const result = snapshotOf(await h.service.replay({ chatId: 'chat' }));
    expect(result.events.map(event => event.seq)).toEqual(mode === 'before' ? [1] : [1, 2]);
    expect(result.anchors.every(anchor => mode === 'before' ? anchor.seq < 2 : anchor.seq <= 2)).toBe(true);
    expect(result.visibleRunIds).toEqual(mode === 'before' ? ['old'] : ['old', 'cutoff']);
    const media = harness([page([
      raw(1, { type: 'team_media', source_path: '/a', path: '/tmp/a', mime: 'image/png' }),
      raw(2, { type: 'team_branch_reset', cutoff_seq: 1, anchor_run_id: 'run', mode }, { run_id: 'tctrl_command', run_seq: 1 }),
    ])]);
    const projected = snapshotOf(await media.service.replay({ chatId: 'chat' }));
    expect(projected.media.map(item => item.seq)).toEqual(mode === 'before' ? [] : [1]);
    expect(projected.visibleRunIds).toEqual(mode === 'before' ? [] : ['run']);
  });

  it('同气泡delta锚点由final替换为真实assistant UUID并保留user UUID', async () => {
    const h = harness([page([
      raw(1, { type: 'user', uuid: 'U', session_id: 'session' }, { direction: 'outbound' }),
      raw(2, { type: 'stream_event', event: { type: 'content_block_delta' } }),
      raw(3, { type: 'assistant', uuid: 'A', session_id: 'session' }),
    ])], event => event.type === 'stream_event' || event.type === 'assistant' ? [
      { type: 'text', data: { text: 'answer', isFinal: event.type === 'assistant' } },
    ] : []);
    const result = snapshotOf(await h.service.replay({ chatId: 'chat' }));
    const id = result.events[0].persistId;
    expect(result.events[1].persistId).toBe(id);
    expect(result.anchors.filter(anchor => anchor.clientId === id)).toHaveLength(1);
    expect(result.anchors.find(anchor => anchor.clientId === id)).toMatchObject({ assistantUuid: 'A', userUuid: 'U', seq: 3, threadStart: false });
  });

  it('Codex child先到也不能覆盖受控root响应，child输出没有root控制锚点', async () => {
    const codex = (seq: number, event: Record<string, unknown>, direction: 'inbound' | 'outbound' = 'inbound') =>
      raw(seq, event, { engine: 'codex', direction });
    const h = harness([page([
      codex(1, { type: 'team_run_started', fresh_execution: true }),
      codex(2, { id: 7, method: 'thread/start', params: {} }, 'outbound'),
      codex(3, { method: 'thread/started', params: { thread: { id: 'child', source: { subAgent: { thread_spawn: { parent_thread_id: 'root' } } } } } }),
      codex(4, { id: 7, result: { thread: { id: 'root' } } }),
      codex(5, { method: 'turn/started', params: { threadId: 'root', turn: { id: 'root-turn' } } }),
      codex(6, { method: 'turn/started', params: { threadId: 'child', turn: { id: 'child-turn' } } }),
      codex(7, { method: 'item/completed', params: { threadId: 'child', turnId: 'child-turn' } }),
      codex(8, { method: 'item/completed', params: { threadId: 'root', turnId: 'root-turn' } }),
      codex(9, { method: 'turn/completed', params: { threadId: 'child', turn: { id: 'child-turn' } } }),
      codex(10, { method: 'item/completed', params: { threadId: 'root', turnId: 'root-turn' } }),
    ])], event => event.method === 'item/completed' ? [{ type: 'text', data: { text: 'message', isFinal: true } }] : []);
    const result = snapshotOf(await h.service.replay({ chatId: 'chat' }));
    expect(result.anchors.some(anchor => anchor.sessionId === 'child' || anchor.turnId === 'child-turn')).toBe(false);
    const child = result.events.find(event => event.seq === 7)!;
    expect(result.anchors.find(anchor => anchor.clientId === child.persistId)).toBeUndefined();
    for (const event of result.events.filter(event => event.seq === 8 || event.seq === 10)) {
      expect(result.anchors.find(anchor => anchor.clientId === event.persistId)).toMatchObject({ sessionId: 'root', turnId: 'root-turn' });
    }
  });

  it('真实Claude adapter回放带UUID和user/assistant锚点，tool全文完整且序号稳定', async () => {
    const fullText = 'tool result '.repeat(1500);
    const rows = [
      raw(1, { type: 'team_run_started', model: 'claude', fresh_execution: true }),
      raw(2, { type: 'system', subtype: 'init', session_id: 'sdk-session', tools: [], model: 'claude' }),
      raw(3, { type: 'user', uuid: 'user-uuid', session_id: 'sdk-session', message: { role: 'user', content: 'question' } }, { direction: 'outbound' }),
      raw(4, { type: 'assistant', uuid: 'assistant-uuid', session_id: 'sdk-session', message: {
        id: 'message', role: 'assistant', model: 'claude', content: [{ type: 'text', text: 'answer' },
          { type: 'tool_use', id: 'tool', name: 'Read', input: { file_path: 'a' } }],
      } }),
      raw(5, { type: 'user', uuid: 'tool-uuid', session_id: 'sdk-session', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tool', content: fullText },
      ] } }),
      raw(6, { type: 'tool_use_summary', summary: 'short', preceding_tool_use_ids: ['tool'] }),
      raw(7, { type: 'team_run_finished', status: 'completed' }),
    ];
    const service = new TeamConversationReplayService({ createAdapter: createTeamEngineAdapter,
      fetchPage: async () => page(rows), getScope: () => 'fake-account' });
    const result = snapshotOf(await service.replay({ chatId: 'chat' }));
    expect(result.events.find(row => row.event.type === 'text')?.event.data).toMatchObject({ text: 'answer' });
    const results = result.events.filter(row => ['tool_result', 'tool_result_full'].includes(row.event.type));
    expect(results.length).toBeGreaterThanOrEqual(2);
    expect(new Set(results.map(row => row.persistId)).size).toBe(1);
    expect(results.every(row => row.resolvedContent === fullText)).toBe(true);
    expect(result.anchors).toEqual(expect.arrayContaining([
      expect.objectContaining({ userUuid: 'user-uuid', sessionId: 'sdk-session', threadStart: true }),
      expect.objectContaining({ assistantUuid: 'assistant-uuid', clientId: expect.any(String), sessionId: 'sdk-session' }),
    ]));
    for (const seq of new Set(result.events.map(row => row.seq))) {
      expect(result.events.filter(row => row.seq === seq).map(row => row.eventIndex)).toEqual(
        result.events.filter(row => row.seq === seq).map((_, index) => index));
    }
    service.dispose();
  });

  it('真实Codex adapter提取thread/turn原生锚点', async () => {
    const rows = [raw(1, { type: 'team_run_started' }, { engine: 'codex' }),
      raw(2, { method: 'thread/started', params: { thread: { id: 'thread' } } }, { engine: 'codex' }),
      raw(3, { method: 'turn/started', params: { threadId: 'thread', turn: { id: 'turn' } } }, { engine: 'codex' }),
      raw(4, { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: {
        id: 'item', type: 'agentMessage', text: 'codex answer', phase: 'final_answer',
      } } }, { engine: 'codex' }),
      raw(5, { type: 'team_run_finished', status: 'completed' }, { engine: 'codex' })];
    const service = new TeamConversationReplayService({ createAdapter: createTeamEngineAdapter,
      fetchPage: async () => page(rows), getScope: () => 'fake-account' });
    const result = snapshotOf(await service.replay({ chatId: 'chat' }));
    expect(result.anchors).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: 'thread', threadStart: true }),
      expect.objectContaining({ sessionId: 'thread', turnId: 'turn', clientId: expect.any(String) }),
    ]));
    expect(result.events.find(row => row.event.type === 'text')?.event.data).toMatchObject({ text: 'codex answer' });
    service.dispose();
  });

  it('生成图由两个生产入口生成相同工具事件，Team只含短URI且不写Solo库', async () => {
    const image: AgentEvent = { type: 'image', source: 'codex', data: { kind: 'generation', blockId: 'block',
      path: '/work/cat.png', revisedPrompt: 'cat', status: 'completed' } };
    const url = 'team-media://chats/chat/%2Fwork%2Fcat.png';
    const published: { event: AgentEvent; resolvedContent?: string }[] = [];
    const delivery = createGeneratedImageDelivery({ materialize: async () => ({ url, filename: 'cat.png' }),
      readSession: async () => ({ status: 'active', clearedAt: null }), createMessage: vi.fn(async () => ({})),
      commitMedia: async () => {}, broadcastMessageRow: () => {},
      publish: (_session, event, _id, resolvedContent) => { published.push({ event, ...(resolvedContent ? { resolvedContent } : {}) }); } });
    await delivery.deliver('solo', image);
    const adapter: TeamEngineAdapter = { start: () => [], finish: () => [], reset: () => {}, dispose: () => {}, accept: () => [image] };
    const resolveMedia = vi.fn(async () => [{ kind: 'image' as const, url }]);
    const service = new TeamConversationReplayService({ createAdapter: () => adapter, getScope: () => 'account',
      resolveMedia, fetchPage: async () => page([raw(1), raw(2)]) });
    const result = snapshotOf(await service.replay({ chatId: 'chat' }));
    expect(result.events.map(row => ({ event: row.event, ...(row.resolvedContent ? { resolvedContent: row.resolvedContent } : {}) }))).toEqual(published);
    expect(resolveMedia).toHaveBeenCalledTimes(1);
    expect(new Set(result.events.map(row => row.persistId)).size).toBe(2);
  });

  it('Claude控制变更复用敏感过滤和diff parser，带CP run锚点且不可撤销', async () => {
    const diff = (name: string) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-old\n+new\n`;
    const h = harness([page([raw(1, { type: 'team_turn_change_set', native_turn_id: 'native', provider: 'claude-code',
      cwd: '/data/operators/user/work', diff: diff('file.ts') + diff('.env'), phase: 'completed', isComplete: true,
      hasOpaqueWrite: true, incompleteReasons: [] })])]);
    const result = snapshotOf(await h.service.replay({ chatId: 'chat' }));
    expect(result.events).toEqual([]);
    expect(h.adapter.accept).not.toHaveBeenCalled();
    expect(result.turnChangeSets).toHaveLength(1);
    expect(result.turnChangeSets[0]).toMatchObject({ anchorRunId: 'run', provider: 'claude-code', providerTurnId: 'native',
      state: 'partial', isReversible: false, fileCount: 1, incompleteReasons: ['opaque-tool', 'sensitive-file'] });
    expect(result.turnChangeSets[0].diffs[0].path).toBe('file.ts');
    for (const target of ['../secret', 'C:/secret', 'C:\\secret', '/data/other/secret']) expect(safeRelativeTarget('/data/operators/user/work', target, 'posix')).toBeNull();
  });

  it('Codex用户锚点指向前一完成轮次，当前assistant和文件快照不污染user', async () => {
    const codex = (seq: number, event: Record<string, unknown>, direction: 'inbound' | 'outbound' = 'inbound') => raw(seq, event, { engine: 'codex', direction });
    const snapshot = { session_id: 's', run_id: 'run', commit: 'commit', anchor_id: 'before' };
    const h = harness([page([
      codex(1, { method: 'thread/started', params: { thread: { id: 'root' } } }),
      codex(2, { method: 'turn/start', params: { threadId: 'root' } }, 'outbound'),
      codex(3, { method: 'turn/started', params: { threadId: 'root', turn: { id: 'first' } } }),
      codex(4, { type: 'team_native_turn_started', native_turn_id: 'first', file_snapshot: snapshot }),
      codex(5, { method: 'turn/completed', params: { threadId: 'root', turn: { id: 'first' } } }),
      codex(6, { method: 'turn/start', params: { threadId: 'root' } }, 'outbound'),
      codex(7, { method: 'turn/started', params: { threadId: 'root', turn: { id: 'second' } } }),
      codex(8, { type: 'team_native_turn_completed', native_turn_id: 'second', file_snapshot: null }),
    ])]);
    const result = snapshotOf(await h.service.replay({ chatId: 'chat' }));
    expect(result.anchors.find(anchor => anchor.kind === 'user' && anchor.seq === 6)).toMatchObject({ seq: 6, turnId: 'first', threadStart: false });
    expect(result.anchors.some(anchor => anchor.kind === 'user' && anchor.turnId === 'second')).toBe(false);
    expect(result.anchors.find(anchor => anchor.kind === 'assistant' && anchor.seq === 8)).toMatchObject({ turnId: 'second', fileSnapshot: null });
    expect(vi.mocked(h.adapter.accept).mock.calls.every(([input]) => !String(fixtureEvent(input).type).startsWith('team_native_'))).toBe(true);
  });

  it('同run两轮Claude完成快照只更新本轮assistant，用户保留真实发送序号', async () => {
    const snapshot = (turn: string) => ({ session_id: 'session', run_id: 'run', commit: turn, anchor_id: turn });
    const h = harness([page([
      raw(1, { type: 'user', uuid: 'U1', session_id: 'session' }, { direction: 'outbound' }),
      raw(2, { type: 'team_native_turn_started', native_turn_id: 'U1', file_snapshot: snapshot('before1') }),
      raw(3, { type: 'assistant', uuid: 'A1', session_id: 'session' }),
      raw(4, { type: 'team_native_turn_completed', native_turn_id: 'U1', file_snapshot: snapshot('after1') }),
      raw(5, { type: 'user', uuid: 'U2', session_id: 'session' }, { direction: 'outbound' }),
      raw(6, { type: 'team_native_turn_started', native_turn_id: 'U2', file_snapshot: snapshot('before2') }),
      raw(7, { type: 'assistant', uuid: 'A2', session_id: 'session' }),
      raw(8, { type: 'team_native_turn_completed', native_turn_id: 'U2', file_snapshot: snapshot('after2') }),
    ])], event => event.type === 'assistant' ? [{ type: 'text', data: { text: String(event.uuid), isFinal: true } }] : []);
    const result = snapshotOf(await h.service.replay({ chatId: 'chat' }));
    for (const [index, turn] of ['U1', 'U2'].entries()) {
      const row = result.events.find(row => (row.event.data as { text?: string }).text === `A${index + 1}`)!;
      expect(result.anchors.find(anchor => anchor.clientId === row.persistId)).toMatchObject({ turnId: turn,
        fileSnapshot: { commit: `after${index + 1}` } });
      expect(result.anchors.find(anchor => anchor.kind === 'user' && anchor.userUuid === turn)).toMatchObject({ seq: index * 4 + 1,
        fileSnapshot: { commit: `before${index + 1}` } });
    }
  });

  it('MCP生成图与Solo使用同workspace原图识别和成果envelope', async () => {
    const events: AgentEvent[] = [
      { type: 'tool_use', data: { toolUseId: 'gen', toolName: 'mcp__kwork_image__image_generate', input: {} } },
      { type: 'tool_result_full', data: { toolUseId: 'gen', fullText: '{"paths":["/work/original.png"]}',
        processMedia: [{ kind: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }] } },
    ];
    const adapter: TeamEngineAdapter = { start: () => [], finish: () => [], reset: () => {}, dispose: () => {},
      accept: input => [events[Number(fixtureEvent(input).index)]!] };
    const resolveMedia = vi.fn(async () => [{ kind: 'image' as const, url: 'team-media://chats/chat/%2Fwork%2Foriginal.png', delivered: true }]);
    const service = new TeamConversationReplayService({ createAdapter: () => adapter, getScope: () => 'account', resolveMedia,
      fetchPage: async () => page(events.map((_, index) => raw(index + 1, { index }))) });
    const result = snapshotOf(await service.replay({ chatId: 'chat' }));
    expect(resolveMedia).toHaveBeenCalledWith('chat', 'run', [{ kind: 'image', path: '/work/original.png', delivered: true }], []);
    expect(JSON.parse(result.events.find(row => row.event.type === 'tool_result_full')!.resolvedContent!)).toMatchObject({
      cindy_process_media: [{ delivered: true }], xdt_image_urls: ['team-media://chats/chat/%2Fwork%2Foriginal.png'] });
  });

  it('two pending orphans have distinct stable IDs across cold replay and keep their own media', async () => {
    const events = [raw(1, { type: 'result', id: 'A' }), raw(2, { type: 'result', id: 'B' }),
      raw(3, { type: 'team_run_finished', status: 'completed' })];
    const adapter = (): TeamEngineAdapter => ({ start: () => [], reset: () => {}, dispose: () => {},
      accept: input => [{ type: 'tool_result_full', data: { toolUseId: String(fixtureEvent(input).id),
        fullText: `result ${fixtureEvent(input).id}`, processMedia: [{ kind: 'image', path: `/${fixtureEvent(input).id}.png` }] } }],
      finish: () => [{ type: 'done', data: {} }] });
    const create = () => new TeamConversationReplayService({ createAdapter: adapter, getScope: () => 'account',
      fetchPage: async () => page(events), resolveMedia: async (_chat, _run, items) => items.map(item => ({ kind: item.kind,
        url: `team-media://chats/chat/${encodeURIComponent(item.path!)}` })) });
    const first = create();
    const replay = snapshotOf(await first.replay({ chatId: 'chat' }));
    const results = replay.events.filter(row => row.event.type === 'tool_result_full');
    expect(results).toHaveLength(2);
    expect(new Set(results.map(row => row.persistId)).size).toBe(2);
    expect(results.map(row => JSON.parse(row.resolvedContent!))).toEqual([
      { text: 'result A', cindy_process_media: [{ kind: 'image', url: 'team-media://chats/chat/%2FA.png' }] },
      { text: 'result B', cindy_process_media: [{ kind: 'image', url: 'team-media://chats/chat/%2FB.png' }] },
    ]);
    first.dispose();
    const cold = create();
    expect(snapshotOf(await cold.replay({ chatId: 'chat' })).events).toEqual(replay.events);
    cold.dispose();
  });

  it('early全文无tool_use或摘要时finish收口媒体，IPC不含原生bytes且结果保留锚点', async () => {
    const encoded = 'iVBORw0KGgo=';
    const adapter: TeamEngineAdapter = { start: () => [], reset: () => {}, dispose: () => {},
      accept: input => fixtureEvent(input).type === 'result' ? [{ type: 'tool_result_full', data: { toolUseId: 'early', fullText: 'orphan',
        processMedia: [{ kind: 'image', data: encoded, mimeType: 'image/png' }] } }] : [],
      finish: () => [{ type: 'done', data: {} }] };
    const resolveMedia = vi.fn(async () => [{ kind: 'image' as const, url: 'team-media://chats/chat/inline%2Fhash' }]);
    const service = new TeamConversationReplayService({ createAdapter: () => adapter, getScope: () => 'account', resolveMedia,
      fetchPage: async () => page([raw(1, { type: 'assistant', uuid: 'A', session_id: 'session' }), raw(2, { type: 'result' }),
        raw(3, { type: 'team_run_finished', status: 'completed' })]) });
    const result = snapshotOf(await service.replay({ chatId: 'chat' }));
    const orphan = result.events.find(row => row.event.type === 'tool_result_full')!;
    expect(orphan.resolvedContent).toContain('team-media://');
    expect(JSON.stringify(result)).not.toContain(encoded);
    expect(resolveMedia).toHaveBeenCalledTimes(1);
    expect(result.anchors.find(anchor => anchor.clientId === orphan.persistId)).toMatchObject({ assistantUuid: 'A', kind: 'assistant' });
  });

  it.each(['claude', 'codex'] as const)('production %s turn变更仅匹配节点record授权，状态先后顺序都保持冷回放一致', async engine => {
    const diff = 'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n';
    const diffEvent = (turn: string) => engine === 'claude'
      ? { type: 'team_turn_change_set', native_turn_id: turn, cwd: '/work', diff, isComplete: true }
      : { method: 'turn/diff/updated', params: { threadId: 'thread', turnId: turn, diff } };
    // Codex uses the actual adapter's root thread / cwd metadata before its turn diff.
    const start = engine === 'codex' ? { method: 'thread/started', params: { thread: { id: 'thread', cwd: '/work' } } }
      : { type: 'team_run_started' };
    const state = (turn: string, workspace: 'applied' | 'undone', enabled: boolean, command = false) => ({
      type: 'team_turn_change_state', native_turn_id: turn, record_id: `record-${turn}`, digest: `digest-${turn}`,
      workspace_state: workspace, is_reversible: enabled, incomplete_reasons: [], ...(command ? { command_id: 'command' } : {}),
    });
    const rows = [raw(1, start, { engine }), raw(2, state('first', 'applied', true), { engine }),
      raw(3, diffEvent('first'), { engine }), raw(4, diffEvent('second'), { engine }),
      raw(5, state('second', 'applied', false), { engine }), raw(6, state('first', 'undone', true, true), { engine })];
    const fetchPage = vi.fn(async () => page(rows.slice(0, 4)));
    const service = new TeamConversationReplayService({ createAdapter: createTeamEngineAdapter, fetchPage, getScope: () => 'account', preferCache: true });
    const initial = snapshotOf(await service.replay({ chatId: 'chat' }));
    expect(initial.turnChangeSets.find(value => value.providerTurnId === 'first')).toMatchObject({ anchorRunId: 'run', isReversible: true, workspaceState: 'applied' });
    expect(initial.turnChangeSets.find(value => value.providerTurnId === 'second')?.isReversible).toBe(false);
    await service.acceptLive(rows[4]);
    await service.acceptLive(rows[5]);
    const live = snapshotOf(await service.replay({ chatId: 'chat', afterSeq: 4 }));
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(live.turnChangeSets.find(value => value.providerTurnId === 'first')).toMatchObject({ isReversible: true, workspaceState: 'undone' });
    expect(live.turnChangeSets.find(value => value.providerTurnId === 'second')?.isReversible).toBe(false);
    const cold = new TeamConversationReplayService({ createAdapter: createTeamEngineAdapter, fetchPage: async () => page(rows), getScope: () => 'account' });
    expect(snapshotOf(await cold.replay({ chatId: 'chat' })).turnChangeSets).toEqual(live.turnChangeSets);
    service.dispose(); cold.dispose();
  });

  it('production 节点不完整原因先于或晚于diff都投影partial', async () => {
    const diff = { type: 'team_turn_change_set', native_turn_id: 'turn', cwd: '/work',
      diff: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n' };
    const status = { type: 'team_turn_change_state', native_turn_id: 'turn', record_id: 'record', digest: 'digest',
      workspace_state: 'applied', is_reversible: false, incomplete_reasons: ['concurrent-workspace'] };
    for (const events of [[status, diff], [diff, status]]) {
      const h = harness([page(events.map((event, index) => raw(index + 1, event)))]);
      expect(snapshotOf(await h.service.replay({ chatId: 'chat' })).turnChangeSets[0]).toMatchObject({
        state: 'partial', incompleteReasons: ['concurrent-workspace'], isReversible: false,
      });
    }
  });

  it('production turn变更拒绝跨run授权、outbound伪状态和缺少record/digest的状态', async () => {
    const diff = { type: 'team_turn_change_set', native_turn_id: 'turn', cwd: '/work',
      diff: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n' };
    const status = { type: 'team_turn_change_state', native_turn_id: 'turn', record_id: 'record', digest: 'digest',
      workspace_state: 'applied', is_reversible: true, incomplete_reasons: [] };
    const h = harness([page([raw(1, diff), raw(2, status, { run_id: 'other', run_seq: 1 })])]);
    expect(snapshotOf(await h.service.replay({ chatId: 'chat' })).turnChangeSets[0].isReversible).toBe(false);
    for (const invalid of [raw(1, status, { direction: 'outbound' }), raw(1, { ...status, record_id: '' }),
      raw(1, { ...status, digest: '' }), raw(1, { ...status, command_id: 'unregistered' })]) {
      await expect(harness([page([invalid])]).service.replay({ chatId: 'chat' })).rejects.toThrow('Team turn change state');
    }
  });

  it('过滤账号和SDK会话事件，不截断对话正文', async () => {
    const text = 'x'.repeat(10000);
    const h = harness([page([raw(1)])], () => [
      { type: 'account_usage', data: { secret: true } }, { type: 'session_id', data: { sessionId: 'private' } },
      { type: 'text', data: { text, isFinal: true }, sessionInstanceId: 'internal' },
    ]);
    const result = snapshotOf(await h.service.replay({ chatId: 'chat' }));
    expect(result.events).toHaveLength(1);
    expect(result.events[0].event.data).toMatchObject({ text });
    expect(result.events[0].event).not.toHaveProperty('sessionInstanceId');
  });
});

describe('增量回放', () => {
  it('firstEventAfterSeq 用二分找到第一个 seq 大于游标的事件（同 seq 的多个展示事件一起带出）', () => {
    const seqs = [1, 1, 2, 5, 5, 9];
    expect(firstEventAfterSeq(seqs.map((seq) => ({ seq })), 0)).toBe(0);
    expect(firstEventAfterSeq(seqs.map((seq) => ({ seq })), 1)).toBe(2);
    expect(firstEventAfterSeq(seqs.map((seq) => ({ seq })), 2)).toBe(3);
    expect(firstEventAfterSeq(seqs.map((seq) => ({ seq })), 5)).toBe(5);
    expect(firstEventAfterSeq(seqs.map((seq) => ({ seq })), 9)).toBe(6);
    expect(firstEventAfterSeq(seqs.map((seq) => ({ seq })), 100)).toBe(6);
    expect(firstEventAfterSeq([], 3)).toBe(0);
  });

  it('没有新事件且投影没变化时只回游标和版本，不带历史', async () => {
    const h = harness([page([raw(1)]), { ...page([]), next_cursor: 1, high_watermark: 1 }, { ...page([]), next_cursor: 1, high_watermark: 1 }],
      () => [{ type: 'text', data: { text: 'x', isFinal: true } }]);
    const first = snapshotOf(await h.service.replay({ chatId: 'chat', reset: true }));
    const second = await h.service.replay({ chatId: 'chat', afterSeq: 1 });
    // 瘦控制包：每 2 秒的空转对账不再把整段对话跨 IPC 克隆
    expect(second).toEqual({ unchanged: true, next_cursor: 1, high_watermark: 1, generation: first.generation, revision: first.revision });
    expect(await h.service.replay({ chatId: 'chat', afterSeq: 1 })).toEqual(second);
    // 有变化时不带 unchanged
    expect(first.unchanged).toBeUndefined();
  });

  it('两个窗口看同一对话：先追上的窗口不会让落后的窗口拿到 unchanged 而漏掉新消息', async () => {
    const h = harness([page([raw(1)]), page([raw(2)], 2), { ...page([]), next_cursor: 2, high_watermark: 2 }],
      () => [{ type: 'text', data: { text: 'x', isFinal: true } }]);
    await h.service.replay({ chatId: 'chat', reset: true });
    const a = snapshotOf(await h.service.replay({ chatId: 'chat', afterSeq: 1 }));
    expect(a.events.map((event) => event.seq)).toEqual([2]);
    const b = snapshotOf(await h.service.replay({ chatId: 'chat', afterSeq: 1 }));
    expect(b.unchanged).toBeUndefined();
    expect(b.events.map((event) => event.seq)).toEqual([2]);
  });

  it('再来的增量事件仍然从头到尾完整返回，不受二分切片影响', async () => {
    const h = harness([page([raw(1), raw(2)]), page([raw(3)], 3)], () => [{ type: 'text', data: { text: 'x', isFinal: true } }]);
    await h.service.replay({ chatId: 'chat' });
    const delta = snapshotOf(await h.service.replay({ chatId: 'chat', afterSeq: 2 }));
    expect(delta.unchanged).toBeUndefined();
    expect(delta.events.map((event) => event.seq)).toEqual([3]);
  });
});

describe('对话投影 LRU', () => {
  const makeService = () => {
    const adapters: TeamEngineAdapter[] = [];
    const pages = new Map<string, TeamRawConversationPage>();
    const fetchPage = vi.fn(async (chatId: string) => pages.get(chatId)!);
    const service = new TeamConversationReplayService({
      createAdapter: () => {
        const adapter: TeamEngineAdapter = { start: () => [], finish: () => [], reset: () => {}, dispose: vi.fn(), accept: () => [] };
        adapters.push(adapter);
        return adapter;
      },
      fetchPage,
      getScope: () => 'account',
    });
    return { service, adapters, pages, fetchPage };
  };
  const chatPage = (chatId: string, events: TeamRawConversationEvent[] = [raw(1, {}, { chat_id: chatId })]) => page(events);

  it('超过上限时回收最久没打开、也不在跑的对话；再打开从 0 重建', async () => {
    vi.useFakeTimers();
    try {
      const { service, adapters, pages, fetchPage } = makeService();
      for (let index = 0; index < MAX_CACHED_TEAM_CHATS + 2; index++) {
        const chatId = `c${index}`;
        pages.set(chatId, chatPage(chatId));
        vi.setSystemTime(index * (TEAM_CHAT_ACTIVE_MS + 1));
        await service.replay({ chatId });
      }
      expect(fetchPage).toHaveBeenCalledTimes(MAX_CACHED_TEAM_CHATS + 2);
      // 22 个里只留 20 个：最早的两个被回收（adapter 也 dispose 了）
      expect(adapters.filter((adapter) => vi.mocked(adapter.dispose).mock.calls.length > 0)).toHaveLength(2);
      pages.set('c0', chatPage('c0'));
      await service.replay({ chatId: 'c0' });
      expect(fetchPage).toHaveBeenLastCalledWith('c0', 0);
      service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('最近回放过（挂载中）和还有 run 没结束的对话不回收', async () => {
    vi.useFakeTimers();
    try {
      const { service, pages, fetchPage } = makeService();
      // 「mounted」刚回放过；「running」还有一轮没结束
      pages.set('mounted', chatPage('mounted'));
      pages.set('running', chatPage('running', [raw(1, { type: 'team_run_started' }, { chat_id: 'running' })]));
      vi.setSystemTime(0);
      await service.replay({ chatId: 'mounted' });
      await service.replay({ chatId: 'running' });
      for (let index = 0; index < MAX_CACHED_TEAM_CHATS + 2; index++) {
        const chatId = `idle${index}`;
        pages.set(chatId, chatPage(chatId));
        vi.setSystemTime(1_000 + index * 1);
        await service.replay({ chatId });
      }
      // 更晚的对账仍能从原游标继续：说明两个受保护的投影还在缓存里
      const mountedPage = { ...page([]), next_cursor: 1, high_watermark: 1, generation: 'g1', revision: 1 };
      pages.set('mounted', mountedPage);
      pages.set('running', mountedPage);
      await service.replay({ chatId: 'mounted', afterSeq: 1 });
      await service.replay({ chatId: 'running', afterSeq: 1 });
      expect(fetchPage).toHaveBeenLastCalledWith('running', 1);
      expect(fetchPage.mock.calls).toEqual(expect.arrayContaining([['mounted', 1], ['running', 1]]));
      service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
