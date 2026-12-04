// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../query/client';
import { mockViewport } from './virtualViewport';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));
const navigate = vi.hoisted(() => vi.fn());
// 稳定的 t（和真 i18next 一样），否则依赖 t 的 effect 每次渲染都会重跑
const i18n = vi.hoisted(() => ({
  t: (k: string, o?: Record<string, unknown>) => (o?.defaultValue as string) ?? k,
  i18n: { language: 'en' },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => i18n,
  // 胶囊下拉（Solo ScheduleChips）那条 import 链会初始化 i18n
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:bob' } }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../issues/detail/ExecutionLog', () => ({
  RunTranscriptDialog: ({ run }: { run: { id: string } | null }) => (run ? <div role="dialog" aria-label="transcript">{run.id}</div> : null),
}));
vi.mock('../nav', async (orig) => ({ ...(await orig<typeof import('../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { toast } from '@/lib/toast';

import {
  countdown, describeSchedule, failureStreak, fromCron, localTimezone, rememberTokens, skipText, splitSkipped, stepNumber, toCron, type AutopilotRun,
} from '../autopilots/autopilotData';
import { TeamApiError } from '../api';
import { AutopilotDetailPage } from '../pages/AutopilotDetailPage';
import { AutopilotsPage } from '../pages/AutopilotsPage';
import { ScheduleEditor, type ScheduleValue } from '../autopilots/ScheduleEditor';
import { SpaceCatalogProvider } from '../issues/catalog';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const member = (username: string, role: string) => ({
  space_id: 's1', user_id: `u-${username}`, username, display_name: username.toUpperCase(), role, kind: 'human',
  created_at: '2026-10-01T00:00:00Z',
});
const trigger = (over: Record<string, unknown>) => ({
  id: 'tr1', autopilot_id: 'a1', kind: 'schedule', enabled: true, label: '', cron_expression: '0 9 * * *',
  timezone: 'Asia/Shanghai', next_run_at: '2026-10-25T01:00:00Z', last_fired_at: null, has_webhook_token: false,
  webhook_token_hint: null, has_signing_secret: false, signing_secret_hint: null, event_filters: [], created_at: '', ...over,
});
const autopilot = (over: Record<string, unknown> = {}) => ({
  id: 'a1', space_id: 's1', title: 'Digest', description: 'Do it', assignee_type: 'employee', assignee_id: 'e1',
  assignee_name: 'Bot', status: 'active', pause_reason: null, execution_mode: 'run_only', issue_title_template: null,
  project_id: null, project_title: null, subscribers: [], collaborators: [], created_by: 'u-bob', creator_name: 'BOB',
  triggers: [trigger({})], next_run_at: '2026-10-25T01:00:00Z', last_run_at: null, last_run_status: null,
  created_at: '2026-10-01T00:00:00Z', updated_at: '', can_write: true, can_manage_access: true, ...over,
});

function serve(routes: Record<string, unknown>) {
  api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces/s1') return { id: 's1', name: 'Chip', role: 'member', settings: {} };
    if (path === '/team/v1/spaces/s1/members') return [member('alice', 'owner'), member('bob', 'member')];
    if (path === '/team/v1/spaces/s1/employees?include_archived=true') return [{ id: 'e1', name: 'Bot', avatar: '', owner_id: 'u-bob', can_invoke: true, archived_at: null }];
    if (path === '/team/v1/spaces/s1/squads' || path === '/team/v1/spaces/s1/projects') return [];
    if (path in routes) return routes[path];
    throw new Error(`unexpected ${path}`);
  });
}

beforeEach(() => {
  teamQueryClient.clear();
  mockViewport();
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  (window as unknown as { electronAPI: unknown }).electronAPI = { awb: { get: async () => ({ controlPlaneUrl: 'http://cp.test:8787/' }) } };
  for (const fn of [...Object.values(api), navigate]) fn.mockReset();
  api.post.mockImplementation(async (path: string) => {
    if (path.endsWith('/cron-preview')) return { next_runs: ['2026-10-25T01:00:00Z', '2026-10-26T01:00:00Z'] };
    throw new Error(`unexpected POST ${path}`);
  });
  confirm.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

beforeAll(async () => { await import('../comments/CommentEditor'); });

describe('schedule mapping', () => {
  it('round-trips structured schedules (yearly and intervals too) and leaves the rest as custom cron', () => {
    for (const cron of ['30 9 * * *', '0 10 * * 1-5', '0 17 * * 1', '0 9 * * 1,3', '0 8 15 * *', '0 9 1 1 *', '5 * * * *',
      '0 */2 * * *', '*/30 * * * *', '* * * * *']) {
      expect(toCron(fromCron(cron))).toBe(cron);
    }
    expect(fromCron('0 9 1 1 *')).toMatchObject({ repeat: 'yearly', month: 1, monthDay: 1, time: '09:00' });
    expect(fromCron('0 9 1-7 * 1').repeat).toBe('custom');
    expect(fromCron('0 9 * * MON').repeat).toBe('custom');
  });

  it('reads a schedule back in plain words', () => {
    const t = ((k: string, o?: Record<string, unknown>) => `${k}${o ? JSON.stringify(o) : ''}`) as never;
    expect(describeSchedule(t, '0 9 1 1 *')).toBe(
      'schedule.describe.at{"days":"schedule.describe.yearly{\\"month\\":1,\\"day\\":1}","time":"09:00"}');
    expect(describeSchedule(t, '0 9 * * 1-3')).toContain('schedule.describe.range');
    expect(describeSchedule(t, '*/15 * * * *')).toBe('schedule.describe.everyMinutes{"n":15}');
    expect(describeSchedule(t, '0 9 1-7 * 1')).toBeNull();
  });

  it('every N hours within a time window round-trips; minutes windows are hour-granular', () => {
    for (const cron of ['0 9-18/2 * * *', '30 9-18 * * *', '*/15 9-17 * * *', '*/10 22 * * *', '0 9-18 * * 1-5']) {
      expect(toCron(fromCron(cron))).toBe(cron);
    }
    expect(fromCron('0 9-18/2 * * *')).toMatchObject({ timeKind: 'every', unit: 'hours', interval: 2, minute: 0, winFrom: 9, winTo: 18 });
    expect(fromCron('*/15 9-17 * * *')).toMatchObject({ timeKind: 'every', unit: 'minutes', interval: 15, winFrom: 9, winTo: 17 });
    // 窗口倒挂、分钟档带步长的窗口：不是结构化规则，留给自定义 cron
    expect(fromCron('0 18-9 * * *').repeat).toBe('custom');
    expect(fromCron('*/15 9-17/2 * * *').repeat).toBe('custom');
    const t = ((k: string, o?: Record<string, unknown>) => `${k}${o ? JSON.stringify(o) : ''}`) as never;
    expect(describeSchedule(t, '0 9-18/2 * * *')).toContain('schedule.describe.everyHoursWindow');
  });

  it('arrow stepping wraps at the bounds and a typed out-of-range value lands on the overshot bound', () => {
    expect(stepNumber(5, 5, 1, 23, 1)).toBe(6);
    expect(stepNumber(23, 23, 1, 23, 1)).toBe(1);
    expect(stepNumber(1, 1, 1, 23, -1)).toBe(23);
    expect(stepNumber(99, 5, 1, 23, 1)).toBe(23);
    expect(stepNumber(0, 5, 1, 23, -1)).toBe(1);
    expect(stepNumber(Number.NaN, 7, 1, 23, 1)).toBe(8);
  });
});

describe('skip reason text', () => {
  it('follows the server reason_code and falls back to the generic line', () => {
    const t = ((k: string) => k) as never;
    expect(skipText(t, { reason_code: 'already_active' })).toBe('skipReason.already_active');
    expect(skipText(t, { reason_code: null })).toBe('skipReason.generic');
  });
});

describe('countdown and default timezone', () => {
  const t = ((k: string, o?: Record<string, unknown>) => `${k}${o ? JSON.stringify(o) : ''}`) as never;
  const now = Date.parse('2026-10-25T00:00:00Z');
  const later = (days: number) => new Date(now + days * 86_400_000 + 60_000).toISOString();

  it('says days up to 30 days, then about N months, then about N years', () => {
    expect(countdown(t, later(12), now)).toBe('schedule.countdown.daysOnly{"days":12}');
    expect(countdown(t, new Date(now + 2 * 86_400_000 + 3 * 3_600_000 + 60_000).toISOString(), now))
      .toBe('schedule.countdown.days{"days":2,"hours":3}');
    expect(countdown(t, new Date(now + 2 * 3_600_000 + 30_000).toISOString(), now)).toBe('schedule.countdown.hoursOnly{"hours":2}');
    expect(countdown(t, later(67), now)).toBe('schedule.countdown.months{"count":2}');
    expect(countdown(t, later(1528), now)).toBe('schedule.countdown.years{"count":4}');
  });

  it('defaults to Shanghai when Windows reports the Hong Kong flavour of GMT+8', () => {
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions');
    spy.mockReturnValue({ timeZone: 'Asia/Hong_Kong' } as never);
    expect(localTimezone()).toBe('Asia/Shanghai');
    spy.mockReturnValue({ timeZone: 'Europe/Berlin' } as never);
    expect(localTimezone()).toBe('Europe/Berlin');
    spy.mockRestore();
  });
});

describe('AutopilotsPage', () => {
  it('offers templates when empty and creates from one with a schedule trigger', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    fireEvent.click(await screen.findByText('templates.daily_news.title'));
    const dialog = await screen.findByRole('dialog');
    expect((within(dialog).getByLabelText('dialog.name') as HTMLInputElement).value).toBe('templates.daily_news.title');
    // Runbook 是富文本编辑器，满载跑全套单测时初始化会超过 waitFor 默认的 1 秒
    await waitFor(() => expect(within(dialog).getByRole('group', { name: 'dialog.runbook' }).textContent)
      .toContain('templates.daily_news.prompt'), { timeout: 5000 });
    expect(within(dialog).getByRole('button', { name: 'schedule.editCron' }).textContent).toBe('0 9 * * *');
    expect((await within(dialog).findAllByText(/2026/)).length).toBe(2);
    // 「接下来」照 Multica 只要 3 次
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/autopilots/cron-preview', expect.objectContaining({ count: 3 }));
    // 空间里只有一个能用的数字员工：从模板进来直接选上
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'dialog.assignee' }).textContent).toContain('Bot'));
    fireEvent.click(within(dialog).getByRole('radio', { name: 'mode.run_only' }));
    api.post.mockImplementationOnce(async () => autopilot());
    fireEvent.click(within(dialog).getByRole('button', { name: 'dialog.create' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/team/s1/autopilots/a1'));
    const [, body] = api.post.mock.calls.find(([p]) => p === '/team/v1/spaces/s1/autopilots')!;
    expect(body).toMatchObject({
      title: 'templates.daily_news.title', assignee_type: 'employee', assignee_id: 'e1', execution_mode: 'run_only',
      triggers: [{ kind: 'schedule', cron_expression: '0 9 * * *' }],
    });
  });

  it('builds a yearly schedule from the repeat picker and asks before throwing away edits', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot()] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /page\.new/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'schedule.repeat' }));
    fireEvent.click(await screen.findByRole('option', { name: 'schedule.modes.yearly' }));
    expect(within(dialog).getByRole('button', { name: 'schedule.editCron' }).textContent).toBe('0 9 1 1 *');
    fireEvent.change(within(dialog).getByLabelText('schedule.hour'), { target: { value: '18' } });
    fireEvent.change(within(dialog).getByLabelText('schedule.minute'), { target: { value: '30' } });
    expect(within(dialog).getByRole('button', { name: 'schedule.editCron' }).textContent).toBe('30 18 1 1 *');

    // 没填名称和执行者时创建不提交，就地提示
    fireEvent.click(within(dialog).getByRole('button', { name: 'dialog.create' }));
    expect(await within(dialog).findByText('dialog.titleRequired')).toBeTruthy();
    expect(within(dialog).getByText('dialog.assigneeRequired')).toBeTruthy();
    expect(api.post.mock.calls.some(([p]) => p === '/team/v1/spaces/s1/autopilots')).toBe(false);

    // 点「取消」和 Esc 一样先问
    confirm.mockResolvedValueOnce(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: 'dialog.discardCreateTitle', cancelText: 'dialog.keepEditing' })));
    expect(screen.getByRole('dialog')).toBeTruthy();
    confirm.mockClear();

    confirm.mockResolvedValueOnce(false);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'dialog.discardCreateTitle' })));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('lists autopilots and has an autopilots / wakeups tab switch', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot()] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    const row = (await screen.findByText('Digest')).closest('tr')!;
    expect(within(row).getByText('Bot')).toBeTruthy();
    expect(within(row).getByText('mode.run_only')).toBeTruthy();
    expect(within(row).getByText('status.active')).toBeTruthy();
    expect(within(row).getByText('triggerKind.schedule')).toBeTruthy();
    api.patch.mockResolvedValue({});
    fireEvent.click(within(row).getByRole('switch', { name: 'page.toggleStatus' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/autopilots/a1', { status: 'paused' }));
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('radio', { name: 'page.tabWakeups' }));
    expect(await screen.findByTestId('workspace-wakeups')).toBeTruthy();
    expect(await screen.findByText('system.default_on')).toBeTruthy();
  });

  it('shows the last run as status dot + time, says why it failed on hover and opens its issue', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot({
      last_run_at: '2026-10-24T00:00:00Z', last_run_status: 'failed', last_run_issue_id: 'i1',
      last_run_failure_code: 'environment_prepare_failed', last_run_failure_reason: 'fatal: unable to access',
    })] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    const row = (await screen.findByText('Digest')).closest('tr')!;
    const last = row.querySelector('[data-last-run="failed"]')!;
    expect(last.textContent).toMatch(/^runStatus\.failed · /);
    expect(last.getAttribute('aria-description')).toBe('environment_prepare_failed');
    expect(last.getAttribute('title')).toBeNull();
    expect(row.querySelector('[data-avatar="employee"]')).toBeTruthy();
    fireEvent.click(last);
    expect(navigate).toHaveBeenCalledWith('/team/s1/issues/i1');
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('keeps the header "new" button on an empty space', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    expect(await screen.findByText('page.emptyTitle')).toBeTruthy();
    expect(screen.getByRole('button', { name: /page\.new/ })).toBeTruthy();
  });

  it('keeps the header count on the wakeups tab', async () => {
    serve({
      '/team/v1/spaces/s1/autopilots': [autopilot()],
      '/team/v1/spaces/s1/wakeups?scope=active&offset=0&limit=50': { wakeups: [], total: 0, counts: { active: 0, paused: 0, ended: 0 } },
    });
    render(<MemoryRouter initialEntries={['/?tab=wakeups']}><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    expect(await screen.findByTestId('workspace-wakeups')).toBeTruthy();
    expect(await screen.findByText('page.count')).toBeTruthy();
  });

  it('folds executor and schedule under the name and keeps only the switch on a narrow window', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot()] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    const row = (await screen.findByText('Digest')).closest('tr')!;
    expect(row.querySelectorAll('td')).toHaveLength(3);
    expect(within(row).getByText(/Bot ·/).textContent).toContain('schedule.describe.at');
    expect(within(row).queryByText('mode.run_only')).toBeNull();
    expect(within(row).queryByText('status.active')).toBeNull();
    expect(within(row).getByRole('switch', { name: 'page.toggleStatus' })).toBeTruthy();
  });

  it('writes a failed last run in red under the name on a narrow window, not just a dot', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot({ last_run_at: '2026-10-24T00:00:00Z', last_run_status: 'failed' })] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    const row = (await screen.findByText('Digest')).closest('tr')!;
    const last = row.querySelector('[data-last-run="failed"]')!;
    expect(last.closest('td')).toBe(row.querySelector('td'));
    expect(last.textContent).toMatch(/^runStatus\.failed · /);
  });

  it('shows a retried last run as running', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot({
      last_run_at: '2026-10-24T00:52:00Z', last_run_status: 'issue_created', last_run_active: true })] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    const row = (await screen.findByText('Digest')).closest('tr')!;
    expect(row.querySelector('[data-last-run-active]')!.textContent).toMatch(/^runStatus\.running · /);
  });

  const LIST = [
    autopilot(),
    autopilot({ id: 'a2', title: 'Audit', status: 'paused', execution_mode: 'create_issue', assignee_type: 'squad', assignee_id: 'q1',
      assignee_name: 'Crew', created_by: 'u-alice', creator_name: 'ALICE', last_run_at: '2026-10-20T00:00:00Z', next_run_at: null,
      triggers: [trigger({ kind: 'webhook' })] }),
    autopilot({ id: 'a3', title: 'Locked', can_write: false, last_run_at: '2026-10-22T00:00:00Z' }),
  ];
  const titles = () => screen.getAllByRole('row').slice(1).map((r) => r.querySelector('td span[title]')?.getAttribute('title'));

  it('scopes all / active / paused, filters by assignee / creator / mode / trigger and sorts (Multica autopilot-list-toolbar)', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': LIST });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    await screen.findByText('Audit');
    // 默认按上次运行倒序，没跑过的最后
    expect(titles()).toEqual(['Locked', 'Audit', 'Digest']);
    // 下次运行：没有的不论方向都排最后
    fireEvent.click(screen.getByRole('button', { name: 'table.nextRun' }));
    expect(titles()[2]).toBe('Audit');
    fireEvent.click(screen.getByRole('button', { name: 'table.nextRun' }));
    expect(titles()[2]).toBe('Audit');
    fireEvent.keyDown(screen.getByRole('button', { name: 'page.scope' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /page\.scopes\.paused/ }));
    await waitFor(() => expect(titles()).toEqual(['Audit']));
    fireEvent.keyDown(screen.getByRole('button', { name: 'page.scope' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /page\.scopes\.all/ }));
    await waitFor(() => expect(titles()).toHaveLength(3));
    await waitFor(() => expect(screen.queryByRole('menuitemradio', { name: /page\.scopes\.all/ })).toBeNull());

    fireEvent.keyDown(screen.getByRole('button', { name: 'list.filter' }), { key: 'Enter' });
    const panel = await screen.findByRole('menu', { name: 'list.filter' });
    expect(within(panel).getAllByRole('menuitem').map((b) => b.textContent)).toEqual(['table.assignee', 'table.creator', 'table.mode', 'table.trigger']);
    fireEvent.click(within(panel).getByRole('menuitem', { name: 'table.trigger' }));
    fireEvent.click(await screen.findByRole('option', { name: /triggerKind\.webhook/ }));
    await waitFor(() => expect(titles()).toEqual(['Audit']));
    fireEvent.click(screen.getByRole('button', { name: 'list.clearFilters' }));
    await waitFor(() => expect(titles()).toHaveLength(3));

    fireEvent.click(screen.getByRole('button', { name: 'list.display' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'table.mode' }));
    expect(screen.queryByRole('columnheader', { name: 'table.mode' })).toBeNull();
    expect(within(screen.getAllByRole('row')[1]).getAllByRole('cell')).toHaveLength(8);
  });

  it('batch pauses / resumes / deletes the selected ones it can write, one by one', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': LIST });
    api.patch.mockResolvedValue({});
    api.del.mockResolvedValue({});
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    await screen.findByText('Audit');
    fireEvent.click(screen.getByRole('checkbox', { name: 'list.selectAll' }));
    const bar = screen.getByRole('toolbar', { name: 'list.selected' });
    fireEvent.click(within(bar).getByRole('button', { name: /batch\.pause/ }));
    // 已暂停的和没写权限的不动
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(api.patch).toHaveBeenCalledWith('/team/v1/autopilots/a1', { status: 'paused' });
    fireEvent.click(within(bar).getByRole('button', { name: /batch\.resume/ }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/autopilots/a2', { status: 'active' }));
    fireEvent.click(within(bar).getByRole('button', { name: /batch\.delete/ }));
    await waitFor(() => expect(api.del).toHaveBeenCalledTimes(2));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'batch.deleteTitle', confirmVariant: 'destructive' }));
    expect(api.del.mock.calls.map((c) => c[0]).sort()).toEqual(['/team/v1/autopilots/a1', '/team/v1/autopilots/a2']);
  });
});

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={['/team/s1/autopilots/a1']}>
      <Routes><Route path="/team/:spaceId/autopilots/:autopilotId" element={<SpaceCatalogProvider><AutopilotDetailPage /></SpaceCatalogProvider>} /></Routes>
    </MemoryRouter>,
  );
}

