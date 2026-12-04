// Modified by the Kwork project.
import { createContext, useSyncExternalStore } from 'react';

import { getDataOwnerGeneration, subscribeDataOwner } from '@/contexts/dataOwnerGeneration';

const modeChanged = 'kwork:solo-inbox-mode';

function subscribe(listener: () => void) {
  window.addEventListener(modeChanged, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(modeChanged, listener);
    window.removeEventListener('storage', listener);
  };
}

export const TaskInboxUnreadReporter = createContext<((unread: boolean) => void) | null>(null);

export function useTaskListMode() {
  const dataOwnerId = useSyncExternalStore(subscribeDataOwner, () => getDataOwnerGeneration().dataOwnerId);
  const key = dataOwnerId && `kwork.solo-inbox.view:${dataOwnerId}`;
  const mode = useSyncExternalStore(subscribe, () => key && localStorage.getItem(key) === 'inbox' ? 'inbox' : 'tasks');
  return {
    mode,
    ready: Boolean(key),
    setMode(next: 'tasks' | 'inbox') {
      if (!key) return;
      localStorage.setItem(key, next);
      window.dispatchEvent(new Event(modeChanged));
    },
  };
}
