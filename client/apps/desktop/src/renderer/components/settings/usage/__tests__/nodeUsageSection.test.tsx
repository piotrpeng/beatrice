// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NodeUsageSection } from '../NodeUsageSection';
const state = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (s: string, options?: { dates?: string }) => (options?.dates ? s + ' ' + options.dates : s),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../nodeUsageModel', async (original) => ({
  ...(await original<typeof import('../nodeUsageModel')>()),
  nodeUsageRequest: state.rpc,
  nodeUsageDay: () => '2026-11-17',
}));
vi.mock('@/components/ui/date-picker', () => ({
  DateField: ({
    ariaLabel,
    value,
    onChange,
  }: {
    ariaLabel: string;
    value: string | null;
    onChange: (v: string) => void;
  }) => <input aria-label={ariaLabel} value={value ?? ''} onChange={(e) => onChange(e.target.value)} />,
}));
const quotas = {
  node: { id: 'node-a', name: 'Node A' },
  updated_at: '2026-11-17T12:00:00Z',
  members: [
    {
      user_id: 'a',
      name: 'Alice',
      username: 'alice',
      available: true,
      token_quota_used: 85,
      token_quota_limit: 100,
      token_quota_used_percent: 85,
      token_quota_resets_at: 2000000000,
    },
    {
      user_id: 'b',
      name: 'Bob',
      username: 'bob',
      available: false,
      token_quota_used: null,
      token_quota_limit: null,
      token_quota_resets_at: null,
    },
  ],
};
const report = {
  node: quotas.node,
  updated_at: quotas.updated_at,
  start_date: '2026-10-19',
  end_date: '2026-11-17',
  member_count: 2,
  members: [
    {
      user_id: 'a',
      account_key: 'a',
      name: 'Alice',
      kind: 'human',
      daily: [{ day: '2026-11-17', total_tokens: 100 }, { day: '2026-11-01', total_tokens: 10 }],
    },
  ],
  daily_by_engine_model: [
    { day: '2026-11-17', engine: 'codex', model: 'gpt-x', input_tokens: 100 },
    { day: '2026-11-01', engine: 'claude', model: 'sonnet', input_tokens: 10 },
  ],
  avatars: { a: 'data:image/png;base64,YXZhdGFy' },
};
beforeEach(() => {
  state.rpc.mockImplementation(async (p) => (p.view === 'quota' ? quotas : report));
});
afterEach(() => {
  cleanup();
  state.rpc.mockReset();
});
it.each(['history', 'quota'])('waits for %s before showing the node report and members together', async (last) => {
  let finish!: () => void;
  const pending = new Promise(resolve => {
    finish = () => resolve(last === 'quota' ? quotas : report);
  });
  state.rpc.mockImplementation(async ({ view }) => {
    if (view === last) return pending;
    return view === 'quota' ? quotas : report;
  });

  await act(async () => {
    render(<NodeUsageSection onDenied={vi.fn()} />);
  });
  expect(state.rpc.mock.calls.map(([params]) => params.view)).toEqual(['history', 'quota']);
  expect(screen.getByRole('status', { name: 'usageDashboard.updating' })).toBeTruthy();
  expect(screen.queryByText('usageHistory.daily.title')).toBeNull();
  expect(screen.queryByText('nodeUsage.byMember')).toBeNull();

  await act(async () => finish());
  expect(screen.getByText('usageHistory.summary.title')).toBeTruthy();
  expect(screen.getByText('usageHistory.heatmap.title')).toBeTruthy();
  expect(screen.getByText('usageHistory.daily.title')).toBeTruthy();
  expect(screen.getByText('usageHistory.byModel.title')).toBeTruthy();
  expect(screen.getByText('nodeUsage.byMember')).toBeTruthy();
  expect(screen.getByText('15 / 100')).toBeTruthy();
});

it.each(['history', 'quota'])('shows available data and can retry when %s fails on entry', async (failed) => {
  state.rpc.mockImplementation(async ({ view }) => {
    if (view === failed) throw new Error('request failed');
    return view === 'quota' ? quotas : report;
  });
  render(<NodeUsageSection onDenied={vi.fn()} />);

  const retryLabel = failed === 'quota' ? 'nodeUsage.retry' : 'usageHistory.retry';
  await screen.findByRole('button', { name: retryLabel });
  expect(screen.getByText(failed === 'quota' ? 'usageHistory.daily.title' : '15 / 100')).toBeTruthy();
  expect(screen.getByText('nodeUsage.byMember')).toBeTruthy();
  expect(screen.queryByRole('status', { name: 'usageDashboard.updating' })).toBeNull();

  state.rpc.mockImplementation(async ({ view }) => view === 'quota' ? quotas : report);
  fireEvent.click(screen.getByRole('button', { name: retryLabel }));
  await screen.findByText(failed === 'quota' ? '15 / 100' : 'usageHistory.daily.title');
  expect(screen.queryByRole('button', { name: retryLabel })).toBeNull();
  expect(state.rpc.mock.calls.map(([params]) => params.view)).toEqual(['history', 'quota', failed]);
});