describe('AutopilotDetailPage', () => {
  it('masks the webhook URL, reveals it when the token is known, and runs / pauses', async () => {
    const hook = trigger({ id: 'tr2', kind: 'webhook', cron_expression: null, timezone: null, next_run_at: null,
      has_webhook_token: true, webhook_token_hint: 'WXYZ' });
    rememberTokens([{ ...hook, webhook_token: 'awt_secretWXYZ' } as never]);
    serve({
      '/team/v1/autopilots/a1': autopilot({ triggers: [trigger({}), hook] }),
      '/team/v1/autopilots/a1/runs': [{ id: 'r1', source: 'manual', status: 'running', run_id: 'x', run_status: 'queued',
        triggered_at: '2026-10-24T00:00:00Z', issue_id: null, failure_reason: null }],
    });
    renderDetail();
    const url = await screen.findByRole('button', { name: 'webhook.url' });
    await waitFor(() => expect(url.textContent).toBe('http://cp.test:8787/team/hooks/autopilots/awt_••••WXYZ'));
    fireEvent.click(screen.getByRole('button', { name: 'webhook.show' }));
    expect(url.textContent).toBe('http://cp.test:8787/team/hooks/autopilots/awt_secretWXYZ');
    expect(screen.getByText('source.manual')).toBeTruthy();

    api.post.mockImplementationOnce(async () => ({ id: 'r2', status: 'running' }));
    fireEvent.click(screen.getByRole('button', { name: 'detail.runNow' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/autopilots/a1/trigger'));
    api.patch.mockResolvedValue({});
    fireEvent.click(screen.getByRole('switch', { name: 'detail.statusSwitch' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/autopilots/a1', { status: 'paused' }));
  });

  it('hides reveal / copy for a webhook whose token is not known in this session', async () => {
    const hook = trigger({ id: 'tr9', kind: 'webhook', cron_expression: null, timezone: null, has_webhook_token: true,
      webhook_token_hint: 'AAAA' });
    serve({ '/team/v1/autopilots/a1': autopilot({ triggers: [hook] }), '/team/v1/autopilots/a1/runs': [] });
    renderDetail();
    expect(await screen.findByText('webhook.onlyOnce')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'webhook.copy' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the employee who created it, pause / resume versions, a crumb back and a greyed paused trigger', async () => {
    serve({
      '/team/v1/autopilots/a1': autopilot({
        status: 'paused', created_via_employee_id: 'e1', created_via_employee_name: 'Bot',
        rule_versions: [
          { id: 'v3', created_at: '2026-10-03T00:00:00Z', actor_type: 'member', actor_name: 'BOB', changed: ['status'],
            config_summary: { status: 'paused' } },
          { id: 'v2', created_at: '2026-10-02T00:00:00Z', actor_type: 'member', actor_name: 'BOB', changed: ['status'],
            config_summary: { status: 'active' } },
          { id: 'v1', created_at: '2026-10-01T00:00:00Z', actor_type: 'employee', actor_name: 'Bot', on_behalf_of_name: 'BOB',
            changed: ['assignee_type', 'assignee_id', 'status', 'execution_mode', 'description', 'issue_title_template'] },
        ],
      }),
      '/team/v1/autopilots/a1/runs': [],
    });
    renderDetail();
    expect(await screen.findByText('detail.createdVia')).toBeTruthy();
    const versions = screen.getByRole('region', { name: 'detail.versions' });
    expect(within(versions).getByText('detail.versionStatus.paused')).toBeTruthy();
    expect(within(versions).getByText('detail.versionStatus.active')).toBeTruthy();
    expect(within(versions).getByText('detail.onBehalf')).toBeTruthy();
    const triggers = screen.getByRole('region', { name: 'detail.triggers' });
    expect(within(triggers).getByText('triggers.autopilotPaused')).toBeTruthy();
    expect(within(triggers).queryByText(/triggers\.next/)).toBeNull();
    expect(within(screen.getByRole('region', { name: 'detail.history' })).getByText('detail.noRuns')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'page.title' }));
    expect(navigate).toHaveBeenCalledWith('/team/s1/autopilots');
  });

  it('deletes after confirming and goes back to the list', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [] });
    api.del.mockResolvedValue({});
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'detail.delete' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/autopilots/a1'));
    expect(confirm).toHaveBeenCalled();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/team/s1/autopilots'));
  });
});

describe('AutopilotDetailPage run history', () => {
  const failed = { id: 'r1', source: 'manual', status: 'failed', run_id: 'x', run_status: 'failed', issue_id: 'i1',
    issue_identifier: 'UX-18', issue_title: 'Check', triggered_at: '2026-10-24T00:00:00Z',
    failure_reason: "Cloning into 'repo'... fatal: unable to access", failure_code: 'environment_prepare_failed' };

  it('says why a run failed in the task page wording and keeps the raw error on hover', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [failed] });
    renderDetail();
    const reason = await screen.findByText('environment_prepare_failed');
    expect(reason.getAttribute('title')).toBe(failed.failure_reason);
    expect(screen.queryByText(failed.failure_reason)).toBeNull();
    expect(screen.getByRole('columnheader', { name: 'runs.reason' })).toBeTruthy();
  });

  it('expands a failed run into a conclusion with the raw output folded, retries it and opens its issue', async () => {
    serve({
      '/team/v1/autopilots/a1': autopilot({ last_run_status: 'failed' }),
      '/team/v1/autopilots/a1/runs': [{ ...failed, retry_run_id: 'run9', attempts: [] }],
    });
    renderDetail();
    expect(await screen.findByRole('button', { name: /detail\.lastRunFailed/ })).toBeTruthy();
    const row = (await screen.findByText(/UX-18/)).closest('tr')!;
    fireEvent.click(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByText(failed.failure_reason)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /chat\.errorBanner\.networkShowRaw/ }));
    expect(screen.getByText(failed.failure_reason)).toBeTruthy();

    api.post.mockResolvedValueOnce({ status: 'queued', run_id: 'run10' });
    fireEvent.click(within(row).getByRole('button', { name: /retry/ }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/runs/run9/retry', { fresh: false }));
    fireEvent.click(within(row).getByRole('button', { name: 'runs.viewIssue' }));
    expect(navigate).toHaveBeenCalledWith('/team/s1/issues/i1');
  });

  it('keeps the issue on one line on a narrow window and shows the reason only when expanded', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [failed] });
    renderDetail();
    const row = (await screen.findByText(/UX-18/)).closest('tr')!;
    expect(screen.queryByRole('columnheader', { name: 'runs.reason' })).toBeNull();
    expect(screen.queryByText('environment_prepare_failed')).toBeNull();
    fireEvent.click(row);
    expect(screen.getByText('environment_prepare_failed')).toBeTruthy();
  });

  it('on a narrow window keeps edit as an icon, shortens the failure tag and keeps the run now text', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    serve({ '/team/v1/autopilots/a1': autopilot({ last_run_status: 'failed' }), '/team/v1/autopilots/a1/runs': [failed] });
    renderDetail();
    expect((await screen.findByRole('button', { name: 'detail.edit' })).textContent).toBe('');
    expect(screen.getByRole('button', { name: 'detail.lastRunFailed' }).textContent).toBe('detail.failedShort');
    expect(screen.getByRole('button', { name: 'detail.runNow' }).textContent).toBe('detail.runNow');
  });

  it('shows a retry as running right away, then the new failure with every attempt and the streak', async () => {
    const attempt = (n: number) => ({ run_id: `x${n}`, status: 'failed', at: `2026-10-24T0${n}:00:00Z`, completed_at: null,
      failure_code: 'environment_prepare_failed', failure_reason: 'fatal' });
    const first = { ...failed, retry_run_id: 'x0', attempts: [attempt(0)], last_attempt_at: attempt(0).at };
    const routes: Record<string, unknown> = {
      '/team/v1/autopilots/a1': autopilot({ last_run_status: 'failed' }), '/team/v1/autopilots/a1/runs': [first],
    };
    serve(routes);
    renderDetail();
    const row = (await screen.findByText(/UX-18/)).closest('tr')!;
    let answer: (v: unknown) => void = () => {};
    api.post.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    fireEvent.click(within(row).getByRole('button', { name: /retry/ }));
    expect(row.getAttribute('data-run-active')).toBe('true');
    expect(within(row).getByText('runStatus.running')).toBeTruthy();
    expect((within(row).getByRole('button', { name: /detail\.retrying/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /detail\.lastRunFailed/ })).toBeNull();

    routes['/team/v1/autopilots/a1/runs'] = [{ ...first, attempts: [attempt(0), attempt(1)], last_attempt_at: attempt(1).at }];
    answer({ status: 'queued', run_id: 'x1' });
    // 工作环境准备失败、没关联项目：toast 带「去关联项目」
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('detail.retryFailedAgain',
      expect.objectContaining({ action: expect.objectContaining({ label: 'detail.fix.project' }) })));
    expect(row.getAttribute('data-run-active')).toBeNull();
    expect(await screen.findByRole('button', { name: /detail\.failedInARow/ })).toBeTruthy();
    fireEvent.click(row);
    expect(within(screen.getByRole('list', { name: 'runs.attempts' })).getAllByRole('listitem')).toHaveLength(2);
  });
});

