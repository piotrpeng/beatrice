// 排队消息：D-36 任务在跑时发第二条 → 立即进排队区；编辑排队内容 → 本轮结束后发出的是编辑后的内容 [双][A]。
// D-126 主线只在等后台子 Agent 时点排队行的「插话」→ 立刻送达，agent 不等子 Agent 跑完就回复（只验 Claude）。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, sendChatMessage, sessionRow, test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
const weekly = { skip: !WEEKLY && '每周档' };
let page;
let WS;
let originalEngine;
const created = [];

before(async () => {
  ({ page } = await app());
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

function question() {
  const a = 1000 + Math.floor(Math.random() * 8000);
  const b = 1000 + Math.floor(Math.random() * 8000);
  return { text: `请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容。`, answer: String(a + b) };
}

const stream = () => page.locator('.msg-stream-items');

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-36', `任务在跑时发的消息进排队区，编辑后发出的是新内容（${engine}）`), weekly, async () => {
    await openNewDraftForProject(page, WS);
    await chooseEngine(page, engine);
    await chooseModel(page, FAST_MODEL);
    await sendChatMessage(page, '请用命令行工具执行 sleep 30，执行完只回复「第一轮完成」。');
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);
    await sessionRow(page, id).getByRole('img', { name: '运行中' }).waitFor({ timeout: 60_000 });

    // 在跑时输入第二条，点「排队发送」。
    const original = `acc-排队原文-${Math.random().toString(36).slice(2, 8)}`;
    const editor = page.locator('[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await editor.type(original);
    await page.getByRole('button', { name: '排队发送' }).click();
    const queue = page.getByRole('region', { name: '待发送消息队列' });
    await queue.getByText(original).first().waitFor({ timeout: 5_000 });

    // 编辑排队的这条：换成一道加法题，回车保存。
    const q = question();
    await queue.getByRole('button', { name: '编辑第 1 条待发送消息' }).first().click();
    const box = queue.locator('textarea').first();
    await box.waitFor();
    await box.fill(q.text);
    await page.keyboard.press('Enter');
    await queue.getByText(q.text).first().waitFor({ timeout: 5_000 });
    assert.equal(await queue.getByText(original).count(), 0, '保存编辑后排队区不应还是原文');

    // 本轮结束后自动发出：发出的是编辑后的内容，原文从未作为用户消息发出。
    await stream().getByText(q.text, { exact: true }).first().waitFor({ timeout: 180_000 });
    await stream().getByText(q.answer, { exact: true }).first().waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);
    assert.equal(await stream().getByText(original).count(), 0, '排队原文不应被发出');
  });
}

test(acc.case('D-126', '主线只在等后台子 Agent 时点排队行的插话 → 立刻送达并回复（Claude · AWB 项目）'), { timeout: 420_000 }, async () => {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  // glm-5.3-flash 不照做 run_in_background（见 agenttask.test.mjs 的 D-57）。
  await chooseModel(page, 'gpt-6.1-sol');
  // 单独的 `sleep` 会被 Claude Code 拦掉，要带上后续命令。
  await sendChatMessage(page, '用 Agent 工具启动一个子 Agent，参数 run_in_background 设为 true，交给它的任务是：用 Bash 工具执行 `sleep 180 && echo acc-sub-done`，参数 timeout 设为 300000，结束后只回复 OK。启动后你立刻只回复「已启动」，不要等它结束，也不要做别的事。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await stream().getByText('已启动', { exact: true }).first().waitFor({ timeout: 120_000 });
  const started = Date.now();
  // 主线说完了，但子 Agent 还在睡：这一轮在界面上仍算在跑，新消息只能排队。
  await sessionRow(page, id).getByRole('img', { name: '运行中' }).waitFor({ timeout: 10_000 });

  const token = `acc-steer-${Math.random().toString(36).slice(2, 8)}`;
  const queued = `插话：只回复 ${token}`;
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await editor.type(queued);
  await page.getByRole('button', { name: '排队发送' }).click();
  const queue = page.getByRole('region', { name: '待发送消息队列' });
  const row = queue.getByText(queued).first();
  await row.waitFor({ timeout: 5_000 });

  await row.hover();
  await queue.getByRole('button', { name: /^插话到当前任务/ }).first().click();
  // 之前这里点了没反应：消息一直留在排队区，直到子 Agent 跑完。
  await row.waitFor({ state: 'detached', timeout: 15_000 });
  await stream().getByText(queued).first().waitFor({ timeout: 15_000 });
  await stream().getByText(token, { exact: true }).first().waitFor({ timeout: 120_000 });
  assert.ok(Date.now() - started < 170_000, '插话的回复应在子 Agent 睡完 180 秒之前出现');

  // 不必干等子 Agent 睡完：停止会连后台子 Agent 一起停掉。
  const stop = page.getByRole('button', { name: '停止生成' });
  await stop.click();
  await waitSessionIdle(page, id, 60_000);
});
