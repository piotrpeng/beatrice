// Modified by the Kwork project.
import { useEffect, useState } from 'react';

export function useMacFullscreen(): boolean {
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const api = window.electronAPI;
    if (api?.platform !== 'darwin') return;
    let acceptInitialState = true;
    const unsubscribe = api.onFullscreenChange?.((value) => {
      acceptInitialState = false;
      setFullscreen(value);
    });
    void api.getFullscreenState?.().then((value) => {
      if (acceptInitialState) setFullscreen(value);
    }).catch(() => {});
    return () => {
      acceptInitialState = false;
      unsubscribe?.();
    };
  }, []);
  return fullscreen;
}
