// @vitest-environment jsdom
// Modified by the Kwork project.
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SidebarFilterPopover } from '../SidebarFilterPopover';
import type { UseSidebarFilterReturn } from '../../hooks/useSidebarFilter';
import translations from '@/i18n/locales/zh-CN/common.json';
import {
  getSelectedTaskTagFilter,
  setSelectedTaskTagFilter,
} from '@/features/task-tags/taskTagFilter';
import { resetTaskTagCatalogCache } from '@/features/task-tags/taskTagEvents';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => {
      const value = key
        .split('.')
        .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], translations);
      return String(value ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
        String(values?.[name] ?? ''),
      );
    },
  }),
}));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/hooks/useSidebarCardMode', () => ({
  useSidebarMainViewMode: () => ({ mode: 'list', setMode: vi.fn() }),
}));
vi.mock('../../hooks/useTaskInfoFields', () => ({
  useTaskInfoFields: () => ({ fields: ['pr'], toggleField: vi.fn() }),
}));

function makeFilter(overrides: Partial<UseSidebarFilterReturn> = {}): UseSidebarFilterReturn {
  return {
    status: 'active',
    projects: 'all',
    projectsAsSet: null,
    vendor: 'all',
    lastActivity: 'all',
    groupBy: 'project',
    groupDialogue: true,
    sortBy: 'priority',
    projectOrder: 'activity',
    manualProjectOrder: [],
    isFilterActive: true,
    setVendor: vi.fn(),
    setStatus: vi.fn(),
    setSortBy: vi.fn(),
    resetContentFilters: vi.fn(),
    ...overrides,
  } as UseSidebarFilterReturn;
}
// AWB 不装载 device-link,菜单只有段头按钮模式(contextMenuPos 未定义)/ 受控光标
// 定位模式(contextMenuPos 非 undefined)两种,没有 open/onOpenChange 受控 props——
// 这里用受控光标模式让菜单常驻展开,方便断言子菜单内容。
function Preview({ filter }: { filter: UseSidebarFilterReturn }) {
  return (
    <SidebarFilterPopover
      filter={filter}
      allKnownProjects={[]}
      contextMenuPos={{ x: 0, y: 0 }}
      onContextMenuOpenChange={() => {}}
    />
  );
}
async function openSubmenu(name: RegExp) {
  const trigger = screen.getByRole('menuitem', { name });
  fireEvent.keyDown(trigger, { key: 'ArrowRight' });
  return await screen.findByRole('menu', { name });
}
beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin' },
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

describe('sidebar tag filter', () => {
  beforeEach(() => {
    resetTaskTagCatalogCache();
    setSelectedTaskTagFilter(null);
    const tag = (id: string, name: string, sortOrder: number) => ({
      id,
      name,
      nameCustomized: true,
      color: 'blue',
      favoriteOrder: null,
      sortOrder,
      revision: 1,
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform: 'win32',
        localDb: {
          taskTags: {
            execute: vi.fn(async () => ({
              tags: [tag('t1', 'acc-tag', 0), tag('t2', '其他', 1)],
              sessions: [],
            })),
          },
        },
      },
    });
  });
  afterEach(() => setSelectedTaskTagFilter(null));

  it('lists every tag as a checkbox item plus 全部标签, and selecting one filters by it', async () => {
    render(<Preview filter={makeFilter()} />);
    const submenu = await openSubmenu(/^按标签筛选/);
    await within(submenu).findByRole('menuitemcheckbox', { name: 'acc-tag' });
    expect(
      within(submenu)
        .getAllByRole('menuitemcheckbox')
        .map((row) => row.textContent),
    ).toEqual(['全部标签', 'acc-tag', '其他']);
    fireEvent.click(within(submenu).getByRole('menuitemcheckbox', { name: 'acc-tag' }));
    expect(getSelectedTaskTagFilter()).toBe('t1');
    expect(
      within(submenu).getByRole('menuitemcheckbox', { name: 'acc-tag' }).getAttribute('aria-checked'),
    ).toBe('true');
    fireEvent.click(within(submenu).getByRole('menuitemcheckbox', { name: '全部标签' }));
    expect(getSelectedTaskTagFilter()).toBeNull();
  });
});

