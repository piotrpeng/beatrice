// @vitest-environment jsdom
// 右栏执行日志（参考 Multica #9659）：已结束的运行压成一行，排队中的两条以上折成一组
import { pricedUsage } from './runFixtures';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o?.count !== undefined ? `${k}:${o.count}` : o?.cost !== undefined ? `${k} ${o.cost}` : k), i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('../catalog', () => ({ useIssueCatalog: () => ({ employees: [], actorName: () => 'Eve', actorAvatar: () => null }) }));
vi.mock('../../useTeamMe', () => ({ useTeamMe: () => null }));
vi.mock('../../api', () => ({ teamApi: { get: vi.fn(), post: vi.fn() }, decodeTeamError: () => ({ code: 'unknown', message: '' }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ExecutionLog } from '../detail/ExecutionLog';
import { teamApi } from '../../api';
import type { TeamRun } from '../types';

const run = (over: Partial<TeamRun> & { id: string }): TeamRun => ({
  space_id: 's1', employee_id: 'e1', employee_name: 'Eve', kind: 'task', issue_id: 'i1', status: 'completed', trigger_source: 'assign',
  trigger_comment_id: null, trigger_summary: null, attempt: 1, failure_reason: null, error: null, cancelled_by_type: null,
  cancelled_by_id: null, cancelled_by_name: '', created_at: '2026-10-01T00:00:00Z', started_at: '2026-10-01T00:00:01Z',
  completed_at: '2026-10-01T00:05:00Z',
  usage: pricedUsage(1000, 1000, 2),
  ...over,
} as TeamRun);

function renderLog(runs: TeamRun[]) {
  return render(
    <MemoryRouter>
      <ExecutionLog runs={runs} onChanged={() => {}} />
    </MemoryRouter>,
  );
}

afterEach(() => cleanup());

it('includes descendants only on request and links each run to its source', async () => {
  const own = run({ id: 'one' });
  vi.mocked(teamApi.get).mockResolvedValueOnce([
    own, run({ id: 'two', issue_id: 'child', source_issue: { id: 'child', title: 'Child task', identifier: 'S-2' } }),
  ]);
  render(<MemoryRouter><ExecutionLog runs={[own]} issueId="i1" hasChildren onChanged={() => {}} /></MemoryRouter>);
  expect(teamApi.get).not.toHaveBeenCalledWith('/team/v1/issues/i1/runs?include_descendants=true');
  fireEvent.click(screen.getByRole('checkbox', { name: 'includeChildren' }));
  const link = await screen.findByRole('link', { name: 'S-2 Child task' });
  expect(link.getAttribute('href')).toBe('/team/s1/issues/child');
});

it('lets the history dialog change scope without changing the sidebar setting', async () => {
  const own = run({ id: 'scope-own', issue_id: 'scope' });
  const child = run({ id: 'scope-child', issue_id: 'child', source_issue: { id: 'child', title: 'Child task', identifier: 'S-2' }, model: 'acme-unpriced',
      usage: { ...own.usage!, cost_usd: 0, cost_breakdown: null } });
  vi.mocked(teamApi.get).mockImplementation(async (url) => url.endsWith('include_descendants=true') ? [own, child] : { unpriced_models: [] });
  render(<MemoryRouter><ExecutionLog runs={[own]} issueId="scope" hasChildren onChanged={() => {}} /></MemoryRouter>);
  const sidebar = screen.getByRole('region', { name: 'title' });
  fireEvent.click(within(sidebar).getByRole('button', { name: /summaryRuns/ }));
  const dialog = screen.getByRole('dialog', { name: 'timelineTitle' });
  const selector = within(dialog).getByRole('checkbox', { name: 'includeChildren' }) as HTMLInputElement;
  expect(selector.checked).toBe(false);
  fireEvent.click(selector);
  const source = await within(dialog).findByRole('link', { name: 'S-2' });
  expect(dialog.textContent).toContain('history.unpriced');
  expect(source.closest('[data-timeline-run]')?.textContent).toContain('2.0k');
  expect(source.getAttribute('href')).toBe('/team/s1/issues/child');
  fireEvent.click(within(dialog).getByRole('button', { name: 'close' }));
  expect((within(sidebar).getByRole('checkbox', { name: 'includeChildren' }) as HTMLInputElement).checked).toBe(false);
  expect(within(sidebar).queryByRole('link', { name: /S-2/ })).toBeNull();
});

it('expands a run from its Token bar and shows the split, trigger, branch and daily total', () => {
  const chosen = run({
    id: 'expanded', trigger_summary: 'Check the mobile homepage', branch_name: 'agent/frontend/demo-1',
    usage: {
      input_tokens: 10, output_tokens: 20, cache_read_tokens: 90, cache_creation_tokens: 5, cost_usd: 0.4,
      cost_breakdown: { input_usd: .1, output_usd: .2, cache_read_usd: .06, cache_write_usd: .04, cache_savings_usd: .21 },
    },
  });
  renderLog([chosen]);
  fireEvent.click(document.querySelector('[data-runs-total]')!);
  const dialog = screen.getByRole('dialog', { name: 'timelineTitle' });
  expect(dialog.querySelector('[data-run-day-total]')?.textContent).toContain('$0.40');
  expect(within(dialog).getByRole('button', { name: /Check the mobile homepage/ }).getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(dialog.querySelector('[data-bar-status]')!);
  const detail = dialog.querySelector('[data-run-details]')!;
  expect(detail.querySelector('[data-usage-part="cacheRead"]')?.textContent).toContain('90$0.0615%');
  expect(detail.textContent).toContain('agent/frontend/demo-1');
  expect(detail.textContent).toContain('history.cacheHit86% · history.cacheSavingsValue $0.21');
  const segments = [...detail.querySelectorAll<HTMLElement>('.rounded-full > span')];
  expect(segments).toHaveLength(4);
  expect(segments.reduce((sum, segment) => sum + Number(segment.style.flexGrow), 0)).toBeCloseTo(1);
  expect(within(dialog).getByRole('button', { name: 'transcript' })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: 'history.collapse' }));
  expect(dialog.querySelector('[data-run-details]')).toBeNull();
});

describe('执行日志：已结束的运行一行', () => {
  it('每次运行只占一行：员工 · 触发来源 + token，用时、费用和模型放在悬停提示里，没有第二行字', () => {
    const { container } = renderLog([run({ id: 'a' })]);
    const row = container.querySelector('[data-run-id="a"]') as HTMLElement;
    expect(within(row).getByText('Eve')).toBeTruthy();
    expect(row.textContent).toContain('2.0k');
    expect(row.getAttribute('title')).toContain('meta.took');
    expect(row.getAttribute('title')).toContain('$2.00');
    expect(row.querySelector('.pl-6')).toBeNull();
  });

  it('一行开头是员工头像，状态图标在右边', () => {
    const { container } = renderLog([run({ id: 'a' })]);
    const line = container.querySelector('[data-run-id="a"] > div') as HTMLElement;
    expect((line.firstElementChild as HTMLElement).querySelector('[data-avatar="employee"]')
      ?? (line.firstElementChild as HTMLElement).closest('[data-avatar="employee"]')).not.toBeNull();
    expect(line.querySelector('[data-run-state] svg')).not.toBeNull();
  });

  it('失败的运行一行里直接写原因，不再单独占第二行', () => {
    const { container } = renderLog([run({ id: 'f', status: 'failed', failure_reason: 'timeout' })]);
    const row = container.querySelector('[data-run-id="f"]') as HTMLElement;
    expect(row.querySelector('.pl-6')).toBeNull();
    expect(row.querySelector('.text-\\[var\\(--error-fg\\)\\]')).not.toBeNull();
  });
});

describe('执行日志：排队中的折叠', () => {
  it('两条以上排队折成一行（员工名 + 个数），点开才逐条列出，再点收起', async () => {
    const { container } = renderLog([
      run({ id: 'live', status: 'running' }),
      run({ id: 'q1', status: 'queued', created_at: '2026-10-01T00:01:00Z' }),
      run({ id: 'q2', status: 'queued', created_at: '2026-10-01T00:02:00Z' }),
    ]);
    const group = screen.getByRole('button', { name: /queuedCount:2/ });
    expect(group.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-run-id="q1"]')).toBeNull();
    fireEvent.click(group);
    expect(group.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-run-id="q1"]')).not.toBeNull();
    expect(container.querySelector('[data-run-id="q2"]')).not.toBeNull();
    fireEvent.click(group);
    await waitFor(() => expect(container.querySelector('[data-run-id="q1"]')).toBeNull());
  });

  it('只有一条排队时不折叠，照常一行', () => {
    const { container } = renderLog([run({ id: 'q1', status: 'queued' })]);
    expect(screen.queryByRole('button', { name: /queuedCount/ })).toBeNull();
    expect(container.querySelector('[data-run-id="q1"]')).not.toBeNull();
  });
});
