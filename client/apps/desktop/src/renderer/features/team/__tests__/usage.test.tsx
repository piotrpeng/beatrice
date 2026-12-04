// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}${JSON.stringify(o)}` : k),
    i18n: { language: 'en' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../projects/pickers', () => ({ ProjectIcon: ({ value }: { value: string }) => <span data-testid="project-icon">{value}</span> }));
vi.mock('../nav', async (orig) => ({ ...(await orig<typeof import('../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../issues/detail/ExecutionLog', () => ({
  RunTranscriptDialog: ({ run }: { run: { id: string } | null }) => (run ? <div role="dialog">transcript {run.id}</div> : null),
}));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { IssueCatalogProvider } from '../issues/catalog';
import { teamQueryClient } from '../query/client';
import { UsagePage } from '../pages/UsagePage';
import { SelectField } from '@/components/ui/select';
import { EmployeeUsageCard } from '../usage/EmployeeUsageCard';
import { bucketize, dayKeys, durationScale, fmtDuration, niceScale, RESTRICTED, sortFailures } from '../usage/model';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const totals = (o: Record<string, number> = {}) => ({
  cost_usd: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, total_seconds: 0,
  run_count: 0, failed_count: 0, cancelled_count: 0, issue_count: 0, ...o,
});
const today = dayKeys(1)[0];

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  api.get.mockReset();
  api.get.mockResolvedValue([]); // 字典 + 当前用户的查询也走这里，没专门 mock 的路径回空
  teamQueryClient.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('usage model', () => {
  it('fills the window and buckets weeks', () => {
    const keys = dayKeys(14, new Date(2026, 9, 24));
    expect([keys[0], keys[13]]).toEqual(['2026-10-11', '2026-10-24']);
    const weekly = bucketize(keys, (k) => (k === '2026-10-24' ? 5 : 1), 'weekly');
    expect(weekly.map((b) => [b.key, b.value])).toEqual([['2026-10-11', 7], ['2026-10-18', 11]]);
    const parts = bucketize(keys, () => 2, 'weekly', () => [1, 1]);
    expect(parts[0].parts).toEqual([7, 7]);
  });

  it('gives at least two ticks and a top tick no lower than the max', () => {
    expect(niceScale(10, true)).toEqual({ top: 10, ticks: [5, 10] });
    expect(niceScale(11, true)).toEqual({ top: 15, ticks: [5, 10, 15] });
    expect(niceScale(1, true)).toEqual({ top: 2, ticks: [1, 2] });
    expect(niceScale(1_800_000).top).toBeGreaterThanOrEqual(1_800_000);
    for (const max of [0.3, 3, 7, 42, 999, 12345]) {
      const s = niceScale(max);
      expect(s.ticks.length).toBeGreaterThanOrEqual(2);
      expect(s.top).toBeGreaterThanOrEqual(max);
    }
    expect(niceScale(0)).toEqual({ top: 0, ticks: [] });
  });

  it('puts duration ticks on whole seconds, minutes or hours', () => {
    expect(durationScale(40)).toMatchObject({ unit: 'seconds', ticks: [20, 40] });
    const m = durationScale(300);
    expect(m.unit).toBe('minutes');
    expect(m.top).toBeGreaterThanOrEqual(300);
    expect(m.ticks.every((v) => (v / 60) % 1 === 0)).toBe(true);
    expect(durationScale(5 * 3600).unit).toBe('hours');
  });
});

describe('usage formats', () => {
  it('writes durations in words and a dash for zero', () => {
    const t = ((k: string, o?: Record<string, unknown>) => (o ? `${k}${JSON.stringify(o)}` : k)) as never;
    expect(fmtDuration(t, 0)).toBe('—');
    expect(fmtDuration(t, 30)).toBe('duration.lessThanMinute');
    expect(fmtDuration(t, 150)).toBe('duration.minutes{"m":2}');
    expect(fmtDuration(t, 3900)).toBe('duration.hoursMinutes{"h":1,"m":5}');
  });
});

describe('SelectField', () => {
  it('keeps a very long option on one line and the panel at least 240px wide', async () => {
    const long = 'acc-ux-超长项目名用来检查项目列表、侧栏、任务详情里的项目选择器怎么截断 A very long project title for truncation checks';
    render(
      <SelectField size="sm" className="w-[180px]" ariaLabel="pick" value="a" onValueChange={() => {}}
        options={[{ value: 'a', label: '全部' }, { value: 'long', label: long }]} />,
    );
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'pick' }), { key: 'ArrowDown', code: 'ArrowDown' });
    const option = await screen.findByRole('option', { name: long });
    expect(option.getAttribute('title')).toBe(long);
    // 选项文字套在单行截断的 span 里（Radix ItemText 自己不收 className）
    const text = within(option).getByText(long);
    expect(text.className).toContain('truncate');
    expect(option.className).toContain('h-9');
    const panel = option.closest('[data-radix-popper-content-wrapper] > *') ?? option.closest('[role="listbox"]')?.parentElement;
    expect(panel?.className).toContain('w-[max(var(--radix-select-trigger-width),240px)]');
    expect(panel?.className).toContain('max-w-[360px]');
  });
});

/** 用量页总览接口的应答：没给的图当空 */
const overview = (parts: Record<string, unknown>) =>
  ({ daily: [], by_employee: [], failures_daily: [], failures_by_employee: [], failed_runs: { runs: [], hidden: [] }, ...parts });

describe('UsagePage', () => {
  it('shows KPIs, leaderboard with the restricted row, and the errors tab', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/projects') return [{ id: 'p1', title: 'Chip' }];
      if (path.startsWith('/team/v1/spaces/s1/usage/overview')) return overview({ daily: [{ date: today, ...totals({ cost_usd: 3.5, input_tokens: 1000, output_tokens: 500, total_seconds: 600, run_count: 4, failed_count: 1, issue_count: 2 }) }], by_employee: [
        { employee_id: 'e1', name: 'Coder', avatar: '', archived: false, ...totals({ cost_usd: 2, run_count: 3 }) },
        { employee_id: RESTRICTED, name: '', avatar: '', archived: false, ...totals({ cost_usd: 1.5, run_count: 1, failed_count: 1 }) },
      ], failures_daily: [
        { date: today, status: 'completed', failure_reason: '', run_count: 3 },
        { date: today, status: 'failed', failure_reason: 'agent_error.unknown', run_count: 1 },
      ], by_squad: [{
        squad_id: 'q1', ...totals({ run_count: 1, input_tokens: 510 }),
        members: [{ employee_id: 'e1', ...totals({ run_count: 1, input_tokens: 510 }) }],
      }], failures_by_employee: [
        { employee_id: RESTRICTED, name: '', status: 'failed', failure_reason: 'agent_error.unknown', run_count: 1 },
      ] });
      throw new Error(`unexpected ${path}`);
    });
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider></MemoryRouter>);
    expect(await screen.findByText('$3.50')).toBeTruthy();
    expect(api.get.mock.calls.some(([p]) => String(p).includes('days=30') && String(p).includes('tz='))).toBe(true);
    expect(screen.getByText('Coder')).toBeTruthy();
    expect(screen.getByText('leaderboard.restricted')).toBeTruthy();
    expect(screen.getAllByTestId('usage-bar')).toHaveLength(30);

    // 按数字员工：默认按 Tokens 降序；独立相对用量条；普通排行不显示失败列
    const board = screen.getByRole('region', { name: 'leaderboard.title' });
    expect(screen.getByRole('radiogroup', { name: 'leaderboard.sortLabel' })).toBeTruthy();
    const leaderboardSort = screen.getByRole('radiogroup', { name: 'leaderboard.sortLabel' });
    expect(within(leaderboardSort).getByRole('radio', { name: 'leaderboard.tokens' })).toBeTruthy();
    expect(within(board).queryByRole('columnheader', { name: /leaderboard.failed/ })).toBeNull();
    fireEvent.click(within(leaderboardSort).getByRole('radio', { name: 'leaderboard.cost' }));
    const names = () => within(board).getAllByRole('row').slice(1).map((r) => r.querySelector('td span[title]')?.textContent);
    expect(names()).toEqual(['Coder', 'leaderboard.restricted']);
    fireEvent.click(within(board).getByRole('radio', { name: 'leaderboard.squad' }));
    expect(within(leaderboardSort).getByRole('radio', { name: 'leaderboard.cost' }).getAttribute('aria-checked')).toBe('true');
    const squadRow = within(board).getAllByRole('row')[1];
    expect(squadRow.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(squadRow);
    expect(within(board).getAllByRole('row')).toHaveLength(3);
    expect(squadRow.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(within(board).getByRole('radio', { name: 'leaderboard.employee' }));

    // 趋势默认看 Tokens（照 Multica）；悬停柱子即时出浮层
    expect(screen.getByRole('radio', { name: 'trend.tokens' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.pointerEnter(screen.getAllByTestId('usage-bar')[29]);
    expect(screen.getByTestId('usage-bar-tooltip').textContent).toContain(today);
    fireEvent.click(screen.getByRole('radio', { name: 'trend.cost' }));
    expect(screen.getByTestId('usage-bar-tooltip').textContent).toContain('$3.50');

    fireEvent.keyDown(screen.getByRole('combobox', { name: 'page.project' }), { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'Chip' }));
    await waitFor(() => expect(api.get.mock.calls.some(([p]) => String(p).includes('project_id=p1'))).toBe(true));
    // 选了项目旁边有「×」，点了回到全部项目
    api.get.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'page.clearProject' }));
    await waitFor(() => expect(api.get.mock.calls.some(([p]) => String(p).includes('usage/overview') && !String(p).includes('project_id'))).toBe(true));
    expect(screen.queryByRole('button', { name: 'page.clearProject' })).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'tabs.errors' }));
    const reasons = await screen.findByRole('region', { name: 'errors.mix' });
    expect(within(within(reasons).getByRole('table')).getByText('reasons.agent_error_unknown{"defaultValue":"agent_error.unknown"}')).toBeTruthy();
    expect(screen.getByText('25.0%')).toBeTruthy();
    // 受影响的数字员工 = 下面「按数字员工」的行数，提示里是失败最多的那位
    expect(screen.getByText('errors.affected{"count":30}')).toBeTruthy();
    expect(screen.getByText('errors.affectedHint{"name":"leaderboard.restricted","count":1}')).toBeTruthy();
  });
});

