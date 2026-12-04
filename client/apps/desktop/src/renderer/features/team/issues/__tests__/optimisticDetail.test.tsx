// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { get, patch, toastError } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), toastError: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { error: toastError, success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string, args?: { name?: string }) => args?.name ? `${k}|${args.name}` : k, i18n: { language: 'en' } }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get, post: vi.fn(async () => ({})), del: vi.fn(), patch } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
// 页面的其余部分和这条用例无关：这里只看改属性时详情页先变后同步、失败回滚
vi.mock('../detail/CommentComposer', () => ({ CommentComposer: () => null }));
vi.mock('../detail/Timeline', () => ({
  Timeline: ({ unreadRunId }: { unreadRunId?: string | null }) => <div data-testid="timeline" data-unread-run={unreadRunId} />,
  mergeRepeatedRunErrors: (e: unknown[]) => ({ entries: e }),
}));
vi.mock('../detail/IssueDescription', () => ({ IssueDescription: () => null }));
vi.mock('../detail/IssueProperties', () => ({
  IssueProperties: ({ issue, onChange }: { issue: { priority: string; status: string; assignee_id?: string | null }; onChange: (p: Record<string, unknown>) => void }) => (
    <div>
      <span data-testid="priority">{issue.priority}</span>
      <span data-testid="status">{issue.status}</span>
      <span data-testid="assignee">{issue.assignee_id ?? ''}</span>
      <button onClick={() => onChange({ priority: 'urgent' })}>set-urgent</button>
      <button onClick={() => onChange({ status: 'in_progress' })}>set-in-progress</button>
      <button onClick={() => onChange({ assignee_type: 'employee', assignee_id: 'e1' })}>set-assignee</button>
    </div>
  ),
  AssigneeField: () => null,
  PropertyStrip: () => null,
  ParentSection: () => null,
}));
vi.mock('../detail/SubIssues', () => ({ SubIssues: () => null }));
vi.mock('../detail/ExecutionLog', async (orig) => ({ ...((await orig()) as object), ExecutionLog: () => null, FailedRunBanner: () => null }));
vi.mock('../../vcs/PullRequestsSection', () => ({ PullRequestsSection: () => null }));
vi.mock('../../quick-actions/QuickActionsSection', () => ({ QuickActionsSection: () => null }));
vi.mock('../../wakeups/WakeupsSection', () => ({ WAKEUPS_SECTION_ID: 'w', WakeupsSection: () => null }));
vi.mock('../../wakeups/WakeupHeaderChip', () => ({ WakeupHeaderChip: () => null }));
vi.mock('../../inbox/SubscribeButton', () => ({ SubscribeButton: () => null }));
vi.mock('../detail/DeliverablesSection', () => ({ DeliverablesSection: () => null }));
vi.mock('../detail/DuplicatesSection', () => ({ DuplicatesSection: () => null }));
vi.mock('../../chat/IssueChatDock', () => ({ DOCK_WIDTH: 420, IssueChatDock: () => null }));
vi.mock('../CreateIssueDialog', () => ({ CreateIssueDialog: () => null }));
vi.mock('../IssueActionsMenu', () => ({ IssueActionsMenu: () => null, useIssuePin: () => ({ pinned: false, toggle: vi.fn() }) }));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1', statuses: [], labels: [], properties: [], members: [], employees: [], squads: [], projects: [], loaded: true,
    me: null, refresh: () => {}, status: () => undefined, actorAvatar: () => '',
    actorName: (type: string, id: string) => type === 'employee' && id === 'e1' ? 'Eve' : id === 'u1' ? 'Alice' : '',
  }),
}));

import { TeamApiError } from '../../api';
import { teamQueryClient } from '../../query/client';
import { IssueDetailBody } from '../../pages/IssueDetailPage';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1', title: 'Hello', status: 'todo', status_category: 'unstarted', priority: 'low', revision: 1 };

function mount(issue: Record<string, unknown> = ISSUE, onDone?: () => void) {
  get.mockImplementation((path: string) => {
    if (path === '/team/v1/issues/i1') return Promise.resolve(issue);
    if (path.endsWith('/timeline')) return Promise.resolve({ entries: [] });
    if (path.endsWith('/children')) return Promise.resolve({ issues: [], groups: [] });
    return Promise.resolve([]);
  });
  return render(
    <MemoryRouter>
      <IssueDetailBody issueId="i1" onDone={onDone} />
    </MemoryRouter>,
  );
}

