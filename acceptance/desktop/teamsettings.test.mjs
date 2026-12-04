// D-1544 团队空间设置里没有「个人资料」、旧链接落到设置·通用。
// 团队空间、任务经控制面 /team/v1 对外接口准备，收尾删掉；改过的快捷键、发送键、个人资料都按原值放回。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, seen, test, USER } from './desktop.mjs';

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

async function createSpace(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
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

const hash = () => page.evaluate(() => location.hash);

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

test(acc.case('D-1544', '团队空间设置里没有「个人资料」：旧链接打开的是设置·通用，资料卡下面有「关于你」和「时区」'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  // 从团队空间进设置：团队空间那一块没有「个人资料」这一项
  await go(page, `#/settings?space=${space.id}&team=general`);
  const teamBlock = page.getByRole('group', { name: '团队空间', exact: true });
  await seen(teamBlock.getByRole('button', { name: '空间信息', exact: true }), '设置页没有团队空间那一块');
  assert.equal(await teamBlock.getByRole('button', { name: '个人资料', exact: true }).count(), 0, '团队空间那一块还有「个人资料」');
  // 旧的团队空间个人资料链接（上次停在那页的人重开桌面会回到它）→ 设置·通用
  await go(page, `#/team/${space.id}/settings?tab=profile`);
  await until(async () => (await hash()).startsWith('#/settings') && !(await hash()).includes('space='), `旧链接没落到应用设置：${await hash()}`);
  await seen(page.getByRole('button', { name: '编辑名字和头像', exact: true }), '旧链接打开的不是设置·通用（没有资料卡）');
  await seen(page.getByRole('textbox', { name: '关于你', exact: true }), '设置·通用里没有「关于你」');
  await seen(page.getByRole('button', { name: '时区', exact: true }), '设置·通用里没有「时区」');
  assert.equal(await page.getByRole('textbox', { name: '名字和头像', exact: true }).count(), 0, '还有原地改名字的输入框（名字只在资料卡的编辑弹窗里改）');
});
