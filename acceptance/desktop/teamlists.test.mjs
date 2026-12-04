// D-723 技能按使用状态筛选、批量挂到数字员工、批量删除。
// D-725 侧栏置顶项拖动排序并存到服务端。
// 团队空间、数字员工、项目、小队、技能、自动化都经控制面 /team/v1 对外接口准备，收尾删空间、删数字员工的 AI 账号。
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

async function newSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

/** 空间里建数字员工（整个团队空间可用）；收尾在删空间之后删它的 AI 账号。 */
async function newEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token), userId: String(r.user.id) };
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
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

const row = (text) => page.getByRole('row').filter({ hasText: text });

async function openFilter(dimension, option) {
  await press(page.getByRole('button', { name: '筛选', exact: true }));
  const panel = page.getByRole('menu', { name: '筛选', exact: true });
  await press(panel.getByRole('menuitem', { name: dimension, exact: true }));
  await press(page.getByRole('listbox', { name: dimension, exact: true }).getByRole('option', { name: new RegExp(option) }));
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
}

async function confirmDelete() {
  const box = page.getByRole('alertdialog');
  await box.waitFor();
  await press(box.getByRole('button', { name: '删除', exact: true }));
  await box.waitFor({ state: 'detached' });
}

const batchBar = (count) => page.getByRole('toolbar', { name: `已选 ${count} 项`, exact: true });

test(acc.case('D-723', '技能列表：按「未使用」筛选只剩没挂的；勾两个点「挂到数字员工」选一名 → 他两个都挂上；再勾两个点「删除」并确认 → 两行都没了'), async () => {
  const space = await newSpace();
  const emp = await newEmployee(space);
  const used = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill'), content: '# acc' } });
  const unused = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill'), content: '# acc' } });
  await api('POST', `/team/v1/employees/${emp.id}/skills/add`, { body: { skill_ids: [used.id] } });
  await go(page, `#/team/${space.id}/skills`);
  await row(used.name).waitFor();

  await openFilter('使用状态', '未使用');
  await until(async () => (await row(used.name).count()) === 0, '按「未使用」筛选后挂了的技能还在');
  await seen(row(unused.name), '按「未使用」筛选后没挂的技能不见了');
  await press(page.getByRole('button', { name: '清除筛选', exact: true }));
  await row(used.name).waitFor();

  for (const s of [used, unused]) await page.getByRole('checkbox', { name: `选择 ${s.name}`, exact: true }).check();
  await press(batchBar(2).getByRole('button', { name: '挂到数字员工', exact: true }));
  await press(page.getByRole('listbox', { name: '挂到数字员工', exact: true }).getByRole('option', { name: new RegExp(emp.name) }));
  await until(async () => {
    const skills = await api('GET', `/team/v1/employees/${emp.id}/skills`);
    return [used.id, unused.id].every((id) => skills.some((s) => s.id === id));
  }, '批量挂到数字员工后他没有两个技能都挂上');
  await seen(row(unused.name).getByText(emp.name, { exact: true }), '挂上后「数字员工」列没写他的名字');

  await press(batchBar(2).getByRole('button', { name: '删除', exact: true }));
  await confirmDelete();
  for (const s of [used, unused]) await row(s.name).waitFor({ state: 'detached' });
  await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/skills`)).length === 0, '批量删除后服务端还有技能');
});

test(acc.case('D-725', '侧栏「置顶」里有两个置顶的项目：按住第二个拖到第一个上面松手 → 顺序换过来；服务端置顶顺序也换了，切到别的页面再回来还是新顺序'), async () => {
  const space = await newSpace();
  const base = accName('proj');
  const first = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: `${base}-first` } });
  const second = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: `${base}-second` } });
  for (const p of [first, second]) await api('POST', `/team/v1/spaces/${space.id}/pins`, { body: { item_type: 'project', item_id: p.id } });
  await go(page, `#/team/${space.id}/issues`);
  const nav = page.getByRole('complementary', { name: '团队导航' });
  const pinned = async () => (await nav.getByRole('link').allInnerTexts()).map((t) => t.trim()).filter((t) => t === first.title || t === second.title);
  await until(async () => (await pinned()).join() === [first.title, second.title].join(), '侧栏置顶顺序不是建的顺序');

  const from = await nav.getByRole('link', { name: second.title }).boundingBox();
  const to = await nav.getByRole('link', { name: first.title }).boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2 - 6, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + 2, { steps: 10 });
  await page.mouse.up();
  await until(async () => (await pinned()).join() === [second.title, first.title].join(), '拖完侧栏置顶顺序没换');
  await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/pins`)).map((p) => p.item_id).join() === [second.id, first.id].join(),
    '拖完服务端的置顶顺序没换');
  // 拖完松手不算点击，不进项目
  assert.ok((await page.evaluate(() => location.hash)).endsWith('/issues'), '拖完松手进了项目详情');

  await go(page, `#/team/${space.id}/projects`);
  await go(page, `#/team/${space.id}/issues`);
  await until(async () => (await pinned()).join() === [second.title, first.title].join(), '换页回来侧栏置顶又变回旧顺序');
});
