import { useSyncExternalStore } from 'react';

export const isTeamWindowForeground = (): boolean => document.visibilityState === 'visible' && document.hasFocus();

function subscribe(listener: () => void): () => void {
  window.addEventListener('focus', listener);
  window.addEventListener('blur', listener);
  document.addEventListener('visibilitychange', listener);
  return () => {
    window.removeEventListener('focus', listener);
    window.removeEventListener('blur', listener);
    document.removeEventListener('visibilitychange', listener);
  };
}

export function useTeamWindowForeground(): boolean {
  return useSyncExternalStore(subscribe, isTeamWindowForeground);
}
