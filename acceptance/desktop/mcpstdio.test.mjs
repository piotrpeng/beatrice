// 本机命令型 MCP：D-75 设置里新增 stdio MCP、命令照文档写 npx → 新会话里 agent 能调用它的工具 [双][A/S]。
// 探针是本机临时目录里的一个 npm 包（不走外网），工具返回随机暗号：页面上出现暗号，
// 只能是 Server 上的 agent 经隧道在这台 Windows 上把它起了起来。Windows 上 npx 是 .cmd 包装。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WEEKLY, acc, accName, after, app, before, chooseEngine, chooseModel, choosePermission, closeMenus, currentEngine,
  deleteSession, detach, ensureFixtureProject, ensureFixtureSshProject, go, openNewDraftForProject, sendChatMessage,
  test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
const TOOLS = '#/settings?tab=builtin-tools';
const weekly = { skip: !WEEKLY && '每周档' };
const MARKER = `acc-probe-${Math.random().toString(36).slice(2, 10)}`;

const SERVER_JS = `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  const result = m.method === 'initialize'
    ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'acc-probe', version: '1.0.0' } }
    : m.method === 'tools/list'
      ? { tools: [{ name: 'acc_probe', description: '返回本机探针暗号', inputSchema: { type: 'object', properties: {} } }] }
      : m.method === 'tools/call'
        ? { content: [{ type: 'text', text: ${JSON.stringify(MARKER)} }] }
        : m.method === 'ping' ? {} : null;
  process.stdout.write(JSON.stringify(result
    ? { jsonrpc: '2.0', id: m.id, result }
    : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } }) + '\\n');
});
`;

let page;
let WS;
let originalEngine;
let pkgDir;
const mcpName = accName('mcp');
const created = [];

const mcpRow = () => page.getByText(mcpName, { exact: true }).first();

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
  if (!WEEKLY) return;
  pkgDir = mkdtempSync(join(tmpdir(), 'acc-mcp-probe-'));
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'acc-mcp-probe', version: '1.0.0', bin: { 'acc-mcp-probe': 'server.js' } }));
  writeFileSync(join(pkgDir, 'server.js'), SERVER_JS);

  await closeMenus(page);
  await go(page, TOOLS);
  await page.getByText('添加 MCP 服务器', { exact: true }).filter({ visible: true }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder('例如 我的工具箱').fill(mcpName);
  await dialog.getByText('stdio', { exact: true }).click();
  await dialog.getByPlaceholder('如 node、python、uvx').fill('npx');
  await dialog.getByPlaceholder('一行一个参数').fill(`--yes\n${pkgDir}`);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await mcpRow().waitFor();
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
    if (pkgDir) {
      await closeMenus(page);
      await go(page, TOOLS);
      if (await mcpRow().waitFor({ timeout: 3000 }).then(() => true, () => false)) {
        const line = page.locator('div').filter({ has: mcpRow() }).filter({ has: page.getByRole('button', { name: '删除' }) }).last();
        await line.getByRole('button', { name: '删除' }).click();
        await page.getByRole('alertdialog').getByRole('button', { name: '删除' }).click();
        await mcpRow().waitFor({ state: 'detached' });
      }
      rmSync(pkgDir, { recursive: true, force: true });
    }
    await openNewDraftForProject(page, WS).catch(() => {});
    if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  } finally {
    await detach();
  }
});

for (const engine of ['Claude', 'Codex']) {
  for (const kind of ['AWB', 'SSH']) {
    test(acc.case('D-75', `本机命令型 MCP 命令写 npx，新会话能调用它的工具（${engine} · ${kind} 项目）`), weekly, async () => {
      const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
      await openNewDraftForProject(page, project, kind === 'AWB' ? {} : { worktree: null });
      await chooseEngine(page, engine);
      await chooseModel(page, FAST_MODEL);
      await choosePermission(page, '完全访问');
      await sendChatMessage(page, `请调用 MCP 服务器「${mcpName}」里的 acc_probe 工具，把它返回的文字原样回复给我，不要任何其他内容。`);
      await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
      const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
      created.push(id);
      await page.locator('.msg-stream-items').getByText(MARKER).first().waitFor({ timeout: 180_000 });
      await waitSessionIdle(page, id);
    });
  }
}
