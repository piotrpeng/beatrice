// Modified by the Kwork project.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rows: [] as Array<{
    agentKind: string | null;
    status: string | null;
    source: string | null;
    remoteHostId: string | null;
    providerId: string | null;
    workingDir: string | null;
    updatedAt: number;
    activeTurnStartedAt: number | null;
    lastTurnEndedAt: number | null;
  }>,
  dbReads: 0,
  beforeDispatchCalls: 0,
  providers: [{ id: 'provider-1' }],
  resolvedProviderId: 'provider-1',
  afterDispatch: null as null | (() => void),
  owner: 'owner-a:1',
  boundaryPending: false,
  /** 非空时模拟 AWB 链路：不走 beforeDispatch，按队列依次返回 one-shot 结果。 */
  awbResults: [] as Array<{ status: string; title?: string; transient?: true }>,
  awbCalls: 0,
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.owner,
  isAppSessionBoundaryPending: () => h.boundaryPending,
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../i18n.js', () => ({
  getResolvedMainLocale: () => 'zh-CN',
}));

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              const row = h.rows[Math.min(h.dbReads, h.rows.length - 1)];
              h.dbReads += 1;
              return row ? [row] : [];
            },
          }),
        }),
      }),
    },
  }),
}));

vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({
    listProviders: async () => h.providers,
  }),
}));

vi.mock('@cindy/model-providers', () => ({
  connectedProvidersForAgent: (providers: unknown[]) => providers,
  nativeDefaultSourceId: () => 'provider-1',
}));

vi.mock('../../maker-host/title-one-shot.js', () => ({
  buildTitleTarget: (providerId: string) =>
    providerId === 'provider-1' || providerId === 'xd' ? { providerId } : null,
  generateTitleViaProviderResult: async (
    request: { sessionId: string; agentKind: string },
    deps: {
      beforeDispatch?: (input: {
        sessionId: string;
        agentKind: string;
        providerId: string;
      }) => Promise<boolean>;
    },
  ) => {
    if (h.awbResults.length > 0) {
      h.awbCalls += 1;
      const result = h.awbResults.shift()!;
      h.afterDispatch?.();
      return result;
    }
    h.beforeDispatchCalls += 1;
    const allowed = await deps.beforeDispatch?.({
      sessionId: request.sessionId,
      agentKind: request.agentKind,
      providerId: h.resolvedProviderId,
    });
    if (allowed) h.afterDispatch?.();
    return allowed ? { status: 'ok', title: '继续补测试' } : { status: 'aborted', title: null };
  },
}));

import { generatePromptPrediction } from '../promptPrediction.js';
import {
  notePromptPredictionSessionCancelled,
  notePromptPredictionSessionStopped,
  resetPromptPredictionStopLedgerForTests,
} from '../promptPredictionStopLedger.js';

const VALID_ROW = {
  agentKind: 'cc',
  status: 'active',
  source: null,
  remoteHostId: null,
  providerId: 'provider-1',
  workingDir: 'E:\\project',
  updatedAt: 10,
  activeTurnStartedAt: 100,
  lastTurnEndedAt: 200,
};

