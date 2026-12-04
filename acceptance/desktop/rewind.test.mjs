// Codex 编辑重发 / 回到此处：D-33 两轮后编辑第二条、再回到第二条 [A/S]；D-34 线程第一轮上编辑重发 [A]。
// Codex 0.156 起 app-server 没有 thread/rollback，这两条验的是改走原生 turn 边界 fork 之后的行为。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, ensureFixtureSshProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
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

/** 随机加法：答案不在提问里，消息区出现答案只能是模型真回复了这一轮。 */
function question() {
  const a = 1000 + Math.floor(Math.random() * 8000);
  const b = 1000 + Math.floor(Math.random() * 8000);
  return { text: `请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容，也不要调用工具。`, answer: String(a + b) };
}

const stream = () => page.locator('.msg-stream-items');
const FAILURE = /编辑重发失败|rewind 失败|无可用边界|无法回退|请重试/;

async function ask(q, id) {
  await sendChatMessage(page, q.text);
  await stream().getByText(q.answer, { exact: true }).first().waitFor({ timeout: 120_000 });
  if (id) await waitSessionIdle(page, id);
}

async function startCodexSession(project, draft = {}) {
  await openNewDraftForProject(page, project, draft);
  await chooseEngine(page, 'Codex');
  await chooseModel(page, FAST_MODEL);
  const q = question();
  await sendChatMessage(page, q.text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await stream().getByText(q.answer, { exact: true }).first().waitFor({ timeout: 120_000 });
  await waitSessionIdle(page, id);
  return { id, q };
}

/** 用户气泡所在的那一块（悬停后露出操作栏）。 */
function bubbleBlock(text, button) {
  return stream().getByText(text, { exact: true }).first()
    .locator(`xpath=ancestor::div[.//button[@aria-label="${button}"]][1]`);
}

/** 悬停用户气泡 → 编辑 → 改成新文字 → 发送。 */
async function editUserMessage(oldText, newText) {
  await stream().getByText(oldText, { exact: true }).first().hover();
  await bubbleBlock(oldText, '编辑').getByRole('button', { name: '编辑', exact: true }).click();
  const box = stream().locator('textarea').first();
  await box.waitFor();
  await box.fill(newText);
  await stream().getByRole('button', { name: '发送', exact: true }).first().click();
}

/** 悬停用户气泡 → 更多消息操作 → 回到此处 → 确认回退。 */
async function rewindTo(text) {
  const bubble = stream().getByText(text, { exact: true }).first();
  await bubble.hover();
  await bubbleBlock(text, '更多消息操作').getByRole('button', { name: '更多消息操作' }).click();
  await page.getByRole('menuitem', { name: '回到此处' }).first().click();
  await page.getByRole('button', { name: '确认回退' }).first().click();
  await bubble.waitFor({ state: 'detached', timeout: 60_000 });
}

async function assertNoFailure(what) {
  const text = await page.locator('main').first().innerText();
  assert.ok(!FAILURE.test(text), `${what}后界面不应出现失败提示，实际出现：${text.match(FAILURE)?.[0]}`);
}

for (const [kind, gate] of [['AWB', {}], ['SSH', weekly]]) {
  test(acc.case('D-33', `Codex 编辑第二条重发，再回到第二条只剩第一轮（${kind} 项目）`), gate, async () => {
    const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    const { id, q: q1 } = await startCodexSession(project, kind === 'AWB' ? {} : { worktree: null });
    const q2 = question();
    await ask(q2, id);

    const q3 = question();
    await editUserMessage(q2.text, q3.text);
    await stream().getByText(q3.answer, { exact: true }).first().waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);
    assert.equal(await stream().getByText(q2.text, { exact: true }).count(), 0, '编辑重发后旧的第二条不应还在');
    assert.equal(await stream().getByText(q2.answer, { exact: true }).count(), 0, '编辑重发后旧的第二轮回复不应还在');
    await assertNoFailure('编辑重发');

    await rewindTo(q3.text);
    await stream().getByText(q3.answer, { exact: true }).first().waitFor({ state: 'detached', timeout: 60_000 });
    assert.equal(await stream().getByText(q1.text, { exact: true }).count(), 1, '回到第二条后第一轮的提问应还在');
    assert.equal(await stream().getByText(q1.answer, { exact: true }).count(), 1, '回到第二条后第一轮的回复应还在');
    await assertNoFailure('回到此处');
  });
}

/** 删掉一条用户消息：悬停 → 更多消息操作 → 删除本条消息 → 确认。之后下一次发送会重建上下文、换一条新线程。 */
async function deleteUserMessage(text) {
  const bubble = stream().getByText(text, { exact: true }).first();
  await bubble.hover();
  await bubbleBlock(text, '更多消息操作').getByRole('button', { name: '更多消息操作' }).click();
  await page.getByRole('menuitem', { name: '删除本条消息' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '删除本条消息' }).click();
  await bubble.waitFor({ state: 'detached', timeout: 30_000 });
}

test(acc.case('D-34', 'Codex 在线程第一轮上编辑重发，不报「无可用边界」'), weekly, async () => {
  const { id, q: q1 } = await startCodexSession(WS);
  const q2 = question();
  await ask(q2, id);
  await deleteUserMessage(q1.text);

  // 上下文重建后发出的第一条：它是新线程的第一轮，前面没有 turn 可作回退边界。
  const q3 = question();
  await ask(q3, id);
  const q4 = question();
  await editUserMessage(q3.text, q4.text);
  await stream().getByText(q4.answer, { exact: true }).first().waitFor({ timeout: 120_000 });
  await waitSessionIdle(page, id);
  assert.equal(await stream().getByText(q3.text, { exact: true }).count(), 0, '编辑重发后原来那条不应还在');
  await assertNoFailure('线程第一轮编辑重发');
});
