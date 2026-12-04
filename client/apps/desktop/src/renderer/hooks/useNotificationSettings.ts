/**
 * useNotificationSettings — 角落角色通知模式。
 *
 *   - `always`：无论窗口是否失焦都弹出，并播提示音（默认）
 *   - `unfocused`：仅窗口失焦时弹出
 *   - `off`：不弹出
 *
 * 用 `notifications.chibiMode` 持久化。旧键 `notifications.chibiEnabled=false`
 * 映射为 `off`，其余视为默认 `always`。
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useState } from 'react';

export type ChibiNotifyMode = 'always' | 'unfocused' | 'off';

const STORAGE_KEY = 'notifications.chibiMode';
const LEGACY_ENABLED_KEY = 'notifications.chibiEnabled';
const DEFAULT_MODE: ChibiNotifyMode = 'always';
const MODES: readonly ChibiNotifyMode[] = ['always', 'unfocused', 'off'];

export function isChibiNotifyMode(value: unknown): value is ChibiNotifyMode {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value);
}

export function getChibiNotifyMode(): ChibiNotifyMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (isChibiNotifyMode(raw)) return raw;
    if (localStorage.getItem(LEGACY_ENABLED_KEY) === 'false') return 'off';
  } catch {
    // localStorage 不可用——退回默认。
  }
  return DEFAULT_MODE;
}

export function getChibiToastEnabled(): boolean {
  return getChibiNotifyMode() !== 'off';
}

export function shouldDispatchDesktopSessionEvent(): boolean {
  return getChibiToastEnabled();
}

export function syncNotificationsEnabledToMain(mode = getChibiNotifyMode()): void {
  void window.electronAPI?.notificationSetChibiMode?.(mode);
}

export function useNotificationSettings(): {
  mode: ChibiNotifyMode;
  setMode: (next: ChibiNotifyMode) => void;
} {
  const [mode, setModeState] = useState<ChibiNotifyMode>(getChibiNotifyMode);

  const setMode = useCallback((next: ChibiNotifyMode) => {
    setModeState(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // localStorage 不可用——忽略，UI 仍以内存值为准。
    }
    syncNotificationsEnabledToMain(next);
  }, []);

  useEffect(() => {
    const handler = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY || e.key === LEGACY_ENABLED_KEY) {
        setModeState(getChibiNotifyMode());
      }
    };
    window.addEventListener('storage', handler);
    return () => window.removeEventListener('storage', handler);
  }, []);

  return { mode, setMode };
}
