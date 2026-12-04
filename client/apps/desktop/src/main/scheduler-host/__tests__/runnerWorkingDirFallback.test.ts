// Modified by the Kwork project.
import { describe, expect, it, vi, beforeEach } from 'vitest';

beforeEach(() => {
  process.env.AWB_PRODUCT_MODE = '0';
});

import type {
  AgentEvent,
  Maker,
  Session,
  SessionSendResult,
} from '@cindy/maker-core';
import type {
  FireContext,
  Logger,
  Notifier,
  Schedule,
  Scheduler,
} from '@cindy/maker-scheduler';

const mocks = vi.hoisted(() => ({
  createMessage: vi.fn(),
  getSessionRowSnapshot: vi.fn(),
  ensureDialogueWorkspaceDir: vi.fn(),
  wireSessionToIpc: vi.fn(),
  resolveWorkingDir: vi.fn(),
  backfillSessionMeta: vi.fn(),
}));

vi.mock('../../localDb/ipc/messages.js', () => ({
  createMessage: mocks.createMessage,
}));

vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: mocks.getSessionRowSnapshot,
  touchUserSendInDb: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../localDb/dialogueWorkspace', () => ({
  ensureDialogueWorkspaceDir: mocks.ensureDialogueWorkspaceDir,
}));

vi.mock('../../maker-ipc/register.js', () => ({
  wireSessionToIpc: mocks.wireSessionToIpc,
  isSessionInTurn: () => false,
  noteSilentStopUserSend: vi.fn(),
  onSilentStopSettled: vi.fn(() => () => {}),
}));

vi.mock('../workdir-resolver', () => ({
  resolveWorkingDir: mocks.resolveWorkingDir,
}));

vi.mock('../runners/_shared', () => ({
  backfillSessionMeta: mocks.backfillSessionMeta,
}));

import { MakerScheduleRunner } from '../runner';

type SessionSendOptions = Parameters<Session['send']>[1];
type SendImpl = (
  message: Parameters<Session['send']>[0],
  opts?: SessionSendOptions,
) => Promise<SessionSendResult>;

interface FakeSessionHarness {
  session: Session;
  emit(event: AgentEvent): void;
}

