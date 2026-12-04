// D-368 排行表的列、排序与趋势浮层。
// D-377 项目筛选（长名字、清除、空项目）与排行点进员工。
// 团队空间、数字员工、项目、任务经控制面对外接口准备，派活后马上停掉运行（一次已结束的运行）；收尾删空间和 AI 账号。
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

async function until(pred, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.fail(label);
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

/** acc- 团队空间 + 数字员工 + 项目里的任务，派活后马上停掉（一次已结束的运行）；收尾删空间和 AI 账号。 */
async function spaceWithEndedRun() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), project_id: project.id, assignee_type: 'employee', assignee_id: emp.id },
  });
  await until(async () => {
    const runs = await api('GET', `/team/v1/issues/${issue.id}/runs`);
    for (const r of runs) {
      if (!['completed', 'failed', 'cancelled'].includes(r.status)) await api('POST', `/team/v1/runs/${r.id}/cancel`);
    }
    return runs.length > 0 && runs.every((r) => ['completed', 'failed', 'cancelled'].includes(r.status));
  }, '运行没能停下来');

  return { space, emp, project };
}

async function withViewport(width, height, fn) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
    await fn();
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await cdp.detach();
  }
}

// 排行的列、默认排序、切对比指标、超过 10 个折叠、趋势柱浮层由组件测试 features/team/__tests__/usage.test.tsx 覆盖；这里只验真布局
test(acc.case('D-368', '窄窗口里用量页「按数字员工」表格能横向滚动，列不被挤没'), async () => {
  const { space, emp } = await spaceWithEndedRun();
  await go(page, `#/team/${space.id}/usage`);
  const board = page.getByRole('region', { name: '按数字员工' });
  await board.getByRole('row').filter({ hasText: emp.name }).waitFor();
  await withViewport(760, 800, async () => {
    const scroller = board.locator('table').locator('xpath=..');
    const box = await scroller.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
      return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollLeft: el.scrollLeft };
    });
    assert.ok(box.scrollWidth > box.clientWidth, `窄窗口表格没有比容器宽，横向滚不了：${JSON.stringify(box)}`);
    assert.ok(box.scrollLeft > 0, `窄窗口表格滚不动：${JSON.stringify(box)}`);
    await seen(board.getByRole('columnheader', { name: '运行', exact: true }), '滚到右边看不到「运行」列');
  });
});

test(acc.case('D-377', '用量页项目筛选：长名字一行、能一键清除、空项目说明白；排行点进数字员工'), async () => {
  const { space, emp } = await spaceWithEndedRun();
  const long = await api('POST', `/team/v1/spaces/${space.id}/projects`, {
    body: { title: `${accName('proj')}-超长项目名用来检查用量页项目筛选下拉怎么截断 A very long project title for truncation checks` },
  });
  await go(page, `#/team/${space.id}/usage`);
  const board = page.getByRole('region', { name: '按数字员工' });
  await board.getByRole('row').filter({ hasText: emp.name }).waitFor();

  await press(page.getByRole('combobox', { name: '项目', exact: true }));
  const option = page.getByRole('option', { name: long.title, exact: true });
  await option.waitFor();
  const box = await option.boundingBox();
  assert.ok(box && box.height <= 40, `超长项目名的选项折行了：高 ${box?.height}px`);
  assert.equal(await option.getAttribute('title'), long.title, '选项悬停看不到全名');
  const panel = await page.getByRole('listbox').boundingBox();
  assert.ok(panel && panel.width >= 239, `下拉浮层太窄：${panel?.width}px`);
  await press(option);
  await seen(page.getByText('这个项目在所选时间内没有运行', { exact: true }), '空项目没有说明是这个项目没有运行');

  await press(page.getByRole('button', { name: '清除项目筛选，看全部项目', exact: true }));
  await seen(page.getByRole('combobox', { name: '项目', exact: true }).getByText('全部项目', { exact: true }), '清除后没回到「全部项目」');
  const row = board.getByRole('row').filter({ hasText: emp.name });
  await row.waitFor();
  await press(row);
  await until(async () => (await page.evaluate(() => location.hash)).includes(`/employees/${encodeURIComponent(emp.id)}`), '点排行的行没有进数字员工详情');
});
