/**
 * 页签总览（页签行最左端那个 ▾）—— 列出当前所有页签，供快速跳转与关闭。
 *
 * 页签一多就只剩几个字宽、认不出谁是谁；这条浮层是页签条之外的第二条入口
 * （对齐 ZCode 的「搜索标签页」）。**列全部页签**，不是只有某一种：右栏里 RSB 页签
 * 与终端页签并排在同一行，总览只列其中一半会让用户以为另一半不存在。
 *
 * 位置在最左端、且**在横滑容器之外**：页签横向滚动时它不该跟着滚走 —— 它是
 * 「从一堆页签里挑一个」的入口，本身不能被滚出视野（ZCode 同款布局：
 * `[▾] [tabs 可横滑] [+]`）。
 *
 * 本组件是哑的：调用方把两类页签都摊平成 `TabOverviewItem[]` 传进来，怎么激活、
 * 怎么关闭由各自的 store 决定。本组件不认 RSB / 终端的区别。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Search, X } from 'lucide-react';

import { cn } from '@/lib/utils';

const DROPDOWN_WIDTH = 260;
const VIEWPORT_PADDING = 8;
const ANCHOR_GAP = 4;

export interface TabOverviewItem {
  id: string;
  /** 行首图标（调用方给，本组件不认 kind）。 */
  icon: React.ReactNode;
  /**
   * 行上显示的名字。**节点而不是字符串** —— RSB 页签的名字由各 plugin 的
   * `TabPillTitle` 现算（文件页签显示的是打开的那个文件名，不是「文件浏览器」），
   * 传字符串就得在这里重算一遍，两处迟早不一致。
   */
  title: React.ReactNode;
  /**
   * 搜索用纯文本。只有各 plugin 自己知道怎么把名字算成字符串，所以由调用方一并
   * 给出 —— 不拿 `title` 反推（那是节点，抽不出可靠文本）。
   */
  searchText: string;
  /** 是不是当前正在看的那一个（高亮那一行）。 */
  active: boolean;
  /**
   * 打开时刻（epoch ms）。没有就传 null —— **不要为了填满这一列而编一个时间**，
   * RSB 页签的持久化行里就没有这个字段。
   */
  openedAt: number | null;
  onActivate: () => void;
  onClose: () => void;
}

interface Props {
  items: TabOverviewItem[];
  /* 触发按钮的尺寸与配色固定（见渲染处注释）—— 宿主的页签行高度在两处都一致，
     没有需要调用方覆盖的余地，所以不留 prop。 */
}

