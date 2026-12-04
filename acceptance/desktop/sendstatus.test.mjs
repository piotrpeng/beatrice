// 发送后的状态行：D-100 不再等 agent 真正起跑才亮「正在处理，<用户名>」[双][A/S]。
// 新会话首条：新会话页输入框一出现，状态行就在；会话内第二条：和用户气泡同时出现。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, chooseCodexGpt6Model, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, ensureFixtureSshProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

/** Claude 用出字快的模型；Codex 用目录里的 gpt-6 模型（订阅下是 gpt-6-luna，网关下是 gpt-6-sol，见 chooseCodexGpt6Model）。 */
const FAST_MODEL = 'glm-5.3-flash';
/** 状态行比参照物（输入框 / 用户气泡）晚出现的上限。之前要等派发前准备走完，隔一两秒。 */
const MAX_GAP_MS = 100;
/** 用户名按账号显示名，大小写不定，只认前缀。 */
const STATUS_PREFIX = '正在处理，';
const STATUS_RE = /正在处理，/;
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
  return { text: `acc-sendstatus 请计算 ${a} 加 ${b}，只回复结果数字，不要调用工具。`, answer: String(a + b) };
}

/**
 * 在页面里逐帧记录三个时刻：会话页输入框区域出现、输入框以外出现这条用户消息、输入框上方
 * 出现「正在处理，」。页面是单页应用，新会话首条发出后的跳转不会打断这个循环。
 */
async function watchSend(bubbleText) {
  await page.evaluate(({ bubble, status }) => {
    const seen = { composerAt: null, bubbleAt: null, statusAt: null };
    window.__accSendStatus = seen;
    const xpath = `//*[not(ancestor-or-self::*[@contenteditable="true"])][normalize-space(text())=${JSON.stringify(bubble)}]`;
    const tick = () => {
      const now = performance.now();
      const zone = /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash)
        ? document.querySelector('.wallpaper-composer-zone')
        : null;
      if (seen.composerAt === null && zone) seen.composerAt = now;
      if (seen.bubbleAt === null
        && document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue) {
        seen.bubbleAt = now;
      }
      if (seen.statusAt === null && zone && zone.innerText.includes(status)) seen.statusAt = now;
      if (seen.composerAt === null || seen.bubbleAt === null || seen.statusAt === null) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, { bubble: bubbleText, status: STATUS_PREFIX });
}

/** reference：'composerAt'（新会话首条，以输入框出现为准）或 'bubbleAt'（会话内，以气泡出现为准）。 */
async function assertStatusFollows(reference, label) {
  await page.waitForFunction(() => {
    const seen = window.__accSendStatus;
    return seen && seen.composerAt !== null && seen.bubbleAt !== null && seen.statusAt !== null;
  }, null, { timeout: 60_000 });
  const seen = await page.evaluate(() => window.__accSendStatus);
  const gap = Math.round(seen.statusAt - seen[reference]);
  const what = reference === 'composerAt' ? '输入框' : '用户气泡';
  assert.ok(gap <= MAX_GAP_MS, `${label}：状态行比${what}晚了 ${gap}ms（应不超过 ${MAX_GAP_MS}ms）`);
}

async function chooseFastModel(engine) {
  if (engine === 'Claude') return chooseModel(page, FAST_MODEL);
  await chooseCodexGpt6Model(page);
}

async function runCase(engine, project, draft) {
  await openNewDraftForProject(page, project, draft);
  await chooseEngine(page, engine);
  await chooseFastModel(engine);
  // 上一个用例的状态行要先退场，否则会被当成这次的。
  await page.getByText(STATUS_RE).first().waitFor({ state: 'detached', timeout: 15_000 });

  const first = question();
  await watchSend(first.text);
  await sendChatMessage(page, first.text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await assertStatusFollows('composerAt', '新会话首条');
  await page.getByText(first.answer).first().waitFor({ timeout: 120_000 });
  await waitSessionIdle(page, id);
  await page.getByText(STATUS_RE).first().waitFor({ state: 'detached', timeout: 15_000 });

  const second = question();
  await watchSend(second.text);
  await sendChatMessage(page, second.text);
  await assertStatusFollows('bubbleAt', '会话内第二条');
  await page.getByText(second.answer).first().waitFor({ timeout: 120_000 });
  await waitSessionIdle(page, id);
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-100', `用户气泡出现时状态行同时出现（${engine} · AWB 项目）`), async () => {
    await runCase(engine, WS, {});
  });

  test(acc.case('D-100', `用户气泡出现时状态行同时出现（${engine} · SSH 项目）`), async () => {
    await runCase(engine, await ensureFixtureSshProject(page), { worktree: null });
  });
}
