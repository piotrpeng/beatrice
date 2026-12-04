import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({
  app: { getPath: () => state.dir },
}));
vi.mock('../../appSessionState.js', async () => {
  const { createHash } = await import('node:crypto');
  return {
    LOCAL_DATA_OWNER_ID: 'local-v1',
    dataOwnerStorageKey: (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 20),
  };
});
vi.mock('../../localDb/index.js', () => ({ getDbPathForUser: () => `${state.dir}/legacy.db` }));
vi.mock('../store.js', () => ({
  awbDataOwnerId: ({ user }: { user: string }) => user,
}));

import { hasConfirmedLegacyAwbPreferences, migrateLegacyAwbPreferences } from '../legacyPreferences.js';

it('copies missing preferences for the first account and leaves later accounts untouched', () => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-prefs-'));
  const credentials = (user: string) => ({
    user, operator: user, displayName: user, nodeId: 'node', nodeUrl: 'https://node.test',
    nodeAccessToken: 'test', nodeExpiresAt: 1, controlPlaneUrl: 'https://example.test',
  });
  const root = (owner: string) => path.join(state.dir, 'owners', createHash('sha256').update(owner).digest('hex').slice(0, 20));
  try {
    fs.mkdirSync(root('local-v1'), { recursive: true });
    fs.mkdirSync(root('account-a'), { recursive: true });
    fs.writeFileSync(path.join(root('local-v1'), 'memory-settings.json'), '{"enabled":true}');
    fs.writeFileSync(path.join(root('local-v1'), 'sidebar-settings.json'), '{"pinnedOrder":["old"],"hiddenProjectKeys":["old-project"]}');
    const sidebar = path.join(root('account-a'), 'sidebar-settings.json');
    fs.writeFileSync(sidebar, '{"pinnedOrder":["current"]}');
    fs.writeFileSync(path.join(state.dir, 'legacy.db'), '');
    migrateLegacyAwbPreferences(credentials('account-a'));
    expect(hasConfirmedLegacyAwbPreferences('account-a')).toBe(true);
    expect(fs.readFileSync(path.join(root('account-a'), 'memory-settings.json'), 'utf8')).toBe('{"enabled":true}');
    expect(JSON.parse(fs.readFileSync(sidebar, 'utf8'))).toEqual({ pinnedOrder: ['current'], hiddenProjectKeys: ['old-project'] });
    migrateLegacyAwbPreferences(credentials('account-b'));
    expect(hasConfirmedLegacyAwbPreferences('account-b')).toBe(false);
    expect(fs.existsSync(root('account-b'))).toBe(false);
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});
