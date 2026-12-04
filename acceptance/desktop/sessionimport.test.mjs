// 任务导入：D-59 勾选本机任务直接导入 → 项目目录上传成同名工作区，会话落在那里能接着干。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import {
  acc, accName, after, app, before, closeMenus, deleteSession, detach, go, node, removeProject,
  sendChatMessage, sessionRow, test, waitSessionIdle,
} from './desktop.mjs';

let page;
let n;
const cleanups = [];

before(async () => {
  ({ page } = await app());
  n = await node();
});

after(async () => {
  try {
    for (const fn of cleanups.reverse()) await fn();
  } finally {
    await detach();
  }
});

/** 在本机 ~/.claude/projects 下放一条 Claude Code 历史，cwd 指向 dir。 */
function plantClaudeHistory(dir, storageName) {
  const id = randomUUID();
  const store = path.join(homedir(), '.claude', 'projects', storageName);
  mkdirSync(store, { recursive: true });
  const base = { sessionId: id, cwd: dir, version: '2.1.0', isSidechain: false, userType: 'external' };
  const user = randomUUID();
  const lines = [
    { ...base, type: 'user', uuid: user, parentUuid: null, timestamp: new Date(Date.now() - 60_000).toISOString(),
      message: { role: 'user', content: 'acc：看一下这个项目' } },
    { ...base, type: 'assistant', uuid: randomUUID(), parentUuid: user, timestamp: new Date().toISOString(),
      message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: '好的，看过了。' }], stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 } } },
  ];
  writeFileSync(path.join(store, `${id}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  cleanups.push(() => rmSync(store, { recursive: true, force: true }));
  return id;
}

test(acc.case('D-59', '勾选本机任务直接导入，项目目录上传成同名工作区，会话能接着干'), async () => {
  const name = accName('import');
  const root = mkdtempSync(path.join(tmpdir(), 'acc-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const local = path.join(root, name);
  const secret = `ACC-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
  mkdirSync(local, { recursive: true });
  writeFileSync(path.join(local, 'hello.txt'), `${secret}\n`);
  const sdkId = plantClaudeHistory(local, name);
  const sessionId = `claude-${sdkId}`;

  await closeMenus(page);
  await go(page, '#/settings?tab=import');
  const scan = page.getByRole('button', { name: '扫描', exact: true });
  await scan.click();
  // 重扫完成会清空勾选，等它结束再勾。
  await page.waitForFunction((el) => !el.disabled, await scan.elementHandle(), { timeout: 60_000 });
  const group = page.locator('div.grid').filter({ has: page.getByText(name, { exact: true }) }).first();
  await group.waitFor({ timeout: 60_000 });
  // 不再要求逐组选工作区。
  assert.equal(await page.getByRole('button', { name: '选择工作区' }).count(), 0, '导入页不应再出现「选择工作区」');
  await group.getByRole('checkbox', { name: '选择整个分组' }).check();
  await page.getByRole('button', { name: '导入选中' }).click();
  await page.getByText(/导入完成/).first().waitFor({ timeout: 120_000 });

  // 工作区按本机文件夹名命名（重名加后缀），原文件在里面。
  const list = await n.must('workspace_list');
  const ws = (list.workspaces ?? list).map((w) => w.name).find((w) => w.startsWith(name));
  assert.ok(ws, `Server 上没有以 ${name} 开头的工作区`);
  cleanups.push(async () => {
    await go(page, '#/cc-agent/new');
    await removeProject(page, ws).catch(() => {});
    await n.rpc('workspace_delete', { name: ws, confirm_name: ws });
  });
  const read = await n.must('fs_read', { workspace: ws, path: 'hello.txt' });
  assert.equal((read.content ?? '').trim(), secret, '上传后的 hello.txt 内容应与本机原文件一致');

  // 导入的会话出现在侧栏，打开后接着发消息，agent 在这个工作区里读得到文件。
  cleanups.push(() => deleteSession(page, sessionId).catch(() => {}));
  await go(page, `#/cc-agent/${sessionId}`);
  await sessionRow(page, sessionId).waitFor({ timeout: 30_000 });
  await sendChatMessage(page, '读一下当前目录的 hello.txt，只回复它的内容，不要其他文字。');
  await page.getByText(secret).first().waitFor({ timeout: 180_000 });
  await waitSessionIdle(page, sessionId);
});

