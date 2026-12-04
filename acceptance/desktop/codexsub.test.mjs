// Codex 订阅模式下同一项目先后开两个 Codex 会话：D-52 两个都能出字，第二个不报 LAZY_CREATE_FAILED；
// 回到第一个再发也照常出字 [A/S]。订阅模式是全平台开关，跑完照原样恢复。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, admin, after, app, before, chooseEngine, closeMenus, currentEngine, deleteSession, detach,
  ensureFixtureProject, ensureFixtureSshProject, go, openNewDraftForProject, press, sendChatMessage, test,
  waitSessionIdle,
} from './desktop.mjs';

const GATEWAY_MODEL = 'glm-5.3-flash';
const weekly = { skip: !WEEKLY && '每周档' };
let page;
let WS;
let originalEngine;
let originalMode;
const created = [];

async function codexMode() {
  const settings = await admin('admin_platform_settings_get');
  return settings?.auth?.engines?.codex ?? 'gateway';
}

/** 等平台设置下发到全部在线节点。 */
async function setCodexMode(mode) {
  await admin('admin_platform_settings_set', { codex_auth_mode: mode });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const settings = await admin('admin_platform_settings_get');
    const online = (await admin('admin_node_list')).nodes.filter((n) => n.status === 'online').map((n) => n.id);
    const rows = new Map((settings?.sync?.nodes ?? []).map((r) => [r.node_id, r]));
    if (online.length && online.every((id) => rows.get(id)?.status === 'applied'
      && rows.get(id)?.applied_revision === settings.revision)) return;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`90 秒内 codex_auth_mode=${mode} 没有下发到全部在线节点`);
}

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
    try {
      if (originalMode && originalMode !== await codexMode()) await setCodexMode(originalMode);
    } finally {
      await detach();
    }
  }
});

function question() {
  const a = 1000 + Math.floor(Math.random() * 8000);
  const b = 1000 + Math.floor(Math.random() * 8000);
  return { text: `请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容，也不要调用工具。`, answer: String(a + b) };
}

/** 选订阅目录里的第一个模型。桌面约 60 秒刷新一次模型目录，等到列表里不再是网关模型。 */
async function chooseSubscriptionModel() {
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    await closeMenus(page);
    await page.getByRole('button', { name: /^选择模型/ }).click();
    const list = page.getByRole('listbox', { name: '模型列表' });
    await list.waitFor();
    const options = list.getByRole('option');
    const texts = await options.allInnerTexts();
    if (texts.length && !texts.some((t) => t.startsWith(GATEWAY_MODEL))) {
      await press(options.first());
      return;
    }
    await closeMenus(page);
    await new Promise((r) => setTimeout(r, 10_000));
  }
  throw new Error('150 秒内模型列表没有切到订阅目录');
}

async function askInNewCodexSession(project, draft) {
  await openNewDraftForProject(page, project, draft);
  await chooseEngine(page, 'Codex');
  await chooseSubscriptionModel();
  const q = question();
  await sendChatMessage(page, q.text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await page.locator('.msg-stream-items').getByText(q.answer, { exact: true }).first().waitFor({ timeout: 180_000 });
  await waitSessionIdle(page, id);
  return id;
}

async function assertNoLazyCreateError() {
  assert.equal(await page.getByText(/LAZY_CREATE_FAILED|Cannot switch Codex credential mode/).count(), 0,
    '界面上不应出现 Codex 凭证切换失败');
}

const targets = [
  { label: 'AWB 项目', project: () => WS, draft: {} },
  { label: 'SSH 项目', project: () => ensureFixtureSshProject(page), draft: { worktree: null } },
];

for (const target of targets) {
  test(acc.case('D-52', `Codex 订阅模式下先后开两个 Codex 会话都能出字（${target.label}）`), weekly, async () => {
    originalMode ??= await codexMode();
    if (await codexMode() !== 'claude_subscription') await setCodexMode('claude_subscription');
    const project = await target.project();

    const first = await askInNewCodexSession(project, target.draft);
    await askInNewCodexSession(project, target.draft);
    await assertNoLazyCreateError();

    await go(page, `#/cc-agent/${first}`);
    const q = question();
    await sendChatMessage(page, q.text);
    await page.locator('.msg-stream-items').getByText(q.answer, { exact: true }).first().waitFor({ timeout: 180_000 });
    await waitSessionIdle(page, first);
    await assertNoLazyCreateError();
  });
}

test(acc.case('D-54', 'Codex 订阅模式下 gpt-6-luna 问一轮，用量卡片显示本轮 token 价值'), weekly, async () => {
  originalMode ??= await codexMode();
  if (await codexMode() !== 'claude_subscription') await setCodexMode('claude_subscription');
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Codex');
  await chooseSubscriptionModel();
  await closeMenus(page);
  await page.getByRole('button', { name: /^选择模型/ }).click();
  await press(page.getByRole('listbox', { name: '模型列表' }).getByRole('option').filter({ hasText: /gpt-6[- ]luna/i }).first());
  await page.getByRole('button', { name: /^选择模型。当前：.*gpt-6[- ]luna/i }).waitFor();

  const q = question();
  await sendChatMessage(page, q.text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await page.locator('.msg-stream-items').getByText(q.answer, { exact: true }).first().waitFor({ timeout: 180_000 });
  await waitSessionIdle(page, id);

  await page.getByRole('button', { name: /^(打开 Codex 用量限制页面|用量明细)$/ }).hover();
  const turn = page.getByTestId('quota-turn-usage');
  await turn.getByText(/本轮 token 价值：/).waitFor({ timeout: 30_000 });
  assert.equal(await turn.getByText('本轮费用暂无法估算').count(), 0, '订阅会话的本轮价值不应显示无法估算');
});
