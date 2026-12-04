import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let userDataDir: string;
vi.mock('electron', () => ({
  app: { getPath: () => userDataDir, isPackaged: false, on: vi.fn() },
}));

function openSidebarDb(ownerId: string) {
  const db = new Database(path.join(userDataDir, `sidebar-${ownerId}.db`));
  db.exec('CREATE TABLE IF NOT EXISTS sidebar (title TEXT, project TEXT, terminal TEXT)');
  return db;
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('AWB_PRODUCT_MODE', '1');
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awb-account-storage-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

it('reopens the original account database after A → B → A and blocks the old shared owner on restart', async () => {
  const state = await import('../../appSessionState.js');
  const { awbDataOwnerId } = await import('../store.js');
  fs.writeFileSync(path.join(userDataDir, 'app-session.json'), JSON.stringify({ activeMode: 'local' }));
  const operator = (user: string) => awbDataOwnerId({ user, controlPlaneUrl: 'https://server.example.test' });
  expect(state.getActiveAppSession().dataOwnerId).toBeNull();
  expect(() => state.commitActiveAppSession('local')).toThrow();

  const a = state.commitActiveAppSession('local', operator('account-a'));
  let db = openSidebarDb(a.dataOwnerId!);
  db.prepare('INSERT INTO sidebar VALUES (?, ?, ?)').run('A conversation', 'awb://private-a', 'ssh://box/a');
  db.close();

  state.commitActiveAppSession('signed-out');
  const b = state.commitActiveAppSession('local', operator('account-b'));
  db = openSidebarDb(b.dataOwnerId!);
  expect(db.prepare('SELECT * FROM sidebar').all()).toEqual([]);
  db.prepare('INSERT INTO sidebar VALUES (?, ?, ?)').run('B conversation', 'ssh://box/b', 'awb://private-b');
  db.close();

  vi.resetModules();
  const restarted = await import('../../appSessionState.js');
  expect(restarted.getActiveAppSession().dataOwnerId).toBeNull();
  const aAgain = restarted.commitActiveAppSession('local', operator('account-a'));
  db = openSidebarDb(aAgain.dataOwnerId!);
  expect(db.prepare('SELECT * FROM sidebar').all()).toEqual([
    { title: 'A conversation', project: 'awb://private-a', terminal: 'ssh://box/a' },
  ]);
  db.close();
});

it('preserves the explicitly isolated account-free mock startup', async () => {
  const state = await import('../../appSessionState.js');
  state.startFreshProfileInLocalMode();
  expect(state.getActiveAppSession()).toMatchObject({ mode: 'local', dataOwnerId: state.LOCAL_DATA_OWNER_ID });
});
