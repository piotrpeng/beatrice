// 规则版本的暂停 / 恢复、默认时区和时区常用组、远期运行的「约 N 个月 / 年后」。
// 运行历史里 Webhook 运行的事件预览。
// 团队空间、数字员工、临时号经控制面对外接口准备；自动化触发出来的运行立刻经接口停掉，收尾删空间、删 AI 账号和临时号。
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

/** 团队空间 + 一个「整个团队空间」可调用的数字员工；收尾先删空间，再删数字员工的 AI 账号。 */
async function spaceWithEmployee(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token });
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return { space, emp };
}

/** 停掉这条自动化触发出来的运行，不让数字员工真跑。 */
async function stopRuns(token, autopilotId) {
  for (const row of await api('GET', `/team/v1/autopilots/${autopilotId}/runs`, { token })) {
    if (!row.run_id) continue;
    const run = await api('GET', `/team/v1/runs/${row.run_id}`, { token });
    if (['deferred', 'queued', 'dispatched', 'running', 'waiting_local_directory'].includes(run.status)) {
      await api('POST', `/team/v1/runs/${row.run_id}/cancel`, { token });
    }
  }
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

const TEMPLATE_TITLES = ['每日新闻摘要', 'PR review 提醒', 'Bug 分诊', '每周进度报告', '依赖审计', '文档检查'];

// D-375 列表短时间、窄视口两行、唤醒页签人话与计数；D-376 运行历史的失败原因用任务页文案（每周档）。
import { WEEKLY } from './desktop.mjs';

/** 把页面视口模拟成 width × height 跑 fn（只改渲染视口，不动 dev 窗口本身），跑完还原。 */
async function withViewport(width, height, fn) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
    await fn();
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await cdp.detach();
  }
}

test(acc.case('D-375', '自动化列表时间用短格式，窄视口名称下写执行者和时间表、状态只留开关；唤醒页签规则写人话、页头计数跟着页签'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'run_only',
      triggers: [{ kind: 'schedule', cron_expression: '0 9 1 1 *', timezone: 'Asia/Shanghai' }] },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token }));
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('issue') } });
  const wakeups = `/team/v1/issues/${issue.id}/wakeups`;
  await api('POST', wakeups, { token: me.token, body: { employee_id: emp.id, instruction: 'acc-年度检查', kind: 'cron',
    cron_expression: '0 9 1 1 *', timezone: 'Asia/Shanghai' } });
  await api('POST', wakeups, { token: me.token, body: { employee_id: emp.id, instruction: 'acc-每小时看看', kind: 'every',
    interval_seconds: 3600 } });

  await go(page, `#/team/${space.id}/autopilots`);
  const row = page.getByRole('row').filter({ hasText: ap.title });
  await withViewport(1400, 900, async () => {
    await row.waitFor();
    await until(async () => (await row.getByRole('cell').count()) === 9, '宽视口列表不是 9 列');
    const cells = (await row.getByRole('cell').allInnerTexts()).map((x) => x.trim());
    assert.match(cells[6], /^(\d{4}年)?1月1日 09:00$/, `下次运行不是短格式：${cells[6]}`);
    assert.match(cells[8], /^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/, `创建时间不是「10月26日 05:49」格式：${cells[8]}`);
  });
  await withViewport(900, 800, async () => {
    await until(async () => (await row.getByRole('cell').count()) === 3, '窄视口列表没有收成 名称 / 状态 / 下次运行 三列');
    const name = await row.getByRole('cell').first().innerText();
    assert.ok(name.includes(ap.title) && name.includes(`${emp.name} · 每年 1 月 1 日 09:00`), `名称下没有「执行者 · 时间表」：${name}`);
    assert.equal(await row.getByText('仅运行', { exact: true }).count(), 0, '窄视口还显示模式');
    assert.equal(await row.getByText('启用', { exact: true }).count(), 0, '窄视口状态还带文字');
    await seen(row.getByRole('switch'), '窄视口状态列没有开关');
  });

  await seen(page.getByText('共 1 条', { exact: true }), '自动化页签页头没有「共 1 条」');
  await press(page.getByRole('radio', { name: '唤醒', exact: true }));
  const inventory = await api('GET', `/team/v1/spaces/${space.id}/wakeups?scope=active`, { token: me.token });
  assert.equal(inventory.total, 2, `唤醒清单不是 2 条：${inventory.total}`);
  await seen(page.getByText('共 2 条', { exact: true }), '唤醒页签页头没有跟着变成「共 2 条」');
  const rule = page.getByTestId('wakeup-inventory-row').filter({ hasText: '每年' });
  await seen(rule.getByText('每年 1 月 1 日 09:00 · 上海', { exact: true }), '唤醒规则列没有写成人话');
  assert.ok(!(await rule.innerText()).includes('0 9 1 1 *'), '唤醒规则列还露出 cron 原文');
});

