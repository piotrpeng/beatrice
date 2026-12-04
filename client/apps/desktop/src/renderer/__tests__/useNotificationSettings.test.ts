// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import {
  getChibiNotifyMode,
  getChibiToastEnabled,
  shouldDispatchDesktopSessionEvent,
  syncNotificationsEnabledToMain,
  useNotificationSettings,
} from '@/hooks/useNotificationSettings';

function installElectronApi(api: Record<string, unknown>): void {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: api,
  });
}

describe('useNotificationSettings', () => {
  afterEach(() => {
    localStorage.clear();
    Reflect.deleteProperty(window, 'electronAPI');
    vi.restoreAllMocks();
  });

  it('defaults to always showing the corner character', () => {
    expect(getChibiNotifyMode()).toBe('always');
    expect(getChibiToastEnabled()).toBe(true);
    expect(shouldDispatchDesktopSessionEvent()).toBe(true);
  });

  it('maps the legacy off switch to the off mode', () => {
    localStorage.setItem('notifications.chibiEnabled', 'false');
    expect(getChibiNotifyMode()).toBe('off');
    expect(shouldDispatchDesktopSessionEvent()).toBe(false);
  });

  it('syncs the mode to main on bootstrap', async () => {
    const notificationSetChibiMode = vi.fn(async () => ({ ok: true as const }));
    installElectronApi({ notificationSetChibiMode });
    localStorage.setItem('notifications.chibiMode', 'unfocused');

    syncNotificationsEnabledToMain();

    await vi.waitFor(() => {
      expect(notificationSetChibiMode).toHaveBeenCalledWith('unfocused');
    });
  });

  it('persists the selected mode', () => {
    const notificationSetChibiMode = vi.fn(async () => ({ ok: true as const }));
    installElectronApi({ notificationSetChibiMode });

    const { result } = renderHook(() => useNotificationSettings());
    act(() => {
      result.current.setMode('off');
    });

    expect(result.current.mode).toBe('off');
    expect(localStorage.getItem('notifications.chibiMode')).toBe('off');
    expect(notificationSetChibiMode).toHaveBeenCalledWith('off');
  });
});
