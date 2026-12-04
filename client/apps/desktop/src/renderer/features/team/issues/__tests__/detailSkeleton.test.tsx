// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get, post: vi.fn(async () => ({})), del: vi.fn(), patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null, dataOwnerId: 'viewer' }) }));
// 页面的其余部分和这条用例无关：骨架只看 IssueDetailBody 在数据没回来时的样子
vi.mock('../detail/CommentComposer', () => ({ CommentComposer: () => null }));
vi.mock('../detail/Timeline', () => ({ Timeline: () => <div data-testid="timeline" />, mergeRepeatedRunErrors: (e: unknown[]) => ({ entries: e }) }));
vi.mock('../detail/IssueDescription', () => ({ IssueDescription: () => null }));
vi.mock('../detail/IssueProperties', () => ({ AssigneeField: () => null, IssueProperties: () => null, PropertyStrip: () => null, ParentSection: () => null }));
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
    me: null, refresh: () => {}, status: () => undefined, actorName: () => '',
  }),
}));

import { TeamApiError } from '../../api';
import { teamQueryClient } from '../../query/client';
import { IssueDetailBody } from '../../pages/IssueDetailPage';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1', title: 'Hello', status: 'todo', status_category: 'todo', revision: 1 };

function mount(peek?: Parameters<typeof IssueDetailBody>[0]['peek'], summary?: Parameters<typeof IssueDetailBody>[0]['summary']) {
  return render(
    <MemoryRouter initialEntries={["/team/s1/issues/i1"]}>
      <Routes><Route path="/team/:spaceId/issues/:issueId" element={<IssueDetailBody issueId="i1" peek={peek} summary={summary} />} /></Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  teamQueryClient.clear();
  get.mockReset();
});

describe('任务详情加载骨架', () => {
  it('任务没回来时画骨架，回来后骨架消失、评论区在时间线到之前也是骨架', async () => {
    let resolveIssue: (v: unknown) => void = () => {};
    let resolveTimeline: (v: unknown) => void = () => {};
    get.mockImplementation((path: string) => {
      if (path === '/team/v1/issues/i1') return new Promise((r) => (resolveIssue = r));
      if (path.endsWith('/timeline')) return new Promise((r) => (resolveTimeline = r));
      if (path.endsWith('/children')) return Promise.resolve({ issues: [], groups: [] });
      return Promise.resolve([]);
    });
    mount();
    expect(screen.getByTestId('issue-detail-skeleton')).toBeTruthy();
    expect(screen.queryByTestId('timeline')).toBeNull();

    resolveIssue(ISSUE);
    await waitFor(() => expect(screen.queryByTestId('issue-detail-skeleton')).toBeNull());
    // 任务到了、时间线还没到：评论区是骨架，不是空白也不是「还没有评论」
    expect(screen.getByTestId('timeline-skeleton')).toBeTruthy();
    expect(screen.queryByTestId('timeline')).toBeNull();

    resolveTimeline({ entries: [] });
    await waitFor(() => expect(screen.getByTestId('timeline')).toBeTruthy());
    expect(screen.queryByTestId('timeline-skeleton')).toBeNull();
  });

  it('renders the authorized title and status before the issue and timeline finish', () => {
    get.mockImplementation(() => new Promise(() => {}));
    mount(undefined, { id: 'i1', space_id: 's1', title: 'Known task', status: 'todo',
      status_name: 'To do', status_category: 'unstarted', viewerId: 'viewer' });
    expect(screen.getByRole('heading', { name: 'Known task' })).toBeTruthy();
    expect(screen.getByText('To do')).toBeTruthy();
    expect(screen.getByTestId('timeline-skeleton')).toBeTruthy();
    expect(screen.queryByTestId('timeline')).toBeNull();
  });

  it('does not show a summary from another account', () => {
    get.mockImplementation(() => new Promise(() => {}));
    mount(undefined, { id: 'i1', space_id: 's1', title: 'Private title', status: 'todo',
      status_name: 'To do', status_category: 'unstarted', viewerId: 'previous-viewer' });
    expect(screen.queryByText('Private title')).toBeNull();
    expect(screen.getByTestId('issue-detail-skeleton')).toBeTruthy();
  });

  it('预览形态也画骨架；任务取失败时出「加载失败」和重试，重试成功后进入正文', async () => {
    let fail = true;
    get.mockImplementation((path: string) => {
      if (path === '/team/v1/issues/i1') return fail ? Promise.reject(new TeamApiError('boom', 'x', 500)) : Promise.resolve(ISSUE);
      if (path.endsWith('/timeline')) return Promise.resolve({ entries: [] });
      if (path.endsWith('/children')) return Promise.resolve({ issues: [], groups: [] });
      return Promise.resolve([]);
    });
    mount({ leading: null, trailing: null, onDeleted: () => {} });
    const retry = await screen.findByRole('button', { name: 'state.retry' }, { timeout: 4000 }); // 取任务失败先自动重试一次（1s 后）
    expect(screen.queryByTestId('issue-detail-skeleton')).toBeNull();
    fail = false;
    retry.click();
    await waitFor(() => expect(screen.getByTestId('timeline')).toBeTruthy());
  });
});