// D-385 列表「上次运行」状态点、失败跳详情、详情「最近一次运行失败」与失败行展开；空空间页头按钮、执行者下拉同宽、模板两栏。
// D-386 失败行的「错误详情」与「重试」（每周档：要等真实的 SVN 检出失败）。

/** 元素是否整个落在视口里 */
const inView = (locator) => locator.evaluate((el) => {
  const r = el.getBoundingClientRect();
  return r.top >= 0 && r.top < window.innerHeight;
});

test(acc.case('D-385', '自动化列表「上次运行」带状态点，失败点进详情有「最近一次运行失败」、失败行可展开；空空间页头有新建按钮，执行者下拉同宽，模板两栏'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);

  await go(page, `#/team/${space.id}/autopilots`);
  await page.getByText('还没有自动化', { exact: true }).waitFor();
  await press(page.getByRole('button', { name: '新建自动化', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建自动化' });
  const assignee = dialog.getByRole('button', { name: '执行者', exact: true });
  await press(assignee);
  const picker = page.getByRole('listbox', { name: '执行者' }).locator('..');
  // 弹层浮入动画带缩放，没播完量到的宽度偏小；等动画结束再量
  await picker.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  const pickerBox = await picker.boundingBox();
  const triggerBox = await assignee.boundingBox();
  assert.ok(Math.abs(pickerBox.width - triggerBox.width) <= 2, `执行者下拉 ${pickerBox.width}px，触发框 ${triggerBox.width}px`);
  await page.keyboard.press('Escape');
  await page.getByRole('listbox', { name: '执行者' }).waitFor({ state: 'detached' });
  await press(dialog.getByRole('radio', { name: '模板', exact: true }));
  const tops = new Set();
  for (const title of TEMPLATE_TITLES) {
    const box = await dialog.getByRole('button').filter({ hasText: title }).boundingBox();
    tops.add(Math.round(box.y));
  }
  assert.equal(tops.size, 3, `模板卡片没有排成两栏三行：${[...tops].join(',')}`);
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await dialog.waitFor({ state: 'detached' });

  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'run_only' },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token }));
  const run = await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });
  cleanups.push(() => stopRuns(me.token, ap.id));
  await api('POST', `/team/v1/runs/${run.run_id}/cancel`, { token: me.token }).catch(() => {});
  await until(async () => (await api('GET', `/team/v1/autopilots/${ap.id}`, { token: me.token })).last_run_status === 'failed',
    '停掉运行后自动化的上次运行没有变成失败', 30_000);

  await go(page, `#/team/${space.id}/autopilots`);
  const row = page.getByRole('row').filter({ hasText: ap.title });
  await row.waitFor();
  await seen(row.locator('[data-avatar="employee"]'), '执行者列没有头像');
  const last = row.locator('[data-last-run="failed"]');
  await until(async () => /^失败 · /.test((await last.innerText()).trim()), '「上次运行」没有写「失败 · 时间」');
  const tip = await last.getAttribute('aria-description');
  assert.ok(/^[^\x00-\x7F]/.test(tip ?? ''), `「上次运行」悬停不是中文原因：${tip}`);
  await press(last);
  await until(async () => (await hash()).endsWith(`/autopilots/${ap.id}`), '点「上次运行」没有进到详情');
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  await history.waitFor();
  await until(() => inView(history), '从列表点进来「运行历史」不在视野里');
  await seen(page.getByRole('heading', { level: 1 }).getByRole('button', { name: '最近一次运行失败' }), '标题行没有「最近一次运行失败」');

  const failedRow = history.locator('tr[data-run-status="failed"]').first();
  await press(failedRow.getByRole('cell').first());
  assert.equal(await failedRow.getAttribute('aria-expanded'), 'true', '点失败行没有展开');
  assert.equal(await failedRow.getByRole('button', { name: '重试' }).count(), 0, '仅运行的失败行不该有「重试」');
  const detail = (await history.locator('tr[data-run-status="failed"] + tr').first().innerText()).trim();
  assert.ok(/^[^\x00-\x7F]/.test(detail), `展开后没有先写中文原因：${detail}`);
});

