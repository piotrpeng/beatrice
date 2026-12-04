// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { STATE } from '../../stateColors';
import { teamQueryClient } from '../../query/client';
import { issueListKeys } from '../../query/queries';
const { post, get, patch, del, confirm, confirmRun } = vi.hoisted(() => ({
  post: vi.fn(),
  get: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
  confirm: vi.fn(),
  confirmRun: vi.fn(),
}));
const dndProps = vi.hoisted(() => ({ current: {} as Record<string, (e: unknown) => void> }));
const catalogState = vi.hoisted(() => ({
  employees: [] as TeamEmployeeLite[],
  properties: null as TeamProperty[] | null,
  role: 'owner' as 'owner' | 'member',
}));

// jsdom 里没有拖拽所需的几何：DndContext 换成只收下处理函数的壳，用合成事件驱动
vi.mock('@dnd-kit/core', async (orig) => ({
  ...((await orig()) as object),
  DndContext: ({ children, ...p }: { children: ReactNode } & Record<string, never>) => {
    dndProps.current = p;
    return <>{children}</>;
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, counts?: { updated?: number; unchanged?: number; deleted?: number; skipped?: number }) => {
      if (key === 'batch.outcomeSummary') return `${key}:${counts?.updated}/${counts?.unchanged}/${counts?.skipped}`;
      if (key === 'batch.deletePartial') return `${key}:${counts?.deleted}/${counts?.skipped}`;
      return key;
    },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({
  ...((await orig()) as object),
  teamApi: { post, get, patch, del },
}));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => ({ confirm, confirmThree: confirmRun }),
}));
vi.mock('../../inbox/useInboxList', async (orig) => ({
  ...((await orig()) as object),
  removeDeletedIssuesFromInbox: vi.fn(),
}));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({
    loaded: false,
    statuses: [],
    workflow: null,
    handlerLabel: () => '',
    isAllowed: () => true,
    handlerLabelFor: () => '', handoffFor: () => null,
  }),
}));

const STATUSES = [
  {
    id: '1',
    key: 'todo',
    name: 'Todo',
    category: 'unstarted',
    color: '#999',
    position: 1,
    is_system: true,
    archived_at: null,
  },
  {
    id: '2',
    key: 'in_progress',
    name: 'In Progress',
    category: 'started',
    color: '#f90',
    position: 2,
    is_system: true,
    archived_at: null,
  },
  {
    id: '3',
    key: 'cancelled',
    name: 'Cancelled',
    category: 'closed',
    color: '#999',
    position: 3,
    is_system: true,
    archived_at: null,
  },
];
const PROPS = [
  {
    id: 'p1',
    space_id: 's1',
    name: 'Env',
    type: 'select',
    description: '',
    config: { options: [{ id: 'o1', name: 'prod', color: '#f00' }] },
    position: 1,
    archived_at: null,
  },
];

vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: STATUSES,
    labels: [{ id: 'l1', space_id: 's1', name: 'bug', color: '#f00', description: '' }],
    properties: catalogState.properties ?? PROPS,
    members: [{ user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' }],
    employees: catalogState.employees,
    squads: [],
    projects: [{ id: 'pr1', title: 'Apollo', icon: '' }],
    loaded: true,
    me: { user_id: 'u1', role: catalogState.role, username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: (k: string) => STATUSES.find((s) => s.key === k),
    actorName: (t: string, id: string) => (t === 'member' && id === 'u1' ? 'Alice' : ''),
    actorAvatar: () => undefined,
    squadMemberPreview: () => undefined,
  }),
}));

import { issueQuery } from '../../issues/useIssues';
import { teamTimezone } from '../../timezone';
import { toast } from '@/lib/toast';

import { IssuesView } from '../../issues/IssuesView';
import { latestFailedRun, type TeamEmployeeLite, type TeamIssue, type TeamProperty, type TeamRun } from '../../issues/types';
import { removeDeletedIssuesFromInbox } from '../../inbox/useInboxList';
import { SubIssues } from '../../issues/detail/SubIssues';
import { BatchToolbar } from '../BatchToolbar';
import { DisplayMenu } from '../DisplayMenu';
import { FilterChipsBar, RunsChip, WorkingToggle } from '../FilterExtras';
import { ganttBars, ticks, dayNumber } from '../IssueGanttView';
import { buildLanes, IssueSwimlaneView, mergeLaneOrder } from '../IssueSwimlaneView';
import { descriptionPreview, groupColumns, IssueBoardView, IssueListView } from '../../issues/IssueViews';
import { hierarchyRows, IssueTableView, moveColumn, selectionRange, tableGroups } from '../IssueTableView';
import {
  activeDimensions,
  clearDimension,
  configToFilters,
  DEFAULT_CONFIG,
  manualIgnored,
  normalizeConfig,
  sameConfig,
  sortForColumn,
} from '../viewConfig';

// jsdom 没有布局，真 Virtuoso 只画前几条；窗口化另在 virtualWindow.test.tsx 测
vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));

/** radix 下拉在 pointerdown 时打开 */
function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
}

function issue(id: string, extra: Partial<TeamIssue> = {}): TeamIssue {
  return {
    id,
    space_id: 's1',
    number: 1,
    identifier: `S-${id}`,
    title: `title ${id}`,
    description: '',
    status: 'todo',
    status_category: 'unstarted',
    status_name: 'todo',
    priority: 'none',
    assignee_type: null,
    assignee_id: null,
    creator_type: 'member',
    creator_id: 'u1',
    parent_id: null,
    stage: null,
    project_id: null,
    position: 0,
    start_date: null,
    due_date: null,
    properties: {},
    labels: [],
    revision: 1,
    last_activity_at: '',
    created_at: '2026-01-02T00:00:00Z',
    updated_at: '',
    ...extra,
  };
}

/** 照服务端按组分页（看板 / 列表）：`hidden_status` 里的状态只计数、不返回；每组条数按全量 */
function serveGrouped(list: TeamIssue[]) {
  get.mockImplementation(async (path: string) => {
    const params = new URLSearchParams(String(path).split('?')[1] ?? '');
    const hidden = params.get('hidden_status')?.split(',') ?? [];
    const shown = list.filter((i) => !hidden.includes(i.status));
    if (!params.get('group_by')) return { issues: list, total: list.length };
    const totals = new Map<string, number>();
    for (const i of shown) totals.set(i.status, (totals.get(i.status) ?? 0) + 1);
    return {
      issues: shown,
      total: shown.length,
      groups: [...totals].map(([key, total]) => ({ key, total })),
      hidden_total: list.length - shown.length,
      hidden_statuses: [...new Set(list.filter((i) => hidden.includes(i.status)).map((i) => i.status))],
    };
  });
}

beforeEach(() => {
  teamQueryClient.clear();
  for (const m of [post, get, patch, del, confirm, confirmRun]) m.mockReset();
  vi.mocked(removeDeletedIssuesFromInbox).mockClear();
  for (const m of [toast.success, toast.warning, toast.error]) vi.mocked(m).mockClear();
  catalogState.role = 'owner';
  catalogState.employees = [];
  catalogState.properties = null;
  get.mockResolvedValue({ issues: [], total: 0 });
  localStorage.clear();
});
afterEach(cleanup);

it('queries all matching subtasks and assignee types when opened from a project distribution', async () => {
  const key = 'team.issues.view.s1.project.p1';
  const saved = JSON.stringify({ show_sub_issues: false, tab: 'employees', filters: { priority: ['urgent'] } });
  localStorage.setItem(key, saved);
  render(<MemoryRouter><IssuesView spaceId="s1" storageKey={key}
    fixed={{ project: ['p1'], status_category: ['unstarted', 'started', 'done'] }}
    transientFilters={{ label: ['none'], archived: true }} /></MemoryRouter>);
  await waitFor(() => {
    const url = get.mock.calls.map(([path]) => String(path)).find((path) => path.includes('/issues?') && path.includes('label=none'));
    expect(url).toBeDefined();
    const params = new URL(url!, 'https://example.invalid').searchParams;
    expect(params.get('project')).toBe('p1');
    expect(params.get('archived')).toBe('include');
    expect(params.has('assignee_types')).toBe(false);
    expect(params.has('parent_id')).toBe(false);
    expect(params.has('priority')).toBe(false);
  });
  expect(localStorage.getItem(key)).toBe(saved);
});

describe('viewConfig', () => {
  it('「在工作」是视图里的一项筛选：查询带 working=true，配置照存照读', () => {
    const c = normalizeConfig({ filters: { working: true } });
    expect(configToFilters(c).working).toBe(true);
    expect(configToFilters(normalizeConfig({})).working).toBeUndefined();
    expect(sameConfig(c, normalizeConfig({ filters: { working: true } }))).toBe(true);
    expect(sameConfig(c, normalizeConfig({}))).toBe(false);
  });

  it('normalizes legacy and partial configs', () => {
    expect(normalizeConfig({ mode: 'bogus', columns: ['status', 'title'] }).mode).toBe('list');
    expect(normalizeConfig({ columns: ['status', 'title'] }).columns).toEqual(['title', 'status']);
    expect(normalizeConfig({}).hidden_statuses).toEqual(['cancelled']);
    // 「折叠空列」没设过就不写进配置，由页面给默认值
    expect('collapse_empty' in normalizeConfig({})).toBe(false);
    expect(normalizeConfig({ collapse_empty: false }).collapse_empty).toBe(false);
    expect(normalizeConfig({ card: { labels: true } }).card).toMatchObject({
      labels: true,
      priority: true,
    });
    // 旧版存下的「项目」默认开着：按新默认关掉；新版存的照用户选的
    expect(normalizeConfig({ card: { project: true } }).card.project).toBe(false);
    expect(normalizeConfig({ card: { project: true }, card_version: 2 }).card.project).toBe(true);
    // 照 Multica 描述摘要默认不显示：版本 3 以前存的「描述」开着是当时的默认值，关掉；版本 4 存的开着就是用户开的
    expect(normalizeConfig({}).card.description).toBe(false);
    expect(normalizeConfig({ card: { description: true }, card_version: 3 }).card.description).toBe(false);
    expect(normalizeConfig({ card: { description: true }, card_version: 4 }).card.description).toBe(true);
  });

  it('turns the config into list query filters', () => {
    const f = configToFilters({
      ...DEFAULT_CONFIG,
      tab: 'employees',
      show_sub_issues: false,
      filters: { status: ['todo'], date: { field: 'updated', from: '2026-01-01' } },
    });
    expect(f).toMatchObject({
      status: ['todo'],
      assignee_types: ['employee', 'squad'],
      parent_id: 'none',
      updated_from: '2026-01-01',
    });
    expect(f).not.toHaveProperty('updated_to');
  });

  it('lists and clears filter dimensions one by one', () => {
    const filters = {
      status: ['todo'],
      priority: [],
      property: { p1: ['o1'] },
      date: { field: 'created' as const, to: '2026-02-01' },
    };
    expect(activeDimensions(filters)).toEqual(['status', 'property:p1', 'date']);
    expect(activeDimensions(clearDimension(filters, 'property:p1'))).toEqual(['status', 'date']);
    expect(clearDimension(filters, 'date').date).toBeNull();
  });

  it('treats subscribed-by-me as a filter dimension that the query and the chips both see', () => {
    const f = configToFilters({ ...DEFAULT_CONFIG, filters: { subscribed: true } });
    expect(f).toMatchObject({ subscribed: true });
    expect(activeDimensions({ subscribed: true })).toEqual(['subscribed']);
    expect(activeDimensions(clearDimension({ subscribed: true }, 'subscribed'))).toEqual([]);
    expect(configToFilters({ ...DEFAULT_CONFIG }).subscribed).toBeUndefined();
  });

  it('filters by project status like any other dimension', () => {
    const filters = { project_status: ['in_progress'] };
    expect(activeDimensions(filters)).toEqual(['project_status']);
    expect(activeDimensions(clearDimension(filters, 'project_status'))).toEqual([]);
    expect(configToFilters({ ...DEFAULT_CONFIG, filters })).toMatchObject({ project_status: ['in_progress'] });
  });

  it('header sort toggles direction on the same column and starts dates descending', () => {
    expect(sortForColumn({ ...DEFAULT_CONFIG, sort: 'title', direction: 'asc' }, 'title')).toEqual({
      sort: 'title',
      direction: 'desc',
    });
    expect(sortForColumn(DEFAULT_CONFIG, 'created_at')).toEqual({
      sort: 'created_at',
      direction: 'desc',
    });
    expect(sortForColumn(DEFAULT_CONFIG, 'property:p1')).toEqual({
      sort: 'property:p1',
      direction: 'asc',
    });
    expect(sortForColumn(DEFAULT_CONFIG, 'labels')).toBeNull();
  });

  it('issueQuery repeats property filters and passes date / working', () => {
    const q = issueQuery({
      property: { p1: ['o1', '__none__'] },
      created_from: '2026-01-01',
      working: true,
    });
    expect(q).toContain('property=p1%3Ao1');
    expect(q).toContain('property=p1%3A__none__');
    expect(q).toContain('created_from=2026-01-01');
    expect(q).toContain('working=true');
    // 日期是本地的那一天：带上时区，服务端按它换成 UTC 再比；没有日期筛选就不带
    expect(q).toContain(`tz=${encodeURIComponent(teamTimezone())}`);
    expect(issueQuery({ working: true })).not.toContain('tz=');
  });

  it('issueQuery sends operator members as property_op', () => {
    const q = issueQuery({ property: { p2: [{ op: 'gt', value: '3' }, '__none__'] } });
    expect(q).toContain('property_op=p2%3Agt%3A3');
    expect(q).toContain('property=p2%3A__none__');
  });

  it('keeps grouping and sort apart: a non-status grouping sorts by creation time but remembers manual order', () => {
    const grouped = normalizeConfig({ mode: 'list', grouping: 'assignee', sort: 'position' });
    expect(grouped).toMatchObject({ grouping: 'assignee', sort: 'position' });
    expect(configToFilters(grouped)).toMatchObject({ sort: 'created_at', direction: 'desc' });
    expect(manualIgnored(grouped)).toBe(true);
    // 切回按状态分组：还是手动
    const back = { ...grouped, grouping: 'status' as const };
    expect(configToFilters(back)).toMatchObject({ sort: 'position', direction: 'asc' });
    expect(manualIgnored(back)).toBe(false);
    // 表格不看列表 / 看板的分组
    expect(configToFilters({ ...grouped, mode: 'table' })).toMatchObject({ sort: 'position' });
    expect(normalizeConfig({ grouping: 'bogus' }).grouping).toBe('status');
    expect(normalizeConfig({ grouping: 'property:p1' }).grouping).toBe('property:p1');
    expect(normalizeConfig({}).table_hierarchy).toBe(true);
    expect(normalizeConfig({ column_widths: { title: 400, status: 'x' } }).column_widths).toEqual({
      title: 400,
    });
  });
});

