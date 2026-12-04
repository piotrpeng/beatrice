/**
 * TabBar — RSB 内容级 chrome(36px 单条),只装 tab pills + 「+」(+ Win 端右端 maximize / 折叠)。
 *
 * 平台行为分歧:
 * - Mac 端(showWindowControls=false):RSB 顶上还有一条 50px chrome 由 RightSidebar 自己画,
 *   maximize / 折叠按钮走 MainLayout 浮层钉在窗口右上角。TabBar 内右端**完全空**。
 * - Win 端(showWindowControls=true):RSB 没有顶 50px chrome,本 TabBar 就是第一行;
 *   maximize / 折叠按钮**渲染在 TabBar 内右端**,与 tab pills + 「+」共占同一条 chrome。
 *
 * 布局:
 *   左侧 tab pills (30px 高,顶部 8px 圆角,底部贴 TabBar 底边)+「+」按钮(24×24)
 *   右侧 [Win only] maximize-2(28×28) + panel-right-close(28×28)
 *   tab pill 底齐(items-end),控件垂直居中(各自 items-center wrapper)。
 *
 * 拖窗:整条横条 drag region;tabs / 「+」 / 控件个个 no-drag(允许点击)。
 *
 * Phase 1 状态:Maximize 按钮 onClick 仅占位,Phase 6 真接行为。Tab kind → 图标 / 标题
 * i18n key 用 record 映射;Phase 2+ 改为从 plugin registry 取。
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  Bot,
  FolderTree,
  Globe,
  Terminal,
  GitPullRequestArrow,
  UsersRound,
  ListTodo,
  MessagesSquare,
  Plus,
  Puzzle,
  X,
  Maximize2,
  Minimize2,
  PanelRightClose,
  PictureInPicture2,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { SortableList } from '@/components/sidebar/SortableList';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { AddTabDropdown } from './AddTabDropdown';
import { getTabKind, hydrateTabState } from './registry';
import type { BuiltinTabKindId, TabKindId, TabState } from './types';

/** 右键菜单里一扇可搬入的弹出窗口:标签是它第一个页签的标题(React 节点)。 */
export interface PopoutWindowOption {
  windowId: string;
  label: ReactNode;
}

/** 页签右键菜单里与独立窗口相关的几项;不传对应回调 = 不显示该项。 */
interface TabWindowMenuProps {
  /** 「在独立窗口中打开」:作用于被点的页签;带 windowId = 搬进已有的弹出窗口。 */
  onDetachTab?: (tabId: string, targetWindowId?: string) => void;
  /** 已弹出的页签窗口(「移到窗口：…」的目标);不传 / 空 = 不显示。 */
  popoutWindows?: PopoutWindowOption[];
  /** 页签独立窗口形态:「合并回侧边栏」。 */
  onMergeBackTab?: (tabId: string) => void;
  /** 「+」菜单里不提供的 kind(页签独立窗口不承载工作区终端)。 */
  hiddenAddKinds?: ReadonlySet<TabKindId>;
}

interface TabBarProps extends TabWindowMenuProps {
  tabs: TabState[];
  activeTabId: string | null;
  sessionId?: string | null;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (orderedIds: string[]) => void;
  onAdd: (kind: TabKindId) => void;
  /**
   * 是否在 TabBar 右端渲染 maximize + 折叠按钮。
   * - Mac false:控件走 MainLayout 浮层
   * - Win true:控件在本 TabBar 内
   */
  showWindowControls: boolean;
  /** Maximize 按钮 onClick(仅 showWindowControls=true 时使用)。Phase 6 真接行为。 */
  onMaximize?: () => void;
  /** 关闭整个 RSB 的 toggle(仅 showWindowControls=true 时使用)。 */
  onCloseSidebar?: () => void;
  /** maximize 当前态(Phase 6)— 用来切换按钮图标 Maximize2 ↔ Minimize2,
   *  让用户视觉上知道按一下是"退出最大化"。 */
  isMaximized?: boolean;
  /** Tab pill 右键菜单 "关闭其他":保留传入 tabId,关掉其它所有。 */
  onCloseOthers?: (keepTabId: string) => void;
  /** Tab pill 右键菜单 "关闭所有"。 */
  onCloseAll?: () => void;
  /** 「在新窗口中打开侧边栏」(开偏好 + 弹出子窗口);仅 showWindowControls=true
   *  (Win 端)时渲染在 maximize 左侧。Mac 端按钮走 MainLayout 浮层。
   *  Windows 主窗口展开态同时传入 onCloseSidebar,折叠按钮归属本 TabBar;
   *  折叠后再由聊天区角上的 chip 提供展开入口。 */
  onDetach?: () => void;
  /** 本条横带是否作为**窗口**拖拽区(B3):主窗口内嵌形态传 false —— 空白处是
   *  "拖面板"手势面(窗口拖拽区收不到鼠标事件,二者物理互斥;拖窗走左栏顶行);
   *  detached 子窗口等其它宿主不传,默认 true 维持经典拖窗行为。 */
  chromeWindowDrag?: boolean;
  /** 见 TabStripProps.extraTabs —— 工作区终端页签组，与 RSB 页签同一行。 */
  extraTabs?: React.ReactNode;
  /** 见 TabStripProps.overview —— 页签总览入口，钉在本行最左端。 */
  overview?: React.ReactNode;
}

