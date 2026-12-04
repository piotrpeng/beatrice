// D-782 设置·偏好设置 → 评论与对话「评论栏固定在底部」；D-783 回复运行中员工的默认方式改成「这一轮结束后开始」。
// D-785 任务编号边打边变 chip。
// 团队空间、数字员工、项目、任务、评论经控制面对外接口准备，收尾删掉；改过的本机评论偏好在 finally 里清掉。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const weekly = { skip: !WEEKLY && '每周档' };
const PREFS_KEY = 'kwork.team.commentComposer.v1';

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
const postComment = (issue, content) => api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content } });
const commentsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/comments`);
const runsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/runs`);
const stopRuns = async (issue) => {
  for (const r of await runsOf(issue)) await api('POST', `/team/v1/runs/${r.id}/cancel`).catch(() => {});
};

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

/** 本机评论偏好清回默认（吸底、默认织进），刷新让页面重读 */
async function resetPrefs() {
  await page.evaluate((key) => localStorage.removeItem(key), PREFS_KEY);
  await page.reload();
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

test(acc.case('D-782', '设置·偏好设置 → 评论与对话关掉「评论栏固定在底部」→ 长任务回到页首看不到评论框；打开 → 又吸在底部'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await postComment(issue, `/note ${Array.from({ length: 60 }, (_, i) => `acc 第 ${i + 1} 行`).join('\n')}`);
  await postComment(issue, `/note ${Array.from({ length: 60 }, (_, i) => `acc 又一行 ${i + 1}`).join('\n\n')}`);
  const draft = () => page.locator(`[data-comment-draft="${space.id}:new:${issue.id}"]`);
  const inView = () =>
    draft().evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight + 1;
    });
  const toggle = async (on) => {
    await go(page, `#/settings?space=${space.id}&team=preferences`);
    const sw = page.getByRole('switch', { name: '评论栏固定在底部', exact: true });
    await sw.waitFor();
    if ((await sw.getAttribute('aria-checked')) !== String(on)) await press(sw);
    await until(async () => (await sw.getAttribute('aria-checked')) === String(on), '开关没切过去');
  };
  try {
    await toggle(false);
    await openIssue(space, issue);
    // 两条长评论默认折叠，展开后时间线够长
    for (const btn of await page.getByRole('button', { name: '展开评论', exact: true }).all()) await press(btn);
    await page.getByRole('textbox', { name: '标题', exact: true }).evaluate((el) => el.scrollIntoView({ block: 'start' }));
    assert.equal(await inView(), false, '关掉吸底后，回到页首仍看得到评论框');

    await toggle(true);
    await openIssue(space, issue);
    for (const btn of await page.getByRole('button', { name: '展开评论', exact: true }).all()) await press(btn);
    await page.getByRole('textbox', { name: '标题', exact: true }).evaluate((el) => el.scrollIntoView({ block: 'start' }));
    assert.equal(await inView(), true, '打开吸底后，回到页首看不到评论框');
  } finally {
    await resetPrefs();
  }
});

test(acc.case('D-783', '设置·偏好设置 → 评论与对话把「回复正在运行的数字员工时」改成「这一轮结束后开始」→ @运行中的员工时「织进」默认不勾，发出去不插话'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '按任务描述做。');
  const issue = await createIssue(space, {
    status: 'todo',
    assignee_type: 'employee',
    assignee_id: emp.id,
    description: '先运行 `sleep 60`，再运行 `sleep 60`，结束后回复 OK。',
  });
  try {
    await go(page, `#/settings?space=${space.id}&team=preferences`);
    await press(page.getByRole('combobox', { name: '回复正在运行的数字员工时', exact: true }));
    await press(page.getByRole('option', { name: '这一轮结束后开始', exact: true }));
    await page.getByRole('combobox', { name: '回复正在运行的数字员工时', exact: true }).getByText('这一轮结束后开始').waitFor();

    await openIssue(space, issue);
    await page.getByRole('region', { name: '执行日志' }).locator('[data-run-status="running"]').waitFor({ timeout: 120_000 });
    await composer().pressSequentially(`acc 补充 @${emp.name.slice(0, 6)}`);
    await pick(page.getByRole('listbox', { name: '提及' }).getByRole('option', { name: new RegExp(emp.name) }));
    const steer = page.getByRole('checkbox', { name: `织进 ${emp.name} 当前这一轮` });
    await steer.waitFor();
    assert.equal(await steer.isChecked(), false, '偏好是「这一轮结束后开始」，织进却默认勾着');
    await page.getByText(`${emp.name} 这一轮结束后再处理这条`).waitFor();
    await press(page.getByRole('button', { name: '发送', exact: true }).last());

    const comment = await until(async () => (await commentsOf(issue)).find((c) => c.content.includes('acc 补充')), '评论没发出去', 30_000);
    const runs = await until(async () => {
      const all = await runsOf(issue);
      return all.some((r) => r.trigger_comment_id === comment.id) && all;
    }, '这条评论没有排一次新运行', 30_000);
    assert.ok(runs.every((r) => !(r.supplements ?? []).some((s) => s.comment_id === comment.id)), '不该织进当前这一轮');
  } finally {
    await stopRuns(issue);
    await resetPrefs();
  }
});

test(acc.case('D-785', '评论框里打完另一个任务的编号再敲空格 → 不用发送就变成任务 chip，显示那个任务的标题'), async () => {
  const space = await createSpace();
  const other = await createIssue(space, { title: accName('被提到') });
  const issue = await createIssue(space, {});
  await openIssue(space, issue);

  await composer().pressSequentially(`acc 参考 ${other.identifier} `);
  const chip = composer().locator('[data-mention="issue"]');
  await chip.waitFor();
  await chip.getByText(other.title).waitFor();
  await press(page.getByRole('button', { name: '发送', exact: true }).last());
  const sent = await until(async () => (await commentsOf(issue)).find((c) => c.content.includes('acc 参考')), '评论没发出去');
  assert.ok(sent.content.includes(`(mention://issue/${other.id})`), `编号没变成任务提及：${sent.content}`);
});
