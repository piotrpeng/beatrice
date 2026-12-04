// Team · 性能 · 其余页面（桌面）：D-1860 ~ D-1865、D-1867（D-1866、D-1868、D-1869 在清单里写明不走端到端）。
// 小队 / 技能 / 自动化 / 目标 / 员工页的列表走一份缓存：切走再回来不重新请求、第一眼就有内容；别处的改动经实时事件刷新；长列表只画看得见的行。
// 团队空间、数字员工、技能、自动化、目标、小队经控制面对外接口准备；收尾删团队空间和数字员工的 AI 账号。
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

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

async function createEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createSquad = (space, lead) => api('POST', `/team/v1/spaces/${space.id}/squads`, { body: { name: accName('squad'), leader_id: lead.id } });
const createSkill = (space, name = accName('skill')) =>
  api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name, description: 'acc 技能', content: '# acc' } });
const createAutopilot = (space, emp, title = accName('ap')) =>
  api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    body: { title, description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee', assignee_id: emp.id, execution_mode: 'run_only' },
  });
const createGoal = (space, emp) =>
  api('POST', `/team/v1/spaces/${space.id}/goals`, {
    body: {
      title: accName('goal'),
      description: 'acc：验收用例，什么都不用做：不建任务、不改文件，不调 goal_submit / goal_stop，直接结束运行。',
      done_when: '提出人在这个目标下留言 `acc-done`。',
      token_budget: 1_000_000,
      owner_type: 'employee',
      owner_id: emp.id,
    },
  });

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token) };
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

/** 每个页面：[hash 片段, 列表接口路径片段, 一行里该有的字] */
async function roundTrip(space, pages) {
  const requests = [];
  const onRequest = (req) => {
    if (req.method() === 'GET') requests.push(req.url());
  };
  page.on('request', onRequest);
  try {
    for (const { hash, text } of pages) {
      await go(page, `#/team/${space.id}/${hash}`);
      await page.getByText(text, { exact: true }).first().waitFor();
    }
    // 回到每个页面：行第一次出现的那一刻离切换不超过半秒，且这段时间里没有再取列表
    for (const { hash, text, list } of pages) {
      await go(page, `#/team/${space.id}/${pages.find((p) => p.hash !== hash).hash}`);
      requests.length = 0;
      const started = Date.now();
      await go(page, `#/team/${space.id}/${hash}`);
      await page.getByText(text, { exact: true }).first().waitFor({ timeout: 500 });
      assert.ok(Date.now() - started < 1_500, `回到「${hash}」后内容出现太慢`);
      await page.waitForTimeout(800);
      const again = requests.filter((u) => u.includes(list));
      assert.deepEqual(again, [], `回到「${hash}」又请求了一次列表：${again.join(', ')}`);
    }
  } finally {
    page.off('request', onRequest);
  }
}

test(acc.case('D-1860', '小队 / 技能 / 自动化三个页面来回切：回到每个页面第一眼就有内容（半秒内），且不再重新请求列表'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const squad = await createSquad(space, emp);
  const skill = await createSkill(space);
  const ap = await createAutopilot(space, emp);
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`));
  await roundTrip(space, [
    { hash: 'squads', text: squad.name, list: `/spaces/${space.id}/squads` },
    { hash: 'skills', text: skill.name, list: `/spaces/${space.id}/skills` },
    { hash: 'autopilots', text: ap.title, list: `/spaces/${space.id}/autopilots` },
  ]);
});

test(acc.case('D-1861', '目标 / 数字员工两个页面来回切：回到每个页面第一眼就有内容（半秒内），且不再重新请求列表'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const goal = await createGoal(space, emp);
  await roundTrip(space, [
    { hash: 'goals', text: goal.title, list: `/spaces/${space.id}/goals` },
    { hash: 'employees', text: emp.name, list: `/spaces/${space.id}/employees` },
  ]);
});

test(acc.case('D-1862', '开着小队列表，别处把一个小队改名：1.5 秒内列表换成新名字，旧名字不在了'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const squad = await createSquad(space, emp);
  await go(page, `#/team/${space.id}/squads`);
  await page.getByText(squad.name, { exact: true }).first().waitFor();
  const renamed = accName('squad-new');
  await api('PATCH', `/team/v1/squads/${squad.id}`, { body: { name: renamed } });
  await page.getByText(renamed, { exact: true }).first().waitFor({ timeout: 1_500 });
  assert.equal(await page.getByText(squad.name, { exact: true }).count(), 0, '列表里还留着旧名字');
});

