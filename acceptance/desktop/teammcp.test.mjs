// Team · MCP：D-870 设置里的空间 MCP 库（添加、只写不回读的替换配置、重命名、删除）。
// 三个来源在「能力 → MCP」里是一个列表。
// 团队空间、数字员工经控制面对外接口准备；建出来的数字员工收尾时连 AI 账号一起删。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

let page;
const cleanups = [];
const aiUsers = [];

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok && !json.error, result: json.result, body: json };
}

async function must(method, path, opts) {
  const r = await api(method, path, opts);
  if (!r.ok) throw new Error(`${method} ${path} 失败: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.result;
}

async function login() {
  const r = await must('POST', '/auth/login', { body: { username: USER, password: PASSWORD } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace(token) {
  const name = accName('team');
  const space = await must('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => must('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

before(async () => {
  ({ page } = await app());
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  for (const username of aiUsers) {
    try {
      await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: username });
    } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

async function waitFor(pred, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

test(acc.case('D-870', '设置里的空间 MCP 库：添加、替换配置从空白开始、重命名、删除'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const name = accName('mcp');
  const secret = accName('token');
  const library = () => must('GET', `/team/v1/spaces/${space.id}/mcp-servers`, { token: me.token });

  await go(page, `#/settings?space=${space.id}&team=mcp`);
  await press(page.getByRole('button', { name: '添加 MCP Server', exact: true }));
  const add = page.getByRole('dialog', { name: '添加 MCP Server' });
  await add.getByLabel('名称', { exact: true }).fill(name);
  await add.getByLabel('启动命令', { exact: true }).fill('npx');
  await press(add.getByRole('button', { name: '添加环境变量', exact: true }));
  await add.getByLabel('变量名', { exact: true }).fill('TOKEN');
  await add.getByLabel('值', { exact: true }).fill(secret);
  await press(add.getByRole('button', { name: '添加', exact: true }));
  const row = page.getByRole('listitem').filter({ hasText: name });
  await seen(row.getByText('STDIO', { exact: true }), '库列表里没有这一行或连接方式不是 STDIO');
  await seen(row.getByText('未分配给任何数字员工', { exact: true }), '没写「未分配给任何数字员工」');
  const saved = await library();
  assert.deepEqual(saved.map((s) => [s.name, s.transport]), [[name, 'stdio']], '服务端库里没有它');
  assert.ok(!JSON.stringify(saved).includes(secret), '库列表读到了环境变量的值');

  await press(row.getByRole('button', { name: `替换配置 ${name}`, exact: true }));
  const replace = page.getByRole('dialog', { name: `替换 ${name} 的配置` });
  await replace.waitFor();
  assert.equal(await replace.getByLabel('名称', { exact: true }).count(), 0, '替换配置的弹窗里还有名称框');
  assert.equal(await replace.getByLabel('启动命令', { exact: true }).inputValue(), '', '替换配置没有从空白开始');
  await press(replace.getByRole('button', { name: /^Streamable HTTP/ }));
  await replace.getByLabel('服务地址', { exact: true }).fill('https://example.invalid/mcp');
  await press(replace.getByRole('button', { name: '替换配置', exact: true }));
  await seen(row.getByText('Streamable HTTP', { exact: true }), '替换后这一行不是 Streamable HTTP');

  const renamed = accName('mcp');
  await press(row.getByRole('button', { name: `重命名 ${name}`, exact: true }));
  await page.getByRole('textbox', { name: '重命名', exact: true }).fill(renamed);
  await press(page.getByRole('button', { name: '保存名称', exact: true }));
  const renamedRow = page.getByRole('listitem').filter({ hasText: renamed });
  await seen(renamedRow, '改名后列表里没有新名字');
  await waitFor(async () => (await library())[0]?.name === renamed, '服务端名称没改');

  await press(renamedRow.getByRole('button', { name: `删除 ${renamed}`, exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await waitFor(async () => (await renamedRow.count()) === 0, '删除后这一行还在');
  assert.deepEqual(await library(), [], '服务端库里还有它');
});