test(acc.case('D-386', '失败行先给中文结论、原始报错收在「错误详情」，点「重试」后这一行先「运行中」、按重试结果再显示'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    token: me.token, body: { kind: 'svn', ref: { host_id: 'acc-unreachable', url: 'svn://acc-unreachable.invalid/acc/broken' } },
  });
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'create_issue', project_id: project.id },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token }));
  await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });
  const failed = await until(async () => {
    const [row] = await api('GET', `/team/v1/autopilots/${ap.id}/runs`, { token: me.token });
    return row?.status === 'failed' && row;
  }, '仓库拉不下来，自动化运行却一直没有失败', 300_000);
  cleanups.push(async () => { // 重试出来的运行也停掉
    for (const run of await api('GET', `/team/v1/issues/${failed.issue_id}/runs`, { token: me.token })) {
      if (['deferred', 'queued', 'dispatched', 'running', 'waiting_local_directory'].includes(run.status)) {
        await api('POST', `/team/v1/runs/${run.id}/cancel`, { token: me.token });
      }
    }
  });
  assert.ok(failed.retry_run_id, '失败的运行没有给出能重试的任务运行');

  await go(page, `#/team/${space.id}/autopilots`);
  const last = page.getByRole('row').filter({ hasText: ap.title }).locator('[data-last-run="failed"]');
  await last.waitFor();
  assert.match((await last.innerText()).trim(), /^失败 · /);
  assert.match(await last.getAttribute('aria-description'), /^工作环境准备失败：准备工位时出错/, '「上次运行」悬停不是任务页的失败文案');
  await press(last);
  await until(async () => (await hash()).endsWith(`/issues/${failed.issue_id}`), '点「上次运行」没有打开建出的任务');

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const tag = page.getByRole('heading', { level: 1 }).getByRole('button', { name: '最近一次运行失败' });
  await press(tag);
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  const failedRow = history.locator('tr[data-run-status="failed"]').first();
  await until(async () => (await failedRow.getAttribute('aria-expanded')) === 'true', '点「最近一次运行失败」没有展开失败的那一行');
  await seen(history.getByText('工作环境准备失败', { exact: true }), '展开后没有先写中文结论');
  assert.ok(!(await history.innerText()).includes(failed.failure_reason.slice(0, 40)), '没点「错误详情」就露出了原始报错');
  await press(history.getByRole('button', { name: '错误详情', exact: true }));
  await until(async () => (await history.innerText()).includes(failed.failure_reason.slice(0, 40)), '点「错误详情」没有露出原始报错');

  await press(failedRow.getByRole('button', { name: '重试' }));
  const runRow = history.locator('tr[data-run-status]').first();
  await until(async () => (await runRow.getAttribute('data-run-active')) === 'true' && (await runRow.innerText()).includes('运行中'),
    '点了「重试」这一行没有立即变成「运行中」', 2_000);
  // 仓库照样拉不下来，重试也会失败：这一行按重试结果回到「失败」，展开处还是中文结论
  await until(async () => (await runRow.getAttribute('data-run-active')) === null
    && (await runRow.getAttribute('data-run-status')) === 'failed', '重试又失败后这一行没有回到「失败」', 300_000);
  await seen(history.getByText('工作环境准备失败', { exact: true }), '重试又失败后这一行没有中文结论');
});

// D-394 窄窗口详情顶栏「编辑」只留图标、失败标签缩短、列表失败写在名称下、上次运行的应用内提示、删除确认文案；D-395 重试结果回到运行历史（每周档）；
// D-396 新建弹窗右栏小标题吸顶、「接下来」两列。