describe('UsagePage failure mix and offender sort', () => {
  it('demotes small samples when ranking by failure rate', () => {
    const rows: [string, { failed: number; total: number }][] = [['a', { failed: 5, total: 50 }], ['b', { failed: 2, total: 2 }], ['c', { failed: 4, total: 10 }]];
    expect(sortFailures(rows, 'failed').map(([id]) => id)).toEqual(['a', 'c', 'b']);
    expect(sortFailures(rows, 'rate').map(([id]) => id)).toEqual(['c', 'a', 'b']);
  });

  it('aligns bar segments, legend and rows by specific reason and re-ranks employees by rate', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/projects') return [];
      if (path.startsWith('/team/v1/spaces/s1/usage/overview')) return overview({ daily: [{ date: today, ...totals({ run_count: 22, failed_count: 7 }) }], by_employee: [], failures_daily: [
        { date: today, status: 'completed', failure_reason: '', run_count: 15 },
        { date: today, status: 'failed', failure_reason: 'agent_error.provider_server_error', run_count: 1 },
        { date: today, status: 'failed', failure_reason: 'agent_error.provider_network', run_count: 4 },
        { date: today, status: 'failed', failure_reason: 'agent_error.provider_auth_or_access', run_count: 2 },
      ], failures_by_employee: [
        { employee_id: 'e1', name: 'Busy', status: 'failed', failure_reason: 'agent_error.provider_network', run_count: 4 },
        { employee_id: 'e1', name: 'Busy', status: 'completed', failure_reason: '', run_count: 16 },
        { employee_id: 'e2', name: 'Flaky', status: 'failed', failure_reason: 'agent_error.provider_auth_or_access', run_count: 2 },
        { employee_id: 'e2', name: 'Flaky', status: 'failed', failure_reason: 'agent_error.provider_server_error', run_count: 1 },
        { employee_id: 'e2', name: 'Flaky', status: 'completed', failure_reason: '', run_count: 7 },
      ], failed_runs: { runs: [], hidden: [] } });
      throw new Error(`unexpected ${path}`);
    });
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.errors' }));
    const mix = await screen.findByRole('region', { name: 'errors.mix' });
    expect(within(mix).getByText('errors.mixCount{"count":7}')).toBeTruthy();
    const legend = within(within(mix).getByRole('list', { name: 'errors.byReason' })).getAllByRole('listitem');
    const reasonRows = within(within(mix).getByRole('table')).getAllByRole('row').slice(1);
    const expected = [
      ['agent_error.provider_network', 4],
      ['agent_error.provider_auth_or_access', 2],
      ['agent_error.provider_server_error', 1],
    ] as const;
    expect(legend).toHaveLength(expected.length);
    expect(reasonRows).toHaveLength(expected.length);
    const bars = within(mix).getAllByTitle(/ · [124]$/) as HTMLDivElement[];
    expect(bars).toHaveLength(expected.length);
    for (const [i, [reason, count]] of expected.entries()) {
      const label = `reasons.${reason.replace(/\./g, '_')}{"defaultValue":"${reason}"}`;
      expect(bars[i].title).toBe(`${label} · ${count}`);
      expect(parseFloat(bars[i].style.width)).toBeCloseTo((count / 7) * 100);
      expect(legend[i].textContent).toBe(`${label}${count}`);
      const cells = within(reasonRows[i]).getAllByRole('cell');
      expect(cells[0].textContent).toBe(label);
      expect(cells[1].textContent).toBe(String(count));
      const color = bars[i].style.backgroundColor;
      expect(color).toBeTruthy();
      expect(legend[i].querySelector<HTMLSpanElement>('span[aria-hidden]')?.style.backgroundColor).toBe(color);
      expect(cells[0].querySelector<HTMLSpanElement>('span[aria-hidden]')?.style.backgroundColor).toBe(color);
    }
    expect(new Set(bars.map((bar) => bar.style.backgroundColor)).size).toBe(expected.length);
    const card = screen.getByRole('region', { name: 'errors.byEmployee' });
    const order = () => within(card).getAllByRole('row').slice(1).map((r) => r.querySelector('td span[title]')?.textContent);
    expect(order()).toEqual(['Busy', 'Flaky']);
    expect(within(card).getByText('20%')).toBeTruthy();
    fireEvent.click(within(card).getByRole('radio', { name: 'errors.sortRate' }));
    expect(order()).toEqual(['Flaky', 'Busy']);
  });
});

