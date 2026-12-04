/**
 * Kwork 额度用完后的自动续跑。重点:Kwork 额度与订阅(Claude / ChatGPT)限流严格分开,
 * 二者单独或同时用完时各走各的,轮询不提前续订阅限流,也不会循环重试。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../localDb/client/current.js', () => ({ getDbClient: vi.fn() }));
vi.mock('../../localDb/ipc/sessions.js', () => ({ broadcastSessionPatched: vi.fn() }));
vi.mock('../../localDb/schema.js', () => ({ sessions: {} }));
vi.mock('../controlPlane.js', () => ({ createAwbNodeClient: vi.fn() }));
vi.mock('../../team/teamEvents.js', () => ({ subscribeMainTeamEvents: vi.fn(() => () => {}) }));
vi.mock('../store.js', () => ({ readAwbSessionCredentials: vi.fn() }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

type AwbQuotaStatus = import('../quotaAutoResume.js').AwbQuotaStatus;
const {
  QuotaAutoResume,
  QUOTA_POLL_INTERVAL_MS,
  QUOTA_RESUME_JITTER_MS,
  isAwbQuotaRecovered,
} = await import('../quotaAutoResume.js');
const { AWB_QUOTA_RESUME_WHEN_RECOVERED, isAwbQuotaStopData } = await import('../../../shared/awbQuotaError.js');

type Deps = ConstructorParameters<typeof QuotaAutoResume>[0];

const NOW = 1_800_000_000_000;
const RECOVERED = { limit: 10_000, used: 8_000, resetsAt: null, exceeded: false };
const EXCEEDED = { limit: 10_000, used: 12_000, resetsAt: null, exceeded: true };
const AFTER_RESET = { limit: 10_000, used: 0, resetsAt: null, exceeded: false };
/** 节点在 t 时刻翻档:之前一直报用完。 */
const recoversAt = (t: number) => vi.fn(async (): Promise<AwbQuotaStatus> => (Date.now() >= t ? AFTER_RESET : EXCEEDED));

/** 两个引擎叫停时的 data(maker-core 翻译层产出)。 */
const awbStop = (engine: 'claude-code' | 'codex', usageResetAt?: number) => ({
  message: '本档 token 额度已用完（12,000 / 10,000），14:00 重置，请等待额度重置或联系管理员调整上限',
  isTerminal: true,
  usageLimit: true,
  reason: 'awb_quota_exceeded',
  ...(engine === 'claude-code' ? { sdkError: 'awb_quota_exceeded' } : {}),
  ...(usageResetAt ? { usageResetAt } : {}),
});
/** 订阅限流的 data:同样 usageLimit,但不带 Kwork 的 reason。 */
const subscriptionLimits = [
  { message: "You've hit your session limit", isTerminal: true, sdkError: 'rate_limit', usageLimit: true },
  { message: 'usage_limit_reached', isTerminal: true, codexErrorInfo: 'usageLimitExceeded' },
  { message: 'quota exceeded', isTerminal: true, errorStatus: 429 },
];

