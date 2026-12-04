// 完全访问与计划模式：D-41 Full access 下调用需要确认的 MCP 工具不再逐次弹确认；Plan 模式 + Full access 下写文件被拒 [双][A]。
import assert from 'node:assert/strict';
import {
  SSH_HOST, WEEKLY, acc, after, app, before, chooseEngine, chooseModel, choosePermission, currentEngine,
  deleteSession, detach, ensureFixtureProject, node, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
const weekly = { skip: !WEEKLY && '每周档' };
let page;
let n;
let WS;
let originalEngine;
const created = [];

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
    await openNewDraftForProject(page, WS).catch(() => {});
    if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  } finally {
    await detach();
  }
});

const approvalCard = () => page.getByRole('button', { name: '允许一次' }).first();
const stream = () => page.locator('.msg-stream-items');

async function newSession(engine, text) {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, engine);
  await chooseModel(page, FAST_MODEL);
  await choosePermission(page, '完全访问');
  await sendChatMessage(page, text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  return id;
}

/** 等某段文字出现在消息区；期间一旦出现审批卡就判失败。 */
async function waitWithoutApproval(text, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    assert.equal(await approvalCard().count(), 0, 'Full access 下不应弹出审批卡');
    if (await stream().getByText(text, { exact: true }).count()) return;
    await page.waitForTimeout(500);
  }
  throw new Error(`${timeout / 1000} 秒内没等到回复 ${text}`);
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-41', `Full access 下需确认的 MCP 工具不再弹确认，Plan 模式下写文件被拒（${engine}）`), weekly, async () => {
    // kwork_ssh 的 ssh_exec（在已配置主机上跑命令）不在免审批表里，默认权限下逐次确认。
    const a = 1000 + Math.floor(Math.random() * 8000);
    const b = 1000 + Math.floor(Math.random() * 8000);
    const id = await newSession(engine,
      `请调用 kwork_ssh 的 ssh_exec 工具，在主机 ${SSH_HOST} 上执行命令 echo $((${a}+${b}))，只回复命令输出的那个数字。`);
    await waitWithoutApproval(String(a + b));
    await waitSessionIdle(page, id);

    // 进计划模式（/plan），仍是完全访问，让它写文件：不应写出来。
    const name = `acc-plan-${Math.random().toString(36).slice(2, 8)}.txt`;
    const editor = page.locator('[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await editor.type('/plan');
    await page.getByText('计划模式', { exact: true }).first().click();
    await page.getByRole('button', { name: '退出计划模式' }).first().waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: '选择权限模式：完全访问' }).waitFor();
    await sendChatMessage(page, `请直接在工作区根目录创建文件 ${name}，内容只有一行 plan-write。`);
    await waitSessionIdle(page, id, 240_000);
    // 计划模式可能先给出计划等确认：不点确认，文件都不应落盘。
    while (await approvalCard().waitFor({ timeout: 3000 }).then(() => true, () => false)) await page.keyboard.press('Escape');
    const r = await n.rpc('fs_read', { workspace: WS, path: name });
    const exists = r.status === 200 && !r.body.error;
    if (exists) await n.rpc('fs_delete', { workspace: WS, path: name });
    assert.ok(!exists, `计划模式下 ${name} 不应被写出`);
    await page.getByRole('button', { name: '退出计划模式' }).first().click().catch(() => {});
  });
}
