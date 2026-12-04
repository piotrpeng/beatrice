// D-303 工作流下拉只有一个 Default（中文界面叫「默认工作流」）。
// D-326 空项目「待办」列引导新建第一条任务。
// 团队空间、数字员工经控制面 /team/v1 对外接口准备，收尾整个删掉（项目、资源、上传的文件随之删除）。
import assert from 'node:assert/strict';
import path from 'node:path';

import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

let page;
let me;
let space;
const cleanups = [];

async function api(method, apiPath, { token = me?.token, body } = {}) {
  const res = await fetch(`${CP_URL}${apiPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${apiPath} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token) };
  const name = accName('team');
  space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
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

const dialog = (title) => page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title, exact: true }) });

test(acc.case('D-2293', '新建项目弹窗可用鼠标选私有并看见成员选择'), async () => {
  await go(page, `#/team/${space.id}/projects`);
  await press(page.getByRole('button', { name: '新建项目', exact: true }).first());
  await press(dialog('新建项目').getByRole('button', { name: '访问权限', exact: true }));
  const choices = page.getByRole('radiogroup', { name: '访问权限', exact: true });
  // Playwright 按实际命中区域点击。弹层在弹窗遮罩后面时这里会失败。
  await choices.getByText('仅项目成员', { exact: true }).click({ timeout: 8000 });
  assert.ok(await choices.getByRole('radio', { name: '仅项目成员', exact: true }).isChecked());
  await page.getByRole('button', { name: '添加成员', exact: true }).waitFor();
  await page.getByText('数字员工的所有者和运行发起人都在名单里，员工才能在这个项目中运行。').waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
});

async function openProject(project) {
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await page.getByRole('heading', { level: 2, name: new RegExp(project.title) }).waitFor();
}

test(acc.case('D-303', '同时打开几次工作流列表后，项目的工作流下拉里只有一个 Default，写着用于这个项目'), async () => {
  const name = accName('team');
  const fresh = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${fresh.id}`));
  const project = await api('POST', `/team/v1/spaces/${fresh.id}/projects`, { body: { title: accName('proj') } });
  await Promise.all(Array.from({ length: 5 }, () => api('GET', `/team/v1/spaces/${fresh.id}/workflows`)));
  await go(page, `#/team/${fresh.id}/projects/${project.id}`);
  await page.getByRole('heading', { level: 2, name: new RegExp(project.title) }).waitFor();
  await press(page.getByRole('button', { name: '任务', exact: true }));
  await press(page.getByRole('button', { name: '选择工作流', exact: true }));
  const defaults = page.getByRole('menuitem').filter({ hasText: '默认工作流' });
  await defaults.first().waitFor();
  assert.equal(await defaults.count(), 1, '工作流下拉里有不止一个 Default');
  assert.match(await defaults.innerText(), new RegExp(`用于：.*${project.title}`));
  await page.keyboard.press('Escape');
});

test(acc.case('D-326', '空项目的「待办」列写着「在这里新建第一条任务」，带「新建任务」按钮，其余列也是展开的'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await openProject(project);
  await page.getByRole('button', { name: '概览', exact: true }).and(page.locator('[aria-current=page]')).waitFor();
  await press(page.getByRole('button', { name: '任务', exact: true }));
  const todo = page.getByRole('region', { name: '待办', exact: true });
  await todo.getByText('在这里新建第一条任务', { exact: true }).waitFor();
  await page.getByRole('region', { name: '进行中', exact: true }).waitFor();
  await press(todo.getByRole('button', { name: '新建任务', exact: true }));
  const create = page.getByRole('dialog', { name: '新建任务' });
  await create.waitFor();
  await page.keyboard.press('Escape');
  await create.waitFor({ state: 'detached' });
});
