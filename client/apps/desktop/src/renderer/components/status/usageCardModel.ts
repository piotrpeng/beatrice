/** Provider snapshots are adapted here; the card renders only this common presentation model. */
// Modified by the Kwork project.
import type { TFunction } from 'i18next';
import type { CodexRateLimitResetSummary } from '@cindy/maker-shared/session-controls';
import type { RateLimitSnapshot } from '@/hooks/useAccountUsage';
import type { XaiRateLimitSnapshot } from '@/hooks/useXaiRateLimit';
import type { AwbPersonalQuotaWindow } from '@/hooks/useAwbPersonalQuota';
import type { ClaudeSubscriptionUsageSnapshot } from '../../../shared/claudeSubscriptionUsage';
import type { QuotaPace } from '@/lib/quotaPace';
import { formatCompactTokens } from '@/lib/usageFormat';

const PACE_TREND_DELTA_PERCENT = 5;

/** 将 pace 偏差映射成不承诺精确耗尽时间的粗略趋势。 */
export function formatPaceLine(pace: QuotaPace, t: TFunction): string {
  const { deltaPercent } = pace;
  if (deltaPercent > PACE_TREND_DELTA_PERCENT) {
    return t('quotaCard.paceTrendFast');
  }
  if (deltaPercent < -PACE_TREND_DELTA_PERCENT) {
    return t('quotaCard.paceTrendSlow');
  }
  return t('quotaCard.paceTrendNormal');
}

export interface UsageCardWindow {
  key: string;
  title: string;
  window: {
    utilization: number;
    /** Epoch seconds, matching provider reset timestamps. */
    resetsAt?: number | null;
    severity?: string | null;
  };
  /** Only set when the provider supplies a known duration and observation time. */
  paceWindowMinutes?: number;
  detail?: string;
  /** Composition of this window, not independently enforceable quota windows. */
  breakdown?: ReadonlyArray<{ label: string; value: string }>;
  /**
   * 覆盖默认的告警屏幕阅读器文案 —— 默认那对说的是「套餐限额」，对管理员配的
   * 账号额度不成立(用完不是套餐满了，是管理员给的份额用完了)。仅 myQuota 用。
   */
  announcements?: { crit: string; warn: string };
}

export interface UsageCardAccount {
  title?: string;
  planLabel?: string | null;
  windows: UsageCardWindow[];
  details?: string[];
  notices?: Array<{ text: string; tone: 'warn' | 'crit' }>;
  emptyText?: string;
  refreshFailure?: { retry: () => void; retrying: boolean };
  updatedAt?: number | null;
  /** AWB 节点共享订阅说明；本机订阅不填。 */
  note?: string | null;
}

const CODEX_PLAN_LABELS: Record<string, string> = {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro (More)',
  prolite: 'Pro',
  promax: 'Pro (Max)',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
  unknown: 'Unknown',
  self_serve_business_usage_based: 'Self Serve Business Usage Based',
  enterprise_cbp_usage_based: 'Enterprise CBP Usage Based',
};

function formatCodexPlanType(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  return (
    CODEX_PLAN_LABELS[trimmed.toLowerCase()] ??
    trimmed.replace(/[_-]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase())
  );
}

function formatClaudePlan(snapshot: ClaudeSubscriptionUsageSnapshot): string | null {
  const name = typeof snapshot.planDisplayName === 'string' ? snapshot.planDisplayName.trim() : '';
  const type = typeof snapshot.subscriptionType === 'string' ? snapshot.subscriptionType.trim() : '';
  if (name && name.toLowerCase() !== 'max') return name;
  if (type.toLowerCase() === 'max') {
    if (snapshot.planTier === 'max_5x') return 'Max 5×';
    if (snapshot.planTier === 'max_20x') return 'Max 20×';
    return 'Max';
  }
  if (name) return name;
  if (!type) return null;
  return type.charAt(0).toUpperCase() + type.slice(1).toLowerCase();
}

export function formatQuotaResetAt(
  resetsAt: number | null | undefined,
  nowMs: number,
  locale?: string,
): string | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
  const date = new Date(resetsAt * 1000);
  if (!Number.isFinite(date.getTime())) return null;
  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const time = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
  return sameDay
    ? time
    : `${new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date)} ${time}`;
}

