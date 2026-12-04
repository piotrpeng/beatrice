// 记忆：D-105 升级前存在本机的 AWB 项目记忆，开会话时并进 Server。
// 在 dev 实例的 userData 里种一份「旧版」的本机分区、删掉迁移标记，开一个会话后经 Server
// 接口核对；收尾删掉 Server 上那一条和本机备份。
// D-106 记忆搬到 Server 后 session_search 仍能搜到桌面本机的聊天记录：先在一个会话里说一句
// 带暗号的话，再到另一个会话让 agent 用 session_search 搜暗号、报出命中的会话 id。
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  USER, USER_DATA, acc, after, app, before, chooseEngine, chooseModel, choosePermission, currentEngine, deleteSession,
  detach, ensureFixtureProject, ensureFixtureSshProject, newSession, node, openNewDraftForProject, sendChatMessage, test,
  waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';

let page;
let n;
let WS;
const created = [];
// 产品模式下登录账号在本机的数据根：owners/<sha256("awb:<用户名>") 前 20 位>
const OWNER_ROOT = path.join(USER_DATA, 'owners', createHash('sha256').update(`awb:${USER}`).digest('hex').slice(0, 20));
const MARKER = path.join(OWNER_ROOT, '.maker-memory-server-v1.json');
const DIR_NAME = `acc-mem-${randomBytes(4).toString('hex')}`;
const LOCAL_DIR = path.join(OWNER_ROOT, 'maker-memory', DIR_NAME);
const BACKUP_DIR = path.join(OWNER_ROOT, 'maker-memory-migrated', DIR_NAME);
const FILENAME = `feedback_${DIR_NAME}.md`;
const SENTINEL = `ACC-D105-${randomBytes(4).toString('hex').toUpperCase()}`;
let scope;
let originalEngine;
const CHAT_TOKEN = `ACCSS${randomBytes(4).toString('hex').toUpperCase()}`;
let tokenSession;

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  scope = `ssh:awb:awb://${WS}`;
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
    await n.rpc('memory', { op: 'delete', scope, filename: FILENAME });
    rmSync(LOCAL_DIR, { recursive: true, force: true });
    rmSync(BACKUP_DIR, { recursive: true, force: true });
    await openNewDraftForProject(page, WS).catch(() => {});
    if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  } finally {
    await detach();
  }
});

async function serverFiles() {
  const r = await n.rpc('memory', { op: 'export' });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  const partition = (r.body.result?.partitions ?? []).find((p) => p.scope === scope);
  return (partition?.records ?? []).filter((rec) => rec.body.includes(SENTINEL)).map((rec) => rec.filename);
}

test(acc.case('D-105', '升级前存在本机的 AWB 项目记忆，开会话时并进 Server，本机挪进备份，不重复上传'), async () => {
  assert.ok(existsSync(OWNER_ROOT), `找不到 ${USER} 的本机数据目录：${OWNER_ROOT}`);
  mkdirSync(LOCAL_DIR, { recursive: true });
  writeFileSync(path.join(LOCAL_DIR, 'meta.json'), JSON.stringify({ absPath: scope, createdAt: '2026-01-01T00:00:00.000Z', lastUsedAt: '2026-01-01T00:00:00.000Z' }));
  writeFileSync(
    path.join(LOCAL_DIR, FILENAME),
    `---\ntitle: acc 旧记忆\ndescription: ${SENTINEL}\ntype: feedback\nupdatedAt: '2026-01-01T00:00:00.000Z'\n---\nThe code word is ${SENTINEL}.\n`,
  );
  rmSync(MARKER, { force: true });

  const first = await newSession(page, WS);
  created.push(first);
  await waitSessionIdle(page, first);
  assert.deepEqual(await serverFiles(), [FILENAME], 'Server 上这个项目的记忆里没有本机那条');
  assert.ok(!existsSync(LOCAL_DIR), '本机原目录还在，会被当成没迁过');
  assert.ok(existsSync(path.join(BACKUP_DIR, FILENAME)), '本机那份没有挪进备份目录');
  assert.ok(existsSync(MARKER), '没有写迁移标记');

  const second = await newSession(page, WS);
  created.push(second);
  await waitSessionIdle(page, second);
  assert.deepEqual(await serverFiles(), [FILENAME], 'Server 上多出了第二份');
});

for (const [engine, kind] of [['Claude', 'AWB'], ['Codex', 'SSH']]) {
  test(acc.case('D-106', `session_search 搜得到桌面本机的聊天记录（${engine} · ${kind} 项目）`), async () => {
    if (!tokenSession) {
      tokenSession = await newSession(page, WS, `acc：记一下暗号 ${CHAT_TOKEN}，请只回复 OK`);
      created.push(tokenSession);
      await waitSessionIdle(page, tokenSession);
    }
    const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    await openNewDraftForProject(page, project, kind === 'AWB' ? {} : { worktree: null });
    await chooseEngine(page, engine);
    await chooseModel(page, FAST_MODEL);
    await choosePermission(page, '完全访问');
    await sendChatMessage(
      page,
      `请用 kwork_memory 的 session_search 工具搜索关键词「${CHAT_TOKEN}」，把命中的每条结果的 sessionId 原样列出来，不要任何其他内容。`,
    );
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);
    // 带暗号那句话所在的会话 id 只有真搜到了本机聊天记录才说得出来
    await page.locator('.msg-stream-items').getByText(tokenSession).first().waitFor({ timeout: 180_000 });
    await waitSessionIdle(page, id);
  });
}
