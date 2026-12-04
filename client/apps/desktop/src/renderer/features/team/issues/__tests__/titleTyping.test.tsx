// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { get, patch, toastError } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), toastError: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { error: toastError, success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get, post: vi.fn(async () => ({})), del: vi.fn(), patch } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
// 页面的其余部分和这条用例无关：这里只看改属性时详情页先变后同步、失败回滚
vi.mock('../detail/CommentComposer', () => ({ CommentComposer: () => null }));
const timeline = vi.hoisted(() => ({ renders: 0 }));
vi.mock('../detail/Timeline', () => ({ Timeline: () => { timeline.renders += 1; return <div data-testid="timeline" />; }, mergeRepeatedRunErrors: (e: unknown[]) => ({ entries: e }) }));
vi.mock('../detail/IssueDescription', () => ({ IssueDescription: () => null }));
vi.mock('../detail/IssueProperties', () => ({
  IssueProperties: ({ issue, onChange }: { issue: { priority: string; status: string }; onChange: (p: Record<string, unknown>) => void }) => (
    <div>
      <span data-testid="priority">{issue.priority}</span>
      <button onClick={() => onChange({ priority: 'urgent' })}>set-urgent</button>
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
    me: null, refresh: () => {}, status: () => undefined, actorName: () => '',
  }),
}));

import { IssueDetailBody } from '../../pages/IssueDetailPage';
import { teamQueryClient } from '../../query/client';
import { createRealtimeSync } from '../../query/realtime';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1', title: 'Hello', status: 'todo', status_category: 'unstarted', priority: 'low', revision: 1 };

function mount() {
  get.mockImplementation((path: string) => {
    if (path === '/team/v1/issues/i1') return Promise.resolve(ISSUE);
    if (path.endsWith('/timeline')) return Promise.resolve({ entries: [] });
    if (path.endsWith('/children')) return Promise.resolve({ issues: [], groups: [] });
    return Promise.resolve([]);
  });
  return render(
    <MemoryRouter>
      <IssueDetailBody issueId="i1" />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  teamQueryClient.clear();
  get.mockReset();
  patch.mockReset();
  toastError.mockReset();
});

describe('任务详情标题输入', () => {
  it('打字只重渲染标题框，时间线不跟着重画；失焦才保存', async () => {
    patch.mockResolvedValue({ ...ISSUE, title: 'Hello world', revision: 2 });
    mount();
    const box = (await screen.findByLabelText('field.title')) as HTMLTextAreaElement;
    await waitFor(() => expect(screen.getByTestId('timeline')).toBeTruthy());
    const before = timeline.renders;
    fireEvent.focus(box);
    for (const v of ['Hello w', 'Hello wo', 'Hello wor', 'Hello worl', 'Hello world']) fireEvent.change(box, { target: { value: v } });
    expect(box.value).toBe('Hello world');
    expect(timeline.renders).toBe(before);
    expect(patch).not.toHaveBeenCalled();
    fireEvent.blur(box);
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/i1', expect.objectContaining({ title: 'Hello world' })));
  });

  it('改完立即失焦，保存的是完整标题；刷新后服务端返回的仍是完整标题', async () => {
    patch.mockResolvedValue({ ...ISSUE, title: 'Hello world', revision: 2 });
    const first = mount();
    const box = (await screen.findByLabelText('field.title')) as HTMLTextAreaElement;
    await waitFor(() => expect(screen.getByTestId('timeline')).toBeTruthy());
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: 'Hello world' } });
    fireEvent.blur(box);
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/i1', expect.objectContaining({ title: 'Hello world' })));
    expect(patch.mock.calls.every(([, body]) => body.title === 'Hello world')).toBe(true);
    first.unmount();
    teamQueryClient.clear();
    get.mockImplementation((path: string) => {
      if (path === '/team/v1/issues/i1') return Promise.resolve({ ...ISSUE, title: 'Hello world', revision: 2 });
      if (path.endsWith('/timeline')) return Promise.resolve({ entries: [] });
      if (path.endsWith('/children')) return Promise.resolve({ issues: [], groups: [] });
      return Promise.resolve([]);
    });
    render(<MemoryRouter><IssueDetailBody issueId="i1" /></MemoryRouter>);
    await waitFor(() => expect((screen.getByLabelText('field.title') as HTMLTextAreaElement).value).toBe('Hello world'));
  });

  it('清空后失焦不保存，框回到服务端标题', async () => {
    mount();
    const box = (await screen.findByLabelText('field.title')) as HTMLTextAreaElement;
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: '   ' } });
    fireEvent.blur(box);
    await waitFor(() => expect((screen.getByLabelText('field.title') as HTMLTextAreaElement).value).toBe('Hello'));
    expect(patch).not.toHaveBeenCalled();
  });

  it('没在改的时候，服务端推来新标题，框跟着换', async () => {
    mount();
    await screen.findByLabelText('field.title');
    await waitFor(() => expect(screen.getByTestId('timeline')).toBeTruthy());
    await act(async () => {
      createRealtimeSync(teamQueryClient).handle({ type: 'issue:updated', space_id: 's1', payload: { issue: { id: 'i1', title: 'Renamed', revision: 2 } } } as never);
    });
    await waitFor(() => expect((screen.getByLabelText('field.title') as HTMLTextAreaElement).value).toBe('Renamed'));
  });

  it('正在改的时候，服务端推来新标题不覆盖输入框', async () => {
    mount();
    const box = (await screen.findByLabelText('field.title')) as HTMLTextAreaElement;
    await waitFor(() => expect(screen.getByTestId('timeline')).toBeTruthy());
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: 'Mine' } });
    await act(async () => {
      createRealtimeSync(teamQueryClient).handle({ type: 'issue:updated', space_id: 's1', payload: { issue: { id: 'i1', title: 'Theirs', revision: 2 } } } as never);
    });
    expect((screen.getByLabelText('field.title') as HTMLTextAreaElement).value).toBe('Mine');
  });
});
