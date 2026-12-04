// D-2263 列压到最窄时状态名不折行；D-902 新建任务「创建后交给 X」。
// 管理员补上后可以保存（照 Multica #9388）。
// D-2088 交接去向的文案（照 Multica #9414）。
// 团队空间、项目、任务经控制面对外接口准备，团队空间收尾经接口删掉（连同其中的工作流、状态、任务）。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';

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

async function login() {
  const r = await api('POST', '/auth/login', { body: { username: USER, password: PASSWORD } });
  return String(r.node_token);
}

/** 带用户 id 的登录（要把人加进空间、或用临时号时用） */
async function loginAs(username = USER, password = PASSWORD) {
  const r = await api('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

/** 我在这个团队空间里的成员行：id 和显示名 */
async function myself(token, space) {
  const m = (await api('GET', `/team/v1/spaces/${space.id}/members`, { token })).find((x) => x.role === 'owner');
  return { id: m.user_id, name: m.display_name || m.username };
}

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
}

async function createSpace(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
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
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

async function openProject(space, project) {
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await page.getByRole('heading', { level: 2, name: new RegExp(project.title) }).waitFor();
}

/** 建 acc- 工作流（进行中、待验收，`handoffs` 给某几列设交接），让这些项目都用它 */
async function sharedFlow(token, space, projects, handoffs = {}) {
  const steps = ['in_progress', 'in_review'].map((k) => ({ status_key: k, ...(handoffs[k] ? { handler: handoffs[k] } : {}) }));
  if (handoffs.todo) steps.unshift({ status_key: 'todo', handler: handoffs.todo });
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, { token, body: { name: accName('flow'), steps } });
  for (const p of projects) await api('POST', `/team/v1/projects/${p.id}/workflow`, { token, body: { workflow_id: flow.id } });
  return flow;
}

async function openWorkflows(space, query = '') {
  await go(page, `#/settings?space=${space.id}&team=workflows${query}`);
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
}

test(acc.case('D-2088', '工作流编辑器给一列选「交给数字员工」→ 显示完成和返工去向字段与简报预览'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    token, body: { name: accName('flow'), steps: [{ status_key: 'in_progress' }, { status_key: 'in_review' }] },
  });
  await openWorkflows(space, `&workflow=${flow.id}`);
  await press(page.getByRole('button', { name: /^进行中/ }));
  await press(page.getByRole('radio', { name: /交给数字员工/ }));
  await page.getByText('完成时改为', { exact: true }).waitFor();
  await page.getByText('需要返工时改为', { exact: true }).waitFor();
  await page.getByRole('button', { name: '预览数字员工收到的说明', exact: true }).waitFor();
  assert.equal(await page.getByText('处理人会按这里的设置更新任务状态。', { exact: true }).count(), 0);
});

test(acc.case('D-2096', '工作流交接选数字员工 / 成员：带搜索的弹出列表、有头像，成员列表第一项是项目负责人'), async () => {
  const me = await loginAs();
  const space = await createSpace(me.token);
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    token: me.token, body: { name: accName('flow'), steps: [{ status_key: 'in_progress' }, { status_key: 'in_review' }] },
  });
  await openWorkflows(space, `&workflow=${flow.id}`);
  await press(page.getByRole('button', { name: /^进行中/ }));

  await press(page.getByRole('radio', { name: /交给数字员工/ }));
  const empField = page.getByRole('button', { name: '选择数字员工', exact: true });
  // 外框跟同一面板里「完成后进入」的下拉一样（高度、圆角、字号）
  const shape = (el) => el.evaluate((n) => {
    const st = getComputedStyle(n);
    return { height: n.getBoundingClientRect().height, radius: st.borderTopLeftRadius, font: st.fontSize };
  });
  assert.deepEqual(await shape(empField), await shape(page.getByRole('button', { name: '完成后进入', exact: true })), '「选择数字员工」和「完成后进入」两个框长得不一样');
  await press(empField);
  const empList = page.getByRole('listbox', { name: '选择数字员工' });
  await empList.waitFor();
  await empList.locator('xpath=..').getByPlaceholder('搜索…', { exact: true }).waitFor();
  const empRow = empList.locator(`[role="option"][data-value="employee:${emp.id}"]`);
  await empRow.locator('[data-avatar]').waitFor();
  await press(empRow);
  await empList.waitFor({ state: 'detached' });
  await empField.locator('[data-avatar]').waitFor();
  assert.ok((await empField.innerText()).includes(emp.name), '选中后框里没显示这个数字员工');

  await press(page.getByRole('radio', { name: /^交给成员/ }));
  await press(page.getByRole('button', { name: '选择成员', exact: true }));
  const memberList = page.getByRole('listbox', { name: '选择成员' });
  await memberList.waitFor();
  assert.equal((await memberList.getByRole('option').first().innerText()).trim(), '项目负责人', '成员列表第一项不是「项目负责人」');
  await memberList.locator(`[role="option"][data-value="member:${me.userId}"] [data-avatar]`).waitFor();
});

