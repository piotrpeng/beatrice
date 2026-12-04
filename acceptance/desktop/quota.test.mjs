// 个人额度用完后的提示：D-93 已有会话问过一轮后额度用完，再发一条 → 消息流里出现额度用完的提示，
// 不再静默没反应 [双][A]。D-1387 跑到一半额度用完被 Server 叫停 → 横幅写明几点重置后自动继续，
// 额度恢复后自动接着跑；取消自动继续后不再续 [双][A]。D-2276 目标模式下额度用完再恢复，目标接着
// 推进，agent 不把额度叫停当成用户叫停 [双]。
// 额度临时调成 1 只动 lab 上公用号自己的个人上限，收尾按原值恢复（NULL = 跟随全局默认）。
import assert from 'node:assert/strict';
import {
  USER, acc, accName, admin, after, app, before, chooseEngine, chooseModel, choosePermission, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, press, sendChatMessage, sessionRow, test, waitSessionIdle,
} from './desktop.mjs';

const CLAUDE_FAST_MODEL = 'glm-5.3-flash';
const HINT = /本档 token 额度已用完/;
let page;
let WS;
let me;
const created = [];
// 一条用例要问一轮模型、再等用量记账，默认 3 分钟不够。
const slow = { timeout: 360_000 };

async function myQuotaRow() {
  const { operators } = await admin('admin_token_quota_list');
  const row = (operators ?? []).find((r) => r.username === USER);
  assert.ok(row, `额度列表里找不到 ${USER}`);
  return row;
}

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
  me = await myQuotaRow();
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
  } finally {
    await detach();
  }
});

