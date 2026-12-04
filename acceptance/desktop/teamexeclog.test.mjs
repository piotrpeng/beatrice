// Team · 执行日志与任务详情右栏（桌面）：D-2065（已结束的运行一行、排队的折叠）、D-2067（右栏里的绝对定位内容不溢出）、
// D-2245（「最近」运行行和运行记录弹窗每行开头是员工头像）。
// 参考 Multica #9659、#9361。团队空间、任务、数字员工经控制面对外接口准备；收尾删团队空间和数字员工的 AI 账号。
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

async function createEmployee(space, extra) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', ...extra },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

async function until(pred, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(500);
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

test(acc.case('D-2065', '派给 acc- 数字员工的 acc- 任务 A 先跑起来后经接口停掉（留下一条已停止的运行）；员工并发上限设为 1，另一个 acc- 任务 B 派给它占住并发；再把 A 的状态改成「进行中」两次，各排一次队 → 打开 A，执行日志：已停止的那次只占一行（员工名 + 费用，悬停看用时），两次排队的运行折成一行写着「2 个排队中」和员工名；点它展开列出两次排队，再点收起'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, { max_concurrent: 1, instructions: '收到任务后先在 shell 里执行 sleep 120，然后只回复 OK。' });
  const assign = (title) =>
    api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title, status: 'in_progress', assignee_type: 'employee', assignee_id: emp.id } });
  const setStatus = (issue, status) => api('PATCH', `/team/v1/issues/${issue.id}`, { body: { status } });
  const runsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/runs`);

  const issue = await assign(accName('issue'));
  await until(async () => (await runsOf(issue)).some((r) => r.status === 'running'), '任务 A 没有开始运行');
  await api('POST', `/team/v1/runs/${(await runsOf(issue)).find((r) => r.status === 'running').id}/cancel`);
  await until(async () => (await runsOf(issue)).some((r) => r.status === 'cancelled'), '停止后 A 没有已停止的运行');

  // 任务 B 占住唯一的并发位，然后 A 再进两次「进行中」，两次都排队
  const blocker = await assign(accName('block'));
  await until(async () => (await runsOf(blocker)).some((r) => r.status === 'running'), '任务 B 没有占住并发');
  for (let i = 0; i < 2; i += 1) {
    await setStatus(issue, 'todo');
    await setStatus(issue, 'in_progress');
  }
  await until(async () => (await runsOf(issue)).filter((r) => r.status === 'queued').length >= 2, 'A 的两次运行没有排队');

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const log = page.locator('section[aria-label="执行日志"]');
  const group = log.getByRole('button', { name: /个排队中/ });
  await seen(group, '两条排队没有折成一行');
  assert.equal(await group.getAttribute('aria-expanded'), 'false', '折叠的排队行默认应是收起的');
  assert.equal(await log.locator('[data-run-status="queued"]').count(), 0, '收起时不该列出排队的运行');
  await press(group);
  await until(async () => (await log.locator('[data-run-status="queued"]').count()) >= 2, '展开后没有列出排队的运行');
  await press(group);
  await until(async () => (await log.locator('[data-run-status="queued"]').count()) === 0, '再点收起后排队的运行还在');

  const cancelled = log.locator('[data-run-status="cancelled"]');
  assert.ok((await cancelled.count()) >= 1, '执行日志里没有已停止的运行');
  for (let i = 0; i < (await cancelled.count()); i += 1) {
    assert.equal(await cancelled.nth(i).locator('.pl-6').count(), 0, '已结束的运行应只占一行，不该有第二行字');
  }
});

test(acc.case('D-2067', '打开 acc- 任务，右栏展开执行日志并让它内容超出右栏高度；把右栏滚到最底后继续滚轮 → 任务详情整页不跟着上移，右栏底部没有空白带；右栏里的绝对定位小字被裁在右栏里'), async () => {
  const space = await createSpace();
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), status: 'todo' } });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await seen(page.getByText(issue.title, { exact: false }).first(), '任务详情没有打开');

  // 模拟执行日志的 sr-only 标签：放在右栏内容很靠下的位置，看它能不能逃出右栏
  const result = await page.evaluate(() => {
    const aside = [...document.querySelectorAll('aside')].find((a) => a.style.width && a.className.includes('overflow-auto'));
    if (!aside) return { missing: true };
    const row = document.createElement('div');
    row.style.marginTop = '1500px';
    const label = document.createElement('span');
    label.className = 'sr-only';
    label.textContent = 'probe';
    row.appendChild(label);
    aside.appendChild(row);
    const grown = [];
    for (let el = aside.parentElement; el; el = el.parentElement) {
      if (getComputedStyle(el).overflowY === 'visible') continue;
      if (el.scrollHeight > el.clientHeight + 1) grown.push(`${el.tagName}.${el.className}`);
    }
    return { missing: false, contained: label.offsetParent === aside, grown };
  });
  assert.equal(result.missing, false, '任务详情右栏没找到');
  assert.equal(result.contained, true, '右栏里的绝对定位内容没有以右栏为包含块');
  assert.deepEqual(result.grown, [], '绝对定位内容把外层滚动区撑高了');
});

test(acc.case('D-2245', '派给 acc- 数字员工的 acc- 任务跑起来后经接口停掉 → 打开任务，执行日志「最近」里这次运行一行开头是员工头像，状态图标在右边；点费用条打开「运行记录」→ 每行开头也是员工头像'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, { instructions: '收到任务后先在 shell 里执行 sleep 120，然后只回复 OK。' });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), status: 'in_progress', assignee_type: 'employee', assignee_id: emp.id },
  });
  const runsOf = () => api('GET', `/team/v1/issues/${issue.id}/runs`);
  await until(async () => (await runsOf()).some((r) => r.status === 'running'), '任务没有开始运行');
  await api('POST', `/team/v1/runs/${(await runsOf()).find((r) => r.status === 'running').id}/cancel`);
  await until(async () => (await runsOf()).some((r) => r.status === 'cancelled'), '停止后没有已停止的运行');

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const log = page.locator('section[aria-label="执行日志"]');
  const row = log.locator('[data-run-status="cancelled"]').first();
  await seen(row, '执行日志「最近」里没有已停止的运行');
  // 头像可能包在悬浮卡 / 链接里，也可能就是这一行的第一个元素
  const lead = row.locator(':scope > div > :first-child [data-avatar="employee"], :scope > div > [data-avatar="employee"]:first-child');
  assert.ok((await lead.count()) > 0, '「最近」运行行开头不是员工头像');
  assert.ok((await row.locator('[data-run-state] svg').count()) > 0, '「最近」运行行右边没有状态图标');

  await press(log.getByRole('button', { name: /打开运行记录/ }));
  const dialog = page.getByRole('dialog', { name: '运行记录' });
  await seen(dialog, '点费用条没有打开运行记录');
  const rows = dialog.locator('[data-timeline-run]');
  await seen(rows.first(), '运行记录里没有运行');
  for (let i = 0; i < (await rows.count()); i += 1) {
    assert.ok((await rows.nth(i).locator('[data-avatar="employee"]').count()) > 0, `运行记录第 ${i + 1} 行没有员工头像`);
  }
  await page.keyboard.press('Escape');
});
