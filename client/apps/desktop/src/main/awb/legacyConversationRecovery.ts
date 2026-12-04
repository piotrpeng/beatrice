import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, rmSync } from 'node:fs';
import { BrowserWindow } from 'electron';

import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  LOCAL_DATA_OWNER_ID,
} from '../appSessionState.js';
import { getDbPathForUser } from '../localDb/index.js';
import { LEGACY_UPGRADE_PROGRESS_CHANNEL, type LegacyUpgradeProgress, type LegacyUpgradeStep } from '../../shared/legacyUpgradeProgress.js';
import { hasConfirmedLegacyAwbPreferences, copyLegacyAwbPreferences, copyLegacyAwbFiles } from './legacyPreferences.js';
import { startLegacyConversationMigrationWorker } from './legacyConversationMigrationClient.js';

function publishProgress(progress: LegacyUpgradeProgress): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      try {
        window.webContents.send(LEGACY_UPGRADE_PROGRESS_CHANNEL, progress);
      } catch {
        // The renderer can close while the worker is still committing.
      }
    }
  }
}

function isCurrentOwner(ownerId: string): boolean {
  return getActiveAppSession().dataOwnerId === ownerId && !isAppSessionBoundaryPending()
    && hasConfirmedLegacyAwbPreferences(ownerId);
}

/** A direct upgrade opens a full copy under the current account. Publish it
 * only when the worker has finished validating the copy and the owner is current. */
export async function adoptLegacyDatabaseForOwner(ownerId: string): Promise<void> {
  const source = getDbPathForUser(LOCAL_DATA_OWNER_ID);
  const target = getDbPathForUser(ownerId);
  if (!isCurrentOwner(ownerId) || !existsSync(source) || existsSync(target)) return;
  const scope = activeOwnerScopeKey();
  publishProgress({ ownerId, phase: 'preparing' });
  await installLegacyDatabaseSnapshot(source, target,
    () => isCurrentOwner(ownerId) && activeOwnerScopeKey() === scope,
    step => publishProgress({ ownerId, ...step }));
}

export async function installLegacyDatabaseSnapshot(
  source: string, target: string, isCurrent: () => boolean, onProgress?: (step: LegacyUpgradeStep) => void,
): Promise<void> {
  const worker = startLegacyConversationMigrationWorker(source, target, isCurrent, onProgress);
  const staging = target + '.legacy-' + randomUUID();
  try {
    await worker.stageSnapshot(staging);
    if (!isCurrent()) return;
    try {
      linkSync(staging, target);
    } catch (error) {
      // A database created in parallel already has a destination for the merge.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    await worker.close();
    for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(staging + suffix, { force: true });
  }
}

export async function startAwbLegacyConversationRecovery(ownerId: string): Promise<void> {
  const source = getDbPathForUser(LOCAL_DATA_OWNER_ID);
  if (!isCurrentOwner(ownerId) || !existsSync(source)) return;
  const scope = activeOwnerScopeKey();
  const isCurrent = () => isCurrentOwner(ownerId) && activeOwnerScopeKey() === scope;
  copyLegacyAwbPreferences(ownerId);
  await copyLegacyAwbFiles(ownerId, isCurrent);
  if (!isCurrent()) return;

  const worker = startLegacyConversationMigrationWorker(source, getDbPathForUser(ownerId), isCurrent,
    step => publishProgress({ ownerId, ...step }));
  try {
    const report = await worker.migrate();
    if (isCurrent() && report) {
      publishProgress({ ownerId, phase: 'complete', report });
    }
  } finally {
    await worker.close();
  }
}
