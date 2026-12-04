// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post: vi.fn(), get, patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirmThree: vi.fn() }) }));
vi.mock('../../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u1', username: 'alice', display_name: 'Alice' }) }));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '', handoffFor: () => null }),
}));
const STATUSES = [{ id: '2', key: 'todo', name: 'Todo', category: 'unstarted', color: '#999', position: 1, is_system: true, archived_at: null }];
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1', statuses: STATUSES, labels: [], properties: [], members: [], employees: [], squads: [], projects: [],
    loaded: true, refresh: () => {}, status: (k: string) => STATUSES.find((s) => s.key === k), actorName: () => '',
  }),
}));
vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));

import { MyIssuesPage } from '../../pages/MyIssuesPage';

const issue = (id: string) => ({
  id, space_id: 's1', number: 1, identifier: `S-${id}`, title: `title ${id}`, description: '', status: 'todo', status_category: 'unstarted',
  status_name: 'todo', priority: 'none', assignee_type: null, assignee_id: null, creator_type: 'member', creator_id: 'u1', parent_id: null,
  stage: null, project_id: null, position: 1, start_date: null, due_date: null, properties: {}, labels: [], revision: 1,
  last_activity_at: '', created_at: '', updated_at: '',
});

const listRes = (issues: ReturnType<typeof issue>[], total = issues.length) => ({ issues, total, groups: [{ key: 'todo', total }] });
// 翻页请求带 `&group=<组>`；整份列表带的是 `per_group=`
const isPage = (url: unknown) => String(url).includes('/my-issues?') && /[?&]group=/.test(String(url));
const isList = (url: unknown) => String(url).includes('/my-issues?') && !isPage(url);
const listCalls = () => get.mock.calls.filter(([url]) => isList(url)).length;

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/team/s1/my-issues']}>
      <Routes>
        <Route path="/team/:spaceId/my-issues" element={<MyIssuesPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const defaults = teamQueryClient.getDefaultOptions();
beforeEach(() => {
  teamQueryClient.clear();
  teamQueryClient.setDefaultOptions({ queries: { ...defaults.queries, retry: false } });
  get.mockReset();
  get.mockResolvedValue({ issues: [], total: 0 });
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  teamQueryClient.setDefaultOptions(defaults);
  vi.unstubAllGlobals();
});

describe('任务列表取数失败', () => {
  it('首屏失败显示「加载失败 + 重试」，不显示空状态；点重试会重取', async () => {
    get.mockImplementation(async (url: string) => {
      if (isList(url)) throw new Error('boom');
      return { issues: [], total: 0 };
    });
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('list.loadFailed');
    expect(screen.queryByText('my.empty.assigned')).toBeNull();
    const before = listCalls();
    get.mockImplementation(async (url: string) => (isList(url) ? listRes([issue('a')]) : { issues: [], total: 0 }));
    fireEvent.click(screen.getByRole('button', { name: 'state.retry' }));
    await screen.findByText('title a');
    expect(listCalls()).toBeGreaterThan(before);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('加载更多失败：底部显示重试，点了重新加载那一页', async () => {
    // 滚到底（哨兵可见）就自动翻页
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private cb: (e: { isIntersecting: boolean }[]) => void) {}
      observe() { this.cb([{ isIntersecting: true }]); }
      disconnect() {}
    });
    const first = Array.from({ length: 50 }, (_, i) => issue(`p${i}`));
    let pageOk = false;
    get.mockImplementation(async (url: string) => {
      if (isPage(url)) {
        if (!pageOk) throw new Error('boom');
        return { issues: [issue('more')], total: 120 };
      }
      if (isList(url)) return listRes(first, 120);
      return { issues: [], total: 0 };
    });
    renderPage();
    const retry = await screen.findByTestId('load-more-retry');
    expect(retry.textContent).toBe('paging.loadMoreFailed');
    // 失败后不再自动翻
    const pages = () => get.mock.calls.filter(([url]) => isPage(url)).length;
    expect(pages()).toBe(1);
    pageOk = true;
    fireEvent.click(retry);
    await waitFor(() => expect(pages()).toBe(2));
    await waitFor(() => expect(screen.queryByTestId('load-more-retry')).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('有缓存时后台重取失败，仍显示已有数据', async () => {
    get.mockImplementation(async (url: string) => (isList(url) ? listRes([issue('a')]) : { issues: [], total: 0 }));
    renderPage();
    await screen.findByText('title a');
    get.mockImplementation(async (url: string) => {
      if (isList(url)) throw new Error('boom');
      return { issues: [], total: 0 };
    });
    const before = listCalls();
    await act(async () => {
      await teamQueryClient.invalidateQueries();
    });
    await waitFor(() => expect(listCalls()).toBeGreaterThan(before));
    await waitFor(() => expect(teamQueryClient.getQueryCache().getAll().some((q) => q.state.status === 'error')).toBe(true));
    expect(screen.getByText('title a')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
