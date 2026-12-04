// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useIssues, type IssueFilters } from '../issues/useIssues';
import { teamQueryClient } from '../query/client';
import { projectKeys } from '../query/queries';
import { projectDetailKeys } from '../query/pageQueries';
import { recentItems, rememberRecent } from '../search/recent';
import { simulateMenuExitAnimation } from '@/components/ui/__tests__/menuExitAnimation';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, args?: { from?: string; to?: string }) => k === 'activity.status_transition'
    ? k + ' ' + args?.from + ' ' + args?.to
    : k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('../api', async (orig) => ({
  ...(await orig<typeof import('../api')>()),
  teamApi: api,
  qs: (p: Record<string, string>) => {
    const parts = Object.entries(p).filter(([, v]) => v);
    return parts.length ? `?${parts.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}` : '';
  },
}));
type TeamEvent = { type: string; payload?: unknown };
/** 订阅了 Team 事件的回调（每次渲染一份，全记下来一起发；每条用例前清空） */
const teamEvents = vi.hoisted(() => new Set<(e: { type: string; payload?: unknown }) => void>());
vi.mock('../events', () => ({ useTeamEvents: (h: (e: TeamEvent) => void) => { teamEvents.add(h); } }));
const { toastError, toastSuccess } = vi.hoisted(() => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { error: toastError, success: toastSuccess, warning: vi.fn(), info: vi.fn() } }));
const account = vi.hoisted(() => ({ id: '' }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: account.id ? { id: account.id } : null }) }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
// 任务区就是任务页的 IssuesView（它自己的用例在 issue-views/__tests__），这里只看项目详情怎么接它
const issuesViewProps = vi.hoisted(() => ({
  current: null as null | Record<string, unknown>,
  loadIssues: false,
}));
vi.mock('../issues/IssuesView', () => ({
  IssuesView: (props: Record<string, unknown>) => {
    issuesViewProps.current = props;
    // 工具条（toolbarExtra）和空状态分开放，测试能分清「常驻」和「只在空状态里」
    return (
      <div data-testid="issues-view">
        <div data-testid="issues-toolbar">{props.toolbarExtra as ReactNode}</div>
        <div data-testid="issues-empty">{props.empty as ReactNode}</div>
        {issuesViewProps.loadIssues && <ProjectBoardIssues spaceId={props.spaceId as string} filters={props.fixed as IssueFilters} />}
      </div>
    );
  },
}));
vi.mock('../issues/CreateIssueDialog', () => ({
  CreateIssueDialog: ({ open, defaults }: { open: boolean; defaults?: Record<string, unknown> }) =>
    open ? <div data-testid="create-issue">{JSON.stringify(defaults)}</div> : null,
}));

import { TeamApiError } from '../api';
import { ProjectDetailPage } from '../pages/ProjectDetailPage';
import { ProjectsPage } from '../pages/ProjectsPage';
import { IssueCatalogProvider, SpaceCatalogProvider } from '../issues/catalog';
import { CreateProjectDialog } from '../projects/CreateProjectDialog';
import { gitUrlProblem, resourceFailure, resourceMode, resourceTitle, runErrorDetail, splitGitUrlRef, usePinnedProjects } from '../projects/model';
import { ResourceDialog } from '../projects/ResourceDialog';

function ProjectBoardIssues({ spaceId, filters }: { spaceId: string; filters: IssueFilters }) {
  const { issues } = useIssues(spaceId, filters, { groupBy: 'status' });
  return <ul data-testid="project-board-issues">{issues.map((issue) => <li key={issue.id}>{issue.title}</li>)}</ul>;
}

const PROJECT = {
  id: 'p1', space_id: 's1', title: 'Tapeout', description: 'goal', icon: '🚀', status: 'in_progress', priority: 'high',
  lead_type: 'employee', lead_id: 'e1', start_date: null, due_date: null, created_at: '2026-10-01T00:00:00Z',
  issue_count: 3, cancelled_count: 0, done_count: 1, resource_count: 2,
};
const RESOURCES = [
  { id: 'r1', project_id: 'p1', kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.x/chip.git', ref: 'main' }, label: '', position: 0 },
  { id: 'r2', project_id: 'p1', kind: 'ssh', ref: { host_id: 'deploy@10.0.0.5', host: '10.0.0.5', port: 22, user: 'deploy', auth: 'password', dir: '/data/chip' }, has_secret: true, label: '', position: 1 },
];

function Where() {
  const { pathname, search } = useLocation();
  return <><div data-testid="where">{pathname}</div><div data-testid="where-search">{search}</div></>;
}

function respond(role = 'owner', extra: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    '/team/v1/spaces/s1': { id: 's1', role },
    '/team/v1/spaces/s1/members': [{ user_id: 'u1', display_name: 'Alice', kind: 'human' }],
    '/team/v1/spaces/s1/employees?include_archived=true': [{ id: 'e1', name: 'Eve' }],
    '/team/v1/spaces/s1/employees': [{ id: 'e1', name: 'Eve' }],
    '/team/v1/spaces/s1/pins': [],
    '/team/v1/spaces/s1/projects': [PROJECT],
    '/team/v1/projects/p1': PROJECT,
    '/team/v1/projects/p1/resources': RESOURCES,
    '/team/v1/projects/p1/progress': {
      scope: 3, completed: 1, started: 1, cancelled: 0,
      history: [{ date: '2026-11-01', scope: 3, completed: 0, started: 1 },
        { date: '2026-11-25', scope: 3, completed: 1, started: 1 }],
      completion_date: '2026-12-25', assignees: [{ key: 'employee:e1', count: 1, completed: 1 }],
      labels: [{ key: 'none', count: 3, completed: 1 }],
    },
    '/team/v1/projects/p1/activity': { entries: [], next_cursor: null },
    '/team/v1/spaces/s1/issues?project=p1': {
      issues: [
        { id: 'i1', identifier: 'S-1', title: 'RTL', status: 'todo', status_name: 'Todo', priority: 'none', assignee_type: 'employee', assignee_id: 'e1' },
        { id: 'i2', identifier: 'S-2', title: 'DRC', status: 'done', status_name: 'Done', priority: 'none', assignee_type: null, assignee_id: null },
      ],
      total: 2,
    },
    '/team/v1/employees/e1/ssh-hosts': [{ id: 'eda1', host: '10.0.0.5', user: 'eve' }],
    '/team/v1/spaces/s1/vcs/connections': [{ id: 'c1', provider: 'gitlab', instance_url: 'http://gitlab.x', repo_namespace: 'kwork-projects' }],
    // 接口按创建时间倒序：i1 最新一次失败；i2 先失败后又成功，不算
    '/team/v1/spaces/s1/runs?limit=500': [
      { id: 'run3', issue_id: 'i2', status: 'completed', employee_name: 'Eve', failure_reason: null, error: null },
      {
        id: 'run2', issue_id: 'i1', status: 'failed', employee_name: 'Eve', failure_reason: 'environment_prepare_failed',
        error: "Cloning into 'chip'...\nfatal: unable to access 'https://gitlab.x/chip.git/': Could not resolve host: gitlab.x",
      },
      { id: 'run1', issue_id: 'i2', status: 'failed', employee_name: 'Eve', failure_reason: 'process_failure', error: null },
    ],
    ...extra,
  };
  api.get.mockImplementation(async (path: string) => {
    if (path in routes) return routes[path];
    throw new Error(`unexpected ${path}`);
  });
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/team/:spaceId/projects" element={<SpaceCatalogProvider><ProjectsPage /></SpaceCatalogProvider>} />
        <Route path="/team/:spaceId/projects/:projectId" element={<SpaceCatalogProvider><ProjectDetailPage /></SpaceCatalogProvider>} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  teamQueryClient.clear();
  account.id = '';
  localStorage.clear();
  teamEvents.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  toastSuccess.mockClear();
  issuesViewProps.current = null;
  issuesViewProps.loadIssues = false;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'linux',
    showOpenDirectoryDialog: vi.fn(async () => ({ canceled: false, path: 'C:\\work\\chip-proj' })),
    team: { uploadFolder: vi.fn(async () => ({ blob: { id: 'tblob_9', filename: 'chip-proj.zip' }, skippedDirs: [] })) },
  };
});

afterEach(cleanup);

