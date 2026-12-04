// @vitest-environment jsdom
// 任务页筛选浮层的三个维度：「项目状态」（悬停列五种、点选后出 chip、× 清掉）、「我订阅的」（开关 + chip + ×）、
// 「已读状态」（筛选 + 存成视图后切走再点回来仍在）。整页挂 IssuesView，只 mock 接口，看请求参数和界面。
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';

const { post, get, patch } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), patch: vi.fn() }));

vi.mock('@dnd-kit/core', async (orig) => ({
  ...((await orig()) as object),
  DndContext: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }), initReactI18next: { type: '3rdParty', init: () => {} } }));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, patch, del: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => ({ confirm: vi.fn(), confirmThree: vi.fn() }),
}));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '', handoffFor: () => null }),
}));
vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: [{ id: '1', key: 'todo', name: 'Todo', category: 'unstarted', color: '#999', position: 1, is_system: true, archived_at: null }],
    labels: [],
    properties: [],
    members: [{ user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' }],
    employees: [],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: () => '',
    actorAvatar: () => undefined,
  }),
}));
vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));

import { IssuesView } from '../../issues/IssuesView';
import type { TeamIssue } from '../../issues/types';

function issue(id: string, extra: Partial<TeamIssue> = {}): TeamIssue {
  return {
    id, space_id: 's1', number: 1, identifier: `S-${id}`, title: `title ${id}`, description: '', status: 'todo',
    status_category: 'unstarted', status_name: 'todo', priority: 'none', assignee_type: null, assignee_id: null,
    creator_type: 'member', creator_id: 'u1', parent_id: null, stage: null, project_id: null, position: 0,
    start_date: null, due_date: null, properties: {}, labels: [], revision: 1, last_activity_at: '',
    created_at: '2026-01-02T00:00:00Z', updated_at: '', ...extra,
  };
}

/** 列表接口：按请求里的 read_state 收窄，其余参数不管 */
const ISSUES = [issue('read', { title: 'read one' }), issue('unread', { title: 'unread one' })];
function serveIssues(list: TeamIssue[] = ISSUES) {
  get.mockImplementation(async (path: string) => {
    const p = String(path);
    if (p.includes('/issues/facets')) return { total: 0, facets: {} };
    if (p.includes('/issue-views')) return [];
    if (p.includes('/pins')) return [];
    const readState = new URLSearchParams(p.split('?')[1] ?? '').get('read_state');
    const shown = readState === 'unread' ? list.filter((i) => i.title.includes('unread')) : list;
    return { issues: shown, total: shown.length };
  });
}

const lastRequests = (needle: string) => get.mock.calls.filter(([p]) => String(p).includes(needle));
const openMenu = (el: HTMLElement) => fireEvent.pointerDown(el, { button: 0, ctrlKey: false, pointerType: 'mouse' });
const listOf = (name: string) => document.querySelector(`[role="listbox"][aria-label="${name}"]`) as HTMLElement | null;

