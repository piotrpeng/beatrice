// @vitest-environment jsdom
/**
 * 收件箱列表的取数与窗口化：缓存形状上的本地改动、实时事件 100ms 合并重取、几百条通知只画窗口内的行（真 Virtuoso）。
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../query/client';
import { TeamQueryProvider, TeamRealtimeSync } from '../query/TeamQueryProvider';
import { inboxListKeys } from '../query/queries';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
type TeamEvent = { type: string; space_id?: string; user_id?: string; payload?: unknown };
const events = vi.hoisted(() => {
  const hs = new Set<(e: TeamEvent) => void>();
  return { hs, handler: ((e: TeamEvent) => hs.forEach((h) => h(e))) as (e: TeamEvent) => void };
});

vi.mock('react-i18next', async (orig) => ({
  ...(await orig<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:alice' } }) }));
vi.mock('../useTeamMe', () => ({
  useTeamMe: () => ({ id: 'u-alice', username: 'alice', display_name: 'alice' }),
  loadTeamMe: async () => ({ id: 'u-alice' }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../issues/catalog', () => ({
  IssueCatalogProvider: ({ children }: { children: ReactNode }) => children,
  useIssueCatalog: () => ({ spaceId: 's1', employees: [], members: [], squads: [], properties: [], actorName: () => '', actorAvatar: () => undefined, status: () => undefined }),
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
vi.mock('../nav', () => ({ useTeamSpaceId: () => 's1', teamPath: (s: string, p = 'inbox') => `/team/${s}/${p}` }));
vi.mock('../api', async (orig) => ({
  ...(await orig<typeof import('../api')>()),
  teamApi: {
    ...api,
    get: async (path: string, signal?: AbortSignal) => {
      const value = await api.get(path, signal);
      // 只为列表测试里的方便写法补分页外壳，active runs 和延后通知照旧用数组。
      return Array.isArray(value) && /\/inbox(?:\/archived\/page)?(?:\?|$)/.test(path)
        ? { items: value, next_cursor: null, has_more: false } : value;
    },
  },
}));
vi.mock('../pages/IssueDetailPage', () => ({ IssueDetailPage: () => <div data-testid="issue-detail" /> }));
vi.mock('../pages/GoalDetailPage', () => ({ GoalDetailPage: () => <div data-testid="goal-detail" /> }));

import type { InboxItem } from '../inbox/inboxModel';
import { mapInboxCache } from '../inbox/useInboxList';
import { InboxPage } from '../pages/InboxPage';

/** jsdom 没有 ResizeObserver 也没有布局：真 Virtuoso 只按 initialItemCount 画前 30 条 */
class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const item = (n: number, over: Partial<InboxItem> = {}): InboxItem =>
  ({
    id: `n${n}`, space_id: 's1', recipient_id: 'u-alice', type: 'new_comment', severity: 'info', issue_id: `i${n}`, title: `T${n}`,
    body: '', read: true, archived: false, created_at: '2026-10-24T10:00:00Z', actor_type: 'member', actor_id: 'u-bob', actor_name: 'Bob',
    details: {}, issue_identifier: `S-${n}`, issue_title: `Issue ${n}`, issue_status: 'todo', issue_status_category: 'unstarted',
    issue_priority: 'high', ...over,
  }) as InboxItem;

