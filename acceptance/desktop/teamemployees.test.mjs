// Team · 数字员工：D-207 手动新建 + 登记 SSH 主机；D-209 Access 指定成员；D-210 转交所有者。
// D-333 新建时头像不预设、选好才能建，勾 Skills；D-334 详情标题区和属性栏。
// D-345 归档横幅与「恢复」、已归档列表；D-347 未保存确认框 Ctrl+Enter 是继续编辑。
// D-690「工作」页签。
// D-600 停一次运行、停止全部运行。
// D-1526 头像上传先裁剪；D-1982 头像弹层悬停预览、点击选中、看大图；D-1527 选 Skill 的两处列表可搜索。
// D-1675 新建时「指令」是富文本编辑器、Markdown 原样存。
// D-2002 新建页面包屑「数字员工」点得动、「创建」按钮与快捷对话入口不重叠；D-2005 详情页签分「能力」「设置」两组、Skill / MCP 各是一个列表。
// 团队空间、临时账号经控制面对外接口准备；建出来的数字员工收尾时连 AI 账号一起删。
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, pickOption, press, quickChatEntry, seen, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
const cleanups = [];
const aiUsers = [];

// 新建时头像不预设：还没选才点弹层里的第一张
async function ensureAvatar() {
  const trigger = page.getByRole('button', { name: '更换头像', exact: true });
  if (await trigger.locator('[data-avatar]').count()) return;
  await press(trigger);
  await press(page.locator('[data-avatar-popover] [role="tabpanel"] button').first());
}

const TARGET = { host: 'kwork-sshd-lab', user: 'sshtest', password: 'sshtest123' };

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

