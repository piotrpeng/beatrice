import { useSyncExternalStore } from 'react';

const NARROW_QUERY = '(max-width: 1099px)';

/**
 * 窗口是否窄于 1100px（跟着窗口大小变）。Team 的窄窗口布局都按这一个断点；
 * 照 Multica 用别的断点的（设置页 768）传自己的 media query。
 */
export function useNarrowWindow(query = NARROW_QUERY): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mq = window.matchMedia?.(query);
      mq?.addEventListener('change', onChange);
      return () => mq?.removeEventListener('change', onChange);
    },
    () => window.matchMedia?.(query).matches ?? false,
  );
}
