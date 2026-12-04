// Team · 任务归档（ADR-0026 第 9 条）：D-2116 详情「…」菜单归档、列表隐藏、「含已归档」筛选、灰条取消归档；
// D-2117 团队空间设置·空间信息的「自动归档已结束的任务」。团队空间和任务经控制面 /team/v1 对外接口准备，收尾经接口删空间。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

let page;
let token = '';
const cleanups = [];

async function api(method, path, body) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function newSpace() {
  const name = accName('archive');
  const space = await api('POST', '/team/v1/spaces', { name, slug: name });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

before(async () => {
  token = String((await api('POST', '/auth/login', { username: USER, password: PASSWORD })).node_token);
  ({ page } = await app());
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

test(acc.case('D-2116', '已完成的任务在详情「…」里归档：标题下出现「已归档」灰条，任务页默认不列，筛选「含已归档」才列；灰条上取消归档后恢复'), async () => {
  const space = await newSpace();
  const done = await api('POST', `/team/v1/spaces/${space.id}/issues`, { title: accName('done'), status: 'done' });
  const open = await api('POST', `/team/v1/spaces/${space.id}/issues`, { title: accName('open'), status: 'todo' });
  // 没结束的任务菜单里没有「归档」
  await go(page, `#/team/${space.id}/issues/${open.id}`);
  await press(page.getByRole('button', { name: '更多操作', exact: true }));
  let menu = page.getByRole('menu').last();
  await menu.getByRole('menuitem', { name: '删除任务', exact: true }).waitFor();
  assert.equal(await menu.getByRole('menuitem', { name: '归档', exact: true }).count(), 0, '没结束的任务菜单里不该有「归档」');
  await page.keyboard.press('Escape');

  await go(page, `#/team/${space.id}/issues/${done.id}`);
  await press(page.getByRole('button', { name: '更多操作', exact: true }));
  menu = page.getByRole('menu').last();
  await press(menu.getByRole('menuitem', { name: '归档', exact: true }));
  const line = page.locator('[data-archived-line]');
  await line.waitFor();
  assert.match(await line.innerText(), /已归档/);
  await until(async () => Boolean((await api('GET', `/team/v1/issues/${done.id}`)).archived_at), '服务端没记成已归档');

  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${open.id}"]`).waitFor();
  assert.equal(await page.locator(`[data-issue-id="${done.id}"]`).count(), 0, '已归档的任务还在默认列表里');
  await press(page.getByRole('button', { name: '筛选', exact: true }));
  await press(page.getByRole('menuitemcheckbox', { name: '含已归档', exact: true }));
  await page.keyboard.press('Escape');
  await page.locator(`[data-issue-id="${done.id}"]`).waitFor();
  await page.locator('[data-filter-chip="archived"]').waitFor();
  await press(page.locator('[data-filter-chip="archived"]').getByRole('button'));
  await page.locator(`[data-issue-id="${done.id}"]`).waitFor({ state: 'detached' });

  await go(page, `#/team/${space.id}/issues/${done.id}`);
  await press(line.getByRole('button', { name: '取消归档', exact: true }));
  await line.waitFor({ state: 'detached' });
  await until(async () => !(await api('GET', `/team/v1/issues/${done.id}`)).archived_at, '取消归档没写到服务端');
});

test(acc.case('D-2117', '团队空间设置·空间信息「自动归档已结束的任务」：默认「关闭」，选「30 天后」存进空间设置，选回「关闭」清掉'), async () => {
  const space = await newSpace();
  await go(page, `#/settings?space=${space.id}&team=general`);
  const select = page.getByRole('combobox', { name: '自动归档已结束的任务', exact: true });
  await select.waitFor();
  assert.match(await select.innerText(), /关闭/);
  await press(select);
  await press(page.getByRole('option', { name: '30 天后', exact: true }));
  await until(async () => (await api('GET', `/team/v1/spaces/${space.id}`)).settings?.auto_archive_days === 30, '没存成 30 天');
  await press(select);
  await press(page.getByRole('option', { name: '关闭', exact: true }));
  await until(async () => (await api('GET', `/team/v1/spaces/${space.id}`)).settings?.auto_archive_days === undefined, '选回关闭没清掉');
});
