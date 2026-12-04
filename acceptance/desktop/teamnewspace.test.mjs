// Team · 新建团队空间（一页建空间 + 启用 Amadeus，照 Multica 新建工作区；单列，「从哪开始」下拉选起点，下面填写并看模板内容）：
// D-2007 起点选空白空间，Amadeus 选 Codex、换一档思考强度 → 创建后进 Amadeus 的对话；
// D-2008 下拉选模板 → 下面列出模板里的员工；关掉 Amadeus → 仍要选一套引擎模型，模板装上、进任务页、没有 Amadeus；
// D-2009 取消、左上角返回 → 回到进来前的页面、什么都没建；
// D-2021 选了模板后取消勾选一名员工 → 它当队长的小队一起取消，建好的空间里两样都没有、其余照装。
// 用的是已有团队空间的 marcus。模板、来源空间经控制面 /team/v1 对外接口准备；流程里建的空间按 acc- 名称找回，
// 收尾先记下空间里的数字员工（含 Amadeus 和模板装出来的），删空间，再删它们的 AI 账号和节点数据；模板撤回。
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

/** 收尾：先记下空间里的数字员工（含归档），删空间，再删它们的 AI 账号和节点数据。 */
function cleanupSpace(spaceId) {
  cleanups.push(async () => {
    const emps = await api('GET', `/team/v1/spaces/${spaceId}/employees?include_archived=true`);
    await api('DELETE', `/team/v1/spaces/${spaceId}`);
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
}

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanupSpace(space.id);
  return space;
}

/** 流程里按名称建出来的空间：找到就登记收尾；`required` 时找不到判失败 */
async function spaceNamed(name, required = true) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const space = (await api('GET', '/team/v1/spaces')).find((s) => s.name === name);
    if (space) {
      cleanupSpace(space.id);
      return space;
    }
    if (!required) return null;
    await page.waitForTimeout(300);
  }
  assert.fail(`团队空间「${name}」没建出来`);
}

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token) };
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
const flow = () => page.getByRole('main', { name: '新建团队空间', exact: true });

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

/** 「数字员工」区：Amadeus 开关 + Amadeus 和模板员工共用的一套引擎、模型、思考强度 */
/** 「团队助手」区：Amadeus 开关 + Amadeus 和模板员工共用的一套引擎、模型、思考强度 */
const employees = () => flow().getByRole('region', { name: '团队助手', exact: true });
const amadeusSwitch = () => employees().getByRole('switch', { name: '启用 Amadeus', exact: true });
/** 「从哪开始」下拉：按钮上写着当前的起点，点开是空白空间 + 模板库 */
const startPicker = () => flow().getByRole('button', { name: '从哪开始', exact: true });
async function pickStart(name) {
  await press(startPicker());
  const option = page.getByRole('listbox', { name: '从哪开始', exact: true }).getByRole('option', { name, exact: true });
  await seen(option, `「从哪开始」下拉里没有「${name}」`, 15_000);
  await press(option);
  await until(async () => (await startPicker().textContent())?.trim() === name, `选了「${name}」，下拉按钮上没换成它`);
}
const createButton = () => flow().getByRole('button', { name: '创建', exact: true });

/** 从左上角切换器点「新建团队空间」，到整页的新建页：一页填完，不分步骤，Amadeus 默认开着，「创建」不用滚动就看得到 */
async function openFlow(from) {
  await go(page, from);
  await press(page.getByRole('button', { name: '切换模式', exact: true }));
  await press(page.getByRole('menuitem', { name: '新建团队空间', exact: true }));
  await seen(flow().getByRole('heading', { name: '新建团队空间', exact: true }), '点「新建团队空间」没进整页的新建页');
  assert.equal(await page.getByRole('dialog').count(), 0, '还在弹建空间的窗口');
  assert.equal(await flow().getByText(/第 \d 步/).count(), 0, '新建页还分步骤');
  assert.equal(await amadeusSwitch().getAttribute('aria-checked'), 'true', '「启用 Amadeus」默认没开');
  await seen(flow().getByRole('button', { name: '返回', exact: true }), '新建页左上角没有「返回」');
  const box = await createButton().boundingBox();
  const viewport = await page.evaluate(() => window.innerHeight);
  assert.ok(box && box.y >= 0 && box.y + box.height <= viewport, '「创建」不在一屏里，要滚动才看得到');
}