describe('grouping helpers', () => {
  const ctx = {
    actorName: (t: string, id: string) => ({ 'member:u1': 'Alice', 'employee:e1': 'Bot', 'member:u2': 'Ann' } as Record<string, string>)[`${t}:${id}`] ?? '',
    projectTitle: (id: string) => ({ pr1: 'Zeta', pr2: 'Apollo' } as Record<string, string>)[id],
    labels: { noAssignee: 'none-a', noProject: 'none-p', noValue: 'none-v' },
  };
  const mixed = [
    issue('a', { assignee_type: 'employee', assignee_id: 'e1', project_id: 'pr1', properties: { p1: 'o1' } }),
    issue('b'),
    issue('c', { assignee_type: 'member', assignee_id: 'u1', project_id: 'pr2', properties: { p1: 'gone' } }),
    issue('d', { assignee_type: 'member', assignee_id: 'u2' }),
  ];

  it('board columns: members, employees, then no assignee; no-project first; select options + no value', () => {
    expect(groupColumns(mixed, 'assignee', { ...ctx, property: undefined }).map((c) => c.name)).toEqual([
      'Alice',
      'Ann',
      'Bot',
      'none-a',
    ]);
    expect(groupColumns(mixed, 'project', { ...ctx, property: undefined }).map((c) => c.name)).toEqual([
      'none-p',
      'Apollo',
      'Zeta',
    ]);
    const cols = groupColumns(mixed, 'property:p1', { ...ctx, property: PROPS[0] as never });
    expect(cols.map((c) => [c.name, mixed.filter(c.has).map((i) => i.id)])).toEqual([
      ['prod', ['a']],
      ['none-v', ['b', 'c', 'd']],
    ]);
    expect(cols[1].patch).toEqual({ properties: { p1: null } });
  });

  it('table groups only list groups that have issues, in Multica order', () => {
    const groups = tableGroups(mixed, 'assignee', {
      ...ctx,
      statuses: STATUSES as never,
      statusLabel: (k: string) => k,
      property: undefined,
    });
    expect(groups.map((g) => [g.label, g.issues.length])).toEqual([
      ['Alice', 1],
      ['Ann', 1],
      ['Bot', 1],
      ['none-a', 1],
    ]);
    const byStatus = tableGroups([issue('x', { status: 'in_progress' }), issue('y')], 'status', {
      ...ctx,
      statuses: STATUSES as never,
      statusLabel: (k: string) => k,
      property: undefined,
    });
    expect(byStatus.map((g) => g.key)).toEqual(['todo', 'in_progress']);
  });

  it('nests children under a parent that is in the result, and collapses', () => {
    const list = [
      issue('kid', { parent_id: 'p' }),
      issue('p'),
      issue('orphan', { parent_id: 'elsewhere' }),
      issue('grand', { parent_id: 'kid' }),
    ];
    expect(hierarchyRows(list, new Set()).map((r) => [r.issue.id, r.depth, r.hasChildren])).toEqual([
      ['p', 0, true],
      ['kid', 1, true],
      ['grand', 2, false],
      ['orphan', 0, false],
    ]);
    expect(hierarchyRows(list, new Set(['p'])).map((r) => r.issue.id)).toEqual(['p', 'orphan']);
  });

  it('moves a column to another column slot but never moves the title', () => {
    expect(moveColumn(['title', 'status', 'priority', 'labels'], 'labels', 'status')).toEqual([
      'title',
      'labels',
      'status',
      'priority',
    ]);
    expect(moveColumn(['title', 'status'], 'status', 'title')).toEqual(['title', 'status']);
  });
});

describe('gantt and swimlanes', () => {
  it('builds bars from start/due, one-day bars for a single date, and keeps undated issues apart', () => {
    const { bars, undated } = ganttBars([
      issue('a', { start_date: '2026-01-01', due_date: '2026-01-05' }),
      issue('b', { due_date: '2026-01-03' }),
      issue('c', { start_date: '2026-01-09', due_date: '2026-01-07' }),
      issue('d'),
    ]);
    expect(bars.map((b) => b.end - b.start)).toEqual([4, 0, 2]);
    expect(undated.map((i) => i.id)).toEqual(['d']);
    const from = dayNumber('2026-01-01');
    expect(ticks(from, from + 13, 'week').map((t) => t.label)).toEqual(['01-05', '01-12']);
    expect(ticks(from, from + 40, 'month').map((t) => t.label)).toEqual(['2026-01', '2026-02']);
  });

  it('groups lanes by assignee with the no-assignee lane last', () => {
    const lanes = buildLanes(
      [
        issue('a'),
        issue('b', { assignee_type: 'member', assignee_id: 'u1' }),
        issue('c', { assignee_type: 'member', assignee_id: 'u1' }),
      ],
      'assignee',
    );
    expect(lanes.map((l) => [l.key, l.issues.length])).toEqual([
      ['member:u1', 2],
      ['none', 1],
    ]);
  });
});

describe('IssueBoardView grouped by assignee', () => {
  it('dropping a card on another assignee column patches the assignee', () => {
    const onPatch = vi.fn();
    const a = issue('a');
    render(
      <IssueBoardView
        issues={[a, issue('b', { assignee_type: 'member', assignee_id: 'u1' })]}
        grouping="assignee"
        onOpen={() => {}}
        onMove={() => {}}
        onPatch={onPatch}
        reorderable={false}
      />,
    );
    act(() => dndProps.current.onDragStart({ active: { id: 'a' } }));
    act(() => dndProps.current.onDragOver({ active: { id: 'a' }, over: { id: 'group:member:u1', data: { current: { groupKey: 'member:u1' } } } }));
    act(() => dndProps.current.onDragEnd({ active: { id: 'a' }, over: { id: 'group:member:u1', data: { current: { groupKey: 'member:u1' } } } }));
    expect(onPatch).toHaveBeenCalledWith(a, { assignee_type: 'member', assignee_id: 'u1' });
  });
});

it.each(['list', 'board'] as const)('shows clickable prerequisites from the %s', async (view) => {
  const onOpen = vi.fn();
  const waiting = issue('waiting', { status: 'blocked', space_id: 's1',
    unblock: { issues: [{ issue_id: 'first', identifier: 'S-11', title: 'Prepare data', status: 'todo' }] } });
  render(<MemoryRouter>
    {view === 'list'
      ? <IssueListView issues={[waiting]} grouping="status" onOpen={onOpen} onMove={() => {}} reorderable={false} />
      : <IssueBoardView issues={[waiting]} grouping="status" onOpen={onOpen} onMove={() => {}} reorderable={false} />}
  </MemoryRouter>);
  fireEvent.mouseOver(screen.getByLabelText('blocked.onIssue'));
  const tooltip = await screen.findByTestId('issue-blocker-hover');
  const link = within(tooltip).getByRole('link', { name: /S-11.*Prepare data/ });
  expect(link.getAttribute('href')).toBe('/team/s1/issues/first');
  fireEvent.click(link);
  expect(onOpen).not.toHaveBeenCalled();
});

describe('IssueListView', () => {
  it('collapses empty groups by default, keeps the full title on hover, and creates in a group', () => {
    const onCreate = vi.fn();
    const long = 'a very long title '.repeat(10).trim();
    const { container } = render(
      <IssueListView
        issues={[issue('a', { title: long, project_id: 'pr1' })]}
        onOpen={() => {}}
        onCreate={onCreate}
        display={{ card: { project: true } }}
      />,
    );
    const toggles = [...container.querySelectorAll('section header button[aria-expanded]')];
    expect(toggles.map((b) => b.getAttribute('aria-expanded'))).toEqual(['true', 'false', 'false']);
    expect(screen.getByTitle(long)).toBeTruthy();
    expect(screen.getByTitle('Apollo')).toBeTruthy();
    fireEvent.click(toggles[1]);
    expect(toggles[1].getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(container.querySelector('section[data-status="in_progress"] [aria-label="group.add"]') as HTMLElement);
    expect(onCreate).toHaveBeenCalledWith({ status: 'in_progress' });
  });

  it('groups by assignee like the board does', () => {
    const { container } = render(
      <IssueListView
        issues={[issue('a'), issue('b', { assignee_type: 'member', assignee_id: 'u1' })]}
        onOpen={() => {}}
        grouping="assignee"
      />,
    );
    expect([...container.querySelectorAll('section[data-group]')].map((el) => el.getAttribute('data-group'))).toEqual([
      'member:u1',
      'none',
    ]);
    // 组标题已经写了是谁，行里不再重复负责人头像
    expect(container.querySelector('[data-issue-id="b"] [title="Alice"]')).toBeNull();
  });

  it('rows show the assignee avatar when not grouped by assignee', () => {
    const { container } = render(
      <IssueListView issues={[issue('b', { assignee_type: 'member', assignee_id: 'u1' })]} onOpen={() => {}} display={{ card: { assignee: true } }} />,
    );
    expect(container.querySelector('[data-issue-id="b"] [title="Alice"]')).not.toBeNull();
  });
});

describe('IssueListView meta columns', () => {
  it('run status, sub-issue progress and due date each take a fixed-width column, empty when the row has none', () => {
    const failed = new Map([['a', { id: 'r1', employee_name: 'Bot', failure_reason: 'timeout' } as TeamRun]]);
    const { container } = render(
      <IssueListView
        issues={[issue('a'), issue('b', { due_date: '2026-11-15', child_progress: { done: 1, total: 4 } } as Partial<TeamIssue>)]}
        onOpen={() => {}}
        display={{ card: { dueDate: true, childProgress: true } }}
        marks={{ failed }}
      />,
    );
    const slot = (id: string) => container.querySelector(`[data-issue-id="${id}"] [data-testid="row-run"]`) as HTMLElement;
    expect(slot('a').className).toContain('w-[104px]');
    expect(slot('a').querySelector('[data-failed-run-tag="r1"]')).not.toBeNull();
    // 没失败的行也留着同宽的空位，后面的进度、日期上下对齐
    expect(slot('b').className).toContain('w-[104px]');
    expect(slot('b').textContent).toBe('');
    const after = (id: string) => [...(slot(id).parentElement?.children ?? [])].slice([...(slot(id).parentElement?.children ?? [])].indexOf(slot(id)) + 1);
    expect(after('a').map((el) => (el as HTMLElement).className.match(/w-\[\d+px\]/)?.[0])).toEqual(['w-[72px]', 'w-[88px]']);
    expect(after('b')[0].textContent).toBe('1/4');
    // 进度条轨道是不透明的底色（列表直接压在壁纸上也看得见），和看板卡片同一个组件
    expect(after('b')[0].innerHTML).toContain('bg-[color-mix(in_srgb,var(--text-primary)_14%,var(--surface-elevated))]');
  });

  it('no run column when nothing in the list runs or failed', () => {
    const { container } = render(<IssueListView issues={[issue('a')]} onOpen={() => {}} />);
    expect(container.querySelector('[data-testid="row-run"]')).toBeNull();
  });
});

describe('WorkingToggle', () => {
  it('greys out with a 0 when nobody works, stays clickable; turns the running orange when someone does, without a breathing dot', () => {
    const onChange = vi.fn();
    const { rerender } = render(<WorkingToggle on={false} onChange={onChange} />);
    const button = screen.getByRole('button');
    expect(button.textContent).toBe('filter.workingIdle');
    expect(button.getAttribute('aria-label')).toContain('filter.workingHint');
    expect(button.innerHTML).toContain('text-[var(--text-tertiary)]');
    fireEvent.click(button);
    expect(onChange).toHaveBeenCalledWith(true);
    rerender(<WorkingToggle on={false} onChange={onChange} employees={[{ id: 'e1', name: 'Bot' }]} />);
    expect(button.textContent).toBe('filter.workingCount');
    expect(button.querySelector('.session-status-breathing')).toBeNull();
    expect(button.innerHTML).toContain(STATE.orange.tint); // 状态六色表的「此刻正在跑」
  });
});

describe('RunsChip', () => {
  const run = (id: string, extra: Partial<TeamRun> = {}) =>
    ({ id, employee_name: 'Bot', failure_reason: 'timeout', error: 'fatal: boom\nmore', ...extra }) as TeamRun;
  const emp = (n: number) => ({ id: `e${n}`, name: `Bot${n}`, type: 'employee' as const, working: true });

  it('groups repeated squad avatars across issues and retains an independent employee', () => {
    const squad = { id: 'squad', name: 'Review', type: 'squad' as const, working: true };
    render(<RunsChip workingRows={[
      { issue: issue('a'), actors: [squad, emp(1)], startedAt: null },
      { issue: issue('b'), actors: [squad], startedAt: null },
    ]} failedRows={[]} working={false} failed={false} onFailed={() => {}} onOpenIssue={() => {}} onOpenRun={() => {}} />);
    const stack = screen.getByTestId('runs-avatars');
    expect(stack.querySelectorAll('[data-avatar="squad"]')).toHaveLength(1);
    expect(stack.querySelectorAll('[data-avatar="employee"]')).toHaveLength(1);
    expect(stack.querySelector('[data-avatar-more]')).toBeNull();
  });

  it('stacks up to 3 working avatars then 「+N」; the popover lists who works on what and what failed, rows open the issue', async () => {
    const onOpenIssue = vi.fn();
    const onOpenRun = vi.fn();
    const onWorking = vi.fn();
    const onFailed = vi.fn();
    const startedAt = new Date(Date.now() - 3 * 60_000).toISOString();
    render(
      <RunsChip
        workingRows={[
          { issue: issue('a'), actors: [emp(1), emp(2)], startedAt },
          { issue: issue('b'), actors: [emp(3), emp(4)], startedAt: null },
        ]}
        failedRows={[{ issue: issue('c'), run: run('r1') }]}
        filtered
        working={false}
        onWorking={onWorking}
        failed={false}
        onFailed={onFailed}
        onOpenIssue={onOpenIssue}
        onOpenRun={onOpenRun}
      />,
    );
    const chip = screen.getByRole('button', { name: 'filter.runsWorking · filter.runsFailed · filter.runsScopeNote' });
    const avatars = chip.querySelector('[data-testid="runs-avatars"]') as HTMLElement;
    expect(avatars.querySelectorAll('[data-avatar="employee"]')).toHaveLength(3);
    expect(avatars.textContent).toBe('+1');
    fireEvent.click(chip);
    const pop = await screen.findByRole('dialog', { name: 'filter.runsTitle' });
    expect(pop.textContent).toContain('filter.runsScopeFiltered');
    const working = pop.querySelectorAll('[data-run-row="working"]');
    expect(working).toHaveLength(2);
    expect(working[0].textContent).toContain('Bot1、Bot2');
    expect(working[0].textContent).toContain('S-a');
    expect(working[0].textContent).toContain('title a');
    expect(working[0].querySelector('[title="filter.runsElapsed"]')).not.toBeNull();
    fireEvent.click(working[1]);
    expect(onOpenIssue).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }));
    const failedRow = pop.querySelector('[data-run-row="failed"]') as HTMLElement;
    expect(failedRow.textContent).toContain('title c');
    // 失败原因：原因码的人话 + 报错里挑出来的那一句
    expect(failedRow.textContent).toContain('failure.timeout：boom');
    fireEvent.click(screen.getByRole('button', { name: 'filter.runsLog' }));
    expect(onOpenRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1' }));
    fireEvent.click(failedRow.querySelector('button') as HTMLElement);
    expect(onOpenIssue).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'c' }));
    // 每段右边「只看这些」切换只看这一类
    const only = screen.getAllByRole('button', { name: 'filter.runsOnly' });
    fireEvent.click(only[0]);
    expect(onWorking).toHaveBeenCalledWith(true);
    fireEvent.click(only[1]);
    expect(onFailed).toHaveBeenCalledWith(true);
  });

  it('nothing running or failed: hidden, unless the working filter is still on (then the greyed 「0」 toggle turns it off); not narrowed: no 「current filter」 note', () => {
    const props = { working: false, onWorking: () => {}, failed: false, onFailed: () => {}, onOpenIssue: () => {}, onOpenRun: () => {} };
    const { rerender } = render(<RunsChip workingRows={[]} failedRows={[]} {...props} />);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<RunsChip workingRows={[]} failedRows={[]} {...props} working />);
    expect(screen.getByRole('button').textContent).toBe('filter.workingIdle');
    rerender(<RunsChip workingRows={[]} failedRows={[]} {...props} />);
    rerender(<RunsChip workingRows={[{ issue: issue('a'), actors: [emp(1)], startedAt: null }]} failedRows={[]} {...props} />);
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe('filter.runsWorking');
    expect(screen.getByRole('button').textContent).not.toContain('filter.runsScopeNote');
  });
});

