/**
 * 团队模式列表行的统一规格（照 Multica：对话列表行与收件箱行同一套）。
 *
 * 凡是「一行一个对象、可选中或可悬停」的列表行都从这里取外壳和字号；行内的颜色、
 * 图标和具体内容仍由各处自己决定。规格正本在 docs/design-rules/DESIGN.md 的「Team 列表行」一节，
 * 改这里的值要同步改那一节。
 */

/** 外壳：圆角、横向内边距、行内间距、焦点环。调用处自己加 group / relative / cursor。 */
export const LIST_ROW_BASE = 'flex w-full min-w-0 items-center gap-2.5 rounded-md px-2 outline-none focus-visible:ring-1 focus-visible:ring-ring';

/** 两行式行（标题 + 第二行）的固定高度；悬停操作和确认条不会让列表跳动 */
export const LIST_ROW_TWO_LINE = 'h-14';

/** 单行式行（只有标题：对话历史下拉）的固定高度；头像用 md（24px），放在 24px 槽位里 */
export const LIST_ROW_ONE_LINE = 'h-10';

/** 标题字号（14px，即 Multica 的 text-body） */
export const LIST_ROW_TITLE = 'text-sm';

/** 第二行、时间等次要文字字号 */
export const LIST_ROW_META = 'text-12';

/**
 * 「…」菜单按钮：不占行宽（照 Multica），悬停、键盘聚焦或菜单打开时浮在标题行右端；
 * 行要带 relative，标题行右侧的时间 / 状态点 / 图标包在 LIST_ROW_HOVER_HIDE 里给它让位。
 */
export const LIST_ROW_MENU_TRIGGER =
  'absolute right-2 top-1.5 flex h-6 w-6 items-center justify-center rounded text-muted-foreground opacity-0 hover:bg-[var(--surface-hover)] hover:text-foreground focus:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100';

/** 标题行右侧的时间 / 状态点 / 图标：「…」浮出来时让位 */
export const LIST_ROW_HOVER_HIDE = 'group-hover:invisible group-focus-within:invisible group-has-[[aria-expanded=true]]:invisible';

/** 行头像尺寸：两行式行统一用 lg */
export const LIST_ROW_AVATAR_SIZE = 'lg' as const;

/** 头像槽位：固定 32px 居中，悬停卡、链接这些外层包装不会把头像撑高或挤偏 */
export const LIST_ROW_AVATAR_SLOT = 'relative flex size-8 shrink-0 items-center justify-center';

/** 标题字重：未读 600，已读 500；颜色都用正文色 */
export function listRowTitleWeight(unread: boolean): string {
  return unread ? 'font-semibold' : 'font-medium';
}

/** 第二行文字颜色：未读深一档 */
export function listRowSecondaryColor(unread: boolean): string {
  return unread ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]';
}

/** 时间和时间旁的徽标（收件箱的「正在工作」「排队中」）。「员工在干活」一律用扫光文字 ShimmerText（components/motion），不另画图形 */
export const LIST_ROW_TIME = 'shrink-0 text-11 text-[var(--text-tertiary)]';

/** 状态点槽位（未读 / 失败 / 等我回答，即「要我处理」）：16px 方块，放在标题行右侧 */
export const LIST_ROW_DOT_SLOT = 'inline-flex size-4 shrink-0 items-center justify-center';

/** 状态点本身：8px 圆点，颜色由调用处给 */
export const LIST_ROW_DOT = 'size-2 rounded-full';

/** 列表栏标题行：46px，底部分隔线；左边距见 LIST_PANE_HEADER_STYLE */
export const LIST_PANE_HEADER = 'flex h-[46px] shrink-0 items-center gap-1 border-b border-[var(--border-default)] pr-2';

/**
 * 列表滚动区：左内边距 8px，右侧常驻预留 8px 细滚动条位（team-list-scroll，globals.css），
 * 列表溢出与否行宽都不变，内容离列表栏左右边框都是 16px。
 */
export const LIST_PANE_SCROLL = 'team-list-scroll min-h-0 flex-1 overflow-y-auto pl-2';

/** 标题行左边距：团队导航收起时左上角浮着侧栏 / 菜单按钮，标题往右让位 */
export const LIST_PANE_HEADER_STYLE = { paddingLeft: 'calc(1rem + var(--team-chrome-inset, 0px))' } as const;

/** 选中：浅色底 + 内阴影描边；未选中：悬停时浅色底 */
export function listRowState(selected: boolean): string {
  return selected ? 'bg-[var(--surface-chip)] shadow-[inset_0_0_0_1px_var(--border-default)]' : 'hover:bg-[var(--surface-hover)]';
}
