// @vitest-environment jsdom
// 任务详情的子任务区：行上直接改状态 / 负责人、勾选后出批量条、标题折叠、圆环进度。
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, patch } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), patch: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, patch, del: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '' }),
}));

const STATUSES = [
  { id: '1', key: 'todo', name: 'Todo', category: 'unstarted', color: '#999', position: 1, is_system: true, archived_at: null },
  { id: '2', key: 'in_progress', name: 'In Progress', category: 'started', color: '#f90', position: 2, is_system: true, archived_at: null },
  { id: '3', key: 'done', name: 'Done', category: 'done', color: '#0a0', position: 3, is_system: true, archived_at: null },
];
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    actorAvatar: () => undefined,
    spaceId: 's1',
    statuses: STATUSES,
    labels: [],
    properties: [],
    members: [
      { user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' },
      { user_id: 'u2', role: 'member', username: 'bob', display_name: 'Bob' },
    ],
    employees: [],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: (k: string) => STATUSES.find((s) => s.key === k),
    actorName: (t: string, id: string) => (t === 'member' ? ({ u1: 'Alice', u2: 'Bob' } as Record<string, string>)[id] ?? '' : ''),
  }),
}));

import { SubIssues } from '../detail/SubIssues';
import type { TeamIssue } from '../types';

const ISSUE = { id: 'p1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;
const child = (id: string, over: Partial<TeamIssue> = {}) =>
  ({
    id,
    space_id: 's1',
    identifier: id.toUpperCase(),
    title: `child ${id}`,
    status: 'todo',
    status_category: 'unstarted',
    priority: 'high',
    labels: [],
    properties: {},
    assignee_type: null,
    assignee_id: null,
    project_id: null,
    ...over,
  }) as TeamIssue;
const DATA = {
  issues: [child('c1'), child('c2', { status: 'in_progress', status_category: 'started' })],
  groups: [{ stage: null, total: 2, closed: 0, issue_ids: ['c1', 'c2'] }],
};

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}
function renderSub(onChanged = vi.fn(), data = DATA) {
  render(
    <MemoryRouter initialEntries={['/team/s1/issues/p1']}>
      <Routes>
        <Route path="*" element={<><SubIssues issue={ISSUE} data={data as never} onChanged={onChanged} /><Where /></>} />
      </Routes>
    </MemoryRouter>,
  );
  return onChanged;
}
const row = (id: string) => document.querySelector(`[data-issue-id="${id}"]`) as HTMLElement;

