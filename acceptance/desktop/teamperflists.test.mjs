// Team · 性能 · 任务列表与收件箱（桌面）：D-1850 列表只画窗口内的行；D-1851 看板大列只画窗口内的卡片；D-1852 表格只画窗口内的行；
// D-1854 别处新建任务，列表里马上出现。
// D-1855 收件箱几十条通知只画窗口内的行；D-1856 收件箱来新通知，列表原位出现、别的行不重建；D-1857 收件箱连按下键，高亮和详情都停在目标行。
// D-1858 ~ D-1859 在清单里写明不走端到端。团队空间、任务经控制面对外接口准备；收尾删团队空间和临时号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const ISSUES = 70; // 比表格的虚拟化门槛（60）多，也比一组的首页（50）多
const NOTICES = 60;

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

async function createSpace(token = me?.token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

const createIssue = (space, body, token = me?.token) =>
  api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title: accName('issue'), ...body } });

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
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}

/** 虚拟化的视图把整组的顺序写在 data-peek-ids 上（逗号分隔的任务 id）；返回第一个带这个属性的容器 */
const windowed = () => page.locator('[data-peek-ids]').first();
const peekIds = async () => ((await windowed().getAttribute('data-peek-ids')) ?? '').split(',').filter(Boolean);

let shared;
/** 一个空间 70 条待办任务（并发建，免得几十次往返拖慢） */
async function bigSpace() {
  if (shared) return shared;
  const space = await createSpace();
  const issues = [];
  for (let from = 0; from < ISSUES; from += 10) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(10, ISSUES - from) }, (_, i) => createIssue(space, { title: `acc-任务 ${String(from + i).padStart(2, '0')}`, status: 'todo' })),
    );
    issues.push(...batch);
  }
  shared = { space, issues };
  return shared;
}

/** 读出容器里「第一次画出来的行数」与「容器记着的总数」，再滚到底，断言原来没画的行出现了 */
async function assertWindowed(rowSelector, scroller, label) {
  await windowed().waitFor();
  const ids = await peekIds();
  const drawn = await windowed().locator(rowSelector).count();
  assert.ok(ids.length > 30, `${label}：容器里只有 ${ids.length} 条，造数不够`);
  assert.ok(drawn >= 10, `${label}：只画出 ${drawn} 行，视野里应该有一屏`);
  assert.ok(drawn < ids.length, `${label}：${ids.length} 条全画出来了（${drawn} 行），没有窗口化`);
  await until(async () => {
    await scroller().evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    const all = await peekIds();
    return (await page.locator(`[data-issue-id="${all[all.length - 1]}"]`).count()) > 0;
  }, `${label}：滚到底后最后一条没有画出来`);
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

test(acc.case('D-1850', '任务列表一组几十条待办只画窗口内的行，滚到底后最后一条出现'), async () => {
  const { space } = await bigSpace();
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  await assertWindowed('[data-issue-id]', () => page.getByTestId('issues-body'), '列表');
});

test(acc.case('D-1851', '看板「待办」列几十张卡片只画窗口内的卡片，滚到列底后最后一张出现'), async () => {
  const { space } = await bigSpace();
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  await assertWindowed('[data-issue-id]', () => page.locator('[data-peek-column][data-peek-ids]').first(), '看板');
});

test(acc.case('D-1852', '任务表格 70 行只画窗口内的行，滚到底后最后一行出现'), async () => {
  const { space } = await bigSpace();
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('表格');
  await assertWindowed('tr[data-issue-id]', () => page.getByTestId('issues-body'), '表格');
});

test(acc.case('D-1854', '列表开着，经接口新建一条任务：列表里 5 秒内出现，不用刷新'), async () => {
  const space = await createSpace();
  await createIssue(space, { title: 'acc-已有', status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  await page.getByText('acc-已有').waitFor();
  const title = accName('新建');
  await createIssue(space, { title, status: 'todo' });
  await page.getByText(title).waitFor({ timeout: 5_000 });
});

/** 临时号在共同空间里连着指派 NOTICES 条任务给我：每条是收件箱里的一行 */
let inbox;
async function noticeSpace() {
  if (inbox) return inbox;
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const other = await login(username, String(created.initial_password));
  const space = await createSpace(other.token);
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  const assign = (title) => createIssue(space, { title, assignee_type: 'member', assignee_id: me.userId }, other.token);
  for (let n = 0; n < NOTICES; n += 1) await assign(`acc-通知 ${String(n).padStart(2, '0')}`);
  inbox = { space, assign };
  return inbox;
}

const rows = () => page.getByTestId('inbox-row');

test(acc.case('D-1855', '收件箱有 60 条通知时只画窗口内的行，滚到底后最早的一条出现'), async () => {
  const { space } = await noticeSpace();
  const firstPage = await api('GET', `/team/v1/spaces/${space.id}/inbox`);
  assert.equal(firstPage.items.length, 50, '首屏只应读取 50 个通知组');
  assert.ok(firstPage.has_more && firstPage.next_cursor, '首屏没有下一页游标');
  await go(page, `#/team/${space.id}/inbox`);
  await rows().first().waitFor();
  const drawn = await rows().count();
  assert.ok(drawn >= 10, `只画出 ${drawn} 行`);
  assert.ok(drawn < NOTICES, `${NOTICES} 条通知全画出来了（${drawn} 行）`);
  assert.equal(await page.getByText('acc-通知 00').count(), 0, '最早的一条不该在窗口里');
  await until(async () => {
    await rows().first().evaluate((el) => {
      let node = el.parentElement;
      while (node && node.scrollHeight <= node.clientHeight) node = node.parentElement;
      if (node) node.scrollTop = node.scrollHeight;
    });
    return (await page.getByText('acc-通知 00').count()) > 0;
  }, '滚到底后最早的一条通知没有画出来');
});

test(acc.case('D-1856', '收件箱开着，别人又指派一条给我：5 秒内出现在列表里，别的行不被重建'), async () => {
  const { space, assign } = await noticeSpace();
  await go(page, `#/team/${space.id}/inbox`);
  await rows().nth(1).waitFor();
  await rows().nth(1).evaluate((el) => {
    el.dataset.accMark = '1';
  });
  const title = accName('新通知');
  await assign(title);
  await until(async () => (await page.getByText(title).count()) > 0, '新通知 5 秒内没出现', 5_000);
  assert.equal(await page.locator('[data-testid="inbox-row"][data-acc-mark="1"]').count(), 1, '原来的行被重建了');
});

test(acc.case('D-1857', '收件箱点第一行后连按 5 次下键：高亮停在第 6 行，右侧详情也是第 6 行那条任务'), async () => {
  const { space } = await noticeSpace();
  await go(page, `#/team/${space.id}/inbox`);
  await rows().nth(5).waitFor();
  await press(rows().first());
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await rows().first().focus(); // 详情载入可能拿走焦点，按键要落在列表里
  for (let i = 0; i < 5; i += 1) await page.keyboard.press('ArrowDown');
  const target = rows().nth(5);
  await until(async () => (await target.getAttribute('aria-current')) === 'true', '高亮没有停在第 6 行');
  const text = await target.innerText();
  await until(async () => text.includes(await page.getByRole('textbox', { name: '标题', exact: true }).inputValue()), '右侧详情不是第 6 行那条任务');
});