/** 本机放一条带工具调用的 Claude Code 历史：暗号只出现在命令输出里，对话正文里没有。 */
function plantClaudeHistoryWithToolOutput(dir, storageName, secret) {
  const id = randomUUID();
  const store = path.join(homedir(), '.claude', 'projects', storageName);
  mkdirSync(store, { recursive: true });
  const base = { sessionId: id, cwd: dir, version: '2.1.0', isSidechain: false, userType: 'external' };
  const at = (s) => new Date(Date.now() - (60 - s) * 1000).toISOString();
  const [u1, a1, u2, a2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const toolId = `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const usage = { input_tokens: 10, output_tokens: 5 };
  const lines = [
    { ...base, type: 'user', uuid: u1, parentUuid: null, timestamp: at(0),
      message: { role: 'user', content: 'acc：执行 cat note.txt，看完只回复「看过了」' } },
    { ...base, type: 'assistant', uuid: a1, parentUuid: u1, timestamp: at(1),
      message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'cat note.txt' } }],
        stop_reason: 'tool_use', usage } },
    { ...base, type: 'user', uuid: u2, parentUuid: a1, timestamp: at(2),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: secret, is_error: false }] },
      toolUseResult: { stdout: secret, stderr: '', interrupted: false, isImage: false } },
    { ...base, type: 'assistant', uuid: a2, parentUuid: u2, timestamp: at(3),
      message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: '看过了' }], stop_reason: 'end_turn', usage } },
  ];
  writeFileSync(path.join(store, `${id}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  cleanups.push(() => rmSync(store, { recursive: true, force: true }));
  return id;
}

test(acc.case('D-72', '导入的本机任务在 Server 上原生续接：没有「切换」分隔条，答得出只在命令输出里的暗号'), async () => {
  const name = accName('import');
  const root = mkdtempSync(path.join(tmpdir(), 'acc-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const local = path.join(root, name);
  mkdirSync(local, { recursive: true });
  const secret = `ACC-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
  const sessionId = `claude-${plantClaudeHistoryWithToolOutput(local, name, secret)}`;

  await closeMenus(page);
  await go(page, '#/settings?tab=import');
  const scan = page.getByRole('button', { name: '扫描', exact: true });
  await scan.click();
  await page.waitForFunction((el) => !el.disabled, await scan.elementHandle(), { timeout: 60_000 });
  const group = page.locator('div.grid').filter({ has: page.getByText(name, { exact: true }) }).first();
  await group.waitFor({ timeout: 60_000 });
  await group.getByRole('checkbox', { name: '选择整个分组' }).check();
  await page.getByRole('button', { name: '导入选中' }).click();
  await page.getByText(/导入完成/).first().waitFor({ timeout: 120_000 });

  const list = await n.must('workspace_list');
  const ws = (list.workspaces ?? list).map((w) => w.name).find((w) => w.startsWith(name));
  assert.ok(ws, `Server 上没有以 ${name} 开头的工作区`);
  cleanups.push(async () => {
    await go(page, '#/cc-agent/new');
    await removeProject(page, ws).catch(() => {});
    await n.rpc('workspace_delete', { name: ws, confirm_name: ws });
  });

  cleanups.push(() => deleteSession(page, sessionId).catch(() => {}));
  await go(page, `#/cc-agent/${sessionId}`);
  await sessionRow(page, sessionId).waitFor({ timeout: 30_000 });
  await page.getByText('看过了', { exact: true }).first().waitFor({ timeout: 30_000 });
  assert.equal(await page.getByText(/已从 .+ 切换到 /).count(), 0, '导入的任务里不应出现「已从 X 切换到 X」分隔条');

  // 暗号只在原会话的命令输出里：要求转成小写回复，界面上原有的大写暗号不会被误认成回答。
  await sendChatMessage(page, '上一次执行的命令输出了一个暗号。把它全部转成小写后回复，不要其他文字，也不要再执行命令。');
  await page.getByText(new RegExp(secret.toLowerCase())).first().waitFor({ timeout: 180_000 });
  await waitSessionIdle(page, sessionId);
});
