import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

export const FLOATING_CHAT_MIN = { width: 360, height: 480 };
export const FLOATING_CHAT_DEFAULT = { width: 380, height: 600 };
export interface FloatingChatSize { width: number; height: number }

/** 最大是内容区的 90%（照 Multica MAX_RATIO） */
const MAX_RATIO = 0.9;
type DragDir = 'left' | 'top' | 'corner';
const DRAG_CURSOR: Record<DragDir, string> = { left: 'col-resize', top: 'row-resize', corner: 'nw-resize' };
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

/** 面板量出来的大小：跟着内容区变，拖边缘改大小（照 Multica useChatResize） */
export function useQuickChatPanelSize(
  panel: HTMLElement | null,
  size: FloatingChatSize,
  expanded: boolean,
  setSize: (size: FloatingChatSize) => void,
  setExpanded: (expanded: boolean) => void,
) {
  const [bounds, setBounds] = useState<{ maxW: number; maxH: number } | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDrag.current?.(), [panel]);
  useEffect(() => {
    const parent = panel?.parentElement;
    if (!parent) return;
    const update = () => {
      // 量不到（容器还没排版）就先按记下的大小，不把面板压成 0
      if (!parent.clientWidth || !parent.clientHeight) return;
      const maxW = Math.floor(parent.clientWidth * MAX_RATIO);
      const maxH = Math.floor(parent.clientHeight * MAX_RATIO);
      setBounds((b) => (b && b.maxW === maxW && b.maxH === maxH ? b : { maxW, maxH }));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(parent);
    return () => ro.disconnect();
  }, [panel]);
  // 内容区比最小尺寸还小时让内容区说了算，不把面板撑出去
  const maxW = bounds?.maxW ?? size.width;
  const maxH = bounds?.maxH ?? size.height;
  const width = expanded ? maxW : Math.min(clamp(size.width, FLOATING_CHAT_MIN.width, maxW), maxW);
  const height = expanded ? maxH : Math.min(clamp(size.height, FLOATING_CHAT_MIN.height, maxH), maxH);
  const atMax = !!bounds && width >= maxW && height >= maxH;

  const startDrag = (e: ReactPointerEvent, dir: DragDir) => {
    e.preventDefault();
    const start = { x: e.clientX, y: e.clientY, w: width, h: height };
    const move = (ev: PointerEvent) => {
      const w = dir === 'top' ? start.w : start.w - (ev.clientX - start.x);
      const h = dir === 'left' ? start.h : start.h - (ev.clientY - start.y);
      setSize({ width: clamp(w, FLOATING_CHAT_MIN.width, maxW), height: clamp(h, FLOATING_CHAT_MIN.height, maxH) });
    };
    stopDrag.current?.();
    const cursor = document.body.style.cursor;
    const userSelect = document.body.style.userSelect;
    const end = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', end);
      document.removeEventListener('pointercancel', end);
      window.removeEventListener('blur', end);
      document.body.style.cursor = cursor;
      document.body.style.userSelect = userSelect;
      stopDrag.current = null;
    };
    stopDrag.current = end;
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
    window.addEventListener('blur', end);
    document.body.style.cursor = DRAG_CURSOR[dir];
    document.body.style.userSelect = 'none';
  };
  // 照 Multica toggleExpand：展开着（或拖到了最大）就还原到最小尺寸
  const toggleExpand = () => (expanded || atMax ? setSize(FLOATING_CHAT_MIN) : setExpanded(true));
  return { width, height, expanded: expanded || atMax, startDrag, toggleExpand };
}

export function QuickChatResizeHandles({ resize }: { resize: ReturnType<typeof useQuickChatPanelSize> }) {
  return (
    <>
      <div aria-hidden data-floating-chat-resize="left" onPointerDown={(event) => resize.startDrag(event, 'left')}
        className="absolute bottom-0 left-0 top-4 z-10 w-1 cursor-col-resize" />
      <div aria-hidden data-floating-chat-resize="top" onPointerDown={(event) => resize.startDrag(event, 'top')}
        className="absolute left-4 right-0 top-0 z-10 h-1 cursor-row-resize" />
      <div aria-hidden data-floating-chat-resize="corner" onPointerDown={(event) => resize.startDrag(event, 'corner')}
        className="absolute left-0 top-0 z-20 size-4 cursor-nw-resize" />
    </>
  );
}