describe('AutopilotDetailPage repair entry and links', () => {
  const failed = { id: 'r1', source: 'manual', status: 'failed', run_id: 'x', run_status: 'failed', issue_id: 'i1',
    issue_identifier: 'UX-18', issue_title: 'Check', triggered_at: '2026-10-24T00:00:00Z',
    failure_reason: 'fatal: Could not resolve host', failure_code: 'environment_prepare_failed' };

  it('sends a clone failure to the linked project to fix the repo URL', async () => {
    serve({
      '/team/v1/autopilots/a1': autopilot({ project_id: 'p1', project_title: 'Desk' }),
      '/team/v1/autopilots/a1/runs': [failed],
    });
    renderDetail();
    fireEvent.click((await screen.findByText(/UX-18/)).closest('tr')!);
    fireEvent.click(screen.getByRole('button', { name: 'detail.fix.repo' }));
    expect(navigate).toHaveBeenCalledWith('/team/s1/projects/p1?fix=repo');
    fireEvent.click(screen.getByRole('button', { name: 'Desk' }));
    expect(navigate).toHaveBeenCalledWith('/team/s1/projects/p1');
    fireEvent.click(screen.getByRole('button', { name: /Bot/ }));
    expect(navigate).toHaveBeenCalledWith('/team/s1/employees/e1');
  });

  it('without a project offers to link one: opens edit with the project picker open', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [failed] });
    // The project picker opens on mount, so give its anchor a viewport before rendering.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 40, 120, 30));
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1000);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800);
    renderDetail();
    expect(await screen.findByText('detail.noProject')).toBeTruthy();
    fireEvent.click((await screen.findByText(/UX-18/)).closest('tr')!);
    fireEvent.click(screen.getByRole('button', { name: 'detail.fix.project' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    // 「关联项目」下拉直接展开
    expect(await screen.findByRole('option', { name: 'dialog.noProject' })).toBeTruthy();
  });

  it('edit dialog edits the only schedule in place and writes it before the autopilot; two schedules are left to the detail page', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [] });
    api.patch.mockImplementation(async () => autopilot());
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'detail.edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'schedule.editCron' }).textContent).toBe('0 9 * * *');
    fireEvent.change(within(dialog).getByLabelText('schedule.hour'), { target: { value: '18' } });
    fireEvent.change(within(dialog).getByLabelText('schedule.minute'), { target: { value: '30' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(api.patch.mock.calls.map(([p]) => p)).toEqual([
      '/team/v1/autopilots/a1/triggers/tr1', '/team/v1/autopilots/a1',
    ]));
    expect(api.patch.mock.calls[0][1]).toEqual({ cron_expression: '30 18 * * *', timezone: 'Asia/Shanghai' });
    cleanup();
    teamQueryClient.clear();

    serve({ '/team/v1/autopilots/a1': autopilot({ triggers: [trigger({}), trigger({ id: 'tr2' })] }), '/team/v1/autopilots/a1/runs': [] });
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'detail.edit' }));
    const two = await screen.findByRole('dialog');
    expect(within(two).getByText(/dialog\.scheduleMultiple/)).toBeTruthy();
    expect(within(two).queryByLabelText('schedule.time')).toBeNull();
  });

  it('edit dialog drops subscribers who left the space; schedule saved but autopilot failed says so and a retry does not rewrite the schedule', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot({ execution_mode: 'create_issue', subscribers: [{ user_id: 'u-ghost' }, { user_id: 'u-alice' }] }),
      '/team/v1/autopilots/a1/runs': [] });
    api.patch.mockImplementation(async (path: string) => {
      if (path === '/team/v1/autopilots/a1') throw new Error('boom');
      return {};
    });
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'detail.edit' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('schedule.hour'), { target: { value: '18' } });
    fireEvent.change(within(dialog).getByLabelText('schedule.minute'), { target: { value: '30' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.save' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('dialog.scheduleSavedOnly');
    expect(api.patch.mock.calls[1][1].subscriber_ids).toEqual(['u-alice']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(3));
    expect(api.patch.mock.calls.map(([p]) => p)).toEqual([
      '/team/v1/autopilots/a1/triggers/tr1', '/team/v1/autopilots/a1', '/team/v1/autopilots/a1',
    ]);
  });

  it('offers no repair for other failures, and says running for an attempt still queued', async () => {
    const attempt = (n: number, status: string) => ({ run_id: `x${n}`, status, at: `2026-10-24T0${n}:00:00Z`,
      completed_at: null, failure_code: null, failure_reason: null });
    serve({
      '/team/v1/autopilots/a1': autopilot(),
      '/team/v1/autopilots/a1/runs': [{ ...failed, failure_code: 'agent_error.unknown', active: true,
        attempts: [attempt(0, 'failed'), attempt(1, 'queued')] }],
    });
    renderDetail();
    const row = (await screen.findByText(/UX-18/)).closest('tr')!;
    expect(within(row).getByText('runStatus.running')).toBeTruthy();
    fireEvent.click(row);
    const items = within(screen.getByRole('list', { name: 'runs.attempts' })).getAllByRole('listitem');
    expect(items[0].textContent).toContain('runStatus.failed');
    expect(items[1].textContent).toContain('runStatus.running');
    expect(screen.queryByRole('button', { name: /detail\.fix/ })).toBeNull();
  });
});

