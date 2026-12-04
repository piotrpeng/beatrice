// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'codex',
    remoteHostId: null,
    sdkSessionId: null,
    fastMode: false,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
  })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
}));

vi.mock('@/lib/memorySettingsStore', () => ({
  getMakerMemoryEnabled: () => true,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string, images = [], files = []) =>
    JSON.stringify({ text, images, files }),
  ),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

// stopSession 会走 makerApiFor(...).input.stop —— 测试环境无 window.electronAPI,
// 整个 transport 层打桩(仅本文件用到的入口)。
// isRemoteSession 按 id 前缀判定,便于测「远程会话豁免折算」。
vi.mock('@/lib/makerTransport', () => ({
  makerApiFor: () => ({
    input: {
      stop: vi.fn(async () => ({ queue: [], paused: false })),
      clearSession: vi.fn(async () => ({ queue: [], paused: false })),
    },
    closeSession: vi.fn(async () => undefined),
  }),
  getSessionFor: vi.fn(async () => ({})),
  listMessagesFor: vi.fn(async () => []),
  aroundMessagesFor: vi.fn(async () => []),
  isRemoteSessionSticky: (sessionId: string) => sessionId.startsWith('remote-'),
  aroundMessagesByClientIdFor: vi.fn(async () => []),
  isRemoteSession: (sessionId: string) => sessionId.startsWith('remote-'),
}));

import type { ContextUsageData } from '@cindy/maker-core';
import {
  cancelRemoteOptimisticSendsForDataOwnerBoundary,
  reconcileSessionsAfterDataOwnerRollback,
  EMPTY_SESSION_STATE,
  handleStreamEvent,
  makerChatStore,
  WAKE_BRIDGE_RECONCILE_MS,
} from '@/lib/makerChatStore';
import type { SessionChatState } from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';
import { setDataOwnerGeneration, __testing as dataOwnerGenerationTesting } from '@/contexts/dataOwnerGeneration';

describe('makerChatStore agent task updates', () => {
  it('restores an agent task terminal state from persisted tool_use metadata', () => {
    const [mapped] = makerChatStore.__mapServerMessagesForTest([{
      id: 'row-1',
      clientId: 'tool-call-1',
      sessionId: 's1',
      role: 'tool_use',
      content: { toolUseId: 'toolu-1', toolName: 'Agent', input: { prompt: 'Inspect auth' } },
      toolUseId: 'toolu-1',
      agentMeta: { agentTaskStatus: 'failed' },
      createdAt: '2026-08-14T00:00:00.000Z',
    } satisfies Message]);

    expect(mapped).toMatchObject({
      toolUseId: 'toolu-1',
      toolName: 'Agent',
      agentTaskStatus: 'failed',
    });
  });

  it('preserves Pi as the task provider for explicit and source-derived updates', () => {
    const explicit = handleStreamEvent(
      { ...EMPTY_SESSION_STATE, messages: [], taskUpdates: new Map() },
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'pi',
        data: { provider: 'pi', taskId: 'pi-explicit', status: 'running' },
      } as CCAgentStreamEvent,
    );
    const derived = handleStreamEvent(
      explicit,
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'pi',
        data: { taskId: 'pi-derived', status: 'running' },
      } as CCAgentStreamEvent,
    );

    expect(derived.taskUpdates?.get('pi-explicit')?.provider).toBe('pi');
    expect(derived.taskUpdates?.get('pi-derived')?.provider).toBe('pi');
  });

  it('keeps taskId and parentToolUseId aliases synchronized when later updates only carry taskId', () => {
    const started = handleStreamEvent(
      { ...EMPTY_SESSION_STATE, messages: [], taskUpdates: new Map() },
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'claude-code',
        data: {
          provider: 'claude-code',
          taskId: 'task-1',
          parentToolUseId: 'toolu-1',
          status: 'running',
          title: 'Review auth flow',
        },
      } as CCAgentStreamEvent,
    );

    const completed = handleStreamEvent(
      started,
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'claude-code',
        data: {
          provider: 'claude-code',
          taskId: 'task-1',
          status: 'completed',
          summary: 'Auth flow looks correct',
        },
      } as CCAgentStreamEvent,
    );

    const byTask = completed.taskUpdates?.get('task-1');
    const byParent = completed.taskUpdates?.get('toolu-1');
    expect(byTask).toBe(byParent);
    expect(byTask).toMatchObject({
      taskId: 'task-1',
      parentToolUseId: 'toolu-1',
      status: 'completed',
      title: 'Review auth flow',
      summary: 'Auth flow looks correct',
    });
  });

  it('keeps the authoritative resolved model across task id aliasing and later progress updates', () => {
    const resolved = handleStreamEvent(
      { ...EMPTY_SESSION_STATE, messages: [], taskUpdates: new Map() },
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'claude-code',
        data: {
          provider: 'claude-code',
          taskId: 'agent-a',
          parentToolUseId: 'toolu-1',
          status: 'running',
          model: 'codex/gpt-5.6-sol',
        },
      } as CCAgentStreamEvent,
    );
    const started = handleStreamEvent(
      resolved,
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'claude-code',
        data: {
          provider: 'claude-code',
          taskId: 'task-1',
          parentToolUseId: 'toolu-1',
          status: 'running',
          title: 'Math quiz agent A',
        },
      } as CCAgentStreamEvent,
    );
    const completed = handleStreamEvent(
      started,
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'claude-code',
        data: {
          provider: 'claude-code',
          taskId: 'task-1',
          status: 'completed',
        },
      } as CCAgentStreamEvent,
    );

    expect(completed.taskUpdates?.get('toolu-1')).toMatchObject({
      taskId: 'task-1',
      status: 'completed',
      model: 'codex/gpt-5.6-sol',
      title: 'Math quiz agent A',
    });
  });

  it('clears a stale model when Codex aggregate evidence becomes ambiguous', () => {
    const resolved = handleStreamEvent(
      { ...EMPTY_SESSION_STATE, messages: [], taskUpdates: new Map() },
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'codex',
        data: {
          provider: 'codex',
          taskId: 'codex-task-1',
          status: 'running',
          model: 'codex/gpt-5.5',
        },
      } as CCAgentStreamEvent,
    );
    const cleared = handleStreamEvent(
      resolved,
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'codex',
        data: {
          provider: 'codex',
          taskId: 'codex-task-1',
          status: 'running',
          model: null,
        },
      } as CCAgentStreamEvent,
    );

    expect(cleared.taskUpdates?.get('codex-task-1')?.model).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 后台 subagent(local_agent / local_workflow)running 折算 + 唤醒桥接