beforeEach(() => {
  teamQueryClient.clear();
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const renderPage = () =>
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

describe('mapInboxCache', () => {
  const drop = (list: InboxItem[]) => list.filter((i) => i.id !== 'n1');
  it('套到主列表、已归档分页、单查的一组上，别的原样返回', () => {
    expect(mapInboxCache([item(1), item(2)], drop)).toEqual([item(2)]);
    const infinite = { pages: [{ items: [item(1), item(2)], next_cursor: 'c', has_more: true }, { items: [item(1)], next_cursor: null, has_more: false }], pageParams: [null, 'c'] };
    expect(mapInboxCache(infinite, drop)).toEqual({
      pages: [{ items: [item(2)], next_cursor: 'c', has_more: true }, { items: [], next_cursor: null, has_more: false }],
      pageParams: [null, 'c'],
    });
    expect(mapInboxCache({ items: [item(1)], next_cursor: null }, drop)).toEqual({ items: [], next_cursor: null });
    const facets = { statuses: {}, unread_count: 0 };
    expect(mapInboxCache(facets, drop)).toBe(facets);
    expect(mapInboxCache(undefined, drop)).toBeUndefined();
  });
});

describe('收件箱列表', () => {
  it('几百条通知只画窗口内的行', async () => {
    api.get.mockResolvedValue(Array.from({ length: 300 }, (_, n) => item(n + 1)));
    renderPage();
    await screen.findByText('Issue 1');
    const rows = screen.getAllByTestId('inbox-row').length;
    expect(rows).toBeGreaterThanOrEqual(30);
    expect(rows).toBeLessThan(300);
    expect(screen.queryByText('Issue 300')).toBeNull();
  });

  it('一串通知事件 100ms 内合成一次重取，别的空间的不动', async () => {
    api.get.mockResolvedValue([item(1)]);
    renderPage();
    await screen.findByText('Issue 1');
    const listCalls = () => api.get.mock.calls.filter(([p]) => p === '/team/v1/spaces/s1/inbox').length;
    expect(listCalls()).toBe(1);
    api.get.mockResolvedValue([item(1), item(2)]);
    for (let n = 0; n < 5; n += 1) events.handler({ type: 'inbox:new', space_id: 's1' });
    events.handler({ type: 'inbox:new', space_id: 'other' });
    await screen.findByText('Issue 2');
    expect(listCalls()).toBe(2);
  });

  it('同一组连续来两条通知只读取一次，更新原行并保留下一页游标', async () => {
    const first = item(2, { issue_id: 'i1', created_at: '2026-10-24T10:01:00Z' });
    const newItem = item(3, { issue_id: 'i1', issue_title: 'New reply', created_at: '2026-10-24T10:02:00Z' });
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/inbox?group_id=i1')) return { items: [newItem], next_cursor: null, has_more: false };
      if (path.endsWith('/inbox')) return { items: [item(1)], next_cursor: 'c1', has_more: true };
      return [];
    });
    renderPage();
    await screen.findByText('Issue 1');
    events.handler({ type: 'inbox:new', space_id: 's1', payload: { item: first } });
    events.handler({ type: 'inbox:new', space_id: 's1', payload: { item: newItem } });
    await screen.findByText('New reply');
    expect(screen.queryByText('Issue 1')).toBeNull();
    expect(api.get.mock.calls.filter(([p]) => p === '/team/v1/spaces/s1/inbox')).toHaveLength(1);
    expect(api.get.mock.calls.filter(([p]) => p.endsWith('/inbox?group_id=i1'))).toEqual([
      ['/team/v1/spaces/s1/inbox?group_id=i1', expect.any(AbortSignal)],
    ]);
    expect(teamQueryClient.getQueryData(inboxListKeys.main('s1'))).toMatchObject({ pages: [{ next_cursor: 'c1' }] });
  });

  it('同一组收到更新的通知后取消旧读取，迟到的旧结果也不会写回', async () => {
    const old = item(2, { issue_id: 'i1', issue_title: 'Late reply', created_at: '2026-10-24T10:01:00Z' });
    const latest = item(3, { issue_id: 'i1', issue_title: 'Latest reply', created_at: '2026-10-24T10:02:00Z' });
    const groupUrl = '/team/v1/spaces/s1/inbox?group_id=i1';
    const reply = (row: InboxItem) => ({ items: [row], next_cursor: null, has_more: false });
    let resolveOld!: (page: ReturnType<typeof reply>) => void;
    const oldResponse = new Promise<ReturnType<typeof reply>>((resolve) => { resolveOld = resolve; });
    let signal: AbortSignal | undefined;
    api.get.mockImplementation((path: string, requestSignal?: AbortSignal) => {
      if (path === groupUrl) {
        if (signal) return reply(latest);
        signal = requestSignal;
        return oldResponse;
      }
      return path.endsWith('/inbox') ? reply(item(1)) : [];
    });
    renderPage();
    await screen.findByText('Issue 1');
    events.handler({ type: 'inbox:new', space_id: 's1', payload: { item: old } });
    await waitFor(() => expect(signal).toBeInstanceOf(AbortSignal));
    events.handler({ type: 'inbox:new', space_id: 's1', payload: { item: latest } });
    expect(signal?.aborted).toBe(true);
    await screen.findByText('Latest reply');
    await act(async () => resolveOld(reply(old)));
    expect(screen.getByText('Latest reply')).toBeTruthy();
    expect(screen.queryByText('Late reply')).toBeNull();
  });

  it('本人被移出空间时取消这份通知读取并清掉已有通知', async () => {
    const update = item(2, { issue_id: 'i1', issue_title: 'Late row', created_at: '2026-10-24T10:01:00Z' });
    const groupUrl = '/team/v1/spaces/s1/inbox?group_id=i1';
    let resolveOld!: (rows: InboxItem[]) => void;
    const oldResponse = new Promise<InboxItem[]>((resolve) => { resolveOld = resolve; });
    let signal: AbortSignal | undefined;
    let removed = false;
    api.get.mockImplementation((path: string, requestSignal?: AbortSignal) => {
      if (path === groupUrl) {
        signal = requestSignal;
        return oldResponse;
      }
      return !removed && path.endsWith('/inbox') ? [item(1)] : [];
    });
    renderPage();
    await screen.findByText('Issue 1');
    events.handler({ type: 'inbox:new', space_id: 's1', payload: { item: update } });
    await waitFor(() => expect(signal).toBeInstanceOf(AbortSignal));
    events.handler({ type: 'member:removed', space_id: 's1', payload: { user_id: 'another-user' } });
    expect(signal?.aborted).toBe(false);
    removed = true;
    events.handler({ type: 'member:removed', space_id: 's1', user_id: 'u-alice', payload: { user_id: 'u-alice' } });
    expect(signal?.aborted).toBe(true);
    await act(async () => resolveOld([update]));
    expect(screen.queryByText('Issue 1')).toBeNull();
    expect(screen.queryByText('Late row')).toBeNull();
  });

  it('任务 / 目标事件也重取（行上的标题、状态跟着任务走）', async () => {
    api.get.mockResolvedValue([item(1)]);
    renderPage();
    await screen.findByText('Issue 1');
    api.get.mockResolvedValue([item(1, { issue_title: 'Renamed' })]);
    events.handler({ type: 'issue:updated', space_id: 's1' });
    await screen.findByText('Renamed');
    api.get.mockResolvedValue([item(1, { issue_title: 'Again' })]);
    events.handler({ type: 'goal:updated', space_id: 's1' });
    await screen.findByText('Again');
  });

  it('本地标已读：缓存先改，列表立刻不再显示未读点', async () => {
    api.get.mockResolvedValue([item(1, { read: false })]);
    renderPage();
    await screen.findByTestId('inbox-unread-dot');
    teamQueryClient.setQueriesData({ queryKey: inboxListKeys.all('s1') }, (old: unknown) =>
      mapInboxCache(old, (list) => list.map((i) => ({ ...i, read: true }))),
    );
    await waitFor(() => expect(screen.queryByTestId('inbox-unread-dot')).toBeNull());
  });
});