describe('failure streak', () => {
  const run = (status: string, attempts?: string[]) => ({ status, attempts: attempts?.map((a) => ({ status: a })) }) as AutopilotRun;
  it('counts failed attempts back from the latest run until something did not fail', () => {
    expect(failureStreak([run('failed', ['failed', 'failed']), run('failed'), run('completed'), run('failed')])).toBe(3);
    expect(failureStreak([run('failed', ['completed', 'failed']), run('failed')])).toBe(1);
    expect(failureStreak([run('issue_created'), run('failed')])).toBe(0);
  });
});

describe('AutopilotDetailPage deliveries', () => {
  it('replays a webhook delivery but not a rejected or still-queued one', async () => {
    const hook = trigger({ id: 'tr2', kind: 'webhook', cron_expression: null, timezone: null, has_webhook_token: true,
      webhook_token_hint: 'WXYZ' });
    const delivery = (over: Record<string, unknown>) => ({ source: 'webhook', event: 'ping', run_id: null,
      run_status: null, triggered_at: '2026-10-24T00:00:00Z', issue_id: null, failure_reason: null, dedupe_key: null, ...over });
    serve({
      '/team/v1/autopilots/a1': autopilot({ triggers: [hook] }),
      '/team/v1/autopilots/a1/runs': [
        delivery({ id: 'd1', status: 'completed', run_id: 'x', run_status: 'completed' }),
        delivery({ id: 'd2', status: 'rejected', failure_reason: 'invalid_signature' }),
        delivery({ id: 'd3', status: 'running', run_id: 'y', run_status: 'queued' }),
      ],
    });
    api.post.mockImplementation(async () => ({ id: 'd4', status: 'running' }));
    renderDetail();
    const buttons = await screen.findAllByRole('button', { name: 'detail.replay' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/autopilots/a1/runs/d1/replay'));
  });
});

describe('AutopilotDetailPage delivery detail', () => {
  it('opens a delivery with its raw body, kept headers and response, and previews the payload in run history', async () => {
    const hook = trigger({ id: 'tr2', kind: 'webhook', cron_expression: null, timezone: null, has_webhook_token: true,
      webhook_token_hint: 'WXYZ' });
    const envelope = { event: 'push', eventPayload: { ref: 'main' }, request: { receivedAt: '2026-10-24T00:00:00Z', contentType: 'application/json' } };
    const row = { id: 'd1', source: 'webhook', event: 'push', status: 'completed', run_id: 'x', run_status: 'completed',
      triggered_at: '2026-10-24T00:00:00Z', issue_id: null, failure_reason: null, dedupe_key: 'k1', autopilot_id: 'a1',
      trigger_payload: envelope, signature_status: 'valid', response_status: 200, attempt_count: 2,
      last_received_at: '2026-10-24T00:01:00Z' };
    serve({
      '/team/v1/autopilots/a1': autopilot({ triggers: [hook] }),
      '/team/v1/autopilots/a1/runs': [row],
      '/team/v1/autopilots/a1/runs/d1': { ...row, raw_body: '{"ref":"main"}', response_body: '{"status":"accepted"}',
        selected_headers: { 'user-agent': 'curl', 'x-hub-signature-256-present': true } },
    });
    renderDetail();
    // 行上带「收到 2 次」
    fireEvent.click(await screen.findByRole('button', { name: 'delivery.open' }));
    expect(screen.getByText('delivery.attempts')).toBeTruthy();
    const dialog = await screen.findByRole('dialog');
    expect(dialog.querySelector('[data-signature="valid"]')).toBeTruthy();
    expect((await within(dialog).findByRole('region', { name: 'delivery.rawBody' })).textContent).toContain('{"ref":"main"}');
    expect(within(dialog).getByRole('region', { name: 'delivery.headers' }).textContent).toContain('x-hub-signature-256-present');
    expect(within(dialog).getByRole('region', { name: 'delivery.responseBody' }).textContent).toContain('accepted');
    expect(within(dialog).getByText('application/json')).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith('/team/v1/autopilots/a1/runs/d1');
    api.post.mockImplementation(async () => ({ id: 'd2', status: 'running' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'detail.replay' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/autopilots/a1/runs/d1/replay'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // 运行历史：Webhook 运行能展开，展开后收起的事件预览点开是 eventPayload
    const history = screen.getByRole('region', { name: 'detail.history' });
    fireEvent.click(within(history).getByText('source.webhook'));
    fireEvent.click(within(history).getByRole('button', { name: /delivery\.payload/ }));
    expect(within(history).getByText(/"ref": "main"/)).toBeTruthy();
    expect(within(history).queryByText(/receivedAt/)).toBeNull();
  });
});

describe('AutopilotDetailPage webhook trigger', () => {
  it('edits only the chosen webhook and validates condition rows before saving', async () => {
    serve({
      '/team/v1/autopilots/a1': autopilot({ triggers: [
        trigger({ id: 'weba', kind: 'webhook', label: 'First' }),
        trigger({ id: 'webb', kind: 'webhook', label: 'Second', event_filters: [{ event: 'push' }] }),
      ] }),
      '/team/v1/autopilots/a1/runs': [],
    });
    renderDetail();
    const buttons = await screen.findAllByRole('button', { name: 'triggers.editWebhook' });
    fireEvent.click(buttons[1]);
    const dialog = await screen.findByRole('dialog', { name: 'triggers.editWebhook' });
    fireEvent.click(within(dialog).getByRole('button', { name: /webhook\.addCondition/ }));
    const save = within(dialog).getByRole('button', { name: 'common.save' });
    fireEvent.click(save);
    expect(within(dialog).getByRole('alert').textContent).toBe('webhook.invalidFilter');
    expect(api.patch).not.toHaveBeenCalledWith('/team/v1/autopilots/a1/triggers/webb', expect.anything());
    fireEvent.change(within(dialog).getByLabelText('webhook.conditionPath'), { target: { value: 'ref' } });
    fireEvent.keyDown(within(dialog).getByRole('combobox', { name: 'webhook.conditionOperator' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: 'webhook.conditionOperators.contains' }));
    fireEvent.change(within(dialog).getByLabelText('webhook.conditionValue'), { target: { value: 'main' } });
    fireEvent.click(save);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/autopilots/a1/triggers/webb', {
      event_filters: [{ event: 'push', conditions: [{ path: 'ref', op: 'contains', value: 'main' }] }],
    }));
    expect(api.patch).not.toHaveBeenCalledWith('/team/v1/autopilots/a1/triggers/weba', expect.anything());
  });

  it('configures filters and a signing secret before the URL is generated', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [] });
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'triggers.addWebhook' }));
    const dialog = await screen.findByRole('dialog');
    expect(api.post).not.toHaveBeenCalledWith('/team/v1/autopilots/a1/triggers', expect.anything());
    fireEvent.click(within(dialog).getByRole('button', { name: /webhook\.addFilter/ }));
    fireEvent.change(within(dialog).getByLabelText('webhook.filterEvent'), { target: { value: 'push' } });
    fireEvent.change(within(dialog).getByLabelText('webhook.secret'), { target: { value: 'a-very-long-secret' } });
    api.post.mockImplementationOnce(async () => ({ id: 'tr3', kind: 'webhook', webhook_token: 'awt_x' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/autopilots/a1/triggers', {
      kind: 'webhook', event_filters: [{ event: 'push' }], signing_secret: 'a-very-long-secret',
    }));
  });
});