describe('IssueBoardView cards', () => {
  it('右键删除后无需实时事件即可从看板移除任务', async () => {
    let issues = [issue('a')];
    get.mockImplementation(async () => ({ issues, total: issues.length }));
    confirm.mockResolvedValue(true);
    del.mockImplementation(async () => {
      issues = [];
      return { deleted: true };
    });
    render(<MemoryRouter><IssuesView spaceId="s1" defaultMode="board" /></MemoryRouter>);
    const title = await screen.findByText('title a');
    fireEvent.contextMenu(title, { clientX: 70, clientY: 70 });
    fireEvent.click(await screen.findByText('detail.delete'));
    await waitFor(() => expect(screen.queryByText('title a')).toBeNull());
    expect(del).toHaveBeenCalledWith('/team/v1/issues/a');
  });

  it('shows who works on it with their avatar, the assignee name at the bottom, and the project only when asked', () => {
    const busy = issue('a', { assignee_type: 'member', assignee_id: 'u1', project_id: 'pr1' });
    const props = { onOpen: () => {}, onMove: () => {}, reorderable: false };
    const { rerender } = render(
      <IssueBoardView
        {...props}
        issues={[busy, issue('b', { project_id: 'pr1' })]}
        display={{ card: { assignee: true, project: false } }}
        marks={{ working: new Map([['a', [{ id: 'e-bot', name: 'Bot' }]]]) }}
      />,
    );
    const card = document.querySelector('[data-issue-id="a"]') as HTMLElement;
    const badge = card.querySelector('[data-testid="working-badge"]') as HTMLElement;
    expect(badge.getAttribute('aria-label')).toBe('working.who');
    expect(badge.textContent).toContain('working.badge'); // 扫光文字多一份 aria-hidden 的高光副本
    expect(badge.querySelector('[data-avatar="employee"] img')).not.toBeNull(); // 数字员工显示自己的头像（没设时按名字取头像库里的一张），不是首字母
    expect(badge.className).toContain('warning-accent');
    expect(badge.querySelector('.session-status-breathing')).toBeNull(); // 胶囊里只有头像和扫光字，不再有呼吸点
    expect(card.textContent).toContain('Alice');
    expect(card.textContent).not.toContain('Apollo');
    rerender(
      <IssueBoardView {...props} issues={[busy]} display={{ card: { assignee: true, project: true } }} marks={{ selected: new Set(['a']) }} />,
    );
    expect(card.textContent).toContain('Apollo');
    expect(card.querySelector('[data-testid="working-badge"]')).toBeNull();
    expect(card.getAttribute('data-selected')).toBe('true');
    // 按项目分列时卡片上不再重复项目
    rerender(<IssueBoardView {...props} issues={[busy]} grouping="project" display={{ card: { project: true } }} />);
    expect((document.querySelector('[data-issue-id="a"]') as HTMLElement).textContent).not.toContain('Apollo');
  });

  it('footer is one line: assignee on the left, updated time on the right; dates and sub-issue progress get their own line under the title', () => {
    render(
      <IssueBoardView
        issues={[
          issue('a', {
            assignee_type: 'member',
            assignee_id: 'u1',
            start_date: '2026-11-01',
            due_date: '2026-11-15',
            child_progress: { total: 4, done: 1 },
            updated_at: '2026-01-02T00:00:00Z',
          }),
          issue('b', { assignee_type: 'member', assignee_id: 'u1', updated_at: '2026-01-02T00:00:00Z' }),
        ]}
        onOpen={() => {}}
        onMove={() => {}}
        reorderable={false}
        display={{ card: { assignee: true, startDate: true, dueDate: true, childProgress: true } }}
      />,
    );
    const card = document.querySelector('[data-issue-id="a"]') as HTMLElement;
    const dates = card.querySelector('[data-testid="card-dates"]') as HTMLElement;
    expect(dates.textContent).toContain('2026-11-01');
    expect(dates.textContent).toContain('2026-11-15');
    expect(dates.textContent).toContain('1/4');
    const who = card.querySelector('[data-testid="card-assignee"]') as HTMLElement;
    // 名字放不下 4 个字就折行被裁掉，只剩头像；名字一直在悬停提示里
    expect(who.getAttribute('title')).toBe('Alice');
    expect(who.className).toContain('flex-wrap');
    expect(who.className).toContain('overflow-hidden');
    expect(who.querySelector('.min-w-\\[4em\\]')?.textContent).toBe('Alice');
    // 底栏和负责人同一行的只有更新时间，日期不挤进来
    const footer = who.parentElement as HTMLElement;
    expect(footer.textContent).not.toContain('2026-11-15');
    expect(footer.querySelector('[title="card.updatedAgo"]')).not.toBeNull();
    // 没日期、没子任务的卡片没有那一行
    expect(document.querySelector('[data-issue-id="b"] [data-testid="card-dates"]')).toBeNull();
  });

  it('tints each status column very faintly with its colour (4% light, 2% dark); the count stays neutral', () => {
    render(<IssueBoardView issues={[]} onOpen={() => {}} onMove={() => {}} reorderable={false} />);
    const col = (key: string) => document.querySelector(`section[data-status="${key}"]`) as HTMLElement;
    expect(col('in_progress').style.getPropertyValue('--col-tint')).toBe('#f90');
    expect(col('in_progress').className).toContain('var(--col-tint)_4%,var(--surface-hover-soft)');
    expect(col('in_progress').className).toContain('dark:bg-[color-mix(in_srgb,var(--col-tint)_2%');
    const count = [...col('in_progress').querySelectorAll('header span')].find((e) => e.textContent === '0') as HTMLElement;
    expect(count.style.color).toBe('');
    expect(count.className).toContain('text-[var(--text-tertiary)]');
  });

  it('columns share the width (220–300); off-screen columns get an edge fade and a round 「›」 off the header row, then 「‹」 on the left', () => {
    // 看板 600 宽、列每 400 一列（宽 260）：第一列完整，第二列半露，第三列完全在外面
    const cw = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
    const sw = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(1072);
    let left = 0;
    const sl = vi.spyOn(HTMLElement.prototype, 'scrollLeft', 'get').mockImplementation(() => left);
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const i = [...(this.parentElement?.children ?? [])].indexOf(this);
      const x = this.getAttribute('aria-label') === 'view.board' ? 0 : 12 + i * 400 - left;
      const w = this.getAttribute('aria-label') === 'view.board' ? 600 : 260;
      return { left: x, right: x + w, top: 0, bottom: 0, width: w, height: 0, x, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    try {
      render(<IssueBoardView issues={[]} onOpen={() => {}} onMove={() => {}} reorderable={false} onCreate={() => {}} />);
      const board = screen.getByLabelText('view.board');
      expect((document.querySelector('section[data-status="todo"]') as HTMLElement).className).toContain('min-w-[220px] max-w-[300px] flex-1 basis-0');
      expect(board.className).toContain('[&::-webkit-scrollbar-thumb]:bg-[var(--msg-scrollbar-hover)]');
      // 「›」：圆形 32px、不透明、悬停只加深；不在任何列头里；提示只算完全看不见的那一列
      const more = screen.getByRole('button', { name: 'group.more' });
      expect(more.className).toContain('h-8 w-8');
      expect(more.className).toContain('rounded-full');
      expect(more.className).toContain('top-1/2');
      expect(more.className).toContain('bg-[var(--surface-elevated)]');
      expect(more.className).not.toMatch(/hover:bg-\[var\(--surface-hover\)\]/);
      expect(more.closest('section, header')).toBeNull();
      expect(board.contains(more)).toBe(false);
      expect(screen.queryByRole('button', { name: 'group.scrollLeft' })).toBeNull();
      const scrollTo = vi.fn();
      board.scrollTo = scrollTo as unknown as typeof board.scrollTo;
      // 点一次滚一列：半露的第二列（右缘 672）整个露出到渐隐（88px）以内，不是一下滚到头
      fireEvent.click(more);
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ left: 160, behavior: 'smooth' }));
      // 滚到底：右边的收起，左边出「‹」，点一次往回一列：左边半露的第二列（左缘 -60）整个露出
      left = 472;
      fireEvent.scroll(board);
      expect(screen.queryByRole('button', { name: 'group.more' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'group.scrollRight' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'group.scrollLeft' }));
      expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ left: 324, behavior: 'smooth' }));
      // 只有半露的列：还是有「›」，提示写「向右滚动」
      left = 300;
      fireEvent.scroll(board);
      expect(screen.getByRole('button', { name: 'group.scrollRight' })).toBeTruthy();
    } finally {
      cw.mockRestore();
      sw.mockRestore();
      sl.mockRestore();
      rect.mockRestore();
    }
  });

  it('collapse empty columns: empty ones become a 44px strip that expands on click', () => {
    const cw = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
    try {
      render(<IssueBoardView issues={[issue('a')]} onOpen={() => {}} onMove={() => {}} reorderable={false} collapseEmpty />);
      const strip = document.querySelector('[data-collapsed][data-status="in_progress"]') as HTMLElement;
      expect(strip.style.width).toBe('44px');
      expect(strip.getAttribute('aria-label')).toBe('group.expand');
      expect(strip.textContent).toContain('0');
      expect(document.querySelector('[data-collapsed][data-status="cancelled"]')).not.toBeNull();
      fireEvent.click(strip);
      expect(document.querySelector('section[data-status="in_progress"]')).not.toBeNull();
      expect(document.querySelector('[data-collapsed][data-status="in_progress"]')).toBeNull();
    } finally {
      cw.mockRestore();
    }
  });

  it('an empty board keeps 「todo」 open with 「create your first issue here」', () => {
    const onCreate = vi.fn();
    render(<IssueBoardView issues={[]} onOpen={() => {}} onMove={() => {}} reorderable={false} collapseEmpty firstTask onCreate={onCreate} />);
    const todo = document.querySelector('section[data-status="todo"]') as HTMLElement;
    expect(todo.textContent).toContain('group.firstTask');
    expect(document.querySelector('[data-collapsed][data-status="in_progress"]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'create.button' }));
    expect(onCreate).toHaveBeenCalledWith({ status: 'todo' });
  });

  it('cards: running badge, a description line, 「unassigned」 when nobody owns it, and a red failed tag that opens the run', () => {
    const onOpen = vi.fn();
    const onOpenRun = vi.fn();
    const failed = { id: 'r1', issue_id: 'a', status: 'failed', employee_name: 'Bot', failure_reason: 'timeout' } as unknown as TeamRun;
    render(
      <IssueBoardView
        issues={[
          issue('a', { description: '**先** 看 [@Eve](mention://employee/e1) 的 `日志`\n- 第二行', updated_at: '2026-01-02T00:00:00Z' }),
          issue('b', { updated_at: '2026-01-02T00:00:00Z' }),
        ]}
        onOpen={onOpen}
        onMove={() => {}}
        reorderable={false}
        display={{ card: { assignee: true, description: true } }}
        marks={{ failed: new Map([['a', failed]]), onOpenRun }}
      />,
    );
    const card = document.querySelector('[data-issue-id="a"]') as HTMLElement;
    expect(card.textContent).toContain('先 看 @Eve 的 日志 第二行');
    expect(card.textContent).toContain('card.unassigned');
    expect(card.getAttribute('data-failed')).toBe('true');
    // 失败卡片是整圈淡红边框(b853b1855f 去掉左侧竖条)
    expect(card.className).toContain('border-[color-mix(in_srgb,var(--error-fg)_40%,transparent)]');
    // 运行失败时底部不再写「x 分钟前更新」
    expect(card.textContent).not.toContain('card.updatedAgo');
    const tag = card.querySelector('[data-failed-run-tag="r1"]') as HTMLElement;
    expect(tag.textContent).toBe('failedTag');
    expect(tag.getAttribute('title')).toBe('failedBanner');
    fireEvent.click(tag);
    expect(onOpenRun).toHaveBeenCalledWith(failed);
    expect(onOpen).not.toHaveBeenCalled();
    const other = document.querySelector('[data-issue-id="b"]') as HTMLElement;
    expect(other.querySelector('[data-failed-run-tag]')).toBeNull();
    // 更新时间只写短格式，「x 更新」放在悬停提示里，给负责人名留出宽度
    expect(other.textContent).not.toContain('card.updatedAgo');
    expect(other.querySelector('[title="card.updatedAgo"]')).not.toBeNull();
  });

  it('keeps empty columns with "+" and hides a status column from its menu', () => {
    const onCreate = vi.fn();
    render(<IssueBoardView issues={[]} onOpen={() => {}} onMove={() => {}} reorderable={false} onCreate={onCreate} onHideStatus={() => {}} />);
    expect(document.querySelectorAll('section[data-status]').length).toBe(3);
    fireEvent.click(document.querySelector('section[data-status="todo"] [aria-label="group.add"]') as HTMLElement);
    expect(onCreate).toHaveBeenCalledWith({ status: 'todo' });
  });
});

