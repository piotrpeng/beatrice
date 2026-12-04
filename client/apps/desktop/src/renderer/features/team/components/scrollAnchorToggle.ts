import { flushSync } from 'react-dom';

const clearTail = new WeakMap<HTMLElement, () => void>();

function scrollParent(anchor: HTMLElement): HTMLElement | null {
  for (let node = anchor.parentElement; node && node !== document.body; node = node.parentElement) {
    if (node.scrollTop > 0 && /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY)) return node;
  }
  return null;
}

/** Keep the disclosure header at the same viewport position while its section changes height. */
export function toggleAtScrollAnchor(anchor: HTMLElement, toggle: () => void) {
  const scroller = scrollParent(anchor);
  if (!scroller) {
    toggle();
    return;
  }
  const anchorTop = anchor.getBoundingClientRect().top;
  flushSync(toggle);
  if (!anchor.isConnected || !scroller.contains(anchor)) return;

  clearTail.get(scroller)?.();
  const top = Math.max(0, scroller.scrollTop + anchor.getBoundingClientRect().top - anchorTop);
  const naturalMax = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const tail = Math.ceil(top - naturalMax);
  if (tail > 0) {
    // Collapsing the last section can shorten the scroll range below the anchor.
    const previous = scroller.style.paddingBottom;
    const padding = parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
    scroller.style.paddingBottom = `${padding + tail}px`;
    const restore = () => {
      scroller.style.paddingBottom = previous;
      scroller.removeEventListener('scroll', release);
      clearTail.delete(scroller);
    };
    const release = () => {
      if (scroller.scrollTop <= Math.max(0, scroller.scrollHeight - scroller.clientHeight - tail)) restore();
    };
    clearTail.set(scroller, restore);
    scroller.addEventListener('scroll', release, { passive: true });
  }
  scroller.scrollTop = top;
}
