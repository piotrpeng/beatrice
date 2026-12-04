/**
 * Team 动效的几块共用件（照 Multica：ShimmerText、NavigationProgress、issue-peek / batch-action-toolbar 的进退场、use-run-comment-motion 的 reveal）。
 * 样式在 globals.css「Team 动效」一节，时长走 --motion-* token，减弱动效时自动归零。
 */
import { defaultDropAnimationSideEffects, type DropAnimation } from '@dnd-kit/core';
import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type AnimationEvent,
  type ComponentProps,
  type RefObject,
} from 'react';

import { cn } from '@/lib/utils';

/** 单行活动文字（「执行中」「3 个员工工作中」）：字不动，一道高光扫过 */
export function ShimmerText({
  children,
  active = true,
  className,
  ...props
}: Omit<ComponentProps<'span'>, 'children'> & { children: string; active?: boolean }) {
  return (
    <span className={cn(active && 'shimmer-text', className)} {...props}>
      {children}
      {active && (
        <span className="shimmer-text-window" aria-hidden>
          <span className="shimmer-text-copy">{children}</span>
        </span>
      )}
    </span>
  );
}

/**
 * 让一块东西先播完退场动画再卸载：value 变成 null 时继续交出上一次的值，state 为 'closed'，
 * 元素上的 `.team-*[data-state=closed]` 播完（animationend）才真卸。没有动画（jsdom、样式没挂上）就当场卸。
 *
 *   const p = usePresence(peekId);
 *   {p.value && <aside ref={p.ref} data-state={p.state} onAnimationEnd={p.onAnimationEnd} className="team-slide-right" />}
 */
export function usePresence<T>(value: T | null | undefined) {
  const [last, setLast] = useState<T | null>(value ?? null);
  if (value != null && value !== last) setLast(value);
  const closing = value == null && last != null;
  const node = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!closing) return;
    const name = node.current ? getComputedStyle(node.current).animationName : 'none';
    if (!name || name === 'none') setLast(null);
  }, [closing]);
  const ref = useCallback((el: HTMLElement | null) => {
    node.current = el;
  }, []);
  const onAnimationEnd = useCallback(
    (e: AnimationEvent) => {
      if (closing && e.target === e.currentTarget) setLast(null);
    },
    [closing],
  );
  return {
    value: value ?? last,
    state: (closing ? 'closed' : 'open') as 'open' | 'closed',
    ref,
    onAnimationEnd,
  };
}

type MotionDuration = 'instant' | 'fast' | 'base' | 'enter' | 'exit';
type MotionEase = 'ease-out' | 'ease-in' | 'ease-move';

/** 读动效 token 的毫秒数，给 Web Animations / dnd-kit 这类只收数字的地方用；样式没挂上（jsdom）时是 0 */
export function motionMs(name: MotionDuration): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(`--motion-${name}`).trim();
  return Number.parseFloat(raw) || 0;
}

/** 读缓动 token 的曲线字符串；样式没挂上时退成 linear */
export function motionEase(name: MotionEase): string {
  return getComputedStyle(document.documentElement).getPropertyValue(`--motion-${name}`).trim() || 'linear';
}

/** 新出现的一块轻轻浮上来（Web Animations，照 Multica use-run-comment-motion 的 reveal）；减弱动效时 token 归零，不动 */
export function reveal(
  el: Element | null | undefined,
  duration: MotionDuration = 'fast',
  translate = 0,
): Animation | undefined {
  const ms = motionMs(duration);
  if (!el?.animate || !ms) return;
  return el.animate(
    translate
      ? [
          { opacity: 0, transform: `translateY(${translate}px)` },
          { opacity: 1, transform: 'translateY(0)' },
        ]
      : [{ opacity: 0 }, { opacity: 1 }],
    { duration: ms, easing: motionEase('ease-out') },
  );
}

/** 一次变化里要动的卡片超过这么多，多半是换了筛选 / 排序 / 视图：直接换，不做一屏乱飞的动画 */
const FLIP_MAX = 30;

function issueRects(root: HTMLElement | null): Map<string, DOMRect> {
  const rects = new Map<string, DOMRect>();
  root?.querySelectorAll<HTMLElement>('[data-issue-id]').forEach((el) => rects.set(el.dataset.issueId!, el.getBoundingClientRect()));
  return rects;
}

