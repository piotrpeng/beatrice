/**
 * 按视图记住横向或纵向位置，等内容就绪再恢复。切换版式之前可显式记一下旧位置，
 * 免得卸载后浏览器把偏移夹回 0。定位到某条评论时只记录本次位置，不覆盖定位。
 */
import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

const positions = new Map<string, number>();
const MAX_KEYS = 100;

function save(key: string, top: number) {
  positions.delete(key);
  if (positions.size >= MAX_KEYS) positions.delete(positions.keys().next().value!);
  positions.set(key, top);
}

export function savedScrollOffset(key: string): number {
  return positions.get(key) ?? 0;
}

type ScrollRoot = HTMLElement | RefObject<HTMLElement | null> | null;

function elementOf(root: ScrollRoot): HTMLElement | null {
  return root && 'current' in root ? root.current : root;
}

export function useScrollRestore(
  key: string,
  root: ScrollRoot,
  ready: boolean,
  skipRestore = false,
  offset: 'scrollTop' | 'scrollLeft' = 'scrollTop',
) {
  const restored = useRef<{ element: HTMLElement; key: string } | null>(null);
  const restoring = useRef(false);
  const remember = useCallback(() => {
    const el = elementOf(root);
    if (el && ready && !restoring.current) save(key, el[offset]);
  }, [key, offset, ready, root]);

  useLayoutEffect(() => {
    const el = elementOf(root);
    if (!el || !ready) return;
    restoring.current = false;
    let frame = 0;
    let attempts = 0;
    let stable = 0;
    const target = savedScrollOffset(key);
    const tick = () => {
      if (!el.isConnected) return;
      attempts += 1;
      if (Math.abs(el[offset] - target) <= 1) stable += 1;
      else {
        stable = 0;
        el[offset] = target;
      }
      if (stable < 2 && attempts < 30) frame = requestAnimationFrame(tick);
      else restoring.current = false;
    };
    if (restored.current?.element !== el || restored.current.key !== key) {
      restored.current = { element: el, key };
      if (!skipRestore) {
        el[offset] = target;
        if (Math.abs(el[offset] - target) > 1) {
          restoring.current = true;
          frame = requestAnimationFrame(tick);
        }
      }
    }
    const onInput = () => {
      cancelAnimationFrame(frame);
      restoring.current = false;
    };
    el.addEventListener('scroll', remember, { passive: true });
    el.addEventListener('wheel', onInput, { passive: true });
    el.addEventListener('pointerdown', onInput, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener('scroll', remember);
      el.removeEventListener('wheel', onInput);
      el.removeEventListener('pointerdown', onInput);
    };
  }, [key, offset, ready, remember, root, skipRestore]);

  return remember;
}

/** Ref detach happens before a view's contents are removed and can clamp its position. */
export function useScrollCaptureRef<T extends HTMLElement>(
  ref: RefObject<T | null>,
  remember: () => void,
  onAttach?: (element: T | null) => void,
) {
  return useCallback((element: T | null) => {
    const previous = ref.current;
    if (previous === element) return;
    if (previous) remember();
    ref.current = element;
    onAttach?.(element);
  }, [onAttach, ref, remember]);
}

/** 列表的表头和正文共用一个滚动容器时，返回列表要恢复两条轴。 */
export function useListScrollRestore<T extends HTMLElement>(key: string, ref: RefObject<T | null>, ready: boolean) {
  const rememberTop = useScrollRestore(key, ref, ready);
  const rememberLeft = useScrollRestore(`${key}:horizontal`, ref, ready, false, 'scrollLeft');
  const remember = useCallback(() => {
    rememberTop();
    rememberLeft();
  }, [rememberTop, rememberLeft]);
  return useScrollCaptureRef(ref, remember);
}