describe('IssueTableView', () => {
  it('sorts from the header, selects rows, and renders custom property values', () => {
    const onConfig = vi.fn();
    const onSelect = vi.fn();
    render(
      <IssueTableView
        issues={[issue('a', { properties: { p1: 'o1' }, child_progress: { total: 2, done: 1 } })]}
        config={{
          ...DEFAULT_CONFIG,
          columns: ['title', 'status', 'child_progress', 'property:p1'],
        }}
        onConfig={onConfig}
        onOpen={() => {}}
        onEdit={() => {}}
        selected={new Set()}
        onSelect={onSelect}
      />,
    );
    fireEvent.click(screen.getByText('column.title'));
    expect(onConfig).toHaveBeenCalledWith({ sort: 'title', direction: 'asc' });
    expect(screen.getByText('prod')).toBeTruthy();
    expect(screen.getByText('1/2')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('selectIssue'));
    expect(onSelect).toHaveBeenCalledWith(['a'], true);
  });

  it('drags a header edge to resize and a header onto another to reorder', () => {
    const onConfig = vi.fn();
    render(
      <IssueTableView
        issues={[issue('a')]}
        config={{ ...DEFAULT_CONFIG, columns: ['title', 'status', 'priority'] }}
        onConfig={onConfig}
        onOpen={() => {}}
        onEdit={() => {}}
        selected={new Set()}
        onSelect={() => {}}
      />,
    );
    const handle = screen.getAllByRole('separator')[1];
    fireEvent.pointerDown(handle, { clientX: 100 });
    fireEvent.pointerMove(window, { clientX: 140 });
    fireEvent.pointerUp(window);
    expect(onConfig).toHaveBeenCalledWith({ column_widths: { status: 190 } });
    const dataTransfer = { setData: () => {}, effectAllowed: '' };
    const priority = document.querySelector('[data-column="priority"]') as HTMLElement;
    const status = document.querySelector('[data-column="status"]') as HTMLElement;
    fireEvent.dragStart(priority, { dataTransfer });
    fireEvent.dragOver(status, { dataTransfer });
    fireEvent.drop(status, { dataTransfer });
    expect(onConfig).toHaveBeenCalledWith({ columns: ['title', 'priority', 'status'] });
  });

  it('resizing a column redraws once per frame and still saves the last width on release', () => {
    const onConfig = vi.fn();
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => frames.push(cb));
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    try {
      render(
        <IssueTableView
          issues={[issue('a')]}
          config={{ ...DEFAULT_CONFIG, columns: ['title', 'status', 'priority'] }}
          onConfig={onConfig}
          onOpen={() => {}}
          onEdit={() => {}}
          selected={new Set()}
          onSelect={() => {}}
        />,
      );
      fireEvent.pointerDown(screen.getAllByRole('separator')[1], { clientX: 100 });
      for (const x of [110, 120, 130, 140]) fireEvent.pointerMove(window, { clientX: x });
      expect(raf).toHaveBeenCalledTimes(1);
      fireEvent.pointerUp(window);
      expect(cancel).toHaveBeenCalled();
      expect(onConfig).toHaveBeenCalledWith({ column_widths: { status: 190 } });
    } finally {
      raf.mockRestore();
      cancel.mockRestore();
    }
  });

  it('keeps the checkbox and title columns stuck on the left; off-screen columns get the board\'s fade and 「›」', () => {
    const cw = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(500);
    const sw = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(900);
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const col = this.getAttribute('data-column');
      const x = col === 'due_date' ? 700 : col === 'assignee' ? 450 : 0;
      return { left: x, right: x + (col ? 150 : 500), top: 0, bottom: 0, width: 150, height: 0, x, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    try {
      render(
        <IssueTableView
          issues={[issue('a')]}
          config={{ ...DEFAULT_CONFIG, columns: ['title', 'status', 'assignee', 'due_date'] }}
          onConfig={() => {}}
          onOpen={() => {}}
          onEdit={() => {}}
          selected={new Set(['a'])}
          onSelect={() => {}}
        />,
      );
      const title = document.querySelector('th[data-column="title"]') as HTMLElement;
      expect(title.className).toContain('sticky');
      expect(title.className).toContain('left-8');
      expect(title.getAttribute('draggable')).toBe('false');
      expect((document.querySelector('th[data-column="status"]') as HTMLElement).className).not.toContain('sticky');
      const row = document.querySelector('tr[data-issue-id="a"]') as HTMLElement;
      expect(row.className).toContain('[--row-bg:var(--chat-input-chip-bg)]');
      expect((row.children[0] as HTMLElement).className).toContain('sticky');
      expect((row.children[1] as HTMLElement).className).toContain('sticky');
      // 固定格子的悬停 / 选中色用内阴影叠（开壁纸时全局样式会换掉 background-image），和同一行别的格子一样
      expect((row.children[1] as HTMLElement).className).toContain('[box-shadow:inset_0_0_0_9999px_var(--row-bg)]');
      // 只有完全看不见的「截止日期」算进提示；左边不出「‹」（标题列固定着）
      const more = screen.getByRole('button', { name: 'group.more' });
      expect(more.className).toContain('rounded-full');
      expect(screen.queryByRole('button', { name: 'group.scrollLeft' })).toBeNull();
    } finally {
      cw.mockRestore();
      sw.mockRestore();
      rect.mockRestore();
    }
  });

  it('narrow windows shrink the title column to 240', () => {
    const mm = vi.spyOn(window, 'matchMedia').mockImplementation(
      (q: string) => ({ matches: q.includes('1099'), addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList,
    );
    try {
      render(
        <IssueTableView
          issues={[issue('a')]}
          config={{ ...DEFAULT_CONFIG, columns: ['title', 'status'] }}
          onConfig={() => {}}
          onOpen={() => {}}
          onEdit={() => {}}
          selected={new Set()}
          onSelect={() => {}}
        />,
      );
      expect((document.querySelectorAll('colgroup col')[1] as HTMLElement).style.width).toBe('240px');
    } finally {
      mm.mockRestore();
    }
  });

  it('narrow windows squeeze status and priority to 96 unless the user resized them', () => {
    const mm = vi.spyOn(window, 'matchMedia').mockImplementation(
      (q: string) => ({ matches: q.includes('1099'), addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList,
    );
    try {
      render(
        <IssueTableView
          issues={[issue('a')]}
          config={{ ...DEFAULT_CONFIG, columns: ['title', 'status', 'priority', 'assignee'], column_widths: { priority: 200 } }}
          onConfig={() => {}}
          onOpen={() => {}}
          onEdit={() => {}}
          selected={new Set()}
          onSelect={() => {}}
        />,
      );
      const widths = [...document.querySelectorAll('colgroup col')].map((c) => (c as HTMLElement).style.width);
      expect(widths.slice(1, 5)).toEqual(['240px', '96px', '200px', '180px']);
    } finally {
      mm.mockRestore();
    }
  });

  it('groups rows and indents sub-issues, both collapsible', () => {
    render(
      <IssueTableView
        issues={[issue('p'), issue('kid', { parent_id: 'p' }), issue('x', { status: 'in_progress' })]}
        config={{ ...DEFAULT_CONFIG, table_grouping: 'status' }}
        onConfig={() => {}}
        onOpen={() => {}}
        onEdit={() => {}}
        selected={new Set()}
        onSelect={() => {}}
      />,
    );
    const rows = () => [...document.querySelectorAll('tbody tr')].map((r) =>
      r.getAttribute('data-group') ? `group:${r.getAttribute('data-group')}` : `${r.getAttribute('data-issue-id')}@${r.getAttribute('data-depth')}`,
    );
    expect(rows()).toEqual(['group:todo', 'p@0', 'kid@1', 'group:in_progress', 'x@0']);
    fireEvent.click(screen.getByLabelText('table.toggleChildren'));
    expect(rows()).toEqual(['group:todo', 'p@0', 'group:in_progress', 'x@0']);
    fireEvent.click(document.querySelector('[data-group="todo"] button') as HTMLElement);
    expect(rows()).toEqual(['group:todo', 'group:in_progress', 'x@0']);
  });
});

describe('IssueTableView in-place editing', () => {
  const base = {
    config: { ...DEFAULT_CONFIG, columns: ['title', 'labels', 'project', 'due_date', 'property:p1'] as typeof DEFAULT_CONFIG.columns },
    onConfig: () => {},
    selected: new Set<string>(),
    onSelect: () => {},
  };
  const rowOf = (id: string) => document.querySelector(`tr[data-issue-id="${id}"]`) as HTMLElement;

  it('clicking the row opens the issue, but controls inside the row and popover clicks do not', () => {
    const onOpen = vi.fn();
    render(<IssueTableView {...base} issues={[issue('a', { labels: [] })]} onOpen={onOpen} onEdit={() => {}} />);
    fireEvent.click(rowOf('a').querySelectorAll('td')[1]);
    expect(onOpen).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText('selectIssue'));
    fireEvent.click(screen.getByLabelText('column.labels'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    // 弹层是 portal：里面的点击沿 React 树冒泡到行，也不能算点了这一行
    fireEvent.click(screen.getByRole('dialog').querySelector('[role="option"]') ?? screen.getByRole('dialog'));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('edits labels, project, due date and a property from the cell', () => {
    const onEdit = vi.fn();
    const target = issue('a', { due_date: '2026-03-01' });
    render(<IssueTableView {...base} issues={[target]} onOpen={() => {}} onEdit={onEdit} />);
    fireEvent.click(screen.getByLabelText('column.labels'));
    fireEvent.click(screen.getByText('bug'));
    expect(onEdit).toHaveBeenLastCalledWith(target, { label_ids: ['l1'] });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    fireEvent.click(screen.getByLabelText('column.project'));
    fireEvent.click(screen.getByText('Apollo'));
    expect(onEdit).toHaveBeenLastCalledWith(target, { project_id: 'pr1' });
    fireEvent.click(screen.getByText('2026-03-01').closest('button')!);
    fireEvent.click(document.querySelector('[data-date-empty]')!);
    expect(onEdit).toHaveBeenLastCalledWith(target, { due_date: null });
  });

  it('renames in place: Enter and blur save, Esc and an unchanged or empty title do not', () => {
    const onEdit = vi.fn();
    const target = issue('a');
    render(<IssueTableView {...base} issues={[target]} onOpen={() => {}} onEdit={onEdit} />);
    const edit = (value: string, finish: (el: HTMLElement) => void) => {
      fireEvent.click(screen.getByLabelText('table.rename'));
      const input = screen.getByLabelText('table.rename') as HTMLInputElement;
      fireEvent.change(input, { target: { value } });
      finish(input);
    };
    edit('new', (el) => fireEvent.keyDown(el, { key: 'Enter' }));
    expect(onEdit).toHaveBeenLastCalledWith(target, { title: 'new' });
    edit('other', (el) => fireEvent.blur(el));
    expect(onEdit).toHaveBeenLastCalledWith(target, { title: 'other' });
    onEdit.mockClear();
    edit('dropped', (el) => fireEvent.keyDown(el, { key: 'Escape' }));
    edit('   ', (el) => fireEvent.keyDown(el, { key: 'Enter' }));
    edit(target.title, (el) => fireEvent.keyDown(el, { key: 'Enter' }));
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('「+」beside the title adds a sub-issue under it, carrying the project', () => {
    const onCreate = vi.fn();
    render(<IssueTableView {...base} issues={[issue('a', { project_id: 'pr1' })]} onOpen={() => {}} onEdit={() => {}} onCreate={onCreate} />);
    fireEvent.click(screen.getByLabelText('table.addSubIssue'));
    expect(onCreate).toHaveBeenCalledWith({ parent_id: 'a', project_id: 'pr1' });
  });

  it('a group row folds on click anywhere in it, once', () => {
    render(
      <IssueTableView {...base} issues={[issue('a'), issue('b', { status: 'in_progress' })]} config={{ ...base.config, table_grouping: 'status' }} onOpen={() => {}} onEdit={() => {}} />,
    );
    const group = document.querySelector('[data-group="todo"]') as HTMLElement;
    fireEvent.click(group.querySelector('td') as HTMLElement);
    expect(rowOf('a')).toBeNull();
    fireEvent.click(group.querySelector('button') as HTMLElement);
    expect(rowOf('a')).not.toBeNull();
  });

  it('Shift+click on a checkbox selects the visible range from the last click, skipping folded groups', () => {
    const onSelect = vi.fn();
    const list = [issue('a'), issue('b'), issue('c'), issue('d')];
    render(<IssueTableView {...base} issues={list} onOpen={() => {}} onEdit={() => {}} onSelect={onSelect} />);
    const box = (id: string) => rowOf(id).querySelector('input[type="checkbox"]') as HTMLElement;
    fireEvent.click(box('a'));
    expect(onSelect).toHaveBeenLastCalledWith(['a'], true);
    fireEvent.click(box('c'), { shiftKey: true });
    expect(onSelect).toHaveBeenLastCalledWith(['a', 'b', 'c'], true);
  });
});

describe('selectionRange', () => {
  it('slices between anchor and target in either direction; unknown anchor or target gives null', () => {
    const order = ['a', 'b', 'c', 'd'];
    expect(selectionRange(order, 'b', 'd')).toEqual(['b', 'c', 'd']);
    expect(selectionRange(order, 'd', 'b')).toEqual(['b', 'c', 'd']);
    expect(selectionRange(order, 'b', 'b')).toEqual(['b']);
    expect(selectionRange(order, null, 'b')).toBeNull();
    expect(selectionRange(order, 'x', 'b')).toBeNull();
    expect(selectionRange(order, 'a', 'x')).toBeNull();
  });
});

describe('IssueListView group header', () => {
  it('the group checkbox selects the whole group and shows a half state for a partial pick', () => {
    const onSelect = vi.fn();
    const { rerender, container } = render(
      <IssueListView issues={[issue('a'), issue('b'), issue('c', { status: 'in_progress' })]} onOpen={() => {}} onSelect={onSelect} marks={{ selected: new Set() }} />,
    );
    const box = (status: string) => container.querySelector(`section[data-status="${status}"] header input[type="checkbox"]`) as HTMLInputElement;
    fireEvent.click(box('todo'));
    expect(onSelect).toHaveBeenLastCalledWith(['a', 'b'], true);
    rerender(<IssueListView issues={[issue('a'), issue('b'), issue('c', { status: 'in_progress' })]} onOpen={() => {}} onSelect={onSelect} marks={{ selected: new Set(['a']) }} />);
    expect(box('todo').indeterminate).toBe(true);
    expect(box('todo').checked).toBe(false);
    rerender(<IssueListView issues={[issue('a'), issue('b'), issue('c', { status: 'in_progress' })]} onOpen={() => {}} onSelect={onSelect} marks={{ selected: new Set(['a', 'b']) }} />);
    expect(box('todo').checked).toBe(true);
    fireEvent.click(box('todo'));
    expect(onSelect).toHaveBeenLastCalledWith(['a', 'b'], false);
  });

  it('remembers which groups the user folded or opened under openKey', () => {
    const list = [issue('a')];
    const view = () => render(<IssueListView issues={list} onOpen={() => {}} openKey="k.list_open" />);
    const first = view();
    const toggles = () => [...document.querySelectorAll('section header button[aria-expanded]')].map((b) => b.getAttribute('aria-expanded'));
    expect(toggles()).toEqual(['true', 'false', 'false']);
    fireEvent.click(document.querySelectorAll('section header button[aria-expanded]')[0]);
    fireEvent.click(document.querySelectorAll('section header button[aria-expanded]')[1]);
    expect(toggles()).toEqual(['false', 'true', 'false']);
    first.unmount();
    view();
    expect(toggles()).toEqual(['false', 'true', 'false']);
  });
});

describe('FilterChipsBar', () => {
  it('shows one chip per dimension and clears just that one', () => {
    const onChange = vi.fn();
    render(
      <FilterChipsBar
        filters={{ status: ['todo'], property: { p1: ['o1', '__none__'] } }}
        onChange={onChange}
        working
        onWorking={() => {}}
      />,
    );
    expect(document.querySelector('[data-filter-chip="property:p1"]')?.textContent).toContain(
      'prod, filter.noValue',
    );
    expect(document.querySelector('[data-filter-chip="working"]')).toBeTruthy();
    cleanup();
    render(
      <FilterChipsBar
        filters={{ property: { p1: [{ op: 'gt', value: '3' }] } }}
        onChange={() => {}}
        working={false}
        onWorking={() => {}}
      />,
    );
    expect(document.querySelector('[data-filter-chip="property:p1"]')?.textContent).toContain('> 3');
    cleanup();
    render(
      <FilterChipsBar
        filters={{ status: ['todo'], property: { p1: ['o1', '__none__'] } }}
        onChange={onChange}
        working
        onWorking={() => {}}
      />,
    );
    const clear = document.querySelector('[data-filter-chip="status"] button') as HTMLElement;
    fireEvent.click(clear);
    expect(onChange).toHaveBeenCalledWith({ status: [], property: { p1: ['o1', '__none__'] } });
  });
});

describe('BatchToolbar', () => {
  it('部分任务成功移入项目时，目标项目看板也会刷新', async () => {
    const target = issueListKeys.list('s1', '/team/v1/spaces/s1/issues?project=pr1&group_by=status');
    teamQueryClient.setQueryData(target, []);
    post.mockResolvedValue({ updated: 1, unchanged: 0, results: [
      { issue_id: 'a', outcome: 'updated' },
      { issue_id: 'b', outcome: 'skipped', message: 'Unable to move this issue' },
    ] });
    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} onClear={() => {}} onDone={() => {}} />);
    fireEvent.click(screen.getByText('field.project'));
    fireEvent.click(await screen.findByRole('option', { name: 'Apollo' }));
    await waitFor(() => expect(teamQueryClient.getQueryState(target)?.isInvalidated).toBe(true));
    expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues/batch', {
      issue_ids: ['a', 'b'], fields: { project_id: 'pr1' },
    });
  });

  async function deleteItem() {
    openMenu(screen.getByRole('button', { name: 'detail.more' }));
    return screen.findByRole('menuitem', { name: 'batch.delete' });
  }

  async function changePriority() {
    fireEvent.click(screen.getByText('batch.priority'));
    fireEvent.click(await screen.findByRole('option', { name: 'priority.high' }));
  }

  async function assignEmployee() {
    fireEvent.click(screen.getByText('batch.assignee'));
    fireEvent.click(await screen.findByRole('option', { name: 'Eve' }));
  }

  function offerEmployee() {
    catalogState.employees = [{ id: 'emp1', name: 'Eve', owner_id: 'u1', avatar: '', archived_at: null, can_invoke: true }];
  }

  it('confirms before deleting and sends one batch-delete', async () => {
    let approve: (confirmed: boolean) => void = () => {};
    confirm.mockReturnValue(new Promise<boolean>((resolve) => { approve = resolve; }));
    post.mockResolvedValue({ deleted: 2, results: [
      { issue_id: 'a', outcome: 'deleted' },
      { issue_id: 'b', outcome: 'deleted' },
    ] });
    const onDone = vi.fn();
    const onClear = vi.fn();
    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} onClear={onClear} onDone={onDone} />);
    fireEvent.click(await deleteItem());
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ confirmText: 'batch.delete', confirmVariant: 'destructive' }));
    expect(post).not.toHaveBeenCalled();
    await act(async () => approve(true));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues/batch-delete', {
        issue_ids: ['a', 'b'],
      }),
    );
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(removeDeletedIssuesFromInbox).toHaveBeenCalledWith('s1', ['a', 'b']);
    expect(onClear).toHaveBeenCalled();
    expect(onDone).toHaveBeenCalled();
  });

  it('treats unchanged rows as applied and only clears the selection when asked (Multica #9449)', async () => {
    post.mockResolvedValue({ updated: 1, unchanged: 1, results: [
      { issue_id: 'a', outcome: 'updated' },
      { issue_id: 'b', outcome: 'unchanged' },
    ] });
    const onClear = vi.fn();
    const { unmount } = render(<BatchToolbar spaceId="s1" selected={['a', 'b']} onClear={onClear} onDone={() => {}} />);
    await changePriority();
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(onClear).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'batch.results' })).toBeNull();
    unmount();

    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} clearSelectionOnApply onClear={onClear} onDone={() => {}} />);
    await changePriority();
    await waitFor(() => expect(onClear).toHaveBeenCalledTimes(1));
  });

  it('shows why writes and dispatch were skipped, keeping only the failed edits selectable for retry', async () => {
    offerEmployee();
    confirmRun.mockResolvedValue('confirm');
    post.mockResolvedValue({ updated: 1, unchanged: 1, results: [
      { issue_id: 'a', outcome: 'updated', trigger_outcomes: [
        { target_type: 'employee', target_id: 'emp1', status: 'deferred', reason_code: 'issue_in_backlog' },
      ] },
      { issue_id: 'b', outcome: 'unchanged' },
      { issue_id: 'c', outcome: 'skipped', message: 'This assignee cannot work on this issue' },
    ] });
    const onClear = vi.fn();
    const onSelectSkipped = vi.fn();
    const rows = [issue('a', { status: 'backlog' }), issue('b'), issue('c')];
    render(<BatchToolbar spaceId="s1" selected={['a', 'b', 'c']} issues={rows} clearSelectionOnApply
      onClear={onClear} onSelectSkipped={onSelectSkipped} onDone={() => {}} />);
    await assignEmployee();
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('batch.outcomeSummary:1/1/1'));
    expect(confirmRun).toHaveBeenCalledTimes(1);
    expect(onClear).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'batch.results' }));
    expect(await screen.findByText('batch.outcomeSummary:1/1/1')).toBeTruthy();
    const reason = await screen.findByText('outcome.reason.issue_in_backlog');
    expect(reason.closest('li')?.textContent).toContain('S-a');
    expect(screen.getByText('This assignee cannot work on this issue').closest('li')?.textContent).toContain('S-c');
    expect(screen.queryByText('S-b')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'batch.selectSkipped' }));
    expect(onSelectSkipped).toHaveBeenCalledWith(['c']);
  });

  it('offers common fields directly and puts the remaining edits and delete under more', async () => {
    render(<BatchToolbar spaceId="s1" selected={['a']} onClear={() => {}} onDone={() => {}} />);
    const bar = within(screen.getByRole('toolbar'));
    for (const field of ['batch.status', 'batch.priority', 'batch.assignee', 'field.labels', 'field.project', 'field.dueDate']) {
      expect(bar.getByText(field)).toBeTruthy();
    }
    expect(bar.queryByText('batch.delete')).toBeNull();
    expect(await deleteItem()).toBeTruthy();
    for (const action of ['field.startDate', 'menu.setParent', 'batch.customProperties', 'image.copyLink']) {
      expect(screen.getByRole('menuitem', { name: action })).toBeTruthy();
    }
  });

  it('performs no writes when deletion is cancelled', async () => {
    confirm.mockResolvedValue(false);
    const onClear = vi.fn();
    render(<BatchToolbar spaceId="s1" selected={['a']} onClear={onClear} onDone={() => {}} />);
    fireEvent.click(await deleteItem());
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(post).not.toHaveBeenCalled();
    expect(removeDeletedIssuesFromInbox).not.toHaveBeenCalled();
    expect(onClear).not.toHaveBeenCalled();
  });

  it('disables batch deletion for members who cannot delete every selected issue', async () => {
    catalogState.role = 'member';
    const rows = [issue('a'), issue('b', { creator_id: 'u2' })];
    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} issues={rows} onClear={() => {}} onDone={() => {}} />);
    const menuItem = await deleteItem();
    expect(menuItem.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(menuItem);
    expect(confirm).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('reports partial deletion and removes only successfully deleted issues from the inbox', async () => {
    confirm.mockResolvedValue(true);
    post.mockResolvedValue({ deleted: 1, results: [
      { issue_id: 'a', outcome: 'deleted' },
      { issue_id: 'b', outcome: 'skipped', message: 'Issue is unavailable' },
    ] });
    const onClear = vi.fn();
    const onSelectSkipped = vi.fn();
    const toolbar = (selected: string[]) => <BatchToolbar spaceId="s1" selected={selected} onClear={onClear}
      onSelectSkipped={onSelectSkipped} onDone={() => {}} />;
    const { rerender } = render(toolbar(['a', 'b']));
    fireEvent.click(await deleteItem());
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('batch.deletePartial:1/1'));
    expect(removeDeletedIssuesFromInbox).toHaveBeenCalledWith('s1', ['a']);
    expect(onClear).not.toHaveBeenCalled();
    rerender(toolbar(['b']));
    fireEvent.click(screen.getByRole('button', { name: 'batch.results' }));
    expect(await screen.findByText('Issue is unavailable')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'batch.selectSkipped' }));
    expect(onSelectSkipped).toHaveBeenCalledWith(['b']);
  });

  it('assigns an all-backlog selection directly and keeps the reason in the result', async () => {
    offerEmployee();
    post.mockResolvedValue({ updated: 2, unchanged: 0, results: ['a', 'b'].map((issue_id) => ({
      issue_id, outcome: 'updated', trigger_outcomes: [
        { target_type: 'employee', target_id: 'emp1', status: 'deferred', reason_code: 'issue_in_backlog' },
      ],
    })) });
    const rows = [issue('a', { status: 'backlog' }), issue('b', { status: 'backlog' })];
    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} issues={rows} onClear={() => {}} onDone={() => {}} />);
    await assignEmployee();
    expect(confirmRun).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues/batch', {
      issue_ids: ['a', 'b'], fields: { assignee_type: 'employee', assignee_id: 'emp1' },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'batch.results' }));
    expect(await screen.findAllByText('outcome.reason.issue_in_backlog')).toHaveLength(2);
  });

  it('lets the user suppress dispatch before assigning a mixed selection', async () => {
    offerEmployee();
    confirmRun.mockResolvedValue('tertiary');
    post.mockResolvedValue({ updated: 2, unchanged: 0, results: ['a', 'b'].map((issue_id) => ({
      issue_id, outcome: 'updated', trigger_outcomes: [
        { target_type: 'employee', target_id: 'emp1', status: 'deferred', reason_code: 'run_suppressed' },
      ],
    })) });
    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} issues={[issue('a', { status: 'backlog' }), issue('b')]}
      onClear={() => {}} onDone={() => {}} />);
    await assignEmployee();
    expect(confirmRun).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues/batch', {
      issue_ids: ['a', 'b'], fields: { assignee_type: 'employee', assignee_id: 'emp1' }, suppress_run: true,
    }));
    expect(screen.queryByRole('button', { name: 'batch.results' })).toBeNull();
  });

  it('toggles labels one at a time and can clear all labels', async () => {
    post.mockResolvedValue({ updated: 1, unchanged: 1, results: [
      { issue_id: 'a', outcome: 'unchanged' }, { issue_id: 'b', outcome: 'updated' },
    ] });
    const rows = [issue('a', { labels: [{ id: 'l1', space_id: 's1', name: 'bug', color: '#f00', description: '' }] }), issue('b')];
    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} issues={rows} onClear={() => {}} onDone={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'field.labels' }));
    const option = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'bug' });
    expect(option.indeterminate).toBe(true);
    fireEvent.click(option);
    await waitFor(() => expect(option.checked).toBe(true));
    expect(post).toHaveBeenNthCalledWith(1, '/team/v1/spaces/s1/issues/batch', {
      issue_ids: ['a', 'b'], fields: { add_label_ids: ['l1'] },
    });
    expect(toast.success).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'batch.clearLabels' }));
    await waitFor(() => expect(post).toHaveBeenNthCalledWith(2, '/team/v1/spaces/s1/issues/batch', {
      issue_ids: ['a', 'b'], fields: { label_ids: [] },
    }));
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'bug' })).toBeNull());
  });

  it('preserves a shared multi-select value and rolls back a failed next edit', async () => {
    catalogState.properties = [{
      id: 'tags',
      name: 'Platform',
      space_id: 's1',
      type: 'multi_select',
      description: '',
      position: 1,
      archived_at: null,
      config: { options: [
        { id: 'web', name: 'Web', color: '#f00' },
        { id: 'mobile', name: 'Mobile', color: '#0f0' },
        { id: 'server', name: 'Server', color: '#00f' },
      ] },
    }];
    post.mockResolvedValueOnce({ updated: 2, unchanged: 0, results: [
      { issue_id: 'a', outcome: 'updated' }, { issue_id: 'b', outcome: 'updated' },
    ] }).mockRejectedValueOnce(new Error('Failed to update properties'));
    const rows = ['a', 'b'].map((id) => issue(id, { properties: { tags: ['web'] } }));
    const onDone = vi.fn();
    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} issues={rows} onClear={() => {}} onDone={onDone} />);
    openMenu(screen.getByRole('button', { name: 'detail.more' }));
    const properties = await screen.findByRole('menuitem', { name: 'batch.customProperties' });
    fireEvent.keyDown(properties, { key: 'ArrowRight' });
    const trigger = await screen.findByRole('button', { name: 'Platform' });
    fireEvent.click(trigger);
    const picker = document.getElementById(trigger.getAttribute('aria-controls') ?? '');
    expect(picker).toBeTruthy();
    const option = (id: string) => within(picker!).getAllByRole('option', { hidden: true }).find((el) => el.dataset.value === id)!;
    expect(option('web').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(option('mobile'));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenNthCalledWith(1, '/team/v1/spaces/s1/issues/batch', {
      issue_ids: ['a', 'b'], fields: { properties: { tags: ['web', 'mobile'] } },
    });
    expect(option('mobile').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(option('server'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to update properties'));
    expect(post).toHaveBeenNthCalledWith(2, '/team/v1/spaces/s1/issues/batch', {
      issue_ids: ['a', 'b'], fields: { properties: { tags: ['web', 'mobile', 'server'] } },
    });
    expect(option('server').getAttribute('aria-selected')).toBe('false');
    expect(option('mobile').getAttribute('aria-selected')).toBe('true');
    expect(option('web').getAttribute('aria-selected')).toBe('true');
  });
});