beforeEach(() => {
  localStorage.clear();
  post.mockReset();
  patch.mockReset();
  get.mockReset();
  get.mockResolvedValue([]);
  patch.mockResolvedValue({});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('sub-issue rows edit in place', () => {
  it('changes the status from the row without opening the sub-issue', async () => {
    const onChanged = renderSub();
    fireEvent.click(within(row('c1')).getByRole('button', { name: 'field.status' }));
    fireEvent.click(await screen.findByText(/^statusName.in_progress/));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/c1', { status: 'in_progress' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/issues/p1');
  });

  it('changes the assignee from the row', async () => {
    renderSub();
    fireEvent.click(within(row('c1')).getByRole('button', { name: 'field.assignee' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Bob' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/c1', { assignee_type: 'member', assignee_id: 'u2' }));
  });

  it('a failed edit on one row rolls back only that row, another row still saving keeps its value', async () => {
    patch.mockImplementation((path: string) => (path.endsWith('/c1') ? new Promise(() => {}) : Promise.reject(new Error('nope'))));
    renderSub();
    fireEvent.click(within(row('c1')).getByRole('button', { name: 'field.assignee' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Bob' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/c1', expect.anything()));
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    fireEvent.click(within(row('c2')).getByRole('button', { name: 'field.assignee' }));
    // Bob appears both under Recent and Members after the previous manual pick.
    const options = await screen.findAllByRole('option', { name: /Bob/ });
    fireEvent.click(options[0]);
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/c2', expect.anything()));
    await waitFor(() => expect(within(row('c2')).queryByTitle('Bob')).toBeNull());
    expect(within(row('c1')).queryByTitle('Bob')).not.toBeNull();
  });

  it('opens the sub-issue when the title is clicked', () => {
    renderSub();
    fireEvent.click(within(row('c2')).getByText('child c2'));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/issues/c2');
  });
});

describe('sub-issue row due date', () => {
  const withDates = {
    issues: [
      child('c1', { due_date: '2020-01-01' }),
      child('c2', { due_date: '2020-01-01', status: 'done', status_category: 'done' }),
    ],
    groups: [{ stage: null, total: 2, closed: 1, issue_ids: ['c1', 'c2'] }],
  };

  it('overdue and unfinished is red, a finished one is not', () => {
    renderSub(vi.fn(), withDates);
    expect(within(row('c1')).getByRole('button', { name: 'card.dueDate' }).querySelector('[data-overdue]')).toBeTruthy();
    expect(within(row('c2')).getByRole('button', { name: 'card.dueDate' }).querySelector('[data-overdue]')).toBeNull();
  });

  it('click the date to open the calendar: pick a day, or clear it, without opening the sub-issue', async () => {
    renderSub(vi.fn(), withDates);
    fireEvent.click(within(row('c1')).getByRole('button', { name: 'card.dueDate' }));
    fireEvent.click(document.querySelector('[data-date="2020-01-15"]')!);
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/c1', { due_date: '2020-01-15' }));
    fireEvent.click(within(row('c1')).getByRole('button', { name: 'card.dueDate' }));
    fireEvent.click(document.querySelector('[data-date-empty]')!);
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/c1', { due_date: null }));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/issues/p1');
  });
});

describe('selection and the inline batch toolbar', () => {
  it('shows no toolbar until something is ticked, ticks one row, then all', () => {
    renderSub();
    expect(screen.queryByRole('toolbar')).toBeNull();
    fireEvent.click(within(row('c1')).getByLabelText('selectIssue|C1'));
    expect(screen.getByRole('toolbar').textContent).toContain('batch.selected|1');
    expect(row('c1').getAttribute('data-selected')).toBe('true');
    fireEvent.click(screen.getByLabelText('detail.selectAllSubIssues'));
    expect(screen.getByRole('toolbar').textContent).toContain('batch.selected|2');
    expect((screen.getByLabelText('detail.selectAllSubIssues') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByLabelText('detail.selectAllSubIssues'));
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('marks the select-all box indeterminate on a partial selection and pre-ticks the shared priority', async () => {
    renderSub();
    fireEvent.click(within(row('c1')).getByLabelText('selectIssue|C1'));
    expect((screen.getByLabelText('detail.selectAllSubIssues') as HTMLInputElement).indeterminate).toBe(true);
    fireEvent.click(within(row('c2')).getByLabelText('selectIssue|C2'));
    const trigger = within(screen.getByRole('toolbar')).getByRole('button', { name: 'field.priority' });
    const measure = HTMLElement.prototype.getBoundingClientRect;
    // DeferredPopup replaces its closed trigger, so mock both nodes by label.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('aria-label') === 'field.priority'
        ? new DOMRect(40, 40, 160, 32)
        : measure.call(this);
    });
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1200);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(1000);
    fireEvent.click(trigger);
    await screen.findAllByRole('option');
    expect(screen.getAllByRole('option').filter((o) => o.getAttribute('aria-selected') === 'true').map((o) => o.textContent)).toEqual(['priority.high']);
  });

  it('batch-updates the selected sub-issues in one request', async () => {
    post.mockResolvedValue({ updated: 2, unchanged: 0, results: ['c1', 'c2'].map((issue_id) => ({ issue_id, outcome: 'updated' })) });
    const onChanged = renderSub();
    fireEvent.click(screen.getByLabelText('detail.selectAllSubIssues'));
    fireEvent.click(screen.getByText('batch.priority'));
    fireEvent.click(await screen.findByText('priority.low'));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues/batch', { issue_ids: ['c1', 'c2'], fields: { priority: 'low' } }),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });
});

describe('header', () => {
  it('shows a progress ring with the done count, and collapses the rows', async () => {
    renderSub(vi.fn(), { ...DATA, groups: [{ stage: null, total: 2, closed: 1, issue_ids: ['c1', 'c2'] }] });
    const region = screen.getByRole('region', { name: 'detail.subIssues' });
    expect(region.querySelector('svg circle')).toBeTruthy();
    expect(within(region).getByTitle('detail.progress|1|2')).toBeTruthy();
    const toggle = within(region).getByRole('button', { name: 'detail.subIssues' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    await waitFor(() => expect(row('c1')).toBeNull());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(row('c1')).toBeTruthy();
  });
});

describe('sub-issue display, deferred status menu and batch status（桌面用例搬入）', () => {
  it('子任务行显示的属性关掉截止日期：所有子任务行都不显示；再打开又显示', () => {
    const dated = { issues: [child('c1', { due_date: '2026-12-31' })], groups: [{ stage: null, total: 1, closed: 0, issue_ids: ['c1'] }] };
    const { unmount } = render(
      <MemoryRouter initialEntries={['/team/s1/issues/p1']}>
        <Routes><Route path="*" element={<SubIssues issue={ISSUE} data={dated as never} onChanged={vi.fn()} />} /></Routes>
      </MemoryRouter>,
    );
    expect(within(row('c1')).queryByRole('button', { name: 'card.dueDate' })).toBeTruthy();
    fireEvent.click(screen.getByLabelText('detail.subIssueDisplay'));
    fireEvent.click(screen.getByRole('switch', { name: 'card.dueDate' }));
    expect(within(row('c1')).queryByRole('button', { name: 'card.dueDate' })).toBeNull();
    unmount();
    renderSub(vi.fn(), dated);
    expect(within(row('c1')).queryByRole('button', { name: 'card.dueDate' })).toBeNull();
  });

  it('子任务行的状态菜单点之前不挂载：点开后选项齐全，选「已完成」服务端状态变', async () => {
    renderSub();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    fireEvent.click(within(row('c1')).getByRole('button', { name: 'field.status' }));
    for (const k of ['todo', 'in_progress', 'done']) expect(await screen.findByText(new RegExp(`^statusName.${k}`))).toBeTruthy();
    fireEvent.click(screen.getByText(/^statusName.done/));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/c1', { status: 'done' }));
  });

  it('勾两条 → 批量改状态「进行中」：两条都改，批量条和勾选都消失', async () => {
    post.mockResolvedValue({ updated: 2, unchanged: 0, results: ['c1', 'c2'].map((issue_id) => ({ issue_id, outcome: 'updated' })) });
    renderSub();
    fireEvent.click(screen.getByLabelText('detail.selectAllSubIssues'));
    fireEvent.click(screen.getByText('batch.status'));
    fireEvent.click(await screen.findByText(/^statusName.in_progress/));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues/batch', { issue_ids: ['c1', 'c2'], fields: { status: 'in_progress' } }),
    );
    await waitFor(() => expect(screen.queryByRole('toolbar')).toBeNull());
    expect((screen.getByLabelText('selectIssue|C1') as HTMLInputElement).checked).toBe(false);
  });
});
