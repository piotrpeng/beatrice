/**
 * 任务侧边预览（照 Multica issue-peek + peek-context）：在任务列表 / 看板 / 表格 / 泳道 / 甘特（任务页、我的任务、项目详情、
 * 数字员工「工作」页签共用的 IssuesView）里，Shift+点击任务、或鼠标停在任务上按空格，任务详情浮在视图右侧，不离开当前视图就能改属性、写评论。
 * - 「打开任务方式」偏好（设置 → 个人 → 偏好设置，存本机）：详情页 / 悬浮预览。普通点击打开选中的那种，Shift+点击打开另一种
 * - Esc 关；J / K 或 ↑ / ↓ 换到视图里上一条 / 下一条，H / L 或 ← / → 换到看板左右列同一行；最近一次点在面板里时方向键留给面板滚动
 * - 视图顺序直接按页面上的任务元素（`data-issue-id`）排：看板每列（`data-peek-column`）一列，其他视图整页一列。
 *   Multica 由每个视图把顺序发布给宿主，这里读 DOM，显示的是什么顺序就是什么顺序
 * - 宿主够宽（≥ 900px）时，面板打开会在宿主上设 `--issue-peek-reserve`，各视图在内容末尾（看板 / 泳道 / 表格 / 甘特）或右侧（列表）
 *   留出这么宽的空位，滚到头就不被面板盖住；滚动区本身保持满宽，右缘的渐隐和「›」按钮落在面板底下，不压卡片（Multica 只在看板 / 泳道留位，
 *   列表 / 表格 / 甘特仍被盖住）。太窄就仍浮在视图上
 * - 换任务时看板卡片被面板盖住，就横向滚到面板左边
 * - 预览里照 Multica：属性栏换成标题下一排属性（状态、优先级、负责人、项目、日期、标签），不出讨论小地图、不恢复滚动位置；查找（Ctrl/⌘+F）照常
 *
 *   const peek = useIssuePeek();
 *   const peekClick = useIssuePeekClick(peek);  // 行的 onClick(e) 里先问它，返回 true 就是它处理了
 *   <IssuePeekHost peek={peek}>{视图}</IssuePeekHost>
 */
import { ChevronDown, ChevronUp, Maximize2, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { teamPath, useTeamSpaceId } from '../nav';
import { useEntered, usePresence, teamScrollBehavior } from '../components/motion';
import { TeamTip } from '../components/TeamTip';
import { shortcutBlocked } from '../useTeamShortcut';

// 任务详情连带执行记录（Solo 的消息组件）单独成块；有预览宿主的页面空闲时先取回来，开预览时不再等下载
const loadIssueDetail = () => import('../pages/IssueDetailPage');
import type { IssueOpeningSummary } from './detail/IssueDetailSkeleton';

const IssueDetailBody = lazy(() => loadIssueDetail().then((m) => ({ default: m.IssueDetailBody })));

export type IssueOpenMode = 'page' | 'peek';

// 照 Multica issue-opening-store：这台电脑上的个人习惯，所有团队空间共用；没选过就是详情页
const OPEN_MODE_KEY = 'team.issueOpenMode';
const openModeListeners = new Set<() => void>();

function readOpenMode(): IssueOpenMode {
  try {
    return localStorage.getItem(OPEN_MODE_KEY) === 'peek' ? 'peek' : 'page';
  } catch {
    return 'page';
  }
}

export function setIssueOpenMode(mode: IssueOpenMode): void {
  try {
    localStorage.setItem(OPEN_MODE_KEY, mode);
  } catch {
    /* 存不了就只在本次生效 */
  }
  openModeListeners.forEach((fn) => fn());
}

export function useIssueOpenMode(): IssueOpenMode {
  return useSyncExternalStore((fn) => {
    openModeListeners.add(fn);
    return () => openModeListeners.delete(fn);
  }, readOpenMode);
}

/** 照 Multica resolveIssueClick：普通点击打开偏好的那种，Shift+点击另一种；Ctrl/⌘/Alt、非左键不管（null） */
export function resolveIssueClick(
  e: Pick<MouseEvent, 'button' | 'shiftKey' | 'metaKey' | 'ctrlKey' | 'altKey'>,
  mode: IssueOpenMode,
): IssueOpenMode | null {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) return null;
  if (!e.shiftKey) return mode;
  return mode === 'peek' ? 'page' : 'peek';
}