it('links to the requesting member under the creator of a delegated issue', async () => {
  mount({ ...ISSUE, creator_type: 'employee', creator_id: 'e1', requester_id: 'u1' });
  const requester = await screen.findByRole('link', { name: 'field.requestedOnBehalfOf|Alice' });
  expect(requester.getAttribute('href')).toBe('/team/s1/members/u1');
  expect(requester.parentElement?.parentElement?.textContent).toContain('Eve');
});

it('passes a visible unread run from the issue URL to the timeline', async () => {
  get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/issues/i1') return ISSUE;
    if (path.endsWith('/timeline')) return { entries: [] };
    if (path.endsWith('/runs')) return [{ id: 'r1', status: 'completed' }];
    if (path.endsWith('/children')) return { issues: [], groups: [] };
    return [];
  });
  render(
    <MemoryRouter initialEntries={['/team/s1/issues/i1?run=r1']}>
      <IssueDetailBody issueId="i1" />
    </MemoryRouter>,
  );
  await waitFor(() => expect(screen.getByTestId('timeline').getAttribute('data-unread-run')).toBe('r1'));
});

afterEach(() => {
  cleanup();
  teamQueryClient.clear();
  get.mockReset();
  patch.mockReset();
  toastError.mockReset();
});

describe('任务详情改属性先变后同步', () => {
  it('未完成任务可从详情直接归档当前通知', async () => {
    const archive = vi.fn();
    mount(ISSUE, archive);
    fireEvent.click(await screen.findByRole('button', { name: 'detail.archiveNotification' }));
    expect(archive).toHaveBeenCalledOnce();
    expect(patch).not.toHaveBeenCalled();
  });

  it('点完属性值立刻变，服务端返回后以返回为准', async () => {
    let done: (v: unknown) => void = () => {};
    patch.mockReturnValue(new Promise((r) => (done = r)));
    mount();
    await waitFor(() => expect(screen.getByTestId('priority').textContent).toBe('low'));
    fireEvent.click(screen.getByText('set-urgent'));
    await waitFor(() => expect(screen.getByTestId('priority').textContent).toBe('urgent'));
    expect(patch).toHaveBeenCalledWith('/team/v1/issues/i1', expect.objectContaining({ priority: 'urgent' }));
    done({ ...ISSUE, priority: 'urgent', revision: 2 });
    await waitFor(() => expect(screen.getByTestId('priority').textContent).toBe('urgent'));
    expect(toastError).not.toHaveBeenCalled();
  });

  it('改状态立刻显示新值并发出 PATCH，服务端返回后保持', async () => {
    let done: (v: unknown) => void = () => {};
    patch.mockReturnValue(new Promise((r) => (done = r)));
    mount();
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('todo'));
    fireEvent.click(screen.getByText('set-in-progress'));
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('in_progress'));
    expect(patch).toHaveBeenCalledWith('/team/v1/issues/i1', expect.objectContaining({ status: 'in_progress' }));
    done({ ...ISSUE, status: 'in_progress', revision: 2 });
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('in_progress'));
    expect(toastError).not.toHaveBeenCalled();
  });

  it('改负责人被服务端拒绝（已归档）：负责人退回原样、弹失败提示', async () => {
    patch.mockRejectedValue(new TeamApiError('数字员工已归档', 'archived', 409));
    mount();
    await waitFor(() => expect(screen.getByTestId('assignee').textContent).toBe(''));
    fireEvent.click(screen.getByText('set-assignee'));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('数字员工已归档'));
    expect(patch).toHaveBeenCalledWith('/team/v1/issues/i1', expect.objectContaining({ assignee_id: 'e1' }));
    expect(screen.getByTestId('assignee').textContent).toBe('');
    expect(screen.queryByText('数字员工已归档')).toBeNull();
  });

  it('保存失败：值退回、弹 toast，页面里不留红字', async () => {
    patch.mockRejectedValue(new TeamApiError('没有权限', 'forbidden', 403));
    mount();
    await waitFor(() => expect(screen.getByTestId('priority').textContent).toBe('low'));
    fireEvent.click(screen.getByText('set-urgent'));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('没有权限'));
    expect(screen.getByTestId('priority').textContent).toBe('low');
    expect(screen.queryByText('没有权限')).toBeNull();
  });
});
