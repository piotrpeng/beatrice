/**
 * Kwork 额度用完被叫停后的自动续跑(普通会话)。
 *
 * 两种「因 Kwork 额度停下」的 AWB 会话(目标已接住这次叫停的除外,见下):
 *  - 跑到一半被叫停:两个引擎都推一条 `reason: 'awb_quota_exceeded'` 的 error(见
 *    shared/awbQuotaError.ts),到点发一条带 autoResume 标记的「继续」(mode 'continue');
 *  - 发送时被拒(报错带 `QUOTA_EXCEEDED`):那条消息没送到 agent,到点重发原文(mode
 *    'resend',走输入协调器的重试,和横幅的重试同一条路)。拿不到可重发的原文就不排。
 *
 * 待续项落 `sessions.awb_quota_resume_at`(重置时刻 ms;没有就记 0 = 等恢复)+
 * `awb_quota_resume_mode`,桌面重启后从库里恢复,已过点立即续。续不续由节点说了算:到重置
 * 时刻(再错开 0~60 秒,免得所有人同一秒一起发)先问一次节点 `quota_status`,恢复了才续,
 * 没恢复就转成等恢复;有待续项时另外每 60 秒问一次,恢复了就全部续(管理员调高上限、滚动
 * 窗口没有重置点)。没有待续项不轮询。会话在跑(用户自己发过消息也会先让会话跑起来)就丢掉这条;
 * 续跑又被额度停下会再报一次,重新排上。
 *
 * 目标已经因这次叫停转成 usageLimited 的会话归 goal-host:它按 usageResetAt 自己续,这里的
 * 轮询发现额度恢复时也顺带让它续「因 Kwork 额度」挂起的目标(订阅限流挂起的不碰)。目标
 * 显示推进中却没接住这次叫停(例如这一轮不是目标发的)时照普通会话排续跑;目标随后接住了
 * (goal-host 广播 usageLimited)就撤掉这里排的,到点续跑前再确认一次,两边不会都发。
 *
 * 订阅(Claude / ChatGPT)限流完全不经过这里:不认它们的 error,也不为它们排待续项。
 * 两种额度都用完时,Kwork 先恢复发出的「继续」会撞订阅限流,那条 error 不带
 * Kwork 的 reason,按订阅限流原逻辑展示,这里不会再排、也不会循环。
 */

import { and, eq, isNotNull } from 'drizzle-orm';

import {
  AWB_QUOTA_RESUME_WHEN_RECOVERED,
  isAwbQuotaStopData,
  readAwbQuotaResetAt,
} from '../../shared/awbQuotaError.js';
import { getDbClient } from '../localDb/client/current.js';
import { broadcastSessionPatched } from '../localDb/ipc/sessions.js';
import { sessions } from '../localDb/schema.js';
import { AWB_QUOTA_LAST_REASON } from '../goal-host/usageLimit.js';
import { createLogger } from '../logger.js';
import { createAwbNodeClient } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';
import { teamRequest } from '../team/teamHttp.js';
import { subscribeMainTeamEvents } from '../team/teamEvents.js';

export const QUOTA_POLL_INTERVAL_MS = 60_000;

/**
 * 轮询判恢复的余量:滚动窗口没有重置点,用量刚降到上限以下一点点就续,跑几十秒又会
 * 被停。降到上限的 90% 以下才算恢复。按重置时刻的定时触发不受这条限制。
 */
export const QUOTA_RECOVERED_RATIO = 0.9;

/** 到重置时刻后再随机错开这么久:订阅全节点共用,所有人的重置时刻是同一秒。 */
export const QUOTA_RESUME_JITTER_MS = 60_000;

/** setTimeout 的 32-bit 上限,超了会被当成 1ms 立刻触发。 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** 节点 `quota_status` 的返回。resetsAt 是 epoch 秒(这里只用来判恢复,不用它)。 */
export interface AwbQuotaStatus {
  limit: number | null;
  used: number;
  resetsAt: number | null;
  exceeded: boolean;
}

