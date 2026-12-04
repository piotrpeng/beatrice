import { BrowserWindow, dialog, screen, shell, systemPreferences, type Rectangle } from 'electron';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from './appSessionState';

const run = promisify(execFile);
let recording: ChildProcess | undefined;
let selection: BrowserWindow | undefined;
let active = false;
let quitting = false;

const selector = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>html,body{margin:0;width:100%;height:100%;cursor:crosshair;background:#0003}#area{position:fixed;border:2px solid white;display:none;pointer-events:none;box-sizing:border-box}</style><div id="area"></div>`;

const readSelection = `new Promise(resolve => {
  let start;
  const area = document.querySelector('#area');
  const rect = e => ({
    x: Math.min(start.clientX, e.clientX), y: Math.min(start.clientY, e.clientY),
    width: Math.abs(start.clientX - e.clientX), height: Math.abs(start.clientY - e.clientY)
  });
  window.addEventListener('pointerdown', e => {
    if (e.button === 0) {
      start = e;
      e.target.setPointerCapture(e.pointerId);
    }
  });
  window.addEventListener('pointermove', e => {
    if (!start) return;
    const r = rect(e);
    Object.assign(area.style, { display:'block', left:r.x+'px', top:r.y+'px', width:r.width+'px', height:r.height+'px' });
  });
  window.addEventListener('pointerup', e => {
    if (start && e.button === 0) resolve(rect(e));
  });
  window.addEventListener('keydown', e => { if (e.key === 'Escape') resolve(null); });
})`;

export function clipRecordingRegion(rect: Rectangle, content: Rectangle, display: Rectangle): Rectangle | null {
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return null;
  const x = Math.max(content.x, display.x, Math.round(content.x + rect.x));
  const y = Math.max(content.y, display.y, Math.round(content.y + rect.y));
  const right = Math.min(content.x + content.width, display.x + display.width,
    Math.round(content.x + rect.x + rect.width));
  const bottom = Math.min(content.y + content.height, display.y + display.height,
    Math.round(content.y + rect.y + rect.height));
  if (right - x < 16 || bottom - y < 16) return null;
  return { x, y, width: right - x, height: bottom - y };
}

async function selectRegion(): Promise<(Rectangle & { scale: number }) | null> {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const bounds = display.bounds;
  const win = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    skipTaskbar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  selection = win;
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(selector));
    const closed = new Promise<null>((resolve) => win.once('closed', () => resolve(null)));
    const result = win.webContents.executeJavaScript(readSelection) as Promise<Rectangle | null>;
    win.show();
    const rect = await Promise.race([closed, result]);
    if (!rect || win.isDestroyed()) return null;
    const region = clipRecordingRegion(rect, win.getContentBounds(), bounds);
    return region ? { ...region, scale: display.scaleFactor } : null;
  } finally {
    selection = undefined;
    if (!win.isDestroyed()) win.destroy();
  }
}

export function stopMacRegionRecording(): void {
  recording?.kill('SIGINT');
}

export function disposeMacRegionRecording(): void {
  quitting = true;
  if (selection && !selection.isDestroyed()) selection.destroy();
  stopMacRegionRecording();
}

export async function recordMacRegion(owner: BrowserWindow, format: 'mov' | 'gif', chinese: boolean): Promise<string | undefined> {
  if (active || quitting || isAppSessionBoundaryPending()) return;
  active = true;
  const scope = activeOwnerScopeKey();
  const current = () => !quitting && !owner.isDestroyed() && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === scope;
  let temp: string | undefined;
  try {
    if (systemPreferences.getMediaAccessStatus('screen') === 'denied') {
      const answer = await dialog.showMessageBox(owner, {
        type: 'warning',
        message: chinese ? '请允许 Kwork 录制屏幕' : 'Allow Kwork to record your screen',
        buttons: chinese ? ['打开系统设置', '取消'] : ['Open System Settings', 'Cancel'],
        cancelId: 1,
      });
      if (answer.response === 0) {
        await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
      }
      return;
    }
    const region = await selectRegion();
    if (!region || !current()) return;
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kwork-recording-'));
    const movie = path.join(temp, 'screen.mov');
    const dimensions = [region.x, region.y, region.width, region.height].join(',');
    // Let the selection overlay disappear before recording the desktop.
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (!current()) return;
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/sbin/screencapture', [
        '-x', '-v', '-V', format === 'gif' ? '30' : '300', '-R', dimensions, movie,
      ], { stdio: 'ignore' });
      recording = child;
      const scopeMonitor = setInterval(() => {
        if (!current()) {
          clearInterval(scopeMonitor);
          child.kill('SIGINT');
        }
      }, 250);
      scopeMonitor.unref();
      child.once('error', (error) => {
        clearInterval(scopeMonitor);
        reject(error);
      });
      child.once('close', () => {
        clearInterval(scopeMonitor);
        resolve();
      });
    });
    recording = undefined;
    if (!current()) return;
    const stat = await fs.stat(movie);
    if (!stat.size) throw new Error('Empty screen recording');
    const captured = format === 'gif' ? path.join(temp, 'screen.gif') : movie;
    await run(path.join(process.resourcesPath, 'tools/region-gif/xdt-macos-region-gif-helper'), [
      movie, String(region.width), String(region.height), String(region.scale),
      format === 'gif' ? captured : '-',
    ], { timeout: 120_000 });
    if (!current()) return;
    const result = await dialog.showSaveDialog(owner, {
      defaultPath: `kwork-screen.${format}`,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    });
    if (current() && !result.canceled && result.filePath) {
      await fs.copyFile(captured, result.filePath);
      return current() ? result.filePath : undefined;
    }
  } catch {
    if (current()) await dialog.showMessageBox(owner, {
      type: 'warning',
      message: chinese ? '录屏未能保存' : 'Could not save the screen recording',
      detail: chinese ? '请确认屏幕录制权限，然后重新框选录制区域。' : 'Check Screen Recording permission and select the region again.',
    });
  } finally {
    recording = undefined;
    if (temp) await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
    active = false;
  }
}