describe('AutopilotsPage load states and row menu', () => {
  const openMenu = (trigger: HTMLElement) => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
  };

  it('draws a skeleton while loading and says "no autopilots" only after a successful empty answer', async () => {
    let answer: (v: unknown) => void = () => {};
    serve({});
    const base = api.get.getMockImplementation()!;
    api.get.mockImplementation((path: string) => (path === '/team/v1/spaces/s1/autopilots' ? new Promise((r) => { answer = r; }) : base(path)));
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(screen.queryByText('templates.daily_news.title')).toBeNull();
    answer([]);
    expect(await screen.findByText('templates.daily_news.title')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows the reason and a retry (not the empty state) when the list fails, and loads again on retry', async () => {
    serve({});
    const base = api.get.getMockImplementation()!;
    let fail = true;
    api.get.mockImplementation(async (path: string) => {
      if (path !== '/team/v1/spaces/s1/autopilots') return base(path);
      if (fail) throw new Error('boom');
      return [autopilot()];
    });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    const retry = await screen.findByRole('button', { name: 'state.retry' }, { timeout: 4000 });
    expect(screen.queryByText('templates.daily_news.title')).toBeNull();
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByText('Digest')).toBeTruthy();
  });

  it('pauses, resumes and deletes (after a confirm) from the row 「⋯」 menu without opening the row', async () => {
    const paused = autopilot({ id: 'a2', title: 'Audit', status: 'paused' });
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot(), paused] });
    api.patch.mockResolvedValue({});
    api.del.mockResolvedValue({});
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    await screen.findByText('Audit');
    const rowOf = (title: string) => screen.getByText(title).closest('tr')!;
    openMenu(within(rowOf('Digest')).getByRole('button', { name: 'page.rowMenu' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'batch.pause' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/autopilots/a1', { status: 'paused' }));
    openMenu(within(rowOf('Audit')).getByRole('button', { name: 'page.rowMenu' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'batch.resume' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/autopilots/a2', { status: 'active' }));
    openMenu(within(rowOf('Audit')).getByRole('button', { name: 'page.rowMenu' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'batch.delete' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/autopilots/a2'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ confirmVariant: 'destructive' }));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('right-click opens the same menu: resume for a paused one, delete asks first; rows without write have none', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [
      autopilot({ id: 'a2', title: 'Audit', status: 'paused' }), autopilot({ id: 'a3', title: 'Locked', can_write: false })] });
    api.patch.mockResolvedValue({});
    api.del.mockResolvedValue({});
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    fireEvent.contextMenu(await screen.findByText('Audit'), { clientX: 5, clientY: 5 });
    expect((await screen.findAllByRole('menuitem')).map((n) => n.textContent)).toEqual(['batch.resume', 'batch.delete']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'batch.resume' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/autopilots/a2', { status: 'active' }));

    fireEvent.contextMenu(screen.getByText('Audit'), { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'batch.delete' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/autopilots/a2'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ confirmVariant: 'destructive' }));

    fireEvent.contextMenu(screen.getByText('Locked'), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole('menuitem')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'page.rowMenu' })).toHaveLength(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('keeps the row when the delete confirm is declined', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot()] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    confirm.mockResolvedValueOnce(false);
    fireEvent.contextMenu(await screen.findByText('Digest'), { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'batch.delete' }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(api.del).not.toHaveBeenCalled();
  });
});

describe('splitSkipped', () => {
  const run = (id: string, status: string) => ({ id, status }) as unknown as AutopilotRun;
  it('separates skipped runs from the rest, keeping order', () => {
    const r = splitSkipped([run('1', 'skipped'), run('2', 'completed'), run('3', 'skipped'), run('4', 'failed')]);
    expect(r.visible.map((x) => x.id)).toEqual(['2', '4']);
    expect(r.skipped.map((x) => x.id)).toEqual(['1', '3']);
    expect(splitSkipped([])).toEqual({ visible: [], skipped: [] });
  });
});

describe('AutopilotDetailPage load states, execution log and skipped group', () => {
  const runOnly = { id: 'r1', source: 'manual', status: 'running', run_id: 'run7', run_status: 'running', issue_id: null,
    triggered_at: '2026-10-24T00:00:00Z' };
  const skip = (n: number) => ({ id: `s${n}`, source: 'schedule', status: 'skipped', run_id: null, issue_id: null,
    triggered_at: `2026-10-24T0${n}:00:00Z`, failure_reason: `reason${n}` });

  it('draws a skeleton before data arrives and says "not found" only on 404', async () => {
    let answer: (v: unknown) => void = () => {};
    serve({ '/team/v1/autopilots/a1/runs': [] });
    const base = api.get.getMockImplementation()!;
    api.get.mockImplementation((path: string) => (path === '/team/v1/autopilots/a1' ? new Promise((r) => { answer = r; }) : base(path)));
    renderDetail();
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(screen.queryByText('detail.notFound')).toBeNull();
    answer(autopilot());
    expect(await screen.findByText('Digest')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('404 keeps 「not found」; any other failure gives a retry', async () => {
    serve({ '/team/v1/autopilots/a1/runs': [] });
    const base = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/autopilots/a1') throw new TeamApiError('nf', 'not_found', 404);
      return base(path);
    });
    renderDetail();
    expect(await screen.findByText('detail.notFound')).toBeTruthy();
    cleanup();
    teamQueryClient.clear();
    let fail = true;
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/autopilots/a1') {
        if (fail) throw new Error('boom');
        return autopilot();
      }
      return base(path);
    });
    renderDetail();
    const retry = await screen.findByRole('button', { name: 'state.retry' }, { timeout: 4000 });
    expect(screen.queryByText('detail.notFound')).toBeNull();
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByText('Digest')).toBeTruthy();
  });

  it('opens the execution log of a run-only run (also while running) without expanding the row', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [runOnly] });
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'runs.viewLog' }));
    expect((await screen.findByRole('dialog', { name: 'transcript' })).textContent).toBe('run7');
  });

  it('has no log button for a run that made an issue', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [{ ...runOnly, status: 'completed', issue_id: 'i1',
      issue_identifier: 'UX-1', issue_title: 'T' }] });
    renderDetail();
    await screen.findByText(/UX-1/);
    expect(screen.queryByRole('button', { name: 'runs.viewLog' })).toBeNull();
  });

  it('folds skipped runs into one row at the end that expands to list them', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [skip(2), skip(1), { ...runOnly, status: 'completed' }] });
    renderDetail();
    const group = await screen.findByRole('button', { name: /runs\.skippedLabel/ });
    expect(group.textContent).toContain('runs.skippedSummary');
    expect(group.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('reason1')).toBeNull();
    const rows = screen.getAllByRole('row');
    expect(rows[rows.length - 1].contains(group)).toBe(true);
    fireEvent.click(group);
    expect(group.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByRole('row').length).toBe(rows.length + 2);
  });
});

