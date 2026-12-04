// 会话内换引擎：D-35 已建 Claude 会话在模型选择器里先选 Codex、再选模型 → 弹确认，确认后下一条由 Codex 回复 [A]。
// 「由 Codex 回复」经节点接口独立核对：这一轮的回答出现在 operator 的 Codex 会话记录里。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, after, app, before, chooseEngine, chooseModel, closeMenus, currentEngine, deleteSession, detach,
  ensureFixtureProject, node, openNewDraftForProject, press, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
const weekly = { skip: !WEEKLY && '每周档' };
let page;
let n;
let WS;
let originalEngine;
const created = [];

before(async () => {
  ({ page } = await app());
  n = await node();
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
  return { text: `请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容，也不要调用工具。`, answer: String(a + b) };
}

/** 某引擎在 sinceMs 之后写过的会话记录里有没有这段文字。 */
async function transcriptHas(agent, text, sinceMs) {
  const list = await n.must('transcript_list', { agent, since_ms: sinceMs });
  for (const f of list.files ?? list.transcripts ?? list ?? []) {
    const p = f.path ?? f;
    const r = await n.must('transcript_read', { agent, path: p });
    if ((r.transcript?.content ?? r.transcript?.text ?? JSON.stringify(r.transcript ?? '')).includes(text)) return true;
  }
  return false;
}

test(acc.case('D-35', '已建 Claude 会话在模型选择器里选 Codex 模型，确认后下一条由 Codex 回复'), weekly, async () => {
  const startedAt = Date.now() - 5_000;
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  const q1 = question();
  await sendChatMessage(page, q1.text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  const stream = page.locator('.msg-stream-items');
  await stream.getByText(q1.answer, { exact: true }).first().waitFor({ timeout: 120_000 });
  await waitSessionIdle(page, id);

  // 会话内的模型选择器只列当前引擎：先在顶部分段点 Codex（弹确认），确认后再选 Codex 的模型。
  await closeMenus(page);
  await page.getByRole('button', { name: /^选择模型/ }).click();
  const list = page.getByRole('listbox', { name: '模型列表' });
  await list.waitFor();
  await press(page.getByRole('tab', { name: 'Codex', exact: true }).first());
  const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText: /切换|引擎|Agent/ }).last();
  await confirm.waitFor({ timeout: 10_000 });
  await press(confirm.getByRole('button', { name: /^(切换 Agent|切换|确认)/ }).first());
  await confirm.waitFor({ state: 'hidden', timeout: 15_000 });
  await press(list.getByRole('option').filter({ hasText: new RegExp(`^${FAST_MODEL}`) }).first());

  const q2 = question();
  await sendChatMessage(page, q2.text);
  await stream.getByText(q2.answer, { exact: true }).first().waitFor({ timeout: 180_000 });
  await waitSessionIdle(page, id);
  let codex = false;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !(codex = await transcriptHas('codex', q2.answer, startedAt))) await page.waitForTimeout(2000);
  assert.ok(codex, '切换后的这一轮回答应记在 Codex 的会话记录里');
});
