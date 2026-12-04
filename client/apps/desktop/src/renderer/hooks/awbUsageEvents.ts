import { useEffect } from 'react';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import type { TeamEvent } from '@/features/team/events';

type PersonalEvent = 'feedback_updates:changed' | 'personal_usage:changed' | 'personal_quota:changed' | 'node_usage:changed';

export function subscribeAwbUsageChanges(types: readonly PersonalEvent[], changed: () => void): () => void {
  const team = window.electronAPI?.team;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const off = team?.onEvent?.((raw, ownerStamp?: unknown) => {
    if (!isDataOwnerPushCurrent(ownerStamp)) return;
    const event = raw as TeamEvent | null;
    if (!event || (event.type !== 'reset' && !(event.type === 'connection' && event.state === 'open') &&
        !types.includes(event.type as PersonalEvent))) return;
    if (timer === undefined) timer = setTimeout(() => { timer = undefined; changed(); }, 50);
  });
  void team?.startEvents?.().catch(() => {});
  const onVisible = () => { if (document.visibilityState === 'visible') changed(); };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', changed);
  return () => {
    clearTimeout(timer);
    off?.();
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', changed);
  };
}

const PERSONAL_USAGE = ['personal_usage:changed'] as const;
export function useAwbPersonalUsageChanges(changed: () => void, enabled = true): void {
  useEffect(() => enabled ? subscribeAwbUsageChanges(PERSONAL_USAGE, changed) : undefined, [changed, enabled]);
}
