// @vitest-environment jsdom
// 侧栏顶部：按 C 新建；Ctrl+K 展开搜索框并聚焦；有查询时「自动化」「插件」两行收起，清空后回来。
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/hooks/useActiveMainView', () => ({ useActiveMainView: () => ({ activeKey: 'cc-agent', navigateToView: vi.fn() }) }));
vi.mock('@/kwork-brain/ghostUnreadStore', () => ({ useAnyGhostUnread: () => false }));
vi.mock('@/features/cc-agent/sidebar/MachineSwitcherMenu', () => ({ MachineSwitcherMenu: () => null }));

const { ctx } = vi.hoisted(() => ({ ctx: { query: '' } }));
vi.mock('@/features/cc-agent/sidebar/conversationSearchContext', () => ({
  useConversationSearchContext: () => ({
    search: {
      query: ctx.query,
      trimmed: ctx.query.trim(),
      resume: () => {},
      setQuery: (q: string) => {
        ctx.query = q;
      },
      clear: () => {
        ctx.query = '';
      },
      open: false,
      lockedProjectKey: null,
      lockedProjectName: null,
      lockedSessionGroupName: null,
      projectSelection: [],
      setProjectSelection: () => {},
      statusFilter: 'all',
      setStatusFilter: () => {},
      agentFilter: 'all',
      setAgentFilter: () => {},
      lastActivityFilter: 'all',
      setLastActivityFilter: () => {},
      sortBy: 'relevance',
      setSortBy: () => {},
      filter: 'all',
      activeFilterCount: 0,
      resetFilters: () => {},
      clearLock: () => {},
    },
    allKnownProjects: [],
    openSignal: 0,
  }),
}));

import { SidebarTopNav } from '../SidebarTopNav';

function Where() {
  const loc = useLocation();
  return <span data-testid="where">{loc.pathname}</span>;
}

beforeEach(() => {
  ctx.query = '';
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { platform: 'linux' } });
});
afterEach(cleanup);

const renderNav = () =>
  render(
    <MemoryRouter initialEntries={['/cc-agent']}>
      <SidebarTopNav />
      <Where />
    </MemoryRouter>,
  );

describe('sidebar top nav', () => {
  it('C starts a new task', () => {
    renderNav();
    fireEvent.keyDown(document.body, { key: 'c' });
    expect(screen.getByTestId('where').textContent).toBe('/cc-agent/new');
  });

  it('Ctrl+K expands the search box and focuses it', async () => {
    renderNav();
    const ev = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(ev);
    });
    const input = await screen.findByRole('textbox', { name: 'ccAgent.search.placeholder' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(document.activeElement).toBe(input);
  });

  it('with a query, 自动化 and 插件 fold away; clearing the query brings them back', () => {
    ctx.query = 'acc-不存在的任务';
    const view = renderNav();
    expect(view.queryByRole('button', { name: 'ccAgent.layout.automations' })).toBeNull();
    expect(view.queryByRole('button', { name: 'sidebar.tabs.plugins' })).toBeNull();
    view.unmount();

    ctx.query = '';
    const again = renderNav();
    expect(again.getByRole('button', { name: 'ccAgent.layout.automations' })).toBeTruthy();
    expect(again.getByRole('button', { name: 'sidebar.tabs.plugins' })).toBeTruthy();
  });
});