describe('UsagePage unpriced', () => {
  it('says the cost is not priced and defaults the trend to tokens', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.startsWith('/team/v1/spaces/s1/usage/overview')) return overview({ daily: [{ date: today, ...totals({ input_tokens: 2000, run_count: 1 }) }] });
      return [];
    });
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider></MemoryRouter>);
    expect(await screen.findByText('kpi.unpriced')).toBeTruthy();
    expect(screen.getByText('kpi.unpricedHint')).toBeTruthy();
    expect(screen.queryByText('$0.00')).toBeNull();
    expect(screen.getByRole('radio', { name: 'trend.tokens' }).getAttribute('aria-checked')).toBe('true');
  });
});

describe('UsagePage project filter', () => {
  it('says the project has no runs and offers all projects', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/projects') return [{ id: 'p1', title: 'Quiet' }];
      if (path.startsWith('/team/v1/spaces/s1/usage/overview') && !path.includes('project_id')) return overview({ daily: [{ date: today, ...totals({ input_tokens: 10, run_count: 1 }) }] });
      return [];
    });
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider></MemoryRouter>);
    await screen.findByText('kpi.unpriced');
    const chart = screen.getByRole('img', { name: 'trend.title' });
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'page.project' }), { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'Quiet' }));
    expect(await screen.findByText('empty.projectTitle')).toBeTruthy();
    expect(screen.getByRole('img', { name: /trend.title/ })).toBe(chart);
    fireEvent.click(screen.getByRole('button', { name: 'list.clearFilters' }));
    expect(await screen.findByText('kpi.unpriced')).toBeTruthy();
  });

  it('never shows $0.00 when nothing is priced, even without tokens', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.startsWith('/team/v1/spaces/s1/usage/overview')) return overview({ daily: [{ date: today, ...totals({ run_count: 2, failed_count: 2 }) }], by_employee: [
        { employee_id: 'e1', name: 'Coder', avatar: '', archived: false, ...totals({ run_count: 2, failed_count: 2 }) },
      ] });
      return [];
    });
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider></MemoryRouter>);
    await screen.findByText('Coder');
    expect(screen.queryByText('$0.00')).toBeNull();
    expect(screen.queryByText('kpi.unpriced')).toBeNull();
  });
});

