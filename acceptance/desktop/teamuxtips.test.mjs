// Team · 交互细节对齐 Multica · 悬停提示（桌面）：D-1893 预览里「下一条」按钮的提示是 200ms 的提示框（带键帽），不是系统原生 title。
// D-1894（Solo 的提示仍是 500ms）在别的文件。D-2070 收件箱归档图标带键帽 E；D-2071 发送钮禁用时说出原因。
// 团队空间、任务、数字员工、对话经控制面 /team/v1 对外接口准备，收尾删。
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

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token), userId: String(r.user.id) };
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

const blur = () => page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());

async function chooseMode(name) {
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}

test(acc.case('D-1893', '任务列表里按空格打开预览，指针停在预览的「下一条」按钮上 → 0.4 秒内出现提示框（不是系统原生提示），里面有「下一条」和键帽「J」；这个按钮没有原生 title 属性'), async () => {
  const space = await createSpace();
  const first = await createIssue(space);
  await createIssue(space); // 要有第二条，「下一条」才点得动
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const row = page.locator(`[data-issue-id="${first.id}"]`);
  await row.waitFor();
  await blur();
  await row.hover();
  await page.keyboard.press('Space');
  const peek = page.getByRole('complementary', { name: '任务预览', exact: true });
  await peek.waitFor();
  const next = peek.getByRole('button', { name: '下一条', exact: true });
  await next.waitFor();
  assert.equal(await next.getAttribute('title'), null, '「下一条」按钮上还有原生 title 属性');

  const tip = page.locator('[data-radix-popper-content-wrapper]').filter({ hasText: '下一条' });
  assert.equal(await tip.count(), 0, '指针还没到按钮上，提示框就已经在了');
  await next.hover();
  await tip.first().waitFor({ state: 'visible', timeout: 400 }).catch(() => {
    throw new Error('指针停在「下一条」上 0.4 秒内没有出现提示框');
  });
  assert.ok(await page.locator('[role="tooltip"]').filter({ hasText: '下一条' }).count() > 0, '提示框不是 Radix tooltip（没有 role=tooltip）');
  assert.equal(await tip.first().locator('kbd').innerText(), 'J', '提示框里没有键帽「J」');
});

/** 另一名临时成员建空间、拉我进去，派给我一条任务并把它改成已完成：收件箱里这条通知的任务是完成状态。 */
async function inboxDoneIssue() {
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const other = await login(username, String(created.initial_password));
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token: other.token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token: other.token }));
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: other.token,
    body: { title: accName('inbox-issue'), assignee_type: 'member', assignee_id: me.userId },
  });
  await api('PATCH', `/team/v1/issues/${issue.id}`, { token: other.token, body: { status: 'done' } });
  return { space, issue };
}

async function login(username, password) {
  const r = await api('POST', '/auth/login', { token: null, body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

const inboxRows = () => page.getByTestId('inbox-row');

test(acc.case('D-2070', '收件箱选中一条任务已完成的通知，详情头的归档图标（「归档通知」）悬停 0.2 秒内出现提示，右边有键帽「E」；按 E → 这一行从收件箱消失，「已归档」里能看到它'), async () => {
  const { space } = await inboxDoneIssue();
  await go(page, `#/team/${space.id}/inbox`);
  await inboxRows().first().waitFor();
  await press(inboxRows().first());
  const archive = page.getByRole('button', { name: '归档通知', exact: true });
  await archive.waitFor();
  await archive.hover();
  const tip = page.locator('[data-radix-popper-content-wrapper]').filter({ hasText: '归档通知' });
  await tip.first().waitFor({ state: 'visible', timeout: 400 }).catch(() => {
    throw new Error('指针停在「归档通知」上 0.4 秒内没有出现提示框');
  });
  assert.equal(await tip.first().locator('kbd').innerText(), 'E', '提示框里没有键帽「E」');
  await page.keyboard.press('e');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="inbox-row"]').length === 0, null, { timeout: 15_000 });
  await press(page.getByRole('button', { name: '已归档', exact: true }));
  await inboxRows().first().waitFor();
});

test(acc.case('D-2071', '团队对话里一名 acc- 数字员工的对话，输入字后指针停在发送钮上不出提示；把这名员工归档后重新打开这个对话 → 发送钮是灰的，指针停上去提示「<员工名> 已归档，不能再接收消息。」'), async () => {
  const space = await api('POST', '/team/v1/spaces', { body: { name: accName('team'), slug: accName('team') } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title: accName('chat') } });
  const openChat = () => go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  await openChat();
  await page.locator(`[data-chat-id="${chat.id}"]`).waitFor();
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('acc-悬停');
  const send = page.locator('[data-chat-composer]').getByRole('button', { name: '发送', exact: true });
  await send.waitFor();
  await send.hover();
  await page.waitForTimeout(400);
  assert.equal(await page.locator('[role="tooltip"]').count(), 0, '能发送时发送钮不该出提示');

  await api('POST', `/team/v1/employees/${emp.id}/archive`);
  await go(page, `#/team/${space.id}/inbox`);
  await openChat();
  await page.locator(`[data-chat-id="${chat.id}"]`).waitFor();
  const sendBlocked = page.locator('[data-chat-composer]').getByRole('button', { name: '发送', exact: true });
  await sendBlocked.waitFor();
  assert.ok(await sendBlocked.isDisabled(), '员工归档后发送钮应是灰的');
  await sendBlocked.hover();
  const tip = page.locator('[role="tooltip"]').filter({ hasText: `${emp.name} 已归档，不能再接收消息。` });
  await tip.first().waitFor({ state: 'visible', timeout: 1000 }).catch(() => {
    throw new Error('发送钮禁用时悬停没有写出「已归档」的原因');
  });
});
