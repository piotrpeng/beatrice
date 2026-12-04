/**
 * Stable application-session identity shared by auth, local data and secret stores.
 *
 * Only the mode is persisted. A cloud owner is accepted only after auth has
 * verified a real membership. In product mode, local storage belongs to the
 * verified Kwork Server account. Account-free mode uses the reserved owner.
 */
// Modified by the Kwork project.
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { createLogger } from './logger.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';
import { isAwbProductModeEnabled } from '../shared/awbProductMode.js';
import type { DataOwnerPushStamp } from '../shared/dataOwnerPush.js';

export type AppSessionMode = 'signed-out' | 'local' | 'cloud';

export interface ActiveAppSession {
  mode: AppSessionMode;
  dataOwnerId: string | null;
  generation: number;
}

export const LOCAL_DATA_OWNER_ID = 'local-v1';

/** Filesystem/storage-safe opaque namespace for a data owner. */
export function dataOwnerStorageKey(ownerId: string): string {
  return crypto.createHash('sha256').update(ownerId).digest('hex').slice(0, 20);
}

/**
 * Resolve private application state beneath the active owner's namespace.
 * Callers must not silently fall back to the shared userData root: doing so
 * would make signed-out startup or an account switch cross-contaminate data.
 */
export function ownerScopedUserDataPath(...parts: string[]): string {
  const ownerId = getActiveAppSession().dataOwnerId;
  if (!ownerId) {
    // Some services register before authentication settles. Give them an
    // ephemeral process namespace so they can initialize without ever
    // reading or writing a real owner's private state.
    return path.join(app.getPath('temp'), 'cindy-no-session', String(process.pid), ...parts);
  }
  return path.join(app.getPath('userData'), 'owners', dataOwnerStorageKey(ownerId), ...parts);
}

interface PersistedAppSessionSettings {
  activeMode: AppSessionMode;
}

const log = createLogger('appSessionState');
const DEFAULTS: PersistedAppSessionSettings = { activeMode: 'signed-out' };

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'app-session.json');
}

function normalize(raw: unknown): PersistedAppSessionSettings {
  const activeMode =
    raw && typeof raw === 'object'
      ? (raw as { activeMode?: unknown }).activeMode
      : undefined;
  return {
    activeMode:
      activeMode === 'local' || activeMode === 'cloud' || activeMode === 'signed-out'
        ? activeMode
        : 'signed-out',
  };
}

const store = createOverrideSettingsFile<PersistedAppSessionSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'app session',
});

let active: ActiveAppSession | null = null;
let useAccountFreeMockProfile = false;
let boundaryDepth = 0;

function ensureLoaded(): ActiveAppSession {
  if (active) return active;
  const persistedMode = store.read().activeMode;
  // Cloud is only an intent at process start. It becomes an active session
  // after auth verifies the persisted refresh token and supplies its owner.
  const initialMode: AppSessionMode =
    persistedMode === 'local' && (useAccountFreeMockProfile || !isAwbProductModeEnabled()) ? 'local' : 'signed-out';
  active = {
    mode: initialMode,
    dataOwnerId: initialMode === 'local' ? LOCAL_DATA_OWNER_ID : null,
    generation: 0,
  };
  return active;
}

/**
 * Dev UI mock sandbox only: a profile that has never chosen a mode starts
 * account-free, as if "Skip login" had been chosen once. Any saved choice wins.
 */
export function startFreshProfileInLocalMode(): boolean {
  useAccountFreeMockProfile = true;
  if (active || fs.existsSync(settingsFilePath())) return false;
  store.writePatch({ activeMode: 'local' });
  return true;
}

/** Read the last committed stable session. */
export function getActiveAppSession(): ActiveAppSession {
  return { ...ensureLoaded() };
}

/** Snapshot the owner boundary for a live main → renderer/device-link frame. */
export function getActiveDataOwnerPushStamp(): DataOwnerPushStamp {
  const session = ensureLoaded();
  return {
    dataOwnerId: session.dataOwnerId,
    ownerGeneration: session.generation,
  };
}

/**
 * Opaque key identifying "which account is active right now".
 *
 * Any owner-scoped read or write that spans an `await` must capture this before
 * the wait and re-check it after, then drop the operation when it no longer
 * matches — otherwise account A's data lands in account B's storage or UI.
 * `generation` advances on every mode/owner commit, so the key changes even if
 * the same owner is re-committed.
 *
 * Single source of truth on purpose: this invariant was first fixed per-call-site
 * and each missed call site became its own bug.
 */
export function activeOwnerScopeKey(): string {
  const session = ensureLoaded();
  return `${session.mode}:${session.dataOwnerId ?? 'none'}:${session.generation}`;
}

/**
 * Fail closed while owner-bound runtimes are being torn down or replaced.
 * The returned release function is idempotent so error paths can safely use it
 * from `finally` blocks.
 */
export function beginAppSessionBoundary(): () => void {
  boundaryDepth += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    boundaryDepth = Math.max(0, boundaryDepth - 1);
  };
}

export function isAppSessionBoundaryPending(): boolean {
  return boundaryDepth > 0;
}

/**
 * Commit a stable session after its required runtime is ready.
 * Signed-in callers supply a verified owner. Account-free local mode has no account.
 */
export function commitActiveAppSession(
  mode: AppSessionMode,
  verifiedOwnerId?: string,
): ActiveAppSession {
  const previous = ensureLoaded();
  let dataOwnerId: string | null = null;
  if (mode === 'local') {
    if (isAwbProductModeEnabled() && !verifiedOwnerId) {
      throw new Error('Kwork app session requires a verified data owner');
    }
    dataOwnerId = verifiedOwnerId ?? LOCAL_DATA_OWNER_ID;
  } else if (mode === 'cloud') {
    const normalized = verifiedOwnerId?.trim();
    if (!normalized) throw new Error('cloud app session requires a verified data owner');
    dataOwnerId = normalized;
  }

  if (previous.mode === mode && previous.dataOwnerId === dataOwnerId) {
    return { ...previous };
  }

  store.writePatch({ activeMode: mode });
  active = {
    mode,
    dataOwnerId,
    generation: previous.generation + 1,
  };
  log.info('stable app session committed', {
    mode,
    dataOwnerId,
    generation: active.generation,
  });
  return { ...active };
}

export const __testing = { normalize };