function predict(): Promise<string | null> {
  return generatePromptPrediction({
    sessionId: 'session-1',
    agentKind: 'claude-code',
    messages: [
      { role: 'user', content: '实现这个功能' },
      { role: 'assistant', content: '已经完成实现' },
    ],
    workingDir: 'E:\\project',
    materialDrainUpdatedAt: 10,
    completionRevision: 200,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.dbReads = 0;
  h.beforeDispatchCalls = 0;
  h.providers = [{ id: 'provider-1' }];
  h.resolvedProviderId = 'provider-1';
  h.afterDispatch = null;
  h.rows = [{ ...VALID_ROW }, { ...VALID_ROW }];
  h.owner = 'owner-a:1';
  h.boundaryPending = false;
  h.awbResults = [];
  h.awbCalls = 0;
  resetPromptPredictionStopLedgerForTests();
});

describe('AWB 链路临时失败补试一次', () => {
  const transient = { status: 'failed', transient: true as const };
  const ok = { status: 'ok', title: '继续补测试' };

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('临时失败后在同一请求中补试一次并返回推荐', async () => {
    h.awbResults = [transient, ok];
    const pending = predict();
    await vi.advanceTimersByTimeAsync(1_499);
    expect(h.awbCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe('继续补测试');
    expect(h.awbCalls).toBe(2);
  });

  it('连续临时失败最多补试一次，不无限重试', async () => {
    h.awbResults = [transient, transient, ok];
    const pending = predict();
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBeNull();
    expect(h.awbCalls).toBe(2);
  });

  it('明确失败(鉴权、无模型、输出不合格)不触发重复付费', async () => {
    h.awbResults = [{ status: 'failed' }, ok];
    const pending = predict();
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBeNull();
    expect(h.awbCalls).toBe(1);
  });

  it.each(['stop', 'new-turn', 'deleted', 'owner', 'boundary', 'disabled'])(
    '重试等待期间发生 %s 时不会派发旧请求',
    async (change) => {
      h.awbResults = [transient, ok];
      h.rows = [{ ...VALID_ROW }];
      const pending = predict();
      await vi.advanceTimersByTimeAsync(1);
      if (change === 'stop') notePromptPredictionSessionStopped('session-1');
      if (change === 'new-turn') h.rows = [{ ...VALID_ROW, activeTurnStartedAt: 300 }];
      if (change === 'deleted') h.rows = [{ ...VALID_ROW, status: 'deleted' }];
      if (change === 'owner') h.owner = 'owner-b:2';
      if (change === 'boundary') h.boundaryPending = true;
      if (change === 'disabled') notePromptPredictionSessionCancelled('session-1', 200, h.owner);
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toBeNull();
      expect(h.awbCalls).toBe(1);
    },
  );

  it('请求发出后关闭推荐或切换账号时丢弃迟到结果', async () => {
    h.awbResults = [ok];
    h.afterDispatch = () => notePromptPredictionSessionCancelled('session-1', 200, h.owner);
    await expect(predict()).resolves.toBeNull();
    h.awbResults = [ok];
    h.afterDispatch = () => { h.owner = 'owner-b:2'; };
    await expect(predict()).resolves.toBeNull();
  });

  it('请求准备期间关闭推荐时拦截首次付费派发', async () => {
    h.awbResults = [ok];
    notePromptPredictionSessionCancelled('session-1', 200, h.owner);
    await expect(predict()).resolves.toBeNull();
    expect(h.awbCalls).toBe(0);
  });

  it('旧完成轮和旧账号的取消不影响当前推荐', async () => {
    notePromptPredictionSessionCancelled('session-1', 199, h.owner);
    h.awbResults = [ok];
    await expect(predict()).resolves.toBe('继续补测试');
    notePromptPredictionSessionCancelled('session-1', 200, 'owner-other');
    h.awbResults = [ok];
    await expect(predict()).resolves.toBe('继续补测试');
  });
});

describe('prompt prediction completion revision guard', () => {
  it('provider 派发紧前两次复核都匹配时允许预测', async () => {
    await expect(predict()).resolves.toBe('继续补测试');
    expect(h.beforeDispatchCalls).toBe(1);
    expect(h.dbReads).toBe(2);
  });

  it('显式 custom provider 没有 title wire 时允许回落官方 xd', async () => {
    h.providers = [{ id: 'custom:deepseek' }, { id: 'xd' }];
    h.resolvedProviderId = 'xd';
    h.rows = [
      { ...VALID_ROW, providerId: 'custom:deepseek' },
      { ...VALID_ROW, providerId: 'custom:deepseek' },
    ];

    await expect(predict()).resolves.toBe('继续补测试');
    expect(h.beforeDispatchCalls).toBe(1);
    expect(h.dbReads).toBe(2);
  });

  it('provider 派发紧前观察到 Main 显式 Stop 时中止', async () => {
    notePromptPredictionSessionStopped('session-1');

    await expect(predict()).resolves.toBeNull();
    expect(h.beforeDispatchCalls).toBe(1);
    expect(h.dbReads).toBe(1);
  });

  it('provider 请求已发出后发生 Stop 时丢弃返回值', async () => {
    h.afterDispatch = () => notePromptPredictionSessionStopped('session-1');

    await expect(predict()).resolves.toBeNull();
    expect(h.beforeDispatchCalls).toBe(1);
    expect(h.dbReads).toBe(2);
  });

  it('首次复核发现 completion revision 已变化时中止付费派发', async () => {
    h.rows = [{ ...VALID_ROW, lastTurnEndedAt: 201 }];

    await expect(predict()).resolves.toBeNull();
    expect(h.beforeDispatchCalls).toBe(1);
    expect(h.dbReads).toBe(1);
  });

  it('异步 provider 检查期间同毫秒启动新 turn 时，终末复核中止派发', async () => {
    h.rows = [{ ...VALID_ROW }, { ...VALID_ROW, activeTurnStartedAt: 200 }];

    await expect(predict()).resolves.toBeNull();
    expect(h.beforeDispatchCalls).toBe(1);
    expect(h.dbReads).toBe(2);
  });
});
