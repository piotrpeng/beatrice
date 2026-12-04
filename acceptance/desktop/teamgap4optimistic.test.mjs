// D-1462 任务详情改属性被服务端拒绝：值退回、弹提示、页面里不留红字；D-1463 项目详情改状态 / 优先级先变后同步；
// D-1465 批量改优先级：行立刻变、工具条不锁。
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

const getIssue = (issue) => api('GET', `/team/v1/issues/${issue.id}`);
const openIssue = async (space, issue) => {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
};
const propsOf = () => page.getByRole('region', { name: '属性', exact: true });

test(acc.case('D-1462', '任务详情里改负责人被服务端拒绝（指派的数字员工已被归档）→ 负责人退回原样，弹出失败提示，提示自己消失、页面里不留红字'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, { status: 'todo' });
  await openIssue(space, issue);

  await press(propsOf().getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('option', { name: new RegExp(emp.name) }));
  // 指派数字员工要先确认；确认窗开着时把员工归档，确认后服务端就会拒绝
  const confirm = page.getByRole('alertdialog');
  await confirm.getByRole('button', { name: '确认指派', exact: true }).waitFor();
  await api('POST', `/team/v1/employees/${emp.id}/archive`);
  await press(confirm.getByRole('button', { name: '确认指派', exact: true }));

  const toast = page.getByText(/archived|归档/).first();
  await seen(toast, '服务端拒绝后没有弹出失败提示', 10_000);
  await until(async () => (await getIssue(issue)).assignee_id === null, '被拒绝的指派不该存到服务端');
  assert.equal(await propsOf().getByText(emp.name).count(), 0, '被拒绝后属性栏里还显示着数字员工');
  assert.equal(await page.locator('main .text-\\[var\\(--error-fg\\)\\]').filter({ hasText: /archived|归档/ }).count(), 0, '失败提示留在了页面正文里');
  await toast.waitFor({ state: 'detached', timeout: 20_000 });
});

test(acc.case('D-1463', '项目详情里改状态、优先级：点完选项马上显示新值，服务端也存上'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await page.getByRole('heading', { level: 2, name: project.title }).waitFor();
  await press(page.getByRole('button', { name: '任务', exact: true }));

  await press(page.getByRole('button', { name: '状态', exact: true }).first());
  await press(page.getByRole('option', { name: '已暂停', exact: true }));
  await seen(page.getByRole('button', { name: '状态', exact: true }).first().getByText('已暂停'), '选了「已暂停」项目页没有马上显示新值');
  await until(async () => (await api('GET', `/team/v1/projects/${project.id}`)).status === 'paused', '项目状态没存到服务端');

  await press(page.getByRole('button', { name: '优先级', exact: true }).first());
  await press(page.getByRole('option', { name: '紧急', exact: true }));
  await seen(page.getByRole('button', { name: '优先级', exact: true }).first().getByText('紧急'), '选了「紧急」项目页没有马上显示新值');
  await until(async () => (await api('GET', `/team/v1/projects/${project.id}`)).priority === 'urgent', '项目优先级没存到服务端');
});

test(acc.case('D-1465', '任务页表格勾选两条任务批量改优先级「低」：两行马上都显示「低」，工具条按钮不置灰，服务端都变'), async () => {
  const space = await createSpace();
  const a = await createIssue(space, { priority: 'high' });
  const b = await createIssue(space, { priority: 'high' });
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name: '表格', exact: true }));
  const table = page.getByRole('table', { name: '表格' });
  await table.waitFor();

  for (const issue of [a, b]) await page.getByRole('checkbox', { name: `选中 ${issue.identifier}`, exact: true }).check();
  const bar = page.getByRole('toolbar', { name: '批量操作' });
  await bar.getByText('已选 2 条').waitFor();
  await press(bar.getByRole('button', { name: '优先级', exact: true }));
  await press(page.getByRole('option', { name: '低', exact: true }));
  for (const issue of [a, b]) {
    await seen(table.locator(`[data-issue-id="${issue.id}"]`).getByText('低', { exact: true }), `批量改完「${issue.identifier}」这一行没有马上显示「低」`);
  }
  for (const name of ['状态', '优先级', '负责人']) {
    assert.equal(await bar.getByRole('button', { name, exact: true }).isEnabled(), true, `批量改的过程中工具条「${name}」被锁住了`);
  }
  await until(async () => (await getIssue(a)).priority === 'low' && (await getIssue(b)).priority === 'low', '批量改优先级没写到服务端');
});