/** AWB 个人额度(两个引擎共用的每人 5 小时 token 份额)的卡片窗口。 */
export function myQuotaWindow(
  myQuota: AwbPersonalQuotaWindow | null | undefined,
  t: TFunction,
): UsageCardWindow | null {
  if (!myQuota || !Number.isFinite(myQuota.utilization)) return null;
  return {
    key: 'my-quota',
    title: t('quotaCard.myQuotaLabel', {
      remaining: formatCompactTokens(Math.max(0, Math.floor(myQuota.limit - myQuota.used))),
      limit: formatCompactTokens(Math.max(0, Math.floor(myQuota.limit))),
    }),
    window: myQuota,
    announcements: { crit: 'quotaCard.myQuotaRejected', warn: 'quotaCard.myQuotaWarning' },
  };
}

/** 只有实际用尽或全满时才显示 0% 或 100%。 */
export function roundRemainingQuotaPercent(percent: number): number {
  if (!Number.isFinite(percent) || percent <= 0) return 0;
  if (percent >= 100) return 100;
  return Math.min(99, Math.max(1, Math.round(percent)));
}

/**
 * Claude 订阅(本机或 AWB 节点代查)投影成卡片数据。AWB 个人额度排在最前。
 */
export function buildClaudeUsageCard(
  snapshot: ClaudeSubscriptionUsageSnapshot | null,
  t: TFunction,
  note?: string | null,
  myQuota?: AwbPersonalQuotaWindow | null,
): UsageCardAccount {
  if (!snapshot) return { title: 'Claude', windows: [], emptyText: t('quotaCard.waiting'), note };
  const windows: UsageCardWindow[] = [];
  const add = (
    key: string,
    title: string,
    window: UsageCardWindow['window'] | null | undefined,
    paceWindowMinutes?: number,
    announcements?: UsageCardWindow['announcements'],
  ) => {
    if (window && Number.isFinite(window.utilization))
      windows.push({ key, title, window, paceWindowMinutes, announcements });
  };
  const mine = myQuotaWindow(myQuota, t);
  if (mine) windows.push(mine);
  add('five-hour', t('quotaCard.fiveHourLabel'), snapshot.fiveHour);
  add('seven-day', t('quotaCard.weeklyLabel'), snapshot.sevenDay, 10_080);
  for (const [index, scoped] of (Array.isArray(snapshot.scoped) ? snapshot.scoped : []).entries()) {
    if (!scoped) continue;
    add(
      `scoped-${index}`,
      t('quotaCard.modelWeeklyLabel', { model: scoped.modelDisplayName }),
      scoped,
    );
  }
  const extra = snapshot.extraUsage?.isEnabled ? snapshot.extraUsage : null;
  const extraDetails = extra ? [t('quotaCard.extraUsageEnabled')] : [];
  const hasExtraReading = extra != null && (extra.utilization != null || extra.usedCredits != null);
  const hasProviderWindow = windows.some(window => window.key !== mine?.key);
  if (!hasProviderWindow && extra?.utilization != null) {
    extraDetails.push(t('quotaCard.extraUsageUtilization', { percent: extra.utilization }));
  } else if (!hasProviderWindow && extra?.usedCredits != null) {
    extraDetails.push(extra.usedCredits === 0
      ? t('quotaCard.extraUsageUnused')
      : t('quotaCard.extraUsageCredits', { credits: extra.usedCredits }));
  }
  const rawRateLimitStatus = snapshot.rateLimitStatus;
  const status =
    typeof rawRateLimitStatus === 'string' ? rawRateLimitStatus.trim().toLowerCase() : undefined;
  return {
    title: 'Claude',
    planLabel: formatClaudePlan(snapshot),
    windows,
    updatedAt: snapshot.updatedAt,
    emptyText: windows.length || hasExtraReading ? undefined : t('quotaCard.noWindows'),
    notices:
      status === 'rejected'
        ? [{ text: t('quotaCard.limitRejected'), tone: 'crit' }]
        : status === 'allowed_warning'
          ? [{ text: t('quotaCard.limitWarning'), tone: 'warn' }]
          : [],
    details: extraDetails,
    note,
  };
}