test(acc.case('D-2007', '已有空间的账号新建空白团队空间，Amadeus 选 Codex、换一档思考强度 → 创建后进 Amadeus 的对话，服务端用的就是选的'), async () => {
  const name = accName('team');
  await openFlow('#/cc-agent');
  assert.equal((await startPicker().textContent())?.trim(), '空白空间', '起点默认不是「空白空间」');
  await flow().getByLabel('名称', { exact: true }).fill(name);

  await press(employees().getByRole('radio', { name: 'Codex', exact: true }));
  const model = employees().getByRole('button', { name: /^模型[:：]/ });
  const effort = employees().getByRole('radiogroup', { name: '思考强度', exact: true });
  await seen(effort, '换成 Codex 后没有思考强度（模型目录没取到）', 15_000);
  assert.ok(await model.isEnabled(), '模型选择点不了');
  const other = effort.locator('[role="radio"][aria-checked="false"]').first();
  assert.ok(await other.count(), '这个模型只有一档思考强度，换不了');
  await press(other);
  await press(createButton());
  const space = await spaceNamed(name);

  const chatHash = await until(async () => {
    const h = await hash();
    return h.startsWith(`#/team/${space.id}/chat?employee=`) && h;
  }, '创建后没进新空间和 Amadeus 的对话页', 30_000);
  const bea = await api('GET', `/team/v1/employees/${decodeURIComponent(new URLSearchParams(chatHash.split('?')[1]).get('employee') ?? '')}`);
  assert.equal(bea.system_key, 'kwork', '启用的不是内置助手');
  assert.equal(bea.engine, 'codex', '没用选的引擎');
  const catalog = await api('GET', `/team/v1/spaces/${space.id}/models?engine=codex`);
  const picked = catalog.models.find((m) => m.id === bea.model);
  assert.ok(picked, `Amadeus 的模型 ${bea.model} 不在 Codex 目录里`);
  assert.ok(bea.effort && bea.effort !== picked.default_effort, `思考强度还是推荐档 ${picked.default_effort}，没用页面上换的那档`);
  await until(
    async () => (await page.locator('[data-chat-employee-pill] [data-chat-identity]').first().textContent())?.startsWith('Amadeus'),
    '对话页输入框的员工不是 Amadeus',
  );
  assert.ok((await api('GET', '/team/v1/me')).onboarded_at, '走完流程服务端没记 onboarded_at');
});