const PANEL_WIDTH = 520;
/** 面板宽 + 离右边 8px + 和视图之间 8px */
const RESERVE = `${PANEL_WIDTH + 16}px`;
// 宿主宽度到这个值才给面板让位：再窄让完视图只剩几列，不如让面板浮在上面
const MIN_HOST_WIDTH_TO_RESERVE = 900;

/** 页面上代表一条任务的元素；预览面板里的（子任务行）不算 */
const TARGET = '[data-issue-id]';
const PANEL = '[data-issue-peek]';

function targetsIn(root: Element): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TARGET)].filter((el) => !el.closest(PANEL));
}

/**
 * 虚拟滚动的视图只把进视野的任务画进 DOM：它们在列容器 / 分组上用 `data-peek-ids` 发布完整顺序（逗号分隔），
 * 这里优先读它；没发布的（小列、没虚拟化的视图）读 DOM。
 */
function idsIn(root: Element): string[] {
  const published = [...(root.matches('[data-peek-ids]') ? [root] : []), ...root.querySelectorAll('[data-peek-ids]')].filter((el) => !el.closest(PANEL));
  if (published.length) return [...new Set(published.flatMap((el) => (el.getAttribute('data-peek-ids') ?? '').split(',').filter(Boolean)))];
  return [...new Set(targetsIn(root).map((el) => el.dataset.issueId!))];
}

export interface PeekPosition {
  index: number;
  total: number;
  prevId: string | null;
  nextId: string | null;
  leftId: string | null;
  rightId: string | null;
}

/** 照 Multica locateInColumns：任务在第几列第几个，上下左右各是哪条（左右取最近的非空列、同一行，行数不够取最后一条） */
export function locateInColumns(columns: readonly (readonly string[])[], id: string | null): PeekPosition | null {
  if (!id) return null;
  for (let c = 0; c < columns.length; c++) {
    const column = columns[c];
    const i = column.indexOf(id);
    if (i === -1) continue;
    const across = (step: 1 | -1) => {
      for (let n = c + step; n >= 0 && n < columns.length; n += step) {
        if (columns[n].length) return columns[n][Math.min(i, columns[n].length - 1)];
      }
      return null;
    };
    return {
      index: i + 1,
      total: column.length,
      prevId: column[i - 1] ?? null,
      nextId: column[i + 1] ?? null,
      leftId: across(-1),
      rightId: across(1),
    };
  }
  return null;
}

/** 视图当前的顺序：有看板列按列，否则整页一列 */
function columnsOf(host: Element): string[][] {
  const cols = [...host.querySelectorAll('[data-peek-column]')].filter((el) => !el.closest(PANEL));
  return cols.length ? cols.map(idsIn) : [idsIn(host)];
}

export interface IssuePeek {
  peekId: string | null;
  open: (id: string) => void;
  toggle: (id: string) => void;
  close: () => void;
}

/** 预览状态（一次一条）：放在视图的宿主组件里，交给 useIssuePeekClick 和 IssuePeekHost */
export function useIssuePeek(): IssuePeek {
  const [peekId, setPeekId] = useState<string | null>(null);
  const actions = useMemo(
    () => ({
      open: setPeekId,
      toggle: (id: string) => setPeekId((cur) => (cur === id ? null : id)),
      close: () => setPeekId(null),
    }),
    [],
  );
  return useMemo(() => ({ peekId, ...actions }), [peekId, actions]);
}

/**
 * 行 / 卡片的点击先交给它：该开预览就开（Shift+点击是显式的预览手势，再点一次关掉，和空格一样），
 * 偏好是预览时 Shift+点击进详情页；返回 true 表示处理了，调用方别再进详情页。
 */