describe('sidebar display settings menu', () => {
  it('presents eight summarized parent rows with icons, and three direct task sorting choices', async () => {
    const filter = makeFilter();
    render(<Preview filter={filter} />);
    const root = screen.getByRole('menu');
    const rows = within(root).getAllByRole('menuitem');
    expect(rows.map((row) => row.querySelector('span')?.textContent)).toEqual([
      '分组',
      '任务排序',
      '项目排序',
      '任务状态',
      '按标签筛选',
      '筛选',
      '显示',
      '任务信息',
    ]);
    for (const row of rows) expect(row.querySelector('svg')).not.toBeNull();
    // 任务状态一级行图标从 CircleDot 换成 ListChecks(2aa395762)。
    expect(rows[3].querySelector('.lucide-list-checks')).not.toBeNull();
    // 没有 device-link:分组摘要只有「项目、对话」,不带「设备」。
    expect(rows[0].textContent).toContain('项目、对话');
    expect(rows[0].textContent).not.toContain('设备');
    expect(rows[2].textContent).toContain('跟随任务');
    const submenu = await openSubmenu(/^任务排序/);
    expect(
      within(submenu)
        .getAllByRole('menuitem')
        .map((row) => row.textContent),
    ).toEqual(['优先级', '最近活动', '创建时间']);
    fireEvent.click(within(submenu).getByRole('menuitem', { name: '创建时间' }));
    expect(filter.setSortBy).toHaveBeenCalledWith('created');
    // 选完保持菜单展开(2026-09-12 用户裁决)。
    expect(screen.getAllByRole('menu')).toHaveLength(2);
    expect(within(submenu).getByRole('menuitem', { name: '创建时间' })).not.toBeNull();
    const statusMenu = await openSubmenu(/^任务状态/);
    expect(
      within(statusMenu)
        .getByRole('menuitem', { name: '活跃' })
        .querySelector('.lucide-circle-dot'),
    ).not.toBeNull();
  });

  it('marks the trigger with a dot only while the list shows archived tasks', () => {
    // 切到「已归档」后列表和平常几乎一样,容易误以为内容没更新。
    // 「全部」不提醒,所以不能用 status !== 'active' 代替。
    const dot = (status: 'active' | 'archived' | 'all') => {
      const { unmount } = render(
        <SidebarFilterPopover filter={makeFilter({ status })} allKnownProjects={[]} />,
      );
      const trigger = screen.getByRole('button', { name: /^整理侧边栏/ });
      const found = trigger.querySelector('span[aria-hidden]') !== null;
      unmount();
      return found;
    };
    expect([dot('active'), dot('archived'), dot('all')]).toEqual([false, true, false]);
  });

  it('keeps status independent from content filters, Agent 维度只有三档', async () => {
    const filter = makeFilter({ status: 'archived' });
    render(<Preview filter={filter} />);
    const submenu = await openSubmenu(/^筛选/);
    expect(within(submenu).queryByText('任务状态')).toBeNull();
    expect(
      within(submenu).getByRole('menuitem', { name: '重置筛选' }).getAttribute('data-disabled'),
    ).not.toBeNull();
    const agent = await openSubmenu(/^Agent/);
    expect(
      within(agent)
        .getAllByRole('menuitem')
        .map((row) => row.textContent),
    ).toEqual(['全部', 'Claude', 'Codex']);
    fireEvent.click(within(agent).getByRole('menuitem', { name: 'Codex' }));
    expect(filter.setVendor).toHaveBeenCalledWith('codex');
    expect(screen.getAllByRole('menu').length).toBeGreaterThan(1);
  });

  it('分组子菜单显示项目、对话和自动化,没有设备', async () => {
    const filter = makeFilter({ groupBy: 'flat' });
    render(<Preview filter={filter} />);
    expect(screen.queryByRole('menuitem', { name: /^项目排序/ })).toBeNull();
    expect(screen.getByRole('menuitem', { name: /^分组/ }).textContent).toBe('分组对话');
    const group = await openSubmenu(/^分组/);
    expect(
      within(group)
        .getAllByRole('menuitem')
        .map((row) => row.textContent),
    ).toEqual(['项目', '对话', '自动化归为一组']);
  });
});
