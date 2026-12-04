import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const REPLY_OVERSCAN = '800px 0px';
const DEFAULT_REPLY_HEIGHT = 240;
const MAX_MEASURED_REPLIES = 1_000;
const replyHeights = new Map<string, number>();

function saveReplyHeight(key: string, height: number) {
  replyHeights.delete(key);
  if (replyHeights.size >= MAX_MEASURED_REPLIES) replyHeights.delete(replyHeights.keys().next().value!);
  replyHeights.set(key, height);
}

type ReadingPosition = { anchor: HTMLElement; top: number; observer?: ResizeObserver };
const readingPositions = new WeakMap<HTMLElement, ReadingPosition>();

/** 保存即将挂载的回复下方正在阅读的内容。Virtuoso 在整条讨论的高度变化时也会补偿滚动，恢复时只补剩余差值。 */
function recordReadingPosition(scroller: HTMLElement, reply: HTMLElement) {
  if (typeof ResizeObserver === 'undefined' || readingPositions.has(scroller)) return;
  const view = scroller.getBoundingClientRect();
  if (reply.getBoundingClientRect().bottom > view.top) return;
  const anchor = Array.from(scroller.querySelectorAll<HTMLElement>('[data-reply-anchor], [data-item-index]'))
    .find((element) => !element.contains(reply) && element.getBoundingClientRect().bottom > view.top);
  if (anchor) readingPositions.set(scroller, { anchor, top: anchor.getBoundingClientRect().top - view.top });
}

function restoreReadingPosition(scroller: HTMLElement) {
  const position = readingPositions.get(scroller);
  if (!position || position.observer) return;
  const observer = new ResizeObserver(() => {
    observer.disconnect();
    readingPositions.delete(scroller);
    if (!scroller.contains(position.anchor)) return;
    const top = position.anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    const difference = top - position.top;
    if (Math.abs(difference) >= 1) scroller.scrollTop += difference;
  });
  position.observer = observer;
  observer.observe(position.anchor);
}

/** 长讨论只在视口附近挂载回复正文，继续为未挂载的回复保留跳转位置。 */
export function DeferredTimelineReply({
  id, revision, scroller, virtualize, targeted, children, className,
}: {
  id: string;
  revision: number;
  scroller?: HTMLElement | null;
  virtualize: boolean;
  targeted: boolean;
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const deferred = virtualize && Boolean(scroller) && typeof IntersectionObserver !== 'undefined';
  const [nearby, setNearby] = useState(!deferred);
  const mounted = !deferred || targeted || nearby;
  // 新版本或列宽下旧行高不再可靠。每个宽度分开记录，来回滚动仍能沿用之前的测量。
  const heightKey = `${id}:${revision}:${scroller?.clientWidth ?? 0}`;

  useEffect(() => {
    const node = ref.current;
    if (!deferred || !scroller || !node) {
      // 实时收到长回复时保留已经挂载的正文，由观察器逐行决定哪些可以卸载。
      setNearby(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      const engaged = node.contains(document.activeElement) || Boolean(node.querySelector('[contenteditable="true"], [aria-expanded="true"]'));
      if (entry.isIntersecting && !node.firstElementChild) recordReadingPosition(scroller, node);
      setNearby(entry.isIntersecting || engaged);
    }, { root: scroller, rootMargin: REPLY_OVERSCAN });
    observer.observe(node);
    return () => observer.disconnect();
  }, [deferred, scroller]);

  useLayoutEffect(() => {
    if (scroller && mounted) restoreReadingPosition(scroller);
  }, [scroller, mounted]);

  useEffect(() => {
    const node = ref.current;
    if (!deferred || !mounted || !node) return;
    const measure = () => {
      const height = node.getBoundingClientRect().height;
      if (height > 0) saveReplyHeight(`${id}:${revision}:${scroller?.clientWidth ?? 0}`, height);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [deferred, id, mounted, revision, scroller]);

  return (
    <div ref={ref} data-reply-anchor={id} className={className}
      style={mounted ? undefined : { height: replyHeights.get(heightKey) ?? DEFAULT_REPLY_HEIGHT }}>
      {mounted && children}
    </div>
  );
}
