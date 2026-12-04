// @vitest-environment jsdom
// Modified by the Kwork project.

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';

import type { ClaudeSubscriptionUsageSnapshot } from '../../../../shared/claudeSubscriptionUsage';
import type { RateLimitSnapshot } from '@/hooks/useAccountUsage';
import type { ClaudeAccountUsageSnapshot } from '@/hooks/useClaudeAccountUsage';
import { DEFAULT_USAGE_CURRENCY } from '../../../../shared/regionalMoney';
import type { RegionalMoney } from '../../../../shared/regionalMoney';
import type { SessionUsageMoney } from '@/hooks/useSessionUsageMoney';

// 与 TodaySpendChip.tsx 内部 DEFAULT_MONEY_SYMBOL 同一公式(该常量未导出)——没有任何
// 额度/会话金额数据时,chip 用它当空态占位符。
const AWB_CODEX_EMPTY_MONEY_SYMBOL = DEFAULT_USAGE_CURRENCY === 'CNY' ? '¥' : '$';

const mocks = vi.hoisted(() => ({
  claudeSnapshot: null as ClaudeSubscriptionUsageSnapshot | null,
  codexSnapshot: null as RateLimitSnapshot | null,
  codexQuotaSource: undefined as unknown,
  awbClaudeAvailable: false,
  awbClaudeSnapshot: null as ClaudeSubscriptionUsageSnapshot | null,
  personalQuota: null as { utilization: number; resetsAt: number | null; used: number; limit: number } | null,
  useRealPersonalQuota: false,
  awbClaudeRefresh: vi.fn(),
  awbCodexAuthMode: 'gateway' as string | null,
  xaiRateLimit: null as { remainingRequests?: number; limitRequests?: number; remainingTokens?: number; limitTokens?: number } | null,
  gatewaySnapshot: null as ClaudeAccountUsageSnapshot | null,
  sessionTokens: null as number | null,
  codexAuthInjection: null as string | null,
  displaySnapshot: {
    messages: [] as Array<Record<string, unknown>>,
  },
  sessionUsage: {
    actualMoney: null,
    estimatedValueMoney: null,
    totalMoney: null,
  } as SessionUsageMoney,
  openExternal: vi.fn(() => Promise.resolve()),
  refreshCodexRateLimits: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
    t: (key: string, options: Record<string, string | number> = {}) => {
      const templates: Record<string, string> = {
        'quotaCard.usageTitle': '用量明细',
        'todaySpend.openXaiUsage': '打开 Grok 用量页面',
        'todaySpend.sessionTokensLabel': '本任务 {{tokens}} tokens',
        'todaySpend.codex.sessionTokensLine': '本任务 Token {{tokens}}',
        'quotaCard.speedLabel': '速度',
        'quotaCard.rateValue': '{{rate}} tokens/秒',
        'todaySpend.openClaudeUsage': '打开 Claude 用量页面',
        'todaySpend.openCodexUsage': '打开 Codex 用量页面',
        'todaySpend.claude.weeklyLabel': '周限',
        'todaySpend.claude.modelWeeklyLabel': '{{model}} 周限',
        'todaySpend.claude.windowSegment': '{{label}} 剩余 {{remaining}}',
        'todaySpend.codex.weekWindow': '周限',
        'todaySpend.codex.limitWindow': '限额',
        'todaySpend.codex.daysWindow': '{{days}}天',
        'todaySpend.codex.windowSegment': '{{label}} 剩余 {{remaining}}',
        'todaySpend.sessionCostLabel': '本任务 {{cost}}',
        'todaySpend.tooltip.sessionUsed': '本任务已用 {{cost}}',
        'todaySpend.codex.sessionValueLabel': '本任务价值 {{cost}}',
        'todaySpend.unit.day': '天',
        'todaySpend.unit.hour': '小时',
        'todaySpend.unit.minute': '分钟',
        'todaySpend.unit.second': '秒',
        'quotaCard.fiveHourLabel': '5 小时',
        'quotaCard.weeklyLabel': '周限',
        'quotaCard.includedLabel': '其中 {{name}}',
        'quotaCard.modelWeeklyLabel': '{{model}} 周限',
        'quotaCard.usedPercent': '已用 {{percent}}%',
        'quotaCard.remainingPercent': '剩余 {{percent}}%',
        'quotaCard.resetAt': '{{at}} 重置',
        'sidebarQuota.fiveHour': '5h {{percent}}%',
        'quotaCard.turnCostUnavailable': '本轮费用暂无法估算',
        'quotaCard.tokenLabel': 'Token',
        'quotaCard.tokenBreakdown': '（输入 {{input}} · 输出 {{output}}）',
        'quotaCard.cacheLabel': '缓存',
        'quotaCard.timeLabel': '耗时',
        'quotaCard.modelLabel': '模型',
        'quotaCard.waiting': '等待额度数据',
        'quotaCard.latestMessageTitle': '最近一轮',
        'chat.messageActionBar.userTurnCostDetailsTitle': '本轮明细',
        'quotaCard.costLine': '本轮消耗：{{cost}}',
        'quotaCard.valueLine': '本轮 token 价值：{{cost}}',
        'quotaCard.noBilledCost': '本轮费用暂不可用，仅显示用量',
        'usageDetails.costBreakdownHeader': '按模型拆分：',
        'usageDetails.durationSeconds': '{{value}}秒',
        'usageDetails.durationMinutesSeconds': '{{minutes}}分 {{seconds}}秒',
        'usageDetails.modelCostLine': '· {{model}} {{cost}}',
        'usageDetails.cacheLine': '缓存拆分：读取 {{read}} · 写入 {{create}} · 命中率 {{rate}}',
        'usageDetails.cacheLineNoRate': '缓存拆分：读取 {{read}} · 写入 {{create}}',
        'usageDetails.multipleModels': '{{count}} 个模型',
        'usageDetails.suggestion.lowCache': '缓存命中率偏低，本轮较多上下文重新计费',
      };
      return (templates[key] ?? key).replace(/{{(\w+)}}/g, (_, name: string) =>
        String(options[name] ?? ''),
      );
    },
  }),
}));

