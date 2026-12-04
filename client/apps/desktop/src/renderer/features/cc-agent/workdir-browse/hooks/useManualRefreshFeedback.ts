/**
 * 手动刷新按钮的最短转圈反馈。RPC 经常几十毫秒就回来，没有这段等待
 * 图标几乎不转，用户会觉得按钮没点到。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export const MIN_REFRESH_FEEDBACK_MS = 400;

export function useManualRefreshFeedback() {
  const [isRefreshing, setIsRefreshing] = useState(false);
  const lockRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const run = useCallback(async (work: () => Promise<unknown>) => {
    if (lockRef.current) return;
    lockRef.current = true;
    setIsRefreshing(true);
    const started = Date.now();
    try {
      await work();
    } finally {
      const wait = Math.max(0, MIN_REFRESH_FEEDBACK_MS - (Date.now() - started));
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        lockRef.current = false;
        setIsRefreshing(false);
      }, wait);
    }
  }, []);

  return { isRefreshing, run };
}
