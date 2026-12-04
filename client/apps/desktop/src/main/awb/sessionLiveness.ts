/** Revocations are pushed by the control plane. Probe the execution node while the stream is unavailable. */
import { app, BrowserWindow } from 'electron';

import { getAwbProductMode } from '../../shared/awbProductMode.js';
import { getActiveAppSession } from '../appSessionState.js';
import { subscribeMainTeamEvents } from '../team/teamEvents.js';
import { createAwbNodeClient, refreshAwbSession } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';

export const AWB_LIVENESS_INTERVAL_MS = 5 * 60_000;
/** 来回切窗口时最多每 10 秒碰一次。 */
export const AWB_LIVENESS_MIN_GAP_MS = 10_000;

let lastCheckAt = 0;

export async function checkAwbSessionAlive(now = Date.now()): Promise<void> {
  if (now - lastCheckAt < AWB_LIVENESS_MIN_GAP_MS) return;
  if (getActiveAppSession().mode === 'signed-out' || !readAwbSessionCredentials()) return;
  lastCheckAt = now;
  try {
    await createAwbNodeClient().whoami();
  } catch {
    // 被作废已在换票路径里处理；网络错误等下次再碰。
  }
}

function anyWindowVisible(): boolean {
  return BrowserWindow.getAllWindows().some(
    (win) => !win.isDestroyed() && win.isVisible() && !win.isMinimized(),
  );
}

/** 进程级常驻，随进程退出；启动时调一次，非产品模式不开。 */
export function startAwbSessionLiveness(): void {
  if (!getAwbProductMode().enabled) return;
  app.on('browser-window-focus', () => void checkAwbSessionAlive());
  let fallback: ReturnType<typeof setInterval> | undefined;
  const startFallback = () => {
    fallback ??= setInterval(() => {
      if (anyWindowVisible()) void checkAwbSessionAlive();
    }, AWB_LIVENESS_INTERVAL_MS).unref();
  };
  startFallback();
  subscribeMainTeamEvents(event => {
    if (event.type === 'session:revoked') {
      // Validate the current ticket at the control plane. An older delayed notice
      // cannot sign out an account that already logged in again.
      void refreshAwbSession().catch(() => {});
    } else if (event.type === 'connection' && event.state === 'open') {
      clearInterval(fallback);
      fallback = undefined;
    } else if (event.type === 'connection' && event.state === 'closed') {
      startFallback();
    }
  });
}
