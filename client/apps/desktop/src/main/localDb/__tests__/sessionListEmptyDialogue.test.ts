/**
 * sessions:list 不得把「空壳对话」返回给侧栏。
 *
 * 空壳 = 对话（无工作目录 / AWB default / 本机对话管理目录）+ source='desktop' + 一条消息都没有。这是建了会话但
 * 首条消息没送达留下的残骸（草稿页预热漏回收、发送中途切走、sendMessage 失败），标题
 * 永远停在哨兵值，在侧栏表现为凭空冒出来的「未命名任务」。按下过发送、user_send_at
 * 落了库、消息却一条没进去的同样是空壳；user_send_at 只给「发送瞬间到消息落库」这段
 * 留 60s 窗口，免得重拉列表把用户正在用的会话抖没了。
 *
 * 用例分工与同目录 sessionListMessageCount.test.ts 一致：
 *   - 前几个跑本文件构造的等价 SQL，证明这条谓词在真 schema 形状上确实只挡空壳、
 *     不误伤 project 锚点会话与 IM / scheduler 等来源；
 *   - 最后一个静态断言生产源码里的谓词还在，是真正的回归门禁。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { dialogueWorkdirSql } from '../dialogueWorkdirSql';

/** 生产谓词（sessions.ts 的 NOT_EMPTY_DIALOGUE_SQL）的等价文本。 */
const NOT_EMPTY_DIALOGUE = `(
  NOT ${dialogueWorkdirSql('s.working_dir', 's.id')}
  OR s.source != 'desktop'
  OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
  OR s.user_send_at > (CAST(strftime('%s','now') AS INTEGER) * 1000 - 60000)
)`;

interface Row {
  id: string;
  /** 缺省 = 无工作目录（对话）。 */
  workingDir?: string | null;
  source?: string;
  userSendAt?: number | null;
  messages?: number;
}

function createDb(rows: Row[]): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      working_dir TEXT,
      source TEXT NOT NULL DEFAULT 'desktop',
      user_send_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
  `);
  for (const r of rows) {
    db.prepare(
      `INSERT INTO sessions (id, working_dir, source, user_send_at) VALUES (?, ?, ?, ?)`,
    ).run(r.id, r.workingDir ?? null, r.source ?? 'desktop', r.userSendAt ?? null);
    for (let i = 0; i < (r.messages ?? 0); i += 1) {
      db.prepare(`INSERT INTO messages (id, session_id) VALUES (?, ?)`).run(`${r.id}-m${i}`, r.id);
    }
  }
  return db;
}

function listIds(rows: Row[]): string[] {
  const db = createDb(rows);
  try {
    return db
      .prepare(`SELECT s.id FROM sessions s WHERE ${NOT_EMPTY_DIALOGUE} ORDER BY s.id`)
      .all()
      .map((r) => (r as { id: string }).id);
  } finally {
    db.close();
  }
}

describe('sessions:list 空壳对话过滤', () => {
  it('挡掉零消息且从没发送过的桌面对话', () => {
    expect(listIds([{ id: 'shell' }])).toEqual([]);
  });

  it('有消息就照常返回', () => {
    expect(listIds([{ id: 'real', messages: 1 }])).toEqual(['real']);
  });

  it('刚按下发送、消息还没落库的会话留在列表里（60s 窗口）', () => {
    expect(listIds([{ id: 'sending', userSendAt: Date.now() }])).toEqual(['sending']);
  });

  it('发送过但一条消息都没进来的陈年空壳照样挡掉', () => {
    expect(listIds([{ id: 'stale', userSendAt: Date.now() - 10 * 60_000 }])).toEqual([]);
  });

  it('project 空会话不受影响 —— 新建 AWB / SSH 项目的工作区锚点', () => {
    expect(listIds([{ id: 'anchor', workingDir: 'awb://myws' }])).toEqual(['anchor']);
  });

  it('AWB default 与本机对话管理目录同样算对话；大小写不同的 default 和别人 id 的目录不算', () => {
    expect(
      listIds([
        { id: 'awb', workingDir: 'awb://default' },
        { id: 'awb-sub', workingDir: 'awb://default/sub' },
        { id: 'bare', workingDir: 'default' },
        { id: 'managed', workingDir: '/u/dialogues/2026-06-16/managed' },
        { id: 'managed-win', workingDir: 'C:\\u\\dialogues\\2026-06-16\\managed-win\\' },
        { id: 'upper', workingDir: 'AWB://Default' },
        { id: 'other', workingDir: '/u/dialogues/2026-06-16/someone-else' },
        { id: 'sibling', workingDir: 'awb://default-other' },
      ]),
    ).toEqual(['other', 'sibling', 'upper']);
  });

  it('IM / scheduler 等来源的零消息对话不受影响', () => {
    expect(listIds([{ id: 'feishu', source: 'feishu' }, { id: 'sched', source: 'scheduler' }]))
      .toEqual(['feishu', 'sched']);
  });
});

describe('回归门禁：生产查询仍带这条谓词', () => {
  it('sessions.ts 的 list 查询引用 NOT_EMPTY_DIALOGUE_SQL', () => {
    const src = readFileSync(path.resolve(__dirname, '../ipc/sessions.ts'), 'utf8');
    expect(src).toContain('const NOT_EMPTY_DIALOGUE_SQL');
    // 主列表与置顶补捞两处都要带上，漏一处置顶空壳仍会出现在侧栏。
    const uses = src.split('NOT_EMPTY_DIALOGUE_SQL').length - 1;
    expect(uses).toBeGreaterThanOrEqual(3);
  });
});