/** 建一条上次运行失败（立即运行后马上停掉）的「仅运行」自动化 */
async function failedRunOnly(token, space, emp, title) {
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token,
    body: { title, description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee', assignee_id: emp.id,
      execution_mode: 'run_only' },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token }));
  const run = await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token });
  cleanups.push(() => stopRuns(token, ap.id));
  await api('POST', `/team/v1/runs/${run.run_id}/cancel`, { token }).catch(() => {});
  await until(async () => (await api('GET', `/team/v1/autopilots/${ap.id}`, { token })).last_run_status === 'failed',
    '停掉运行后自动化的上次运行没有变成失败', 30_000);
  return ap;
}

test(acc.case('D-394', '窄窗口详情顶栏「编辑」只留图标、失败标签写「失败 N 次」、「立即运行」带字，标题露出 12 个字，列表失败写在名称下，上次运行用应用内提示，删除确认说清去向'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const ap = await failedRunOnly(me.token, space, emp, `${accName('ap')}-窄窗口标题要看得清`);

  await go(page, `#/team/${space.id}/autopilots`);
  const row = page.getByRole('row').filter({ hasText: ap.title });
  await withViewport(900, 800, async () => {
    await until(async () => (await row.getByRole('cell').count()) === 3, '窄视口列表没有收成三列');
    const last = row.getByRole('cell').first().locator('[data-last-run="failed"]');
    await until(async () => /^失败 · \d{1,2}月\d{1,2}日 \d{2}:\d{2}$/.test((await last.innerText()).trim()),
      '窄视口名称下没有写「失败 · 时间」');
    await press(row.getByRole('cell').last());
    await until(async () => (await hash()).endsWith(`/autopilots/${ap.id}`), '点这一行没有进到详情');

    const h1 = page.getByRole('heading', { level: 1 });
    const edit = page.getByRole('button', { name: '编辑', exact: true });
    await edit.waitFor();
    assert.equal((await edit.innerText()).trim(), '', `窄窗口「编辑」还带文字：${await edit.innerText()}`);
    const runNow = page.getByRole('button', { name: '立即运行', exact: true });
    assert.equal((await runNow.innerText()).trim(), '立即运行', `窄窗口「立即运行」没有文字：${await runNow.innerText()}`);
    const failedTag = h1.getByRole('button', { name: '最近一次运行失败', exact: true });
    assert.equal((await failedTag.innerText()).trim(), '失败 1 次', `窄窗口失败标签不是「失败 1 次」：${await failedTag.innerText()}`);
    const title = h1.getByText(ap.title, { exact: true });
    const fits = await title.evaluate((el) => {
      const range = document.createRange();
      range.setStart(el.firstChild, 0);
      range.setEnd(el.firstChild, 12);
      return range.getBoundingClientRect().width <= el.getBoundingClientRect().width + 1;
    });
    assert.ok(fits, '窄窗口标题露不出前 12 个字');

    const history = page.getByRole('region', { name: '运行历史', exact: true });
    const failedRow = history.locator('tr[data-run-status="failed"]').first();
    await failedRow.waitFor();
    assert.ok(!(await failedRow.innerText()).includes('运行被停止'), '窄窗口运行历史这一行直接写了原因');
    await press(failedRow.getByRole('cell').first());
    await seen(history.getByText('运行被停止').first(), '窄窗口点开这一行没有原因');
  });

  await withViewport(1400, 900, async () => {
    await go(page, `#/team/${space.id}/autopilots`);
    const last = row.locator('[data-last-run="failed"]');
    await last.waitFor();
    assert.equal(await last.getAttribute('title'), null, '「上次运行」还用系统 title');
    await last.hover();
    await seen(page.getByRole('tooltip').filter({ hasText: '运行被停止' }).first(), '「上次运行」悬停 1.5 秒内没有应用内提示', 1_500);

    await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
    await press(page.getByRole('button', { name: '删除自动化', exact: true }));
    const confirm = page.getByRole('alertdialog');
    await confirm.waitFor();
    const text = await confirm.innerText();
    assert.ok(text.includes('会从自动化列表里移除') && !text.includes('运行历史会保留'), `删除确认文案不对：${text}`);
    await press(confirm.getByRole('button', { name: '取消', exact: true }));
    await confirm.waitFor({ state: 'detached' });
  });
});

