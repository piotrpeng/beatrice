// D-1243 数字员工头像悬停资料卡、点「详情 →」进员工页；D-2083 资料卡底部「设置」直达设置页签。
// 团队空间、任务、数字员工经控制面 /team/v1 对外接口准备，收尾删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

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

/** 数字员工：Access 整个团队空间；收尾删它的 AI 账号和节点数据（删空间在它之后跑）。 */
async function createEmployee(space, name = accName('emp')) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name, engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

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

const openIssue = async (space, issue) => {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
};
const propsOf = () => page.getByRole('region', { name: '属性', exact: true });

test(acc.case('D-1243', '数字员工头像悬停约半秒弹资料卡：名字、引擎 · 模型、负载、所有者；点卡片上的「详情 →」进员工页'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  // 放进积压，免得一创建就开跑
  const issue = await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: emp.id });
  await openIssue(space, issue);

  const face = propsOf().locator(`[data-employee-link="${emp.id}"]`);
  await face.waitFor();
  await face.hover();
  const card = page.locator('[data-hover-card="employee"]');
  await seen(card, '头像上悬停后没有弹出员工资料卡', 3_000);
  await seen(card.getByText(emp.name, { exact: true }), '资料卡里没有员工名字');
  await seen(card.getByText(`Claude Code · ${TEAM_MODEL}`, { exact: true }), '资料卡里没有写「引擎 · 模型」');
  await seen(card.getByText('所有者', { exact: true }), '资料卡里没有所有者');
  await seen(card.getByText(/^(空闲|工作中 \d+|排队中 \d+)$/), '资料卡里没有工作负载');
  assert.equal(await card.getByText('在线', { exact: true }).count(), 0, '资料卡里还写着「在线」');
  assert.equal(await card.getByText('运行时', { exact: true }).count(), 0, '资料卡里还写着「运行时」');

  await card.getByRole('button', { name: '详情 →', exact: true }).hover();
  await press(card.getByRole('button', { name: '详情 →', exact: true }));
  await until(async () => (await page.evaluate(() => location.hash)).endsWith(`/team/${space.id}/employees/${emp.id}`), '点「详情 →」没有进到数字员工详情');
});

test(acc.case('D-2061', '属性栏项目选择器：长项目名在下拉里完整换行显示；触发器上的名字被截断时悬停提示是全名，没截断的短名没有提示'), async () => {
  const space = await createSpace();
  const longName = `${accName('proj')}-${'很长的项目名字'.repeat(8)}`;
  const shortName = accName('短');
  const longProject = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: longName } });
  const shortProject = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: shortName } });
  const withLong = await createIssue(space, { project_id: longProject.id });
  const withShort = await createIssue(space, { project_id: shortProject.id });

  await openIssue(space, withLong);
  const trigger = propsOf().getByRole('button', { name: longName, exact: true });
  await trigger.hover();
  await until(async () => (await trigger.getAttribute('title')) === longName, '截断的长项目名悬停没有全名提示');
  await press(trigger);
  const option = page.getByRole('option', { name: longName, exact: true });
  await option.waitFor();
  const wrapped = option.locator('.break-words');
  assert.equal(await wrapped.evaluate((el) => el.scrollWidth <= el.clientWidth), true, '下拉里的长项目名被截断了，应该换行');
  await page.keyboard.press('Escape');

  await openIssue(space, withShort);
  const short = propsOf().getByRole('button', { name: shortName, exact: true });
  await short.hover();
  assert.ok(!(await short.getAttribute('title')), '没截断的短项目名不该有悬停提示');
});

test(acc.case('D-2083', '我能管的数字员工，头像悬停资料卡底部有「设置」，点了进它详情的「设置」页签'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: emp.id });
  await openIssue(space, issue);
  const face = propsOf().locator(`[data-employee-link="${emp.id}"]`);
  await face.waitFor();
  await face.hover();
  const card = page.locator('[data-hover-card="employee"]');
  await seen(card, '头像上悬停后没有弹出员工资料卡', 3_000);
  await press(card.getByRole('button', { name: '设置', exact: true }));
  await until(async () => (await page.evaluate(() => location.hash)).includes(`/team/${space.id}/employees/${emp.id}`), '点「设置」没有进到数字员工详情');
  await until(async () => (await page.getByRole('tab', { name: '设置', exact: true }).getAttribute('aria-selected')) === 'true', '进去后不是「设置」页签');
});