describe('UsagePage 加载态', () => {
  it('第一次取数前画骨架，不画 0 值 KPI；取到后头部写「时区 · 更新于 HH:MM」', async () => {
    const pending: (() => void)[] = [];
    api.get.mockImplementation(
      (path: string) =>
        new Promise((resolve) => {
          if (path === '/team/v1/spaces/s1/projects') return resolve([]);
          pending.push(() => resolve([]));
        }),
    );
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider></MemoryRouter>);
    expect(screen.getByRole('status', { name: 'state.loading' })).toBeTruthy();
    expect(screen.queryByText('page.timezoneUpdated', { exact: false })).toBeNull();
    pending.forEach((r) => r());
    await waitFor(() => expect(screen.queryByRole('status', { name: 'state.loading' })).toBeNull());
    expect(screen.getByText(/page\.timezoneUpdated\{"tz":"GMT[+-]\d/)).toBeTruthy();
    expect(screen.getByText(/"time":"\d\d:\d\d"/)).toBeTruthy();
  });

  it('取数失败给「加载失败 + 重试」，不当成没有用量；重试成功后恢复', async () => {
    let fail = true;
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/projects') return [];
      if (fail && path.includes('/usage/overview')) throw new Error('boom');
      return [];
    });
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider></MemoryRouter>);
    expect(await screen.findByRole('alert', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText('page.timezoneUpdated', { exact: false })).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'state.retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('项目下拉里每项带项目图标', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/spaces/s1/projects' ? [{ id: 'p1', title: 'Chip', icon: '🚀' }] : []));
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider></MemoryRouter>);
    await waitFor(() => expect(screen.queryByRole('status', { name: 'state.loading' })).toBeNull());
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'page.project' }), { key: 'ArrowDown', code: 'ArrowDown' });
    const option = await screen.findByRole('option', { name: /Chip/ });
    expect(within(option).getByTestId('project-icon').textContent).toBe('🚀');
  });
});

