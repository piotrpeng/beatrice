// 自动化：D-23 SSH 项目上建自动化任务、D-24 AWB 项目上建自动化任务并到点执行。
// 自动化任务和运行记录只存在桌面本地，Server 没有对外接口可查，只能看界面。
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import {
  WEEKLY, acc, accName, after, app, automationCell, before, closeMenus, deleteAutomation, detach, ensureFixtureProject,
  ensureFixtureSshProject, fake, go, press, test,
} from './desktop.mjs';

let page;
const created = [];
/** 新建自动化表单（下拉浮层也是 role=dialog，按表单标题区分）。 */
const form = () => page.getByRole('dialog', { name: '创建自动化' });

/** 新建 / 编辑表单按 Esc 关不掉，点它自己的「关闭」。 */
async function closeDialog() {
  await closeMenus(page);
  const close = form().getByRole('button', { name: '关闭', exact: true });
  if (await close.count()) await press(close.first());
}

/** 打开新建表单，填标题、选项目、填提示词。返回表单。 */
async function newAutomation(name, project) {
  await closeDialog();
  await go(page, '#/cc-agent/scheduled');
  const create = page.getByRole('button', { name: '新建自动化', exact: true }).first();
  await create.waitFor({ timeout: 30_000 }); // 自动化页首次打开要等列表载入
  await press(create);
  const dialog = form();
  await dialog.getByPlaceholder('为这个自动化命名').fill(name);
  // 项目：提示词下面那个项目按钮。
  await press(dialog.locator('textarea').locator('xpath=following::button[1]'));
  await press(page.getByRole('button', { name: new RegExp(`^${project} `) }).first());
  await dialog.locator('textarea').fill('acc：请只回复 OK');
  return dialog;
}

async function create(dialog, name) {
  await press(dialog.getByRole('button', { name: '创建自动化' }));
  await dialog.waitFor({ state: 'hidden' });
  created.push(name);
  const cell = automationCell(page, name);
  await cell.waitFor();
  return cell;
}

before(async () => { ({ page } = await app()); });

after(async () => {
  try {
    // 删不掉要报出来：每分钟触发的任务留下会一直开新会话，拖垮后面的用例。
    for (const name of created) await deleteAutomation(page, name);
  } finally {
    await detach();
  }
});

test(acc.case('D-23', '在 SSH 项目上建自动化任务 → 能保存；表单不提供脚本模式、前置检查和工作副本，并说明原因'), async () => {
  const project = await ensureFixtureSshProject(page);
  const name = accName('auto-ssh');
  const dialog = await newAutomation(name, project);
  await dialog.getByText(/SSH 项目暂不支持脚本模式、前置检查和工作副本/).waitFor();
  for (const option of ['仅运行脚本', '前置检查', '工作副本']) {
    assert.equal(await dialog.getByRole('button', { name: option }).count(), 0, `SSH 项目的表单不应提供「${option}」`);
  }
  await create(dialog, name);
});

test(acc.case('D-24', '在 AWB 项目上建自动化任务 → 保存成功，到点执行'), { skip: !WEEKLY && '每周档' }, async () => {
  const project = await ensureFixtureProject(page);
  const name = accName('auto');
  const dialog = await newAutomation(name, project);
  // 计划：每 1 分钟。
  await press(dialog.getByRole('button', { name: /^Cron/ }).first());
  await press(page.getByRole('button', { name: /^Minutes/ }).first());
  await page.locator('[data-radix-popper-content-wrapper] input').last().fill('1');
  await page.keyboard.press('Escape');
  const cell = await create(dialog, name);

  // 选中后等第一次到点运行成功（每分钟一次，给 3 分钟）。
  await cell.click();
  await page.getByLabel('状态：成功').first().waitFor({ timeout: 180_000 });
});

test(acc.case('D-2296', '外部签名 Webhook 触发 Solo 自动化，投递状态关联运行历史'), async () => {
  const project = await ensureFixtureProject(page);
  const name = accName('solo-webhook');
  const dialog = await newAutomation(name, project);
  await dialog.locator('textarea').fill(fake({ text: 'acc-webhook-result' }));
  await press(dialog.getByRole('button', { name: 'Webhook', exact: true }));
  await dialog.getByLabel('发送方').selectOption('generic');
  await dialog.getByLabel('事件筛选').fill('build.completed');
  const cell = await create(dialog, name);
  await cell.click();
  let url;
  try {
    await page.getByRole('button', { name: '连接设置', exact: true }).click();
    await page.getByRole('button', { name: '生成接收地址', exact: true }).click();
    const address = page.getByRole('textbox', { name: '接收地址', exact: true });
    await address.waitFor();
    url = await address.inputValue();
    const secret = await page.getByRole('textbox', { name: '签名密钥', exact: true }).inputValue();
    const body = JSON.stringify({ id: `acc-${randomUUID()}`, event: 'build', action: 'completed' });
    const send = () => fetch(url, {
      method: 'POST',
      body,
      headers: { 'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` },
      signal: AbortSignal.timeout(5_000),
    });
    const response = await send();
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { status: 'queued' });
    assert.deepEqual(await (await send()).json(), { status: 'duplicate' });
    await page.getByLabel('状态：成功').first().waitFor({ timeout: 120_000 });
    await page.getByText('运行成功', { exact: true }).first().waitFor({ timeout: 30_000 });
    await page.getByText('Webhook 投递', { exact: true }).click();
    await page.getByText('build.completed', { exact: true }).waitFor();
    const result = await page.evaluate(async (taskName) => {
      const api = window.electronAPI.maker.schedule;
      const automation = (await api.list()).find(item => item.name === taskName);
      const [deliveries, runs] = await Promise.all([api.getWebhookStatus(automation.id), api.listRuns(automation.id, 10)]);
      return { deliveries: deliveries.deliveries, runs };
    }, name);
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0].fireSource, 'webhook');
    assert.equal(result.runs[0].status, 'success');
    assert.equal(result.deliveries[0].run_id, result.runs[0].id);
  } finally {
    if (url) {
      const id = await page.evaluate(async (taskName) =>
        (await window.electronAPI.maker.schedule.list()).find(item => item.name === taskName)?.id, name);
      if (id) await page.evaluate((scheduleId) => window.electronAPI.maker.schedule.disconnectWebhook(scheduleId), id);
    }
  }
});
