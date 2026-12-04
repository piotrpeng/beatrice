// D-1903 换空间后用量页筛选、收件箱选中项不带过去。
// D-1905 已归档数字员工负责人仍显示名字；D-1907 员工列表 / 收件箱行内按钮的回车不被整行吞掉。
// D-1908 空间切换器新建团队空间（关掉 Amadeus）后进到新空间不被弹走。
// 团队空间、任务、数字员工、自动化经控制面 /team/v1 对外接口准备；收件箱要别人触发的通知，用临时号（admin 建号）建空间拉我进去，收尾全删。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
let me;
/** 后进先出：员工、自动化、临时号总是先于它们所在的空间被清掉 */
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

async function createSpace(token = me.token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

/** 数字员工：Access 整个团队空间；收尾删它的 AI 账号和节点数据。 */
async function createEmployee(space, over = {}) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。', ...over },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

/** 临时号建 acc- 团队空间、把我拉进去、给我派一个任务（收件箱里就有一条别人给我的通知）。 */
async function inboxSpace() {
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const other = await login(username, String(created.initial_password));
  const space = await createSpace(other.token);
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: other.token,
    body: { title: accName('inbox-issue'), assignee_type: 'member', assignee_id: me.userId },
  });
  return { space, issue };
}

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const getIssue = (issue) => api('GET', `/team/v1/issues/${issue.id}`);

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

const hash = () => page.evaluate(() => location.hash);
const switcher = () => page.getByRole('button', { name: '切换模式', exact: true });
const teamNav = () => page.getByRole('complementary', { name: '团队导航', exact: true });
const propsOf = () => page.getByRole('region', { name: '属性', exact: true });
const viewMenu = () => page.getByRole('button', { name: /^视图：/ });

async function chooseMode(name) {
  await viewMenu().click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}

/** 从空间切换器切到另一个团队空间（停在同类页面）。 */
async function switchTo(space) {
  await press(switcher());
  await page.getByRole('menuitem').first().waitFor();
  await press(page.getByRole('menuitem', { name: new RegExp(space.name) }));
}

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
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

// ---------------------------------------------------------------- D-1902

// ---------------------------------------------------------------- D-1903

test(acc.case('D-1903', '用量页选了项目筛选后切到另一个团队空间 → 筛选回到「全部项目」；收件箱选中一条后切空间 → 新空间里没有选中项'), async () => {
  const spaceA = await createSpace();
  const spaceB = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${spaceA.id}/projects`, { body: { title: accName('proj') } });

  // 用量页：选项目 → 换空间（切换器停在同类页面，仍在用量页）
  await go(page, `#/team/${spaceA.id}/usage`);
  const filter = page.getByRole('combobox', { name: '项目', exact: true });
  await filter.waitFor();
  await press(filter);
  await press(page.getByRole('option', { name: project.title, exact: true }));
  await seen(filter.getByText(project.title, { exact: true }), '选了项目后筛选框没有显示它');
  await switchTo(spaceB);
  await until(async () => (await hash()).startsWith(`#/team/${spaceB.id}/usage`), '切空间后没有停在新空间的用量页');
  await seen(page.getByRole('combobox', { name: '项目', exact: true }).getByText('全部项目', { exact: true }), '换空间后用量页项目筛选没有回到「全部项目」');
  assert.equal(await page.getByRole('button', { name: '清除项目筛选，看全部项目', exact: true }).count(), 0, '换空间后还留着「清除项目筛选」');

  // 收件箱：选中一条 → 换空间
  const { space: spaceT, issue } = await inboxSpace();
  await go(page, `#/team/${spaceT.id}/inbox`);
  const rows = page.getByTestId('inbox-row');
  await until(async () => (await rows.count()) === 1, '收件箱里没有派给我的任务');
  await press(rows.first());
  await until(async () => (await rows.first().getAttribute('aria-current')) === 'true', '点了那一条没有选中');
  await page.getByText(issue.title, { exact: true }).first().waitFor();
  await switchTo(spaceB);
  await until(async () => (await hash()).startsWith(`#/team/${spaceB.id}/inbox`), '切空间后没有停在新空间的收件箱');
  await page.waitForTimeout(1_000);
  assert.equal(await page.locator('[data-testid="inbox-row"][aria-current="true"]').count(), 0, '新空间的收件箱里有选中项');
  assert.ok(!(await hash()).includes('issue='), `新空间地址里还带着旧的选中项：${await hash()}`);
  assert.equal(await page.getByText(issue.title, { exact: true }).count(), 0, '新空间里还显示着旧空间那条任务');
});

// ---------------------------------------------------------------- D-1904

// ---------------------------------------------------------------- D-1905

