/**
 * 工作区终端的页签组 —— 终端上提到宿主页签行之后的那一段。
 *
 * 「终端1 / 终端2 …」直接和 Subagent、文件那些页签并排在同一行，不再有自己的
 * 标题行。因此本组件**不画容器**，只输出页签与它们右边的控件，由调用方塞进宿主的
 * 页签行里：
 *
 *   - 右栏：`RightSidebarShell` → `TabStrip`，与 RSB 页签共用同一个横滑容器；
 *   - 底部：`TerminalDockHost` 自己那条横条。
 *
 * 页签的点击语义由调用方注入（`onActivate`）。两处宿主的区别是"切换"到底意味着
 * 什么：底部横条一直显示终端，点页签只是换 active 那条；右栏顶条上还并排着别的
 * RSB 页签，点终端页签得先把内容区切到终端。把这件事留给宿主判定，本组件只管画。
 *
 * 标题固定按序号（用户口径：就叫「终端1 / 2 / 3」，不写目录名）。序号取**当前位置**，
 * 所以关掉终端1之后原来的终端2会变成终端1 —— 与浏览器页签一致，位置才是用户指代
 * 一条终端时的依据。
 *
 * **页签宽度随宿主的行规矩走**（`shareRow`）：
 *
 *   - 右栏那条行（`shareRow`）里终端页签与 RSB 页签**同类** —— 一起分摊行宽、一起
 *     收窄（下限 3.75rem、上限 9rem，与 RSB 槽位同一组数），窄到底才由外层横滑。这么
 *     做是因为两者并排在同一条行里：只让 RSB 收窄的话，行宽被终端占满，RSB 那些槽位
 *     会被挤到 0 宽、却照旧把字画在终端页签身上（用户截图里糊成一团的那种重叠）。
 *   - 底部横条（不传）里终端是唯一内容，但**吃同一份定基准槽位**（`TAB_SLOT_CLASS`）：
 *     页签少时每个都是正常宽（基准 156px、封顶 156px），多了才一起收窄到 60px 底线，
 *     再装不下才由宿主横滑 —— 与右栏、与 ZCode 同一套「默认正常宽、多了才变窄」的
 *     观感。曾经这里保持自然宽（内容多宽页签就多宽），用户指出底部这条也该是同一套
 *     宽度口径。
 *
 * **换停靠位置在页签右键菜单里**（对齐 VS Code：它的 `MenuId.TerminalTabContext`
 * 就挂着 `MoveToEditor`「Move Terminal into Editor Area」，反方向在编辑器页签那侧
 * 挂 `MoveToTerminalPanel`）。以前是页签行右端并排两个小按钮，用户看不懂那两个
 * 图标是干什么的、还白占一行宽度；右键只列**能去的那一侧**，不做「两个都列、一个
 * 灰掉」。宿主没有第二个可挂的面时（独立子窗口没有底部横条）不传 `onDockChange`，
 * 这一项就不出现。
 */

