// D-2069 筛选 / 搜索无结果只给清除按钮、不给新建。
// D-2086 任务页空态「用对话拆解需求」；D-2087 空项目「添加已有任务」（照 Multica #9843）；
// D-2251 项目、小队、Skills、目标首次空时空状态居中、新建按钮只在空状态里。
// 团队空间、任务、项目、数字员工、Skill 经控制面 /team/v1 对外接口准备，收尾删团队空间，数字员工的 AI 账号一并清掉。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const aiUsers = [];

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

async function login(username, password) {
  const r = await api('POST', '/auth/login', { token: null, body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

async function createEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL },
  });
  aiUsers.push(emp.username);
  return emp;
}

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
}

const chooseMode = async (name) => {
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
};

/** 空状态那块（标题所在的容器）里不能有「新建」「创建」按钮 */
async function noCreateIn(title, what) {
  const box = page.getByRole('heading', { name: title, exact: true }).locator('xpath=..');
  assert.equal(await box.getByRole('button', { name: /新建|创建/ }).count(), 0, `${what}：筛选无结果的空状态里不该有创建按钮`);
}

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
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
  for (const username of aiUsers) {
    try {
      await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: username });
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

test(acc.case('D-2251', '空团队空间：项目、小队、Skills、目标页的空状态在内容区上下居中，「新建」按钮只出现一次、在空状态里，页头没有；点它打开新建对话框'), async () => {
  const space = await createSpace();
  const pages = [
    ['projects', '还没有项目', '新建项目'],
    ['squads', '还没有小队', '新建小队'],
    ['skills', '还没有 Skill', '新建 Skill'],
    ['goals', '还没有目标', '新建目标'],
  ];
  for (const [path, title, label] of pages) {
    await go(page, `#/team/${space.id}/${path}`);
    const heading = page.getByRole('heading', { name: title, exact: true });
    await seen(heading, `${path} 没有空状态「${title}」`);
    const button = page.getByRole('button', { name: label, exact: true });
    assert.equal(await button.count(), 1, `${path}：「${label}」应只有空状态里那一个（页头不该再有）`);
    assert.equal(await heading.locator('xpath=..').getByRole('button', { name: label, exact: true }).count(), 1, `${path}：「${label}」不在空状态里`);
    const box = await heading.boundingBox();
    const { height } = page.viewportSize() ?? await page.evaluate(() => ({ height: window.innerHeight }));
    const ratio = (box.y + box.height / 2) / height;
    assert.ok(ratio > 0.38 && ratio < 0.65, `${path}：空状态没有上下居中（标题在窗口高度的 ${Math.round(ratio * 100)}% 处）`);
    await press(button);
    const dialog = page.getByRole('dialog');
    await seen(dialog, `${path}：点「${label}」没打开新建对话框`);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  }
});

test(acc.case('D-2069', '任务、项目、数字员工、Skills 的列表里输入搜不到的词 → 空区写「没有符合筛选条件的任务」「没有匹配的项目」「无匹配项」「没有匹配的 Skill」（不带句号），只有「清除搜索」按钮、没有新建；点它列表恢复、搜索框清空'), async () => {
  const space = await createSpace();
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue') } });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await createEmployee(space);
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill'), content: '# acc' } });
  const q = 'acc-不存在的东西';

  // 任务列表
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const openSearch = page.getByRole('button', { name: '搜索标题或编号', exact: true });
  if (await openSearch.count()) await press(openSearch);
  await page.getByRole('textbox', { name: '搜索标题或编号', exact: true }).fill(q);
  await seen(page.getByRole('heading', { name: '没有符合筛选条件的任务', exact: true }), '任务搜不到时没有「没有符合筛选条件的任务」');
  await noCreateIn('没有符合筛选条件的任务', '任务');
  await press(page.getByRole('button', { name: '清除搜索', exact: true }));
  await page.locator(`[data-issue-id="${issue.id}"]`).waitFor();

  // 项目
  await go(page, `#/team/${space.id}/projects`);
  await page.getByPlaceholder('搜索项目', { exact: true }).fill(q);
  await seen(page.getByRole('heading', { name: '没有匹配的项目', exact: true }), '项目搜不到时没有「没有匹配的项目」');
  await noCreateIn('没有匹配的项目', '项目');
  await press(page.getByRole('button', { name: '清除搜索', exact: true }));
  await seen(page.getByText(project.title, { exact: true }), '清除搜索后项目没回来');

  // 数字员工
  await go(page, `#/team/${space.id}/employees`);
  await page.getByLabel('搜索数字员工', { exact: true }).fill(q);
  await seen(page.getByRole('heading', { name: '无匹配项', exact: true }), '数字员工搜不到时没有「无匹配项」');
  await noCreateIn('无匹配项', '数字员工');
  await press(page.getByRole('button', { name: '清除搜索', exact: true }));
  assert.equal(await page.getByLabel('搜索数字员工', { exact: true }).inputValue(), '', '清除搜索后搜索框没清空');

  // Skills
  await go(page, `#/team/${space.id}/skills`);
  await page.getByPlaceholder('搜索…', { exact: true }).fill(q);
  await seen(page.getByRole('heading', { name: '没有匹配的 Skill', exact: true }), 'Skills 搜不到时没有「没有匹配的 Skill」');
  await noCreateIn('没有匹配的 Skill', 'Skills');
  await press(page.getByRole('button', { name: '清除搜索', exact: true }));
  await seen(page.getByText(skill.name, { exact: false }), '清除搜索后 Skill 没回来');
});

test(acc.case('D-2086', '空团队空间的任务页（列表）空态有「用对话拆解需求」，点了进对话页，新对话输入框里先写着「我想完成下面这件事…拆成任务：」'), async () => {
  const space = await createSpace();
  await createEmployee(space);
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  await press(page.getByRole('button', { name: '用对话拆解需求', exact: true }));
  await until(async () => (await page.evaluate(() => location.hash)).includes(`/team/${space.id}/chat`), '没有进到对话页');
  const input = page.getByRole('textbox', { name: '消息', exact: true });
  await until(async () => ((await input.textContent()) ?? '').startsWith('我想完成下面这件事'), '新对话输入框里没有拆解需求的开头');
  assert.match((await input.textContent()) ?? '', /拆成任务：/);
});

test(acc.case('D-2087', '空项目（列表）空态有「新建任务」和「添加已有任务」；点「添加已有任务」搜到项目外的一条 acc- 任务，点它 → 任务归进这个项目'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const outside = await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('outside') } });
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await press(page.getByRole('button', { name: '任务', exact: true }));
  await chooseMode('列表');
  await seen(page.getByRole('heading', { name: '这个项目还没有任务', exact: true }), '空项目的空态标题不对');
  await seen(page.getByRole('button', { name: '新建任务', exact: true }).last(), '空项目空态里没有「新建任务」');
  await press(page.getByRole('button', { name: '添加已有任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '添加已有任务' });
  await dialog.waitFor();
  await dialog.getByRole('textbox').fill(outside.title);
  await press(dialog.getByRole('option', { name: new RegExp(outside.title) }));
  await until(async () => (await api('GET', `/team/v1/issues/${outside.id}`)).project_id === project.id, '选中的任务没有归进这个项目');
});
