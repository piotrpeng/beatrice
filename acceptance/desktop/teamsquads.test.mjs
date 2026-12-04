// D-323 在小队详情里新建数字员工并入队。
// D-1673~1674 小队指引是富文本编辑器、没改不重写。
// D-1997 成员列叠放头像不画框；D-2004 小队 / 数字员工详情和从小队新建数字员工的标题行是同一套面包屑。
// 团队空间、数字员工经控制面对外接口准备，收尾经接口删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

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

async function login(username, password) {
  const r = await api('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

/** 团队空间 + 若干「整个团队空间」可调用的数字员工；收尾先删空间，再删数字员工的 AI 账号。 */
async function spaceWithEmployees(token, count) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  const emps = [];
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token });
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
  for (let i = 0; i < count; i += 1) {
    emps.push(await api('POST', `/team/v1/spaces/${space.id}/employees`, {
      token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
    }));
  }
  return { space, emps };
}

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

const hash = () => page.evaluate(() => location.hash);

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

test(acc.case('D-323', '在小队详情里新建数字员工，建好直接成为小队成员'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps } = await spaceWithEmployees(me.token, 1);
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, {
    token: me.token, body: { name: accName('squad'), leader_id: emps[0].id },
  });
  const name = accName('emp');
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  await page.getByRole('listitem', { name: emps[0].name }).waitFor();
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  await press(page.getByText('从空白开始', { exact: true }));
  await page.getByLabel('名称', { exact: true }).fill(name);
  await press(page.getByRole('radio', { name: 'Claude Code', exact: true }));
  await press(page.getByRole('button', { name: '更换头像', exact: true }));
  await press(page.locator('[data-avatar-popover] [role="tabpanel"] button').first());
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const created = await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/employees`, { token: me.token }))
    .find((e) => e.name === name), '数字员工没有建出来');
  emps.push(created);
  await page.getByRole('listitem', { name }).waitFor({ timeout: 10_000 });
  const members = await api('GET', `/team/v1/squads/${squad.id}/members`, { token: me.token });
  assert.ok(members.some((m) => m.member_id === created.id), '新数字员工没有加进小队');
  assert.ok((await hash()).endsWith(`/squads/${squad.id}`), '建完离开了小队详情');
});

async function squadWithWorker(withWorker = true) {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead, worker] } = await spaceWithEmployees(me.token, 2);
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, {
    token: me.token, body: { name: accName('squad'), leader_id: lead.id },
  });
  if (withWorker) {
    await api('POST', `/team/v1/squads/${squad.id}/members`, {
      token: me.token, body: { member_type: 'employee', member_id: worker.id, role: '' },
    });
  }
  return { me, space, squad, lead, worker };
}

test(acc.case('D-1673', '小队指引是富文本编辑器，Markdown 原样存'), async () => {
  const { me, space, squad } = await squadWithWorker(false);
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  await press(page.getByRole('region', { name: '指引' }).getByRole('button', { name: '写指引' }));
  const editor = page.getByRole('dialog', { name: '编辑指引' });
  const box = editor.getByLabel('指引', { exact: true });
  await box.click();
  await page.keyboard.type('**acc 加粗**');
  await seen(box.locator('strong', { hasText: 'acc 加粗' }), '输入 **…** 后没有变成加粗字');
  await press(editor.getByRole('button', { name: '保存', exact: true }));
  await until(async () => (await api('GET', `/team/v1/squads/${squad.id}`, { token: me.token })).instructions
    === '**acc 加粗**', '指引没有按 Markdown 原样存到服务端');
});

test(acc.case('D-1997', '小队成员列叠放头像不画框：悬停行上没有描边，头像之间是挖出来的透明缝，有图的头像不垫底色'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead, ...workers] } = await spaceWithEmployees(me.token, 4);
  const name = accName('squad');
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, { token: me.token, body: { name, leader_id: lead.id } });
  for (const w of workers) {
    await api('POST', `/team/v1/squads/${squad.id}/members`, { token: me.token, body: { member_type: 'employee', member_id: w.id, role: '' } });
  }
  await go(page, `#/team/${space.id}/squads`);
  const row = page.getByRole('row').filter({ hasText: name });
  await row.waitFor();
  const stack = row.locator('[data-avatar-stack]');
  await seen(stack.locator('[data-avatar-more]').getByText('+1', { exact: true }), '成员列末尾没有「+1」');
  await row.hover();
  const looks = await stack.evaluate((el) => ({
    items: [...el.children].map((c) => getComputedStyle(c).maskImage),
    framed: [...el.querySelectorAll('*')].filter((n) => {
      const s = getComputedStyle(n);
      return s.boxShadow !== 'none' || parseFloat(s.borderTopWidth) > 0 || (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0);
    }).length,
    padded: [...el.querySelectorAll('img')].filter((img) => getComputedStyle(img.parentElement).backgroundColor !== 'rgba(0, 0, 0, 0)').length,
    images: el.querySelectorAll('img').length,
  }));
  assert.equal(looks.items.length, 4, `成员列应是 3 个头像加「+1」，实际 ${looks.items.length} 项`);
  assert.equal(looks.framed, 0, '成员列的头像还带描边 / 边框 / 阴影');
  looks.items.slice(0, 3).forEach((m, i) => assert.ok(m.startsWith('url("data:image/svg+xml'), `第 ${i + 1} 个头像没有挖透明缝：${m}`));
  assert.equal(looks.items[3], 'none', '最上面的「+1」不该被挖');
  assert.equal(looks.images, 3, '数字员工头像应该都是图片');
  assert.equal(looks.padded, 0, '有图片的头像下面还垫着底色');
});

