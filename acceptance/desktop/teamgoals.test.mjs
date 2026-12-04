// Team · 目标（桌面）：D-440 从导航进目标页、按五段新建目标，详情看达成条件、折叠的目标约定、现在在干什么和任务区；
// D-442 任务详情挂到目标 / 清除。
// D-443 项目详情列出本项目任务挂着的目标；D-444 详情里「修改」目标约定，只提交改了的段；
// D-453 收件箱里的目标暂停通知（目标标题、类型文案、右边嵌目标详情、在目标页打开再回来）。
// D-2250 评论里的目标链接显示成目标卡片，悬停看状态和负责人，点了进目标详情。
// 右栏不重复状态。
// 团队空间、数字员工、目标、任务经控制面对外接口准备，收尾先停运行，再删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
const cleanups = [];
const ACTIVE_RUN = ['deferred', 'queued', 'dispatched', 'running', 'waiting', 'waiting_local_directory'];
const BUDGET = 1_000_000;
/** 负责人什么都不做：这些用例只看界面，不要它交审计、停下或建任务 */
const HOLD = 'acc：验收用例的目标。每一轮什么都不做：不建任务、不改文件，不调 goal_submit / goal_stop / goal_question_ask / goal_escalate，直接结束运行。';
/** 负责人自己做不到的达成条件：只有人留言才算 */
const DONE_WHEN = '提出人在这个目标下留言 `acc-done`。';
const dayOffset = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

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
  const token = String(r.node_token);
  const me = await api('GET', '/team/v1/me', { token });
  return { token, userId: String(me.id), name: String(me.display_name || me.username) };
}

/** 团队空间 + 一位「整个团队空间」可调用的数字员工；收尾停掉空间里还在跑的运行，删空间，再删数字员工的 AI 账号。 */
async function spaceWithEmployee(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  const emps = [];
  cleanups.push(async () => {
    for (const run of await api('GET', `/team/v1/spaces/${space.id}/runs?limit=500`, { token })) {
      if (ACTIVE_RUN.includes(run.status)) await api('POST', `/team/v1/runs/${run.id}/cancel`, { token });
    }
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token });
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
  emps.push(await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  }));
  return { space, emp: emps[0] };
}

function newGoal(token, spaceId, emp, body = {}) {
  return api('POST', `/team/v1/spaces/${spaceId}/goals`, {
    token,
    body: {
      title: accName('goal'),
      description: HOLD,
      done_when: DONE_WHEN,
      token_budget: BUDGET,
      owner_type: 'employee',
      owner_id: emp.id,
      ...body,
    },
  });
}

/** 新目标会唤醒负责人真起一轮运行，这些用例用不上：取消掉。 */
async function quiet(token, spaceId) {
  for (const run of await api('GET', `/team/v1/spaces/${spaceId}/runs?limit=500`, { token })) {
    if (ACTIVE_RUN.includes(run.status)) await api('POST', `/team/v1/runs/${run.id}/cancel`, { token });
  }
}

/** 过了截止日期的推进中目标：等平台（每分钟扫一次）把它暂停。 */
async function waitPaused(token, goalId) {
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    if ((await api('GET', `/team/v1/goals/${goalId}`, { token })).paused) return;
    await page.waitForTimeout(3000);
  }
  assert.fail('2 分半内平台没有把过了截止日期的目标暂停');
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
const teamNav = () => page.getByRole('complementary', { name: '团队导航', exact: true });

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

