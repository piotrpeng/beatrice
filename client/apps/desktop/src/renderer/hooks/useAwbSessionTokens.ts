import { useEffect, useState } from 'react';
import { usageTaskRangeBounds } from '@/components/settings/usage/usageHistoryStats';
import { getAwbUsageGeneration, isAwbUsageConfigured, useAwbUsageGeneration } from './awbUsageIdentity';
import { localDayKey } from './useAwbUsageHistory';
import { subscribeAwbUsageChanges } from './awbUsageEvents';

const BATCH_DELAY_MS = 25;
const BATCH_SIZE = 100;

interface TaskUsage {
  sessionId: string;
  generation: number;
  tokens: number | null;
  failed: boolean;
}

type Listener = (usage: TaskUsage) => void;

const subscribers = new Map<string, Set<Listener>>();
let timer: ReturnType<typeof setTimeout> | undefined;
let reading = false;
let refreshRequested = false;
let unsubscribeChanges: (() => void) | undefined;

function schedule(delay: number): void {
  clearTimeout(timer);
  if (reading || !subscribers.size || document.visibilityState === 'hidden') return;
  timer = setTimeout(() => { void refresh(); }, delay);
}

function requestRefresh(): void {
  refreshRequested = true;
  schedule(BATCH_DELAY_MS);
}

async function refresh(): Promise<void> {
  if (!isAwbUsageConfigured() || document.visibilityState === 'hidden') return;
  reading = true;
  refreshRequested = false;
  const generation = getAwbUsageGeneration();
  const ids = [...subscribers.keys()];
  const { start, end } = usageTaskRangeBounds('30d', localDayKey(new Date()));
  try {
    for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
      if (generation !== getAwbUsageGeneration() || !subscribers.size) break;
      const batch = ids.slice(offset, offset + BATCH_SIZE).filter(id => subscribers.has(id));
      if (!batch.length) continue;
      let totals: Record<string, unknown> | undefined;
      try {
        const response = await window.electronAPI.awb.rpc('personal_usage_task_totals', {
          session_ids: batch, start_date: start, end_date: end,
        });
        const result = response.result as { totals?: unknown; errors?: unknown } | null;
        if (result?.totals && typeof result.totals === 'object' &&
            Array.isArray(result.errors) && result.errors.length === 0) {
          totals = result.totals as Record<string, unknown>;
        }
      } catch {
        // This batch will be retried on the next refresh.
      }
      if (generation !== getAwbUsageGeneration()) break;
      for (const sessionId of batch) {
        const raw = totals && Object.hasOwn(totals, sessionId) ? totals[sessionId] : undefined;
        const valid = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0;
        const usage = { sessionId, generation, tokens: valid ? raw : null,
          failed: !totals || (raw !== undefined && !valid) };
        subscribers.get(sessionId)?.forEach(listener => listener(usage));
      }
    }
  } finally {
    reading = false;
    if (refreshRequested) schedule(BATCH_DELAY_MS);
    else {
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      schedule(midnight.getTime() - Date.now());
    }
  }
}

/** One account-scoped refresh shared by the footer and mounted task rows/cards. */
export function useAwbSessionTokens(sessionId: string | undefined) {
  const generation = useAwbUsageGeneration(Boolean(sessionId));
  const [usage, setUsage] = useState<TaskUsage | null>(null);
  useEffect(() => {
    if (!sessionId || !isAwbUsageConfigured() || !window.electronAPI?.awb?.rpc) return;
    if (!subscribers.size) {
      unsubscribeChanges = subscribeAwbUsageChanges(['personal_usage:changed'], requestRefresh);
    }
    const listeners = subscribers.get(sessionId) ?? new Set<Listener>();
    const listener: Listener = next => setUsage(previous =>
      previous && previous.sessionId === next.sessionId && previous.generation === next.generation &&
      previous.tokens === next.tokens && previous.failed === next.failed ? previous : next,
    );
    listeners.add(listener);
    subscribers.set(sessionId, listeners);
    requestRefresh();
    return () => {
      listeners.delete(listener);
      if (!listeners.size) subscribers.delete(sessionId);
      if (!subscribers.size) {
        clearTimeout(timer);
        unsubscribeChanges?.();
        unsubscribeChanges = undefined;
      }
    };
  }, [sessionId, generation]);

  return usage && usage.sessionId === sessionId && usage.generation === generation ? usage : null;
}
