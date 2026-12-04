/**
 * TodaySpendChip — 右下角用量指示器与所有渠道共用的悬浮卡片入口。
 *
 * 主指标显示当前渠道的配额与任务累计金额，详情统一交给 QuotaHoverCard。
 * 供应商快照在 usageCardModel 中投影；实际费用、订阅价值估算与 Token 保持各自语义。
 * 订阅点击打开对应看板；无看板的渠道点击查看卡片。远程任务不借用本机账号配额。
 *
 * AWB 会话(awb:// 工作区与 ssh:// 项目)的额度事实在 Server:Claude 订阅走节点代查
 * (useAwbClaudeSubscriptionUsage,与本机订阅同一套卡片渲染,只多一行共享说明);
 * Codex 走哪种形态由节点 catalog 的 auth_mode 决定,不靠本机猜。
 */
// Modified by the Kwork project.

import React from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { summarizeCodexRateLimitReset } from '@cindy/maker-shared/session-controls';

import { cn } from '@/lib/utils';
import { handOffTabFromCard } from '@/lib/focusTraversal';
import {
  DAILY_SOFT_LIMIT_FACTOR,
  formatCompactMoney,
  formatCompactTokens,
  formatModelShort,
  formatTurnCostMoney,
  formatTurnCostUsd,
} from '@/lib/usageFormat';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  registerStatusBarCard,
  STATUS_CARD_HOVER_OPEN_DELAY_MS,
  STATUS_CARD_HOVER_CLOSE_GRACE_MS,
  type StatusBarCardHandle,
} from '@/lib/statusBarCards';
import { useApiKey } from '@/hooks/useApiKey';
import { useClaudeOAuthConnected } from '@/hooks/useClaudeOAuthConnected';
import { useClaudeSessionRoute } from '@/hooks/useClaudeSessionRoute';
import { useSessionUsageMoney, type SessionUsageMoney } from '@/hooks/useSessionUsageMoney';
import { useAwbSessionTokens } from '@/hooks/useAwbSessionTokens';
import { useSessionTokens } from '@/hooks/useSessionTokens';
import { useChatDisplaySnapshot } from '@/components/chat/ChatDisplaySnapshotContext';
import {
  requestCodexAccountRefresh,
  useAccountUsage,
  useCodexAccountRefreshStatus,
  type RateLimitSnapshot,
} from '@/hooks/useAccountUsage';
import {
  useClaudeAccountUsage,
  type ClaudeAccountUsageSnapshot,
} from '@/hooks/useClaudeAccountUsage';
import { useModelAccessCreditUsage } from '@/hooks/useModelAccessCreditUsage';
import { resolveCreditTotals, type CreditTotals } from '@/lib/creditPoolTotals';
import {
  requestClaudeSubscriptionRefresh,
  useClaudeSubscriptionUsage,
  type ClaudeSubscriptionUsageSnapshot,
} from '@/hooks/useClaudeSubscriptionUsage';
import { useAwbClaudeSubscriptionUsage } from '@/hooks/useAwbClaudeSubscriptionUsage';
import { getAwbUsageGeneration } from '@/hooks/awbUsageIdentity';
import { retryAwbPersonalQuota, useAwbPersonalQuota, useAwbPersonalQuotaStatus, type AwbPersonalQuotaWindow } from '@/hooks/useAwbPersonalQuota';
import { useAwbRemoteCatalog } from '@/hooks/useAwbRemoteCatalog';
import {
  isClaudeSubscriptionRejected,
  isClaudeUsageWindowAlerting,
  matchScopedWindowForModel,
  type ClaudeUsageWindow,
} from '../../../shared/claudeSubscriptionUsage';
import { isAwbBackedSession } from '../../../shared/awbProfile';
import { useCodexRuntimeRoute } from '@/hooks/useCodexRuntimeRoute';
import { useCodexRateLimits } from '@/hooks/useCodexRateLimits';
import { useXaiRateLimit } from '@/hooks/useXaiRateLimit';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import {
  formatOutputTokenRate,
  formatTurnDuration,
  getTurnUsageSuggestion,
} from '@/lib/turnUsageTooltip';
import { aggregateAssistantTurnUsageDetails } from '@/lib/userTurnUsage';
import type { TurnUsageDetails } from '../../../shared/turnUsageDetails';
import {
  DEFAULT_USAGE_CURRENCY,
  gatewayMoney,
  type RegionalMoney,
} from '../../../shared/regionalMoney';
import { CHATGPT_MODEL_PREFIX, XAI_MODEL_PREFIX } from '../../../shared/subscriptionModels';
import {
  RESET_PENDING_MAX_MS,
  computeCountdownTickDelayMs,
  useQuotaResetRollup,
  type ChipWindowSlot,
} from './quotaResetRollup';
import {
  QuotaHoverCard,
  type QuotaHoverCardSessionUsage,
  type QuotaHoverCardTurnUsage,
} from './QuotaHoverCard';
import { QuotaResetConfetti } from './QuotaResetConfetti';
import { quotaFullCelebrations } from './quotaFullCelebrations';
import {
  buildClaudeUsageCard,
  buildCodexUsageCard,
  buildXaiUsageCard,
  myQuotaWindow,
  roundRemainingQuotaPercent,
  type UsageCardAccount,
} from './usageCardModel';

// XD 网关 / 托管账号之前会跳到内部用量看板(内部域名)—— 开源前移除该硬编码。
// 登录随凭据只下发 { endpoint, apiKey }(见 main/model-access/credentialsSync.ts),不含
// 看板地址;推理 endpoint 与看板 console 不同源、无法从中推导。故网关账号暂无看板可跳
// (点击无反应)。
// TODO(后续): 若 model-access-server 在下发凭据时附带看板地址(按个人 / 企业租户区分的
// usageDashboardUrl / consoleUrl),据此恢复网关账号的跳转 + tooltip 链接行
// (i18n 文案 todaySpend.openProxyUsage 已保留待复用,勿当死 key 删)。
const CODEX_USAGE_DASHBOARD_URL = 'https://chatgpt.com/codex/settings/usage';
const XAI_ACCOUNT_URL = 'https://accounts.x.ai';
const CLAUDE_USAGE_DASHBOARD_URL = 'https://claude.ai/settings/usage';

type MetricKey = 'daily' | 'monthly' | 'credit' | 'session';
// credit 排在 session 左边 —— 账号额度是"还能用多少"的前提, 本对话花费是它的增量。
// daily / monthly 与 credit 来自服务端两种不同的额度语义(周期配额 vs 额度池账本),
// 按账号所属租户二选一下发, 两组互斥, 同一形态下不会都占位。
const PRIMARY_GATEWAY_METRICS: readonly MetricKey[] = ['daily', 'credit', 'session'];
const DAY_MS = 24 * 60 * 60 * 1000;
/** 不下发 windowMinutes 的 Claude 5h / 周限窗口的固定长度。 */
const FIVE_HOUR_WINDOW_MINUTES = 5 * 60;
const WEEKLY_WINDOW_MINUTES = 7 * 24 * 60;
const DEFAULT_MONEY_SYMBOL = DEFAULT_USAGE_CURRENCY === 'CNY' ? '¥' : '$';
const DEFAULT_MONEY_PLACEHOLDER = `${DEFAULT_MONEY_SYMBOL}—`;

// 软日限额系数 + 紧凑金额格式化已抽到 lib/usageFormat.ts (与首页仪表盘共用同口径)。

/** chip / tooltip 共用: 一个 metric 的最终展示形态。 */
interface MetricSlot {
  /** "今日 $47/$300" / "本会话 $3.03" 这种成品字符串, 可用直接 render。 */
  label: string;
  /** tooltip 里使用的解释文案;不填则复用 label。 */
  tooltipLabel?: string;
  /** 是否有数据 — false 时不参与渲染 (无论 chip 还是 tooltip), 由调用方过滤。 */
  available: boolean;
}

/**
 * 把候选 metric 一次性算好 (label + 是否可用)。
 *   - daily / monthly: 需 claudeQuota 在线 (LiteLLM 语义租户); 否则 available=false
 *   - credit: 需三池账本汇总出非零总额 (个人租户); 否则 available=false
 *   - session: 需 sessionCostUsd > 0; 否则 available=false
 *
 * chip 段 / 卡片 details 都从这里拿, 主显指标固定, 其它可用指标进卡片。
 */
function computeMetricSlots(
  claudeQuota: ClaudeAccountUsageSnapshot | null,
  creditTotals: CreditTotals | null,
  sessionLabel: string | null,
  t: TFunction,
): Record<MetricKey, MetricSlot> {
  const slots: Record<MetricKey, MetricSlot> = {
    daily: {
      label: t('todaySpend.dailyLimitLabel', {
        spend: DEFAULT_MONEY_PLACEHOLDER,
        limit: DEFAULT_MONEY_PLACEHOLDER,
      }),
      available: false,
    },
    monthly: {
      label: t('todaySpend.monthlyLimitLabel', {
        spend: DEFAULT_MONEY_PLACEHOLDER,
        limit: DEFAULT_MONEY_PLACEHOLDER,
      }),
      available: false,
    },
    credit: {
      label: t('todaySpend.creditLabel', {
        used: DEFAULT_MONEY_PLACEHOLDER,
        total: DEFAULT_MONEY_PLACEHOLDER,
      }),
      available: false,
    },
    session: {
      label: t('todaySpend.sessionCostLabel', { cost: DEFAULT_MONEY_PLACEHOLDER }),
      available: false,
    },
  };

  // 额度池账本没有周期概念(订阅发放 + 充值 + 赠送), 所以不派生日均软限额。
  // 账本历史缺失的池按余额兜底(见 resolveCreditTotals), 保证「总额 − 已用」恒等于
  // 设置页那个可用余额, chip 上永远是两个数、不退化成单值。
  //
  // 币种走 gatewayMoney 的默认值(DEFAULT_USAGE_CURRENCY = 按发行区域)。这三池是
  // Kwork 自己的计费账本, 与账单页 BILLING_CURRENCY 同一笔钱、必须同口径 —— 不能
  // 改用 Gateway 目录下发的币种, 否则同一笔余额在两个界面显示成不同货币。
  if (creditTotals) {
    const used = formatCompactMoney(gatewayMoney(creditTotals.used));
    const total = formatCompactMoney(gatewayMoney(creditTotals.total));
    slots.credit = {
      label: t('todaySpend.creditLabel', { used, total }),
      tooltipLabel: t('todaySpend.tooltip.creditUsed', { used, total }),
      available: true,
    };
  }

  if (claudeQuota && claudeQuota.maxBudget > 0) {
    // monthly 永远跟 cycle 一起拿到; daily 走单独 endpoint 可能拉不到 (todaySpend=null) → 隐藏
    slots.monthly = {
      label: t('todaySpend.monthlyLimitLabel', {
        spend: formatCompactMoney(gatewayMoney(claudeQuota.spend, claudeQuota.currency)),
        limit: formatCompactMoney(gatewayMoney(claudeQuota.maxBudget, claudeQuota.currency)),
      }),
      available: true,
    };
    if (typeof claudeQuota.todaySpend === 'number') {
      const softLimit = (claudeQuota.maxBudget / 30) * DAILY_SOFT_LIMIT_FACTOR;
      slots.daily = {
        label: t('todaySpend.dailyLimitLabel', {
          spend: formatCompactMoney(gatewayMoney(claudeQuota.todaySpend, claudeQuota.currency)),
          limit: formatCompactMoney(gatewayMoney(softLimit, claudeQuota.currency)),
        }),
        available: true,
      };
    }
  }

  if (sessionLabel) {
    slots.session = {
      label: sessionLabel,
      tooltipLabel: sessionLabel,
      available: true,
    };
  }

  return slots;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

/**
 * chip 主体用的紧凑剩余时长(距 reset 还有多久): 单级精度 + 向上取整 ——
 * 「7天」/「3小时」/「45分钟」/「41秒」。Codex 与 Claude 订阅两种形态统一用它当窗口
 * label(所有限额窗口都算给用户);无数据 / 已过期 → null, 调用方回退窗口名。
 * 天级向上取整与 Codex 既有 getDaysUntilReset 口径一致(剩 6天10小时 → 7天)。
 * 最后一分钟降到秒级, 配合秒级 tick(computeCountdownTickDelayMs)逐秒走动。
 *
 * windowMinutes 已知时剩余时长以窗口长度封顶: 窗口刚重置时 resetsAt 可能因服务端
 * 取整或时钟偏差比 now 晚出窗口长度一点点, 向上取整会把 7 天周限显示成「8天」。
 */
export function formatCompactTimeUntilReset(
  epochSeconds: number | null | undefined,
  nowMs: number,
  t: TFunction,
  windowMinutes?: number | null,
): string | null {
  if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds) || epochSeconds <= 0) {
    return null;
  }
  let remainMs = epochSeconds * 1000 - nowMs;
  if (remainMs <= 0) return null;
  if (typeof windowMinutes === 'number' && Number.isFinite(windowMinutes) && windowMinutes > 0) {
    remainMs = Math.min(remainMs, windowMinutes * 60_000);
  }
  if (remainMs >= DAY_MS) {
    return `${Math.ceil(remainMs / DAY_MS)}${t('todaySpend.unit.day')}`;
  }
  if (remainMs >= 60 * 60 * 1000) {
    return `${Math.ceil(remainMs / (60 * 60 * 1000))}${t('todaySpend.unit.hour')}`;
  }
  if (remainMs >= 60_000) {
    return `${Math.ceil(remainMs / 60_000)}${t('todaySpend.unit.minute')}`;
  }
  return `${Math.max(1, Math.ceil(remainMs / 1000))}${t('todaySpend.unit.second')}`;
}

