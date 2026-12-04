// Modified by the Kwork project.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserWindow } from 'electron';

import type { VoiceInputShortcut } from '../../../shared/voiceInputData.js';
import type { GlobalVoiceInputIpcDeps } from '../global.js';

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const registeredShortcuts = new Map<string, () => void>();
  const focusedWindowMainFrame = { url: 'http://localhost:5173/index.html' };
  const focusedWindow = {
    id: 10,
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    isFocused: vi.fn(() => true),
    webContents: {
      id: 42,
      isDestroyed: vi.fn(() => false),
      send: vi.fn(),
      mainFrame: focusedWindowMainFrame,
      once: vi.fn(),
    },
  };
  const recordingEvent = {
    sender: focusedWindow.webContents,
    senderFrame: focusedWindowMainFrame,
  };
  const mainWindowMainFrame = { url: 'http://localhost:5173/index.html' };
  const mainWindowIsDestroyed = vi.fn(() => false);
  const mainWindowIsFocused = vi.fn(() => true);
  const mainWindowWebContents = { id: 7, mainFrame: mainWindowMainFrame, once: vi.fn() };
  const mainWindow = {
    id: 1,
    isDestroyed: mainWindowIsDestroyed,
    isFocused: mainWindowIsFocused,
    webContents: mainWindowWebContents,
  };
  const settingsEvent = { sender: mainWindowWebContents, senderFrame: mainWindowMainFrame };
  const secondaryAppWindowMainFrame = { url: 'http://localhost:5173/index.html' };
  const secondaryAppWindowWebContents = { id: 21, mainFrame: secondaryAppWindowMainFrame, once: vi.fn() };
  const secondaryAppWindowIsFocused = vi.fn(() => true);
  const secondaryAppWindow = {
    id: 3,
    isDestroyed: vi.fn(() => false),
    isFocused: secondaryAppWindowIsFocused,
    webContents: secondaryAppWindowWebContents,
  };
  const secondaryAppWindowEvent = {
    sender: secondaryAppWindowWebContents,
    senderFrame: secondaryAppWindowMainFrame,
  };
  const isSecondaryAppWindow = vi.fn((win: unknown) => win === focusedWindow);
  const ghostPanelMainFrame = { url: 'http://localhost:5173/index.html' };
  const ghostPanelWindow = {
    id: 5,
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => true),
    webContents: {
      id: 99,
      isDestroyed: vi.fn(() => false),
      send: vi.fn(),
      mainFrame: ghostPanelMainFrame,
      once: vi.fn(),
    },
  };
  const secondaryWindowEvent = {
    sender: ghostPanelWindow.webContents,
    senderFrame: ghostPanelMainFrame,
  };
  const assertTrustedAppRenderer = vi.fn();
  const updateSettings = vi.fn();
  let storedShortcut: VoiceInputShortcut | null = null;
  const setStoredShortcut = (shortcut: VoiceInputShortcut | null): void => { storedShortcut = shortcut; };
  const getSettings = vi.fn((): { shortcut: VoiceInputShortcut | null } => ({ shortcut: storedShortcut }));
  const getMainWindow = vi.fn(() => mainWindow as unknown as BrowserWindow);
  const ipcDeps: GlobalVoiceInputIpcDeps = {
    getMainWindow,
    isSecondaryAppWindow: isSecondaryAppWindow as unknown as GlobalVoiceInputIpcDeps['isSecondaryAppWindow'],
  };
  const registerShortcut = vi.fn((accelerator: string) => {
    void accelerator;
    return true;
  });

  return {
    handlers,
    registeredShortcuts,
    focusedWindow,
    recordingEvent,
    mainWindow,
    mainWindowIsDestroyed,
    mainWindowIsFocused,
    secondaryAppWindowIsFocused,
    settingsEvent,
    secondaryWindowEvent,
    ghostPanelWindow,
    secondaryAppWindow,
    secondaryAppWindowWebContents,
    secondaryAppWindowEvent,
    isSecondaryAppWindow,
    assertTrustedAppRenderer,
    getMainWindow,
    ipcDeps,
    updateSettings,
    getSettings,
    setStoredShortcut,
    registerShortcut,
  };
});

