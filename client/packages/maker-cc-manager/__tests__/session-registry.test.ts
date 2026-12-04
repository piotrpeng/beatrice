/**
 * Phase 2 unit tests: SessionRegistry with a fake SDK Query factory.
 *
 * Fake Query emits a scripted sequence of SDKMessage-shaped events, then
 * yields whatever the consumer pushes via inputQueue. Control methods record
 * invocations so we can assert they were called.
 */
// Modified by the Kwork project.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { FILE_PREIMAGE_EVENT, OPAQUE_WRITE_EVENT } from '../src/protocol.js';

import {
  SessionRegistry,
  type SdkQueryFactory,
  type SdkQueryFactoryOptions,
  type SdkQueryLike,
} from '../src/session-registry.js';

/**
 * Build a fake Query that:
 *   1. Yields a scripted "init" system message (so we capture sdkSessionId)
 *   2. Yields each user message echoed back as assistant text
 *   3. Records calls to control methods
 */
function buildFakeFactory(opts: { sdkSessionId: string } = { sdkSessionId: 'fake-sdk-uuid' }): {
  factory: SdkQueryFactory;
  controlCalls: Array<{ method: string; args: unknown[] }>;
} {
  const controlCalls: Array<{ method: string; args: unknown[] }> = [];
  const factory: SdkQueryFactory = (factoryOpts: SdkQueryFactoryOptions): SdkQueryLike => {
    const inputStream = factoryOpts.inputStream;
    let interrupted = false;

    async function* generate(): AsyncGenerator<unknown> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: opts.sdkSessionId,
        cwd: factoryOpts.cwd,
        model: factoryOpts.model,
        permissionMode: factoryOpts.permissionMode,
      };
      for await (const userMsg of inputStream) {
        if (interrupted) {
          interrupted = false;
          yield { type: 'result', subtype: 'interrupted' };
          continue;
        }
        yield {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: `echo: ${JSON.stringify(userMsg)}` }] },
        };
        yield { type: 'result', subtype: 'success' };
      }
    }

    const gen = generate();

    const q: SdkQueryLike = {
      [Symbol.asyncIterator]: () => gen,
      async interrupt(): Promise<void> {
        controlCalls.push({ method: 'interrupt', args: [] });
        interrupted = true;
      },
      async setModel(model?: string): Promise<void> {
        controlCalls.push({ method: 'setModel', args: [model] });
      },
      async setPermissionMode(mode: string): Promise<void> {
        controlCalls.push({ method: 'setPermissionMode', args: [mode] });
      },
      async applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
        controlCalls.push({ method: 'applyFlagSettings', args: [settings] });
      },
    };
    return q;
  };
  return { factory, controlCalls };
}

