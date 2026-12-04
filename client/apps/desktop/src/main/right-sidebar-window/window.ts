/**
 * createRightSidebarWindow —— 右侧栏子窗口的 BrowserWindow 工厂。
 *
 * frame / 外链守卫 / acceptFirstMouse 复刻 secondary-windows.ts(会话多开副窗),
 * 差异点:
 *  - `webviewTag: true`:内嵌浏览器 plugin 需要 <webview>(副窗没有 RSB 不需要)
 *  - 独立的窗口位置记忆文件 right-sidebar-window-state.json(不与主窗 window-state.json 串)
 *  - 启动参数 `?sidebarWindow=1` + hash `/sidebar-window`:renderer 单入口,
 *    router 据此只挂 SidebarWindowLayout(不挂 MainLayout 完整壳)
 *
 * `createSidebarHostWindow` 是整栏子窗口与单页签弹出窗口(sidebar-tab-window/window.ts)
 * 共用的工厂:两种窗口承载同一套侧栏插件(webview / 文件浏览器 …),主 preload、
 * 安全字段、外链守卫与崩溃隔离登记完全相同,只有启动参数、尺寸、位置记忆文件与
 * 展示时机不同。
 */
// Modified by the Kwork project.

import { BrowserWindow, app, nativeTheme } from 'electron';
import path from 'node:path';
import windowStateKeeper from 'electron-window-state';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { createLogger } from '../logger.js';
import { markAppContentWindow } from '../windowFocusClassifier.js';
import { readWindowBehaviorSettings } from '../window-behavior-settings-store.js';
import { installExternalLinkGuards } from '../secondary-windows.js';
import { installSelectionContextMenu } from '../selection-context-menu.js';
import { applyAppearanceToWindow } from '../appearance-settings-ipc.js';
import { markRsbWindowWebContentsId } from './registry.js';
import { lockWindowTitle } from '../windowTitle.js';
import { installWindowHiddenBroadcast } from '../windowHiddenBroadcast.js';

const log = createLogger('right-sidebar-window');

export interface CreateRightSidebarWindowOptions {
  /**
   * 建窗是不是用户当次手势要求的。缺省 true = 首帧就绪后 show()(拿焦点)。
   * false(插件 preview / agent 自动化)走 showInactive():窗口照常出现在原位,
   * 但不夺走用户当前前台应用的焦点。
   */
  userInitiated?: boolean;
}

export interface SidebarHostWindowOptions {
  /** 启动 URL 查询参数;renderer 据此分流(`sidebarWindow=1` 必须在内)。 */
  query: Record<string, string>;
  /** 窗口位置记忆文件名(userData 下)。 */
  stateFile: string;
  defaultWidth: number;
  defaultHeight: number;
  minWidth: number;
  minHeight: number;
  /**
   * 同类窗口已开 N 扇时的层叠偏移序号:多扇弹出窗口共用一份位置记忆,不偏移会
   * 完全重叠、用户以为只弹出了一扇。0 = 原位。
   */
  cascadeIndex?: number;
  /**
   * ready-to-show 时怎么展示:'show'(拿焦点)/ 'inactive'(不抢焦点)/ false(不展示,
   * 由 controller 的就绪握手决定何时 show)。
   */
  showOnReady: 'show' | 'inactive' | false;
  /** 日志标签。 */
  logLabel: string;
}

const CASCADE_STEP_PX = 28;

export function createRightSidebarWindow(
  options: CreateRightSidebarWindowOptions = {},
): BrowserWindow {
  return createSidebarHostWindow({
    query: { sidebarWindow: '1' },
    stateFile: 'right-sidebar-window-state.json',
    defaultWidth: 520,
    defaultHeight: 860,
    minWidth: 360,
    minHeight: 480,
    showOnReady: options.userInitiated !== false ? 'show' : 'inactive',
    logLabel: 'right-sidebar window',
  });
}

export function createSidebarHostWindow(options: SidebarHostWindowOptions): BrowserWindow {
  const platformOptions =
    process.platform === 'darwin'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 12, y: 16 } }
      : { frame: false };
  const bgColor = nativeTheme.shouldUseDarkColors ? '#1f1f1e' : '#f8f8f6';

  // 与主窗 / 副窗保持 acceptFirstMouse 一致(见 secondary-windows.ts 同款注释)。
  const swallowActivationClick = readWindowBehaviorSettings().swallowActivationClick;

  const windowState = windowStateKeeper({
    defaultWidth: options.defaultWidth,
    defaultHeight: options.defaultHeight,
    file: options.stateFile,
    // The window is prewarmed while hidden on every launch. Restoring either
    // presentation mode can make Electron show it before the controller opens it.
    maximize: false,
    fullScreen: false,
  });

  const cascade = (options.cascadeIndex ?? 0) * CASCADE_STEP_PX;

  const win = new BrowserWindow({
    x: windowState.x === undefined ? undefined : windowState.x + cascade,
    y: windowState.y === undefined ? undefined : windowState.y + cascade,
    width: windowState.width,
    height: windowState.height,
    minWidth: options.minWidth,
    minHeight: options.minHeight,
    title: BRAND_NAME,
    icon: app.isPackaged
      ? path.join(process.resourcesPath, 'icon.png')
      : path.join(__dirname, '../../resources/icon.png'),
    autoHideMenuBar: true,
    show: false,
    backgroundColor: bgColor,
    acceptFirstMouse: !swallowActivationClick,
    ...platformOptions,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      spellcheck: false,
      webviewTag: true,
    },
  });
  markRsbWindowWebContentsId(win.webContents.id);
  markAppContentWindow(win);
  lockWindowTitle(win);
  installWindowHiddenBroadcast(win);
  applyAppearanceToWindow(win);
  win.webContents.on('did-finish-load', () => {
    if (win.isDestroyed()) return;
    applyAppearanceToWindow(win);
  });
  installSelectionContextMenu(win);
  windowState.manage(win);

  installExternalLinkGuards(win);

  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    if (options.showOnReady === 'show') win.show();
    else if (options.showOnReady === 'inactive') win.showInactive();
  });

  const hash = '/sidebar-window';
  const viteDevServerUrl = !app.isPackaged && MAIN_WINDOW_VITE_DEV_SERVER_URL ? MAIN_WINDOW_VITE_DEV_SERVER_URL : null;
  if (viteDevServerUrl) {
    const url = new URL(viteDevServerUrl);
    for (const [key, value] of Object.entries(options.query)) url.searchParams.set(key, value);
    url.hash = hash;
    void win.loadURL(url.toString());
  } else {
    void win.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), {
      query: options.query,
      hash,
    });
  }

  log.info(`${options.logLabel} created`);
  return win;
}
