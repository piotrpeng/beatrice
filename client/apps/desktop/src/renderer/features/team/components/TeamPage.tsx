/**
 * Team 页面骨架：46px 标题行（窗口拖拽区）+ 内容区 + 可选右侧栏。
 *
 *   <TeamPage title={issue.title} actions={<Button/>} aside={<IssueProperties issue={issue} />}>
 *     ...正文
 *   </TeamPage>
 *
 * `aside` 给了就在右侧放一个固定宽度、可滚动的属性面板（任务详情的属性栏就用它）。
 * 属性栏右侧常驻 12px 滚动条槽（scrollbar-gutter: stable，与全局滚动条等宽）充当右内边距，`aside` 内容只给左内边距（pl-3）；
 * 这样内容超出栏高、出现滚动条时内容宽度不变，展开 / 折叠分区不会让整栏内容左右挪动。
 * 列表页传 `headerVariant="list"` 时页头照 Solo 自动化页：68px 高、大标题 + 可选图标与灰色计数。
 * 页面宽度不到 ASIDE_WIDE_PAGE 时属性栏收窄（默认 240px）；不到 ASIDE_MIN_PAGE 时收起，标题行右侧给一个「属性」开关，
 * 打开后浮在正文右侧，正文盖一层遮罩，点遮罩收回。收件箱这种「列表 + 详情」在常见窗口宽度下也能直接看到属性和执行日志。
 * 属性栏没打开时 `asideBadge` 在「属性」开关上标红点（栏里有出错的东西）；`asideOpenRequest` 每变一次就把属性栏打开。
 * 页面右边还停靠着别的栏（任务页「私聊」）时传 `windowInset={false}`：标题行右缘不在窗口按钮底下，不用给它让位。
 * `asideResizeKey` 给了，常驻的属性栏左缘可拖宽（照 Multica 任务详情 260~420，正文至少留一半），宽度按这个键记在本机，双击拖柄回到默认；
 * 没拖过（或双击还原）时仍按页面宽度 320 / 收窄。`overlay` 浮在正文滚动区上（不随正文滚动，如查找条、讨论小地图），`scrollRef` 拿到正文滚动区。
 * `pinned` 放在标题行下面、正文滚动区上面，不随正文滚动（数字员工详情的头部和页签）；右侧同样留滚动条槽，和正文右缘对齐。
 * 有属性栏时 Ctrl/⌘/ 开关它（同「属性」开关）。常驻的属性栏开合有 220ms 宽度过渡（照 Multica AnimatedRightSidebar）：外层变宽变窄，里层定宽只被裁切、淡出，不重排；
 * 只有点开关 / 快捷键的那一下才过渡，拖宽、改窗口大小时不过渡；减弱动效时当场完成。
 * `refreshing`：有数据、正在后台重取时标题图标换成转圈（照 Multica RefreshablePageIcon）：持续 300ms 才换，快的重取不闪；首次加载画骨架，不要传 true。
 * `embedded`：页面嵌在浮层里（任务的侧边预览），标题行不当窗口拖拽区、不给窗口按钮和收起的导航让位。
 */
import { PanelRight, type LucideIcon } from 'lucide-react';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';

import { AwbOfflineBanner } from '@/components/layout/AwbOfflineBanner';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Spinner } from '@/components/ui/spinner';
import { useHorizontalResize } from '@/hooks/useHorizontalResize';
import { cn } from '@/lib/utils';

import { useTeamShortcut } from '../useTeamShortcut';

const ASIDE_WIDE_PAGE = 1000;
const ASIDE_MIN_PAGE = 760;
const ASIDE_WIDTH = 320;

const AsideDockedContext = createContext(true);

const ICON_CLASS = 'shrink-0 text-[var(--settings-section-desc)]';
const REFRESH_ICON_DELAY = 300;

/** 标题图标：refreshing 持续满 300ms 才换成转圈，占位不变；每次刷新重新挂一份计时，刷新完（或没满 300ms）直接是原图标 */
function PageIcon({ icon: Icon, refreshing }: { icon: LucideIcon; refreshing: boolean }) {
  return refreshing ? <PendingPageIcon icon={Icon} /> : <Icon size={18} strokeWidth={1.75} className={ICON_CLASS} />;
}

function PendingPageIcon({ icon: Icon }: { icon: LucideIcon }) {
  const { t } = useTranslation('team');
  const [spin, setSpin] = useState(false);
  useEffect(() => {
    const h = setTimeout(() => setSpin(true), REFRESH_ICON_DELAY);
    return () => clearTimeout(h);
  }, []);
  return spin ? (
    <Spinner size={18} strokeWidth={1.75} aria-label={t('state.loading')} role="status" className={ICON_CLASS} />
  ) : (
    <Icon size={18} strokeWidth={1.75} className={ICON_CLASS} />
  );
}