interface TabStripProps extends TabWindowMenuProps {
  tabs: TabState[];
  activeTabId: string | null;
  sessionId?: string | null;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (orderedIds: string[]) => void;
  onAdd: (kind: TabKindId) => void;
  onCloseOthers?: (keepTabId: string) => void;
  onCloseAll?: () => void;
  className?: string;
  /**
   * pill 视觉变体:
   * - 'flush'(默认,Win 36px TabBar):浏览器式贴底 tab —— rounded-t + 三边
   *   border,底边与宿主栏 border-b 相接,依赖 items-end 底对齐。
   * - 'chip'(Mac 合并顶栏):垂直居中的浮动 chip —— 完整圆角 + 四边 border,
   *   pills /「+」/ 右侧浮层按钮全部落在宿主栏同一水平中线(对齐 Codex;
   *   贴底样式在 50px 高栏里与居中控件错位 10px,是拆成两个变体的原因)。
   */
  pillVariant?: 'flush' | 'chip';
  /**
   * 「+」按钮 wrapper 的高度类,调用方必须传**定高**(TabBar 传 `h-[36px]`、
   * Mac 合并顶栏传 `h-[30px]` = pill 高)。不要传 `h-full`:TabStrip 根节点
   * 高度由内容驱动,百分比高度会退化成 auto,items-center 的垂直对齐随之失效。
   */
  addButtonWrapperClassName?: string;
  addButtonClassName?: string;
  /**
   * 追加在 RSB 页签之后、**同一个横滑容器里**的页签组（当前是工作区终端）。
   *
   * 走「追加节点」而不是把终端伪装成 `TabState` 混进 `tabs`：终端归工作区、RSB
   * 页签归会话，两者是两个 store、两种排序域。混进同一个 SortableList 会让拖动
   * 跨域，还得伪造 state 去骗 plugin 接口；追加节点只共用同一行与同一横滑容器，
   * 排序各自独立。
   */
  extraTabs?: React.ReactNode;
  /**
   * 页签总览入口（那个 ▾）—— 放在**本行最左端、横滑容器之外**。
   *
   * 位置由 strip 固定而不是调用方塞：它是「从一堆页签里挑一个」的入口，页签横向
   * 滚动时它不该跟着滚走（ZCode 同款布局 `[▾] [tabs 可横滑] [+]`）。传空则不占位。
   */
  overview?: React.ReactNode;
}

/**
 * 页签槽位的宽度规则 —— RSB 页签与终端页签（右栏共用行、底部横条两个宿主）**共用这一份**。
 *
 * 照 ZCode 侧栏页签条抄：它的槽位是 `flex-[1_1_9.75rem] min-w-15 max-w-39`，译过来
 * 就是 **grow 1 / shrink 1 / 基准 156px，下限 60px、上限 156px**。
 *
 * 关键是**基准是个定值、不是内容宽**。给 `flex: 0 1 auto`（基准 = 内容宽）时页签
 * 会"文字短就窄"：默认就该宽敞的页签被压成刚好裹住文字，鼠标划上去 × 浮出来正好
 * 盖住名字（用户实测）。定基准以后页签无论标题多短都是同一个宽敞宽度，只有**整行
 * 装不下**才一起收窄，窄到 60px 下限才横滑 —— 这才是 ZCode 的观感。
 *
 * 上限取 ZCode 的 9.75rem 而不是页签自身原来的 9rem：常规宽度下两者差的 12px 正是
 * 「默认观感」的一部分，不为了迁就旧值把常用态再压窄。
 */
export const TAB_SLOT_CLASS = 'grow shrink basis-[9.75rem] min-w-[3.75rem] max-w-[9.75rem]';

const KIND_ICON: Record<BuiltinTabKindId, LucideIcon> = {
  'file-browser': FolderTree,
  'web-browser': Globe,
  terminal: Terminal,
  review: GitPullRequestArrow,
  'orca-workers': UsersRound,
  'side-chat': MessagesSquare,
  subagents: Bot,
  'background-tasks': ListTodo,
  'resource-usage': Activity,
};

const KIND_LABEL_KEY: Record<BuiltinTabKindId, string> = {
  'file-browser': 'rightSidebar.tabs.kinds.fileBrowser',
  'web-browser': 'rightSidebar.tabs.kinds.browser',
  terminal: 'rightSidebar.tabs.kinds.terminal',
  review: 'rightSidebar.tabs.kinds.review',
  'orca-workers': 'rightSidebar.tabs.kinds.collaboration',
  'side-chat': 'rightSidebar.tabs.kinds.sideChat',
  subagents: 'rightSidebar.tabs.kinds.subagents',
  'background-tasks': 'rightSidebar.tabs.kinds.backgroundTasks',
  'resource-usage': 'rightSidebar.tabs.kinds.resourceUsage',
};