describe('UsagePage drill-down', () => {
  it('opens the employee from the leaderboard and lists failed runs for a reason', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.startsWith('/team/v1/spaces/s1/usage/overview')) return overview({ daily: [{ date: today, ...totals({ input_tokens: 100, run_count: 3, failed_count: 2 }) }], by_employee: [
        { employee_id: 'e1', name: 'Coder', avatar: '', archived: false, ...totals({ input_tokens: 100, run_count: 3, failed_count: 2 }) },
      ], failures_daily: [
        { date: today, status: 'completed', failure_reason: '', run_count: 1 },
        { date: today, status: 'failed', failure_reason: 'environment_prepare_failed', run_count: 2 },
      ], failures_by_employee: [
        { employee_id: 'e1', name: 'Coder', status: 'failed', failure_reason: 'environment_prepare_failed', run_count: 2 },
      ], failed_runs: {
        runs: [
          { id: 'r1', employee_id: 'e1', employee_name: 'Coder', issue_id: 'i1', issue_identifier: 'UX-7', issue_title: 'Broken repo',
            reason: 'environment_prepare_failed', status: 'failed', created_at: '2026-10-20T00:00:00Z', completed_at: '2026-10-20T00:01:00Z' },
        ],
        hidden: [{ employee_id: 'e1', reason: 'environment_prepare_failed', cause: 'deleted_chat', run_count: 1 }],
      } });
      if (path.startsWith('/team/v1/runs/')) return [];
      return [];
    });
    const { container } = render(
      <MemoryRouter initialEntries={['/team/s1/usage']}>
        <Routes>
          <Route path="/team/:spaceId/usage" element={<IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider>} />
          <Route path="/team/:spaceId/issues/:issueId" element={<p>issue page</p>} />
          <Route path="/team/:spaceId/employees/:employeeId" element={<p>employee page</p>} />
        </Routes>
      </MemoryRouter>,
    );
    const board = await screen.findByRole('region', { name: 'leaderboard.title' });
    expect(within(board).getAllByRole('row')[1].getAttribute('title')).toBe('leaderboard.openEmployee');

    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView');
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.errors' }));
    const reasons = await screen.findByRole('region', { name: 'errors.mix' });
    // 两次失败只列得出一次：失败数旁提示「可查看 1 / 共 2」
    expect(within(reasons).getByTitle('errors.visibleOf{"shown":1,"total":2}').textContent).toBe('2');
    fireEvent.click(within(reasons).getAllByRole('row')[1]);
    const runs = await screen.findByRole('region', { name: /errors.runsTitle/ });
    expect(scrolled).toHaveBeenCalled();
    expect(runs.textContent).toContain('UX-7');
    expect(runs.textContent).toContain('Broken repo');
    // 没列出的那次按真实缘由写：在已删除的对话里
    expect(runs.textContent).toContain('errors.runsHidden{"parts":"errors.hidden.deleted_chat{\\"count\\":1}"}');
    fireEvent.click(within(runs).getByRole('button', { name: /errors.transcript/ }));
    expect(screen.getByRole('dialog').textContent).toContain('transcript r1');
    fireEvent.click(within(runs).getByRole('button', { name: /Broken repo/ }));
    expect(await screen.findByText('issue page')).toBeTruthy();
    expect(container.textContent).not.toContain('errors.runsTitle');
  });

  it('more than 10 employees: the leaderboard shows the top 10, 「显示全部」 lists them all and folds back', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      employee_id: `e${i}`, name: `Bot${i}`, avatar: '', archived: false, ...totals({ cost_usd: 1, input_tokens: 1000 - i, run_count: 1 }),
    }));
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/projects') return [];
      if (path.startsWith('/team/v1/spaces/s1/usage/overview')) return overview({ by_employee: many });
      throw new Error(`unexpected ${path}`);
    });
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider></MemoryRouter>);
    const board = await screen.findByRole('region', { name: 'leaderboard.title' });
    await within(board).findByText('Bot0');
    expect(within(board).getAllByRole('row')).toHaveLength(11);
    expect(within(board).queryByText('Bot10')).toBeNull();
    fireEvent.click(within(board).getByRole('button', { name: 'leaderboard.showAll' }));
    expect(within(board).getAllByRole('row')).toHaveLength(13);
    fireEvent.click(within(board).getByRole('button', { name: 'leaderboard.showLess' }));
    expect(within(board).getAllByRole('row')).toHaveLength(11);
  });

  it('opens the employee detail from a leaderboard row', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.startsWith('/team/v1/spaces/s1/usage/overview')) return overview({ by_employee: [
        { employee_id: 'e1', name: 'Coder', avatar: '', archived: false, ...totals({ input_tokens: 100, run_count: 1 }) },
      ], daily: [{ date: today, ...totals({ input_tokens: 100, run_count: 1 }) }] });
      return [];
    });
    render(
      <MemoryRouter initialEntries={['/team/s1/usage']}>
        <Routes>
          <Route path="/team/:spaceId/usage" element={<IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider>} />
          <Route path="/team/:spaceId/employees/:employeeId" element={<p>employee page</p>} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByText('Coder'));
    expect(await screen.findByText('employee page')).toBeTruthy();
  });
});

