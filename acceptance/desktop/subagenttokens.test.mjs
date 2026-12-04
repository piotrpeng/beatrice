// 子 Agent 卡片 token 数：D-95 显示的是子 Agent 各次请求累计的消耗，不是收尾时的上下文大小。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
const UNITS = { '': 1, k: 1e3, M: 1e6, B: 1e9 };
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

/** 卡片第二行「1.2k tokens」→ 数字；还没显示时返回 0。 */
async function cardTokens(card) {
  const m = (await card.innerText().catch(() => '')).match(/([\d.]+)\s*([kMB]?) tokens/);
  return m ? Math.round(Number(m[1]) * UNITS[m[2]]) : 0;
}

// Codex 子代理卡片本来就按子线程累计显示，这条只验 Claude。
test(acc.case('D-95', '子 Agent 卡片的 token 数随请求次数累计（Claude · AWB 项目）'), { timeout: 300_000 }, async () => {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  await sendChatMessage(page, [
    '请按顺序做三件事，子 Agent 都在前台运行、不要放到后台：',
    '1. 启动一个子 Agent，description 填 `acc-one`，交给它的任务是：执行一条命令 `echo acc-1`，然后结束。',
    '2. 等它结束后，再启动一个子 Agent，description 填 `acc-five`，交给它的任务是：依次分 5 次单独执行命令 `echo acc-1`、`echo acc-2`、`echo acc-3`、`echo acc-4`、`echo acc-5`（每次只执行一条），然后结束。',
    '3. 两个子 Agent 都结束后，你自己执行命令 `sleep 20 && echo acc-wait`，然后只回复「完成」。',
  ].join('\n'));
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);

  const cards = page.locator('.msg-stream-items button[data-agent-task-open-panel="true"]');
  const one = cards.filter({ hasText: 'acc-one' }).first();
  const five = cards.filter({ hasText: 'acc-five' }).first();
  // 这一轮结束后卡片会收进「已工作」折叠，趁主线还在跑时记下各自见过的最大值（数字只增不减）。
  const seen = { one: 0, five: 0 };
  const idle = waitSessionIdle(page, id, 280_000).then(() => true);
  let done = false;
  idle.then(() => { done = true; }, () => { done = true; });
  while (!done) {
    seen.one = Math.max(seen.one, await cardTokens(one));
    seen.five = Math.max(seen.five, await cardTokens(five));
    await page.waitForTimeout(500);
  }
  await idle;

  assert.ok(seen.one > 0 && seen.five > 0, `两张子 Agent 卡片都应显示 token 数：${JSON.stringify(seen)}`);
  // 两个子 Agent 收尾时的上下文差不多大；按累计口径，6 次请求的那个应明显多于 2 次请求的那个。
  assert.ok(seen.five >= 2 * seen.one, `acc-five 的 token 数应至少是 acc-one 的 2 倍：${JSON.stringify(seen)}`);
});