/** 属性栏收起（没常驻在右侧）时才渲染 children，比如任务详情标题下的紧凑属性条 */
export function WhenAsideHidden({ children }: { children: ReactNode }) {
  return useContext(AsideDockedContext) ? null : <>{children}</>;
}

export function TeamPage({
  title,
  afterTitle,
  icon: Icon,
  headerVariant = 'detail',
  count,
  refreshing = false,
  actions,
  collapsedAsideActions,
  aside,
  floatingAside,
  asideCollapseKey,
  asideMinPage = ASIDE_MIN_PAGE,
  asideWidePage = ASIDE_WIDE_PAGE,
  asideNarrowWidth = 240,
  asideBadge = false,
  asideOpenRequest,
  windowInset = true,
  embedded = false,
  asideResizeKey,
  overlay,
  pinned,
  scrollRef,
  children,
}: {
  title: ReactNode;
  afterTitle?: ReactNode;
  icon?: LucideIcon;
  /** 列表页使用大页头；详情页使用紧凑页头，与是否显示图标无关。 */
  headerVariant?: 'list' | 'detail';
  count?: ReactNode;
  /** 有数据、正在后台重取：标题图标 300ms 后换成转圈（只对 icon 页头有效） */
  refreshing?: boolean;
  actions?: ReactNode;
  collapsedAsideActions?: ReactNode;
  aside?: ReactNode;
  /** 窄窗口保留在浮层的内容，正文可以同时承载其余信息。 */
  floatingAside?: ReactNode;
  /** 给了就在宽窗口也常驻「属性」开关，手动收起的状态按这个键记在本机 */
  asideCollapseKey?: string;
  /** 页面宽度不到它时属性栏收进标题行的「属性」开关；正文本身要宽（如看板）的页面调大 */
  asideMinPage?: number;
  /** 页面宽度到它时属性栏 320px，不到时收窄成 asideNarrowWidth */
  asideWidePage?: number;
  asideNarrowWidth?: number;
  /** 属性栏没打开时在「属性」开关上标红点，提示栏里有要看的问题（如项目资源拉取失败） */
  asideBadge?: boolean;
  /** 每变一次（非 0）就打开属性栏：放得下就常驻（并记住），放不下就浮出来 */
  asideOpenRequest?: number;
  /** Windows 上标题行右侧给窗口按钮让位；右边另有停靠栏时关掉 */
  windowInset?: boolean;
  /** 嵌在浮层里：标题行不拖窗口、不让位 */
  embedded?: boolean;
  /** 给了就能拖宽常驻的属性栏，宽度按这个键记在本机 */
  asideResizeKey?: string;
  /** 浮在正文滚动区上、不随它滚动的东西（自己用 absolute 定位） */
  overlay?: ReactNode;
  /** 正文滚动区上面、不随它滚动的一块（页头、页签） */
  pinned?: ReactNode;
  scrollRef?: Ref<HTMLDivElement>;
  children?: ReactNode;
}) {
  // Windows 的 min/max/close 浮在右上角（TeamLayout），标题行给它让位。
  const isMac = window.electronAPI?.platform === 'darwin';
  const listHeader = headerVariant === 'list';
  const { t } = useTranslation('team');
  const rootRef = useRef<HTMLDivElement>(null);
  const [pageWidth, setPageWidth] = useState(Number.POSITIVE_INFINITY);
  const [asideOpen, setAsideOpen] = useState(false);
  const hasAside = Boolean(aside);
  useEffect(() => {
    const el = rootRef.current;
    if (!hasAside || !el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setPageWidth(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasAside]);
  const readHidden = (key: string | undefined) => {
    try {
      return Boolean(key) && localStorage.getItem(key!) === '1';
    } catch {
      return false;
    }
  };
  const [hidden, setHidden] = useState(() => readHidden(asideCollapseKey));
  // 页面先以加载态挂上（还没给 asideCollapseKey），数据到了才给 key：key 变了就重读一次存的开合
  const [hiddenKey, setHiddenKey] = useState(asideCollapseKey);
  if (hiddenKey !== asideCollapseKey) {
    setHiddenKey(asideCollapseKey);
    setHidden(readHidden(asideCollapseKey));
  }
  const fits = Boolean(aside) && pageWidth >= asideMinPage;
  const docked = fits && !hidden;
  // 开合过渡：外层 transition-[width] 只在开关那一下的 320ms 内挂上（拖宽、改窗口大小要跟手，不能带过渡）；
  // 关上时内容留到宽度收完才卸，免得收到一半内容先没了。没有过渡（减弱动效、没挂样式）就当场卸
  const [motion, setMotion] = useState(false);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const beginMotion = () => {
    if (!fits) return;
    setMotion(true);
    clearTimeout(settle.current);
    settle.current = setTimeout(() => setMotion(false), 320);
  };
  useEffect(() => () => clearTimeout(settle.current), []);
  // 用 Ctrl/⌘/ 收起的（没有 asideCollapseKey 的页面）也给开关，好点回来
  const showToggle = Boolean(aside) && (!fits || Boolean(asideCollapseKey) || hidden);
  const toggleAside = () => {
    if (!fits) return setAsideOpen((v) => !v);
    beginMotion();
    setHidden((v) => {
      try {
        if (asideCollapseKey) localStorage.setItem(asideCollapseKey, v ? '0' : '1');
      } catch {
        /* 存不了就只在本次生效 */
      }
      return !v;
    });
  };
  // Ctrl/⌘/ 开关右侧栏（照 Multica toggleRightSidebar，可在「应用设置 → 键盘快捷键」改）
  useTeamShortcut('team-toggle-right-sidebar', aside ? toggleAside : null);
  useEffect(() => {
    if (!asideOpenRequest) return;
    if (!fits) return setAsideOpen(true);
    beginMotion();
    setHidden(false);
    try {
      if (asideCollapseKey) localStorage.setItem(asideCollapseKey, '0');
    } catch {
      /* 存不了就只在本次生效 */
    }
  }, [asideOpenRequest]); // eslint-disable-line react-hooks/exhaustive-deps
  const asideShown = fits ? docked : asideOpen;
  const [mounted, setMounted] = useState(docked);
  if (docked && !mounted) setMounted(true);
  const dockRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (docked || !mounted) return;
    const duration = dockRef.current ? parseFloat(getComputedStyle(dockRef.current).transitionDuration) : 0;
    if (!(duration > 0)) setMounted(false);
  }, [docked, mounted]);
  useEffect(() => {
    if (!docked && !motion) setMounted(false);
  }, [docked, motion]);
  const resize = useHorizontalResize({
    storageKey: asideResizeKey ?? 'team.asideWidth',
    defaultWidth: ASIDE_WIDTH,
    minWidth: 260,
    maxWidth: 420,
    invert: true,
  });
  // 拖过（宽度不是默认值）就按拖的宽度，但正文至少留一半；没拖过按页面宽度 320 / 收窄
  const dragged = Boolean(asideResizeKey) && (resize.isDragging || resize.width !== ASIDE_WIDTH);
  const asideWidth = dragged
    ? Math.min(resize.width, pageWidth / 2)
    : pageWidth >= asideWidePage
      ? ASIDE_WIDTH
      : asideNarrowWidth;
  // 没拖过时显示的是按页面宽度算的 320 / 收窄宽度，拖动要从眼前这个宽度起算，不能先跳回默认值
  const startAsideDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button === 0 && asideWidth !== resize.width) resize.setWidth(asideWidth);
    resize.handleDragStart(e);
  };
  return (
    // 标题行横跨正文和属性栏（照 Multica），属性栏从标题行下面开始，不再顶到窗口按钮旁
    <div ref={rootRef} className="flex h-full min-w-0 flex-1 flex-col">
      {/* 列表页头照 Solo：Windows 上窗口按钮单独一行标题栏，页头在它下面（mac 由页头自己承担拖拽） */}
      {listHeader && !isMac && <div className="h-[46px] shrink-0" style={WINDOW_DRAG_STYLE} />}
      <header
        className={cn(
          // 导航收起时左上角的侧栏 / 菜单按钮浮在这里，--team-chrome-inset 由 TeamLayout 给出让位宽度。
          'flex shrink-0 items-center border-b',
          listHeader
            ? cn('min-h-[68px] gap-3 border-[var(--cmd-palette-border)] py-4 pr-6', isMac ? 'pl-[calc(1.5rem+var(--team-chrome-inset,0px))]' : 'pl-6')
            : cn('h-[46px] gap-2 border-[var(--border-default)] pr-4', embedded ? 'pl-2' : 'pl-[calc(1rem+var(--team-chrome-inset,0px))]'),
          !isMac && !listHeader && windowInset && !embedded && 'pr-40',
        )}
        style={embedded ? undefined : WINDOW_DRAG_STYLE}
      >
        {listHeader ? (
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {Icon && <PageIcon icon={Icon} refreshing={refreshing} />}
            <div className="flex min-w-0 items-baseline gap-2.5">
              <h1 className="truncate text-lg font-medium leading-none text-[var(--msg-assistant-text)]">{title}</h1>
              {count != null && (
                <span className="shrink-0 text-xs leading-none text-[var(--cmd-palette-item-meta)]">{count}</span>
              )}
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2 self-stretch">
            <h1 className={cn("min-w-0 truncate text-sm font-medium", afterTitle ? "max-w-[45%]" : "flex-1")}>{title}</h1>
            {afterTitle}
          </div>
        )}
        {(actions || showToggle) && (
          <div className="flex shrink-0 items-center gap-1" style={WINDOW_NO_DRAG_STYLE}>
            {!asideShown && aside && collapsedAsideActions}
            {actions}
            {showToggle && (
              <button
                type="button"
                aria-pressed={asideShown}
                onClick={toggleAside}
                className={cn(
                  'relative flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                  asideShown && 'bg-[var(--surface-hover)] text-foreground',
                )}
              >
                <PanelRight size={14} strokeWidth={1.8} />
                {t('settings.properties')}
                {asideBadge && !asideShown && (
                  <span
                    aria-hidden
                    data-testid="aside-badge"
                    className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--error-fg)]"
                  />
                )}
              </button>
            )}
          </div>
        )}
      </header>
      {/* 连不上 Server 的提示条，和 Solo 一样在标题行下面；嵌在浮层里的不重复显示 */}
      {!embedded && <AwbOfflineBanner />}
      {/* 页面进场（DESIGN §14.4）：标题行不动，正文淡入上浮 4px；嵌在预览里的不重复播 */}
      <div className={cn('relative flex min-h-0 flex-1', !embedded && 'team-enter', resize.isDragging && 'cursor-col-resize select-none')}>
        <AsideDockedContext.Provider value={!aside || docked}>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col" inert={Boolean(floatingAside && !fits && asideOpen)}>
            {pinned && <div className="shrink-0 overflow-hidden [scrollbar-gutter:stable]">{pinned}</div>}
            <div className="relative flex min-h-0 min-w-0 flex-1">
              <div ref={scrollRef} className="min-h-0 min-w-0 flex-1 overflow-auto [scrollbar-gutter:stable]" data-team-page-body>
                {children}
              </div>
              {overlay}
            </div>
          </div>
        </AsideDockedContext.Provider>
        {aside && !fits && asideOpen && (
          <div
            aria-hidden
            data-testid="aside-scrim"
            className="modal-scrim absolute inset-0 z-10"
            onClick={() => setAsideOpen(false)}
          />
        )}
        {aside && !fits && asideOpen && (
          <aside className="absolute inset-y-0 right-0 z-20 flex w-[320px] flex-col overflow-auto border-l [scrollbar-gutter:stable] border-[var(--border-default)] bg-[var(--surface)] shadow-lg">
            {floatingAside ?? aside}
          </aside>
        )}
        {aside && fits && (
          <div
            ref={dockRef}
            data-testid="aside-dock"
            inert={!docked}
            className={cn(
              'relative flex shrink-0 overflow-hidden',
              motion && !resize.isDragging && 'transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)]',
            )}
            style={{ width: docked ? asideWidth : 0 }}
            onTransitionEnd={(e) => {
              if (!docked && e.target === e.currentTarget && e.propertyName === 'width') setMounted(false);
            }}
          >
            {(docked || mounted) && (
              <div
                className={cn(
                  'relative flex shrink-0 transition-opacity',
                  docked ? 'opacity-100' : 'pointer-events-none opacity-0',
                )}
                style={{ width: asideWidth }}
              >
                {docked && asideResizeKey && (
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={t('settings.resizeAside')}
                    data-testid="aside-resize"
                    className="group/handle absolute left-0 top-0 z-10 h-full w-[4px] cursor-col-resize"
                    onPointerDown={startAsideDrag}
                    onDoubleClick={resize.resetWidth}
                  >
                    <div className="h-full w-px bg-transparent transition-colors group-hover/handle:bg-[var(--settings-section-desc)]" />
                  </div>
                )}
                {/* relative：右栏自己做滚动区，里面的绝对定位内容（执行日志的状态标签等）以它为包含块，不溢出到外面撑高整页（参考 Multica #9361） */}
                <aside className="relative flex flex-col overflow-auto border-l [scrollbar-gutter:stable] border-[var(--border-default)]" style={{ width: asideWidth }}>
                  {aside}
                </aside>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
