// Team · 任务详情（桌面）：D-272 运行失败上浮（标题下红条只写中文原因、执行日志展开、执行记录只一个错误块、失败运行不算交付物）；
// D-274 长标题 / 多标签 / 长评论 / 评论框吸底；D-1807 数字员工评论头部的运行日志入口。
// D-2050 失败卡片的全新会话重试。
// 团队空间、数字员工、项目、任务、评论经控制面对外接口准备，收尾删掉。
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

const composer = () => page.getByRole('textbox', { name: /^写评论/ });

/** 评论框的提及弹层在 mousedown 时就选中并关闭（保住输入框焦点），只发这一个事件。 */
async function pick(option) {
  await option.waitFor();
  await option.dispatchEvent('mousedown', { bubbles: true, button: 0 });
}

/** 等这个任务上的运行结束，返回最近一次 */
async function finishedRun(issue, timeoutMs = 300_000) {
  return until(async () => {
    const [latest] = [...(await runsOf(issue))].sort((a, b) => b.created_at.localeCompare(a.created_at));
    return latest && ['completed', 'failed', 'cancelled'].includes(latest.status) && latest;
  }, '运行没有结束', timeoutMs);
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

test(acc.case('D-272', '运行失败上浮：标题下红条、执行日志默认展开、执行记录只一个错误块、失败运行不算交付物'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'svn', ref: { host_id: 'acc-unreachable', url: 'svn://acc-unreachable.invalid/acc/broken' } },
  });
  const issue = await createIssue(space, { status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id });
  const run = await finishedRun(issue);
  assert.equal(run.status, 'failed', `仓库拉不下来，运行却是 ${run.status}`);
  await openIssue(space, issue);

  const banner = page.locator(`[data-failed-run="${run.id}"]`);
  await banner.getByText(`${emp.name} 运行失败：工作环境准备失败`).waitFor();
  const code = run.failure_reason.replace(/^agent_error\./, '');
  assert.ok(!(await banner.innerText()).includes(code), `红条里还露着内部原因码 ${code}`);
  assert.equal(await banner.locator(`[title*="${code}"]`).count(), 0, `红条悬停提示里还露着内部原因码 ${code}`);
  const log = page.getByRole('region', { name: '执行日志' });
  await log.locator(`[data-run-id="${run.id}"][data-run-status="failed"]`).waitFor();
  assert.equal(await page.getByRole('region', { name: '交付物' }).count(), 0, '失败的运行被列成了交付物');

  await press(banner.getByRole('button', { name: '查看记录', exact: true }));
  const dialog = page.getByRole('dialog', { name: new RegExp(`${emp.name} · 执行记录`) });
  await dialog.locator('[data-status="failed"]').waitFor();
  assert.equal(await dialog.getByRole('alert').count(), 1, '执行记录里应只有一个错误块');
  await dialog.getByRole('alert').getByRole('button', { name: '重试', exact: true }).waitFor();
  assert.equal(await dialog.getByText('还没有记录').count(), 0, '错误块下面又写了「还没有记录」');
  if (run.error) {
    const shown = await dialog.getByText(run.error.trim().split('\n')[0], { exact: false }).count();
    assert.equal(shown, 1, '同一段报错在执行记录里出现了不止一次');
  }
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
});

test(acc.case('D-274', '长标题自动换行、多标签不压到别的属性、长评论默认折叠、评论框吸底'), async () => {
  const space = await createSpace();
  const labels = [];
  for (let i = 0; i < 12; i++) {
    labels.push(await api('POST', `/team/v1/spaces/${space.id}/labels`, { body: { name: accName(`label${i}`), color: '#3b82f6' } }));
  }
  const title = `acc-长标题 ${'这是一个很长很长的任务标题，用来检查详情页标题能不能整段换行显示。'.repeat(6)}`;
  const issue = await createIssue(space, { title, due_date: '2026-12-31', label_ids: labels.map((l) => l.id) });
  const body = Array.from({ length: 40 }, (_, i) => `acc 长评论第 ${i + 1} 行`).join('\n');
  const long = await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: `/note ${body}` } });
  await openIssue(space, issue);

  const titleBox = page.getByRole('textbox', { name: '标题', exact: true });
  const fits = await titleBox.evaluate((el) => ({ full: el.scrollHeight <= el.clientHeight + 1, tall: el.clientHeight > 50 }));
  assert.ok(fits.full && fits.tall, `标题没有整段换行显示：${JSON.stringify(fits)}`);

  const props = page.getByRole('region', { name: '属性' });
  const labelBox = await props.getByRole('button', { name: '标签', exact: true }).boundingBox();
  const dueBox = await props.getByText('截止日期', { exact: true }).boundingBox();
  assert.ok(labelBox && dueBox && labelBox.y >= dueBox.y + dueBox.height - 1, '标签往上溢出，压到了截止日期那一行');

  assert.equal(await page.locator(`[data-comment-content="${long.id}"]`).count(), 0, '长评论没有默认折叠');
  await page.locator(`[data-comment-preview="${long.id}"]`).getByText(/acc 长评论第 1 行/).waitFor();
  assert.equal(await page.locator(`[data-comment-id="${long.id}"]`).getByRole('button', { name: '展开评论', exact: true }).count(), 0, '作者左边不该再有展开箭头');
  await press(page.locator(`[data-comment-id="${long.id}"]`).getByRole('button', { name: /展开全文/ }));
  await page.locator(`[data-comment-content="${long.id}"]`).getByText('acc 长评论第 40 行').waitFor();
  await press(page.locator(`[data-comment-collapse="${long.id}"]`));
  await page.locator(`[data-comment-preview="${long.id}"]`).waitFor();
  await press(page.locator(`[data-comment-id="${long.id}"]`).getByRole('button', { name: /展开全文/ }));
  await page.locator(`[data-comment-content="${long.id}"]`).getByText('acc 长评论第 40 行').waitFor();

  // 时间线很长时，回到页首也看得到评论框
  await titleBox.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  const draft = page.locator(`[data-comment-draft="${space.id}:new:${issue.id}"]`);
  const visible = await draft.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight + 1;
  });
  assert.ok(visible, '评论框没有吸在底部');
});

