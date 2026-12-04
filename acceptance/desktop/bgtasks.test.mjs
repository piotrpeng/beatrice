import { WEEKLY, acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach, ensureFixtureProject, openNewDraftForProject, sendChatMessage, test } from './desktop.mjs';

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

for (const engine of ['Claude', 'Codex']) {
}

// 后台 Bash 跑完后顶部「后台任务运行中」会消失（只验 Claude：Codex 没有后台命令）。
test(acc.case('D-2049', '后台 Bash 跑完后顶部「后台任务运行中」消失（Claude · AWB 项目）'), weekly, async () => {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  await sendChatMessage(page, '请用 Bash 工具并设置 run_in_background，执行 `sleep 20`。启动后只回复「已启动」，不要做别的事。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);

  // 先确认后台 Bash 真在跑，否则「消失」说明不了什么。
  const indicator = page.getByText(/后台任务运行中/).filter({ visible: true }).first();
  await indicator.waitFor({ timeout: 120_000 });
  // 命令跑完后不切会话、不刷新，指示器 90 秒内应消失。
  await page.getByText(/后台任务运行中/).first().waitFor({ state: 'hidden', timeout: 90_000 });
});
