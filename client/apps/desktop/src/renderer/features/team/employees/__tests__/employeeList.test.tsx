// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';
import { mockViewport } from '../../__tests__/virtualViewport';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const dialog = vi.hoisted(() => ({
  confirm: null as null | ((o: { confirmText?: string }) => Promise<boolean>),
  confirmThree: null as null | ((o: { confirmText?: string; tertiaryText?: string }) => Promise<'confirm' | 'tertiary' | 'cancel'>),
}));

vi.mock('react-i18next', async (orig) => ({
  ...(await orig<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:alice' } }) }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/components/settings/AwbRemoteHostsSection', () => ({ AwbRemoteHostsSection: () => <div>ssh-hosts</div> }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () =>
    dialog.confirm || dialog.confirmThree ? { confirm: dialog.confirm, confirmThree: dialog.confirmThree } : null,
}));
vi.mock('@/hooks/useAwbRemoteCatalog', () => ({
  useAwbRemoteCatalog: (_host: unknown, agent: string) => ({
    providers: [],
    capabilities: { availableModels: [{ id: `${agent}-m`, efforts: ['medium', 'high'] }] },
    loading: false,
    error: null,
  }),
}));
// Solo 的模型选择器自己读本机供应商；这里换成一个按钮，点了选 `<引擎>-m`
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: ({ modelId, vendorKey, onModelChange }: { modelId: string; vendorKey: string; onModelChange: (id: string) => void }) => (
    <button type="button" aria-label="form.model" onClick={() => onModelChange(`${vendorKey === 'codex' ? 'codex' : 'claude-code'}-m`)}>
      {modelId || 'default'}
    </button>
  ),
}));
vi.mock('../../issues/catalog', () => ({
  IssueCatalogProvider: ({ children }: { children: unknown }) => children,
  useIssueCatalog: () => ({ spaceId: 's1', employees: [], actorName: () => '', actorAvatar: () => undefined, status: () => undefined }),
}));
vi.mock('../../issues/CreateIssueDialog', () => ({
  CreateIssueDialog: ({ defaults }: { defaults: Record<string, unknown> }) => (
    <div role="dialog" aria-label="create-issue">
      {JSON.stringify(defaults)}
    </div>
  ),
}));
vi.mock('../../issues/IssuesView', () => ({
  IssuesView: (p: { fixed: unknown; listOnly?: boolean; empty: unknown; onCreate?: (d: Record<string, unknown>) => void }) => (
    <>
      <div data-testid="issues-view">{JSON.stringify({ fixed: p.fixed, listOnly: p.listOnly })}</div>
      <button type="button" onClick={() => p.onCreate?.({ status: 'in_progress' })}>
        group-plus
      </button>
    </>
  ),
}));
vi.mock('../../issues/detail/ExecutionLog', () => ({
  RunTranscriptDialog: ({ run }: { run: { id: string } | null }) => (run ? <div role="dialog" aria-label="transcript">{run.id}</div> : null),
}));

import { EmployeeDetailPage } from '../../pages/EmployeeDetailPage';
import { EmployeesPage } from '../../pages/EmployeesPage';
import { dayKeys } from '../../usage/model';
import { buildActivity, lastActiveDays, loadView, matchesPinyin, matchesSearch, sortRows, successRate, windowSummary, type ListRow } from '../activity';
import type { TeamEmployee } from '../types';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function emp(over: Partial<TeamEmployee>): TeamEmployee {
  return {
    id: 'e1', space_id: 's1', number: 1, owner_id: 'u1', owner_name: 'Alice', name: 'Reviewer',
    avatar: '', description: '', instructions: '', starters: [], engine: 'claude', model: '', effort: '',
    access: 'private', access_members: [], memory_enabled: true, ssh_enabled: true, docs_enabled: true, host_enabled: true, max_concurrent: 6, system_key: null,
    custom_env_count: 0, mcp_config: {}, mcp_config_redacted: false, skills: [], archived_at: null,
    archived_by: null, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
    can_manage: true, can_invoke: true, is_owner: true, ...over,
  };
}

