// @vitest-environment jsdom
// 批量操作条：选中的任务取值一致时，下拉里把这个值预先打勾（照 Multica commonIssueFields）。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }), initReactI18next: { type: '3rdParty', init: () => {} } }));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post: vi.fn(), get: vi.fn(), patch: vi.fn(), del: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirm: vi.fn(), confirmThree: vi.fn() }) }));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '' }),
}));

const STATUSES = [
  { id: '1', key: 'todo', name: 'Todo', category: 'unstarted', color: '#999', position: 1, is_system: true, archived_at: null },
  { id: '2', key: 'in_progress', name: 'In Progress', category: 'started', color: '#f90', position: 2, is_system: true, archived_at: null },
];
vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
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
    actorAvatar: () => undefined,
  }),
}));

import type { TeamIssue } from '../../issues/types';
import { BatchToolbar, commonIssueFields } from '../BatchToolbar';

const issue = (id: string, over: Partial<TeamIssue>): TeamIssue =>
  ({ id, status: 'todo', priority: 'high', assignee_type: null, assignee_id: null, project_id: null, labels: [], ...over }) as TeamIssue;

afterEach(cleanup);

describe('commonIssueFields', () => {
  it('keeps the value only when every selected issue agrees', () => {
    const rows = [issue('a', { assignee_type: 'member', assignee_id: 'u1' }), issue('b', { status: 'in_progress', assignee_type: 'member', assignee_id: 'u1' })];
    expect(commonIssueFields(['a', 'b'], rows)).toMatchObject({ status: null, priority: 'high', assignee: { type: 'member', id: 'u1' } });
  });

  it('reports "none" when all are unassigned, and treats different assignees as mixed', () => {
    expect(commonIssueFields(['a', 'b'], [issue('a', {}), issue('b', {})]).assignee).toBe('none');
    expect(commonIssueFields(['a', 'b'], [issue('a', {}), issue('b', { assignee_type: 'member', assignee_id: 'u2' })]).assignee).toBeNull();
  });

  it('gives up on everything when a selected issue is not in the loaded list', () => {
    expect(commonIssueFields(['a', 'zz'], [issue('a', {})])).toEqual({ status: null, priority: null, assignee: null, projectId: null });
  });
});

describe('BatchToolbar pre-selects the common value', () => {
  const selectedOptions = async () => (await screen.findAllByRole('option')).filter((o) => o.getAttribute('aria-selected') === 'true').map((o) => o.textContent);

  it('ticks the shared priority and status', async () => {
    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} issues={[issue('a', {}), issue('b', {})]} onClear={() => {}} onDone={() => {}} />);
    fireEvent.click(screen.getByText('batch.priority'));
    expect(await selectedOptions()).toEqual(['priority.high']);
    cleanup();

    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} issues={[issue('a', {}), issue('b', {})]} onClear={() => {}} onDone={() => {}} />);
    fireEvent.click(screen.getByText('batch.status'));
    expect(await selectedOptions()).toEqual(['statusName.todo']);
  });

  it('ticks nothing when the values differ, and ticks the shared assignee', async () => {
    const rows = [issue('a', { priority: 'low', assignee_type: 'member', assignee_id: 'u2' }), issue('b', { assignee_type: 'member', assignee_id: 'u2' })];
    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} issues={rows} onClear={() => {}} onDone={() => {}} />);
    fireEvent.click(screen.getByText('batch.priority'));
    expect(await selectedOptions()).toEqual([]);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    cleanup();

    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} issues={rows} onClear={() => {}} onDone={() => {}} />);
    fireEvent.click(screen.getByText('batch.assignee'));
    expect((await selectedOptions()).join()).toContain('Bob');
  });

  it('keeps common fields on the toolbar and only offers removal for selected children', async () => {
    const props = { spaceId: 's1', selected: ['a'], onClear: vi.fn(), onDone: vi.fn() };
    const toolbar = render(<BatchToolbar {...props} issues={[issue('a', {})]} />);
    for (const name of ['field.labels', 'field.project', 'field.dueDate']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    fireEvent.keyDown(screen.getByRole('button', { name: 'detail.more' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: 'menu.setParent' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'menu.removeParent' })).toBeNull();
    toolbar.rerender(<BatchToolbar {...props} issues={[issue('a', { parent_id: 'parent' })]} />);
    expect(await screen.findByRole('menuitem', { name: 'menu.removeParent' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'field.stage' })).toBeTruthy();
  });

  it('can be embedded: inline placement is not absolutely positioned', () => {
    render(<BatchToolbar spaceId="s1" selected={['a']} placement="inline" onClear={() => {}} onDone={() => {}} />);
    expect(screen.getByRole('toolbar').className).not.toContain('absolute');
  });
});