describe('ProjectsPage', () => {
  it.each(['', '?archived=1'])('returns to both saved offsets in the projects table %s', async (search) => {
    respond('owner', { '/team/v1/spaces/s1/projects?archived=true': [{ ...PROJECT, archived_at: '2026-11-20T00:00:00Z' }] });
    renderAt(`/team/s1/projects${search}`);
    const heading = await screen.findByText('Tapeout');
    const tableScroll = heading.closest('table')!.parentElement!;
    tableScroll.scrollTop = 360;
    tableScroll.scrollLeft = 112;
    fireEvent.scroll(tableScroll);
    fireEvent.click(heading);

    fireEvent.click(await screen.findByRole('button', { name: 'page.title' }));
    const returned = await screen.findByText('Tapeout');
    expect(returned.closest('table')!.parentElement!.scrollTop).toBe(360);
    expect(returned.closest('table')!.parentElement!.scrollLeft).toBe(112);
    expect(screen.getByTestId('where-search').textContent).toBe(search);
  });

  it('lists projects with progress, lead and issue count; search filters locally (title or pinyin)', async () => {
    respond();
    renderAt('/team/s1/projects');
    expect(await screen.findByText('Tapeout')).toBeTruthy();
    expect(screen.getByText('1/3')).toBeTruthy();
    expect(await screen.findByText('Eve')).toBeTruthy();
    expect(screen.getByText('status.in_progress')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'field.createdAt' })).toBeTruthy();

    api.get.mockClear();
    fireEvent.change(screen.getByLabelText('page.search'), { target: { value: 'chip' } });
    expect(await screen.findByText('page.noMatch')).toBeTruthy();
    expect(api.get).not.toHaveBeenCalledWith(expect.stringContaining('?q='));
  });

  it.each([
    ['table', 6],
    ['cards', 8],
  ])('first load in %s mode draws the skeleton, not the empty state; empty shows once loaded', async (mode, rows) => {
    localStorage.setItem('team.projects.view.s1', JSON.stringify({ mode }));
    let release: (v: unknown) => void = () => {};
    respond('owner', { '/team/v1/spaces/s1/projects': new Promise((r) => (release = r)) });
    const { container } = renderAt('/team/s1/projects');
    await waitFor(() => expect(container.querySelectorAll('[data-skeleton]').length).toBeGreaterThanOrEqual(rows));
    expect(screen.queryByText('page.empty')).toBeNull();
    expect(screen.queryByText('page.noMatch')).toBeNull();
    await act(async () => release([]));
    await screen.findByText('page.empty');
    expect(container.querySelector('[data-skeleton]')).toBeNull();
  });

  it('marks rows with failed runs and digital employees at work', async () => {
    respond('owner', {
      '/team/v1/spaces/s1/issues?sort=updated_at&direction=desc&limit=500': {
        issues: [
          { id: 'i1', project_id: 'p1' },
          { id: 'i2', project_id: 'p1' },
        ],
      },
      '/team/v1/spaces/s1/runs?status=active&limit=500': [{ issue_id: 'i2', employee_id: 'e1', employee_name: 'Eve' }],
    });
    renderAt('/team/s1/projects');
    // i1 最近一次运行失败，i2 有 Eve 在跑
    expect((await screen.findByTestId('project-row-failed')).textContent).toBe('page.failed');
    expect((await screen.findByTestId('project-row-working')).getAttribute('title')).toBe('page.workingHint');
    expect(screen.getByTestId('project-row-working').querySelector('.session-status-breathing')).toBeNull();
    // 徽标跟在状态后面，名称列只放名字
    expect(screen.getByTestId('project-row-failed').closest('td')?.textContent).toContain('status.');
    expect(screen.getByText('Tapeout').closest('td')?.querySelector('[data-testid^="project-row-"]')).toBeNull();
  });

  it('opens the project when a row is clicked', async () => {
    respond();
    renderAt('/team/s1/projects');
    fireEvent.click(await screen.findByText('Tapeout'));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects/p1');
  });

  it('shows an icon and a 「new project」 button when there are no projects', async () => {
    respond('owner', { '/team/v1/spaces/s1/projects': [] });
    renderAt('/team/s1/projects');
    expect(await screen.findByText('page.empty')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /page\.new/ }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('hides created-at and issue count when narrow, then the lead when narrower', async () => {
    let width = 700;
    const g = globalThis as unknown as { ResizeObserver: unknown };
    const saved = g.ResizeObserver;
    g.ResizeObserver = class {
      constructor(private cb: (e: Array<{ contentRect: { width: number } }>) => void) {}
      observe() {
        this.cb([{ contentRect: { width } }]);
      }
      disconnect() {}
    };
    try {
      respond();
      const { unmount } = renderAt('/team/s1/projects');
      expect(await screen.findByText('Tapeout')).toBeTruthy();
      expect(screen.queryByRole('columnheader', { name: 'field.createdAt' })).toBeNull();
      expect(screen.queryByRole('columnheader', { name: 'field.issues' })).toBeNull();
      expect(screen.getByRole('columnheader', { name: 'field.lead' })).toBeTruthy();
      unmount();
      width = 500;
      renderAt('/team/s1/projects');
      expect(await screen.findByText('Tapeout')).toBeTruthy();
      expect(screen.queryByRole('columnheader', { name: 'field.lead' })).toBeNull();
    } finally {
      g.ResizeObserver = saved;
    }
  });

  it('row menu says 置顶 / 重命名 / 删除 like Solo; rename edits the name in place', async () => {
    const animate = simulateMenuExitAnimation();
    respond('owner');
    api.patch.mockResolvedValue({ ...PROJECT, title: 'Tapeout 2' });
    renderAt('/team/s1/projects');
    await screen.findByText('Tapeout');
    fireEvent.keyDown(screen.getByLabelText('page.rowMenu'), { key: 'Enter' });
    const menu = await screen.findByRole('menu');
    animate(menu, 'start');
    expect((await screen.findAllByRole('menuitem')).map((n) => n.textContent?.trim())).toEqual([
      'action.rename',
      'action.pin',
      'action.archiveProject',
      'action.deleteProject',
    ]);
    const rename = screen.getByRole('menuitem', { name: 'action.rename' });
    fireEvent.click(rename);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(menu.isConnected).toBe(true);
    expect(screen.queryByLabelText('field.title')).toBeNull();
    fireEvent.pointerMove(rename, { pointerType: 'mouse' });
    animate(menu, 'end');
    const input = await screen.findByLabelText('field.title');
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'Tapeout 2' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/p1', { title: 'Tapeout 2' }));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects');
  });

  it('right-clicking a project row opens the same menu as 「⋮」', async () => {
    respond('owner');
    renderAt('/team/s1/projects');
    fireEvent.contextMenu(await screen.findByText('Tapeout'), { clientX: 5, clientY: 5 });
    expect((await screen.findAllByRole('menuitem')).map((n) => n.textContent?.trim())).toEqual([
      'action.rename',
      'action.pin',
      'action.archiveProject',
      'action.deleteProject',
    ]);
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects');
    fireEvent.click(screen.getByRole('menuitem', { name: 'action.rename' }));
    expect(await screen.findByLabelText('field.title')).toBe(document.activeElement);
  });

  const SECOND = { ...PROJECT, id: 'p2', title: 'Alpha', status: 'planned', priority: 'low', lead_type: null, lead_id: null,
    created_at: '2026-09-01T00:00:00Z', issue_count: 0, cancelled_count: 0, done_count: 0 };
  const titles = () => screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[1].textContent?.replace('🚀', ''));

  it('filters by status / priority / lead, sorts by clicking a header, hides columns (Multica projects toolbar)', async () => {
    respond('owner', { '/team/v1/spaces/s1/projects': [PROJECT, SECOND] });
    renderAt('/team/s1/projects');
    await screen.findByText('Alpha');
    // 默认按创建时间倒序
    expect(titles()).toEqual(['Tapeout', 'Alpha']);
    fireEvent.click(screen.getByRole('button', { name: 'field.title' }));
    expect(titles()).toEqual(['Alpha', 'Tapeout']);
    expect(screen.getByRole('columnheader', { name: 'field.title' }).getAttribute('aria-sort')).toBe('ascending');
    fireEvent.click(screen.getByRole('button', { name: 'field.title' }));
    expect(titles()).toEqual(['Tapeout', 'Alpha']);

    fireEvent.keyDown(screen.getByRole('button', { name: 'list.filter' }), { key: 'Enter' });
    const filterPanel = await screen.findByRole('menu', { name: 'list.filter' });
    fireEvent.click(within(filterPanel).getByRole('menuitem', { name: 'field.status' }));
    fireEvent.click(await screen.findByRole('option', { name: /status\.planned/ }));
    await waitFor(() => expect(screen.queryByText('Tapeout')).toBeNull());
    expect(screen.getByText('Alpha')).toBeTruthy();
    expect(screen.getByText('list.resultCount')).toBeTruthy();
    // 负责人一维只列有人负责的那一个
    fireEvent.click(within(filterPanel).getByRole('menuitem', { name: 'field.lead' }));
    expect((await screen.findAllByRole('option', { name: /Eve/ })).length).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'list.clearFilters' }));
    await screen.findByText('Tapeout');

    fireEvent.click(screen.getByRole('button', { name: 'list.display' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'field.progress' }));
    expect(screen.queryByRole('columnheader', { name: 'field.progress' })).toBeNull();
    expect(JSON.parse(localStorage.getItem('team.projects.view.s1') ?? '{}').hidden).toEqual(['start_date', 'due_date', 'last_activity_at', 'progress']);
  });

  it('switches to a board; the view is remembered per space', async () => {
    respond('owner', { '/team/v1/spaces/s1/projects': [PROJECT, SECOND] });
    const { unmount } = renderAt('/team/s1/projects');
    await screen.findByText('Alpha');
    fireEvent.click(screen.getByRole('button', { name: 'list.view' }));
    fireEvent.click(await screen.findByRole('option', { name: 'view.board' }));
    expect(await screen.findAllByTestId('project-card')).toHaveLength(2);
    expect(screen.queryByRole('table')).toBeNull();
    unmount();
    renderAt('/team/s1/projects');
    expect(await screen.findAllByTestId('project-card')).toHaveLength(2);
    fireEvent.click(screen.getByText('Tapeout'));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects/p1');
  });

  it('opens projects from an old folder grouping with the default board columns', async () => {
    localStorage.setItem('team.projects.view.s1', JSON.stringify({ mode: 'board', group: 'folder' }));
    respond('owner', { '/team/v1/spaces/s1/projects/preferences': null });
    renderAt('/team/s1/projects');
    const column = await screen.findByRole('region', { name: 'status.in_progress' });
    expect(await within(column).findByText('Tapeout')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'view.groupBy' }));
    expect((await screen.findAllByRole('option')).map((item) => item.textContent)).toEqual([
      'field.status', 'field.priority', 'field.lead',
    ]);
  });

  it('applies another device’s view preferences and saves a moved board card', async () => {
    const preferences = '/team/v1/spaces/s1/projects/preferences';
    const projects = [PROJECT];
    respond('owner', {
      '/team/v1/spaces/s1/projects': projects,
      [preferences]: { mode: 'board', group: 'status', sort: 'created_at', dir: 'desc', hidden: [], filters: {} },
    });
    api.put.mockResolvedValue({});
    api.patch.mockImplementation(async (_p: string, body: Record<string, unknown>) => {
      const updated = { ...projects[0], ...body };
      projects[0] = updated;
      return updated;
    });
    renderAt('/team/s1/projects');
    const card = await screen.findByTestId('project-card');
    const column = screen.getByRole('region', { name: 'status.completed' });
    const transfer = {
      payload: '',
      types: ['application/kwork-team-project'],
      setData: vi.fn((_mime: string, id: string) => { transfer.payload = id; }),
      getData: vi.fn(() => transfer.payload),
    };
    fireEvent.dragStart(card, { dataTransfer: transfer });
    fireEvent.drop(column, { dataTransfer: transfer });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/p1', { status: 'completed' }));
    expect(await within(column).findByText('Tapeout')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'view.groupBy' }));
    fireEvent.click(await screen.findByRole('option', { name: 'field.priority' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith(preferences, expect.objectContaining({ mode: 'board', group: 'priority' })));
  });

  it('batch: warn before deleting a private project and keep unconfirmed deletions available to retry', async () => {
    respond('owner', { '/team/v1/spaces/s1/projects': [PROJECT, { ...SECOND, visibility: 'private' }] });
    api.del.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({});
    for (const project of [PROJECT, SECOND]) {
      teamQueryClient.setQueryData(projectDetailKeys.detail('s1', project.id), project);
      rememberRecent('s1', { type: 'project', id: project.id, title: project.title, icon: project.icon });
    }
    renderAt('/team/s1/projects');
    await screen.findByText('Alpha');
    fireEvent.click(screen.getByRole('checkbox', { name: 'list.selectAll' }));
    const bar = screen.getByRole('toolbar', { name: 'list.selected' });
    fireEvent.click(within(bar).getByRole('button', { name: /batch\.pin/ }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/pins', { item_type: 'project', item_id: 'p1' });
    expect(screen.queryByRole('toolbar')).toBeNull();

    for (const box of screen.getAllByRole('checkbox', { name: 'list.select' })) fireEvent.click(box);
    fireEvent.click(within(screen.getByRole('toolbar', { name: 'list.selected' })).getByRole('button', { name: /action\.delete/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'batch.deleteTitle' });
    const description = document.getElementById(dialog.getAttribute('aria-describedby') ?? '');
    expect(description?.textContent).toContain('action.deletePrivateHint');
    const remove = within(dialog).getByRole('button', { name: 'action.delete' });
    expect(api.del).not.toHaveBeenCalled();
    fireEvent.click(remove);
    expect(await within(dialog).findByText('boom')).toBeTruthy();
    expect(within(dialog).getByText('batch.deletePartial')).toBeTruthy();
    expect(api.del).toHaveBeenCalledTimes(2);
    expect(api.del).toHaveBeenCalledWith('/team/v1/projects/p1');
    expect(api.del).toHaveBeenCalledWith('/team/v1/projects/p2');
    const last = api.del.mock.lastCall;
    const failedId = String(last?.[0]).split('/').at(-1)!;
    const deletedId = [PROJECT.id, SECOND.id].find((id) => id !== failedId)!;
    expect(teamQueryClient.getQueryData(projectDetailKeys.detail('s1', deletedId))).toBeUndefined();
    expect(teamQueryClient.getQueryData(projectDetailKeys.detail('s1', failedId))).toBeDefined();
    expect(recentItems('s1').map(({ id }) => id)).toEqual([failedId]);
    fireEvent.click(remove);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(api.del).toHaveBeenCalledTimes(3);
    expect(api.del.mock.lastCall).toEqual(last);
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('batch: members can select but get no delete', async () => {
    respond('member', { '/team/v1/spaces/s1/projects': [PROJECT, SECOND] });
    renderAt('/team/s1/projects');
    await screen.findByText('Alpha');
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'list.select' })[0]);
    const bar = screen.getByRole('toolbar', { name: 'list.selected' });
    expect(within(bar).queryByRole('button', { name: /action\.delete/ })).toBeNull();
    expect(within(bar).getByRole('button', { name: /batch\.pin/ })).toBeTruthy();
  });

  it('opens a confirmation from the project row and only sends deletion once online', async () => {
    respond('owner');
    api.del.mockResolvedValue({ deleted: true });
    const connection = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      renderAt('/team/s1/projects');
      const row = (await screen.findByText('Tapeout')).closest('tr')!;
      fireEvent.keyDown(within(row).getByLabelText('page.rowMenu'), { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'action.deleteProject' }));
      const dialog = await screen.findByRole('alertdialog', { name: 'action.deleteTitle' });
      const remove = within(dialog).getByRole('button', { name: 'action.delete' });
      fireEvent.click(remove);
      expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', 'action.deleteOffline');
      expect(api.del).not.toHaveBeenCalled();
      connection.mockReturnValue(true);
      fireEvent.click(remove);
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(api.del).toHaveBeenCalledOnce();
      expect(screen.queryByText('Tapeout')).toBeNull();
    } finally {
      connection.mockRestore();
    }
  });

  it('archives and restores selected projects as a member and keeps archived projects on their own page', async () => {
    const projects = [PROJECT, SECOND];
    const archived = new Set<string>();
    const date = '2026-11-18T09:00:00Z';
    respond('member', { '/team/v1/spaces/s1/autopilots': [] });
    const previousGet = api.get.getMockImplementation()!;
    api.get.mockImplementation((path: string) => {
      if (path === '/team/v1/spaces/s1/projects') return projects.filter((project) => !archived.has(project.id));
      if (path === '/team/v1/spaces/s1/projects?archived=true') return projects.filter((p) => archived.has(p.id)).map((p) => ({ ...p, archived_at: date }));
      return previousGet(path);
    });
    api.put.mockImplementation(async (path: string, body: { archived: boolean }) => {
      const project = projects.find((p) => path === `/team/v1/projects/${p.id}/archive`)!;
      if (body.archived) archived.add(project.id);
      else archived.delete(project.id);
      return { ...project, archived_at: body.archived ? date : null, paused_autopilot_ids: [] };
    });
    renderAt('/team/s1/projects');
    await screen.findByText('Alpha');
    fireEvent.click(screen.getByRole('checkbox', { name: 'list.selectAll' }));
    fireEvent.click(within(screen.getByRole('toolbar', { name: 'list.selected' })).getByRole('button', { name: 'archive.confirm' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'archive.titleCount' });
    expect(within(dialog).getByText('archive.openIssues')).toBeTruthy();
    expect(within(dialog).getByText('archive.restoreHint')).toBeTruthy();
    expect(api.put).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'archive.confirm' }));
    await screen.findByText('page.empty');
    expect(api.put).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'page.archived' }));
    await screen.findByRole('columnheader', { name: 'archive.archivedAt' });
    expect(screen.getByText('Alpha')).toBeTruthy();
    expect(screen.getByText('Tapeout')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'list.selectAll' }));
    fireEvent.click(within(screen.getByRole('toolbar', { name: 'list.selected' })).getByRole('button', { name: 'archive.restore' }));
    await screen.findByText('page.archivedEmpty');
    expect(api.put.mock.calls.filter(([, body]) => !body.archived)).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'page.title' }));
    await screen.findByText('Tapeout');
    expect(screen.getByText('Alpha')).toBeTruthy();
  });

  it('archives an empty project with no active automations and exposes a working Undo', async () => {
    const project = { ...PROJECT, issue_count: 0, cancelled_count: 0, done_count: 0 };
    respond('member', {
      '/team/v1/spaces/s1/projects': [project],
      '/team/v1/spaces/s1/autopilots': [{ project_id: project.id, status: 'active', execution_mode: 'run_only' }],
    });
    api.put
      .mockResolvedValueOnce({ ...project, archived_at: '2026-11-18T09:00:00Z', paused_autopilot_ids: [] })
      .mockResolvedValueOnce({ ...project, archived_at: null, paused_autopilot_ids: [] });
    renderAt('/team/s1/projects');
    const row = (await screen.findByText('Tapeout')).closest('tr')!;
    fireEvent.keyDown(within(row).getByLabelText('page.rowMenu'), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'action.archiveProject' }));
    await screen.findByText('page.empty');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.put).toHaveBeenCalledWith('/team/v1/projects/p1/archive', { archived: true });
    const [, { action }] = toastSuccess.mock.lastCall!;
    expect(action.label).toBe('archive.undo');
    await act(async () => { action.onClick(); });
    await screen.findByText('Tapeout');
    expect(api.put).toHaveBeenLastCalledWith('/team/v1/projects/p1/archive', { archived: false });
  });
});

  it('in the table, status and priority change in place and never open the project', async () => {
    localStorage.setItem('team.projects.view.s1', JSON.stringify({ mode: 'table' }));
    respond('owner');
    api.patch.mockResolvedValue({});
    renderAt('/team/s1/projects');
    const row = (await screen.findByText('Tapeout')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByLabelText('field.status'));
    fireEvent.click(await screen.findByRole('option', { name: 'status.paused' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/p1', { status: 'paused' }));
    fireEvent.click(within(row).getByLabelText('field.priority'));
    fireEvent.click(await screen.findByRole('option', { name: 'priority.urgent' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/p1', { priority: 'urgent' }));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects');
  });

  it('on a card the same three properties change in place and never open the project', async () => {
    localStorage.setItem('team.projects.view.s1', JSON.stringify({ mode: 'cards' }));
    respond('owner');
    api.patch.mockResolvedValue({});
    renderAt('/team/s1/projects');
    const card = (await screen.findByTestId('project-card')).closest('[data-testid="project-card"]') as HTMLElement;
    fireEvent.click(within(card).getByLabelText('field.status'));
    fireEvent.click(await screen.findByRole('option', { name: 'status.paused' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/p1', { status: 'paused' }));
    fireEvent.click(within(await screen.findByTestId('project-card')).getByLabelText('field.priority'));
    fireEvent.click(await screen.findByRole('option', { name: 'priority.high' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/p1', { priority: 'high' }));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects');
  });

  it('a project name is searched by pinyin (full or initials); unrelated pinyin finds nothing', async () => {
    respond('owner', {
      '/team/v1/spaces/s1/projects': [
        { ...PROJECT, id: 'pz', title: '张三项目' },
        { ...PROJECT, id: 'pl', title: '李四项目' },
      ],
    });
    renderAt('/team/s1/projects');
    await screen.findByText('张三项目');
    const search = screen.getByLabelText('page.search');
    fireEvent.change(search, { target: { value: 'zhangsan' } });
    expect(screen.getByText('张三项目')).toBeTruthy();
    expect(screen.queryByText('李四项目')).toBeNull();
    fireEvent.change(search, { target: { value: 'zs' } });
    expect(screen.getByText('张三项目')).toBeTruthy();
    expect(screen.queryByText('李四项目')).toBeNull();
    fireEvent.change(search, { target: { value: 'lisi' } });
    expect(screen.getByText('李四项目')).toBeTruthy();
    expect(screen.queryByText('张三项目')).toBeNull();
    fireEvent.change(search, { target: { value: 'wangwu' } });
    expect(screen.queryByText('张三项目')).toBeNull();
    expect(screen.queryByText('李四项目')).toBeNull();
  });

describe('ProjectDetailPage', () => {
  it('opens activity and restores the last project tab on return', async () => {
    account.id = 'u1';
    respond('member', { '/team/v1/me': { id: 'u1', username: 'alice', display_name: 'Alice' } });
    const get = api.get.getMockImplementation()!;
    api.get.mockImplementation((path: string) => path === '/team/v1/projects/p1/activity'
      ? Promise.resolve({ entries: [{ id: 'a1', action: 'status_changed', created_at: '2026-11-24T10:00:00Z',
        actor_type: 'member', actor_id: 'u1', issue: { id: 'i1', identifier: 'ACM-1', title: 'Plan', status: 'done', status_category: 'done' },
        details: { from: 'in_progress', to: 'todo' } }], next_cursor: null })
      : get(path));
    renderAt('/team/s1/projects/p1');
    fireEvent.click(await screen.findByRole('button', { name: 'tabs.activity' }));
    expect((await screen.findAllByRole('button', { name: 'ACM-1 Plan' })).length).toBeGreaterThan(0);
    const rows = screen.getAllByRole('button', { name: 'ACM-1 Plan' }).map((button) => button.closest('li')!);
    for (const row of rows) {
      expect(row.querySelector<HTMLElement>('[data-avatar="member"]')?.style.borderRadius).toBe('4px');
      expect(row.querySelector('time')?.dateTime).toBe('2026-11-24T10:00:00Z');
      expect(row.querySelector('time')?.title).toBeTruthy();
      const task = within(row).getByRole('button', { name: 'ACM-1 Plan' });
      expect(task.getAttribute('aria-description')).toBe('statusName.done');
      expect(task.querySelector('svg')).toBeTruthy();
      expect(task.parentElement).toBe(row.querySelector('time')?.parentElement);
      expect(within(row).getByText('activity.status_transition statusName.in_progress statusName.todo')).toBeTruthy();
    }
    cleanup();
    renderAt('/team/s1/projects/p1');
    expect((await screen.findAllByRole('button', { name: 'ACM-1 Plan' })).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'tabs.overview' }));
    expect(await screen.findByText('insights.estimate')).toBeTruthy();
  });

  it('shows the project resources and drills into the unlabeled distribution without changing saved task filters', async () => {
    account.id = 'u1';
    const viewKey = 'team.issues.view.s1.project.p1';
    const savedFilters = JSON.stringify({ filters: { priority: ['urgent'] } });
    localStorage.setItem(viewKey, savedFilters);
    respond('owner', { '/team/v1/projects/p1': { ...PROJECT, due_date: '2026-12-01' } });
    renderAt('/team/s1/projects/p1');
    fireEvent.click(await screen.findByRole('button', { name: 'tabs.overview' }));
    expect(await screen.findByText('insights.weekly')).toBeTruthy();
    expect(screen.getByText('insights.deadline')).toBeTruthy();
    expect(screen.getByText('33%')).toBeTruthy();
    const properties = screen.getByRole('button', { name: 'detail.properties' });
    expect(properties.getAttribute('aria-expanded')).toBe('true');
    const aside = properties.closest('aside')!;
    expect(within(aside).getAllByRole('button', { expanded: true })[0]).toBe(properties);
    expect(within(aside).queryByTestId('project-resource')).toBeNull();
    expect(within(aside).queryByRole('button', { name: 'field.description' })).toBeNull();
    expect(within(aside).getByRole('radiogroup', { name: 'insights.distribution' }).classList.contains('cindy-segmented-full')).toBe(true);
    expect((await screen.findAllByTestId('project-resource')).map((row) => row.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('chip')]),
    );
    fireEvent.click(screen.getByRole('radio', { name: 'insights.label' }));
    fireEvent.click(screen.getByRole('button', { name: 'insights.unlabeled 1/3' }));
    expect(issuesViewProps.current?.transientFilters).toEqual({ label: ['none'], archived: true });
    expect(issuesViewProps.current?.fixed).toEqual({ project: ['p1'], status_category: ['unstarted', 'started', 'done'] });
    fireEvent.click(screen.getByRole('button', { name: 'insights.clearDistribution' }));
    expect(issuesViewProps.current?.transientFilters).toBeUndefined();
    expect(localStorage.getItem(viewKey)).toBe(savedFilters);
  });

  it('switches between accessible projects from the title and shows one continuous sidebar', async () => {
    const other = { ...PROJECT, id: 'p2', title: '发布计划' };
    respond('owner', {
      '/team/v1/spaces/s1/projects': [PROJECT, other],
      '/team/v1/projects/p2': other,
    });
    renderAt('/team/s1/projects/p1');
    await screen.findByRole('textbox', { name: 'detail.descriptionPlaceholder' });
    fireEvent.click(screen.getByRole('button', { name: 'page.switchProject' }));
    const search = await screen.findByPlaceholderText('page.search');
    // jsdom has no layout, so the picker can mark its popup detached. Assert the rows inside that popup.
    const list = search.parentElement!.querySelector('[role="listbox"]')!;
    expect(list.querySelector('[data-value="p1"]')?.getAttribute('aria-selected')).toBe('true');
    fireEvent.change(search, { target: { value: '发布' } });
    expect(list.querySelector('[data-value="p1"]')).toBeNull();
    const destination = list.querySelector('[data-value="p2"]');
    expect(destination?.textContent).toContain('发布计划');
    fireEvent.click(destination!);
    expect(await screen.findByRole('heading', { level: 2, name: '发布计划' })).toBeTruthy();
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects/p2');
    const sidebar = screen.getByTestId('project-aside-sections');
    expect(sidebar.querySelectorAll(':scope > section').length).toBeGreaterThan(1);
    expect(sidebar.querySelector('section.rounded-xl')).toBeNull();
  });

  it('draws a skeleton until the project arrives, says 「not found」 only on 404 and offers a retry on other failures', async () => {
    respond('member');
    const base = api.get.getMockImplementation()!;
    let answer: (v: unknown) => void = () => {};
    api.get.mockImplementation((path: string) => (path === '/team/v1/projects/p1' ? new Promise((r) => { answer = r; }) : base(path)));
    renderAt('/team/s1/projects/p1');
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(screen.queryByText('detail.notFound')).toBeNull();
    answer(PROJECT);
    expect((await screen.findByRole('button', { name: 'tabs.overview' })).getAttribute('aria-current')).toBe('page');
    fireEvent.click(screen.getByRole('button', { name: 'tabs.issues' }));
    expect(await screen.findByTestId('issues-view')).toBeTruthy();
    cleanup();
    teamQueryClient.clear();

    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/projects/p1') throw new TeamApiError('nf', 'not_found', 404);
      return base(path);
    });
    renderAt('/team/s1/projects/p1');
    expect(await screen.findByText('detail.notFound')).toBeTruthy();
    cleanup();
    teamQueryClient.clear();

    let fail = true;
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/projects/p1' && fail) throw new Error('boom');
      return base(path);
    });
    renderAt('/team/s1/projects/p1');
    const retry = await screen.findByRole('button', { name: 'state.retry' }, { timeout: 4000 });
    expect(screen.queryByText('detail.notFound')).toBeNull();
    fail = false;
    fireEvent.click(retry);
    expect((await screen.findByRole('button', { name: 'tabs.overview' })).getAttribute('aria-current')).toBe('page');
  });

  it('keeps the private project lead and saves member removals only on confirmation', async () => {
    respond('owner', {
      '/team/v1/projects/p1': { ...PROJECT, visibility: 'private', lead_type: 'member', lead_id: 'u1' },
      '/team/v1/projects/p1/members': { members: [{ user_id: 'u1' }, { user_id: 'u2' }], manager_id: 'u1' },
      '/team/v1/spaces/s1/members': [
        { user_id: 'u1', display_name: 'Alice', kind: 'human' },
        { user_id: 'u2', display_name: 'Bob', kind: 'human' },
      ],
    });
    renderAt('/team/s1/projects/p1');
    fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
    fireEvent.click(await screen.findByRole('button', { name: 'access.label' }));
    const alice = await screen.findByTitle('Alice');
    expect(within(alice.closest('li')!).getByText('access.manager')).toBeTruthy();
    expect(within(alice.closest('li')!).queryByRole('button')).toBeNull();
    const bob = await screen.findByTitle('Bob');
    const save = screen.getByRole('button', { name: 'access.save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(within(bob.closest('li')!).getByRole('button', { name: 'access.removeMember' }));
    expect(api.del).not.toHaveBeenCalled();
    fireEvent.click(save);
    await waitFor(() => expect(api.del).toHaveBeenCalledExactlyOnceWith('/team/v1/projects/p1/members/u2'));
  });

  it('embeds the issues view for this project (board by default, its own saved display), resources and failed runs', async () => {
    respond('member');
    renderAt('/team/s1/projects/p1');
    fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
    expect(await screen.findByTestId('issues-view')).toBeTruthy();
    expect(issuesViewProps.current).toMatchObject({
      spaceId: 's1',
      fixed: { project: ['p1'] },
      storageKey: 'team.issues.view.s1.project.p1',
      defaultMode: 'board',
    });
    const breadcrumb = screen.getByRole('heading', { level: 1 });
    expect(within(breadcrumb).getByRole('button', { name: 'page.title' })).toBeTruthy();
    expect(within(breadcrumb).queryByRole('button', { name: 'page.switchProject' })).toBeNull();
    const titleRow = screen.getByTestId('project-title-row');
    expect(within(titleRow).getByRole('button', { name: 'page.switchProject' })).toBeTruthy();
    expect(within(titleRow).getByRole('navigation', { name: 'tabs.label' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Tapeout' })).toBeTruthy();
    expect(screen.queryByTestId('project-resource')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'tabs.overview' }));
    await waitFor(() => expect(screen.getAllByTestId('project-resource')).toHaveLength(2));
    // 照 Multica 一个资源一行：名称（没填名称取仓库名 / 最后一级目录），类型和完整地址在名称的悬停提示里；不再有模式徽标
    expect(screen.queryByTestId('resource-mode')).toBeNull();
    const [git, ssh] = screen.getAllByTestId('project-resource');
    expect(within(git).getByTitle('resource.kind.git · https://gitlab.x/chip.git @ main').textContent).toBe('chip');
    expect(within(ssh).getByTitle('resource.kind.ssh · deploy@10.0.0.5:/data/chip').textContent).toBe('deploy@10.0.0.5');
    // 第二行只写最要紧的一条：Git 写分支，SSH 机器写 id:常用目录
    expect(within(git).getByText('main')).toBeTruthy();
    expect(within(git).queryByText('https://gitlab.x/chip.git @ main')).toBeNull();
    expect(within(ssh).getByText('deploy@10.0.0.5:/data/chip')).toBeTruthy();
    // 报错里是这个 Git 仓库的地址：只有它标红，写最近一次拉取失败
    expect(within(git).getByTestId('resource-failure').textContent).toContain('resource.lastFailure');
    expect(within(ssh).queryByTestId('resource-failure')).toBeNull();
    // 普通成员看不到删除
    expect(screen.queryByLabelText('action.deleteProject')).toBeNull();

    // i1 最近一次运行失败，i2 失败后又跑成功了
    fireEvent.click(await screen.findByTestId('project-failed-runs'));
    expect(await screen.findByText('Eve · failure.environment_prepare_failed')).toBeTruthy();
    expect(screen.getByText('failure.resolveHost')).toBeTruthy();
    expect(screen.queryByText('DRC')).toBeNull();
    fireEvent.click(screen.getByText('RTL'));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/issues/i1');
  });

  it.each([false, true])('没有实时事件时添加已有任务仍会更新看板（首次请求在途：%s）', async (initialLoadPending) => {
    const outside = { id: 'x1', identifier: 'S-9', title: 'Elsewhere', status: 'todo', status_category: 'unstarted', project_id: null };
    const inside = { ...outside, id: 'x2', identifier: 'S-8', title: 'Already here', project_id: 'p1' };
    let boardIssues = [inside];
    issuesViewProps.loadIssues = true;
    respond('member', {
      '/team/v1/spaces/s1/issues?sort=updated_at&direction=desc&limit=20': { issues: [outside, inside] },
    });
    const otherRoutes = api.get.getMockImplementation()!;
    let initialLoadStarted = false;
    let finishInitialLoad = () => {};
    api.get.mockImplementation(async (path: string) => {
      const url = new URL(path, 'https://kwork.test');
      if (url.pathname === '/team/v1/spaces/s1/issues' && url.searchParams.get('project') === 'p1' && url.searchParams.get('group_by') === 'status') {
        const response = { issues: boardIssues, total: boardIssues.length, groups: [{ key: 'todo', total: boardIssues.length }] };
        if (initialLoadPending && !initialLoadStarted) {
          initialLoadStarted = true;
          await new Promise<void>((resolve) => { finishInitialLoad = resolve; });
        }
        return response;
      }
      return otherRoutes(path);
    });
    api.patch.mockImplementation(async () => {
      const moved = { ...outside, project_id: 'p1' };
      boardIssues = [...boardIssues, moved];
      return moved;
    });
    renderAt('/team/s1/projects/p1');
    fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
    const board = within(await screen.findByTestId('project-board-issues'));
    if (initialLoadPending) await waitFor(() => expect(initialLoadStarted).toBe(true));
    else await board.findByText(inside.title);
    expect(board.queryByText(outside.title)).toBeNull();
    fireEvent.click(within(screen.getByTestId('issues-toolbar')).getByRole('button', { name: 'detail.addExistingIssue' }));
    const option = await screen.findByRole('option', { name: /Elsewhere/ });
    expect(screen.queryByRole('option', { name: /Already here/ })).toBeNull();
    fireEvent.click(option);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/x1', { project_id: 'p1' }));
    try {
      expect(await board.findByText(outside.title)).toBeTruthy();
    } finally {
      await act(async () => finishInitialLoad());
    }
    expect(board.getByText(outside.title)).toBeTruthy();
  });

  it('new issue from a board column is filed in this project', async () => {
    respond('member');
    renderAt('/team/s1/projects/p1');
    fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
    await screen.findByTestId('issues-view');
    const onCreate = issuesViewProps.current!.onCreate as (d: Record<string, unknown>) => void;
    act(() => onCreate({ status: 'in_review' }));
    expect(JSON.parse(screen.getByTestId('create-issue').textContent!)).toEqual({ status: 'in_review', project_id: 'p1' });
  });

  it('title is plain text until clicked; properties use pickers and PATCH', async () => {
    respond('owner');
    api.patch.mockImplementation(async (_p: string, body: Record<string, unknown>) => ({ ...PROJECT, ...body }));
    renderAt('/team/s1/projects/p1');
    fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
    // 单行省略，悬停看全名
    expect((await screen.findByRole('button', { name: 'Tapeout' })).getAttribute('title')).toBe('Tapeout');
    expect(screen.getByRole('heading', { level: 2, name: 'Tapeout' }).getAttribute('title')).toBe('Tapeout');
    fireEvent.click(screen.getByRole('button', { name: 'Tapeout' }));
    const input = screen.getByLabelText('field.title');
    fireEvent.change(input, { target: { value: 'Tapeout v2' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/p1', { title: 'Tapeout v2' }));

    fireEvent.click(screen.getAllByLabelText('field.status')[0]);
    fireEvent.click(await screen.findByRole('option', { name: 'status.paused' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/p1', { status: 'paused' }));
  });

  it('a property change shows at once; when the PATCH fails it goes back and a toast says why', async () => {
    respond('owner');
    let fail: (e: Error) => void = () => {};
    api.patch.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    renderAt('/team/s1/projects/p1');
    fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
    const status = (await screen.findAllByLabelText('field.status'))[0];
    const before = status.textContent;
    fireEvent.click(status);
    fireEvent.click(await screen.findByRole('option', { name: 'status.paused' }));
    await waitFor(() => expect(screen.getAllByLabelText('field.status')[0].textContent).not.toBe(before));
    fail(new Error('boom'));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('boom'));
    expect(screen.getAllByLabelText('field.status')[0].textContent).toBe(before);
  });

  it('清空项目标题后失焦：不保存，提示「项目名称不能为空」，标题恢复原名', async () => {
    respond('owner');
    api.patch.mockImplementation(async (_p: string, body: Record<string, unknown>) => ({ ...PROJECT, ...body }));
    renderAt('/team/s1/projects/p1');
    fireEvent.click(await screen.findByRole('button', { name: 'Tapeout' }));
    const input = screen.getByLabelText('field.title');
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.blur(input);
    expect(toastError).toHaveBeenCalledWith('detail.titleEmpty');
    expect(api.patch).not.toHaveBeenCalledWith('/team/v1/projects/p1', expect.anything());
    expect(await screen.findByRole('button', { name: 'Tapeout' })).toBeTruthy();
  });

  it('「rename project」 in the header menu edits the title in place', async () => {
    respond('member');
    api.patch.mockImplementation(async (_p: string, body: Record<string, unknown>) => ({ ...PROJECT, ...body }));
    renderAt('/team/s1/projects/p1');
    await screen.findByRole('heading', { level: 2, name: 'Tapeout' });
    fireEvent.keyDown(screen.getByLabelText('page.rowMenu'), { key: 'Enter' });
    expect((await screen.findAllByRole('menuitem')).map((n) => n.textContent?.trim())).toEqual(['action.rename', 'action.pin', 'action.archiveProject']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'action.rename' }));
    const input = await screen.findByLabelText('field.title');
    fireEvent.change(input, { target: { value: 'Tapeout v3' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/p1', { title: 'Tapeout v3' }));
  });

  it('editing a resource that failed to fetch marks the culprit field; switching AWB ↔ SSH replaces the resource', async () => {
    respond('owner');
    api.post.mockResolvedValue({ id: 'r9' });
    api.del.mockResolvedValue({ deleted: true });
    renderAt('/team/s1/projects/p1');
    await waitFor(() => expect(screen.getAllByTestId('project-resource')).toHaveLength(2));
    const [git, ssh] = screen.getAllByTestId('project-resource');
    fireEvent.click(within(within(git).getByTestId('resource-failure')).getByText('action.edit'));
    const dialog = await screen.findByRole('dialog');
    // 编辑只能在已有仓库和 SSH 之间换（新建仓库只在添加时；SVN 暂时隐藏）
    expect(within(dialog).getAllByRole('radio')).toHaveLength(2);
    const url = within(dialog).getByLabelText('resource.gitUrl');
    expect(url.getAttribute('aria-invalid')).toBe('true');
    expect(within(dialog).getByText('resource.lastFailure')).toBeTruthy();
    fireEvent.change(url, { target: { value: 'https://gitlab.y/chip.git' } });
    expect(url.getAttribute('aria-invalid')).toBeNull();
    expect(within(dialog).queryByText('resource.lastFailure')).toBeNull();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 没出问题的 SSH 资源：不标红；换成 Git 仓库保存 = 加新的、删旧的
    fireEvent.click(within(ssh).getByLabelText('resource.edit'));
    const d2 = await screen.findByRole('dialog');
    expect((within(d2).getByLabelText('resource.sshDir') as HTMLInputElement).value).toBe('/data/chip');
    expect(within(d2).getByText('resource.secretKeepHint')).toBeTruthy();
    fireEvent.click(within(d2).getByRole('radio', { name: 'resource.choice.git' }));
    fireEvent.change(within(d2).getByLabelText('resource.gitUrl'), { target: { value: 'https://gitlab.x/new.git' } });
    fireEvent.click(within(d2).getByText('action.save'));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/project-resources/r2'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/projects/p1/resources', { kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.x/new.git' } });
    expect(api.post.mock.invocationCallOrder[0]).toBeLessThan(api.del.mock.invocationCallOrder[0]);
  });

  it('跨类型编辑：加新的成功、删旧的失败，仍刷新并提示旧项要手动删，不抛错让弹窗留着重复添加', async () => {
    respond('owner');
    api.post.mockResolvedValue({ id: 'r9' });
    api.del.mockRejectedValue(new Error('boom'));
    renderAt('/team/s1/projects/p1');
    await waitFor(() => expect(screen.getAllByTestId('project-resource')).toHaveLength(2));
    const [, ssh] = screen.getAllByTestId('project-resource');
    const before = api.get.mock.calls.length;
    fireEvent.click(within(ssh).getByLabelText('resource.edit'));
    const d = await screen.findByRole('dialog');
    fireEvent.click(within(d).getByRole('radio', { name: 'resource.choice.git' }));
    fireEvent.change(within(d).getByLabelText('resource.gitUrl'), { target: { value: 'https://gitlab.x/new.git' } });
    fireEvent.click(within(d).getByText('action.save'));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('resource.replaceDeleteFailed'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.post).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(api.get.mock.calls.length).toBeGreaterThan(before));
  });

  it('removes a resource at once, without asking', async () => {
    respond('member');
    api.del.mockResolvedValue({ deleted: true });
    renderAt('/team/s1/projects/p1');
    await waitFor(() => expect(screen.getAllByTestId('project-resource')).toHaveLength(2));
    fireEvent.click(screen.getAllByLabelText('resource.remove')[0]);
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/project-resources/r1'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('folds the properties sidebar (remembered), keeping progress and failed runs under the title', async () => {
    respond('member');
    localStorage.removeItem('team.project.asideHidden');
    renderAt('/team/s1/projects/p1');
    fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
    await screen.findByRole('button', { name: 'detail.properties' });
    expect(screen.queryByTestId('project-summary')).toBeNull();
    // 页头只有一个开属性栏的按钮
    const toggle = screen.getByRole('button', { name: 'settings.properties' });
    expect(screen.queryByLabelText(/Properties/)).toBeNull();
    fireEvent.click(toggle);
    expect(screen.queryByTestId('project-resource')).toBeNull();
    expect(screen.getByTestId('project-summary')).toBeTruthy();
    expect(await screen.findByTestId('project-failed-runs')).toBeTruthy();
    expect(localStorage.getItem('team.project.asideHidden')).toBe('1');
    fireEvent.click(toggle);
    await screen.findByRole('button', { name: 'detail.properties' });
    expect(localStorage.getItem('team.project.asideHidden')).toBe('0');
  });

  it('docks the sidebar (288 wide) from a 1100 page, pushing the board; narrower it floats over a scrim that closes it', async () => {
    let width = 1240; // 1600 宽的窗口减去 360 的侧栏
    const g = globalThis as unknown as { ResizeObserver: unknown };
    const saved = g.ResizeObserver;
    g.ResizeObserver = class {
      constructor(private cb: (e: Array<{ contentRect: { width: number } }>) => void) {}
      observe() {
        this.cb([{ contentRect: { width } }]);
      }
      disconnect() {}
    };
    try {
      respond('member');
      localStorage.removeItem('team.project.asideHidden');
      const { unmount } = renderAt('/team/s1/projects/p1');
      fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
      await screen.findByRole('button', { name: 'detail.properties' });
      const aside = screen.getByRole('button', { name: 'detail.properties' }).closest('aside')!;
      expect(aside.style.width).toBe('288px');
      expect(aside.className).not.toContain('absolute');
      unmount();

      width = 1000;
      renderAt('/team/s1/projects/p1');
      fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
      fireEvent.click(await screen.findByRole('button', { name: 'settings.properties' }));
      await screen.findByRole('button', { name: 'detail.properties' });
      fireEvent.click(screen.getByTestId('aside-scrim'));
      expect(screen.queryByTestId('project-resource')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'tabs.overview' }));
      const distribution = await screen.findByRole('button', { name: 'insights.distribution' });
      fireEvent.click(screen.getByRole('button', { name: 'settings.properties' }));
      expect(screen.getAllByRole('complementary').at(-1)?.textContent).not.toContain('insights.distribution');
      expect(distribution.closest('[inert]')).not.toBeNull();
      fireEvent.click(screen.getByTestId('aside-scrim'));
      expect(distribution.closest('[inert]')).toBeNull();
    } finally {
      g.ResizeObserver = saved;
    }
  });

  it('拖属性栏左缘改宽度、记在本机、重新挂载仍是拖过的宽度，双击还原', async () => {
    const g = globalThis as unknown as { ResizeObserver: unknown };
    const saved = g.ResizeObserver;
    g.ResizeObserver = class {
      constructor(private cb: (e: Array<{ contentRect: { width: number } }>) => void) {}
      observe() {
        this.cb([{ contentRect: { width: 1400 } }]);
      }
      disconnect() {}
    };
    try {
      respond('member');
      localStorage.removeItem('team.project.asideHidden');
      localStorage.removeItem('team.projectAsideWidth');
      const asideWidth = async () => (await screen.findByRole('button', { name: 'detail.properties' })).closest('aside')!.style.width;
      const first = renderAt('/team/s1/projects/p1');
      fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
      expect(await asideWidth()).toBe('320px');
      fireEvent.pointerDown(screen.getByTestId('aside-resize'), { button: 0, clientX: 1000, pointerId: 1 });
      fireEvent.pointerMove(document, { clientX: 940, pointerId: 1 });
      fireEvent.pointerUp(document, { pointerId: 1 });
      expect(await asideWidth()).toBe('380px');
      expect(localStorage.getItem('team.projectAsideWidth')).toBe('380');
      first.unmount();
      renderAt('/team/s1/projects/p1');
      fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
      expect(await asideWidth()).toBe('380px');
      fireEvent.doubleClick(screen.getByTestId('aside-resize'));
      expect(localStorage.getItem('team.projectAsideWidth')).toBe('320');
    } finally {
      localStorage.removeItem('team.projectAsideWidth');
      g.ResizeObserver = saved;
    }
  });

  it('folded sidebar: clicking failed runs opens the overview at the failing resource', async () => {
    respond('member');
    localStorage.setItem('team.project.asideHidden', '1');
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    renderAt('/team/s1/projects/p1');
    fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
    const failed = await screen.findByTestId('project-failed-runs');
    expect(await screen.findByTestId('aside-badge')).toBeTruthy();
    fireEvent.click(failed);
    const cards = await screen.findAllByTestId('project-resource');
    expect(screen.getByRole('button', { name: 'tabs.overview' }).getAttribute('aria-current')).toBe('page');
    expect(screen.queryByTestId('project-summary')).toBeNull();
    // r1 是拉不下来的 Git 仓库，定位到它
    expect(scrolled.mock.contexts[0]).toBe(cards[0]);
    expect(cards[0].className).toContain('ring-2');
    expect(localStorage.getItem('team.project.asideHidden')).toBe('1');
  });

  it('?fix=repo (from an autopilot failure) opens the failing git resource for editing', async () => {
    respond('member');
    Element.prototype.scrollIntoView = vi.fn();
    renderAt('/team/s1/projects/p1?fix=repo');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('resource.gitUrl').getAttribute('aria-invalid')).toBe('true');
    // 参数留在地址里（验收用例按它认出是从修复入口进来的）
    expect(screen.getByTestId('where-search').textContent).toBe('?fix=repo');
  });

  it('?fix=repo opens the editor once even when changing tabs and refreshing resources', async () => {
    respond('member');
    // 刷新拿到的是新数组（和真接口一样），页面会重新算一遍
    const routed = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => {
      const value = await routed(path);
      return Array.isArray(value) ? [...value] : value;
    });
    Element.prototype.scrollIntoView = vi.fn();
    renderAt('/team/s1/projects/p1?fix=repo');
    fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'tabs.overview' }));
    await screen.findAllByTestId('project-resource');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'tabs.issues' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    const loads = () => api.get.mock.calls.filter(([path]) => path === '/team/v1/projects/p1/resources').length;
    const before = loads();
    // `project_resource:*` 事件由缓存规则失效 projects 前缀（pageRealtime.test 覆盖映射）
    await act(async () => { await teamQueryClient.invalidateQueries({ queryKey: projectKeys.all('s1') }); });
    await waitFor(() => expect(loads()).toBeGreaterThan(before));
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('where-search').textContent).toBe('?fix=repo');
  });

  it('holds the detail confirmation open until deletion is acknowledged and keeps failures visible', async () => {
    respond('owner');
    let rejectDeletion: (reason: Error) => void = () => {};
    api.del
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectDeletion = reject; }))
      .mockResolvedValueOnce({ deleted: true });
    renderAt('/team/s1/projects/p1');
    await screen.findByRole('heading', { level: 2, name: 'Tapeout' });
    // 页头是「置顶 + ⋮」，⋮ 和列表行同一份菜单
    fireEvent.keyDown(screen.getByLabelText('page.rowMenu'), { key: 'Enter' });
    expect((await screen.findAllByRole('menuitem')).map((n) => n.textContent?.trim())).toEqual([
      'action.rename',
      'action.pin',
      'action.archiveProject',
      'action.deleteProject',
    ]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'action.deleteProject' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'action.deleteTitle' });
    const remove = within(dialog).getByRole('button', { name: 'action.delete' }) as HTMLButtonElement;
    const cancel = within(dialog).getByRole('button', { name: 'action.cancel' }) as HTMLButtonElement;
    expect(api.del).not.toHaveBeenCalled();
    fireEvent.click(remove);
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/projects/p1'));
    expect(remove.getAttribute('aria-busy')).toBe('true');
    expect(remove.disabled && cancel.disabled).toBe(true);
    fireEvent.click(remove);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBe(dialog);
    expect(api.del).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects/p1');
    await act(async () => rejectDeletion(new Error('Deletion failed')));
    expect(within(dialog).getByRole('alert').textContent).toBe('Deletion failed');
    expect(remove.disabled).toBe(false);
    fireEvent.click(remove);
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('warns about active project automations, then keeps its tasks and shows a restore action after archiving', async () => {
    respond('member', {
      '/team/v1/spaces/s1/autopilots': [{ project_id: PROJECT.id, status: 'active', execution_mode: 'create_issue' }],
    });
    api.put.mockResolvedValueOnce({ ...PROJECT, archived_at: '2026-11-18T09:00:00Z', paused_autopilot_ids: ['ap1'] });
    api.put.mockResolvedValueOnce({ ...PROJECT, archived_at: null, paused_autopilot_ids: [] });
    renderAt('/team/s1/projects/p1');
    fireEvent.click(await screen.findByRole('button', { name: 'tabs.issues' }));
    await screen.findByRole('heading', { level: 2, name: 'Tapeout' });
    fireEvent.keyDown(screen.getByLabelText('page.rowMenu'), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'action.archiveProject' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'archive.title' });
    expect(within(dialog).getByText('archive.automations')).toBeTruthy();
    expect(within(dialog).getByText('archive.openIssues')).toBeTruthy();
    expect(api.put).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'archive.confirm' }));
    await screen.findByText('archive.notice');
    expect(toastSuccess.mock.lastCall?.[0]).toBe('archive.archived\narchive.paused');
    expect(screen.getByTestId('issues-view')).toBeTruthy();
    expect(screen.queryByText('detail.addExistingIssue')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'action.restoreProject' }));
    await waitFor(() => expect(screen.queryByText('archive.notice')).toBeNull());
    expect(await screen.findAllByText('detail.addExistingIssue')).toHaveLength(2);
  });

  it('archives instead of deleting when the archive action is chosen in confirmation', async () => {
    respond('owner');
    api.put.mockResolvedValueOnce({ ...PROJECT, archived_at: '2026-11-18T09:00:00Z', paused_autopilot_ids: [] });
    renderAt('/team/s1/projects/p1');
    await screen.findByRole('heading', { level: 2, name: 'Tapeout' });
    fireEvent.keyDown(screen.getByLabelText('page.rowMenu'), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'action.deleteProject' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'action.deleteTitle' });
    expect(within(dialog).getByText('archive.insteadHint')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'archive.instead' }));
    await screen.findByText('archive.notice');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.del).not.toHaveBeenCalled();
    expect(api.put).toHaveBeenCalledWith('/team/v1/projects/p1/archive', { archived: true });
  });
});

