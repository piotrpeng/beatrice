// D-1710 「用数字员工创建」输入框打 @ 出候选；D-1711 打任务编号变任务提及。
// D-1713 新建自动化 Runbook 打 @ 出候选；D-1714 Runbook 打任务编号变任务提及。
// 团队空间、数字员工、任务经控制面对外接口准备；收尾删团队空间、删数字员工的 AI 账号。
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

/** 数字员工：Access 整个团队空间；收尾删它的 AI 账号和节点数据（删空间在它之后跑）。 */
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
const quickRuns = async (space, emp) => (await api('GET', `/team/v1/spaces/${space.id}/runs?employee_id=${emp.id}`)).filter((r) => r.kind === 'quick_create');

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

const mentionList = () => page.getByRole('listbox', { name: '提及', exact: true });

/** 打开「新建任务」并切到「用数字员工创建」，返回弹窗里的输入框；收尾把模式放回手动 */
async function openQuickCreate(space) {
  cleanups.push(() => page.evaluate(() => localStorage.setItem('kwork.team.createIssueMode', 'manual')).catch(() => {}));
  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  const create = page.getByRole('dialog', { name: '新建任务' });
  await create.getByLabel('标题', { exact: true }).waitFor();
  await press(create.getByRole('button', { name: '用数字员工创建', exact: true }));
  const dialog = page.getByRole('dialog', { name: '用数字员工创建' });
  await dialog.waitFor();
  const box = dialog.getByRole('textbox', { name: /^告诉数字员工要做什么/ });
  await box.click();
  return { dialog, box };
}

test(acc.case('D-1710', '「用数字员工创建」输入框打 @：弹出提及候选，选员工 → 输入框里是提及标签；关掉再开恢复草稿，标签还在'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const { dialog, box } = await openQuickCreate(space);
  await page.keyboard.type(`@${emp.name.slice(0, 8)}`);
  await mentionList().waitFor();
  await press(mentionList().getByRole('option').filter({ hasText: emp.name }).first());
  await box.locator('[data-mention="employee"]').filter({ hasText: emp.name }).waitFor();
  // 草稿是防抖存的，等一会儿再关
  await page.waitForTimeout(1500);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  const again = page.getByRole('dialog', { name: '用数字员工创建' });
  await again.waitFor();
  await again.getByRole('textbox', { name: /^告诉数字员工要做什么/ }).locator('[data-mention="employee"]').filter({ hasText: emp.name }).waitFor();
});

test(acc.case('D-1711', '「用数字员工创建」输入框打任务编号加空格：变成任务提及标签；交给数字员工后弹窗关闭、服务端排出运行'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const other = await createIssue(space, {});
  const { dialog, box } = await openQuickCreate(space);
  await page.keyboard.type(`参考 ${other.identifier} `);
  await box.locator('[data-mention="issue"]').filter({ hasText: other.identifier }).waitFor();
  await press(dialog.getByRole('button', { name: '交给数字员工', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  await until(async () => (await quickRuns(space, emp)).length > 0, '服务端没有排出这次「用数字员工创建」的运行');
});

/** 新建自动化弹窗：填名称、执行者、重复，Runbook 由调用方先打好 */
async function openAutopilotDialog(space) {
  await go(page, `#/team/${space.id}/autopilots`);
  await press(page.getByRole('button', { name: '新建自动化', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建自动化' });
  await dialog.waitFor();
  return dialog;
}
const runbookBox = (dialog) => dialog.getByRole('textbox', { name: '写下目标、上下文和步骤，支持列表和代码块', exact: true });

async function saveAutopilot(dialog, emp) {
  await dialog.getByLabel('名称', { exact: true }).fill(accName('ap'));
  await press(dialog.getByRole('button', { name: '执行者', exact: true }));
  await press(page.getByRole('option', { name: emp.name, exact: true }));
  await press(dialog.getByRole('radio', { name: '仅运行', exact: true }));
  await press(dialog.getByRole('button', { name: '重复', exact: true }));
  await press(page.getByRole('option', { name: '每天', exact: true }));
  await dialog.getByLabel('时间', { exact: true }).fill('09:00');
  await press(dialog.getByRole('button', { name: '创建自动化', exact: true }));
  await until(async () => /\/autopilots\/[^/]+$/.test(await page.evaluate(() => location.hash)), '建好后没有进入详情');
  const id = (await page.evaluate(() => location.hash)).split('/').pop();
  cleanups.unshift(() => api('DELETE', `/team/v1/autopilots/${id}`));
  return id;
}

test(acc.case('D-1713', '新建自动化的 Runbook 打 @：弹出提及候选并能选员工；创建后描述里是 mention://employee/…，详情页显示为提及'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const dialog = await openAutopilotDialog(space);
  const box = runbookBox(dialog);
  await box.click();
  await page.keyboard.type(`交给 @${emp.name.slice(0, 8)}`);
  await mentionList().waitFor();
  await press(mentionList().getByRole('option').filter({ hasText: emp.name }).first());
  await box.locator('[data-mention="employee"]').filter({ hasText: emp.name }).waitFor();
  const id = await saveAutopilot(dialog, emp);
  const saved = await api('GET', `/team/v1/autopilots/${id}`);
  assert.ok(saved.description.includes(`mention://employee/${emp.id}`), `自动化描述里没有员工提及：${saved.description}`);
  await page.locator('[data-mention="employee"]').filter({ hasText: emp.name }).first().waitFor();
});

test(acc.case('D-1714', '新建自动化的 Runbook 打任务编号加空格：变成任务提及；创建后描述里是 mention://issue/…，编辑时仍显示为提及'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const other = await createIssue(space, {});
  const dialog = await openAutopilotDialog(space);
  const box = runbookBox(dialog);
  await box.click();
  await page.keyboard.type(`先看 ${other.identifier} `);
  await box.locator('[data-mention="issue"]').filter({ hasText: other.identifier }).waitFor();
  const id = await saveAutopilot(dialog, emp);
  const saved = await api('GET', `/team/v1/autopilots/${id}`);
  assert.ok(saved.description.includes(`mention://issue/${other.id}`), `自动化描述里没有任务提及：${saved.description}`);
  await press(page.getByRole('button', { name: '编辑', exact: true }));
  const edit = page.getByRole('dialog', { name: '编辑自动化' });
  await runbookBox(edit).locator('[data-mention="issue"]').filter({ hasText: other.identifier }).waitFor();
});
