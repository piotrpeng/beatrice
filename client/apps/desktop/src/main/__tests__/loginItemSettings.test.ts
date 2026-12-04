// Modified by the Kwork project.
import type { App, LoginItemSettings, Settings } from 'electron';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { createLoginItemSettings } from '../login-item-settings.js';

function fixture(isPackaged = true, executable?: string) {
  const execPath = executable ?? path.win32.join('C:', 'Program Files', 'Kwork', 'Kwork.exe');
  let native: LoginItemSettings = {
    openAtLogin: false,
    openAsHidden: false,
    wasOpenedAtLogin: false,
    wasOpenedAsHidden: false,
    restoreState: false,
    status: 'not-registered',
    executableWillLaunchAtLogin: false,
    launchItems: [],
  };
  const app = {
    isPackaged,
    getLoginItemSettings: vi.fn((options: Parameters<App['getLoginItemSettings']>[0]) => {
      // Electron 41 parses the lookup as a command line, not as a raw path.
      const lookup = options?.path ?? execPath;
      const program = lookup.startsWith('"') ? lookup.split('"')[1] : lookup.split(' ')[0];
      const launchItems = native.launchItems.filter(
        (item) => item.path.toLowerCase() === program.toLowerCase(),
      );
      return {
        ...native,
        launchItems,
        executableWillLaunchAtLogin: launchItems.some((item) => item.enabled),
      };
    }),
    setLoginItemSettings: vi.fn((settings: Settings) => {
      native = {
        ...native,
        // openAtLogin reads only the AppUserModelID entry, not our named entry.
        openAtLogin: false,
        executableWillLaunchAtLogin: settings.openAtLogin === true,
        status: settings.openAtLogin ? 'enabled' : 'not-registered',
        launchItems: settings.openAtLogin
          ? [{ name: 'Kwork', path: execPath, args: [], scope: 'user', enabled: true }]
          : [],
      };
    }),
  };
  return {
    app,
    execPath,
    service: createLoginItemSettings({ app, execPath }),
    changeNative: (patch: Partial<LoginItemSettings>) => {
      native = { ...native, ...patch };
    },
  };
}

describe('native login startup preference', () => {
  it('defaults off without writing on construction or read', () => {
    const { service, app } = fixture();
    expect(service.read()).toEqual({ available: true, enabled: false });
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
  });

  it('registers and removes the stable Windows executable with matching arguments', () => {
    const { service, app, execPath } = fixture();
    expect(service.set(true).enabled).toBe(true);
    expect(app.setLoginItemSettings).toHaveBeenLastCalledWith({
      path: execPath,
      args: [],
      name: 'Kwork',
      openAtLogin: true,
      enabled: true,
    });
    expect(app.getLoginItemSettings).toHaveBeenLastCalledWith({ path: `"${execPath}"`, args: [] });
    expect(service.set(false).enabled).toBe(false);
    expect(app.setLoginItemSettings).toHaveBeenLastCalledWith({
      path: execPath,
      args: [],
      name: 'Kwork',
      openAtLogin: false,
      enabled: false,
    });
  });

  it.each([
    path.win32.join('C:', 'Kwork', 'Kwork.exe'),
    path.win32.join('C:', 'Program Files', 'Kwork', 'Kwork.exe'),
    path.win32.join('C:', 'Users', 'Test User', 'AppData', 'Local', 'Kwork', 'Kwork.exe'),
  ])('reads the named entry independently of openAtLogin at %s', (execPath) => {
    const { service, app } = fixture(true, execPath);
    expect(service.set(true).enabled).toBe(true);
    expect(app.getLoginItemSettings({ path: `"${execPath}"` }).openAtLogin).toBe(false);
    expect(service.read().enabled).toBe(true);
    expect(service.set(false).enabled).toBe(false);
    expect(service.read().enabled).toBe(false);
  });

  it('ignores other entry names, scopes and arguments', () => {
    const { service, execPath, changeNative } = fixture();
    changeNative({
      openAtLogin: true,
      launchItems: [
        { name: 'Other entry', path: execPath, args: [], scope: 'user', enabled: true },
        { name: 'Kwork', path: execPath, args: [], scope: 'machine', enabled: true },
        { name: 'Kwork', path: execPath, args: ['--other'], scope: 'user', enabled: true },
      ],
    });
    expect(service.read().enabled).toBe(false);
  });

  it('reflects Task Manager disabling our entry even if another entry launches the executable', () => {
    const { service, app, execPath, changeNative } = fixture();
    service.set(true);
    changeNative({
      executableWillLaunchAtLogin: true,
      launchItems: [
        { name: 'Kwork', path: execPath, args: [], scope: 'user', enabled: false },
        { name: 'Other entry', path: execPath, args: ['--other'], scope: 'user', enabled: true },
      ],
    });
    expect(service.read().enabled).toBe(false);
    expect(app.setLoginItemSettings).toHaveBeenCalledTimes(1);
    expect(service.set(true).enabled).toBe(true);
  });

  it('rejects development builds before OS access', () => {
    const { service, app } = fixture(false);
    expect(service.read()).toEqual({
      available: false,
      unavailableReason: 'development',
      enabled: false,
    });
    expect(() => service.set(true)).toThrow('[UNSUPPORTED_CAPABILITY]');
    expect(app.getLoginItemSettings).not.toHaveBeenCalled();
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
  });

  it.each([null, undefined, 1, 'true', {}, []])(
    'rejects non-boolean input %j before OS access',
    (input) => {
      const { service, app } = fixture();
      expect(() => service.set(input)).toThrow('[INVALID_PARAMS]');
      expect(app.getLoginItemSettings).not.toHaveBeenCalled();
      expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    },
  );

  it('reports silent system refusal instead of claiming the setting was saved', () => {
    const { service, app } = fixture();
    app.setLoginItemSettings.mockImplementation(() => undefined);
    expect(() => service.set(true)).toThrow('[PRECONDITION_FAILED]');
  });

  it('sanitizes native read and write errors', () => {
    const { service, app } = fixture();
    app.getLoginItemSettings.mockImplementationOnce(() => {
      throw new Error('private path');
    });
    expect(() => service.read()).toThrow('[INTERNAL] Unable to read login startup settings');
    app.setLoginItemSettings.mockImplementationOnce(() => {
      throw new Error('private path');
    });
    expect(() => service.set(true)).toThrow('[INTERNAL] Unable to update login startup settings');
  });
});
