import { ipcMain, screen, type BrowserWindow, type Point, type Rectangle, type WebContents } from 'electron';
import {
  WINDOWS_TRAY_PANEL_ACTIVATE,
  WINDOWS_TRAY_PANEL_CLOSED,
  WINDOWS_TRAY_PANEL_FRAME,
  WINDOWS_TRAY_PANEL_OPEN,
  WINDOWS_TRAY_PANEL_READY,
} from '../shared/windowsTrayPanel.js';

const WIDTH = 340;
const HEIGHT = 532;
const GAP = 8;
const HOVER_DELAY_MS = 350;
const LEAVE_GRACE_MS = 350;
const CURSOR_CHECK_MS = 75;

function contains(rect: Rectangle, point: Point): boolean {
  return point.x >= rect.x && point.x < rect.x + rect.width
    && point.y >= rect.y && point.y < rect.y + rect.height;
}

function resolveAnchor(bounds: Rectangle): Rectangle {
  if (bounds.width > 0 && bounds.height > 0) return bounds;
  const { x, y } = screen.getCursorScreenPoint();
  return { x: x - 12, y: y - 12, width: 24, height: 24 };
}

export function trayPanelBounds(anchor: Rectangle, workArea: Rectangle): Rectangle {
  const width = Math.min(WIDTH, workArea.width);
  const height = Math.min(HEIGHT, workArea.height);
  const right = workArea.x + workArea.width;
  const bottom = workArea.y + workArea.height;
  const above = anchor.y - height - GAP;
  const below = anchor.y + anchor.height + GAP;
  return {
    width,
    height,
    x: Math.max(workArea.x, Math.min(right - width, Math.round(anchor.x + anchor.width / 2 - width / 2))),
    y: Math.max(workArea.y, Math.min(bottom - height, above >= workArea.y ? above : below)),
  };
}

export class WindowsTrayPanel {
  private pending: { sender: WebContents; anchor: Rectangle; timer: NodeJS.Timeout; interactive: boolean } | null = null;
  private child: BrowserWindow | null = null;
  private opener: WebContents | null = null;
  private hoverTimer: NodeJS.Timeout | undefined;
  private cursorTimer: NodeJS.Timeout | undefined;

  constructor(private readonly focusMain: () => unknown) {
    ipcMain.on(WINDOWS_TRAY_PANEL_READY, (event) => {
      if (event.sender !== this.opener || event.senderFrame !== event.sender.mainFrame) return;
      this.ready(event.sender);
    });
    ipcMain.on(WINDOWS_TRAY_PANEL_ACTIVATE, (event) => {
      if (event.sender !== this.opener || event.senderFrame !== event.sender.mainFrame) return;
      this.openMainWindow();
    });
  }

  hover(main: BrowserWindow | null, bounds: Rectangle): void {
    if (this.child || this.pending || this.hoverTimer) return;
    const anchor = resolveAnchor(bounds);
    this.hoverTimer = setTimeout(() => {
      this.hoverTimer = undefined;
      if (contains(anchor, screen.getCursorScreenPoint())) this.open(main, anchor);
    }, HOVER_DELAY_MS);
  }

  toggle(main: BrowserWindow | null, bounds: Rectangle): void {
    if (this.pending || this.child) this.close();
    else this.open(main, resolveAnchor(bounds), true);
  }

  cancelHover(): void {
    clearTimeout(this.hoverTimer);
    this.hoverTimer = undefined;
  }

  openMainWindow(): void {
    this.close();
    this.focusMain();
  }

  private open(main: BrowserWindow | null, anchor: Rectangle, interactive = false): void {
    if (!main || main.isDestroyed() || main.webContents.isLoadingMainFrame()) return;
    const sender = main.webContents;
    const timer = setTimeout(() => this.close(), 1800);
    this.pending = { sender, anchor, timer, interactive };
    sender.send(WINDOWS_TRAY_PANEL_OPEN);
  }

  allow(sender: WebContents, url: string, frameName: string): ReturnType<Parameters<WebContents['setWindowOpenHandler']>[0]> | undefined {
    if (frameName !== WINDOWS_TRAY_PANEL_FRAME) return undefined;
    const request = this.pending;
    if (!request || request.sender !== sender || url !== 'about:blank' || this.child) {
      return { action: 'deny' };
    }
    const workArea = screen.getDisplayMatching(request.anchor).workArea;
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        ...trayPanelBounds(request.anchor, workArea),
        show: false,
        frame: false,
        skipTaskbar: true,
        autoHideMenuBar: true,
        resizable: false,
        maximizable: false,
        minimizable: false,
        fullscreenable: false,
        alwaysOnTop: true,
      },
    };
  }

  attach(sender: WebContents, child: BrowserWindow, frameName: string): void {
    if (frameName !== WINDOWS_TRAY_PANEL_FRAME) return;
    if (this.pending?.sender !== sender || this.child) {
      child.destroy();
      return;
    }
    this.child = child;
    this.opener = sender;
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    child.webContents.on('will-navigate', event => event.preventDefault());
    child.webContents.on('will-attach-webview', event => event.preventDefault());
    child.on('blur', () => {
      if (this.child === child) this.close();
    });
    child.on('closed', () => {
      if (this.child === child) this.close();
    });
  }

  close(): void {
    this.cancelHover();
    this.stopWatchingCursor();
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
    const child = this.child;
    const opener = this.opener;
    this.child = null;
    this.opener = null;
    if (child && !child.isDestroyed()) child.destroy();
    if (opener && !opener.isDestroyed()) opener.send(WINDOWS_TRAY_PANEL_CLOSED);
  }

  private stopWatchingCursor(): void {
    clearInterval(this.cursorTimer);
    this.cursorTimer = undefined;
  }

  private watchCursor(child: BrowserWindow, anchor: Rectangle): void {
    let awaySince: number | null = null;
    this.cursorTimer = setInterval(() => {
      const point = screen.getCursorScreenPoint();
      if (contains(anchor, point) || contains(child.getBounds(), point)) {
        awaySince = null;
        return;
      }

      // Give the pointer time to travel across the gap between the icon and panel.
      awaySince ??= Date.now();
      if (Date.now() - awaySince >= LEAVE_GRACE_MS) this.close();
    }, CURSOR_CHECK_MS);
  }

  private ready(sender: WebContents): void {
    const request = this.pending;
    const child = this.child;
    if (!child || request?.sender !== sender) return;
    clearTimeout(request.timer);
    this.pending = null;
    if (request.interactive) {
      child.show();
      return;
    }
    if (!contains(request.anchor, screen.getCursorScreenPoint())) {
      this.close();
      return;
    }
    child.showInactive();
    this.watchCursor(child, request.anchor);
  }
}