describe('ScheduleEditor custom cron', () => {
  it('自定义里输入到恰好能解析成预设的中间值时，输入框不被卸载', () => {
    api.post.mockResolvedValue({ next_runs: [] });
    function Host() {
      const [v, setV] = useState<ScheduleValue>({ cron: '0 9 1-5 * *', timezone: 'UTC' });
      return <ScheduleEditor spaceId="s1" value={v} onChange={setV} />;
    }
    render(<Host />);
    const input = screen.getByLabelText('schedule.cron');
    fireEvent.change(input, { target: { value: '0 9 * * *' } });
    expect((screen.getByLabelText('schedule.cron') as HTMLInputElement).value).toBe('0 9 * * *');
  });
});

// ---- desk 迁移：自动化页、详情、时间表编辑器里的渲染层验证点 ----
describe('AutopilotsPage 空状态与模板（desk 迁移）', () => {
  it('lists all six templates on an empty space', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    for (const id of ['daily_news', 'pr_review', 'bug_triage', 'weekly_progress', 'dependency_audit', 'documentation_check']) {
      expect(await screen.findByText(`templates.${id}.title`)).toBeTruthy();
    }
  });

  it('on a non-empty list the 「从模板」 tab offers templates, and a weekly report fills name, runbook and a Monday schedule', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot()] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    await screen.findByText('Digest');
    fireEvent.click(screen.getByRole('button', { name: /page\.new/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'dialog.fromTemplate' }));
    fireEvent.click(await within(dialog).findByText('templates.weekly_progress.title'));
    expect((within(dialog).getByLabelText('dialog.name') as HTMLInputElement).value).toBe('templates.weekly_progress.title');
    await waitFor(() => expect(within(dialog).getByRole('group', { name: 'dialog.runbook' }).textContent).toContain('templates.weekly_progress.prompt'), { timeout: 5000 });
    // 空间里只有一个数字员工：从模板进来直接选上
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'dialog.assignee' }).textContent).toContain('Bot'));
    expect(within(dialog).getByRole('button', { name: 'schedule.editCron' }).textContent).toBe('0 17 * * 1');
  });
});