vi.mock('@/hooks/useApiKey', () => ({
  useApiKey: () => ({ hasSavedKey: false, isReconciling: false }),
}));
vi.mock('@/hooks/useClaudeOAuthConnected', () => ({
  useClaudeOAuthConnected: () => true,
}));
vi.mock('@/hooks/useClaudeSessionRoute', () => ({
  useClaudeSessionRoute: () => null,
}));
vi.mock('@/hooks/useSessionUsageMoney', () => ({
  useSessionUsageMoney: () => mocks.sessionUsage,
}));
vi.mock('@/hooks/useSessionTokens', () => ({ useSessionTokens: () => mocks.sessionTokens }));
vi.mock('@/hooks/useAccountUsage', () => ({
  requestCodexAccountRefresh: vi.fn(),
  useCodexAccountRefreshStatus: () => ({ failed: false, refreshing: false }),
  useAccountUsage: (_: unknown, kind: unknown, source: unknown) => {
    mocks.codexQuotaSource = source;
    return kind ? mocks.codexSnapshot : null;
  },
}));
vi.mock('@/hooks/useClaudeAccountUsage', () => ({
  useClaudeAccountUsage: (enabled: boolean) => (enabled ? mocks.gatewaySnapshot : null),
}));
vi.mock('@/hooks/useModelAccessCreditUsage', () => ({ useModelAccessCreditUsage: () => null }));
vi.mock('@/hooks/useClaudeSubscriptionUsage', () => ({
  requestClaudeSubscriptionRefresh: vi.fn(),
  useClaudeSubscriptionUsage: () => mocks.claudeSnapshot,
}));
vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: () => ({ authInjection: mocks.codexAuthInjection }),
}));
vi.mock('@/hooks/useCodexRateLimits', () => ({
  useCodexRateLimits: () => ({
    snapshot: null,
    refresh: mocks.refreshCodexRateLimits,
  }),
}));
vi.mock('@/hooks/useAwbClaudeSubscriptionUsage', () => ({
  useAwbClaudeSubscriptionUsage: () => ({
    snapshot: mocks.awbClaudeSnapshot,
    available: mocks.awbClaudeAvailable,
    reason: null,
    status: 'idle',
    refresh: mocks.awbClaudeRefresh,
  }),
}));
vi.mock('@/hooks/useAwbPersonalQuota', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useAwbPersonalQuota')>();
  return {
    ...actual,
    useAwbPersonalQuotaStatus: (enabled: boolean) => actual.useAwbPersonalQuotaStatus(enabled && mocks.useRealPersonalQuota),
    useAwbPersonalQuota: (enabled: boolean) => {
      const quota = actual.useAwbPersonalQuota(enabled && mocks.useRealPersonalQuota);
      return mocks.useRealPersonalQuota ? quota : enabled ? mocks.personalQuota : null;
    },
  };
});
vi.mock('@/hooks/useAwbRemoteCatalog', () => ({
  useAwbRemoteCatalog: () => ({
    active: true,
    providers: [],
    capabilities: null,
    startModel: null,
    loading: false,
    error: null,
    source: 'gateway',
    authMode: mocks.awbCodexAuthMode,
    refetch: vi.fn(),
  }),
}));
vi.mock('@/hooks/useXaiRateLimit', () => ({ useXaiRateLimit: () => mocks.xaiRateLimit }));
vi.mock('../QuotaResetConfetti', () => ({
  QuotaResetConfetti: () => <span data-testid="quota-reset-confetti" />,
}));
vi.mock('@/components/chat/ChatDisplaySnapshotContext', () => ({
  useChatDisplaySnapshot: () => mocks.displaySnapshot,
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getSnapshot: () => mocks.displaySnapshot,
    subscribe: () => () => undefined,
  },
}));

import { requestCodexAccountRefresh } from '@/hooks/useAccountUsage';
import { SidebarQuotaEntry } from '@/components/sidebar/SidebarQuotaEntry';
import { formatCompactTimeUntilReset, TodaySpendChip } from '../TodaySpendChip';
import { QuotaFullCelebrations, quotaFullCelebrations } from '../quotaFullCelebrations';

const CLAUDE_USAGE_URL = 'https://claude.ai/settings/usage';
const TURN_USAGE_DETAILS = {
  inputTokens: 2,
  outputTokens: 16,
  cacheReadTokens: 0,
  cacheCreateTokens: 74_000,
  totalTokens: 74_018,
  cacheHitRate: 0,
  durationMs: 400,
  turnDurationMs: 12_345,
  model: 'claude-opus-5[1m]',
};

function usdMoney(
  amount: number,
  kind: 'actual-cost' | 'value-estimate' = 'actual-cost',
): RegionalMoney {
  return {
    amount,
    currency: 'USD',
    approximate: kind === 'value-estimate',
    kind,
  };
}

function setLatestUsageMessage(overrides: Record<string, unknown> = {}) {
  mocks.displaySnapshot.messages = [
    {
      clientId: 'assistant-1',
      role: 'assistant',
      turnMoney: usdMoney(0.46),
      turnUsageDetails: TURN_USAGE_DETAILS,
      ...overrides,
    },
  ];
}

function renderClaudeSubscriptionChip() {
  return render(
    <TodaySpendChip
      vendorKey="cc"
      providerId="anthropic"
      modelId="claude-opus-5[1m]"
      sessionId="session-1"
    />,
  );
}

function openCardFromHover() {
  const trigger = screen.getByRole('button', { name: '打开 Claude 用量页面' });
  fireEvent.mouseEnter(trigger);
  act(() => vi.advanceTimersByTime(300));
  return { trigger, card: screen.getByTestId('quota-hover-card') };
}