/** epoch 秒 → ms;无效值 → null(重置滚动动画与 tick 节奏都以 ms 为准)。 */
function toEpochMs(epochSeconds: number | null | undefined): number | null {
  if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds) || epochSeconds <= 0) {
    return null;
  }
  return epochSeconds * 1000;
}

/**
 * chip 上一个限额窗口段的素材: 倒计时 label + 数值化剩余百分比 + 窗口身份/reset
 * 时点(useQuotaResetRollup 检测重置并驱动 0% → 100% 滚动动画的输入)。
 * Codex 订阅与 Claude 订阅两种形态共用, 成品字符串在组件里统一格式化。
 */
interface ChipWindowSegment extends ChipWindowSlot {
  label: string;
  /**
   * 倒计时已过点、快照还停在上个周期 —— 悬念期: 段显示「重置中…」(呼吸省略号)
   * 而不是僵住的旧百分比, 新快照落地时由重置滚动动画揭晓。
   */
  resetPending: boolean;
  /** 本窗口自身达到告警条件:chip 只把这一段的剩余百分比染红, 其余段保持常色。 */
  alerting: boolean;
}

// 悬念期上限常量在 quotaResetRollup.ts(tick 节奏要踩着超时边界调度, 判定与
// 调度共用同一 RESET_PENDING_MAX_MS)。超时回落旧值 + 窗口名展示后, 新快照
// 到达时重置滚动动画照常触发。

/**
 * 悬念期判定: 有 reset 时点且已过(未超时), 快照仍是过点前的旧周期数据。
 * 超时侧用严格小于 —— tick 调度会把一跳精确排在超时边界上
 * (computeCountdownTickDelayMs), 边界 tick 必须判定为「已超时」当场退出悬念,
 * 含等号会让它再等一轮慢 tick(多挂最长一分钟)。
 */
function isResetPending(resetsAtMs: number | null, nowMs: number): boolean {
  return (
    typeof resetsAtMs === 'number' &&
    resetsAtMs <= nowMs &&
    nowMs - resetsAtMs < RESET_PENDING_MAX_MS
  );
}