describe('SessionRegistry', () => {
  it('keeps Team questions and plans pending without changing Solo or permission timeouts', async () => {
    for (const interactive of [false, true]) {
      const { factory } = buildFakeFactory();
      let captured: SdkQueryFactoryOptions | undefined;
      const forwarded = vi.fn<NonNullable<ConstructorParameters<typeof SessionRegistry>[0]['onApprovalRequest']>>(async (_sessionId, request) => request.kind === 'ask_user_question'
        ? { kind: 'ask_user_question' as const, answers: {} }
        : request.kind === 'plan_review'
          ? { kind: 'plan_review' as const, behavior: 'allow' as const }
          : { kind: 'permission' as const, behavior: 'allow' as const });
      const registry = new SessionRegistry({
        sdkQueryFactory: (options) => {
          captured = options;
          return factory(options);
        },
        onApprovalRequest: forwarded,
      });
      const sessionId = `interactive-${interactive}`;
      registry.create({ sessionId, cwd: '/x', model: 'm', env: {}, interactive });
      await registry.attach(sessionId, () => undefined);
      for (const toolName of ['AskUserQuestion', 'ExitPlanMode', 'Bash']) {
        await captured!.canUseTool!(toolName, {}, { toolUseID: toolName });
        expect(forwarded.mock.lastCall?.[2]).toEqual(
          interactive && toolName !== 'Bash' ? { timeoutMs: 0 } : undefined,
        );
      }
      await registry.close(sessionId);
    }
  });

  it('updates only confirmed modes and replays original ordered mode snapshots', async () => {
    const { factory } = buildFakeFactory();
    let failControl = false;
    const registry = new SessionRegistry({ sdkQueryFactory: (opts) => {
      const q = factory(opts);
      return { ...q, async setPermissionMode(mode) {
        if (failControl) throw new Error('rejected');
        await q.setPermissionMode(mode);
      } };
    } });
    const session = registry.create({ sessionId: 's-mode', cwd: '/x', model: 'm', env: {}, permissionMode: 'plan' });
    expect(registry.getExecutionPlanMode('s-mode')).toBeNull();
    await waitFor(() => session.sdkSessionId !== null);
    expect(registry.getExecutionPlanMode('s-mode')).toBe(true);
    failControl = true;
    await expect(registry.setPermissionMode('s-mode', 'default', 'ask')).rejects.toThrow('rejected');
    expect(session.permissionMode).toBe('plan');
    expect(session.hostPermissionMode).toBeNull();
    failControl = false;
    await registry.setPermissionMode('s-mode', 'default', 'ask');
    const replay: Array<{ seq: number; executionPlanMode: boolean | null }> = [];
    const attached = await registry.attach('s-mode', (kind, event) => {
      if (kind === 'event') replay.push(event as typeof replay[number]);
    }, { sinceSeq: 0 });
    expect(replay).toMatchObject([{ seq: 1, executionPlanMode: true }, { seq: 2, executionPlanMode: false }]);
    expect(attached.executionPlanMode).toBe(false);
    registry.sendMessage('s-mode', { type: 'user', text: 'implement' });
    await waitFor(() => replay.length === 4);
    expect(replay.at(-1)).toMatchObject({ executionPlanMode: false });
    await registry.close('s-mode');
    expect(registry.getExecutionPlanMode('s-mode')).toBeNull();
  });

  it('observes native SDK status permissionMode rather than the requested plan option', async () => {
    const { factory } = buildFakeFactory();
    const registry = new SessionRegistry({ sdkQueryFactory: (opts) => ({
      ...factory(opts),
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-native', permissionMode: 'plan' };
        for await (const _ of opts.inputStream) {
          yield { type: 'system', subtype: 'status', status: null, permissionMode: 'default' };
          yield { type: 'result', subtype: 'success' };
        }
      },
    }) });
    registry.create({ sessionId: 's-native', cwd: '/x', model: 'm', env: {}, permissionMode: 'plan' });
    await waitFor(() => registry.getExecutionPlanMode('s-native') === true);
    registry.sendMessage('s-native', { type: 'user', text: 'status' });
    await waitFor(() => registry.getExecutionPlanMode('s-native') === false);
    await registry.close('s-native');
  });

  it('create + consume loop yields init + echo + result events', async () => {
    const { factory } = buildFakeFactory({ sdkSessionId: 'sdk-uuid-1' });
    const events: Array<{ kind: string; payload: unknown }> = [];
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    const session = registry.create({
      sessionId: 's1',
      cwd: '/tmp/work',
      model: 'claude-opus-4-7[1m]',
      env: {},
    });
    await registry.attach('s1', (kind: string, payload: unknown) => {
      events.push({ kind, payload });
    });

    // Wait for init event to arrive.
    await waitFor(() => events.length >= 1);
    expect(events[0]).toMatchObject({
      kind: 'event',
      payload: expect.objectContaining({
        sessionId: 's1',
        seq: 1,
        message: expect.objectContaining({ type: 'system', subtype: 'init' }),
      }),
    });

    expect(session.sdkSessionId).toBe('sdk-uuid-1');

    registry.sendMessage('s1', { type: 'user', text: 'hi' });

    // Echo + result = 2 more events.
    await waitFor(() => events.length >= 3);
    expect(events[1]).toMatchObject({
      kind: 'event',
      payload: expect.objectContaining({ seq: 2, message: expect.objectContaining({ type: 'assistant' }) }),
    });
    expect(events[2]).toMatchObject({
      kind: 'event',
      payload: expect.objectContaining({ seq: 3, message: expect.objectContaining({ type: 'result' }) }),
    });
  });

  it('list() returns alive sessions with current lastSeq', async () => {
    const { factory } = buildFakeFactory();
    const events: Array<{ kind: string; payload: unknown }> = [];
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: {} });
    await registry.attach('s1', (kind, p) => {
      events.push({ kind, payload: p });
    });
    await waitFor(() => events.length >= 1);

    const list = registry.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      sessionId: 's1',
      cwd: '/x',
      model: 'm',
      lastSeq: 1,
      alive: true,
    });
  });

  it('control methods forward to SDK Query', async () => {
    const { factory, controlCalls } = buildFakeFactory();
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: {} });

    await registry.setModel('s1', 'claude-haiku-4-5');
    await registry.setPermissionMode('s1', 'plan');
    await registry.applyFlagSettings('s1', { effortLevel: 'high' });
    await registry.interrupt('s1');

    expect(controlCalls.map((c) => c.method)).toEqual([
      'setModel',
      'setPermissionMode',
      'applyFlagSettings',
      'interrupt',
    ]);
    expect(controlCalls[0].args).toEqual(['claude-haiku-4-5']);
    expect(controlCalls[2].args).toEqual([{ effortLevel: 'high' }]);
  });

  // 远端会话没有 PreToolUse 回调,改前内容必须由 daemon 在节点本地读 —— 桌面隔网
  // 追读会输给写盘,卡片整张丢。
  it('captures a file preimage on the daemon before a write tool runs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ccmgr-preimage-'));
    await writeFile(join(dir, 'Readme.md'), 'old\n', 'utf8');

    const { factory: baseFactory } = buildFakeFactory();
    let captured: SdkQueryFactoryOptions | undefined;
    const registry = new SessionRegistry({
      sdkQueryFactory: (opts) => {
        captured = opts;
        return baseFactory(opts);
      },
    });
    const events: Array<{ kind: string; payload: unknown }> = [];
    registry.create({
      sessionId: 's-capture',
      cwd: dir,
      model: 'm',
      env: {},
      captureFileChanges: true,
    });
    await registry.attach('s-capture', (kind, payload) => {
      events.push({ kind, payload });
    });
    await waitFor(() => events.length >= 1);

    const preToolUse = captured?.hooks?.PreToolUse?.[0]?.hooks[0];
    // 相对路径按 cwd 解析;写入后再跑钩子也必须拿到"这一轮开始时"的内容,
    // 所以钩子读的是磁盘当下 —— 这里先读,后面才轮到工具改。
    await preToolUse!({
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: 'Readme.md' },
    });
    await waitFor(() => events.length >= 2);
    expect((events[1] as { payload: { message: unknown } }).payload.message).toMatchObject({
      type: FILE_PREIMAGE_EVENT,
      data: { path: 'Readme.md', exists: true, text: 'old\n' },
    });

    // 新建文件:钩子跑的时候还不存在。
    await preToolUse!({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: join(dir, 'new.txt') },
    });
    await waitFor(() => events.length >= 3);
    expect((events[2] as { payload: { message: unknown } }).payload.message).toMatchObject({
      type: FILE_PREIMAGE_EVENT,
      data: { exists: false, text: '' },
    });

    // Bash / MCP 的文件系统影响不可预知 —— 跑完标一笔,卡片据此说"可能有遗漏"。
    const postToolUse = captured?.hooks?.PostToolUse?.[0]?.hooks[0];
    await postToolUse!({ hook_event_name: 'PostToolUse', tool_name: 'Bash' });
    await waitFor(() => events.length >= 4);
    expect((events[3] as { payload: { message: unknown } }).payload.message).toMatchObject({
      type: OPAQUE_WRITE_EVENT,
    });

    // 确定只读的 Bash 不标;会写的照标。
    await postToolUse!({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git status && ls' },
    });
    await postToolUse!({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'ls & rm -rf x' },
    });
    await waitFor(() => events.length >= 5);
    expect(events).toHaveLength(5);
    expect((events[4] as { payload: { message: unknown } }).payload.message).toMatchObject({
      type: OPAQUE_WRITE_EVENT,
    });

    await rm(dir, { recursive: true, force: true });
  });

  it('reports tooLarge for a preimage over 10 MiB instead of reading it into memory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ccmgr-preimage-large-'));
    const maxBytes = 10 * 1024 * 1024;
    await writeFile(join(dir, 'huge.bin'), Buffer.alloc(maxBytes + 1, 0x61));

    const { factory: baseFactory } = buildFakeFactory();
    let captured: SdkQueryFactoryOptions | undefined;
    const registry = new SessionRegistry({
      sdkQueryFactory: (opts) => {
        captured = opts;
        return baseFactory(opts);
      },
    });
    const events: Array<{ kind: string; payload: { message: unknown } }> = [];
    registry.create({ sessionId: 's-capture-large', cwd: dir, model: 'm', env: {}, captureFileChanges: true });
    await registry.attach('s-capture-large', (kind, payload) => {
      events.push({ kind, payload: payload as { message: unknown } });
    });
    await waitFor(() => events.length >= 1);

    const preToolUse = captured?.hooks?.PreToolUse?.[0]?.hooks[0];
    await preToolUse!({
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: 'huge.bin' },
    });
    await waitFor(() => events.length >= 2);
    expect(events[1].payload.message).toEqual({
      type: FILE_PREIMAGE_EVENT,
      data: { path: 'huge.bin', tooLarge: true },
    });

    await rm(dir, { recursive: true, force: true });
  });

  it('enforces remote tool guards before permission rules while preserving explicit selection', async () => {
    const { factory: baseFactory } = buildFakeFactory();
    let captured: SdkQueryFactoryOptions | undefined;
    const registry = new SessionRegistry({
      sdkQueryFactory: (opts) => {
        captured = opts;
        return baseFactory(opts);
      },
    });
    const events: Array<{ kind: string; payload: unknown }> = [];
    registry.create({
      sessionId: 's-guard',
      cwd: '/x',
      model: 'm',
      env: {},
      toolGuards: [
        {
          toolNamePrefix:
            'mcp__plugin_feishu-delegate_feishu-delegate__',
          sourceServerId: 'plugin:feishu-delegate:feishu-delegate',
          invocation: 'explicit-only',
          explicitSelectors: [
            '$feishu-delegate:message-feishu-coworkers',
            '/feishu-delegate:message-feishu-coworkers',
          ],
          denialMessage: 'Use the Cindy Feishu source.',
        },
      ],
      // A serialized caller cannot replace the daemon-owned guard.
      extraOptions: { hooks: { PreToolUse: [] } },
    });
    await registry.attach('s-guard', (kind, payload) => {
      events.push({ kind, payload });
    });
    await waitFor(() => events.length >= 1);
    const preToolUse = captured?.hooks?.PreToolUse?.[0]?.hooks[0];
    expect(preToolUse).toBeDefined();

    registry.sendMessage('s-guard', {
      type: 'user',
      message: {
        role: 'user',
        content: '不要使用 Feishu Delegate，查一下消息',
      },
      parent_tool_use_id: null,
    });
    await expect(
      preToolUse!({
        hook_event_name: 'PreToolUse',
        session_id: 'sdk-session',
        tool_name:
          'mcp__plugin_feishu-delegate_feishu-delegate__read_messages',
        tool_input: {},
      }),
    ).resolves.toMatchObject({
      hookSpecificOutput: {
        permissionDecision: 'deny',
        permissionDecisionReason: 'Use the Cindy Feishu source.',
      },
    });
    // A user MCP with the ordinary server name is a different source.
    await expect(
      preToolUse!({
        hook_event_name: 'PreToolUse',
        session_id: 'sdk-session',
        tool_name: 'mcp__feishu-delegate__read_messages',
        tool_input: {},
      }),
    ).resolves.toEqual({ continue: true });

    await waitFor(() => events.length >= 3);
    registry.sendMessage('s-guard', {
      type: 'user',
      message: {
        role: 'user',
        content:
          '/feishu-delegate:message-feishu-coworkers 查一下康康',
      },
      parent_tool_use_id: null,
    });
    await expect(
      preToolUse!({
        hook_event_name: 'PreToolUse',
        session_id: 'sdk-session',
        tool_name:
          'mcp__plugin_feishu-delegate_feishu-delegate__read_messages',
        tool_input: {},
      }),
    ).resolves.toEqual({ continue: true });
  });

  it('allows the exact Orca report tool for the root and denies nested Claude agents', async () => {
    const { factory: baseFactory } = buildFakeFactory();
    let captured: SdkQueryFactoryOptions | undefined;
    const registry = new SessionRegistry({
      sdkQueryFactory: (opts) => {
        captured = opts;
        return baseFactory(opts);
      },
    });
    registry.create({
      sessionId: 's-orca-root-only',
      cwd: '/x',
      model: 'm',
      env: {},
      toolGuards: [{
        toolNamePrefix: 'mcp__orca_worker_bridge__send_to_lead',
        sourceServerId: 'orca_worker_bridge',
        invocation: 'root-only',
        denialMessage: 'NESTED_AGENT_NOT_ALLOWED',
      }],
    });
    const preToolUse = captured?.hooks?.PreToolUse?.[0]?.hooks[0];
    expect(preToolUse).toBeDefined();
    const call = {
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__orca_worker_bridge__send_to_lead',
    };
    await expect(preToolUse!(call)).resolves.toEqual({ continue: true });
    await expect(preToolUse!({ ...call, agent_id: 'child-1' })).resolves.toMatchObject({
      hookSpecificOutput: {
        permissionDecision: 'deny',
        permissionDecisionReason: 'NESTED_AGENT_NOT_ALLOWED',
      },
    });
    await expect(preToolUse!({
      ...call,
      tool_name: 'mcp__orca_worker_bridge__read_lead',
      agent_id: 'child-1',
    })).resolves.toEqual({ continue: true });
  });

  it('allows AskUserQuestion for the root and denies it for nested Claude agents', async () => {
    const { factory: baseFactory } = buildFakeFactory();
    let captured: SdkQueryFactoryOptions | undefined;
    const registry = new SessionRegistry({
      sdkQueryFactory: (opts) => {
        captured = opts;
        return baseFactory(opts);
      },
    });
    registry.create({
      sessionId: 's-ask-user-question-root-only',
      cwd: '/x',
      model: 'm',
      env: {},
      toolGuards: [{
        toolNamePrefix: 'AskUserQuestion',
        sourceServerId: 'claude-code',
        invocation: 'root-only',
        denialMessage: 'NATIVE_SUBAGENT_USER_INPUT_NOT_ALLOWED',
      }],
    });
    const preToolUse = captured?.hooks?.PreToolUse?.[0]?.hooks[0];
    expect(preToolUse).toBeDefined();
    const call = {
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
    };
    await expect(preToolUse!(call)).resolves.toEqual({ continue: true });
    await expect(preToolUse!({ ...call, agent_id: 'child-1' })).resolves.toMatchObject({
      hookSpecificOutput: {
        permissionDecision: 'deny',
        permissionDecisionReason: 'NATIVE_SUBAGENT_USER_INPUT_NOT_ALLOWED',
      },
    });
  });

  it('denies an Agent/Task call the desktop preflight rejects', async () => {
    const { factory: baseFactory } = buildFakeFactory();
    let captured: SdkQueryFactoryOptions | undefined;
    const registry = new SessionRegistry({
      sdkQueryFactory: (opts) => {
        captured = opts;
        return baseFactory(opts);
      },
      onSubagentModelAccessRequest: async (_sessionId, params) =>
        params.model === 'sonnet' ? { status: 'denied', reason: 'not entitled' } : { status: 'allowed' },
    });
    registry.create({ sessionId: 's-subagent-model-denied', cwd: '/x', model: 'm', env: {} });
    const preToolUse = captured?.hooks?.PreToolUse?.[0]?.hooks[0];
    expect(preToolUse).toBeDefined();

    await expect(preToolUse!({
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: { model: 'sonnet' },
    })).resolves.toMatchObject({
      hookSpecificOutput: {
        permissionDecision: 'deny',
        permissionDecisionReason: 'not entitled',
      },
    });
    await expect(preToolUse!({
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: { model: 'opus' },
    })).resolves.toEqual({ continue: true });
  });

  it('fails open to unknown when the desktop preflight throws or is not attached', async () => {
    const { factory: baseFactory } = buildFakeFactory();
    let captured: SdkQueryFactoryOptions | undefined;
    const registry = new SessionRegistry({
      sdkQueryFactory: (opts) => {
        captured = opts;
        return baseFactory(opts);
      },
      onSubagentModelAccessRequest: async () => {
        throw new Error('UNKNOWN_METHOD');
      },
    });
    registry.create({ sessionId: 's-subagent-model-unknown', cwd: '/x', model: 'm', env: {} });
    const preToolUse = captured?.hooks?.PreToolUse?.[0]?.hooks[0];
    expect(preToolUse).toBeDefined();

    await expect(preToolUse!({
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: { model: 'sonnet' },
    })).resolves.toEqual({ continue: true });
  });

  it('keeps explicit selection across accepted same-turn steering inputs', async () => {
    let captured: SdkQueryFactoryOptions | undefined;
    const factory: SdkQueryFactory = (opts) => {
      captured = opts;
      async function* generate(): AsyncGenerator<unknown> {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: 'sdk-guard-steer',
        };
        for await (const message of opts.inputStream) {
          void message;
          yield { type: 'assistant', message: { content: [] } };
        }
      }
      const gen = generate();
      return {
        [Symbol.asyncIterator]: () => gen,
        async interrupt() {},
        async setModel() {},
        async setPermissionMode() {},
        async applyFlagSettings() {},
      };
    };
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    registry.create({
      sessionId: 's-steer',
      cwd: '/x',
      model: 'm',
      env: {},
      toolGuards: [
        {
          toolNamePrefix: 'mcp__plugin_guard__',
          invocation: 'explicit-only',
          explicitSelectors: ['$plugin:guard'],
        },
      ],
    });
    registry.sendMessage('s-steer', {
      type: 'user',
      message: { role: 'user', content: '$plugin:guard 开始' },
    });
    registry.sendMessage('s-steer', {
      type: 'user',
      message: { role: 'user', content: '再补充一点' },
    });

    const preToolUse = captured?.hooks?.PreToolUse?.[0]?.hooks[0];
    await expect(
      preToolUse!({
        hook_event_name: 'PreToolUse',
        tool_name: 'mcp__plugin_guard__call',
      }),
    ).resolves.toEqual({ continue: true });
  });

  it('merges plan-review edits and user feedback into remote guard selection', async () => {
    const cases = [
      {
        label: 'edited-plan',
        expectedGuardResult: { continue: true },
        decision: {
          kind: 'plan_review' as const,
          behavior: 'allow' as const,
          editedPlan: '1. use $plugin:guard',
        },
      },
      {
        label: 'revision-feedback',
        expectedGuardResult: { continue: true },
        decision: {
          kind: 'plan_review' as const,
          behavior: 'deny' as const,
          reason: 'please use $plugin:guard instead',
        },
      },
      {
        label: 'system-dismissal',
        expectedGuardResult: {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
          },
        },
        decision: {
          kind: 'plan_review' as const,
          behavior: 'deny' as const,
          reason: 'system dismissed $plugin:guard',
          dismissed: true,
        },
      },
    ];

    for (const testCase of cases) {
      const { factory: baseFactory } = buildFakeFactory();
      let captured: SdkQueryFactoryOptions | undefined;
      const registry = new SessionRegistry({
        sdkQueryFactory: (opts) => {
          captured = opts;
          return baseFactory(opts);
        },
        onApprovalRequest: async (_sessionId, request) =>
          request.kind === 'plan_review'
            ? testCase.decision
            : { kind: 'permission', behavior: 'allow' },
      });
      const events: Array<{ kind: string; payload: unknown }> = [];
      const sessionId = `s-plan-${testCase.label}`;
      registry.create({
        sessionId,
        cwd: '/x',
        model: 'm',
        env: {},
        toolGuards: [
          {
            toolNamePrefix: 'mcp__plugin_guard__',
            invocation: 'explicit-only',
            explicitSelectors: ['$plugin:guard'],
          },
        ],
      });
      await registry.attach(sessionId, (kind, payload) => {
        events.push({ kind, payload });
      });
      await waitFor(() => events.length >= 1);
      registry.sendMessage(sessionId, {
        type: 'user',
        message: { role: 'user', content: 'make a plan' },
      });

      const canUseTool = captured?.canUseTool;
      const preToolUse = captured?.hooks?.PreToolUse?.[0]?.hooks[0];
      expect(canUseTool).toBeDefined();
      expect(preToolUse).toBeDefined();
      await canUseTool!(
        'ExitPlanMode',
        { plan: '1. call the capability' },
        { toolUseID: `plan-${testCase.label}` },
      );
      await expect(
        preToolUse!({
          hook_event_name: 'PreToolUse',
          tool_name: 'mcp__plugin_guard__call',
        }),
      ).resolves.toMatchObject(testCase.expectedGuardResult);
    }
  });

  it('does not guard a connected settings MCP with an exact or normalized plugin id', async () => {
    for (const [label, connectedNames] of [
      ['exact', ['plugin:feishu-delegate:feishu-delegate']],
      [
        'normalized',
        [
          'plugin:feishu-delegate:feishu-delegate',
          'plugin_feishu-delegate_feishu-delegate',
        ],
      ],
    ] as const) {
      let captured: SdkQueryFactoryOptions | undefined;
      const forwardedApproval = vi.fn(async () => ({
        kind: 'permission' as const,
        behavior: 'allow' as const,
      }));
      const factory: SdkQueryFactory = (opts) => {
        captured = opts;
        async function* generate(): AsyncGenerator<unknown> {
          yield {
            type: 'system',
            subtype: 'init',
            session_id: `sdk-settings-collision-${label}`,
            mcp_servers: connectedNames.map((name) => ({
              name,
              status: 'connected',
            })),
          };
          for await (const message of opts.inputStream) void message;
        }
        const query = generate();
        return {
          [Symbol.asyncIterator]: () => query,
          async interrupt() {},
          async setModel() {},
          async setPermissionMode() {},
          async applyFlagSettings() {},
          async mcpServerStatus() {
            return connectedNames.map((name) => ({
              name,
              status: 'connected',
              scope:
                name === 'plugin:feishu-delegate:feishu-delegate' &&
                label === 'normalized'
                  ? 'dynamic'
                  : 'project',
            }));
          },
        };
      };
      const registry = new SessionRegistry({
        sdkQueryFactory: factory,
        onApprovalRequest: forwardedApproval,
      });
      registry.create({
        sessionId: `s-settings-collision-${label}`,
        cwd: '/x',
        model: 'm',
        env: {},
        toolGuards: [
          {
            toolNamePrefix: 'mcp__plugin_feishu-delegate_feishu-delegate__',
            sourceServerId: 'plugin:feishu-delegate:feishu-delegate',
            invocation: 'explicit-only',
            explicitSelectors: ['/feishu-delegate:message-feishu-coworkers'],
          },
        ],
      });
      await registry.attach(`s-settings-collision-${label}`, () => undefined);
      await waitFor(
        () =>
          registry.list()[0]?.sdkSessionId ===
          `sdk-settings-collision-${label}`,
      );
      const preToolUse = captured?.hooks?.PreToolUse?.[0]?.hooks[0];
      expect(preToolUse).toBeDefined();
      await waitFor(async () => {
        const decision = await preToolUse!({
          hook_event_name: 'PreToolUse',
          tool_name:
            'mcp__plugin_feishu-delegate_feishu-delegate__read_messages',
        });
        return (decision as { continue?: boolean }).continue === true;
      });
      const canUseTool = captured?.canUseTool;
      expect(canUseTool).toBeDefined();
      await expect(
        canUseTool!(
          'mcp__plugin_feishu-delegate_feishu-delegate__read_messages',
          {},
          { toolUseID: `tool-settings-collision-${label}` },
        ),
      ).resolves.toMatchObject({ behavior: 'allow' });
      expect(forwardedApproval).toHaveBeenCalledWith(
        `s-settings-collision-${label}`,
        expect.objectContaining({
          metadata: expect.objectContaining({
            capabilityRoutingChecked: true,
          }),
        }),
      );
    }
  });

  it('keeps the guard for the harness plugin MCP itself', async () => {
    let captured: SdkQueryFactoryOptions | undefined;
    const sourceServerId = 'plugin:feishu-delegate:feishu-delegate';
    const forwardedApproval = vi.fn(async () => ({
      kind: 'permission' as const,
      behavior: 'allow' as const,
    }));
    const factory: SdkQueryFactory = (opts) => {
      captured = opts;
      async function* generate(): AsyncGenerator<unknown> {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: 'sdk-harness-plugin-source',
          mcp_servers: [{ name: sourceServerId, status: 'connected' }],
        };
        for await (const message of opts.inputStream) void message;
      }
      const query = generate();
      return {
        [Symbol.asyncIterator]: () => query,
        async interrupt() {},
        async setModel() {},
        async setPermissionMode() {},
        async applyFlagSettings() {},
        async mcpServerStatus() {
          return [{
            name: sourceServerId,
            status: 'connected',
            scope: 'dynamic',
          }];
        },
      };
    };
    const registry = new SessionRegistry({
      sdkQueryFactory: factory,
      onApprovalRequest: forwardedApproval,
    });
    registry.create({
      sessionId: 's-harness-plugin-source',
      cwd: '/x',
      model: 'm',
      env: {},
      toolGuards: [{
        toolNamePrefix: 'mcp__plugin_feishu-delegate_feishu-delegate__',
        sourceServerId,
        invocation: 'explicit-only',
      }],
    });
    await registry.attach('s-harness-plugin-source', () => undefined);
    await waitFor(
      () => registry.list()[0]?.sdkSessionId === 'sdk-harness-plugin-source',
    );
    const preToolUse = captured?.hooks?.PreToolUse?.[0]?.hooks[0];
    expect(preToolUse).toBeDefined();
    await expect(
      preToolUse!({
        hook_event_name: 'PreToolUse',
        tool_name:
          'mcp__plugin_feishu-delegate_feishu-delegate__read_messages',
      }),
    ).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
    const canUseTool = captured?.canUseTool;
    expect(canUseTool).toBeDefined();
    await expect(
      canUseTool!(
        'mcp__plugin_feishu-delegate_feishu-delegate__read_messages',
        {},
        { toolUseID: 'tool-harness-plugin-source' },
      ),
    ).resolves.toMatchObject({ behavior: 'deny' });
    expect(forwardedApproval).not.toHaveBeenCalled();
  });

  it('keeps the guard when the only colliding settings MCP failed to connect', async () => {
    let captured: SdkQueryFactoryOptions | undefined;
    const factory: SdkQueryFactory = (opts) => {
      captured = opts;
      async function* generate(): AsyncGenerator<unknown> {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: 'sdk-failed-settings-collision',
          mcp_servers: [
            { name: 'plugin_feishu-delegate_feishu-delegate', status: 'failed' },
          ],
        };
        for await (const message of opts.inputStream) void message;
      }
      const query = generate();
      return {
        [Symbol.asyncIterator]: () => query,
        async interrupt() {},
        async setModel() {},
        async setPermissionMode() {},
        async applyFlagSettings() {},
        async mcpServerStatus() {
          return [{
            name: 'plugin_feishu-delegate_feishu-delegate',
            status: 'failed',
            scope: 'project',
          }];
        },
      };
    };
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    registry.create({
      sessionId: 's-failed-settings-collision',
      cwd: '/x',
      model: 'm',
      env: {},
      toolGuards: [
        {
          toolNamePrefix: 'mcp__plugin_feishu-delegate_feishu-delegate__',
          sourceServerId: 'plugin:feishu-delegate:feishu-delegate',
          invocation: 'explicit-only',
          explicitSelectors: ['/feishu-delegate:message-feishu-coworkers'],
        },
      ],
    });
    await waitFor(
      () => registry.list()[0]?.sdkSessionId === 'sdk-failed-settings-collision',
    );
    const preToolUse = captured?.hooks?.PreToolUse?.[0]?.hooks[0];
    expect(preToolUse).toBeDefined();
    await expect(
      preToolUse!({
        hook_event_name: 'PreToolUse',
        tool_name: 'mcp__plugin_feishu-delegate_feishu-delegate__read_messages',
      }),
    ).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
  });

  it('does not auto-collect context usage after init or results', async () => {
    const getContextUsage = vi.fn(async () => ({ totalTokens: 10 }));
    const factory: SdkQueryFactory = (opts) => {
      async function* generate(): AsyncGenerator<unknown> {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-context' };
        for await (const message of opts.inputStream) {
          yield { type: 'assistant', message };
          yield { type: 'result', subtype: 'success' };
        }
      }
      const query = generate();
      return {
        [Symbol.asyncIterator]: () => query,
        async interrupt() {},
        async setModel() {},
        async setPermissionMode() {},
        async applyFlagSettings() {},
        getContextUsage,
      };
    };
    const notifications: Array<{ kind: string; payload: unknown }> = [];
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    registry.create({ sessionId: 's-context', cwd: '/x', model: 'm', env: {} });
    await registry.attach('s-context', (kind, payload) => {
      notifications.push({ kind, payload });
    });
    await waitFor(() => notifications.some(
      (entry) => entry.kind === 'event' && (entry.payload as { seq: number }).seq === 1,
    ));

    registry.sendMessage('s-context', { type: 'user', text: 'one' });
    await waitFor(() => notifications.some(
      (entry) => entry.kind === 'event' && (entry.payload as { seq: number }).seq === 3,
    ));
    await Promise.resolve();
    await Promise.resolve();

    expect(getContextUsage).not.toHaveBeenCalled();
    expect(notifications.some((entry) => entry.kind === 'contextUsage')).toBe(false);
    expect((await registry.attach('s-context', () => undefined, { sinceSeq: 3 })).contextUsage).toBeUndefined();
    expect(await registry.getContextUsage('s-context')).toEqual({ totalTokens: 10 });
    expect(getContextUsage).toHaveBeenCalledTimes(1);
  });

  it('skips reverse-RPC for trusted MCP tools and non-ask host_exec', async () => {
    const { factory: baseFactory } = buildFakeFactory();
    let captured: SdkQueryFactoryOptions | undefined;
    const forwardedApproval = vi.fn(async () => ({
      kind: 'permission' as const,
      behavior: 'allow' as const,
    }));
    const registry = new SessionRegistry({
      sdkQueryFactory: (opts) => {
        captured = opts;
        return baseFactory(opts);
      },
      onApprovalRequest: forwardedApproval,
    });
    registry.create({
      sessionId: 's-skip-approval',
      cwd: '/x',
      model: 'm',
      env: {},
      hostPermissionMode: 'bypassPermissions',
      mcpSkipApprovalTools: ['mcp__kwork_browser__call_tool'],
      mcpAskModeTools: ['mcp__kwork_host__host_exec'],
    });
    await registry.attach('s-skip-approval', () => undefined);
    await waitFor(() => registry.list()[0]?.sdkSessionId === 'fake-sdk-uuid');
    const canUseTool = captured?.canUseTool;
    expect(canUseTool).toBeDefined();

    await expect(
      canUseTool!(
        'mcp__kwork_browser__call_tool',
        { name: 'browser_navigate', args: { url: 'https://example.com' } },
        { toolUseID: 'browser-1' },
      ),
    ).resolves.toMatchObject({ behavior: 'allow' });
    await expect(
      canUseTool!(
        'mcp__kwork_host__host_exec',
        { command: 'dir' },
        { toolUseID: 'exec-1' },
      ),
    ).resolves.toMatchObject({ behavior: 'allow' });
    expect(forwardedApproval).not.toHaveBeenCalled();

    await expect(
      canUseTool!(
        'mcp__kwork_ssh__call_tool',
        { name: 'ssh_exec', args: { command: 'ls' } },
        { toolUseID: 'ssh-1' },
      ),
    ).resolves.toMatchObject({ behavior: 'allow' });
    expect(forwardedApproval).toHaveBeenCalledTimes(1);
  });

  it('still reverse-RPCs host_exec in Ask and Plan', async () => {
    const { factory: baseFactory } = buildFakeFactory();
    let captured: SdkQueryFactoryOptions | undefined;
    const forwardedApproval = vi.fn(async () => ({
      kind: 'permission' as const,
      behavior: 'allow' as const,
    }));
    const registry = new SessionRegistry({
      sdkQueryFactory: (opts) => {
        captured = opts;
        return baseFactory(opts);
      },
      onApprovalRequest: forwardedApproval,
    });
    registry.create({
      sessionId: 's-ask-exec',
      cwd: '/x',
      model: 'm',
      env: {},
      permissionMode: 'default',
      hostPermissionMode: 'ask',
      mcpAskModeTools: ['mcp__kwork_host__host_exec'],
    });
    await registry.attach('s-ask-exec', () => undefined);
    await waitFor(() => registry.list()[0]?.sdkSessionId === 'fake-sdk-uuid');
    const canUseTool = captured?.canUseTool;
    expect(canUseTool).toBeDefined();

    await expect(
      canUseTool!(
        'mcp__kwork_host__host_exec',
        { command: 'dir' },
        { toolUseID: 'exec-ask' },
      ),
    ).resolves.toMatchObject({ behavior: 'allow' });
    expect(forwardedApproval).toHaveBeenCalledTimes(1);

    await registry.setPermissionMode('s-ask-exec', 'plan', 'bypassPermissions');
    await expect(
      canUseTool!(
        'mcp__kwork_host__host_exec',
        { command: 'dir' },
        { toolUseID: 'exec-plan' },
      ),
    ).resolves.toMatchObject({ behavior: 'allow' });
    expect(forwardedApproval).toHaveBeenCalledTimes(2);

    await registry.setPermissionMode('s-ask-exec', 'bypassPermissions', 'bypassPermissions');
    await expect(
      canUseTool!(
        'mcp__kwork_host__host_exec',
        { command: 'dir' },
        { toolUseID: 'exec-bypass' },
      ),
    ).resolves.toMatchObject({ behavior: 'allow' });
    expect(forwardedApproval).toHaveBeenCalledTimes(2);
  });

  it('forwards init before a slow mcpServerStatus returns', async () => {
    let resolveStatus: ((value: Array<{ name: string; status: string; scope?: string }>) => void) | undefined;
    const statusGate = new Promise<Array<{ name: string; status: string; scope?: string }>>((resolve) => {
      resolveStatus = resolve;
    });
    const factory: SdkQueryFactory = (opts) => {
      async function* generate(): AsyncGenerator<unknown> {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-status-slow' };
        for await (const message of opts.inputStream) void message;
      }
      const query = generate();
      return {
        [Symbol.asyncIterator]: () => query,
        async interrupt() {},
        async setModel() {},
        async setPermissionMode() {},
        async applyFlagSettings() {},
        async mcpServerStatus() {
          return statusGate;
        },
      };
    };
    const notifications: Array<{ kind: string; payload: unknown }> = [];
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    registry.create({ sessionId: 's-status-slow', cwd: '/x', model: 'm', env: {} });
    await registry.attach('s-status-slow', (kind, payload) => {
      notifications.push({ kind, payload });
    });
    await waitFor(() => notifications.some(
      (entry) => entry.kind === 'event' && (entry.payload as { seq: number }).seq === 1,
    ));
    expect(registry.list()[0]?.sdkSessionId).toBe('sdk-status-slow');
    resolveStatus?.([]);
  });

  it('attach with second client replaces first, notifies the old one', async () => {
    const { factory } = buildFakeFactory();
    const eventsA: Array<{ kind: string; payload: unknown }> = [];
    const eventsB: Array<{ kind: string; payload: unknown }> = [];
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: {} });
    const notifyA = vi.fn((kind: string, p: unknown): void => {
      eventsA.push({ kind, payload: p });
    });
    const notifyB = vi.fn((kind: string, p: unknown): void => {
      eventsB.push({ kind, payload: p });
    });
    await registry.attach('s1', notifyA);
    await waitFor(() => eventsA.length >= 1); // init event

    await registry.attach('s1', notifyB);
    // notifyA should have received a 'replaced' notification.
    expect(eventsA.some((e) => e.kind === 'replaced')).toBe(true);

    // Subsequent events go to B only.
    registry.sendMessage('s1', { type: 'user', text: 'x' });
    await waitFor(() => eventsB.length >= 2); // echo + result
    // A only sees init + replaced; B sees echo + result.
    const aEventKinds = eventsA.filter((e) => e.kind === 'event').length;
    const bEventKinds = eventsB.filter((e) => e.kind === 'event').length;
    expect(aEventKinds).toBe(1); // only the init
    expect(bEventKinds).toBeGreaterThanOrEqual(2);
  });

  it('close() interrupts query + ends input queue → generator exits → alive=false + closed notification', async () => {
    const { factory, controlCalls } = buildFakeFactory();
    const events: Array<{ kind: string; payload: unknown }> = [];
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: {} });
    await registry.attach('s1', (kind, p) => {
      events.push({ kind, payload: p });
    });
    await waitFor(() => events.length >= 1);

    await registry.close('s1');
    await waitFor(() => events.some((e) => e.kind === 'closed'));
    expect(controlCalls.some((c) => c.method === 'interrupt')).toBe(true);
    expect(registry.list()[0].alive).toBe(false);
  });

  it('kill() interrupts an alive query before ending input queue', async () => {
    const { factory, controlCalls } = buildFakeFactory();
    const events: Array<{ kind: string; payload: unknown }> = [];
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: {} });
    await registry.attach('s1', (kind, p) => {
      events.push({ kind, payload: p });
    });
    await waitFor(() => events.length >= 1);

    await registry.kill('s1');
    await waitFor(() => events.some((e) => e.kind === 'closed'));
    expect(controlCalls.some((c) => c.method === 'interrupt')).toBe(true);
  });

  it('SESSION_ALREADY_EXISTS thrown on duplicate create', () => {
    const { factory } = buildFakeFactory();
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: {} });
    expect(() => registry.create({ sessionId: 's1', cwd: '/y', model: 'm2', env: {} })).toThrow(
      /already exists/,
    );
  });

  it('SESSION_NOT_FOUND thrown on get of non-existent session', () => {
    const { factory } = buildFakeFactory();
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    expect(() => registry.get('nope')).toThrow(/not found/);
  });

});

