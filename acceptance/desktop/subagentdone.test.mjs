// 子代理活动记录：D-89 子 Agent 跑完只记一行「已完成」，同一个结束信号报两次不重复记 [双]。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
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

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-89', `子 Agent 跑完，活动记录只有一行「已完成」（${engine} · AWB 项目）`), { timeout: 240_000 }, async () => {
    await openNewDraftForProject(page, WS);
    await chooseEngine(page, engine);
    // Codex 的模型列表里没有 glm-5.3-flash，用默认模型。
    if (engine === 'Claude') await chooseModel(page, FAST_MODEL);
    await sendChatMessage(page, '请启动一个子 Agent（subagent），交给它的任务是：执行一条命令 `echo acc-done`，然后结束。等它结束后你只回复「完成」，不要做别的事。');
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);

    const card = page.locator('.msg-stream-items button[data-agent-task-open-panel="true"]').first();
    await card.waitFor({ timeout: 120_000 });
    // 趁还在跑时点开：这一轮结束后子 Agent 卡会收进「已工作」折叠里。
    await card.click();
    const detail = page.locator('[data-subagent-detail-mode]').filter({ visible: true }).first();
    await detail.waitFor({ timeout: 20_000 });
    await waitSessionIdle(page, id, 180_000);
    const technical = detail.getByRole('button', { name: '技术详情' });
    if (await technical.count() && (await technical.first().getAttribute('aria-expanded')) === 'false') {
      await technical.first().click();
    }
    const rows = detail.locator('div.relative.flex');
    const done = rows.filter({ has: page.locator('span.font-medium', { hasText: /^已完成$/ }) });
    await done.first().waitFor({ timeout: 20_000 });
    // Claude 的第二个结束信号（task_notification）可能比这一轮收尾晚一点到，等它落地再数。
    await page.waitForTimeout(5_000);
    assert.equal(await done.count(), 1, '活动记录里应只有一行「已完成」');
  });
}
