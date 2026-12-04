/**
 * sessions:list 的排序键必须是 max(user_send_at, updated_at)，与侧栏排序时钟同口径。
 *
 * 只按 updated_at 排会漏行：用户按下发送只 bump user_send_at，一条刚发出、updated_at
 * 还停在很久以前的会话在侧栏排最上，却会被两段式查询里 CTE 的 `LIMIT cap` 截在窗口外
 * —— 表现为「刚发完消息，列表一重拉那个会话就从侧栏消失了」。
 *
 * 两条用例分工：
 *   - 第一条跑真 SQLite，钉「MAX(COALESCE(...)) 这个表达式确实能把新发送的行留在
 *     LIMIT 窗口内」，同时钉住旧写法会漏掉它（事实依据，不引用生产代码）。
 *   - 第二条静态断言生产源码仍用 SESSION_LIST_SORT_SQL 排序（回归门禁）。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

const SORT_SQL = 'MAX(COALESCE(user_send_at, 0), COALESCE(updated_at, 0))';

function seed(): Database.Database {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, updated_at INTEGER, user_send_at INTEGER)');
  const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?)');
  // stale-but-just-sent：用户刚按下发送，turn 还没结束，updated_at 仍是上周的。
  insert.run('just-sent', 1_000, 9_000);
  // 两条最近回复完的会话，把 LIMIT 2 的窗口占满。
  insert.run('replied-a', 8_000, null);
  insert.run('replied-b', 7_000, null);
  return db;
}

describe('sessions:list 排序时钟', () => {
  it('max(user_send_at, updated_at) 让刚发送的会话留在 LIMIT 窗口内', () => {
    const db = seed();
    try {
      const picked = db
        .prepare(`SELECT id FROM sessions ORDER BY ${SORT_SQL} DESC LIMIT 2`)
        .all() as { id: string }[];
      expect(picked.map((r) => r.id)).toEqual(['just-sent', 'replied-a']);

      // 旧写法把它挤出窗口——这就是被修掉的 bug。
      const legacy = db
        .prepare('SELECT id FROM sessions ORDER BY updated_at DESC LIMIT 2')
        .all() as { id: string }[];
      expect(legacy.map((r) => r.id)).not.toContain('just-sent');
    } finally {
      db.close();
    }
  });

  it('selectSessionListRows 仍按 SESSION_LIST_SORT_SQL 排序', () => {
    const source = readFileSync(path.resolve(__dirname, '../ipc/sessions.ts'), 'utf8');
    const start = source.indexOf('function selectSessionListRows');
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf('\n}', start));
    expect(body).toContain('desc(SESSION_LIST_SORT_SQL)');
    expect(body).not.toContain('desc(sessions.updatedAt)');
  });
});
