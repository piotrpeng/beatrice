import { describe, it, expect, vi } from 'vitest';
import { createTeamEngineAdapter, type TeamEngineStart, type TeamEngineDiagnostic } from './team-engine-adapter.js';
import type { AgentEvent } from './types/events.js';

const codex = (run_id = 'run1', generation = 'exec1'): TeamEngineStart => ({ engine: 'codex', run_id, generation });
const claude = (run_id = 'run1', generation = 'exec1'): TeamEngineStart => ({ engine: 'claude', run_id, generation });
const data = (events: AgentEvent[], type: string) => events.filter(event => event.type === type).map(event => event.data as Record<string, unknown>);
const usage = (total: number) => ({ method: 'thread/tokenUsage/updated', params: {
  threadId: 'thread', turnId: 'turn', tokenUsage: {
    total: { totalTokens: total },
    last: { totalTokens: 120, inputTokens: 100, cachedInputTokens: 30, cacheWriteInputTokens: 10, outputTokens: 20, reasoningOutputTokens: 5 },
  },
} });
const done = { method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } };

describe('Team provider conversation replay', () => {
  it('keeps the Team run active during a node-reported rate limit', () => {
    const adapter = createTeamEngineAdapter();
    const run = codex();
    adapter.start(run);
    const accept = (event: unknown) => adapter.accept({ ...run, direction: 'inbound', event });
    const events = accept({ method: 'error', params: { threadId: 'thread', turnId: 'turn', willRetry: true,
      error: { message: 'Model rate limited', awbRateLimitRetry: true, retrySeconds: 219 } } });
    expect(data(events, 'error')).toMatchObject([{ reason: 'codex_rate_limit_retry', isTerminal: false }]);
    expect(data(accept(done), 'done')).toHaveLength(1);
    adapter.dispose();
  });

  it('accounts Codex requests once, subtracts cache and retains reasoning as an output subset', () => {
    const adapter = createTeamEngineAdapter(); const run = codex(); adapter.start(run);
    const accept = (event: unknown) => adapter.accept({ ...run, direction: 'inbound', event });
    accept(usage(120)); accept(usage(120)); accept(usage(100));
    const output = accept(done);
    expect(data(output, 'done')[0]?.usage).toMatchObject({ promptTokens: 60, completionTokens: 20, cachedTokens: 30, cacheCreationTokens: 10, reasoningTokens: 5 });
    expect(accept(done)).toEqual([]);
    expect(adapter.finish({ ...run, status: 'completed' })).toEqual([]);
    adapter.dispose();
  });

  it('retains execution baselines across run ids only for explicit resume and rebuilds fresh executions', () => {
    const adapter = createTeamEngineAdapter();
    const finish = (run: TeamEngineStart, total: number) => {
      adapter.start(run);
      adapter.accept({ ...run, direction: 'inbound', event: usage(total) });
      return data(adapter.finish({ ...run, status: 'completed' }), 'done')[0]?.usage;
    };
    expect(finish(codex('a'), 120)).toMatchObject({ completionTokens: 20 });
    expect(finish({ ...codex('b'), freshExecution: false }, 120)).toMatchObject({ completionTokens: 0 });
    expect(finish({ ...codex('c'), freshExecution: false }, 240)).toMatchObject({ completionTokens: 20 });
    expect(finish({ ...codex('d'), freshExecution: true }, 120)).toMatchObject({ completionTokens: 20 });
    expect(finish({ ...codex('e', 'exec2'), freshExecution: false }, 120)).toMatchObject({ completionTokens: 20 });
    adapter.dispose();
  });

  it('replays explicitly started old generations independently and preserves full command output', () => {
    const adapter = createTeamEngineAdapter(); const a = codex('a', 'older'); const b = codex('b', 'newer');
    adapter.start(a); adapter.start(b);
    const fullText = '完整输出'.repeat(5000);
    const events = adapter.accept({ ...a, direction: 'inbound', event: { method: 'item/completed', params: {
      threadId: 'thread', turnId: 'turn', item: { id: 'cmd', type: 'commandExecution', command: 'printf test', cwd: '/tmp', status: 'completed', aggregatedOutput: fullText, exitCode: 0 },
    } } });
    expect(data(events, 'tool_result_full')[0]?.fullText).toBe(fullText);
    expect(data(adapter.accept({ ...b, direction: 'inbound', event: {
      method: 'item/agentMessage/delta', params: { threadId: 'other', turnId: 'other', itemId: 'text', delta: 'new' },
    } }), 'text')[0]?.text).toBe('new');
    adapter.dispose();
  });

  it('correlates string/number RPC ids and never consumes auth/config/secret responses or logs payloads', () => {
    const diagnostics: TeamEngineDiagnostic[] = [];
    const adapter = createTeamEngineAdapter({ onDiagnostic: value => diagnostics.push(value) });
    const run = codex(); adapter.start(run);
    const accept = (direction: 'inbound' | 'outbound', event: unknown) => adapter.accept({ ...run, direction, event });
    for (const method of ['account/read', 'account/login/start', 'account/refresh', 'config/read', 'secret/read']) {
      expect(accept('outbound', { id: 1, method, params: { secret: 'DO_NOT_LEAK' } })).toEqual([]);
      expect(accept('inbound', { id: 1, result: { message: 'DO_NOT_LEAK', method: 'item/agentMessage/delta', params: { delta: 'DO_NOT_LEAK' } } })).toEqual([]);
    }
    expect(accept('inbound', { id: 'unmatched', error: { message: 'DO_NOT_LEAK' } })).toEqual([]);
    expect(accept('outbound', { id: 'start', method: 'turn/start', params: {} })).toEqual([]);
    expect(data(accept('inbound', { id: 'start', error: { message: 'Conversation failed' } }), 'error')[0]?.message).toBe('Conversation failed');
    expect(JSON.stringify(diagnostics)).not.toContain('DO_NOT_LEAK');
    expect(diagnostics.every(value => Object.keys(value).sort().join() === 'code,message')).toBe(true);
    adapter.dispose();
  });

  it.each(['completed', 'failed'] as const)('uses the %s run outcome after a resume error', status => {
    const adapter = createTeamEngineAdapter();
    const run = codex();
    adapter.start(run);
    const message = 'session old is archived';
    adapter.accept({ ...run, direction: 'outbound', event: { id: 1, method: 'thread/resume' } });
    const response = adapter.accept({ ...run, direction: 'inbound', event: { id: 1, error: { message } } });
    expect(data(response, 'error')).toHaveLength(0);
    const final = adapter.finish({ ...run, status, ...(status === 'failed' ? { error: message } : {}) });
    expect(data(final, 'error').map(event => event.message)).toEqual(status === 'failed' ? [message] : []);
    adapter.dispose();
  });

  it('shares Claude text/thinking/tools/result translation and does not duplicate provider done', () => {
    const adapter = createTeamEngineAdapter(); const run = claude(); adapter.start(run);
    const accept = (event: unknown) => adapter.accept({ ...run, direction: 'inbound', event });
    const output = accept({ type: 'assistant', uuid: 'a', session_id: 'sdk', message: { id: 'msg', role: 'assistant', model: 'claude-sonnet-4-6', content: [
      { type: 'thinking', thinking: '思考' }, { type: 'text', text: '完成' }, { type: 'tool_use', id: 'tool', name: 'Bash', input: { command: 'pwd' } },
    ] } });
    expect(data(output, 'text').some(value => value.text === '完成')).toBe(true);
    expect(data(output, 'thinking').length).toBeGreaterThan(0);
    const fullText = 'full'.repeat(5000);
    expect(data(accept({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool', content: fullText }] } }), 'tool_result_full')[0]?.fullText).toBe(fullText);
    const events = accept({ type: 'result', subtype: 'success', is_error: false, result: '完成', session_id: 'sdk', usage: { input_tokens: 100, output_tokens: 20 }, total_cost_usd: 0.1 });
    expect(data(events, 'done')).toHaveLength(1);
    expect(adapter.finish({ ...run, status: 'completed' })).toEqual([]);
    adapter.dispose();
  });

  it('preserves context and Claude cumulative usage baselines across resumed runs', () => {
    const adapter = createTeamEngineAdapter();
    const first = { ...claude('first'), contextWindow: 200000 };
    adapter.start(first);
    adapter.accept({ ...first, direction: 'inbound', event: { type: 'assistant', message: {
      id: 'msg1', role: 'assistant', content: [{ type: 'text', text: 'first' }],
    } } });
    adapter.accept({ ...first, direction: 'inbound', event: {
      type: 'result', subtype: 'success', is_error: false, result: 'first',
      usage: { input_tokens: 100, output_tokens: 20 }, total_cost_usd: 0.1,
    } });
    adapter.finish({ ...first, status: 'completed' });
    const second = { ...claude('second'), freshExecution: false };
    expect(data(adapter.start(second), 'status')[0]).toMatchObject({ contextTokens: 100, contextWindow: 200000, costUsd: 0.1, tokenUsage: 0 });
    adapter.accept({ ...second, direction: 'inbound', event: { type: 'assistant', message: {
      id: 'msg2', role: 'assistant', content: [{ type: 'text', text: 'second' }],
    } } });
    const output = adapter.accept({ ...second, direction: 'inbound', event: {
      type: 'result', subtype: 'success', is_error: false, result: 'second',
      usage: { input_tokens: 250, output_tokens: 50 }, total_cost_usd: 0.2,
    } });
    expect(data(output, 'status').at(-1)).toMatchObject({ tokenUsage: 180, costUsd: 0.2 });
    expect(data(output, 'text')).toEqual([]);
    adapter.dispose();
  });

  it('retains Codex context without new usage and gives identical cold and live two-run replay', () => {
    const replay = () => {
      const adapter = createTeamEngineAdapter(); const output: AgentEvent[] = [];
      for (let index = 1; index <= 2; index++) {
        const run = { ...codex(`run${index}`), freshExecution: index === 1, contextWindow: 200000 };
        output.push(...adapter.start(run));
        output.push(...adapter.accept({ ...run, direction: 'inbound', event: usage(120) }));
        output.push(...adapter.accept({ ...run, direction: 'inbound', event: done }));
        output.push(...adapter.finish({ ...run, status: 'completed' }));
      }
      adapter.dispose(); return output;
    };
    const live = replay(); const cold = replay();
    expect(cold).toEqual(live);
    expect(data(live, 'status').filter(value => value.isRunning === true).at(-2)).toMatchObject({ contextTokens: 100, contextWindow: 200000 });
    expect(data(live, 'done')[1]?.usage).toMatchObject({ completionTokens: 0, promptTokens: 0 });
  });

  it('settles missing Claude result from observed tracker segments without inventing a provider aggregate', () => {
    const adapter = createTeamEngineAdapter(); const run = claude(); adapter.start(run);
    const accept = (event: unknown) => adapter.accept({ ...run, direction: 'inbound', event });
    accept({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg', model: 'claude-sonnet-4-6', usage: { input_tokens: 10, cache_read_input_tokens: 30 } } } });
    accept({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 5 } } });
    const output = adapter.finish({ ...run, status: 'cancelled' });
    expect(data(output, 'done')[0]).toMatchObject({ cancelled: true, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 30 } });
    expect(data(output, 'done')[0]).not.toHaveProperty('result');
    expect(data(output, 'done')[0]).not.toHaveProperty('modelUsage');
    expect(data(output, 'error')).toEqual([]);
    adapter.dispose();
  });

  it('keeps system task events, Codex plans, reasoning, media and subagents on original translator paths', () => {
    const adapter = createTeamEngineAdapter(); const cc = claude(); const cx = codex('codex'); adapter.start(cc); adapter.start(cx);
    const task = adapter.accept({ ...cc, direction: 'inbound', event: { type: 'system', subtype: 'task_notification',
      task_id: 'agent-b', tool_use_id: 'toolu_agent_b', status: 'completed', usage: { total_tokens: 77, tool_uses: 0, duration_ms: 1 },
    } });
    expect(data(task, 'agent_task_update')[0]).toMatchObject({ taskId: 'agent-b', status: 'completed' });
    const accept = (method: string, params: unknown) => adapter.accept({ ...cx, direction: 'inbound', event: { method, params } });
    expect(data(accept('turn/plan/updated', { turnId: 'turn', plan: [{ step: 'read', status: 'inProgress' }] }), 'tool_use')[0]).toMatchObject({ toolName: 'update_plan' });
    expect(data(accept('item/reasoning/textDelta', { threadId: 'thread', turnId: 'turn', itemId: 'reason', delta: 'thinking' }), 'thinking').at(-1)).toMatchObject({ text: 'thinking' });
    expect(data(accept('item/completed', { threadId: 'thread', turnId: 'turn', item: { id: 'image', type: 'imageView', path: '/tmp/image.png' } }), 'tool_result_full')[0]).toMatchObject({ processMedia: [{ kind: 'image', path: '/tmp/image.png' }] });
    expect(data(accept('item/completed', { threadId: 'thread', turnId: 'turn', item: { id: 'generated', type: 'imageGeneration', savedPath: '/tmp/generated.png' } }), 'image')).toHaveLength(1);
    adapter.dispose();
  });

  it('merges root/child diffs and isolates child usage, lifecycle, and text provenance', () => {
    const adapter = createTeamEngineAdapter(); const run = codex(); adapter.start(run);
    const accept = (method: string, params: unknown) => adapter.accept({ ...run, direction: 'inbound', event: { method, params } });
    accept('thread/started', { thread: { id: 'root', cwd: '/repo' } });
    accept('turn/started', { threadId: 'root', turn: { id: 'rootTurn' } });
    const rootDiff = 'diff --git a/root.txt b/root.txt\n--- a/root.txt\n+++ b/root.txt\n@@ -1 +1 @@\n-old\n+root\n';
    const childDiff = 'diff --git a/child.txt b/child.txt\n--- a/child.txt\n+++ b/child.txt\n@@ -1 +1 @@\n-old\n+child\n';
    accept('turn/diff/updated', { threadId: 'root', turnId: 'rootTurn', diff: rootDiff });
    accept('thread/started', { thread: { id: 'child', parentThreadId: 'root' } });
    accept('item/completed', { threadId: 'root', turnId: 'rootTurn', item: {
      id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child'], status: 'completed',
    } });
    const merged = accept('turn/diff/updated', { threadId: 'child', turnId: 'childTurn', diff: childDiff });
    expect(data(merged, 'turn_diff')[0]).toMatchObject({ diff: rootDiff + childDiff, turnId: 'rootTurn', cwd: '/repo', isComplete: true });
    accept('turn/started', { threadId: 'child', turn: { id: 'childTurn' } });
    const text = accept('item/agentMessage/delta', { threadId: 'child', turnId: 'childTurn', itemId: 'childText', delta: 'child answer' });
    expect(text.find(event => event.type === 'text')?.agentMeta?.parentUuid).toBe('spawn');
    const childUsage = usage(120); childUsage.params.threadId = 'child'; childUsage.params.turnId = 'childTurn';
    const card = accept(childUsage.method, childUsage.params);
    expect(data(card, 'agent_task_update').at(-1)).toMatchObject({ taskId: 'spawn', status: 'running' });
    expect(data(accept('turn/completed', { threadId: 'child', turn: { id: 'childTurn', status: 'completed' } }), 'done')).toEqual([]);
    expect(data(accept('turn/diff/updated', { threadId: 'child', turnId: 'childTurn', diff: 'late' }), 'turn_diff')).toEqual([]);
    const final = accept('turn/completed', { threadId: 'root', turn: { id: 'rootTurn', status: 'completed' } });
    expect(data(final, 'done')[0]?.usage).toMatchObject({ completionTokens: 0, promptTokens: 0 });
    expect(data(final, 'done')[0]?.descendantUsage).toBeDefined();
    adapter.finish({ ...run, status: 'completed' });
    const next = { ...codex('next'), freshExecution: false }; adapter.start(next);
    const output = adapter.accept({ ...next, direction: 'inbound', event: { method: 'turn/diff/updated', params: { threadId: 'root', turnId: 'nextTurn', diff: rootDiff } } });
    expect(data(output, 'turn_diff')[0]?.diff).toBe(rootDiff);
    adapter.dispose();
  });

  it('Codex status follows the item stage like Solo and usage refreshes keep it', () => {
    const adapter = createTeamEngineAdapter(); const run = codex();
    expect(data(adapter.start(run), 'status').map(s => s.status)).toEqual(['Running']);
    const accept = (method: string, params: unknown) => adapter.accept({ ...run, direction: 'inbound', event: { method, params } });
    const statuses = (method: string, params: unknown) => data(accept(method, params), 'status').map(s => s.status);
    accept('turn/started', { threadId: 'root', turn: { id: 't1' } });
    expect(statuses('item/started', { threadId: 'root', turnId: 't1', item: { id: 'r', type: 'reasoning', summary: [], content: [] } })).toEqual(['Thinking...']);
    expect(statuses('item/started', { threadId: 'root', turnId: 't1', item: { id: 'c', type: 'commandExecution', command: 'echo hi', cwd: '/tmp', status: 'inProgress' } })).toEqual(['echo running...']);
    expect(statuses('item/completed', { threadId: 'root', turnId: 't1', item: { id: 'c', type: 'commandExecution', command: 'echo hi', cwd: '/tmp', status: 'completed', aggregatedOutput: 'hi', exitCode: 0 } })).toEqual(['Generating...']);
    expect(statuses('item/started', { threadId: 'root', turnId: 't1', item: { id: 'm', type: 'agentMessage', text: '' } })).toEqual(['Generating...']);
    const refresh = usage(120); refresh.params.threadId = 'root'; refresh.params.turnId = 't1';
    expect(statuses(refresh.method, refresh.params)).toEqual(['Generating...']);
    const final = accept('turn/completed', { threadId: 'root', turn: { id: 't1', status: 'completed' } });
    expect(data(final, 'status').at(-1)).toMatchObject({ isRunning: false });
    adapter.dispose();
  });

  it('P1 child terminal errors update the child card without ending or interacting with root', () => {
    const adapter = createTeamEngineAdapter(); const run = codex(); adapter.start(run);
    const accept = (method: string, params: unknown) => adapter.accept({ ...run, direction: 'inbound', event: { method, params } });
    accept('turn/started', { threadId: 'root', turn: { id: 't1' } });
    accept('item/started', { threadId: 'root', turnId: 't1', item: {
      id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child'], status: 'inProgress',
    } });
    accept('turn/started', { threadId: 'child', turn: { id: 'childTurn' } });
    const output = accept('error', { threadId: 'child', turnId: 'childTurn', willRetry: false, error: { message: 'child failed' } });
    expect(output.map(event => event.type)).toEqual(['agent_task_update']);
    expect(data(output, 'agent_task_update')[0]).toMatchObject({ taskId: 'spawn', status: 'failed' });
    expect(data(accept('item/agentMessage/delta', { threadId: 'root', turnId: 't1', itemId: 'answer', delta: 'root still running' }), 'text')[0]?.text).toBe('root still running');
    expect(data(accept('turn/completed', { threadId: 'root', turn: { id: 't1', status: 'completed' } }), 'done')).toHaveLength(1);
    adapter.dispose();
  });

  it('P1 drops late t1 usage diff and text after t2 starts without changing t2 accounting', () => {
    const adapter = createTeamEngineAdapter(); const run = codex(); adapter.start(run);
    const accept = (method: string, params: unknown) => adapter.accept({ ...run, direction: 'inbound', event: { method, params } });
    accept('turn/started', { threadId: 'root', turn: { id: 't1' } });
    accept('turn/completed', { threadId: 'root', turn: { id: 't1', status: 'completed' } });
    accept('turn/started', { threadId: 'root', turn: { id: 't2' } });
    const oldUsage = usage(999); oldUsage.params.threadId = 'root'; oldUsage.params.turnId = 't1';
    expect(accept(oldUsage.method, oldUsage.params)).toEqual([]);
    expect(accept('turn/diff/updated', { threadId: 'root', turnId: 't1', diff: 'late diff' })).toEqual([]);
    expect(accept('item/agentMessage/delta', { threadId: 'root', turnId: 't1', itemId: 'old', delta: 'late text' })).toEqual([]);
    const liveUsage = usage(120); liveUsage.params.threadId = 'root'; liveUsage.params.turnId = 't2';
    accept(liveUsage.method, liveUsage.params);
    expect(data(accept('item/agentMessage/delta', { threadId: 'root', turnId: 't2', itemId: 'new', delta: 'new text' }), 'text')[0]?.text).toBe('new text');
    const output = accept('turn/completed', { threadId: 'root', turn: { id: 't2', status: 'completed' } });
    expect(data(output, 'done')[0]?.usage).toMatchObject({ promptTokens: 60, completionTokens: 20 });
    adapter.dispose();
  });

  it('P1 accepts one late root collab terminal as background without ending the new turn', () => {
    const adapter = createTeamEngineAdapter(); const run = codex(); adapter.start(run);
    const accept = (method: string, params: unknown) => adapter.accept({ ...run, direction: 'inbound', event: { method, params } });
    const item = { id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child'], status: 'inProgress' };
    accept('turn/started', { threadId: 'root', turn: { id: 't1' } });
    accept('item/started', { threadId: 'root', turnId: 't1', item });
    accept('turn/completed', { threadId: 'root', turn: { id: 't1', status: 'completed' } });
    const terminal = { threadId: 'root', turnId: 't1', item: { ...item, status: 'completed', agentsStates: { child: 'completed' } } };
    const output = accept('item/completed', terminal);
    expect(data(output, 'agent_task_update')[0]).toMatchObject({ status: 'completed' });
    expect(output.every(event => event.turnScope === 'background')).toBe(true);
    expect(output.some(event => ['done', 'status', 'error'].includes(event.type))).toBe(false);
    expect(accept('item/completed', terminal)).toEqual([]);
    accept('turn/started', { threadId: 'root', turn: { id: 't2' } });
    expect(data(accept('item/agentMessage/delta', { threadId: 'root', turnId: 't2', itemId: 'answer', delta: 'live' }), 'text')[0]?.text).toBe('live');
    adapter.dispose();
  });

  it('P1 completed-only nested spawn joins grandchild usage tools and terminal status to ancestor card', () => {
    const adapter = createTeamEngineAdapter(); const run = codex(); adapter.start(run);
    const accept = (method: string, params: unknown) => adapter.accept({ ...run, direction: 'inbound', event: { method, params } });
    accept('turn/started', { threadId: 'root', turn: { id: 'rootTurn' } });
    accept('item/started', { threadId: 'root', turnId: 'rootTurn', item: {
      id: 'ancestor', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child'], status: 'inProgress',
    } });
    accept('turn/started', { threadId: 'child', turn: { id: 'childTurn' } });
    accept('item/completed', { threadId: 'child', turnId: 'childTurn', item: {
      id: 'nested', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['grandchild'], status: 'completed',
    } });
    accept('turn/started', { threadId: 'grandchild', turn: { id: 'grandTurn' } });
    const tool = accept('item/completed', { threadId: 'grandchild', turnId: 'grandTurn', item: {
      id: 'cmd', type: 'commandExecution', command: 'pwd', status: 'completed', aggregatedOutput: '/repo', exitCode: 0,
    } });
    expect(data(tool, 'agent_task_update').at(-1)).toMatchObject({ taskId: 'ancestor', status: 'running', usage: { toolUses: 2 } });
    expect(tool.find(event => event.type === 'tool_result_full')?.agentMeta?.parentUuid).toBe('ancestor');
    const frame = usage(120); frame.params.threadId = 'grandchild'; frame.params.turnId = 'grandTurn';
    expect(data(accept(frame.method, frame.params), 'agent_task_update').at(-1)).toMatchObject({ taskId: 'ancestor', usage: { totalTokens: 120 } });
    accept('turn/completed', { threadId: 'child', turn: { id: 'childTurn', status: 'completed' } });
    expect(data(accept('turn/completed', { threadId: 'grandchild', turn: { id: 'grandTurn', status: 'completed' } }), 'agent_task_update').at(-1)).toMatchObject({ taskId: 'ancestor', status: 'completed' });
    adapter.dispose();
  });

  it('releases the late completed-only collab heartbeat before finish and dispose', () => {
    vi.useFakeTimers();
    const adapter = createTeamEngineAdapter(); const run = codex();
    try {
      adapter.start(run);
      const accept = (method: string, params: unknown) => adapter.accept({ ...run, direction: 'inbound', event: { method, params } });
      accept('turn/started', { threadId: 'root', turn: { id: 't1' } });
      accept('turn/completed', { threadId: 'root', turn: { id: 't1', status: 'completed' } });
      expect(vi.getTimerCount()).toBe(0);
      accept('item/completed', { threadId: 'root', turnId: 't1', item: {
        id: 'late-spawn', type: 'collabAgentToolCall', tool: 'spawnAgent',
        receiverThreadIds: ['child'], status: 'completed', agentsStates: { child: 'completed' },
      } });
      expect(vi.getTimerCount()).toBe(0);
      adapter.finish({ ...run, status: 'completed' });
      adapter.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      adapter.dispose();
      vi.useRealTimers();
    }
  });

  it('exports the adapter from the package root', async () => {
    const api = await import('./index.js');
    expect(api.createTeamEngineAdapter).toBe(createTeamEngineAdapter);
  });

  it('isolates concurrent client and server RPC ids by direction', () => {
    const adapter = createTeamEngineAdapter(); const run = codex(); adapter.start(run);
    const accept = (direction: 'inbound' | 'outbound', event: unknown) => adapter.accept({ ...run, direction, event });
    accept('outbound', { id: 1, method: 'turn/start' });
    accept('inbound', { id: 1, method: 'item/tool/requestUserInput' });
    expect(accept('outbound', { id: 1, result: { answers: {} } })).toEqual([]);
    expect(data(accept('inbound', { id: 1, error: { message: 'Root start failed' } }), 'error')[0]?.message).toBe('Root start failed');
    expect(accept('inbound', { id: 1, error: { message: 'replayed response' } })).toEqual([]);
    adapter.dispose();
  });

  it('settles unfinished runs once and clears timers and state on reset/dispose', () => {
    const adapter = createTeamEngineAdapter(); const run = codex(); adapter.start(run);
    adapter.accept({ ...run, direction: 'inbound', event: { method: 'turn/started', params: { threadId: 'thread', turn: { id: 'turn', status: 'inProgress' } } } });
    expect(data(adapter.finish({ ...run, status: 'cancelled' }), 'done')[0]?.cancelled).toBe(true);
    expect(adapter.finish({ ...run, status: 'cancelled' })).toEqual([]);
    adapter.reset(); expect(adapter.start(run)).toHaveLength(1);
    adapter.dispose(); expect(adapter.start(codex('after'))).toEqual([]);
  });
});