vi.mock('electron', () => ({
  app: {
    focus: vi.fn(),
    getPath: vi.fn(() => '/tmp/xdt-maker-test'),
    isPackaged: false,
    once: vi.fn(),
    on: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [mocks.focusedWindow, mocks.mainWindow, mocks.ghostPanelWindow]),
    getFocusedWindow: vi.fn(() => mocks.focusedWindow),
    fromWebContents: vi.fn((contents: unknown) => {
      if (contents === mocks.mainWindow.webContents) return mocks.mainWindow;
      if (contents === mocks.secondaryAppWindowWebContents) return mocks.secondaryAppWindow;
      if (contents === mocks.focusedWindow.webContents) return mocks.focusedWindow;
      if (contents === mocks.ghostPanelWindow.webContents) return mocks.ghostPanelWindow;
      return null;
    }),
  },
  clipboard: {},
  globalShortcut: {
    register: vi.fn((accelerator: string, callback: () => void) => {
      if (!mocks.registerShortcut(accelerator)) return false;
      mocks.registeredShortcuts.set(accelerator, callback);
      return true;
    }),
    unregister: vi.fn((accelerator: string) => {
      mocks.registeredShortcuts.delete(accelerator);
    }),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    }),
    on: vi.fn(),
  },
  screen: {
    getPrimaryDisplay: vi.fn(() => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } })),
    getDisplayNearestPoint: vi.fn(() => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } })),
  },
  shell: {
    openExternal: vi.fn(),
  },
  systemPreferences: {
    isTrustedAccessibilityClient: vi.fn(() => true),
  },
}));

vi.mock('../index.js', () => ({
  prewarmVoiceInputProvider: vi.fn(() => Promise.resolve()),
}));

vi.mock('../VoiceInputDataStore.js', () => ({
  voiceInputDataStore: {
    updateSettings: mocks.updateSettings,
    getSettings: mocks.getSettings,
  },
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: mocks.assertTrustedAppRenderer,
}));

let setTimeoutSpy: { mockRestore: () => void } | null = null;
const originalPlatform = process.platform;

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

const f16Shortcut: VoiceInputShortcut = {
  trigger: 'keyboard',
  code: 'F16',
  key: 'F16',
  modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
};
const bareRightOption: VoiceInputShortcut = {
  trigger: 'modifier',
  code: 'AltRight',
  key: 'AltRight',
  modifiers: { meta: false, ctrl: false, alt: true, shift: false, fn: false },
};

async function registerIpc(): Promise<void> {
  const { registerGlobalVoiceInputIpc } = await import('../global.js');
  registerGlobalVoiceInputIpc(mocks.ipcDeps);
}