test(acc.case('D-902', '新建任务：项目工作流的待办交给项目负责人时写「创建后交给 X」，选了负责人或换到不交接的状态就不写'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const me = await myself(token, space);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, {
    token, body: { title: accName('proj'), lead_type: 'member', lead_id: me.id },
  });
  await sharedFlow(token, space, [project], { todo: { type: 'project_lead' } });
  await openProject(space, project);
  await press(page.getByRole('button', { name: '任务', exact: true }));

  const todo = page.getByRole('region', { name: '待办', exact: true });
  await press(todo.getByRole('button', { name: '在「待办」里新建任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  const hint = dialog.getByTestId('create-handoff-hint');
  await dialog.getByText(`创建后交给 ${me.name}（项目负责人）`, { exact: true }).waitFor();
  await press(dialog.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('option', { name: new RegExp(me.name) }).first());
  await until(async () => (await hint.count()) === 0, '选了负责人后还写着「创建后交给」');
  await press(dialog.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('option', { name: /^无负责人/ }));
  await dialog.getByText(`创建后交给 ${me.name}（项目负责人）`, { exact: true }).waitFor();
  await press(dialog.getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('option', { name: /^进行中/ }));
  await until(async () => (await hint.count()) === 0, '状态改成进行中后还写着「创建后交给」');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
});

test(acc.case('D-2055', '没项目的任务右键「状态」：子菜单顶上写「默认工作流 状态 · 无项目」，只列 Default 的步骤，不列命名工作流独有的状态；从命名工作流项目移出、仍在独有状态上的任务，子菜单仍列出这个状态并勾着'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const ship = accName('ship');
  const named = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    token, body: { name: accName('flow'), steps: [{ status_key: 'in_progress' }, { new_status: { name: ship } }] },
  });
  const shipKey = named.steps.find((s) => s.status_key.startsWith('acc_')).status_key;
  const loose = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title: accName('loose'), status: 'in_progress' } });

  await go(page, `#/team/${space.id}/issues`);
  const row = page.locator(`[data-issue-id="${loose.id}"]`).first();
  await row.click({ button: 'right' });
  const menu = page.getByRole('menu').last();
  await press(menu.getByRole('menuitem', { name: '状态', exact: true }));
  await page.getByText('默认工作流 状态 · 无项目', { exact: true }).waitFor();
  assert.equal(await page.getByRole('menuitem', { name: new RegExp(ship) }).count(), 0, '没项目的任务右键「状态」里还有命名工作流的状态');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // 只能在用命名工作流的项目里走到 X，再移出项目（保持当前状态）；没项目的任务直接设成 X 会被拒
  const shipper = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token, body: { title: accName('shipper') } });
  await api('POST', `/team/v1/projects/${shipper.id}/workflow`, { token, body: { workflow_id: named.id } });
  const moved = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token, body: { title: accName('kept'), project_id: shipper.id, status: shipKey },
  });
  await api('PATCH', `/team/v1/issues/${moved.id}`, { token, body: { project_id: null } });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${moved.id}"]`).first().click({ button: 'right' });
  await press(page.getByRole('menu').last().getByRole('menuitem', { name: '状态', exact: true }));
  const kept = page.getByRole('menuitem', { name: new RegExp(ship) });
  await kept.waitFor();
  assert.equal(await kept.locator('.lucide-check').count(), 1, '任务已在命名工作流的状态上，但下拉里没有勾着它');
});

test(acc.case('D-2060', '项目页只有右侧工作流入口；按钮只写名字，悬停和「切换工作流」中的选项显示交接数'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token, body: { title: accName('proj') } });
  const flow = await sharedFlow(token, space, [project], { in_review: { type: 'project_lead' } });
  await openProject(space, project);
  await press(page.getByRole('button', { name: '任务', exact: true }));

  const properties = page.getByRole('button', { name: '属性', exact: true }).and(page.locator('[aria-pressed]'));
  const wasClosed = await properties.getAttribute('aria-pressed') === 'false';
  if (wasClosed) await properties.click();
  try {
    const options = { name: `工作流：${flow.name}`, exact: true };
    const trigger = page.getByRole('complementary').getByRole('button', options);
    await trigger.waitFor();
    assert.equal(await trigger.getAttribute('title'), `${flow.name} · 1 步自动交接`, '悬停提示没写交接数');
    assert.ok(!(await trigger.innerText()).includes('自动交接'), '触发器里还写着交接数，会抢名字的宽度');
    assert.equal(await page.getByRole('button', options).count(), 1, '项目页重复显示工作流入口');
    await press(trigger);
    await page.getByRole('menuitem', { name: '切换工作流', exact: true }).press('ArrowRight');
    const item = page.getByRole('menuitem').filter({ hasText: flow.name }).first();
    await item.waitFor();
    assert.equal((await item.innerText()).split('\n')[1], `${flow.steps.length} 个状态 · 1 步自动交接`, '工作流选项第二行的状态或交接数不正确');
  } finally {
    await page.keyboard.press('Escape');
    if (wasClosed) await properties.click();
  }
});

test(acc.case('D-2263', '项目看板列压到最窄 220px、列头露出「交给…」时，「进行中」仍是一行，列头不超出列宽'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token, body: { title: accName('proj') } });
  await sharedFlow(token, space, [project]);
  await openProject(space, project);
  await press(page.getByRole('button', { name: '任务', exact: true }));

  const column = page.getByRole('region', { name: '进行中', exact: true });
  await column.evaluate((el) => { el.style.maxWidth = '220px'; });
  const header = column.locator('header');
  await header.hover();
  await column.getByRole('button', { name: '交给…', exact: true }).waitFor();
  const m = await header.evaluate((el) => {
    const label = [...el.querySelectorAll('span')].find((x) => x.textContent === '进行中');
    return {
      labelHeight: label?.getBoundingClientRect().height ?? -1,
      lineHeight: parseFloat(getComputedStyle(el).lineHeight),
      scroll: el.scrollWidth,
      client: el.clientWidth,
    };
  });
  assert.ok(m.labelHeight > 0 && m.labelHeight <= m.lineHeight + 1, `「进行中」折行了：高 ${m.labelHeight}px，单行 ${m.lineHeight}px`);
  assert.ok(m.scroll <= m.client, `列头内容超出列宽：${m.scroll} > ${m.client}`);
});
