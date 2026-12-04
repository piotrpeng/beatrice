// Team · 提交后页面跟着新内容走（桌面）：D-1810 任务详情发评论、D-1811 讨论里回复、D-1813 点快捷操作、D-1814 添加环境变量。
// 目标详情发评论的 D-1812 在 teamgoals.test.mjs。
// 团队空间、数字员工、任务经控制面对外接口准备；收尾停掉触发的运行，删团队空间和数字员工的 AI 账号。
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

async function stopRuns(issue) {
  for (const r of await api('GET', `/team/v1/issues/${issue.id}/runs`)) {
    if (!['completed', 'failed', 'cancelled'].includes(r.status)) await api('POST', `/team/v1/runs/${r.id}/cancel`);
  }
}

const createIssue = (space) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue') } });
const note = (issue, text, parent_id) =>
  api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: `/note ${text}`, ...(parent_id ? { parent_id } : {}) } });

/** 让时间线远超一屏：每条 6 行 */
async function fillTimeline(issue, count = 20) {
  const ids = [];
  for (let i = 0; i < count; i++) ids.push((await note(issue, `acc 填充 ${i}\n\n第二行\n\n第三行\n\n第四行\n\n第五行`)).id);
  return ids;
}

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
  await page.locator('[data-timeline-end] [data-thread]').first().waitFor();
}

const composer = () => page.getByRole('textbox', { name: /^写评论/ });

/** 元素底边在可见区里：没被吸底评论框盖住，也没掉出窗口 */
const bottomVisible = (locator) =>
  locator.evaluate((el) => {
    const dock = document.querySelector('[data-comment-dock][data-sticky]');
    const limit = dock ? dock.getBoundingClientRect().top : window.innerHeight;
    const r = el.getBoundingClientRect();
    return r.bottom <= limit + 1 && r.bottom > 0;
  });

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

test(acc.case('D-1810', '任务详情里发评论：时间线很长、停在最上面，发完页面滚到新评论，它不被评论框盖住'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  await fillTimeline(issue);
  await openIssue(space, issue);
  assert.equal(await page.locator('[data-timeline-end]').evaluate((el) => el.getBoundingClientRect().bottom > window.innerHeight), true, '时间线没有超过一屏，用例前提不成立');

  await composer().fill('');
  await composer().pressSequentially('/note acc 新发的评论');
  await press(page.getByRole('button', { name: '发送', exact: true }).last());
  const mine = page.locator('[data-comment-id]', { hasText: 'acc 新发的评论' });
  await mine.waitFor();
  await until(() => bottomVisible(mine), '发完评论后新评论还在视口外或被评论框盖住');
});

test(acc.case('D-1811', '讨论里回复：这条讨论的底边贴着评论框上沿时发出回复，页面跟着滚，新回复不被评论框盖住'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const ids = await fillTimeline(issue, 12);
  await note(issue, 'acc 回复一', ids[5]);
  await openIssue(space, issue);

  const thread = page.locator(`[data-thread="${ids[5]}"]`);
  await thread.scrollIntoViewIfNeeded();
  await press(thread.getByRole('button', { name: '回复…', exact: true }));
  // 把这条讨论的底边放到评论框上沿，再发一条回复，让它长高到被盖住
  await thread.evaluate((el) => {
    const dock = document.querySelector('[data-comment-dock][data-sticky]');
    const limit = dock ? dock.getBoundingClientRect().top : window.innerHeight;
    let box = el.parentElement;
    while (box && !(getComputedStyle(box).overflowY === 'auto' && box.scrollHeight > box.clientHeight)) box = box.parentElement;
    box.scrollTop += el.getBoundingClientRect().bottom - (limit - 4);
  });
  const reply = thread.getByRole('textbox', { name: '回复…' });
  await reply.fill('/note acc 回复二');
  await press(thread.getByRole('button', { name: '发送', exact: true }));
  await thread.getByText('acc 回复二').waitFor();
  await until(() => bottomVisible(thread), '发完回复后这条讨论的底边还在评论框下面');
});

test(acc.case('D-1813', '任务侧栏点快捷操作：时间线很长、停在最上面，提示已开始后页面滚到新出现的折叠卡片'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const qa = await api('POST', `/team/v1/spaces/${space.id}/quick-actions`, {
    body: { name: accName('qa').slice(0, 32), target_type: 'employee', target_id: emp.id, prompt: 'acc：请只回复 OK。' },
  });
  const issue = await createIssue(space);
  cleanups.push(() => stopRuns(issue));
  await fillTimeline(issue);
  await openIssue(space, issue);

  await press(page.getByRole('region', { name: '快捷操作', exact: true }).getByRole('button', { name: qa.name }));
  const card = page.getByRole('button', { name: new RegExp(`用快捷操作请 ${emp.name} 处理`) });
  await card.waitFor();
  await until(() => bottomVisible(card), '点完快捷操作后新卡片还在视口外');
});

test(acc.case('D-1814', '数字员工的环境变量页签：连点「添加变量」，光标落进最新一行的名称，且这一行在视口里'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  await press(page.getByRole('tab', { name: '设置', exact: true }));
  await press(page.getByRole('tab', { name: '环境变量' }));
  const add = page.getByRole('button', { name: '添加变量', exact: true });
  await seen(add, '环境变量页签没有「添加变量」');
  for (let i = 0; i < 14; i++) await press(add);

  const names = page.getByRole('textbox', { name: '名称', exact: true });
  await until(async () => (await names.count()) === 14, '没有加出 14 行');
  await until(
    () => names.last().evaluate((el) => el === document.activeElement && el.getBoundingClientRect().bottom <= window.innerHeight && el.getBoundingClientRect().top >= 0),
    '光标没有落进最后一行的名称，或这一行在视口外',
  );
});
