// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../query/client';
import { inboxKeys, inboxListKeys, issueListKeys } from '../query/queries';
import { SubscribeProjectButton } from '../inbox/SubscribeProjectButton';
import { TeamQueryProvider, TeamRealtimeSync } from '../query/TeamQueryProvider';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
type TeamEvent = { type: string; space_id?: string; payload?: unknown };
const events = vi.hoisted(() => {
  const hs = new Set<(e: TeamEvent) => void>();
  return { hs, handler: ((e: TeamEvent) => hs.forEach((h) => h(e))) as (e: TeamEvent) => void };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
const resize = vi.hoisted(() => ({ width: 1600 }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o?.name ? `${k}:${o.name}` : k), i18n: { language: 'en' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:alice' } }) }));
vi.mock('../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u-alice', username: 'alice', display_name: 'alice' }) }));
vi.mock('@/lib/toast', () => ({ toast: toasts }));
vi.mock('../issues/catalog', () => ({
  IssueCatalogProvider: ({ children }: { children: ReactNode }) => children,
  useIssueCatalog: () => ({
    spaceId: 's1',
    employees: [],
    actorName: () => '',
    actorAvatar: () => undefined,
    status: (key: string) =>
      key === 'todo' ? { key, name: 'Todo', category: 'unstarted', color: '#999', is_system: true }
        : key === 'in_review' ? { key, name: '待验收', category: 'started', color: '#0a0', is_system: false } : undefined,
  }),
}));
vi.mock('../events', async () => {
  const { useEffect } = await import('react');
  return {
    useTeamEvents: (h: (e: TeamEvent) => void) => {
      useEffect(() => {
        events.hs.add(h);
        return () => void events.hs.delete(h);
      }, [h]);
    },
  };
});
vi.mock('react-virtuoso', () => import('../../../../test/vitest/react-virtuoso-stub'));
// 包一层记下 useReportNavigating 每次收到的值（jsdom 里 act 会把「详情还没切」的那一帧吞掉，看不到进度条本身亮灭）
const navigating = vi.hoisted(() => ({ calls: [] as boolean[] }));
vi.mock('../components/motion', async (orig) => {
  const m = await orig<typeof import('../components/motion')>();
  return { ...m, useReportNavigating: (busy: boolean) => (navigating.calls.push(busy), m.useReportNavigating(busy)) };
});
vi.mock('../nav', () => ({ useTeamSpaceId: () => 's1', teamPath: (s: string, p = 'inbox') => `/team/${s}/${p}` }));
vi.mock('../api', async (orig) => ({
  ...(await orig<typeof import('../api')>()),
  teamApi: {
    ...api,
    get: async (path: string) => {
      const value = await api.get(path);
      // 只为列表测试里的方便写法补分页外壳，active runs 和延后通知照旧用数组。
      return Array.isArray(value) && /\/inbox(?:\/archived\/page)?(?:\?|$)/.test(path)
        ? { items: value, next_cursor: null, has_more: false } : value;
    },
  },
}));
vi.mock('../pages/IssueDetailPage', () => ({
  IssueDetailPage: ({ back, extraActions, onDone, onDeleted, highlightCommentId, highlightRunId }: {
    back?: { label: string; onClick: () => void }; extraActions?: ReactNode; onDone?: () => void;
    onDeleted?: () => void; highlightCommentId?: string; highlightRunId?: string;
  }) => {
    const { issueId, spaceId } = useParams();
    return (
      <div>
        <div data-testid="issue-detail" data-comment-target={highlightCommentId} data-run-target={highlightRunId}>
          {`${spaceId}/${issueId}`}
        </div>
        {onDone && <button onClick={onDone}>detail-done</button>}
        {onDeleted && <button onClick={onDeleted}>detail-deleted</button>}
        {back && <button onClick={back.onClick}>{`back:${back.label}`}</button>}
        {extraActions}
      </div>
    );
  },
}));

// 只看收件箱交给新建弹窗的预填，弹窗本身另有用例
vi.mock('../issues/CreateIssueDialog', () => ({
  CreateIssueDialog: ({ open, defaults }: { open: boolean; defaults?: Record<string, unknown> }) =>
    open ? <div data-testid="create-issue-dialog">{JSON.stringify(defaults)}</div> : null,
}));

vi.mock('../pages/GoalDetailPage', () => ({
  GoalDetailPage: ({ back, extraActions }: { back?: { label: string; onClick: () => void }; extraActions?: ReactNode }) => {
    const { goalId, spaceId } = useParams();
    return (
      <div>
        <div data-testid="goal-detail">{`${spaceId}/${goalId}`}</div>
        {back && <button onClick={back.onClick}>{`back:${back.label}`}</button>}
        {extraActions}
      </div>
    );
  },
}));

import { failureKind, filterItems, archiveFilters, EMPTY_FILTERS, type InboxItem } from '../inbox/inboxModel';
import { presetSnoozeTime } from '../inbox/InboxSnooze';
import { SubscribeButton } from '../inbox/SubscribeButton';
import { formatResetsAt } from '../employees/quotaError';
import { InboxPage, detailLabel, failureLabel } from '../pages/InboxPage';
import { NotificationsSettings } from '../pages/settings/NotificationsSettings';

class ResizeObserverStub {
  constructor(private cb: (entries: { contentRect: { width: number } }[]) => void) {}
  observe() {
    this.cb([{ contentRect: { width: resize.width } }]);
  }
  unobserve() {}
  disconnect() {}
}

const item = (over: Partial<InboxItem>): InboxItem => ({
  id: 'n1', space_id: 's1', recipient_id: 'u-alice', type: 'new_comment', severity: 'info', issue_id: 'i1', title: 'Fix it',
  body: '', read: false, archived: false, created_at: '2026-10-24T10:00:00Z', actor_type: 'member', actor_id: 'u-bob',
  actor_name: 'Bob', details: {}, issue_identifier: 'S-1', issue_title: 'Fix it', issue_status: 'todo',
  issue_status_category: 'unstarted', issue_priority: 'high', ...over,
});

