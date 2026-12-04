// 辅助对话换引擎：D-1971 主任务跑完一轮后开辅助对话，把它切成另一个引擎再发消息 →
// 正常回复，不出现 `no rollout found` / LAZY_CREATE_FAILED。
//
// 病根（2026-11-02 实报）：辅助对话首启会从宿主任务分叉上下文，而宿主的转录标识是它
// 自己引擎的原生 id。辅助对话换过引擎后，那个 id 会被当成新引擎的 id 去分叉
// （Claude uuid 交给 Codex thread/fork），节点上找不到这条原生会话，整条会话卡死。
// 用例从真实界面点出来，两个方向都跑 [双]。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, chooseEngine, chooseModel, closeMenus, currentEngine, deleteSession,
  detach, ensureFixtureProject, expandRightPanel, openNewDraftForProject, press, sendChatMessage,
  test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
let page;
let WS;
let originalEngine;
const hostSessions = [];

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
});

after(async () => {
  try {
    for (const id of hostSessions) {
      await closeSideChatTabs(id).catch(() => {});
      await deleteSession(page, id).catch(() => {});
    }
    await openNewDraftForProject(page, WS).catch(() => {});
    if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  } finally {
    await detach();
  }
});

/** 右侧栏外框：辅助对话的输入框与模型选择器都在这块里，主任务那套在框外。 */
const rail = () => page.locator('[data-panel-drag-root="right-tabs"]');

/** 一道随机加法：答案不在提问里出现，界面上出现答案只能是模型真回复了。 */
function question() {
  const a = 1000 + Math.floor(Math.random() * 8000);
  const b = 1000 + Math.floor(Math.random() * 8000);
  return { text: `请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容，也不要调用工具。`, answer: String(a + b) };
}

/** 打开右侧栏的「辅助对话」页签：已开着就切过去，空面板点空态行，否则走「添加标签」。 */
async function openSideChatPanel() {
  await expandRightPanel(page);
  const bar = page.getByTestId('right-sidebar-tab-bar');
  const existing = bar.getByText(/^辅助对话/).filter({ visible: true }).first();
  if (await existing.count()) {
    await press(existing);
    return;
  }
  const empty = page.getByRole('button', { name: /^开启辅助对话/ }).filter({ visible: true }).first();
  if (await empty.count()) {
    await press(empty);
    return;
  }
  await press(page.locator('button[aria-label="添加标签"]').first());
  await press(page.getByRole('menuitem').filter({ hasText: /^辅助对话/ }).first());
}

/** 页签里那条辅助对话自己的会话 id（页签挂载后由 TabBody 建出来，落在 tab state 上）。 */
async function waitSideChatSessionId(hostId) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const listed = await page.evaluate(
      (sid) => window.electronAPI.localDb.rightSidebarTabs.list({ sessionId: sid }),
      hostId,
    );
    for (const tab of listed?.tabs ?? []) {
      if (tab.kind === 'side-chat' && tab.state?.sessionId) return tab.state.sessionId;
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`60 秒内没等到宿主 ${hostId} 的辅助对话会话`);
}

/** 收尾：辅助对话不进侧栏，只能在页签上关掉、再把会话行软删，别留给下一轮。 */
async function closeSideChatTabs(hostId) {
  const listed = await page.evaluate(
    (sid) => window.electronAPI.localDb.rightSidebarTabs.list({ sessionId: sid }),
    hostId,
  );
  for (const tab of listed?.tabs ?? []) {
    if (tab.kind !== 'side-chat') continue;
    if (tab.state?.sessionId) {
      await page.evaluate(
        (sid) => window.electronAPI.localDb.sessions.update(sid, { status: 'deleted' }),
        tab.state.sessionId,
      );
    }
    await page.evaluate((id) => window.electronAPI.localDb.rightSidebarTabs.close({ id }), tab.id);
  }
}

/** 在辅助对话里把引擎切成 target：模型选择器的引擎分段点一下，确认后选目标引擎的模型。 */
async function switchSideChatEngine(target, model) {
  await closeMenus(page);
  await press(rail().getByRole('button', { name: /^选择模型/ }).first());
  const list = page.getByRole('listbox', { name: '模型列表' });
  await list.waitFor();
  await press(page.getByRole('tab', { name: target, exact: true }).first());
  const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText: /切换|引擎|Agent/ }).last();
  if (await confirm.waitFor({ timeout: 5_000 }).then(() => true, () => false)) {
    await press(confirm.getByRole('button', { name: /^(切换 Agent|切换|确认)/ }).first());
    await confirm.waitFor({ state: 'hidden', timeout: 15_000 });
  }
  await press(list.getByRole('option').filter({ hasText: new RegExp(`^${model}`) }).first());
  await list.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
}

/** 在辅助对话的输入框里发一条（发送按钮按右侧栏收窄，不能用主任务那颗）。 */
async function sendInSideChat(text) {
  const editor = rail().locator('[contenteditable="true"]').first();
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await editor.type(text);
  await press(rail().getByRole('button', { name: '发送消息', exact: true }).first());
}

for (const [hostEngine, targetEngine] of [['Claude', 'Codex'], ['Codex', 'Claude']]) {
  test(acc.case('D-1971', `主任务 ${hostEngine} 跑完一轮后开辅助对话切成 ${targetEngine} 再发消息 → 正常回复，不报 no rollout found`),
    { skip: process.env.ACC_WEEKLY !== '1' && '每周档' }, async () => {
      // 宿主先真跑完一轮：辅助对话的分叉来源要有可用转录。
      await openNewDraftForProject(page, WS);
      await chooseEngine(page, hostEngine);
      await chooseModel(page, FAST_MODEL);
      await sendChatMessage(page, '只回复 OK，不要任何其他内容。');
      await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
      const hostId = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
      hostSessions.push(hostId);
      await page.locator('.msg-stream-items').getByText('OK', { exact: true }).first()
        .waitFor({ timeout: 120_000 });
      await waitSessionIdle(page, hostId);

      // 开辅助对话：它会从刚跑完的宿主分叉上下文。
      await openSideChatPanel();
      await waitSideChatSessionId(hostId);
      await rail().getByText(/^承接自/).first().waitFor({ timeout: 30_000 });

      // 把辅助对话自己切成另一个引擎，再发第一条消息——这一步过去会拿宿主的原生 id
      // 去做新引擎的分叉，整条会话卡在 no rollout found。
      await switchSideChatEngine(targetEngine, FAST_MODEL);
      const q = question();
      await sendInSideChat(q.text);

      await rail().getByText(q.answer, { exact: true }).first().waitFor({ timeout: 180_000 });
      const failures = await rail().getByText(/no rollout found|LAZY_CREATE_FAILED/).count();
      assert.equal(failures, 0, '换过引擎的辅助对话不应出现 no rollout found / LAZY_CREATE_FAILED');

      // 主任务的对话没被这次分叉改动（辅助对话自己那条独立）。
      assert.equal(await page.locator('.msg-stream-items').getByText(q.answer).count(), 0,
        '辅助对话的回复不应写进主任务');
    });
}