/** 本轮用量记账后把个人上限压到 1，fn 跑完恢复原值。 */
async function withQuotaExhausted(fn) {
  await admin('admin_operator_node_quota_set', { user_id: me.user_id, token_quota_5h: 1 });
  try {
    // 上一轮的用量由桌面在轮次结束后异步上报，等节点确实记到超额再发。
    const deadline = Date.now() + 60_000;
    for (;;) {
      const row = await myQuotaRow();
      if (row.token_quota_limit === 1 && row.token_quota_used >= 1) break;
      assert.ok(Date.now() < deadline, `额度没进超额状态：${JSON.stringify(row)}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
    return await fn();
  } finally {
    await admin('admin_operator_node_quota_set', { user_id: me.user_id, token_quota_5h: me.token_quota_5h ?? null });
  }
}

async function exhaustedSendShowsHint(engine) {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, engine);
  if (engine === 'Claude') await chooseModel(page, CLAUDE_FAST_MODEL);
  await sendChatMessage(page, 'acc：请只回复 OK，不要调用工具。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await page.locator('.msg-stream-items').getByText('OK', { exact: true }).first().waitFor({ timeout: 180_000 });
  await waitSessionIdle(page, id);

  await withQuotaExhausted(async () => {
    await sendChatMessage(page, 'acc：额度用完后的这一条');
    const hint = page.getByText(HINT).first();
    await hint.waitFor({ timeout: 60_000 });
    const text = await hint.innerText();
    assert.doesNotMatch(text, /QUOTA_EXCEEDED|turn\/start failed|REMOTE_DAEMON_CLOSED/, `提示里不该带内部码：${text}`);
    await waitSessionIdle(page, id, 30_000);
    await page.getByRole('button', { name: '发送消息', exact: true }).waitFor({ timeout: 10_000 });
  });
}

test(acc.case('D-93', 'Claude 会话额度用完后再发一条，消息流里出现额度用完的提示'), slow, async () => {
  await exhaustedSendShowsHint('Claude');
});

test(acc.case('D-93', 'Codex 会话额度用完后再发一条，消息流里出现额度用完的提示'), slow, async () => {
  await exhaustedSendShowsHint('Codex');
});

// ---------------------------------------------------------------------------
// D-1387：跑到一半额度用完被叫停，额度恢复后自动续跑。
// ---------------------------------------------------------------------------

const LONG_TASK = 'acc：用 shell 依次执行六次 `sleep 20`（每次单独一条命令），全部跑完后只回复 DONE。';
const STOPPED = /本档 token 额度已用完/;
const AUTO = /重置后自动继续|额度恢复后自动继续/;
// 等叫停（一两分钟）+ 等恢复（轮询 60 秒一次），比 D-93 长。
const slower = { timeout: 600_000 };

/** 开一个会话跑长任务，等它真的跑起来（侧栏转圈）。 */
async function startLongTask(engine) {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, engine);
  if (engine === 'Claude') await chooseModel(page, CLAUDE_FAST_MODEL);
  await sendChatMessage(page, LONG_TASK);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await sessionRow(page, id).getByRole('img', { name: '运行中' }).waitFor({ timeout: 60_000 });
  return id;
}

/** 跑着的时候把个人上限压到 1，等横幅出来（节点入账后叫停，最多一两分钟）。fn 跑完恢复原值。 */
async function withQuotaStopped(id, fn, stopped = page.getByText(STOPPED).first()) {
  await admin('admin_operator_node_quota_set', { user_id: me.user_id, token_quota_5h: 1 });
  let restored = false;
  const restore = async () => {
    if (restored) return;
    restored = true;
    await admin('admin_operator_node_quota_set', { user_id: me.user_id, token_quota_5h: me.token_quota_5h ?? null });
  };
  try {
    await stopped.waitFor({ timeout: 180_000 });
    await waitSessionIdle(page, id, 60_000);
    return await fn(restore);
  } finally {
    await restore();
  }
}

async function stopAndResumeAfterRecovery(engine) {
  const id = await startLongTask(engine);
  await withQuotaStopped(id, async (restore) => {
    const text = await page.getByText(STOPPED).first().innerText();
    assert.doesNotMatch(text, /QUOTA_EXCEEDED|awb_quota_exceeded/, `提示里不该带内部码：${text}`);
    await page.getByText(AUTO).first().waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: '立即继续', exact: true }).waitFor({ timeout: 10_000 });
    // 额度放回去：桌面每 60 秒查一次，恢复了就自动发「继续」接着跑。
    await restore();
    await page.getByText('额度恢复，自动继续').first().waitFor({ timeout: 150_000 });
    await sessionRow(page, id).getByRole('img', { name: '运行中' }).waitFor({ timeout: 60_000 });
  });
  await press(page.getByRole('button', { name: '停止生成' }));
  await waitSessionIdle(page, id, 60_000);
}

test(acc.case('D-1387', 'Claude 会话跑到一半额度用完被叫停，额度恢复后自动续跑'), slower, async () => {
  await stopAndResumeAfterRecovery('Claude');
});

test(acc.case('D-1387', 'Codex 会话跑到一半额度用完被叫停，额度恢复后自动续跑'), slower, async () => {
  await stopAndResumeAfterRecovery('Codex');
});

test(acc.case('D-1387', '取消自动继续后额度恢复也不续跑'), slower, async () => {
  const id = await startLongTask('Claude');
  await withQuotaStopped(id, async (restore) => {
    await press(page.getByRole('button', { name: '取消自动继续', exact: true }));
    await page.getByText(AUTO).first().waitFor({ state: 'detached', timeout: 10_000 });
    await page.getByRole('button', { name: '立即继续', exact: true }).waitFor({ timeout: 10_000 });
    await restore();
    // 轮询间隔 60 秒：等过两轮，确认没有自动续跑。
    await new Promise((r) => setTimeout(r, 130_000));
    assert.equal(await page.getByText('额度恢复，自动继续').count(), 0, '取消后不该自动续跑');
    assert.equal(await sessionRow(page, id).getByRole('img', { name: '运行中' }).count(), 0, '取消后会话不该又跑起来');
  });
});


// ---------------------------------------------------------------------------
// D-2276：目标模式下额度用完被叫停，额度恢复后目标接着推进。
// ---------------------------------------------------------------------------

const GOAL_STEPS = '用 shell 依次执行八条命令，每条单独执行：`sleep 20 && echo step1` 到 `sleep 20 && echo step8`。';

async function typeInComposer(text) {
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await editor.type(text);
}

async function goalResumesAfterQuota(engine) {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, engine);
  if (engine === 'Claude') await chooseModel(page, CLAUDE_FAST_MODEL);
  await choosePermission(page, '完全访问');
  await sendChatMessage(page, 'acc：请只回复 OK');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  const stream = page.locator('.msg-stream-items');
  await stream.getByText('OK', { exact: true }).first().waitFor({ timeout: 180_000 });
  await waitSessionIdle(page, id);

  const file = `${accName('goalquota')}.txt`;
  await typeInComposer(`/goal ${GOAL_STEPS}全部执行完后在工作区根目录创建文件 ${file}，内容只有一行 done。文件写好即达成`);
  await page.keyboard.press('Enter');
  const clear = page.getByRole('button', { name: '清除目标' }).first();
  await clear.waitFor({ timeout: 90_000 });
  try {
    await sessionRow(page, id).getByRole('img', { name: '运行中' }).waitFor({ timeout: 60_000 });
    await page.waitForTimeout(10_000);
    await withQuotaStopped(id, async (restore) => {
      await restore();
      await page.getByText('用量已恢复，继续目标').first().waitFor({ timeout: 150_000 });
      await sessionRow(page, id).getByRole('img', { name: '运行中' }).waitFor({ timeout: 60_000 });
    }, page.getByText('用量受限').first());
    // 恢复后的这一轮里 agent 不能把额度叫停当成用户叫停（那样会把目标判成已受阻）。
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      assert.equal(await page.getByText('已受阻').count(), 0, '额度恢复后目标不该变成已受阻');
      await page.waitForTimeout(2_000);
    }
    await page.getByText('目标推进中').first().waitFor({ timeout: 5_000 });
  } finally {
    if (await clear.count()) await press(clear).catch(() => {});
    await waitSessionIdle(page, id, 60_000).catch(() => {});
  }
}

test(acc.case('D-2276', 'Claude 目标跑到一半额度用完被叫停，额度恢复后目标接着推进'), slower, async () => {
  await goalResumesAfterQuota('Claude');
});

test(acc.case('D-2276', 'Codex 目标跑到一半额度用完被叫停，额度恢复后目标接着推进'), slower, async () => {
  await goalResumesAfterQuota('Codex');
});
