// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SidebarTabOverview, type TabOverviewItem } from '../TabOverview';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

// 相对时间按当下算，所以基准取真实的 Date.now() —— 写死一个过去的时间戳，
// 断言会随日子漂移（第一版写死 1_700_000_000_000，跑起来算出的是「N 小时前」）。
const NOW = Date.now();

function items(): TabOverviewItem[] {
  return [
    {
      id: 'rsb:1',
      icon: <span>R</span>,
      title: '文件浏览器',
      searchText: '文件浏览器',
      active: false,
      openedAt: null,
      onActivate: vi.fn(),
      onClose: vi.fn(),
    },
    {
      id: 'term:1',
      icon: <span>T</span>,
      title: '终端 1',
      searchText: '终端 1',
      active: true,
      // 用「就是现在」的开时刻，断言不依赖跑测试时的真实时钟。
      openedAt: NOW,
      onActivate: vi.fn(),
      onClose: vi.fn(),
    },
  ];
}

function openOverview(list = items()) {
  render(<SidebarTabOverview items={list} />);
  const trigger = screen.getByLabelText('rightSidebar.tabs.overview.aria');
  // jsdom 的 getBoundingClientRect 一律返回 0×0，而浮层按锚点 rect 定位、测得零尺寸
  // 就直接自关（真实环境里那是"锚点已从布局中消失"的信号）。给个假 rect 让它按正常
  // 路径展开 —— 与 TabBar 测 AddAddTabDropdown 的做法一致。
  vi.spyOn(trigger.parentElement as HTMLElement, 'getBoundingClientRect').mockReturnValue({
    x: 20,
    y: 20,
    top: 20,
    right: 44,
    bottom: 44,
    left: 20,
    width: 24,
    height: 24,
    toJSON: () => ({}),
  });
  fireEvent.click(trigger);
  return list;
}

afterEach(() => cleanup());

describe('SidebarTabOverview', () => {
  it('sits on the same baseline as the pills it stands in front of', () => {
    // 用户口径：▾ 和页签没对齐看着不和谐。修法是**同高** —— 页签行按宿主在
    // items-end（右栏 flush 贴底）与 items-center（chip）之间切，同高的两个块在哪种
    // 对齐下都齐平，不必猜宿主用的是哪一种。锚点 wrapper 也不能撑满整行（h-full），
    // 那会顶掉按钮自身的高度。
    render(<SidebarTabOverview items={items()} />);
    const trigger = screen.getByLabelText('rightSidebar.tabs.overview.aria');
    expect(trigger.className).toContain('h-[30px]');
    expect(trigger.parentElement?.className).not.toContain('h-full');
  });

  it('lists every tab, not just one kind', () => {
    // 右栏里 RSB 页签与终端页签并排在同一行。总览只列其中一半，会让用户以为另一半
    // 不存在 —— 这条钉住「全都列」。
    openOverview();
    const rows = screen.getAllByTestId('sidebar-tab-overview-row');
    expect(rows).toHaveLength(2);
    const dialog = screen.getByTestId('sidebar-tab-overview');
    expect(dialog.textContent).toContain('文件浏览器');
    expect(dialog.textContent).toContain('终端 1');
  });

  it('activates and closes by the id the caller gave', () => {
    const list = openOverview();
    fireEvent.click(screen.getByText('终端 1'));
    expect(list[1].onActivate).toHaveBeenCalledTimes(1);
    // 选完就关 —— 留着会挡住刚切过去的那个页签。
    expect(screen.queryByTestId('sidebar-tab-overview')).toBeNull();

    fireEvent.click(screen.getByLabelText('rightSidebar.tabs.overview.aria'));
    const closeButtons = screen.getAllByLabelText(/closeTab/);
    fireEvent.click(closeButtons[0]);
    expect(list[0].onClose).toHaveBeenCalledTimes(1);
    // 关一条不该顺手把用户切过去。
    expect(list[0].onActivate).not.toHaveBeenCalled();
  });

  it('filters by the search box', () => {
    openOverview();
    fireEvent.change(screen.getByPlaceholderText('rightSidebar.tabs.overview.searchPlaceholder'), {
      target: { value: '终端' },
    });
    const rows = screen.getAllByTestId('sidebar-tab-overview-row');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('终端 1');
  });

  it('matches on the caller-supplied text, not the rendered node', () => {
    // RSB 页签的名字是节点（文件页签显示打开的文件名），节点抽不出可靠文本 ——
    // 搜索必须走 searchText，不能拿 title 反推。
    render(
      <SidebarTabOverview
        items={[
          {
            id: 'rsb:x',
            icon: <span>R</span>,
            title: <span>App.tsx</span>,
            searchText: '文件浏览器',
            active: false,
            openedAt: null,
            onActivate: vi.fn(),
            onClose: vi.fn(),
          },
        ]}
      />,
    );
    const trigger = screen.getByLabelText('rightSidebar.tabs.overview.aria');
    vi.spyOn(trigger.parentElement as HTMLElement, 'getBoundingClientRect').mockReturnValue({
      x: 20, y: 20, top: 20, right: 44, bottom: 44, left: 20, width: 24, height: 24,
      toJSON: () => ({}),
    });
    fireEvent.click(trigger);

    fireEvent.change(screen.getByPlaceholderText('rightSidebar.tabs.overview.searchPlaceholder'), {
      target: { value: '文件' },
    });
    expect(screen.getAllByTestId('sidebar-tab-overview-row')).toHaveLength(1);
  });

  it('says so when the search matches nothing', () => {
    openOverview();
    fireEvent.change(screen.getByPlaceholderText('rightSidebar.tabs.overview.searchPlaceholder'), {
      target: { value: 'zzz' },
    });
    expect(screen.getByTestId('sidebar-tab-overview').textContent).toContain(
      'rightSidebar.tabs.overview.noTabsFound',
    );
  });

  it('shows the opened time only when the caller has one', () => {
    openOverview();
    const rows = screen.getAllByTestId('sidebar-tab-overview-row');
    // RSB 页签的持久化行里没有打开时刻 —— 那一行不显示时间，也不该编一个出来。
    expect(rows[0].textContent).not.toMatch(/opened(JustNow|MinutesAgo|HoursAgo)/);
    expect(rows[1].textContent).toMatch(/opened(JustNow|MinutesAgo|HoursAgo)/);
  });

  it('closes on outside click and on Escape', () => {
    openOverview();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('sidebar-tab-overview')).toBeNull();

    fireEvent.click(screen.getByLabelText('rightSidebar.tabs.overview.aria'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('sidebar-tab-overview')).toBeNull();
  });

  it('clears the query when reopened', () => {
    openOverview();
    const input = screen.getByPlaceholderText('rightSidebar.tabs.overview.searchPlaceholder');
    fireEvent.change(input, { target: { value: '终端' } });
    fireEvent.keyDown(document, { key: 'Escape' });

    fireEvent.click(screen.getByLabelText('rightSidebar.tabs.overview.aria'));
    // 上次的过滤词不该留着 —— 用户这次多半是在找另一个页签。
    expect(
      (screen.getByPlaceholderText('rightSidebar.tabs.overview.searchPlaceholder') as HTMLInputElement)
        .value,
    ).toBe('');
  });
});