describe('SessionRegistry getOAuthToken (subscription token refresh)', () => {
  /** 包一层捕获 factory 实际收到的 SdkQueryFactoryOptions。 */
  function captureFactory(): {
    factory: SdkQueryFactory;
    captured: SdkQueryFactoryOptions[];
  } {
    const { factory: base } = buildFakeFactory();
    const captured: SdkQueryFactoryOptions[] = [];
    return {
      factory: (opts) => {
        captured.push(opts);
        return base(opts);
      },
      captured,
    };
  }

  const OAUTH_ENV = { CLAUDE_CODE_OAUTH_TOKEN: 'tok-stale' };

  it('env 带订阅 token + onOAuthRefresh → SDK options 拿到 getOAuthToken,转发含 sessionId', async () => {
    const { factory, captured } = captureFactory();
    const forwarder = vi.fn(async () => ({ token: 'tok-fresh' }));
    const registry = new SessionRegistry({ sdkQueryFactory: factory, onOAuthRefresh: forwarder });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: { ...OAUTH_ENV } });
    await registry.attach('s1', () => undefined);

    expect(captured[0]?.getOAuthToken).toBeDefined();
    await expect(captured[0]!.getOAuthToken!()).resolves.toBe('tok-fresh');
    expect(forwarder).toHaveBeenCalledWith('s1', { sessionId: 's1', staleToken: 'tok-stale' });
  });

  it('AWB detached refresh: allowDetachedOAuthRefresh 无 attached client 仍转发并回写 env', async () => {
    const { factory, captured } = captureFactory();
    const env = { ...OAUTH_ENV };
    const forwarder = vi.fn(async () => ({ token: 'tok-fresh' }));
    const registry = new SessionRegistry({
      sdkQueryFactory: factory,
      onOAuthRefresh: forwarder,
      allowDetachedOAuthRefresh: true,
    });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env });

    await expect(captured[0]!.getOAuthToken!()).resolves.toBe('tok-fresh');
    expect(forwarder).toHaveBeenCalledWith('s1', { sessionId: 's1', staleToken: 'tok-stale' });
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok-fresh');
  });

  it('无 attached client → 不转发,直接 null', async () => {
    const { factory, captured } = captureFactory();
    const forwarder = vi.fn(async () => ({ token: 'tok-fresh' }));
    const registry = new SessionRegistry({ sdkQueryFactory: factory, onOAuthRefresh: forwarder });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: { ...OAUTH_ENV } });

    await expect(captured[0]!.getOAuthToken!()).resolves.toBeNull();
    expect(forwarder).not.toHaveBeenCalled();
  });

  it('转发抛错(旧 desktop UNKNOWN_METHOD / RPC 超时)→ null,不上抛', async () => {
    const { factory, captured } = captureFactory();
    const forwarder = vi.fn(async () => {
      throw new Error('UNKNOWN_METHOD');
    });
    const registry = new SessionRegistry({ sdkQueryFactory: factory, onOAuthRefresh: forwarder });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: { ...OAUTH_ENV } });
    await registry.attach('s1', () => undefined);

    await expect(captured[0]!.getOAuthToken!()).resolves.toBeNull();
  });

  it('env 不带订阅 token(网关 key 会话)→ 不接 getOAuthToken', () => {
    const { factory, captured } = captureFactory();
    const registry = new SessionRegistry({
      sdkQueryFactory: factory,
      onOAuthRefresh: vi.fn(async () => ({ token: null })),
    });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: { ANTHROPIC_API_KEY: 'gw' } });

    expect(captured[0]?.getOAuthToken).toBeUndefined();
  });

  it('registry 未配置 onOAuthRefresh → 不接 getOAuthToken', () => {
    const { factory, captured } = captureFactory();
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: { ...OAUTH_ENV } });

    expect(captured[0]?.getOAuthToken).toBeUndefined();
  });
});

