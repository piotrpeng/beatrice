// 辅助对话保存到左侧栏：D-1999 辅助对话发过一条后点「保存到左侧栏」→ 关掉页签，
// 左侧栏仍有这条任务，点开历史还在。D-2003 一条都没发时没有保存按钮，首条消息仍
// 承接主任务上下文，发过之后按钮才出现、保存成功。D-2267 辅助对话聊过之后进程重起，
// 仍接着自己的上下文，不再从主任务重新分叉。
//
// 起因（2026-11-04 用户提）：辅助对话默认不进左侧栏，页签一关就再也找不到了。
// 空着保存曾会让它变成普通任务，首条消息不再从主任务分叉，上下文丢失。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, chooseEngine, chooseModel, closeMenus, currentEngine, deleteSession,
  detach, ensureFixtureProject,
  expandRightPanel, openNewDraftForProject, press, sendChatMessage, sessionRow, test,
  waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
let page;
let WS;
let originalEngine;
const created = [];
const sideChatIds = [];

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
});

after(async () => {
  try {
    for (const id of created.reverse()) await deleteSession(page, id);
    // 没走到保存那一步的辅助对话不在左侧栏里，右键删不到，直接软删会话行。
    for (const sid of sideChatIds) {
      await page.evaluate(
        (id) => window.electronAPI.localDb.sessions.update(id, { status: 'deleted' }),
        sid,
      );
    }
    await openNewDraftForProject(page, WS);
    if (originalEngine) await chooseEngine(page, originalEngine);
  } finally {
    await detach();
  }
});

async function sendInSideChat(text) {
  const editor = rail().locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.type(text);
  await press(rail().getByRole('button', { name: '发送消息', exact: true }).first());
}

const rail = () => page.locator('[data-panel-drag-root="right-tabs"]');
const tabBar = () => page.getByTestId('right-sidebar-tab-bar');

async function openSideChatPanel() {
  await expandRightPanel(page);
  const empty = page.getByRole('button', { name: /^开启辅助对话/ }).filter({ visible: true }).first();
  if (await empty.count()) {
    await press(empty);
    return;
  }
  await press(page.locator('button[aria-label="添加标签"]').first());
  await press(page.getByRole('menuitem').filter({ hasText: /^辅助对话/ }).first());
}

async function sideChatTabs(hostId) {
  const listed = await page.evaluate(
    (sid) => window.electronAPI.localDb.rightSidebarTabs.list({ sessionId: sid }),
    hostId,
  );
  return (listed?.tabs ?? []).filter((tab) => tab.kind === 'side-chat');
}

async function waitSideChatSessionId(hostId) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const id = (await sideChatTabs(hostId)).find((tab) => tab.state?.sessionId)?.state.sessionId;
    if (id) return id;
    await page.waitForTimeout(500);
  }
  throw new Error(`60 秒内没等到宿主 ${hostId} 的辅助对话会话`);
}

