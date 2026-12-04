// D-46 前台命令不出「后台命令」卡，点后台命令卡打开命令详情（只验 Claude）。
// D-55 Codex 子 Agent 的用量也记到 Server（扣个人额度）。
// D-94 后台子 Agent 跑着时点停止，被停前那一段用量也记到 Server（只验 Claude）。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';
import { admin } from './desktop.mjs';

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

test(acc.case('D-46', '前台命令不出后台命令卡，点后台命令卡打开命令详情（Claude · AWB 项目）'), weekly, async () => {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  // 只能一行：输入框里回车就是发送，换行会把指令拆成几条消息。
  await sendChatMessage(page, [
    '按顺序做两件事，不要做别的：',
    '1. 用 Bash 工具在前台执行 `sleep 70 && echo acc-fg-done`，参数 timeout 设为 300000，不要设置 run_in_background；',
    '2. 它结束后，用 Bash 工具、设置 run_in_background 为 true，执行 `sleep 300 && echo acc-bg-done`。启动后立刻只回复「完成」，不要等它结束。',
  ].join(' '));
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);

  const stream = page.locator('.msg-stream-items');
  const cards = stream.locator('button[data-agent-task-open-panel="true"]');
  // 前台命令要跑 70 秒：发出后的头 60 秒里聊天流不该冒出任何任务卡。
  const fgCard = await cards.first().waitFor({ timeout: 60_000 }).then(() => true, () => false);
  assert.equal(fgCard, false, '前台命令运行中不应出现「后台命令」卡');

  // 后台命令：出卡，点击整卡 → 右栏是这条命令的详情。
  const card = cards.first();
  await card.waitFor({ timeout: 180_000 });
  await card.click();
  await page.waitForFunction(() => [...document.querySelectorAll('pre')].some((el) =>
    !el.closest('.msg-stream-items') && el.offsetParent !== null && el.textContent.includes('acc-bg-done')),
  null, { timeout: 20_000 });
  assert.equal(await page.getByText('暂无进度详情').filter({ visible: true }).count(), 0, '不应打开空的 Workflow 页');
});

/** 这个桌面会话在 Server 上记的用量行（Server 会话的标题就是桌面会话 id）。 */
async function serverUsageRows(desktopSessionId) {
  const { sessions = [] } = await admin('admin_operator_node_session_list', { name: 'marcus' });
  const sess = sessions.find((s) => s.title === desktopSessionId);
  if (!sess) return [];
  const { recent_turns: turns = [] } = await admin('admin_operator_node_usage', { name: 'marcus', days: 1 });
  return turns.filter((t) => t.session_id === sess.id);
}

test(acc.case('D-55', 'Codex 子 Agent 的用量也记到 Server（AWB 项目）'), weekly, async () => {
  await openNewDraftForProject(page, WS);
  // 不指定模型：lab 的 Codex 可能在网关或订阅模式，两边目录不同，用默认模型。
  await chooseEngine(page, 'Codex');
  await sendChatMessage(page, '请启动一个子 Agent（subagent），交给它的任务是：依次执行 6 条 shell 命令 `echo 1` 到 `echo 6`，每条单独执行一次，全部执行完再回复 OK。等它结束后你只回复「完成」，不要做别的事。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await waitSessionIdle(page, id, 300_000);

  // 一轮只有一次 turn：主线程一笔，子 Agent 按模型另记一笔。上报在收尾后异步发出。
  let rows = [];
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && rows.length < 2) {
    rows = await serverUsageRows(id);
    if (rows.length < 2) await page.waitForTimeout(2_000);
  }
  assert.ok(rows.length >= 2, `Server 上这一轮只有 ${rows.length} 笔用量，子 Agent 的那笔没记上：${JSON.stringify(rows)}`);
});

for (const engine of ['Claude', 'Codex']) {
}

test(acc.case('D-94', '后台子 Agent 跑着时点停止，被停前那一段用量也记到 Server（Claude · AWB 项目）'), weekly, async () => {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  // glm-5.3-flash 不照做 run_in_background（见 D-57）。
  await chooseModel(page, 'gpt-6.1-sol');
  // 每条命令单独执行 = 子 Agent 各调一次模型；最后长睡，保证点停止时它还在跑。
  await sendChatMessage(page, '用 Agent 工具启动一个子 Agent，参数 run_in_background 设为 true，交给它的任务是：用 Bash 工具依次单独执行 `echo acc-1`、`echo acc-2`、`echo acc-3`、`echo acc-4`，每条执行完用一句话说结果，最后用 Bash 工具执行 `sleep 600 && echo acc-sub-done`，参数 timeout 设为 900000。启动后你立刻只回复「已启动」，不要等它结束，也不要做别的事。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await page.locator('.msg-stream-items').getByText('已启动', { exact: true }).first().waitFor({ timeout: 120_000 });

  // 主线那一段在回复后异步上报，先等它落库，再让子 Agent 跑完那几条命令进入长睡。
  let rows = [];
  for (const deadline = Date.now() + 60_000; Date.now() < deadline && rows.length === 0;) {
    rows = await serverUsageRows(id);
    if (rows.length === 0) await page.waitForTimeout(2_000);
  }
  assert.ok(rows.length > 0, '主线回复「已启动」的那一段用量没记上');
  await page.waitForTimeout(60_000);
  const seen = new Set((await serverUsageRows(id)).map((t) => t.id));

  const stop = page.getByRole('button', { name: '停止生成' });
  await stop.click();
  await stop.waitFor({ state: 'detached', timeout: 30_000 });

  // 停止前子 Agent 的那些调用没有任何收尾结果覆盖：只能靠停止后的补报记上。
  let fresh = [];
  for (const deadline = Date.now() + 60_000; Date.now() < deadline && fresh.length === 0;) {
    fresh = (await serverUsageRows(id)).filter((t) => !seen.has(t.id));
    if (fresh.length === 0) await page.waitForTimeout(2_000);
  }
  assert.ok(fresh.length > 0, '点停止后，子 Agent 被停前那一段用量没补记到 Server');
  const output = fresh.reduce((sum, t) => sum + (Number(t.output_tokens) || 0), 0);
  assert.ok(output > 0, `补记的用量里没有输出 token：${JSON.stringify(fresh)}`);
});
