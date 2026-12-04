// @vitest-environment jsdom
// 侧栏搜索行：Ctrl+K 在页面上展开搜索框并把光标放进去；按在终端 / 弹窗里不抢。有查询时才通知宿主切回任务视图。
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

import { SidebarInlineSearch } from '../SidebarInlineSearch';

function fakeSearch(query = '') {
  const setQuery = vi.fn();
  return {
    query,
    trimmed: query.trim(),
    resume: vi.fn(),
    setQuery,
    open: false,
    clear: vi.fn(),
    clearLock: vi.fn(),
    lockedProjectKey: null,
    lockedProjectName: null,
    lockedSessionGroupName: null,
    projectSelection: [],
    setProjectSelection: vi.fn(),
    statusFilter: 'all',
    setStatusFilter: vi.fn(),
    agentFilter: 'all',
    setAgentFilter: vi.fn(),
    lastActivityFilter: 'all',
    setLastActivityFilter: vi.fn(),
    sortBy: 'relevance',
    setSortBy: vi.fn(),
    filter: 'all',
    activeFilterCount: 0,
    resetFilters: vi.fn(),
  } as unknown as Parameters<typeof SidebarInlineSearch>[0]['search'];
}

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { platform: 'linux' } });
});
afterEach(cleanup);

const pressCtrlK = (target: Element = document.body) => {
  const ev = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
  act(() => {
    target.dispatchEvent(ev);
  });
  return ev;
};

describe('sidebar search row shortcut', () => {
  it('Ctrl+K expands the search box and puts the caret in it', async () => {
    render(<SidebarInlineSearch search={fakeSearch()} allKnownProjects={[]} openSignal={0} />);
    expect(screen.queryByRole('textbox', { name: 'ccAgent.search.placeholder' })).toBeNull();
    const ev = pressCtrlK();
    expect(ev.defaultPrevented).toBe(true);
    const input = await screen.findByRole('textbox', { name: 'ccAgent.search.placeholder' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(document.activeElement).toBe(input);
  });

  it('Ctrl+K inside a dialog is left alone', () => {
    render(<SidebarInlineSearch search={fakeSearch()} allKnownProjects={[]} openSignal={0} />);
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    const ev = pressCtrlK(dialog);
    expect(ev.defaultPrevented).toBe(false);
    expect(screen.queryByRole('textbox', { name: 'ccAgent.search.placeholder' })).toBeNull();
    dialog.remove();
  });

  it('notifies the host to switch back to the task view only once a query is non-empty', () => {
    const onSearchActive = vi.fn();
    const search = fakeSearch('');
    const { rerender } = render(<SidebarInlineSearch search={search} allKnownProjects={[]} openSignal={0} onSearchActive={onSearchActive} />);
    expect(onSearchActive).not.toHaveBeenCalled();
    rerender(<SidebarInlineSearch search={fakeSearch('acc-找')} allKnownProjects={[]} openSignal={0} onSearchActive={onSearchActive} />);
    expect(onSearchActive).toHaveBeenCalledTimes(1);
  });
});