async function login(username, password) {
  const r = await must('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id), nodeUrl: String(r.node.url) };
}

async function tmpAccount() {
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  return { username, ...(await login(username, String(created.initial_password))) };
}

async function createSpace(token) {
  const name = accName('team');
  const space = await must('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => must('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

async function addMember(token, spaceId, userId) {
  await must('POST', `/team/v1/spaces/${spaceId}/members`, { token, body: { user_id: userId, role: 'member' } });
}

/** 经接口建一个数字员工（D-209、D-210 的前置），记下 AI 账号收尾删。 */
async function createEmployee(token, spaceId, body = {}) {
  const emp = await must('POST', `/team/v1/spaces/${spaceId}/employees`, {
    token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, ...body },
  });
  aiUsers.push(emp.username);
  return emp;
}

before(async () => {
  ({ page } = await app());
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  // 团队空间删掉后再删数字员工的 AI 账号和它在节点上的数据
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

const heading = () => page.locator('header h1');
const hash = () => page.evaluate(() => location.hash);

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

async function openEmployees(space) {
  await go(page, `#/team/${space.id}/employees`);
  await page.getByRole('button', { name: '新建数字员工', exact: true }).waitFor();
}

async function openDetail(space, emp) {
  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  await page.getByRole('tab', { name: '概览', exact: true }).waitFor();
}

/** 列表「我的」范围里的数字员工名称。 */
async function mineNames() {
  await press(page.getByRole('tab', { name: /^我的/ }));
  await page.waitForTimeout(500);
  return page.getByRole('row').allInnerTexts();
}

async function employeeIdFromHash(space) {
  const h = await waitFor(async () => {
    const value = await hash();
    return value.startsWith(`#/team/${space.id}/employees/`) ? value : null;
  }, '创建后没有进到详情页');
  return decodeURIComponent(h.split('/').pop());
}

test(acc.case('D-207', '手动新建数字员工，并在它的配置页登记 SSH 主机'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('emp');
  const hostId = accName('sshhost');

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  await page.getByLabel('名称', { exact: true }).fill(name);
  await press(page.getByRole('radio', { name: 'Claude Code', exact: true }));
  await ensureAvatar();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  await waitFor(async () => (await heading().innerText()).includes(name), '详情页标题不是新建的名称');

  await openEmployees(space);
  assert.ok((await mineNames()).some((t) => t.includes(name)), '列表「我的」里没有刚建的数字员工');

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '设置', exact: true }));
  await press(page.getByRole('tab', { name: 'SSH 主机', exact: true }));
  await press(page.getByRole('button', { name: '添加', exact: true }));
  await page.getByLabel('别名', { exact: true }).fill(hostId);
  await page.getByLabel('主机名', { exact: true }).fill(TARGET.host);
  await page.getByLabel('用户', { exact: true }).fill(TARGET.user);
  await press(page.getByRole('button', { name: '密码', exact: true }));
  await page.locator('input[type="password"]').fill(TARGET.password);
  await press(page.getByRole('button', { name: '添加机器', exact: true }));
  await page.getByText(hostId, { exact: true }).waitFor({ timeout: 60_000 });

  const hosts = await must('GET', `/team/v1/employees/${id}/ssh-hosts`, { token: me.token });
  assert.ok(hosts.hosts.some((h) => h.id === hostId), '数字员工的主机清单里没有刚登记的主机');
  const mine = await fetch(`${me.nodeUrl}/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${me.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ssh_host_list', params: {} }),
  }).then((r) => r.json());
  assert.ok(!(mine.result?.hosts ?? []).some((h) => h.id === hostId), '主机落进了我自己的远程主机列表');
  await must('DELETE', `/team/v1/employees/${id}/ssh-hosts/${encodeURIComponent(hostId)}`, { token: me.token });
});

test(acc.case('D-2002', '新建页面包屑「数字员工」点得动，「创建」按钮与快捷对话入口不重叠'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const create = page.getByRole('button', { name: '创建', exact: true });
  const quickChat = quickChatEntry(page);
  await seen(quickChat, '新建页没有快捷对话入口');
  const [a, b] = [await create.boundingBox(), await quickChat.boundingBox()];
  const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  assert.ok(!overlap, `「创建」与快捷对话入口重叠：创建 ${JSON.stringify(a)}，快捷对话 ${JSON.stringify(b)}`);
  // 标题行是窗口拖拽区：面包屑不挖 no-drag，真点下去会被当成拖窗口吞掉（CDP 点击绕过系统命中测试，只能看它和上层到标题行之间的区域标记）
  const header = page.locator('header').filter({ has: page.locator('h1') }).filter({ hasText: '新建数字员工' });
  await seen(header, '新建页标题行不是「数字员工 › 新建数字员工」');
  const back = header.getByRole('button', { name: '数字员工', exact: true });
  const region = await back.evaluate((el) => {
    for (let n = el; n && n.tagName !== 'HEADER'; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if ((cs.getPropertyValue('-webkit-app-region') || cs.getPropertyValue('app-region')) === 'no-drag') return 'no-drag';
    }
    return 'drag';
  });
  assert.equal(region, 'no-drag', '面包屑「数字员工」落在窗口拖拽区里，点了没反应');
  await press(back);
  await waitFor(async () => (await hash()).endsWith(`/team/${space.id}/employees`), '点面包屑「数字员工」没回到数字员工列表');
});

test(acc.case('D-209', 'Access 设为指定成员后，名单里的成员能看到并调用'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const listed = await tmpAccount();
  const other = await tmpAccount();
  await addMember(me.token, space.id, listed.userId);
  await addMember(me.token, space.id, other.userId);
  const emp = await createEmployee(me.token, space.id);
  assert.equal((await api('GET', `/team/v1/employees/${emp.id}`, { token: listed.token })).status, 404);

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '设置', exact: true }));
  await press(page.getByRole('tab', { name: '谁能用', exact: true }));
  await press(page.getByRole('radio', { name: '指定成员', exact: true }));
  const field = page.getByRole('button', { name: '指定成员', exact: true });
  assert.equal((await field.innerText()).trim(), '选择成员', '没选人时框里不是「选择成员」');
  await press(field);
  const list = page.getByRole('listbox', { name: '指定成员' });
  await list.locator('xpath=..').getByPlaceholder('搜索…', { exact: true }).waitFor();
  const row = list.locator(`[role="option"][data-value="${listed.userId}"]`);
  await row.locator('[data-avatar]').waitFor();
  await press(row);
  await page.keyboard.press('Escape');
  await list.waitFor({ state: 'detached' });
  await field.locator('[data-avatar]').waitFor();

  const seen = await waitFor(async () => {
    const r = await api('GET', `/team/v1/employees/${emp.id}`, { token: listed.token });
    return r.ok ? r.result : null;
  }, '名单里的成员停手后还是看不到它（设置页没有自动存）', 15_000);
  assert.equal(seen.can_invoke, true, '名单里的成员不能调用它');
  assert.equal((await api('GET', `/team/v1/employees/${emp.id}`, { token: other.token })).status, 404, '没被勾选的成员也看得到它');
});

test(acc.case('D-210', '转交所有者只改所有者'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const next = await tmpAccount();
  await addMember(me.token, space.id, next.userId);
  const emp = await createEmployee(me.token, space.id, { custom_env: { GITLAB_TOKEN: 'acc-token' } });

  await openDetail(space, emp);
  await press(page.getByRole('button', { name: '更多操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '转交所有者', exact: true }));
  const dialog = page.getByRole('dialog');
  await pickOption(dialog.getByLabel('新所有者', { exact: true }), { value: next.userId });
  await press(dialog.getByRole('button', { name: '确认转交', exact: true }));
  await page.getByRole('region', { name: '属性', exact: true }).getByText(next.username, { exact: true }).waitFor();

  await openEmployees(space);
  assert.ok(!(await mineNames()).some((t) => t.includes(emp.name)), '转交后「我的」里还有它');
  const moved = await must('GET', `/team/v1/employees/${emp.id}`, { token: next.token });
  assert.equal(moved.owner_id, next.userId);
  assert.equal(moved.custom_env_count, 1, '转交后环境变量个数变了');
});

test(acc.case('D-333', '新建时头像不预设：没选头像时创建按不了并写明「选好头像后才能创建」；选一张后建出来的头像就是它，Skills 能直接勾'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const skill = await must('POST', `/team/v1/spaces/${space.id}/skills`, { token: me.token, body: { name: accName('skill'), content: '# acc' } });
  const name = accName('emp');

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const trigger = page.getByRole('button', { name: '更换头像', exact: true });
  await trigger.waitFor();
  assert.equal(await trigger.locator('[data-avatar]').count(), 0, '新建时头像已经预设好了');
  await page.getByLabel('名称', { exact: true }).fill(name);
  await seen(page.getByText('选好头像后才能创建', { exact: true }), '没选头像时没有写原因');
  assert.equal(await page.getByRole('button', { name: '创建', exact: true }).isDisabled(), true, '没选头像也能点创建');
  await press(trigger);
  const pop = page.locator('[data-avatar-popover]');
  await seen(pop.locator('[data-avatar-preview]').getByText('还没选头像', { exact: true }), '头像弹层里没有写还没选');
  await press(pop.locator('[role="tabpanel"] button').first());
  const preset = await trigger.locator('[data-avatar-preset]').getAttribute('data-avatar-preset');
  assert.ok(preset, '选了一张后头像没有换成它');
  assert.equal(await page.getByRole('button', { name: '创建', exact: true }).isDisabled(), false, '选好头像后创建还是按不了');
  await page.getByRole('group', { name: 'Skills', exact: true }).getByRole('switch', { name: new RegExp(skill.name) }).check();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.equal(emp.avatar, `preset:${preset}`, '建好后的头像不是选中的那张');
  assert.deepEqual(emp.skills.map((s) => s.id), [skill.id], '建好后没有挂上勾选的 skill');

  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await press(page.getByRole('tab', { name: 'Skill', exact: true }));
  await seen(page.getByRole('region', { name: 'Skill', exact: true }).getByText(skill.name, { exact: true }), '详情 Skills 页签没有这个 skill');
});

test(acc.case('D-334', '详情标题区只有名字、状态、描述；模型、所有者、谁能用、近 7 天、工号在属性栏，带 › 的行点了去对应页签'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);

  await openDetail(space, emp);
  const head = page.locator('header', { has: page.getByRole('heading', { name: emp.name, level: 2 }) });
  await seen(head.getByText('空闲', { exact: true }), '名字旁没有「空闲」');
  await seen(head.getByRole('button', { name: '分配任务', exact: true }), '「分配任务」不在标题区');
  for (const text of [`Claude Code · ${TEAM_MODEL}`, `所有者：${emp.owner_name}`]) {
    assert.equal(await head.getByText(text, { exact: true }).count(), 0, `标题区还有「${text}」`);
  }
  assert.equal(await head.getByText(/^更新于 /).count(), 0, '标题区还有更新时间');

  const props = page.getByRole('region', { name: '属性', exact: true });
  await seen(props.getByText(`Claude Code · ${TEAM_MODEL}`, { exact: true }), '属性栏没有「Claude Code · 模型」');
  const text = await props.innerText();
  const order = ['状态', '所有者', '模型', '思考强度', '谁能用', '近 7 天', '创建时间', '全部设置'].map((l) => text.indexOf(l));
  assert.ok(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])), `属性栏的行不对：${text}`);
  for (const old of ['引擎', '并发上限', '记忆', 'SSH 工具', '文档工具', '允许管理员工']) {
    assert.ok(!text.includes(old), `属性栏还有「${old}」一行`);
  }
  await seen(props.getByText(emp.owner_name, { exact: true }), '属性栏「所有者」不是我');
  await seen(props.getByText('0 次', { exact: true }), '「近 7 天」没写「0 次」');
  await seen(props.getByText(`· 工号 ${emp.number}`, { exact: true }), '创建时间后面没有工号');

  const caps = page.getByRole('region', { name: '能力', exact: true });
  await seen(caps.getByText('未挂', { exact: true }), '「能力」里 Skills 没写「未挂」');
  const tools = [['memory_enabled', '记忆'], ['ssh_enabled', 'SSH'], ['docs_enabled', '文档'], ['allow_manage_employees', '管理员工']]
    .filter(([k]) => emp[k]).map(([, l]) => l).join(' · ') || '无';
  await seen(caps.getByText(tools, { exact: true }), `「能力」里工具没写「${tools}」`);

  const selected = (name) => page.getByRole('tab', { name, exact: true }).getAttribute('aria-selected');
  await press(props.getByRole('button', { name: `Claude Code · ${TEAM_MODEL}` }));
  assert.equal(await selected('常规'), 'true', '点「模型」没到「设置 → 常规」');
  await press(caps.getByRole('button', { name: tools, exact: true }));
  assert.equal(await selected('工具'), 'true', '点「工具」没到「能力 → 工具」');
  await press(props.getByRole('button', { name: '全部设置', exact: true }));
  assert.equal(await selected('常规'), 'true', '点「全部设置」没到「设置 → 常规」');
  await press(props.getByRole('button', { name: '仅自己' }));
  assert.equal(await selected('谁能用'), 'true', '点「谁能用」没到「设置 → 谁能用」');
  await seen(page.getByRole('heading', { name: '谁能用', exact: true }), '「设置 → 谁能用」页里那一组不叫「谁能用」');
  assert.equal(await page.getByText('Access', { exact: true }).count(), 0, '页面上还有英文「Access」');
});

test(acc.case('D-347', '指令改了没保存就离开，确认框按 Ctrl+Enter 是「继续编辑」'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id, { instructions: 'acc 原文' });

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  const box = page.getByRole('textbox', { name: '指令', exact: true });
  await box.fill('acc 改过');
  await press(page.getByRole('tab', { name: '概览', exact: true }));
  const dialog = page.getByRole('alertdialog');
  await seen(dialog.getByRole('button', { name: '继续编辑', exact: true }), '没有弹出未保存确认框');
  await page.keyboard.press('Control+Enter');
  await waitFor(async () => (await dialog.count()) === 0, '按 Ctrl+Enter 后确认框没关');
  assert.equal(await page.getByRole('tab', { name: '指令', exact: true }).getAttribute('aria-selected'), 'true', 'Ctrl+Enter 后离开了指令页');
  assert.equal(await box.inputValue(), 'acc 改过', 'Ctrl+Enter 后改的内容没了');
  await press(page.getByRole('tab', { name: '概览', exact: true }));
  await press(dialog.getByRole('button', { name: '放弃修改', exact: true }));
  await waitFor(
    async () => (await page.getByRole('tab', { name: '概览', exact: true }).getAttribute('aria-selected')) === 'true',
    '点「放弃修改」后没有切到概览',
  );
});

test(acc.case('D-345', '归档的数字员工：列表工作负载写「—」、页头个数跟页签走；详情有归档横幅，点「恢复」就恢复'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  await must('POST', `/team/v1/employees/${emp.id}/archive`, { token: me.token });

  await openEmployees(space);
  await press(page.getByRole('tab', { name: /^已归档/ }));
  const row = page.getByRole('row').filter({ hasText: emp.name });
  await seen(row.getByText('—', { exact: true }), '已归档这一行的工作负载不是「—」');
  assert.equal(await row.getByText('空闲', { exact: true }).count(), 0, '已归档这一行还写「空闲」');
  await seen(page.getByText('1 个', { exact: true }), '「已归档」页签下页头个数不是 1 个');
  await press(page.getByRole('tab', { name: /^全部/ }));
  await seen(page.getByText('0 个', { exact: true }), '「全部」页签下页头个数没跟着变成 0 个');

  await openDetail(space, emp);
  await seen(page.getByText('已归档：不能被分配或 @，历史记录保留。', { exact: true }), '详情没有归档横幅');
  await press(page.getByRole('button', { name: '恢复', exact: true }));
  await waitFor(async () => !(await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token })).archived_at, '点「恢复」后服务端还是归档');
  await seen(page.getByRole('button', { name: '分配任务', exact: true }), '恢复后没有「分配任务」');
  assert.equal(await page.getByText('已归档：不能被分配或 @，历史记录保留。', { exact: true }).count(), 0, '恢复后横幅还在');
});

test(acc.case('D-2005', '详情顶部页签是概览 / 工作 / 能力 / 工位 / 设置，能力和设置各有左侧小导航，Skill / MCP 各是一个列表、不带说明'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);

  await openDetail(space, emp);
  const top = page.locator('nav[role="tablist"]', { has: page.getByRole('tab', { name: '概览', exact: true }) });
  const sub = page.locator('nav[role="tablist"][aria-orientation="vertical"]');
  const names = async (loc) => (await loc.getByRole('tab').allInnerTexts()).map((t) => t.trim());
  assert.deepEqual(await names(top), ['概览', '工作', '能力', '工位', '设置'], '顶部页签不对');

  await press(top.getByRole('tab', { name: '能力', exact: true }));
  assert.deepEqual(await names(sub), ['指令', 'Skill', 'MCP', '工具'], '「能力」的小导航不对');
  assert.equal(await sub.getByRole('tab', { name: '指令', exact: true }).getAttribute('aria-selected'), 'true', '点「能力」没有停在「指令」');

  await press(sub.getByRole('tab', { name: 'Skill', exact: true }));
  await seen(page.getByRole('region', { name: 'Skill', exact: true }), '没有「Skill」列表');
  assert.equal(await page.getByRole('region', { name: /团队空间 Skill|工位自带/ }).count(), 0, 'Skill 页还分成了几块');
  assert.equal(await page.getByText(/暂时不用可以停用|工位里本来就有的 Skill|改动从下一次运行生效/).count(), 0, 'Skill 页上还有说明');

  await press(sub.getByRole('tab', { name: 'MCP', exact: true }));
  await seen(page.getByRole('region', { name: 'MCP', exact: true }), '没有「MCP」列表');
  assert.equal(await page.getByRole('region', { name: /MCP Server|工位自带/ }).count(), 0, 'MCP 页还分成了几块');
  assert.equal(await page.getByText(/可能含令牌|分配给它后可以单独停用|只读；和上面同名/).count(), 0, 'MCP 页上还有说明');
  assert.equal(await page.getByRole('region', { name: 'MCP', exact: true }).getByRole('button', { name: '更多操作', exact: true }).count(), 0,
    'MCP 页上还有「⋯」整段 JSON 入口');

  await press(top.getByRole('tab', { name: '设置', exact: true }));
  assert.deepEqual(await names(sub), ['常规', '谁能用', '环境变量', 'SSH 主机', '改动记录'], '「设置」的小导航不对');
  assert.equal(await sub.getByRole('tab', { name: '常规', exact: true }).getAttribute('aria-selected'), 'true', '点「设置」没有停在「常规」');
  await page.getByLabel('名称', { exact: true }).waitFor();
  for (const name of ['记忆', 'SSH 工具', '文档工具', '允许管理员工']) {
    assert.equal(await page.getByRole('switch', { name, exact: true }).count(), 0, `「常规」里还有「${name}」开关`);
  }
  assert.equal(await page.getByRole('radio', { name: '整个团队空间', exact: true }).count(), 0, '「常规」里还有「谁能用」');

  await press(top.getByRole('tab', { name: '能力', exact: true }));
  await press(sub.getByRole('tab', { name: '工具', exact: true }));
  for (const name of ['记忆', 'SSH 工具', '文档工具', '允许管理员工']) {
    await seen(page.getByRole('switch', { name, exact: true }), `「能力 → 工具」里没有「${name}」开关`);
  }
});

test(acc.case('D-690', '员工详情「工作」页签列出派给它的任务，只有列表视图'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const mine = await must('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: me.token, body: { title: accName('work'), status: 'backlog', assignee_type: 'employee', assignee_id: emp.id, suppress_run: true },
  });
  const other = await must('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('other'), status: 'backlog' } });

  await openDetail(space, emp);
  const tabs = (await page.getByRole('tab').allInnerTexts()).map((t) => t.trim());
  assert.equal(tabs[tabs.indexOf('概览') + 1], '工作', `「概览」后面不是「工作」，实际：${tabs.join(' / ')}`);
  await press(page.getByRole('tab', { name: '工作', exact: true }));
  await seen(page.getByText(mine.title, { exact: true }), '「已分配」里没有派给它的任务', 15_000);
  assert.equal(await page.getByText(other.title, { exact: true }).count(), 0, '「已分配」里出现了没派给它的任务');
  assert.equal(await page.getByRole('button', { name: /^视图：/ }).count(), 0, '「工作」里还有视图下拉');
  await press(page.getByRole('tab', { name: '已创建', exact: true }));
  await seen(page.getByText('没有已创建的任务', { exact: true }), '「已创建」空的时候没写「没有已创建的任务」', 15_000);
});

test(acc.case('D-600', '员工概览「进行中」每行能停一次运行，「⋯」里「停止全部运行」确认后把剩下的都停掉'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  // 并发 1：第一条在跑（sleep），第二条排在后面
  const emp = await createEmployee(me.token, space.id, {
    access: 'space', max_concurrent: 1, instructions: '收到任务后先在 shell 里执行 sleep 600，然后只回复 OK。',
  });
  const issues = [];
  for (let i = 0; i < 2; i += 1) {
    issues.push(await must('POST', `/team/v1/spaces/${space.id}/issues`, {
      token: me.token, body: { title: accName('issue'), status: 'todo', assignee_type: 'employee', assignee_id: emp.id },
    }));
  }
  const activeRuns = async () => (await must('GET', `/team/v1/spaces/${space.id}/runs?employee_id=${emp.id}&status=active`, { token: me.token }));
  await waitFor(async () => (await activeRuns()).length === 2, '两条运行没有都进入进行中', 60_000);

  await openDetail(space, emp);
  const now = page.getByRole('region', { name: '进行中', exact: true });
  const stops = now.getByRole('button', { name: '停止运行', exact: true });
  await waitFor(async () => (await stops.count()) === 2, '「进行中」两行没有各带一个「停止运行」按钮');
  assert.equal(await page.getByRole('region', { name: '最近完成', exact: true }).getByRole('button', { name: '停止运行' }).count(), 0,
    '「最近完成」里不该有停止按钮');
  // 排队的那条排在最后；停掉它，执行记录不弹
  await press(stops.last());
  await waitFor(async () => (await stops.count()) === 1, '停掉一条后「进行中」没有少一行');
  assert.equal(await page.getByRole('dialog', { name: /执行记录/ }).count(), 0, '点停止却打开了执行记录');

  await press(page.locator('header').getByRole('button', { name: '更多操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '停止全部运行', exact: true }));
  const confirmBox = page.getByRole('alertdialog');
  await seen(confirmBox.getByText(/将停止 1 个进行中的运行。/), '确认框没写停几个进行中的运行');
  await press(confirmBox.getByRole('button', { name: '停止全部运行', exact: true }));
  await seen(now.getByText('现在没有在跑的工作。', { exact: true }), '停止全部运行后「进行中」没有清空', 30_000);
  assert.deepEqual(await activeRuns(), [], '服务端还有进行中的运行');
  for (const issue of issues) {
    const runs = await must('GET', `/team/v1/issues/${issue.id}/runs`, { token: me.token });
    assert.ok(runs.length && runs.every((r) => r.status === 'cancelled'), `${issue.identifier} 的运行没有都停掉：${runs.map((r) => r.status)}`);
  }
  // 没有进行中的运行了，菜单里不再有这一项
  await press(page.locator('header').getByRole('button', { name: '更多操作', exact: true }));
  const items = (await page.getByRole('menu').getByRole('menuitem').allInnerTexts()).map((s) => s.trim());
  assert.ok(!items.includes('停止全部运行'), `没有运行了菜单里还有「停止全部运行」：${items.join(' / ')}`);
  await page.keyboard.press('Escape');
});

test(acc.case('D-1304', '新建页左栏有三个示例，点示例直接起草；起草中点「停止」，这一轮被放弃、话回到输入框'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const group = page.getByRole('group', { name: '试试这些示例' });
  for (const text of ['审查前端 Pull Request', '研究竞品并整理结论', '帮助团队规划和撰写项目']) {
    await seen(group.getByRole('button', { name: text, exact: true }), `示例里没有「${text}」`);
  }

  await press(group.getByRole('button', { name: '审查前端 Pull Request', exact: true }));
  await seen(page.getByText(/已等待 \d+ 秒|正在更新草稿/), '起草中没有等待提示');
  await press(page.getByRole('button', { name: '停止', exact: true }));
  const idea = page.getByRole('complementary', { name: '继续和 AI 调整' }).getByLabel('对 AI 说', { exact: true });
  await waitFor(async () => (await idea.inputValue()) === '审查前端 Pull Request', '停止后话没有回到输入框');
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), '', '停止后右栏名称被填了');
  assert.deepEqual(await must('GET', `/team/v1/spaces/${space.id}/employees/draft-sessions`, { token: me.token }), [], '被放弃的一轮留下了草稿');
});

/** 生成 size×size 的随机像素 PNG（压不小，用来造超过 256 KB 的图）。 */
function noisePng(size) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    for (let i = 1; i <= size * 3; i += 1) raw[y * (size * 3 + 1) + i] = Math.floor(Math.random() * 256);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}

test(acc.case('D-1526', '头像上传先裁剪：关闭不改头像，保存后用裁好的图，大图也能传'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const png = noisePng(360);
  assert.ok(png.length > 256 * 1024, `造出来的图只有 ${png.length} 字节`);

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  await ensureAvatar();
  const face = page.getByRole('button', { name: '更换头像', exact: true }).locator('[data-avatar]');
  await face.waitFor();
  const before = await face.getAttribute('data-avatar-preset');
  const pick = () => page.getByTestId('avatar-file').setInputFiles({ name: 'acc-avatar.png', mimeType: 'image/png', buffer: png });

  await pick();
  const dialog = page.getByRole('dialog', { name: '编辑头像' });
  await seen(dialog, '选完图片没有弹出「编辑头像」');
  await seen(dialog.locator('[data-avatar-crop-view] img'), '裁剪框里没有图片');
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await face.getAttribute('data-avatar-preset'), before, '关闭裁剪框后头像变了');

  await pick();
  await seen(dialog.locator('[data-avatar-crop-view] img'), '再次选图后裁剪框里没有图片');
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  await seen(face.locator('img[src^="data:image/"]'), '保存后头像没有换成裁好的图');
  await page.getByLabel('名称', { exact: true }).fill(accName('emp'));
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.ok(emp.avatar.startsWith('data:image/'), `服务端头像不是图片：${emp.avatar.slice(0, 30)}`);
  assert.ok(emp.avatar.length < 256 * 1024, '存下来的不是裁小后的图');
});

test(acc.case('D-1982', '头像弹层：停在一张预设上先在顶部预览，点了才换；建好后存的是这张；详情页点头像看大图'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const trigger = page.getByRole('button', { name: '更换头像', exact: true });
  await trigger.waitFor();
  // 先换到海猫的一张，保证接下来停在命运石之门的 Kurisu 上之前不是她
  await press(trigger);
  const pop = page.locator('[data-avatar-popover]');
  const tabs = (await pop.getByRole('tab').allTextContents()).map((s) => s.trim());
  assert.deepEqual(tabs.slice(0, 3), ['机器人', '命运石之门', '海猫鸣泣之时'], `系列页签顺序不对：${tabs.join(' / ')}`);
  await press(pop.getByRole('tab', { name: '机器人', exact: true }));
  await seen(pop.getByRole('button', { name: 'DeepSeek', exact: true }), '机器人页签里没有 DeepSeek');
  await press(pop.getByRole('tab', { name: '海猫鸣泣之时', exact: true }));
  await press(pop.getByRole('button', { name: 'Battler', exact: true }));
  await pop.waitFor({ state: 'detached' });
  assert.equal(await trigger.locator('[data-avatar]').getAttribute('data-avatar-preset'), 'umineko/battler', '点 Battler 后头像没换成他');

  await press(trigger);
  await press(pop.getByRole('tab', { name: '命运石之门', exact: true }));
  const kurisu = pop.getByRole('button', { name: 'Kurisu', exact: true });
  await kurisu.hover();
  const preview = pop.locator('[data-avatar-preview]');
  await seen(preview.getByText('Kurisu', { exact: true }), '停在 Kurisu 上顶部预览没换成她');
  await seen(preview.getByText('命运石之门', { exact: true }), '预览里没写所属系列');
  assert.equal(await trigger.locator('[data-avatar]').getAttribute('data-avatar-preset'), 'umineko/battler', '只是停在上面头像就换了');
  await press(kurisu);
  await pop.waitFor({ state: 'detached' });
  assert.equal(await trigger.locator('[data-avatar]').getAttribute('data-avatar-preset'), 'steins-gate/kurisu', '点 Kurisu 后头像没换成她');

  await page.getByLabel('名称', { exact: true }).fill(accName('emp'));
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.equal(emp.avatar, 'preset:steins-gate/kurisu', '建好后服务端存的不是选中的那张');

  await press(page.getByRole('button', { name: '查看大图', exact: true }));
  const zoom = page.locator('[data-avatar-zoom] [data-avatar]');
  await seen(zoom, '点详情页头像没有弹出大图');
  const box = await zoom.boundingBox();
  assert.equal(Math.round(box.width), 256, `大图不是 256px：${box.width}`);
  await page.keyboard.press('Escape');
  await zoom.waitFor({ state: 'detached' });
});

/** 圆角 / 边长：圆角方形约 0.22，圆是 0.5 */
const radiusRatio = (locator) => locator.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) / el.getBoundingClientRect().width);

test(acc.case('D-1989', 'Solo 设置·通用的资料卡：编辑弹窗里点头像只有上传，选图先裁剪，保存后服务端和侧栏账号头像都换成裁好的图；资料卡头像是圆角方形，左下角账号头像是圆形'), async () => {
  const me = await login(USER, PASSWORD);
  const profile = () => must('GET', '/team/v1/me/profile', { token: me.token });
  const original = (await profile()).avatar;
  const editDialog = page.getByRole('alertdialog', { name: '编辑个人资料' });
  const openEdit = async () => {
    await go(page, '#/settings?tab=general');
    await press(page.getByRole('button', { name: '编辑名字和头像', exact: true }));
    await seen(editDialog, '点资料卡头像没有弹出「编辑个人资料」');
  };
  try {
    await openEdit();
    await press(editDialog.getByRole('button', { name: '更换头像', exact: true }));
    const pop = page.locator('[data-avatar-popover]');
    await seen(pop.getByText('上传图片', { exact: true }), '资料编辑的头像弹层没有「上传图片」');
    assert.equal(await pop.getByRole('tablist').count(), 0, '资料编辑的头像弹层出现了头像库');
    await page.keyboard.press('Escape');

    await page.getByTestId('avatar-file').setInputFiles({ name: 'acc-me.png', mimeType: 'image/png', buffer: noisePng(64) });
    const crop = page.getByRole('dialog', { name: '编辑头像' });
    await seen(crop.locator('[data-avatar-crop-view] img'), '选完图片没有弹出裁剪框');
    await press(crop.getByRole('button', { name: '保存', exact: true }));
    await crop.waitFor({ state: 'detached' });
    await seen(editDialog.locator('[data-avatar="member"] img[src^="data:image/"]'), '裁剪后编辑弹窗里的头像没有换成裁好的图');
    await press(editDialog.getByRole('button', { name: '保存', exact: true }));
    await editDialog.waitFor({ state: 'detached' });
    const saved = (await profile()).avatar;
    assert.ok(saved.startsWith('data:image/') && saved !== original, '保存后服务端的头像没有换成新图');

    const card = page.getByRole('button', { name: '编辑名字和头像', exact: true }).locator('[data-avatar="member"]');
    await seen(card.locator('img[src^="data:image/"]'), '资料卡上的头像没有换成新图');
    await go(page, '#/cc-agent/new');
    const sidebar = page.getByRole('link', { name: /^设置，当前用户/ }).locator('[data-avatar="member"]');
    await seen(sidebar.locator('img[src^="data:image/"]'), '侧栏底部的账号头像没有换成新图');
    const sidebarRatio = await radiusRatio(sidebar);
    assert.ok(sidebarRatio >= 0.5, `左下角账号头像不是圆形：圆角 / 边长 = ${sidebarRatio}`);
    await go(page, '#/settings?tab=general');
    const cardRatio = await radiusRatio(card);
    assert.ok(cardRatio > 0.15 && cardRatio < 0.3, `资料卡头像不是圆角方形：圆角 / 边长 = ${cardRatio}`);
  } finally {
    // 公用账号：没有头像就在界面里恢复默认（本机副本跟着清掉），原来有头像就经接口写回去
    if (!original) {
      await openEdit();
      await press(editDialog.getByRole('button', { name: '更换头像', exact: true }));
      const reset = page.locator('[data-avatar-popover]').getByText('恢复默认', { exact: true });
      if (await reset.count()) await press(reset);
      await press(editDialog.getByRole('button', { name: '保存', exact: true }));
      await editDialog.waitFor({ state: 'detached' });
    }
    await must('PATCH', '/team/v1/me/profile', { token: me.token, body: { avatar: original } });
  }
});

test(acc.case('D-1527', '选 Skill 的两处列表：新建表单和「添加 Skill」弹窗都能按名称、说明搜'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const mk = (name, description) => must('POST', `/team/v1/spaces/${space.id}/skills`, { token: me.token, body: { name, description, content: '# acc' } });
  const [a, b] = [accName('skillaaa'), accName('skillbbb')];
  const wordA = accName('descaaa');
  await mk(a, wordA);
  await mk(b, accName('descbbb'));

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const group = page.getByRole('group', { name: 'Skills', exact: true });
  const box = page.getByRole('textbox', { name: '搜索 skill…', exact: true });
  await group.getByRole('switch', { name: new RegExp(b) }).waitFor();
  await group.getByRole('switch', { name: new RegExp(a) }).check();
  await box.fill(b);
  await seen(group.getByRole('switch', { name: new RegExp(b) }), '搜名称后目标 skill 不见了');
  assert.equal(await group.getByRole('switch', { name: new RegExp(a) }).count(), 0, '搜名称后别的 skill 还在');
  await box.fill('acc-不存在的词');
  await seen(page.getByText('没有匹配的 skill。', { exact: true }), '没命中时没写「没有匹配的 skill。」');
  await box.fill('');
  assert.equal(await group.getByRole('switch', { name: new RegExp(a) }).getAttribute('aria-checked'), 'true', '搜索期间已勾选的 skill 丢了');
  await press(page.getByRole('button', { name: '取消', exact: true }));

  const emp = await createEmployee(me.token, space.id);
  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await press(page.getByRole('tab', { name: 'Skill', exact: true }));
  await press(page.getByRole('button', { name: '添加 Skill', exact: true }).first());
  const dialog = page.getByRole('dialog', { name: '添加 Skill' });
  await dialog.getByRole('textbox', { name: '搜索 skill…', exact: true }).fill(wordA);
  await seen(dialog.getByText(a, { exact: true }), '按说明搜，目标 skill 不见了');
  assert.equal(await dialog.getByText(b, { exact: true }).count(), 0, '按说明搜后别的 skill 还在');
});

test(acc.case('D-1675', '新建数字员工的「指令」是富文本编辑器，Markdown 原样存'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('emp');
  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  await page.getByLabel('名称', { exact: true }).fill(name);
  await press(page.getByRole('radio', { name: 'Claude Code', exact: true }));
  const box = page.getByLabel('指令', { exact: true });
  await box.click();
  await page.keyboard.type('**acc 加粗**');
  await seen(box.locator('strong', { hasText: 'acc 加粗' }), '输入 **…** 后没有变成加粗字');
  await ensureAvatar();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.equal(emp.instructions, '**acc 加粗**', '创建后服务端的指令不是输入的 Markdown');
});
