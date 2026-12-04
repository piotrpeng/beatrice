// D-2015：内置工具关着时新建 Codex 会话照常回复。关掉的工具曾被写成不带启动方式的
// MCP 条目，Codex 整个拒绝加载配置（invalid transport），会话起不来。
import assert from 'node:assert/strict';
import {
  acc, accName, after, app, chooseCodexGpt6Model, chooseEngine, choosePermission,
  deleteSession, detach, ensureFixtureProject, ensureFixtureSshProject, go,
  openNewDraftForProject, press, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

after(detach);
const TOOLS = '#/settings?tab=builtin-tools';
const OFF = ['文档工坊', '协同模式', 'SSH 远程命令'];
const label = (name) => `切换 ${name} 工具`;
const toggle = (page, name) => page.getByRole('switch', { name: label(name), exact: true });
const reset = (page, name) => toggle(page, name).locator('..').getByRole('button', { name: '恢复默认', exact: true });

async function setChecked(page, name, checked) {
  const control = toggle(page, name);
  await control.waitFor();
  if ((await control.getAttribute('aria-checked')) !== String(checked)) await press(control);
  await page.waitForFunction(({ ariaLabel, value }) => {
    const el = [...document.querySelectorAll('[role="switch"]')].find((e) => e.getAttribute('aria-label') === ariaLabel);
    return el && !el.disabled && el.getAttribute('aria-checked') === value;
  }, { ariaLabel: label(name), value: String(checked) });
}

async function withToolsOff(page, fn) {
  await go(page, TOOLS);
  const original = [];
  for (const name of OFF) {
    await toggle(page, name).waitFor();
    original.push({
      name,
      checked: (await toggle(page, name).getAttribute('aria-checked')) === 'true',
      customized: (await reset(page, name).count()) > 0,
    });
  }
  const failures = [];
  try {
    for (const name of OFF) await setChecked(page, name, false);
    await fn();
  } catch (error) { failures.push(error); }
  finally {
    try {
      await go(page, TOOLS);
      for (const { name, checked, customized } of original) {
        await setChecked(page, name, checked);
        if (!customized && await reset(page, name).count()) {
          await press(reset(page, name));
          await reset(page, name).waitFor({ state: 'detached' });
        }
        assert.equal(await toggle(page, name).getAttribute('aria-checked'), String(checked), `${name} 原值未恢复`);
        assert.equal((await reset(page, name).count()) > 0, customized, `${name} 自定义状态未恢复`);
      }
    } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, failures.map((e) => e.message).join('\n'));
}

for (const kind of ['AWB', 'SSH']) {
  test(acc.case('D-2015', `${kind} 项目关掉内置工具后新建 Codex 会话照常回复`), async () => {
    const { page } = await app();
    await withToolsOff(page, async () => {
      const project = kind === 'SSH' ? await ensureFixtureSshProject(page) : await ensureFixtureProject(page);
      await openNewDraftForProject(page, project, { worktree: kind === 'SSH' ? null : false });
      await chooseEngine(page, 'Codex');
      await chooseCodexGpt6Model(page);
      await choosePermission(page, '完全访问');
      await sendChatMessage(page, `${accName('codex-mcp')} 验收：只回复 acc-codex-ok，不调用工具。`);
      await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 60_000 });
      const session = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
      try {
        const reply = page.locator('.msg-stream-items').getByText('acc-codex-ok', { exact: true });
        const broken = page.getByText('回复未完成', { exact: true });
        await reply.or(broken).first().waitFor({ timeout: 120_000 });
        assert.ok(await reply.count(),
          `会话没起来：${(await page.locator('pre').allTextContents()).join('\n').slice(-600)}`);
        await waitSessionIdle(page, session, 60_000);
      } finally {
        await deleteSession(page, session);
      }
    });
  });
}