import { useState } from 'react';
import { Plus, Terminal as TerminalIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { TerminalDock } from '../../../shared/terminal-bridge';
import { TAB_SLOT_CLASS, TabPillShell } from '../right-sidebar/TabBar';
import type { WorkspaceTerminalBucket } from './store';

interface Props {
  bucket: WorkspaceTerminalBucket;
  /** 页签视觉变体 —— 跟宿主页签行一致（右栏 flush/chip，底部固定 chip）。 */
  pillVariant: 'flush' | 'chip';
  /**
   * 这一组是不是**当前内容区那一个**。
   *
   * 右栏里终端页签与 RSB 页签并排，组内 `activeTabId` 只说明"这几个终端里看哪条"，
   * 不说明"现在到底在看终端还是在看 Subagent"。两者都高亮会让用户以为是两个选中项
   * （ZCode 的页签行也只有一个是 activ 的）。底部横条恒为 true —— 那里只可能是终端。
   */
  groupActive?: boolean;
  /**
   * 页签被点击。宿主据此把内容区切到这条终端。
   * 已激活的页签也会回调（宿主用它把右栏从别的 RSB 页签切回终端）。
   */
  onActivate: (tabId: string) => void;
  /** 关掉一条终端 —— 会真的杀 PTY（与"收起面板"不同）。 */
  onClose: (tabId: string) => void;
  /**
   * 新建一条。**不传就不画「+」**。
   *
   * 右栏那条路不传：那一条行的「+」是宿主页签的 AddTabDropdown，菜单里已经有
   * 「终端」一项，再并排一个只有终端的「+」就是同一个动作两个入口（用户口径：
   * 「+应该只有一个」）。底部横条相反 —— 那一条行上没有页签菜单，不给它「+」
   * 就没地方新建终端了。
   */
  onAdd?: () => void;
  /** 当前停靠位置 —— 决定右键菜单里出现的是「移到另一侧」的哪一条。 */
  dock: TerminalDock;
  /**
   * 换停靠位置：右栏 ↔ 底部。
   *
   * **不传就不出这一项** —— 独立子窗口没有底部横条可挂，给了它点完位置也不变，
   * 菜单里留一条点了没反应的项比没有更糟。
   */
  onDockChange?: (next: TerminalDock) => void;
  /**
   * 与其它页签**共用一条弹性行**（右栏那条行传 true，底部横条不传）。
   *
   * true 时本组件不生成盒子、每个页签自己成为一个可伸缩的槽位，与 RSB 页签在同一
   * 行里一起分摊宽度；false 时（底部横条）组占满整行、页签同样吃定基准槽位（两端
   * 宿主共用同一份宽度口径），只是不与 RSB 页签同行分摊。理由见文件顶部注释。
   */
  shareRow?: boolean;
  className?: string;
}

export function WorkspaceTerminalTabs({
  bucket,
  pillVariant,
  groupActive = true,
  onActivate,
  onClose,
  onAdd,
  dock,
  onDockChange,
  shareRow = false,
  className,
}: Props) {
  const { t } = useTranslation();
  const activeTabId = bucket.activeTabId ?? bucket.tabs[0]?.id ?? null;
  // 右键菜单：虚拟 trigger 在光标位置弹 DropdownMenu（与 RSB 页签同一套做法）。
  // 同时间只可能开一个，所以在组这一层管一份状态，不给每个 pill 各配一个实例。
  const [contextMenu, setContextMenu] = useState<{
    pos: { x: number; y: number };
    tabId: string;
  } | null>(null);
  const closeContextMenu = () => setContextMenu(null);

  // 还没 hydrate 完 / 这个工作区没有终端：什么都不画。空的一组不该在别人的页签
  // 行里占出一段空白（没有终端的会话，顶条应与改造前完全一样）。
  if (!bucket.hydrated || bucket.tabs.length === 0) return null;

  const otherDock: TerminalDock = dock === 'bottom' ? 'sidebar' : 'bottom';
  const otherDockLabel =
    otherDock === 'bottom'
      ? t('rightSidebar.terminal.moveToBottom')
      : t('rightSidebar.terminal.moveToSidebar');

  return (
    <div
      data-testid="workspace-terminal-tabs"
      // `contents`（共用弹性行时）：本组不生成盒子，页签直接成为宿主那条行的子项，
      // 与 RSB 页签同等地参与分摊（见 shareRow 与文件顶部注释）。
      // 否则（底部横条）`w-full`：组占满宿主横滑容器，页签的定基准才有确定行宽可分
      // —— 组按内容宽（曾经的 `w-max`）待着时，槽位基准在 intrinsic 计算里被当成
      // 上限，页签永远只有内容宽，跟右栏修过的是同一个坑。
      className={cn(shareRow ? 'contents' : 'flex w-full items-center gap-1', className)}
    >
      {bucket.tabs.map((tab, index) => {
        const active = groupActive && tab.id === activeTabId;
        const label = t('rightSidebar.terminal.tabOrdinal', { n: index + 1 });
        const pill = (
          <TabPillShell
            key={shareRow ? undefined : tab.id}
            active={active}
            pillVariant={pillVariant}
            icon={<TerminalIcon size={13} />}
            title={label}
            titleText={label}
            // 共用弹性行时：外层那层槽位（见下）吃宽度规则，本 pill 填满它 —— 与
            // RSB 页签**同形**（SortableList 的 row 是裸槽位、内层 pill `w-full`）。
            // 两边形状不同会算不出一样的宽度：实测 RSB 槽位 102.7px、终端 pill 直接
            // 当 flex item 时 107.5px（差 4.8px），同一行里一眼看得出不齐。
            // 底部横条：pill 自己就是那个槽位，直接吃与右栏同一份宽度规则（基类的
            // `w-auto max-w-36 shrink-0` 被覆盖）；共用弹性行时宽度归外层槽位。
            className={shareRow ? 'w-full min-w-0 max-w-none' : TAB_SLOT_CLASS}
            // 右键弹的是终端自己的菜单（换停靠位置 / 关闭此终端），不是 RSB 那套
            // 「关闭其他 / 关闭所有」—— 后者作用于 RSB tab id，对终端没有意义。
            // 中键关闭仍不支持：这条菜单是常驻的关闭入口，× 划过才显形，误触风险
            // 靠"必须显式点一项"来挡。
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setContextMenu({ pos: { x: e.clientX, y: e.clientY }, tabId: tab.id });
            }}
            onActivate={() => onActivate(tab.id)}
            onClose={() => onClose(tab.id)}
            closeAriaLabel={t('rightSidebar.terminal.closeTab')}
            closeVisibility="hover"
            trailing={exitedBadgeState(tab.state) ? <ExitedBadge state={tab.state} /> : null}
          />
        );
        // 槽位层只有共用弹性行才需要；底部横条 pill 自己就是槽位。
        return shareRow ? (
          <div key={tab.id} className={TAB_SLOT_CLASS}>
            {pill}
          </div>
        ) : (
          pill
        );
      })}
      {onAdd && (
        <button
          type="button"
          aria-label={t('rightSidebar.terminal.new')}
          title={t('rightSidebar.terminal.new')}
          onClick={onAdd}
          className={cn(
            'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors',
            'text-[var(--titlebar-icon)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <Plus size={13} />
        </button>
      )}
      <DropdownMenu
        open={contextMenu !== null}
        onOpenChange={(open) => {
          if (!open) closeContextMenu();
        }}
      >
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            style={{
              position: 'fixed',
              left: contextMenu?.pos.x ?? 0,
              top: contextMenu?.pos.y ?? 0,
              width: 0,
              height: 0,
              pointerEvents: 'none',
            }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          sideOffset={2}
          className={cn(
            'rounded-xl p-0.5 overflow-hidden',
            'bg-[var(--cmd-palette-bg)]',
            'border border-[var(--cmd-palette-border)]',
            'shadow-[var(--shadow-menu)]',
          )}
        >
          {contextMenu && (
            <>
              {/* 只列能去的那一侧，不做「两个都列、一个灰掉」—— 当前位置不用在
                  菜单里再告诉用户一次。 */}
              {onDockChange && (
                <DropdownMenuItem
                  data-testid="terminal-context-move"
                  onClick={() => {
                    closeContextMenu();
                    onDockChange(otherDock);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  {otherDockLabel}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                data-testid="terminal-context-close"
                onClick={() => {
                  const id = contextMenu.tabId;
                  closeContextMenu();
                  onClose(id);
                }}
                className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
              >
                {t('rightSidebar.terminal.closeTab')}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** 这条终端的 state 里是否带着退出快照（决定页签上要不要挂退出码徽标）。 */
function exitedBadgeState(state: unknown): boolean {
  if (!state || typeof state !== 'object') return false;
  return Boolean((state as { exited?: unknown }).exited);
}

/**
 * 退出码徽标 —— 只在**失败**退出时出现。
 *
 * 成功退出（码 0）的终端会被自动关掉，页签根本留不到下一次渲染，所以这里只可能
 * 碰到非 0 的情况；带 reason 的是平台按上限回收的，显示成"已回收"而不是数字。
 */
function ExitedBadge({ state }: { state: unknown }) {
  const { t } = useTranslation();
  const exited = (state as { exited?: { code?: number | null; reason?: string | null } }).exited;
  if (!exited) return null;
  const label =
    exited.reason === 'capacity'
      ? t('rightSidebar.terminal.exitedBadgeCapacity')
      : t('rightSidebar.terminal.exitedBadge', { code: exited.code ?? 0 });
  return (
    <span
      data-testid="terminal-exited-badge"
      className="shrink-0 rounded px-1 text-10 leading-4 text-[var(--text-tertiary)]"
    >
      {label}
    </span>
  );
}