test(acc.case('D-1863', '开着自动化列表，别处把一条自动化暂停：1.5 秒内这一行显示「已暂停」，另一条仍是「启用」'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const a = await createAutopilot(space, emp);
  const b = await createAutopilot(space, emp);
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${a.id}`), () => api('DELETE', `/team/v1/autopilots/${b.id}`));
  await go(page, `#/team/${space.id}/autopilots`);
  const row = (ap) => page.getByRole('row').filter({ hasText: ap.title });
  await seen(row(a).getByText('启用', { exact: true }).first(), '暂停前这一行没有显示「启用」');
  await api('PATCH', `/team/v1/autopilots/${a.id}`, { body: { status: 'paused' } });
  await row(a).getByText('已暂停', { exact: true }).first().waitFor({ timeout: 1_500 });
  assert.equal(await row(b).getByText('已暂停', { exact: true }).count(), 0, '没暂停的那条也显示成已暂停');
});

/** 滚到列表底部：前后各取一次已画出的行，确认画出的行换了批、总数远小于条数，且真的到了底 */
async function scrollToBottom(rowText) {
  return page.evaluate(async (needle) => {
    const rows = () => [...document.querySelectorAll('tbody tr')].filter((r) => r.textContent.includes(needle)).map((r) => r.textContent.trim());
    const first = rows();
    let box = document.querySelector('tbody tr');
    while (box && !(box.scrollHeight > box.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    if (!box) return { error: '找不到列表的滚动容器' };
    box.scrollTop = box.scrollHeight;
    await new Promise((r) => setTimeout(r, 600));
    box.scrollTop = box.scrollHeight;
    await new Promise((r) => setTimeout(r, 600));
    const last = rows();
    return { first, last, atBottom: box.scrollTop + box.clientHeight >= box.scrollHeight - 2 };
  }, rowText);
}

function assertScrolledThrough(result, total, what) {
  assert.ok(!result.error, result.error);
  assert.ok(result.atBottom, `${what}没有滚到底`);
  assert.ok(result.last.length < total, `${what}把 ${total} 行全画出来了（${result.last.length}），没有只画看得见的`);
  assert.ok(result.last.some((r) => !result.first.includes(r)), `${what}滚到底后画出的还是最初那几行`);
}

test(acc.case('D-1864', '技能列表有 60 个 skill：能一路滚到底，滚到底后画出的行换了一批，页面上同时画出的行远少于 60'), async () => {
  const space = await createSpace();
  const prefix = accName('skill');
  for (let i = 0; i < 60; i += 1) await createSkill(space, `${prefix}-${String(i).padStart(2, '0')}`);
  await go(page, `#/team/${space.id}/skills`);
  await page.getByText(prefix, { exact: false }).first().waitFor();
  assertScrolledThrough(await scrollToBottom(prefix), 60, '技能列表');
});

test(acc.case('D-1865', '自动化列表有 55 条：能一路滚到底，滚到底后画出的行换了一批，页面上同时画出的行远少于 55'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const prefix = accName('ap');
  for (let i = 0; i < 55; i += 1) {
    const ap = await createAutopilot(space, emp, `${prefix}-${String(i).padStart(2, '0')}`);
    cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`));
  }
  await go(page, `#/team/${space.id}/autopilots`);
  await page.getByText(prefix, { exact: false }).first().waitFor();
  assertScrolledThrough(await scrollToBottom(prefix), 55, '自动化列表');
});

test(acc.case('D-1867', '开着自动化页的「唤醒」页签，别处给一个任务新建一条唤醒规则：1.5 秒内清单多出这一条，不用切页签'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = (title) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title } });
  const wake = (i, instruction) =>
    api('POST', `/team/v1/issues/${i.id}/wakeups`, { body: { employee_id: emp.id, instruction, event_types: ['comment.created'], mode: 'continuous' } });
  await wake(await issue(accName('issue')), 'acc-第一条');
  await go(page, `#/team/${space.id}/autopilots?tab=wakeups`);
  const rows = page.getByTestId('workspace-wakeups').getByTestId('wakeup-inventory-row');
  await rows.first().waitFor();
  assert.equal(await rows.count(), 1, '起始应只有一条规则');
  await wake(await issue(accName('issue')), 'acc-第二条');
  const deadline = Date.now() + 1_500;
  while ((await rows.count()) < 2 && Date.now() < deadline) await page.waitForTimeout(100);
  assert.equal(await rows.count(), 2, '新建规则后 1.5 秒内清单没有多出一条');
});