test(acc.case('D-440', '从导航进目标页，按五段填好建目标，详情是推进中、目标约定按段展示、还没评估过，任务树和目标列表都对'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const title = accName('goal');
  const constraints = 'acc 不许改数据库结构';

  await go(page, `#/team/${space.id}/inbox`);
  await press(teamNav().getByRole('link', { name: '目标', exact: true }));
  await until(async () => (await hash()).endsWith(`/team/${space.id}/goals`), '点导航「目标」没进到目标页');
  await press(page.getByRole('button', { name: '新建目标', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建目标' });
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  await dialog.getByLabel('描述', { exact: true }).fill(HOLD);
  await press(dialog.getByRole('button', { name: /^边界（可选）/ }));
  await dialog.getByLabel('约束', { exact: true }).fill(constraints);
  await dialog.getByLabel('达成条件', { exact: true }).fill(DONE_WHEN);
  await press(dialog.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('listbox', { name: '负责人' }).getByRole('option', { name: emp.name }));
  assert.equal(await dialog.getByLabel('额度上限（tokens）', { exact: true }).inputValue(), '', '额度上限不是默认留空（不限）');
  await press(dialog.getByRole('button', { name: '创建', exact: true }));
  await until(async () => /\/goals\/[^/?]+$/.test(await hash()), '建好后没有进入目标详情');
  const goalId = (await hash()).split('/goals/')[1];
  await quiet(me.token, space.id);

  await seen(page.getByText('推进中').first(), '新目标不是「推进中」');
  const done = page.getByTestId('goal-evaluation');
  await seen(done.locator('li').filter({ hasText: DONE_WHEN }).getByText('未评估', { exact: true }), '「达成条件」里没有填的那条，或没写「未评估」');
  await seen(done.getByText(/^还没评估过/), '「达成条件」没写「还没评估过」');
  const sections = page.getByRole('region', { name: '目标约定', exact: true });
  await press(sections.locator('button[aria-expanded="false"]'));
  await seen(sections.locator('[data-goal-section="constraints"]').getByText(constraints), '目标约定里的「约束」不是填的那段');
  for (const key of ['scope', 'stop_if']) {
    await seen(sections.locator(`[data-goal-section="${key}"]`).getByText('没写', { exact: true }), `没填的「${key}」没写「没写」`);
  }
  assert.equal(await page.getByRole('region', { name: '判据', exact: true }).count(), 0, '详情还有判据区');
  await until(
    async () => /马上开下一轮|第 1 轮进行中|暂时没事可做/.test(await page.getByTestId('goal-wait').innerText().catch(() => '')),
    '「现在在干什么」没写在开轮或等下一轮',
  );
  await seen(page.getByRole('region', { name: '任务', exact: true }), '详情里没有任务区');
  const saved = await api('GET', `/team/v1/goals/${goalId}`, { token: me.token });
  assert.deepEqual([saved.title, saved.constraints, saved.done_when, saved.scope, saved.stop_if, saved.token_budget],
    [title, constraints, DONE_WHEN, '', '', null]);

  const parent = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('goal-issue'), goal_id: goalId } });
  const child = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('goal-sub'), parent_id: parent.id } });
  const tree = page.getByRole('list', { name: '任务', exact: true });
  const parentRow = tree.locator(`[data-issue-id="${parent.id}"]`);
  const childRow = tree.locator(`[data-issue-id="${child.id}"]`);
  await parentRow.waitFor();
  await childRow.waitFor();
  const indent = (row) => row.evaluate((el) => parseFloat(el.style.paddingLeft));
  assert.ok((await indent(childRow)) > (await indent(parentRow)), '子任务没有缩进在父任务下面');
  await seen(parentRow.getByText(`${me.name} 建`), '任务树没写谁建的');
  await press(parentRow);
  await until(async () => (await hash()).endsWith(`/issues/${parent.id}`), '点任务树里的任务没进到任务详情');

  await go(page, `#/team/${space.id}/goals`);
  const row = page.getByRole('region', { name: '推进中', exact: true }).locator(`[data-goal-id="${goalId}"]`);
  await row.waitFor();
  await seen(row.getByText(title), '目标页「推进中」组里没有这个目标');
  await seen(row.locator('[title^="还没评估过"]').getByText('—', { exact: true }), '没评估过的目标行，评估那一栏不是「—」');
});

test(acc.case('D-442', '任务详情属性栏「所属目标」可选目标、可清除'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('issue') } });
  const issueGoal = async () => (await api('GET', `/team/v1/issues/${issue.id}`, { token: me.token })).goal?.id ?? null;

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const field = page.getByRole('button', { name: '所属目标', exact: true });
  await seen(field.getByText('无目标'), '没挂目标时「所属目标」不是「无目标」');
  await press(field);
  await press(page.getByRole('listbox', { name: '所属目标' }).getByRole('option', { name: goal.title }));
  await seen(field.getByText(goal.title), '选了目标后属性栏没写目标标题');
  await until(async () => (await issueGoal()) === goal.id, '服务端任务没挂上目标');

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  await page.getByRole('list', { name: '任务', exact: true }).locator(`[data-issue-id="${issue.id}"]`).waitFor();

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await press(field);
  await press(page.getByRole('listbox', { name: '所属目标' }).getByRole('option', { name: '无目标' }));
  await until(async () => (await issueGoal()) === null, '清除后服务端任务还挂着目标');
});