/**
 * 任务数据一变（别人 / 数字员工改了状态、新建了任务），画面里的卡片 / 行从旧位置滑到新位置（FLIP），新出现的浮上来。
 * 跨列移动时 React 会换一个新节点，所以按 data-issue-id 对位，不靠节点本身。
 * skip：拖拽中 / 刚松手（dnd-kit 自己做落位动画）。
 */
export function useIssueFlip(root: RefObject<HTMLElement | null>, issues: unknown, skip: boolean) {
  const last = useRef<{ issues: unknown; before: Map<string, DOMRect> | null }>({ issues, before: null });
  // 渲染时 DOM 还是旧的：数据一换就在这时记下旧位置
  if (last.current.issues !== issues) last.current = { issues, before: skip ? null : issueRects(root.current) };
  useLayoutEffect(() => {
    const before = last.current.before;
    last.current.before = null;
    const ms = motionMs('base');
    if (!before || !ms) return;
    // 等虚拟列表把新数据排完（它在布局阶段还会再渲染一次），下一次绘制前量新位置
    const frame = requestAnimationFrame(() => {
      const moves: [HTMLElement, number, number][] = [];
      const fresh: HTMLElement[] = [];
      root.current?.querySelectorAll<HTMLElement>('[data-issue-id]').forEach((el) => {
        const from = before.get(el.dataset.issueId!);
        if (!from) return void fresh.push(el);
        const to = el.getBoundingClientRect();
        const dx = from.left - to.left;
        const dy = from.top - to.top;
        if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) moves.push([el, dx, dy]);
      });
      if (moves.length + fresh.length > FLIP_MAX || before.size === 0) return;
      const easing = motionEase('ease-move');
      for (const [el, dx, dy] of moves) {
        el.animate?.([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: ms, easing });
      }
      for (const el of fresh) reveal(el, 'fast', 4);
    });
    return () => cancelAnimationFrame(frame);
  }, [issues, root]);
}

/**
 * 虚拟列表的滚动容器（Virtuoso 的 customScrollParent）要放进 state 才拿得到；回调 ref 在提交阶段 setState
 * 会触发一次不可打断的同步重渲染，整张列表在这一帧里画完（收件箱实测 200ms+）。
 * 放进 startTransition：列表分片渲染，页面框架先出来。
 */
export function useScrollParent<T extends HTMLElement>(): [T | null, (el: T | null) => void] {
  const [el, setEl] = useState<T | null>(null);
  const ref = useCallback((node: T | null) => startTransition(() => setEl(node)), []);
  return [el, ref];
}

/**
 * 进场动画播完才挂重内容（任务预览的正文、抽屉的内容）：入场那几帧主线程空着，动画才不掉帧。
 * 没有入场动画（减弱动效、jsdom）就当场算播完。
 *
 *   const enter = useEntered();
 *   <aside ref={enter.ref} onAnimationEnd={enter.onAnimationEnd} className="team-slide-right">{enter.entered ? <Body /> : <Skeleton />}</aside>
 */
export function useEntered() {
  const [entered, setEntered] = useState(false);
  const node = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const name = node.current ? getComputedStyle(node.current).animationName : 'none';
    if (!name || name === 'none' || !Number.parseFloat(getComputedStyle(node.current!).animationDuration)) setEntered(true);
  }, []);
  const ref = useCallback((el: HTMLElement | null) => {
    node.current = el;
  }, []);
  // 正文在 transition 里挂：分片渲染，不在动画刚停的那一帧卡住
  const onAnimationEnd = useCallback((e: AnimationEvent) => {
    if (e.target === e.currentTarget) startTransition(() => setEntered(true));
  }, []);
  return { entered, ref, onAnimationEnd };
}

/** 跳到某条评论 / 运行 / 设置项后「闪一下」的总时长（语义例外，同 spinner 周期：不是交互档位，只用于定位高亮） */
export const LOCATE_FLASH_MS = 1600;

/**
 * 提示条停留时长只有两档（Toast 的进出场动效由共用 ToastContainer 统一）：
 * - TOAST_READ_MS：只读一句话（「已更新 3 条」「不能拖到这一列」）
 * - TOAST_ACTION_MS：带操作按钮（撤销、打开、去修复），留够点按钮的时间
 */
export const TOAST_READ_MS = 4000;
export const TOAST_ACTION_MS = 8000;