function makeDeps(overrides: Partial<Deps> = {}) {
  const db = new Map<string, { resumeAt: number; mode: 'continue' | 'resend' }>();
  const deps = {
    now: () => Date.now(),
    random: () => 0,
    logger: { info: vi.fn(), warn: vi.fn() },
    loadPending: vi.fn(async () => [...db].map(([sessionId, e]) => ({ sessionId, ...e }))),
    savePending: vi.fn(async (id: string, entry: { resumeAt: number; mode: 'continue' | 'resend' } | null) => {
      if (entry) db.set(id, entry);
      else db.delete(id);
    }),
    isGoalWaitingOnQuota: vi.fn(async () => false),
    isSessionBusy: vi.fn(() => false),
    sendContinue: vi.fn(async () => {}),
    resendRejected: vi.fn(async () => true),
    fetchQuotaStatus: vi.fn(async (): Promise<AwbQuotaStatus> => EXCEEDED),
    hasAwbQuotaGoals: vi.fn(async () => false),
    resumeAwbQuotaGoals: vi.fn(async () => {}),
  } satisfies Deps;
  return { deps: { ...deps, ...overrides } as typeof deps, db };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('判定只认结构化 reason', () => {
  it.each(['claude-code', 'codex'] as const)('%s 叫停事件认得出', (engine) => {
    expect(isAwbQuotaStopData(awbStop(engine))).toBe(true);
  });
  it.each(subscriptionLimits)('订阅限流不算 Kwork 额度: %o', (data) => {
    expect(isAwbQuotaStopData(data)).toBe(false);
  });
});

describe('isAwbQuotaRecovered', () => {
  it('exceeded=false 且用量 ≤ 上限 90% 才算恢复(滚动窗口防抖)', () => {
    expect(isAwbQuotaRecovered(RECOVERED)).toBe(true);
    expect(isAwbQuotaRecovered({ ...RECOVERED, used: 9_500 })).toBe(false);
    expect(isAwbQuotaRecovered({ ...RECOVERED, limit: null, used: 1e9 })).toBe(true);
    expect(isAwbQuotaRecovered(EXCEEDED)).toBe(false);
  });
});

describe('只 Kwork 额度用完', () => {
  it('有重置时刻 → 落库并到点发「继续」', async () => {
    const { deps, db } = makeDeps({ fetchQuotaStatus: recoversAt(NOW + 60 * 60_000) });
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('s1', NOW + 60 * 60_000);
    expect(db.get('s1')).toEqual({ resumeAt: NOW + 60 * 60_000, mode: 'continue' });

    await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
    expect(deps.sendContinue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.sendContinue).toHaveBeenCalledWith('s1');
    expect(db.has('s1')).toBe(false);
    q.dispose();
  });

  it('没有重置时刻 → 记哨兵 0,轮询到恢复才续;接近上限不算恢复', async () => {
    const { deps, db } = makeDeps();
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('s1', null);
    expect(db.get('s1')).toEqual({ resumeAt: 0, mode: 'continue' });

    deps.fetchQuotaStatus.mockResolvedValueOnce({ ...RECOVERED, used: 9_800 });
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS);
    expect(deps.sendContinue).not.toHaveBeenCalled();

    deps.fetchQuotaStatus.mockResolvedValueOnce(RECOVERED);
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS);
    expect(deps.sendContinue).toHaveBeenCalledWith('s1');
    expect(deps.fetchQuotaStatus).toHaveBeenCalledTimes(2);

    // 没有待续项后不再轮询。
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS * 3);
    expect(deps.fetchQuotaStatus).toHaveBeenCalledTimes(2);
    q.dispose();
  });

  it('重置时刻已过 → 按等恢复处理,不立刻续', async () => {
    const { deps, db } = makeDeps();
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('s1', NOW - 1);
    expect(db.get('s1')?.resumeAt).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deps.sendContinue).not.toHaveBeenCalled();
    q.dispose();
  });

  it('会话正在跑(用户已经自己发了)→ 丢掉这条', async () => {
    const { deps, db } = makeDeps({ isSessionBusy: vi.fn(() => true), fetchQuotaStatus: recoversAt(NOW + 1_000) });
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('s1', NOW + 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deps.sendContinue).not.toHaveBeenCalled();
    expect(db.has('s1')).toBe(false);
    q.dispose();
  });

  it('取消(横幅 / 会话跑起来)→ 清库、不续、不再轮询', async () => {
    const { deps, db } = makeDeps();
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('s1', NOW + 1_000);
    await q.cancel('s1');
    expect(db.has('s1')).toBe(false);
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS);
    expect(deps.sendContinue).not.toHaveBeenCalled();
    expect(deps.fetchQuotaStatus).not.toHaveBeenCalled();
    q.dispose();
  });

  it('续跑又被叫停 → 重新排上', async () => {
    const { deps, db } = makeDeps({ fetchQuotaStatus: recoversAt(NOW + 1_000) });
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('s1', NOW + 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deps.sendContinue).toHaveBeenCalledTimes(1);
    await q.onQuotaStop('s1', NOW + 5 * 60 * 60_000);
    expect(db.get('s1')?.mode).toBe('continue');
    q.dispose();
  });

  it('重启后从库里恢复:已过点立即续', async () => {
    const { deps, db } = makeDeps({ fetchQuotaStatus: recoversAt(NOW - 10_000) });
    db.set('s-old', { resumeAt: NOW - 10_000, mode: 'continue' });
    db.set('s-later', { resumeAt: NOW + 10_000, mode: 'continue' });
    const q = new QuotaAutoResume(deps);
    await q.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.sendContinue).toHaveBeenCalledWith('s-old');
    expect(deps.sendContinue).not.toHaveBeenCalledWith('s-later');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deps.sendContinue).toHaveBeenCalledWith('s-later');
    q.dispose();
  });

  it('到点节点说还没恢复 → 不发,转成等恢复,轮询到恢复再续', async () => {
    const { deps, db } = makeDeps({ fetchQuotaStatus: recoversAt(NOW + QUOTA_POLL_INTERVAL_MS + 1) });
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('s1', NOW + 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deps.sendContinue).not.toHaveBeenCalled();
    expect(db.get('s1')).toEqual({ resumeAt: 0, mode: 'continue' });

    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS * 2);
    expect(deps.sendContinue).toHaveBeenCalledTimes(1);
    expect(db.has('s1')).toBe(false);
    q.dispose();
  });

  it('到点后随机错开 0~60 秒再续', async () => {
    const { deps } = makeDeps({ random: () => 0.5, fetchQuotaStatus: recoversAt(NOW + 1_000) });
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('s1', NOW + 1_000);
    await vi.advanceTimersByTimeAsync(1_000 + QUOTA_RESUME_JITTER_MS / 2 - 1);
    expect(deps.sendContinue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.sendContinue).toHaveBeenCalledWith('s1');
    q.dispose();
  });
});