export function useIssuePeekClick(peek: IssuePeek): (id: string, e?: MouseEvent, summary?: IssueOpeningSummary) => boolean {
  const mode = useIssueOpenMode();
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const location = useLocation();
  return useCallback(
    (id: string, e?: MouseEvent, summary?: IssueOpeningSummary) => {
      if (e?.defaultPrevented) return false;
      const target = e ? resolveIssueClick(e, mode) : mode;
      if (target === 'peek') {
        e?.preventDefault();
        if (e?.shiftKey) peek.toggle(id);
        else peek.open(id);
        return true;
      }
      if (target === 'page' && e?.shiftKey) {
        navigate(teamPath(spaceId, `issues/${id}`), { state: { from: location.pathname + location.search, issueSummary: summary } });
        return true;
      }
      return false;
    },
    [peek.open, peek.toggle, mode, navigate, spaceId, location.pathname, location.search],
  );
}

/** 焦点在别的控件上时它自己的空格优先（按钮按下、复选框勾选）；任务的打开按钮（`data-issue-open`）除外 */
function isControl(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('a, button, input, select, summary, [role="button"], [role="menuitem"], [role="option"], [role="tab"]') !== null;
}

function isArrowWidget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[role="tab"], [role="radio"], [role="slider"], [role="spinbutton"], select') !== null;
}

const LETTER_STEPS: Record<string, keyof PeekPosition> = { K: 'prevId', J: 'nextId', H: 'leftId', L: 'rightId' };
const ARROW_STEPS: Record<string, keyof PeekPosition> = { ArrowUp: 'prevId', ArrowDown: 'nextId', ArrowLeft: 'leftId', ArrowRight: 'rightId' };

/**
 * 包住视图：一次只预览一条，面板浮在视图右侧（视图上方的工具条照常能用）。换视图（列表 ↔ 看板）面板不关。
 */
export function IssuePeekHost({ peek, children, summaryFor }: {
  peek: IssuePeek; children: ReactNode; summaryFor?: (id: string) => IssueOpeningSummary | undefined;
}) {
  const { peekId, toggle } = peek;
  // 关掉时面板先播完退场动画再卸（照 Multica AnimatePresence）；让位和高亮跟 peekId 走，关的瞬间就松手
  const presence = usePresence(peekId);
  const hostRef = useRef<HTMLDivElement>(null);
  const hovered = useRef<string | null>(null);
  // 宿主宽度只看 clientWidth（含 padding），让位后它不变，不会来回抖
  const [wide, setWide] = useState(true);
  const reserve = Boolean(peekId) && wide;
  useEffect(() => {
    const h = (window.requestIdleCallback ?? ((fn: () => void) => window.setTimeout(fn, 1)))(() => void loadIssueDetail());
    return () => (window.cancelIdleCallback ?? window.clearTimeout)(h);
  }, []);
  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return;
    const update = () => setWide(host.clientWidth >= MIN_HOST_WIDTH_TO_RESERVE);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(host);
    return () => ro.disconnect();
  }, []);

  // 空格：聚焦在任务的打开按钮上就预览它，否则预览鼠标下的那条（照 Multica，不用先 Tab 过去）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== ' ' || e.defaultPrevented || e.repeat || e.isComposing) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || shortcutBlocked(e.target)) return;
      const el = e.target instanceof Element ? e.target : null;
      const focused = el?.closest('[data-issue-open]') && !el.closest(PANEL) ? el.closest<HTMLElement>(TARGET)?.dataset.issueId : null;
      const id = focused ?? (isControl(e.target) ? null : hovered.current);
      if (!id) return;
      e.preventDefault();
      toggle(id);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [toggle]);

  return (
    <div
      ref={hostRef}
      tabIndex={-1}
      className="group/peek relative flex min-h-0 flex-1 flex-col"
      data-peek-open={peekId ? '' : undefined}
      data-peek-reserve={reserve ? '' : undefined}
      style={reserve ? ({ '--issue-peek-reserve': RESERVE } as CSSProperties) : undefined}
      onPointerOver={(e) => {
        const el = (e.target as Element).closest<HTMLElement>(TARGET);
        hovered.current = el && !el.closest(PANEL) ? (el.dataset.issueId ?? null) : null;
      }}
      onPointerLeave={() => {
        hovered.current = null;
      }}
      // Shift+点击不顺手选中一片文字
      onMouseDown={(e) => {
        if (e.shiftKey && (e.target as Element).closest(TARGET) && !(e.target as Element).closest(PANEL)) e.preventDefault();
      }}
    >
      {children}
      {/* 正在预览的那行 / 卡片：浅品牌色底；行（非 button）左边加一道竖线，看板卡片（button）改成整圈品牌色描边；按 id 选，不用每行订阅。只在 peekId 有值时画，退场期间高亮已撤 */}
      {peekId && (
        <style>{(() => {
          const sel = `[data-issue-id=${JSON.stringify(peekId)}]`;
          const out = ':not([data-issue-peek] *)';
          return `${sel}${out}{background-color:color-mix(in srgb,var(--accent-cta-bg) 8%,var(--surface))}${sel}:not(button)${out}{box-shadow:inset 2px 0 0 var(--accent-cta-bg)}button${sel}${out}{border-color:var(--accent-cta-bg)}`;
        })()}</style>
      )}
      {presence.value && <IssuePeekPanel key="peek" summaryFor={summaryFor} issueId={presence.value} presence={presence} peek={peek} host={hostRef} />}
    </div>
  );
}