beforeEach(() => {
  localStorage.removeItem('team.inbox.compact');
  teamQueryClient.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
  resize.width = 1600;
  navigating.calls = [];
  api.post.mockResolvedValue({});
  api.put.mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
}

async function openArchivedInbox() {
  fireEvent.click(await screen.findByRole('button', { name: 'list.archived_title' }));
}

describe('inbox model', () => {
  it('returns a one-day snooze set late at night on the following morning', () => {
    const now = new Date(2026, 10, 19, 23);
    const tomorrowMorning = new Date(2026, 10, 20, 9);
    expect(presetSnoozeTime(now, 0, 1)).toBe(tomorrowMorning.toISOString());
    expect(presetSnoozeTime(now, 1, 0)).toBe(new Date(2026, 10, 20, 0).toISOString());
  });
  it('filters rows by issue status and unread state', () => {
    const rows = [item({ id: 'b', type: 'status_changed' }), item({ id: 'c', issue_id: 'i2' })];
    expect(filterItems(rows, { ...EMPTY_FILTERS, statuses: ['done'] })).toEqual([]);
    expect(filterItems([{ ...rows[0], read: true }, rows[1]], { ...EMPTY_FILTERS, unreadOnly: true })).toHaveLength(1);
  });

  it('idleOnly hides issues an employee is running on, keeps the open one, and ignores goals', () => {
    const rows = [item({ id: 'a', issue_id: 'i1' }), item({ id: 'b', issue_id: 'i2' }), item({ id: 'g', issue_id: null, goal_id: 'g1' })];
    const idle = { ...EMPTY_FILTERS, idleOnly: true };
    const active = new Set(['i1']);
    expect(filterItems(rows, idle, { activeIssueIds: active }).map((r) => r.id)).toEqual(['b']);
    expect(filterItems(rows, idle, { activeIssueIds: active, pinnedIdleKey: 'i1' }).map((r) => r.id)).toEqual(['a', 'b']);
    expect(filterItems(rows, EMPTY_FILTERS, { activeIssueIds: active })).toHaveLength(3);
    expect(archiveFilters(idle).idleOnly).toBe(false);
  });

  it('names the new assignee on reassignment (team dictionary first) and shows the mention body', () => {
    const t = (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join(',')})` : k);
    const name = (k: string) => k;
    const reassigned = item({
      type: 'unassigned',
      details: { new_assignee_type: 'member', new_assignee_id: 'u2', new_assignee_name: 'Bob' },
    });
    expect(detailLabel(t, reassigned, name)).toBe('labels.reassigned_to(Bob)');
    // 团队字典里按 id 取得到就用字典的名字（ADR-0030），字典查不到才用通知里存的快照
    const dict = (type: string, id: string) => (type === 'member' && id === 'u2' ? 'Bobby' : '');
    expect(detailLabel(t, reassigned, name, 'en', dict)).toBe('labels.reassigned_to(Bobby)');
    expect(detailLabel(t, reassigned, name, 'en', () => '')).toBe('labels.reassigned_to(Bob)');
    expect(detailLabel(t, item({ type: 'unassigned' }), name)).toBe('labels.removed_assignee');
    expect(detailLabel(t, item({ type: 'mentioned', body: 'hi\nthere' }), name)).toBe('hi there');
    expect(detailLabel(t, item({ type: 'mentioned' }), name)).toBe('types.mentioned');
  });

  it('describes each notification type', () => {
    const t = (k: string, o?: Record<string, unknown>) =>
      o ? `${k}(${Object.values(o).join(',')})` : k === 'statuses.done' ? 'Done' : k;
    const name = (k: string) => (k === 'done' ? 'Done' : k);
    expect(detailLabel(t, item({ type: 'status_changed', details: { to: 'done' } }), name)).toBe('labels.set_status_to Done');
    expect(detailLabel(t, item({ type: 'status_changed', details: { to: 'custom_x' } }), name)).toBe('labels.set_status_to custom_x');
    expect(detailLabel(t, item({ type: 'assignee_changed', details: { new_assignee_name: 'Bob' } }), name)).toBe('labels.assigned_to(Bob)');
    expect(detailLabel(t, item({ type: 'new_comment', body: 'hello\nworld' }), name)).toBe('hello world');
    expect(detailLabel(t, item({ type: 'reaction_added', details: { emoji: '👍', comment_id: 'c' } }), name)).toBe('labels.reacted_to_comment(👍)');
    expect(detailLabel(t, item({ type: 'task_failed' }), name)).toBe('task_failed'); // 没译文时退回类型名
    expect(detailLabel(t, item({ type: 'children_done', details: { total: 1 } }), name)).toBe('labels.children_done_total(1)');
    expect(detailLabel(t, item({ type: 'unblock_request', details: { ask: '给密码' } }), name)).toBe('labels.unblock_request(给密码)');
    expect(detailLabel(t, item({ type: 'children_done', details: { stage: 2, total: 3 } }), name)).toBe('labels.children_done_stage_total(2,3)');
    expect(detailLabel(t, item({ type: 'goal_paused', issue_id: null, details: { goal_id: 'g', reason: 'budget' } }), name)).toBe('labels.goal_paused.budget');
    expect(detailLabel(t, item({ type: 'goal_paused', issue_id: null, details: { goal_id: 'g', reason: 'escalated' } }), name)).toBe('labels.goal_paused.escalated');
    expect(detailLabel(t, item({ type: 'goal_digest', issue_id: null, body: '3 iterations\nchecks 1/2', details: { goal_id: 'g' } }), name)).toBe('3 iterations');
  });

  it('sorts a run failure report into a kind', () => {
    expect(failureKind("Cloning into 'repo'...\nfatal: unable to access")).toBe('repo');
    expect(failureKind("API Error: 500 invalid character '<' looking for beginning of value")).toBe('model_api');
    expect(failureKind('429 Too Many Requests')).toBe('rate_limit');
    expect(failureKind('something odd')).toBe('generic');
    expect(failureKind('Failed to authenticate. API Error: 403 Insufficient account balance')).toBe('quota');
    expect(failureKind('API Error: 403 forbidden')).toBe('auth');
  });

  it('tells the Kwork 5-hour quota apart from a provider balance and shows when it resets', () => {
    const t = (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join(',')})` : k);
    const iso = '2026-10-26T15:00:00+08:00';
    const time = formatResetsAt(iso, 'en');
    expect(time).toBeTruthy();
    const window = `本档 token 额度已用完（1,000 / 1,000），15:00 重置 [quota.window_exhausted resets_at=${iso}]`;
    expect(failureKind(window)).toBe('window');
    expect(failureLabel(t, window, 'en')).toBe(`failure.window(${time})`);
    expect(failureLabel(t, 'used up [quota.window_exhausted]', 'en')).toBe('failure.window_soon');
    expect(failureLabel(t, '403 Insufficient account balance', 'en')).toBe('failure.quota');
    const name = (k: string) => k;
    expect(detailLabel(t, item({ type: 'quota_warning', issue_id: null, details: { used_pct: 85.4, resets_at: iso } }), name)).toBe(
      `labels.quota_warning(85,${time})`,
    );
    expect(detailLabel(t, item({ type: 'quota_exhausted', issue_id: null, details: { used_pct: '', resets_at: iso } }), name)).toBe(
      `labels.quota_exhausted(${time})`,
    );
    expect(detailLabel(t, item({ type: 'quota_exhausted', issue_id: null, details: { resets_at: '' } }), name)).toBe('labels.quota_exhausted_soon');
  });
});

// 列表的滚动容器在 transition 里挂上（useScrollParent），先画出来的种子行随后换成虚拟列表的行；拿行、滚动之前等换完
const liveRows = async () => {
  await waitFor(() => expect(document.querySelector('[data-testid="inbox-list-pane"] [data-virtuoso-stub]')).not.toBeNull());
  return screen.findAllByTestId('inbox-row');
};

