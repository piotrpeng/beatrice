// 子代理活动记录：D-77 子 Agent 连着用同一个工具时，「进展」那行的时间跟着往后走，不停在启动那一分钟 [双]。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
// 中间那条命令要等 75 秒，加上起子 Agent 和收尾，快档默认的 3 分钟不够。
const slow = { timeout: 360_000 };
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

/** 「HH:MM」→ 当天第几分钟，用来比先后。 */
function minuteOf(text) {
  const m = text.match(/(\d{1,2}):(\d{2})/);
  assert.ok(m, `活动记录的时间应是「时:分」，实际是「${text}」`);
  return Number(m[1]) * 60 + Number(m[2]);
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-77', `子 Agent 连着用同一个工具，活动记录「进展」的时间跟着往后走（${engine} · AWB 项目）`), slow, async () => {
    await openNewDraftForProject(page, WS);
    await chooseEngine(page, engine);
    // Codex 的模型列表里没有 glm-5.3-flash，用默认模型。
    if (engine === 'Claude') await chooseModel(page, FAST_MODEL);
    // 写成一行：编辑器里输入换行会按回车，把一条消息拆成好几条发出去。单独的 `sleep` 会被 Claude Code 拦掉，要带上后续命令。
    await sendChatMessage(page, '请启动一个子 Agent（subagent），交给它的任务是：严格按顺序执行三条命令，每条单独一次调用，只用执行命令的那个工具，不要用其他工具。第一条 `echo acc-start`，第二条 `sleep 75 && echo acc-mid`，第三条 `echo acc-end`。等它结束后你只回复「完成」，不要做别的事。');
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);

    const card = page.locator('.msg-stream-items button[data-agent-task-open-panel="true"]').first();
    await card.waitFor({ timeout: 120_000 });
    // 趁还在跑时点开：这一轮结束后子 Agent 卡会收进「已工作」折叠里。
    await card.click();
    const detail = page.locator('[data-subagent-detail-mode]').filter({ visible: true }).first();
    await detail.waitFor({ timeout: 20_000 });
    await waitSessionIdle(page, id, 300_000);
    // 有的布局把活动记录收在「技术详情」里。
    const technical = detail.getByRole('button', { name: '技术详情' });
    if (await technical.count() && (await technical.first().getAttribute('aria-expanded')) === 'false') {
      await technical.first().click();
    }
    const rows = detail.locator('div.relative.flex');
    const started = rows.filter({ hasText: '已启动' }).first();
    await started.waitFor({ timeout: 20_000 });
    const progress = rows.filter({ hasText: '进展' }).filter({ hasText: '最近工具' }).last();
    await progress.waitFor({ timeout: 20_000 });

    const startedAt = minuteOf(await started.locator('span.text-10').first().innerText());
    const lastProgressAt = minuteOf(await progress.locator('span.text-10').first().innerText());
    assert.ok(
      lastProgressAt > startedAt,
      `最后一行「进展」的时间（${lastProgressAt}）应晚于「已启动」（${startedAt}），中间隔着 75 秒的命令`,
    );
  });
}