/** Window labels follow the upstream duration, never assume a fixed pair of windows. */
export function quotaWindowLabel(minutes: number | null | undefined, t: TFunction): string {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0)
    return t('todaySpend.codex.limitWindow');
  if (minutes === 10_080) return t('quotaCard.weeklyLabel');
  if (minutes % 1440 === 0) return t('todaySpend.codex.daysWindow', { days: minutes / 1440 });
  if (minutes === 300) return t('quotaCard.fiveHourLabel');
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${Math.round(minutes)}m`;
}

export function buildCodexUsageCard(
  snapshot: RateLimitSnapshot | null,
  resetSummary: CodexRateLimitResetSummary | null,
  t: TFunction,
  nowMs: number,
  locale?: string,
  /** AWB 个人额度;和 Claude 卡片一样排在最前。 */
  myQuota?: AwbPersonalQuotaWindow | null,
): UsageCardAccount {
  const windows: UsageCardWindow[] = [];
  const mine = myQuotaWindow(myQuota, t);
  if (mine) windows.push(mine);
  for (const key of ['primary', 'secondary'] as const) {
    const window = snapshot?.[key];
    if (!window || !Number.isFinite(window.usedPercent)) continue;
    windows.push({
      key,
      title: quotaWindowLabel(window.windowMinutes, t),
      window: { utilization: window.usedPercent, resetsAt: window.resetsAt },
      paceWindowMinutes: window.windowMinutes === 10_080 ? 10_080 : undefined,
    });
  }
  const details: string[] = [];
  const credits = snapshot?.credits;
  const balance =
    typeof credits?.balance === 'string' ? credits.balance.trim().replace(/,/g, '') : '';
  const numericBalance = balance ? Number(balance) : NaN;
  const hasBalance = Number.isFinite(numericBalance);
  if (hasBalance)
    details.push(
      t('todaySpend.codex.creditsLine', {
        credits: numericBalance.toLocaleString(locale, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }),
      }),
    );
  if (credits?.unlimited) details.push(t('todaySpend.codex.balanceUnlimited'));
  else if (credits && !credits.hasCredits) details.push(t('todaySpend.codex.balanceDepleted'));
  else if (credits?.hasCredits && !hasBalance) details.push(t('todaySpend.codex.balanceAvailable'));
  if (resetSummary?.hasResetCreditCount)
    details.push(
      t('todaySpend.codex.resetCreditsAvailableLine', { count: resetSummary.availableCount }),
    );
  const expiryAt = formatQuotaResetAt(resetSummary?.earliestExpiryAt, nowMs, locale);
  if (expiryAt) details.push(t('todaySpend.codex.resetCreditEarliestExpiryLine', { at: expiryAt }));
  const reason = snapshot?.rateLimitReachedType;
  const exhausted = windows.some(({ window }) => window.utilization >= 99.95);
  return {
    title: 'ChatGPT',
    planLabel: formatCodexPlanType(snapshot?.planType),
    windows,
    details,
    updatedAt: snapshot?.updatedAt,
    emptyText: windows.length ? undefined : t('quotaCard.noWindows'),
    notices:
      exhausted && reason && !reason.includes('credits_depleted')
        ? [
            {
              text: t('todaySpend.codex.limitReached', {
                reason: reason
                  .replace(/[_-]+/g, ' ')
                  .replace(/\b\w/g, (char) => char.toUpperCase()),
              }),
              tone: 'crit',
            },
          ]
        : [],
    ...(!snapshot ? { emptyText: t('quotaCard.waiting') } : {}),
  };
}

/**
 * xAI(SuperGrok bridge)—— 尽力档:本仓没有周订阅额度数据源(未接 useXaiSubscriptionUsage),
 * 只有 bridge 抓到的 x-ratelimit-* 头。不显示窗口进度条，只在 details 里列剩余请求/tokens；
 * 两者都拿不到就诚实标注「无订阅额度明细」。
 */
export function buildXaiUsageCard(
  rateLimit: XaiRateLimitSnapshot | null,
  t: TFunction,
): UsageCardAccount {
  const details: string[] = [];
  if (
    rateLimit &&
    typeof rateLimit.remainingRequests === 'number' &&
    typeof rateLimit.limitRequests === 'number'
  ) {
    details.push(
      t('todaySpend.xai.requestsLine', {
        remaining: rateLimit.remainingRequests.toLocaleString(),
        limit: rateLimit.limitRequests.toLocaleString(),
      }),
    );
  }
  if (
    rateLimit &&
    typeof rateLimit.remainingTokens === 'number' &&
    typeof rateLimit.limitTokens === 'number'
  ) {
    details.push(
      t('todaySpend.xai.tokensLine', {
        remaining: formatCompactTokens(rateLimit.remainingTokens),
        limit: formatCompactTokens(rateLimit.limitTokens),
      }),
    );
  }
  return {
    title: 'Grok',
    windows: [],
    details,
    emptyText: details.length ? undefined : t('todaySpend.xai.noQuotaDetail'),
  };
}