test(acc.case('D-395', '点「重试」这一行立即「运行中」，重试又失败后 toast 写明工作环境准备失败、标「连续 2 次运行失败」、列出各次尝试，时间跟着重试走'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    token: me.token, body: { kind: 'svn', ref: { host_id: 'acc-unreachable', url: 'svn://acc-unreachable.invalid/acc/broken' } },
  });
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'create_issue', project_id: project.id },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token }));
  await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });
  const failed = await until(async () => {
    const [row] = await api('GET', `/team/v1/autopilots/${ap.id}/runs`, { token: me.token });
    return row?.status === 'failed' && row;
  }, '仓库拉不下来，自动化运行却一直没有失败', 300_000);
  cleanups.push(async () => { // 重试出来的运行也停掉
    for (const run of await api('GET', `/team/v1/issues/${failed.issue_id}/runs`, { token: me.token })) {
      if (['deferred', 'queued', 'dispatched', 'running', 'waiting_local_directory'].includes(run.status)) {
        await api('POST', `/team/v1/runs/${run.id}/cancel`, { token: me.token });
      }
    }
  });

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const h1 = page.getByRole('heading', { level: 1 });
  const tag = h1.getByRole('button', { name: '最近一次运行失败', exact: true });
  await tag.waitFor();
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  const runRow = history.locator('tr[data-run-status]').first();
  const toastSeen = page.getByText(/^重试又失败了：工作环境准备失败/).first()
    .waitFor({ timeout: 300_000 }).then(() => true, () => false);
  await press(runRow.getByRole('button', { name: '重试', exact: true }));
  await until(async () => (await runRow.getAttribute('data-run-active')) === 'true' && (await runRow.innerText()).includes('运行中'),
    '点了「重试」这一行没有立即变成「运行中」', 2_000);
  assert.ok(await runRow.getByRole('button', { name: '运行中…', exact: true }).isDisabled(), '「运行中…」还能点');
  assert.equal(await tag.count(), 0, '重试中标题行还挂着「最近一次运行失败」');

  assert.ok(await toastSeen, '重试又失败了没有 toast「重试又失败了：工作环境准备失败」');
  await until(async () => (await runRow.getAttribute('data-run-active')) === null
    && (await runRow.getAttribute('data-run-status')) === 'failed', '重试失败后这一行没有回到「失败」', 30_000);
  await seen(h1.getByRole('button', { name: '连续 2 次运行失败', exact: true }), '标题行没有写「连续 2 次运行失败」');
  await press(runRow.getByRole('cell').first());
  const items = history.getByRole('list', { name: '各次尝试', exact: true }).getByRole('listitem');
  await until(async () => (await items.count()) === 2, '展开后没有列出两次尝试');
  const second = (await items.nth(1).innerText()).trim();
  assert.ok(second.startsWith('尝试 2 / 2') && second.includes('失败') && second.includes('工作环境准备失败'), `第二次尝试写的是：${second}`);

  const [row] = await api('GET', `/team/v1/autopilots/${ap.id}/runs`, { token: me.token });
  assert.equal(row.attempts.length, 2, '服务端没有记下两次尝试');
  assert.ok(row.last_attempt_at === row.attempts[1].at && row.last_attempt_at > row.triggered_at, '运行历史的时间没有换成重试的时间');
  const view = await api('GET', `/team/v1/autopilots/${ap.id}`, { token: me.token });
  assert.equal(view.last_run_at, row.last_attempt_at, '列表「上次运行」不是重试那次的时间');
});