describe('Selected issue context menu', () => {
  const rows = [issue('a'), issue('b'), issue('c')];

  function ListSurface({ mode }: { mode: 'list' | 'table' }) {
    return <MemoryRouter><IssuesView spaceId="s1" defaultMode={mode} /></MemoryRouter>;
  }

  async function getRow(id: string) {
    return (await screen.findByText(`title ${id}`)).closest<HTMLElement>('[data-issue-id]')!;
  }

  async function selectRows() {
    const a = await getRow('a');
    const b = await getRow('b');
    fireEvent.click(within(a).getByRole('checkbox'));
    fireEvent.click(within(b).getByRole('checkbox'));
    expect(a.getAttribute('data-selected')).toBe('true');
    expect(b.getAttribute('data-selected')).toBe('true');
    return a;
  }

  async function setPriorityInContext(row: HTMLElement) {
    fireEvent.contextMenu(within(row).getByText('title a'), { clientX: 80, clientY: 75 });
    const popup = await screen.findByRole('dialog', { name: 'batch.label' });
    expect(screen.queryByTestId('team-context-menu')).toBeNull();
    expect(within(popup).getByText('batch.selected')).toBeTruthy();
    fireEvent.click(within(popup).getByText('batch.priority'));
    fireEvent.click(await screen.findByRole('option', { name: 'priority.high' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues/batch', {
      issue_ids: ['a', 'b'], fields: { priority: 'high' },
    }));
    expect(patch).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'batch.label' })).toBeNull();
  }

  function batchResponse() {
    post.mockResolvedValue({ updated: 2, unchanged: 0, results: ['a', 'b'].map((issue_id) => ({ issue_id, outcome: 'updated' })) });
  }

  it.each(['list', 'table'] as const)('uses an existing selection for the %s row menu', async (mode) => {
    serveGrouped(rows);
    batchResponse();
    render(<ListSurface mode={mode} />);
    await setPriorityInContext(await selectRows());
  });

  it('keeps the selection when switching from list to board and uses it for right-click', async () => {
    serveGrouped(rows);
    batchResponse();
    render(<ListSurface mode="list" />);
    await selectRows();
    openMenu(screen.getByRole('button', { name: /^view.label/ }));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'view.board' }));
    const card = await waitFor(async () => {
      const row = await getRow('a');
      expect(row.tagName).toBe('BUTTON');
      return row;
    });
    await setPriorityInContext(card);
  });

  it('leaves the single-issue menu on a different row and the native menu on inputs', async () => {
    serveGrouped(rows);
    render(<ListSurface mode="list" />);
    const selected = await selectRows();
    const input = within(selected).getByRole('checkbox');
    fireEvent.contextMenu(input, { clientX: 70, clientY: 70 });
    expect(screen.queryByRole('dialog', { name: 'batch.label' })).toBeNull();
    expect(screen.queryByTestId('team-context-menu')).toBeNull();
    fireEvent.contextMenu(await getRow('c'), { clientX: 80, clientY: 75 });
    expect(await screen.findByTestId('team-context-menu')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'batch.label' })).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it('uses the same batch operations for selected sub-issues', async () => {
    batchResponse();
    render(<MemoryRouter>
      <SubIssues issue={issue('parent')} data={{
        issues: rows,
        groups: [{ stage: null, total: 3, closed: 0, issue_ids: ['a', 'b', 'c'] }],
      }} />
    </MemoryRouter>);
    await setPriorityInContext(await selectRows());
  });
});