describe('InboxPage', () => {
  // 实时事件由登录区根上的 TeamRealtimeSync 接到缓存失效，页面自己不订阅
  const renderPage = (url = '/team/s1/inbox') =>
    render(
      <TeamQueryProvider>
        <TeamRealtimeSync />
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="/team/:spaceId/inbox/*" element={<InboxPage />} />
          </Routes>
        </MemoryRouter>
      </TeamQueryProvider>,
    );

  it('preloads only the notification the cursor stays on, then reuses those reads on open', async () => {
    const rows = [
      item({ issue_title: 'Passed over', landing: { kind: 'comment', id: 'c1' } }),
      item({ id: 'n2', issue_id: 'i2', issue_title: 'Read next', landing: { kind: 'comment', id: 'c2' } }),
    ];
    api.get.mockImplementation(async (path: string) => path.includes('/issues/i2') ? [] : rows);
    renderPage();
    await waitFor(() => expect(screen.getByText('Read next').closest('[data-virtuoso-stub]')).toBeTruthy());
    const [first, second] = screen.getAllByTestId('inbox-row');
    const point = (row: HTMLElement) => {
      const event = createEvent.pointerOver(row);
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      fireEvent(row, event);
    };
    const issueReads = () => api.get.mock.calls.map(([path]) => path).filter((path) => /^\/team\/v1\/issues\//.test(path));
    vi.useFakeTimers();
    try {
      point(first);
      await act(() => vi.advanceTimersByTimeAsync(80));
      fireEvent.pointerOut(first, { relatedTarget: second });
      point(second);
      await act(() => vi.advanceTimersByTimeAsync(120));
    } finally {
      vi.useRealTimers();
    }
    expect(issueReads()).toEqual(['/team/v1/issues/i2', '/team/v1/issues/i2/timeline/thread/c2']);
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(second);
    await screen.findByTestId('issue-detail');
    expect(issueReads().filter((path) => path === '/team/v1/issues/i2')).toHaveLength(1);
    expect(issueReads().filter((path) => path.endsWith('/timeline/thread/c2'))).toHaveLength(1);
  });

  it('preloads a keyboard-focused notice after the delay and clears a pending read on access changes', async () => {
    api.get.mockResolvedValue([
      item({ issue_title: 'Focused', landing: { kind: 'comment', id: 'c1' } }),
      item({ id: 'n2', issue_id: 'i2', issue_title: 'Other task', landing: { kind: 'comment', id: 'c2' } }),
    ]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Focused').closest('[data-virtuoso-stub]')).toBeTruthy());
    const [first, second] = screen.getAllByTestId('inbox-row');
    vi.useFakeTimers();
    try {
      act(() => first.focus());
      await act(() => vi.advanceTimersByTimeAsync(120));
      act(() => second.focus());
      act(() => events.handler({ type: 'project_access:changed', space_id: 's1' }));
      await act(() => vi.advanceTimersByTimeAsync(120));
    } finally {
      vi.useRealTimers();
    }
    expect(api.get).toHaveBeenCalledWith('/team/v1/issues/i1');
    expect(api.get).toHaveBeenCalledWith('/team/v1/issues/i1/timeline/thread/c1');
    expect(api.get).not.toHaveBeenCalledWith('/team/v1/issues/i2');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('reads the latest discussion when a focused row changes target during the delay', async () => {
    const initial = item({ issue_title: 'Focused row', landing: { kind: 'comment', id: 'older' } });
    api.get.mockResolvedValue([initial]);
    renderPage();
    await waitFor(() => expect(screen.getByText('Focused row').closest('[data-virtuoso-stub]')).toBeTruthy());
    const row = screen.getByTestId('inbox-row');
    vi.useFakeTimers();
    try {
      act(() => row.focus());
      await act(() => vi.advanceTimersByTimeAsync(60));
      await act(async () => {
        const newer = { ...initial, landing: { kind: 'comment' as const, id: 'newer' } };
        teamQueryClient.setQueriesData({
          queryKey: inboxListKeys.all('s1'),
          predicate: (query) => query.queryKey[2] === 'main',
        }, { pages: [{ items: [newer], next_cursor: null, has_more: false }], pageParams: [null] });
      });
      expect(document.activeElement).toBe(row);
      await act(() => vi.advanceTimersByTimeAsync(60));
    } finally {
      vi.useRealTimers();
    }
    expect(api.get).toHaveBeenCalledWith('/team/v1/issues/i1/timeline/thread/newer');
    expect(api.get).not.toHaveBeenCalledWith('/team/v1/issues/i1/timeline/thread/older');
  });

  it('preloads the default archive page after opening inbox without loading snoozed', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('/inbox/archived/page')) return [item({ id: 'archived', issue_title: 'Archived row', archived: true })];
      return [item({ issue_title: 'Current row' })];
    });
    renderPage();
    await screen.findByText('Current row');
    const archiveRequests = () => api.get.mock.calls.filter(([path]) => String(path).includes('/inbox/archived/page'));
    await waitFor(() => expect(archiveRequests()).toHaveLength(1));
    expect(api.get.mock.calls.some(([path]) => String(path).endsWith('/snoozed'))).toBe(false);
    await openArchivedInbox();
    expect(await screen.findByText('Archived row')).toBeTruthy();
    expect(archiveRequests()).toHaveLength(1);
  });

  it('does not refresh a previously paged archive in the background', async () => {
    api.get.mockResolvedValue([item({ issue_title: 'Current row' })]);
    renderPage();
    const archived = () => teamQueryClient.getQueryCache().getAll().find((query) => query.queryKey[2] === 'archived');
    await screen.findByText('Current row');
    await waitFor(() => expect(archived()?.state.status).toBe('success'));
    const key = archived()!.queryKey;
    cleanup();
    teamQueryClient.setQueryData(key, {
      pageParams: [null, 'next'],
      pages: [{ items: [], next_cursor: 'next', has_more: true }, { items: [], next_cursor: null, has_more: false }],
    });
    await teamQueryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: 'none' });
    api.get.mockClear();
    renderPage();
    await screen.findByText('Current row');
    expect(archived()?.state.fetchStatus).toBe('idle');
    expect(api.get.mock.calls.some(([path]) => String(path).includes('/inbox/archived/page'))).toBe(false);
  });

  it('offers compact single-line rows and restores the density on a later visit', async () => {
    localStorage.removeItem('team.inbox.compact');
    api.get.mockResolvedValue([item({ issue_title: 'Dense row', body: 'Second-line preview' })]);
    renderPage();
    const row = (await screen.findByText('Dense row')).closest('[data-testid="inbox-row"]') as HTMLElement;
    expect(row.style.height).toBe('56px');
    openMenu(screen.getByRole('button', { name: 'menu.more' }));
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'menu.compact' }));
    await waitFor(() => expect((screen.getByText('Dense row').closest('[data-testid="inbox-row"]') as HTMLElement).style.height).toBe('40px'));
    expect(screen.queryByText('Second-line preview')).toBeNull();
    cleanup();
    renderPage();
    expect((await screen.findByText('Dense row')).closest('[data-testid="inbox-row"]')?.getAttribute('data-compact')).toBe('true');
    localStorage.removeItem('team.inbox.compact');
  });

  it('延后通知后无需实时事件即可刷新列表和侧栏未读数', async () => {
    const unread = inboxKeys.unreadSummary();
    teamQueryClient.setQueryData(unread, { total: 1 });
    api.get.mockResolvedValue([item({ read: true })]);
    api.put.mockImplementation(async () => {
      api.get.mockResolvedValue([]);
      return { previous_until: null };
    });
    renderPage();
    fireEvent.click(await screen.findByTestId('inbox-row'));
    await screen.findByTestId('issue-detail');
    const snoozeButtons = screen.getAllByRole('button', { name: 'snooze.action' });
    openMenu(snoozeButtons.at(-1)!);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'snooze.one_hour' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/issues/i1/inbox/snooze', { until: expect.any(String) }));
    await screen.findByText('list.empty');
    expect(teamQueryClient.getQueryState(unread)?.isInvalidated).toBe(true);
  });

  it('opens the snoozed view directly without needing an issue in the URL', async () => {
    api.get.mockImplementation(async (path: string) => path.endsWith('/inbox/snoozed')
      ? [item({ issue_title: 'Postponed issue', snoozed_until: '2027-02-01T10:00:00Z' })]
      : []);
    renderPage('/team/s1/inbox?view=snoozed');
    expect(await screen.findByText('Postponed issue')).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/inbox/snoozed');
    expect(api.get).not.toHaveBeenCalledWith('/team/v1/spaces/s1/inbox');
  });

  it('lists one row per group as served, marks read on select and embeds the issue detail', async () => {
    const read = new Set<string>();
    api.post.mockImplementation(async (path: string) => {
      read.add(path.split('/')[4]);
      return {};
    });
    api.get.mockImplementation(async () =>
      [
        item({ id: 'n2', type: 'status_changed', created_at: '2026-10-24T11:00:00Z', details: { to: 'in_review' } }),
        item({ id: 'n3', issue_id: 'i2', issue_title: 'Other', read: true }),
      ].map((i) => (read.has(i.id) ? { ...i, read: true } : i)),
    );
    renderPage();
    const rows = await liveRows();
    expect(rows).toHaveLength(2);
    expect(screen.getAllByTestId('inbox-unread-dot')).toHaveLength(1);
    fireEvent.click(rows[0]);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/n2/read'));
    expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i1');
    expect(screen.queryAllByTestId('inbox-unread-dot')).toHaveLength(0);
    // 已读的那条再选不再请求
    api.post.mockClear();
    fireEvent.click(rows[1]);
    await waitFor(() => expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i2'));
    expect(api.post).not.toHaveBeenCalled();
  });

  it('keeps the first unread landing after the read receipt updates the group', async () => {
    let read = false;
    api.get.mockImplementation(async () => [item({
      read, landing: read ? { kind: 'comment', id: 'newest' } : { kind: 'run', id: 'first-unread-failure' },
    })]);
    api.post.mockImplementation(async () => { read = true; return {}; });
    renderPage();
    fireEvent.click((await liveRows())[0]);
    await waitFor(() => expect(api.get.mock.calls.filter(([path]) => path === '/team/v1/spaces/s1/inbox')).toHaveLength(2));
    expect(screen.getByTestId('issue-detail').dataset.runTarget).toBe('first-unread-failure');
    expect(screen.getByTestId('issue-detail').dataset.commentTarget).toBeUndefined();
  });

  it('unsubscribe and archive removes the row, and undo uses the original subscription stamp', async () => {
    let archived = false;
    api.get.mockImplementation(async (path: string) => path.endsWith('/children') ? { issues: [], groups: [] } :
      archived ? [] : [item({ id: 'notice', can_unsubscribe_archive: true, read: true })]);
    api.post.mockImplementation(async (path: string) => {
      archived = !path.endsWith('/undo');
      return { unsubscribed_at: '2026-11-19T09:00:00Z' };
    });
    renderPage();
    const [row] = await liveRows();
    openMenu(within(row).getByRole('button', { name: 'list.actions_aria' }));
    const unsubscribe = () => screen.getByRole('menuitem', { name: 'context_menu.unsubscribe_archive' });
    await waitFor(() => expect(unsubscribe().hasAttribute('aria-haspopup')).toBe(false));
    fireEvent.click(unsubscribe());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/notice/unsubscribe-archive', { scope: 'issue' }));
    await waitFor(() => expect(screen.queryByTestId('inbox-row')).toBeNull());
    toasts.info.mock.calls.find(([msg]) => msg === 'toast.unsubscribed_archived')?.[1].action.onClick();
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/notice/unsubscribe-archive/undo', {
      unsubscribed_at: '2026-11-19T09:00:00Z',
    }));
  });

  it('a failed first load says so with a retry, not 「inbox is empty」; retrying shows the items', async () => {
    let fail = true;
    api.get.mockImplementation(async (path: string) => {
      if (path.startsWith('/team/v1/spaces/s1/inbox') && fail) throw new Error('network down');
      return [];
    });
    renderPage();
    expect(await screen.findByText('errors.load_failed', {}, { timeout: 5000 })).toBeTruthy(); // 查询会先重试一次
    expect(screen.queryByText('list.empty')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'list.retry' }));
    await screen.findByText('list.empty');
    expect(screen.queryByText('errors.load_failed')).toBeNull();
  });

  it('draws a skeleton list and detail on first load instead of the empty state or the select prompt', async () => {
    let release: (v: unknown) => void = () => {};
    api.get.mockImplementation(() => new Promise((r) => (release = r)));
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelectorAll('[data-skeleton]').length).toBeGreaterThanOrEqual(17));
    expect(screen.queryByText('list.empty')).toBeNull();
    expect(screen.queryByText('detail.select_prompt')).toBeNull();
    await act(async () => release([]));
    await screen.findByText('list.empty');
    expect(container.querySelector('[data-skeleton]')).toBeNull();
  });

  it('reports navigating while the detail swap is pending, and stops once it caught up', async () => {
    api.get.mockResolvedValue([item({ id: 'n1', read: true }), item({ id: 'n3', issue_id: 'i2', issue_title: 'Other', read: true })]);
    renderPage();
    const rows = await screen.findAllByTestId('inbox-row');
    // 还没选中任何一条：不报
    expect(navigating.calls).not.toContain(true);
    fireEvent.click(rows[0]);
    await screen.findByTestId('issue-detail');
    expect(navigating.calls).toContain(true);
    expect(navigating.calls.at(-1)).toBe(false);
  });

  it('keeps the displayed row and its shortcuts while the next issue and its target discussion load', async () => {
    let releaseIssue!: (issue: { id: string }) => void;
    const nextIssue = new Promise<{ id: string }>((resolve) => { releaseIssue = resolve; });
    let archived = false;
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/issues/i1') return { id: 'i1' };
      if (path === '/team/v1/issues/i2') return nextIssue;
      const first = item({ id: 'n1', read: true });
      const next = item({ id: 'n2', issue_id: 'i2', issue_title: 'Next', landing: { kind: 'comment', id: 'c2' } });
      return path.includes('/inbox') ? (archived ? [next] : [first, next]) : [];
    });
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/inbox/n1/archive') archived = true;
      return {};
    });
    renderPage();
    const [first, next] = await liveRows();
    fireEvent.click(first);
    await screen.findByTestId('issue-detail');
    fireEvent.click(next);
    expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i1');
    expect(first.getAttribute('aria-current')).toBe('true');
    expect(next.hasAttribute('aria-current')).toBe(false);
    expect(navigating.calls.at(-1)).toBe(true);
    expect(api.get).toHaveBeenCalledWith('/team/v1/issues/i2/timeline/thread/c2');
    expect(api.post).not.toHaveBeenCalledWith('/team/v1/inbox/n2/read');

    const snooze = within(screen.getByTestId('issue-detail').parentElement!).getByRole('button', { name: 'snooze.action' });
    fireEvent.keyDown(window, { key: 'h', code: 'KeyH' });
    expect(snooze.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(await screen.findByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    // Radix 关闭后把焦点还给按钮，先离开它的快捷键提示浮层再按 E。
    act(() => first.focus());
    await waitFor(() => expect(document.querySelector('[data-radix-popper-content-wrapper]')).toBeNull());
    fireEvent.keyDown(window, { key: 'e', code: 'KeyE' });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/n1/archive'));
    expect(screen.queryByTestId('issue-detail')).toBeNull();
    fireEvent.keyDown(window, { key: 'e', code: 'KeyE' });
    expect(api.post).not.toHaveBeenCalledWith('/team/v1/inbox/n2/archive');

    await act(async () => releaseIssue({ id: 'i2' }));
    expect((await screen.findByTestId('issue-detail')).textContent).toBe('s1/i2');
    expect(screen.getByTestId('issue-detail').dataset.commentTarget).toBe('c2');
    expect(screen.getByTestId('inbox-row').getAttribute('aria-current')).toBe('true');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/n2/read'));
  });

  it('only opens the latest choice and keeps the old detail on a network failure until retry succeeds', async () => {
    let releaseSkipped!: (issue: { id: string }) => void;
    const skipped = new Promise<{ id: string }>((resolve) => { releaseSkipped = resolve; });
    let failed = true;
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/issues/i1') return { id: 'i1' };
      if (path === '/team/v1/issues/i2') return skipped;
      if (path === '/team/v1/issues/i3') {
        if (failed) throw new Error('network down');
        return { id: 'i3' };
      }
      return path.includes('/inbox') ? [
        item({ id: 'n1', read: true }),
        item({ id: 'n2', issue_id: 'i2', issue_title: 'Skipped' }),
        item({ id: 'n3', issue_id: 'i3', issue_title: 'Retry' }),
      ] : [];
    });
    renderPage();
    const [first, second, third] = await liveRows();
    fireEvent.click(first);
    await screen.findByTestId('issue-detail');
    fireEvent.click(second);
    fireEvent.click(third);
    await act(async () => releaseSkipped({ id: 'i2' }));
    const retry = await screen.findByRole('button', { name: 'state.retry' }, { timeout: 5000 });
    expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i1');
    expect(first.getAttribute('aria-current')).toBe('true');
    expect(api.post).not.toHaveBeenCalledWith('/team/v1/inbox/n2/read');

    failed = false;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i3'));
    expect(third.getAttribute('aria-current')).toBe('true');
    expect(screen.queryByRole('button', { name: 'state.retry' })).toBeNull();
  });

  it('selects the row named by ?issue= (system notification banner click)', async () => {
    api.get.mockResolvedValue([item({ id: 'n1', read: true }), item({ id: 'n3', issue_id: 'i2', issue_title: 'Other', read: true })]);
    render(
      <MemoryRouter initialEntries={['/team/s1/inbox?issue=i2']}>
        <Routes>
          <Route path="/team/:spaceId/inbox/*" element={<InboxPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i2'));
    expect(screen.getAllByTestId('inbox-row').find((r) => r.getAttribute('aria-current'))?.textContent).toContain('Other');
  });

  it('right-click menu opens the notification', async () => {
    api.get.mockResolvedValue([item({ id: 'n1', read: true }), item({ id: 'n3', issue_id: 'i2', issue_title: 'Other', read: true })]);
    renderPage();
    const rows = await screen.findAllByTestId('inbox-row');
    fireEvent.contextMenu(rows[1], { clientX: 10, clientY: 10 });
    fireEvent.click(await screen.findByText('context_menu.open'));
    await waitFor(() => expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i2'));
  });

  it('row「…」button sits in the trailing column, a direct child of the row, not in the title line', async () => {
    api.get.mockResolvedValue([item({ id: 'n1', read: true })]);
    renderPage();
    const row = await screen.findByTestId('inbox-row');
    const trigger = within(row).getByRole('button', { name: 'list.actions_aria' });
    expect(trigger.parentElement).toBe(row);
  });

  it('right-click menu marks unread and archives; header menu runs bulk actions', async () => {
    api.get.mockResolvedValue([item({ id: 'n1', read: true })]);
    renderPage();
    const [row] = await liveRows();
    fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
    fireEvent.click(await screen.findByText('context_menu.mark_unread'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/n1/unread'));
    openMenu(within(row).getByRole('button', { name: 'list.actions_aria' }));
    fireEvent.click(await screen.findByText('context_menu.archive'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/n1/archive'));
    openMenu(screen.getByRole('button', { name: 'menu.more' }));
    fireEvent.click(await screen.findByText('menu.archive_completed'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/inbox/archive-completed'));
  });

  it('opens snoozed notifications from the header of a populated inbox', async () => {
    api.get.mockImplementation(async (path: string) => path.endsWith('/inbox/snoozed')
      ? [item({ issue_id: 'i2', issue_title: 'Postponed issue', snoozed_until: '2027-02-01T10:00:00Z' })]
      : [item({ read: true })]);
    renderPage();
    const [row] = await liveRows();
    const pane = screen.getByTestId('inbox-list-pane');
    const snoozed = within(pane).getByRole('button', { name: 'snooze.view' });
    expect(within(pane).getByRole('button', { name: 'list.archived_title' })).toBeTruthy();
    expect(snoozed.closest('header')).not.toBeNull();
    fireEvent.click(snoozed);
    expect(await screen.findByText('Postponed issue')).toBeTruthy();
    expect(row.isConnected).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'page.title' }));
    await screen.findByText('Fix it');
  });

  it('archived view lists archived items and unarchives; inbox events refetch', async () => {
    api.get.mockImplementation(async (path: string) =>
      path.includes('/archived/page')
        ? { items: [item({ id: 'old', archived: true, read: false })], next_cursor: null, has_more: false }
        : path.includes('/archived/facets')
          ? { statuses: {}, priorities: {}, actors: {}, actor_names: {}, unread_count: 0 }
          : [],
    );
    renderPage();
    await openArchivedInbox();
    const [row] = await liveRows();
    expect(within(row).queryByTestId('inbox-unread-dot')).toBeNull();
    expect(within(row).queryByRole('button', { name: 'list.unarchive_tooltip' })).toBeNull();
    openMenu(within(row).getByRole('button', { name: 'list.actions_aria' }));
    fireEvent.click(await screen.findByText('context_menu.unarchive'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/old/unarchive'));
    const calls = api.get.mock.calls.length;
    events.handler?.({ type: 'inbox:new', space_id: 's1' });
    events.handler?.({ type: 'inbox:new', space_id: 'other' });
    await waitFor(() => expect(api.get.mock.calls.length).toBe(calls + 2)); // 本页 + 筛选计数
  });

  it('archived view pages by cursor, filters on the server and counts from facets', async () => {
    const pages: Record<string, InboxItem[]> = {
      first: [item({ id: 'a1', issue_id: 'i-a', issue_title: 'Alpha', archived: true, read: true })],
      c1: [item({ id: 'b1', issue_id: 'i-b', issue_title: 'Beta', archived: true, read: true })],
    };
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('/archived/facets')) {
        return { statuses: { todo: 7 }, priorities: { high: 3 }, actors: { 'member:u-z': 2 }, actor_names: { 'member:u-z': 'Zed' }, unread_count: 0 };
      }
      if (path.includes('/archived/page')) {
        if (path.includes('priorities=high')) return { items: [item({ id: 'h1', issue_id: 'i-h', issue_title: 'Hotel', archived: true })], next_cursor: null, has_more: false };
        if (path.includes('cursor=c1')) return { items: pages.c1, next_cursor: null, has_more: false };
        return { items: pages.first, next_cursor: 'c1', has_more: true };
      }
      return [];
    });
    renderPage();
    await openArchivedInbox();
    await screen.findByText('Alpha');
    expect(screen.queryByText('Beta')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'list.load_more' }));
    await screen.findByText('Beta');
    expect(api.get).toHaveBeenCalledWith(expect.stringMatching(/\/inbox\/archived\/page\?limit=50&.*\bcursor=c1$/));
    expect(screen.queryByRole('button', { name: 'list.load_more' })).toBeNull();
    // 筛选菜单的计数来自服务端（全部归档），没翻到的演员也有名字
    openMenu(screen.getByRole('button', { name: 'filters.tooltip' }));
    fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'filters.priority' }), { key: 'ArrowRight' });
    const high = await screen.findByRole('menuitemcheckbox', { name: /high/ });
    expect(high.textContent).toContain('3');
    fireEvent.click(high);
    await screen.findByText('Hotel');
    expect(api.get).toHaveBeenCalledWith(expect.stringContaining('/inbox/archived/page?limit=50&priorities=high'));
    expect(screen.queryByText('Alpha')).toBeNull();
  });
});