function formatWindowLabel(
  window: RateLimitSnapshot['primary'],
  fallback: string,
  t: TFunction,
  nowMs: number,
  options?: { preferResetCountdown?: boolean },
): string {
  // chip 模式: label 直接用距 reset 的剩余时长(所有限额窗口都算给用户);
  // 无 reset 数据时回退下面的窗口名派生链。
  if (options?.preferResetCountdown) {
    const countdown = formatCompactTimeUntilReset(
      window?.resetsAt,
      nowMs,
      t,
      window?.windowMinutes,
    );
    if (countdown !== null) return countdown;
  }

  const minutes = window?.windowMinutes;
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) {
    return fallback;
  }
  if (minutes % (24 * 60) === 0) {
    const days = minutes / (24 * 60);
    if (options?.preferResetCountdown || days < 7) {
      return t('todaySpend.codex.daysWindow', { days });
    }
  }
  if (minutes >= 7 * 24 * 60) return t('todaySpend.codex.weekWindow');
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${Math.round(minutes)}m`;
}

/** Codex 订阅 chip 的单个窗口段素材;窗口缺失 / 百分比不可解析 → null。 */
function toCodexChipWindow(
  slotKey: 'primary' | 'secondary',
  window: RateLimitSnapshot['primary'],
  t: TFunction,
  nowMs: number,
): ChipWindowSegment | null {
  if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) {
    return null;
  }
  const resetsAtMs = toEpochMs(window.resetsAt);
  return {
    // 身份 key 带 windowMinutes: 上游调整窗口策略(如换掉 5h 窗)时视为新窗口,
    // 只重置动画基线, 不误触重置滚动。
    key: `codex-${slotKey}:${window.windowMinutes ?? 'na'}`,
    label: formatWindowLabel(window, t('todaySpend.codex.limitWindow'), t, nowMs, {
      preferResetCountdown: true,
    }),
    remainingPercent: 100 - clampPercent(window.usedPercent),
    resetsAtMs,
    resetPending: isResetPending(resetsAtMs, nowMs),
    // Codex 窗口的告警走 chip 兜底(shouldShowCodexLimitReachedReason 之类的整体信号),
    // 不逐窗口染红 —— 与 Claude 不同源, 本轮只改 Claude 的判据。
    alerting: false,
  };
}

/**
 * 个人额度(AWB 节点下发,两个引擎共用的每人 5 小时 token 份额)的 5h 段:
 * 与引擎 5h 窗口同口径(倒计时 label、告警判定),身份 key 与引擎窗口区分。
 */
function toMyQuotaChipWindow(
  myQuota: AwbPersonalQuotaWindow,
  t: TFunction,
  nowMs: number,
): ChipWindowSegment {
  const countdown = formatCompactTimeUntilReset(myQuota.resetsAt, nowMs, t, FIVE_HOUR_WINDOW_MINUTES);
  const resetsAtMs = toEpochMs(myQuota.resetsAt);
  return {
    key: `awb-my-quota:${getAwbUsageGeneration()}`,
    label: countdown ?? '5h',
    remainingPercent: 100 - clampPercent(myQuota.utilization),
    resetsAtMs,
    resetPending: false,
    alerting: isClaudeUsageWindowAlerting(myQuota),
  };
}

/**
 * 引擎窗口是不是 5 小时窗口。窗口长度(windowMinutes)优先:只带周限的账号 app-server
 * 会把 10080 分钟的周限放在 primary 槽位里,不能再按槽位当成 5 小时。分钟数缺失时
 * 沿用槽位口径(primary 是 5 小时)。
 */
function isCodexFiveHourWindow(
  slot: 'primary' | 'secondary',
  window: RateLimitSnapshot['primary'],
): boolean {
  if (!window) return false;
  if (typeof window.windowMinutes === 'number') {
    return window.windowMinutes === FIVE_HOUR_WINDOW_MINUTES;
  }
  return slot === 'primary';
}

/**
 * chip 段素材 (Codex 订阅): label 是距 reset 的倒计时(最后一分钟逐秒走动)。
 * 有个人额度时 5h 段换成它,引擎里的 5 小时窗口被它替代,其余窗口(周限)照常显示。
 */
function getCodexChipWindows(
  snapshot: RateLimitSnapshot | null,
  personalWindow: ChipWindowSegment | null,
  t: TFunction,
  nowMs: number,
): ChipWindowSegment[] {
  const engineWindows = (['primary', 'secondary'] as const).flatMap((slot) => {
    const window = snapshot?.[slot];
    if (personalWindow && isCodexFiveHourWindow(slot, window)) return [];
    const segment = toCodexChipWindow(slot, window, t, nowMs);
    if (!segment) return [];
    return [{
      ...segment,
      // 相同长度的窗口也可能属于不同账号、数据源或模型桶,不能跨额度比较。
      key: JSON.stringify([
        segment.key,
        snapshot?.accountId ?? null,
        snapshot?.source ?? null,
        snapshot?.limitId ?? null,
      ]),
    }];
  });
  return personalWindow ? [personalWindow, ...engineWindows.slice(0, 1)] : engineWindows;
}

function getGatewayChipSegments(slots: Record<MetricKey, MetricSlot>): string[] {
  return PRIMARY_GATEWAY_METRICS.filter((key) => slots[key].available).map(
    (key) => slots[key].label,
  );
}

function hasPositiveSessionTokens(sessionTokens: number | null): boolean {
  return typeof sessionTokens === 'number' && Number.isFinite(sessionTokens) && sessionTokens > 0;
}

function getCodexApiEmptyState(
  latestTurnUsage: LatestTurnUsageSummary | null,
): 'no-usage' | 'unavailable' {
  // A completed assistant turn without a persisted USD/token value means the
  // session has usage data, but the billing data has not been recovered yet.
  return latestTurnUsage ? 'unavailable' : 'no-usage';
}

// ── Claude 订阅 (Anthropic OAuth,本机或 AWB 节点代查) 形态 ──────────────────────
// 主 chip 方案 B: 5h 剩余% · 当前模型周限剩余% (weekly_scoped 按模型家族匹配, 匹配
// 不到回退总周限并标注口径) · 本会话价值 $。utilization 语义 = 已用百分比 (0-100)。

/**
 * 当前会话生效的周限窗口: 命中当前模型的 weekly_scoped 条目优先 (label 带模型名,
 * 如 "Fable 周限"), 否则回退总周限 —— 两种 label 口径可区分, 绝不臆造数字。
 * modelDisplayName 仅 scoped 命中时有, chip 倒计时 label 用它拼「Fable 7天」。
 */
function resolveClaudeWeeklyWindow(
  snapshot: ClaudeSubscriptionUsageSnapshot,
  modelId: string | null | undefined,
  t: TFunction,
): { label: string; window: ClaudeUsageWindow; modelDisplayName?: string } | null {
  const scoped = matchScopedWindowForModel(snapshot.scoped, modelId);
  if (scoped) {
    return {
      label: t('todaySpend.claude.modelWeeklyLabel', { model: scoped.modelDisplayName }),
      window: scoped,
      modelDisplayName: scoped.modelDisplayName,
    };
  }
  if (snapshot.sevenDay) {
    return { label: t('todaySpend.claude.weeklyLabel'), window: snapshot.sevenDay };
  }
  return null;
}

/**
 * chip 段素材 (方案 B + 倒计时 label): 窗口 label 直接用距 reset 的剩余时长 ——
 * 「3小时 剩余 45% · Fable 7天 剩余 78%」;scoped 命中时时长前带模型名标注口径。
 * 无 reset 数据回退窗口名 (5h / Fable 周限 / 周限), 绝不显示算不出的时间。
 * 剩余百分比留数值形态, 由组件经 useQuotaResetRollup(重置滚动动画)后再格式化。
 */
function getClaudeChipWindows(
  snapshot: ClaudeSubscriptionUsageSnapshot | null,
  modelId: string | null | undefined,
  t: TFunction,
  nowMs: number,
  personalWindow: ChipWindowSegment | null,
): ChipWindowSegment[] {
  if (!snapshot) return personalWindow ? [personalWindow] : [];
  const windows: ChipWindowSegment[] = [];
  const fiveHour = personalWindow ? null : snapshot.fiveHour;
  if (
    fiveHour &&
    typeof fiveHour.utilization === 'number' &&
    Number.isFinite(fiveHour.utilization)
  ) {
    const countdown = formatCompactTimeUntilReset(
      fiveHour.resetsAt,
      nowMs,
      t,
      FIVE_HOUR_WINDOW_MINUTES,
    );
    const resetsAtMs = toEpochMs(fiveHour.resetsAt);
    windows.push({
      key: 'claude-5h',
      label: countdown ?? '5h',
      remainingPercent: 100 - clampPercent(fiveHour.utilization),
      resetsAtMs,
      resetPending: isResetPending(resetsAtMs, nowMs),
      alerting: isClaudeUsageWindowAlerting(fiveHour),
    });
  }
  const weekly = resolveClaudeWeeklyWindow(snapshot, modelId, t);
  if (
    weekly &&
    typeof weekly.window.utilization === 'number' &&
    Number.isFinite(weekly.window.utilization)
  ) {
    const countdown = formatCompactTimeUntilReset(
      weekly.window.resetsAt,
      nowMs,
      t,
      WEEKLY_WINDOW_MINUTES,
    );
    const label = countdown
      ? weekly.modelDisplayName
        ? `${weekly.modelDisplayName} ${countdown}`
        : countdown
      : weekly.label;
    const resetsAtMs = toEpochMs(weekly.window.resetsAt);
    windows.push({
      // 身份 key 区分总周限与各 scoped 周限: 切模型导致窗口切换时只重置动画基线。
      key: weekly.modelDisplayName
        ? `claude-weekly:${weekly.modelDisplayName}`
        : 'claude-weekly:total',
      label,
      remainingPercent: 100 - clampPercent(weekly.window.utilization),
      resetsAtMs,
      resetPending: isResetPending(resetsAtMs, nowMs),
      alerting: isClaudeUsageWindowAlerting(weekly.window),
    });
  }
  const totalWeek = snapshot.sevenDay;
  if (weekly?.modelDisplayName && totalWeek && Number.isFinite(totalWeek.utilization) &&
      isClaudeUsageWindowAlerting(totalWeek)) {
    const resetsAtMs = toEpochMs(totalWeek.resetsAt);
    windows.push({
      key: 'claude-weekly:total',
      label: t('todaySpend.claude.weeklyLabel'),
      remainingPercent: 100 - clampPercent(totalWeek.utilization),
      resetsAtMs,
      resetPending: isResetPending(resetsAtMs, nowMs),
      alerting: true,
    });
  }
  const engineWindows = windows.map((window) => ({
    ...window,
    // 相同窗口也可能属于不同账号(AWB 节点切换共享订阅、本机切换登录账号):不能跨账号
    // 比较百分比,身份 key 带上 accountFingerprint 后切账号只重置动画基线,不误触撒花。
    key: JSON.stringify([window.key, snapshot.accountFingerprint ?? null]),
  }));
  return personalWindow ? [personalWindow, ...engineWindows] : engineWindows;
}

// 告警判定 (chip 变红的口径 + allowed_warning 为何不染红、为何不用 representativeClaim
// 的取舍) 已收进 shared/claudeSubscriptionUsage.ts 的
// isClaudeSubscriptionAlerting (纯数据判定, 有直接单测)。

/** 最近一轮 tooltip 使用的 assistant 消息明细。 */
interface LatestTurnUsageSummary {
  /** 这一轮的 assistant 消息 id;变了就是又收尾了一轮。 */
  turnKey: string;
  money?: RegionalMoney;
  costUsd?: number;
  isEstimate?: boolean;
  isUserTurnTotal: boolean;
  details: TurnUsageDetails;
}

function formatTurnUsagePercent(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  const percent = Math.min(100, Math.max(0, value * 100));
  if (Math.abs(percent - Math.round(percent)) < 0.05) return `${Math.round(percent)}%`;
  return `${percent.toFixed(1).replace(/\.0$/, '')}%`;
}

function formatQuotaCacheLine(details: TurnUsageDetails, t: TFunction): string {
  const read = formatCompactTokens(Math.max(0, Math.floor(details.cacheReadTokens)));
  const create = formatCompactTokens(Math.max(0, Math.floor(details.cacheCreateTokens)));
  const rate = formatTurnUsagePercent(details.cacheHitRate);
  const localized = t(rate ? 'usageDetails.cacheLine' : 'usageDetails.cacheLineNoRate', {
    read,
    create,
    rate: rate ?? '',
  });

  // 卡片左列已有“缓存”标题，复用既有 i18n 后去掉重复前缀；中文再收成示意稿的短标签。
  return localized
    .replace(/^[^:：]+[:：]\s*/, '')
    .replace(/^读取\s/, '读 ')
    .replace(' · 写入 ', ' · 写 ')
    .replace(' · 命中率 ', ' · 命中 ');
}

function quotaTurnModel(details: TurnUsageDetails, t: TFunction): string | null {
  if (details.model) return details.model;
  if (details.models?.length === 1) return details.models[0];
  if (details.models && details.models.length > 1) {
    return t('usageDetails.multipleModels', { count: details.models.length });
  }
  return null;
}

function toQuotaHoverCardTurnUsage(
  summary: LatestTurnUsageSummary | null,
  t: TFunction,
): QuotaHoverCardTurnUsage | null {
  if (!summary) return null;
  const { details } = summary;
  const costText = summary.money
    ? formatTurnCostMoney(summary.money)
    : summary.costUsd != null
      ? formatTurnCostUsd(summary.costUsd)
      : null;

  return {
    costText,
    costIsEstimate: summary.isEstimate,
    isUserTurnTotal: summary.isUserTurnTotal,
    totalTokensText: formatCompactTokens(Math.max(0, Math.floor(details.totalTokens))),
    inputTokensText: formatCompactTokens(details.inputTokens),
    outputTokensText: formatCompactTokens(details.outputTokens),
    outputRateText: formatOutputTokenRate(details),
    turnDurationText:
      typeof details.turnDurationMs === 'number'
        ? formatTurnDuration(details.turnDurationMs, t)
        : null,
    cacheLineText: formatQuotaCacheLine(details, t),
    model: quotaTurnModel(details, t),
    ...(details.perModelCost
      ? {
          perModelCost: details.perModelCost.map((entry) => ({
            model: formatModelShort(entry.model),
            costText: formatTurnCostMoney(entry.money),
          })),
        }
      : {}),
    suggestionText: getTurnUsageSuggestion(details, t),
  };
}

/** 把会话金额投影成卡片数据；混合合计保留实际费用与价值估算两条构成。 */
function toQuotaHoverCardSessionUsage(
  sessionUsage: SessionUsageMoney,
  sessionTokens: number | null,
): QuotaHoverCardSessionUsage | null {
  const { actualMoney, estimatedValueMoney, totalMoney } = sessionUsage;
  if (
    !actualMoney?.amount &&
    !estimatedValueMoney?.amount &&
    !hasPositiveSessionTokens(sessionTokens)
  )
    return null;

  return {
    costText: totalMoney?.amount ? formatTurnCostMoney(totalMoney) : null,
    tokensText: hasPositiveSessionTokens(sessionTokens)
      ? formatCompactTokens(Math.floor(sessionTokens!))
      : null,
    // approximate 只说明金额精度，不能把第三方参考价的实际费用改成订阅价值语义。
    // 纯价值估算优先信任 kind；兼容旧投影时再以唯一存在的估值分量兜底。
    costIsEstimate:
      totalMoney?.kind === 'value-estimate' ||
      Boolean(!actualMoney?.amount && estimatedValueMoney?.amount),
    ...(actualMoney?.amount ? { actualCostText: formatTurnCostMoney(actualMoney) } : {}),
    ...(estimatedValueMoney?.amount
      ? { estimatedValueText: formatTurnCostMoney(estimatedValueMoney) }
      : {}),
  };
}

function findLatestTurnUsageSummary(messages: ChatMessage[]): LatestTurnUsageSummary | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'assistant' || !message.turnUsageDetails) continue;
    const userTurnMoney = message.userTurnMoney?.amount ? message.userTurnMoney : undefined;
    const userTurnCostUsd =
      typeof message.userTurnCostUsd === 'number' && message.userTurnCostUsd > 0
        ? message.userTurnCostUsd
        : undefined;
    const displayedMoney = userTurnMoney ?? message.turnMoney;
    return {
      turnKey: message.clientId,
      ...(userTurnMoney
        ? { money: userTurnMoney }
        : userTurnCostUsd != null
          ? { costUsd: userTurnCostUsd }
          : message.turnMoney?.amount
            ? { money: message.turnMoney }
            : typeof message.turnCostUsd === 'number' && message.turnCostUsd > 0
              ? { costUsd: message.turnCostUsd }
              : {}),
      ...((userTurnMoney || userTurnCostUsd != null
        ? message.userTurnCostIsEstimate
        : message.turnCostIsEstimate) === true || displayedMoney?.kind === 'value-estimate'
        ? { isEstimate: true }
        : {}),
      isUserTurnTotal: Boolean(userTurnMoney || userTurnCostUsd != null),
      // Amount and token/model detail now describe the same visible user turn.
      // Raw segment costs remain persisted for billing and analytics, but are
      // an implementation detail rather than a second user-facing total.
      details:
        aggregateAssistantTurnUsageDetails(messages, message.clientId) ?? message.turnUsageDetails,
    };
  }
  return null;
}

function useLatestTurnUsageSummary(sessionId: string | undefined): LatestTurnUsageSummary | null {
  const displaySnapshot = useChatDisplaySnapshot(sessionId);
  const displaySummary = React.useMemo(
    () => (displaySnapshot ? findLatestTurnUsageSummary(displaySnapshot.messages) : null),
    [displaySnapshot],
  );
  const [summary, setSummary] = React.useState<LatestTurnUsageSummary | null>(() => {
    if (!sessionId) return null;
    return findLatestTurnUsageSummary(makerChatStore.getSnapshot(sessionId).messages);
  });

  React.useEffect(() => {
    if (displaySnapshot) return undefined;
    if (!sessionId) {
      setSummary(null);
      return undefined;
    }
    const update = () => {
      setSummary(findLatestTurnUsageSummary(makerChatStore.getSnapshot(sessionId).messages));
    };
    update();
    return makerChatStore.subscribe(sessionId, update);
  }, [displaySnapshot, sessionId]);

  return displaySnapshot ? displaySummary : summary;
}

/** 文案里剩余百分比的占位符: 先整句翻译, 再把它换成独立节点, 语序跟随各语言。 */
const REMAINING_PLACEHOLDER = '';

function interpolateRemaining(text: string, remaining: React.ReactNode): React.ReactNode {
  const index = text.indexOf(REMAINING_PLACEHOLDER);
  if (index < 0) return text;
  return (
    <>
      {text.slice(0, index)}
      {remaining}
      {text.slice(index + REMAINING_PLACEHOLDER.length)}
    </>
  );
}

function renderSegmentedLabel(segments: React.ReactNode[], wrap = false): React.ReactNode {
  if (wrap) return segments.map((segment, index) => (
    <span key={index} className="inline-flex min-h-5 items-center whitespace-nowrap tabular-nums">
      {segment}
      {index < segments.length - 1 && (
        <span aria-hidden="true" className="mx-2 inline-block h-3 w-px bg-current opacity-30" />
      )}
    </span>
  ));
  return segments.map((seg, i) => (
    <React.Fragment key={i}>
      {i > 0 && (
        <span aria-hidden="true" className="mx-2 inline-block h-3 w-px bg-current opacity-30" />
      )}
      <span className="tabular-nums">{seg}</span>
    </React.Fragment>
  ));
}

interface TodaySpendChipProps {
  vendorKey?: 'cc' | 'codex' | 'pi';
  /** 当前会话模型;codex/ 折扣 GPT 恒走 gateway API, 即使 oauth-bearer spawn 也按 API 形态显示。 */
  modelId?: string | null;
  /**
   * 本会话显式选定的供应商('anthropic' / 'openai' / 'xd' / null=默认路由)。
   * 决定计费形态:cc 选了 'anthropic' = 走订阅(抑制网关 quota);cc 默认路由的形态由
   * 本机有无网关 key 决定(无 key → proxy 直连 Anthropic, 同为订阅);codex 选了 'xd'
   * = 走网关（显示当前 region 币种）。与 register.ts 的
   * isClaudeSubscriptionSession / isSubscriptionValue 同口径。
   */
  providerId?: string | null;
  /** session 金额初值；展示层会与消息中的价值估算合并，不依赖当前 provider。 */
  sessionId?: string;
  /** 来自 session.totalCostUsd（sessionService.get 拿到）— mount 后由 IPC push 更新。 */
  sessionInitialMoney?: RegionalMoney | null;
  sessionInitialCostUsd?: number | null;
  /** 来自 session.totalTokenUsage（sessionService.get 拿到）— mount 后由 IPC push 更新。 */
  sessionInitialTokens?: number | null;
  /** 远端 Codex 由远端 daemon 路由,本机不能拿本地 app-server route / 账号快照来归类。 */
  remoteHostId?: string | null;
  /** 会话 cwd。`ssh://host/dir` = Kwork Server 托管的 SSH 项目,与 awb:// 同一份订阅。 */
  workingDir?: string | null;
  /**
   * device-link 远程会话所属被控端 id(与 SSH remoteHostId 互斥)。非空 = turn 实际跑在
   * 被控端、消耗**被控端**账号的额度 —— 本机的 ChatGPT 账户快照 / xAI 限流快照与之无关,
   * 必须抑制本地账号读取(否则 chip 显示的是控制端账号的用量,张冠李戴)。
   */
  deviceLinkDeviceId?: string | null;
  /** 同一状态栏当前由鼠标激活的 hover 卡；false 时仅关闭 hover 来源，不干扰键盘焦点。 */
  hoverActive?: boolean;
  onHoverActivate?: () => void;
}

