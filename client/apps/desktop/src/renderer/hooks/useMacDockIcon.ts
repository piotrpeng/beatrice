import { useEffect } from 'react';

export const DOCK_ICON_KEY = 'appearance.macDockIcon';

export function useApplyStoredMacDockIcon() {
  useEffect(() => {
    if (window.electronAPI?.platform !== 'darwin') return;
    const style = localStorage.getItem(DOCK_ICON_KEY);
    if (style === 'classic' || style === 'rounded') {
      void window.electronAPI.setMacDockIcon?.(style).catch(() => {});
    }
  }, []);
}
