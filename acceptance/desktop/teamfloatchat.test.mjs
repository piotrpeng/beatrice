// Team · 浮动对话冷开（桌面）：D-2066。参考 Multica #9737。
// 团队空间经控制面对外接口准备；收尾删团队空间。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, openTeamQuickChat, PASSWORD, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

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

test(acc.case('D-2066', '重新打开桌面后第一次进 acc- 团队空间的收件箱，直接点「问 Kwork」 → 浮动面板立即可最小化，列表回来后可开始新对话'), async () => {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  const employee = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('float-employee'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: employee.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: employee.username });
  });
  await go(page, `#/team/${space.id}/inbox`);
  // 刷新会清掉内存里的查询缓存，等同于冷开
  await page.reload();
  await openTeamQuickChat(page);
  const panel = page.locator('[data-floating-chat="panel"], [data-floating-chat="drawer"]');
  await seen(panel.getByRole('button', { name: '最小化', exact: true }), '浮动面板的最小化按钮没有立刻出现', 1_500);
  await seen(panel.getByRole('button', { name: '新对话' }).first(), '数据加载后浮动面板头部没有「新对话」');
});
