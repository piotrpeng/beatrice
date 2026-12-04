// D-1913：协同入口和 Worker 面板操作都必须在产品界面可见。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, deleteSession, detach, ensureFixtureProject, ensureFixtureSshProject,
  newSession, openNewDraftForProject, test,
} from './desktop.mjs';

let page;
let project;
let sshProject;
const created = [];

before(async () => {
  ({ page } = await app());
  project = await ensureFixtureProject(page);
  sshProject = await ensureFixtureSshProject(page);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
  } finally {
    await detach();
  }
});

async function assertCollabMenuVisible() {
  await page.getByRole('button', { name: '操作菜单' }).first().click();
  await page.getByText('协同模式', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
}

async function assertCollabPopupOpens() {
  await page.getByRole('button', { name: '操作菜单' }).first().click();
  await page.getByText('协同模式', { exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('开启协同', { exact: true }).first().waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
}

test(acc.case('D-1975', '「+」→协同模式先弹出「开启协同」弹窗，按 Esc 可关闭'), async () => {
  await openNewDraftForProject(page, project);
  await assertCollabPopupOpens();

  const id = await newSession(page, project, '只回复 READY');
  created.push(id);
  await page.waitForTimeout(500);
  await assertCollabPopupOpens();
});

test(acc.case('D-1913', '新建草稿和已有会话的操作菜单都显示协同模式入口'), async () => {
  await openNewDraftForProject(page, project);
  await assertCollabMenuVisible();

  const id = await newSession(page, project, '只回复 READY');
  created.push(id);
  await page.waitForTimeout(500);
  await assertCollabMenuVisible();
  assert.ok((await page.locator('body').innerText()).includes('协同模式'));
});

async function assertCollabModelListed(engine) {
  const dialog = page.getByRole('dialog');
  await dialog.getByText('开启协同', { exact: true }).first().waitFor();
  await dialog.getByRole('button', { name: engine, exact: true }).click();
  const deadline = Date.now() + 20_000;
  let text = '';
  while (Date.now() < deadline) {
    text = await dialog.innerText();
    if (!text.includes('配置模型') && !text.includes('没有可用的')) break;
    await page.waitForTimeout(500);
  }
  assert.ok(!text.includes('没有可用的'), `${engine} 的「开启协同」仍提示没有可用模型`);
  assert.ok(!text.includes('配置模型'), `${engine} 的「开启协同」模型选择器仍是「配置模型」`);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
}

test(acc.case('D-1990', '「开启协同」里 Claude / Codex 都能选到模型：不显示「配置模型」，也不提示没有可用的模型；AWB 项目与 SSH 项目各一遍'), async () => {
  for (const target of [project, sshProject]) {
    await openNewDraftForProject(page, target);
    await assertCollabModelListed('Claude');
    await assertCollabModelListed('Codex');
  }
});
