import { cloneElement, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';

import { cn } from '@/lib/utils';
import { Tip, type TipProps } from './tooltip';

const CLIPPING = new Set(['hidden', 'clip', 'auto', 'scroll']);
const TEXT_SELECTOR = '[data-truncated-text], .truncate, [class*="line-clamp-"]';

function clipsText(element: HTMLElement): boolean {
  const { scrollWidth, clientWidth, scrollHeight, clientHeight } = element;
  if (scrollWidth <= clientWidth && scrollHeight <= clientHeight) return false;
  const style = getComputedStyle(element);
  return (scrollWidth > clientWidth && CLIPPING.has(style.overflowX || style.overflow)) ||
    (scrollHeight > clientHeight && CLIPPING.has(style.overflowY || style.overflow));
}

export function isContentTruncated(element: HTMLElement | null): boolean {
  return Boolean(element && (clipsText(element) ||
    Array.from(element.querySelectorAll<HTMLElement>(TEXT_SELECTOR)).some(clipsText)));
}

interface TruncatedTooltipProps {
  content: ReactNode;
  children: ReactElement;
  side?: TipProps['side'];
  /** Add a tab stop to otherwise static text while it is clipped. */
  focusable?: boolean;
}

/** Interact with the original trigger to read its full label when it overflows. */
export function TruncatedTooltip({ content, children, side, focusable = false }: TruncatedTooltipProps) {
  const trigger = useRef<HTMLElement>(null);
  const [truncated, setTruncated] = useState(false);
  const [open, setOpen] = useState(false);
  const empty = content == null || content === false || content === '';
  useEffect(() => {
    if (empty) return;
    const element = trigger.current;
    if (!element) return;
    let mounted = true;
    const measure = () => {
      if (!mounted) return;
      const clipped = isContentTruncated(element);
      if (focusable) setTruncated(clipped);
      if (!clipped) setOpen(false);
    };
    measure();
    if (!focusable && !open) return;
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    element.querySelectorAll(TEXT_SELECTOR).forEach((child) => observer?.observe(child));
    void document.fonts?.ready.then(measure);
    return () => {
      mounted = false;
      observer?.disconnect();
    };
  }, [content, empty, focusable, open]);
  if (empty) return children;
  const child = children as ReactElement<{ tabIndex?: number; className?: string }>;
  const element = focusable ? cloneElement(child, {
    className: cn('rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]', child.props.className),
    tabIndex: truncated ? 0 : child.props.tabIndex,
  }) : child;
  return (
    <Tip ref={trigger} text={content} side={side}
      controlledOpen={open}
      onOpenChange={(next) => setOpen(next && isContentTruncated(trigger.current))}
      contentClassName="max-w-[min(420px,90vw)] [overflow-wrap:anywhere]"
    >
      {element}
    </Tip>
  );
}