test(acc.case('D-1905', '负责人是已归档数字员工的任务 → 列表行、看板卡片、属性栏的负责人都显示员工名字，不是「未分配」'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  // backlog：指派给员工也不会起运行
  const issue = await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: emp.id });
  await api('POST', `/team/v1/employees/${emp.id}/archive`);
  assert.equal((await getIssue(issue)).assignee_id, emp.id, '归档员工后任务的负责人被清掉了，用例前提不成立');

  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const row = page.locator(`[data-issue-id="${issue.id}"]`);
  await row.waitFor();
  await seen(row.getByTitle(emp.name, { exact: true }), '列表行的负责人没有显示已归档员工的名字');
  assert.equal(await row.getByTitle('未分配', { exact: true }).count(), 0, '列表行把已归档员工的任务写成了「未分配」');

  await chooseMode('看板');
  const card = page.locator(`[data-issue-id="${issue.id}"]`);
  await card.waitFor();
  await seen(card.getByTestId('card-assignee'), '看板卡片没有显示负责人');
  assert.equal(await card.getByTestId('card-assignee').getAttribute('title'), emp.name, '看板卡片的负责人不是已归档员工的名字');

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  const assignee = propsOf().getByRole('button', { name: '负责人', exact: true });
  await seen(assignee.getByText(emp.name), '属性栏的负责人没有显示已归档员工的名字');
  assert.equal(await assignee.getByText('未分配').count(), 0, '属性栏把已归档员工的任务写成了「未分配」');
});

// ---------------------------------------------------------------- D-1906

// ---------------------------------------------------------------- D-1907

test(acc.case('D-1907', 'Tab 到员工列表某行的复选框按 Enter → 不进员工详情；Tab 到收件箱某条的「归档」按钮按 Enter → 这条被归档'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  await go(page, `#/team/${space.id}/employees`);
  const row = page.getByRole('row').filter({ hasText: emp.name });
  await row.waitFor();
  const listHash = await hash();
  await tabToLabelled(row, `选择 ${emp.name}`, '窗口太窄时列表没有复选框列');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1_000);
  assert.equal(await hash(), listHash, `复选框上按 Enter 跳走了：${await hash()}`);
  assert.ok(!(await hash()).includes(`/employees/${emp.id}`), '复选框上按 Enter 进了员工详情');

  const { space: spaceT } = await inboxSpace();
  await go(page, `#/team/${spaceT.id}/inbox`);
  const rows = page.getByTestId('inbox-row');
  await until(async () => (await rows.count()) === 1, '收件箱里没有派给我的任务');
  await tabToLabelled(rows.first(), '归档', '行内按钮在行获得焦点后才显示');
  await page.keyboard.press('Enter');
  await until(async () => (await rows.count()) === 0, '「归档」按钮上按 Enter 后这条没有被归档');
});

/** 焦点放到 start 上，按 Tab 直到焦点元素的 aria-label 是 label（最多 6 下）。行内按钮在行获得焦点后才显示，所以必须从行开始 Tab。 */
async function tabToLabelled(start, label, hint) {
  await start.focus();
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('Tab');
    if (await page.evaluate((l) => document.activeElement?.getAttribute('aria-label') === l, label)) return;
  }
  assert.fail(`Tab 没有走到「${label}」（${hint}）`);
}

// ---------------------------------------------------------------- D-1908

test(acc.case('D-1908', '从空间切换器新建 acc- 团队空间、关掉「启用 Amadeus」→ 进到新空间的任务页，不被弹回 Solo 或新建页'), async () => {
  const name = accName('team');
  await go(page, '#/cc-agent');
  await press(switcher()); // 先开一次，让空间列表缓存里是「建之前」的样子
  await page.getByRole('menuitem').first().waitFor();
  await press(page.getByRole('menuitem', { name: '新建团队空间', exact: true }));
  const flow = page.getByRole('main', { name: '新建团队空间', exact: true });
  try {
    await flow.getByLabel('名称', { exact: true }).fill(name);
    await press(flow.getByRole('switch', { name: '启用 Amadeus', exact: true }));
    await press(flow.getByRole('button', { name: '创建', exact: true }));
    const entered = await until(async () => {
      const h = await hash();
      return /^#\/team\/[^/]+\/issues$/.test(h) && h;
    }, '创建后没有进到新团队空间的任务页');
    // 以前列表重取回来之前布局会把人弹回 Solo：多等几秒，一直停在新空间里
    const prefix = entered.split('/').slice(0, 3).join('/');
    for (let i = 0; i < 8; i += 1) {
      await page.waitForTimeout(500);
      assert.ok((await hash()).startsWith(`${prefix}/`), `新空间里被弹走了：${await hash()}`);
    }
    await teamNav().waitFor();
    assert.ok((await switcher().innerText()).includes(name), '左上角切换器没有显示新团队空间');
  } finally {
    // 不管断言过没过，只要空间建出来了就删掉；找不到、删不掉都不吞
    const created = (await api('GET', '/team/v1/spaces')).find((s) => s.name === name);
    if (created) await api('DELETE', `/team/v1/spaces/${created.id}`);
  }
});

// ---------------------------------------------------------------- D-1909
