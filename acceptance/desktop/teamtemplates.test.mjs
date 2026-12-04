// D-431 从库里点开模板、在详情里「装进本空间」：预览撞名改名 → 选引擎 → 安装 → 结果页跳到新员工。
// D-1806 安装弹窗里模型和思考强度是具体值；D-2011 点开模板，详情里逐类列出员工、Skill、自动化；
// （新建团队空间时从模板创建见 teamnewspace 的 D-2008、D-2021）
// 团队空间、数字员工、Skill、自动化、模板经控制面对外接口准备；收尾撤回模板、删空间、删数字员工的 AI 账号。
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

/** 收尾：先记下空间里的数字员工（含归档），删空间，再删它们的 AI 账号和节点数据。 */
function cleanupSpace(token, spaceId) {
  cleanups.push(async () => {
    const emps = await api('GET', `/team/v1/spaces/${spaceId}/employees?include_archived=true`, { token });
    await api('DELETE', `/team/v1/spaces/${spaceId}`, { token });
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
}

async function createSpace(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanupSpace(token, space.id);
  return space;
}

function withdrawLater(token, templateId) {
  cleanups.push(async () => {
    const list = await api('GET', '/team/v1/templates', { token });
    if (list.some((t) => t.id === templateId)) await api('POST', `/team/v1/templates/${templateId}/withdraw`, { token, body: {} });
  });
}

async function publish(token, spaceId, ids) {
  const name = accName('tpl');
  const tpl = await api('POST', `/team/v1/spaces/${spaceId}/templates`, {
    token,
    body: { name, description: 'acc：验收用例的模板', employee_ids: [], skill_ids: [], squad_ids: [], label_ids: [], workflow_ids: [], view_ids: [], quick_action_ids: [], autopilot_ids: [], ...ids },
  });
  withdrawLater(token, tpl.id);
  return tpl;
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

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await pred();
    if (value) return value;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

/** 模板库里的一行（点了从右侧滑出详情） */
const card = (name) => page.getByRole('button', { name, exact: true });

/** 点开模板库里的一行，返回右侧的详情抽屉 */
async function openTemplate(name) {
  await press(card(name));
  const drawer = page.getByRole('dialog', { name, exact: true });
  await seen(drawer, `点「${name}」没滑出模板详情`);
  return drawer;
}

test(acc.case('D-431', '从模板库装进另一个团队空间：撞名改名、选 Codex、安装后结果页能跳到新员工，自动化是暂停的'), async () => {
  const me = await login(USER, PASSWORD);
  const source = await createSpace(me.token);
  const emp = await api('POST', `/team/v1/spaces/${source.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  const ap = await api('POST', `/team/v1/spaces/${source.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee', assignee_id: emp.id, execution_mode: 'run_only' },
  });
  const tpl = await publish(me.token, source.id, { employee_ids: [emp.id], autopilot_ids: [ap.id] });
  const target = await createSpace(me.token);
  // 目标空间里先有一名同名数字员工，安装时就会撞名
  await api('POST', `/team/v1/spaces/${target.id}/employees`, { token: me.token, body: { name: emp.name, engine: 'claude', model: TEAM_MODEL, access: 'space' } });
  const newName = accName('emp-new');

  await go(page, `#/settings?space=${target.id}&team=templates`);
  await press((await openTemplate(tpl.name)).getByRole('button', { name: '装进本空间', exact: true }));
  const dialog = page.getByRole('dialog', { name: `安装「${tpl.name}」` });
  const rename = dialog.getByLabel(`「${emp.name}」改名为`, { exact: true });
  await seen(rename, '撞名的数字员工没有改名框', 15_000);
  await seen(dialog.getByText('已有同名', { exact: true }), '撞名那行没写「已有同名」');
  await seen(dialog.getByText(ap.title, { exact: true }), '预览里没列出自动化');
  const suggested = await rename.inputValue();
  assert.ok(suggested.trim() && suggested !== emp.name, `改名框里不是建议名：${suggested}`);

  const submit = dialog.getByRole('button', { name: '安装 2 项', exact: true });
  await rename.fill(emp.name);
  await seen(dialog.getByText('和现有的重名，换一个', { exact: true }), '改回原名没提示重名');
  assert.ok(await submit.isDisabled(), '名称还撞着时「安装」能点');
  await rename.fill(newName);
  await press(dialog.getByRole('radio', { name: 'Codex', exact: true }));
  await seen(dialog.getByRole('button', { name: /^模型[:：]/ }), '没有模型选择');
  await press(submit);

  const done = page.getByRole('dialog', { name: '安装完成' });
  await seen(done, '安装后没有显示结果', 30_000);
  await seen(done.getByText(/自动化已暂停/), '结果页没提示自动化已暂停');
  await seen(done.getByText(/环境变量/), '结果页没提示补填环境变量');
  await press(done.getByRole('button', { name: `打开「${newName}」`, exact: true }));
  const hash = await until(async () => {
    const h = await page.evaluate(() => location.hash);
    return /#\/team\/[^/]+\/employees\/[^/?]+/.test(h) && h;
  }, '点「打开」没进到新员工详情');
  const id = decodeURIComponent(hash.split('/')[4]);
  await seen(page.getByRole('heading', { name: newName, level: 2 }), '详情标题不是新名字');

  const created = await api('GET', `/team/v1/employees/${id}`, { token: me.token });
  assert.equal(created.space_id, target.id);
  assert.equal(created.engine, 'codex');
  assert.equal(created.owner_id, me.userId);
  const aps = await api('GET', `/team/v1/spaces/${target.id}/autopilots`, { token: me.token });
  const installed = aps.find((a) => a.title === ap.title);
  assert.ok(installed, '目标空间没有装上自动化');
  assert.equal(installed.status, 'paused', '装上的自动化不是暂停的');
});

test(acc.case('D-1806', '装模板的弹窗里模型和思考强度已经是具体值，装出来的员工用的就是它们'), async () => {
  const me = await login(USER, PASSWORD);
  const source = await createSpace(me.token);
  const emp = await api('POST', `/team/v1/spaces/${source.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  const tpl = await publish(me.token, source.id, { employee_ids: [emp.id] });
  // 在源空间装副本，预览与现有员工撞名，才会出现下面的改名框。
  const newName = accName('emp-new');

  await go(page, `#/settings?space=${source.id}&team=templates`);
  await press((await openTemplate(tpl.name)).getByRole('button', { name: '装进本空间', exact: true }));
  const dialog = page.getByRole('dialog', { name: `安装「${tpl.name}」` });
  const rename = dialog.getByLabel(`「${emp.name}」改名为`, { exact: true });
  await seen(rename, '员工没有改名框', 15_000);
  await rename.fill(newName);
  const effort = dialog.getByRole('radiogroup', { name: '思考强度', exact: true });
  await seen(effort, '安装弹窗里没有思考强度');
  assert.doesNotMatch(await dialog.getByRole('button', { name: /^模型[:：]/ }).innerText(), /引擎默认/, '安装弹窗的模型还写着「引擎默认」');
  assert.equal(await effort.locator('[role="radio"][aria-checked="true"]').count(), 1, '安装弹窗的思考强度没有选中推荐档');
  await press(dialog.getByRole('button', { name: /^安装 \d+ 项$/ }));
  const done = page.getByRole('dialog', { name: '安装完成' });
  await seen(done, '安装后没有显示结果', 30_000);
  await press(done.getByRole('button', { name: `打开「${newName}」`, exact: true }));
  const hash = await until(async () => {
    const h = await page.evaluate(() => location.hash);
    return /#\/team\/[^/]+\/employees\/[^/?]+/.test(h) && h;
  }, '点「打开」没进到新员工详情');
  const created = await api('GET', `/team/v1/employees/${decodeURIComponent(hash.split('/')[4])}`, { token: me.token });
  assert.ok(created.model, '装出来的员工模型是空的');
  assert.ok(created.effort, '装出来的员工思考强度是空的');
});

test(acc.case('D-2011', '模板库里点开模板，详情逐类列出里面的数字员工（带挂的 Skill）、Skill 和自动化，自动化标明装好后先暂停'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, { token: me.token, body: { name: accName('skill'), description: 'acc：验收用例的 Skill', content: '# acc' } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), description: 'acc：验收用例的员工', engine: 'claude', model: TEAM_MODEL, access: 'space', skill_ids: [skill.id] },
  });
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee', assignee_id: emp.id, execution_mode: 'run_only' },
  });
  const tpl = await publish(me.token, space.id, { employee_ids: [emp.id], skill_ids: [skill.id], autopilot_ids: [ap.id] });

  await go(page, `#/settings?space=${space.id}&team=templates`);
  const drawer = await openTemplate(tpl.name);
  await seen(drawer.getByRole('heading', { name: tpl.name, exact: true }), '详情顶部没有模板名');
  const employees = drawer.getByRole('region', { name: '数字员工', exact: true });
  await seen(employees.getByText(emp.name, { exact: true }), '详情里没列出模板里的数字员工', 15_000);
  await seen(employees.getByText(skill.name, { exact: true }), '员工那一项没写它挂的 Skill');
  const skills = drawer.getByRole('region', { name: 'Skill', exact: true });
  await seen(skills.getByText(skill.name, { exact: true }), '详情里没列出 Skill');
  const autopilots = drawer.getByRole('region', { name: '自动化', exact: true });
  await seen(autopilots.getByText(ap.title, { exact: true }), '详情里没列出自动化');
  await seen(autopilots.getByText('装好后先暂停', { exact: true }), '自动化没标明装好后先暂停');
  await press(drawer.getByRole('button', { name: '关闭', exact: true }));
  await drawer.waitFor({ state: 'detached' });
});
