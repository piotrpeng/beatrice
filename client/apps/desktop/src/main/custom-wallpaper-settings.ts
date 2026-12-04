// Modified by the Kwork project.
import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { normalizeCustomWallpaperUrl } from '../shared/appearanceSettings.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';
import { createLogger } from './logger.js';
import { readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';

const filePath = () => path.join(app.getPath('userData'), 'custom-wallpaper.json');

// Like theme preferences, the media is shared by accounts in this Desktop profile.
export const customWallpaperStore = createOverrideSettingsFile<{ url: string }>({
  filePath,
  defaults: { url: '' },
  normalize: (raw) => ({
    url: normalizeCustomWallpaperUrl((raw as { url?: unknown })?.url),
  }),
  log: createLogger('custom-wallpaper-settings'),
  label: 'custom-wallpaper',
  maxBytes: 4096,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  logReadErrorDetails: false,
});

export function readCustomWallpaperUrl(): string {
  customWallpaperStore.invalidateIfChanged();
  return customWallpaperStore.read().url;
}

/** Custom media is the only owner of references in this scope; official scenes are bundled. */
export function readReferencedClientWallpaperUrls(): string[] {
  // Display reads may fall back to defaults; recycling must never interpret a
  // corrupt/unreadable preference as permission to delete the user's video.
  let customUrl = '';
  let exists = true;
  try {
    fs.lstatSync(filePath());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    exists = false;
  }
  if (exists) {
    const bytes = readBoundedFileNoFollowSync(filePath(), 4096);
    if (!bytes) throw new Error('Cannot read client wallpaper references');
    const raw: unknown = JSON.parse(bytes.toString('utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error('Invalid client wallpaper references');
    const url = (raw as { url?: unknown }).url;
    customUrl = normalizeCustomWallpaperUrl(url);
    if (url !== undefined && url !== '' && !customUrl)
      throw new Error('Invalid client wallpaper reference');
  }
  return customUrl ? [customUrl] : [];
}
