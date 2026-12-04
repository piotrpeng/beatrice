// D-811 收件箱打开评论通知时滚到那条评论、展开长评论并高亮。
// 团队空间、任务、评论经控制面对外接口准备；D-811 用临时号建空间拉我进去。收尾删掉团队空间和临时号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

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

async function createSpace(owner = me) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token: owner.token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token: owner.token }));
  return space;
}

const commentOn = (issue, content, { token = me.token, parentId } = {}) =>
  api('POST', `/team/v1/issues/${issue.id}/comments`, { token, body: { content, parent_id: parentId } });

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

/** 元素和窗口有交集（长评论可能比窗口还高） */
async function inViewport(locator) {
  const box = await locator.boundingBox();
  const height = await page.evaluate(() => window.innerHeight);
  return !!box && box.y < height && box.y + box.height > 0;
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

test(acc.case('D-811', '收件箱打开评论通知：任务详情滚到那条评论、长评论展开、高亮几秒后消失'), async () => {
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const other = await login(username, String(created.initial_password));
  const space = await createSpace(other);
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: other.token,
    body: { title: accName('inbox-issue'), assignee_type: 'member', assignee_id: me.userId },
  });
  for (let i = 0; i < 25; i++) await commentOn(issue, `acc 填充 ${i}`);
  const longText = Array.from({ length: 40 }, (_, i) => `acc 长评论第 ${i + 1} 行`).join('\n');
  const long = await commentOn(issue, longText, { token: other.token });

  await go(page, `#/team/${space.id}/inbox`);
  const rows = page.getByTestId('inbox-row');
  await until(async () => (await rows.count()) === 1, '收件箱里这个任务不是一行');
  await press(rows.first());
  const target = page.locator(`[data-comment-id="${long.id}"][data-highlighted]`);
  await target.waitFor({ timeout: 10_000 });
  assert.ok(await inViewport(target), '那条评论不在可视区里');
  assert.equal(await target.locator('[data-comment-preview]').count(), 0, '长评论还是两行预览');
  assert.ok((await target.innerText()).includes('acc 长评论第 40 行'), '长评论没有展开全文');
  await page.locator(`[data-comment-id="${long.id}"][data-highlighted]`).waitFor({ state: 'detached', timeout: 6_000 });
});