describe('BatchToolbar optimistic update', () => {
  it('shows the new value on the selected issues before the server answers, and does not lock the toolbar', async () => {
    const { teamApi } = await import('../../api');
    let done: (v: { updated: number; unchanged: number; results: { issue_id: string; outcome: 'updated' }[] }) => void = () => {};
    vi.mocked(teamApi.post).mockReturnValue(new Promise((resolve) => (done = resolve)));
    const onLocal = vi.fn();
    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} issues={[issue('a', {}), issue('b', {})]} onClear={() => {}} onDone={() => {}} onLocal={onLocal} />);
    fireEvent.click(screen.getByText('batch.status'));
    fireEvent.click((await screen.findAllByRole('option')).find((o) => o.textContent === 'statusName.in_progress')!);
    expect(onLocal).toHaveBeenCalledWith(['a', 'b'], { status: 'in_progress', status_category: 'started', status_name: 'In Progress' });
    expect(screen.getByText('batch.priority').closest('button')!.hasAttribute('disabled')).toBe(false);
    done({ updated: 2, unchanged: 0, results: ['a', 'b'].map((issue_id) => ({ issue_id, outcome: 'updated' })) });
  });

  it('toasts and reloads the list when the batch write fails', async () => {
    const { teamApi } = await import('../../api');
    const { toast } = await import('@/lib/toast');
    vi.mocked(teamApi.post).mockRejectedValue(new Error('nope'));
    const onDone = vi.fn();
    render(<BatchToolbar spaceId="s1" selected={['a']} issues={[issue('a', {})]} onClear={() => {}} onDone={onDone} onLocal={() => {}} />);
    fireEvent.click(screen.getByText('batch.priority'));
    fireEvent.click((await screen.findAllByRole('option')).find((o) => o.textContent === 'priority.urgent')!);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(onDone).toHaveBeenCalled();
  });
});

describe('BatchToolbar 进退场', () => {
  // jsdom 没有 CSS：挂一条退场动画，让条像真环境一样先进入 closed 态
  const style = document.createElement('style');
  afterEach(() => style.remove());
  const bar = () => screen.queryByRole('toolbar', { name: 'batch.label' });
  const mount = (selected: string[], placement?: 'inline') => (
    <BatchToolbar spaceId="s1" selected={selected} placement={placement} onClear={() => {}} onDone={() => {}} />
  );

  it('取消选择后条先进入 closed 态、数字停在最后一次，animationend 才卸载', () => {
    style.textContent = '.team-rise[data-state=closed]{animation-name:x}';
    document.head.append(style);
    const { rerender } = render(mount(['a', 'b']));
    expect(bar()?.dataset.state).toBe('open');
    expect(bar()?.className).toContain('team-rise');
    rerender(mount([]));
    expect(bar()?.dataset.state).toBe('closed');
    expect(screen.getByText('batch.selected')).toBeTruthy();
    fireEvent(bar()!, new Event('webkitAnimationEnd', { bubbles: true }));
    expect(bar()).toBeNull();
  });

  it('没有退场动画就当场卸载；inline 的条也带 team-rise', () => {
    const { rerender } = render(mount(['a'], 'inline'));
    expect(bar()?.className).toContain('team-rise');
    rerender(mount([], 'inline'));
    expect(bar()).toBeNull();
  });

  it('浮动条的居中位移在外层包裹上，动画的 transform 不会把它盖掉', () => {
    render(mount(['a']));
    expect(bar()?.className).not.toContain('-translate-x-1/2');
    expect(bar()?.parentElement?.className).toContain('-translate-x-1/2');
  });
});
