// 子代理密集会话翻历史：D-47 子代理连续执行几百条命令后，往上翻到顶一次就能看到它之前的那一轮 [A]。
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

/** 消息区所在的滚动容器离顶部多远。 */
function scrollTop() {
  return page.evaluate(() => {
    let el = document.querySelector('.msg-stream-items')?.parentElement ?? null;
    while (el && !/(auto|scroll)/.test(getComputedStyle(el).overflowY)) el = el.parentElement;
    return el ? el.scrollTop : null;
  });
}

test(acc.case('D-47', '子代理密集会话往上翻到顶一次，就能看到子代理之前的那一轮'), weekly, async () => {
  const token = `acc-sub-${Math.random().toString(36).slice(2, 8)}`;
  const marker = `${token}-ONE`;
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  await sendChatMessage(page, `请只回复 ${marker}，不要任何其他内容，也不要调用工具。`);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  // 用户气泡里也有暗号，等到第二处（回复）出现才算这一轮答完，再发下一条，免得进排队区。
  await page.waitForFunction((m) => {
    const text = document.querySelector('.msg-stream-items')?.textContent ?? '';
    return text.split(m).length > 2;
  }, marker, { timeout: 120_000 });
  await waitSessionIdle(page, id);

  await sendChatMessage(page, [
    '请严格按下面两步做，不要省略、不要合并命令：',
    '1. 用 Agent 工具派一个子 agent，交给它的任务是：用 Bash 工具执行 500 次 `echo n`（n 依次为 1 到 500），',
    '每条命令单独一次 Bash 调用，每次回复同时发起 20 个 Bash 调用，一共 25 轮，全部执行完再结束。',
    '2. 子 agent 结束后，你输出从 1 到 80 的整数，每行一个，不要其他内容。',
  ].join('\n'));
  await page.locator('.msg-stream-items').getByText(/^\s*80\s*$/).first().waitFor({ timeout: 480_000 });
  await waitSessionIdle(page, id, 120_000);

  // 切走再切回：离开时超长会话只在内存里留最新一段，切回来往上翻要从库里分页取。
  await openNewDraftForProject(page, WS);
  await sessionRow(page, id).click();
  const items = page.locator('.msg-stream-items');
  await items.getByText(/^\s*80\s*$/).first().waitFor({ timeout: 30_000 });
  assert.equal(await items.getByText(marker).count(), 0, '切回后暗号那一轮应当还在未加载的历史里');

  // 往上滚，第一次到顶就停手。
  await items.hover();
  for (let i = 0; i < 60 && (await scrollTop()) !== 0; i += 1) {
    await page.mouse.wheel(0, -2000);
    await page.waitForTimeout(150);
  }
  assert.equal(await scrollTop(), 0, '应能滚到消息区顶部');
  await items.getByText(marker).first().waitFor({ timeout: 15_000 }).catch(() => {
    throw new Error('往上翻到顶一次后 15 秒内没出现暗号那一轮（还要再上滑才能翻过子代理的内部消息）');
  });
});
