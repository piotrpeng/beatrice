// Modified by the Kwork project.
import { BrowserWindow, ipcMain } from 'electron';
import { and, desc, eq, isNull } from 'drizzle-orm';

import { normalizeProjectKey } from '../../../shared/projectKeys.js';
import { isProjectIcon, MAX_PROJECT_ALIAS_LENGTH, type ProjectAlias } from '../../../shared/projectAliases.js';
import { getDbClient } from '../client/current';
import { projectAliases } from '../schema';
import { requireObject, requireString, throwIpcError } from '../../utils/ipcValidate';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer.js';

function aliasToCamel(row: typeof projectAliases.$inferSelect): ProjectAlias {
  return {
    projectKey: row.projectKey,
    alias: row.alias,
    icon: isProjectIcon(row.icon) ? row.icon : null,
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

function sanitizeAlias(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    throwIpcError('INVALID_PARAMS', 'alias must be a string');
  }
  const alias = raw.trim();
  if (alias.length === 0) return null;
  if (alias.length > MAX_PROJECT_ALIAS_LENGTH) {
    throwIpcError('INVALID_PARAMS', `alias must be at most ${MAX_PROJECT_ALIAS_LENGTH} characters`);
  }
  return alias;
}

function requireProjectKey(raw: unknown): string {
  const value = requireString(raw, 'projectKey');
  const normalized = normalizeProjectKey(value);
  if (!normalized || (!normalized.startsWith('local:') && !normalized.startsWith('remote:') && !normalized.startsWith('device:'))) {
    throwIpcError('INVALID_PARAMS', 'invalid projectKey');
  }
  return normalized;
}

function broadcastProjectAliasesChanged(): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('local-db:project-aliases:changed');
  }
}

export async function listProjectAliases(): Promise<ProjectAlias[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select()
    .from(projectAliases)
    .orderBy(desc(projectAliases.updatedAt));
  return rows.map(aliasToCamel).filter((row) => row.alias || row.icon);
}

export async function upsertProjectAlias(projectKeyRaw: unknown, aliasRaw: unknown, icon?: unknown): Promise<ProjectAlias | null> {
  const projectKey = requireProjectKey(projectKeyRaw);
  const alias = sanitizeAlias(aliasRaw) ?? '';
  if (icon !== undefined && icon !== null && !isProjectIcon(icon)) {
    throwIpcError('INVALID_PARAMS', 'invalid project icon');
  }
  const db = getDbClient().drizzle;
  const now = Date.now();
  const [row] = await db
    .insert(projectAliases)
    .values({ projectKey, alias, icon: icon ?? null, updatedAt: now })
    .onConflictDoUpdate({
      target: projectAliases.projectKey,
      set: { alias, updatedAt: now, ...(icon === undefined ? {} : { icon }) },
    }).returning();
  if (!row.alias && row.icon === null) {
    await db.delete(projectAliases).where(and(
      eq(projectAliases.projectKey, projectKey), eq(projectAliases.alias, ''), isNull(projectAliases.icon),
    ));
  }
  broadcastProjectAliasesChanged();
  return row.alias || row.icon !== null ? aliasToCamel(row) : null;
}

export async function deleteProjectAlias(projectKeyRaw: unknown): Promise<void> {
  const projectKey = requireProjectKey(projectKeyRaw);
  const db = getDbClient().drizzle;
  await db.delete(projectAliases).where(eq(projectAliases.projectKey, projectKey));
  broadcastProjectAliasesChanged();
}

export function registerProjectAliasesIpc(): void {
  ipcMain.handle('local-db:project-aliases:list', async () => listProjectAliases());

  ipcMain.handle('local-db:project-aliases:set', async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body = requireObject(input, 'input');
    return upsertProjectAlias(body.projectKey, body.alias, body.icon);
  });

  ipcMain.handle('local-db:project-aliases:delete', async (_event, projectKeyRaw: unknown) => {
    await deleteProjectAlias(projectKeyRaw);
  });
}