export function isAwbQuotaRecovered(status: AwbQuotaStatus): boolean {
  return (
    status.exceeded === false &&
    (status.limit == null || status.used <= QUOTA_RECOVERED_RATIO * status.limit)
  );
}

/** 'continue' = 跑到一半被叫停,发「继续」;'resend' = 发送被拒,重发原文。 */
export type QuotaResumeMode = 'continue' | 'resend';

export interface PendingQuotaResume {
  resumeAt: number;
  mode: QuotaResumeMode;
}

export interface QuotaAutoResumeDeps {
  now?: () => number;
  /** [0, 1),错开续跑时刻用。 */
  random?: () => number;
  logger: { info: (msg: string, meta?: object) => void; warn: (msg: string, meta?: object) => void };
  /** 库里所有排着的续跑。 */
  loadPending(): Promise<Array<{ sessionId: string } & PendingQuotaResume>>;
  /** 写 / 清 sessions.awb_quota_resume_at + mode(并广播给界面)。 */
  savePending(sessionId: string, entry: PendingQuotaResume | null): Promise<void>;
  /** 会话的目标已因额度挂起(usageLimited),由 goal-host 自己续。 */
  isGoalWaitingOnQuota(sessionId: string): Promise<boolean>;
  isSessionBusy(sessionId: string): boolean;
  /** 发一条带自动续跑标记的「继续」。 */
  sendContinue(sessionId: string): Promise<void>;
  /** 重发被拒的那条原文;已没有可重发的(用户已处理 / 重启丢了)返回 false。 */
  resendRejected(sessionId: string): Promise<boolean>;
  /** 节点 quota_status。 */
  fetchQuotaStatus(): Promise<AwbQuotaStatus>;
  /** 有没有「因 Kwork 额度」挂起的 goal。 */
  hasAwbQuotaGoals(): Promise<boolean>;
  /** 续「因 Kwork 额度」挂起的 goal。 */
  resumeAwbQuotaGoals(): Promise<void>;
  isAutoResumeEnabled?: () => Promise<boolean>;
}

