// 新消息提示：D-102 翻到中间离开的会话再打开，不把历史报成「N 条新消息」；离底时真来了回复照常提示 [A]。
import assert from 'node:assert/strict';
import {
  acc, accName, after, app, before, chooseEngine, chooseModel, choosePermission, currentEngine, deleteSession,
  detach, ensureFixtureProject, openNewDraftForProject, sendChatMessage, sessionRow, test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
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

const stream = () => page.locator('.msg-stream-items');
const pill = () => page.getByRole('button', { name: /条新消息$/ });

/** 消息区滚动容器的位置：scrollTop 与离底像素。 */
function scrollPos() {
  return page.evaluate(() => {
    let el = document.querySelector('.msg-stream-items')?.parentElement ?? null;
    while (el && !/(auto|scroll)/.test(getComputedStyle(el).overflowY)) el = el.parentElement;
    return { top: el.scrollTop, fromBottom: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight) };
  });
}
const fromBottom = async () => (await scrollPos()).fromBottom;

/** 「N 条新消息」药丸当前是否显示（隐藏时按钮还在，只是外层透明）。 */
async function pillShown() {
  if (!(await pill().count())) return false;
  return pill().first().evaluate((b) => getComputedStyle(b.parentElement).opacity === '1');
}

/** 用滚轮把消息区翻到顶。 */
async function scrollToTop() {
  await stream().hover();
  for (let i = 0; i < 40 && (await scrollPos()).top !== 0; i += 1) {
    await page.mouse.wheel(0, -2000);
    await page.waitForTimeout(150);
  }
}

test(acc.case('D-102', '翻到中间离开的会话再打开不报新消息，离底时来了回复照常提示'), { timeout: 300_000 }, async () => {
  const token = accName('unread');
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  await choosePermission(page, '完全访问');
  await sendChatMessage(page, `${token}：请输出从 1 到 120 的整数，每行一个，不要任何其他内容，也不要调用工具。`);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await stream().getByText(/^\s*120\s*$/).first().waitFor({ timeout: 120_000 });
  await waitSessionIdle(page, id);

  // 翻到顶后切走再切回：回到翻到的位置，已加载的历史不算新消息。
  await scrollToTop();
  assert.ok((await fromBottom()) > 300, '应能把消息区翻离底部');
  await openNewDraftForProject(page, WS);
  await sessionRow(page, id).click();
  await stream().getByText(token).first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2000);
  assert.ok((await fromBottom()) > 300, `切回后应回到刚才翻到的位置（离底 ${await fromBottom()}px）`);
  assert.equal(await pillShown(), false, '切回会话后不应出现「N 条新消息」');

  // 离底时真来了回复：照常提示，点它回到底部。
  const reply = accName('reply');
  await sendChatMessage(page, `用命令行执行 sleep 15 && echo acc-done，执行完只回复 ${reply}，不要其他内容。`);
  await page.waitForTimeout(3000);
  await scrollToTop();
  assert.ok((await fromBottom()) > 300, '回复过程中应能把消息区翻离底部');
  await waitSessionIdle(page, id);
  for (let i = 0; i < 30 && !(await pillShown()); i += 1) await page.waitForTimeout(500);
  assert.equal(await pillShown(), true, '离底时收到新回复，15 秒内应出现「N 条新消息」');
  await pill().first().click();
  await stream().getByText(reply).last().waitFor({ timeout: 15_000 });
  await page.waitForTimeout(1000);
  assert.ok((await fromBottom()) < 50, `点「N 条新消息」后应回到底部（离底 ${await fromBottom()}px）`);
});
