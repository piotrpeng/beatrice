import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import { dataOwnerStorageKey, LOCAL_DATA_OWNER_ID } from '../appSessionState.js';
import { getDbPathForUser } from '../localDb/index.js';
import { createLogger } from '../logger.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { awbDataOwnerId, type AwbSessionCredentials } from './store.js';

const log = createLogger('awb/legacy-preferences');
const MARKER = 'legacy-awb-upgrade-owner-v1.json';
const PREFERENCES = [
  'chat-embedding-settings.json',
  'compaction-settings.json',
  'contacts-settings.json',
  'memory-settings.json',
  'model-access-credentials.json',
  'model-catalog-overrides.json',
  'model-disable-prefs.json',
  'ghost-cindy-prefs.json',
  'ghost-errand-prefs.json',
  'ghost-workdir-prefs.json',
  'prompt-recommendation-settings.json',
  'provider-order-prefs.json',
  'sidebar-settings.json',
  'subagent-model-settings.json',
  'voice-input-data.v1.json',
  'voice-input-models.json',
  'voice-dictionary-sync.v1.json',
] as const;
const DATA_DIRECTORIES = ['dialogues', 'learn', 'maker-contacts', 'maker-memory', 'plugin-market'] as const;

let confirmedOwner: string | undefined;

export function hasConfirmedLegacyAwbPreferences(ownerId: string | null): boolean {
  return !!ownerId && confirmedOwner === ownerId;
}

function ownerRoots(ownerId: string): [string, string] {
  const root = path.join(app.getPath('userData'), 'owners');
  return [path.join(root, dataOwnerStorageKey(LOCAL_DATA_OWNER_ID)), path.join(root, dataOwnerStorageKey(ownerId))];
}

export function copyLegacyAwbPreferences(ownerId: string): void {
  const [source, target] = ownerRoots(ownerId);
  const done = path.join(target, 'legacy-awb-preferences-v2.done');
  if (fs.existsSync(done)) return;
  fs.mkdirSync(target, { recursive: true });
  for (const name of PREFERENCES) {
    try {
      const original = path.join(source, name);
      if (!fs.lstatSync(original).isFile()) continue;
      const destination = path.join(target, name);
      if (name === 'sidebar-settings.json' && fs.existsSync(destination)) {
        const previous = JSON.parse(fs.readFileSync(original, 'utf8')) as Record<string, unknown>;
        const current = JSON.parse(fs.readFileSync(destination, 'utf8')) as Record<string, unknown>;
        if (previous && current && typeof previous === 'object' && typeof current === 'object'
          && !Array.isArray(previous) && !Array.isArray(current)) {
          const merged = { ...previous, ...current };
          if (Object.keys(merged).length !== Object.keys(current).length) {
            atomicWriteFileSync(destination, JSON.stringify(merged));
          }
        }
      } else {
        fs.copyFileSync(original, destination, fs.constants.COPYFILE_EXCL);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EEXIST') throw error;
    }
  }
  atomicWriteFileSync(done, 'done');
}

export async function copyLegacyAwbFiles(ownerId: string, isCurrent: () => boolean): Promise<void> {
  const [source, target] = ownerRoots(ownerId);
  const done = path.join(target, 'legacy-awb-files-v1.done');
  if (fs.existsSync(done)) return;

  const copyMissing = async (original: string, destination: string) => {
    if (!isCurrent()) return;
    const entry = await fs.promises.lstat(original).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (entry?.isDirectory()) {
      await fs.promises.mkdir(destination, { recursive: true });
      for (const name of await fs.promises.readdir(original)) {
        await copyMissing(path.join(original, name), path.join(destination, name));
      }
    } else if (entry?.isFile()) {
      try {
        await fs.promises.copyFile(original, destination, fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  };
  for (const name of DATA_DIRECTORIES) await copyMissing(path.join(source, name), path.join(target, name));
  if (isCurrent()) atomicWriteFileSync(done, 'done');
}

/** Bind the old profile once to the account signed in during this upgrade. */
export function migrateLegacyAwbPreferences(credentials: AwbSessionCredentials): void {
  if (!fs.existsSync(getDbPathForUser(LOCAL_DATA_OWNER_ID))) return;
  const owner = awbDataOwnerId(credentials);
  const ownerKey = dataOwnerStorageKey(owner);
  const marker = path.join(app.getPath('userData'), MARKER);
  try {
    if (!fs.existsSync(marker)) atomicWriteFileSync(marker, JSON.stringify({ ownerKey }));
    const claim = JSON.parse(fs.readFileSync(marker, 'utf8')) as { ownerKey?: string };
    if (claim.ownerKey !== ownerKey) return;
    confirmedOwner = owner;
    copyLegacyAwbPreferences(owner);
  } catch (error) {
    log.warn('legacy preference migration failed', { code: (error as NodeJS.ErrnoException).code });
  }
}
