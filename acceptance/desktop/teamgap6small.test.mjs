// D-1741 小队详情队长头像悬停卡；D-1742 泳道标题上的负责人头像悬停卡。
// D-1744 小队「添加成员」搜索框拼音；D-1745 泳道整条拖动改顺序、刷新后还在、「无项目」泳道固定在最后。
// cons-12（侧栏拖动排序）不写：Multica 只有置顶条目能拖，我们本来就一样（D-725 已验）。D-1746 ~ D-1759 未使用。
// 团队空间、项目、任务、数字员工经控制面 /team/v1 对外接口准备，收尾删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';
import { dragDrop } from './dnd.mjs';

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

async function createEmployee(space, name = accName('emp')) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name, engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const createProject = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj'), ...body } });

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

/** 悬停约半秒弹资料卡 */
async function hoverCard(face, kind, label) {
  await face.waitFor();
  await face.hover();
  await seen(page.locator(`[data-hover-card="${kind}"]`), label, 3_000);
  await page.mouse.move(0, 0);
}

const viewMenu = () => page.getByRole('button', { name: /^视图：/ });
async function chooseMode(name) {
  await viewMenu().click();
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}

test(acc.case('D-1741', '小队详情右侧「队长」那行：悬停队长头像弹出员工资料卡，卡片上有队长的名字'), async () => {
  const space = await createSpace();
  const lead = await createEmployee(space);
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, { body: { name: accName('squad'), leader_id: lead.id } });
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  await hoverCard(page.locator(`dl [data-employee-link="${lead.id}"]`).first(), 'employee', '小队详情里悬停队长头像没有弹出资料卡');
});

test(acc.case('D-1742', '任务泳道视图按负责人分道：悬停泳道标题上的负责人头像弹出成员资料卡'), async () => {
  const space = await createSpace();
  await createIssue(space, { assignee_type: 'member', assignee_id: me.userId });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('泳道');
  await hoverCard(page.locator(`[data-lane] [data-member-link="${me.userId}"]`).first(), 'member', '泳道标题上悬停负责人头像没有弹出资料卡');
});

test(acc.case('D-1744', '小队详情「添加成员」弹窗的搜索框输入拼音能找到中文名字的数字员工'), async () => {
  const space = await createSpace();
  const tail = accName('x').slice(-8);
  const lead = await createEmployee(space);
  const zs = await createEmployee(space, `acc-张三-${tail}`);
  const ls = await createEmployee(space, `acc-李四-${tail}`);
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, { body: { name: accName('squad'), leader_id: lead.id } });
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  await press(page.getByRole('button', { name: '添加成员', exact: true }));
  const dialog = page.getByRole('dialog', { name: '添加成员' });
  const picker = dialog.getByRole('button', { name: '选择团队空间成员或数字员工', exact: true });
  await press(picker);
  const list = dialog.getByRole('listbox', { name: '选择团队空间成员或数字员工', exact: true });
  const option = (emp) => list.getByRole('option').filter({ hasText: emp.name });
  await option(zs).waitFor();
  await option(ls).waitFor();

  const search = dialog.getByRole('textbox', { name: '搜索成员或数字员工…', exact: true });
  await search.fill('acc-zhangsan');
  await option(zs).waitFor();
  await option(ls).waitFor({ state: 'detached' });

  await search.fill('acc-ls');
  await option(ls).waitFor();
  await option(zs).waitFor({ state: 'detached' });
  await search.press('ArrowDown');
  await search.press('Enter');
  await list.waitFor({ state: 'hidden' });
  await picker.getByText(ls.name, { exact: true }).waitFor();
});

test(acc.case('D-1745', '泳道按项目分道：抓泳道标题把最后一条项目泳道拖到最前，顺序当场变、刷新后还在；「无项目」泳道固定在最后、不能拖'), async () => {
  const space = await createSpace();
  const projects = [await createProject(space), await createProject(space), await createProject(space)];
  for (const p of projects) await createIssue(space, { project_id: p.id });
  await createIssue(space); // 没有项目的任务：「无项目」泳道
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('泳道');
  await press(page.getByRole('button', { name: '显示', exact: true }));
  await press(page.getByRole('radio', { name: '项目', exact: true }));
  await page.keyboard.press('Escape');

  const laneKeys = () => page.locator('[data-lane]').evaluateAll((els) => els.map((el) => el.getAttribute('data-lane')));
  const header = (key) => page.locator(`[data-lane="${key}"]`).locator(':scope > div').first();
  const initial = await until(async () => {
    const keys = await laneKeys();
    return keys.length === 4 && keys;
  }, '泳道没有分成 3 条项目泳道加「无项目」');
  assert.equal(initial.at(-1), 'none', '「无项目」泳道不在最后');
  const [first, , last] = initial;
  const expected = [last, first, initial[1], 'none'];

  await dragDrop(page, header(last), header(first), { at: { fx: 0.5, fy: 0.3 } });
  await until(async () => JSON.stringify(await laneKeys()) === JSON.stringify(expected), '拖完泳道顺序没有变成「最后一条拖到最前」');

  await page.reload();
  await page.locator('[data-lane]').first().waitFor();
  await until(async () => JSON.stringify(await laneKeys()) === JSON.stringify(expected), '刷新后泳道顺序没有保留');

  // 「无项目」泳道不能拖：往最前拖，顺序不变
  await dragDrop(page, header('none'), header(expected[0]), { at: { fx: 0.5, fy: 0.3 } });
  await page.waitForTimeout(500);
  assert.deepEqual(await laneKeys(), expected, '「无项目」泳道被拖动了');
});
