// Team · 追加（ADR-0026）· 配置改动记录：D-415 人改指令和模型；D-416 环境变量只见键名、读取单独一条；
// D-417 数字员工经工具改的标出来并能回到那个任务 / 那次执行记录（周档，真跑一次）；D-418 页签开着时新改动实时出现；
// D-419 换头像只写「修改了头像」，没有新旧值。
// 团队空间、数字员工经控制面对外接口准备；收尾删空间，再删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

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

async function login(username, password) {
  const r = await must('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace(token) {
  const name = accName('team');
  const space = await must('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => must('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

async function createEmployee(token, spaceId, body = {}) {
  const emp = await must('POST', `/team/v1/spaces/${spaceId}/employees`, {
    token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, ...body },
  });
  aiUsers.push(emp.username);
  return emp;
}

/** 和 lab 用例同口径：优先 TEAM_MODEL，目录里没有再挑 glm / flash 这类便宜模型 */
async function labModel(token, spaceId) {
  const ids = (await must('GET', `/team/v1/spaces/${spaceId}/models?engine=claude`, { token })).models.map((m) => m.id);
  if (ids.includes(TEAM_MODEL)) return TEAM_MODEL;
  for (const hint of ['glm', 'flash', 'mini', 'haiku']) {
    const hit = ids.find((id) => id.toLowerCase().includes(hint));
    if (hit) return hit;
  }
  return ids[0] ?? '';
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

const hash = () => page.evaluate(() => location.hash);
const row = (field) => page.locator(`li[data-revision-field="${field}"]`).first();

async function waitFor(pred, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const v = await pred();
    if (v) return v;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

async function openHistory(space, emp) {
  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  await press(page.getByRole('tab', { name: '设置', exact: true }));
  await press(page.getByRole('tab', { name: '改动记录', exact: true }));
}

test(acc.case('D-415', '改了指令和模型 → 改动记录里两条：模型是「旧 → 新」，指令展开是逐行差异'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id, { instructions: 'acc 第一行\nacc 第二行', model: 'acc-model-a' });
  await must('PATCH', `/team/v1/employees/${emp.id}`, {
    token: me.token, body: { instructions: 'acc 第一行\nacc 改过的第二行', model: 'acc-model-b' },
  });

  await openHistory(space, emp);
  await seen(row('model'), '改动记录里没有模型那一条', 15_000);
  const model = await row('model').innerText();
  assert.ok(model.includes('修改了模型') && model.includes('acc-model-a') && model.includes('acc-model-b'), `模型那条不对: ${model}`);
  assert.equal(await page.locator('li[data-revision-field]').count(), 2, '改动记录不是两条');
  const ins = row('instructions');
  await press(ins.getByText('展开逐行差异', { exact: true }));
  await seen(ins.locator('[data-diff="del"]', { hasText: 'acc 第二行' }), '差异里没有删掉的那一行');
  await seen(ins.locator('[data-diff="add"]', { hasText: 'acc 改过的第二行' }), '差异里没有加上的那一行');
  assert.ok((await ins.locator('[data-diff="same"]').innerText()).includes('acc 第一行'), '没变的那一行不在差异里');
});

test(acc.case('D-416', '改环境变量只显示键名；打开环境变量页签读到值后多一条「读取了环境变量的值」'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const secret = accName('envval');
  const emp = await createEmployee(me.token, space.id, { custom_env: { ACC_TOKEN: secret } });
  await must('PUT', `/team/v1/employees/${emp.id}/env`, { token: me.token, body: { env: { ACC_TOKEN: `${secret}-2`, ACC_NEW: 'x' } } });

  await openHistory(space, emp);
  await seen(row('custom_env'), '改动记录里没有环境变量那一条', 15_000);
  const env = await row('custom_env').innerText();
  assert.ok(env.includes('ACC_NEW') && env.includes('ACC_TOKEN') && env.includes('加了') && env.includes('改了'), `环境变量那条不对: ${env}`);
  assert.equal(await page.locator('li[data-revision-action="env_read"]').count(), 0, '还没读过就有读取记录');

  await press(page.getByRole('tab', { name: '环境变量', exact: true }));
  await waitFor(async () => (await must('GET', `/team/v1/employees/${emp.id}/revisions`, { token: me.token }))
    .revisions.some((r) => r.action === 'env_read'), '打开环境变量页签后服务端没有读取记录');
  await press(page.getByRole('tab', { name: '设置', exact: true }));
  await press(page.getByRole('tab', { name: '改动记录', exact: true }));
  const read = page.locator('li[data-revision-action="env_read"]').first();
  await seen(read, '读取环境变量后没有读取记录', 15_000);
  const text = await read.innerText();
  assert.ok(text.includes('读取了环境变量的值') && text.includes('ACC_TOKEN'), `读取那条不对: ${text}`);
  assert.ok(!(await page.locator('body').innerText()).includes(secret), '改动记录里露出了环境变量的值');
});

test(acc.case('D-417', '数字员工经 employee_update 改了别的员工的指令 → 标「数字员工经工具修改」，能回到那个任务和那次执行记录'),
  { skip: !WEEKLY && '每周档' }, async () => {
    const me = await login(USER, PASSWORD);
    const space = await createSpace(me.token);
    const model = await labModel(me.token, space.id);
    const worker = await createEmployee(me.token, space.id, { access: 'space', model });
    const target = await createEmployee(me.token, space.id, { instructions: 'acc-before' });
    const secret = accName('d417');
    const issue = await must('POST', `/team/v1/spaces/${space.id}/issues`, {
      token: me.token,
      body: {
        title: accName('issue'), assignee_type: 'employee', assignee_id: worker.id,
        description: `Use the kwork_team tools: call employee_update on the digital employee \`${target.name}\` `
          + `(id ${target.id}) and set its instructions to exactly \`${secret}\`. Do nothing else.`,
      },
    });
    const deadline = Date.now() + 480_000;
    let run;
    while (Date.now() < deadline) {
      run = (await must('GET', `/team/v1/issues/${issue.id}/runs`, { token: me.token }))
        .find((r) => ['completed', 'failed', 'cancelled'].includes(r.status));
      if (run) break;
      await new Promise((r) => setTimeout(r, 3_000));
    }
    assert.equal(run?.status, 'completed', `运行没成功: ${run?.status ?? '没结束'}`);

    await openHistory(space, target);
    const ins = row('instructions');
    await seen(ins, '改动记录里没有指令那一条', 15_000);
    const text = await ins.innerText();
    assert.ok(text.includes('数字员工经工具修改') && text.includes(worker.name), `指令那条没标是数字员工改的: ${text}`);
    await press(ins.getByRole('button', { name: '执行记录', exact: true }));
    await seen(page.getByRole('dialog'), '点「执行记录」没有打开执行记录');
    await page.keyboard.press('Escape');
    await press(ins.getByRole('button', { name: new RegExp(issue.identifier) }));
    await waitFor(async () => (await hash()) === `#/team/${space.id}/issues/${issue.id}`, '点任务没有进到那个任务');
  });

test(acc.case('D-418', '改动记录页签开着时经接口改并发上限 → 不刷新就出现新的一条'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  await openHistory(space, emp);
  await seen(page.getByText('还没有配置改动。', { exact: true }), '新员工的改动记录不是空的', 15_000);
  await must('PATCH', `/team/v1/employees/${emp.id}`, { token: me.token, body: { max_concurrent: 2 } });
  await seen(row('max_concurrent'), '新的改动没有实时出现', 15_000);
  const text = await row('max_concurrent').innerText();
  assert.ok(text.includes('修改了并发上限') && text.includes('6') && text.includes('2'), `并发上限那条不对: ${text}`);
});

test(acc.case('D-419', '换头像 → 改动记录里一条「修改了头像」，没有新旧值；原样再存不多一条'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  await openHistory(space, emp);
  await seen(page.getByText('还没有配置改动。', { exact: true }), '新员工的改动记录不是空的', 15_000);
  const avatar = `data:image/png;base64,${'A'.repeat(64)}`;
  await must('PATCH', `/team/v1/employees/${emp.id}`, { token: me.token, body: { avatar } });
  await seen(row('avatar'), '头像改动没有实时出现', 15_000);
  const text = await row('avatar').innerText();
  assert.ok(text.includes('修改了头像'), `头像那条不对: ${text}`);
  assert.ok(!text.includes('→') && !text.includes('AAAA'), `头像那条不该有新旧值: ${text}`);
  await must('PATCH', `/team/v1/employees/${emp.id}`, { token: me.token, body: { avatar } });
  await page.waitForTimeout(1500);
  assert.equal(await page.locator('li[data-revision-field="avatar"]').count(), 1, '原样再存多记了一条');
});