describe('发送时被拒', () => {
  it('排 resend:恢复后重发原文,不发「继续」', async () => {
    const { deps, db } = makeDeps();
    const q = new QuotaAutoResume(deps);
    await q.onSendRejected('s1');
    expect(db.get('s1')).toEqual({ resumeAt: 0, mode: 'resend' });
    deps.fetchQuotaStatus.mockResolvedValueOnce(RECOVERED);
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS);
    expect(deps.resendRejected).toHaveBeenCalledWith('s1');
    expect(deps.sendContinue).not.toHaveBeenCalled();
    q.dispose();
  });

  it('到点时已没有可重发的原文 → 丢掉,不改发「继续」', async () => {
    const { deps } = makeDeps({ resendRejected: vi.fn(async () => false) });
    const q = new QuotaAutoResume(deps);
    await q.onSendRejected('s1');
    deps.fetchQuotaStatus.mockResolvedValueOnce(RECOVERED);
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS);
    expect(deps.sendContinue).not.toHaveBeenCalled();
    q.dispose();
  });
});

describe('goal 会话', () => {
  it('目标已因额度挂起 → 不排普通续跑,轮询恢复时只让 goal-host 续 Kwork 额度挂起的目标', async () => {
    const { deps, db } = makeDeps({
      isGoalWaitingOnQuota: vi.fn(async () => true),
      hasAwbQuotaGoals: vi.fn(async () => false),
    });
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('g1', null);
    expect(db.size).toBe(0);

    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS);
    expect(deps.resumeAwbQuotaGoals).not.toHaveBeenCalled();

    deps.fetchQuotaStatus.mockResolvedValueOnce(RECOVERED);
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS);
    expect(deps.resumeAwbQuotaGoals).toHaveBeenCalledTimes(1);
    expect(deps.sendContinue).not.toHaveBeenCalled();

    // goal-host 那边已经没有 Kwork 额度挂起的目标 → 停止轮询。
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS * 3);
    expect(deps.fetchQuotaStatus).toHaveBeenCalledTimes(2);
    q.dispose();
  });

  it('目标显示推进中却没接住这次叫停 → 照普通会话排续跑,恢复后发「继续」', async () => {
    const { deps, db } = makeDeps({
      isGoalWaitingOnQuota: vi.fn(async () => false),
      hasAwbQuotaGoals: vi.fn(async () => false),
    });
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('g1', null);
    expect(db.get('g1')).toEqual({ resumeAt: AWB_QUOTA_RESUME_WHEN_RECOVERED, mode: 'continue' });

    deps.fetchQuotaStatus.mockResolvedValueOnce(RECOVERED);
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS);
    expect(deps.sendContinue).toHaveBeenCalledWith('g1');
    q.dispose();
  });

  it('排上之后目标接住了这次叫停 → 撤掉普通续跑,恢复时只续目标', async () => {
    const { deps, db } = makeDeps({
      isGoalWaitingOnQuota: vi.fn(async () => false),
      hasAwbQuotaGoals: vi.fn(async () => true),
    });
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('g1', null);
    expect(db.has('g1')).toBe(true);

    q.onGoalTookOver('g1');
    await vi.advanceTimersByTimeAsync(0);
    expect(db.has('g1')).toBe(false);

    deps.fetchQuotaStatus.mockResolvedValueOnce(RECOVERED);
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS);
    expect(deps.resumeAwbQuotaGoals).toHaveBeenCalledTimes(1);
    expect(deps.sendContinue).not.toHaveBeenCalled();
    q.dispose();
  });

  it('到点续跑时目标已因额度挂起 → 不发「继续」,交给目标', async () => {
    const waiting = vi.fn(async () => false);
    const { deps } = makeDeps({ isGoalWaitingOnQuota: waiting });
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('g1', null);
    waiting.mockResolvedValue(true);

    deps.fetchQuotaStatus.mockResolvedValueOnce(RECOVERED);
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS);
    expect(deps.sendContinue).not.toHaveBeenCalled();
    q.dispose();
  });

  it('重启后有 Kwork 额度挂起的 goal(无重置时刻)→ 靠轮询续上', async () => {
    const { deps } = makeDeps({ hasAwbQuotaGoals: vi.fn(async () => true) });
    const q = new QuotaAutoResume(deps);
    await q.start();
    deps.fetchQuotaStatus.mockResolvedValueOnce(RECOVERED);
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS);
    expect(deps.resumeAwbQuotaGoals).toHaveBeenCalledTimes(1);
    q.dispose();
  });

  it('只有订阅限流挂起的 goal → 不轮询', async () => {
    const { deps } = makeDeps({ hasAwbQuotaGoals: vi.fn(async () => false) });
    const q = new QuotaAutoResume(deps);
    await q.start();
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS * 3);
    expect(deps.fetchQuotaStatus).not.toHaveBeenCalled();
    q.dispose();
  });
});

