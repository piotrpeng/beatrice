import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  LIST_ROW_AVATAR_SIZE,
  LIST_ROW_BASE,
  LIST_ROW_META,
  LIST_ROW_MENU_TRIGGER,
  LIST_ROW_ONE_LINE,
  LIST_ROW_TITLE,
  LIST_ROW_TWO_LINE,
  listRowState,
} from '../components/listRow';

const TEAM_DIR = fileURLToPath(new URL('..', import.meta.url));

/** 两行式行：必须固定 h-14 */
const TWO_LINE_ROWS = [
  'pages/InboxPage.tsx',
  'chat/ChatThreadList.tsx',
  'employees/EmployeeWorkspaceTab.tsx',
];

/** 单行式行：只有标题一行，固定 h-10 */
const ONE_LINE_ROWS = ['chat/ChatHistoryMenu.tsx'];

/** 多行或带进度条的行：只共用外壳（圆角、选中/悬停色），高度自定 */
const SHELL_ROWS = ['employees/EmployeeRuns.tsx', 'vcs/PullRequestsSection.tsx', 'issue-views/FilterExtras.tsx'];

const read = (rel: string) => readFileSync(`${TEAM_DIR}${rel}`, 'utf8');

describe('列表行规格', () => {
  it('规格取值照 Multica：两行式行 h-14、单行式行 h-10、标题 14px、次要文字 12px、头像 lg', () => {
    expect(LIST_ROW_TWO_LINE).toBe('h-14');
    expect(LIST_ROW_ONE_LINE).toBe('h-10');
    expect(LIST_ROW_TITLE).toBe('text-sm');
    expect(LIST_ROW_META).toBe('text-12');
    expect(LIST_ROW_AVATAR_SIZE).toBe('lg');
    expect(LIST_ROW_BASE).toContain('rounded-md');
    expect(LIST_ROW_BASE).toContain('px-2');
  });

  it('选中用 surface-chip 加描边，未选中只在悬停时上色', () => {
    expect(listRowState(true)).toContain('bg-[var(--surface-chip)]');
    expect(listRowState(true)).toContain('shadow-[inset_0_0_0_1px_var(--border-default)]');
    expect(listRowState(false)).toBe('hover:bg-[var(--surface-hover)]');
  });

  it.each(TWO_LINE_ROWS)('%s 引用共享规格并固定两行式高度', (rel) => {
    const src = read(rel);
    expect(src).toContain("components/listRow'");
    expect(src).toContain('LIST_ROW_TWO_LINE');
  });

  it.each(ONE_LINE_ROWS)('%s 引用共享规格并固定单行式高度', (rel) => {
    const src = read(rel);
    expect(src).toContain("components/listRow'");
    expect(src).toContain('LIST_ROW_ONE_LINE');
  });

  it('行尾「…」按钮：24px 方块，平时透明，悬停时淡入', () => {
    expect(LIST_ROW_MENU_TRIGGER).toContain('h-6 w-6');
    expect(LIST_ROW_MENU_TRIGGER).toContain('opacity-0');
    expect(LIST_ROW_MENU_TRIGGER).toContain('group-hover:opacity-100');
  });

  it.each(['pages/InboxPage.tsx', 'chat/ChatThreadList.tsx'])('%s 的行尾「…」按钮引用共享样式', (rel) => {
    expect(read(rel)).toContain('LIST_ROW_MENU_TRIGGER');
  });

  it.each([...TWO_LINE_ROWS, ...ONE_LINE_ROWS, ...SHELL_ROWS])('%s 引用共享规格，不手写行外壳', (rel) => {
    expect(read(rel)).toContain("components/listRow'");
  });

  /** 收件箱和对话列表并排出现，行里面也必须同一套：头像槽位、标题字重、第二行颜色、时间、状态点、列表栏标题行 */
  const SHARED_PARTS = [
    'ShimmerText', // 「员工在干活」统一用扫光文字
    'LIST_ROW_AVATAR_SLOT',
    'listRowTitleWeight',
    'listRowSecondaryColor',
    'LIST_ROW_META',
    'LIST_ROW_TIME',
    'LIST_ROW_DOT_SLOT',
    'LIST_ROW_DOT,',
    'LIST_PANE_HEADER',
    'LIST_PANE_HEADER_STYLE',
    'LIST_ROW_MENU_TRIGGER',
    'LIST_ROW_HOVER_HIDE',
    'LIST_PANE_SCROLL',
  ];
  it.each(['pages/InboxPage.tsx', 'chat/ChatThreadList.tsx'])('%s 的行内部和标题栏用同一组规格', (rel) => {
    const src = read(rel);
    for (const part of SHARED_PARTS) expect(src, `${rel} 没用 ${part}`).toContain(part);
  });
});