describe('CreateProjectDialog', () => {
  it('adds a resource inside the dialog (no second dialog) and creates the project with it', async () => {
    respond();
    api.post.mockResolvedValue({ ...PROJECT, id: 'p9' });
    const onCreated = vi.fn();
    render(
      <IssueCatalogProvider spaceId="s1">
        <CreateProjectDialog open onOpenChange={() => {}} spaceId="s1" actors={[]} onCreated={onCreated} />
      </IssueCatalogProvider>,
    );
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Chip' } });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'create.moreProperties' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'resource.add' }));
    const form = screen.getByRole('group', { name: 'resource.add' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(within(form).getByRole('radio', { name: 'resource.choice.git' }));
    fireEvent.change(within(form).getByLabelText('resource.gitUrl'), { target: { value: 'https://gitlab.x/chip.git' } });
    // 内嵌表单的按钮和对话框底部的「取消 / 创建」分开叫
    expect(within(form).getByText('resource.discard')).toBeTruthy();
    fireEvent.click(within(form).getByText('resource.done'));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'resource.add' })).toBeNull());
    expect(screen.getByTitle('resource.kind.git · https://gitlab.x/chip.git').textContent).toBe('chip');
    fireEvent.click(screen.getByText('action.create'));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        '/team/v1/spaces/s1/projects',
        expect.objectContaining({ title: 'Chip', status: 'planned', resources: [{ kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.x/chip.git' } }] }),
      ),
    );
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'p9' }));
  });

  it('a resource filled in but not 「done」 is created with the project; a malformed git url blocks 「create」', async () => {
    respond();
    api.post.mockResolvedValue({ ...PROJECT, id: 'p9' });
    render(
      <IssueCatalogProvider spaceId="s1">
        <CreateProjectDialog open onOpenChange={() => {}} spaceId="s1" actors={[]} onCreated={() => {}} />
      </IssueCatalogProvider>,
    );
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Chip' } });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'create.moreProperties' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'resource.add' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'resource.add' })).getByRole('radio', { name: 'resource.choice.git' }));
    const url = within(screen.getByRole('group', { name: 'resource.add' })).getByLabelText('resource.gitUrl');
    const create = screen.getByRole('button', { name: 'action.create' }) as HTMLButtonElement;

    fireEvent.change(url, { target: { value: 'gitlab.x/chip' } });
    expect(screen.getByText('resource.urlProblem.invalid')).toBeTruthy();
    expect(url.getAttribute('aria-invalid')).toBe('true'); // 格式不对的地址标红
    expect(create.disabled).toBe(true);

    fireEvent.change(url, { target: { value: 'git@gitlab.x:acc/chip.git' } });
    expect(screen.queryByText('resource.urlProblem.invalid')).toBeNull();
    fireEvent.click(create);
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        '/team/v1/spaces/s1/projects',
        expect.objectContaining({ resources: [{ kind: 'awb', ref: { source: 'git', git_url: 'git@gitlab.x:acc/chip.git' } }] }),
      ),
    );
  });
});

