// 子代理任务内容：D-2032 Codex 子 Agent 的任务内容要么是原文、要么明确说明被 OpenAI 加密，不出现密文。
// 直连 OpenAI（Codex 订阅）时任务说明只以 `gAAAAA` 密文落盘；走网关时是明文。两种都得过这一条。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, chooseEngine, currentEngine, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

const CIPHERTEXT = /gAAAAA[A-Za-z0-9_=-]{20,}/;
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

test(acc.case('D-2032', 'Codex 子 Agent 的任务内容是原文或加密说明，不出现密文（AWB 项目）'), { timeout: 300_000 }, async () => {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Codex');
  await sendChatMessage(page, '请启动一个子 Agent（subagent），交给它的任务是：执行一条命令 `echo acc-enc-hint`，然后结束。等它结束后你只回复「完成」，不要做别的事。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);

  const card = page.locator('.msg-stream-items button[data-agent-task-open-panel="true"]').first();
  await card.waitFor({ timeout: 120_000 });
  await card.click();
  const detail = page.locator('[data-subagent-detail-mode]').filter({ visible: true }).first();
  await detail.waitFor({ timeout: 20_000 });
  await waitSessionIdle(page, id, 240_000);

  // 任务内容由主进程从 Server 记录回填，详情页每秒轮询、回读按 10 秒节流，给它一点时间落地。
  const assignmentTitle = detail.getByText('任务内容', { exact: true });
  await assignmentTitle.first().waitFor({ timeout: 60_000 });
  const encrypted = detail.locator('[data-subagent-assignment="encrypted"]');
  if (await encrypted.count()) {
    assert.match(await encrypted.first().innerText(), /OpenAI 加密/, '加密时应说明任务内容被 OpenAI 加密');
  } else {
    const section = assignmentTitle.first().locator('xpath=..');
    const text = (await section.innerText()).replace('任务内容', '').trim();
    assert.ok(text.length > 0, '未加密时任务内容应显示可读原文');
  }
  assert.doesNotMatch(await detail.innerText(), CIPHERTEXT, '子代理页上不应出现 gAAAAA 密文');
});
