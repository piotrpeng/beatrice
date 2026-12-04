// @vitest-environment jsdom

import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  claude: null as unknown,
  codexAuthMode: 'claude_subscription' as string | null,
  codexUsage: null as unknown,
  personalQuota: null as unknown,
  refreshes: 0,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
    t: (key: string, options: Record<string, string | number> = {}) => {
      const map: Record<string, string> = {
        'quotaCard.fiveHourLabel': '5 小时',
        'quotaCard.weeklyLabel': '周限',
        'sidebarQuota.title': '账号额度',
        'sidebarQuota.label': '额度',
      };
      if (key === 'sidebarQuota.fiveHour') return `5h ${options.percent}%`;
      if (key === 'sidebarQuota.weekly') return `周 ${options.percent}%`;
      if (key === 'quotaCard.myQuotaLabel') return `我的额度（剩余 ${options.remaining}）`;
      if (key === 'quotaCard.remainingPercent') return `剩余 ${options.percent}%`;
      return map[key] ?? key;
    },
  }),
}));

vi.mock('@/hooks/useAwbClaudeSubscriptionUsage', () => ({
  useAwbClaudeSubscriptionUsage: () => state.claude,
}));
vi.mock('@/hooks/useAwbPersonalQuota', () => ({
  useAwbPersonalQuota: () => state.personalQuota,
}));
vi.mock('@/hooks/useAwbRemoteCatalog', () => ({
  useAwbRemoteCatalog: () => ({ authMode: state.codexAuthMode, loading: false }),
}));
vi.mock('@/hooks/useAccountUsage', () => ({
  useAccountUsage: (_sessionId: unknown, vendorKey: unknown) =>
    vendorKey === 'codex' ? state.codexUsage : null,
  requestCodexAccountRefresh: () => {
    state.refreshes += 1;
  },
}));

import { SidebarQuotaEntry } from '../SidebarQuotaEntry';

const win = (utilization: number) => ({ utilization, resetsAt: null, severity: null });

beforeEach(() => {
  state.refreshes = 0;
  state.codexAuthMode = 'claude_subscription';
  state.personalQuota = { ...win(23), used: 23, limit: 100 };
  state.claude = {
    status: 'ready',
    available: true,
    reason: null,
    refresh: () => {},
    snapshot: {
      fiveHour: win(13),
      sevenDay: win(90),
      scoped: [],
      extraUsage: null,
      subscriptionType: 'max',
      source: 'oauth-endpoint',
      updatedAt: Date.now(),
    },
  };
  state.codexUsage = {
    primary: { usedPercent: 38, windowMinutes: 300, resetsAt: null },
    secondary: { usedPercent: 55, windowMinutes: 10_080, resetsAt: null },
    updatedAt: Date.now(),
  };
});

describe('SidebarQuotaEntry', () => {
  it('有个人额度时行上 5 小时只看个人额度，周限取引擎里剩余最少的', () => {
    render(<SidebarQuotaEntry />);
    const entry = screen.getByTestId('sidebar-quota-entry');
    // 5 小时：我的额度 77%（Codex 62% 更紧也不取）；周限：Claude 10%、Codex 45% → 10%。
    expect(within(entry).getByText('5h 77%')).toBeTruthy();
    expect(within(entry).getByText('周 10%').className).toContain('quota-bar-crit');
    expect(state.refreshes).toBe(1);
  });

  it('没设个人额度时行上 5 小时取引擎窗口里剩余最少的', () => {
    state.personalQuota = null;
    render(<SidebarQuotaEntry />);
    // Claude 87%、Codex 62% → 62%。
    expect(within(screen.getByTestId('sidebar-quota-entry')).getByText('5h 62%')).toBeTruthy();
  });

  it('点开后我的额度单列一段，Claude、Codex 各一段，不带会话用量', () => {
    render(<SidebarQuotaEntry />);
    fireEvent.click(screen.getByTestId('sidebar-quota-entry'));
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).getByText('账号额度')).toBeTruthy();
    expect(within(card).getAllByText(/^我的额度/)).toHaveLength(1);
    const [claude, codex] = within(card).getAllByTestId('quota-account-section');
    expect(within(claude).getByText('Claude')).toBeTruthy();
    expect(within(claude).queryByText(/^我的额度/)).toBeNull();
    expect(within(codex).getByText('Codex')).toBeTruthy();
    expect(within(codex).getAllByTestId('quota-window')).toHaveLength(2);
    expect(within(card).queryByTestId('quota-session-usage')).toBeNull();
    expect(within(card).queryByTestId('quota-turn-usage')).toBeNull();
    expect(state.refreshes).toBe(2);
  });

  it('引擎没有订阅时整段不出现，我的额度照常显示', () => {
    state.codexAuthMode = 'gateway';
    state.claude = {
      ...(state.claude as object),
      snapshot: {
        fiveHour: null,
        sevenDay: null,
        scoped: [],
          extraUsage: null,
        subscriptionType: null,
        source: 'awb-token-quota',
        updatedAt: Date.now(),
      },
    };
    render(<SidebarQuotaEntry />);
    expect(within(screen.getByTestId('sidebar-quota-entry')).getByText('5h 77%')).toBeTruthy();
    fireEvent.click(screen.getByTestId('sidebar-quota-entry'));
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).queryByText('Claude')).toBeNull();
    expect(within(card).queryByText('Codex')).toBeNull();
    expect(within(card).queryAllByTestId('quota-account-section')).toHaveLength(0);
    expect(within(card).queryByText(/没有订阅余量/)).toBeNull();
    expect(state.refreshes).toBe(0);
  });

  it('只有 Codex 订阅时 Claude 整段不出现', () => {
    state.personalQuota = null;
    state.claude = {
      ...(state.claude as object),
      snapshot: {
        fiveHour: null,
        sevenDay: null,
        scoped: [],
          extraUsage: null,
        subscriptionType: null,
        source: null,
        updatedAt: null,
      },
    };
    render(<SidebarQuotaEntry />);
    fireEvent.click(screen.getByTestId('sidebar-quota-entry'));
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).getByText('Codex')).toBeTruthy();
    expect(within(card).queryByText('Claude')).toBeNull();
  });

  it('一段都没有时整个入口都不出现', () => {
    state.personalQuota = null;
    state.codexAuthMode = 'gateway';
    state.claude = {
      ...(state.claude as object),
      snapshot: {
        fiveHour: null,
        sevenDay: null,
        scoped: [],
          extraUsage: null,
        subscriptionType: null,
        source: null,
        updatedAt: null,
      },
    };
    render(<SidebarQuotaEntry />);
    expect(screen.queryByTestId('sidebar-quota-entry')).toBeNull();
  });
});