/**
 * 下划线 Tab 的指示条（DESIGN §14.4 Tab）：一条 2px 横线滑到选中的 Tab 下面，不在各个 Tab 上切边框色。
 * tablist 要 `relative`；各 Tab 留 `border-b-2 border-transparent` 占位（Tab 用 -mb-px 压住 tablist 底边线的，指示条给 `-bottom-px`）。
 * 只有这条线自己重渲，不连带整页。
 *
 *   const list = useRef<HTMLElement>(null);
 *   <nav ref={list} role="tablist" className="relative …">{tabs}<TabIndicator list={list} active={current} /></nav>
 */
export function TabIndicator({ list, active, className }: { list: RefObject<HTMLElement | null>; active: unknown; className?: string }) {
  const [box, setBox] = useState<{ x: number; w: number } | null>(null);
  useLayoutEffect(() => {
    const root = list.current;
    if (!root) return;
    const measure = () => {
      const tab = root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      setBox(tab ? { x: tab.offsetLeft, w: tab.offsetWidth } : null);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    return () => ro.disconnect();
  }, [list, active]);
  if (!box) return null;
  return (
    <span
      aria-hidden
      data-tab-indicator
      className={cn('pointer-events-none absolute bottom-0 left-0 h-0.5 bg-[var(--text-primary)] transition-[transform,width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)]', className)}
      style={{ width: box.w, transform: `translateX(${box.x}px)` }}
    />
  );
}

/** 展开收起的三角：和 Collapse（components/ui/collapse.tsx）同一时长、同一曲线转动 */
export const CHEVRON_MOTION = 'transition-transform duration-[var(--motion-base)] ease-[var(--motion-ease-move)]';

/**
 * 拖拽的三种样子（DESIGN §14.4「拖拽」）。team-drag-lifted 让被拖起的那张不吃壁纸半透明（globals.css），始终实底，
 * 拖过别的卡片上方时不会字叠字。
 * - DRAG_OVERLAY：跟着指针走的浮层（dnd-kit DragOverlay 里画的那张），放大 1.02、倾 1°
 * - DRAG_LIFTED：没有浮层、本身被拖着走的行（工作流状态、视图标签、泳道）
 * - DRAG_PLACEHOLDER：拖走后原位留下的占位
 */
export const DRAG_OVERLAY = 'team-drag-lifted rotate-1 scale-[1.02] cursor-grabbing shadow-menu';
export const DRAG_LIFTED = 'team-drag-lifted relative z-10 shadow-menu';
export const DRAG_PLACEHOLDER = 'opacity-40';

/** 拖拽松手：浮层落到目标位置（dnd-kit 的 dropAnimation），落位期间原位占位先藏起来，落定后无缝换回；时长、曲线走 token */
export function teamDropAnimation(): DropAnimation {
  return {
    duration: motionMs('base'),
    easing: motionEase('ease-out'),
    sideEffects: defaultDropAnimationSideEffects({ styles: { active: { opacity: '0' } } }),
  };
}

// 内容区顶部的进度扫光：页面里有一段「点了、内容还在换」的空档（如收件箱右侧详情 useDeferredValue 落后一拍）就报上来
let pending = 0;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const bump = (delta: 1 | -1) => {
  pending = Math.max(0, pending + delta);
  listeners.forEach((fn) => fn());
};

/** 报告一段页内内容切换：pending 为真期间顶部进度条亮着（照 Multica useReportNavigating） */
export function useReportNavigating(busy: boolean): void {
  useEffect(() => {
    if (!busy) return;
    bump(1);
    return () => bump(-1);
  }, [busy]);
}

/** 2px 品牌色进度扫光：亮起即显示，熄灭时淡出再撤掉扫光，免得隐藏时还在跑无限动画 */
export function NavigationProgress() {
  const busy = useSyncExternalStore(subscribe, () => pending > 0);
  const [sweep, setSweep] = useState(false);
  useEffect(() => {
    if (busy) setSweep(true);
  }, [busy]);
  return (
    <div
      aria-hidden
      data-team-nav-progress={busy ? 'on' : 'off'}
      onTransitionEnd={(e) => {
        if (e.propertyName === 'opacity' && !busy) setSweep(false);
      }}
      className={cn(
        'pointer-events-none absolute inset-x-0 top-0 z-50 h-0.5 overflow-hidden transition-opacity',
        busy ? 'opacity-100' : 'opacity-0',
      )}
    >
      {sweep && <div className="team-nav-progress-sweep h-full w-1/3 bg-[var(--accent-cta-bg)]" />}
    </div>
  );
}


export function teamScrollBehavior(): ScrollBehavior {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}
