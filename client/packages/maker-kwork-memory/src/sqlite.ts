/**
 * 用 Node 自带的 `node:sqlite` 给 MemoryFts 开库。
 *
 * 桌面用 better-sqlite3(原生模块),执行节点镜像里没有它的编译产物;Node 22 自带
 * 的 SQLite 编进了 FTS5,MemoryFts 用到的 exec / prepare().run|all|get / close
 * 两边同形,只差一个 transaction(),在这里补上。
 */

import { DatabaseSync } from 'node:sqlite';

import type { SqliteFactory } from '@cindy/maker-core/memory';

type Db = ReturnType<SqliteFactory>;

export const openSqlite: SqliteFactory = (filePath) => {
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  const adapter = Object.assign(db, {
    transaction<A extends unknown[], R>(fn: (...args: A) => R) {
      return (...args: A): R => {
        db.exec('BEGIN');
        try {
          const result = fn(...args);
          db.exec('COMMIT');
          return result;
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      };
    },
  });
  return adapter as unknown as Db;
};