test(acc.case('D-2008', '起点选 acc- 模板、关掉「启用 Amadeus」建空间 → 仍要选一套引擎模型，模板里的员工装进新空间，进任务页，没有 Amadeus'), async () => {
  const source = await createSpace();
  const emp = await api('POST', `/team/v1/spaces/${source.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  const tpl = await api('POST', `/team/v1/spaces/${source.id}/templates`, {
    body: { name: accName('tpl'), description: 'acc：验收用例的模板', employee_ids: [emp.id], skill_ids: [], squad_ids: [], label_ids: [], workflow_ids: [], view_ids: [], quick_action_ids: [], autopilot_ids: [] },
  });
  cleanups.push(async () => {
    const list = await api('GET', '/team/v1/templates');
    if (list.some((t) => t.id === tpl.id)) await api('POST', `/team/v1/templates/${tpl.id}/withdraw`, { body: {} });
  });
  const name = accName('team');

  await openFlow('#/cc-agent');
  await pickStart(tpl.name);
  // 下面列出模板里有什么（和设置·团队模板的详情同一份）
  await seen(flow().getByRole('heading', { name: tpl.name, exact: true }), '选了模板，下面没显示它的名称');
  const inside = flow().getByRole('region', { name: '数字员工', exact: true });
  await seen(inside.getByText(emp.name, { exact: true }), '下面没列出模板里的数字员工', 15_000);
  await flow().getByLabel('名称', { exact: true }).fill(name);
  await press(amadeusSwitch());
  assert.equal(await amadeusSwitch().getAttribute('aria-checked'), 'false', '「启用 Amadeus」没关掉');
  // 关掉 Amadeus 后模板员工仍要一套引擎模型，页上只有这一套
  const effort = employees().getByRole('radiogroup', { name: '思考强度', exact: true });
  await seen(effort, '关掉 Amadeus 后没有给模板员工选的引擎模型（或模型目录没取到）', 15_000);
  assert.equal(await flow().getByRole('radiogroup', { name: '思考强度', exact: true }).count(), 1, '页上不止一套引擎模型');
  await press(createButton());
  const space = await spaceNamed(name);
  await until(async () => (await hash()) === `#/team/${space.id}/issues`, '关掉 Amadeus 创建后没进新空间的任务页', 30_000);

  const emps = await api('GET', `/team/v1/spaces/${space.id}/employees`);
  assert.ok(emps.some((e) => e.name === emp.name), '模板里的数字员工没装进新空间');
  assert.ok(!emps.some((e) => e.system_key === 'kwork'), '关掉了还建了 Amadeus');
});

test(acc.case('D-2009', '新建团队空间页点「取消」或左上角「返回」→ 回到进来前的页面，没有建出空间'), async () => {
  const space = await createSpace();
  const from = `#/team/${space.id}/projects`;
  const name = accName('team');
  await openFlow(from);
  await flow().getByLabel('名称', { exact: true }).fill(name);
  await press(flow().getByRole('button', { name: '取消', exact: true }));
  await until(async () => (await hash()) === from, '取消后没回到进来前的页面');
  await openFlow(from);
  await flow().getByLabel('名称', { exact: true }).fill(name);
  await press(flow().getByRole('button', { name: '返回', exact: true }));
  await until(async () => (await hash()) === from, '点「返回」后没回到进来前的页面');
  assert.equal(await spaceNamed(name, false), null, '取消了还建出了团队空间');
});

test(acc.case('D-2021', '选模板后取消勾选员工 → 它当队长的小队一起取消；建好后新空间里没有这两样，标签照装'), async () => {
  const source = await createSpace();
  const lead = await api('POST', `/team/v1/spaces/${source.id}/employees`, { body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' } });
  const squad = await api('POST', `/team/v1/spaces/${source.id}/squads`, { body: { name: accName('squad'), leader_id: lead.id } });
  const label = await api('POST', `/team/v1/spaces/${source.id}/labels`, { body: { name: accName('label'), color: '#5522aa', resource_type: 'issue' } });
  const tpl = await api('POST', `/team/v1/spaces/${source.id}/templates`, {
    body: { name: accName('tpl'), description: 'acc：验收用例的模板', employee_ids: [lead.id], skill_ids: [], squad_ids: [squad.id], label_ids: [label.id], workflow_ids: [], view_ids: [], quick_action_ids: [], autopilot_ids: [] },
  });
  cleanups.push(async () => {
    const list = await api('GET', '/team/v1/templates');
    if (list.some((t) => t.id === tpl.id)) await api('POST', `/team/v1/templates/${tpl.id}/withdraw`, { body: {} });
  });
  const name = accName('team');

  await openFlow('#/cc-agent');
  await pickStart(tpl.name);
  const tick = (n) => flow().getByRole('checkbox', { name: `装「${n}」`, exact: true });
  await seen(tick(lead.name), '模板内容前面没有勾', 15_000);
  for (const n of [lead.name, squad.name, label.name]) assert.ok(await tick(n).isChecked(), `「${n}」默认没勾上`);
  await press(tick(lead.name));
  await until(async () => !(await tick(squad.name).isChecked()), '取消员工后它当队长的小队没跟着取消');
  assert.ok(await tick(label.name).isChecked(), '不相干的标签被一起取消了');
  await flow().getByLabel('名称', { exact: true }).fill(name);
  await press(amadeusSwitch());
  await press(createButton());
  const space = await spaceNamed(name);
  await until(async () => (await hash()) === `#/team/${space.id}/issues`, '创建后没进新空间的任务页', 30_000);

  const emps = await api('GET', `/team/v1/spaces/${space.id}/employees`);
  assert.ok(!emps.some((e) => e.name === lead.name), '取消勾选的员工还是装进去了');
  const squads = await api('GET', `/team/v1/spaces/${space.id}/squads`);
  assert.ok(!squads.some((q) => q.name === squad.name), '跟着取消的小队还是装进去了');
  const labels = await api('GET', `/team/v1/spaces/${space.id}/labels`);
  assert.ok(labels.some((l) => l.name === label.name), '勾着的标签没装上');
});