describe('InboxPage idle filter', () => {
  it('"no digital employees working" hides rows whose issue has an active run and counts the rest', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('/runs?status=active')) return [{ issue_id: 'i1' }];
      return [item({ id: 'n1', issue_id: 'i1', issue_title: 'Busy' }), item({ id: 'n2', issue_id: 'i2', issue_title: 'Quiet' })];
    });
    render(
      <MemoryRouter initialEntries={['/team/s1/inbox']}>
        <Routes>
          <Route path="/team/:spaceId/inbox/*" element={<InboxPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('Busy');
    openMenu(screen.getByRole('button', { name: 'filters.tooltip' }));
    const idle = await screen.findByRole('menuitemcheckbox', { name: /filters.no_agents_working/ });
    fireEvent.click(idle);
    await waitFor(() => expect(screen.queryByText('Busy')).toBeNull());
    expect(screen.getByText('Quiet')).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith(expect.stringContaining('/spaces/s1/runs?status=active'));
  });

  it('stopping the employee brings the task back into the idle-filtered list, and the archived view has no such filter', async () => {
    let busy = true;
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('/archived/facets')) return { statuses: {}, priorities: {}, actors: {}, actor_names: {}, unread_count: 0 };
      if (path.includes('/archived/page')) return { items: [item({ id: 'old', archived: true, read: true, issue_title: 'Old' })], next_cursor: null, has_more: false };
      if (path.includes('/runs?status=active')) return busy ? [{ issue_id: 'i1', status: 'running' }] : [];
      return [item({ id: 'n1', issue_id: 'i1', issue_title: 'Busy' }), item({ id: 'n2', issue_id: 'i2', issue_title: 'Quiet' })];
    });
    render(
      <TeamQueryProvider>
        <TeamRealtimeSync />
        <MemoryRouter initialEntries={['/team/s1/inbox']}>
          <Routes>
            <Route path="/team/:spaceId/inbox/*" element={<InboxPage />} />
          </Routes>
        </MemoryRouter>
      </TeamQueryProvider>,
    );
    await screen.findByText('Busy');
    openMenu(screen.getByRole('button', { name: 'filters.tooltip' }));
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: /filters.no_agents_working/ }));
    await waitFor(() => expect(screen.queryByText('Busy')).toBeNull());
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' }); // 收起菜单，不然它把页面其余部分设成了无障碍隐藏
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    // 员工停了：run 结束事件到了以后，那个任务回到列表（不用切页）
    busy = false;
    events.handler?.({ type: 'run:completed', space_id: 's1' });
    await screen.findByText('Busy', undefined, { timeout: 4000 });

    // 已归档视图里没有这一项
    await openArchivedInbox();
    await screen.findByText('Old');
    openMenu(screen.getByRole('button', { name: 'filters.tooltip' }));
    await screen.findByRole('menu');
    expect(screen.queryByRole('menuitemcheckbox', { name: /filters.no_agents_working/ })).toBeNull();
  });
});

