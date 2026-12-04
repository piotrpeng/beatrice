// Team · 标阻塞写明等谁、等什么：D-425 详情的红条、「在等」与动态；D-426 改成受阻弹出「等谁 / 做什么」；
// D-428 收件箱里的「等你」通知。
// 团队空间和任务经控制面 /team/v1 对外接口准备，收尾经接口删空间（D-428 另删临时号）。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

let page;
const cleanups = [];

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function login(username = USER, password = PASSWORD) {
  const r = await api('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function newSpace(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

async function myName(token, space, userId) {
  const members = await api('GET', `/team/v1/spaces/${space.id}/members`, { token });
  const m = members.find((x) => x.user_id === userId);
  return m.display_name || m.username;
}

const mkIssue = (token, space, body = {}) =>
  api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title: accName('blocked'), ...body } });
const getIssue = (token, issue) => api('GET', `/team/v1/issues/${issue.id}`, { token });

before(async () => {
  ({ page } = await app());
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

const banner = () => page.locator('[data-blocked-on]');
const props = () => page.getByRole('region', { name: '属性', exact: true });

test(acc.case('D-425', '受阻任务写明等谁：标题下红条、属性区「在等」、动态都写出等谁做什么'), async () => {
  const me = await login();
  const space = await newSpace(me.token);
  const name = await myName(me.token, space, me.userId);
  const issue = await mkIssue(me.token, space, {
    status: 'blocked', unblock: { owner_type: 'member', owner_id: me.userId, ask: 'acc-提供密码' },
  });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const text = `等 ${name}：acc-提供密码`;
  await banner().getByText(text, { exact: true }).waitFor();
  await props().getByText('在等', { exact: true }).waitFor();
  await props().getByRole('button', { name: text }).waitFor();
  await page.locator('[data-activity="blocked_on"]').getByText(`${name} 标为受阻，等 ${name}：acc-提供密码`).waitFor();
});

test(acc.case('D-426', '改成受阻弹出「等谁 / 做什么」：跳过只改状态，点「未写明」补上，改回进行中后消失'), async () => {
  const me = await login();
  const space = await newSpace(me.token);
  const name = await myName(me.token, space, me.userId);
  const issue = await mkIssue(me.token, space, { status: 'in_progress' });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await props().waitFor();

  await press(props().getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('option', { name: '受阻', exact: true }));
  const dialog = page.getByRole('dialog', { name: `${issue.identifier} 受阻：在等谁？` });
  await dialog.waitFor();
  assert.ok(await dialog.getByRole('button', { name: '保存并通知', exact: true }).isDisabled(), '没填时「保存并通知」可以点');
  await press(dialog.getByRole('button', { name: '跳过', exact: true }));
  await until(async () => (await getIssue(me.token, issue)).status === 'blocked', '跳过后状态没改成受阻');
  assert.equal(await banner().count(), 0, '没写明时标题下不该有红条');

  await press(props().getByRole('button', { name: '未写明', exact: true }));
  await dialog.waitFor();
  await press(dialog.getByRole('button', { name: '等谁', exact: true }));
  await press(page.getByRole('option', { name: name, exact: true }));
  await dialog.getByRole('textbox', { name: '要他做什么', exact: true }).fill('acc-给密码');
  await press(dialog.getByRole('button', { name: '保存并通知', exact: true }));
  await banner().getByText(`等 ${name}：acc-给密码`, { exact: true }).waitFor();
  const saved = await getIssue(me.token, issue);
  assert.deepEqual([saved.unblock?.owner_id, saved.unblock?.ask], [me.userId, 'acc-给密码']);

  await press(props().getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('option', { name: '进行中', exact: true }));
  await banner().waitFor({ state: 'detached' });
  await props().getByText('在等', { exact: true }).waitFor({ state: 'detached' });
  assert.equal((await getIssue(me.token, issue)).unblock, null);
});

test(acc.case('D-428', '别人标受阻等我：收件箱一行写「等你：…」，点开是这个任务'), async () => {
  const me = await login();
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const other = await login(username, String(created.initial_password));
  const space = await newSpace(other.token);
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  const issue = await mkIssue(other.token, space, {
    status: 'blocked', unblock: { owner_type: 'member', owner_id: me.userId, ask: 'acc-批预算' },
  });

  await go(page, `#/team/${space.id}/inbox`);
  const rows = page.getByTestId('inbox-row');
  await until(async () => (await rows.count()) === 1, '收件箱里没有这个任务');
  assert.ok((await rows.first().innerText()).includes('等你：acc-批预算'), '这一行没写「等你：acc-批预算」');
  await press(rows.first());
  await page.getByText(issue.identifier, { exact: true }).first().waitFor();
  await banner().getByText(/acc-批预算/).waitFor();
});