describe('UsagePage failed runs outside issues', () => {
  it('lists chat runs and runs on deleted issues with a label and a transcript button', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.startsWith('/team/v1/spaces/s1/usage/overview')) return overview({ failures_by_employee: [
        { employee_id: 'e1', name: 'Coder', status: 'failed', failure_reason: 'unclassified', run_count: 2 },
      ], failures_daily: [
        { date: today, status: 'failed', failure_reason: 'unclassified', run_count: 2 },
      ], failed_runs: {
        runs: [
          { id: 'r1', employee_id: 'e1', employee_name: 'Coder', issue_id: null, chat_id: 'c1', chat_title: 'Ask me', issue_identifier: null,
            issue_title: null, reason: 'unclassified', status: 'failed', created_at: '2026-10-20T00:00:00Z', completed_at: null },
          { id: 'r2', employee_id: 'e1', employee_name: 'Coder', issue_id: 'gone', issue_deleted: true, issue_identifier: null,
            issue_title: null, reason: 'unclassified', status: 'failed', created_at: '2026-10-20T00:00:00Z', completed_at: null },
        ],
        hidden: [],
      } });
      return [];
    });
    render(<MemoryRouter initialEntries={['/team/s1/usage?tab=errors']}><IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider></MemoryRouter>);
    const byEmployee = await screen.findByRole('region', { name: 'errors.byEmployee' });
    // 全列得出来：失败数旁不提示
    expect(within(byEmployee).queryByTitle(/errors.visibleOf/)).toBeNull();
    fireEvent.click(within(byEmployee).getAllByRole('row')[1]);
    const runs = await screen.findByRole('region', { name: /errors.runsTitle/ });
    expect(runs.textContent).toContain('errors.chat{"title":"Ask me"}');
    expect(runs.textContent).toContain('errors.issueDeleted');
    expect(runs.textContent).not.toContain('errors.runsHidden');
    expect(within(runs).getAllByRole('button', { name: /errors.transcript/ })).toHaveLength(2);
    // 任务删了点不进去，对话能点
    const [chat, gone] = within(runs).getAllByRole('listitem').map((li) => li.querySelector('button')!);
    expect((chat as HTMLButtonElement).disabled).toBe(false);
    expect((gone as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('UsagePage trend', () => {
  it('defaults to the first metric with data, stacks runs by outcome and explains an all-zero metric', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.startsWith('/team/v1/spaces/s1/usage/overview')) return overview({ daily: [{ date: today, ...totals({ run_count: 11, failed_count: 10 }) }] });
      return [];
    });
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><UsagePage /></IssueCatalogProvider></MemoryRouter>);
    await screen.findByText('kpi.runs{"count":30}');
    // Tokens、费用、时长全是 0：默认看「运行」，按成功 / 失败分色
    expect(screen.getByRole('radio', { name: 'trend.runs' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getAllByTestId('usage-bar-part').map((p) => p.getAttribute('data-series'))).toEqual(['trend.series.completed', 'trend.series.failed']);
    expect(screen.getByText('trend.series.failed')).toBeTruthy();
    expect(screen.queryByText('trend.empty.runs')).toBeNull();
    // Tokens 卡片：大数字「—」，不再写「输入 0 · 输出 0」
    expect(screen.queryByText(/kpi.tokensHint/)).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'trend.tokens' }));
    expect(screen.getByText('trend.empty.tokens')).toBeTruthy();
  });
});

