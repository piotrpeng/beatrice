// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TrayPanel } from '../TrayPanel';

const { refresh, readUsage, personalQuota } = vi.hoisted(() => ({
  refresh: vi.fn(), readUsage: vi.fn(), personalQuota: { used: 32 },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: {} }) }));
vi.mock('@/hooks/useAwbClaudeSubscriptionUsage', () => ({
  useAwbClaudeSubscriptionUsage: () => ({
    snapshot: { fiveHour: { utilization: 25 }, scoped: [] }, refresh,
  }),
}));
vi.mock('@/hooks/useAwbPersonalQuota', () => ({
  useAwbPersonalQuota: () => ({ limit: 100, used: personalQuota.used, utilization: personalQuota.used }), retryAwbPersonalQuota: refresh,
}));
vi.mock('@/hooks/useAwbRemoteCatalog', () => ({ useAwbRemoteCatalog: () => ({ authMode: 'claude_subscription' }) }));
vi.mock('@/hooks/useAccountUsage', () => ({
  useAccountUsage: () => ({
    primary: { usedPercent: 10, windowMinutes: 300 },
    secondary: { usedPercent: 27, windowMinutes: 10080 },
    planType: 'free',
    credits: { balance: '0', hasCredits: false },
  }),
  requestCodexAccountRefresh: refresh,
}));
vi.mock('@/hooks/useAwbUsageHistory', () => ({
  localDayKey: () => '2026-11-20',
  useAwbUsageHistory: (days: number) => {
    readUsage(days);
    return { history: { days: [], totals: { todayTokens: 30, last30DaysTokens: 900 } }, retry: refresh };
  },
  useAwbUsageTaskRanking: () => ({ rows: [], retry: refresh }),
}));
vi.mock('@/lib/orcaSessionIdentity', () => ({ resolveSessionRoute: vi.fn() }));
vi.mock('../trayActivity', () => {
  const makeActivity = (title: string) => ({
    unread: { rows: [{ id: title, title, open: vi.fn() }], loading: false, failed: false },
    running: { rows: [], loading: false, failed: false },
    refresh,
  });
  return {
    useSoloTrayActivity: () => makeActivity('solo task'),
    useTeamTrayActivity: (spaceId: string) => makeActivity(`team task ${spaceId}`),
  };
});

afterEach(() => {
  localStorage.removeItem('kwork.windowsTray.hiddenQuotaSources');
  localStorage.removeItem('kwork.windowsTray.options');
  readUsage.mockClear();
  personalQuota.used = 32;
});