describe('事件入口(单例)', () => {
  it('订阅限流的 error 不排续跑;Kwork 叫停才排', async () => {
    const mod = await import('../quotaAutoResume.js');
    const db = await import('../../localDb/client/current.js');
    const updates: unknown[] = [];
    const chain = {
      select: () => ({ from: () => ({ where: async () => [] }) }),
      update: () => ({
        set: (patch: unknown) => {
          updates.push(patch);
          return { where: async () => {} };
        },
      }),
    };
    vi.mocked(db.getDbClient).mockReturnValue({ drizzle: chain } as never);
    mod.startQuotaAutoResume({
      isSessionBusy: () => false,
      sendContinue: async () => {},
      resendRejected: async () => true,
      goals: () => null,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      for (const data of subscriptionLimits) mod.noteAwbQuotaEvent('s1', { type: 'error', data });
      await vi.advanceTimersByTimeAsync(0);
      expect(updates).toEqual([]);

      mod.noteAwbQuotaEvent('s1', { type: 'error', data: awbStop('codex', NOW + 60_000) });
      await vi.advanceTimersByTimeAsync(0);
      expect(updates).toEqual([{ awbQuotaResumeAt: NOW + 60_000, awbQuotaResumeMode: 'continue' }]);

      mod.noteAwbQuotaTurnStarted('s1');
      await vi.advanceTimersByTimeAsync(0);
      expect(updates.at(-1)).toEqual({ awbQuotaResumeAt: null, awbQuotaResumeMode: null });
    } finally {
      mod.resetQuotaAutoResume();
    }
  });
});

describe('两种额度都用完', () => {
  it('Kwork 先恢复、自动「继续」撞上订阅限流 → 不再排 Kwork 续跑,不循环', async () => {
    const { deps, db } = makeDeps();
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('s1', null);
    deps.fetchQuotaStatus.mockResolvedValue(RECOVERED);
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS);
    expect(deps.sendContinue).toHaveBeenCalledTimes(1);

    // 续跑那一轮撞的是订阅限流:事件入口只认 Kwork 的 reason,这里不会再收到 onQuotaStop。
    for (const data of subscriptionLimits) expect(isAwbQuotaStopData(data)).toBe(false);
    await vi.advanceTimersByTimeAsync(QUOTA_POLL_INTERVAL_MS * 5);
    expect(deps.sendContinue).toHaveBeenCalledTimes(1);
    expect(db.size).toBe(0);
    q.dispose();
  });
});

