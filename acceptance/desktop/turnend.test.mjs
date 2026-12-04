// 回复完成的那一刻：D-1819 输入框上方不会闪出「任务执行到一半时应用退出，已被中断」提示条 [双][A/S]。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, ensureFixtureSshProject, openNewDraftForProject, sendChatMessage, test,
  waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
const BANNER = '[data-testid="interrupted-turn-banner"]';
/** 回复完成后继续盯提示条的时长：结束时间落库、广播都在这段之内。 */
const SETTLE_MS = 5_000;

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

/** 页面里每 50ms 查一次提示条，比 Node 侧轮询不漏掉一闪而过的那几帧。 */
async function startBannerWatch() {
  await page.evaluate((sel) => {
    window.__accBannerSeen = 0;
    clearInterval(window.__accBannerTimer);
    window.__accBannerTimer = setInterval(() => {
      if (document.querySelector(sel)) window.__accBannerSeen += 1;
    }, 50);
  }, BANNER);
}

async function stopBannerWatch() {
  return page.evaluate(() => {
    clearInterval(window.__accBannerTimer);
    return window.__accBannerSeen;
  });
}

const targets = [
  { label: 'AWB 项目', project: () => ensureFixtureProject(page), draft: {} },
  { label: 'SSH 项目', project: () => ensureFixtureSshProject(page), draft: { worktree: null } },
];

test(
  acc.case('D-1819', '回复完成后到结束时间落库的这段空窗里，输入框上方不出现「应用退出已被中断」提示条'),
  { timeout: 480_000 },
  async () => {
    for (const target of targets) {
      const project = await target.project();
      for (const engine of ['Claude', 'Codex']) {
        await openNewDraftForProject(page, project, target.draft);
        await chooseEngine(page, engine);
        await chooseModel(page, FAST_MODEL);
        let seen = 0;
        await startBannerWatch();
        try {
          await sendChatMessage(page, 'acc：请只回复 OK，不要调用工具。');
          await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
          const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
          created.push(id);
          await waitSessionIdle(page, id);
          await page.waitForTimeout(SETTLE_MS);
        } finally {
          seen = await stopBannerWatch();
        }
        assert.equal(seen, 0, `${target.label} ${engine}：回复完成前后出现了「应用退出已被中断」提示条（采样 ${seen} 次）`);
      }
    }
  },
);