describe('Windows tray contents', () => {
  it('shows personal, Claude and Codex quotas and opens personal usage history', () => {
    const open = vi.fn();
    const view = render(<TrayPanel spaceId={null} open={open} />);
    expect(screen.getByRole('meter', { name: 'trayPanel.mine' }).getAttribute('aria-valuenow')).toBe('68');
    expect(screen.getByRole('meter', { name: 'Claude Code' }).getAttribute('aria-valuenow')).toBe('75');
    expect(screen.getByRole('meter', { name: 'Codex' }).getAttribute('aria-valuenow')).toBe('90');
    expect(screen.getByRole('button', { name: 'solo task' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /trayPanel.expand/ }));
    expect(open).toHaveBeenCalledWith('/settings?tab=usage');
    view.unmount();
  });

  it('shows Team tasks in Team mode and switches tabs', () => {
    const view = render(<TrayPanel spaceId="demo" open={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'team task demo' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'trayPanel.running' }));
    expect(screen.getByText('trayPanel.noRunning')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'trayPanel.today' }));
    expect(screen.getByText('30', { exact: false, selector: '.kwork-tray-today' })).toBeTruthy();
    view.unmount();
  });

  it('keeps settings in the tray and remembers hidden sources when reopened', () => {
    const open = vi.fn();
    const view = render(<TrayPanel spaceId={null} open={open} />);
    fireEvent.click(screen.getByRole('button', { name: 'trayPanel.settings' }));
    expect(screen.getByRole('heading', { name: 'trayPanel.traySettings' })).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'Claude Code' }));
    fireEvent.click(screen.getByRole('button', { name: 'trayPanel.back' }));
    expect(screen.queryByRole('meter', { name: 'Claude Code' })).toBeNull();
    expect(open).not.toHaveBeenCalled();
    view.unmount();

    const next = render(<TrayPanel spaceId="demo" open={open} />);
    expect(screen.queryByRole('meter', { name: 'Claude Code' })).toBeNull();
    expect(screen.getByRole('meter', { name: 'Codex' })).toBeTruthy();
    next.unmount();
  });

  it('opens quota details and returns to the overview inside the tray', () => {
    const open = vi.fn();
    const view = render(<TrayPanel spaceId={null} open={open} />);
    expect(screen.getByRole('img', { name: 'Kwork' })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'trayPanel.openDetails' })[1]);
    expect(screen.getByRole('heading', { name: 'Claude Code' })).toBeTruthy();
    expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('75');
    expect(screen.getByText('trayPanel.detailReset')).toBeTruthy();
    expect(screen.getByText('trayPanel.detailAccount')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'trayPanel.back' }));
    expect(screen.getAllByRole('meter')).toHaveLength(3);
    expect(open).not.toHaveBeenCalled();
    view.unmount();
  });

  it('persists source order, task privacy and the chosen usage period', () => {
    const view = render(<TrayPanel spaceId="demo" open={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'trayPanel.settings' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'trayPanel.moveUp' })[2]);
    fireEvent.click(screen.getByRole('switch', { name: 'trayPanel.privateTitles' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'trayPanel.period' }), { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: 'trayPanel.done' }));
    expect(screen.getAllByRole('meter').map(meter => meter.getAttribute('aria-label'))).toEqual(['trayPanel.mine', 'Codex', 'Claude Code']);
    expect(screen.queryByText('team task demo')).toBeNull();
    expect(screen.getByText('trayPanel.hiddenTitle')).toBeTruthy();
    expect(readUsage).toHaveBeenLastCalledWith(7);
    view.unmount();

    const next = render(<TrayPanel spaceId={null} open={vi.fn()} />);
    expect(screen.getByText('trayPanel.hiddenTitle')).toBeTruthy();
    expect(readUsage).toHaveBeenLastCalledWith(7);
    next.unmount();
  });

  it('uses real Token values in the personal quota detail and opens usage history from its footer', () => {
    const open = vi.fn();
    const view = render(<TrayPanel spaceId="demo" open={open} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'trayPanel.openDetails' })[0]);
    expect(screen.getByRole('meter').getAttribute('aria-valuetext')).toBe('68 Token');
    expect(screen.getByText('100')).toBeTruthy();
    expect(screen.getByText('32')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'trayPanel.expand' }));
    expect(open).toHaveBeenCalledWith('/settings?tab=usage');
    view.unmount();
  });

  it('shows the Codex plan and switches between weekly and short quota windows', () => {
    const view = render(<TrayPanel spaceId={null} open={vi.fn()} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'trayPanel.openDetails' })[2]);
    expect(screen.getAllByText('Free')).toHaveLength(2);
    expect(screen.queryByText('todaySpend.codex.creditsLine')).toBeNull();
    expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('73');
    fireEvent.click(screen.getByRole('button', { name: 'quotaCard.fiveHourLabel' }));
    expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('90');
    view.unmount();
  });

  it('warns with 10% remaining and only reports exhaustion at the limit', () => {
    personalQuota.used = 90;
    const props = { spaceId: null, open: vi.fn() };
    const view = render(<TrayPanel {...props} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'trayPanel.openDetails' })[0]);
    expect(screen.getByText('quotaCard.myQuotaWarning')).toBeTruthy();
    expect(screen.queryByText('quotaCard.myQuotaRejected')).toBeNull();
    personalQuota.used = 100;
    view.rerender(<TrayPanel {...props} />);
    expect(screen.getByText('quotaCard.myQuotaRejected')).toBeTruthy();
    view.unmount();
  });
});
