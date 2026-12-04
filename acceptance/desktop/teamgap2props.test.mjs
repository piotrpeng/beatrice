// D-1041 偏好设置里配置新建任务对话框的字段。
// 团队空间、任务、属性经控制面 /team/v1 对外接口准备，收尾删掉团队空间；改过的本机偏好（localStorage）放回原值。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

let page;
let me;
const cleanups = [];

async function api(method, path, { token = me?.token, body } = {}) {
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
  const r = await api('POST', '/auth/login', { token: null, body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

test(acc.case('D-1041', '设置·个人·偏好设置里取消勾选字段：新建任务对话框工具栏上不再常驻它，收进「⋯」，从「⋯」选它会直接打开选项；数字员工创建单独配'), async () => {
  const space = await createSpace();
  const key = `kwork.team.createFields.${space.id}`;
  cleanups.push(() => page.evaluate((k) => localStorage.removeItem(k), key));
  await go(page, `#/settings?space=${space.id}&team=preferences`);
  const box = (field, mode) => page.getByRole('checkbox', { name: `${field} · ${mode}`, exact: true });
  await seen(box('优先级', '手动创建'), '偏好设置里没有「创建任务时显示的字段」');
  assert.ok(await box('优先级', '手动创建').isChecked(), '默认应该是全部勾上');
  await press(box('优先级', '手动创建'));
  await press(box('截止日期', '数字员工创建'));
  await until(async () => !(await box('优先级', '手动创建').isChecked()) && !(await box('截止日期', '数字员工创建').isChecked()), '取消勾选没有生效');
  assert.ok(await box('优先级', '数字员工创建').isChecked(), '数字员工创建的「优先级」没勾选却被取消了，两种创建方式应各存一份');

  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  await dialog.getByLabel('标题', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '优先级', exact: true }).count(), 0, '取消勾选后「优先级」还常驻在工具栏上');
  await seen(dialog.getByRole('button', { name: '状态', exact: true }), '没取消勾选的「状态」不见了');
  await press(dialog.getByRole('button', { name: '更多字段', exact: true }));
  await press(page.getByRole('menuitem', { name: '优先级', exact: true }));
  await seen(page.getByRole('option', { name: '高', exact: true }), '从「⋯」选「优先级」后没有直接打开选项');
  await press(page.getByRole('option', { name: '高', exact: true }));
  await seen(dialog.getByRole('button', { name: '优先级', exact: true }), '选了值之后「优先级」没有留在工具栏上');
  await page.keyboard.press('Escape');
});
