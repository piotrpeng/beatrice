// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceTerminalTabs } from '../WorkspaceTerminalTabs';
import type { WorkspaceTerminalBucket } from '../store';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

// 右键菜单用 Radix，jsdom 里没有真实指针/焦点环境跑不动它的开合。按仓库既有做法
// （见 UserMessageUrlLink.test）替换成「open 才渲染、item 就是普通 button」，
// 这样测的是**我们自己**的接线：右键哪条页签 → 菜单项点下去回调带哪个 id。
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <>{children}</> : null,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    onClick,
    ...rest
  }: {
    children: ReactNode;
    onClick?: () => void;
    'data-testid'?: string;
  }) => (
    <button type="button" onClick={onClick} {...rest}>
      {children}
    </button>
  ),
}));

function bucket(tabs: Array<{ id: string; exited?: unknown }>, activeTabId: string | null) {
  return {
    hydrated: true,
    tabs: tabs.map((t) => ({
      id: t.id,
      state: t.exited === undefined ? null : { exited: t.exited },
      createdAt: 1,
    })),
    activeTabId,
  } satisfies WorkspaceTerminalBucket;
}

function renderTabs(
  b: WorkspaceTerminalBucket,
  overrides: Partial<React.ComponentProps<typeof WorkspaceTerminalTabs>> = {},
) {
  const onActivate = vi.fn();
  const onClose = vi.fn();
  const onAdd = vi.fn();
  const onDockChange = vi.fn();
  render(
    <WorkspaceTerminalTabs
      bucket={b}
      pillVariant="flush"
      onActivate={onActivate}
      onClose={onClose}
      onAdd={onAdd}
      dock="sidebar"
      onDockChange={onDockChange}
      {...overrides}
    />,
  );
  return { onActivate, onClose, onAdd, onDockChange };
}

/** 右键第 n 个页签（pill 本体是带 onContextMenu 的那层 `.group`）。 */
function rightClickTab(index: number): void {
  const label = screen.getByTitle(`rightSidebar.terminal.tabOrdinal:{"n":${index + 1}}`);
  const pill = label.closest('.group');
  if (!pill) throw new Error(`未找到第 ${index + 1} 个终端页签`);
  // 右键会 setState 打开菜单，必须包 act —— 否则 React 报"更新未包在 act 里"。
  act(() => {
    fireEvent.contextMenu(pill, { clientX: 10, clientY: 20 });
  });
}

/** 点菜单项（同样会 setState 关菜单）。 */
function clickMenuItem(testId: string): void {
  act(() => {
    screen.getByTestId(testId).click();
  });
}

afterEach(() => {
  cleanup();
});

