// 会话管理：D-06 重命名、D-07 归档（二次确认、4 秒自动撤回、取消归档）、D-08 删除。
import assert from 'node:assert/strict';
import {
  acc, accName, after, app, before, deleteSession, detach, ensureFixtureProject, newSession, sessionRow,
  sidebarStatus, test, waitSessionIdle,
} from './desktop.mjs';

let page;
let WS;

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
});

const created = [];
after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
  } finally {
    await detach();
  }
});

test(acc.case('D-06', '会话重命名后列表显示新名字'), async () => {
  const id = await newSession(page, WS);
  created.push(id);
  // 首轮跑完后模型会自动起标题、整行重渲染，会把刚打开的改名框顶掉；等这一轮跑完再改。
  await waitSessionIdle(page, id);
  const row = sessionRow(page, id);
  const title = accName('renamed');
  const input = row.locator('input');
  for (let i = 0; i < 3 && !(await input.isVisible()); i += 1) {
    await row.dblclick();
    await input.waitFor({ timeout: 3000 }).catch(() => {});
  }
  await input.fill(title);
  await input.press('Enter');
  await row.getByText(title, { exact: true }).first().waitFor();
  // 切走再回来仍是新名字（不是只改了输入框）。
  await page.evaluate(() => { location.hash = '#/'; });
  await sessionRow(page, id).getByText(title, { exact: true }).first().waitFor();
});

test(acc.case('D-07', '归档要点第二下确认，4 秒不操作自动撤回；取消归档回到列表'), async () => {
  const id = await newSession(page, WS);
  created.push(id);
  await waitSessionIdle(page, id);
  const row = sessionRow(page, id);
  // 归档图标与点第一下后出现的红色确认按钮都叫「归档」，只点当前看得见的那个。
  const archive = () => row.getByRole('button', { name: '归档' }).filter({ visible: true }).first();

  await row.hover();
  await archive().click();
  const pill = row.locator('button.absolute').filter({ hasText: '归档' });
  await pill.waitFor();
  await page.waitForTimeout(4500);
  assert.equal(await pill.isVisible(), false, '4 秒不操作，确认按钮应自动撤回');
  assert.equal(await row.count(), 1, '只点一下不应真的归档，会话仍在列表');

  await row.hover();
  await archive().click();
  await archive().click();
  await row.waitFor({ state: 'detached' });

  await sidebarStatus(page, '已归档');
  try {
    await sessionRow(page, id).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '取消归档', exact: true }).click();
    await sessionRow(page, id).waitFor({ state: 'detached' });
  } finally {
    await sidebarStatus(page, '活跃');
  }
  await sessionRow(page, id).waitFor();
});

test(acc.case('D-08', '删除会话弹确认，确认后从列表消失'), async () => {
  const id = await newSession(page, WS);
  await waitSessionIdle(page, id);
  const row = sessionRow(page, id);
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^删除/ }).first().click();
  const dialog = page.getByRole('alertdialog');
  await dialog.waitFor();
  await dialog.getByRole('button', { name: /^(删除|确认)/ }).first().click();
  await row.waitFor({ state: 'detached' });
  await page.evaluate(() => { location.hash = '#/'; });
  assert.equal(await sessionRow(page, id).count(), 0, '刷新列表后会话仍不应出现');
});