test(acc.case('D-443', '项目详情右栏列出本项目任务挂着的目标'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  const other = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: me.token, body: { title: accName('issue'), project_id: project.id, goal_id: goal.id },
  });

  await go(page, `#/team/${space.id}/projects/${project.id}`);
  const card = page.getByRole('region', { name: '目标', exact: true });
  await seen(card.getByText(goal.title), '项目详情没有列出挂着的目标', 10_000);
  // 还没评估过：不写满足条数
  assert.equal(await card.getByText(/^\d+\/\d+$/).count(), 0, '没评估过的目标卡片写了满足条数');
  await press(card.getByRole('button', { name: new RegExp(goal.title) }));
  await until(async () => (await hash()).endsWith(`/goals/${goal.id}`), '点目标没进到目标详情');

  await go(page, `#/team/${space.id}/projects/${other.id}`);
  await seen(page.getByRole('button', { name: other.title, exact: true }), '另一个项目详情没打开');
  await page.waitForTimeout(1_000);
  assert.equal(await page.getByRole('region', { name: '目标', exact: true }).count(), 0, '没有任务挂目标的项目也出了「目标」卡片');
});

test(acc.case('D-444', '详情页头点「编辑」，改约束和停止条件保存：服务端只改了这两段，详情按段显示新内容，时间线写「目标已修改 · 约束、停止条件」'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp, { scope: 'acc 只改 web/**' });
  await quiet(me.token, space.id);
  const constraints = 'acc 不许引入新依赖';
  const stopIf = 'acc 要改数据库结构才能完成';

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const sections = page.getByRole('region', { name: '目标约定', exact: true });
  await seen(sections, '详情没有「目标约定」');
  assert.equal(await sections.getByRole('button', { name: '修改', exact: true }).count(), 0, '「目标约定」那栏还有自己的「修改」');
  await press(page.getByRole('button', { name: '编辑', exact: true }));
  const dialog = page.getByRole('dialog', { name: '修改目标' });
  const save = dialog.getByRole('button', { name: '保存', exact: true });
  assert.equal(await dialog.getByLabel('达成条件', { exact: true }).inputValue(), DONE_WHEN, '修改弹窗里的达成条件不是现在的');
  assert.equal(await dialog.getByLabel('改动范围', { exact: true }).inputValue(), 'acc 只改 web/**', '修改弹窗里的改动范围不是现在的');
  assert.equal(await save.isDisabled(), true, '什么都没改时「保存」不是禁用');
  await dialog.getByLabel('达成条件', { exact: true }).fill('');
  assert.equal(await save.isDisabled(), true, '达成条件清空后「保存」不是禁用');
  await dialog.getByLabel('达成条件', { exact: true }).fill(DONE_WHEN);
  await dialog.getByLabel('约束', { exact: true }).fill(constraints);
  await dialog.getByLabel('停止条件', { exact: true }).fill(stopIf);
  await press(save);
  await dialog.waitFor({ state: 'detached' });

  const saved = await until(async () => {
    const g = await api('GET', `/team/v1/goals/${goal.id}`, { token: me.token });
    return g.constraints === constraints ? g : null;
  }, '保存后服务端约束没变');
  assert.deepEqual([saved.stop_if, saved.done_when, saved.scope, saved.title], [stopIf, DONE_WHEN, 'acc 只改 web/**', goal.title]);
  await quiet(me.token, space.id);
  await press(sections.locator('button[aria-expanded="false"]'));
  await seen(sections.locator('[data-goal-section="constraints"]').getByText(constraints), '详情里的约束没更新');
  await seen(sections.locator('[data-goal-section="stop_if"]').getByText(stopIf), '详情里的停止条件没更新');
  const row = page.locator('[data-update-kind="system"]').filter({ hasText: '目标已修改' }).first();
  await seen(row, '时间线没有「目标已修改」');
  const text = await row.innerText();
  assert.match(text, /目标已修改 · 约束、停止条件/, `时间线这条不是「目标已修改 · 约束、停止条件」: ${text}`);
});