describe('AutopilotDetailPage 详情（desk 迁移）', () => {
  it('the trigger card shows the cron and the next run; the list and detail share the same autopilot', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot({ execution_mode: 'run_only' }), '/team/v1/autopilots/a1/runs': [] });
    renderDetail();
    const triggers = await screen.findByRole('region', { name: 'detail.triggers' });
    expect(within(triggers).getByText('0 9 * * *')).toBeTruthy();
    expect(within(triggers).getByText(/triggers\.next/)).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'detail.properties' })).getByText('mode.run_only')).toBeTruthy();
  });

  it('a paused autopilot disables 「立即运行」; the access list adds a picked member as a collaborator', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot({ status: 'paused' }), '/team/v1/autopilots/a1/runs': [] });
    api.post.mockResolvedValue({});
    renderDetail();
    await screen.findByRole('button', { name: 'detail.runNow' });
    expect((screen.getByRole('button', { name: 'detail.runNow' }) as HTMLButtonElement).disabled).toBe(true);
    const access = screen.getByRole('region', { name: 'access.title' });
    fireEvent.click(within(access).getByRole('button', { name: 'access.add' }));
    fireEvent.click(await screen.findByRole('option', { name: /ALICE/ }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/autopilots/a1/collaborators', { user_id: 'u-alice' }));
  });

  it('a skipped 「立即运行」 raises a warning with the reason, never a success', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [] });
    api.post.mockResolvedValueOnce({ id: 'r9', status: 'skipped', reason_code: 'already_active' });
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'detail.runNow' }));
    // 测试里 t 的 defaultValue 恒为通用文案；原因码到文案的映射由 skip reason text 的纯函数用例覆盖
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('skipReason')));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('the properties show the executor and the project as links; no project reads 「未关联」 and no dropdown text', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [] });
    renderDetail();
    const props = await screen.findByRole('region', { name: 'detail.properties' });
    expect(within(props).getByText('detail.noProject')).toBeTruthy();
    expect(within(props).queryByText('dialog.noProject')).toBeNull();
    fireEvent.click(within(props).getByRole('button', { name: /Bot/ }));
    expect(navigate).toHaveBeenCalledWith('/team/s1/employees/e1');
    cleanup();
    teamQueryClient.clear();
    navigate.mockClear();
    serve({ '/team/v1/autopilots/a1': autopilot({ project_id: 'p1', project_title: 'Desk' }), '/team/v1/autopilots/a1/runs': [] });
    renderDetail();
    const linked = await screen.findByRole('region', { name: 'detail.properties' });
    fireEvent.click(within(linked).getByRole('button', { name: 'Desk' }));
    expect(navigate).toHaveBeenCalledWith('/team/s1/projects/p1');
  });

  it('after saving the only schedule the trigger card shows the new cron', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [] });
    api.patch.mockImplementation(async () => {
      serve({ '/team/v1/autopilots/a1': autopilot({ triggers: [trigger({ cron_expression: '30 18 * * *' })] }), '/team/v1/autopilots/a1/runs': [] });
      return autopilot();
    });
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'detail.edit' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('schedule.hour'), { target: { value: '18' } });
    fireEvent.change(within(dialog).getByLabelText('schedule.minute'), { target: { value: '30' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'detail.triggers' })).getByText('30 18 * * *')).toBeTruthy());
  });
});

describe('新建自动化弹窗（desk 迁移）', () => {
  it('an empty form closes at once on 「取消」; a typed name asks first, 「继续编辑」 keeps it, × asks too', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /page\.new/ }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(confirm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /page\.new/ }));
    dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('dialog.name'), { target: { value: 'acc-放弃确认' } });
    confirm.mockResolvedValueOnce(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect((within(screen.getByRole('dialog')).getByLabelText('dialog.name') as HTMLInputElement).value).toBe('acc-放弃确认');
    confirm.mockResolvedValueOnce(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'dialog.close' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('dialog')).toBeTruthy();
    confirm.mockResolvedValueOnce(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'dialog.close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('the timezone defaults to Shanghai (GMT+8) with the common zones listed right after the current one; a far run reads as months / years away', async () => {
    const now = Date.now();
    // 默认时区取本机时区：这里假装本机是上海（同 countdown 用例里的做法）
    const tz = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone: 'Asia/Shanghai' } as never);
    serve({ '/team/v1/spaces/s1/autopilots': [] });
    api.post.mockImplementation(async (path: string) => (path.endsWith('/cron-preview')
      ? { next_runs: [new Date(now + 90 * 86_400_000).toISOString(), new Date(now + 800 * 86_400_000).toISOString(), new Date(now + 2000 * 86_400_000).toISOString()] }
      : (() => { throw new Error(`unexpected POST ${path}`); })()));
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /page\.new/ }));
    const dialog = await screen.findByRole('dialog');
    tz.mockRestore();
    const zone = within(dialog).getByRole('button', { name: 'schedule.timezone' });
    expect(zone.textContent).toContain('GMT+8');
    fireEvent.click(zone);
    const list = await waitFor(() => {
      const el = document.querySelector('[role="listbox"][aria-label="schedule.timezone"]');
      if (!el) throw new Error('没有打开时区下拉');
      return el as HTMLElement;
    });
    const text = list.textContent ?? '';
    expect(text.indexOf('schedule.tzCurrent')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('schedule.tzCommon')).toBeGreaterThan(text.indexOf('schedule.tzCurrent'));
    expect(text.indexOf('schedule.tzAll')).toBeGreaterThan(text.indexOf('schedule.tzCommon'));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    fireEvent.click(within(dialog).getByRole('button', { name: 'schedule.repeat' }));
    fireEvent.click(await screen.findByRole('option', { name: 'schedule.modes.yearly' }));
    const runs = () => within(dialog).getByLabelText('schedule.next').querySelectorAll('li');
    await waitFor(() => expect(runs()).toHaveLength(3));
    const next = runs();
    expect(next[0].textContent).toContain('schedule.countdown.months');
    expect(next[2].textContent).toContain('schedule.countdown.years');
  });
});