describe('ResourceDialog', () => {
  function open(onSubmit = vi.fn(async () => {})) {
    respond();
    render(<ResourceDialog open canManageSsh onOpenChange={() => {}} spaceId="s1" onSubmit={onSubmit} />);
    return onSubmit;
  }

  it('defaults to a shared folder: nothing to fill in, optionally seeded from a local folder', async () => {
    const onSubmit = open();
    expect((screen.getByRole('radio', { name: 'resource.choice.shared' }) as HTMLInputElement).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('resource-mode-hint').textContent).toBe('mode.sharedHint');
    expect(screen.getByText('resource.sharedFolderHint')).toBeTruthy();
    fireEvent.click(screen.getByText('resource.pickFolder'));
    expect(await screen.findByText('chip-proj')).toBeTruthy();
    fireEvent.click(screen.getByText('action.save'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ kind: 'awb', ref: { source: 'shared', blob_id: 'tblob_9' } }));
  });

  it('editing a shared folder only changes its name', async () => {
    respond();
    const onSubmit = vi.fn(async () => {});
    render(<ResourceDialog open canManageSsh onOpenChange={() => {}} spaceId="s1" onSubmit={onSubmit}
      initial={{ id: 'r9', project_id: 'p1', position: 0, kind: 'awb', ref: { source: 'shared' } }} />);
    expect(screen.getAllByRole('radio').map((r) => r.getAttribute('aria-label') ?? r.textContent)).toEqual(['resource.choice.shared']);
    expect(screen.queryByText('resource.pickFolder')).toBeNull();
    fireEvent.change(screen.getByLabelText('resource.label'), { target: { value: '资料' } });
    fireEvent.click(screen.getByText('action.save'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ kind: 'awb', label: '资料', ref: { source: 'shared' } }));
  });

  it('builds a git resource', async () => {
    const onSubmit = open();
    fireEvent.click(screen.getByRole('radio', { name: 'resource.choice.git' }));
    fireEvent.change(screen.getByLabelText('resource.gitUrl'), { target: { value: ' https://gitlab.x/a.git ' } });
    fireEvent.change(screen.getByLabelText('resource.gitRef'), { target: { value: 'dev' } });
    expect(screen.getByTestId('resource-mode-hint').textContent).toBe('mode.worktreeHint');
    fireEvent.click(screen.getByText('action.save'));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.x/a.git', ref: 'dev' } }),
    );
  });

  it('更换 Git 仓库地址后用新仓库的默认分支或链接指定的分支', async () => {
    respond();
    const onSubmit = vi.fn(async () => {});
    render(<ResourceDialog open canManageSsh onOpenChange={() => {}} spaceId="s1" onSubmit={onSubmit}
      initial={{ id: 'r9', project_id: 'p1', position: 0, kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.x/old.git', ref: 'old-release' } }} />);
    const url = screen.getByLabelText('resource.gitUrl');
    const branch = screen.getByLabelText<HTMLInputElement>('resource.gitRef');
    expect(branch.value).toBe('old-release');

    fireEvent.change(url, { target: { value: 'https://gitlab.x/new.git' } });
    expect(branch.value).toBe('');
    fireEvent.click(screen.getByText('action.save'));
    await waitFor(() => expect(onSubmit).toHaveBeenLastCalledWith({ kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.x/new.git' } }));

    fireEvent.paste(url, { clipboardData: { getData: () => 'https://gitlab.x/team/next/-/tree/release%2Fnext' } });
    expect(branch.value).toBe('release/next');
    fireEvent.click(screen.getByText('action.save'));
    await waitFor(() => expect(onSubmit).toHaveBeenLastCalledWith({ kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.x/team/next', ref: 'release/next' } }));
  });

  it('回车就提交；贴 /tree/分支 链接自动拆出 ref；输入法选字的回车和没填完的回车不提交', async () => {
    const onSubmit = open();
    fireEvent.click(screen.getByRole('radio', { name: 'resource.choice.git' }));
    const url = screen.getByLabelText('resource.gitUrl');
    fireEvent.keyDown(url, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
    // 手敲到一半不拆
    fireEvent.change(url, { target: { value: 'https://gitlab.x/team/app/-/tree/r' } });
    expect((url as HTMLInputElement).value).toBe('https://gitlab.x/team/app/-/tree/r');
    expect((screen.getByLabelText('resource.gitRef') as HTMLInputElement).value).toBe('');
    // 贴整条链接：拆开
    fireEvent.paste(url, { clipboardData: { getData: () => 'https://gitlab.x/team/app/-/tree/release/2026-09' } });
    expect((url as HTMLInputElement).value).toBe('https://gitlab.x/team/app');
    expect((screen.getByLabelText('resource.gitRef') as HTMLInputElement).value).toBe('release/2026-09');
    // 敲完离开输入框：拆开
    fireEvent.change(url, { target: { value: 'https://gitlab.x/team/app/tree/dev' } });
    fireEvent.blur(url);
    expect((url as HTMLInputElement).value).toBe('https://gitlab.x/team/app');
    expect((screen.getByLabelText('resource.gitRef') as HTMLInputElement).value).toBe('dev');
    // 敲完直接回车：只拆不提交
    fireEvent.change(url, { target: { value: 'https://gitlab.x/team/app/tree/release/2026-09' } });
    fireEvent.keyDown(url, { key: 'Enter' });
    expect((url as HTMLInputElement).value).toBe('https://gitlab.x/team/app');
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(url, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(url, { key: 'Enter', ctrlKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByLabelText('resource.gitRef'), { key: 'Enter' });
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.x/team/app', ref: 'release/2026-09' } }),
    );
  });

  it('three tabs (SVN hidden, ADR-0039); a new GitLab repository is made from inside the Git tab, optionally seeded from a local folder uploaded through main', async () => {
    const onSubmit = open();
    expect(screen.getAllByRole('radio').map((r) => r.getAttribute('aria-label') ?? r.textContent)).toEqual([
      'resource.choice.shared', 'resource.choice.git', 'resource.choice.ssh',
    ]);
    fireEvent.click(screen.getByRole('radio', { name: 'resource.choice.git' }));
    fireEvent.click(screen.getByText('resource.createOnGitlab'));
    expect(await screen.findByLabelText('resource.repoName')).toBeTruthy();
    expect((screen.getByRole('radio', { name: 'resource.choice.git' }) as HTMLInputElement).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('resource-mode-hint').textContent).toBe('mode.worktreeHint');
    fireEvent.click(screen.getByText('resource.pickFolder'));
    expect(await screen.findByText('chip-proj')).toBeTruthy();
    const electron = (window as unknown as { electronAPI: { team: { uploadFolder: ReturnType<typeof vi.fn> } } }).electronAPI;
    expect(electron.team.uploadFolder).toHaveBeenCalledWith('s1', 'C:\\work\\chip-proj');
    // 仓库名默认填文件夹名
    expect((screen.getByLabelText('resource.repoName') as HTMLInputElement).value).toBe('chip-proj');
    fireEvent.click(screen.getByText('action.save'));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ kind: 'awb', ref: { source: 'new', name: 'chip-proj', blob_id: 'tblob_9' } }),
    );
  });

  it('cannot create a repository until GitLab and its group are set up, and says where to set them', async () => {
    respond('owner', { '/team/v1/spaces/s1/vcs/connections': [{ id: 'c1', provider: 'gitlab', instance_url: 'http://gitlab.x', repo_namespace: '' }] });
    render(<ResourceDialog open canManageSsh onOpenChange={() => {}} spaceId="s1" onSubmit={vi.fn()} />);
    fireEvent.click(screen.getByRole('radio', { name: 'resource.choice.git' }));
    fireEvent.click(screen.getByText('resource.createOnGitlab'));
    expect(await screen.findByTestId('new-repo-not-configured')).toBeTruthy();
    expect(screen.queryByLabelText('resource.repoName')).toBeNull();
    expect((screen.getByText('action.save').closest('button') as HTMLButtonElement).disabled).toBe(true);
    // 切回填已有仓库
    fireEvent.click(screen.getByText('resource.useExistingRepo'));
    expect(screen.getByLabelText('resource.gitUrl')).toBeTruthy();
  });

  it('editing offers only an existing repository or SSH (a new repository is made when adding)', async () => {
    respond();
    render(<ResourceDialog open canManageSsh onOpenChange={() => {}} spaceId="s1" onSubmit={vi.fn()}
      initial={{ id: 'r9', project_id: 'p1', position: 0, kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.x/a.git' } }} />);
    expect(screen.queryByText('resource.createOnGitlab')).toBeNull();
    expect(screen.queryByRole('radio', { name: 'resource.choice.shared' })).toBeNull();
    expect((screen.getByRole('radio', { name: 'resource.choice.git' }) as HTMLInputElement).getAttribute('aria-checked')).toBe('true');
  });

  it('builds an SSH machine from its address, login and password (the password goes beside ref, not in it)', async () => {
    const onSubmit = open();
    fireEvent.click(screen.getByRole('radio', { name: 'resource.choice.ssh' }));
    expect(screen.getByTestId('resource-mode-hint').textContent).toBe('mode.machineHint');
    const save = () => screen.getByText('action.save').closest('button') as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText('resource.sshHost'), { target: { value: ' 192.0.2.50 ' } });
    fireEvent.change(screen.getByLabelText('resource.sshUser'), { target: { value: 'deploy' } });
    // 没填密码不能保存；常用目录可以不填
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('resource.auth.password'), { target: { value: 'pw' } });
    expect(save().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('resource.port'), { target: { value: '70000' } });
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('resource.port'), { target: { value: '2222' } });
    fireEvent.change(screen.getByLabelText('resource.sshDir'), { target: { value: '/srv/app' } });
    fireEvent.click(save());
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        kind: 'ssh',
        ref: { host: '192.0.2.50', port: 2222, user: 'deploy', auth: 'password', dir: '/srv/app' },
        secret: 'pw',
      }),
    );
  });

  it('selects a Solo SSH host, submits its id and leaves the login details out of the request', async () => {
    const host = { id: 'lab-runner', host: 'ssh.example.com', port: 2222, user: 'deploy' };
    const electron = window.electronAPI as unknown as { awb: { rpc: ReturnType<typeof vi.fn> } };
    electron.awb = { rpc: vi.fn(async () => ({ result: { hosts: [host] } })) };
    const onSubmit = open();
    fireEvent.click(screen.getByRole('radio', { name: 'resource.choice.ssh' }));
    fireEvent.click(screen.getByRole('radio', { name: 'common:teamSoloSsh.chooseFromSolo' }));
    expect(screen.queryByLabelText('resource.auth.password')).toBeNull();
    const selector = await screen.findByRole('combobox', { name: 'teamSoloSsh.choose' });
    fireEvent.keyDown(selector, { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /lab-runner/ }));
    fireEvent.change(screen.getByLabelText('resource.sshDir'), { target: { value: '/srv/app' } });
    fireEvent.click(screen.getByRole('button', { name: 'action.save' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({
      kind: 'ssh',
      source_host_id: 'lab-runner',
      ref: { dir: '/srv/app' },
    }));
    expect(electron.awb.rpc.mock.calls).toEqual([['ssh_host_list', {}]]);
  });

  it('picks a remote directory and only saves it with the resource form', async () => {
    const onSubmit = open();
    fireEvent.click(screen.getByRole('radio', { name: 'resource.choice.ssh' }));
    fireEvent.change(screen.getByLabelText('resource.sshHost'), { target: { value: 'lab' } });
    fireEvent.change(screen.getByLabelText('resource.sshUser'), { target: { value: 'deploy' } });
    const choose = screen.getByRole('button', { name: 'resource.chooseSshDir' }) as HTMLButtonElement;
    expect(choose.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('resource.auth.password'), { target: { value: 'pw' } });
    api.post.mockResolvedValueOnce({ path: '/home/deploy', entries: [{ name: 'app', type: 'dir' }] })
      .mockResolvedValueOnce({ path: '/home/deploy/app', entries: [] });
    fireEvent.click(choose);
    fireEvent.click(await screen.findByRole('button', { name: 'app' }));
    const confirm = screen.getByRole('button', { name: 'resource.useSshDir' }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    expect(onSubmit).not.toHaveBeenCalled();
    expect((screen.getByLabelText('resource.sshDir') as HTMLInputElement).value).toBe('/home/deploy/app');
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/project-ssh-directories', expect.objectContaining({
      path: '~', secret: 'pw', ref: { host: 'lab', port: 22, user: 'deploy', auth: 'password' },
    }));
    fireEvent.click(screen.getByRole('button', { name: 'action.save' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      ref: { host: 'lab', port: 22, user: 'deploy', auth: 'password', dir: '/home/deploy/app' },
    })));
  });

  it('a private key is pasted into a multi-line box', async () => {
    const onSubmit = open();
    fireEvent.click(screen.getByRole('radio', { name: 'resource.choice.ssh' }));
    fireEvent.change(screen.getByLabelText('resource.sshHost'), { target: { value: 'h' } });
    fireEvent.change(screen.getByLabelText('resource.sshUser'), { target: { value: 'u' } });
    fireEvent.click(screen.getByRole('radio', { name: 'resource.auth.key' }));
    const key = screen.getByLabelText('resource.auth.key');
    expect(key.tagName).toBe('TEXTAREA');
    fireEvent.change(key, { target: { value: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n' } });
    fireEvent.click(screen.getByText('action.save'));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        kind: 'ssh', ref: { host: 'h', port: 22, user: 'u', auth: 'key' }, secret: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n',
      }),
    );
  });

  it('editing an SSH machine keeps the saved password unless the login changes; an old one without it needs one', async () => {
    respond();
    const onSubmit = vi.fn(async () => {});
    const machine = { id: 'r2', project_id: 'p1', position: 0, kind: 'ssh' as const, has_secret: true,
      ref: { host_id: 'deploy@10.0.0.5', host: '10.0.0.5', port: 22, user: 'deploy', auth: 'password' as const } };
    const { unmount } = render(<ResourceDialog open canManageSsh onOpenChange={() => {}} spaceId="s1" onSubmit={onSubmit} initial={machine} />);
    const save = () => screen.getByText('action.save').closest('button') as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText('resource.sshDir'), { target: { value: '/srv/new' } });
    fireEvent.click(save());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({
      kind: 'ssh', ref: { host: '10.0.0.5', port: 22, user: 'deploy', auth: 'password', dir: '/srv/new' } }));
    fireEvent.change(screen.getByLabelText('resource.sshUser'), { target: { value: 'ops' } });
    expect(save().disabled).toBe(true);
    unmount();

    // 老资源：只有 host_id（员工各自登记的主机），编辑时要补上登录信息
    render(<ResourceDialog open canManageSsh onOpenChange={() => {}} spaceId="s1" onSubmit={vi.fn()}
      initial={{ id: 'r3', project_id: 'p1', position: 0, kind: 'ssh', ref: { host_id: 'eda1', dir: '/data/chip' } }} />);
    expect(screen.queryByText('resource.secretKeepHint')).toBeNull();
    fireEvent.change(screen.getByLabelText('resource.sshHost'), { target: { value: '10.0.0.5' } });
    fireEvent.change(screen.getByLabelText('resource.sshUser'), { target: { value: 'deploy' } });
    expect(save().disabled).toBe(true);
  });

  it('an existing SVN resource (SVN is hidden for new ones, ADR-0039) still edits: host candidate + repository URL, one copy per employee', async () => {
    respond();
    const onSubmit = vi.fn(async () => {});
    render(<ResourceDialog open canManageSsh onOpenChange={() => {}} spaceId="s1" onSubmit={onSubmit}
      initial={{ id: 'r9', project_id: 'p1', position: 0, kind: 'svn', ref: { host_id: 'eda1', url: 'svn://ic/old' } }} />);
    expect(screen.getAllByRole('radio').map((r) => r.getAttribute('aria-label') ?? r.textContent)).toEqual([
      'resource.choice.git', 'resource.choice.svn', 'resource.choice.ssh',
    ]);
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts'));
    expect(screen.getByText('resource.svnHostHint')).toBeTruthy();
    expect(screen.queryByLabelText('resource.sshDir')).toBeNull();
    fireEvent.change(screen.getByLabelText('resource.host'), { target: { value: 'eda1' } });
    fireEvent.change(screen.getByLabelText('resource.svnUrl'), { target: { value: ' svn://ic/usb_phy/trunk ' } });
    expect((await screen.findByTestId('resource-mode-hint')).textContent).toBe('mode.per_employeeHint');
    fireEvent.click(screen.getByText('action.save'));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        kind: 'svn',
        ref: { host_id: 'eda1', host_label: 'Eve · eve@10.0.0.5', url: 'svn://ic/usb_phy/trunk' },
      }),
    );
  });

  it('editing an SVN resource whose checkout failed marks the URL', async () => {
    respond();
    const failure = { id: 'f', error: 'svn on eda1 failed (exit 1): svn: E170013: Unable to connect to a repository at URL svn://ic/x' } as never;
    render(<ResourceDialog open canManageSsh onOpenChange={() => {}} spaceId="s1" onSubmit={vi.fn()} failure={failure}
      initial={{ id: 'r9', project_id: 'p1', position: 0, kind: 'svn', ref: { host_id: 'eda1', url: 'svn://ic/x' } }} />);
    expect((screen.getByRole('radio', { name: 'resource.choice.svn' }) as HTMLInputElement).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByLabelText('resource.svnUrl').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByLabelText('resource.host').getAttribute('aria-invalid')).toBeNull();
  });
});