/**
 * DB(right_sidebar_tabs.kind)是自由文本:更新的版本 / 并行的 dev 分支可能写入
 * 本版本不认识的 kind,编译期的 TabKindId 联合约束不了库里的历史数据。
 * 这两个 helper 是渲染前的运行时兜底 —— 未知 kind 显示通用图标 + 「未知标签页」,
 * pill 照常可关闭,body 侧由 RightSidebarShell 的 placeholder 兜底。
 * (2026-07-09 事故:dev 分支写入 kind='orca-workers',release 端
 *  KIND_ICON[kind] 取到 undefined 渲染 <undefined/> → React #130 全屏崩溃。)
 */
export function iconForTabKind(kind: TabKindId): LucideIcon {
  return (KIND_ICON as Partial<Record<string, LucideIcon>>)[kind] ?? Puzzle;
}

export function labelKeyForTabKind(kind: TabKindId): string {
  // 插件页签的意识被停用/卸下(plugin 已注销)时,pill 兜底显示「插件面板」
  // 而非「未知标签页」——kind 前缀本身就能识别它是谁的地盘。
  if (kind.startsWith('ghost:')) return 'rightSidebar.tabs.kinds.ghostPanel';
  return (
    (KIND_LABEL_KEY as Partial<Record<string, string>>)[kind] ?? 'rightSidebar.tabs.kinds.unknown'
  );
}

function scrollTabIntoContainerView(container: HTMLElement | null, tab: HTMLElement | null): void {
  if (!container || !tab) return;
  const containerRect = container.getBoundingClientRect();
  const tabRect = tab.getBoundingClientRect();
  const padding = 16;

  if (tabRect.left < containerRect.left + padding) {
    container.scrollTo({
      left: container.scrollLeft + tabRect.left - containerRect.left - padding,
      behavior: 'smooth',
    });
    return;
  }
  if (tabRect.right > containerRect.right - padding) {
    container.scrollTo({
      left: container.scrollLeft + tabRect.right - containerRect.right + padding,
      behavior: 'smooth',
    });
  }
}

export function TabBar({
  tabs,
  activeTabId,
  sessionId,
  onActivate,
  onClose,
  onReorder,
  onAdd,
  showWindowControls,
  onMaximize,
  onCloseSidebar,
  isMaximized,
  onCloseOthers,
  onCloseAll,
  onDetach,
  onDetachTab,
  popoutWindows,
  onMergeBackTab,
  hiddenAddKinds,
  chromeWindowDrag = true,
  extraTabs,
  overview,
}: TabBarProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="right-sidebar-tab-bar"
      // 拖面板换位(B3):主窗口内嵌形态(chromeWindowDrag=false)下,Tab 条空白处
      // 是"拖面板"手势面;detached 子窗口等宿主维持窗口拖拽区。
      data-panel-drag-handle=""
      className="relative flex h-[36px] shrink-0 flex-none items-end justify-between border-b border-[var(--border-default)] bg-[var(--panel-bg)] px-2"
      style={{ WebkitAppRegion: chromeWindowDrag ? 'drag' : 'no-drag' } as React.CSSProperties}
    >
      <TabStrip
        tabs={tabs}
        activeTabId={activeTabId}
        sessionId={sessionId}
        onActivate={onActivate}
        onClose={onClose}
        onReorder={onReorder}
        onAdd={onAdd}
        onCloseOthers={onCloseOthers}
        onCloseAll={onCloseAll}
        onDetachTab={onDetachTab}
        popoutWindows={popoutWindows}
        onMergeBackTab={onMergeBackTab}
        hiddenAddKinds={hiddenAddKinds}
        addButtonWrapperClassName="h-[36px]"
        addButtonClassName="mt-[3px]"
        extraTabs={extraTabs}
        overview={overview}
      />

      {/* Right: window controls. 仅 showWindowControls=true(Win 端)时渲染;
          Mac 端 maximize / 折叠走 MainLayout 浮层,本块不在场,TabBar 右端完全空。
          垂直居中(items-center)而非 end —— 避开 tab pill 底齐对齐. */}
      {showWindowControls && (
        <div
          className="flex h-full shrink-0 items-center gap-0.5"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          {onDetach && (
            <ChromeIconButton
              aria-label={t('rightSidebar.tabs.controls.detachAria')}
              title={t('rightSidebar.tabs.controls.detachAria')}
              onClick={onDetach}
            >
              <PictureInPicture2 size={14} />
            </ChromeIconButton>
          )}
          {onMaximize && (
            <ChromeIconButton
              aria-label={t(
                isMaximized
                  ? 'rightSidebar.tabs.controls.restoreAria'
                  : 'rightSidebar.tabs.controls.maximizeAria',
              )}
              onClick={onMaximize}
            >
              {isMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </ChromeIconButton>
          )}
          {onCloseSidebar && (
            <ChromeIconButton
              aria-label={t('rightSidebar.tabs.controls.closeAria')}
              onClick={onCloseSidebar}
            >
              <PanelRightClose size={15} />
            </ChromeIconButton>
          )}
        </div>
      )}
    </div>
  );
}

