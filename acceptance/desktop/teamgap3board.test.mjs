// 看板卡片就地改、列表行拖改状态、非手动排序的拖动提示、工作流不收的状态、「工作中」悬停卡、筛选项任务数、空列、列表行首复选框。
// 团队空间、数字员工、任务经控制面对外接口准备；收尾删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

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

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
}

const viewMenu = () => page.getByRole('button', { name: /^视图：/ });
async function chooseMode(name) {
  await viewMenu().click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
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

test(acc.case('D-1207', '列表行首固定一格：平时是优先级图标；鼠标放到行上换成复选框，勾上后出批量操作条'), async () => {
  const space = await createSpace();
  const row = await createIssue(space, { priority: 'high' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const el = page.locator(`[data-issue-id="${row.id}"]`);
  await el.waitFor();
  const box = el.getByRole('checkbox');
  const opacity = async () => Number(await box.evaluate((n) => getComputedStyle(n).opacity));
  assert.equal(await opacity(), 0, '没悬停时复选框就露着');
  const before = await box.boundingBox();
  await el.hover();
  await until(async () => (await opacity()) === 1, '鼠标放到行上，复选框没有出现');
  const after = await box.boundingBox();
  assert.deepEqual(after, before, '复选框出现时，这一格的位置或大小变了');
  await box.check();
  await page.getByRole('toolbar', { name: '批量操作' }).waitFor();
  await box.uncheck();
});