export function SidebarTabOverview({ items }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  // 关闭时清掉搜索词 —— 下次打开应该是全量列表，而不是接着上次的过滤（用户多半
  // 是在找另一个页签）。
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  // 定位：portal 到 body，按锚点 rect 摆位。与 AddTabDropdown 同一套（面板窄于
  // 下拉宽度时留在面板内会被 Shell 的 overflow-hidden 裁掉左圆角）。
  useLayoutEffect(() => {
    if (!open) return;
    let raf = 0;
    const track = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setOpen(false);
        return;
      }
      const alignRight = window.innerWidth - rect.left < DROPDOWN_WIDTH + VIEWPORT_PADDING;
      const raw = alignRight ? rect.right - DROPDOWN_WIDTH : rect.left;
      const maxLeft = window.innerWidth - DROPDOWN_WIDTH - VIEWPORT_PADDING;
      const left = Math.max(VIEWPORT_PADDING, Math.min(raw, maxLeft));
      const top = rect.bottom + ANCHOR_GAP;
      setPos((prev) => (prev && prev.top === top && prev.left === left ? prev : { top, left }));
      raf = requestAnimationFrame(track);
    };
    track();
    return () => cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => item.searchText.toLowerCase().includes(q));
  }, [items, query]);

  return (
    <>
      {/* 触发按钮与页签**同高**（30px = `TabPillShell` 的 pill 高，ZCode 的 `icon-md`
          与 pill 也都是 28px）：这一行的垂直对齐随宿主变（右栏 flush 用 items-end
          贴底、chip 用 items-center 居中），同高的两个块在哪种对齐下都齐平，不必猜
          宿主用的是哪一种。上面那个 wrapper 因此**不能设 h-full** —— 那会让按钮撑满
          整行高度、在 items-end 的行里与页签错开半个按钮。 */}
      <div ref={anchorRef} className="flex shrink-0 items-center">
        <button
          type="button"
          aria-label={t('rightSidebar.tabs.overview.aria')}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={t('rightSidebar.tabs.overview.aria')}
          onClick={() => setOpen((v) => !v)}
          className={cn(
            'inline-flex h-[30px] w-7 shrink-0 items-center justify-center rounded-md transition-colors',
            open
              ? 'bg-[var(--surface)] text-[var(--text-primary)]'
              : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <ChevronDown size={13} />
        </button>
      </div>
      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            data-testid="sidebar-tab-overview"
            data-rsb-territory=""
            className="fixed z-50 flex max-h-[60vh] w-[260px] flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 outline-none"
            style={{
              boxShadow: 'var(--shadow-menu)',
              top: pos?.top ?? 0,
              left: pos?.left ?? 0,
              visibility: pos ? 'visible' : 'hidden',
            }}
          >
            <div className="flex items-center gap-1.5 rounded-lg bg-[var(--surface-hover)] px-2 py-1">
              <Search size={12} className="shrink-0 text-[var(--text-tertiary)]" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('rightSidebar.tabs.overview.searchPlaceholder')}
                className="min-w-0 flex-1 bg-transparent text-12 text-[var(--text-primary)] outline-none placeholder:text-[var(--text-placeholder)]"
              />
            </div>
            <div className="px-2.5 pt-2 pb-1 text-10 font-medium text-[var(--text-tertiary)]">
              {t('rightSidebar.tabs.overview.openTabs')}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {filtered.length === 0 ? (
                <div className="px-2.5 py-3 text-12 text-[var(--text-tertiary)]">
                  {t('rightSidebar.tabs.overview.noTabsFound')}
                </div>
              ) : (
                filtered.map((item) => (
                  <Row
                    key={item.id}
                    item={item}
                    onActivate={() => {
                      item.onActivate();
                      setOpen(false);
                    }}
                    closeLabel={t('rightSidebar.tabs.overview.closeTab', {
                      title: item.searchText,
                    })}
                  />
                ))
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function Row({
  item,
  onActivate,
  closeLabel,
}: {
  item: TabOverviewItem;
  onActivate: () => void;
  closeLabel: string;
}) {
  return (
    <div
      data-testid="sidebar-tab-overview-row"
      data-active={item.active ? '' : undefined}
      className={cn(
        'group flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-13',
        item.active ? 'bg-[var(--surface-hover)]' : 'hover:bg-[var(--surface-hover)]',
      )}
    >
      <button
        type="button"
        onClick={onActivate}
        className="flex min-w-0 flex-1 items-center gap-2 text-left text-[var(--text-primary)]"
      >
        <span className="flex size-4 shrink-0 items-center justify-center text-[var(--text-tertiary)]">
          {item.icon}
        </span>
        <span className="min-w-0 flex-1 truncate">{item.title}</span>
        {item.openedAt !== null && (
          <span className="shrink-0 text-11 text-[var(--text-tertiary)]">
            <OpenedAgo at={item.openedAt} />
          </span>
        )}
      </button>
      <button
        type="button"
        aria-label={closeLabel}
        title={closeLabel}
        onClick={(e) => {
          e.stopPropagation();
          item.onClose();
        }}
        className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] opacity-0 transition-opacity hover:text-[var(--text-primary)] group-hover:opacity-100"
      >
        <X size={10} />
      </button>
    </div>
  );
}

/**
 * 「刚刚 / N 分钟前 / N 小时前」—— 打开时长。
 *
 * 每分钟自算一次（不订阅时钟，只在渲染时取当前时间并起一个分钟级刷新）：这个浮层
 * 的寿命通常是几秒，分钟粒度足够，值也只在打开期间变化。
 */
function OpenedAgo({ at }: { at: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return <>{t('rightSidebar.terminal.openedJustNow')}</>;
  if (minutes < 60) return <>{t('rightSidebar.terminal.openedMinutesAgo', { count: minutes })}</>;
  return <>{t('rightSidebar.terminal.openedHoursAgo', { count: Math.floor(minutes / 60) })}</>;
}