const MEMBERS = [
  { user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice', kind: 'human' },
  { user_id: 'u2', role: 'member', username: 'bob', display_name: 'Bob', kind: 'human' },
];
const [, , , , , yesterday, today] = dayKeys(7);
const day = (employee_id: string, date: string, run_count: number, failed_count = 0, cancelled_count = 0) => ({
  employee_id, date, run_count, failed_count, cancelled_count, total_seconds: 60 * run_count, duration_count: run_count,
});

function routes(table: Record<string, unknown>) {
  api.get.mockImplementation(async (path: string) => {
    const key = Object.keys(table).find((k) => path.startsWith(k));
    if (key === undefined) throw new Error(`unexpected GET ${path}`);
    return table[key];
  });
}

function listRoutes(employees: TeamEmployee[], extra: Record<string, unknown> = {}) {
  routes({
    '/team/v1/spaces/s1/employees': employees,
    '/team/v1/spaces/s1/runs': [],
    '/team/v1/spaces/s1/members': MEMBERS,
    '/team/v1/spaces/s1/usage/employee-activity': [],
    '/team/v1/spaces/s1/usage/employee-run-counts': [],
    ...extra,
  });
}

beforeEach(() => {
  teamQueryClient.clear();
  mockViewport();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
  dialog.confirm = null;
  dialog.confirmThree = null;
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
}

function at(path: string) {
  const router = createMemoryRouter(
    [
      { path: '/team/:spaceId/employees', element: <EmployeesPage /> },
      { path: '/team/:spaceId/employees/:employeeId', element: <EmployeeDetailPage /> },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

const names = () => screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[1]?.textContent ?? '');

describe('employee activity helpers', () => {
  it('spreads (employee, day) buckets over 30 days and finds the last active day', () => {
    const map = buildActivity([day('e1', yesterday, 3, 1, 1), day('e1', '1999-01-01', 9), day('e2', today, 1)]);
    const a = map.get('e1')!;
    expect(a.buckets).toHaveLength(30);
    expect(a.buckets[28]).toEqual({ total: 3, failed: 1, completed: 1, cancelled: 1 });
    expect(a.durationCount).toBe(3); // 窗口外那天不计
    expect(lastActiveDays(a)).toBe(1);
    expect(lastActiveDays(map.get('e2'))).toBe(0);
    expect(lastActiveDays(undefined)).toBeNull();
    // 昨天 1 成 1 败 1 停：近 2 天算进去，只看今天就没有
    expect(windowSummary(a, 2)).toEqual({ runs: 3, rate: 50 });
    expect(windowSummary(a, 1)).toEqual({ runs: 0, rate: null });
    expect(windowSummary(undefined, 7)).toEqual({ runs: 0, rate: null });
  });

  it('success rate leaves stopped runs out and is null without outcomes (never a fake 100%)', () => {
    expect(successRate(3, 1)).toBe(75);
    expect(successRate(0, 0)).toBeNull();
  });

  it('matches pinyin like Multica: full, initials, mixed, prefix', () => {
    for (const q of ['liyunlong', 'liyun', 'lyl', 'liyl', 'liyunl']) expect(matchesPinyin('李云龙', q)).toBe(true);
    expect(matchesPinyin('李云龙', 'zhang')).toBe(false);
    expect(matchesPinyin('Reviewer', 'rev')).toBe(false);
    expect(matchesSearch({ name: '代码审查员', description: '', owner_name: '' }, 'dmsc')).toBe(true);
    expect(matchesSearch({ name: 'Bot', description: '', owner_name: '王小明' }, 'wxm')).toBe(true);
    expect(matchesSearch({ name: 'Bot', description: 'reviews PRs', owner_name: '' }, 'PRS')).toBe(true);
  });

  it('sorts last active like Multica: newest first, idle last; ascending flips it; ties by runs then name', () => {
    const row = (name: string, lastActive: number | null, runCount = 0): ListRow => ({ employee: emp({ id: name, name }), activity: undefined, runCount, lastActive });
    const rows = [row('idle', null), row('old', 5), row('b', 0, 1), row('a', 0, 1), row('busy', 0, 9)];
    expect(sortRows(rows, 'lastActive', 'desc').map((r) => r.employee.name)).toEqual(['busy', 'a', 'b', 'old', 'idle']);
    expect(sortRows(rows, 'lastActive', 'asc').map((r) => r.employee.name)).toEqual(['idle', 'old', 'busy', 'a', 'b']);
    expect(sortRows(rows, 'runs', 'desc')[0].employee.name).toBe('busy');
    expect(sortRows(rows, 'name', 'asc').map((r) => r.employee.name)).toEqual(['a', 'b', 'busy', 'idle', 'old']);
  });

  it('falls back to the default view on garbage in storage', () => {
    localStorage.setItem('team.employees.view.s1', '{"sortField":"bogus","hidden":["created","nope"]}');
    expect(loadView('s1')).toEqual({ sortField: 'lastActive', sortDirection: 'desc', hidden: ['created'] });
    localStorage.setItem('team.employees.view.s1', 'not json');
    expect(loadView('s1').hidden).toEqual(['created']);
  });
});

describe('EmployeesPage · stats, sort, columns', () => {
  it('shows last active, 30-day runs and the 7-day sparkline; created is hidden until turned on', async () => {
    listRoutes([emp({ id: 'e1', name: 'Busy' }), emp({ id: 'e2', name: 'Quiet' })], {
      '/team/v1/spaces/s1/usage/employee-activity': [day('e1', today, 2, 1)],
      '/team/v1/spaces/s1/usage/employee-run-counts': [{ employee_id: 'e1', run_count: 4 }],
    });
    at('/team/s1/employees');
    await screen.findByText('Busy');
    await waitFor(() => expect(within(screen.getByText('Busy').closest('[role="row"]') as HTMLElement).getByText('4')).toBeTruthy());
    const busy = screen.getByText('Busy').closest('[role="row"]') as HTMLElement;
    expect(busy.querySelector('[data-column="lastActive"]')?.textContent).toBe('lastActive.today');
    expect(busy.querySelectorAll('[data-testid="sparkline"] rect').length).toBeGreaterThan(1);
    const quiet = screen.getByText('Quiet').closest('[role="row"]') as HTMLElement;
    expect(quiet.querySelector('[data-column="lastActive"]')?.textContent).toBe('lastActive.none');
    expect(quiet.querySelector('[data-column="runs"]')?.textContent).toBe('0');
    // 默认按最近活跃排：跑过的在前
    expect(names()[0]).toContain('Busy');
    const headers = () => screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(headers()).toEqual(expect.arrayContaining(['columns.lastActive', 'columns.runs', 'columns.activity']));
    expect(headers()).not.toContain('columns.created');
    fireEvent.click(screen.getByRole('button', { name: 'display.label' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'columns.created' }));
    expect(headers()).toContain('columns.created');
    expect(JSON.parse(localStorage.getItem('team.employees.view.s1') ?? '{}').hidden).toEqual([]);
  });

  it('long lists only render the rows near the viewport, with spacers keeping the scroll height', async () => {
    listRoutes(Array.from({ length: 300 }, (_, i) => emp({ id: `e${i}`, name: `Emp ${String(i).padStart(3, '0')}` })));
    at('/team/s1/employees');
    await screen.findByText('Emp 000');
    const rows = screen.getAllByRole('row').length;
    expect(rows).toBeGreaterThan(5);
    expect(rows).toBeLessThan(80);
    expect(screen.queryByText('Emp 299')).toBeNull();
    expect(document.querySelector('[role="table"] > div[aria-hidden]')).toBeTruthy();
  });

  it('header click sorts by name, a second click flips it', async () => {
    listRoutes([emp({ id: 'e1', name: 'Bravo' }), emp({ id: 'e2', name: 'Alpha' }), emp({ id: 'e3', name: 'Charlie' })]);
    at('/team/s1/employees');
    await screen.findByText('Bravo');
    const nameHeader = screen.getByRole('columnheader', { name: 'columns.employee' });
    fireEvent.click(within(nameHeader).getByRole('button'));
    expect(names().map((n) => n.slice(0, 5))).toEqual(['Alpha', 'Bravo', 'Charl']);
    expect(nameHeader.getAttribute('aria-sort')).toBe('ascending');
    fireEvent.click(within(nameHeader).getByRole('button'));
    expect(names()[0]).toContain('Charlie');
  });
});

describe('EmployeesPage · filters, pinyin, batch', () => {
  it('returns from an employee detail to the same virtual table position in the selected scope', async () => {
    const target = emp({ id: 'e-target', name: 'A team employee', is_owner: false });
    const employees = [target, ...Array.from({ length: 36 }, (_, index) => emp({ id: `employee-${index}`, name: `Employee ${index}` }))];
    listRoutes(employees, { '/team/v1/employees/e-target': target });
    const router = at('/team/s1/employees?scope=all');
    const name = await screen.findByText(target.name);
    const table = screen.getByRole('table', { name: 'title' });
    table.scrollTop = 420;
    table.scrollLeft = 96;
    fireEvent.scroll(table);
    fireEvent.click(name);
    expect(router.state.location.pathname).toBe('/team/s1/employees/e-target');
    fireEvent.click(await screen.findByRole('button', { name: 'title' }));

    const returned = await screen.findByRole('table', { name: 'title' });
    expect(router.state.location.search).toBe('?scope=all');
    expect(returned.scrollTop).toBe(420);
    expect(returned.scrollLeft).toBe(96);
  });

  it('owner and model filters are multi-select with counts and move 「我的」 to 「全部」', async () => {
    listRoutes([
      emp({ id: 'e1', name: 'Mine', model: 'gpt-x' }),
      emp({ id: 'e2', name: 'Bobs', owner_id: 'u2', owner_name: 'Bob', is_owner: false, model: 'opus' }),
      emp({ id: 'e3', name: 'Bobs2', owner_id: 'u2', owner_name: 'Bob', is_owner: false, model: 'gpt-x' }),
    ]);
    at('/team/s1/employees');
    await screen.findByText('Mine');
    expect(screen.queryByText('Bobs')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'filter.owner' }));
    // 「我的」里只有自己名下的，所以所有者只列 Alice
    const alice = await screen.findByRole('option', { name: /Alice/ });
    // 所有者和其它选人处一样带头像
    expect(alice.querySelector('[data-avatar]')).toBeTruthy();
    fireEvent.click(alice);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.getByRole('tab', { name: /scope.all/ }).getAttribute('aria-selected')).toBe('true'));
    expect(screen.getByText('Mine')).toBeTruthy();
    expect(screen.queryByText('Bobs')).toBeNull();
    const modelFilter = screen.getByRole('button', { name: 'filter.model' });
    vi.spyOn(modelFilter, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 40, 160, 32));
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1200);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(1000);
    fireEvent.click(modelFilter);
    const opus = await screen.findByRole('option', { name: /opus/ });
    expect(opus.textContent).toContain('1');
    fireEvent.click(opus);
    // Alice 且模型 opus：一个都没有
    expect(screen.getByText('noMatches.filtered')).toBeTruthy();
    fireEvent.click(await screen.findByRole('option', { name: /gpt-x/ }));
    expect(screen.getByText('Mine')).toBeTruthy();
    // 回到「我的」清空筛选
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    fireEvent.click(await screen.findByRole('tab', { name: /scope.mine/ }));
    fireEvent.click(screen.getByRole('tab', { name: /scope.all/ }));
    expect(screen.getByText('Bobs')).toBeTruthy();
  });

  it('owner filter button counts the picked owners, the owner row shows its count, and 「引擎」 lists 「全部引擎」 first', async () => {
    listRoutes([
      emp({ id: 'e1', name: 'Mine' }),
      emp({ id: 'e2', name: 'Bobs', owner_id: 'u2', owner_name: 'Bob', is_owner: false }),
    ]);
    at('/team/s1/employees');
    await screen.findByText('Mine');
    fireEvent.click(screen.getByRole('button', { name: 'filter.owner' }));
    const alice = await screen.findByRole('option', { name: /Alice/ });
    expect(alice.textContent).toMatch(/1$/);
    fireEvent.click(alice);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'filter.owner' }).textContent).toMatch(/1/));

    fireEvent.click(screen.getByRole('button', { name: 'filter.engine' }));
    const engines = await screen.findByRole('listbox', { name: 'filter.engine' });
    expect(engines.querySelector('[role="option"]')?.textContent).toContain('filter.anyEngine');
  });

  it('search matches pinyin initials and full pinyin of names', async () => {
    listRoutes([emp({ id: 'e1', name: '代码审查员' }), emp({ id: 'e2', name: '测试员' })]);
    at('/team/s1/employees');
    await screen.findByText('代码审查员');
    fireEvent.change(screen.getByLabelText('search'), { target: { value: 'dmsc' } });
    expect(screen.getByText('代码审查员')).toBeTruthy();
    expect(screen.queryByText('测试员')).toBeNull();
    fireEvent.change(screen.getByLabelText('search'), { target: { value: 'ceshi' } });
    expect(screen.getByText('测试员')).toBeTruthy();
    expect(screen.queryByText('代码审查员')).toBeNull();
  });

  it('selects rows and archives them in one go after confirming; archived ones restore in bulk', async () => {
    listRoutes([emp({ id: 'e1', name: 'One' }), emp({ id: 'e2', name: 'Two' }), emp({ id: 'e3', name: 'Gone', archived_at: '2026-10-02T00:00:00Z' })]);
    api.post.mockResolvedValue({});
    const titles: string[] = [];
    dialog.confirm = async (o) => {
      titles.push(String((o as { title?: string }).title));
      return true;
    };
    at('/team/s1/employees');
    await screen.findByText('One');
    fireEvent.click(screen.getByRole('checkbox', { name: 'batch.selectAll' }));
    const bar = screen.getByRole('toolbar', { name: 'batch.label' });
    expect(within(bar).getByText('batch.selected')).toBeTruthy();
    expect(within(bar).queryByText('actions.restore')).toBeNull();
    fireEvent.click(within(bar).getByText('actions.archive'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e2/archive'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/archive');
    expect(titles).toEqual(['batch.archiveTitle']);
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'batch.label' })).toBeNull());

    fireEvent.click(screen.getByRole('tab', { name: /scope.archived/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'batch.select' }));
    fireEvent.click(within(screen.getByRole('toolbar', { name: 'batch.label' })).getByText('actions.restore'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e3/restore'));
  });

  it('batch actions are off when a selected employee is not manageable', async () => {
    listRoutes([emp({ id: 'e1', name: 'One' }), emp({ id: 'e2', name: 'Theirs', can_manage: false, is_owner: false })]);
    at('/team/s1/employees');
    await screen.findByText('One');
    fireEvent.click(screen.getByRole('tab', { name: /scope.all/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'batch.selectAll' }));
    const archive = within(screen.getByRole('toolbar', { name: 'batch.label' })).getByText('actions.archive').closest('button') as HTMLButtonElement;
    expect(archive.disabled).toBe(true);
  });
});