it('lets a slow first quota request finish and keeps the report visible during background refresh', async () => {
  vi.useFakeTimers();
  let onEvent!: (event: { type: string }) => void;
  vi.stubGlobal('electronAPI', { team: { onEvent: (handler: typeof onEvent) => { onEvent = handler; } } });
  try {
    let finish!: () => void;
    const pending = new Promise(resolve => {
      finish = () => resolve(quotas);
    });
    state.rpc.mockImplementation(({ view }) => view === 'quota' ? pending : Promise.resolve(report));

    await act(async () => {
      render(<NodeUsageSection onDenied={vi.fn()} />);
    });
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(state.rpc.mock.calls.map(([params]) => params.view)).toEqual(['history', 'quota']);
    await act(async () => finish());
    expect(screen.getByText('15 / 100')).toBeTruthy();

    const updatedQuotas = { ...quotas, members: [{ ...quotas.members[0], token_quota_used: 80 }] };
    let finishRefresh!: () => void;
    state.rpc.mockImplementation(({ view }) => view === 'history' ? Promise.resolve(report) : new Promise(resolve => {
      finishRefresh = () => resolve(updatedQuotas);
    }));
    await act(async () => {
      onEvent({ type: 'node_usage:changed' });
      vi.advanceTimersByTime(50);
    });
    expect(state.rpc.mock.calls.map(([params]) => params.view)).toEqual(['history', 'quota', 'history', 'quota']);
    expect(screen.getByText('usageHistory.daily.title')).toBeTruthy();
    expect(screen.getByText('15 / 100')).toBeTruthy();
    await act(async () => finishRefresh());
    expect(screen.getByText('20 / 100')).toBeTruthy();
  } finally {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('shows the shared charts, the MinIO-backed portrait and independent quota per member', async () => {
  render(<NodeUsageSection onDenied={vi.fn()} />);
  await screen.findByText('usageHistory.daily.title');
  let alice = screen.getByText('Alice').closest('tr')!;
  expect(within(alice).getByText('15 / 100')).toBeTruthy();
  expect(within(alice).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('15');
  expect(alice.querySelector('img')?.getAttribute('src')).toBe(report.avatars.a);
  expect(screen.queryByText('usageHistory.byAgent.title')).toBeNull();
  expect(screen.queryByText('usageHistory.tasks.title')).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: 'usageHistory.range.date' }), {
    target: { value: '2026-11-01' },
  });
  alice = screen.getByText('Alice').closest('tr')!;
  expect(within(alice).getByText('10')).toBeTruthy();
  expect(within(alice).getByText('15 / 100')).toBeTruthy();
  expect(state.rpc.mock.calls.filter(c => c[0].view === 'history')).toHaveLength(1);
  expect(state.rpc.mock.calls.filter(c => c[0].view === 'quota')).toHaveLength(1);
});
it('keeps member names as plain text and sends only the node-level requests', async () => {
  render(<NodeUsageSection onDenied={vi.fn()} />);
  const alice = await screen.findByText('Alice');
  fireEvent.click(alice);
  expect(alice.closest('button, a')).toBeNull();
  expect(state.rpc.mock.calls.filter(c => c[0].view === 'history')).toHaveLength(1);
  expect(state.rpc.mock.calls.every(c => !('node_id' in c[0]) && !('member_id' in c[0]))).toBe(true);
});
it('permission revocation clears node reports through the scope callback', async () => {
  state.rpc.mockRejectedValue(new Error('denied [node_usage_forbidden]'));
  const onDenied = vi.fn();
  render(<NodeUsageSection onDenied={onDenied} />);
  await waitFor(() => expect(onDenied).toHaveBeenCalled());
  expect(screen.queryByText('15%')).toBeNull();
});

it('does not assign a digital employee an independent member budget', async () => {
  const employee = {
    account_key: 'employee',
    user_id: 'employee',
    name: 'Digital colleague',
    kind: 'ai',
    current: true,
    total_tokens: 100,
    turns: 2,
    daily: [],
  };
  state.rpc.mockImplementation(async (p) =>
    p.view === 'quota'
      ? quotas
      : { ...report, members: [employee] },
  );
  render(<NodeUsageSection onDenied={vi.fn()} />);
  await screen.findByText('15%');
  expect(screen.queryByText('Digital colleague')).toBeNull();
});

it('shows all members in the same table', async () => {
  const extra = Array.from({ length: 9 }, (_, i) => ({
    ...quotas.members[0],
    user_id: 'x' + i,
    name: 'Extra ' + i,
    username: 'extra' + i,
  }));
  state.rpc.mockImplementation(async (p) =>
    p.view === 'quota'
      ? { ...quotas, members: [...quotas.members, ...extra] }
      : report,
  );
  render(<NodeUsageSection onDenied={vi.fn()} />);
  await screen.findByText('nodeUsage.byMember');
  expect(screen.queryByRole('columnheader', { name: /changeVsDates/ })).toBeNull();
  expect(screen.getAllByRole('table')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'nodeUsage.nextPage' })).toBeNull();
  expect(screen.getByText('Extra 8')).toBeTruthy();
  expect(screen.getByText('Alice')).toBeTruthy();
});