function createSessionHarness(): FakeSessionHarness {
  const listeners: Array<(event: AgentEvent) => void> = [];
  const sendImpl: SendImpl = async (_message, opts) => {
    await opts?.onAccepted?.();
    return { accepted: true };
  };
  const session = {
    id: 'scheduler-session',
    agentKind: 'codex',
    send: vi.fn<SendImpl>(sendImpl),
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.push(listener);
      return vi.fn(() => {
        listeners.splice(0, listeners.length);
      });
    },
    abort: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as Session;

  return {
    session,
    emit(event: AgentEvent) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

function baseSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'schedule-1',
    name: 'no-dir task',
    prompt: 'do the thing',
    jobType: 'prompt',
    source: 'user',
    kind: 'cron',
    cronExpr: '*/10 * * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    useWorktree: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function createFireContext(): FireContext {
  return {
    runId: 'run-1',
    firedAt: 1_700_000_000_100,
    signal: new AbortController().signal,
    onSessionBound: vi.fn(async () => undefined),
  };
}

function createRunnerHarness(
  session: Session,
  opts: {
    resolveDefaultModelRoute?: ConstructorParameters<
      typeof MakerScheduleRunner
    >[0]['resolveDefaultModelRoute'];
  } = {},
) {
  const notifier: Notifier = { notify: vi.fn(async () => undefined) };
  const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
  let liveSession: Session | undefined;
  const createSession = vi.fn(async (_opts: unknown) => {
    liveSession = session;
    return session;
  });
  const maker = {
    createSession,
    getSession: vi.fn((id: string) => liveSession?.id === id ? liveSession : undefined),
    getSessionMeta: vi.fn(async () => null),
    isSessionAlive: vi.fn(() => false),
    closeSession: vi.fn(async (id: string) => {
      if (liveSession?.id === id) liveSession = undefined;
    }),
  } as unknown as Maker;
  const runner = new MakerScheduleRunner({
    maker,
    getDb: () => ({}) as never,
    readAutoReviewHistory: async () => [],
    notifier,
    logger,
    resolveDefaultModelRoute: opts.resolveDefaultModelRoute,
    resolveAwbStartModel: async () => 'server-start-model',
  });
  // 回退分支会把存量 project 形态任务的分类自愈写回 dialogue —— 用 fake
  // scheduler 捕获 update 调用
  const schedulerUpdate = vi.fn(async () => ({}) as never);
  runner.attachScheduler({
    update: schedulerUpdate,
    isRunSilenced: () => false,
    isRunAbandoned: () => false,
  } as unknown as Scheduler);
  return { runner, createSession, schedulerUpdate };
}

async function fireToCompletion(
  runner: MakerScheduleRunner,
  schedule: Schedule,
  h: FakeSessionHarness,
): Promise<void> {
  const firePromise = runner.fire(schedule, createFireContext());
  await vi.waitFor(() => {
    expect(mocks.createMessage).toHaveBeenCalled();
  });
  h.emit({ type: 'done', data: {} });
  await firePromise;
}

describe('MakerScheduleRunner workingDir fallback(未指定目录回退 dialogue 工作区)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createMessage.mockResolvedValue(undefined);
    mocks.backfillSessionMeta.mockResolvedValue(undefined);
    mocks.ensureDialogueWorkspaceDir.mockReturnValue('/managed/dialogue/dir');
    mocks.resolveWorkingDir.mockResolvedValue({ ok: true, path: '/wt/dir' });
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active' });
  });

  it('workingDir 缺失 → 分配 dialogue 工作区而非报错(MCP 建任务常见形态)', async () => {
    const h = createSessionHarness();
    const { runner, createSession } = createRunnerHarness(h.session);

    await fireToCompletion(runner, baseSchedule({ workingDir: undefined }), h);

    expect(mocks.ensureDialogueWorkspaceDir).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: '/managed/dialogue/dir' }),
    );
  });

  it('workingDir 为空白串同样回退', async () => {
    const h = createSessionHarness();
    const { runner, createSession } = createRunnerHarness(h.session);

    await fireToCompletion(runner, baseSchedule({ workingDir: '   ' }), h);

    expect(mocks.ensureDialogueWorkspaceDir).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: '/managed/dialogue/dir' }),
    );
  });

  it('显式 workingDir 不受影响,不走 dialogue 分配', async () => {
    const h = createSessionHarness();
    const { runner, createSession } = createRunnerHarness(h.session);

    await fireToCompletion(runner, baseSchedule({ workingDir: '/repo/project' }), h);

    expect(mocks.ensureDialogueWorkspaceDir).not.toHaveBeenCalled();
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: '/repo/project' }),
    );
  });

  it('creates unattended Pi schedules with a connected model/provider pair and non-blocking permission mode', async () => {
    const h = createSessionHarness();
    const resolveDefaultModelRoute = vi.fn(async () => ({
      model: 'local-pi-model',
      providerId: 'local-byom',
    }));
    const { runner, createSession } = createRunnerHarness(h.session, { resolveDefaultModelRoute });

    await fireToCompletion(
      runner,
      baseSchedule({ agentKind: 'pi', model: undefined, workingDir: '/repo/pi-project' }),
      h,
    );

    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'pi',
      model: 'local-pi-model',
      providerId: 'local-byom',
      permissionMode: 'bypassPermissions',
      workingDir: '/repo/pi-project',
    }));
    expect(resolveDefaultModelRoute).toHaveBeenCalledWith('pi', null);
  });

  it('useWorktree=true 且无 workingDir → 仍走 worktree 解析(不被 dialogue 回退劫持)', async () => {
    const h = createSessionHarness();
    const { runner, createSession } = createRunnerHarness(h.session);

    await fireToCompletion(
      runner,
      baseSchedule({ workingDir: undefined, useWorktree: true }),
      h,
    );

    expect(mocks.ensureDialogueWorkspaceDir).not.toHaveBeenCalled();
    expect(mocks.resolveWorkingDir).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: '/wt/dir' }),
    );
  });

  // 跑在 Kwork Server 上的项目不建工作副本。表单已经不给这两类显示开关、切过去
  // 也会复位,但**存量行**可能还留着 useWorktree=true —— 那时去建本机 worktree 会拿
  // 一个桌面磁盘上的路径当 cwd,而会话其实跑在 Server 上,失败方式是静默走错目录。
  // awb:// 与 ssh:// 必须同时覆盖:只判 awb:// 是这类漏判最常见的形状。
  // 方案 §10.3 点名的风险:「自动化任务能建、一 fire 就炸」——执行侧的闸没跟 UI
  // 同步放开。这条把一整轮 codex fire 跑到 createSession，钉住交给引擎的关键参数。
  it.each([
    ['awb:// 工作区', 'awb://default', 'awb'],
    ['ssh:// 项目', 'ssh://box/srv/app', 'box'],
  ])('%s 上的 Codex 任务 fire 得动', async (_label, workingDir, expectedHost) => {
    const h = createSessionHarness();
    const { runner, createSession } = createRunnerHarness(h.session);

    await fireToCompletion(runner, baseSchedule({ workingDir, agentKind: 'codex' }), h);

    expect(createSession).toHaveBeenCalledTimes(1);
    const opts = createSession.mock.calls[0][0] as Record<string, unknown>;
    expect(opts.agentKind).toBe('codex');
    expect(opts.workingDir).toBe(workingDir);
    // 会话身份必须从工作区推导出来:漏掉的话建出来的会话没有身份,会被整个客户端
    // 当本机会话处理(cwd 是一个不存在的桌面路径)。
    expect(opts.remoteHostId).toBe(expectedHost);
    // headless 只有 bypass 可行(runner 强制),不能落成会卡审批的档位。
    expect(opts.permissionMode).toBe('bypassPermissions');
  });

  // 编辑已有任务换了项目/主机后,落库的 schedule.remoteHostId 可能是
  // 一次保存没跟上的脏值。fire 时必须按当前 workingDir 优先推导,不能沿用这个
  // 旧字段 —— 否则任务换到新主机后每次触发都带着旧身份下发。
  it.each([
    ['ssh:// 换主机', 'ssh://web-2/srv/app', 'web-1', 'web-2'],
    ['ssh:// 换成 awb 工作区', 'awb://ws2', 'web-1', 'awb'],
  ])('%s 时按当前 workingDir 自愈脏的 schedule.remoteHostId', async (
    _label,
    workingDir,
    staleRemoteHostId,
    expectedHost,
  ) => {
    const h = createSessionHarness();
    const { runner, createSession } = createRunnerHarness(h.session);

    await fireToCompletion(
      runner,
      baseSchedule({ workingDir, agentKind: 'codex', remoteHostId: staleRemoteHostId }),
      h,
    );

    const opts = createSession.mock.calls[0][0] as Record<string, unknown>;
    expect(opts.remoteHostId).toBe(expectedHost);
  });

  it.each([
    ['awb:// 工作区', 'awb://default'],
    ['ssh:// 项目', 'ssh://box/srv/app'],
  ])('%s 的存量 useWorktree=true 不建本机工作副本', async (_label, workingDir) => {
    const h = createSessionHarness();
    const { runner, createSession } = createRunnerHarness(h.session);

    await fireToCompletion(runner, baseSchedule({ workingDir, useWorktree: true }), h);

    expect(mocks.resolveWorkingDir).not.toHaveBeenCalled();
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ workingDir }));
  });
});