describe('EmployeeDetailPage · work tab and starters preview', () => {
  const detailRoutes = (over: Partial<TeamEmployee> = {}) =>
    routes({
      '/team/v1/employees/e1': emp({ id: 'e1', name: 'Reviewer', ...over }),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/employees': [emp({ id: 'e1', name: 'Reviewer' })],
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
      '/team/v1/spaces/s1/skills': [],
    });

  it('「工作」 lists issues assigned to it, or created by it, in a list-only issue view', async () => {
    detailRoutes();
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.work' }));
    expect(JSON.parse(screen.getByTestId('issues-view').textContent ?? '')).toEqual({ fixed: { assignee: ['employee:e1'] }, listOnly: true });
    fireEvent.click(screen.getByRole('tab', { name: 'work.created' }));
    expect(JSON.parse(screen.getByTestId('issues-view').textContent ?? '').fixed).toEqual({ creator: ['employee:e1'] });
  });

  it('页签顺序：「概览」后紧跟「工作」', async () => {
    detailRoutes();
    at('/team/s1/employees/e1');
    await screen.findByRole('tab', { name: 'tabs.work' });
    const tabs = screen.getAllByRole('tab').map((t) => t.textContent?.trim());
    expect(tabs.indexOf('tabs.work')).toBe(1);
    expect(tabs[0]).toBe('tabs.overview');
  });

  it('「工作」 list group "+" opens the create dialog with that group status preset', async () => {
    detailRoutes();
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.work' }));
    const presets = () => screen.queryAllByRole('dialog', { name: 'create-issue' }).filter((d) => d.textContent?.includes('"status":"in_progress"'));
    expect(presets()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'group-plus' }));
    await waitFor(() => expect(presets()).toHaveLength(1));
  });

  it('settings previews the new-chat starters: defaults when none, the written ones once complete', async () => {
    detailRoutes();
    at('/team/s1/employees/e1?tab=settings&focus=starters');
    const preview = await screen.findByRole('group', { name: 'form.startersPreview' });
    expect(within(preview).getByText('starters.capabilities.label')).toBeTruthy();
    // 预览只能看，不能点
    expect(within(preview).queryByRole('button')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /form.starterAdd/ }));
    fireEvent.change(screen.getByLabelText('form.starterLabel'), { target: { value: 'Review PR' } });
    expect(within(preview).getByText('starters.capabilities.label')).toBeTruthy(); // 只写了标题还不算
    fireEvent.change(screen.getByLabelText('form.starterPrompt'), { target: { value: 'Review the open PR' } });
    expect(within(preview).getByText('Review PR')).toBeTruthy();
  });
});