export function TodaySpendChip({
  vendorKey = 'cc',
  modelId,
  providerId,
  sessionId,
  sessionInitialMoney,
  sessionInitialCostUsd,
  sessionInitialTokens,
  remoteHostId,
  workingDir,
  deviceLinkDeviceId,
  hoverActive = true,
  onHoverActivate,
}: TodaySpendChipProps) {
  const { t, i18n } = useTranslation();
  const formatterLocale = i18n.resolvedLanguage ?? i18n.language;
  // device-link 远程会话:turn 跑在被控端、消耗被控端账号,计费形态(订阅/网关)与账号
  // 余量的事实都在被控端 —— 本机的 route 观察 / 账号快照与之无关,一律不读、不据此分类。
  const isDeviceLinkRemote = Boolean(deviceLinkDeviceId);
  const { authInjection: codexAuthInjection } = useCodexRuntimeRoute({
    enabled: vendorKey === 'codex' && !isDeviceLinkRemote,
    refreshKey: sessionId,
  });
  // cc 订阅判定对齐 main 的 isClaudeSubscriptionSession(register.ts)+ proxy 实际路由:
  //   - 显式选 Anthropic 供应商 → 订阅直连(Claude 模型直连 api.anthropic.com,
  //     LiteLLM 看不到, gateway quota 不代表真实花费, 抑制 daily/monthly 展示);
  //   - 默认路由(providerId=null)→ **优先用 proxy 观察到的会话生效路由**
  //     (claude-session-route-registry, 每请求真值):cc 子进程凭证在 spawn 时冻结,
  //     用全局活性凭证状态重算会与实际路由发散(典型:gateway-spawn 会话跑着时
  //     连上 OAuth 并清掉网关 key, child 仍拿冻结的 x-api-key 走网关)。
  //   - 会话尚未发过请求(无观察值)→ 回落活性启发式「无网关 key 且连了 Claude
  //     OAuth = 订阅」:此时下一次 spawn 恰按当前凭证决定, 启发式即正确预测
  //     (main 计费侧不需要观察值: SDK 网关轮自报 costUsd>0, 天然不会误打订阅行)。
  // 网关 key 存在性经 useApiKey 读(与 main readClaudeApiKey 同一 safeStorage key,
  // 自带跨实例广播 + auth-change 刷新)。无观察值且 key reconcile / OAuth 首查未完成
  // 时默认路由形态未定 —— 不判订阅也不放行网关 quota 读, 避免 chip 先按一种形态
  // 渲染再闪切(规则 7)。
  // 远端 Claude 会话的额度事实在远端，本机订阅 / Gateway 快照都不能用于展示。
  // Kwork Server 托管的会话除外(awb:// 工作区与 ssh:// 项目,后者由 Server 建
  // scratch 工作区跑 cc-mgr)：节点代查共享订阅窗口，桌面不碰 OAuth token。
  const isAwbClaudeSession =
    vendorKey === 'cc' && isAwbBackedSession(workingDir, remoteHostId, deviceLinkDeviceId);
  const isRemoteClaudeSession = vendorKey === 'cc' && (Boolean(remoteHostId) || isAwbClaudeSession);
  // device-link 远程会话不参与默认路由观察:本机 proxy 永远看不到被控端会话的请求,
  // 用本机 OAuth / 网关 key 状态推断只会张冠李戴(形态由下方 device-link 专属分支接管)。
  const isDefaultRouteClaudeSession =
    vendorKey === 'cc' && !isRemoteClaudeSession && !isDeviceLinkRemote && providerId == null;
  const { hasSavedKey: hasGatewayKey, isReconciling: gatewayKeyReconciling } = useApiKey();
  const claudeOAuthConnected = useClaudeOAuthConnected(isDefaultRouteClaudeSession);
  const observedClaudeRoute = useClaudeSessionRoute(sessionId, isDefaultRouteClaudeSession);
  const ccBillingFormPending =
    isDefaultRouteClaudeSession &&
    observedClaudeRoute == null &&
    (gatewayKeyReconciling || (!hasGatewayKey && claudeOAuthConnected == null));
  const isLocalClaudeSubscription =
    !isDeviceLinkRemote &&
    ((vendorKey === 'cc' &&
      !isRemoteClaudeSession &&
      (providerId === 'anthropic' ||
        (providerId == null &&
          (observedClaudeRoute != null
            ? observedClaudeRoute === 'subscription'
            : !gatewayKeyReconciling && !hasGatewayKey && claudeOAuthConnected === true)))) ||
      // Pi 的 provider 在创建会话时已经显式固化，不需要再从 CC proxy route 猜。
      (vendorKey === 'pi' && !remoteHostId && providerId === 'anthropic'));
  // cc 走「订阅直连 bridge」= model 带 chatgpt/ 前缀,或显式选了 xAI 供应商(经本地
  // responses-bridge 打用户个人订阅额度,真实计费恒 0,gateway quota 与之无关):
  //   - chatgpt/ → 与 codex 同一 ChatGPT 账户,复用 codex 订阅 chip 形态(限额窗口 + 价值估算);
  //   - xai      → SuperGrok 无订阅窗口端点,尽力显示 bridge 抓到的限流头,否则仅价值估算。
  // 优先级高于 Claude 订阅形态(model 前缀决定实际消耗的额度)。
  const isChatgptBridge =
    (vendorKey === 'cc' || vendorKey === 'pi') &&
    (providerId == null || providerId === 'openai') &&
    typeof modelId === 'string' &&
    modelId.startsWith(CHATGPT_MODEL_PREFIX);
  // Pi catalog 的模型 id 是 grok-4.6,没有 xai/ 前缀,只靠前缀会漏掉「显式选了 xAI」的
  // Pi/CC 会话;显式 providerId === 'xai' 优先于模型前缀判断。
  const isXaiPrefixedModel = typeof modelId === 'string' && modelId.startsWith(XAI_MODEL_PREFIX);
  const isXaiBridge =
    (vendorKey === 'cc' || vendorKey === 'pi') &&
    (providerId === 'xai' || (providerId == null && isXaiPrefixedModel));
  const isSubscriptionBridge = isChatgptBridge || isXaiBridge;
  const awbClaudeUsage = useAwbClaudeSubscriptionUsage(
    isAwbClaudeSession && !isSubscriptionBridge && !isDeviceLinkRemote,
  );
  const isAwbClaudeSubscriptionForm =
    isAwbClaudeSession && !isSubscriptionBridge && awbClaudeUsage.available;
  const isClaudeSubscription = isLocalClaudeSubscription || isAwbClaudeSubscriptionForm;
  // Kwork Server 托管的 Codex 会话(awb:// 与 ssh:// 项目)同 isAwbClaudeSession 一样
  // 需要从 isAnyRemoteSession 的一刀切里单独放出来 —— 额度事实虽在远端,但节点代查
  // 能把同一份 ChatGPT 订阅限流快照读回来,不是"远程会话一律不读"的那类。
  const isAwbCodexSession =
    vendorKey === 'codex' && isAwbBackedSession(workingDir, remoteHostId, deviceLinkDeviceId);
  // AWB 的 codex 走订阅还是网关,是 **Server 侧事实**,读 catalog 的 auth_mode,不靠猜。
  // 网关模式下平台用的是网关 key,operator 名下根本没有 ChatGPT 订阅。
  const awbCodexCatalog = useAwbRemoteCatalog(isAwbCodexSession ? 'awb' : null, 'codex');
  const awbCodexUsesSubscription = awbCodexCatalog.authMode === 'claude_subscription';
  // 上游原生 SSH remote 的 codex 跑在用户自己那台机器上、烧他自己的 ChatGPT 订阅,
  // 所以"有 remoteHostId 就当订阅"对它成立。**但 AWB 不成立** —— 照搬会在网关模式下
  // 显示订阅额度形态、还给一个 chatgpt.com 看板链接,指向用户根本没有的订阅。
  const isRemoteCodexSession =
    vendorKey === 'codex' &&
    (Boolean(remoteHostId) || isAwbCodexSession) &&
    (!isAwbCodexSession || awbCodexUsesSubscription);
  const isCodexBudgetModel = typeof modelId === 'string' && modelId.startsWith('codex/');
  const isCodexGatewayBudgetModel =
    isCodexBudgetModel && (providerId == null || providerId === 'xd');
  const isCodexXaiProvider =
    vendorKey === 'codex' && (providerId === 'xai' || (providerId == null && isXaiPrefixedModel));
  // codex 走订阅价值估算:ChatGPT 订阅需要 oauth-bearer + OpenAI 来源;xAI 由 proxy 注入
  // SuperGrok OAuth。显式自定义供应商优先于共享 host 的 authInjection 和模型名前缀。
  // 远端 Codex 的事实在远端 daemon 上,本机只记录 token 价值估算,不写本地 gateway cost。
  const isCodexOauth =
    vendorKey === 'codex' &&
    !isCodexXaiProvider &&
    (isRemoteCodexSession ||
      (codexAuthInjection === 'oauth-bearer' &&
        !isCodexGatewayBudgetModel &&
        (providerId == null || providerId === 'openai')));
  const isCodexSubscription = isCodexOauth || isCodexXaiProvider;
  const isCodexApi = vendorKey === 'codex' && !isCodexSubscription;
  const isPiGateway =
    vendorKey === 'pi' &&
    !remoteHostId &&
    !isDeviceLinkRemote &&
    (providerId == null || providerId === 'xd') &&
    !isClaudeSubscription &&
    !isChatgptBridge &&
    !isXaiBridge;
  // codex-oauth 与 cc+chatgpt/ bridge 共用同一 ChatGPT 账户 → 同一套限额窗口 chip 渲染。
  const usesCodexQuotaForm = isCodexOauth || isChatgptBridge;
  const usesXaiQuotaForm = isCodexXaiProvider || isXaiBridge;
  // 远程会话不读本机账户快照 —— 额度事实在远端:SSH 用 remoteHostId 判,device-link 用
  // deviceLinkDeviceId 判(两者互斥,任一非空即远程,turn 消耗的是远端账号的额度)。
  const isAnyRemoteSession = Boolean(remoteHostId || deviceLinkDeviceId) ||
    isAwbClaudeSession || isAwbCodexSession;
  // Model Access 配额只属于实际走 XD/Kwork AI Gateway 的本地会话。显式自定义供应商即使
  // 复用了 env-key / oauth-bearer host，也不能据 host 的启动凭证把 /v2/user/info 串进来。
  const isClaudeGateway =
    vendorKey === 'cc' &&
    !isAnyRemoteSession &&
    !isSubscriptionBridge &&
    !ccBillingFormPending &&
    (providerId === 'xd' ||
      (providerId == null &&
        (observedClaudeRoute != null
          ? observedClaudeRoute === 'gateway'
          : !gatewayKeyReconciling && hasGatewayKey)));
  const isCodexGateway =
    vendorKey === 'codex' &&
    !isAnyRemoteSession &&
    !isCodexSubscription &&
    (providerId === 'xd' ||
      (providerId == null &&
        (codexAuthInjection === 'env-key' ||
          isCodexGatewayBudgetModel ||
          (codexAuthInjection === 'provider-oauth' && hasGatewayKey))));
  const usesGatewayQuota = isClaudeGateway || isCodexGateway || isPiGateway;
  // AWB Codex 订阅的额度随每轮的 account/rateLimits/updated 推回本机账号快照, 远程一刀切不适用。
  const shouldReadLocalCodexAccountUsage =
    usesCodexQuotaForm && (!isAnyRemoteSession || isAwbCodexSession);
  // 会话金额只由已发生的 turn 决定，不由当前选中的 provider/模型决定。实际费用从
  // session ledger 读取，订阅价值从消息明细重建，再统一汇总成“本对话”投影。
  const sessionUsage = useSessionUsageMoney(sessionId, sessionInitialMoney, sessionInitialCostUsd);
  const usesAwbTaskUsage = isAwbClaudeSession || isAwbCodexSession;
  const awbTaskUsage = useAwbSessionTokens(usesAwbTaskUsage ? sessionId : undefined);
  const localSessionTokens = useSessionTokens(
    !usesAwbTaskUsage && (
      vendorKey === 'pi' || isCodexApi || isCodexSubscription || isSubscriptionBridge || isDeviceLinkRemote
    ) ? sessionId : undefined,
    usesAwbTaskUsage ? null : sessionInitialTokens,
  );
  const sessionTokens = usesAwbTaskUsage ? awbTaskUsage?.tokens ?? null : localSessionTokens;
  // 按会话形态选配额槽: chatgpt/ bridge 消耗 WHAM(openai-web)报告的配额,
  // Codex CLI 会话消耗 app-server 报告的配额 —— 不跨槽回退, 绝不显示不是这个
  // 会话在消耗的配额(账号多限额桶会互相污染, 见 useAccountUsage 头注释)。
  const accountUsage = useAccountUsage(
    sessionId,
    shouldReadLocalCodexAccountUsage ? 'codex' : undefined,
    isChatgptBridge ? 'openai-web' : 'app-server',
    // app-server 形态下据当前模型匹配限额桶(账号可能同时有主配额桶与模型专属
    // 促销桶, 见 useAccountUsage.matchCodexBucketForModel)。
    modelId,
  );
  // 重置额度来自本机 codex 登录的账号:AWB 会话烧的是平台订阅,不读。
  const { snapshot: codexRateLimits, refresh: refreshCodexRateLimits } = useCodexRateLimits(
    isCodexOauth && !isAnyRemoteSession,
  );
  // xAI 限流快照同为本机 main 抓的 —— 远程会话(SSH / device-link)同样抑制,回落价值估算。
  const xaiRateLimit = useXaiRateLimit(usesXaiQuotaForm && !isAnyRemoteSession);
  // 只有实际 Gateway 会话读取同一把 XD key 的 LiteLLM quota。订阅与自定义供应商
  // 均只展示各自的额度/本地会话统计，不读取 Model Access 账号配额。
  const claudeQuota = useClaudeAccountUsage(usesGatewayQuota);
  // 个人租户的额度事实在 Gateway 三池账本里(推理入口不提供管理面接口), 与上面的
  // LiteLLM quota 是两种租户的两种语义, 各自拿不到就各自隐藏 —— 不互相兜底。
  const creditUsage = useModelAccessCreditUsage(usesGatewayQuota);
  const creditTotals = React.useMemo(() => resolveCreditTotals(creditUsage), [creditUsage]);
  // 本机 Claude 订阅余量 (5h/周/分模型窗口, 端点 + proxy 旁路 headers 双源)。
  // AWB 会话改读节点代查快照，不碰桌面 OAuth。
  const localClaudeSubscriptionUsage = useClaudeSubscriptionUsage(
    isLocalClaudeSubscription && !isSubscriptionBridge && !isDeviceLinkRemote,
  );
  const claudeSubscriptionUsage = isAwbClaudeSubscriptionForm
    ? awbClaudeUsage.snapshot
    : localClaudeSubscriptionUsage;
  const latestTurnUsage = useLatestTurnUsageSummary(sessionId);
  const latestTurnKey = latestTurnUsage?.turnKey ?? null;
  const personalQuota = useAwbPersonalQuota(
    (isAwbClaudeSession && !isSubscriptionBridge) || (isAwbCodexSession && !isCodexXaiProvider),
  );
  const personalStatus = useAwbPersonalQuotaStatus(isAwbCodexSession);
  const codexRefreshStatus = useCodexAccountRefreshStatus();
  const quotaCardSessionUsage = toQuotaHoverCardSessionUsage(sessionUsage, sessionTokens);
  const taskUsageNote = awbTaskUsage?.failed
    ? t('todaySpend.codex.taskTokensUnavailable')
    : awbTaskUsage && awbTaskUsage.tokens !== null
      ? t('todaySpend.codex.taskTokensCoverage')
      : null;
  const quotaCardTurnUsage = toQuotaHoverCardTurnUsage(latestTurnUsage, t);
  const [quotaPopoverOpen, setQuotaPopoverOpen] = React.useState(false);
  // 浮层宿主：紧跟触发器之后（见 popover.tsx 的 portalContainer 注释）。portal 到 body
  // 末尾时，键盘焦点一旦进卡就再也 Tab 不回底栏（用户实测）。
  const [quotaPopoverPortalHost, setQuotaPopoverPortalHost] = React.useState<HTMLDivElement | null>(
    null,
  );
  const quotaPopoverOpenTimerRef = React.useRef<number | null>(null);
  const quotaPopoverCloseTimerRef = React.useRef<number | null>(null);
  const quotaPopoverPointerInsideRef = React.useRef(false);
  const quotaPopoverFocusInsideRef = React.useRef(false);
  const quotaPopoverOpenSourceRef = React.useRef<'hover' | 'focus' | null>(null);
  const quotaPopoverFocusTakenRef = React.useRef(false);
  const quotaPopoverRestoringFocusRef = React.useRef(false);
  const quotaPopoverTriggerRef = React.useRef<HTMLElement>(null);
  const quotaPopoverContentRef = React.useRef<HTMLDivElement>(null);
  const quotaPopoverDashboardButtonRef = React.useRef<HTMLButtonElement>(null);
  // 底栏卡片互斥协调器的本实例句柄（见 statusBarCards：认实例，不认种类）。
  const statusCardHandleRef = React.useRef<StatusBarCardHandle | null>(null);
  const setQuotaPopoverFocusTarget = React.useCallback((node: HTMLElement | null) => {
    quotaPopoverTriggerRef.current = node;
  }, []);

  const clearQuotaPopoverOpenTimer = React.useCallback(() => {
    if (quotaPopoverOpenTimerRef.current === null) return;
    window.clearTimeout(quotaPopoverOpenTimerRef.current);
    quotaPopoverOpenTimerRef.current = null;
  }, []);
  const clearQuotaPopoverCloseTimer = React.useCallback(() => {
    if (quotaPopoverCloseTimerRef.current === null) return;
    window.clearTimeout(quotaPopoverCloseTimerRef.current);
    quotaPopoverCloseTimerRef.current = null;
  }, []);
  const keepQuotaPopoverOpen = React.useCallback(() => {
    clearQuotaPopoverOpenTimer();
    clearQuotaPopoverCloseTimer();
  }, [clearQuotaPopoverCloseTimer, clearQuotaPopoverOpenTimer]);
  const restoreQuotaPopoverFocus = React.useCallback(() => {
    const shouldRestoreFocus = quotaPopoverFocusTakenRef.current;
    quotaPopoverFocusTakenRef.current = false;
    quotaPopoverOpenSourceRef.current = null;
    if (!shouldRestoreFocus) return;
    // Tab 已把焦点交给卡片外**仍然存在**的控件时不要抢回触发器：关闭路径
    // （focus-outside → onOpenChange(false)）会比浏览器的 Tab 目标更早执行，抢回焦点
    // 就把 Tab 正要去的控件顶掉，实测表现为焦点在 trigger 与卡片之间反复弹、永远走不到
    // 右边下一枚 chip（用户实测）。焦点在卡片里（Escape）、或卡片正在卸载而焦点即将掉
    // 到 body（形态切换）时，照旧归还 —— 那两种情况下不归还就是用户丢焦点。
    const activeElement = document.activeElement;
    const focusStillOwned =
      quotaPopoverTriggerRef.current === activeElement ||
      quotaPopoverContentRef.current?.contains(activeElement) === true;
    const focusLostOrDetached =
      activeElement === null || activeElement === document.body || !activeElement.isConnected;
    if (!focusStillOwned && !focusLostOrDetached) return;
    quotaPopoverRestoringFocusRef.current = true;
    quotaPopoverTriggerRef.current?.focus({ preventScroll: true });
    quotaPopoverRestoringFocusRef.current = false;
  }, []);
  const openQuotaPopoverImmediately = React.useCallback(() => {
    keepQuotaPopoverOpen();
    quotaPopoverOpenSourceRef.current = 'focus';
    setWindowLabelNowMs(Date.now());
    setQuotaPopoverOpen(true);
  }, [keepQuotaPopoverOpen]);
  const closeQuotaPopoverImmediately = React.useCallback(() => {
    keepQuotaPopoverOpen();
    setQuotaPopoverOpen(false);
    // 受控关闭不保证 Radix 在内容卸载前触发 close-autofocus，先归还已接管的焦点。
    restoreQuotaPopoverFocus();
  }, [keepQuotaPopoverOpen, restoreQuotaPopoverFocus]);
  const scheduleQuotaPopoverOpen = React.useCallback(() => {
    clearQuotaPopoverCloseTimer();
    clearQuotaPopoverOpenTimer();
    quotaPopoverOpenTimerRef.current = window.setTimeout(() => {
      quotaPopoverOpenTimerRef.current = null;
      quotaPopoverOpenSourceRef.current = 'hover';
      setWindowLabelNowMs(Date.now());
      setQuotaPopoverOpen(true);
    }, STATUS_CARD_HOVER_OPEN_DELAY_MS);
  }, [clearQuotaPopoverCloseTimer, clearQuotaPopoverOpenTimer]);
  const scheduleQuotaPopoverClose = React.useCallback(() => {
    clearQuotaPopoverOpenTimer();
    clearQuotaPopoverCloseTimer();
    quotaPopoverCloseTimerRef.current = window.setTimeout(() => {
      quotaPopoverCloseTimerRef.current = null;
      setQuotaPopoverOpen(false);
      restoreQuotaPopoverFocus();
    }, STATUS_CARD_HOVER_CLOSE_GRACE_MS);
  }, [clearQuotaPopoverCloseTimer, clearQuotaPopoverOpenTimer, restoreQuotaPopoverFocus]);
  const handleQuotaPopoverMouseEnter = React.useCallback(() => {
    quotaPopoverPointerInsideRef.current = true;
    keepQuotaPopoverOpen();
  }, [keepQuotaPopoverOpen]);
  const scheduleQuotaPopoverCloseIfOutside = React.useCallback(() => {
    if (quotaPopoverPointerInsideRef.current || quotaPopoverFocusInsideRef.current) return;
    scheduleQuotaPopoverClose();
  }, [scheduleQuotaPopoverClose]);
  const handleQuotaPopoverMouseLeave = React.useCallback(() => {
    quotaPopoverPointerInsideRef.current = false;
    // 鼠标离开不能抢走卡片内的键盘焦点；只有指针与焦点都在外部才走 hover 关闭。
    scheduleQuotaPopoverCloseIfOutside();
  }, [scheduleQuotaPopoverCloseIfOutside]);
  const handleQuotaPopoverTriggerMouseEnter = React.useCallback(() => {
    quotaPopoverPointerInsideRef.current = true;
    onHoverActivate?.();
    scheduleQuotaPopoverOpen();
  }, [onHoverActivate, scheduleQuotaPopoverOpen]);

  React.useLayoutEffect(() => {
    if (hoverActive) return;
    clearQuotaPopoverOpenTimer();
    clearQuotaPopoverCloseTimer();
    quotaPopoverPointerInsideRef.current = false;
    if (quotaPopoverOpenSourceRef.current !== 'hover') return;
    quotaPopoverOpenSourceRef.current = null;
    setQuotaPopoverOpen(false);
  }, [clearQuotaPopoverCloseTimer, clearQuotaPopoverOpenTimer, hoverActive]);

  // 底栏状态卡片互斥（用户要求"该窗体为唯一窗体"）：本卡展开时请求独占（另一张立刻收起），
  // 收起时让位；另一张卡展开时由协调器回调到这里立刻收起。
  // 句柄认**本实例**：分屏可能同时挂载多份底栏，按种类登记会互相顶掉关闭回调。
  React.useEffect(() => {
    const handle = registerStatusBarCard('quota', () => {
      keepQuotaPopoverOpen();
      setQuotaPopoverOpen(false);
      restoreQuotaPopoverFocus();
    });
    statusCardHandleRef.current = handle;
    return () => {
      statusCardHandleRef.current = null;
      handle.unregister();
    };
  }, [keepQuotaPopoverOpen, restoreQuotaPopoverFocus]);
  React.useEffect(() => {
    if (!quotaPopoverOpen) {
      statusCardHandleRef.current?.release();
      return;
    }
    // 注册 effect 更早声明，挂载时句柄已就位。
    statusCardHandleRef.current?.request();
  }, [quotaPopoverOpen]);

  const quotaPopoverContextRef = React.useRef({
    identity: JSON.stringify([
      sessionId,
      providerId,
      modelId,
      vendorKey,
      remoteHostId,
      deviceLinkDeviceId,
      usesCodexQuotaForm,
      usesXaiQuotaForm,
      isClaudeSubscription,
      usesGatewayQuota,
    ]),
  });
  React.useLayoutEffect(() => {
    const previousContext = quotaPopoverContextRef.current;
    const identity = JSON.stringify([
      sessionId,
      providerId,
      modelId,
      vendorKey,
      remoteHostId,
      deviceLinkDeviceId,
      usesCodexQuotaForm,
      usesXaiQuotaForm,
      isClaudeSubscription,
      usesGatewayQuota,
    ]);
    const contextInvalidated = previousContext.identity !== identity;
    quotaPopoverContextRef.current = { identity };
    if (!contextInvalidated) return;

    // provider / model 或任务切换会原地复用组件；在新 chip 节点挂载后同步收口旧弹窗，
    // 清掉 hover / focus 残态与悬空 timer，并把卡片接管的键盘焦点交还给当前 chip。
    quotaPopoverPointerInsideRef.current = false;
    quotaPopoverFocusInsideRef.current = false;
    closeQuotaPopoverImmediately();
  }, [
    closeQuotaPopoverImmediately,
    sessionId,
    providerId,
    modelId,
    vendorKey,
    remoteHostId,
    deviceLinkDeviceId,
    usesCodexQuotaForm,
    usesXaiQuotaForm,
    isClaudeSubscription,
    usesGatewayQuota,
  ]);

  React.useEffect(
    () => () => {
      clearQuotaPopoverOpenTimer();
      clearQuotaPopoverCloseTimer();
    },
    [clearQuotaPopoverCloseTimer, clearQuotaPopoverOpenTimer],
  );

  // totalMoney 可能因旧版歧义估值口径归零,即使 actualMoney / estimatedValueMoney
  // 各自有值 —— 这种情况回退拼接两个分量,不让本会话累计价值悄悄从 chip 上消失。
  // 芯片主位默认显示本任务 token;金额只在没有 token 计数时兜底,完整金额在悬浮卡片里。
  const sessionSegment = hasPositiveSessionTokens(sessionTokens)
    ? t('todaySpend.sessionTokensLabel', {
        tokens: formatCompactTokens(Math.floor(sessionTokens!)),
      })
    : sessionUsage.totalMoney?.amount
    ? t(
        sessionUsage.totalMoney.kind === 'value-estimate'
          ? 'todaySpend.codex.sessionValueLabel'
          : 'todaySpend.sessionCostLabel',
        { cost: formatTurnCostMoney(sessionUsage.totalMoney) },
      )
    : [
        sessionUsage.actualMoney?.amount
          ? t('todaySpend.tooltip.sessionUsed', {
              cost: formatTurnCostMoney(sessionUsage.actualMoney),
            })
          : null,
        sessionUsage.estimatedValueMoney?.amount
          ? t('todaySpend.codex.sessionValueLabel', {
              cost: formatTurnCostMoney(sessionUsage.estimatedValueMoney),
            })
          : null,
      ]
        .filter(Boolean)
        .join(' · ') || null;
  // codex-oauth / cc+chatgpt bridge → ChatGPT 用量看板; cc+xai bridge → xAI 账户页;
  // cc Claude 订阅 → claude.ai 用量页; 其余(cc 网关 / codex-api)→ 暂无看板(null,见文件头 TODO)。
  // device-link 远程会话额度属于被控端账号,本机浏览器打开的看板是控制端自己的账号 → 不跳。
  // AWB 节点共享订阅(Claude / Codex)不跳看板 —— 看板是操作者自己的账号页,不是节点账号。
  const usageDashboardUrl: string | null =
    isDeviceLinkRemote || isAwbClaudeSubscriptionForm || isAwbCodexSession
      ? null
      : usesXaiQuotaForm
        ? XAI_ACCOUNT_URL
        : isCodexOauth || isChatgptBridge
          ? CODEX_USAGE_DASHBOARD_URL
          : isLocalClaudeSubscription
            ? CLAUDE_USAGE_DASHBOARD_URL
            : null;
  // 看板链接行文案:与 usageDashboardUrl 一一对应;网关账号无看板 → null。
  const usageDashboardLabel: string | null =
    isDeviceLinkRemote || isAwbClaudeSubscriptionForm || isAwbCodexSession
      ? null
      : usesXaiQuotaForm
        ? t('todaySpend.openXaiUsage')
        : isCodexOauth || isChatgptBridge
          ? t('todaySpend.openCodexUsage')
          : isLocalClaudeSubscription
            ? t('todaySpend.openClaudeUsage')
            : null;
  const [windowLabelNowMs, setWindowLabelNowMs] = React.useState(() => Date.now());
  const codexResetSummary = React.useMemo(
    () => summarizeCodexRateLimitReset(codexRateLimits, windowLabelNowMs),
    [codexRateLimits, windowLabelNowMs],
  );

  const personalWindow = personalQuota ? toMyQuotaChipWindow(personalQuota, t, windowLabelNowMs) : null;
  const hasPersonalWindow = personalWindow !== null;
  const chipWindows: ChipWindowSegment[] = usesCodexQuotaForm
    ? getCodexChipWindows(accountUsage, personalWindow, t, windowLabelNowMs)
    : isClaudeSubscription
      ? getClaudeChipWindows(claudeSubscriptionUsage, modelId, t, windowLabelNowMs, personalWindow)
      : personalWindow ? [personalWindow] : [];
  // chip 最多两个窗口段, 固定两个 slot 无条件调 hook(Rules of Hooks)。
  // 重置滚动: 快照刷新中同窗口剩余百分比大幅回升(典型: 窗口到点重置 0% → 100%)
  // 时, 显示值从 0% 快速滚动到新值。
  const windowSlotA = chipWindows[0] ?? null;
  const windowSlotB = chipWindows[1] ?? null;
  // 个人额度刷新时直接更新数字，让侧栏与底栏同时显示账本的新余额。
  const rollupA = useQuotaResetRollup(windowSlotA === personalWindow ? null : windowSlotA);
  const rollupB = useQuotaResetRollup(windowSlotB === personalWindow ? null : windowSlotB);
  // 窗口段元素登记表(key → span): 撒花锚点用, 段消失时由 ref 回调置 null。
  const segmentElsRef = React.useRef<Record<string, HTMLSpanElement | null>>({});
  const windowSegments: React.ReactNode[] = chipWindows.map((window, index) => {
    if (window.resetPending) {
      // 悬念期: 倒计时已归零、新快照未落地 —— 旧百分比已失真, 换成「重置中…」,
      // 呼吸省略号 (HTML span + opacity, 仅悬念期挂载; motion-safe = 尊重
      // prefers-reduced-motion, 降级为静态省略号)。新快照落地时由重置滚动
      // 动画从 0% 跳到新值揭晓。
      return (
        <React.Fragment key={window.key}>
          {t('todaySpend.resetPendingSegment', { label: window.label })}
          <span className="motion-safe:animate-pulse">…</span>
        </React.Fragment>
      );
    }
    const rollup = index === 0 ? rollupA : rollupB;
    const text = t(
      usesCodexQuotaForm ? 'todaySpend.codex.windowSegment' : 'todaySpend.claude.windowSegment',
      { label: window.label, remaining: REMAINING_PLACEHOLDER },
    );
    const remaining = `${roundRemainingQuotaPercent(rollup?.percent ?? window.remainingPercent)}%`;
    // 段落包一层 span 并登记元素: 撒花以「正在揭晓的这一段」的矩形为迸发范围
    // (粒子沿整段文字宽度散布, 而非集中在 chip 中心一点)。
    return (
      <span
        key={window.key}
        ref={(el) => {
          segmentElsRef.current[window.key] = el;
        }}
      >
        {interpolateRemaining(
          text,
          window.alerting ? (
            <span className={window.remainingPercent <= 1 ? 'text-[var(--error-fg)]' : 'text-[var(--warning-fg)]'}>{remaining}</span>
          ) : (
            remaining
          ),
        )}
      </span>
    );
  });

  // 礼花按供应商 + 账号跨任务组件去重(quotaFullCelebrations,模块级单例):同一账号
  // 的额度打满只放一次,不因任务卡片重新挂载或重置滚动动画重放而重复撒花。窗口 key 已
  // 带账号身份(accountFingerprint / accountId+source+limitId,见 93bc4de25),这里的
  // provider 分组只用于把 Codex / Claude 两条完全独立的额度线分开累计历史。
  // AWB 节点共享订阅与本机订阅用同一个 'anthropic' provider 桶即可 —— 窗口 key 里的
  // accountFingerprint 已经区分了"节点共享账号"与"本机登录账号",不会互相误判。
  const chipRef = React.useRef<HTMLDivElement | null>(null);
  const celebrationProvider = JSON.stringify([
    isDeviceLinkRemote ? deviceLinkDeviceId : 'local',
    usesCodexQuotaForm ? 'openai' : 'anthropic',
  ]);
  const quotaSnapshotUpdatedAt = usesCodexQuotaForm
    ? accountUsage?.updatedAt
    : claudeSubscriptionUsage?.updatedAt;
  const [confettiBurst, setConfettiBurst] = React.useState<{
    nonce: number;
    anchor: HTMLElement;
  } | null>(null);
  React.useEffect(() => {
    if (!chipRef.current) return;
    const key = quotaFullCelebrations.observe(
      celebrationProvider,
      chipWindows,
      quotaSnapshotUpdatedAt,
    );
    if (
      key === null ||
      (typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    )
      return;
    const anchor = segmentElsRef.current[key] ?? chipRef.current;
    setConfettiBurst((prev) => ({ nonce: (prev?.nonce ?? 0) + 1, anchor }));
  });

  // 窗口 reset 时点列表以值签名 memo —— chipWindows 数组身份每次渲染都变
  // (含滚动动画的每一帧), 直接进 tick effect 依赖会让定时器反复重建。
  const resetsAtSignature = chipWindows.map((window) => window.resetsAtMs ?? 'na').join(',');
  const chipResetsAtMsList = React.useMemo(
    () =>
      resetsAtSignature === ''
        ? []
        : resetsAtSignature.split(',').map((value) => (value === 'na' ? null : Number(value))),
    [resetsAtSignature],
  );

  React.useEffect(() => {
    // 订阅形态 (codex-oauth / cc+chatgpt bridge / claude 订阅) 的 reset 倒计时文案
    // 需要随时间走动: 常态分钟级 tick 足够; 任一窗口进入最后一分钟切秒级 tick,
    // 让「59秒 → 1秒」逐秒跳动。setTimeout 链每次 tick 后按最新窗口重估下一次延迟。
    if (!usesCodexQuotaForm && !isClaudeSubscription && !hasPersonalWindow && !quotaPopoverOpen)
      return undefined;
    const delay = computeCountdownTickDelayMs(chipResetsAtMsList, Date.now());
    const timer = window.setTimeout(() => {
      setWindowLabelNowMs(Date.now());
    }, delay);
    return () => window.clearTimeout(timer);
  }, [usesCodexQuotaForm, isClaudeSubscription, hasPersonalWindow, quotaPopoverOpen, windowLabelNowMs, chipResetsAtMsList]);

  // 悬念期主动催一次余量刷新, 让「重置揭晓」尽快到来 —— main read 都是
  // cached-first + 节流(Claude 订阅端点 180s + 退避; Codex WHAM 10s + in-flight
  // 去重), 每个 tick 重试一次是安全的; 新快照落地即结束悬念期。
  // 催刷通道必须与 chip 实际显示的配额槽一致:
  //   - chatgpt/ bridge 形态显示 WHAM(openai-web)槽 → 催 WHAM;
  //   - Codex CLI 形态显示 app-server 槽 —— WHAM 刷新只落 web 槽、帮不上它,
  //     且无空闲期 app-server 催刷通道, 靠下一个 turn 事件或悬念超时回落兜底;
  //   - AWB Codex 订阅同样显示 app-server 槽, 但产品模式下 getAccount('codex') 走节点
  //     代查并记进这个槽, 可以催(节点缓存遇已过重置点的窗口会重取);
  //   - Claude 订阅形态催订阅端点(AWB 节点共享订阅催节点代查,不催本机端点)。
  const hasPendingResetWindow = chipWindows.some((window) => window.resetPending);
  const seenTurnKeyRef = React.useRef(latestTurnKey);
  const refreshAwbClaudeUsage = awbClaudeUsage.refresh;
  React.useEffect(() => {
    if (latestTurnKey === seenTurnKeyRef.current) return;
    seenTurnKeyRef.current = latestTurnKey;
    if (latestTurnKey !== null && isAwbClaudeSubscriptionForm) refreshAwbClaudeUsage();
  }, [latestTurnKey, isAwbClaudeSubscriptionForm, refreshAwbClaudeUsage]);
  React.useEffect(() => {
    if (!hasPendingResetWindow) return;
    if (isChatgptBridge || (isAwbCodexSession && usesCodexQuotaForm)) {
      requestCodexAccountRefresh();
    } else if (isAwbClaudeSubscriptionForm && !usesCodexQuotaForm) {
      awbClaudeUsage.refresh();
    } else if (isLocalClaudeSubscription && !usesCodexQuotaForm) {
      requestClaudeSubscriptionRefresh();
    }
  }, [
    hasPendingResetWindow,
    isChatgptBridge,
    isAwbCodexSession,
    isAwbClaudeSubscriptionForm,
    isLocalClaudeSubscription,
    usesCodexQuotaForm,
    windowLabelNowMs,
    awbClaudeUsage.refresh,
  ]);

  const isDashboardClickable = usageDashboardUrl !== null;
  const handleClick = () => {
    if (!usageDashboardUrl) return; // 网关账号暂无看板:点击无反应
    void window.electronAPI.openExternal(usageDashboardUrl);
  };

  let labelNode: React.ReactNode;
  let account: UsageCardAccount = { title: t('quotaCard.usageTitle'), windows: [] };
  if (isDeviceLinkRemote) {
    // device-link 远程会话不读取本机账号形态；金额仍使用同一个会话合计投影。
    const chipSegments = sessionSegment ? [sessionSegment] : [];
    labelNode =
      chipSegments.length > 0 ? (
        renderSegmentedLabel(chipSegments)
      ) : (
        <span className="tabular-nums opacity-60">{DEFAULT_MONEY_SYMBOL}</span>
      );
  } else if (usesCodexQuotaForm || usesXaiQuotaForm || isClaudeSubscription) {
    const chipSegments = usesXaiQuotaForm ? [] : [...windowSegments];
    if (isClaudeSubscription && isClaudeSubscriptionRejected(claudeSubscriptionUsage, modelId)) {
      chipSegments.push(
        <span key="claude-rejected" className="text-[var(--error-fg)]">
          {t('todaySpend.claude.temporarilyLimited')}
        </span>,
      );
    }
    if (sessionSegment) chipSegments.push(sessionSegment);
    labelNode =
      chipSegments.length > 0 ? (
        renderSegmentedLabel(chipSegments, isClaudeSubscription)
      ) : (
        <span className="tabular-nums opacity-60">{DEFAULT_MONEY_SYMBOL}</span>
      );
    // AWB 会话恒带 remoteHostId='awb'(仅传输标识,不是"真远程"):节点代查的账号快照
    // 照常经同一套 IPC 事件回落到 accountUsage / claudeSubscriptionUsage,允许放行建卡片;
    // 真正的远程(SSH 原生 / device-link)本机拿不到账号快照,维持空 account。
    const allowRemoteAccountCard =
      isAwbClaudeSubscriptionForm || (isAwbCodexSession && usesCodexQuotaForm);
    if (!isAnyRemoteSession || allowRemoteAccountCard) {
      account = usesCodexQuotaForm
        ? buildCodexUsageCard(
            // credits 是平台账号的加购点数,AWB 用户充不了也用不上,不展示。
            isAwbCodexSession && accountUsage ? { ...accountUsage, credits: undefined } : accountUsage,
            codexResetSummary,
            t,
            windowLabelNowMs,
            formatterLocale,
            personalQuota,
          )
        : usesXaiQuotaForm
          ? buildXaiUsageCard(xaiRateLimit, t)
          : buildClaudeUsageCard(
              claudeSubscriptionUsage,
              t,
              isAwbClaudeSubscriptionForm ? t('quotaCard.sharedNodeNote') : null,
              personalQuota,
            );
    }
  } else {
    const slots = computeMetricSlots(claudeQuota, creditTotals, sessionSegment, t);
    const chipSegments = [...windowSegments, ...getGatewayChipSegments(slots)];
    const codexApiEmptyState =
      isCodexApi && !personalWindow && !slots.session.available && !hasPositiveSessionTokens(sessionTokens)
        ? getCodexApiEmptyState(latestTurnUsage)
        : null;
    // 账号额度与任务累计花费是两回事。API / 远程路由都不借用它。
    if (usesGatewayQuota) {
      account.title = t('quotaCard.gatewayTitle');
      if (creditTotals) {
        account.windows.push({
          key: 'balance',
          title: t('quotaCard.balanceLabel'),
          window: {
            utilization:
              creditTotals.total > 0 ? (creditTotals.used / creditTotals.total) * 100 : 0,
          },
          detail: slots.credit.tooltipLabel ?? slots.credit.label,
        });
      }
      if (claudeQuota && claudeQuota.maxBudget > 0) {
        if (typeof claudeQuota.todaySpend === 'number') {
          const softLimit = (claudeQuota.maxBudget / 30) * DAILY_SOFT_LIMIT_FACTOR;
          account.windows.push({
            key: 'daily',
            title: t('quotaCard.dailyLabel'),
            window: { utilization: (claudeQuota.todaySpend / softLimit) * 100 },
            detail: slots.daily.label,
          });
        }
        account.windows.push({
          key: 'monthly',
          title: t('quotaCard.monthlyLabel'),
          window: {
            utilization: (claudeQuota.spend / claudeQuota.maxBudget) * 100,
            resetsAt: claudeQuota.budgetResetAt
              ? Date.parse(claudeQuota.budgetResetAt) / 1000
              : null,
          },
          detail: slots.monthly.label,
        });
        account.updatedAt = claudeQuota.fetchedAt;
      }
      if (!claudeQuota && !creditTotals) {
        account.emptyText = t('todaySpend.tooltip.monthlyUnavailable');
      } else if (claudeQuota?.todaySpend === null) {
        account.details = [t('todaySpend.tooltip.dailyUnavailable')];
      }
    }
    if (codexApiEmptyState) {
      account.emptyText = t(
        codexApiEmptyState === 'no-usage'
          ? 'todaySpend.codex.noUsageDetail'
          : 'todaySpend.codex.unavailableDetail',
      );
    }
    const mine = myQuotaWindow(personalQuota, t);
    if (mine) account.windows.unshift(mine);

    if (chipSegments.length === 0) {
      if (codexApiEmptyState) {
        labelNode = (
          <span className="tabular-nums opacity-60">
            {t(
              codexApiEmptyState === 'no-usage'
                ? 'todaySpend.codex.noUsageLabel'
                : 'todaySpend.codex.unavailableLabel',
            )}
          </span>
        );
      } else {
        labelNode = <span className="tabular-nums opacity-60">{DEFAULT_MONEY_SYMBOL}</span>;
      }
    } else {
      // 之前用纯字符串 ".join(' · ')" — middle dot · 落在 x-height, 周围混着 cap-height
      // 大写字母 + 数字 + $/k, 视觉上文字"高低不齐"。改成结构化渲染:
      //   - 段间用 CSS 横线 (border-l h-3) 当分隔符 — 高度与字号绑定, 视觉上像条直线
      //   - 文字段内统一加 tabular-nums + slashed-zero, 数字等宽对齐
      labelNode = renderSegmentedLabel(chipSegments);
    }
  }

  if (
    !account.emptyText &&
    !account.windows.length &&
    !quotaCardSessionUsage &&
    !taskUsageNote &&
    !quotaCardTurnUsage
  ) {
    account.emptyText = t('todaySpend.codex.noUsageDetail');
  }

  if (isAwbCodexSession && (personalStatus.failed || codexRefreshStatus.failed)) {
    account.refreshFailure = {
      retry: () => {
        retryAwbPersonalQuota();
        requestCodexAccountRefresh();
      },
      retrying: personalStatus.refreshing || codexRefreshStatus.refreshing,
    };
  }

  // 与 ContextCapacityRing 视觉对齐 (h-5 = 20px) + reset button UA 默认 padding/border。
  // tabular-nums 让 "$306 / $1.2k" 这类数字段的字符宽度等宽, 段间数字落点对齐。
  const buttonClass = cn(
    isClaudeSubscription
      ? 'inline-flex min-h-5 min-w-0 max-w-full flex-wrap items-center justify-end gap-y-1'
      : 'inline-flex h-5 shrink-0 items-center',
    'text-12 font-medium leading-none tabular-nums',
    'text-[var(--msg-tool-card-chevron)] hover:text-foreground',
    'border-0 bg-transparent p-0 m-0',
    'transition-colors',
    'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] rounded-full',
  );

  return (
    <div
      ref={chipRef}
      className={cn('inline-flex items-center gap-3', isClaudeSubscription ? 'min-h-5 min-w-0 max-w-full' : 'h-5 shrink-0')}
      onMouseEnter={refreshCodexRateLimits}
      onFocusCapture={refreshCodexRateLimits}
    >
      <Popover
        open={quotaPopoverOpen}
        onOpenChange={(open) => {
          // 打开只由 hover / focus 驱动；Radix 的 outside / Escape 仍可请求关闭。
          if (!open) closeQuotaPopoverImmediately();
        }}
        modal={false}
      >
        <PopoverTrigger asChild>
          <button
            ref={setQuotaPopoverFocusTarget}
            type="button"
            onClick={(event) => {
              // 阻止 Radix 把 dashboard 点击解释成开关，chip 原动作保持不变。
              event.preventDefault();
              if (isDashboardClickable) handleClick();
              else openQuotaPopoverImmediately();
            }}
            onMouseEnter={handleQuotaPopoverTriggerMouseEnter}
            onMouseLeave={handleQuotaPopoverMouseLeave}
            onFocus={() => {
              if (quotaPopoverRestoringFocusRef.current) return;
              quotaPopoverFocusInsideRef.current = true;
              openQuotaPopoverImmediately();
            }}
            onBlur={() => {
              quotaPopoverFocusInsideRef.current = false;
              scheduleQuotaPopoverClose();
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              closeQuotaPopoverImmediately();
            }}
            className={buttonClass}
            aria-label={usageDashboardLabel ?? t('quotaCard.usageTitle')}
          >
            {labelNode}
          </button>
        </PopoverTrigger>
        {/* 浮层挂到触发器紧跟其后的宿主：DOM 顺序 = 视觉顺序，Tab 才能从卡片继续走到
            右边下一枚 chip（原实现 portal 到 body 末尾，焦点进卡后就出不来了）。 */}
        <div ref={setQuotaPopoverPortalHost} className="contents" />
        <PopoverContent
          ref={quotaPopoverContentRef}
          portalContainer={quotaPopoverPortalHost}
          // Radix 给 FocusScope 写死 `loop：true`（见 popover.tsx）：Tab 在卡内永远环回。
          // 把两个 Tab 边缘接过来，让 Tab 能从卡片走到右边下一枚 chip（用户实测）。
          onKeyDownCapture={(event) => {
            if (event.key !== 'Tab') return;
            const cardRoot = event.currentTarget;
            if (!(cardRoot instanceof HTMLElement)) return;
            if (handOffTabFromCard(cardRoot, event)) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          side="top"
          align="end"
          sideOffset={8}
          collisionPadding={8}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (quotaPopoverOpenSourceRef.current !== 'focus') return;
            const dashboardButton = quotaPopoverDashboardButtonRef.current;
            const focusTarget =
              dashboardButton ??
              quotaPopoverContentRef.current?.querySelector<HTMLElement>('[role=region]');
            focusTarget?.focus({ preventScroll: true });
            quotaPopoverFocusTakenRef.current = Boolean(
              focusTarget && document.activeElement === focusTarget,
            );
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            restoreQuotaPopoverFocus();
          }}
          onEscapeKeyDown={closeQuotaPopoverImmediately}
          onMouseEnter={handleQuotaPopoverMouseEnter}
          onMouseLeave={handleQuotaPopoverMouseLeave}
          onFocusCapture={() => {
            quotaPopoverFocusInsideRef.current = true;
            // 内容无论因键盘还是鼠标获得焦点，都算卡片已接管焦点；关闭时统一归还 trigger。
            quotaPopoverFocusTakenRef.current = true;
            keepQuotaPopoverOpen();
          }}
          onBlurCapture={(event) => {
            const nextTarget = event.relatedTarget;
            if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
            if (quotaPopoverRestoringFocusRef.current) return;
            // Tab 已将焦点交给卡片外的控件；自然离开只关闭卡片，
            // 不让延时器或 close-autofocus 再把焦点抢回 trigger。
            quotaPopoverFocusInsideRef.current = false;
            quotaPopoverFocusTakenRef.current = false;
            quotaPopoverOpenSourceRef.current = null;
            scheduleQuotaPopoverClose();
          }}
          className="w-[340px] max-w-[calc(100vw-16px)] border-0 bg-transparent p-0 shadow-none"
        >
          <QuotaHoverCard
            account={account}
            nowMs={windowLabelNowMs}
            sessionUsage={quotaCardSessionUsage}
            taskUsageNote={taskUsageNote}
            turnUsage={quotaCardTurnUsage}
            dashboardLabel={usageDashboardLabel}
            onOpenDashboard={handleClick}
            dashboardButtonRef={quotaPopoverDashboardButtonRef}
          />
        </PopoverContent>
      </Popover>
      {confettiBurst && (
        <QuotaResetConfetti
          key={confettiBurst.nonce}
          anchor={confettiBurst.anchor}
          onDone={() => setConfettiBurst(null)}
        />
      )}
    </div>
  );
}
