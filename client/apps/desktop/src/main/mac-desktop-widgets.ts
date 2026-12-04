import { app } from 'electron';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createAwbNodeClient, getPersonalUsageHistory } from './awb/controlPlane.js';
import { onAwbSessionCredentialsChanged, readAwbCredentialsGeneration, readAwbSessionCredentials } from './awb/store.js';
import { isAppSessionBoundaryPending } from './appSessionState.js';
import { atomicWriteFileSync } from './utils/atomicWriteFile.js';
import { createLogger } from './logger.js';

const loadNative = createRequire(__filename);
const log = createLogger('mac-desktop-widgets');

function quotaRemaining(raw: unknown): number | null {
  if (!raw || typeof raw !== 'object') return null;
  const { limit, used } = raw as { limit?: unknown; used?: unknown };
  if (typeof limit !== 'number' || typeof used !== 'number' ||
      !Number.isFinite(limit) || !Number.isFinite(used) || limit <= 0 || used < 0) return null;
  return Math.max(0, Math.round(100 - used / limit * 100));
}

function todayTokens(raw: unknown, date: Date): number | null {
  if (!raw || typeof raw !== 'object') return null;
  const rows = (raw as { daily_by_engine_model?: unknown }).daily_by_engine_model;
  if (!Array.isArray(rows)) return null;
  const today = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((n) => String(n).padStart(2, '0')).join('-');
  return rows.reduce((total, row) => {
    if (!row || row.day !== today) return total;
    return total + ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens']
      .reduce((sum, key) => {
        const value = row[key];
        return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? sum + value : sum;
      }, 0);
  }, 0);
}

export function startMacDesktopWidgets(): void {
  if (process.platform !== 'darwin' || !app.isPackaged || Number(process.getSystemVersion().split('.')[0]) < 14) return;
  const addonPath = path.join(process.resourcesPath, 'tools/desktop-widgets/kwork-desktop-widgets.node');
  if (!fs.existsSync(addonPath)) return;
  try {
    const native = loadNative(addonPath) as { apply(command: string): string };
    const status = () => JSON.parse(native.apply('{"action":"status"}')) as {
      dataPath?: string; widgets?: number;
    };
    const relative = status().dataPath;
    if (!relative || !/^Library\/Application Support\/[a-zA-Z0-9][a-zA-Z0-9.-]*\/Widgets$/.test(relative)) return;
    const file = path.join(os.homedir(), relative, 'usage.json');
    let lastRefresh = 0;
    let pending = false;
    let closed = false;
    const clear = () => {
      try {
        if (fs.existsSync(file)) {
          fs.unlinkSync(file);
          native.apply('{"action":"reload"}');
        }
      } catch (error) {
        log.warn('could not clear widget snapshot', { error: String(error) });
      }
      lastRefresh = 0;
    };
    const off = onAwbSessionCredentialsChanged(clear);
    clear();
    const refresh = async () => {
      if (pending || closed || Date.now() - lastRefresh < 15 * 60_000 ||
          isAppSessionBoundaryPending() || !readAwbSessionCredentials()) return;
      pending = true;
      const generation = readAwbCredentialsGeneration();
      try {
        if (!(Number(status().widgets) > 0)) return;
        const [quota, usage] = await Promise.allSettled([
          createAwbNodeClient().rpc('quota_status', {}),
          getPersonalUsageHistory(2),
        ]);
        if (closed || generation !== readAwbCredentialsGeneration() || isAppSessionBoundaryPending()) return;
        const quotaPercent = quota.status === 'fulfilled' ? quotaRemaining(quota.value) : null;
        const tokens = usage.status === 'fulfilled' ? todayTokens(usage.value, new Date()) : null;
        if (quotaPercent === null && tokens === null) return;
        atomicWriteFileSync(file, JSON.stringify({ updatedAt: Date.now() / 1000, quotaPercent, todayTokens: tokens }));
        lastRefresh = Date.now();
        native.apply('{"action":"reload"}');
      } catch (error) {
        log.warn('could not refresh desktop widget', { error: String(error) });
      } finally {
        pending = false;
      }
    };
    const interval = setInterval(() => void refresh(), 60_000);
    interval.unref();
    void refresh();
    app.once('will-quit', () => { closed = true; clearInterval(interval); off(); });
  } catch (error) {
    log.warn('desktop widgets unavailable', { error: String(error) });
  }
}
