/**
 * 贴着一段选区的浮层（照 Multica CommentSelectionBubble）：默认在选区上方、放不下翻到下方；
 * `markerRanges` 时作为编号标记放在原文右侧，同一条原文里的标记纵向错开不重叠。
 * 每帧跟随位置（滚动、换行、侧栏动画都会挪动 Range），原文滚出可视区时隐藏。
 */
import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

export function SelectionFloat({
  range,
  source,
  owner,
  markerRanges,
  onPositioned,
  children,
}: {
  range: Range;
  source: HTMLElement;
  owner: string;
  markerRanges?: Range[];
  /** 第一次出现在可见位置时调用（聚焦输入框） */
  onPositioned?: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const positioned = useRef(onPositioned);
  positioned.current = onPositioned;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const clip = scrollParent(source);
    let frame = 0;
    let shown = false;
    const update = () => {
      frame = requestAnimationFrame(update);
      // jsdom 没有 Range.getBoundingClientRect
      const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
      const box = clip?.getBoundingClientRect();
      const hidden =
        !rect ||
        !source.isConnected ||
        !range.startContainer.isConnected ||
        (rect.width === 0 && rect.height === 0) ||
        (box ? rect.bottom < box.top || rect.top > box.bottom : false);
      el.style.visibility = hidden ? 'hidden' : 'visible';
      if (hidden) return;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      let x: number;
      let y: number;
      if (markerRanges) {
        x = source.getBoundingClientRect().right + 4;
        // 同一条原文里按高度排，上一个标记占 28px
        let top = -Infinity;
        for (const r of [...markerRanges].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)) {
          top = Math.max(top + 28, r.getBoundingClientRect().top);
          if (r === range) break;
        }
        y = top;
      } else {
        x = rect.left + rect.width / 2 - w / 2;
        y = rect.top - h - 8;
        // 在可编辑的正文里，选区上方是编辑器自己的工具栏，这里放到下方
        if (y < 8 || range.startContainer.parentElement?.isContentEditable) y = rect.bottom + 8;
      }
      el.style.left = `${Math.max(8, Math.min(x, window.innerWidth - w - 8))}px`;
      el.style.top = `${y}px`;
      if (!shown) {
        shown = true;
        positioned.current?.();
      }
    };
    update();
    return () => cancelAnimationFrame(frame);
  }, [range, source, markerRanges]);

  return createPortal(
    <div
      ref={ref}
      data-reply-annotation-overlay={owner}
      style={{ position: 'fixed', zIndex: markerRanges ? 20 : 10002, visibility: 'hidden', width: 'max-content' }}
    >
      {children}
    </div>,
    document.body,
  );
}
