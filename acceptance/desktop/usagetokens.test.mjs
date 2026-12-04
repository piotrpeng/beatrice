// 用量默认按 token 显示：D-2121 回复底栏的用量格和右下角 chip 的本任务段写 token，不写金额 [双]。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, chooseEngine, chooseModel, closeMenus, currentEngine, deleteSession, detach,
  ensureFixtureProject, node, openNewDraftForProject, sendChatMessage, sessionRow, test, waitSessionIdle,
} from './desktop.mjs';

/** 两个引擎的模型目录里都有、出字快的模型。 */
const FAST_MODEL = 'glm-5.3-flash';
const TOKENS = /^\d+(\.\d)?[kMB]? tokens$/;
let page;
let WS;
let originalEngine;
let originalShowsTokens;

async function showTaskTokens(enabled) {
  const submenu = page.getByRole('menuitem', { name: /^任务信息/ });
  const option = page.getByRole('menuitem', { name: 'Token', exact: true });
  let originallySelected;
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await closeMenus(page);
    try {
      await page.getByRole('button', { name: /^整理侧边栏/ }).click({ force: true });
      await submenu.focus({ timeout: 3000 });
      await page.keyboard.press('ArrowRight');
      await option.waitFor({ timeout: 3000 });
      const mark = option.locator('svg.lucide-check');
      const selected = await mark.count() > 0;
      originallySelected ??= selected;
      if (selected !== enabled) {
        await option.focus();
        await page.keyboard.press('Enter');
        await mark.waitFor({ state: enabled ? 'attached' : 'detached', timeout: 3000 });
      }
      await closeMenus(page);
      return originallySelected;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

const created = [];

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
  originalShowsTokens = await showTaskTokens(true);
});

after(async () => {
  const errors = [];
  for (const id of created) await deleteSession(page, id).catch((e) => errors.push(e));
  try {
    if (originalShowsTokens !== undefined) await showTaskTokens(originalShowsTokens);
    await openNewDraftForProject(page, WS);
    if (originalEngine) await chooseEngine(page, originalEngine);
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾删会话失败');
});

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-2121', `回复底栏和右下角 chip 的本任务段默认写 token，不写金额（${engine}）`), async () => {
    await openNewDraftForProject(page, WS);
    await chooseEngine(page, engine);
    await chooseModel(page, FAST_MODEL);
    const a = 1000 + Math.floor(Math.random() * 8000);
    const b = 1000 + Math.floor(Math.random() * 8000);
    await sendChatMessage(page, `请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容。`);
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);
    const answer = page.locator('.msg-stream-items').getByText(String(a + b), { exact: true }).first();
    await answer.waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);

    // 用量在 turn 结束时落库，底栏那一格随后才出现。
    await answer.hover();
    const usage = page.locator('.msg-stream-items').getByText(TOKENS).last();
    await usage.waitFor({ timeout: 30_000 });
    assert.match((await usage.innerText()).trim(), TOKENS);
    assert.equal(await page.locator('.msg-stream-items').getByText(/^[¥$]\d/).count(), 0, '回复底栏还在显示金额');

    const chip = page.getByRole('button', { name: /^(打开 .+|用量明细)$/ }).last();
    const taskUsage = chip.getByText(/本任务 \d+(\.\d)?[kMB]? tokens/);
    await taskUsage.waitFor({ timeout: 60_000 });
    const server = await node();
    const history = await server.must('operator_usage', { days: 30, slim: true, history: true });
    const serverSession = history.tasks.find(row => row.title === id);
    assert.ok(serverSession, '服务端用量历史里缺该会话');
    const expected = history.task_daily.filter(row => row.session_id === serverSession.session_id)
      .reduce((total, row) => total + row.total_tokens, 0);
    assert.ok(expected > 0, '服务端尚未为该会话入账');
    const [, number, suffix] = (await taskUsage.innerText()).match(/本任务 (\d+(?:\.\d)?)([kMB]?) tokens/);
    const unit = { '': 1, k: 1e3, M: 1e6, B: 1e9 }[suffix];
    assert.ok(Math.abs(Number(number) * unit - expected) <= (suffix ? 0.05 * unit : 0),
      `底栏显示 ${number}${suffix} tokens，服务端记账 ${expected} tokens`);
    await chip.hover();
    await page.getByText('本任务 Token 统计最近 30 天已入账的用量。', { exact: true }).waitFor();
    const row = sessionRow(page, id);
    // 完成未读提示会占用任务信息槽，点击会话后再查这一格。
    await row.click();
    const sidebarTokens = row.getByTitle('本任务 Token 统计最近 30 天已入账的用量。');
    await sidebarTokens.waitFor({ timeout: 30_000 });
    assert.equal((await sidebarTokens.innerText()).trim().replace(/^·\s*/, ''), number + suffix);
  });
}
