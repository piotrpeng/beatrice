// 切换长会话：D-42 在两个长会话之间切换 → 切换时不出现空白帧，消息区不跳动 [A]。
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

/** 开一个会话，让回复有几百行，返回会话 id 与会话里独有的标记。 */
async function longSession() {
  const token = `acc-long-${Math.random().toString(36).slice(2, 8)}`;
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  await sendChatMessage(page, `${token}：请输出从 1 到 300 的整数，每行一个，不要任何其他内容，也不要调用工具。`);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await page.locator('.msg-stream-items').getByText(/^\s*300\s*$/).first().waitFor({ timeout: 240_000 });
  await waitSessionIdle(page, id);
  return { id, token };
}

/** 点侧栏切到目标会话，逐帧记录消息区：有没有内容、是不是目标会话、滚动位置。 */
async function switchAndSample(target) {
  await page.evaluate((token) => {
    const samples = [];
    window.__accSamples = samples;
    const t0 = performance.now();
    const tick = () => {
      const items = document.querySelector('.msg-stream-items');
      let scroller = items?.parentElement ?? null;
      while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
      samples.push({
        t: performance.now() - t0,
        children: items ? items.children.length : -1,
        text: items ? (items.textContent ?? '').length : 0,
        isTarget: Boolean(items && items.textContent.includes(token)),
        fromBottom: scroller ? Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) : null,
      });
      if (performance.now() - t0 < 2500) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, target.token);
  await sessionRow(page, target.id).click();
  await page.waitForTimeout(2800);
  return page.evaluate(() => window.__accSamples);
}

test(acc.case('D-42', '切换两个长会话，不出现空白帧，消息区不跳动'), weekly, async () => {
  const a = await longSession();
  const b = await longSession();
  for (const target of [a, b, a]) {
    const samples = await switchAndSample(target);
    const first = samples.findIndex((s) => s.isTarget);
    assert.ok(first >= 0, `切到 ${target.token} 后 2.5 秒内消息区应显示它的内容`);
    const blank = samples.filter((s) => s.children <= 0 || s.text === 0);
    assert.equal(blank.length, 0, `切换过程中不应有空白帧（空白帧出现在 ${blank.map((s) => Math.round(s.t)).join(', ')} ms）`);
    const after = samples.slice(first).map((s) => s.fromBottom);
    const moves = after.filter((v, i) => i > 0 && Math.abs(v - after[i - 1]) > 2).length;
    assert.ok(moves === 0, `显示目标会话后消息区不应再跳动（距底部距离依次为 ${[...new Set(after)].join(' → ')}）`);
  }
});