// 背景:新版 claude 里 Task 默认后台跑,主 turn 先结束、subagent 完成后 SDK 经
// task_notification 自动开 wake turn。turn 间空窗里会话仍在工作,running 快照
// 不能熄灭、「已完成」通知不能提前发。
// ---------------------------------------------------------------------------

/** 构造 reducer 测试用的基础 state(带可写 taskUpdates)。 */
function baseState(overrides?: Partial<SessionChatState>): SessionChatState {
  return { ...EMPTY_SESSION_STATE, messages: [], taskUpdates: new Map(), ...overrides };
}

function taskEvent(
  data: Record<string, unknown>,
): CCAgentStreamEvent {
  return {
    sessionId: 's1',
    type: 'agent_task_update',
    source: 'claude-code',
    data: { provider: 'claude-code', ...data },
  } as CCAgentStreamEvent;
}

describe('pendingTaskWake (唤醒桥接标记)', () => {
  it('local_agent 在 turn 空窗内 completed → 置位;taskType 从 task_started 保留', () => {
    // task_started 带 taskType;终态事件(task_notification)不带——靠 merge 保留
    const started = handleStreamEvent(
      baseState(),
      taskEvent({ taskId: 'task-1', status: 'running', taskType: 'local_agent' }),
    );
    expect(started.pendingTaskWake).toBe(false);

    const completed = handleStreamEvent(
      started,
      taskEvent({ taskId: 'task-1', status: 'completed' }),
    );
    expect(completed.taskUpdates?.get('task-1')?.taskType).toBe('local_agent');
    expect(completed.pendingTaskWake).toBe(true);
  });

  it('failed 同样置位(SDK 对失败任务也会 wake)', () => {
    const started = handleStreamEvent(
      baseState(),
      taskEvent({ taskId: 'task-1', status: 'running', taskType: 'local_workflow' }),
    );
    const failed = handleStreamEvent(started, taskEvent({ taskId: 'task-1', status: 'failed' }));
    expect(failed.pendingTaskWake).toBe(true);
  });

  it('stopped(interrupt 杀掉)不置位——不会有 wake turn 跟进', () => {
    const started = handleStreamEvent(
      baseState(),
      taskEvent({ taskId: 'task-1', status: 'running', taskType: 'local_agent' }),
    );
    const stopped = handleStreamEvent(started, taskEvent({ taskId: 'task-1', status: 'stopped' }));
    expect(stopped.pendingTaskWake).toBe(false);
  });

  it('local_bash(后台 shell,可能长驻)不参与唤醒桥接', () => {
    const started = handleStreamEvent(
      baseState(),
      taskEvent({ taskId: 'bash-1', status: 'running', taskType: 'local_bash' }),
    );
    const completed = handleStreamEvent(started, taskEvent({ taskId: 'bash-1', status: 'completed' }));
    expect(completed.pendingTaskWake).toBe(false);
  });

  it('turn 还在跑时任务 completed 不置位(无空窗可桥)', () => {
    const running = baseState({
      agentStatus: { ...EMPTY_SESSION_STATE.agentStatus, isRunning: true },
    });
    const started = handleStreamEvent(
      running,
      taskEvent({ taskId: 'task-1', status: 'running', taskType: 'local_agent' }),
    );
    const completed = handleStreamEvent(started, taskEvent({ taskId: 'task-1', status: 'completed' }));
    expect(completed.pendingTaskWake).toBe(false);
  });

  it('缺失 taskType(白名单外)不置位——宁可少转不可多转', () => {
    const started = handleStreamEvent(baseState(), taskEvent({ taskId: 'task-1', status: 'running' }));
    const completed = handleStreamEvent(started, taskEvent({ taskId: 'task-1', status: 'completed' }));
    expect(completed.pendingTaskWake).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// workflowProgress(workflow 逐 agent 进度树):CLI 对纯心跳帧节流省略该字段 =
// 沿用上一帧;store 侧 merge 不得清树,入口必须防御收窄坏条目。
// ---------------------------------------------------------------------------

describe('agent_task_update workflowProgress', () => {
  it('第一帧带 workflowProgress、第二帧不带(节流)→ store 保留上一帧的树', () => {
    const first = handleStreamEvent(
      baseState(),
      taskEvent({
        taskId: 'wf-1',
        status: 'running',
        taskType: 'local_workflow',
        workflowProgress: [
          { type: 'workflow_phase', index: 0, title: 'Phase A' },
          { type: 'workflow_agent', index: 1, label: 'worker-a', state: 'progress' },
        ],
      }),
    );
    expect(first.taskUpdates?.get('wf-1')?.workflowProgress).toHaveLength(2);

    const second = handleStreamEvent(
      first,
      taskEvent({ taskId: 'wf-1', status: 'running', lastToolName: 'Bash' }),
    );
    const task = second.taskUpdates?.get('wf-1');
    expect(task?.lastToolName).toBe('Bash');
    expect(task?.workflowProgress).toEqual([
      { type: 'workflow_phase', index: 0, title: 'Phase A' },
      { type: 'workflow_agent', index: 1, label: 'worker-a', state: 'progress' },
    ]);
  });

  it('坏条目在入口被收窄:词表外 type / 非有限 index 丢弃,超长 lastToolSummary 截断', () => {
    const state = handleStreamEvent(
      baseState(),
      taskEvent({
        taskId: 'wf-2',
        status: 'running',
        taskType: 'local_workflow',
        workflowProgress: [
          null,
          { type: 'workflow_step', index: 0 },
          { type: 'workflow_agent', index: Number.NaN },
          { type: 'workflow_agent', index: 0, label: 'ok', lastToolSummary: 'S'.repeat(500) },
        ],
      }),
    );
    const entries = state.taskUpdates?.get('wf-2')?.workflowProgress;
    expect(entries).toHaveLength(1);
    expect(entries?.[0]).toMatchObject({ type: 'workflow_agent', index: 0, label: 'ok' });
    expect(entries?.[0]?.lastToolSummary).toHaveLength(160);
    expect(entries?.[0]?.lastToolSummary?.endsWith('…')).toBe(true);
  });
});

describe('makerChatStore context usage snapshots', () => {
  const cacheStats = {
    turn: { read: 90, create: 10, uncachedInput: 0, apiCalls: 1, hitRate: 0.9 },
    session: { read: 996, create: 4, uncachedInput: 0, apiCalls: 8, hitRate: 0.996 },
  };
  const usage: ContextUsageData = {
    categories: [{ name: 'Messages', tokens: 100_000, color: '#4da3ff' }],
    totalTokens: 100_000,
    maxTokens: 1_000_000,
    rawMaxTokens: 1_000_000,
    percentage: 10,
    gridRows: [],
    model: 'claude-opus-5[1m]',
    memoryFiles: [],
    mcpTools: [],
    agents: [],
    isAutoCompactEnabled: true,
    apiUsage: null,
    cacheStats,
  };
  const statusUpdate = (
    sessionId: string,
    extra: Partial<CCAgentStatusUpdate> = {},
  ): CCAgentStatusUpdate => ({
    sessionId,
    status: 'Generating...',
    tokenUsage: 12,
    costUsd: 0.1,
    contextTokens: 90_000,
    contextWindow: 1_000_000,
    isRunning: true,
    ...extra,
  });

  it('接收新 revision 快照并拒绝旧快照覆盖', () => {
    const sid = `context-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyContextUsageForTest(sid, {
        revision: 2,
        updatedAt: '2026-08-17T00:00:02.000Z',
        usage,
      });
      makerChatStore.__applyContextUsageForTest(sid, {
        revision: 1,
        updatedAt: '2026-08-17T00:00:01.000Z',
        usage: { ...usage, totalTokens: 1 },
      });

      const status = makerChatStore.getSnapshot(sid).agentStatus;
      expect(status.contextTokens).toBe(100_000);
      expect(status.contextWindow).toBe(1_000_000);
      expect(status.contextUsage).toBe(usage);
      expect(status.cacheStats).toEqual(cacheStats);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('daemon 重启后接受更新时刻更晚的低 revision 快照', () => {
    const sid = `context-restart-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyContextUsageForTest(sid, {
        revision: 9,
        updatedAt: '2026-08-17T00:00:01.000Z',
        usage,
      });
      const restartedUsage = { ...usage, totalTokens: 120_000 };
      makerChatStore.__applyContextUsageForTest(sid, {
        revision: 1,
        updatedAt: '2026-08-17T00:00:02.000Z',
        usage: restartedUsage,
      });

      const state = makerChatStore.getSnapshot(sid);
      expect(state.contextUsageRevision).toBe(1);
      expect(state.contextUsageUpdatedAt).toBe('2026-08-17T00:00:02.000Z');
      expect(state.agentStatus.contextUsage).toBe(restartedUsage);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('普通 status 缺省 cacheStats 时保留，null 时清除', () => {
    const sid = `cache-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyContextUsageForTest(sid, {
        revision: 1,
        updatedAt: '2026-08-17T00:00:01.000Z',
        usage,
      });
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid));
      expect(makerChatStore.getSnapshot(sid).agentStatus.cacheStats).toEqual(cacheStats);
      expect(makerChatStore.getSnapshot(sid).agentStatus.contextUsage).toBe(usage);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, { cacheStats: null }));
      expect(makerChatStore.getSnapshot(sid).agentStatus.cacheStats).toBeNull();
      expect(makerChatStore.getSnapshot(sid).agentStatus.contextUsage).toBe(usage);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });
});

describe('getRunningSnapshot 后台 subagent 折算(真 store)', () => {
  const statusUpdate = (
    sessionId: string,
    isRunning: boolean,
    status = isRunning ? 'Generating...' : 'Done',
  ): CCAgentStatusUpdate => ({
    sessionId,
    status,
    tokenUsage: 0,
    costUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    isRunning,
  });

  const applyTask = (sessionId: string, data: Record<string, unknown>): void => {
    makerChatStore.__applyStreamEventForTest(sessionId, {
      sessionId,
      type: 'agent_task_update',
      source: 'claude-code',
      data: { provider: 'claude-code', ...data },
    } as CCAgentStreamEvent);
  };

  /**
   * running→stopped 的 transition 条目由 store 调度的 macrotask 显式清除
   * (getter 纯化后读取不再消费,见 getRunningSnapshot 注释)——等一拍让清除落地。
   */
  const flushStopTransition = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 1));

  it('主 turn 结束但 subagent 还在跑 → 快照保持 running;完成→桥接→wake turn→最终 Done 才转 stopped', async () => {
    const sid = `wake-${Math.random().toString(36).slice(2, 8)}`;
    try {
      // turn start + subagent 启动
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      // 主 turn 结束 —— 修复点:subagent 仍在跑,快照必须还是 running
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      // subagent 完成 —— 唤醒桥接撑住空窗,不闪 running→stopped
      applyTask(sid, { taskId: 't1', status: 'completed' });
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      // wake turn 启动(message_start 推 isRunning:true)→ 桥接清除,继续 running
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      // wake turn 结束,无 running 任务 → transition(isRunning:false)投递一个
      // 窗口(重复读取不消费),调度清除落地后条目消失
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      const transition = makerChatStore.getRunningSnapshot().get(sid);
      expect(transition?.isRunning).toBe(false);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(false);
      await flushStopTransition();
      expect(makerChatStore.getRunningSnapshot().has(sid)).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });





  it('唤醒桥接超时对账:wake turn 永不启动时清桥接收口,不再永久转圈', async () => {
    // 2026-08-18 事故形态:后台子 agent 在主 turn 运行中完成,上游 CLI 把
    // task-notification 当 mid-turn 附件消费 —— 主轮 Done 后桥接(pendingTaskWake)
    // 死等一个永远不会来的 isRunning:true,sidebar 永久转圈。修复:桥接挂起时起
    // 对账定时器,宽限期内无 wake turn 启动即清空桥接,让 running 快照收敛为事实
    // (任务卡早已显示终态,不丢信息)。
    const sid = `wake-reconcile-${Math.random().toString(36).slice(2, 8)}`;
    vi.useFakeTimers();
    try {
      // turn start + 子任务启动 + 主轮 Done(子任务仍在跑)
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Done'));

      // 空窗内子任务终态 → 桥接置位,撑住 running 快照等 wake turn —— 此刻起对账表
      applyTask(sid, { taskId: 't1', status: 'completed' });
      const afterMainDone = makerChatStore.getSnapshot(sid);
      expect(afterMainDone.pendingTaskWake).toBe(true);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      // 宽限期内(差 1ms):桥接必须仍在,不得提前收口
      await vi.advanceTimersByTimeAsync(WAKE_BRIDGE_RECONCILE_MS - 1);
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(true);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      // 越过宽限且无 wake turn 启动 → 桥接清空,running 快照收敛
      await vi.advanceTimersByTimeAsync(2_000);
      const afterReconcile = makerChatStore.getSnapshot(sid);
      expect(afterReconcile.pendingTaskWake).toBe(false);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning ?? false).toBe(false);
    } finally {
      // 恢复真实时钟前先冲掉 fake 定时器:getRunningSnapshot 的 transition 清理是
      // setTimeout(0) + 模块级 _stopTransitionClearScheduled 标志,不冲掉会把标志
      // 留在 true,泄漏到后续真实时钟用例(transition 永不清除)。
      await vi.advanceTimersByTimeAsync(10).catch(() => undefined);
      vi.useRealTimers();
      makerChatStore.purgeSession(sid);
    }
  });

  it('唤醒桥接超时对账:宽限期内 wake turn 启动 → 定时器解除,不误伤健康路径', async () => {
    const sid = `wake-reconcile-ok-${Math.random().toString(36).slice(2, 8)}`;
    vi.useFakeTimers();
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Done'));
      applyTask(sid, { taskId: 't1', status: 'completed' });
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(true);

      // 宽限期内 wake turn 启动(isRunning:true)→ 桥接正常消费、定时器解除
      await vi.advanceTimersByTimeAsync(5_000);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(false);

      // 再快进远超宽限:不得出现「事后清算」打断仍在跑的 wake turn
      await vi.advanceTimersByTimeAsync(WAKE_BRIDGE_RECONCILE_MS * 2);
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(false);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);
    } finally {
      await vi.advanceTimersByTimeAsync(10).catch(() => undefined);
      vi.useRealTimers();
      makerChatStore.purgeSession(sid);
    }
  });



  it('local_bash 后台任务不折算:主 turn 结束即 stopped(dev server 不永转)', async () => {
    const sid = `bash-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 'b1', status: 'running', taskType: 'local_bash' });
      // 快照订阅方在 running 期间取过一次(真实使用中每次 emit 都会取)——
      // transition 条目依赖上一代快照里存在 running 记录。
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      const transition = makerChatStore.getRunningSnapshot().get(sid);
      expect(transition?.isRunning).toBe(false);
      await flushStopTransition();
      expect(makerChatStore.getRunningSnapshot().has(sid)).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('stopSession 把 wake 型 running 任务标 stopped、快照回落;非 wake 任务(bash)不动', async () => {
    const sid = `stop-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      applyTask(sid, { taskId: 'b1', status: 'running', taskType: 'local_bash' });
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      makerChatStore.stopSession(sid);
      const transition = makerChatStore.getRunningSnapshot().get(sid);
      expect(transition?.isRunning).toBe(false);
      await flushStopTransition();
      expect(makerChatStore.getRunningSnapshot().has(sid)).toBe(false);
      // scope='wake':subagent 收口、后台 bash(interrupt 杀不掉的长驻进程)不动
      const tasks = makerChatStore.getSnapshot(sid).taskUpdates;
      expect(tasks?.get('t1')?.status).toBe('stopped');
      expect(tasks?.get('b1')?.status).toBe('running');
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('远程(device-link)会话豁免折算:主 turn 结束即 stopped,不受后台任务影响', async () => {
    // review P1:远程 mirror 事件有设计内丢失窗口且 taskUpdates 不在 reconcile
    // 对账内,终态丢失会永久转圈——远程侧保持修复前行为换确定性。
    const sid = `remote-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      const transition = makerChatStore.getRunningSnapshot().get(sid);
      expect(transition?.isRunning).toBe(false);
      await flushStopTransition();
      expect(makerChatStore.getRunningSnapshot().has(sid)).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('远程会话的后台任务残留在离开五分钟后仍按旧兜底清空,本机会话不受影响', () => {
    vi.useFakeTimers();
    const remote = `remote-heal-${Math.random().toString(36).slice(2, 8)}`;
    const local = `local-heal-${Math.random().toString(36).slice(2, 8)}`;
    try {
      for (const sid of [remote, local]) {
        makerChatStore.enterView(sid)();
        applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
        makerChatStore.insertSystemCard(sid, 'status', { label: sid });
      }
      vi.advanceTimersByTime(4 * 60_000 + 30_000);
      expect(makerChatStore.getSnapshot(remote).taskUpdates?.size).toBeGreaterThan(0);
      vi.advanceTimersByTime(60_000);
      // 终态事件丢失时的唯一自愈:清窗口连带 taskUpdates,重开时从历史重建。
      expect(makerChatStore.getSnapshot(remote).taskUpdates?.size ?? 0).toBe(0);
      expect(makerChatStore.getSnapshot(remote).messages).toHaveLength(0);
      // 本机会话的后台任务算 busy,不被清。
      expect(makerChatStore.getSnapshot(local).messages).toHaveLength(1);
      expect(makerChatStore.getSnapshot(local).taskUpdates?.get('t1')?.status).toBe('running');
    } finally {
      makerChatStore.purgeSession(remote);
      makerChatStore.purgeSession(local);
      vi.useRealTimers();
    }
  });

  it('AWB 会话带 remoteHostId 仍按本机会话处理:后台任务在跑时离开五分钟不清空', () => {
    vi.useFakeTimers();
    const awb = `awb-heal-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.setSessionRuntime(awb, { remoteHostId: 'awb' });
      makerChatStore.enterView(awb)();
      applyTask(awb, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      makerChatStore.insertSystemCard(awb, 'status', { label: awb });
      vi.advanceTimersByTime(6 * 60_000);
      expect(makerChatStore.getSnapshot(awb).messages).toHaveLength(1);
      expect(makerChatStore.getSnapshot(awb).taskUpdates?.get('t1')?.status).toBe('running');
    } finally {
      makerChatStore.purgeSession(awb);
      vi.useRealTimers();
    }
  });

  it('codex 会话的 agent_task_update 不参与折算(provider gate)', async () => {
    const sid = `codex-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      makerChatStore.__applyStreamEventForTest(sid, {
        sessionId: sid,
        type: 'agent_task_update',
        source: 'codex',
        data: { provider: 'codex', taskId: 'c1', status: 'running', taskType: 'local_agent' },
      } as CCAgentStreamEvent);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      const transition = makerChatStore.getRunningSnapshot().get(sid);
      expect(transition?.isRunning).toBe(false);
      await flushStopTransition();
      expect(makerChatStore.getRunningSnapshot().has(sid)).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('契约:两次 notify 之间连续读取返回同一引用,transition 不被读取消费', async () => {
    const sid = `contract-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      const running1 = makerChatStore.getRunningSnapshot();
      const running2 = makerChatStore.getRunningSnapshot();
      expect(running2).toBe(running1); // 无 mutation → 同一引用

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      const gen1 = makerChatStore.getRunningSnapshot();
      const gen2 = makerChatStore.getRunningSnapshot();
      const gen3 = makerChatStore.getRunningSnapshot();
      // useSyncExternalStore 契约:transition 投递窗口内引用稳定、内容不变,
      // 读取绝不消费(旧实现第二次读就删条目,触发 React getSnapshot 警告)。
      expect(gen2).toBe(gen1);
      expect(gen3).toBe(gen1);
      expect(gen1.get(sid)?.isRunning).toBe(false);

      // 显式清除(store 调度的 macrotask)落地后条目消失,之后继续引用稳定。
      await flushStopTransition();
      const cleared1 = makerChatStore.getRunningSnapshot();
      const cleared2 = makerChatStore.getRunningSnapshot();
      expect(cleared1.has(sid)).toBe(false);
      expect(cleared2).toBe(cleared1);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('seedBackgroundTaskSnapshots 只补未见过的任务,绝不复活已终态条目', () => {
    const sid = `seed-${Math.random().toString(36).slice(2, 8)}`;
    try {
      // b1 已经走完整生命周期(running → completed),快照(可能落后)仍报 running。
      applyTask(sid, { taskId: 'b1', status: 'running', taskType: 'local_bash' });
      applyTask(sid, { taskId: 'b1', status: 'completed' });

      makerChatStore.seedBackgroundTaskSnapshots(sid, [
        { taskId: 'b1', taskType: 'local_bash', title: 'stale snapshot' },
        { taskId: 'b2', taskType: 'local_bash', toolUseId: 'tu-b2', title: 'pnpm test:unit' },
      ]);

      const tasks = makerChatStore.getSnapshot(sid).taskUpdates;
      // 已存在的 b1 不被快照的 running 复活
      expect(tasks?.get('b1')?.status).toBe('completed');
      // 未见过的 b2 补进来,taskId / toolUseId 双 key 命中
      expect(tasks?.get('b2')?.status).toBe('running');
      expect(tasks?.get('b2')?.taskType).toBe('local_bash');
      expect(tasks?.get('b2')?.title).toBe('pnpm test:unit');
      expect(tasks?.get('tu-b2')?.taskId).toBe('b2');
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('seedBackgroundTaskSnapshots 按 toolUseId 命中已存在条目时同样跳过', () => {
    const sid = `seed2-${Math.random().toString(36).slice(2, 8)}`;
    try {
      applyTask(sid, {
        taskId: 'b1',
        parentToolUseId: 'tu-b1',
        status: 'stopped',
        taskType: 'local_bash',
      });
      makerChatStore.seedBackgroundTaskSnapshots(sid, [
        { taskId: 'b1-renamed', toolUseId: 'tu-b1', taskType: 'local_bash' },
      ]);
      const tasks = makerChatStore.getSnapshot(sid).taskUpdates;
      expect(tasks?.get('tu-b1')?.status).toBe('stopped');
      expect(tasks?.has('b1-renamed')).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('account teardown reuses the Stop/closed finalizer and does not revive on A→B→A', () => {
    const sid = `account-boundary-${Math.random().toString(36).slice(2, 8)}`;
    const remoteSid = 'remote-account-boundary-' + Math.random().toString(36).slice(2, 8);
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      const autoResume = {
        clientId: 'auto-resume-owner-finalize',
        text: '',
        persistedContent: '',
        model: 'model',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '',
        autoResume: true,
        chatMessage: { clientId: 'auto-resume-owner-finalize', role: 'user' as const, content: '' },
        createOpts: { agentKind: 'codex' as const, workingDir: '', model: 'model' },
      };
      const queuedByUser = {
        ...autoResume,
        clientId: 'user-queued-owner-finalize',
        autoResume: false,
        chatMessage: { clientId: 'user-queued-owner-finalize', role: 'user' as const, content: '' },
      };
      makerChatStore.__applyInputProjectionForTest({
        sessionId: sid,
        pendingQueue: [autoResume, queuedByUser],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        error: null,
        recovery: null,
        errorRetryText: null,
        credentialSwitchWait: null,
        continuationInFlightClientId: 'manual-continuation',
        continuationTurnClientId: 'manual-continuation-turn',
      });
      makerChatStore.__applyStatusUpdateForTest(remoteSid, statusUpdate(remoteSid, true));
      applyTask(remoteSid, { taskId: 'remote-t1', status: 'running', taskType: 'local_agent' });
      expect(makerChatStore.getSnapshot(sid).agentStatus.startedAt).toBeTruthy();

      // AuthContext invokes this synchronously when the outgoing owner enters
      // teardown; the old stamped status=closed push is no longer required.
      setDataOwnerGeneration(null, 2);
      cancelRemoteOptimisticSendsForDataOwnerBoundary({ finalizeSessions: false });
      let state = makerChatStore.getSnapshot(sid);
      // A rejected switch restores A, so the pre-commit invalidation must not
      // stop the task that still belongs to the active account.
      expect(state.agentStatus.isRunning).toBe(true);
      expect(state.agentStatus.startedAt).toBeTruthy();
      expect(makerChatStore.getSnapshot(remoteSid).agentStatus.isRunning).toBe(true);
      setDataOwnerGeneration('account-a', 3);

      // A successful A→B commit finalizes the old owner exactly once.
      setDataOwnerGeneration(null, 4);
      cancelRemoteOptimisticSendsForDataOwnerBoundary({ finalizeSessions: false });
      setDataOwnerGeneration('account-b', 5);
      cancelRemoteOptimisticSendsForDataOwnerBoundary();
      state = makerChatStore.getSnapshot(sid);
      expect(state.agentStatus.isRunning).toBe(false);
      expect(state.agentStatus.startedAt).toBeNull();
      expect(state.taskUpdates?.get('t1')?.status).toBe('stopped');
      expect(state.pendingQueue.map((item) => item.clientId)).toEqual([
        'user-queued-owner-finalize',
      ]);
      expect(state.continuationInFlightClientId).toBeNull();
      expect(state.continuationTurnClientId).toBeNull();
      expect(state.continuationInFlightProjectionCapability).toBe('unknown');
      expect(makerChatStore.getSnapshot(remoteSid).agentStatus.isRunning).toBe(true);

      // Re-entering account A must observe the stopped snapshot, with no
      // automatic continuation caused by the boundary cleanup.
      setDataOwnerGeneration(null, 6);
      cancelRemoteOptimisticSendsForDataOwnerBoundary({ finalizeSessions: false });
      setDataOwnerGeneration('account-a', 7);
      state = makerChatStore.getSnapshot(sid);
      expect(state.agentStatus.isRunning).toBe(false);
      expect(state.agentStatus.startedAt).toBeNull();
    } finally {
      makerChatStore.purgeSession(sid);
      makerChatStore.purgeSession(remoteSid);
      dataOwnerGenerationTesting.reset();
    }
  });

  it('rollback reconciliation finalizes only sessions absent from Main after teardown', async () => {
    const sid = 'rollback-reconcile-' + Math.random().toString(36).slice(2, 8);
    const remoteSid = 'remote-rollback-reconcile-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    const previousElectronApi = previousWindow?.electronAPI;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      makerChatStore.__applyStatusUpdateForTest(remoteSid, statusUpdate(remoteSid, true));
      applyTask(remoteSid, { taskId: 'remote-t1', status: 'running', taskType: 'local_agent' });
      let resolveListActive!: (value: unknown[]) => void;
      let listActiveCalls = 0;
      const listActive = vi.fn(() => {
        listActiveCalls += 1;
        return listActiveCalls === 1
          ? new Promise<unknown[]>((resolve) => { resolveListActive = resolve; })
          : Promise.resolve([]);
      });
      globalWindow.window = {
        electronAPI: { maker: { listActive } },
      } as typeof globalWindow.window;

      const reconciliation = reconcileSessionsAfterDataOwnerRollback();
      await Promise.resolve();
      // An unrelated renderer update replaces the state object while Main is
      // being queried; it must not hide the still-eligible rollback candidate.
      makerChatStore.setContextWindow(sid, 1234);
      resolveListActive([]);
      await reconciliation;
      expect(makerChatStore.getSnapshot(sid).agentStatus.isRunning).toBe(false);
      expect(makerChatStore.getSnapshot(sid).taskUpdates?.get('t1')?.status).toBe('stopped');
      expect(makerChatStore.getSnapshot(remoteSid).agentStatus.isRunning).toBe(true);
    } finally {
      makerChatStore.purgeSession(sid);
      makerChatStore.purgeSession(remoteSid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('session closed 兜底(finalizeStuckRemoteTurn → forceFinalize):running 任务全收口、桥接清零', () => {
    const sid = `remote-closed-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      applyTask(sid, { taskId: 'b1', status: 'running', taskType: 'local_bash' });

      makerChatStore.finalizeStuckRemoteTurn(sid);
      const state = makerChatStore.getSnapshot(sid);
      // scope='all':closed 后事件流已断,所有 running 任务(含 bash)都收口
      expect(state.taskUpdates?.get('t1')?.status).toBe('stopped');
      expect(state.taskUpdates?.get('b1')?.status).toBe('stopped');
      expect(state.pendingTaskWake).toBe(false);
      expect(state.agentStatus.isRunning).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('rollback reconciliation preserves local wake work on an idle Main session', async () => {
    const sid = 'rollback-idle-wake-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 'wake-1', status: 'running', taskType: 'local_agent' });
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      expect(makerChatStore.getSnapshot(sid).agentStatus.isRunning).toBe(false);

      globalWindow.window = {
        electronAPI: {
          maker: {
            listActive: vi.fn(async () => [
              { sessionId: sid, agentKind: 'codex', isTurnRunning: false },
            ]),
          },
        },
      } as typeof globalWindow.window;

      await reconcileSessionsAfterDataOwnerRollback();
      const state = makerChatStore.getSnapshot(sid);
      expect(state.agentStatus.isRunning).toBe(false);
      expect(state.taskUpdates?.get('wake-1')?.status).toBe('running');
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('rollback reconciliation preserves non-wake background work on an idle Main session', async () => {
    const sid = 'rollback-idle-bash-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 'bash-1', status: 'running', taskType: 'local_bash' });
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));

      globalWindow.window = {
        electronAPI: {
          maker: {
            listActive: vi.fn(async () => [
              { sessionId: sid, agentKind: 'codex', isTurnRunning: false },
            ]),
          },
        },
      } as typeof globalWindow.window;

      await reconcileSessionsAfterDataOwnerRollback();
      expect(makerChatStore.getSnapshot(sid).taskUpdates?.get('bash-1')?.status).toBe('running');
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('rollback reconciliation preserves an automatic-resume item during backoff', async () => {
    const sid = 'rollback-auto-resume-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      const clientId = 'auto-resume-backoff';
      const queuedAutoResume = {
        clientId,
        text: '',
        persistedContent: '',
        model: 'model',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '',
        autoResume: true,
        chatMessage: { clientId, role: 'user' as const, content: '' },
        createOpts: { agentKind: 'codex' as const, workingDir: '', model: 'model' },
      };
      makerChatStore.__applyInputProjectionForTest({
        sessionId: sid,
        pendingQueue: [queuedAutoResume],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        error: null,
        recovery: null,
        errorRetryText: null,
        credentialSwitchWait: null,
      });

      globalWindow.window = {
        electronAPI: {
          maker: {
            listActive: vi.fn(async () => [
              { sessionId: sid, agentKind: 'codex', isTurnRunning: false },
            ]),
          },
        },
      } as typeof globalWindow.window;

      await reconcileSessionsAfterDataOwnerRollback();
      const state = makerChatStore.getSnapshot(sid);
      expect(state.pendingQueue.some((item) => item.clientId === clientId)).toBe(true);
      expect(state.agentStatus.isRunning).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('owner finalization clears a queued input recovery marker', async () => {
    const sid = 'rollback-queued-recovery-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyInputProjectionForTest({
        sessionId: sid,
        pendingQueue: [],
        steeringQueueClientIds: [],
        queuePaused: true,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        error: null,
        recovery: { kind: 'queue-head', clientId: 'recovery-1' },
        errorRetryText: null,
        credentialSwitchWait: null,
      });

      globalWindow.window = {
        electronAPI: {
          maker: {
            listActive: vi.fn(async () => [
              { sessionId: sid, agentKind: 'codex', isTurnRunning: false },
            ]),
          },
        },
      } as typeof globalWindow.window;

      await reconcileSessionsAfterDataOwnerRollback();
      expect(makerChatStore.getSnapshot(sid).inputRecovery).toBeNull();
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('does not finalize a replacement session created while Main is queried', async () => {
    const sid = 'rollback-replaced-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      let resolveListActive!: (value: unknown[]) => void;
      globalWindow.window = {
        electronAPI: {
          maker: {
            listActive: vi.fn(
              () => new Promise<unknown[]>((resolve) => { resolveListActive = resolve; }),
            ),
          },
        },
      } as typeof globalWindow.window;

      const reconciliation = reconcileSessionsAfterDataOwnerRollback();
      await Promise.resolve();
      makerChatStore.purgeSession(sid);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      resolveListActive([]);
      await reconciliation;

      const replacement = makerChatStore.getSnapshot(sid);
      expect(replacement.agentStatus.isRunning).toBe(false);
      expect(replacement.taskUpdates?.size ?? 0).toBe(0);
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('rechecks Main before finalizing a same-session replacement turn', async () => {
    const sid = 'rollback-same-session-replaced-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      let resolveFirst!: (value: unknown[]) => void;
      let listActiveCalls = 0;
      const listActive = vi.fn(() => {
        listActiveCalls += 1;
        if (listActiveCalls === 1) {
          return new Promise<unknown[]>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve([{ sessionId: sid, agentKind: 'codex', isTurnRunning: true }]);
      });
      globalWindow.window = {
        electronAPI: { maker: { listActive } },
      } as typeof globalWindow.window;

      const reconciliation = reconcileSessionsAfterDataOwnerRollback();
      await Promise.resolve();
      resolveFirst([]);
      await reconciliation;

      expect(listActive).toHaveBeenCalledTimes(2);
      expect(makerChatStore.getSnapshot(sid).agentStatus.isRunning).toBe(true);
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('rechecks Main when the first snapshot is idle', async () => {
    const sid = 'rollback-idle-replaced-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      let listActiveCalls = 0;
      const listActive = vi.fn(() => {
        listActiveCalls += 1;
        return listActiveCalls === 1
          ? Promise.resolve([{ sessionId: sid, agentKind: 'codex', isTurnRunning: false }])
          : Promise.resolve([{ sessionId: sid, agentKind: 'codex', isTurnRunning: true }]);
      });
      globalWindow.window = {
        electronAPI: { maker: { listActive } },
      } as typeof globalWindow.window;

      await reconcileSessionsAfterDataOwnerRollback();

      expect(listActive).toHaveBeenCalledTimes(2);
      expect(makerChatStore.getSnapshot(sid).agentStatus.isRunning).toBe(true);
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('preserves idle background work found by the second Main reconciliation read', async () => {
    const sid = 'rollback-second-read-idle-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, {
        taskId: 'second-read-background',
        status: 'running',
        taskType: 'local_bash',
      });
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      let resolveFirst!: (value: unknown[]) => void;
      let listActiveCalls = 0;
      const listActive = vi.fn(() => {
        listActiveCalls += 1;
        if (listActiveCalls === 1) {
          return new Promise<unknown[]>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve([
          { sessionId: sid, agentKind: 'codex', isTurnRunning: false },
        ]);
      });
      globalWindow.window = {
        electronAPI: { maker: { listActive } },
      } as typeof globalWindow.window;

      const reconciliation = reconcileSessionsAfterDataOwnerRollback();
      await Promise.resolve();
      resolveFirst([]);
      await reconciliation;

      expect(listActive).toHaveBeenCalledTimes(2);
      expect(
        makerChatStore.getSnapshot(sid).taskUpdates?.get('second-read-background')?.status,
      ).toBe('running');
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });
});