describe('voice input global shortcut registration', () => {
  beforeEach(() => {
    vi.resetModules();
    setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(() => 0 as unknown as ReturnType<typeof setTimeout>);
    mocks.handlers.clear();
    mocks.registeredShortcuts.clear();
    mocks.focusedWindow.webContents.send.mockClear();
    mocks.ghostPanelWindow.webContents.send.mockClear();
    mocks.assertTrustedAppRenderer.mockReset();
    mocks.mainWindowIsDestroyed.mockReset();
    mocks.mainWindowIsDestroyed.mockReturnValue(false);
    mocks.mainWindowIsFocused.mockReset();
    mocks.mainWindowIsFocused.mockReturnValue(true);
    mocks.secondaryAppWindowIsFocused.mockReset();
    mocks.secondaryAppWindowIsFocused.mockReturnValue(true);
    mocks.getMainWindow.mockReset();
    mocks.getMainWindow.mockReturnValue(mocks.mainWindow as unknown as BrowserWindow);
    mocks.isSecondaryAppWindow.mockReset();
    mocks.isSecondaryAppWindow.mockImplementation((win: unknown) => win === mocks.focusedWindow);
    mocks.secondaryAppWindowWebContents.once.mockReset();
    mocks.mainWindow.webContents.once.mockReset();
    mocks.getSettings.mockClear();
    mocks.setStoredShortcut(null);
    mocks.updateSettings.mockReset();
    mocks.updateSettings.mockImplementation((patch: unknown) => ({ shortcut: null, ...(patch as object) }));
    mocks.registerShortcut.mockReset();
    mocks.registerShortcut.mockReturnValue(true);
    setPlatform('win32');
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    setTimeoutSpy?.mockRestore();
    setTimeoutSpy = null;
  });

  it('registers F16 through Electron globalShortcut and routes the press to the focused renderer', async () => {
    await registerIpc();

    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');
    expect(setShortcut).toBeTypeOf('function');

    mocks.setStoredShortcut(f16Shortcut);
    await setShortcut?.({}, f16Shortcut);

    expect(mocks.registeredShortcuts.has('F16')).toBe(true);

    mocks.registeredShortcuts.get('F16')?.();

    expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
      'voice-input:global-shortcut-trigger',
      expect.objectContaining({ id: expect.any(String) }),
    );
  });

  it('keeps the previous Electron shortcut registered when the replacement is rejected', async () => {
    await registerIpc();
    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');

    const replacement: VoiceInputShortcut = {
      trigger: 'keyboard',
      code: 'F17',
      key: 'F17',
      modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
    };

    mocks.setStoredShortcut(f16Shortcut);
    await setShortcut?.({}, f16Shortcut);
    mocks.registerShortcut.mockReturnValueOnce(false);
    mocks.setStoredShortcut(replacement);
    const result = await setShortcut?.({}, replacement);

    expect(result).toMatchObject({ ok: false });
    expect(mocks.registeredShortcuts.has('F16')).toBe(true);
    expect(mocks.registeredShortcuts.has('F17')).toBe(false);
  });

  // Fn / 裸修饰键的全局监听依赖 macOS native helper,桌面上已不存在。
  it('rejects Fn and modifier shortcuts as mac-only', async () => {
    await registerIpc();
    const updateShortcut = mocks.handlers.get('voice-input:settings:update-shortcut');

    const result = await updateShortcut?.({}, bareRightOption);

    // 主进程这条分支只返回 error 文案、不带 errorCode(渲染端也只读 error)。
    expect(result).toMatchObject({ ok: false });
    expect((result as { error?: string }).error).toMatch(/only available on macOS/);
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it('drops accelerator triggers while another window is recording', async () => {
    await registerIpc();
    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');

    await setShortcut?.(mocks.recordingEvent, null, { suspend: true });
    mocks.setStoredShortcut(f16Shortcut);
    await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, f16Shortcut);
    expect(mocks.registeredShortcuts.has('F16')).toBe(true);
    mocks.focusedWindow.webContents.send.mockClear();

    mocks.registeredShortcuts.get('F16')?.();

    expect(mocks.focusedWindow.webContents.send).not.toHaveBeenCalledWith(
      'voice-input:global-shortcut-trigger',
      expect.anything(),
    );
  });

  it('resumes triggers once the recorder closes', async () => {
    await registerIpc();
    const setShortcut = mocks.handlers.get('voice-input:global-shortcut:set');

    await setShortcut?.(mocks.recordingEvent, null, { suspend: true });
    mocks.setStoredShortcut(f16Shortcut);
    await mocks.handlers.get('voice-input:settings:update-shortcut')?.({}, f16Shortcut);
    await mocks.handlers.get('voice-input:modifier-shortcut-recording:stop')?.(mocks.recordingEvent);
    mocks.focusedWindow.webContents.send.mockClear();

    mocks.registeredShortcuts.get('F16')?.();

    expect(mocks.focusedWindow.webContents.send).toHaveBeenCalledWith(
      'voice-input:global-shortcut-trigger',
      expect.objectContaining({ id: expect.any(String) }),
    );
  });

  describe('stale global shortcut sync echoes', () => {
    it('ignores a non-null sync that does not match the persisted shortcut', async () => {
      await registerIpc();
      mocks.setStoredShortcut(f16Shortcut);

      const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, bareRightOption);

      expect(result).toMatchObject({ ok: true });
      expect(mocks.registeredShortcuts.size).toBe(0);
    });

    it('still applies a sync that matches the persisted shortcut', async () => {
      await registerIpc();
      mocks.setStoredShortcut(f16Shortcut);

      await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f16Shortcut);

      expect(mocks.registeredShortcuts.has('F16')).toBe(true);
    });

    it('ignores a stale null sync that is not an explicit suspend', async () => {
      await registerIpc();
      mocks.setStoredShortcut(f16Shortcut);
      mocks.registeredShortcuts.set('F16', () => undefined);

      const result = await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, null);

      expect(result).toMatchObject({ ok: true });
      expect(mocks.registeredShortcuts.has('F16')).toBe(true);
    });

    it('still applies a null sync when the persisted shortcut is also null', async () => {
      await registerIpc();

      await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, null);

      expect(mocks.registeredShortcuts.size).toBe(0);
    });

    it('ignores a matching sync while a shortcut recording is in progress', async () => {
      await registerIpc();
      mocks.setStoredShortcut(f16Shortcut);

      await mocks.handlers.get('voice-input:global-shortcut:set')?.(
        mocks.recordingEvent,
        null,
        { suspend: true },
      );

      await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f16Shortcut);

      expect(mocks.registeredShortcuts.has('F16')).toBe(false);
    });
  });

  describe('recording IPC sender authorization', () => {
    // 挂起会把 sender 登记成「正在录制」,而这个登记只在它自己发 stop 或窗口销毁时才摘掉:
    // 期间快捷键被注销、同步与兜底恢复都会被「录制中」守卫拒掉。一次调用就能让语音快捷键
    // 在那个窗口的整个生命周期里失效。
    it('rejects a suspend from a renderer that is not an app shell window', async () => {
      await registerIpc();

      await expect(
        mocks.handlers.get('voice-input:global-shortcut:set')?.(
          mocks.secondaryWindowEvent,
          null,
          { suspend: true },
        ),
      ).rejects.toThrow(/app shell windows/);

      // 关键:被拒的调用不能留下录制会话,否则合法的同步会一直被「录制中」守卫拒掉。
      mocks.setStoredShortcut(f16Shortcut);
      await mocks.handlers.get('voice-input:global-shortcut:set')?.({}, f16Shortcut);
      expect(mocks.registeredShortcuts.has('F16')).toBe(true);
    });

    it('rejects a recording start from a renderer that is not an app shell window', async () => {
      await registerIpc();

      await expect(
        mocks.handlers.get('voice-input:modifier-shortcut-recording:start')?.(mocks.secondaryWindowEvent),
      ).rejects.toThrow(/app shell windows/);
    });

    it('reports recording as unsupported on Windows for an authorized sender', async () => {
      await registerIpc();

      const result = await mocks.handlers
        .get('voice-input:modifier-shortcut-recording:start')?.(mocks.recordingEvent);

      expect(result).toMatchObject({ ok: false });
    });

    // 不带 suspend 的同步是「让运行期对上存盘」的回声,右侧栏里的 ChatInput、overlay 都会发。
    // 把它一起关掉会让那些窗口的回声全变成异常,所以这道闸只管挂起。
    it('does not gate the plain sync echo', async () => {
      await registerIpc();
      mocks.setStoredShortcut(f16Shortcut);

      const result = await mocks.handlers
        .get('voice-input:global-shortcut:set')?.(mocks.secondaryWindowEvent, f16Shortcut);

      expect(result).toMatchObject({ ok: true });
    });
  });

  // 这两条 handler 会弹系统级授权窗。语音浮窗、词典 toast、右侧栏窗口、Ghost 面板装的
  // 都是同一份 preload,而后两者还会 markAppContentWindow —— 所以只靠「是不是受信应用
  // 窗口」不够,必须收窄到承载路由的应用外壳窗口(主窗口 + 会话副窗口)。
  for (const channel of [
    'voice-input:request-input-monitoring-permission',
    'voice-input:open-input-monitoring-settings',
  ]) {
    it(`rejects ${channel} from another registered app window`, async () => {
      await registerIpc();

      await expect(
        mocks.handlers.get(channel)?.(mocks.secondaryWindowEvent),
      ).rejects.toThrow('[PERMISSION_DENIED]');
    });

    // 「Open in New Window」的会话副窗口跑同一套路由,设置页在里面照样打得开。只认主窗口
    // 的话:用户在副窗口里点授权入口只会得到失败。
    it(`accepts ${channel} from a session window opened in a new window`, async () => {
      mocks.isSecondaryAppWindow.mockReturnValue(true);
      await registerIpc();

      // 通过发送方闸之后才到平台判断:Windows 上没有输入监控授权,两条的平台分支不同。
      const call = mocks.handlers.get(channel)?.(mocks.secondaryAppWindowEvent);
      if (channel === 'voice-input:request-input-monitoring-permission') {
        await expect(call).rejects.toThrow('[UNSUPPORTED_CAPABILITY]');
      } else {
        await expect(call).resolves.toMatchObject({ ok: false, errorCode: 'unavailable' });
      }
    });

    it(`rejects ${channel} from a top-level window that is not an app shell window`, async () => {
      mocks.isSecondaryAppWindow.mockReturnValue(false);
      await registerIpc();

      await expect(
        mocks.handlers.get(channel)?.(mocks.secondaryAppWindowEvent),
      ).rejects.toThrow('[PERMISSION_DENIED]');
    });

    it(`rejects ${channel} from an unfocused app shell window`, async () => {
      mocks.mainWindowIsFocused.mockReturnValue(false);
      await registerIpc();

      await expect(
        mocks.handlers.get(channel)?.(mocks.settingsEvent),
      ).rejects.toThrow('[PERMISSION_DENIED]');
    });

    it(`rejects ${channel} from an unfocused session window`, async () => {
      mocks.isSecondaryAppWindow.mockReturnValue(true);
      mocks.secondaryAppWindowIsFocused.mockReturnValue(false);
      await registerIpc();

      await expect(
        mocks.handlers.get(channel)?.(mocks.secondaryAppWindowEvent),
      ).rejects.toThrow('[PERMISSION_DENIED]');
    });

    it(`rejects ${channel} when the generic trusted-renderer gate fails`, async () => {
      mocks.assertTrustedAppRenderer.mockImplementation(() => {
        throw new Error('[PERMISSION_DENIED] 此操作只能从 Kwork 主页面发起');
      });
      await registerIpc();

      await expect(
        mocks.handlers.get(channel)?.(mocks.settingsEvent),
      ).rejects.toThrow('[PERMISSION_DENIED]');
    });
  }

  it('rejects settings navigation from a non-overlay sender with a typed IPC error', async () => {
    await registerIpc();
    const openSettings = mocks.handlers.get('voice-input:open-settings');

    await expect(openSettings?.({ sender: mocks.focusedWindow.webContents }, 'providers'))
      .rejects.toThrow('[PERMISSION_DENIED]');
  });

  it('reports no pending shortcut recovery failure now that the mac helper is gone', async () => {
    await registerIpc();

    const result = await mocks.handlers.get('voice-input:consume-shortcut-recovery-failure')?.(
      mocks.settingsEvent,
    );

    expect(result).toEqual({ failed: false });
  });
});
