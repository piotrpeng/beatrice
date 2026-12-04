/**
 * sessionRepoWorkingDir.test.ts
 * ---------------------------------------------------------------------------
 * `/project` 把 IM 会话切到项目目录后, 这条行的 workingDir 是**用户的显式选择**。
 * 它归档后被新消息复活(或撞上 createSession 的 upsert 冲突分支)时, 不能被渠道
 * 的托管目录盖回去 —— 否则会话跳回对话, 而用户明明选了项目。
 *
 * 这里跑的是**真 SQLite**, 表结构由 `getTableConfig(sessions)` 从生产 schema
 * 现推, 不手抄 —— 手抄的列会跟着 schema 漂移, 测试照绿。
 */

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '/tmp/never-used-here' },
}));
vi.mock('../../../device-link/broadcast-tap', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  maskPath: (p: string) => p,
}));
vi.mock('../../../maker-host/session-provider-store', () => ({
  setSessionProvider: vi.fn(),
}));
vi.mock('../../defaultSessionSettings', () => ({
  getImDefaultEffortFor: vi.fn(() => 'high'),
  resolveImSessionDefaults: vi.fn(async () => ({
    agentKind: 'claude-code',
    model: 'claude-opus-4-8',
    effort: 'high',
    permissionMode: 'auto',
    fastMode: false,
    providerId: null,
  })),
}));

let db: ReturnType<typeof drizzle>;
vi.mock('../../../localDb/client/current', () => ({
  getDbClient: () => ({ drizzle: db }),
}));

const { sessions } = await import('../../../localDb/schema');
const { createImSessionRepo, switchSessionWorkingDir } = await import('../sessionRepo');
const { isImDialogueWorkdir } = await import('../imDialogueWorkdir');
import type { ImOrchestratorConfig, ImSessionNamespace } from '../types';

const MANAGED_DIR = '/tmp/im-working-dir/telegram-bot1';
const PROJECT_DIR = '/Users/chris/Code/Github/cindy';

const ns = {
  source: 'telegram',
  sessionIdFor: (bot: string, user: string) => `tg_${bot}_${user}`,
  defaultTitle: () => 'Telegram',
  ensureWorkingDir: () => MANAGED_DIR,
  extraInsertColumns: (bot: string, user: string) => ({ imBotContextId: bot, imUserId: user }),
} as unknown as ImSessionNamespace;

/** 从生产 schema 现推 CREATE TABLE —— 列跟着 schema 走, 不手抄。 */
function createTableSql(): string {
  const config = getTableConfig(sessions);
  const cols = config.columns.map((col) => {
    const parts = [`"${col.name}"`, col.getSQLType()];
    if (col.primary) parts.push('PRIMARY KEY');
    if (col.notNull) parts.push('NOT NULL');
    const dflt = col.default;
    if (dflt !== undefined && typeof dflt !== 'object') {
      parts.push(`DEFAULT ${typeof dflt === 'string' ? `'${dflt}'` : Number(dflt)}`);
    }
    return parts.join(' ');
  });
  return `CREATE TABLE "${config.name}" (${cols.join(', ')})`;
}

function repo() {
  return createImSessionRepo({ agentKind: 'claude-code' } as ImOrchestratorConfig, ns);
}

beforeEach(() => {
  const raw = new Database(':memory:');
  raw.exec(createTableSql());
  db = drizzle(raw);
});

describe('复活 / upsert 冲突时的工作目录', () => {
  it('`/project` 切出去的行复活后仍指向项目目录', async () => {
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    await switchSessionWorkingDir(created.id, PROJECT_DIR);

    // 桌面端归档 → 用户从 Telegram 再发一条消息
    await db.update(sessions).set({ status: 'archived' });
    const revived = await r.findActiveSession('bot1', 'u1');

    expect(revived?.workingDir).toBe(PROJECT_DIR);
    expect(isImDialogueWorkdir(revived?.workingDir, created.id)).toBe(false);
  });

  it('createSession 撞上残留行时不动用户选的项目目录', async () => {
    const r = repo();
    const created = await r.createSession('bot1', 'u1');
    await switchSessionWorkingDir(created.id, PROJECT_DIR);
    await db.update(sessions).set({ status: 'deleted' });

    // 并发首消息 / 桌面端软删后的重建都会走 onConflictDoUpdate 分支
    const again = await r.createSession('bot1', 'u1');

    expect(again.id).toBe(created.id);
    expect(again.workingDir).toBe(PROJECT_DIR);
  });
});

describe('isImDialogueWorkdir', () => {
  it('渠道托管目录与对话目录是对话, 项目目录不是', () => {
    expect(isImDialogueWorkdir(MANAGED_DIR, 's1')).toBe(true);
    expect(isImDialogueWorkdir('C:\\Users\\a\\im-working-dir\\wechat-1\\', 's1')).toBe(true);
    expect(isImDialogueWorkdir(null, 's1')).toBe(true);
    expect(isImDialogueWorkdir('/data/dialogues/2026-06-16/s1', 's1')).toBe(true);
    expect(isImDialogueWorkdir(PROJECT_DIR, 's1')).toBe(false);
    expect(isImDialogueWorkdir('/Users/a/im-working-dir-notes/proj', 's1')).toBe(false);
  });
});
