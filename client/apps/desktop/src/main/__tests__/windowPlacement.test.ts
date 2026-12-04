import { describe, expect, it, vi } from 'vitest';

import { restoreWindowPlacement, snapshotWindowPlacement } from '../notificationService';

function fakeWindow(state: {
  fullscreen?: boolean;
  maximized?: boolean;
  minimized?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}) {
  let fullscreen = state.fullscreen ?? false;
  let maximized = state.maximized ?? false;
  let minimized = state.minimized ?? false;
  let bounds = state.bounds ?? { x: 40, y: 50, width: 1200, height: 800 };
  return {
    isFullScreen: () => fullscreen,
    isSimpleFullScreen: () => false,
    isMaximized: () => maximized,
    isMinimized: () => minimized,
    getBounds: () => ({ ...bounds }),
    restore: vi.fn(() => {
      minimized = false;
    }),
    setFullScreen: vi.fn((next: boolean) => {
      fullscreen = next;
    }),
    maximize: vi.fn(() => {
      maximized = true;
    }),
    unmaximize: vi.fn(() => {
      maximized = false;
    }),
    setBounds: vi.fn((next: typeof bounds) => {
      bounds = { ...next };
    }),
  };
}

describe('window placement snapshot', () => {
  it('restores fullscreen without rewriting bounds', () => {
    const win = fakeWindow({
      fullscreen: false,
      bounds: { x: 10, y: 20, width: 800, height: 600 },
    });
    restoreWindowPlacement(win as never, {
      fullscreen: true,
      maximized: false,
      bounds: { x: 10, y: 20, width: 800, height: 600 },
    });
    expect(win.setFullScreen).toHaveBeenCalledWith(true);
    expect(win.maximize).not.toHaveBeenCalled();
    expect(win.setBounds).not.toHaveBeenCalled();
  });

  it('restores a normal window to the remembered bounds', () => {
    const win = fakeWindow({
      fullscreen: true,
      maximized: false,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    });
    const placement = {
      fullscreen: false,
      maximized: false,
      bounds: { x: 120, y: 80, width: 1280, height: 720 },
    };
    restoreWindowPlacement(win as never, placement);
    expect(win.setFullScreen).toHaveBeenCalledWith(false);
    expect(win.setBounds).toHaveBeenCalledWith(placement.bounds);
  });

  it('snapshots fullscreen separately from maximized', () => {
    const win = fakeWindow({ fullscreen: true, maximized: true });
    expect(snapshotWindowPlacement(win as never)).toEqual({
      fullscreen: true,
      maximized: false,
      bounds: { x: 40, y: 50, width: 1200, height: 800 },
    });
  });
});
