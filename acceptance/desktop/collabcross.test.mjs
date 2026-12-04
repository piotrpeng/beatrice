// 跨引擎协同：D-1912 Lead 开协同、派一个另一引擎的 Worker 干活并回报 [双][A/S]。
// D-1991 只用大白话说「用协同模式」、不点工具名，Lead 也要自己找到协同工具 [双][A/S]。
// Worker 经 send_to_lead 回报一个只有它知道的口令；Lead 收到后用 list_workers 读出 Worker 的引擎，两行一起交回。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, accName, after, app, before, chooseCodexGpt6Model, chooseEngine, currentEngine, deleteSession, detach,
  ensureFixtureProject, ensureFixtureSshProject, openNewDraftForProject, press, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

const weekly = { skip: !WEEKLY && '每周档' };
let page;
let originalEngine;
const created = [];

before(async () => {
  ({ page } = await app());
  const ws = await ensureFixtureProject(page);
  await openNewDraftForProject(page, ws);
  originalEngine = await currentEngine(page);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
    if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  } finally {
    await detach();
  }
});

const stream = () => page.locator('.msg-stream-items');

// Codex 当 Lead 用目录里的 gpt-6 模型（照指令走、能稳定调工具）；Claude 当 Lead 用草稿默认模型。
// Codex Worker 也点名 gpt-6：不点名会落到目录第一个，lab 网关上那个常 500。
const LEADS = [
  { lead: 'Claude', worker: 'codex', pick: async () => {}, workerModel: '先调用 list_available_models，model 填 codex 下 id 以 gpt-6 开头的那个' },
  { lead: 'Codex', worker: 'claude-code', pick: (p) => chooseCodexGpt6Model(p), workerModel: 'model 不填' },
];

for (const project of ['AWB', 'SSH']) {
  for (const { lead, worker, pick, workerModel } of LEADS) {
    test(acc.case('D-1912', `${lead} 当 Lead 派 ${worker} Worker 干活并回报（${project} 项目）`), weekly, async () => {
      const token = accName('collab').toUpperCase();
      const ws = project === 'AWB' ? await ensureFixtureProject(page) : await ensureFixtureSshProject(page);
      await openNewDraftForProject(page, ws, project === 'SSH' ? { worktree: null } : {});
      await chooseEngine(page, lead);
      await pick(page);
      await sendChatMessage(page,
        '请开启协同模式（start_team），然后用 create_worker 创建一个 worker：'
        + `agent 填 ${worker}，label 用 acc-worker，${workerModel}，`
        + `initial_task 写「不要做别的，只调用 send_to_lead 回报 ${token}」。`
        + '派完就结束这一轮，等 worker 的回报。收到回报后调用 list_workers，再调用 end_team 结束协同。'
        + '最后只回复两行：第一行写 AGENT= 加 list_workers 里 acc-worker 的 agent，第二行原样写 worker 回报的内容。');
      await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
      const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
      created.push(id);

      // Lead 派完这一轮就结束，等 worker 回报把它叫醒后才写出最终两行。思考过程会复述指令里的「AGENT=」，
      // Lead 也可能在回报到达前先抢答一版；所以一直等到最后一条消息同时带上引擎名和口令。
      const deadline = Date.now() + 480_000;
      let finalReply = '';
      for (;;) {
        finalReply = (await stream().locator(':scope > *').last().innerText().catch(() => '')).trim();
        if (/AGENT=(codex|claude-code|pi)\b/.test(finalReply) && finalReply.includes(token)) break;
        if (Date.now() > deadline) break;
        await page.waitForTimeout(3_000);
      }
      await waitSessionIdle(page, id, 60_000);
      assert.match(finalReply, new RegExp(`AGENT=${worker}\\b`), `worker 应建成 ${worker}，实际：${finalReply.slice(0, 300)}`);
      assert.ok(finalReply.includes(token), `Lead 应收到 worker 回报的口令 ${token}，实际：${finalReply.slice(0, 300)}`);
    });
  }
}

function unpackJson(text) {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && Array.isArray(value.content)) {
      return value.content.flatMap((part) => part.type === 'text' ? unpackJson(part.text) : []);
    }
    return value && typeof value === 'object' && typeof value.ok === 'boolean' ? [value] : [];
  } catch {
    return [];
  }
}

async function rawToolResults() {
  for (const block of await stream().first().locator('[data-message-client-ids] > div > button[aria-expanded="false"]').all()) await press(block);
  for (const row of await stream().first().locator('[data-message-client-id] > button[aria-expanded="false"]').all()) await press(row);
  return (await stream().first().locator('[data-message-client-id] pre').allTextContents()).flatMap(unpackJson);
}

const PLAIN_LEADS = [
  { lead: 'Claude', pick: async () => {} },
  { lead: 'Codex', pick: (p) => chooseCodexGpt6Model(p) },
];

for (const project of ['AWB', 'SSH']) {
  for (const { lead, pick } of PLAIN_LEADS) {
    test(acc.case('D-1991', `${lead} 只听到「协同模式」也能自己开协同（${project} 项目）`), weekly, async () => {
      const token = accName('plain').toUpperCase();
      const ws = project === 'AWB' ? await ensureFixtureProject(page) : await ensureFixtureSshProject(page);
      await openNewDraftForProject(page, ws, project === 'SSH' ? { worktree: null } : {});
      await chooseEngine(page, lead);
      await pick(page);
      await sendChatMessage(page,
        `用协同模式开一个 Worker，名字叫 acc-worker，让它什么都别做，只把口令 ${token} 回报给你。`
        + '收到回报后结束协同，最后只回复 Worker 报回来的口令。');
      await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
      const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
      created.push(id);

      // 口令出现在用户消息里，只看最后一条消息，且要等它不再是用户消息本身。
      const deadline = Date.now() + 480_000;
      let finalReply = '';
      for (;;) {
        finalReply = (await stream().locator(':scope > *').last().innerText().catch(() => '')).trim();
        if (finalReply.includes(token) && !finalReply.includes('用协同模式开一个 Worker')) break;
        if (Date.now() > deadline) break;
        await page.waitForTimeout(3_000);
      }
      await waitSessionIdle(page, id, 60_000);
      assert.ok(finalReply.includes(token) && !finalReply.includes('用协同模式开一个 Worker'),
        `Lead 应收到 Worker 回报的口令 ${token}，实际：${finalReply.slice(0, 300)}`);
      // 口令模型自己也能复述，所以另读用户可展开的原始工具结果：开过协同、建过 Worker。
      const results = await rawToolResults();
      assert.ok(results.some((r) => r.ok && r.team_id), '没有成功的 start_team 结果');
      assert.ok(results.some((r) => r.ok && r.worker_session_id), '没有成功的 create_worker 结果');
    });
  }
}
