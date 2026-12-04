import { EventEmitter } from 'node:events';
import type { BrowserWindow, WebContents } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WINDOWS_TRAY_PANEL_ACTIVATE, WINDOWS_TRAY_PANEL_CLOSED, WINDOWS_TRAY_PANEL_FRAME,
  WINDOWS_TRAY_PANEL_OPEN, WINDOWS_TRAY_PANEL_READY,
} from '../../shared/windowsTrayPanel';

const { listeners, getCursorScreenPoint } = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown) => void>(),
  getCursorScreenPoint: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { on: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener) },
  screen: {
    getCursorScreenPoint,
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 860 } }),
  },
}));
import { WindowsTrayPanel, trayPanelBounds } from '../windowsTrayPanel';

function fixture() {
  const focusMain = vi.fn();
  const mainFrame = {};
  const sender = {
    mainFrame,
    send: vi.fn(),
    isLoadingMainFrame: () => false,
    isDestroyed: () => false,
  } as unknown as WebContents;
  const main = { webContents: sender, isDestroyed: () => false } as BrowserWindow;
  const child = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() }),
    showInactive: vi.fn(), isDestroyed: () => false,
    getBounds: () => ({ x: 1260, y: 330, width: 340, height: 532 }),
    destroy: vi.fn(() => child.emit('closed')),
  });
  const panel = new WindowsTrayPanel(focusMain);
  const anchor = { x: 1510, y: 870, width: 18, height: 18 };
  getCursorScreenPoint.mockReturnValue({ x: 1515, y: 875 });
  return { panel, main, sender, child, focusMain, anchor, event: { sender, senderFrame: mainFrame } };
}

afterEach(() => { vi.useRealTimers(); });

describe('Windows tray panel', () => {
  it('fits above a bottom tray and clamps to a monitor with negative coordinates', () => {
    const result = trayPanelBounds(
      { x: -20, y: 1045, width: 16, height: 16 },
      { x: -1920, y: 0, width: 1920, height: 1040 },
    );
    expect(result).toEqual({ x: -340, y: 505, width: 340, height: 532 });
  });

  it('fits below a top tray and confines itself to small displays', () => {
    expect(trayPanelBounds(
      { x: 0, y: 10, width: 20, height: 18 },
      { x: 0, y: 30, width: 320, height: 400 },
    )).toEqual({ x: 0, y: 30, width: 320, height: 400 });
  });

  it('only opens for a tray request and accepts ready and activation from the opener main frame', () => {
    vi.useFakeTimers();
    const { panel, main, sender, child, focusMain, anchor, event } = fixture();
    expect(panel.allow(sender, 'about:blank', WINDOWS_TRAY_PANEL_FRAME)).toEqual({ action: 'deny' });
    panel.hover(main, anchor);
    vi.advanceTimersByTime(350);
    expect(sender.send).toHaveBeenCalledWith(WINDOWS_TRAY_PANEL_OPEN);
    listeners.get(WINDOWS_TRAY_PANEL_ACTIVATE)?.(event);
    expect(focusMain).not.toHaveBeenCalled();
    expect(panel.allow(sender, 'https://example.com', WINDOWS_TRAY_PANEL_FRAME)).toEqual({ action: 'deny' });
    expect(panel.allow(sender, 'about:blank', WINDOWS_TRAY_PANEL_FRAME)).toMatchObject({ action: 'allow' });
    panel.attach(sender, child as unknown as BrowserWindow, WINDOWS_TRAY_PANEL_FRAME);
    listeners.get(WINDOWS_TRAY_PANEL_READY)?.({ sender, senderFrame: {} });
    expect(child.showInactive).not.toHaveBeenCalled();
    listeners.get(WINDOWS_TRAY_PANEL_READY)?.(event);
    expect(child.showInactive).toHaveBeenCalledOnce();
    listeners.get(WINDOWS_TRAY_PANEL_ACTIVATE)?.(event);
    expect(child.destroy).toHaveBeenCalledOnce();
    expect(sender.send).toHaveBeenCalledWith(WINDOWS_TRAY_PANEL_CLOSED);
    expect(focusMain).toHaveBeenCalledOnce();
  });

  it('dismisses the visible panel when focus moves away', () => {
    vi.useFakeTimers();
    const { panel, main, sender, child, focusMain, anchor, event } = fixture();
    panel.hover(main, anchor);
    vi.advanceTimersByTime(350);
    panel.attach(sender, child as unknown as BrowserWindow, WINDOWS_TRAY_PANEL_FRAME);
    listeners.get(WINDOWS_TRAY_PANEL_READY)?.(event);
    child.emit('blur');
    expect(child.destroy).toHaveBeenCalledOnce();
    expect(sender.send).toHaveBeenCalledWith(WINDOWS_TRAY_PANEL_CLOSED);
    expect(focusMain).not.toHaveBeenCalled();
  });

  it('opens without focus after hovering, stays open across the gap and closes outside', () => {
    vi.useFakeTimers();
    const { panel, main, sender, child, focusMain, anchor, event } = fixture();
    panel.hover(main, anchor);
    vi.advanceTimersByTime(350);
    expect(sender.send).toHaveBeenCalledWith(WINDOWS_TRAY_PANEL_OPEN);
    panel.attach(sender, child as unknown as BrowserWindow, WINDOWS_TRAY_PANEL_FRAME);
    listeners.get(WINDOWS_TRAY_PANEL_READY)?.(event);
    expect(child.showInactive).toHaveBeenCalledOnce();

    getCursorScreenPoint.mockReturnValue({ x: 1515, y: 865 });
    panel.cancelHover();
    vi.advanceTimersByTime(200);
    getCursorScreenPoint.mockReturnValue({ x: 1515, y: 800 });
    vi.advanceTimersByTime(500);
    expect(child.destroy).not.toHaveBeenCalled();

    getCursorScreenPoint.mockReturnValue({ x: 100, y: 100 });
    vi.advanceTimersByTime(500);
    expect(child.destroy).toHaveBeenCalledOnce();
    expect(focusMain).not.toHaveBeenCalled();
  });

  it('cancels a short hover and closes the preview when the user opens the main window', () => {
    vi.useFakeTimers();
    const { panel, main, sender, child, focusMain, anchor, event } = fixture();
    panel.hover(main, anchor);
    panel.cancelHover();
    vi.advanceTimersByTime(350);
    expect(sender.send).not.toHaveBeenCalled();

    panel.hover(main, anchor);
    vi.advanceTimersByTime(350);
    panel.attach(sender, child as unknown as BrowserWindow, WINDOWS_TRAY_PANEL_FRAME);
    listeners.get(WINDOWS_TRAY_PANEL_READY)?.(event);
    panel.openMainWindow();
    expect(child.destroy).toHaveBeenCalledOnce();
    expect(focusMain).toHaveBeenCalledOnce();
  });

  it('keeps the main window hidden if the renderer never opens the panel', () => {
    vi.useFakeTimers();
    const { panel, main, anchor, focusMain } = fixture();
    panel.hover(null, anchor);
    vi.advanceTimersByTime(350);
    panel.hover(main, anchor);
    vi.advanceTimersByTime(350);
    vi.advanceTimersByTime(1800);
    expect(focusMain).not.toHaveBeenCalled();
  });
});
