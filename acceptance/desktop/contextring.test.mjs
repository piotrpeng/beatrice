// 状态栏上下文圆环：D-53 Codex 会话问完一轮后，hover 卡片里的「平均缓存命中率」显示百分比而不是「暂无」[A]；
import assert from 'node:assert/strict';
import { WEEKLY, acc, accName, after, app, before, chooseEngine, chooseModel, closeMenus, currentEngine, deleteSession, detach, ensureFixtureProject, ensureFixtureSshProject, go, node, openNewDraftForProject, press, sendChatMessage, test, waitSessionIdle } from './desktop.mjs';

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
    for (const id of created) await deleteSession(page, id);
    await openNewDraftForProject(page, WS);
    if (originalEngine) await chooseEngine(page, originalEngine);
  } finally {
    await detach();
  }
});

test(acc.case('D-53', 'Codex 会话问完一轮后，上下文圆环卡片里的平均缓存命中率显示百分比'), async () => {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Codex');
  await sendChatMessage(page, 'acc：请只回复 OK，不要调用工具。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await waitSessionIdle(page, id);

  await closeMenus(page);
  await page.getByRole('status', { name: /^上下文 / })
    .or(page.getByRole('button', { name: /^上下文 .*点击压缩上下文/ })).hover();
  const card = page.getByTestId('context-capacity-hover');
  await card.waitFor({ timeout: 10_000 });
  const row = card.locator('div').filter({ hasText: /^平均缓存命中率/ }).last();
  const value = (await row.locator('span').last().textContent())?.trim();
  assert.match(value ?? '', /^\d+(\.\d)?%$/, `平均缓存命中率应显示百分比，实际为「${value}」`);
});

for (const kind of ['AWB', 'SSH']) {
  test(acc.case('D-2280', `Codex 直接压缩冷会话（${kind} 项目）`), { skip: !WEEKLY && '每周档' }, async () => {
    const workspace = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    await openNewDraftForProject(page, workspace, kind === 'AWB' ? {} : { worktree: null });
    await chooseEngine(page, 'Codex');
    const prompt = `${accName('compact')}：请只回复 OK，不要调用工具。`;
    const stream = page.locator('.msg-stream-items');
    await sendChatMessage(page, prompt);
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash));
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    const route = `#/cc-agent/${id}`;
    const headerMenu = page.getByRole('button', { name: '更多操作', exact: true })
      .and(page.locator('[aria-haspopup="menu"]'));
    const runHeaderAction = async (name) => {
      await press(headerMenu);
      await press(page.getByRole('menuitem', { name, exact: true }));
    };
    try {
      await stream.getByText('OK', { exact: true }).first().waitFor({ timeout: 90_000 });
      await waitSessionIdle(page, id);
      await page.getByRole('button', { name: '停止生成', exact: true }).waitFor({ state: 'hidden' });

      await runHeaderAction('归档');
      const draft = page.getByTestId('create-agent-shell');
      const archiveDialog = page.getByRole('alertdialog', { name: '归档任务' });
      await draft.or(archiveDialog).first().waitFor();
      if (await archiveDialog.isVisible()) {
        await archiveDialog.getByRole('button', { name: '确认', exact: true }).click();
      }
      await draft.waitFor();
      await go(page, route);
      await stream.getByText(prompt, { exact: true }).waitFor();
      await runHeaderAction('取消归档');
      // The header switches back to its active menu once the status is persisted.
      await press(headerMenu);
      await page.getByRole('menuitem', { name: '归档', exact: true }).waitFor();
      await page.keyboard.press('Escape');

      await sendChatMessage(page, '/compact');
      const confirmation = page.getByRole('alertdialog', { name: '压缩上下文？' });
      const success = page.getByText('上下文已压缩', { exact: true });
      const failure = page.getByText(/^(压缩失败|暂无可压缩内容|此会话暂时无法压缩上下文。|请等当前回复结束后再发送 \/compact。)$/);
      const followUp = `${accName('compact-follow-up')}：请只回复 COMPACT_FOLLOWUP_OK，不要调用工具。`;
      const editor = page.locator('[contenteditable="true"]').first();
      const compacting = page.getByText('正在压缩上下文…', { exact: true });
      await compacting.or(confirmation).or(failure).first().waitFor({ timeout: 60_000 });
      assert.equal(await confirmation.count(), 0, '/compact 应直接执行');
      assert.equal(await failure.count(), 0);
      await editor.fill(followUp);
      await page.getByRole('button', { name: '排队发送', exact: true }).click({ timeout: 15_000 });
      const queued = page.locator('.pending-queue-sortable-row').getByText(followUp, { exact: true });
      await queued.waitFor({ timeout: 10_000 });
      await success.or(failure).first().waitFor({ timeout: 120_000 });
      assert.equal(await confirmation.count(), 0, '/compact 应直接执行');
      assert.equal(await failure.count(), 0, `冷会话应恢复原线程后压缩，实际为 ${await failure.allTextContents()}`);
      assert.equal(await success.count(), 1);
      await stream.getByText('COMPACT_FOLLOWUP_OK', { exact: true }).waitFor({ timeout: 90_000 });
      await waitSessionIdle(page, id);
      assert.equal(await stream.getByText(prompt, { exact: true }).count(), 1);
      assert.equal(await stream.getByText(followUp, { exact: true }).count(), 1);
      assert.equal(await queued.count(), 0);
      assert.equal((await editor.textContent()).trim(), '');
    } catch (error) {
      console.error(`D-2280 ${kind} 会话 ${id}：${error.message}`);
      throw error;
    } finally {
      await closeMenus(page);
      await go(page, route);
      await runHeaderAction('删除');
      const dialog = page.getByRole('alertdialog', { name: '删除任务' });
      await dialog.getByRole('button', { name: '确认', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await stream.getByText(prompt, { exact: true }).waitFor({ state: 'hidden' });
    }
  });
}

for (const kind of ['AWB', 'SSH']) {
  test(acc.case('D-2312', `Codex 切模型后直接压缩（${kind} 项目）`), { skip: !WEEKLY && '每周档' }, async () => {
    const n = await node();
    const models = (await n.must('agent_capabilities', { agent: 'codex' })).availableModels ?? [];
    const [original, selected] = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-sol', 'gpt-5.6-terra']
      .map((id) => models.find((model) => model.id === id)).filter(Boolean);
    assert.ok(original && selected, 'D-2312 需要两个支持压缩的 Codex 模型');
    const workspace = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    await openNewDraftForProject(page, workspace, kind === 'AWB' ? {} : { worktree: null });
    await chooseEngine(page, 'Codex');
    await chooseModel(page, original.displayName || original.id);
    const prompt = `${accName('compact-model')}：请只回复 OK，不要调用工具。`;
    const stream = page.locator('.msg-stream-items');
    await sendChatMessage(page, prompt);
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash));
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);
    await stream.getByText('OK', { exact: true }).first().waitFor({ timeout: 90_000 });
    await waitSessionIdle(page, id);

    await chooseModel(page, selected.displayName || selected.id);
    if (kind === 'AWB') {
      await page.getByRole('button', { name: /点击压缩上下文/ }).click();
      await page.getByRole('alertdialog', { name: '压缩上下文？' })
        .getByRole('button', { name: '压缩', exact: true }).click();
    } else {
      await sendChatMessage(page, '/compact');
    }
    const success = page.getByText('上下文已压缩', { exact: true });
    const failure = page.getByText('压缩失败', { exact: true });
    await success.or(failure).first().waitFor({ timeout: 120_000 });
    assert.equal(await failure.count(), 0);
    assert.equal(await success.count(), 1);

    await sendChatMessage(page, '请只回复 COMPACT_MODEL_OK，不要调用工具。');
    await stream.getByText('COMPACT_MODEL_OK', { exact: true }).waitFor({ timeout: 90_000 });
    await waitSessionIdle(page, id);
    assert.equal(await stream.getByText(prompt, { exact: true }).count(), 1);
  });
}

test(acc.case('D-2311', '圆环压缩会确认并保留草稿'), { skip: !WEEKLY && '每周档' }, async () => {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Codex');
  await sendChatMessage(page, `${accName('ring-compact')}：请只回复 OK，不要调用工具。`);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash));
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await page.locator('.msg-stream-items').getByText('OK', { exact: true }).first().waitFor({ timeout: 90_000 });
  await waitSessionIdle(page, id);

  const editor = page.locator('[contenteditable="true"]').first();
  const draft = accName('round-draft');
  await editor.fill(draft);
  const ring = page.getByRole('button', { name: /点击压缩上下文/ });
  const dialog = page.getByRole('alertdialog', { name: '压缩上下文？' });
  const boundary = page.getByRole('separator', { name: '对话已压缩' })
    .filter({ hasText: '手动压缩' });

  await ring.click();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await boundary.count(), 0);
  assert.equal(await editor.textContent(), draft);

  await ring.click();
  await dialog.getByRole('button', { name: '压缩', exact: true }).click();
  await boundary.waitFor({ timeout: 120_000 });
  await page.getByText('上下文已压缩', { exact: true }).waitFor();
  assert.equal(await boundary.count(), 1);
  assert.equal(await editor.textContent(), draft);
});
