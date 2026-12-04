// D-2115 「负责人」子菜单键盘打开时焦点在搜索框，鼠标打开不抢焦点。
// 团队空间、数字员工、任务、对话、项目、评论、标签经控制面对外接口准备；收尾删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';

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

/** 数字员工：收尾删它的 AI 账号和节点数据（删空间在它之后跑）。 */
async function createEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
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

async function chooseMode(name) {
  await page.getByRole('button', { name: /^视图：/ }).click();
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}

/** 右键打开菜单，返回菜单 */
async function rightClick(locator) {
  await locator.click({ button: 'right' });
  const menu = page.getByRole('menu').last();
  await menu.waitFor();
  // 菜单要真的出现在窗口里（锚点量不到时它停在窗口外，DOM 里却在）
  const box = await menu.boundingBox();
  const view = page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
  assert.ok(box && box.y >= 0 && box.x >= 0 && box.y + box.height <= view.height + 1, `右键菜单不在窗口里：${JSON.stringify(box)}`);
  return menu;
}
const itemsOf = async (menu) => (await menu.getByRole('menuitem').allInnerTexts()).map((s) => s.trim());
async function closeMenu() {
  await page.keyboard.press('Escape');
  await page.getByRole('menu').waitFor({ state: 'detached' });
}

const ISSUE_MENU = ['重命名任务', '状态', '优先级', '负责人', '开始日期', '截止日期', '置顶', '创建子任务', '关系', '删除任务'];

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

test(acc.case('D-456', '任务的看板卡片、列表行、甘特图、子任务行右键弹任务菜单：重命名、改优先级、改状态都写到服务端'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  const child = await createIssue(space, { status: 'todo', parent_id: issue.id });
  await go(page, `#/team/${space.id}/issues`);

  // 看板卡片：重命名
  let menu = await rightClick(page.locator(`[data-issue-id="${issue.id}"]`).first());
  assert.deepEqual(await itemsOf(menu), ISSUE_MENU, '看板卡片的右键菜单项不对');
  await press(menu.getByRole('menuitem', { name: '重命名任务', exact: true }));
  const title = accName('renamed');
  const dialog = page.getByRole('dialog', { name: '重命名任务' });
  await dialog.getByRole('textbox', { name: '标题', exact: true }).fill(title);
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'detached' });
  await until(async () => (await getIssue(issue)).title === title, '右键重命名后服务端标题没变');

  // 列表行：优先级 ▸ 高
  await chooseMode('列表');
  menu = await rightClick(page.locator(`[role="listitem"][data-issue-id="${issue.id}"]`));
  await press(menu.getByRole('menuitem', { name: '优先级', exact: true }));
  await press(page.getByRole('menuitem', { name: '高', exact: true }));
  await until(async () => (await getIssue(issue)).priority === 'high', '右键改优先级后服务端没变成「高」');

  // 甘特图：没排期的任务在下面的列表里，也能右键
  await chooseMode('甘特');
  menu = await rightClick(page.locator(`[data-issue-id="${issue.id}"]`).first());
  assert.deepEqual(await itemsOf(menu), ISSUE_MENU, '甘特图里的右键菜单项不对');
  await closeMenu();

  // 子任务行：状态 ▸ 进行中
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const sub = page.getByRole('region', { name: '子任务' }).locator(`[data-issue-id="${child.id}"]`);
  menu = await rightClick(sub);
  await press(menu.getByRole('menuitem', { name: '状态', exact: true }));
  await press(page.getByRole('menuitem', { name: '进行中', exact: true }));
  await until(async () => (await getIssue(child)).status === 'in_progress', '子任务右键改状态后服务端没变成「进行中」');
});

test(acc.case('D-2115', '任务右键菜单「负责人」：鼠标点开不抢焦点；键盘 → 打开时焦点在搜索框，直接打字就是在搜'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  const search = page.getByPlaceholder('搜索…', { exact: true });
  const searchFocused = () => search.evaluate((el) => el === document.activeElement);

  let menu = await rightClick(page.locator(`[data-issue-id="${issue.id}"]`).first());
  await press(menu.getByRole('menuitem', { name: '负责人', exact: true }));
  await search.waitFor();
  assert.equal(await searchFocused(), false, '鼠标打开负责人子菜单时焦点被抢进了搜索框');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  menu = await rightClick(page.locator(`[data-issue-id="${issue.id}"]`).first());
  await menu.getByRole('menuitem', { name: '负责人', exact: true }).hover();
  await page.keyboard.press('ArrowRight');
  await search.waitFor();
  await until(searchFocused, '键盘打开负责人子菜单后焦点不在搜索框');
  await page.keyboard.type(emp.name);
  assert.equal(await search.inputValue(), emp.name, '打的字没进搜索框');
  await page.getByRole('menuitem').filter({ hasText: emp.name }).first().waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
});