test(acc.case('D-453', '收件箱里的目标暂停通知写目标标题和原因，点开右边是目标详情，可在目标页打开再回来'), { timeout: 300_000 }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp, { due_date: dayOffset(-2) });
  // 新目标会唤醒负责人真起一轮运行，这条用例用不上，取消掉省得白跑
  await quiet(me.token, space.id);
  await waitPaused(me.token, goal.id);
  // 平台暂停目标时给提出人发一条 goal_paused 通知
  const deadline = Date.now() + 60_000;
  let note;
  while (!note && Date.now() < deadline) {
    note = (await api('GET', `/team/v1/spaces/${space.id}/inbox`, { token: me.token })).items
      .find((i) => i.type === 'goal_paused' && i.goal_id === goal.id);
    if (!note) await page.waitForTimeout(3000);
  }
  assert.ok(note, '1 分钟内收件箱没收到目标已暂停的通知');

  await go(page, `#/team/${space.id}/inbox`);
  const row = page.getByTestId('inbox-row').filter({ hasText: goal.title });
  await seen(row, '收件箱这一行没写目标标题');
  await seen(row.getByText('过了截止日期', { exact: true }), '收件箱这一行第二行不是「过了截止日期」');
  assert.equal(await row.getByText('goal_paused').count(), 0, '收件箱这一行露出了原始类型名');
  await press(row);
  const open = page.getByRole('button', { name: '在目标页打开', exact: true });
  await seen(open, '点开后右边没有「在目标页打开」');
  await seen(page.getByText('过了截止日期，目标已暂停'), '右边没有嵌目标详情（暂停横幅）');
  await seen(page.getByTestId('goal-evaluation').getByText(DONE_WHEN), '右边没有嵌目标详情（达成条件）');
  assert.equal(await page.getByText('选择一条通知查看详情').count(), 0, '右边还是空态');

  await press(open);
  await until(async () => (await hash()).endsWith(`/goals/${goal.id}`), '「在目标页打开」没进到目标详情页');
  await press(page.getByRole('button', { name: '收件箱', exact: true }));
  await until(async () => (await hash()).includes('/inbox'), '目标页面包屑「收件箱」没回到收件箱');
  await until(async () => (await row.getAttribute('aria-current')) === 'true', '回到收件箱后没有选中原来那条通知');
});

test(acc.case('D-1812', '目标详情页发留言：动态已经很长、页面停在最下面的留言框，发完页面跟着滚，新留言和留言框都留在视口里'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp);
  for (let i = 0; i < 12; i++) {
    await api('POST', `/team/v1/goals/${goal.id}/comments`, { token: me.token, body: { content: `acc 填充 ${i}\n\n第二行\n\n第三行` } });
  }
  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const box = page.getByRole('textbox', { name: '留言', exact: true });
  await box.waitFor();
  await box.scrollIntoViewIfNeeded();
  await box.fill('acc 新留言');
  await press(page.getByRole('button', { name: '留言', exact: true }));

  const mine = page.getByText('acc 新留言', { exact: true }).last();
  await until(async () => {
    const inView = (loc) => loc.evaluate((el) => el.getBoundingClientRect().bottom <= window.innerHeight && el.getBoundingClientRect().bottom > 0);
    return (await inView(mine)) && (await inView(box));
  }, '发完留言后，新留言或留言框掉到了视口外');
});

test(acc.case('D-2250', '评论里的目标链接显示成目标卡片（状态图标 + 标题），悬停看状态和负责人，点了进目标详情'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp);
  await quiet(me.token, space.id);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('goalref') } });
  const comment = await api('POST', `/team/v1/issues/${issue.id}/comments`, {
    token: me.token, body: { content: `acc 关联 [${goal.title}](mention://goal/${goal.id})` },
  });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const chip = page.locator(`[data-comment-content="${comment.id}"] [data-mention="goal"]`);
  await chip.waitFor();
  await until(async () => (await chip.innerText()).includes(goal.title), '目标卡片里没有目标标题');
  await chip.hover();
  const card = page.locator('[data-hover-card="goal"]');
  await card.waitFor();
  const text = await card.innerText();
  assert.ok(text.includes(goal.title) && text.includes(emp.name), `悬停卡片应写目标标题和负责人，实际：${text}`);
  await press(chip);
  await until(async () => (await hash()).includes(`/team/${space.id}/goals/${goal.id}`), '点目标卡片没进目标详情');
});