describe('自动化列表右键菜单（desk 迁移）', () => {
  it('right-click on an active row offers 「暂停」 and 「删除」, and does not open the row', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot()] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    fireEvent.contextMenu(await screen.findByText('Digest'), { clientX: 5, clientY: 5 });
    expect((await screen.findAllByRole('menuitem')).map((n) => n.textContent)).toEqual(['batch.pause', 'batch.delete']);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('自动化时间表编辑器（desk 迁移）', () => {
  function Host({ cron }: { cron: string }) {
    const [v, setV] = useState<ScheduleValue>({ cron, timezone: 'UTC' });
    return <ScheduleEditor spaceId="s1" value={v} onChange={setV} />;
  }

  it('steps each time segment with arrows and preserves system modifier shortcuts', () => {
    api.post.mockResolvedValue({ next_runs: [] });
    render(<Host cron="59 23 * * *" />);
    const time = screen.getByRole('group', { name: 'schedule.time' });
    const hours = within(time).getByLabelText('schedule.hour') as HTMLInputElement;
    const minutes = within(time).getByLabelText('schedule.minute') as HTMLInputElement;
    expect([hours.value, minutes.value]).toEqual(['23', '59']);
    expect(fireEvent.keyDown(hours, { key: 'ArrowUp', ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(hours, { key: 'ArrowDown', metaKey: true })).toBe(true);
    expect(fireEvent.keyDown(minutes, { key: 'ArrowUp', altKey: true })).toBe(true);
    expect([hours.value, minutes.value]).toEqual(['23', '59']);
    fireEvent.keyDown(minutes, { key: 'ArrowUp', shiftKey: true });
    expect([hours.value, minutes.value]).toEqual(['23', '00']);
    fireEvent.keyDown(hours, { key: 'ArrowUp' });
    expect([hours.value, minutes.value]).toEqual(['00', '00']);
    fireEvent.keyDown(hours, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(minutes);
  });

  it('every-N-hours: the window starts 0 and ends 23, typed values follow into the cron, the number boxes wrap and clamp', async () => {
    api.post.mockResolvedValue({ next_runs: ['2026-10-25T01:00:00Z', '2026-10-25T03:00:00Z', '2026-10-25T05:00:00Z'] });
    render(<Host cron="0 9 * * *" />);
    fireEvent.click(screen.getByRole('radio', { name: 'schedule.every' }));
    const win = screen.getByRole('group', { name: 'schedule.window' });
    const from = within(win).getByLabelText('schedule.windowFrom') as HTMLInputElement;
    const to = within(win).getByLabelText('schedule.windowTo') as HTMLInputElement;
    expect(from.value).toBe('0');
    expect(to.value).toBe('23');
    fireEvent.change(screen.getByLabelText('schedule.interval'), { target: { value: '2' } });
    fireEvent.change(from, { target: { value: '9' } });
    fireEvent.change(to, { target: { value: '18' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'schedule.editCron' }).textContent).toBe('0 9-18/2 * * *'));
    await waitFor(() => expect(within(screen.getByLabelText('schedule.next')).getAllByRole('listitem')).toHaveLength(3));

    const interval = screen.getByLabelText('schedule.interval') as HTMLInputElement;
    fireEvent.change(interval, { target: { value: '5' } });
    fireEvent.keyDown(interval, { key: 'ArrowUp' });
    expect(interval.value).toBe('6');
    fireEvent.change(interval, { target: { value: '23' } });
    fireEvent.keyDown(interval, { key: 'ArrowUp' });
    expect(interval.value).toBe('1');
    fireEvent.keyDown(interval, { key: 'ArrowDown' });
    expect(interval.value).toBe('23');
    fireEvent.change(interval, { target: { value: '99' } });
    fireEvent.blur(interval);
    expect(interval.value).toBe('23');
    // 「第几分」：0 按 ↓ 绕回 59
    const minute = screen.getByLabelText('schedule.minute') as HTMLInputElement;
    fireEvent.change(minute, { target: { value: '0' } });
    fireEvent.keyDown(minute, { key: 'ArrowDown' });
    expect(minute.value).toBe('59');
    // 人话预览（describeSchedule 的文案 key）跟着窗口走
    expect(screen.getByText(/schedule\.describe/)).toBeTruthy();
  });

  it('a custom cron typed one character at a time keeps the same input focused and ends with the whole string', () => {
    api.post.mockResolvedValue({ next_runs: [] });
    render(<Host cron="0 9 * * *" />);
    fireEvent.click(screen.getByRole('button', { name: 'schedule.repeat' }));
    fireEvent.click(screen.getByRole('option', { name: 'schedule.modes.custom' }));
    const input = screen.getByLabelText('schedule.cron') as HTMLInputElement;
    input.focus();
    const target = '0 9 * * 1-5';
    for (let i = 1; i <= target.length; i += 1) {
      fireEvent.change(input, { target: { value: target.slice(0, i) } });
      expect(screen.getByLabelText('schedule.cron')).toBe(input);
      expect(document.activeElement).toBe(input);
    }
    expect(input.value).toBe(target);
  });
});

describe('自动化列表筛选与触发器描述（desk 迁移）', () => {
  const LIST = [
    autopilot(),
    autopilot({ id: 'a2', title: 'Audit', status: 'paused', execution_mode: 'create_issue', assignee_type: 'squad', assignee_id: 'q1',
      assignee_name: 'Crew', created_by: 'u-alice', creator_name: 'ALICE', last_run_at: '2026-10-20T00:00:00Z', next_run_at: null,
      triggers: [trigger({ kind: 'webhook' })] }),
    autopilot({ id: 'a3', title: 'Locked', can_write: false, last_run_at: '2026-10-22T00:00:00Z' }),
  ];
  const titles = () => screen.getAllByRole('row').slice(1).map((r) => r.querySelector('td span[title]')?.getAttribute('title'));

  it('filters by execution mode: 「仅运行」 drops the autopilots that create issues', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': LIST });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    await screen.findByText('Audit');
    fireEvent.keyDown(screen.getByRole('button', { name: 'list.filter' }), { key: 'Enter' });
    const panel = await screen.findByRole('menu', { name: 'list.filter' });
    fireEvent.click(within(panel).getByRole('menuitem', { name: 'table.mode' }));
    fireEvent.click(await screen.findByRole('option', { name: /mode\.run_only/ }));
    await waitFor(() => expect(titles()).toEqual(['Locked', 'Digest']));
    fireEvent.click(screen.getByRole('button', { name: 'list.clearFilters' }));
    await waitFor(() => expect(titles()).toHaveLength(3));
  });

  it('a 「时间表」 row shows its trigger in words, not the raw cron, and the paused count reads 1', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot({ triggers: [trigger({ cron_expression: '30 8 15 3 *' })] }), autopilot({ id: 'a2', title: 'Audit', status: 'paused' })] });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    const row = (await screen.findByText('Digest')).closest('tr')!;
    expect(row.textContent).toContain('triggerKind.schedule');
    expect(row.textContent).toContain('schedule.describe');
    expect(row.textContent).not.toContain('30 8 15 3 *');
    fireEvent.keyDown(screen.getByRole('button', { name: 'page.scope' }), { key: 'Enter' });
    expect((await screen.findByRole('menuitemradio', { name: /page\.scopes\.paused/ })).textContent).toContain('1');
  });
});

describe('自动化列表全选后批量删除（desk 迁移）', () => {
  it('select all, then batch delete: the list ends up in the empty state', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot(), autopilot({ id: 'a2', title: 'Audit', status: 'paused' })] });
    // 删除后服务端列表已空，之后的刷新拿到空列表
    api.del.mockImplementation(async () => {
      serve({ '/team/v1/spaces/s1/autopilots': [] });
      return {};
    });
    render(<MemoryRouter><SpaceCatalogProvider><AutopilotsPage /></SpaceCatalogProvider></MemoryRouter>);
    await screen.findByText('Audit');
    fireEvent.click(screen.getByRole('checkbox', { name: 'list.selectAll' }));
    const bar = screen.getByRole('toolbar', { name: 'list.selected' });
    fireEvent.click(within(bar).getByRole('button', { name: /batch\.delete/ }));
    await waitFor(() => expect(api.del).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('page.emptyTitle')).toBeTruthy();
  });
});