it('只看未读时保留已打开的通知，归档后才查看下一条', async () => {
  let read = false;
  let nextRead = false;
  let archived = false;
  const earlier = item({ id: 'n0', issue_id: 'i0', issue_title: 'Earlier', read: false, created_at: '2026-10-24T12:00:00Z' });
  const current = () => item({ id: 'n1', issue_id: 'i1', issue_title: 'Current', read, created_at: '2026-10-24T11:00:00Z' });
  const next = () => item({ id: 'n2', issue_id: 'i2', issue_title: 'Next', read: nextRead, created_at: '2026-10-24T10:00:00Z' });
  const last = item({ id: 'n3', issue_id: 'i3', issue_title: 'Last', read: false, created_at: '2026-10-24T09:00:00Z' });
  api.get.mockImplementation(async (path: string) => {
    if (path.includes('group_id=i1')) return archived ? [] : [current()];
    if (path.includes('group_id=i2')) return [next()];
    if (path.includes('/inbox/facets')) return { statuses: {}, priorities: {}, actors: {}, actor_names: {}, unread_count: 2 };
    if (path.includes('/inbox')) {
      const rows = archived ? [earlier, next(), last] : [earlier, current(), next(), last];
      return path.includes('unread_only=true') ? rows.filter((row) => !row.read) : rows;
    }
    return [];
  });
  api.post.mockImplementation(async (path: string) => {
    if (path.endsWith('/n1/read')) read = true;
    if (path.endsWith('/n2/read')) nextRead = true;
    if (path.endsWith('/n1/archive')) archived = true;
    return {};
  });
  render(
    <MemoryRouter initialEntries={['/team/s1/inbox']}>
      <Routes>
        <Route path="/team/:spaceId/inbox/*" element={<InboxPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByText('Current');
  const toggleUnread = async () => {
    openMenu(screen.getByRole('button', { name: 'filters.tooltip' }));
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: /filters.unread_only/ }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  };
  await toggleUnread();
  fireEvent.click(screen.getByText('Current'));
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(expect.stringContaining('group_id=i1')));
  const names = ['Earlier', 'Current', 'Next', 'Last'];
  expect(screen.getAllByTestId('inbox-row').map((row) => names.find((name) => row.textContent?.includes(name)))).toEqual(names);
  expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i1');
  fireEvent.click(screen.getByRole('button', { name: 'detail-done' }));
  await waitFor(() => expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i2'));
  expect(api.post).not.toHaveBeenCalledWith('/team/v1/inbox/n2/read');

  fireEvent.contextMenu(screen.getByText('Next'), { clientX: 10, clientY: 10 });
  fireEvent.click(await screen.findByText('context_menu.mark_read'));
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(expect.stringContaining('group_id=i2')));
  expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i2');

  await toggleUnread();
  await toggleUnread();
  await waitFor(() => expect(screen.queryByTestId('issue-detail')).toBeNull());
});

