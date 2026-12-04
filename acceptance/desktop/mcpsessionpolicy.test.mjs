// D-1974：桌面连接 lab；一次选一个引擎与项目，供给清单由双引擎定向单测覆盖。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, accName, after, app, chooseCodexGpt6Model, chooseEngine, chooseModel,
  choosePermission, detach, ensureFixtureProject, ensureFixtureSshProject,
  go, openNewDraftForProject, press, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

after(detach);
const engine = process.env.ACC_MCP_ENGINE;
const projectKind = process.env.ACC_MCP_PROJECT;
if (WEEKLY) {
  assert.ok(['Claude', 'Codex'].includes(engine), '设置 ACC_MCP_ENGINE=Claude 或 Codex');
  assert.ok(['AWB', 'SSH'].includes(projectKind), '设置 ACC_MCP_PROJECT=AWB 或 SSH');
}
const TOOLS = '#/settings?tab=builtin-tools';
const toggle = (page) => page.getByRole('switch', { name: '切换 文档工坊 工具', exact: true });
const reset = (page) => toggle(page).locator('..').getByRole('button', { name: '恢复默认', exact: true });

async function setDocs(page, enabled) {
  await go(page, TOOLS);
  await toggle(page).waitFor();
  if (await toggle(page).getAttribute('aria-checked') !== String(enabled)) await press(toggle(page));
  await page.waitForFunction((value) => {
    const el = document.querySelector('[aria-label="切换 文档工坊 工具"]');
    return el && !el.disabled && el.getAttribute('aria-checked') === value;
  }, String(enabled));
}

function unpack(text) {
  try {
    const value = JSON.parse(text);
    return Array.isArray(value?.content)
      ? value.content.flatMap((part) => part.type === 'text' ? unpack(part.text) : [])
      : [value];
  } catch { return []; }
}

test(acc.case('D-1974', `${engine ?? ''} ${projectKind ?? ''} 关闭文档工坊后旧会话首次调用仍进入真实工具`),
  { skip: !WEEKLY && '每周档', timeout: 600_000 }, async () => {
    const { page } = await app();
    await go(page, TOOLS);
    await toggle(page).waitFor();
    const original = await toggle(page).getAttribute('aria-checked') === 'true';
    const customized = await reset(page).count() > 0;
    let session;
    const failures = [];
    try {
      await setDocs(page, true);
      const project = projectKind === 'SSH' ? await ensureFixtureSshProject(page) : await ensureFixtureProject(page);
      await openNewDraftForProject(page, project, { worktree: projectKind === 'SSH' ? null : false });
      await chooseEngine(page, engine);
      if (engine === 'Codex') await chooseCodexGpt6Model(page);
      else await chooseModel(page, 'glm-5.3-flash');
      await choosePermission(page, '完全访问');
      await sendChatMessage(page, `${accName('mcp-policy')} 验收：只回复 acc-session-ready，不调用工具。`);
      await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 60_000 });
      session = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
      await waitSessionIdle(page, session, 180_000);
      await setDocs(page, false);
      await go(page, `#/cc-agent/${session}`);
      const path = `${accName('mcp-policy')}.xls`;
      // 老 .xls 格式被真实工具确定性拒绝；不创建文件，也不接受代理禁用或模型口头宣称作证据。
      await sendChatMessage(page, `acc 验收：这是工具参数校验测试。只调用一次 kwork_docs 的 read_sheet，参数严格为 ${JSON.stringify({ path })}，不要创建文件、不要换工具、不要重试。收到 UNSUPPORTED_FORMAT 属于预期结果。完成后只回复 acc-done。`);
      await waitSessionIdle(page, session, 240_000);
      const stream = page.locator('.msg-stream-items').first();
      for (const selector of ['[data-message-client-ids] > div > button[aria-expanded="false"]', '[data-message-client-id] > button[aria-expanded="false"]']) {
        for (const button of await stream.locator(selector).all()) await press(button);
      }
      const results = (await stream.locator('[data-message-client-id] pre').allTextContents()).flatMap(unpack);
      assert.ok(results.some((value) => value?.errorCode === 'UNSUPPORTED_FORMAT' && value?.data?.path === path),
        `没有真实 read_sheet 格式校验结果：${JSON.stringify(results).slice(-1500)}`);
      console.log(`${engine}/${projectKind}: 关闭后旧会话 read_sheet 返回 UNSUPPORTED_FORMAT，已进入文档工坊实现`);
    } catch (error) { failures.push(error); }
    finally {
      if (session) {
        try {
          await go(page, `#/cc-agent/${session}`);
          await press(page.getByRole('button', { name: '更多操作', exact: true }).first());
          await press(page.getByRole('menuitem', { name: /^删除/ }).first());
          const dialog = page.getByRole('alertdialog');
          await dialog.waitFor();
          await press(dialog.getByRole('button', { name: /^(删除|确认)/ }).first());
          await page.waitForFunction((id) => !location.hash.includes(`/cc-agent/${id}`), session);
        } catch (error) { failures.push(error); }
      }
      try {
        await setDocs(page, original);
        if (!customized && await reset(page).count()) {
          await press(reset(page));
          await reset(page).waitFor({ state: 'detached' });
        }
        assert.equal(await toggle(page).getAttribute('aria-checked'), String(original));
        assert.equal(await reset(page).count() > 0, customized);
      } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, failures.map((e) => e.message).join('\n'));
  });
