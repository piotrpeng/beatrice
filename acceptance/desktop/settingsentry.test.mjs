// 设置入口合一：D-2205 在团队空间里从左下角账号卡的齿轮进设置，设置页下面接着这个空间的设置，返回回到原页面；
// D-2206 个人模式下同一个齿轮打开的设置页只有应用设置；D-2207 地址里的团队空间不是我的（被移出、删了）时只剩应用设置。
// 团队空间经控制面 /team/v1 对外接口准备，收尾删掉。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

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
  return { token: String(r.node_token) };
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
  while (Date.now() < deadline) {
    if (await pred()) return;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

const teamNav = () => page.getByRole('complementary', { name: '团队导航', exact: true });
/** 左下角账号卡上的齿轮 */
const gear = () => page.getByRole('button', { name: '设置', exact: true });
const appGroup = () => page.getByRole('tablist', { name: '应用', exact: true });
const teamBlock = () => page.getByRole('group', { name: '团队空间', exact: true });
const pageTitle = () => page.getByRole('heading', { level: 1, name: '设置', exact: true });

test(acc.case('D-2205', '团队空间里从账号卡的齿轮进设置：侧栏没有「设置」行；设置页上面是应用设置、下面接着这个空间的设置并选中「空间信息」；返回回到原页面'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await go(page, `#/team/${space.id}/issues`);
  await teamNav().waitFor();
  assert.equal(await teamNav().getByRole('link', { name: '设置', exact: true }).count(), 0, 'Team 侧栏还有「设置」这一行');
  await seen(teamNav().getByRole('link', { name: '用量', exact: true }), 'Team 侧栏的「用量」不见了');

  await press(gear());
  await pageTitle().waitFor();
  await until(async () => (await hash()) === `#/settings?space=${encodeURIComponent(space.id)}&team=general`, `齿轮打开的不是这个空间的设置：${await hash()}`);
  await seen(appGroup().getByRole('tab', { name: '外观', exact: true }), '设置页没有应用设置那一组');
  await seen(teamBlock().getByText(space.name, { exact: true }), '设置页没有这个团队空间那一块');
  assert.equal(await teamBlock().locator('[aria-current="page"]').textContent(), '空间信息', '团队空间那一块选中的不是「空间信息」');
  await seen(page.getByRole('heading', { level: 2, name: '空间信息', exact: true }), '右侧不是「空间信息」');
  await seen(page.getByLabel('名称', { exact: true }), '「空间信息」里没有空间名称');

  // 切到应用设置的一项：团队空间那一块还在，没有选中项
  await press(appGroup().getByRole('tab', { name: '外观', exact: true }));
  await until(async () => (await appGroup().getByRole('tab', { name: '外观', exact: true }).getAttribute('aria-selected')) === 'true', '点「外观」没有选中它');
  await seen(teamBlock(), '切到应用设置后团队空间那一块没了');
  assert.equal(await teamBlock().locator('[aria-current="page"]').count(), 0, '选了应用设置，团队空间那一块还有选中项');

  await press(page.getByRole('button', { name: '返回', exact: true }));
  await until(async () => (await hash()) === `#/team/${space.id}/issues`, `返回没回到原来的任务页：${await hash()}`);
  await teamNav().waitFor();
});

test(acc.case('D-2206', '个人模式下账号卡也有齿轮：点它打开的设置页只有应用设置，选中「通用」'), async () => {
  await go(page, '#/cc-agent');
  const toggle = page.getByRole('button', { name: '切换侧边栏', exact: true });
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await press(toggle);
  await press(gear());
  await pageTitle().waitFor();
  assert.ok(!(await hash()).includes('space='), `个人模式打开的设置带了团队空间：${await hash()}`);
  assert.equal(await page.getByRole('tab', { name: '通用', exact: true }).getAttribute('aria-selected'), 'true', '没有选中「通用」');
  assert.equal(await teamBlock().count(), 0, '个人模式的设置页出现了团队空间那一块');
  assert.equal(await appGroup().count(), 0, '没有团队空间那一块时不该有「应用」组头');
  await seen(page.getByRole('button', { name: '编辑名字和头像', exact: true }), '「通用」里没有资料卡');
  await press(page.getByRole('button', { name: '返回', exact: true }));
  await until(async () => (await hash()).startsWith('#/cc-agent'), `返回没回到个人界面：${await hash()}`);
});

test(acc.case('D-2207', '设置页地址里的团队空间不是我的（被移出、已删除）→ 地址里去掉它，只剩应用设置'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await api('DELETE', `/team/v1/spaces/${space.id}`, { token: me.token });
  cleanups.pop();
  await go(page, `#/settings?space=${space.id}&team=members`);
  await pageTitle().waitFor();
  await until(async () => !(await hash()).includes('space='), `地址里还留着不存在的团队空间：${await hash()}`);
  assert.equal(await teamBlock().count(), 0, '不存在的团队空间还显示在设置页');
  assert.equal(await page.getByRole('tab', { name: '通用', exact: true }).getAttribute('aria-selected'), 'true', '去掉团队空间后没落在应用设置「通用」');
});