export class QuotaAutoResume {
  private readonly pending = new Map<string, PendingQuotaResume>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  /** 有「因 Kwork 额度」挂起的 goal,轮询要替它们盯着。 */
  private watchGoals = false;
  private disposed = false;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly deps: QuotaAutoResumeDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.random = deps.random ?? Math.random;
  }

  async start(): Promise<void> {
    if (!(await (this.deps.isAutoResumeEnabled?.() ?? Promise.resolve(true)).catch(() => true))) return;
    const rows = await this.deps.loadPending().catch((err: unknown) => {
      this.deps.logger.warn('load pending quota resumes failed', { error: String(err) });
      return [];
    });
    if (this.disposed) return;
    for (const row of rows) this.arm(row.sessionId, { resumeAt: row.resumeAt, mode: row.mode });
    this.watchGoals = await this.deps.hasAwbQuotaGoals().catch(() => false);
    this.syncPoll();
  }

  /** Server 叫停了一轮(调用方已确认是 AWB 会话 + Kwork 额度)。 */
  async onQuotaStop(sessionId: string, resetAt: number | null): Promise<void> {
    if (this.disposed) return;
    if (!(await (this.deps.isAutoResumeEnabled?.() ?? Promise.resolve(true)).catch(() => true))) return;
    if (await this.deps.isGoalWaitingOnQuota(sessionId).catch(() => false)) {
      this.deps.logger.info('awb quota stop left to goal', { sessionId, resetAt });
      this.onGoalTookOver(sessionId);
      return;
    }
    // 重置时刻已过(时钟偏差 / Server 给了旧值)按「等恢复」处理,免得立刻续、立刻又被停。
    const resumeAt =
      resetAt != null && resetAt > this.now() ? resetAt : AWB_QUOTA_RESUME_WHEN_RECOVERED;
    await this.schedule(sessionId, { resumeAt, mode: 'continue' });
  }

  /** 发送时被拒(调用方已确认有可重发的原文)。没有重置时刻,靠轮询发现恢复。 */
  async onSendRejected(sessionId: string): Promise<void> {
    if (this.disposed) return;
    if (!(await (this.deps.isAutoResumeEnabled?.() ?? Promise.resolve(true)).catch(() => true))) return;
    if (await this.deps.isGoalWaitingOnQuota(sessionId).catch(() => false)) {
      this.deps.logger.info('awb quota send rejection left to goal', { sessionId });
      return;
    }
    await this.schedule(sessionId, { resumeAt: AWB_QUOTA_RESUME_WHEN_RECOVERED, mode: 'resend' });
  }

  private async schedule(sessionId: string, entry: PendingQuotaResume): Promise<void> {
    this.arm(sessionId, entry);
    this.deps.logger.info('awb quota: auto resume scheduled', { sessionId, ...entry });
    await this.deps.savePending(sessionId, entry);
  }

  /** 目标因 Kwork 额度转成 usageLimited:续跑归它,撤掉这里为同一次叫停排的,并替它盯着恢复。 */
  onGoalTookOver(sessionId: string): void {
    if (this.disposed) return;
    this.watchGoals = true;
    if (this.pending.has(sessionId)) void this.cancel(sessionId).catch(() => undefined);
    this.syncPoll();
  }

  /** 会话开始跑新一轮 / 用户在横幅上取消或立即继续:丢掉排着的续跑。 */
  async cancel(sessionId: string): Promise<void> {
    if (!this.pending.has(sessionId)) return;
    this.disarm(sessionId);
    this.syncPoll();
    await this.deps.savePending(sessionId, null);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pending.clear();
    this.syncPoll();
  }

  /** 测试与排障用。 */
  pendingSessions(): ReadonlyMap<string, PendingQuotaResume> {
    return this.pending;
  }

  private arm(sessionId: string, entry: PendingQuotaResume): void {
    this.disarm(sessionId);
    this.pending.set(sessionId, entry);
    if (entry.resumeAt > AWB_QUOTA_RESUME_WHEN_RECOVERED) {
      const delay = Math.min(
        Math.max(0, entry.resumeAt - this.now()) + Math.floor(this.random() * QUOTA_RESUME_JITTER_MS),
        MAX_TIMER_DELAY_MS,
      );
      const timer = setTimeout(() => void this.onResetTime(sessionId), delay);
      (timer as { unref?: () => void }).unref?.();
      this.timers.set(sessionId, timer);
    }
    this.syncPoll();
  }

  private disarm(sessionId: string): void {
    const timer = this.timers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.timers.delete(sessionId);
    this.pending.delete(sessionId);
  }

  /** 到了重置时刻:先问节点,恢复了才续;没恢复(缓存还旧、管理员调低了上限)转成等恢复。 */
  private async onResetTime(sessionId: string): Promise<void> {
    const entry = this.pending.get(sessionId);
    if (this.disposed || !entry) return;
    let exceeded = true;
    try {
      exceeded = (await this.deps.fetchQuotaStatus()).exceeded;
    } catch (err) {
      this.deps.logger.warn('awb quota status check failed at reset time', { sessionId, error: String(err) });
    }
    if (this.disposed || this.pending.get(sessionId) !== entry) return;
    if (!exceeded) {
      await this.fire(sessionId);
      return;
    }
    await this.schedule(sessionId, { resumeAt: AWB_QUOTA_RESUME_WHEN_RECOVERED, mode: entry.mode });
  }

  private async fire(sessionId: string): Promise<void> {
    const entry = this.pending.get(sessionId);
    if (this.disposed || !entry) return;
    if (!(await (this.deps.isAutoResumeEnabled?.() ?? Promise.resolve(true)).catch(() => true))) return;
    this.disarm(sessionId);
    this.syncPoll();
    await this.deps.savePending(sessionId, null).catch(() => undefined);
    if (this.deps.isSessionBusy(sessionId)) {
      this.deps.logger.info('awb quota auto resume dropped: session is running', { sessionId });
      return;
    }
    if (await this.deps.isGoalWaitingOnQuota(sessionId).catch(() => false)) {
      this.deps.logger.info('awb quota auto resume left to goal', { sessionId });
      this.watchGoals = true;
      this.syncPoll();
      return;
    }
    try {
      if (entry.mode === 'resend') {
        if (!(await this.deps.resendRejected(sessionId))) {
          this.deps.logger.info('awb quota auto resend dropped: nothing to resend', { sessionId });
          return;
        }
      } else {
        await this.deps.sendContinue(sessionId);
      }
      this.deps.logger.info('awb quota auto resume dispatched', { sessionId, mode: entry.mode });
    } catch (err) {
      this.deps.logger.warn('awb quota auto resume failed', { sessionId, error: String(err) });
    }
  }

  private syncPoll(): void {
    const needed = !this.disposed && (this.pending.size > 0 || this.watchGoals);
    if (needed && !this.pollTimer) {
      this.pollTimer = setInterval(() => void this.poll(), QUOTA_POLL_INTERVAL_MS);
      (this.pollTimer as { unref?: () => void }).unref?.();
    } else if (!needed && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** 每 60 秒一次;导出给测试直接驱动。 */
  async poll(): Promise<void> {
    if (this.polling || this.disposed || (!this.pending.size && !this.watchGoals)) return;
    this.polling = true;
    try {
      let status: AwbQuotaStatus;
      try {
        status = await this.deps.fetchQuotaStatus();
      } catch {
        return;
      }
      if (this.disposed || !isAwbQuotaRecovered(status)) return;
      for (const sessionId of [...this.pending.keys()]) await this.fire(sessionId);
      if (this.watchGoals) {
        this.deps.logger.info('awb quota recovered, resuming quota-limited goals');
        await this.deps.resumeAwbQuotaGoals().catch((err: unknown) => {
          this.deps.logger.warn('resume awb quota goals failed', { error: String(err) });
        });
        // 续不动的(会话恢复不出来)留着下次再试;续上了又被停,会经 onQuotaStop 重新置位。
        this.watchGoals = await this.deps.hasAwbQuotaGoals().catch(() => false);
      }
      this.syncPoll();
    } finally {
      this.polling = false;
    }
  }
}

// ── 单例与接线 ────────────────────────────────────────────────────────────────

let instance: QuotaAutoResume | null = null;
let unsubscribeQuotaEvents: (() => void) | undefined;
const log = createLogger('awb/quotaAutoResume');

export interface StartQuotaAutoResumeDeps {
  isSessionBusy(sessionId: string): boolean;
  sendContinue(sessionId: string): Promise<void>;
  resendRejected(sessionId: string): Promise<boolean>;
  goals: () => {
    getStatus(sessionId: string): Promise<{ status: string } | null>;
    hasAwbQuotaLimitedGoals(): Promise<boolean>;
    resumeAwbQuotaLimitedGoals(): Promise<void>;
  } | null;
}

/** 与 goal-host 同一就绪点启动(maker + localDb 就绪);幂等。 */
export function startQuotaAutoResume(deps: StartQuotaAutoResumeDeps): QuotaAutoResume {
  if (instance) return instance;
  const created = new QuotaAutoResume({
    logger: log,
    loadPending: async () => {
      const rows = await getDbClient()
        .drizzle.select({
          id: sessions.id,
          resumeAt: sessions.awbQuotaResumeAt,
          mode: sessions.awbQuotaResumeMode,
        })
        .from(sessions)
        .where(and(isNotNull(sessions.awbQuotaResumeAt), eq(sessions.status, 'active')));
      return rows.map((r) => ({
        sessionId: r.id,
        resumeAt: r.resumeAt ?? AWB_QUOTA_RESUME_WHEN_RECOVERED,
        mode: r.mode === 'resend' ? 'resend' : 'continue',
      }));
    },
    savePending: async (sessionId, entry) => {
      await getDbClient()
        .drizzle.update(sessions)
        .set({ awbQuotaResumeAt: entry?.resumeAt ?? null, awbQuotaResumeMode: entry?.mode ?? null })
        .where(eq(sessions.id, sessionId));
      // 界面只关心排没排、几点:横幅据此显示「几点重置后 / 额度恢复后自动继续」。
      broadcastSessionPatched(sessionId, { awbQuotaResumeAt: entry?.resumeAt ?? null });
    },
    isGoalWaitingOnQuota: async (sessionId) =>
      (await deps.goals()?.getStatus(sessionId))?.status === 'usageLimited',
    isSessionBusy: deps.isSessionBusy,
    sendContinue: deps.sendContinue,
    resendRejected: deps.resendRejected,
    fetchQuotaStatus: async () => {
      if (!readAwbSessionCredentials()) throw new Error('AWB session not configured');
      const raw = (await createAwbNodeClient().rpc('quota_status', {})) as Partial<AwbQuotaStatus>;
      return {
        limit: typeof raw.limit === 'number' ? raw.limit : null,
        used: typeof raw.used === 'number' ? raw.used : 0,
        resetsAt: typeof raw.resetsAt === 'number' ? raw.resetsAt : null,
        exceeded: raw.exceeded === true,
      };
    },
    hasAwbQuotaGoals: async () => (await deps.goals()?.hasAwbQuotaLimitedGoals()) ?? false,
    resumeAwbQuotaGoals: async () => {
      await deps.goals()?.resumeAwbQuotaLimitedGoals();
    },
    isAutoResumeEnabled: async () => {
      const me = await teamRequest<{ solo_quota_auto_resume?: boolean }>('GET', '/team/v1/me');
      return me.solo_quota_auto_resume !== false;
    },
  });
  instance = created;
  unsubscribeQuotaEvents = subscribeMainTeamEvents((event) => {
    if (event.type === 'personal_quota:changed' || (event.type === 'connection' && event.state === 'open')) {
      void created.poll();
    }
  });
  void created.start();
  return created;
}

/** 切账号 / 登出:丢掉旧 owner 的定时与轮询(库里的排程留给它下次登录恢复)。 */
export function resetQuotaAutoResume(): void {
  unsubscribeQuotaEvents?.();
  unsubscribeQuotaEvents = undefined;
  instance?.dispose();
  instance = null;
}

/** 会话事件入口(register 的事件转发处调用;只对 AWB 承载的会话调)。 */
export function noteAwbQuotaEvent(
  sessionId: string,
  event: { type: string; data?: unknown },
): void {
  if (!instance) return;
  if (event.type === 'error' && isAwbQuotaStopData(event.data)) {
    void instance.onQuotaStop(sessionId, readAwbQuotaResetAt(event.data)).catch((err: unknown) => {
      log.warn('note awb quota stop failed', { sessionId, error: String(err) });
    });
  }
}

/** goal-host 的状态广播:目标因 Kwork 额度挂起 = 这次叫停的续跑归它。 */
export function noteGoalStatusForQuota(update: {
  sessionId: string;
  goal: { status: string; lastReason?: string | null } | null;
}): void {
  if (update.goal?.status === 'usageLimited' && update.goal.lastReason === AWB_QUOTA_LAST_REASON) {
    instance?.onGoalTookOver(update.sessionId);
  }
}

/** 发送时被拒(报错带 QUOTA_EXCEEDED,且输入协调器留着可重发的原文)。 */
export function noteAwbQuotaSendRejected(sessionId: string): void {
  void instance?.onSendRejected(sessionId).catch((err: unknown) => {
    log.warn('note awb quota send rejection failed', { sessionId, error: String(err) });
  });
}

/** 会话开始跑新一轮(用户发消息 / 自动续跑本身):排着的续跑作废。 */
export function noteAwbQuotaTurnStarted(sessionId: string): void {
  void instance?.cancel(sessionId).catch(() => undefined);
}

/** 横幅「取消自动继续」/「立即继续」。 */
export async function cancelQuotaAutoResume(sessionId: string): Promise<void> {
  await instance?.cancel(sessionId);
}