describe('IssuesView with saved views', () => {
  it('opens the view from ?view= and renders its mode and filters', async () => {
    get.mockImplementation(async (path: string) => {
      if (path.includes('/issue-views')) {
        return [
          {
            id: 'v1',
            space_id: 's1',
            user_id: 'u1',
            name: 'Mine',
            shared: false,
            position: 1,
            revision: 3,
            config: { scope: 'issues', mode: 'table', filters: { priority: ['high'] } },
          },
        ];
      }
      if (path.includes('/pins')) return [];
      return { issues: [issue('a', { priority: 'high' })], total: 1 };
    });
    render(
      <MemoryRouter initialEntries={['/team/s1/issues?view=v1']}>
        <IssuesView spaceId="s1" savedViews />
      </MemoryRouter>,
    );
    await screen.findByRole('table');
    await waitFor(() =>
      expect(get.mock.calls.some(([p]) => String(p).includes('priority=high'))).toBe(true),
    );
    // 工具栏上没有视图页签；视图下拉的按钮写着视图名，下拉里列着保存的视图（选中的打勾），底部始终有「保存当前视图…」和「管理视图…」
    expect(screen.queryByRole('tab', { name: 'Mine' })).toBeNull();
    const trigger = screen.getByRole('button', { name: 'view.label：mode.table' });
    expect(trigger.textContent).toBe('Mine · mode.table');
    openMenu(trigger);
    expect(screen.getByRole('menuitemradio', { name: 'Mine' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('menuitemradio', { name: 'all' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('menuitem', { name: 'manageMenu' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'saveViewMenu' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'mode.gantt' }));
    // 改了配置 → 出现「保存」
    await screen.findByText('save');
    patch.mockResolvedValue({
      id: 'v1',
      space_id: 's1',
      user_id: 'u1',
      name: 'Mine',
      shared: false,
      position: 1,
      config: {},
    });
    fireEvent.click(screen.getByText('save'));
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][0]).toBe('/team/v1/issue-views/v1');
    expect(patch.mock.calls[0][1].config).toMatchObject({
      mode: 'gantt',
      scope: 'issues',
      filters: { priority: ['high'] },
    });
    expect(patch.mock.calls[0][1].expected_revision).toBe(3);
  });
});

describe('IssuesView 在工作 in views', () => {
  it('a saved view opens with 「在工作」on, and turning it off then saving drops it from the view', async () => {
    get.mockImplementation(async (path: string) => {
      if (path.includes('/issue-views'))
        return [{ id: 'v1', space_id: 's1', user_id: 'u1', name: 'Busy', shared: false, position: 1, revision: 1,
          config: { scope: 'issues', mode: 'list', filters: { working: true } } }];
      if (path.includes('/pins')) return [];
      if (path.includes('/runs')) return [];
      return { issues: [issue('a')], total: 1 };
    });
    render(
      <MemoryRouter initialEntries={['/team/s1/issues?view=v1']}>
        <IssuesView spaceId="s1" savedViews />
      </MemoryRouter>,
    );
    const toggle = await screen.findByRole('button', { name: /filter\.workingIdle/ });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(get.mock.calls.some(([p]) => String(p).includes('working=true'))).toBe(true));
    fireEvent.click(toggle);
    // 人都没在跑时，关掉「在工作」后这个按钮就收掉了（RunsChip 只在开着时才留着它）
    await waitFor(() => expect(screen.queryByRole('button', { name: /filter\.workingIdle/ })).toBeNull());
    patch.mockResolvedValue({ id: 'v1', space_id: 's1', user_id: 'u1', name: 'Busy', shared: false, position: 1, revision: 2, config: {} });
    fireEvent.click(await screen.findByText('save'));
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][1].config.filters.working).toBeUndefined();
  });

  it('the filter is kept in the page config, so it comes back on the next visit', async () => {
    localStorage.setItem('team.issues.view.s-working', JSON.stringify({ mode: 'list', filters: { working: true } }));
    get.mockImplementation(async (path: string) => (path.includes('/runs') ? [] : { issues: [issue('a')], total: 1 }));
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-working" />
      </MemoryRouter>,
    );
    const toggle = await screen.findByRole('button', { name: /filter\.workingIdle/ });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(get.mock.calls.some(([p]) => String(p).includes('working=true'))).toBe(true);
  });
});