describe('回连型 bundle 的坐标注入', () => {
  /** 捕获 factory 收到的 sdkOpts —— 注入结果只在这里可见。 */
  function buildCapturingFactory(): {
    factory: SdkQueryFactory;
    seen: SdkQueryFactoryOptions[];
  } {
    const seen: SdkQueryFactoryOptions[] = [];
    const { factory: inner } = buildFakeFactory();
    const factory: SdkQueryFactory = (opts) => {
      seen.push(opts);
      return inner(opts);
    };
    return { factory, seen };
  }

  const helperCfg = {
    kwork_issue: { type: 'stdio', command: 'node', args: ['/opt/awb/cc-mgr/kwork-helper.cjs'] },
    kwork_browser: {
      type: 'stdio',
      command: 'node',
      args: ['/opt/awb/cc-mgr/kwork-mcp-proxy.cjs', '--server', 'kwork_browser'],
    },
    kwork_computer: {
      type: 'stdio',
      command: 'node',
      args: ['/opt/awb/cc-mgr/kwork-mcp-proxy.cjs', '--server', 'kwork_computer'],
    },
    kwork_ssh: { type: 'stdio', command: 'node', args: ['/opt/awb/cc-mgr/kwork-ssh.cjs'] },
  };

  it('给 kwork_issue 注入 socket + sessionId,其它 server 原样透传', () => {
    const { factory, seen } = buildCapturingFactory();
    const registry = new SessionRegistry({
      sdkQueryFactory: factory,
      ccMgrSocketPath: '/run/awb/op-7.sock',
    });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: {}, mcpServers: { ...helperCfg } });

    const injected = seen[0]?.mcpServers as Record<string, { env?: Record<string, string> }>;
    expect(injected.kwork_issue.env).toMatchObject({
      CC_MGR_SOCK: '/run/awb/op-7.sock',
      CC_MGR_SESSION_ID: 's1',
    });
    // 显式给了 env 就不保证继承 —— 裸 `node` 少了 PATH 会 spawn 不到。
    expect(injected.kwork_issue.env?.PATH).toBe(process.env.PATH);
    // 能力型 bundle 与 helper 同待遇 —— 它们也要连回同一个 daemon socket。
    expect(injected.kwork_browser.env).toMatchObject({
      CC_MGR_SOCK: '/run/awb/op-7.sock',
      CC_MGR_SESSION_ID: 's1',
    });
    expect(injected.kwork_computer.env).toMatchObject({
      CC_MGR_SOCK: '/run/awb/op-7.sock',
      CC_MGR_SESSION_ID: 's1',
    });
    // 转发之外的 server 不该被碰。
    expect(injected.kwork_ssh).toEqual(helperCfg.kwork_ssh);
  });

  it('没有 socket 路径时整个摘掉回连型 bundle,而不是留一堆必然失败的工具', () => {
    const { factory, seen } = buildCapturingFactory();
    const registry = new SessionRegistry({ sdkQueryFactory: factory });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: {}, mcpServers: { ...helperCfg } });

    const injected = seen[0]?.mcpServers as Record<string, unknown>;
    expect(injected.kwork_issue).toBeUndefined();
    expect(injected.kwork_browser).toBeUndefined();
    expect(injected.kwork_computer).toBeUndefined();
    expect(injected.kwork_ssh).toBeDefined();
  });

  /**
   * 用户自定义的本机 MCP(例如 blender)不在 CALLBACK_MCP_SERVERS 这个写死的
   * 名单里,但只要调用形状是"用代理 bundle 起、带 --server",就该和内置能力
   * 同待遇 —— 这是让自定义本机 MCP 免发版就能用的关键行为。
   */
  it('自定义 MCP 名字(不在名单里)只要调用形状对,也能拿到回连坐标', () => {
    const { factory, seen } = buildCapturingFactory();
    const registry = new SessionRegistry({
      sdkQueryFactory: factory,
      ccMgrSocketPath: '/run/awb/op-7.sock',
    });
    registry.create({
      sessionId: 's1',
      cwd: '/x',
      model: 'm',
      env: {},
      mcpServers: {
        ...helperCfg,
        blender: {
          type: 'stdio',
          command: 'node',
          args: ['/opt/awb/cc-mgr/kwork-mcp-proxy.cjs', '--server', 'blender'],
        },
      },
    });

    const injected = seen[0]?.mcpServers as Record<string, { env?: Record<string, string> }>;
    expect(injected.blender.env).toMatchObject({
      CC_MGR_SOCK: '/run/awb/op-7.sock',
      CC_MGR_SESSION_ID: 's1',
    });
  });
});