describe('WorkspaceTerminalTabs', () => {
  it('numbers the tabs by position and activates the clicked one by id', () => {
    const { onActivate } = renderTabs(
      bucket([{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }], 'a1'),
    );

    // 标题按位置编号 —— 关掉中间一条后后面的会顺次前移。
    const labels = screen
      .getAllByRole('button')
      .map((b) => b.textContent)
      .filter((t): t is string => Boolean(t?.startsWith('rightSidebar.terminal.tabOrdinal')));
    expect(labels).toHaveLength(3);

    // 点第三条 → 回调带的是它的 id，不是序号。按序号路由会在重排后点错终端。
    const third = screen.getByTitle('rightSidebar.terminal.tabOrdinal:{"n":3}');
    third.click();
    expect(onActivate).toHaveBeenCalledWith('a3');
  });

  it('closes by id, not by position', () => {
    const { onClose } = renderTabs(bucket([{ id: 'a1' }, { id: 'a2' }], 'a1'));

    const closeButtons = screen.getAllByLabelText('rightSidebar.terminal.closeTab');
    closeButtons[1].click();
    expect(onClose).toHaveBeenCalledWith('a2');
  });

  it('renders nothing at all for a workspace with no terminals', () => {
    // 空的一组不该在别人的页签行里占出一段空白 —— 没有终端的会话，顶条必须与
    // 改造前完全一样（否则每个对话都会多出一截空位）。
    renderTabs(bucket([], null));
    expect(screen.queryByTestId('workspace-terminal-tabs')).toBeNull();
    expect(screen.queryByLabelText('rightSidebar.terminal.new')).toBeNull();
  });

  it('drops the「+」entirely when the caller has no add action', () => {
    // 右栏那条行不传 onAdd：那里的「+」是宿主页签的 AddTabDropdown，菜单里就有
    // 「终端」，再并排一个只加终端的「+」是同一个动作两个入口。缺省不画，
    // 传了才画（底部横条没有页签菜单，必须留着自己那个）。
    renderTabs(bucket([{ id: 'a1' }], 'a1'), { onAdd: undefined });
    expect(screen.queryByLabelText('rightSidebar.terminal.new')).toBeNull();

    cleanup();
    renderTabs(bucket([{ id: 'a1' }], 'a1'));
    expect(screen.getByLabelText('rightSidebar.terminal.new')).toBeTruthy();
  });

  it('bottom dock 吃同一份定基准槽位（默认正常宽、多了才收窄）', () => {
    // 底部横条上终端是唯一内容，但宽度口径与右栏同一份（用户口径：两端宿主都得是
    // "默认正常宽、页签多了才慢慢变窄"）：组占满宿主的横滑容器，pill 自己就是槽位
    // （grow/shrink、基准与上限 9.75rem、下限 3.75rem），装不下才横滑。
    // 曾经这里按内容宽（`w-max` + 自然宽 pill），页签永远只有文字宽 —— 与右栏修过
    // 的是同一个 intrinsic 坑。
    renderTabs(bucket([{ id: 'a1' }], 'a1'));
    const group = screen.getByTestId('workspace-terminal-tabs');
    expect(group.className).toContain('w-full');
    expect(group.className).not.toContain('w-max');
    expect(group.className).not.toContain('shrink-0');

    const pill = group.firstElementChild as HTMLElement;
    expect(pill.className).toContain('grow');
    expect(pill.className).toContain('basis-[9.75rem]');
    expect(pill.className).toContain('min-w-[3.75rem]');
    expect(pill.className).toContain('max-w-[9.75rem]');
    // 基类的 shrink-0 必须被推翻，否则永远自然宽、不参与分摊。
    expect(pill.className).toContain('shrink');
    expect(pill.className).not.toContain('shrink-0');
  });

  it('joins the host row as an elastic peer when shareRow is set (right sidebar)', () => {
    // 右栏那条行里终端页签与 RSB 页签同类：组不生成盒子，每个页签套一层槽位、吃**同一份**
    // 宽度规则（定基准 156px、grow/shrink 都为 1、下限 60px）。这是修「终端页签宽度永远
    // 不变、把 RSB 页签挤成 0 宽后叠在一起」的关键。
    renderTabs(bucket([{ id: 'a1' }, { id: 'a2' }], 'a1'), { shareRow: true });
    const group = screen.getByTestId('workspace-terminal-tabs');
    expect(group.className).toContain('contents');
    expect(group.className).not.toContain('w-max');

    const slots = [...group.querySelectorAll<HTMLElement>(':scope > div')];
    expect(slots).toHaveLength(2);
    for (const slot of slots) {
      // 槽位（外层）：与 RSB 的 SortableList row 逐条相同 —— 两边共用 TabBar 导出的
      // TAB_SLOT_CLASS，形状上不可能不一致。
      expect(slot.className).toContain('basis-[9.75rem]');
      expect(slot.className).toContain('grow');
      expect(slot.className).toContain('shrink');
      expect(slot.className).toContain('min-w-[3.75rem]');
      expect(slot.className).toContain('max-w-[9.75rem]');
      // 内层 pill：填满槽位、宽度判据只有槽位一处（与 RSB 页签同形）。
      const pill = slot.firstElementChild as HTMLElement;
      expect(pill.className).toContain('w-full');
      expect(pill.className).toContain('min-w-0');
      expect(pill.className).toContain('max-w-none');
      // 基类的 shrink-0 / 定宽不能在槽位这一层残留 —— 残留就永远自然宽、不参与分摊。
      expect(slot.className).not.toContain('shrink-0');
    }
  });

  it('renders nothing before the list has loaded', () => {
    renderTabs({ hydrated: false, tabs: [], activeTabId: null });
    expect(screen.queryByTestId('workspace-terminal-tabs')).toBeNull();
  });

  it('marks the group inactive while another tab owns the content area', () => {
    // 右栏里终端页签和 RSB 页签并排。内容区归 RSB 时终端组不该高亮 ——
    // 两处同时高亮会让用户以为有两个选中项。
    render(
      <WorkspaceTerminalTabs
        bucket={bucket([{ id: 'a1' }], 'a1')}
        pillVariant="flush"
        groupActive={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onAdd={vi.fn()}
        dock="sidebar"
        onDockChange={vi.fn()}
      />,
    );
    const pill = document.querySelector('[data-testid="workspace-terminal-tabs"] > div');
    // 未激活 pill 用 text-secondary；激活态是 text-primary + 左边框。
    expect(pill?.className).toContain('text-[var(--text-secondary)]');
    expect(pill?.className).not.toContain('border-l');
  });

  it('keeps the active tab highlighted when the group owns the content area', () => {
    renderTabs(bucket([{ id: 'a1' }], 'a1'), { groupActive: true });
    const pill = document.querySelector('[data-testid="workspace-terminal-tabs"] > div');
    expect(pill?.className).toContain('text-[var(--text-primary)]');
    expect(pill?.className).toContain('border-l');
  });

  it('shows an exit-code badge only for terminals that exited', () => {
    renderTabs(
      bucket([{ id: 'a1' }, { id: 'a2', exited: { code: 3, signal: null } }], 'a1'),
    );
    const badges = screen.getAllByTestId('terminal-exited-badge');
    // 成功退出的终端会被自动关掉，走不到这里；留下的只能是失败的那条。
    expect(badges).toHaveLength(1);
    expect(badges[0].textContent).toBe('rightSidebar.terminal.exitedBadge:{"code":3}');
  });

  it('labels a reclaimed terminal as reclaimed rather than with an exit code', () => {
    renderTabs(bucket([{ id: 'a1', exited: { code: null, signal: null, reason: 'capacity' } }], 'a1'));
    // 平台按上限回收不是"你的命令挂了"，报退出码会让用户去查自己的命令。
    expect(screen.getByTestId('terminal-exited-badge').textContent).toBe(
      'rightSidebar.terminal.exitedBadgeCapacity',
    );
  });

  it('12 条也吃同一份槽位规则：没有内联宽度、可分摊（收窄到底才横滑）', () => {
    // 底部横条的宽度口径与右栏同一份：默认正常宽（基准 156px），页签多了才一起
    // 收窄、到 60px 底线后由宿主横滑 —— 收窄有底线，「终端 8」不会像早期均分那样
    // 被压成认不出的碎片。12 条是常态上限（每账号 3 条 LRU 也远到不了），钉住
    // 没有任何一处按条数算的内联宽度。
    renderTabs(
      bucket(
        Array.from({ length: 12 }, (_, i) => ({ id: `t${i}` })),
        't0',
      ),
    );
    const pills = [
      ...document.querySelectorAll<HTMLElement>('[data-testid="workspace-terminal-tabs"] > div'),
    ];
    expect(pills.length).toBe(12);
    for (const pill of pills) {
      expect(pill.style.width).toBe('');
      expect(pill.className).toContain('basis-[9.75rem]');
      expect(pill.className).toContain('shrink');
      expect(pill.className).not.toContain('shrink-0');
    }
  });

  it('has no menu until a tab is right-clicked', () => {
    renderTabs(bucket([{ id: 'a1' }], 'a1'));
    // 菜单由右键驱动；没右键时不该有菜单项常驻在 DOM 里。
    expect(screen.queryByTestId('terminal-context-move')).toBeNull();
    expect(screen.queryByTestId('terminal-context-close')).toBeNull();
  });

  it('offers the other dock only, depending on where the terminal currently sits', () => {
    // 只列能去的那一侧：在右栏时给「移到底部」，在底部时给「移到右侧栏」。
    // 两个都列再灰掉一个，等于在菜单里告诉用户一次他已知的位置。
    const { onDockChange } = renderTabs(bucket([{ id: 'a1' }], 'a1'), { dock: 'sidebar' });
    rightClickTab(0);
    expect(screen.getByTestId('terminal-context-move').textContent).toBe(
      'rightSidebar.terminal.moveToBottom',
    );
    clickMenuItem('terminal-context-move');
    expect(onDockChange).toHaveBeenCalledWith('bottom');

    cleanup();
    const bottom = renderTabs(bucket([{ id: 'a1' }], 'a1'), { dock: 'bottom' });
    rightClickTab(0);
    expect(screen.getByTestId('terminal-context-move').textContent).toBe(
      'rightSidebar.terminal.moveToSidebar',
    );
    clickMenuItem('terminal-context-move');
    expect(bottom.onDockChange).toHaveBeenCalledWith('sidebar');
  });

  it('omits the move item when the host has nowhere else to put the terminal', () => {
    // 独立子窗口没有底部横条：这一项点了位置也不会变，留着比没有更糟。
    renderTabs(bucket([{ id: 'a1' }], 'a1'), { onDockChange: undefined });
    rightClickTab(0);
    expect(screen.queryByTestId('terminal-context-move')).toBeNull();
    // 关闭项仍在 —— 菜单不能是一条空菜单。
    expect(screen.getByTestId('terminal-context-close')).toBeTruthy();
  });

  it('closes the right-clicked tab from the menu, by id', () => {
    const { onClose } = renderTabs(bucket([{ id: 'a1' }, { id: 'a2' }], 'a1'));
    rightClickTab(1);
    clickMenuItem('terminal-context-close');
    // 带的是右键那一条的 id —— 右键第二条却关掉第一条是最难发现的错。
    expect(onClose).toHaveBeenCalledWith('a2');
  });
});