describe('IssuesView list groups and empty state', () => {
  function From() {
    return <p data-testid="from">{String((useLocation().state as { from?: string } | null)?.from)}</p>;
  }
  const renderView = (empty?: ReactNode) =>
    render(
      <MemoryRouter initialEntries={['/team/s1/my-issues?scope=created']}>
        <Routes>
          <Route path="/team/:spaceId/my-issues" element={<IssuesView spaceId="s1" scope="created" empty={empty} />} />
          <Route path="/team/:spaceId/issues/:issueId" element={<From />} />
        </Routes>
      </MemoryRouter>,
    );

  it('filtering by status lists only those status groups, and opening an issue carries where it came from', async () => {
    localStorage.setItem('team.issues.view.s1.created', JSON.stringify({ mode: 'list', filters: { status: ['in_progress'] } }));
    get.mockResolvedValue({ issues: [issue('a', { status: 'in_progress', status_category: 'started' })], total: 1 });
    const { container } = renderView();
    await screen.findByText('title a');
    expect([...container.querySelectorAll('section[data-status]')].map((el) => el.getAttribute('data-status'))).toEqual(['in_progress']);
    fireEvent.click(screen.getByText('title a'));
    expect(screen.getByTestId('from').textContent).toBe('/team/s1/my-issues?scope=created');
  });

  /** 任务列表的请求先挂着，返回一把放行的钥匙；别的请求（状态、标签…）照常返回空 */
  function deferIssueList() {
    let release: (v: unknown) => void = () => {};
    const pending = new Promise((r) => (release = r));
    get.mockImplementation((path: string) => (String(path).includes('/issues?') ? pending : Promise.resolve({ issues: [], total: 0 })));
    return (v: unknown) => release(v);
  }

  it.each([
    ['list', 4],
    ['board', 10],
  ])('first load in %s mode draws the skeleton, not the empty state; empty shows once loaded', async (mode, bars) => {
    const space = `s-sk-${mode}`;
    localStorage.setItem(`team.issues.view.${space}`, JSON.stringify({ mode }));
    const release = deferIssueList();
    const { container } = render(
      <MemoryRouter>
        <IssuesView spaceId={space} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.querySelectorAll('[data-skeleton]').length).toBeGreaterThanOrEqual(bars));
    expect(screen.queryByText('list.empty')).toBeNull();
    await act(async () => release({ issues: [], total: 0 }));
    if (mode === 'list') await screen.findByText('list.empty');
    await waitFor(() => expect(container.querySelector('[data-skeleton]')).toBeNull());
  });

  it('first load in table mode keeps the header and draws placeholder rows inside the table', async () => {
    localStorage.setItem('team.issues.view.s-sk-table', JSON.stringify({ mode: 'table' }));
    const release = deferIssueList();
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-sk-table" />
      </MemoryRouter>,
    );
    const table = await screen.findByRole('table');
    expect(table.querySelectorAll('tbody tr [data-skeleton]').length).toBeGreaterThan(0);
    expect(table.querySelector('thead th[data-column="title"]')).not.toBeNull();
    expect(screen.queryByText('list.empty')).toBeNull();
    await act(async () => release({ issues: [issue('a')], total: 1 }));
    await screen.findByText('title a');
    expect(table.querySelector('[data-skeleton]')).toBeNull();
  });

  it('Esc clears the selection', async () => {
    get.mockResolvedValue({ issues: [issue('a')], total: 1 });
    renderView();
    await screen.findByText('title a');
    fireEvent.click(screen.getByLabelText('selectIssue'));
    await screen.findByText('batch.selected');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('batch.selected')).toBeNull());
  });

  it('counts only what is shown and offers to unhide the hidden cancelled issues', async () => {
    serveGrouped([issue('a'), issue('c', { status: 'cancelled', status_category: 'closed' })]);
    const onTotal = vi.fn();
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-hidden" onTotal={onTotal} />
      </MemoryRouter>,
    );
    await screen.findByText('title a');
    expect(screen.queryByText('title c')).toBeNull();
    await waitFor(() => expect(onTotal).toHaveBeenLastCalledWith(1));
    fireEvent.click(screen.getByText('hidden.show'));
    await screen.findByText('title c');
    await waitFor(() => expect(onTotal).toHaveBeenLastCalledWith(2));
    expect(screen.queryByText('hidden.show')).toBeNull();
  });

  it('while searching only the status groups with hits are listed', async () => {
    get.mockImplementation(async (path: string) =>
      String(path).includes('q=')
        ? { issues: [issue('a')], total: 1 }
        : { issues: [issue('a'), issue('b', { status: 'in_progress', status_category: 'started' })], total: 2 },
    );
    const { container } = render(
      <MemoryRouter>
        <IssuesView spaceId="s-search" />
      </MemoryRouter>,
    );
    await screen.findByText('title b');
    const groups = () => [...container.querySelectorAll('section[data-status]')].map((el) => el.getAttribute('data-status'));
    expect(groups()).toEqual(['todo', 'in_progress']);
    fireEvent.click(screen.getByRole('button', { name: 'filter.search' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'filter.search' }), { target: { value: 'title a' } });
    await waitFor(() => expect(screen.queryByText('title b')).toBeNull());
    expect(groups()).toEqual(['todo']);
  });

  it('the batch bar sits above the 「hidden」 footer instead of covering it', async () => {
    serveGrouped([issue('a'), issue('c', { status: 'cancelled', status_category: 'closed' })]);
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-batch-footer" />
      </MemoryRouter>,
    );
    await screen.findByText('title a');
    fireEvent.click(screen.getByLabelText('selectIssue'));
    // 定位在条外层的包裹上（里层的动画 transform 会盖掉居中的 translate）
    expect((await screen.findByRole('toolbar', { name: 'batch.label' })).parentElement?.className).toContain('bottom-11');
    fireEvent.click(screen.getByText('hidden.show'));
    await screen.findByText('title c');
    expect(screen.getByRole('toolbar', { name: 'batch.label' }).parentElement?.className).toContain('bottom-4');
    // 有选中项时列表底部留出批量条的高度
    expect(screen.getByTestId('issues-body').className).toContain('pb-16');
    fireEvent.click(screen.getByLabelText('selectIssue', { selector: '[data-issue-id="a"] input' }));
    await waitFor(() => expect(screen.getByTestId('issues-body').className).not.toContain('pb-16'));
  });

  it('「display」 uses the app switch, not a native checkbox', async () => {
    get.mockResolvedValue({ issues: [issue('a')], total: 1 });
    localStorage.setItem('team.issues.view.s-display', JSON.stringify({ mode: 'board' }));
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-display" />
      </MemoryRouter>,
    );
    await screen.findByText('title a');
    fireEvent.click(screen.getByRole('button', { name: 'display.label' }));
    const collapse = await screen.findByRole('switch', { name: 'display.collapseEmpty' });
    expect(document.querySelector('[role="dialog"] input[type="checkbox"]')).toBeNull();
    expect(collapse.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByText('display.collapseEmpty'));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'display.collapseEmpty' }).getAttribute('aria-checked')).toBe('true'));
    // 不超出窗口：最高视口高减 24px，里面滚
    const panel = screen.getByRole('dialog', { name: 'display.label' });
    expect(panel.style.maxHeight).toContain('calc(100vh - 24px)');
    expect(panel.className).toContain('overflow-auto');
  });

  it('sort under a non-status grouping: shows 「created」 descending instead of 「manual」, and offers no 「manual」 (Multica sortOptionsForView)', async () => {
    const onConfig = vi.fn();
    const { rerender } = render(<DisplayMenu config={{ ...DEFAULT_CONFIG, grouping: 'assignee' }} onConfig={onConfig} columns={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'display.label' }));
    const sortButton = await screen.findByRole('button', { name: 'sort.label' });
    expect(sortButton.textContent).toBe('sort.created_at');
    expect(screen.queryByText('display.manualIgnored')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'sort.direction' }));
    expect(onConfig).toHaveBeenLastCalledWith({ sort: 'created_at', direction: 'asc' });
    fireEvent.click(sortButton);
    const picker = document.getElementById(sortButton.getAttribute('aria-controls') ?? '');
    expect(picker).toBeTruthy();
    // jsdom has no geometry for Radix's detached-anchor check. Inspect the
    // opened listbox's mounted choices without depending on its timing.
    const options = within(picker!).getAllByRole('option', { hidden: true });
    expect(options.some((option) => option.dataset.value === 'updated_at')).toBe(true);
    expect(options.some((option) => option.dataset.value === 'position')).toBe(false);
    fireEvent.click(options.find((option) => option.dataset.value === 'title')!);
    expect(onConfig).toHaveBeenLastCalledWith({ sort: 'title', direction: 'desc' });
    // 按状态分组：还是存着的「手动」，没有方向按钮
    rerender(<DisplayMenu config={DEFAULT_CONFIG} onConfig={onConfig} columns={[]} />);
    expect(screen.getByRole('button', { name: 'sort.label' }).textContent).toBe('sort.position');
    expect(screen.queryByRole('button', { name: 'sort.direction' })).toBeNull();
  });

  it('the table hides the same statuses as the list, so both count the same', async () => {
    get.mockResolvedValue({ issues: [issue('a'), issue('c', { status: 'cancelled', status_category: 'closed' })], total: 2 });
    localStorage.setItem('team.issues.view.s-table', JSON.stringify({ mode: 'table' }));
    const onTotal = vi.fn();
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-table" onTotal={onTotal} />
      </MemoryRouter>,
    );
    await screen.findByRole('table');
    await screen.findByText('title a');
    expect(screen.queryByText('title c')).toBeNull();
    await waitFor(() => expect(onTotal).toHaveBeenLastCalledWith(1));
    fireEvent.click(screen.getByText('hidden.show'));
    await screen.findByText('title c');
  });

  it('narrow toolbar: one row, status / priority / assignee go into 「筛选」, search is an icon; 「全部任务」 only with saved views', async () => {
    get.mockImplementation(async (path: string) =>
      path.includes('/issue-views') || path.includes('/pins') ? [] : { issues: [issue('a')], total: 1 },
    );
    // 工具栏左边那组内容 900 宽、只有 500 可用
    const sw = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(900);
    const cw = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(500);
    try {
      render(
        <MemoryRouter>
          <IssuesView spaceId="s-narrow" savedViews />
        </MemoryRouter>,
      );
      await screen.findByText('title a');
      expect(screen.queryByRole('tablist', { name: 'bar' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'field.priority' })).toBeNull();
      fireEvent.keyDown(screen.getByRole('button', { name: 'filter.label' }), { key: 'Enter' });
      expect(await screen.findByRole('menuitem', { name: 'field.priority' })).toBeTruthy();
      expect(screen.getByRole('menuitem', { name: 'filter.property' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'filter.search' }));
      expect(screen.getByRole('textbox', { name: 'filter.search' })).toBeTruthy();
      // 窄了视图下拉只留图标，名字还在
      expect(screen.getByRole('button', { name: 'view.label：view.list' }).textContent).toBe('');
    } finally {
      sw.mockRestore();
      cw.mockRestore();
    }
  });

  it('puts every filter dimension in 「筛选」, and 「运行失败 N」 shows only when some issue failed and filters to them', async () => {
    get.mockImplementation(async (path: string) => {
      if (path.includes('/runs?limit=500'))
        return [{ id: 'r1', issue_id: 'a', status: 'failed', employee_name: 'Bot', failure_reason: 'timeout', created_at: '2026-01-02T00:00:00Z' }];
      if (path.includes('/runs')) return [];
      return { issues: [issue('a'), issue('b')], total: 2 };
    });
    const onTotal = vi.fn();
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-failed" onTotal={onTotal} />
      </MemoryRouter>,
    );
    await screen.findByText('title b');
    // 工具栏上不再平铺状态 / 优先级这些入口，都在「筛选」里一维一行
    expect(screen.queryByRole('button', { name: 'field.status' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: 'filter.label' }), { key: 'Enter' });
    for (const name of ['field.status', 'field.priority', 'field.assignee', 'field.creator', 'field.project', 'field.labels', 'filter.date', 'filter.property'])
      expect(screen.getByRole('menuitem', { name })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('menu', { name: 'filter.label' }), { key: 'Escape' });
    // 行上负责人前面是红色「运行失败」
    expect(document.querySelector('[data-issue-id="a"] [data-failed-run-tag="r1"]')).not.toBeNull();
    // 只有失败一类：点胶囊直接切换「只看运行失败」，不弹只有一项的下拉
    const chip = await screen.findByRole('button', { name: 'filter.runsFailed' });
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(chip);
    expect(screen.queryByRole('menuitemcheckbox')).toBeNull();
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(screen.queryByText('title b')).toBeNull());
    expect(screen.getByText('title a')).toBeTruthy();
    await waitFor(() => expect(onTotal).toHaveBeenLastCalledWith(1));
    expect(document.querySelector('[data-filter-chip="failed"]')).not.toBeNull();
  });

  it('the runs chip only counts issues in the current list: a run on an issue filtered out is not counted', async () => {
    get.mockImplementation(async (path: string) => {
      if (path.includes('/runs?status=active'))
        return [
          { issue_id: 'a', employee_id: 'e1', employee_name: 'Bot', started_at: '2026-01-02T00:00:00Z' },
          { issue_id: 'z', employee_id: 'e2', employee_name: 'Other' },
        ];
      if (path.includes('/runs')) return [];
      return { issues: [issue('a'), issue('b')], total: 2 };
    });
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-runs" />
      </MemoryRouter>,
    );
    await screen.findByText('title b');
    const chip = await screen.findByRole('button', { name: 'filter.runsWorking' });
    expect(chip.querySelectorAll('[data-testid="runs-avatars"] [data-avatar="employee"]')).toHaveLength(1);
    fireEvent.click(chip);
    const rows = (await screen.findByRole('dialog', { name: 'filter.runsTitle' })).querySelectorAll('[data-run-row="working"]');
    expect([...rows].map((r) => r.textContent)).toEqual([expect.stringContaining('title a')]);
  });

  it('search is a magnifier that / opens in place; Esc clears and folds it back', async () => {
    get.mockImplementation(async (path: string) => (path.includes('/runs') ? [] : { issues: [issue('a')], total: 1 }));
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-search" />
      </MemoryRouter>,
    );
    await screen.findByText('title a');
    expect(screen.queryByRole('textbox', { name: 'filter.search' })).toBeNull();
    // 没人工作、也没失败：不显示「数字员工工作中 0」
    expect(screen.queryByRole('button', { name: /filter\.workingHint/ })).toBeNull();
    fireEvent.keyDown(document.body, { key: '/', code: 'Slash' });
    const input = await screen.findByRole('textbox', { name: 'filter.search' });
    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'filter.search' })).toBeNull();
  });

  it('a failure stops counting once a later run succeeded or one is running', () => {
    const r = (id: string, status: string, created_at: string) => ({ id, status, created_at }) as unknown as TeamRun;
    const failed = r('f', 'failed', '2026-01-01T00:00:00Z');
    expect(latestFailedRun([failed])?.id).toBe('f');
    expect(latestFailedRun([failed, r('ok', 'completed', '2026-01-02T00:00:00Z')])).toBeNull();
    expect(latestFailedRun([failed, r('live', 'running', '2026-01-02T00:00:00Z')])).toBeNull();
  });

  it('card description preview drops Markdown marks, images and link targets', () => {
    expect(descriptionPreview('# 标题\n> 引用 ![图](x.png) [链接](https://a.b/(c))')).toBe('标题 引用 链接');
  });

  it('shows the given empty state only when there are no issues and no filters', async () => {
    renderView(<p>acc-empty</p>);
    await screen.findByText('acc-empty');
  });
});

describe('paging by group (load more)', () => {
  /** 滚到哨兵：记下观察的元素，`reveal()` 时报它们露出来了 */
  function stubObserver() {
    const watched: { el: Element; cb: IntersectionObserverCallback }[] = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private cb: IntersectionObserverCallback) {}
      observe(el: Element) {
        watched.push({ el, cb: this.cb });
      }
      disconnect() {}
    });
    return () => {
      for (const { el, cb } of watched.splice(0)) {
        cb([{ isIntersecting: true, target: el } as IntersectionObserverEntry], {} as IntersectionObserver);
      }
    };
  }
  afterEach(() => vi.unstubAllGlobals());

  it('headers count the whole group, columns load more at the end and say when there is no more', () => {
    const reveal = stubObserver();
    const loadMore = vi.fn();
    const paging = {
      total: (key: string) => ({ todo: 120, in_progress: 70 })[key as 'todo'],
      hasMore: (key: string) => key === 'todo',
      loading: () => false,
      failed: () => false,
      loadMore,
    };
    render(<IssueBoardView issues={[issue('a'), issue('b', { status: 'in_progress' })]} onOpen={() => {}} onMove={() => {}}
      reorderable={false} paging={paging} />);
    const todo = document.querySelector('section[data-status="todo"]') as HTMLElement;
    expect(todo.querySelector('header')?.textContent).toContain('120');
    expect(todo.querySelector('[data-testid="load-more"]')).not.toBeNull();
    const wip = document.querySelector('section[data-status="in_progress"]') as HTMLElement;
    expect(wip.textContent).toContain('paging.noMore');
    reveal();
    expect(loadMore).toHaveBeenCalledWith('todo');
    cleanup();
    render(<IssueListView issues={[issue('a')]} onOpen={() => {}} paging={paging} />);
    expect(document.querySelector('section[data-status="todo"] header')?.textContent).toContain('120');
    reveal();
    expect(loadMore).toHaveBeenCalledTimes(2);
  });

  it('the list asks the server for the first 50 of each group, then the next page of one group', async () => {
    const reveal = stubObserver();
    const first = Array.from({ length: 50 }, (_, n) => issue(`t${n}`));
    get.mockImplementation(async (path: string) => {
      if (!String(path).includes('group_by=')) return [];
      if (String(path).includes('group=todo')) return { issues: [issue('t50')], total: 51 };
      return { issues: [...first, issue('w', { status: 'in_progress' })], total: 52,
        groups: [{ key: 'todo', total: 51 }, { key: 'in_progress', total: 1 }], hidden_total: 0, hidden_statuses: [] };
    });
    localStorage.setItem('team.issues.view.s-paging', JSON.stringify({ mode: 'list' }));
    render(<MemoryRouter><IssuesView spaceId="s-paging" /></MemoryRouter>);
    await screen.findByText('title t0');
    const listCall = get.mock.calls.map((c) => String(c[0])).find((p) => p.includes('group_by='))!;
    expect(listCall).toContain('group_by=status');
    expect(listCall).toContain('per_group=50');
    expect(listCall).toContain('hidden_status=cancelled');
    expect(document.querySelector('section[data-status="todo"] header')?.textContent).toContain('51');
    reveal();
    await screen.findByText('title t50');
    const more = get.mock.calls.map((c) => String(c[0])).find((p) => p.includes('group=todo'))!;
    expect(more).toContain('offset=50');
    expect(more).toContain('limit=50');
    expect(screen.getByText('list.total')).toBeTruthy();
    // 重取整份列表：只有翻过页的 todo 取到 51 条，其余组仍只取第一页
    get.mockClear();
    await act(async () => { await teamQueryClient.invalidateQueries(); });
    await waitFor(() => expect(get.mock.calls.some((c) => String(c[0]).includes('group_by=') && !String(c[0]).includes('group=todo'))).toBe(true));
    const refetch = get.mock.calls.map((c) => String(c[0])).find((p) => p.includes('group_by=') && !p.includes('group=todo'))!;
    expect(refetch).toContain('per_group=50');
    expect(refetch).toContain(`group_limit=${encodeURIComponent('todo:51')}`);
  });
});


/** 记下当前路径，断言点行、点单元格没有离开任务页 */
function PathProbe() {
  return <p data-testid="path">{useLocation().pathname}</p>;
}

describe('IssuesView 表格原地编辑（接到 patch，不开详情）', () => {
  function renderTable(space: string, list: TeamIssue[]) {
    localStorage.setItem(`team.issues.view.${space}`, JSON.stringify({ mode: 'table', columns: ['title', 'labels'] }));
    get.mockResolvedValue({ issues: list, total: list.length });
    patch.mockResolvedValue({});
    return render(
      <MemoryRouter initialEntries={[`/team/${space}/issues`]}>
        <IssuesView spaceId={space} />
        <PathProbe />
      </MemoryRouter>,
    );
  }
  const patched = (issueId: string) => patch.mock.calls.filter(([p]) => String(p).endsWith(`/issues/${issueId}`)).map(([, body]) => body);

  it('picking a label in the cell patches the server and keeps the page on the list', async () => {
    renderTable('s-cell-label', [issue('a')]);
    await screen.findByText('title a');
    const row = document.querySelector('tr[data-issue-id="a"]') as HTMLElement;
    fireEvent.click(within(row).getByLabelText('column.labels'));
    fireEvent.click(screen.getByText('bug'));
    await waitFor(() => expect(patched('a')).toEqual([expect.objectContaining({ label_ids: ['l1'] })]));
    expect(screen.getByTestId('path').textContent).toBe('/team/s-cell-label/issues');
  });

  it('picking a due date in the cell patches the server and keeps the page on the list', async () => {
    localStorage.setItem('team.issues.view.s-cell-date', JSON.stringify({ mode: 'table', columns: ['title', 'due_date'] }));
    get.mockResolvedValue({ issues: [issue('a', { due_date: '2026-11-15' })], total: 1 });
    patch.mockResolvedValue({});
    render(
      <MemoryRouter initialEntries={['/team/s-cell-date/issues']}>
        <IssuesView spaceId="s-cell-date" />
        <PathProbe />
      </MemoryRouter>,
    );
    await screen.findByText('title a');
    const row = document.querySelector('tr[data-issue-id="a"]') as HTMLElement;
    fireEvent.click(within(row).getByText('2026-11-15').closest('button') as HTMLElement);
    fireEvent.click(document.querySelector('[data-date="2026-11-20"]') as HTMLElement);
    await waitFor(() => expect(patched('a')).toEqual([expect.objectContaining({ due_date: '2026-11-20' })]));
    expect(screen.getByTestId('path').textContent).toBe('/team/s-cell-date/issues');
  });

  it('rename in place: Enter and blur patch the title, Esc does not, and the row never opens the issue', async () => {
    renderTable('s-cell-rename', [issue('a')]);
    await screen.findByText('title a');
    const rename = (value: string, finish: (el: HTMLElement) => void) => {
      const row = document.querySelector('tr[data-issue-id="a"]') as HTMLElement;
      fireEvent.click(within(row).getByLabelText('table.rename'));
      const input = within(row).getByLabelText('table.rename') as HTMLInputElement;
      fireEvent.change(input, { target: { value } });
      finish(input);
    };
    rename('by enter', (el) => fireEvent.keyDown(el, { key: 'Enter' }));
    await waitFor(() => expect(patched('a')).toEqual([expect.objectContaining({ title: 'by enter' })]));
    rename('dropped', (el) => fireEvent.keyDown(el, { key: 'Escape' }));
    rename('by blur', (el) => fireEvent.blur(el));
    await waitFor(() => expect(patched('a')).toHaveLength(2));
    expect(patched('a')[1]).toEqual(expect.objectContaining({ title: 'by blur' }));
    expect(patched('a').some((b) => JSON.stringify(b).includes('dropped'))).toBe(false);
    expect(screen.getByTestId('path').textContent).toBe('/team/s-cell-rename/issues');
  });
});

