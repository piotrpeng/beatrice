// D-1994：协同 Worker 面板的「排队消息」能打开，不报 leadSessionId required。
// D-1995：Claude 引擎选 Gemini 模型，加载 kwork_docs 的 make_xlsx 后仍能正常回复（网关不再因 schema 里的 null 类型 400）。
// D-1996：Codex Lead 在 AWB 项目里用 create_worker 建 Codex Worker → 创建成功，不报 BUSY（不再误判要切凭证）。
// 都要真实模型一轮，周档：ACC_WEEKLY=1 ACC_CASE=D-1994 bash acceptance/ci/desktop_test.sh acceptance/desktop/collabqueue.test.mjs
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, after, app, before, chooseCodexGpt6Model, chooseEngine, chooseModel, choosePermission, deleteSession, detach,
  ensureFixtureProject, go, openNewDraftForProject, press, seen, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

const weekly = { skip: !WEEKLY && '每周档', timeout: 600_000 };
let page;
let project;

before(async () => {
  if (!WEEKLY) return;
  ({ page } = await app());
  project = await ensureFixtureProject(page);
});
after(async () => { await detach(); });

const streamText = () => page.locator('.msg-stream-items').first().innerText();

async function startSession(model, text, engine = 'Claude') {
  await openNewDraftForProject(page, project, { worktree: false });
  await chooseEngine(page, engine);
  if (engine === 'Codex') await chooseCodexGpt6Model(page);
  else await chooseModel(page, model);
  await choosePermission(page, '完全访问');
  await sendChatMessage(page, text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 60_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  await waitSessionIdle(page, id);
  return id;
}

test(acc.case('D-1994', '协同 Worker 面板打开「排队消息」→ 显示列表，不报 leadSessionId required'), weekly, async () => {
  let lead;
  try {
    lead = await startSession('glm-5.3-flash', 'acc 验收：只调用一次 cindy_orca 的 start_team，worker_permission_mode 填 auto。不创建 Worker、不改文件、不结束团队，只回复 acc-team-ready。');
    await seen(page.getByRole('button', { name: '创建新 Worker', exact: true }).first(), '开启协同后没有 Worker 面板', 30_000);
    await press(page.getByRole('button', { name: '排队消息', exact: true }).first());
    await seen(page.getByText('没有排队消息', { exact: true }).first(), '排队消息弹层没有显示列表', 10_000);
    const body = await page.locator('body').innerText();
    assert.ok(!body.includes('leadSessionId required'), '打开排队消息仍报 leadSessionId required');
  } finally {
    if (lead) {
      await sendChatMessage(page, 'acc 验收：只调用一次 cindy_orca 的 end_team，只回复 acc-team-ended。');
      await waitSessionIdle(page, lead);
      await deleteSession(page, lead);
    }
  }
});

test(acc.case('D-1995', 'Claude 引擎 + Gemini 模型加载 make_xlsx 后正常回复，不报 schema type 400'), weekly, async () => {
  let id;
  try {
    id = await startSession('gemini-3.8-flash', 'acc 验收：先用 ToolSearch 加载 mcp__kwork_docs__make_xlsx（只加载，不调用，不写文件），然后只回复 acc-gemini-ok。');
    const text = await streamText();
    assert.ok(!text.includes("didn't specify the schema type field"), 'Gemini 仍因工具 schema 被网关拒绝');
    assert.ok(text.includes('acc-gemini-ok'), `Gemini 没有正常回复：${text.slice(-500)}`);
  } finally {
    if (id) await deleteSession(page, id);
  }
});

// 展开会话里的工具结果，取出 create_worker 返回的 Worker 会话号，收尾要连它一起删。
async function workerSessionIds() {
  const stream = page.locator('.msg-stream-items').first();
  for (const button of await stream.locator('[data-message-client-id] > button[aria-expanded="false"]').all()) await press(button);
  const texts = await stream.locator('[data-message-client-id] pre').allTextContents();
  return [...new Set(texts.flatMap((t) => [...t.matchAll(/worker_session_id\\?"\s*:\s*\\?"([0-9a-f-]{36})/g)].map((m) => m[1])))];
}

test(acc.case('D-1996', 'Codex Lead 在 AWB 项目里 create_worker 建 Codex Worker → 创建成功，不报 BUSY'), weekly, async () => {
  let lead;
  let workers = [];
  try {
    lead = await startSession(null, 'acc 验收：先调用一次 cindy_orca 的 start_team（worker_permission_mode 填 auto），再调用一次 create_worker，参数 {"role":"acc-codex","label":"acc-codex","agent":"codex"}，不带 initial_task。不改文件，最后只回复 acc-worker-ok 或工具返回的 errorCode。', 'Codex');
    workers = await workerSessionIds();
    const text = await streamText();
    assert.ok(!text.includes('BUSY'), `create_worker 仍返回 BUSY：${text.slice(-500)}`);
    assert.ok(text.includes('acc-worker-ok'), `Codex Worker 没有创建成功：${text.slice(-500)}`);
    assert.equal(workers.length, 1, '没有拿到新建 Worker 的会话号');
  } finally {
    if (lead) {
      await go(page, `#/cc-agent/${lead}`);
      await sendChatMessage(page, 'acc 验收：只调用一次 cindy_orca 的 end_team，只回复 acc-team-ended。');
      await waitSessionIdle(page, lead);
      for (const id of workers) {
        await go(page, `#/cc-agent/${id}`);
        await press(page.getByRole('button', { name: '更多操作', exact: true }).first());
        await press(page.getByRole('menuitem', { name: /^删除/ }).first());
        await press(page.getByRole('alertdialog').getByRole('button', { name: /^(删除|确认)/ }).first());
        await page.waitForFunction((sid) => !location.hash.includes(sid), id, { timeout: 20_000 });
      }
      await deleteSession(page, lead);
    }
  }
});
