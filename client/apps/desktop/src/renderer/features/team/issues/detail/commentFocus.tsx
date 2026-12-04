/**
 * 任务详情评论区的两样外部输入，经 context 交给时间线里的线程和评论卡片（不逐层传 props）：
 * - 要定位的评论（照 Multica highlightCommentId）：收件箱打开评论通知、来源快照「跳转到来源评论」。
 *   线程据 `target` 展开收起的回复，长评论据它展开全文；落地后在滚动容器里居中、高亮 2.5 秒
 * - 评论菜单「从这条评论创建子任务」（照 Multica onCreateSubIssue）
 */
import { createContext, useContext, useEffect, useRef, useState } from 'react';

import { scrollParent } from '../../components/scrollFollow';

export interface CommentFocus {
  /** 要定位的评论，落地后仍保留（展开过的不再收回） */
  target: string | null;
  /** 正在高亮的评论（落地后 2.5 秒淡出） */
  highlighted: string | null;
  onCreateSubIssue?: (commentId: string) => void;
}

export const CommentFocusContext = createContext<CommentFocus>({ target: null, highlighted: null });

export const useCommentFocus = () => useContext(CommentFocusContext);

/**
 * 定位评论落在哪条：被删的回复不画（留着的墓碑只为让子回复有父级），落到它上面最近一条没删的回复，
 * 没有就落讨论首条（照 Multica commentLandingTarget）。被删的首条仍画占位，落在它自己上。`entries` 按时间序。
 */
export function commentLandingTarget(
  commentId: string | null | undefined,
  entries: readonly { id: string; type: string; thread_root_id?: string; deleted_at?: string | null }[],
): string | null {
  if (!commentId) return null;
  const hit = entries.find((e) => e.type === 'comment' && e.id === commentId);
  if (!hit?.deleted_at || !hit.thread_root_id || hit.id === hit.thread_root_id) return commentId;
  const replies = entries.filter((e) => e.type === 'comment' && e.thread_root_id === hit.thread_root_id && e.id !== e.thread_root_id);
  for (let i = replies.findIndex((r) => r.id === commentId) - 1; i >= 0; i--) if (!replies[i].deleted_at) return replies[i].id;
  return hit.thread_root_id;
}

/** 高亮多久（照 Multica 2500ms） */
const HIGHLIGHT_MS = 2500;
/** 等元素出现 / 高度稳定最多这么多帧（约 0.5 秒） */
const MAX_FRAMES = 30;

/**
 * 时间线加载好（`ready`）后滚到 `commentId` 并高亮，返回正在高亮的评论 id。每个 id 只落地一次。
 * 只改它自己的滚动容器的 scrollTop、不用 scrollIntoView（照 Multica：后者会把外层 overflow:hidden 的壳一起推走）；
 * 线程展开、长评论展开、Markdown 渲染会让位置变，逐帧重新居中直到稳定。评论已被真删、找不到就什么都不做。
 */
export function useCommentLanding(commentId: string | null | undefined, ready: boolean, attempt?: number, scroller?: HTMLElement | null): string | null {
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const landed = useRef<{ commentId: string; attempt?: number } | null>(null);
  useEffect(() => {
    const alreadyLanded = () => landed.current?.commentId === commentId && landed.current?.attempt === attempt;
    if (!commentId || !ready || alreadyLanded()) return;
    let raf = 0;
    let fade = 0;
    let frames = 0;
    let last = -1;
    let stableFrames = 0;
    let cancelled = false;
    const userEvents = ['wheel', 'touchstart', 'pointerdown'] as const;
    const cancel = () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
    const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
    const onKeyDown = (event: KeyboardEvent) => {
      if (scrollKeys.has(event.key) && !event.isComposing) cancel();
    };
    for (const event of userEvents) scroller?.addEventListener(event, cancel, { passive: true });
    document.addEventListener('keydown', onKeyDown, { capture: true, passive: true });
    const tick = () => {
      if (cancelled) return;
      // id 可能来自地址栏，不拼进选择器
      const el = [...document.querySelectorAll<HTMLElement>('[data-comment-id]')].find((x) => x.dataset.commentId === commentId);
      if (!el) {
        if (++frames < MAX_FRAMES) raf = requestAnimationFrame(tick);
        return;
      }
      if (!alreadyLanded()) {
        landed.current = { commentId, attempt };
        frames = 0;
        setHighlighted(commentId);
        fade = window.setTimeout(() => setHighlighted(null), HIGHLIGHT_MS);
      }
      const box = scroller ?? scrollParent(el);
      if (!box) return;
      const c = box.getBoundingClientRect();
      const e = el.getBoundingClientRect();
      const top = Math.max(0, box.scrollTop + (e.top - c.top) - (box.clientHeight - e.height) / 2);
      box.scrollTop = top;
      stableFrames = Math.abs(top - last) <= 1 ? stableFrames + 1 : 0;
      last = top;
      if (stableFrames < 3 && ++frames < MAX_FRAMES) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(fade);
      for (const event of userEvents) scroller?.removeEventListener(event, cancel);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [commentId, ready, attempt, scroller]);
  return highlighted;
}
