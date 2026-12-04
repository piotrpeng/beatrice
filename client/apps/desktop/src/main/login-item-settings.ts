// Modified by the Kwork project.
import path from 'node:path';
import type { App } from 'electron';

import type { LoginItemState } from '../shared/loginItem.js';
import { requireBoolean, throwIpcError } from './utils/ipcValidate.js';

/** Injectable OS adapter: tests never register real login items. */
interface LoginItemDependencies {
  app: Pick<App, 'isPackaged' | 'getLoginItemSettings' | 'setLoginItemSettings'>;
  execPath: string;
}

/**
 * Windows owns this preference, including changes made in Task Manager.
 * No registration on startup, no mirrored defaults and no automatic re-enabling.
 * Absence of our login item is the default (off); disabling removes that entry.
 * NSIS installs use a stable executable path, not Squirrel's Update.exe.
 */
export function createLoginItemSettings({ app, execPath }: LoginItemDependencies) {
  const name = path.win32.basename(execPath, '.exe');
  // Electron 41 parses the lookup path as a command line. Quote only the
  // query; setLoginItemSettings already quotes the executable when writing.
  const query = { path: `"${execPath}"`, args: [] as string[] };

  function read(): LoginItemState {
    if (!app.isPackaged) {
      return { available: false, unavailableReason: 'development', enabled: false };
    }
    try {
      const settings = app.getLoginItemSettings(query);
      // openAtLogin reads the AppUserModelID entry, not our explicit name.
      // launchItems includes StartupApproved and all entries for this
      // executable, so match our own user entry and arguments here.
      const enabled = settings.launchItems.some(
        (item) =>
          item.name === name && item.scope === 'user' && item.args.length === 0 && item.enabled,
      );
      return { available: true, enabled };
    } catch {
      throwIpcError('INTERNAL', 'Unable to read login startup settings');
    }
  }

  function set(rawEnabled: unknown): LoginItemState {
    const enabled = requireBoolean(rawEnabled, 'enabled');
    if (!read().available) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Login startup requires an installed app');
    }
    try {
      app.setLoginItemSettings({ path: execPath, args: [], openAtLogin: enabled, name, enabled });
    } catch {
      throwIpcError('INTERNAL', 'Unable to update login startup settings');
    }
    const state = read();
    if (state.enabled !== enabled) {
      throwIpcError('PRECONDITION_FAILED', 'The system did not apply the login startup setting');
    }
    return state;
  }

  return { read, set };
}
