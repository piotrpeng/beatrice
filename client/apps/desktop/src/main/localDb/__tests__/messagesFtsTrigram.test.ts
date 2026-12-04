/**
 * messages_fts 的 trigram 分词回归。
 *
 * 换分词器之前用的是 porter unicode61：汉字归字母类，一整串没有标点的中文是**一个**
 * token，中文查询只有恰好被标点框出来的片段才可能命中。下面每条断言在旧分词器下都是红的。
 */
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { buildFtsMatch } from '../chatHistorySearch.pure';
import { repairMessagesFtsRows } from '../messagesFtsRowsRepair';

function createMessagesDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE messages (
      id TEXT PRIMARY KEY NOT NULL,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      rewind_at INTEGER
    );
  `);
  return db;
}

function insertMessage(db: Database.Database, id: string, content: string): void {
  db.prepare(
    'INSERT INTO messages (id, client_id, session_id, role, content, rewind_at) VALUES (?, ?, ?, ?, ?, NULL)',
  ).run(id, `client-${id}`, 's1', 'user', content);
}

function search(db: Database.Database, query: string): string[] {
  const match = buildFtsMatch(query);
  if (!match) return [];
  return (
    db
      .prepare(
        `SELECT message_id FROM messages_fts
          WHERE messages_fts MATCH ?
          ORDER BY bm25(messages_fts)`,
      )
      .all(match) as Array<{ message_id: string }>
  ).map((row) => row.message_id);
}

function ftsTableSql(db: Database.Database): string {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='messages_fts'`)
    .get() as { sql: string };
  return row.sql;
}

describe('messages_fts trigram 分词', () => {
  it('中文句中片段可召回，不再要求被标点完整框出来', () => {
    const db = createMessagesDb();
    try {
      insertMessage(db, 'm1', '这一点写到相关的文档里面，以后别再这样了');
      insertMessage(db, 'm2', '完全无关的另一条消息');
      repairMessagesFtsRows(db);

      expect(search(db, '以后别再')).toEqual(['m1']);
    } finally {
      db.close();
    }
  });

  it('中英粘连串里的拉丁词可召回', () => {
    const db = createMessagesDb();
    try {
      insertMessage(db, 'm1', '生产机器通过vpn隧道到美国');
      repairMessagesFtsRows(db);

      expect(search(db, 'vpn')).toEqual(['m1']);
    } finally {
      db.close();
    }
  });

  it('repair 之后新写入的消息经触发器进索引，同样可按句中片段召回', () => {
    const db = createMessagesDb();
    try {
      repairMessagesFtsRows(db);
      insertMessage(db, 'm1', '发版之后出现了一个订阅鉴权的问题');

      expect(search(db, '订阅鉴权')).toEqual(['m1']);
    } finally {
      db.close();
    }
  });

  it('存量 unicode61 表被识别为过期分词器并重建', () => {
    const db = createMessagesDb();
    try {
      db.exec(`
        CREATE VIRTUAL TABLE messages_fts USING fts5(
          message_id UNINDEXED,
          session_id UNINDEXED,
          role UNINDEXED,
          content,
          tokenize='porter unicode61'
        );
      `);
      insertMessage(db, 'm1', '这一点写到相关的文档里面，以后别再这样了');
      db.exec(`
        INSERT INTO messages_fts(message_id, session_id, role, content)
          SELECT id, session_id, role, content FROM messages;
      `);
      // 旧分词器下这条查询是空的 —— 正是本次改动要修的现象。
      expect(search(db, '以后别再')).toEqual([]);

      repairMessagesFtsRows(db);

      expect(ftsTableSql(db)).toContain("tokenize='trigram'");
      expect(search(db, '以后别再')).toEqual(['m1']);
    } finally {
      db.close();
    }
  });
});
