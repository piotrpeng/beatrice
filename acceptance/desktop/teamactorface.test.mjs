// Team · 头像和名字处处一致（ADR-0030）：D-2014 换头像、改名后，项目页和小队页不刷新也跟着变。
// 团队空间、数字员工、项目、小队经控制面对外接口准备；收尾删团队空间，再删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, ensureLoggedIn, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
const cleanups = [];
const aiUsers = [];

async function must(method, path, { token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

before(async () => {
  ({ page } = await app());
  await ensureLoggedIn(page);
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

/** 页面上某个容器里数字员工头像用的是头像库哪一张（`<系列>/<名字>`） */
async function presetIn(container) {
  const face = container.locator('[data-avatar="employee"]').first();
  await face.waitFor();
  return face.getAttribute('data-avatar-preset');
}

async function eventually(read, expected, label, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await read().catch(() => undefined);
    if (last === expected) return;
    await page.waitForTimeout(300);
  }
  assert.equal(last, expected, label);
}

test(acc.case('D-2014', '换数字员工头像、改名后，项目页负责人和小队页 leader 不刷新也跟着变'), async () => {
  const { node_token: token } = await must('POST', '/auth/login', { body: { username: USER, password: PASSWORD } });
  const name = accName('team');
  const space = await must('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => must('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  const emp = await must('POST', `/team/v1/spaces/${space.id}/employees`, {
    token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, avatar: 'preset:ai-models/Claude' },
  });
  aiUsers.push(emp.username);
  const project = await must('POST', `/team/v1/spaces/${space.id}/projects`, {
    token, body: { title: accName('proj'), lead_type: 'employee', lead_id: emp.id },
  });
  const squad = await must('POST', `/team/v1/spaces/${space.id}/squads`, { token, body: { name: accName('squad'), leader_id: emp.id } });

  // 项目页：这一行负责人、负责人下拉里它那一项，都是选的那张
  await go(page, `#/team/${space.id}/projects`);
  const projectRow = page.locator(':is(tr, [data-testid="project-card"])', { hasText: project.title }).first();
  assert.equal(await presetIn(projectRow), 'ai-models/Claude', '项目页负责人头像应是头像库里的 Claude');
  await press(projectRow.locator('[data-avatar="employee"]').first());
  const option = page.getByRole('option', { name: emp.name });
  assert.equal(await presetIn(option), 'ai-models/Claude', '负责人下拉里它那一项应是 Claude');
  await page.keyboard.press('Escape');

  // 小队页：leader 头像是同一张，名字是原名
  await go(page, `#/team/${space.id}/squads`);
  const squadRow = page.locator('tr', { hasText: squad.name }).first();
  assert.equal(await presetIn(squadRow), 'ai-models/Claude', '小队页 leader 头像应是 Claude');
  await squadRow.getByText(emp.name, { exact: true }).waitFor();

  // 不刷新页面，经接口换头像、改名
  const renamed = accName('emp');
  await must('PATCH', `/team/v1/employees/${emp.id}`, { token, body: { avatar: 'preset:ai-models/Codex', name: renamed } });
  await eventually(() => presetIn(squadRow), 'ai-models/Codex', '小队页 leader 头像应变成 Codex');
  await eventually(() => squadRow.getByText(renamed, { exact: true }).count().then((n) => n > 0), true, '小队页 leader 名字应变成新名字');

  await go(page, `#/team/${space.id}/projects`);
  assert.equal(await presetIn(projectRow), 'ai-models/Codex', '项目页负责人头像应变成 Codex');
});
