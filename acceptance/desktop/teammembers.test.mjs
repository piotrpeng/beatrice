// Team · 成员（补齐 Multica）：D-960 应用设置资料卡改名字，存到 Server、团队空间名册跟着变；
// D-964 看板开过之后去应用设置改名，不刷新回到看板，卡片负责人已是新名字（应用设置页不挂团队外壳，期间的实时事件也要接住）。
// 团队空间、数字员工、任务、评论经控制面 /team/v1 对外接口准备，收尾删掉；改过的名字、头像按原值放回。
// 「本机没有头像而 Server 有就用 Server 的」由 main/awb/__tests__/awbProfile.test.ts 覆盖。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

let page;
let me;
const cleanups = [];

/** 1×1 PNG（红点），界面上按 src 认 */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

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

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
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
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
}

/** 在应用设置的资料卡里把名字改成 name */
async function renameInSettings(name) {
  await go(page, '#/settings');
  await press(page.getByRole('button', { name: '编辑名字和头像', exact: true }).last());
  const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText: '编辑个人资料' });
  await dialog.getByRole('textbox').fill(name);
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  await dialog.waitFor({ state: 'detached' });
}

test(acc.case('D-960', '应用设置资料卡改名字：卡片和侧栏跟着变，存到 Server，团队空间名册里也是新名字'), async () => {
  const space = await createSpace();
  const original = (await api('GET', '/team/v1/me/profile')).display_name;
  const name = accName('name');
  try {
    await renameInSettings(name);
    await seen(page.getByText(name, { exact: true }).first(), '资料卡上没显示新名字');
    await until(async () => (await api('GET', '/team/v1/me/profile')).display_name === name, '新名字没存到 Server');
    await seen(page.getByRole('link', { name: `设置，当前用户：${name}` }).first(), '侧栏头像卡没跟着改名');
    await go(page, `#/settings?space=${space.id}&team=members`);
    await seen(page.getByRole('row').filter({ hasText: '（你）' }).filter({ hasText: name }), '成员名册里自己那行不是新名字');
  } finally {
    await renameInSettings(original);
    await until(async () => (await api('GET', '/team/v1/me/profile')).display_name === original, '名字没放回原来的');
  }
});

test(acc.case('D-964', '看板开过之后去应用设置改名，不刷新回到看板：卡片上负责人已是新名字'), async () => {
  const space = await createSpace();
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), status: 'backlog', assignee_type: 'member', assignee_id: me.userId },
  });
  const original = (await api('GET', '/team/v1/me/profile')).display_name;
  const name = accName('name');
  const assignee = () => page.locator(`[data-issue-id="${issue.id}"]`).getByTestId('card-assignee');
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name: '看板', exact: true }));
  await until(async () => (await assignee().getAttribute('title').catch(() => null)) === original, '看板卡片负责人一开始不是我现在的名字');
  try {
    // 只改 hash、不刷新：团队缓存还是进设置页之前那份，只能靠实时事件更新
    await renameInSettings(name);
    await go(page, `#/team/${space.id}/issues`);
    await until(async () => (await assignee().getAttribute('title').catch(() => null)) === name, '回到看板后卡片负责人还是旧名字（设置页期间的实时事件丢了）');
  } finally {
    await renameInSettings(original);
    await until(async () => (await api('GET', '/team/v1/me/profile')).display_name === original, '名字没放回原来的');
  }
});