test(acc.case('D-1999', '辅助对话保存到左侧栏后关掉页签 → 左侧栏仍有这条任务，点开历史还在'), async () => {
  await openNewDraftForProject(page, WS);
  await chooseModel(page, FAST_MODEL);
  await sendChatMessage(page, '只回复 OK，不要任何其他内容。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const hostId = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(hostId);
  await waitSessionIdle(page, hostId);

  await openSideChatPanel();
  const sideId = await waitSideChatSessionId(hostId);
  sideChatIds.push(sideId);
  assert.equal(await sessionRow(page, sideId).count(), 0, '没保存的辅助对话不应出现在左侧栏');

  // 一道随机加法：答案只可能来自辅助对话里模型的真回复。
  const a = 1000 + Math.floor(Math.random() * 8000);
  const b = 1000 + Math.floor(Math.random() * 8000);
  const answer = String(a + b);
  await sendInSideChat(`请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容，也不要调用工具。`);
  await rail().getByText(answer, { exact: true }).first().waitFor({ timeout: 120_000 });

  await press(rail().getByRole('button', { name: '保存到左侧栏', exact: true }));
  await rail().getByText('已保存到左侧栏', { exact: true }).waitFor({ timeout: 10_000 });
  await sessionRow(page, sideId).waitFor({ timeout: 15_000 });
  created.push(sideId);

  // 从页签上的 × 关掉辅助对话。
  const pill = tabBar().locator('div')
    .filter({ has: page.getByText(/^辅助对话/) })
    .filter({ has: page.getByRole('button', { name: '关闭标签' }) })
    .last();
  await pill.hover();
  await press(pill.getByRole('button', { name: '关闭标签' }));
  await page.waitForFunction(
    async (sid) => !((await window.electronAPI.localDb.rightSidebarTabs.list({ sessionId: sid }))?.tabs ?? [])
      .some((tab) => tab.kind === 'side-chat'),
    hostId,
    { timeout: 10_000 },
  );

  await press(sessionRow(page, sideId));
  await page.waitForFunction((sid) => location.hash.includes(sid), sideId, { timeout: 15_000 });
  await page.locator('.msg-stream-items').getByText(answer, { exact: true }).first()
    .waitFor({ timeout: 30_000 });
});

test(acc.case('D-2003', '辅助对话一条没发时没有保存按钮；首条消息仍承接主任务上下文，发过后才能保存'), async () => {
  const secret = `ACC${1000 + Math.floor(Math.random() * 8000)}`;
  await openNewDraftForProject(page, WS);
  await chooseModel(page, FAST_MODEL);
  await sendChatMessage(page, `请记住暗号 ${secret}。这一轮只回复 OK，不要任何其他内容，也不要调用工具。`);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const hostId = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(hostId);
  await waitSessionIdle(page, hostId);

  await openSideChatPanel();
  const sideId = await waitSideChatSessionId(hostId);
  sideChatIds.push(sideId);

  // 空的辅助对话：顶栏没有保存按钮，也不在左侧栏。
  await rail().getByText(/^承接自/).first().waitFor({ timeout: 30_000 });
  assert.equal(await rail().getByRole('button', { name: '保存到左侧栏', exact: true }).count(), 0,
    '一条都没发的辅助对话不应显示保存按钮');
  assert.equal(await sessionRow(page, sideId).count(), 0, '空辅助对话不应进左侧栏');

  // 首条消息照常承接主任务：问主任务里的暗号，能答出来。
  await sendInSideChat('主任务里我让你记住的暗号是什么？只回复暗号本身，不要任何其他内容，也不要调用工具。');
  await rail().getByText(secret).first().waitFor({ timeout: 120_000 });

  await press(rail().getByRole('button', { name: '保存到左侧栏', exact: true }));
  await rail().getByText('已保存到左侧栏', { exact: true }).waitFor({ timeout: 10_000 });
  await sessionRow(page, sideId).waitFor({ timeout: 15_000 });
  created.push(sideId);
});

/** 辅助对话自己的模型选择器里换成同引擎的另一个模型：下一次发送会软关进程、按新模型重起。 */
async function switchSideChatModelAwayFrom(model) {
  await closeMenus(page);
  await press(rail().getByRole('button', { name: /^选择模型/ }).first());
  const list = page.getByRole('listbox', { name: '模型列表' });
  await list.waitFor();
  const other = list.getByRole('option').filter({ hasNotText: model }).first();
  assert.ok(await other.count(), `模型列表里除了 ${model} 没有别的模型可换`);
  await press(other);
  await list.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
}

// 起因（2026-11-09 实报，1.6.0）：分叉出来的任务 / 辅助对话首轮跑过之后，Server 上的进程
// 一旦重起（空闲回收、换模型），桌面又把它当首启、再从宿主分叉一次。带分叉点的报
// `No message found with message.uuid`，从最新处分叉的静默换成宿主的上下文、自己聊过的全丢。
// 换模型是界面上能稳定触发进程重起的入口，与空闲回收后重起走同一条懒建路径。
for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-2267', `${engine}：辅助对话聊过之后换模型（进程重起）→ 仍记得辅助对话里说过的，不回到宿主的上下文`), async () => {
    const hostSecret = `HOST${1000 + Math.floor(Math.random() * 8000)}`;
    const sideSecret = `SIDE${1000 + Math.floor(Math.random() * 8000)}`;
    await openNewDraftForProject(page, WS);
    await chooseEngine(page, engine);
    await chooseModel(page, FAST_MODEL);
    await sendChatMessage(page, `请记住暗号 ${hostSecret}。这一轮只回复 OK，不要任何其他内容，也不要调用工具。`);
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const hostId = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(hostId);
    await waitSessionIdle(page, hostId);

    await openSideChatPanel();
    const sideId = await waitSideChatSessionId(hostId);
    sideChatIds.push(sideId);
    await rail().getByText(/^承接自/).first().waitFor({ timeout: 30_000 });

    // 辅助对话自己的上下文：只存在于它自己的转录里，宿主不知道。
    await sendInSideChat(`再记住第二个暗号 ${sideSecret}。这一轮只回复 OK2，不要任何其他内容，也不要调用工具。`);
    await rail().getByText('OK2', { exact: true }).first().waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, sideId);

    await switchSideChatModelAwayFrom(FAST_MODEL);
    await sendInSideChat('我在这段辅助对话里让你记住的第二个暗号是什么？只回复暗号本身，不要任何其他内容，也不要调用工具。');
    await rail().getByText(sideSecret, { exact: true }).first().waitFor({ timeout: 180_000 });
    assert.equal(await rail().getByText(/No message found with message\.uuid|LAZY_CREATE_FAILED/).count(), 0,
      '进程重起后不应报找不到分叉锚点');
  });
}