function IssuePeekPanel({ issueId, presence, peek, host, summaryFor }: { summaryFor?: (id: string) => IssueOpeningSummary | undefined; issueId: string; presence: ReturnType<typeof usePresence<string>>; peek: IssuePeek; host: RefObject<HTMLDivElement | null> }) {
  const { t } = useTranslation('teamIssues');
  const { open, close } = peek;
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const location = useLocation();
  const panelRef = useRef<HTMLElement | null>(null);
  // 滑入那 200ms 面板里先空着，播完再画正文（入场时主线程空着，动画才不掉帧）；换一条任务时新正文在后台分片画好再淡入替换
  const enter = useEntered();
  const shownId = useDeferredValue(issueId);
  const [position, setPosition] = useState<PeekPosition | null>(null);
  const positionRef = useRef(position);
  positionRef.current = position;
  // 退场动画期间面板不再接按键（点击由 .team-slide-right 的 pointer-events:none 挡掉），照 Multica isPresent
  const present = presence.state === 'open';
  const closeAndRestoreFocus = useCallback(() => {
    const returnFocus = panelRef.current?.contains(document.activeElement);
    if (returnFocus && host.current) {
      const target = targetsIn(host.current).find((element) => element.dataset.issueId === issueId);
      const opener = target?.matches('[data-issue-open]') ? target : target?.querySelector<HTMLElement>('[data-issue-open]');
      (opener ?? host.current).focus({ preventScroll: true });
    }
    close();
  }, [close, host, issueId]);

  // 视图顺序跟着页面走：换任务、列表增删 / 重排（实时推送、加载更多）都重算
  useEffect(() => {
    const root = host.current;
    if (!root) return;
    const update = () => setPosition(locateInColumns(columnsOf(root), issueId));
    update();
    let raf = 0;
    const mo = new MutationObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(update);
    });
    mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-peek-ids'] });
    return () => {
      cancelAnimationFrame(raf);
      mo.disconnect();
    };
  }, [host, issueId]);

  // 预览的任务滚进视野（只在换任务时）；看板卡片被面板盖住就再往左滚到面板边上（照 Multica IssuePeekFollow）
  useEffect(() => {
    const el = host.current && targetsIn(host.current).find((n) => n.dataset.issueId === issueId);
    el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    const scroller = el?.closest<HTMLElement>('[data-board-scroller]');
    const panel = panelRef.current;
    const hostEl = host.current;
    if (!el || !scroller || !panel || !hostEl) return;
    // 面板此刻还在滑入动画里（从右 16px 进来），量 getBoundingClientRect 会偏右、少滚一截让卡片贴着面板；
    // 照 Multica 用 offsetLeft 取它落定后的位置
    const panelLeft = hostEl.getBoundingClientRect().left + panel.offsetLeft;
    const covered = el.getBoundingClientRect().right - (panelLeft - 16);
    if (covered > 0) scroller.scrollBy?.({ left: covered, behavior: teamScrollBehavior() });
  }, [host, issueId]);

  // Esc 关、J/K/H/L 和方向键换任务。捕获阶段先拿到 Esc，免得同一下还清掉了列表的多选
  useEffect(() => {
    if (!present) return;
    let readingPanel = false;
    const onPointerDown = (e: PointerEvent) => {
      readingPanel = Boolean(panelRef.current?.contains(e.target as Node));
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || shortcutBlocked(e.target)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAndRestoreFocus();
        return;
      }
      let step = LETTER_STEPS[e.key.toUpperCase()];
      if (!step && e.key in ARROW_STEPS) {
        const inPanel = readingPanel || Boolean(panelRef.current?.contains(e.target as Node));
        if (inPanel || isArrowWidget(e.target)) return;
        step = ARROW_STEPS[e.key];
      }
      const next = step ? (positionRef.current?.[step] as string | null | undefined) : null;
      if (!next) return;
      e.preventDefault();
      open(next);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, closeAndRestoreFocus, present]);

  const iconButton = 'flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-40 disabled:hover:bg-transparent';
  const nav = (
    <span className="flex shrink-0 items-center">
      <TeamTip text={t('peek.previous')} keys="K">
        <button type="button" className={iconButton} aria-label={t('peek.previous')}
          disabled={!position?.prevId} onClick={() => position?.prevId && open(position.prevId)}>
          <ChevronUp className="h-4 w-4" />
        </button>
      </TeamTip>
      <TeamTip text={t('peek.next')} keys="J">
        <button type="button" className={iconButton} aria-label={t('peek.next')}
          disabled={!position?.nextId} onClick={() => position?.nextId && open(position.nextId)}>
          <ChevronDown className="h-4 w-4" />
        </button>
      </TeamTip>
      {position && <span className="ml-1 mr-1 text-xs tabular-nums text-[var(--text-tertiary)]">{`${position.index} / ${position.total}`}</span>}
    </span>
  );
  const trailing = (
    <>
      <TeamTip text={t('peek.openFullPage')}>
        <button type="button" className={iconButton} aria-label={t('peek.openFullPage')}
          onClick={() => navigate(teamPath(spaceId, `issues/${issueId}`), { state: { from: location.pathname + location.search, issueSummary: summaryFor?.(issueId) } })}>
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
      </TeamTip>
      <TeamTip text={t('peek.close')} keys="Esc">
        <button type="button" className={iconButton} aria-label={t('peek.close')} onClick={closeAndRestoreFocus}>
          <X className="h-4 w-4" />
        </button>
      </TeamTip>
    </>
  );

  return (
    <aside
      ref={(el) => {
        panelRef.current = el;
        presence.ref(el);
        enter.ref(el);
      }}
      aria-label={t('peek.panel')}
      data-issue-peek=""
      data-state={presence.state}
      inert={presence.state === 'closed'}
      onAnimationEnd={(e) => {
        presence.onAnimationEnd(e);
        enter.onAnimationEnd(e);
      }}
      className="team-slide-right absolute bottom-[calc(0.5rem+var(--chat-launcher-clearance,0px))] right-2 top-2 z-30 flex w-[min(520px,calc(100%-1rem))] flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface)] shadow-xl"
    >
      {enter.entered && (
        <Suspense fallback={null}>
          <div key={shownId} className="team-swap flex min-h-0 flex-1 flex-col">
            <IssueDetailBody issueId={shownId} summary={summaryFor?.(shownId)} peek={{ leading: nav, trailing, onDeleted: () => {
              const neighbor = position?.nextId ?? position?.prevId;
              if (neighbor) open(neighbor);
              else closeAndRestoreFocus();
            } }} />
          </div>
        </Suspense>
      )}
    </aside>
  );
}