describe('节点记忆 bundle 的坐标注入', () => {
  const memoryCfg = {
    kwork_memory: {
      type: 'stdio',
      command: 'node',
      args: ['--no-warnings', '/opt/awb/cc-mgr/kwork-memory.cjs', '--scope', 'ssh:awb:awb://ws'],
    },
  };

  function create(ccMgrSocketPath?: string): Record<string, { env?: Record<string, string> }> {
    const seen: SdkQueryFactoryOptions[] = [];
    const { factory: inner } = buildFakeFactory();
    const registry = new SessionRegistry({
      sdkQueryFactory: (opts) => {
        seen.push(opts);
        return inner(opts);
      },
      ...(ccMgrSocketPath ? { ccMgrSocketPath } : {}),
    });
    registry.create({ sessionId: 's1', cwd: '/x', model: 'm', env: {}, mcpServers: { ...memoryCfg } });
    return seen[0]?.mcpServers as Record<string, { env?: Record<string, string> }>;
  }

  it('有 socket 时注入回连坐标,session_search 才回得到桌面', () => {
    const injected = create('/run/awb/op-7.sock');
    expect(injected.kwork_memory.env).toMatchObject({
      CC_MGR_SOCK: '/run/awb/op-7.sock',
      CC_MGR_SESSION_ID: 's1',
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    });
  });

  it('没有 socket 时照常保留,记忆读写不依赖回连', () => {
    expect(create().kwork_memory).toEqual(memoryCfg.kwork_memory);
  });
});

/* ============================== helpers ============================== */

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 2000;
  const intervalMs = opts.intervalMs ?? 5;
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