/** 详情页标题行（有 h1 的那个 header）：高度、标题字号、箭头分隔符个数、文字 */
async function crumbLook(text) {
  const header = page.locator('header').filter({ has: page.locator('h1') }).filter({ hasText: text });
  await header.waitFor();
  const look = await header.evaluate((h) => ({
    height: h.getBoundingClientRect().height,
    fontSize: getComputedStyle(h.querySelector('h1')).fontSize,
    chevrons: h.querySelectorAll('h1 svg.lucide-chevron-right').length,
    text: h.querySelector('h1').textContent,
  }));
  return { header, ...look };
}

test(acc.case('D-2004', '小队详情、数字员工详情、从小队新建数字员工的标题行是同一套面包屑'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead] } = await spaceWithEmployees(me.token, 1);
  const name = accName('squad');
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, { token: me.token, body: { name, leader_id: lead.id } });

  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  const squadCrumb = await crumbLook(name);
  assert.ok(squadCrumb.height <= 47, `小队详情还是大页头，高 ${squadCrumb.height}px`);
  assert.equal(squadCrumb.fontSize, '14px', '小队详情标题还是大字号');
  assert.equal(squadCrumb.chevrons, 1, '小队详情应是「小队 › 小队名」');
  await seen(squadCrumb.header.getByRole('button', { name: '小队', exact: true }), '小队详情面包屑没有「小队」');

  await go(page, `#/team/${space.id}/employees/${lead.id}`);
  const empCrumb = await crumbLook(lead.name);
  assert.equal(empCrumb.fontSize, '14px', '数字员工详情标题字号和小队详情不一样');
  assert.equal(empCrumb.chevrons, 1, '数字员工详情应是「数字员工 › 员工名」');
  assert.ok(!empCrumb.text.includes('/'), `数字员工详情面包屑还用「/」分隔：${empCrumb.text}`);
  await seen(empCrumb.header.getByRole('button', { name: '数字员工', exact: true }), '数字员工详情面包屑没有「数字员工」');

  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  await page.getByRole('listitem', { name: lead.name }).waitFor();
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const createCrumb = await crumbLook('新建数字员工');
  assert.equal(createCrumb.chevrons, 2, `从小队新建应是「小队 › 小队名 › 新建数字员工」：${createCrumb.text}`);
  await press(createCrumb.header.getByRole('button', { name, exact: true }));
  await until(async () => (await hash()).endsWith(`/squads/${squad.id}`), '点面包屑里的小队名没有回到小队详情');
});
