// D-2094 唤醒、快捷操作里的选人框和任务负责人同款（头像、搜索、分组）。
// 团队空间、数字员工、任务经控制面对外接口准备，收尾经接口删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, pickOption, press, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
const cleanups = [];

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function login(username, password) {
  const r = await api('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

before(async () => {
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

test(acc.case('D-2094', '唤醒、快捷操作里的选人框和任务负责人同款：带搜索、有头像、按成员 / 数字员工分组'), async () => {
  const me = await login(USER, PASSWORD);
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token: me.token, body: { name, slug: name } });
  const emps = [];
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token: me.token });
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  emps.push(emp);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('pick-issue') } });

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const section = page.getByRole('region', { name: '唤醒', exact: true });
  await section.waitFor();
  await press(section.getByRole('button', { name: '新建唤醒', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建唤醒' });
  const when = dialog.getByLabel('当', { exact: true });
  const wake = dialog.getByLabel('唤醒', { exact: true });
  const shape = (el) => el.evaluate((n) => {
    const st = getComputedStyle(n);
    return { height: n.getBoundingClientRect().height, radius: st.borderTopLeftRadius, font: st.fontSize };
  });
  assert.deepEqual(await shape(wake), await shape(when), '「唤醒」框和旁边「当」的高度 / 圆角 / 字号不一样');

  await press(wake);
  const wakeList = page.getByRole('listbox', { name: '唤醒' });
  await wakeList.waitFor();
  const search = wakeList.locator('xpath=..').getByPlaceholder('搜索…', { exact: true });
  await search.waitFor();
  const empRow = wakeList.locator(`[role="option"][data-value="${emp.id}"]`);
  await empRow.locator('[data-avatar]').waitFor();
  await search.fill(emp.name.slice(-6));
  await empRow.waitFor();
  await search.fill('zz-acc-没有这个人');
  await wakeList.getByText('没有匹配项', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await wakeList.waitFor({ state: 'detached' });

  await pickOption(when, { value: 'reply' });
  await press(dialog.getByLabel('来自', { exact: true }));
  const fromList = page.getByRole('listbox', { name: '来自' });
  await fromList.waitFor();
  const text = await fromList.innerText();
  assert.ok(text.indexOf('成员') >= 0 && text.indexOf('数字员工') > text.indexOf('成员'), `「来自」没按成员 / 数字员工分组：${text}`);
  await fromList.locator(`[role="option"][data-value="member:${me.userId}"] [data-avatar]`).waitFor();
  await page.keyboard.press('Escape');
  await fromList.waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });

  await go(page, `#/settings?space=${space.id}&team=quick-actions`);
  await press(page.getByRole('button', { name: '新建快捷操作', exact: true }));
  const qa = page.getByRole('dialog', { name: '新建快捷操作' });
  const target = qa.getByLabel('目标', { exact: true });
  await press(target);
  const targetList = page.getByRole('listbox', { name: '目标' });
  await targetList.waitFor();
  await targetList.locator('xpath=..').getByPlaceholder('搜索…', { exact: true }).waitFor();
  await press(targetList.locator(`[role="option"][data-value="${emp.id}"]`));
  await targetList.waitFor({ state: 'detached' });
  await target.locator('[data-avatar]').waitFor();
  assert.ok((await target.innerText()).includes(emp.name), '选中后「目标」框里没显示这个数字员工');
  await press(qa.getByRole('button', { name: '取消', exact: true }));
  await qa.waitFor({ state: 'detached' });
});