test(acc.case('D-285', '评论框和回复框 @ 数字员工：显示「<名字> 发送后开始工作」，点开列出名单和原因；提及候选标明是数字员工'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, {});
  const root = await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: '/note acc-讨论' } });
  await openIssue(space, issue);

  await composer().pressSequentially(`@${emp.name.slice(0, 8)}`);
  const option = page.getByRole('listbox', { name: '提及' }).getByRole('option', { name: new RegExp(emp.name) });
  await option.waitFor();
  assert.ok((await option.innerText()).includes('数字员工'), '提及候选没标出是数字员工');
  await pick(option);
  const bottom = page.locator(`[data-comment-draft="${space.id}:new:${issue.id}"]`);
  const chip = bottom.getByRole('button', { name: `${emp.name} 发送后开始工作` });
  await chip.waitFor();
  await press(chip);
  const pop = page.getByRole('dialog', { name: '发送后开始工作' });
  await pop.getByText(emp.name, { exact: true }).waitFor();
  await pop.getByText('被 @', { exact: true }).waitFor();
  await page.keyboard.press('Escape');

  const thread = page.locator(`[data-thread="${root.id}"]`);
  await press(thread.getByRole('button', { name: '回复…', exact: true }));
  const reply = thread.getByRole('textbox', { name: '回复…' });
  await reply.pressSequentially(`@${emp.name.slice(0, 8)}`);
  await pick(page.getByRole('listbox', { name: '提及' }).getByRole('option', { name: new RegExp(emp.name) }));
  await thread.getByRole('button', { name: `${emp.name} 发送后开始工作` }).waitFor();
});

test(acc.case('D-2050', '运行失败卡片的「重试」旁边有「全新会话重试」，点它起的新运行挂在原运行的重试链上'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'svn', ref: { host_id: 'acc-unreachable', url: 'svn://acc-unreachable.invalid/acc/broken' } },
  });
  const issue = await createIssue(space, { status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id });
  const run = await finishedRun(issue);
  assert.equal(run.status, 'failed', `仓库拉不下来，运行却是 ${run.status}`);
  await openIssue(space, issue);
  const card = page.locator(`[data-failed-run="${run.id}"]`);
  await card.waitFor();
  await card.getByRole('button', { name: '重试', exact: true }).waitFor();
  await press(card.getByRole('button', { name: '全新会话重试', exact: true }));
  await until(async () => (await runsOf(issue)).find((r) => r.rerun_of_run_id === run.id), '点了全新会话重试没有新运行', 60_000);
});

test(acc.case('D-1807', '数字员工的评论头部有运行日志按钮，点开是这次运行的执行记录'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '按任务描述做，做完回复 OK。');
  const issue = await createIssue(space, {
    status: 'todo',
    assignee_type: 'employee',
    assignee_id: emp.id,
    description: '在任务下回复 OK，最后把任务状态改成 in_review。不做别的。',
  });
  const run = await finishedRun(issue);
  assert.equal(run.status, 'completed', `运行没成功：${run.failure_reason} ${run.error ?? ''}`);
  await openIssue(space, issue);

  const reply = page.locator('[data-comment-id]').filter({ has: page.locator(`[data-comment-run-log="${run.id}"]`) }).first();
  await press(reply.getByRole('button', { name: '打开完整日志', exact: true }));
  const dialog = page.getByRole('dialog', { name: new RegExp(`${emp.name} · 执行记录`) });
  await dialog.locator('[data-status="completed"]').getByText('已完成').waitFor();
});
