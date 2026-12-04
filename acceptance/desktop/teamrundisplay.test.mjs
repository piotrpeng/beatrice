// Team · 任务页的运行显示（桌面）：D-1220 评论串末尾的实时运行块（没有触发评论的运行）。
// D-2082 点头部徽标跳到运行块。
// 团队空间、数字员工、任务、评论经控制面对外接口准备，运行要跑得够久才能看到进行中的样子，收尾停掉运行并删掉。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const weekly = { skip: !WEEKLY && '每周档' };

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

async function createEmployee(space, instructions = '只回复 OK，不做别的。') {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const runsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/runs`);

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(500);
  }
  assert.fail(label);
}

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

/** 经接口把这个任务上还在排队 / 运行的运行都停掉（已经结束的忽略） */
async function stopRuns(issue) {
  for (const r of await runsOf(issue)) {
    if (['queued', 'dispatched', 'running', 'waiting_local_directory'].includes(r.status)) await api('POST', `/team/v1/runs/${r.id}/cancel`).catch(() => {});
  }
}

const SLEEP = '先运行 `sleep 120`，结束后回复 OK。';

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

test(acc.case('D-1220', '数字员工被指派后运行中：时间线末尾出现「<名字> 的运行」块，用时每秒走，展开看步骤，停止后块消失'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '按任务描述做。');
  const issue = await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: emp.id, description: SLEEP });
  try {
    await openIssue(space, issue);
    await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { status: 'todo' } });

    const block = page.getByRole('region', { name: `${emp.name} 的运行`, exact: true });
    await block.waitFor({ timeout: 120_000 });
    await page.locator('[data-inline-run][data-inline-status="running"]').waitFor({ timeout: 120_000 });
    const timer = block.locator('[data-inline-timer]');
    const before = (await timer.innerText()).trim();
    await until(async () => (await timer.innerText()).trim() !== before, '用时没有走', 10_000);

    await press(block.getByRole('button', { name: /^查看执行过程/ }));
    await block.locator('[data-inline-steps] [data-seq]').first().waitFor({ timeout: 120_000 });
    await block.getByRole('button', { name: /^打开完整日志/ }).waitFor();

    await press(block.getByRole('button', { name: '停止', exact: true }));
    await press(page.getByRole('alertdialog').getByRole('button', { name: '停止', exact: true }));
    await page.locator('[data-inline-run]').waitFor({ state: 'detached', timeout: 60_000 });
    await until(async () => (await runsOf(issue)).every((r) => r.status === 'cancelled'), '运行没有停下', 60_000);
  } finally {
    await stopRuns(issue);
  }
});

test(acc.case('D-2082', '任务评论很多、运行块在视野外时，点头部「<名字> 在工作」→ 时间线滚到这次运行的块，块进入视野'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '按任务描述做。');
  const issue = await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: emp.id, description: SLEEP });
  try {
    const filler = Array.from({ length: 12 }, (_, n) => `第 ${n + 1} 段：${'很长的一段讨论内容，'.repeat(20)}`).join('\n\n');
    for (let n = 0; n < 15; n += 1) await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: `${n}\n\n${filler}` } });
    await openIssue(space, issue);
    await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { status: 'todo' } });
    const chip = page.getByTestId('agent-activity-chip');
    await chip.waitFor({ timeout: 120_000 });
    const run = await until(async () => (await runsOf(issue)).find((r) => ['queued', 'dispatched', 'running'].includes(r.status)), '没有进行中的运行');
    const block = page.locator(`[data-inline-run="${run.id}"]`);
    const inView = async () => {
      const box = await block.boundingBox().catch(() => null);
      const height = page.viewportSize()?.height ?? (await page.evaluate(() => window.innerHeight));
      return Boolean(box && box.y >= 0 && box.y + Math.min(box.height, 40) <= height);
    };
    await page.getByRole('textbox', { name: '标题', exact: true }).scrollIntoViewIfNeeded();
    assert.equal(await inView(), false, '运行块一开始就在视野里，用例没造出要跳的场景');
    await press(chip);
    await until(inView, '点了头部徽标，运行块没有进入视野', 10_000);
  } finally {
    await stopRuns(issue);
  }
});