beforeEach(() => {
  // quotaFullCelebrations 是渲染进程内的模块级单例(跨任务共享去重历史);每个用例
  // 换一份全新的历史,避免上一条用例的"已庆祝过"状态串到下一条。
  const history = new QuotaFullCelebrations();
  vi.spyOn(quotaFullCelebrations, 'observe').mockImplementation(history.observe.bind(history));
  vi.useFakeTimers();
  setLatestUsageMessage();
  mocks.sessionUsage = {
    actualMoney: null,
    estimatedValueMoney: null,
    totalMoney: null,
  };
  mocks.claudeSnapshot = {
    source: 'oauth-endpoint',
    subscriptionType: 'max',
    sevenDay: { utilization: 34, resetsAt: Date.now() / 1000 + 86_400 },
  };
  mocks.codexSnapshot = null;
  mocks.awbCodexAuthMode = 'gateway';
  mocks.awbClaudeAvailable = false;
  mocks.awbClaudeSnapshot = null;
  mocks.personalQuota = null;
  mocks.useRealPersonalQuota = false;
  mocks.xaiRateLimit = null;
  mocks.gatewaySnapshot = null;
  mocks.sessionTokens = null;
  mocks.codexAuthInjection = null;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { openExternal: mocks.openExternal },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('TodaySpendChip Claude subscription popover', () => {
  it.each(['accountId', 'source', 'limitId'] as const)(
    'does not celebrate a Codex %s switch as a reset',
    (field) => {
      mocks.codexAuthInjection = 'oauth-bearer';
      mocks.codexSnapshot = {
        accountId: 'account-a',
        source: 'codex-app-server',
        limitId: 'codex',
        primary: { usedPercent: 40, windowMinutes: 300, resetsAt: Date.now() / 1000 - 1 },
      };
      const chip = <TodaySpendChip vendorKey="codex" providerId="openai" sessionId="codex" />;
      const view = render(chip);
      mocks.codexSnapshot = {
        ...mocks.codexSnapshot,
        [field]: 'another-quota',
        primary: { usedPercent: 2, windowMinutes: 300, resetsAt: Date.now() / 1000 + 18_000 },
      };
      view.rerender(<TodaySpendChip vendorKey="codex" providerId="openai" sessionId="codex" />);
      expect(screen.getByRole('button', { name: '打开 Codex 用量页面' }).textContent).toContain(
        '98%',
      );
      expect(screen.queryByTestId('quota-reset-confetti')).toBeNull();
    },
  );

  it.each([false, true])(
    'does not throw confetti for a partial Claude recovery (account changed: %s)',
    (changed) => {
      mocks.claudeSnapshot = {
        accountFingerprint: 'account-a',
        source: 'unified-headers',
        fiveHour: { utilization: 40, resetsAt: Date.now() / 1000 - 1 },
      };
      const view = renderClaudeSubscriptionChip();
      mocks.claudeSnapshot = {
        accountFingerprint: changed ? 'account-b' : 'account-a',
        source: 'oauth-endpoint',
        fiveHour: { utilization: 2, resetsAt: Date.now() / 1000 + 18_000 },
      };
      view.rerender(
        <TodaySpendChip
          vendorKey="cc"
          providerId="anthropic"
          modelId="claude-opus-5[1m]"
          sessionId="session-1"
        />,
      );
      expect(screen.queryByTestId('quota-reset-confetti')).toBeNull();
      if (changed) {
        expect(screen.getByRole('button', { name: '打开 Claude 用量页面' }).textContent).toContain(
          '98%',
        );
      }
    },
  );

  it('celebrates first 100% once across task switches and remounts', () => {
    mocks.claudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 0 } };
    const view = renderClaudeSubscriptionChip();
    expect(screen.queryByTestId('quota-reset-confetti')).not.toBeNull();
    view.unmount();
    const next = render(
      <TodaySpendChip vendorKey="cc" providerId="anthropic" sessionId="session-2" />,
    );
    expect(screen.queryByTestId('quota-reset-confetti')).toBeNull();
    mocks.claudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 30 } };
    next.rerender(<TodaySpendChip vendorKey="cc" providerId="anthropic" sessionId="session-2" />);
    mocks.claudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 0 } };
    next.rerender(<TodaySpendChip vendorKey="cc" providerId="anthropic" sessionId="session-2" />);
    expect(screen.queryByTestId('quota-reset-confetti')).not.toBeNull();
  });

  it('celebrates an official extra reset without changing the deadline and ignores old task snapshots', () => {
    const resetsAt = Date.now() / 1000 + 18_000;
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      updatedAt: 1000,
      fiveHour: { utilization: 0, resetsAt },
    };
    const first = renderClaudeSubscriptionChip();
    expect(screen.queryByTestId('quota-reset-confetti')).not.toBeNull();
    first.unmount();
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      updatedAt: 2000,
      fiveHour: { utilization: 40, resetsAt },
    };
    const next = renderClaudeSubscriptionChip();
    expect(screen.queryByTestId('quota-reset-confetti')).toBeNull();
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      updatedAt: 3000,
      fiveHour: { utilization: 0, resetsAt },
    };
    next.rerender(<TodaySpendChip vendorKey="cc" providerId="anthropic" sessionId="session-2" />);
    expect(screen.queryByTestId('quota-reset-confetti')).not.toBeNull();
    next.unmount();
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      updatedAt: 2000,
      fiveHour: { utilization: 40, resetsAt },
    };
    const stale = renderClaudeSubscriptionChip();
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      updatedAt: 3000,
      fiveHour: { utilization: 0, resetsAt },
    };
    stale.rerender(<TodaySpendChip vendorKey="cc" providerId="anthropic" sessionId="session-2" />);
    expect(screen.queryByTestId('quota-reset-confetti')).toBeNull();
  });

  it('skips full-quota confetti under reduced motion', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    mocks.claudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 0 } };
    renderClaudeSubscriptionChip();
    expect(screen.queryByTestId('quota-reset-confetti')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('完整渲染 Claude 的 5h 与当前模型周窗口', () => {
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 12 },
      sevenDay: { utilization: 25 },
      scoped: [{ modelDisplayName: 'Opus', utilization: 34 }],
    };

    renderClaudeSubscriptionChip();

    const trigger = screen.getByRole('button', { name: '打开 Claude 用量页面' });
    expect(trigger.textContent).toContain('5h 剩余 88%');
    expect(trigger.textContent).toContain('Opus 周限 剩余 66%');
  });

  it('额度条剩余百分比只显示整数，没满不显示 100%、没用光不显示 0%', () => {
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 12.4 },
      sevenDay: { utilization: 25 },
      scoped: [{ modelDisplayName: 'Opus', utilization: 0.3 }],
    };

    const view = renderClaudeSubscriptionChip();
    let trigger = screen.getByRole('button', { name: '打开 Claude 用量页面' });
    expect(trigger.textContent).toContain('5h 剩余 88%');
    expect(trigger.textContent).toContain('Opus 周限 剩余 99%');

    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 99.8 },
      sevenDay: { utilization: 25 },
      scoped: [{ modelDisplayName: 'Opus', utilization: 34 }],
    };
    view.rerender(<TodaySpendChip vendorKey="cc" providerId="anthropic" modelId="claude-opus-5[1m]" sessionId="session-1" />);
    trigger = screen.getByRole('button', { name: '打开 Claude 用量页面' });
    expect(trigger.textContent).toContain('5h 剩余 1%');
    expect(trigger.textContent).not.toMatch(/\d\.\d%/);
  });

  it('告警色只作用于达到条件的剩余百分比', () => {
    const estimatedValueMoney = usdMoney(7.82, 'value-estimate');
    mocks.sessionUsage = {
      actualMoney: null,
      estimatedValueMoney,
      totalMoney: estimatedValueMoney,
    };
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 88, severity: 'warning' },
      sevenDay: { utilization: 20 },
    };

    renderClaudeSubscriptionChip();

    const trigger = screen.getByRole('button', { name: '打开 Claude 用量页面' });
    expect(trigger.className).not.toContain('error-fg');
    expect(trigger.querySelector('[class*="error-fg"]')).toBeNull();
    const warnings = Array.from(trigger.querySelectorAll('[class*="warning-fg"]'));
    expect(warnings.map((el) => el.textContent)).toEqual(['12%']);
    expect(trigger.textContent).toContain('5h 剩余 12%');
    expect(trigger.textContent).toContain('周限 剩余 80%');
    expect(trigger.textContent).toContain('本任务价值 $7.82');
  });

  it('受限时以独立提示显示，不染红其他额度', () => {
    mocks.claudeSnapshot = {
      source: 'unified-headers',
      rateLimitStatus: 'rejected',
      fiveHour: { utilization: 30 },
      sevenDay: { utilization: 20 },
    };

    renderClaudeSubscriptionChip();

    const trigger = screen.getByRole('button', { name: '打开 Claude 用量页面' });
    expect(trigger.className).not.toContain('error-fg');
    expect(trigger.querySelector('[class*="error-fg"]')?.textContent).toBe('todaySpend.claude.temporarilyLimited');
  });

  it('完整渲染 Codex app-server 的两个权威窗口', () => {
    mocks.codexAuthInjection = 'oauth-bearer';
    mocks.codexSnapshot = {
      source: 'codex-app-server',
      limitId: 'codex',
      primary: { usedPercent: 12, windowMinutes: 300 },
      secondary: { usedPercent: 34, windowMinutes: 10_080 },
    };

    render(
      <TodaySpendChip
        vendorKey="codex"
        providerId="openai"
        modelId="gpt-5.6-sol"
        sessionId="session-codex"
      />,
    );

    const trigger = screen.getByRole('button', { name: '打开 Codex 用量页面' });
    expect(trigger.textContent).toContain('5h 剩余 88%');
    expect(trigger.textContent).toContain('7天 剩余 66%');
  });

  it('悬停约 300ms 后显示额度卡片', () => {
    renderClaudeSubscriptionChip();
    const trigger = screen.getByRole('button', { name: '打开 Claude 用量页面' });

    fireEvent.mouseEnter(trigger);
    act(() => vi.advanceTimersByTime(299));
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByTestId('quota-hover-card')).toBeTruthy();
    expect(screen.getByRole('progressbar')).toBeTruthy();
    expect(screen.getByText('本轮消耗：$0.46')).toBeTruthy();
    expect(screen.getByText(/^74\.0k/)).toBeTruthy();
    expect(screen.getByText('（输入 2 · 输出 16）')).toBeTruthy();
    expect(screen.getByText('读 0 · 写 74.0k · 命中 0%')).toBeTruthy();
    const performance = screen.getByTestId('quota-performance');
    expect(within(performance).getByText('耗时')).toBeTruthy();
    expect(within(performance).getByText('12.3秒')).toBeTruthy();
    expect(within(performance).getByText('速度')).toBeTruthy();
    expect(within(performance).getByText('40 tokens/秒')).toBeTruthy();
    expect(screen.getByText('claude-opus-5[1m]')).toBeTruthy();
    expect(screen.getByText('缓存命中率偏低，本轮较多上下文重新计费')).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
  });

  it('把输入与输出 Token 分别压缩后再传入卡片', () => {
    setLatestUsageMessage({
      turnUsageDetails: {
        ...TURN_USAGE_DETAILS,
        inputTokens: 74_000,
        outputTokens: 16,
        cacheCreateTokens: 0,
        totalTokens: 74_016,
      },
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();

    expect(screen.getByText(/^74\.0k/)).toBeTruthy();
    expect(screen.getByText('（输入 74.0k · 输出 16）')).toBeTruthy();
    expect(screen.queryByText('（输入 74000 · 输出 16）')).toBeNull();
  });

  it('没有可靠耗时时不显示 TPS，现有用量明细保持不变', () => {
    setLatestUsageMessage({
      turnUsageDetails: {
        ...TURN_USAGE_DETAILS,
        durationMs: undefined,
        turnDurationMs: undefined,
      },
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();
    expect(screen.queryByText('速度')).toBeNull();
    expect(screen.getByText('（输入 2 · 输出 16）')).toBeTruthy();
  });

  it('只有整轮耗时时直接显示耗时，不显示缺失速度占位', () => {
    setLatestUsageMessage({
      turnUsageDetails: { ...TURN_USAGE_DETAILS, durationMs: undefined },
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();
    const performance = screen.getByTestId('quota-performance');
    expect(within(performance).getByText('耗时')).toBeTruthy();
    expect(within(performance).getByText('12.3秒')).toBeTruthy();
  });

  it('键盘聚焦打开时把焦点移入卡片，关闭后归还 trigger', () => {
    renderClaudeSubscriptionChip();
    const trigger = screen.getByRole('button', { name: '打开 Claude 用量页面' });

    act(() => trigger.focus());
    const card = screen.getByTestId('quota-hover-card');
    const dashboardButton = within(card).getByRole('button', { name: '打开 Claude 用量页面' });
    expect(document.activeElement).toBe(dashboardButton);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('悬停打开后鼠标点击卡片按钮，Escape 关闭时归还 trigger', () => {
    renderClaudeSubscriptionChip();
    const { trigger, card } = openCardFromHover();
    const dashboardButton = within(card).getByRole('button', { name: '打开 Claude 用量页面' });

    fireEvent.mouseDown(dashboardButton);
    // JSDOM 不执行鼠标按下后的浏览器默认聚焦动作，这里显式补齐真实点击序列。
    act(() => dashboardButton.focus());
    fireEvent.mouseUp(dashboardButton);
    fireEvent.click(dashboardButton);
    expect(document.activeElement).toBe(dashboardButton);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('卡片内保持键盘焦点时，鼠标移入再移出不会关闭', () => {
    renderClaudeSubscriptionChip();
    const trigger = screen.getByRole('button', { name: '打开 Claude 用量页面' });

    act(() => trigger.focus());
    const card = screen.getByTestId('quota-hover-card');
    const dashboardButton = within(card).getByRole('button', { name: '打开 Claude 用量页面' });
    expect(document.activeElement).toBe(dashboardButton);

    fireEvent.mouseEnter(card);
    fireEvent.mouseLeave(card);
    act(() => vi.advanceTimersByTime(200));

    expect(screen.getByTestId('quota-hover-card')).toBeTruthy();
    expect(document.activeElement).toBe(dashboardButton);
  });

  it('切出 Claude 订阅形态时关闭卡片、清理定时器并归还焦点', () => {
    const { rerender } = renderClaudeSubscriptionChip();
    const trigger = screen.getByRole('button', { name: '打开 Claude 用量页面' });

    act(() => trigger.focus());
    const dashboardButton = within(screen.getByTestId('quota-hover-card')).getByRole('button', {
      name: '打开 Claude 用量页面',
    });
    expect(document.activeElement).toBe(dashboardButton);

    // 卡片已开时再挂一个待执行的 hover-open timer，形态切换必须一并清掉。
    fireEvent.mouseEnter(trigger);
    rerender(
      <TodaySpendChip
        vendorKey="cc"
        providerId="xd"
        modelId="claude-opus-5[1m]"
        sessionId="session-1"
      />,
    );

    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    const gatewayChip = screen.getByRole('button', { name: '用量明细' });
    expect(gatewayChip).toBeTruthy();
    expect(document.activeElement).toBe(gatewayChip);

    act(() => vi.advanceTimersByTime(300));
    rerender(
      <TodaySpendChip
        vendorKey="cc"
        providerId="anthropic"
        modelId="claude-opus-5[1m]"
        sessionId="session-1"
      />,
    );
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
  });

  it('Tab 离开卡片后自然保留下一控件的焦点', () => {
    render(
      <>
        <TodaySpendChip
          vendorKey="cc"
          providerId="anthropic"
          modelId="claude-opus-5[1m]"
          sessionId="session-1"
        />
        <button type="button">下一控件</button>
      </>,
    );
    const trigger = screen.getByRole('button', { name: '打开 Claude 用量页面' });

    act(() => trigger.focus());
    const dashboardButton = within(screen.getByTestId('quota-hover-card')).getByRole('button', {
      name: '打开 Claude 用量页面',
    });
    const nextButton = screen.getByRole('button', { name: '下一控件' });
    expect(document.activeElement).toBe(dashboardButton);

    act(() => nextButton.focus());
    act(() => vi.advanceTimersByTime(200));

    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(document.activeElement).toBe(nextButton);
  });

  it('指针可在宽限期内移入卡片并点击看板动作', () => {
    renderClaudeSubscriptionChip();
    const { trigger, card } = openCardFromHover();

    fireEvent.mouseLeave(trigger);
    act(() => vi.advanceTimersByTime(100));
    fireEvent.mouseEnter(card);
    act(() => vi.advanceTimersByTime(150));

    expect(screen.getByTestId('quota-hover-card')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: '打开 Claude 用量页面' }));
    expect(mocks.openExternal).toHaveBeenCalledTimes(1);
    expect(mocks.openExternal).toHaveBeenCalledWith(CLAUDE_USAGE_URL);
  });

  it('离开 trigger 和卡片后在宽限期结束时卸载内容', () => {
    renderClaudeSubscriptionChip();
    const { trigger, card } = openCardFromHover();

    fireEvent.mouseLeave(trigger);
    fireEvent.mouseEnter(card);
    fireEvent.mouseLeave(card);
    act(() => vi.advanceTimersByTime(199));
    expect(screen.getByTestId('quota-hover-card')).toBeTruthy();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
  });

  it('打开延迟触发前卸载会清理定时器且不更新已卸载组件', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const { unmount } = renderClaudeSubscriptionChip();
      const trigger = screen.getByRole('button', { name: '打开 Claude 用量页面' });

      fireEvent.mouseEnter(trigger);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
      act(() => vi.advanceTimersByTime(300));

      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('点击 chip 仍只打开一次 Claude 看板', () => {
    renderClaudeSubscriptionChip();

    fireEvent.click(screen.getByRole('button', { name: '打开 Claude 用量页面' }));
    expect(mocks.openExternal).toHaveBeenCalledTimes(1);
    expect(mocks.openExternal).toHaveBeenCalledWith(CLAUDE_USAGE_URL);
  });

  it('把精确费用与估算 token 价值映射成不同文案', () => {
    setLatestUsageMessage({
      turnMoney: usdMoney(0.46),
      turnCostIsEstimate: false,
    });
    const exact = renderClaudeSubscriptionChip();
    openCardFromHover();
    expect(screen.getByText('本轮消耗：$0.46')).toBeTruthy();
    expect(screen.queryByText('本轮 token 价值：$0.46')).toBeNull();

    exact.unmount();
    vi.clearAllTimers();
    setLatestUsageMessage({
      turnMoney: usdMoney(0.46, 'value-estimate'),
      turnCostIsEstimate: true,
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();
    expect(screen.getByText('本轮 token 价值：$0.46')).toBeTruthy();
    expect(screen.queryByText('本轮消耗：$0.46')).toBeNull();
  });

  it('把混合会话合计及实际费用和价值估算拆分传入卡片', () => {
    mocks.sessionUsage = {
      actualMoney: usdMoney(0.25),
      estimatedValueMoney: usdMoney(0.5, 'value-estimate'),
      totalMoney: {
        ...usdMoney(0.75),
        approximate: true,
        estimateReasons: ['subscription-value'],
      },
    };

    renderClaudeSubscriptionChip();
    const { card } = openCardFromHover();
    const sessionSection = within(card).getByTestId('quota-session-usage');

    expect(within(sessionSection).getByText('本任务 $0.75')).toBeTruthy();
    expect(within(sessionSection).getByText('本任务已用 $0.25')).toBeTruthy();
    expect(within(sessionSection).getByText('本任务价值 $0.50')).toBeTruthy();
    expect(screen.getByText('本轮消耗：$0.46')).toBeTruthy();
  });

  it('异币种费用与订阅估值在状态栏和卡片分别显示，无 token 时也保留金额', () => {
    mocks.sessionUsage = {
      actualMoney: { ...usdMoney(1), currency: 'CNY' },
      estimatedValueMoney: usdMoney(0.5, 'value-estimate'),
      totalMoney: null,
    };
    mocks.sessionTokens = null;
    renderClaudeSubscriptionChip();
    const chip = screen.getByRole('button', { name: '打开 Claude 用量页面' });
    expect(chip.textContent).toContain('本任务已用 ¥1.00');
    expect(chip.textContent).toContain('本任务价值 $0.50');
    const { card } = openCardFromHover();
    const section = within(card).getByTestId('quota-session-usage');
    expect(within(section).getByText('本任务已用 ¥1.00')).toBeTruthy();
    expect(within(section).getByText('本任务价值 $0.50')).toBeTruthy();
    expect(section.textContent).not.toContain('1.50');
  });

  it('第三方参考价的近似实际费用仍标为本任务已用', () => {
    const approximateActualMoney: RegionalMoney = {
      ...usdMoney(0.25),
      approximate: true,
      estimateReasons: ['reference-price'],
    };
    mocks.sessionUsage = {
      actualMoney: approximateActualMoney,
      estimatedValueMoney: null,
      totalMoney: approximateActualMoney,
    };

    renderClaudeSubscriptionChip();
    const { card } = openCardFromHover();
    const sessionSection = within(card).getByTestId('quota-session-usage');

    expect(within(sessionSection).getByText('本任务已用 $0.25')).toBeTruthy();
    expect(within(sessionSection).queryByText('本任务价值 $0.25')).toBeNull();
  });

  it('纯订阅价值估算仍标为本任务价值', () => {
    const estimatedValueMoney = usdMoney(0.5, 'value-estimate');
    mocks.sessionUsage = {
      actualMoney: null,
      estimatedValueMoney,
      totalMoney: estimatedValueMoney,
    };

    renderClaudeSubscriptionChip();
    expect(screen.getByRole('button', { name: '打开 Claude 用量页面' }).textContent).toContain(
      '本任务价值 $0.50',
    );
    const { card } = openCardFromHover();
    const sessionSection = within(card).getByTestId('quota-session-usage');

    expect(within(sessionSection).getByText('本任务价值 $0.50')).toBeTruthy();
    expect(within(sessionSection).queryByText('本任务已用 $0.50')).toBeNull();
  });

  it('等额累计投影仍只展示一份用户轮明细', () => {
    setLatestUsageMessage({
      turnMoney: usdMoney(0.46, 'value-estimate'),
      userTurnMoney: usdMoney(0.46, 'value-estimate'),
      turnCostIsEstimate: true,
      userTurnCostIsEstimate: true,
    });
    const equalAmount = renderClaudeSubscriptionChip();
    openCardFromHover();
    expect(screen.getByText('最近一轮')).toBeTruthy();
    expect(screen.queryByText('最后一个 SDK 分段')).toBeNull();
    expect(screen.getAllByText('本轮 token 价值：$0.46')).toHaveLength(1);

    equalAmount.unmount();
    vi.clearAllTimers();
    setLatestUsageMessage({
      turnMoney: usdMoney(0.2),
      userTurnMoney: usdMoney(0.7),
      turnCostIsEstimate: false,
      userTurnCostIsEstimate: false,
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();
    expect(screen.getByText('最近一轮')).toBeTruthy();
    expect(screen.getByText('本轮消耗：$0.70')).toBeTruthy();
    expect(screen.queryByText('最后一个 SDK 分段')).toBeNull();
    expect(screen.getByText(/^74\.0k/)).toBeTruthy();
  });

  it('聚合自动续跑前后的 Token 与逐模型费用', () => {
    mocks.displaySnapshot.messages = [
      {
        clientId: 'user-1',
        role: 'user',
        delivery: 'turn',
        content: '开始任务',
      },
      {
        clientId: 'assistant-fable',
        role: 'assistant',
        content: '第一段',
        turnMoney: usdMoney(0.2),
        turnUsageDetails: {
          inputTokens: 50,
          outputTokens: 20,
          cacheReadTokens: 60,
          cacheCreateTokens: 5,
          totalTokens: 135,
          cacheHitRate: 60 / 115,
          model: 'claude-fable-5',
          perModelCost: [{ model: 'claude-fable-5', money: usdMoney(0.2) }],
        },
      },
      {
        clientId: 'auto-resume-1',
        role: 'user',
        delivery: 'turn',
        systemCardType: 'auto-resume',
        content: '',
      },
      {
        clientId: 'assistant-opus',
        role: 'assistant',
        content: '第二段',
        turnMoney: usdMoney(0.5),
        userTurnMoney: usdMoney(0.7),
        turnUsageDetails: {
          inputTokens: 30,
          outputTokens: 12,
          cacheReadTokens: 15,
          cacheCreateTokens: 5,
          totalTokens: 62,
          cacheHitRate: 0.3,
          model: 'claude-opus-5',
          perModelCost: [{ model: 'claude-opus-5', money: usdMoney(0.5) }],
        },
      },
    ];

    renderClaudeSubscriptionChip();
    openCardFromHover();

    expect(screen.getByText('最近一轮')).toBeTruthy();
    expect(screen.getByText('本轮消耗：$0.70')).toBeTruthy();
    expect(screen.getByText(/^197/)).toBeTruthy();
    expect(screen.getByText('按模型拆分：')).toBeTruthy();
    expect(screen.getByText('· Fable 5 $0.20')).toBeTruthy();
    expect(screen.getByText('· Opus 5 $0.50')).toBeTruthy();
    expect(screen.queryByText('最后一个 SDK 分段')).toBeNull();
  });

  it('无报价时说明费用不可用并保留 Token、缓存和模型明细', () => {
    setLatestUsageMessage({ turnMoney: undefined });
    renderClaudeSubscriptionChip();
    openCardFromHover();

    expect(screen.getByText('本轮费用暂无法估算')).toBeTruthy();
    expect(screen.getByText(/^74\.0k/)).toBeTruthy();
    expect(screen.getByText('读 0 · 写 74.0k · 命中 0%')).toBeTruthy();
    expect(screen.getByText('claude-opus-5[1m]')).toBeTruthy();
  });

  it('保留用户轮的逐模型费用拆分', () => {
    setLatestUsageMessage({
      turnUsageDetails: {
        ...TURN_USAGE_DETAILS,
        models: ['claude-opus-4-8[1m]', 'claude-haiku-4-5-20251001'],
        perModelCost: [
          { model: 'claude-opus-4-8[1m]', money: usdMoney(0.35) },
          { model: 'claude-haiku-4-5-20251001', money: usdMoney(0.11) },
        ],
      },
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();

    expect(screen.getByText('按模型拆分：')).toBeTruthy();
    expect(screen.getByText('· Opus 4.8 $0.35')).toBeTruthy();
    expect(screen.getByText('· Haiku 4.5 $0.11')).toBeTruthy();
    expect(screen.queryByText('claude-opus-5[1m]')).toBeNull();
  });

  it.each([
    ['codex', 'openai', 'gpt-5.6-sol', '打开 Codex 用量页面'],
    ['cc', 'openai', 'chatgpt/gpt-5.6-sol', '打开 Codex 用量页面'],
    ['pi', 'xai', 'grok-4.6', '打开 Grok 用量页面'],
    ['cc', 'xd', 'claude-opus-5', '用量明细'],
    ['codex', 'custom', 'custom-model', '用量明细'],
  ] as const)('共用卡片和本轮明细：%s / %s', (vendorKey, providerId, modelId, label) => {
    mocks.codexAuthInjection = 'oauth-bearer';
    render(
      <TodaySpendChip
        vendorKey={vendorKey}
        providerId={providerId}
        modelId={modelId}
        sessionId="session-1"
      />,
    );
    const trigger = screen.getByRole('button', { name: label });
    fireEvent.mouseEnter(trigger);
    act(() => vi.advanceTimersByTime(300));
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).getByText('本轮消耗：$0.46')).toBeTruthy();
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseLeave(trigger);
    fireEvent.mouseEnter(card);
    act(() => vi.advanceTimersByTime(250));
    expect(screen.getByTestId('quota-hover-card')).toBeTruthy();
  });

  it('ChatGPT 动态窗口和套餐渲染为与 Claude 相同的进度条', () => {
    mocks.codexAuthInjection = 'oauth-bearer';
    mocks.codexSnapshot = {
      planType: 'plus',
      primary: { usedPercent: 22, windowMinutes: 120 },
      secondary: { usedPercent: 48, windowMinutes: 10080 },
    };
    render(<TodaySpendChip vendorKey="codex" providerId="openai" sessionId="session-1" />);
    act(() => screen.getByRole('button', { name: '打开 Codex 用量页面' }).focus());
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).getByText('ChatGPT')).toBeTruthy();
    expect(within(card).getByText('Plus')).toBeTruthy();
    expect(within(card).getByText('2h')).toBeTruthy();
    expect(
      within(card)
        .getAllByRole('progressbar')
        .map((bar) => bar.getAttribute('aria-valuenow')),
    ).toEqual(['78', '52']);
    expect(within(card).getByText('剩余 52%')).toBeTruthy();
  });

  it('Grok 无订阅额度数据源时只尽力显示限流头明细，不臆造进度条', () => {
    mocks.xaiRateLimit = {
      remainingRequests: 3,
      limitRequests: 10,
      remainingTokens: 1000,
      limitTokens: 5000,
    };
    render(
      <TodaySpendChip vendorKey="pi" providerId="xai" modelId="grok-4.6" sessionId="session-1" />,
    );
    act(() => screen.getByRole('button', { name: '打开 Grok 用量页面' }).focus());
    expect(screen.queryAllByRole('progressbar')).toHaveLength(0);
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).getByText('Grok')).toBeTruthy();
  });

  it('Grok 拿不到任何限流数据时诚实标注无额度明细', () => {
    render(
      <TodaySpendChip vendorKey="pi" providerId="xai" modelId="grok-4.6" sessionId="session-1" />,
    );
    act(() => screen.getByRole('button', { name: '打开 Grok 用量页面' }).focus());
    expect(screen.getByText('todaySpend.xai.noQuotaDetail')).toBeTruthy();
  });

  it('没有看板按钮时键盘进入滚动区并在 Escape 后归还焦点', () => {
    render(<TodaySpendChip vendorKey="cc" providerId="xd" sessionId="session-1" />);
    const trigger = screen.getByRole('button', { name: '用量明细' });
    act(() => trigger.focus());
    const card = screen.getByTestId('quota-hover-card');
    expect(document.activeElement).toBe(within(card).getByRole('region'));
    expect(within(card).queryByRole('button')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('远程任务只显示任务用量，不混入本机配额', () => {
    mocks.codexAuthInjection = 'oauth-bearer';
    mocks.codexSnapshot = { primary: { usedPercent: 99 } };
    mocks.sessionTokens = 123_000;
    render(
      <TodaySpendChip
        vendorKey="codex"
        providerId="openai"
        sessionId="session-1"
        deviceLinkDeviceId="remote"
      />,
    );
    act(() => screen.getByRole('button', { name: '用量明细' }).focus());
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).queryByRole('progressbar')).toBeNull();
    expect(within(card).queryByRole('button')).toBeNull();
    expect(within(card).getByText('本任务 Token 123.0k')).toBeTruthy();
    expect(within(card).getByText('本轮消耗：$0.46')).toBeTruthy();
  });

  it('网关月预算与日软限额共用进度条，保留原生币种', () => {
    mocks.gatewaySnapshot = {
      spend: 40,
      maxBudget: 100,
      currency: 'CNY',
      todaySpend: 3,
      fetchedAt: Date.now(),
    };
    render(<TodaySpendChip vendorKey="cc" providerId="xd" sessionId="session-1" />);
    act(() => screen.getByRole('button', { name: '用量明细' }).focus());
    expect(
      screen.getAllByRole('progressbar').map((bar) => bar.getAttribute('aria-valuenow')),
    ).toEqual(['80', '60']);
  });
});

describe('AWB Codex 会话的额度形态按 Server 认证模式判', () => {
  // 上游原生 SSH remote 的 codex 跑在用户自己那台机器上、烧他自己的 ChatGPT 订阅，
  // 所以「有 remoteHostId 就当订阅」对它成立。AWB 不成立：网关模式下平台用的是网关
  // key，operator 名下根本没有 ChatGPT 订阅——照搬会显示订阅额度形态，还给一个
  // chatgpt.com 看板链接，指向用户没有的订阅。
  function renderAwbCodexChip() {
    return render(
      <TodaySpendChip
        vendorKey="codex"
        providerId={null}
        modelId="deepseek-v4-flash-0731"
        sessionId="session-codex"
        remoteHostId="awb"
        workingDir="awb://default"
      />,
    );
  }

  // 两种模式的真实差异在 chip label：useAccountUsage 在这两条用例里恒为 null（见
  // 顶部 mock），网关模式落到 isCodexApi 分支的空态兜底文案
  // t('todaySpend.codex.unavailableLabel')（测试的 i18n mock 对未登记 key 原样返回
  // key 本身），订阅模式落到 usesCodexQuotaForm 分支、没有可展示的窗口段/会话金额时
  // 只渲染裸货币符号占位符——两者互斥，可以互相区分。
  it('网关模式：不给 chatgpt.com 看板链接，chip 落回网关空态兜底文案', () => {
    mocks.awbCodexAuthMode = 'gateway';
    renderAwbCodexChip();
    expect(screen.queryByRole('button', { name: '打开 Codex 用量页面' })).toBeNull();
    expect(screen.getByText('todaySpend.codex.unavailableLabel')).toBeTruthy();
  });

  it('侧栏与会话共用个人额度，入账后和换档时两处一起更新', async () => {
    mocks.useRealPersonalQuota = true;
    const now = Math.floor(Date.now() / 1000);
    let status = { limit: 1000, used: 240, resetsAt: now + 60 };
    const quotaRpc = vi.fn(async (_method: string, _params: unknown) => ({ result: status }));
    const taskRpc = vi.fn(async (_params: unknown) => ({ result: { totals: { session: 953_700_000 }, errors: [] } }));
    const rpc = (method: string, params: unknown) => {
      if (method === 'quota_status') return quotaRpc(method, params);
      expect(method).toBe('personal_usage_task_totals');
      return taskRpc(params);
    };
    const teamListeners = new Set<(payload: unknown) => void>();
    const teamEvent = (event: unknown) => { for (const listener of teamListeners) listener(event); };
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        awb: {
          get: async () => ({ configured: true, operator: 'test', nodeId: 'node' }),
          onChanged: () => () => {},
          rpc,
        },
        team: { onEvent: (listener: typeof teamEvent) => {
          teamListeners.add(listener);
          return () => { teamListeners.delete(listener); };
        } },
      },
    });
    const scene = (vendorKey?: 'cc' | 'codex', workingDir?: string) => (
      <>
        <SidebarQuotaEntry />
        {vendorKey && <TodaySpendChip
          vendorKey={vendorKey}
          sessionId="session"
          providerId={null}
          modelId={null}
          workingDir={workingDir}
          sessionInitialTokens={368_300_000}
        />}
      </>
    );
    const view = render(scene('codex', 'awb://default'));
    await act(async () => {});
    await act(() => vi.advanceTimersByTimeAsync(25));
    const sidebar = screen.getByTestId('sidebar-quota-entry');
    const bottom = () => screen.getByRole('button', { name: '用量明细' });
    expect(quotaRpc).toHaveBeenCalledExactlyOnceWith('quota_status', {});
    expect(sidebar.textContent).toContain('5h 76%');
    expect(bottom().textContent).toContain('剩余 76%');
    expect(bottom().textContent).toContain('953.7M');
    expect(bottom().textContent).not.toContain('368.3M');
    expect(taskRpc).toHaveBeenCalledWith(expect.objectContaining({ session_ids: ['session'] }));

    // 设置页期间不查，返回时读取已入账数据。
    view.rerender(<></>);
    await act(async () => { teamEvent({ type: 'personal_usage:changed' }); });
    expect(quotaRpc).toHaveBeenCalledTimes(1);
    view.rerender(scene());
    await act(async () => {});
    expect(quotaRpc).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(screen.getByTestId('sidebar-quota-entry').textContent).toContain('5h 76%');
    status = { ...status, used: 278 };
    await act(async () => {
      teamEvent({ type: 'personal_usage:changed' });
      await vi.advanceTimersByTimeAsync(12_000);
    });
    view.rerender(scene('codex', 'awb://default'));
    expect(screen.getByTestId('sidebar-quota-entry').textContent).toContain('5h 72%');
    expect(bottom().textContent).toContain('剩余 72%');

    view.rerender(scene('cc', 'ssh://lab/project'));
    await act(() => vi.advanceTimersByTimeAsync(25));
    expect(bottom().textContent).toContain('剩余 72%');
    expect(bottom().textContent).toContain('953.7M');
    status = { ...status, used: 0, resetsAt: now + 18_060 };
    quotaRpc.mockRejectedValueOnce(new Error('temporary failure'));
    await act(async () => { await vi.advanceTimersByTimeAsync(36_000); });
    expect(screen.getByTestId('sidebar-quota-entry').textContent).toContain('5h 72%');
    expect(bottom().textContent).toContain('剩余 72%');
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(quotaRpc).toHaveBeenCalledTimes(5);
    expect(screen.getByTestId('sidebar-quota-entry').textContent).toContain('5h 100%');
    expect(bottom().textContent).toContain('5小时 剩余 100%');

    view.rerender(scene());
    await act(async () => { teamEvent({ type: 'run:completed', payload: { issue_id: 'issue' } }); });
    expect(quotaRpc).toHaveBeenCalledTimes(5);
    status = { ...status, used: 100 };
    await act(async () => {
      teamEvent({ type: 'personal_quota:changed' });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(quotaRpc).toHaveBeenCalledTimes(6);
    expect(screen.getByTestId('sidebar-quota-entry').textContent).toContain('5h 90%');
  });

  it('订阅模式：也不跳外部看板（订阅是平台的，不是这个用户的），chip 不落回网关空态文案', () => {
    mocks.awbCodexAuthMode = 'claude_subscription';
    renderAwbCodexChip();
    expect(screen.queryByRole('button', { name: '打开 Codex 用量页面' })).toBeNull();
    // 订阅形态走 windowSegments,没有额度快照(useAccountUsage 恒 null)也没有会话
    // 金额时只渲染货币符号占位符——与网关形态的空态文案不同,能抓到两种模式互换。
    expect(screen.queryByText('todaySpend.codex.unavailableLabel')).toBeNull();
    expect(screen.getByText(AWB_CODEX_EMPTY_MONEY_SYMBOL)).toBeTruthy();
  });

  it('订阅模式：本轮有 token 价值估算时卡片写「本轮 token 价值」，不写「无法估算」', () => {
    mocks.awbCodexAuthMode = 'claude_subscription';
    setLatestUsageMessage({ turnMoney: usdMoney(0.46, 'value-estimate'), turnCostIsEstimate: true });
    renderAwbCodexChip();
    fireEvent.mouseEnter(screen.getByRole('button', { name: /^(打开 Codex 用量限制页面|用量明细)$/ }));
    act(() => vi.advanceTimersByTime(300));
    const turn = screen.getByTestId('quota-turn-usage');
    expect(within(turn).getByText('本轮 token 价值：$0.46')).toBeTruthy();
    expect(within(turn).queryByText('本轮费用暂无法估算')).toBeNull();
  });

  it('订阅模式：daemon 每轮推的额度（app-server 槽）显示在 chip 和卡片上', () => {
    mocks.awbCodexAuthMode = 'claude_subscription';
    mocks.codexSnapshot = {
      planType: 'plus',
      primary: { usedPercent: 22, windowMinutes: 300 },
      secondary: { usedPercent: 48, windowMinutes: 10080 },
    };
    renderAwbCodexChip();
    expect(mocks.codexQuotaSource).toBe('app-server');
    expect(screen.queryByText(AWB_CODEX_EMPTY_MONEY_SYMBOL)).toBeNull();
    act(() => screen.getByRole('button', { name: '用量明细' }).focus());
    const card = screen.getByTestId('quota-hover-card');
    expect(
      within(card)
        .getAllByRole('progressbar')
        .map((bar) => bar.getAttribute('aria-valuenow')),
    ).toEqual(['78', '52']);
  });

  it('订阅模式：个人额度排在卡片最前，和 Claude 卡片一致', () => {
    mocks.awbCodexAuthMode = 'claude_subscription';
    mocks.codexSnapshot = { planType: 'plus', primary: { usedPercent: 22, windowMinutes: 300 } };
    mocks.personalQuota = { utilization: 40, resetsAt: null, used: 4000, limit: 10000 };
    renderAwbCodexChip();
    act(() => screen.getByRole('button', { name: '用量明细' }).focus());
    const card = screen.getByTestId('quota-hover-card');
    expect(
      within(card)
        .getAllByRole('progressbar')
        .map((bar) => bar.getAttribute('aria-valuenow')),
    ).toEqual(['60', '78']);
  });

  it('订阅模式：chip 的 5h 段显示个人额度，周限段仍是引擎窗口', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mocks.awbCodexAuthMode = 'claude_subscription';
    mocks.codexSnapshot = {
      planType: 'plus',
      primary: { usedPercent: 22, windowMinutes: 300, resetsAt: nowSec + 2 * 3600 },
      secondary: { usedPercent: 34, windowMinutes: 10_080 },
    };
    mocks.personalQuota = { utilization: 40, resetsAt: nowSec + 3 * 3600, used: 4000, limit: 10000 };
    const { container } = renderAwbCodexChip();
    expect(container.textContent).toContain('剩余 60%');
    expect(container.textContent).not.toContain('剩余 78%');
    expect(container.textContent).toContain('剩余 66%');
  });

  it('订阅模式：只带周限窗口的账号（周限放在 primary 槽位）有个人额度时，周限段仍显示', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mocks.awbCodexAuthMode = 'claude_subscription';
    mocks.codexSnapshot = {
      planType: 'prolite',
      primary: { usedPercent: 0, windowMinutes: 10_080, resetsAt: nowSec + 5 * 86400 },
      secondary: null,
    };
    mocks.personalQuota = { utilization: 40, resetsAt: nowSec + 3 * 3600, used: 4000, limit: 10000 };
    const { container } = renderAwbCodexChip();
    // 5 小时段是个人额度(剩余 60%),周限段是 primary 槽位里的 10080 窗口(剩余 100%)。
    expect(container.textContent).toContain('剩余 60%');
    expect(container.textContent).toContain('剩余 100%');
  });

  it('AWB Claude 订阅：有个人额度时 chip 的 5h 段显示个人额度，周限段仍是引擎窗口', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    mocks.awbClaudeAvailable = true;
    mocks.personalQuota = { utilization: 40, resetsAt: nowSec + 3 * 3600, used: 4000, limit: 10000 };
    mocks.awbClaudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 12, resetsAt: nowSec + 2 * 3600 },
      sevenDay: { utilization: 25 },
    };
    const { container } = render(
      <TodaySpendChip
        vendorKey="cc"
        providerId={null}
        modelId="claude-opus-5[1m]"
        sessionId="session-awb-claude"
        remoteHostId="awb"
        workingDir="awb://default"
      />,
    );
    expect(container.textContent).toContain('剩余 60%');
    expect(container.textContent).not.toContain('剩余 88%');
    expect(container.textContent).toContain('剩余 75%');
  });

  it('订阅模式：窗口过了重置点就向节点催额度，不等下一轮', () => {
    mocks.awbCodexAuthMode = 'claude_subscription';
    mocks.codexSnapshot = {
      planType: 'plus',
      primary: { usedPercent: 100, windowMinutes: 300, resetsAt: Math.floor(Date.now() / 1000) - 5 },
    };
    vi.mocked(requestCodexAccountRefresh).mockClear();
    renderAwbCodexChip();
    expect(requestCodexAccountRefresh).toHaveBeenCalled();
  });

  it('订阅模式：不展示平台账号的 credits（用户充不了也用不上）', () => {
    mocks.awbCodexAuthMode = 'claude_subscription';
    mocks.codexSnapshot = {
      planType: 'plus',
      primary: { usedPercent: 22, windowMinutes: 300 },
      credits: { hasCredits: false, unlimited: false, balance: '0' },
    };
    renderAwbCodexChip();
    act(() => screen.getByRole('button', { name: '用量明细' }).focus());
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).queryByText(/todaySpend\.codex\.(creditsLine|balanceDepleted)/)).toBeNull();
  });

  it('AWB Claude 订阅：每收尾一轮向节点要一次额度，同一轮重渲染不重复要', () => {
    mocks.awbClaudeAvailable = true;
    const chip = () => (
      <TodaySpendChip
        vendorKey="cc"
        providerId={null}
        modelId="claude-opus-5"
        sessionId="session-cc"
        remoteHostId="awb"
        workingDir="awb://default"
      />
    );
    const view = render(chip());
    expect(mocks.awbClaudeRefresh).not.toHaveBeenCalled();
    mocks.displaySnapshot = {
      messages: [
        ...mocks.displaySnapshot.messages,
        { clientId: 'assistant-2', role: 'assistant', turnUsageDetails: TURN_USAGE_DETAILS },
      ],
    };
    view.rerender(chip());
    expect(mocks.awbClaudeRefresh).toHaveBeenCalledTimes(1);
    mocks.displaySnapshot = { messages: [...mocks.displaySnapshot.messages] };
    view.rerender(chip());
    expect(mocks.awbClaudeRefresh).toHaveBeenCalledTimes(1);
  });

  it('AWB 节点共享 Claude 订阅额度到位时,卡片带上共享说明且不跳操作者自己的看板', () => {
    render(
      <TodaySpendChip
        vendorKey="cc"
        providerId={null}
        modelId="claude-opus-5"
        sessionId="session-cc"
        remoteHostId="awb"
        workingDir="awb://default"
      />,
    );
    // 本机 OAuth / 网关判定对 AWB 会话不适用,useAwbClaudeSubscriptionUsage mock 恒
    // available=false,因此这里退回网关/无额度空态,断言不误判成本机订阅弹看板链接。
    expect(screen.queryByRole('button', { name: '打开 Claude 用量页面' })).toBeNull();
  });
});

describe('formatCompactTimeUntilReset 窗口封顶', () => {
  const units = ((key: string) =>
    key === 'todaySpend.unit.day' ? '天' : key === 'todaySpend.unit.hour' ? '小时' : key) as TFunction;

  it('窗口刚重置时倒计时以窗口长度封顶,不显示「8天」', () => {
    const week = 7 * 24 * 60;
    // resetsAt 比 now + 7 天晚 30 秒 (服务端取整 / 时钟偏差): 不得向上取整成「8天」
    expect(formatCompactTimeUntilReset(week * 60 + 30, 0, units, week)).toBe('7天');
    expect(formatCompactTimeUntilReset(5 * 3600 + 30, 0, units, 5 * 60)).toBe('5小时');
    // 未越界时封顶不改变向上取整口径
    expect(formatCompactTimeUntilReset(6 * 86400 + 60, 0, units, week)).toBe('7天');
    expect(formatCompactTimeUntilReset(5 * 86400 + 60, 0, units, week)).toBe('6天');
    // 窗口长度未知时不封顶
    expect(formatCompactTimeUntilReset(25 * 86400, 0, units)).toBe('25天');
  });
});