beforeEach(() => {
  teamQueryClient.clear();
  for (const m of [post, get, patch]) m.mockReset();
  localStorage.clear();
  localStorage.setItem('team.issues.view.s1', JSON.stringify({ mode: 'list' }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('任务页筛选：项目状态维度', () => {
  it('悬停「项目状态」列出五种状态；点「进行中」只剩进行中项目的任务，出 chip；× 清掉后回来', async () => {
    serveIssues();
    render(<MemoryRouter><IssuesView spaceId="s1" /></MemoryRouter>);
    await screen.findByText('read one');
    fireEvent.keyDown(screen.getByRole('button', { name: 'filter.label' }), { key: 'Enter' });
    fireEvent(await screen.findByRole('menuitem', { name: /field\.projectStatus/ }), Object.assign(new MouseEvent('pointermove', { bubbles: true }), { pointerType: 'mouse' }));
    const options = await waitFor(() => {
      const el = listOf('field.projectStatus');
      if (!el) throw new Error('悬停后没有展开「项目状态」');
      return within(el).getAllByRole('option');
    });
    expect(options.map((o) => o.textContent?.replace(/\s+/g, ' ').trim().replace(/^status\./, ''))).toHaveLength(5);
    for (const key of ['planned', 'in_progress', 'paused', 'completed', 'cancelled']) {
      expect(options.some((o) => o.textContent?.includes(`status.${key}`))).toBe(true);
    }

    fireEvent.click(options.find((o) => o.textContent?.includes('status.in_progress')) as HTMLElement);
    await waitFor(() => expect(lastRequests('project_status=in_progress').length).toBeGreaterThan(0));
    await waitFor(() => expect(document.querySelector('[data-filter-chip="project_status"]')).not.toBeNull());

    fireEvent.click(document.querySelector('[data-filter-chip="project_status"] button') as HTMLElement);
    await waitFor(() => expect(document.querySelector('[data-filter-chip="project_status"]')).toBeNull());
    await screen.findByText('read one');
    await screen.findByText('unread one');
  });
});

describe('任务页筛选：我订阅的', () => {
  it('打开「我订阅的」请求带 subscribed=true，筛选条出现 chip，点 × 恢复全部', async () => {
    serveIssues();
    render(<MemoryRouter><IssuesView spaceId="s1" /></MemoryRouter>);
    await screen.findByText('read one');
    fireEvent.keyDown(screen.getByRole('button', { name: 'filter.label' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'filter.subscribed' }));
    await waitFor(() => expect(lastRequests('subscribed=true').length).toBeGreaterThan(0));
    expect(document.querySelector('[data-filter-chip="subscribed"]')).not.toBeNull();

    fireEvent.click(document.querySelector('[data-filter-chip="subscribed"] button') as HTMLElement);
    await waitFor(() => expect(document.querySelector('[data-filter-chip="subscribed"]')).toBeNull());
    await screen.findByText('read one');
  });
});

describe('任务页筛选：已读状态与保存的视图', () => {
  it('选「未读」后列表只剩未读；存成视图后切走再点回来，筛选仍在', async () => {
    serveIssues();
    render(<MemoryRouter><IssuesView spaceId="s1" savedViews /></MemoryRouter>);
    await screen.findByText('read one');
    fireEvent.keyDown(screen.getByRole('button', { name: 'filter.label' }), { key: 'Enter' });
    fireEvent(await screen.findByRole('menuitem', { name: /field\.readState/ }), Object.assign(new MouseEvent('pointermove', { bubbles: true }), { pointerType: 'mouse' }));
    fireEvent.click(await waitFor(() => {
      const el = listOf('field.readState');
      if (!el) throw new Error('没有展开「已读状态」');
      return within(el).getByRole('option', { name: /readState\.unread/ });
    }));
    await waitFor(() => expect(document.querySelector('[data-filter-chip="read_state"]')).not.toBeNull());
    await screen.findByText('unread one');
    await waitFor(() => expect(screen.queryByText('read one')).toBeNull());
    fireEvent.keyDown(document.body, { key: 'Escape' });

    // 存成视图：配置里带着 read_state
    openMenu(screen.getByRole('button', { name: /^view\.label：/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'saveViewMenu' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'unread view' } });
    post.mockResolvedValue({ id: 'v9', space_id: 's1', user_id: 'u1', name: 'unread view', shared: false, position: 1, revision: 1, config: {} });
    fireEvent.click(within(dialog).getByRole('button', { name: 'saveSubmit' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1].config.filters).toMatchObject({ read_state: ['unread'] });
  });

  it('从视图打开时带着保存的 read_state；切到「全部」筛选消失，再切回视图筛选回来', async () => {
    get.mockImplementation(async (path: string) => {
      const p = String(path);
      if (p.includes('/issues/facets')) return { total: 0, facets: {} };
      if (p.includes('/issue-views')) {
        return [{ id: 'v1', space_id: 's1', user_id: 'u1', name: 'Unread', shared: false, position: 1, revision: 1, config: { scope: 'issues', mode: 'list', filters: { read_state: ['unread'] } } }];
      }
      if (p.includes('/pins')) return [];
      const readState = new URLSearchParams(p.split('?')[1] ?? '').get('read_state');
      const shown = readState === 'unread' ? ISSUES.filter((i) => i.title.includes('unread')) : ISSUES;
      return { issues: shown, total: shown.length };
    });
    render(<MemoryRouter initialEntries={['/team/s1/issues?view=v1']}><IssuesView spaceId="s1" savedViews /></MemoryRouter>);
    await screen.findByText('unread one');
    await waitFor(() => expect(document.querySelector('[data-filter-chip="read_state"]')).not.toBeNull());
    expect(lastRequests('read_state=unread').length).toBeGreaterThan(0);

    openMenu(screen.getByRole('button', { name: /^view\.label：/ }));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'all' }));
    await waitFor(() => expect(document.querySelector('[data-filter-chip="read_state"]')).toBeNull());
    await screen.findByText('read one');

    openMenu(screen.getByRole('button', { name: /^view\.label：/ }));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Unread' }));
    await waitFor(() => expect(document.querySelector('[data-filter-chip="read_state"]')).not.toBeNull());
    await waitFor(() => expect(screen.queryByText('read one')).toBeNull());
  });
});