describe('shared folder resource', () => {
  it('opens the files page from its name; 「browse files」 is among the hover actions', async () => {
    respond('owner', { '/team/v1/projects/p1/resources': [
      { id: 'r9', project_id: 'p1', kind: 'awb', ref: { source: 'shared' }, label: '', position: 0 },
    ] });
    renderAt('/team/s1/projects/p1');
    const card = await screen.findByTestId('project-resource');
    // 没填名称就叫「共享文件夹」，没有第二行
    const name = within(card).getByRole('button', { name: 'resource.kind.shared' });
    expect(name.getAttribute('title')).toBe('resource.kind.shared');
    expect(within(card).getByRole('button', { name: 'resource.browse' })).toBeTruthy();
    fireEvent.click(name);
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects/p1/files'));
  });
});

describe('project resource helpers', () => {
  const t = (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k);
  const git = (git_url: string, label = '') => ({ kind: 'awb' as const, ref: { source: 'git' as const, git_url }, label });
  const run = (error: string, extra: Record<string, unknown> = {}) =>
    ({ id: 'r', issue_id: 'i', status: 'failed', failure_reason: 'environment_prepare_failed', error, created_at: '2026-10-01', ...extra }) as never;

  it('拆 /tree/ 链接：GitHub、GitLab（/-/tree/）、带 .git / 查询串；blob 和普通地址原样', () => {
    expect(splitGitUrlRef('https://github.com/o/r/tree/main')).toEqual({ url: 'https://github.com/o/r', ref: 'main' });
    expect(splitGitUrlRef('https://github.com/o/r.git/tree/feat/x/')).toEqual({ url: 'https://github.com/o/r', ref: 'feat/x' });
    expect(splitGitUrlRef('https://gl.x/g/sub/app/-/tree/dev?ref_type=heads')).toEqual({ url: 'https://gl.x/g/sub/app', ref: 'dev' });
    expect(splitGitUrlRef('https://github.com/o/tree/tree/main')).toEqual({ url: 'https://github.com/o/tree', ref: 'main' });
    expect(splitGitUrlRef('https://gl.x/g/sub/app/-/tree/feat%2Fissue?ref_type=heads')).toEqual({ url: 'https://gl.x/g/sub/app', ref: 'feat/issue' });
    expect(splitGitUrlRef('https://gl.x/g/app/-/tree/feat%ZZ')).toEqual({ url: 'https://gl.x/g/app/-/tree/feat%ZZ' });
    for (const same of ['https://github.com/o/r', 'https://github.com/o/r/blob/main/a.ts', 'https://github.com/o/tree/main', 'git@gl.x:g/app.git', 'https://gl.x/a ']) {
      expect(splitGitUrlRef(same), same).toEqual({ url: same });
    }
  });

  it('checks git url format like the server', () => {
    for (const ok of ['', 'https://gitlab.x/a.git', 'ssh://git@gitlab.x:22/a.git', 'git://h/a', 'git@gitlab.x:acc/a.git', 'h:a']) {
      expect(gitUrlProblem(ok), ok).toBe('');
    }
    for (const bad of ['gitlab.x/a', 'ftp://h/a', 'https://', 'git@h:', 'git@:a', '-x:a', 'a b:c']) expect(gitUrlProblem(bad), bad).toBe('invalid');
    expect(gitUrlProblem('https://me:glpat-x@gitlab.x/a.git')).toBe('token');
  });

  it('titles a resource by its label, else the repo or directory name', () => {
    expect(resourceTitle(git('https://gitlab.x/acc/acc-ux-trial.git'))).toBe('acc-ux-trial');
    expect(resourceTitle(git('git@gitlab.x:acc/app.git'))).toBe('app');
    expect(resourceTitle(git('https://gitlab.x/acc/app.git', '主仓库'))).toBe('主仓库');
    expect(resourceTitle({ kind: 'ssh', ref: { host_id: 'deploy@h', host: 'h', user: 'deploy', dir: '/srv/acc-demo/' } })).toBe('deploy@h');
    expect(resourceMode({ kind: 'ssh', ref: { host_id: 'deploy@h' } })).toBe('machine');
    expect(resourceTitle({ kind: 'awb', ref: { source: 'new', name: 'chip-proj' } })).toBe('chip-proj');
    expect(resourceTitle({ kind: 'awb', ref: { source: 'empty' } as never })).toBe('');
    expect(resourceTitle({ kind: 'svn', ref: { host_id: 'h', url: 'svn://ic/ip/usb_phy/trunk' } })).toBe('usb_phy');
    expect(resourceTitle({ kind: 'svn', ref: { host_id: 'h', url: 'svn://ic/ip/usb_phy/branches/b1' } })).toBe('b1');
    expect(resourceMode({ kind: 'svn', ref: { host_id: 'h', url: 'svn://ic/a' } })).toBe('per_employee');
  });

  it('turns git errors into a short reason', () => {
    expect(runErrorDetail("fatal: unable to access 'https://a.invalid/x.git/': Could not resolve host: a.invalid", t)).toBe(
      'failure.resolveHost:{"host":"a.invalid"}',
    );
    expect(runErrorDetail('ssh: Could not resolve hostname b.invalid: Name or service not known', t)).toBe('failure.resolveHost:{"host":"b.invalid"}');
    expect(runErrorDetail('remote: HTTP Basic: Access denied\nfatal: Authentication failed for x', t)).toBe('failure.auth');
    expect(runErrorDetail("Cloning into 'x'...\nfatal: something odd happened\n", t)).toBe('something odd happened');
    expect(runErrorDetail(null, t)).toBe('');
  });

  it('pins a prepare failure on the resource whose url or host the error names', () => {
    const broken = git('https://a.invalid/acc/broken.git');
    const ok = git('https://gitlab.x/acc/ok.git');
    const resolve = run("fatal: unable to access 'https://a.invalid/acc/broken.git/': Could not resolve host: a.invalid");
    expect(resourceFailure(broken, [resolve])).toBe(resolve);
    expect(resourceFailure(ok, [resolve])).toBeUndefined();
    const notFound = run("fatal: repository 'https://gitlab.x/acc/ok/' not found");
    expect(resourceFailure(ok, [notFound])).toBe(notFound);
    // 别的失败原因（数字员工自己出错）不算到资源头上
    expect(resourceFailure(broken, [run('Could not resolve host: a.invalid', { failure_reason: 'agent_error.unknown' })])).toBeUndefined();
    // SSH 机器不当工作目录，准备工位的失败算不到它头上
    expect(resourceFailure({ kind: 'ssh', ref: { host_id: 'h', dir: '/srv/x' } }, [run('cd: /srv/x: No such file or directory')])).toBeUndefined();
    expect(resourceFailure({ kind: 'svn', ref: { host_id: 'h', url: 'svn://ic/x' } }, [run('svn: E170013: Unable to connect to svn://ic/x')])).toBeTruthy();
    expect(resourceFailure({ kind: 'svn', ref: { host_id: 'h', url: 'svn://ic/y' } }, [run('svn: E170013: Unable to connect to svn://ic/x')])).toBeUndefined();
  });
});

