// Team · 补齐（桌面）：D-245 任务标题旁「在等什么」、任务列表上的唤醒小标、自动化投递「重放」。
// 团队空间、数字员工、任务、唤醒、自动化经控制面对外接口准备，收尾经接口停运行、删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
const cleanups = [];

async function api(method, path, { token, body, raw } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (raw) return json;
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function login(username, password) {
  const r = await api('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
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

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

test(acc.case('D-245', '任务标题旁显示在等什么、任务列表行上有唤醒小标；自动化投递能重放'), async () => {
  const me = await login(USER, PASSWORD);
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token: me.token, body: { name, slug: name } });
  const emps = [];
  let apId = null;
  cleanups.push(async () => {
    if (apId) {
      for (const row of await api('GET', `/team/v1/autopilots/${apId}/runs`, { token: me.token })) {
        if (!row.run_id) continue;
        const run = await api('GET', `/team/v1/runs/${row.run_id}`, { token: me.token });
        if (['deferred', 'queued', 'dispatched', 'running', 'waiting_local_directory'].includes(run.status)) {
          await api('POST', `/team/v1/runs/${row.run_id}/cancel`, { token: me.token });
        }
      }
    }
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token: me.token });
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  emps.push(emp);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('wait-issue') } });
  const wakeups = `/team/v1/issues/${issue.id}/wakeups`;
  const at = new Date(Date.now() + 3600_000).toISOString();
  await api('POST', wakeups, { token: me.token, body: { employee_id: emp.id, instruction: 'acc-定时看看', kind: 'at', at } });
  await api('POST', wakeups, {
    token: me.token, body: { employee_id: emp.id, instruction: 'acc-有人回复再看', event_types: ['comment.created'] },
  });

  // 标题旁：等事件的规则优先，「<数字员工> 在等回复」+1，点它滚到侧栏唤醒区
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const chip = page.getByTestId('wakeup-header-chip');
  await chip.waitFor();
  await until(async () => {
    const text = await chip.innerText();
    return text.includes(`${emp.name} 在等回复`) && text.includes('+1');
  }, '标题旁没显示「在等回复 +1」');
  await press(chip);
  await page.getByRole('region', { name: '唤醒', exact: true }).waitFor();

  // 任务列表：这一行有唤醒小标，最早到点的定时排第一条
  await go(page, `#/team/${space.id}/issues`);
  const cue = page.locator(`[data-issue-id="${issue.id}"]`).getByTestId('wakeup-cue').first();
  await cue.waitFor();
  await until(async () => {
    const text = await cue.innerText();
    return text.includes(`唤醒 ${emp.name}`) && text.includes('+1');
  }, '任务行上没有唤醒小标');

  // 自动化：暂停时进来的 Webhook 投递被忽略；恢复后在详情里点「重放」→ 运行历史多一条来源 Webhook 的运行
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee', assignee_id: emp.id, execution_mode: 'run_only' },
  });
  apId = ap.id;
  const trig = await api('POST', `/team/v1/autopilots/${ap.id}/triggers`, { token: me.token, body: { kind: 'webhook' } });
  await api('PATCH', `/team/v1/autopilots/${ap.id}`, { token: me.token, body: { status: 'paused' } });
  const ignored = await api('POST', trig.webhook_path, { body: { event: 'acc.ping' }, raw: true });
  assert.equal(ignored.status, 'ignored');
  await api('PATCH', `/team/v1/autopilots/${ap.id}`, { token: me.token, body: { status: 'active' } });

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const deliveries = page.getByRole('region', { name: 'Webhook 投递', exact: true });
  await press(deliveries.getByRole('button', { name: '重放', exact: true }));
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  await until(async () => (await history.getByText('Webhook', { exact: true }).count()) === 1, '重放后运行历史没出现来源 Webhook 的运行');
  const runs = await api('GET', `/team/v1/autopilots/${ap.id}/runs`, { token: me.token });
  assert.equal(runs.filter((r) => r.source === 'webhook' && r.status !== 'ignored').length, 1);
});