describe('EmployeeUsageCard', () => {
  it('loads the selected range', async () => {
    api.get.mockResolvedValue({ employee_id: 'e1', days: 30, totals: totals({ cost_usd: 12, run_count: 5, failed_count: 2 }), daily: [] });
    render(<EmployeeUsageCard employeeId="e1" />);
    expect(await screen.findByText('$12')).toBeTruthy();
    const paths = api.get.mock.calls.map((c) => String(c[0]));
    expect(paths.some((p) => p.includes('/team/v1/employees/e1/usage?days=30'))).toBe(true);
    // 数字员工没有自己的额度：卡片上不再有额度这一行，也不去取
    expect(paths.some((p) => p.includes('/quota'))).toBe(false);
    expect(document.querySelector('[data-testid="employee-quota"]')).toBeNull();
  });

  it('shows success rate (stopped runs excluded) and average duration over runs that actually ran (Multica 近 30 天)', async () => {
    // 5 次：3 成功、1 失败、1 已停止 → 3 / (3 + 1) = 75%；真跑过的 4 次共 240 秒 → 平均 60 秒
    api.get.mockResolvedValue({
      employee_id: 'e1', days: 30, daily: [],
      totals: totals({ run_count: 5, failed_count: 1, cancelled_count: 1, total_seconds: 240, duration_count: 4 }),
    });
    render(<EmployeeUsageCard employeeId="e1" />);
    const rate = (await screen.findByText('employee.successRate')).parentElement as HTMLElement;
    expect(rate.textContent).toContain('75%');
    expect(rate.getAttribute('title')).toBe('employee.successHint');
    expect((screen.getByText('employee.avgDuration').parentElement as HTMLElement).textContent).not.toContain('—');
  });

  it('keeps the metrics and chart mounted while switching to an uncached range with no runs', async () => {
    let finishRange!: (value: unknown) => void;
    api.get.mockImplementation((path: string) => {
      if (path.includes('days=7')) return new Promise((resolve) => { finishRange = resolve; });
      return Promise.resolve({ employee_id: 'e1', days: 30, totals: totals({ run_count: 5 }), daily: [{ date: today, run_count: 5 }] });
    });
    render(<EmployeeUsageCard employeeId="e1" />);
    const chart = await screen.findByRole('img', { name: 'usage.chartRuns' });
    const metrics = screen.getByText('employee.tokens').parentElement;
    fireEvent.click(screen.getByRole('radio', { name: 'range.days{"count":7}' }));
    expect(screen.getByText('employee.tokens').parentElement).toBe(metrics);
    expect(screen.getByRole('img', { name: /usage.chartRuns/ })).toBe(chart);
    expect(screen.queryByText('trend.empty.runs')).toBeNull();
    finishRange({ employee_id: 'e1', days: 7, totals: totals(), daily: [] });
    expect(await screen.findByText('trend.empty.runs')).toBeTruthy();
    expect(screen.getByRole('img', { name: /usage.chartRuns/ })).toBe(chart);
  });

  it('has no success rate when nothing completed or failed, and no average when nothing ran', async () => {
    api.get.mockResolvedValue({ employee_id: 'e1', days: 30, daily: [], totals: totals({ run_count: 1, cancelled_count: 1, duration_count: 0 }) });
    render(<EmployeeUsageCard employeeId="e1" />);
    const rate = (await screen.findByText('employee.successRate')).parentElement as HTMLElement;
    expect(rate.textContent).toContain('—');
    expect(rate.getAttribute('title')).toBe('employee.successUnavailable');
    expect((screen.getByText('employee.avgDuration').parentElement as HTMLElement).textContent).toContain('—');
  });
});
