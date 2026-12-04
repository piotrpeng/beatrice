// Modified by the Kwork project.
import { app, ipcMain } from 'electron';

import { LOGIN_ITEM_GET_CHANNEL, LOGIN_ITEM_SET_CHANNEL } from '../shared/loginItem.js';
import { createMacLoginItemSettings } from './macos-login-item.js';
import { createLoginItemSettings } from './login-item-settings.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer.js';

/** Local app-content IPC only: system-wide settings are not device-link capabilities. */
export function registerLoginItemIpc(): void {
  const unavailable = {
    read: () => ({ available: false, unavailableReason: 'development' as const, enabled: false }),
    set: () => { throwIpcError('UNSUPPORTED_CAPABILITY', 'Login startup requires an installed app'); },
  };
  const settings = process.platform === 'darwin'
    ? (app.isPackaged ? createMacLoginItemSettings() : unavailable)
    : createLoginItemSettings({ app, execPath: process.execPath });
  ipcMain.handle(LOGIN_ITEM_GET_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    return settings.read();
  });
  ipcMain.handle(LOGIN_ITEM_SET_CHANNEL, (event, enabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    return settings.set(enabled);
  });
}