test(acc.case('D-396', '新建自动化弹窗右栏有「触发器 / 时间表 / 预览」小标题，滚动时小标题吸顶，「接下来」两列'), async () => {
  const me = await login(USER, PASSWORD);
  const { space } = await spaceWithEmployee(me.token);
  await go(page, `#/team/${space.id}/autopilots`);
  await page.getByText('还没有自动化', { exact: true }).waitFor();
  await press(page.getByRole('button', { name: '新建自动化', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建自动化' });
  const aside = dialog.locator('aside');
  for (const title of ['触发器', '时间表']) {
    await seen(aside.locator('[data-sticky-label]').filter({ hasText: title }), `右栏缺少「${title}」小标题`);
  }
  await seen(aside.getByText('预览', { exact: true }), '右栏缺少「预览」小标题');
  const upcoming = dialog.getByLabel('接下来', { exact: true }).getByRole('listitem');
  await until(async () => (await upcoming.count()) === 3, '「接下来」没有列出 3 个时间');

  await aside.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(300);
  const topIsLabel = await aside.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return Boolean(document.elementFromPoint(r.left + r.width / 2, r.top + 4)?.closest('[data-sticky-label]'));
  });
  assert.ok(topIsLabel, '右栏滚到底后栏顶贴着的不是小标题');

  for (const item of await upcoming.all()) {
    const parts = await item.evaluate((el) => [...el.children].map((c) => ({
      text: c.textContent.trim(), top: Math.round(c.getBoundingClientRect().top), size: getComputedStyle(c).fontSize,
    })));
    assert.equal(parts.length, 2, `「接下来」这一行不是两列：${JSON.stringify(parts)}`);
    assert.ok(/\d/.test(parts[0].text) && /后$/.test(parts[1].text), `「接下来」两列不对：${JSON.stringify(parts)}`);
    assert.ok(!/(^|\D)0 小时/.test(parts[1].text), `相对时间还写「0 小时」：${parts[1].text}`);
    assert.equal(parts[0].top, parts[1].top, '日期和相对时间不在同一行');
    assert.equal(parts[0].size, parts[1].size, '日期和相对时间字号不一样');
  }
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await dialog.waitFor({ state: 'detached' });
});

// D-398 准备工位失败的修复入口「去项目改仓库地址」（结论卡和重试又失败的提示，每周档）；D-399 属性里的执行者 / 关联项目可点、
// 没关联写「未关联」；D-400 新建弹窗填了内容点「取消」/ × 先确认。

test(acc.case('D-398', '准备工位失败的结论卡和重试又失败的提示带「去项目改仓库地址」，点了进到关联项目'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    token: me.token, body: { kind: 'svn', ref: { host_id: 'acc-unreachable', url: 'svn://acc-unreachable.invalid/acc/broken' } },
  });
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'create_issue', project_id: project.id },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token }));
  await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });
  const failed = await until(async () => {
    const [row] = await api('GET', `/team/v1/autopilots/${ap.id}/runs`, { token: me.token });
    return row?.status === 'failed' && row;
  }, '仓库拉不下来，自动化运行却一直没有失败', 300_000);
  cleanups.push(async () => { // 重试出来的运行也停掉
    for (const run of await api('GET', `/team/v1/issues/${failed.issue_id}/runs`, { token: me.token })) {
      if (['deferred', 'queued', 'dispatched', 'running', 'waiting_local_directory'].includes(run.status)) {
        await api('POST', `/team/v1/runs/${run.id}/cancel`, { token: me.token });
      }
    }
  });
  const projectHash = `/team/${space.id}/projects/${project.id}?fix=repo`;

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  const runRow = history.locator('tr[data-run-status="failed"]').first();
  await press(runRow.getByRole('cell').first());
  const detail = history.locator('tr[data-run-status] + tr').first();
  const fix = detail.getByRole('button', { name: '去项目改仓库地址', exact: true });
  await fix.waitFor();
  const [fixBox, rawBox] = await Promise.all([fix.boundingBox(),
    detail.getByRole('button', { name: /错误详情/ }).boundingBox()]);
  assert.ok(fixBox && rawBox && fixBox.x < rawBox.x, '「去项目改仓库地址」不在「错误详情」左边');
  await press(fix);
  await until(async () => (await hash()).endsWith(projectHash), '点「去项目改仓库地址」没有进到关联项目');

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const toastSeen = page.getByRole('alert').filter({ hasText: /^重试又失败了：工作环境准备失败/ }).first();
  await press(history.locator('tr[data-run-status]').first().getByRole('button', { name: '重试', exact: true }));
  await toastSeen.waitFor({ timeout: 300_000 });
  await press(toastSeen.getByRole('button', { name: '去项目改仓库地址', exact: true }));
  await until(async () => (await hash()).endsWith(projectHash), '点提示上的「去项目改仓库地址」没有进到关联项目');
});