describe('InboxPage activity badge & detail done', () => {
  const renderAt = (url = '/team/s1/inbox') =>
    render(
      <TeamQueryProvider>
        <TeamRealtimeSync />
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="/team/:spaceId/inbox/*" element={<InboxPage />} />
          </Routes>
        </MemoryRouter>
      </TeamQueryProvider>,
    );

  it('keeps the last auto-archived notification open with its own reason and restore action', async () => {
    let archived = false;
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('/runs?status=active')) return [];
      if (path.includes('/inbox')) return archived ? [] : [item({ id: 'n1', issue_id: 'i1', issue_title: 'Focused issue' })];
      return {};
    });
    api.post.mockImplementation(async (path: string) => {
      if (path.endsWith('/n1/unarchive')) archived = false;
      return {};
    });
    renderAt();
    fireEvent.click(await screen.findByText('Focused issue'));
    await screen.findByTestId('issue-detail');
    archived = true;
    await act(async () => {
      events.handler?.({ type: 'inbox:batch', space_id: 's1',
        payload: { issue_id: 'i1', action: 'archive', reason: 'agent_triggered' } });
    });
    expect(await screen.findByText('detail.archived_triggered')).toBeTruthy();
    expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i1');
    fireEvent.click(screen.getByRole('button', { name: 'toast.undo' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/n1/unarchive'));
  });

  it('shows 工作中 (orange) / 排队中 beside the time, and run messages do not refetch the active runs', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('/runs?status=active'))
        return [{ issue_id: 'i1', status: 'queued' }, { issue_id: 'i1', status: 'running' }, { issue_id: 'i2', status: 'dispatched' }];
      return [item({ id: 'n1', issue_id: 'i1', issue_title: 'Busy' }), item({ id: 'n2', issue_id: 'i2', issue_title: 'Waiting' }), item({ id: 'n3', issue_id: 'i3', issue_title: 'Quiet' })];
    });
    renderAt();
    await screen.findByText('Busy');
    const badge = (title: string) => within(screen.getByText(title).closest('[data-testid="inbox-row"]') as HTMLElement).queryByTestId('inbox-activity-badge');
    // 在跑是扫光文字（ShimmerText 把字复制一份做高光，textContent 是两遍），排队是静态字
    await waitFor(() => expect(badge('Busy')?.querySelector('.shimmer-text')?.firstChild?.textContent).toBe('list.activity_running'));
    expect(badge('Busy')?.querySelector('.shimmer-text')?.className).toContain('warning-accent');
    expect(badge('Waiting')?.textContent).toBe('list.activity_queued');
    expect(badge('Waiting')?.querySelector('.shimmer-text')).toBeNull();
    expect(badge('Quiet')).toBeNull();
    const calls = () => api.get.mock.calls.filter(([p]) => String(p).includes('/runs?status=active')).length;
    const before = calls();
    events.handler?.({ type: 'run:message', space_id: 's1' });
    expect(calls()).toBe(before);
    events.handler?.({ type: 'run:completed', space_id: 's1' });
    await waitFor(() => expect(calls()).toBe(before + 1), { timeout: 3000 }); // 状态类事件隔 1s 合并刷新
  });

  it('the detail header done button archives the selected row and moves selection to the next', async () => {
    api.get.mockResolvedValue([item({ id: 'n1', issue_id: 'i1', read: true }), item({ id: 'n2', issue_id: 'i2', issue_title: 'Other', read: true })]);
    renderAt('/team/s1/inbox?issue=i1');
    await screen.findByText('detail-done');
    fireEvent.click(screen.getByText('detail-done'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/n1/archive'));
    await waitFor(() => expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i2'));
  });

  it('the archived view has no done button (it would unarchive)', async () => {
    api.get.mockImplementation(async (path: string) =>
      path.includes('/archived/page')
        ? { items: [item({ id: 'old', archived: true, read: true })], next_cursor: null, has_more: false }
        : path.includes('/archived/facets')
          ? { statuses: {}, priorities: {}, actors: {}, actor_names: {}, unread_count: 0 }
          : [item({ id: 'n1', read: true })],
    );
    renderAt('/team/s1/inbox?issue=i1');
    await screen.findByText('detail-done'); // 收件箱里选中了任务
    await openArchivedInbox();
    fireEvent.click(await screen.findByTestId('inbox-row'));
    await screen.findByTestId('issue-detail');
    expect(screen.queryByText('detail-done')).toBeNull();
  });
});

describe('InboxPage layout & recovery', () => {
  function IssueRoute() {
    const navigate = useNavigate();
    const { state } = useLocation();
    return (
      <div>
        <p data-testid="from">{(state as { from?: string } | null)?.from ?? ''}</p>
        <button onClick={() => navigate(-1)}>go-back</button>
      </div>
    );
  }
  function GoalRoute() {
    const { goalId } = useParams();
    const { state } = useLocation();
    const navigate = useNavigate();
    return (
      <div>
        <p data-testid="goal-page">{`${goalId} from ${(state as { from?: string } | null)?.from ?? ''}`}</p>
        <button onClick={() => navigate(-1)}>go-back</button>
      </div>
    );
  }
  const renderAt = (url = '/team/s1/inbox') =>
    render(
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/team/:spaceId/inbox/*" element={<InboxPage />} />
          <Route path="/team/:spaceId/issues/:issueId" element={<IssueRoute />} />
          <Route path="/team/:spaceId/goals/:goalId" element={<GoalRoute />} />
        </Routes>
      </MemoryRouter>,
    );

  it('keeps the opened issue when switching to an archived list without that issue', async () => {
    api.get.mockImplementation(async (path: string) =>
      path.includes('/inbox/archived/page') ? [item({ id: 'n2', issue_id: 'i2', issue_title: 'Archived task', archived: true })]
        : [item({ id: 'n1', read: true })],
    );
    renderAt('/team/s1/inbox?issue=i1');
    expect((await screen.findByTestId('issue-detail')).textContent).toBe('s1/i1');
    await openArchivedInbox();
    await screen.findByText('Archived task');
    expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i1');
    expect(screen.queryByRole('button', { name: 'detail-done' })).toBeNull();
  });

  it('drops the deleted task and keeps the inbox open when the embedded detail is deleted', async () => {
    api.get.mockResolvedValue([item({ id: 'n1', read: true }), item({ id: 'n2', issue_id: 'i2', issue_title: 'Other task' })]);
    renderAt('/team/s1/inbox?issue=i1');
    expect((await screen.findByTestId('issue-detail')).textContent).toBe('s1/i1');

    fireEvent.click(screen.getByRole('button', { name: 'detail-deleted' }));

    await waitFor(() => expect(screen.queryByTestId('issue-detail')).toBeNull());
    expect(screen.getByText('Other task')).toBeTruthy();
    expect(screen.queryByText('Fix it')).toBeNull();
  });

  it('selected row uses the Solo active colors; failed runs get a badge and a plain-language reason', async () => {
    api.get.mockResolvedValue([
      item({ id: 'n1', read: true }),
      // 服务端合并好的一组：最新是失败后员工发的报错评论，带 failed / failure_text
      item({ id: 'r', issue_id: 'i2', issue_title: 'Broken', type: 'new_comment', actor_type: 'employee', body: 'API Error: 500',
        created_at: '2026-10-24T09:00:01Z', failed: true, failure_text: 'API Error: 500' }),
    ]);
    renderAt();
    const rows = await liveRows();
    fireEvent.click(rows[0]);
    await waitFor(() => expect(rows[0].className).toContain('bg-[var(--surface-chip)]'));
    expect(rows[1].className).not.toContain('bg-[var(--surface-chip)]');
    expect(within(rows[1]).getByTestId('inbox-failed-badge').textContent).toBe('list.failed_badge');
    expect(rows[1].textContent).toContain('failure.model_api');
    expect(rows[1].textContent).not.toContain('API Error');
  });

  it('archiving offers undo, which unarchives after the archive lands', async () => {
    api.get.mockResolvedValue([item({ id: 'n1', read: true })]);
    renderAt();
    const [row] = await liveRows();
    expect(within(row).queryByRole('button', { name: 'list.archive_tooltip' })).toBeNull();
    openMenu(within(row).getByRole('button', { name: 'list.actions_aria' }));
    fireEvent.click(await screen.findByText('context_menu.archive'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/n1/archive'));
    expect(toasts.info).toHaveBeenCalledWith('toast.archived', expect.objectContaining({ action: expect.objectContaining({ label: 'toast.undo' }) }));
    toasts.info.mock.calls[0][1].action.onClick();
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/n1/unarchive'));
  });

  it('an empty inbox is one centered empty state; the archived view has its own empty text', async () => {
    api.get.mockResolvedValue([]);
    renderAt();
    await screen.findByText('list.empty');
    expect(screen.queryByText('detail.select_prompt')).toBeNull();
    await openArchivedInbox();
    await screen.findByText('list.archived_empty');
    expect(screen.queryByText('list.empty')).toBeNull();
    // 空状态还在左边的列表栏里（列表栏不消失、不铺满整页）
    expect(screen.getByText('list.archived_empty').closest('[data-testid="inbox-list-pane"]')).not.toBeNull();
  });

  it('names statuses the way the status library does and puts the unread dot on the title line', async () => {
    api.get.mockResolvedValue([item({ id: 'n1', type: 'status_changed', details: { to: 'in_review' } })]);
    renderAt();
    const row = await screen.findByTestId('inbox-row');
    expect(row.textContent).toContain('labels.set_status_to 待验收');
    // 未读点在标题行右侧（和对话列表行的状态点同一位置），行尾只有「…」
    const titleLine = within(row).getByText('Fix it').parentElement!;
    expect(titleLine.querySelector('[data-testid="inbox-unread-dot"]')).not.toBeNull();
    expect(row.lastElementChild?.querySelector('[data-testid="inbox-unread-dot"]')).toBeNull();
  });

  it('on a narrow page the opened issue replaces the list and "back" returns to it', async () => {
    resize.width = 800;
    api.get.mockResolvedValue([item({ id: 'n1', read: true })]);
    renderAt();
    const [row] = await liveRows();
    expect(row.closest('.hidden')).toBeNull();
    fireEvent.click(row);
    expect((await screen.findByTestId('issue-detail')).textContent).toBe('s1/i1');
    expect(row.closest('.hidden')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'back:page.title' }));
    expect(screen.getByTestId('inbox-row').closest('.hidden')).toBeNull();
    expect(screen.queryByTestId('issue-detail')).toBeNull();
  });

  it('can go back from a cold detail on a narrow page before marking it read', async () => {
    resize.width = 800;
    let release!: (issue: { id: string }) => void;
    const loading = new Promise<{ id: string }>((resolve) => { release = resolve; });
    api.get.mockImplementation(async (path: string) =>
      path === '/team/v1/issues/i1' ? loading : path.includes('/inbox') ? [item({})] : [],
    );
    renderAt();
    const [row] = await liveRows();
    fireEvent.click(row);
    expect(row.closest('.hidden')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'list.back_to_inbox' }));
    await act(async () => release({ id: 'i1' }));
    expect(screen.getByTestId('inbox-row').closest('.hidden')).toBeNull();
    expect(screen.queryByTestId('issue-detail')).toBeNull();
    expect(api.post).not.toHaveBeenCalledWith('/team/v1/inbox/n1/read');
  });

  it('a goal notification (no issue) shows the goal title and type, and embeds the goal detail', async () => {
    api.get.mockResolvedValue([
      item({
        id: 'g1', type: 'goal_achieved', issue_id: null, title: 'Goal "Site" was achieved', issue_identifier: null,
        issue_title: null, issue_status: null, issue_status_category: null, issue_priority: null,
        details: { goal_id: 'tgl1' }, goal_id: 'tgl1', goal_title: 'Site', goal_status: 'achieved', actor_id: null, actor_type: null,
      }),
    ]);
    renderAt();
    const row = await screen.findByTestId('inbox-row');
    expect(row.textContent).toContain('Site');
    expect(row.textContent).not.toContain('passed its verifier');
    expect(row.textContent).toContain('goal_achieved'); // 桩 t 没译文时退回类型名
    fireEvent.click(row);
    expect((await screen.findByTestId('goal-detail')).textContent).toBe('s1/tgl1');
    fireEvent.click(screen.getByRole('button', { name: 'detail.open_goal' }));
    expect(screen.getByTestId('goal-page').textContent).toBe('tgl1 from /team/s1/inbox?issue=g1');
  });

  it('a failed quick create shows the original input and reopens it in the full form', async () => {
    api.get.mockResolvedValue([
      item({
        id: 'q1', type: 'quick_create_failed', issue_id: null, title: '修登录页', body: '数字员工没有建出任务。',
        issue_identifier: null, issue_title: null, issue_status: null, issue_status_category: null, issue_priority: null,
        actor_type: 'employee', actor_id: 'e1', details: { run_id: 'r1', employee_id: 'e1', original_prompt: '修登录页\n验证码不显示' },
      }),
    ]);
    renderAt();
    fireEvent.click(await screen.findByTestId('inbox-row'));
    expect(screen.getByTestId('quick-create-original').textContent).toContain('验证码不显示');
    expect(screen.queryByTestId('retry-source-context')).toBeNull(); // 没有来源上下文就没有「保留上下文重试」
    fireEvent.click(screen.getByTestId('quick-create-edit-advanced'));
    expect(JSON.parse(screen.getByTestId('create-issue-dialog').textContent!)).toEqual({
      status: 'todo', description: '修登录页\n验证码不显示', assignee_type: 'employee', assignee_id: 'e1',
    });
  });

  it('"open issue" remembers the selection so going back restores it', async () => {
    api.get.mockResolvedValue([item({ id: 'n1', read: true }), item({ id: 'n3', issue_id: 'i2', issue_title: 'Other', read: true })]);
    renderAt();
    const rows = await screen.findAllByTestId('inbox-row');
    fireEvent.click(rows[1]);
    fireEvent.click(await screen.findByRole('button', { name: 'detail.open_issue' }));
    expect(screen.getByTestId('from').textContent).toBe('/team/s1/inbox?issue=i2');
    fireEvent.click(screen.getByRole('button', { name: 'go-back' }));
    await waitFor(() =>
      expect(screen.getAllByTestId('inbox-row').find((r) => r.getAttribute('aria-current'))?.textContent).toContain('Other'),
    );
    expect(screen.getByTestId('issue-detail').textContent).toBe('s1/i2');
  });

  it('a paused goal shows its reason on the row; open goal page and back restores the same selection', async () => {
    api.get.mockResolvedValue([
      item({
        id: 'g2', type: 'goal_paused', issue_id: null, title: 'Goal "Dock" paused', issue_identifier: null,
        issue_title: null, issue_status: null, issue_status_category: null, issue_priority: null,
        details: { goal_id: 'tgl2', reason: 'deadline' }, goal_id: 'tgl2', goal_title: 'Dock', goal_status: 'running',
        actor_id: null, actor_type: null, read: true,
      }),
      item({ id: 'n3', issue_id: 'i2', issue_title: 'Other', read: true }),
    ]);
    renderAt();
    const row = (await screen.findAllByTestId('inbox-row')).find((r) => r.textContent?.includes('Dock')) as HTMLElement;
    expect(row.textContent).toContain('labels.goal_paused.deadline'); // 第二行写原因（桩 t 退回 key）
    fireEvent.click(row);
    expect((await screen.findByTestId('goal-detail')).textContent).toBe('s1/tgl2');
    fireEvent.click(screen.getByRole('button', { name: 'detail.open_goal' }));
    expect(screen.getByTestId('goal-page').textContent).toBe('tgl2 from /team/s1/inbox?issue=g2');
    fireEvent.click(screen.getByRole('button', { name: 'go-back' }));
    await waitFor(() =>
      expect(screen.getAllByTestId('inbox-row').find((r) => r.getAttribute('aria-current'))?.textContent).toContain('Dock'),
    );
    expect(screen.getByTestId('goal-detail').textContent).toBe('s1/tgl2');
  });

  it('an unblock request row says it is waiting on me and opens that task', async () => {
    api.get.mockResolvedValue([
      item({ id: 'b1', issue_id: 'i1', issue_title: 'Blocked', type: 'unblock_request', details: { ask: 'acc-批预算' }, read: true }),
    ]);
    renderAt();
    const row = await screen.findByTestId('inbox-row');
    expect(row.textContent).toContain('labels.unblock_request');
    fireEvent.click(row);
    expect((await screen.findByTestId('issue-detail')).textContent).toBe('s1/i1');
  });
});

describe('InboxPage 列表栏宽度与滚动位置', () => {
  const KEY = 'team.listWidth';
  const renderAt = () =>
    render(
      <MemoryRouter initialEntries={['/team/s1/inbox']}>
        <Routes>
          <Route path="/team/:spaceId/inbox/*" element={<InboxPage />} />
        </Routes>
      </MemoryRouter>,
    );
  const pane = () => screen.getByTestId('inbox-list-pane');
  const drag = (dx: number) => {
    fireEvent.pointerDown(screen.getByRole('separator'), { button: 0, clientX: 400, pointerId: 1 });
    fireEvent.pointerMove(document, { clientX: 400 + dx, pointerId: 1 });
    fireEvent.pointerUp(document, { pointerId: 1 });
  };
  beforeEach(() => localStorage.removeItem(KEY));
  afterEach(() => localStorage.removeItem(KEY));

  it('拖分隔条改列表宽度、记在本机、重新挂载仍是拖过的宽度，双击还原', async () => {
    api.get.mockResolvedValue([item({ id: 'n1' })]);
    renderAt();
    await screen.findByText('Fix it');
    expect(pane().style.width).toBe('320px');
    drag(100);
    expect(pane().style.width).toBe('420px');
    expect(localStorage.getItem(KEY)).toBe('420');
    // 拖过头钳在上限
    drag(900);
    expect(pane().style.width).toBe('480px');
    drag(-100);
    cleanup();
    renderAt();
    await screen.findByText('Fix it');
    expect(pane().style.width).toBe('380px');
    fireEvent.doubleClick(screen.getByRole('separator'));
    expect(pane().style.width).toBe('320px');
    expect(localStorage.getItem(KEY)).toBe('320');
  });

  it('沿用旧版收件箱存档、删掉两个旧 key', async () => {
    localStorage.setItem('team.inbox.listWidth', '400');
    localStorage.setItem('team.chat.listWidth', '250');
    api.get.mockResolvedValue([item({ id: 'n1' })]);
    renderAt();
    await screen.findByText('Fix it');
    expect(pane().style.width).toBe('400px');
    expect(localStorage.getItem(KEY)).toBe('400');
    expect(localStorage.getItem('team.inbox.listWidth')).toBeNull();
    expect(localStorage.getItem('team.chat.listWidth')).toBeNull();
    localStorage.removeItem(KEY);
  });

  it('列表滚动位置：切走再回来（重新挂载）回到离开时的位置', async () => {
    api.get.mockResolvedValue(Array.from({ length: 30 }, (_, n) => item({ id: `n${n}`, issue_id: `i${n}`, issue_title: `Issue ${n}` })));
    const first = renderAt();
    await liveRows();
    const list = () => screen.getByTestId('inbox-list-pane').querySelector<HTMLElement>('[tabindex="-1"]')!;
    list().scrollTop = 777;
    fireEvent.scroll(list());
    first.unmount();
    renderAt();
    await screen.findByText('Issue 0');
    await waitFor(() => expect(list().scrollTop).toBe(777));
  });
});

describe('NotificationsSettings', () => {
  it('toggles a group to muted and back', async () => {
    api.get.mockResolvedValue({ space_id: 's1', preferences: { comments: 'muted' } });
    render(<MemoryRouter><NotificationsSettings /></MemoryRouter>);
    const comments = await screen.findByRole('switch', { name: 'settings.groups.comments.label' });
    await waitFor(() => expect(comments.getAttribute('aria-checked')).toBe('false'));
    fireEvent.click(screen.getByRole('switch', { name: 'settings.groups.assignments.label' }));
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/team/v1/spaces/s1/notification-preferences', {
        preferences: { comments: 'muted', assignments: 'muted' },
      }),
    );
    fireEvent.click(comments);
    await waitFor(() =>
      expect(api.put).toHaveBeenLastCalledWith('/team/v1/spaces/s1/notification-preferences', {
        preferences: { assignments: 'muted' },
      }),
    );
  });
});

describe('SubscribeButton', () => {
  const serve = (subs: unknown[], children: unknown[] = []) =>
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1') return { id: 's1', role: 'member' };
      if (path === '/team/v1/spaces/s1/members')
        return [{ user_id: 'u-alice', username: 'alice', display_name: 'Alice', kind: 'human', role: 'member' },
                { user_id: 'u-bob', username: 'bob', display_name: 'Bob', kind: 'human', role: 'member' }];
      if (path === '/team/v1/spaces/s1/employees?include_archived=true') return [{ id: 'e1', name: 'Bot' }];
      if (path.endsWith('/subscribers')) return subs;
      if (path.endsWith('/children')) return { issues: children };
      throw new Error(`unexpected ${path}`);
    });

  it('subscribes me and keeps the shared picker open to select other subscribers by keyboard', async () => {
    serve([]);
    render(<MemoryRouter><SubscribeButton issueId="i1" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'subscribe.subscribe' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/subscribe', {}));
    fireEvent.click(screen.getByRole('button', { name: 'subscribe.subscribers' }));
    const list = await screen.findByRole('listbox', { name: 'subscribe.subscribers', hidden: true });
    expect(list.getAttribute('aria-multiselectable')).toBe('true');
    const search = screen.getByPlaceholderText('subscribe.add_placeholder');
    fireEvent.change(search, { target: { value: 'bot' } });
    await within(list).findByText('Bot');
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/subscribe', { user_id: 'e1' }));
    expect(screen.getByPlaceholderText('subscribe.add_placeholder')).toBe(search);
    fireEvent.change(search, { target: { value: 'bob' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/subscribe', { user_id: 'u-bob' }));
  });

  it('flips to 取消订阅 before the server answers, and flips back with a toast when it fails', async () => {
    serve([]);
    let fail: (e: Error) => void = () => {};
    api.post.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    render(<MemoryRouter><SubscribeButton issueId="i1" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'subscribe.subscribe' }));
    expect(await screen.findByRole('button', { name: 'subscribe.unsubscribe' })).toBeTruthy();
    fail(new Error('boom'));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith('subscribe.failed'));
    expect(await screen.findByRole('button', { name: 'subscribe.subscribe' })).toBeTruthy();
  });

  it('offers unsubscribing the subtree when the issue has children', async () => {
    serve([{ issue_id: 'i1', user_id: 'u-alice', user_type: 'member', name: 'Alice', reason: 'creator', created_at: '' }], [{}]);
    render(<MemoryRouter><SubscribeButton issueId="i1" /></MemoryRouter>);
    const trigger = await screen.findByRole('button', { name: 'subscribe.unsubscribe' });
    await waitFor(() => expect(trigger.hasAttribute('disabled')).toBe(false));
    openMenu(trigger);
    fireEvent.click(await screen.findByText('subscribe.unsubscribe_subtree'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/unsubscribe/subtree', {}));
  });

  it('offers a permanent upgrade from key updates to all activity', async () => {
    serve([{
      issue_id: 'i1', user_id: 'u-alice', user_type: 'member', name: 'Alice',
      reason: 'creator', delivery: 'key_updates', created_at: '',
    }]);
    render(<MemoryRouter><SubscribeButton issueId="i1" /></MemoryRouter>);
    openMenu(await screen.findByRole('button', { name: 'subscribe.key_updates' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'subscribe.follow_all' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/subscribe', {}));
  });
});

describe('SubscribeProjectButton', () => {
  it.each([false, true])('更新项目订阅后刷新订阅任务筛选（原状态 %s）', async (subscribed) => {
    const filtered = issueListKeys.list('s1', '/team/v1/spaces/s1/issues?subscribed=true&group_by=status');
    const unfiltered = issueListKeys.list('s1', '/team/v1/spaces/s1/issues?group_by=status');
    const facets = issueListKeys.facets('s1', '/team/v1/spaces/s1/issues/facets?subscribed=true');
    teamQueryClient.setQueryData(filtered, []);
    teamQueryClient.setQueryData(unfiltered, []);
    teamQueryClient.setQueryData(facets, {});
    api.get.mockResolvedValue({ subscribed });
    api.put.mockResolvedValue({ subscribed: !subscribed });
    render(<SubscribeProjectButton projectId="p1" spaceId="s1" />);
    const label = subscribed ? 'project_subscription.unsubscribe' : 'project_subscription.subscribe';
    const button = await screen.findByRole('button', { name: label });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(button, { key: 'Tab' });
    fireEvent.focus(button);
    expect((await screen.findByRole('tooltip')).textContent).toContain(`${label}_hint`);
    fireEvent.blur(button);
    fireEvent.click(button);
    await waitFor(() => {
      expect(teamQueryClient.getQueryState(filtered)?.isInvalidated).toBe(true);
      expect(teamQueryClient.getQueryState(facets)?.isInvalidated).toBe(true);
    });
    expect(teamQueryClient.getQueryState(unfiltered)?.isInvalidated).toBe(false);
  });
});