describe('IssuesView 默认看板、记住的折叠与模式', () => {
  it('the first visit opens the board, and a list choice is still there on the next visit', async () => {
    get.mockResolvedValue({ issues: [issue('a')], total: 1 });
    const page = () => (
      <MemoryRouter>
        <IssuesView spaceId="s-default-board" defaultMode="board" />
      </MemoryRouter>
    );
    const first = render(page());
    const trigger = await screen.findByRole('button', { name: 'view.label：view.board' });
    expect(document.querySelector('section[data-status="todo"]')?.textContent).toContain('title a');
    openMenu(trigger);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'view.list' }));
    await screen.findByRole('button', { name: 'view.label：view.list' });
    first.unmount();
    render(page());
    await screen.findByRole('button', { name: 'view.label：view.list' });
    expect(document.querySelector('section[data-status="todo"] header button[aria-expanded]')).not.toBeNull();
  });

  it('a folded status group in the list stays folded after leaving the page and coming back', async () => {
    localStorage.setItem('team.issues.view.s-fold', JSON.stringify({ mode: 'list' }));
    get.mockResolvedValue({ issues: [issue('a')], total: 1 });
    const page = () => (
      <MemoryRouter>
        <IssuesView spaceId="s-fold" />
      </MemoryRouter>
    );
    const toggle = () => document.querySelector('section[data-status="todo"] header button[aria-expanded]') as HTMLElement;
    const first = render(page());
    await screen.findByText('title a');
    fireEvent.click(toggle());
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    first.unmount();
    render(page());
    await screen.findByRole('button', { name: 'view.label：view.list' });
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('title a')).toBeNull();
    fireEvent.click(toggle());
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    await screen.findByText('title a');
  });

  it('without saved views there is no 「全部任务」 tab', async () => {
    get.mockResolvedValue({ issues: [issue('a')], total: 1 });
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-no-views" />
      </MemoryRouter>,
    );
    await screen.findByText('title a');
    expect(screen.queryByRole('tab', { name: 'all' })).toBeNull();
  });

  it('empty board columns are open by default; 「折叠空列」 folds them into strips and the setting survives a remount', async () => {
    localStorage.setItem('team.issues.view.s-empty-cols', JSON.stringify({ mode: 'board' }));
    get.mockResolvedValue({ issues: [issue('a')], total: 1 });
    const page = () => (
      <MemoryRouter>
        <IssuesView spaceId="s-empty-cols" />
      </MemoryRouter>
    );
    const first = render(page());
    await screen.findByText('title a');
    expect(document.querySelectorAll('[data-collapsed]').length).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'display.label' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'display.collapseEmpty' }));
    await waitFor(() => expect(document.querySelector('[data-collapsed][data-status="in_progress"]')).not.toBeNull());
    expect(document.querySelector('section[data-status="in_progress"]')).toBeNull();
    first.unmount();
    render(page());
    await screen.findByText('title a');
    expect(document.querySelector('[data-collapsed][data-status="in_progress"]')).not.toBeNull();
    expect(document.querySelector('[data-collapsed][data-status="todo"]')).toBeNull();
  });
});

describe('泳道与显示', () => {
  it('a project lane moves to the new slot, and 「无项目」 cannot move', () => {
    expect(mergeLaneOrder(['pr1', 'pr2', 'pr3'], [], 'pr3', 'pr1')).toEqual(['pr3', 'pr1', 'pr2']);
    expect(mergeLaneOrder(['pr1', 'pr2', 'pr3'], [], 'none', 'pr1')).toBeNull();
    expect(mergeLaneOrder(['pr1', 'pr2', 'pr3'], ['pr2'], 'pr1', 'pr3')).toEqual(['pr2', 'pr3', 'pr1']);
  });

  it('a stored lane order from the view config is what the page shows on load', async () => {
    localStorage.setItem(
      'team.issues.view.s-lanes',
      JSON.stringify({ mode: 'swimlane', swimlane: 'project', swimlane_order: { project: ['pr3', 'pr1', 'pr2'] } }),
    );
    get.mockResolvedValue({
      issues: [issue('a', { project_id: 'pr1' }), issue('b', { project_id: 'pr2' }), issue('c', { project_id: 'pr3' }), issue('d')],
      total: 4,
    });
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-lanes" />
      </MemoryRouter>,
    );
    await waitFor(() => expect([...document.querySelectorAll('[data-lane]')].map((el) => el.getAttribute('data-lane'))).toEqual(['pr3', 'pr1', 'pr2', 'none']));
  });

  it('card description is off by default; 「显示」 turns it on for board cards', async () => {
    localStorage.setItem('team.issues.view.s-desc', JSON.stringify({ mode: 'board' }));
    get.mockResolvedValue({ issues: [issue('a', { description: 'acc-desc-preview' })], total: 1 });
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-desc" />
      </MemoryRouter>,
    );
    await screen.findByText('title a');
    expect(screen.queryByText('acc-desc-preview')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'display.label' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'card.description' }));
    await screen.findByText('acc-desc-preview');
  });

  it.each([
    ['list', 2],
    ['board', 2],
    ['table', 3],
  ] as const)('%s independently shows linked merge requests with states and the full remainder', async (mode, shown) => {
    const spaceId = 's-merge-requests';
    const storageKey = `team.issues.view.${spaceId}`;
    localStorage.setItem(storageKey, JSON.stringify({ mode }));
    const requests: NonNullable<TeamIssue['merge_requests']> = [
      { id: 'p5', number: 5, state: 'open', title: 'Open work', html_url: 'https://gitlab.dev/group/app/-/merge_requests/5', repo: 'group/app' },
      { id: 'p4', number: 4, state: 'merged', title: 'Merged work', html_url: 'https://gitlab.dev/group/docs/-/merge_requests/4', repo: 'group/docs' },
      { id: 'p3', number: 3, state: 'draft', title: 'Draft work', html_url: 'https://gitlab.dev/group/docs/-/merge_requests/3', repo: 'group/docs' },
    ];
    serveGrouped([issue('a', { merge_requests: requests, merge_request_count: 5, merge_requests_span_repos: true })]);
    const openExternal = vi.fn();
    vi.stubGlobal('electronAPI', { openExternal });
    function Pathname() {
      const { pathname } = useLocation();
      return <span data-testid="request-route">{pathname}</span>;
    }
    try {
      render(<MemoryRouter initialEntries={['/team/s-merge-requests/issues']}><IssuesView spaceId={spaceId} /><Pathname /></MemoryRouter>);
      await screen.findByText('title a');
      expect(screen.queryByTestId('issue-mr-chips')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'display.label' }));
      const setting = await screen.findByRole('switch', { name: 'pr.title' });
      expect(setting.getAttribute('aria-checked')).toBe('false');
      fireEvent.click(setting);
      const chips = await screen.findByTestId('issue-mr-chips');
      const links = within(chips).getAllByRole('link');
      expect(links.map((link) => link.getAttribute('data-mr-state'))).toEqual(requests.slice(0, shown).map((request) => request.state));
      expect(links[0].textContent).toBe('app!5');
      expect(within(chips).getByTestId('issue-mr-overflow').textContent).toBe(`+${5 - shown}`);
      if (mode === 'table') {
        expect(screen.getByRole('columnheader', { name: /^pr\.title/ })).toBeTruthy();
      } else {
        expect(screen.queryByRole('columnheader', { name: /^pr\.title/ })).toBeNull();
      }
      fireEvent.click(links[0]);
      expect(openExternal).toHaveBeenCalledWith(requests[0].html_url);
      expect(screen.getByTestId('request-route').textContent).toBe('/team/s-merge-requests/issues');
      await waitFor(() => {
        const saved = JSON.parse(localStorage.getItem(storageKey)!);
        expect(mode === 'table' ? saved.columns.includes('pull_requests') : saved.card.pullRequests).toBe(true);
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('manual order shows under status grouping; grouping by assignee shows 「created」, drops 「manual」, and flips with the direction button', async () => {
    const onConfig = vi.fn();
    const { rerender } = render(<DisplayMenu config={DEFAULT_CONFIG} onConfig={onConfig} columns={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'display.label' }));
    expect(screen.getByRole('button', { name: 'sort.label' }).textContent).toBe('sort.position');
    rerender(<DisplayMenu config={{ ...DEFAULT_CONFIG, grouping: 'assignee' }} onConfig={onConfig} columns={[]} />);
    expect(screen.getByRole('button', { name: 'sort.label' }).textContent).toBe('sort.created_at');
    fireEvent.click(screen.getByRole('button', { name: 'sort.direction' }));
    expect(onConfig).toHaveBeenLastCalledWith({ sort: 'created_at', direction: 'asc' });
    // 选项列表：有「更新时间」，没有「手动」
    fireEvent.click(screen.getByRole('button', { name: 'sort.label' }));
    const list = await waitFor(() => {
      const el = document.querySelector('[role="listbox"][aria-label="sort.label"]');
      if (!el) throw new Error('排序下拉没打开');
      return el as HTMLElement;
    });
    const optionNames = [...list.querySelectorAll('[role="option"]')].map((o) => o.textContent);
    expect(optionNames).toContain('sort.updated_at');
    expect(optionNames).not.toContain('sort.position');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    // 切回按状态分组：「手动」还在，没有方向按钮
    rerender(<DisplayMenu config={DEFAULT_CONFIG} onConfig={onConfig} columns={[]} />);
    expect(screen.getByRole('button', { name: 'sort.label' }).textContent).toBe('sort.position');
    expect(screen.queryByRole('button', { name: 'sort.direction' })).toBeNull();
  });
});

describe('看板列菜单隐藏列', () => {
  it('the column 「…」 menu hides that status column', async () => {
    const onHideStatus = vi.fn();
    render(<IssueBoardView issues={[]} onOpen={() => {}} onMove={() => {}} reorderable={false} onHideStatus={onHideStatus} />);
    const menu = document.querySelector('section[data-status="cancelled"] [aria-label="group.menu"]') as HTMLElement;
    openMenu(menu);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'group.hide' }));
    expect(onHideStatus).toHaveBeenCalledWith('cancelled');
  });
});

describe('表格状态按钮：点开才挂选项，选中即改', () => {
  it('the status cell mounts its options only on click, and picking one sends the status change without opening the issue', () => {
    const onEdit = vi.fn();
    const onOpen = vi.fn();
    const target = issue('a');
    render(
      <IssueTableView
        issues={[target]}
        config={{ ...DEFAULT_CONFIG, columns: ['title', 'status'] as typeof DEFAULT_CONFIG.columns }}
        onConfig={() => {}}
        onOpen={onOpen}
        onEdit={onEdit}
        selected={new Set()}
        onSelect={() => {}}
      />,
    );
    const row = document.querySelector('tr[data-issue-id="a"]') as HTMLElement;
    expect(row.querySelector('[data-deferred-popup]')).not.toBeNull();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    fireEvent.click(within(row).getByRole('button', { name: 'field.status' }));
    const names = screen.getAllByRole('option').map((o) => o.textContent ?? '');
    for (const want of ['statusName.todo', 'statusName.in_progress', 'statusName.cancelled']) expect(names.some((n) => n.includes(want))).toBe(true);
    fireEvent.click(screen.getByRole('option', { name: /statusName\.in_progress/ }));
    expect(onEdit.mock.calls.at(-1)?.slice(0, 2)).toEqual([target, { status: 'in_progress' }]);
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe('筛选菜单每项的任务数随服务端返回', () => {
  it('the priority menu shows each option its count, and picking 「高」 sends it to the facets request', async () => {
    get.mockImplementation(async (path: string) => {
      const p = String(path);
      if (p.includes('/issues/facets'))
        return {
          total: 3,
          facets: {
            status: p.includes('priority=high') ? { in_progress: 1, todo: 1 } : { in_progress: 2, todo: 1 },
            priority: { high: 2, low: 1 },
            assignee: {},
            creator: {},
            project: {},
            label: {},
          },
        };
      if (p.includes('/issue-views') || p.includes('/pins')) return [];
      return { issues: [issue('a', { priority: 'high' }), issue('b', { priority: 'low' })], total: 2 };
    });
    localStorage.setItem('team.issues.view.s-facet', JSON.stringify({ mode: 'list' }));
    render(
      <MemoryRouter>
        <IssuesView spaceId="s-facet" />
      </MemoryRouter>,
    );
    await screen.findByText('title a');
    fireEvent.keyDown(screen.getByRole('button', { name: 'filter.label' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /field\.priority/ }));
    await waitFor(() => expect(screen.getAllByTestId('facet-count').map((n) => n.textContent)).toEqual(expect.arrayContaining(['2', '1'])));
    // 选项在 OptionsPicker 的 listbox 里；options 的名字带着 aria-hidden 的数字，这里按文字找
    const list = await waitFor(() => {
      const el = document.querySelector('[role="listbox"][aria-label="field.priority"]');
      if (!el) throw new Error('没有打开「优先级」下拉');
      return el as HTMLElement;
    });
    fireEvent.click([...list.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent?.startsWith('priority.high')) as HTMLElement);
    await waitFor(() =>
      expect(get.mock.calls.some(([p]) => String(p).includes('/issues/facets') && String(p).includes('priority=high'))).toBe(true),
    );
    // 本维度的数字不由客户端算：请求带上了「高」，数字来自服务端返回（服务端本维度不收窄，见 server/tests/test_team_issues.py）
    expect(screen.getAllByTestId('facet-count').map((n) => n.textContent)).toEqual(expect.arrayContaining(['2', '1']));
  });
});