describe('usePinnedProjects', () => {
  it('同一个项目的置顶请求在途时再点不再发第二次', async () => {
    respond();
    api.post.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => usePinnedProjects('s1'));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/pins'));
    await act(async () => {
      void result.current.toggle('p1');
      void result.current.toggle('p1');
    });
    expect(api.post).toHaveBeenCalledTimes(1);
  });
});

describe('SSH 机器的权限（照服务端：空间 owner / admin，或真人项目负责人）', () => {
  const sshRow = () => screen.getAllByTestId('project-resource')[1];
  const openAdd = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'resource.add' }));
    await screen.findByText('resource.choice.git');
  };

  it('普通成员、负责人是数字员工：SSH 机器的编辑 / 移除禁用并给出原因，添加资源里没有 SSH 页签', async () => {
    respond('member', { '/team/v1/me': { id: 'u1' } });
    renderAt('/team/s1/projects/p1');
    await screen.findByRole('heading', { level: 2, name: 'Tapeout' });
    for (const name of ['resource.edit', 'resource.remove']) {
      const btn = within(sshRow()).getByRole('button', { name });
      expect(btn.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(btn);
    }
    expect(screen.queryByRole('dialog')).toBeNull();
    await openAdd();
    expect(screen.queryByText('resource.choice.ssh')).toBeNull();
  });

  it('普通成员但是真人项目负责人：可以加、改、移除 SSH 机器', async () => {
    respond('member', { '/team/v1/me': { id: 'u1' }, '/team/v1/projects/p1': { ...PROJECT, lead_type: 'member', lead_id: 'u1' } });
    renderAt('/team/s1/projects/p1');
    await screen.findByRole('heading', { level: 2, name: 'Tapeout' });
    expect(within(sshRow()).getByRole('button', { name: 'resource.edit' }).getAttribute('aria-disabled')).toBeNull();
    expect(within(sshRow()).getByRole('button', { name: 'resource.remove' }).getAttribute('aria-disabled')).toBeNull();
    await openAdd();
    expect(screen.getByText('resource.choice.ssh')).toBeTruthy();
  });

  it('空间 owner / admin：不管项目负责人是谁，都能用 SSH 机器', async () => {
    respond('admin', { '/team/v1/me': { id: 'u1' } });
    renderAt('/team/s1/projects/p1');
    await screen.findByRole('heading', { level: 2, name: 'Tapeout' });
    expect(within(sshRow()).getByRole('button', { name: 'resource.edit' }).getAttribute('aria-disabled')).toBeNull();
    await openAdd();
    expect(screen.getByText('resource.choice.ssh')).toBeTruthy();
  });
});