export function TabStrip({
  tabs,
  activeTabId,
  sessionId = null,
  onActivate,
  onClose,
  onReorder,
  onAdd,
  onCloseOthers,
  onCloseAll,
  onDetachTab,
  popoutWindows,
  onMergeBackTab,
  hiddenAddKinds,
  className,
  pillVariant = 'flush',
  addButtonWrapperClassName,
  addButtonClassName,
  extraTabs,
  overview,
}: TabStripProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const closeDropdown = useCallback(() => setDropdownOpen(false), []);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const addButtonWrapperRef = useRef<HTMLDivElement | null>(null);
  const existingKinds = useMemo(() => new Set<TabKindId>(tabs.map((t) => t.kind)), [tabs]);
  // 右键菜单状态:虚拟 trigger 在 rect 位置弹 DropdownMenu(跟 FileTreeView 同款做法,
  // 同时间只可能一个右键菜单打开,统一在 TabStrip 顶层管理避免每 pill 一份实例)。
  const [contextMenu, setContextMenu] = useState<{
    pos: { x: number; y: number };
    tabId: string;
  } | null>(null);
  const closeContextMenu = () => setContextMenu(null);

  // 溢出渐变遮罩:只在对应侧**真的有溢出**时才启用那一侧的 fade。
  // 历史坑(2026-07-01):全量常开的 fade-mask 会把首尾 active pill 的 1px border
  // 裁掉,所以被移除过 —— 现在按侧按需开,无溢出侧不加 mask,border 完好;
  // 有溢出侧 pill 本来就被裁在滚动口外,fade 只是把生硬的切边变柔和。
  // 用 mask-image(基于 alpha)而非叠色块:透出的是宿主栏自己的背景,
  // light / dark / 任意扩展主题天然正确,不需要针对主题取色。
  const [edgeFade, setEdgeFade] = useState({ left: false, right: false });
  const updateEdgeFade = useCallback(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdgeFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);
  useEffect(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    updateEdgeFade();
    el.addEventListener('scroll', updateEdgeFade, { passive: true });
    // 页签溢出时把竖向滚轮折成横向滚动。容器是 `scrollbar-hide`（滚动条不可见），
    // 而 Chromium 不会自己把滚轮翻译成横向滚动 —— 不接这一步，真溢出时除了触控板
    // 横滑 / Shift+滚轮就没别的够得着的方式（用户实测：页签被裁一半，看着像"显示不全"）。
    // 只在自己这一侧确实还有余量时接管；已到两端就不 preventDefault，让事件照常
    // 冒给外层（否则会把面板自身的滚动在边界处吃掉）。横向手势 / Shift 组合一律
    // 让给浏览器原生处理。
    const onWheel = (event: WheelEvent) => {
      if (event.shiftKey || event.deltaY === 0 || event.deltaX !== 0) return;
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 0) return;
      const next = el.scrollLeft + event.deltaY;
      if ((event.deltaY < 0 && el.scrollLeft <= 0) || (event.deltaY > 0 && el.scrollLeft >= max)) {
        return;
      }
      el.scrollLeft = next;
      event.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    // jsdom 无 ResizeObserver(仓库同款 guard,见 RolePillDropdown / ReviewTabBody)。
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateEdgeFade) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener('scroll', updateEdgeFade);
      el.removeEventListener('wheel', onWheel);
      ro?.disconnect();
    };
  }, [updateEdgeFade]);
  // tabs 增删改变 scrollWidth,但不触发容器自身 resize —— 单独驱动一次重算。
  useEffect(() => {
    updateEdgeFade();
  }, [tabs, updateEdgeFade]);
  const fadeMaskImage =
    edgeFade.left || edgeFade.right
      ? `linear-gradient(to right, ${
          edgeFade.left ? 'transparent 0, black 24px' : 'black 0'
        }, ${edgeFade.right ? 'black calc(100% - 24px), transparent 100%' : 'black 100%'})`
      : undefined;

  return (
    <div
      data-testid="right-sidebar-tab-strip"
      className={cn(
        'relative flex min-w-0 flex-1 gap-1',
        pillVariant === 'chip' ? 'items-center' : 'items-end',
        className,
      )}
    >
      {/* drag/no-drag 口径:no-drag 只挖在真正可交互的元素上(页签 pill、
          「+」wrapper、▾/窗口控件各自自挖),横滑容器与弹性行不挖 —— 否则容器
          flex-1 占满整行后,「+」右侧的空白拖动区会被整体吃掉,Win TabBar /
          detached 窗口就没法拖了(Codex 同款:整条 drag、按钮挖洞)。 */}
      {/* tabs scroll 容器占满「▾」之后的整行，「+」在它**里面**、弹性行末尾。
          布局口径(照 ZCode 侧栏页签条的形状):
            - scroll 容器 `flex-1` 占满整行：页签槽位从定基准 156px 长起、封顶
              156px，装得下时每个页签都是正常宽、剩余空白留在行尾 ——「+」贴在
              最后一个页签旁边，不会被顶到面板最右端。
            - 「+」必须在横滑容器**里面**：它在外面的兄弟位置时，flex-1 的容器
              会把它顶到最右（试过，用户报了回退）；在里面则贴着末尾页签、随页签
              一起滚（页签溢出时要滚到最右才看得到，ZCode 同款）。dropdown
              portal 到 body(fixed + rAF 跟踪 anchor)，不受容器 overflow/mask 裁剪。
            - 垂直对齐随 pillVariant:flush 用 items-end(pill 底边贴宿主栏底边,
              chrome 风格),chip 用 items-center(与宿主栏其它控件同一中线)。 */}
      {/* 页签总览入口（▾）—— 钉在最左端、横滑容器之外：它是「从一堆页签里挑一个」
          的入口，跟着页签一起滚走就没意义了。空槽时不占位。 */}
      {overview}
      <div
        ref={tabsScrollRef}
        className="min-w-0 flex-1 overflow-x-auto scrollbar-hide"
        style={
          {
            // 这里**不再整体挖 no-drag**（曾经挖过）：容器 flex-1 占满整行后,整体
            // 挖洞会把 detached 窗口标题栏「+」右侧的空白拖动区一起吃掉。app-region
            // 的 drag 覆盖整个子树、只有显式 no-drag 的元素才挖洞 —— 所以挖洞收窄
            // 到真正可交互的元素上（TabPillShell 根节点、「+」wrapper），空白区靠
            // 继承维持 drag。页签间的 4px gap 与行尾空白因此可拖窗,属预期。
            // 保留 scroll padding 作为键盘/触控滚动的浏览器提示;active pill 的
            // 程序滚动只调整本容器 scrollLeft,避免滚动外层 RSB chrome。
            scrollPaddingInline: 16,
            // side-aware 溢出渐变(见上方 edgeFade 注释);无溢出时不设 mask。
            WebkitMaskImage: fadeMaskImage,
            maskImage: fadeMaskImage,
          } as React.CSSProperties
        }
      >
        {/* **一整条弹性行**：RSB 页签与终端页签在这条行里是**同类 flex item**，一起
            分摊宽度、一起收窄。所以两边的分组容器都是 `contents`（不生成盒子），
            页签直接成为这条行的子项 —— 分组只是 DOM 归属（两个排序域、两个 store），
            不该在布局上再切一刀。
            分组各自为政时无法正确分摊：实测（3 个 RSB + 5 个终端）会给出一组
            "RSB 被挤到 0 宽、终端保持自然宽、前者的页签照样画在后者身上"的重叠，
            正是用户截图里那团糊在一起的字。 */}
        <div
          className={cn(
            'flex w-full gap-1',
            pillVariant === 'chip' ? 'items-center' : 'items-end',
          )}
        >
          <SortableList
            items={tabs}
            getId={(tab) => tab.id}
            onReorder={onReorder}
            reducedMotion={reducedMotion}
            // 整个 tab 标题区都可拖,靠 fallbackTolerance 区分普通 click 与拖动;
            // 只有关闭按钮显式 data-no-drag,避免用户想关 tab 时误起拖拽。
            filter="input, textarea, select, a, [data-no-drag]"
            // `contents`：不生成盒子，各槽位直接成为上面那条弹性行的子项（理由见上）。
            className="contents"
            rowClassName={cn('right-sidebar-tab-sortable-row', TAB_SLOT_CLASS)}
            renderItem={(tab) => (
              <TabPill
                tab={tab}
                active={tab.id === activeTabId}
                pillVariant={pillVariant}
                sessionId={sessionId}
                fallbackLabel={t(labelKeyForTabKind(tab.kind))}
                t={t}
                onActivate={() => onActivate(tab.id)}
                onClose={() => onClose(tab.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setContextMenu({ pos: { x: e.clientX, y: e.clientY }, tabId: tab.id });
                }}
                scrollContainerRef={tabsScrollRef}
                closeAriaLabel={t('rightSidebar.tabs.tabCloseAria')}
              />
            )}
          />
          {/* 终端页签组 —— 非空时才占位（没有终端的会话不该多出一段空白）。 */}
          {extraTabs}
          {/* 「+」按钮 wrapper:弹性行末尾、shrink-0。页签少时贴着最后一个页签(行尾空白留在
              它右边)，溢出时随页签一起滚。菜单 portal 到 body,不被容器 overflow/mask
              裁剪;非 modal,点菜单外的控件照常生效。 */}
          <div
            ref={addButtonWrapperRef}
            className={cn('relative flex shrink-0 items-center', addButtonWrapperClassName)}
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            <DropdownMenu open={dropdownOpen} onOpenChange={setDropdownOpen} modal={false}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('rightSidebar.tabs.addAria')}
                  className={cn(
                    'inline-flex h-6 w-6 items-center justify-center rounded-full transition-colors',
                    addButtonClassName,
                    dropdownOpen
                      ? 'bg-[var(--surface-chip)] text-[var(--text-primary)]'
                      : 'text-[var(--titlebar-icon)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <Plus size={13} />
                </button>
              </DropdownMenuTrigger>
              <AddTabDropdown
                open={dropdownOpen}
                anchorRef={addButtonWrapperRef}
                onClose={closeDropdown}
                onSelect={onAdd}
                existingKinds={existingKinds}
                hiddenKinds={hiddenAddKinds}
              />
            </DropdownMenu>
          </div>
        </div>
      </div>

      {/* Tab pill 右键菜单 —— 虚拟 trigger 在右键位置弹 DropdownMenu(跟
          FileTreeView 同款)。"关闭其他" / "关闭所有" 由 Shell 提供 handler。
          只有 tabs > 1 时 "关闭其他" 才有意义,disabled 1 个 tab 场景。 */}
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
        >
          {contextMenu && (
            <>
              <DropdownMenuItem
                onClick={() => {
                  const id = contextMenu.tabId;
                  closeContextMenu();
                  onClose(id);
                }}
              >
                {t('rightSidebar.tabs.contextMenu.close')}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={tabs.length <= 1}
                onClick={() => {
                  if (tabs.length <= 1) return;
                  const id = contextMenu.tabId;
                  closeContextMenu();
                  onCloseOthers?.(id);
                }}
              >
                {t('rightSidebar.tabs.contextMenu.closeOthers')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => {
                  closeContextMenu();
                  onCloseAll?.();
                }}
              >
                {t('rightSidebar.tabs.contextMenu.closeAll')}
              </DropdownMenuItem>
              {onDetachTab && (
                <DropdownMenuItem
                  data-testid="right-sidebar-tab-open-in-window"
                  onClick={() => {
                    const id = contextMenu.tabId;
                    closeContextMenu();
                    onDetachTab(id);
                  }}
                >
                  {t('rightSidebar.tabs.contextMenu.openInWindow')}
                </DropdownMenuItem>
              )}
              {onDetachTab &&
                popoutWindows?.map((option) => (
                  <DropdownMenuItem
                    key={option.windowId}
                    data-testid={`right-sidebar-tab-move-window-${option.windowId}`}
                    onClick={() => {
                      const id = contextMenu.tabId;
                      closeContextMenu();
                      onDetachTab(id, option.windowId);
                    }}
                  >
                    <span className="flex min-w-0 items-center gap-1">
                      <span className="shrink-0">
                        {t('rightSidebar.tabs.contextMenu.moveToWindow')}
                      </span>
                      <span className="truncate">{option.label}</span>
                    </span>
                  </DropdownMenuItem>
                ))}
              {onMergeBackTab && (
                <DropdownMenuItem
                  data-testid="right-sidebar-tab-merge-back"
                  onClick={() => {
                    const id = contextMenu.tabId;
                    closeContextMenu();
                    onMergeBackTab(id);
                  }}
                >
                  {t('rightSidebar.tabWindow.mergeBack')}
                </DropdownMenuItem>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * 页签标题(复用插件的 TabPillTitle;未注册 kind 落到固定文案)。右键菜单「移到窗口：…」
 * 与页签独立窗口的标题栏用它:窗口里第一个 / 当前页签叫什么,窗口就叫什么。
 */
export function TabTitleLabel({ tab, sessionId }: { tab: TabState; sessionId: string | null }) {
  const { t } = useTranslation();
  const plugin = getTabKind(tab.kind);
  const TitleNode = plugin?.TabPillTitle;
  const hydratedState = hydrateTabState(plugin, tab.state);
  return TitleNode ? (
    <TitleNode state={hydratedState} sessionId={sessionId} active={false} t={t} />
  ) : (
    <>{t(labelKeyForTabKind(tab.kind))}</>
  );
}

function TabPill({
  tab,
  active,
  pillVariant,
  sessionId,
  fallbackLabel,
  t,
  onActivate,
  onClose,
  onContextMenu,
  scrollContainerRef,
  closeAriaLabel,
}: {
  tab: TabState;
  active: boolean;
  /** 见 TabStripProps.pillVariant:flush = 贴底三边框 tab,chip = 居中四边框 chip。 */
  pillVariant: 'flush' | 'chip';
  sessionId: string | null;
  fallbackLabel: string;
  t: TFunction;
  onActivate: () => void;
  onClose: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  closeAriaLabel: string;
}) {
  const plugin = getTabKind(tab.kind);
  const FallbackIcon = iconForTabKind(tab.kind);
  const TitleNode = plugin?.TabPillTitle;
  const IconNode = plugin?.TabPillIcon;
  // raw tab.state 可能是 null(Phase 2 旧 tab 没 hydrate)或旧 schema —— 必须先
  // 规范化再喂给 plugin 的 Title/Icon,否则 plugin 内 `state.xxx` 直接 NPE。
  // 走 store 持久化时是 raw,展示前由 hydrateTabState 兜底 / 校正。
  const hydratedState = hydrateTabState(plugin, tab.state);
  // active 变成 true 时(用户点了该 tab 或加新 tab 自动 active 它)滚到本容器视口里。
  // 只调整 tabs 横向滚动容器,避免浏览器把右栏外层 chrome 一起滚动。
  const pillRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active) return;
    scrollTabIntoContainerView(scrollContainerRef.current, pillRef.current);
  }, [active, scrollContainerRef]);
  return (
    <TabPillShell
      pillRef={pillRef}
      active={active}
      pillVariant={pillVariant}
      // 宽度交给外层槽位（SortableList 的 rowClassName）：pill 填满它、不再自己
      // 定宽（基类的 `w-auto max-w-36` 在这里被覆盖）。这样"页签该多宽"只有一处
      // 判据，弹性槽位一改，pill 跟着走。
      className="w-full min-w-0 max-w-none"
      icon={
        IconNode ? (
          <IconNode state={hydratedState} sessionId={sessionId} active={active} />
        ) : (
          <FallbackIcon size={13} />
        )
      }
      title={TitleNode ? <TitleNode state={hydratedState} sessionId={sessionId} active={active} t={t} /> : fallbackLabel}
      onActivate={onActivate}
      onClose={onClose}
      onContextMenu={onContextMenu}
      closeAriaLabel={closeAriaLabel}
      closeVisibility={pillVariant === 'flush' ? 'hover' : 'always'}
      middleClickCloses
    />
  );
}

export interface TabPillShellProps {
  active: boolean;
  /**
   * 见 TabStripProps.pillVariant。终端页签组按宿主传同一个值,这样同一行里的
   * 两类页签圆角 / 底对齐完全一致(这是「页签和终端同级」的字面要求)。
   */
  pillVariant?: 'flush' | 'chip';
  icon: React.ReactNode;
  title: React.ReactNode;
  /** 标题完整文本,落到 `title` 属性 —— 标题被裁短时鼠标悬停仍能看全。 */
  titleText?: string;
  onActivate: () => void;
  onClose: () => void;
  closeAriaLabel: string;
  onContextMenu?: (e: React.MouseEvent) => void;
  /** 中键(滚轮键)关闭 —— 浏览器等多 tab 应用的通用习惯。 */
  middleClickCloses?: boolean;
  /**
   * × 的显形方式:'hover' = 划过才出现(ZCode 终端页签的样子);
   * 'always' = 常驻。RSB 的 flush 页签用 hover、chip 用 always(见原注释)。
   *
   * 两种都是**绝对定位**、不占布局宽度:它跟着标题右端那一小段走,而不是把标题往左挤。
   * 显形由 opacity 控,隐藏时必须同时 pointer-events-none,否则一枚看不见的 × 仍然
   * 可点(尤其现在它盖在标题上,误点范围就落在文字里)。
   */
  closeVisibility?: 'hover' | 'always';
  /** pill 本体的额外类 —— 终端页签用它做「按条数均分、越多人越窄」。 */
  className?: string;
  /** 标题之后、× 之前的内容(终端页签用它显示退出码)。 */
  trailing?: React.ReactNode;
  pillRef?: React.Ref<HTMLDivElement>;
  /** pill 本体的 inline style —— 终端页签用它按条数收窄宽度。 */
  style?: React.CSSProperties;
}

/**
 * 一个页签 pill 的外观 —— RSB 页签与工作区终端页签**共用同一份**。
 *
 * 抽出来的动因:终端页签上提到顶层条之后,两类页签并排在同一行,任何一方单独
 * 改样式都会立刻显出不一致(圆角、字号、底对齐、× 的显形方式)。共用一份以后
 * "同级"是结构上的事实,不靠两处手工对齐维持。
 */
export function TabPillShell({
  active,
  pillVariant = 'flush',
  icon,
  title,
  titleText,
  onActivate,
  onClose,
  closeAriaLabel,
  onContextMenu,
  middleClickCloses = false,
  closeVisibility = 'hover',
  className,
  trailing,
  pillRef,
  style,
}: TabPillShellProps) {
  return (
    <div
      ref={pillRef}
      style={style}
      // 与页签总览同一口径的选中标记(见 TabOverview 的 data-active):两处都表示
      // "用户正看着这一个",样式之外也给测试一个可观察的判据。
      data-active={active ? '' : undefined}
      onContextMenu={onContextMenu}
      // auxclick 对所有非主键(中/右键)都会触发,这里只认中键(button === 1);
      // 右键走 onContextMenu 弹菜单,两者互不干扰。
      onAuxClick={
        middleClickCloses
          ? (e) => {
              if (e.button !== 1) return;
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }
          : undefined
      }
      // 抑制 Chromium 在 overflow-x 滚动容器内中键按下触发的 autoscroll(平移光标):
      // 必须在 mousedown 阶段 preventDefault,不影响随后 auxclick 的派发。
      onMouseDown={
        middleClickCloses
          ? (e) => {
              if (e.button === 1) e.preventDefault();
            }
          : undefined
      }
      className={cn(
        // 这里只是**缺省**形状（内容宽、上限 9rem、不缩），只兜"没有宿主给宽度"的
        // 场景。进任何页签行的页签都会被 className 覆盖掉定宽那几条：RSB 传
        // `w-full min-w-0 max-w-none`（宽度归外层槽位），终端两端宿主都传
        // TAB_SLOT_CLASS —— 宽度一律由槽位规则说了算，不存在"内容宽"的页签。
        //
        // 内边距 / 间距照 ZCode 的 `px-1.5 pr-2 gap-1`（左 6 / 右 8 / 间距 4）。页签最窄
        // 只到 60px，每 1px 都直接决定还剩几个字能显示：原来 px-2.5 + gap-1.5 光固定开销
        // 就 32px，加上常驻占位的 ×（16px）正好把 60px 吃光，页签一挤就只剩一个图标。
        // 页签是可交互元素,必须自己挖 no-drag:宿主条(TabBar 根 / detached 标题栏)
        // 是 app-region drag,横滑容器不再整体挖洞(见 TabStrip 的滚动容器注释),
        // 不挖则点页签会变成拖窗口。
        '[-webkit-app-region:no-drag] group relative flex h-[30px] w-auto max-w-36 shrink-0 items-center gap-1 pl-1.5 pr-2 text-12 transition-colors',
        pillVariant === 'chip' ? 'rounded-lg' : 'rounded-t-lg',
        active
          ? cn(
              'border-[var(--border-default)] bg-[var(--surface)] font-medium text-[var(--text-primary)]',
              // flush 只画三边(底边由宿主栏 border-b 补齐,视觉上与内容区相连);
              // chip 悬浮居中,画完整四边框。
              pillVariant === 'chip' ? 'border' : 'border-l border-r border-t',
            )
          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
        className,
      )}
    >
      <button
        type="button"
        onClick={onActivate}
        title={titleText}
        // 裁切与渐隐都收在**这一层**（ZCode 同款：`flex min-w-0 flex-1 items-center
        // overflow-hidden whitespace-nowrap` + 右缘 mask）。挂在标题自己身上是错的
        // ——标题盒子只到文字末尾，而 × 是绝对定位浮在 pill 右端的，两者正好叠在
        // 一起；而且"标题没溢出就不上遮罩"会让 × 直接压在字上。
        // 挂在这一层以后：渐隐区永远贴着内容区右缘（也就是 × 所在的位置），文字
        // 必然在 × 前面淡出，× 落在干净的空白里。
        //
        // `--tab-fade-offset` 也必须挂**这一层**（不是 pill）：Tailwind 的 `group-hover:`
        // 编译成 `.group:hover .group-hover\:…`，是个**后代**选择器 —— 挂在带 `group`
        // 的 pill 自己身上永远匹配不到，hover 时变量不生效、渐隐区也就不给 × 让位，
        // × 照样压在字上。ZCode 正是把这组变量放在内容这一层。
        className={cn(
          'flex min-w-0 flex-1 items-center gap-1 overflow-hidden whitespace-nowrap',
          closeVisibility === 'always'
            ? '[--tab-fade-offset:1.25rem]'
            : '[--tab-fade-offset:0px] group-hover:[--tab-fade-offset:1.25rem] group-focus-within:[--tab-fade-offset:1.25rem]',
        )}
        style={TITLE_FADE_STYLE}
        data-title-fade=""
      >
        <span
          className={cn(
            'shrink-0',
            active ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]',
          )}
        >
          {icon}
        </span>
        {/* 标题不缩、按自然宽排，超出的部分交给上面那层裁 + 渐隐（ZCode 是
            `shrink-0 whitespace-nowrap`）。缩窄这条路会让标题在 hover 时重排。 */}
        <span className="shrink-0">{title}</span>
      </button>
      {trailing}
      <button
        type="button"
        data-no-drag
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        aria-label={closeAriaLabel}
        className={cn(
          // 绝对定位贴在 pill 右端、垂直居中：不参与布局，标题因此能一路铺到右内边距。
          'absolute top-1/2 right-2 inline-flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-opacity hover:text-[var(--text-primary)]',
          closeVisibility === 'hover' &&
            'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100',
        )}
      >
        <X size={10} />
      </button>
    </div>
  );
}

/**
 * 内容区右缘渐隐(ZCode 同款)。用 mask-image 而不是叠色块:透出的是宿主栏
 * 自己的背景,亮/暗/任意主题天然正确,不需要针对主题取色。走 inline style 而非
 * Tailwind 任意值类 —— 值里带逗号与 calc(),写在类名里要转义且不可读。
 *
 * 渐隐起点留出 `--tab-fade-offset`(由 pill 按 hover / 常驻 × 设定):× 是绝对定位
 * 浮在 pill 右端的,让位只能靠把那一小段压透明,不能靠缩窄内容 —— 后者会让文字重排。
 * 常驻 ×(chip 变体)的 offset 固定 1.25rem,所以末字本来就活在渐隐区里 —— 与 ZCode
 * 一致(它的常驻 × 也是 `[--tab-fade-offset:1.25rem]`)。
 */
const TITLE_FADE_STYLE: React.CSSProperties = {
  WebkitMaskImage:
    'linear-gradient(to right, black calc(100% - var(--tab-fade-offset, 0px) - 0.5rem), transparent calc(100% - var(--tab-fade-offset, 0px)))',
  maskImage:
    'linear-gradient(to right, black calc(100% - var(--tab-fade-offset, 0px) - 0.5rem), transparent calc(100% - var(--tab-fade-offset, 0px)))',
};