/**
 * D-1920：Solo 与 Team 分开配置的额度自动重试开关。
 *
 * Solo 这边关闭时（`solo_quota_auto_resume=false`）不该排任何待续项 —— 既不在被叫停时
 * 排，也不在发送被拒时排，重启后恢复的排程同样不续。开关是**每账号**配置，读的是
 * `/team/v1/me`；这里只锁「关掉就真的不排、不续」，界面开关本身走体检式界面核对。
 */
describe('Solo 额度自动继续开关', () => {
  it('关掉时被叫停不排续跑', async () => {
    const { deps, db } = makeDeps({ isAutoResumeEnabled: vi.fn(async () => false) });
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('s1', NOW + 60 * 60_000);
    expect(db.size).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(deps.sendContinue).not.toHaveBeenCalled();
    q.dispose();
  });

  it('关掉时发送被拒也不排重发', async () => {
    const { deps, db } = makeDeps({ isAutoResumeEnabled: vi.fn(async () => false) });
    const q = new QuotaAutoResume(deps);
    await q.onSendRejected('s1');
    expect(db.size).toBe(0);
    q.dispose();
  });

  it('关掉时重启后已有的排程也不续', async () => {
    const { deps } = makeDeps({
      isAutoResumeEnabled: vi.fn(async () => false),
      loadPending: vi.fn(async () => [{ sessionId: 's1', resumeAt: 0, mode: 'continue' as const }]),
    });
    const q = new QuotaAutoResume(deps);
    await q.start();
    await q.poll();
    expect(deps.sendContinue).not.toHaveBeenCalled();
    q.dispose();
  });

  it('打开时照常排（开关只由它自己决定，不影响别的账号配置）', async () => {
    const { deps, db } = makeDeps({ isAutoResumeEnabled: vi.fn(async () => true) });
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('s1', null);
    expect(db.get('s1')).toEqual({ resumeAt: 0, mode: 'continue' });
    q.dispose();
  });

  it('开关读不到时按打开处理（与实现里 catch 回落一致）', async () => {
    const { deps, db } = makeDeps({
      isAutoResumeEnabled: vi.fn(async () => {
        throw new Error('me unavailable');
      }),
    });
    const q = new QuotaAutoResume(deps);
    await q.onQuotaStop('s1', null);
    expect(db.get('s1')).toEqual({ resumeAt: 0, mode: 'continue' });
    q.dispose();
  });
});
