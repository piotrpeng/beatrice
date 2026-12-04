// 二级菜单悬停即展开（筛选 / 对话「+」的项目上下文）、方向键、日期预设、项目状态维度。
// 团队空间、数字员工、项目、任务经控制面对外接口准备；收尾删团队空间和数字员工的 AI 账号。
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

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const createProject = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj'), ...body } });

/** 收尾先删空间（上面的 cleanups 已排在前），再删数字员工的 AI 账号。 */
async function createEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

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

const dateLabel = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
function daysAgo(n) {
  const day = new Date();
  day.setDate(day.getDate() - n);
  return dateLabel.format(day);
}
const listbox = (name) => page.getByRole('listbox', { name, exact: true });
const issueRow = (issue) => page.locator(`[data-issue-id="${issue.id}"]`);

async function openIssueFilter(space, ...issues) {
  await go(page, `#/team/${space.id}/issues`);
  for (const issue of issues) await issueRow(issue).waitFor();
  await press(page.getByRole('button', { name: '筛选', exact: true }));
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

test(acc.case('D-1650', '任务页「筛选」：鼠标放到某一维上不点就展开，换到另一维上一个收起；选完一个值菜单不关，接着选第二个值'), async () => {
  const space = await createSpace();
  const high = await createIssue(space, { priority: 'high' });
  const low = await createIssue(space, { priority: 'low' });
  await openIssueFilter(space, high, low);

  await page.getByRole('menuitem', { name: '优先级', exact: true }).hover();
  await listbox('优先级').waitFor();
  await page.getByRole('menuitem', { name: '状态', exact: true }).hover();
  await listbox('状态').waitFor();
  await listbox('优先级').waitFor({ state: 'detached' });

  await page.getByRole('menuitem', { name: '优先级', exact: true }).hover();
  await press(listbox('优先级').getByRole('option', { name: '高', exact: true }));
  await listbox('优先级').waitFor(); // 选完一个值，列表不关
  await press(listbox('优先级').getByRole('option', { name: '低', exact: true }));
  await page.locator('[data-filter-chip="priority"]').waitFor();
  await issueRow(high).waitFor();
  await issueRow(low).waitFor();
  assert.equal(await listbox('优先级').getByRole('option', { selected: true }).count(), 2, '高、低两项没有都勾上');
});

test(acc.case('D-1651', '任务页「筛选」：焦点在某一维上按 → 展开、← 收起回到这一维、↑↓ 在各维之间循环移动'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssueFilter(space, issue);

  const status = page.getByRole('menuitem', { name: '状态', exact: true });
  const priority = page.getByRole('menuitem', { name: '优先级', exact: true });
  await status.focus();
  await page.keyboard.press('ArrowRight');
  await listbox('状态').waitFor();
  await page.keyboard.press('ArrowLeft');
  await listbox('状态').waitFor({ state: 'detached' });
  await until(() => status.evaluate((el) => el === document.activeElement), '← 收起后焦点没回到「状态」');

  await page.keyboard.press('ArrowDown');
  await until(() => priority.evaluate((el) => el === document.activeElement), '↓ 后焦点没到「优先级」');
  await page.keyboard.press('ArrowUp');
  await until(() => status.evaluate((el) => el === document.activeElement), '↑ 后焦点没回到「状态」');
  await page.keyboard.press('ArrowUp'); // 第一项再往上，转到最后一维
  await until(async () => !(await status.evaluate((el) => el === document.activeElement)), '第一项按 ↑ 没有循环到最后一维');
  await page.keyboard.press('ArrowDown');
  await until(() => status.evaluate((el) => el === document.activeElement), '最后一维按 ↓ 没有循环回「状态」');
  await page.keyboard.press('ArrowRight');
  await listbox('状态').waitFor();
});

test(acc.case('D-1653', '对话输入框「+」：鼠标放到「项目上下文」上右边展开项目列表，移到「附件」上收起，再点项目 → 菜单关、出现项目 chip'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const project = await createProject(space);
  await go(page, `#/team/${space.id}/chat`);
  await press(page.getByRole('button', { name: '新建对话', exact: true }).first());
  await press(page.getByRole('listbox', { name: '新建对话' }).getByRole('option', { name: emp.name }));

  await press(page.getByRole('button', { name: '添加', exact: true }));
  await page.getByRole('menuitem', { name: '项目上下文', exact: true }).hover();
  await listbox('项目上下文').waitFor();
  await page.getByRole('menuitem', { name: '附件', exact: true }).hover();
  await listbox('项目上下文').waitFor({ state: 'detached' });

  await page.getByRole('menuitem', { name: '项目上下文', exact: true }).hover();
  await press(listbox('项目上下文').getByRole('option', { name: project.title }));
  await page.locator(`[data-chat-project="${project.id}"]`).getByText(project.title).waitFor();
  await page.getByRole('menuitem', { name: '附件', exact: true }).waitFor({ state: 'detached' });
});

test(acc.case('D-1654', '任务页「筛选」→「日期」：悬停展开，有「今天」「最近 3 天」「最近 7 天」；点一下起止日期就填好、菜单不关、任务仍在；切到「更新时间」再点预设也生效'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssueFilter(space, issue);

  await page.getByRole('menuitem', { name: '日期', exact: true }).hover();
  const panel = page.getByRole('menu', { name: '日期', exact: true });
  for (const name of ['今天', '最近 3 天', '最近 7 天']) await panel.getByRole('button', { name, exact: true }).waitFor();
  const from = panel.getByLabel('从', { exact: true });
  const to = panel.getByLabel('到', { exact: true });

  await press(panel.getByRole('button', { name: '最近 3 天', exact: true }));
  await until(async () => (await from.innerText()) === daysAgo(2) && (await to.innerText()) === daysAgo(0), '点「最近 3 天」后起止日期不是前天 → 今天');
  await panel.waitFor(); // 菜单没关
  await issueRow(issue).waitFor();

  await press(panel.getByRole('button', { name: '今天', exact: true }));
  await until(async () => (await from.innerText()) === daysAgo(0) && (await to.innerText()) === daysAgo(0), '点「今天」后起止日期不都是今天');

  await press(panel.getByRole('radio', { name: '更新时间', exact: true }));
  await press(panel.getByRole('button', { name: '最近 7 天', exact: true }));
  await until(async () => (await from.innerText()) === daysAgo(6) && (await to.innerText()) === daysAgo(0), '换成「更新时间」后点「最近 7 天」，起止日期不是 6 天前 → 今天');
  assert.equal(await panel.getByRole('radio', { name: '更新时间', exact: true }).getAttribute('aria-checked'), 'true', '点预设把「更新时间」切回了「创建时间」');
  await issueRow(issue).waitFor();
});
