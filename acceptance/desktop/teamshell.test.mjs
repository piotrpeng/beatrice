// D-202 回到上次所在模式。
// D-260 在团队空间之间切换时停在同类页面。
// D-276 切模式回到各自上次的页面，记的任务被删了就回收件箱；D-287 切换按钮上的未读数，点有未读的空间进收件箱；D-2000 未读数到两位数照常显示；
// D-465 切换器是侧栏抬头。
// D-466 两种模式侧栏前几行逐行对齐。
// D-2016 账号栏火焰图标打开更新公告。
// 团队空间、成员、任务都经控制面 /team/v1 对外接口准备，收尾删掉。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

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
  return { token: String(r.node_token), userId: String(r.user.id), name: String(r.user.display_name || r.user.username) };
}

/** 临时号：建好、登录，收尾清掉。 */
async function tempUser() {
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  return login(username, String(created.initial_password));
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

const switcher = () => page.getByRole('button', { name: '切换模式', exact: true });
const teamNav = () => page.getByRole('complementary', { name: '团队导航', exact: true });
const soloNav = () => page.getByRole('complementary', { name: '侧边栏导航', exact: true });
const hash = () => page.evaluate(() => location.hash);

async function waitHash(pred, label) {
  const deadline = Date.now() + 10_000;
  let last;
  while (Date.now() < deadline) {
    last = await hash();
    if (pred(last)) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(`${label}，当前地址 ${last}`);
}

/** 回到个人界面并重挂侧栏（设置页会卸掉侧栏），让切换器重新取团队空间列表。 */
async function freshSolo() {
  await go(page, '#/settings?tab=general');
  await go(page, '#/cc-agent');
  const toggle = page.getByRole('button', { name: '切换侧边栏', exact: true });
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await press(toggle);
  await switcher().waitFor();
}

async function openSwitcher() {
  await press(switcher());
  await page.getByRole('menuitem').first().waitFor();
}

/** 菜单第一项就是个人模式，显示「个人」 */
const soloItem = () => page.getByRole('menuitem').first();

async function enterSpace(space) {
  await openSwitcher();
  await press(page.getByRole('menuitem', { name: new RegExp(space.name) }));
  await waitHash((h) => h === `#/team/${space.id}/inbox`, '点了团队空间没有进到它的收件箱');
  await teamNav().waitFor();
}

test(acc.case('D-202', '回到上次所在的模式'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await freshSolo();
  await enterSpace(space);

  await press(teamNav().getByRole('link', { name: '任务', exact: true }));
  await waitHash((h) => h === `#/team/${space.id}/issues`, '点「任务」没有进任务页');
  await go(page, '#/settings?tab=general');
  await go(page, '#/'); // 打开桌面和退出全局设置都落到根路由
  await waitHash((h) => h.startsWith(`#/team/${space.id}/`), '没有回到上次所在的团队空间');

  await openSwitcher();
  await press(soloItem());
  await waitHash((h) => h.startsWith('#/cc-agent'), '点了「个人」没有回到个人界面');
  await go(page, '#/settings?tab=general');
  await go(page, '#/');
  await waitHash((h) => h.startsWith('#/cc-agent'), '切回个人后没有留在个人界面');
});

test(acc.case('D-260', '在团队空间 A 的任务页从切换器换到团队空间 B → 进到 B 的任务页'), async () => {
  const me = await login(USER, PASSWORD);
  const a = await createSpace(me.token);
  const b = await createSpace(me.token);
  await freshSolo();
  await enterSpace(a);

  await press(teamNav().getByRole('link', { name: '任务', exact: true }));
  await waitHash((h) => h === `#/team/${a.id}/issues`, '点「任务」没有进任务页');
  await openSwitcher();
  await press(page.getByRole('menuitem', { name: new RegExp(b.name) }));
  await waitHash((h) => h === `#/team/${b.id}/issues`, '换到另一个团队空间后不在任务页');
});

test(acc.case('D-276', '切模式回到各自上次的页面：Solo 自动化页 ↔ 团队空间任务详情；任务删掉后切回落到收件箱'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('issue') } });
  let issueGone = false;
  cleanups.push(() => (issueGone ? undefined : api('DELETE', `/team/v1/issues/${issue.id}`, { token: me.token })));
  const switchTo = async (name) => {
    await openSwitcher();
    await press(name === '个人' ? soloItem() : page.getByRole('menuitem', { name: new RegExp(name) }));
  };

  await freshSolo();
  await go(page, '#/cc-agent/scheduled');
  await switcher().waitFor();
  await enterSpace(space); // 没进过的团队空间落在收件箱
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await teamNav().waitFor();

  await switchTo('个人');
  await waitHash((h) => h === '#/cc-agent/scheduled', '切回个人没有回到自动化页');
  await switchTo(space.name);
  await waitHash((h) => h === `#/team/${space.id}/issues/${issue.id}`, '切回团队空间没有回到那个任务');

  await api('DELETE', `/team/v1/issues/${issue.id}`, { token: me.token });
  issueGone = true;
  await switchTo('个人');
  await waitHash((h) => h.startsWith('#/cc-agent'), '切回个人失败');
  await switchTo(space.name);
  await waitHash((h) => h === `#/team/${space.id}/inbox`, '记的任务删了，切回来应落在收件箱');
});

test(acc.case('D-287', '个人模式切换按钮上显示团队空间未读数并有悬停提示；点有未读的空间直接进收件箱'), async () => {
  const me = await login(USER, PASSWORD);
  const other = await tempUser();
  const space = await createSpace(other.token);
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });

  await freshSolo();
  await enterSpace(space);
  await press(teamNav().getByRole('link', { name: '项目', exact: true }));
  await waitHash((h) => h === `#/team/${space.id}/projects`, '点「项目」没有进项目页');
  await openSwitcher();
  await press(soloItem());
  await waitHash((h) => h.startsWith('#/cc-agent'), '点了「个人」没有回到个人界面');

  // 公用账号在别的团队空间可能本来就有未读：按钮上的数是总数，比派任务前多 1
  const buttonCount = async () => (await switcher().innerText()).replace(/\s+/g, '').replace('个人', '');
  await freshSolo();
  await page.waitForTimeout(2000); // 等切换器取完空间列表和未读数
  const beforeText = await buttonCount();
  const before = beforeText === '99+' ? 99 : Number(beforeText || 0);
  const expected = before + 1 > 99 ? '99+' : String(before + 1);
  await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: other.token,
    body: { title: 'acc-待我处理', assignee_type: 'member', assignee_id: me.userId },
  });
  await freshSolo();
  const deadline = Date.now() + 15_000;
  let count = '';
  while (Date.now() < deadline) {
    count = await buttonCount();
    if (count === expected) break;
    await page.waitForTimeout(1000);
  }
  assert.equal(count, expected, `切换按钮上的未读数应从 ${before} 变成 ${expected}`);
  await switcher().hover();
  await seen(page.getByRole('tooltip').filter({ hasText: `${space.name} 1 条未读` }).first(), '悬停切换按钮没有逐个空间列出未读');
  await page.mouse.move(600, 400);

  await openSwitcher();
  await press(page.getByRole('menuitem', { name: new RegExp(space.name) }));
  await waitHash((h) => h === `#/team/${space.id}/inbox`, '点有未读的团队空间应进收件箱，而不是上次的「项目」页');
});

test(acc.case('D-2000', '个人模式切换按钮上未读数超过 9 仍显示两位数：一次派 10 个任务给我 → 按钮上的数比之前多 10，不再显示 9+'), async () => {
  const me = await login(USER, PASSWORD);
  const other = await tempUser();
  const space = await createSpace(other.token);
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });

  // 公用账号在别的团队空间可能本来就有未读：按钮上的数是总数，比派任务前多 10
  const buttonCount = async () => (await switcher().innerText()).replace(/\s+/g, '').replace('个人', '');
  await freshSolo();
  await page.waitForTimeout(2000); // 等切换器取完空间列表和未读数
  const beforeText = await buttonCount();
  const before = beforeText === '99+' ? 99 : Number(beforeText || 0);
  const expected = before + 10 > 99 ? '99+' : String(before + 10);
  for (let i = 1; i <= 10; i += 1) {
    await api('POST', `/team/v1/spaces/${space.id}/issues`, {
      token: other.token,
      body: { title: `acc-待我处理 ${i}`, assignee_type: 'member', assignee_id: me.userId },
    });
  }
  await freshSolo();
  const deadline = Date.now() + 20_000;
  let count = '';
  while (Date.now() < deadline) {
    count = await buttonCount();
    if (count === expected) break;
    await page.waitForTimeout(1000);
  }
  assert.equal(count, expected, `切换按钮上的未读数应从 ${before} 变成 ${expected}`);
});

test(acc.case('D-465', '切换器是侧栏抬头：标题栏下面单独一行、和导航同宽；当前空间只打对勾不挂未读；个人模式显示「个人」'), async () => {
  const me = await login(USER, PASSWORD);
  const other = await tempUser();
  const space = await createSpace(other.token);
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: other.token,
    body: { title: 'acc-待我处理', assignee_type: 'member', assignee_id: me.userId },
  });

  await freshSolo();
  await seen(switcher().filter({ hasText: '个人' }), '个人模式的切换按钮应显示「个人」');
  await enterSpace(space);
  const btn = await switcher().boundingBox();
  const toggle = await page.getByRole('button', { name: '切换侧边栏', exact: true }).boundingBox();
  const inbox = await teamNav().getByRole('link', { name: /收件箱/ }).boundingBox();
  assert.ok(btn.y >= toggle.y + toggle.height, `切换器应在标题栏按钮下面一行：切换器 y=${btn.y}，标题栏按钮底 ${toggle.y + toggle.height}`);
  assert.ok(Math.abs(btn.x - inbox.x) <= 2 && Math.abs(btn.width - inbox.width) <= 12, `切换器应和导航行同宽对齐：切换器 ${btn.x}/${btn.width}，收件箱 ${inbox.x}/${inbox.width}`);

  await openSwitcher();
  const row = page.getByRole('menuitem', { name: new RegExp(space.name) });
  const rowText = (await row.innerText()).replace(/\s+/g, '');
  assert.equal(rowText, `${space.name[0].toUpperCase()}${space.name}`, `当前空间那一行只该有头像和名字，不挂未读数：${rowText}`);
  assert.equal(await row.locator('svg').count(), 1, '当前空间那一行应有对勾');
  await page.keyboard.press('Escape');
});

/** 行的文字（含行尾快捷键徽标），去掉空白 */
const rowText = async (locator) => (await locator.innerText()).replace(/\s+/g, '');
const box = async (locator) => {
  const b = await locator.boundingBox();
  assert.ok(b, '要量的行不在界面上');
  return b;
};

test(acc.case('D-466', '两种模式侧栏逐行对齐：新建 C、搜索 Ctrl+K，下一行紧随其后；分组箭头悬停才出现'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await freshSolo();
  // 鼠标别停在搜索行上，否则它会展开成输入框
  await page.mouse.move(900, 500);

  const solo = soloNav();
  const soloNew = solo.getByRole('button', { name: '新建', exact: true });
  const soloSearch = solo.getByRole('button', { name: '搜索', exact: true });
  const soloAuto = solo.getByRole('button', { name: '自动化', exact: true });
  assert.equal(await rowText(soloNew), '新建C', '个人模式「新建」行尾应标着 C');
  assert.equal(await rowText(soloSearch.locator('..')), '搜索Ctrl+K', '个人模式「搜索」行尾应标着 Ctrl+K');
  const sSwitch = await box(switcher());
  const sNew = await box(soloNew);
  const sSearch = await box(soloSearch.locator('..'));
  const sAuto = await box(soloAuto);
  assert.ok(sNew.y < sSearch.y && sSearch.y < sAuto.y, `个人模式应依次是新建、搜索、自动化：${sNew.y} / ${sSearch.y} / ${sAuto.y}`);
  const right = (b) => b.x + b.width;
  assert.ok(Math.abs(right(sNew) - right(sSearch)) <= 1 && Math.abs(right(sNew) - right(sAuto)) <= 1,
    `个人模式「新建」「搜索」「自动化」右边缘应对齐（行尾快捷键对齐）：${right(sNew)} / ${right(sSearch)} / ${right(sAuto)}`);
  const soloGap = sAuto.y - (sSearch.y + sSearch.height);
  const soloRowGap = sSearch.y - (sNew.y + sNew.height);
  assert.ok(Math.abs(soloGap - soloRowGap) <= 1, `个人模式「搜索」和「自动化」之间不该空一段：${soloGap}px，行距 ${soloRowGap}px`);

  await enterSpace(space);
  await page.mouse.move(900, 500);
  const nav = teamNav();
  const teamNew = nav.getByRole('button', { name: '新建任务', exact: true });
  const teamSearch = nav.getByRole('button', { name: '搜索', exact: true });
  const inbox = nav.getByRole('link', { name: /收件箱/ });
  assert.equal(await rowText(teamNew), '新建任务C', '团队模式「新建任务」行尾应标着 C');
  assert.equal(await rowText(teamSearch), '搜索Ctrl+K', '团队模式「搜索」行尾应标着 Ctrl+K');
  const tSwitch = await box(switcher());
  const tNew = await box(teamNew);
  const tSearch = await box(teamSearch);
  const tInbox = await box(inbox);
  assert.ok(Math.abs(right(tNew) - right(tSearch)) <= 1, `团队模式「新建任务」「搜索」右边缘应对齐：${right(tNew)} / ${right(tSearch)}`);
  assert.ok(tNew.y < tSearch.y && tSearch.y < tInbox.y, `团队模式应依次是新建任务、搜索、收件箱：${tNew.y} / ${tSearch.y} / ${tInbox.y}`);

  const near = (a, b) => Math.abs(a - b) <= 1;
  assert.ok(near(sSwitch.y + sSwitch.height, tSwitch.y + tSwitch.height), `两种模式的切换器应在同一高度：个人 ${sSwitch.y}，团队 ${tSwitch.y}`);
  assert.ok(near(sNew.y - (sSwitch.y + sSwitch.height), tNew.y - (tSwitch.y + tSwitch.height)), `「新建」到切换器的距离应一样：个人 ${sNew.y}，团队 ${tNew.y}`);
  assert.ok(near(sSearch.y, tSearch.y), `「搜索」应在同一高度：个人 ${sSearch.y}，团队 ${tSearch.y}`);
  assert.ok(near(sAuto.y, tInbox.y), `「自动化」和「收件箱」应在同一高度：个人 ${sAuto.y}，团队 ${tInbox.y}`);

  const work = nav.getByRole('button', { name: '工作', exact: true });
  const arrowOpacity = () => work.locator('svg').evaluate((el) => getComputedStyle(el).opacity);
  assert.equal(await arrowOpacity(), '0', '「工作」旁的折叠箭头平时应看不见');
  await work.hover();
  const deadline = Date.now() + 2_000;
  while ((await arrowOpacity()) !== '1' && Date.now() < deadline) await page.waitForTimeout(100);
  assert.equal(await arrowOpacity(), '1', '鼠标移到「工作」上，折叠箭头应出现');
  await page.mouse.move(900, 500);
});

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

/** 登录的团队空间 + 进它的任务页，返回空间和接口调用器。 */
async function spaceOnIssues() {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await freshSolo();
  await go(page, `#/team/${space.id}/issues`);
  await teamNav().waitFor();
  return { space, call: (method, path, body) => api(method, path, { token: me.token, body }) };
}

test(acc.case('D-1361', '侧栏「置顶」里有一个 acc- 项目和一个 acc- 任务：鼠标移到项目行上 → 行尾出现 ✕「取消置顶」；点它 → 这行消失、页面没有跳进项目；服务端置顶只剩那个任务；任务那行前面是状态圈'), async () => {
  const { space, call } = await spaceOnIssues();
  const project = await call('POST', `/team/v1/spaces/${space.id}/projects`, { title: accName('proj') });
  const issue = await call('POST', `/team/v1/spaces/${space.id}/issues`, { title: accName('issue'), status: 'in_progress' });
  for (const [kind, item] of [['project', project], ['issue', issue]]) {
    await call('POST', `/team/v1/spaces/${space.id}/pins`, { item_type: kind, item_id: item.id });
  }
  await go(page, `#/team/${space.id}/projects`);
  await go(page, `#/team/${space.id}/issues`);
  const projectRow = teamNav().getByRole('link', { name: project.title, exact: true });
  await seen(projectRow, '侧栏置顶里没有项目');
  await seen(teamNav().getByRole('link', { name: new RegExp(issue.title) }), '侧栏置顶里没有任务');
  assert.ok(await teamNav().getByRole('link', { name: new RegExp(issue.title) }).locator('svg').count() >= 1, '任务置顶行前面没有状态圈');

  await projectRow.hover();
  const unpin = teamNav().getByRole('button', { name: '取消置顶', exact: true });
  await seen(unpin, '悬停置顶行没有出现 ✕');
  assert.ok(Number(await unpin.evaluate((el) => getComputedStyle(el).opacity)) > 0.9, '悬停时 ✕ 还是透明的');
  await press(unpin);
  await projectRow.waitFor({ state: 'detached' });
  await until(async () => (await call('GET', `/team/v1/spaces/${space.id}/pins`)).map((p) => p.item_id).join() === issue.id, '服务端置顶没有只剩任务');
  assert.ok((await page.evaluate(() => location.hash)).endsWith('/issues'), '点 ✕ 进了项目详情');
});

test(acc.case('D-1362', '侧栏「新建任务」：点开新建窗口写了标题再关掉 → 图标右上角亮一个小圆点；再打开，标题还在，点「创建任务」→ 小圆点灭了，服务端多了这条任务。没写任何字就关掉不亮点'), async () => {
  const { space, call } = await spaceOnIssues();
  const newButton = teamNav().getByRole('button', { name: '新建任务', exact: true });
  const dot = newButton.locator('[data-draft-dot]');
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  const title = accName('issue');

  await press(newButton);
  await seen(dialog, '点「新建任务」没有弹出窗口');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await dot.count(), 0, '什么都没写，「新建任务」不该亮点');

  await press(newButton);
  await dialog.getByPlaceholder('任务标题').fill(title);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await seen(dot, '写了标题关掉窗口，「新建任务」没有亮小圆点');

  await press(newButton);
  await seen(dialog.getByPlaceholder('任务标题'), '再打开没有新建窗口');
  assert.equal(await dialog.getByPlaceholder('任务标题').inputValue(), title, '草稿标题没有带回来');
  await press(dialog.getByRole('button', { name: '创建任务', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  await dot.waitFor({ state: 'detached' });
  const found = async () => (await call('GET', `/team/v1/spaces/${space.id}/issues?q=${encodeURIComponent(title)}`)).issues;
  await until(async () => (await found()).length === 1, '服务端没有建出这条任务');
});

test(acc.case('D-1363', '新建任务窗口没填标题：鼠标移到「创建任务」上 → 提示「请输入标题后再创建」；点它不会建任务，光标回到标题框；填了标题再移上去 → 没有这条提示'), async () => {
  const { space, call } = await spaceOnIssues();
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  await press(teamNav().getByRole('button', { name: '新建任务', exact: true }));
  await seen(dialog, '点「新建任务」没有弹出窗口');
  const submit = dialog.getByRole('button', { name: '创建任务', exact: true });
  const hint = page.getByText('请输入标题后再创建', { exact: true });

  await submit.hover();
  await seen(hint.first(), '没填标题，悬停「创建任务」没有出现提示');
  await submit.click({ force: true });
  assert.equal(await dialog.getByPlaceholder('任务标题').evaluate((el) => el === document.activeElement), true, '点了没填标题的「创建任务」，光标没回到标题框');
  assert.equal((await call('GET', `/team/v1/spaces/${space.id}/issues`)).issues.length, 0, '没填标题点创建，服务端建出了任务');

  await dialog.getByPlaceholder('任务标题').fill(accName('issue'));
  await page.mouse.move(0, 0);
  await submit.hover();
  await page.waitForTimeout(800);
  assert.equal(await hint.count(), 0, '填了标题还在提示「请输入标题后再创建」');
  await page.keyboard.press('Escape');
});

test(acc.case('D-2016', '团队空间左下角账号栏有火焰图标：点开弹出「更新公告」，关掉后还在团队页；个人模式下同一个图标也能打开'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await freshSolo();
  await enterSpace(space);

  const flame = page.getByRole('button', { name: '查看版本日志', exact: true });
  const dialog = page.getByRole('dialog', { name: '更新公告' });
  await seen(flame, '团队空间左下角没有火焰图标');
  await press(flame);
  await seen(dialog, '点团队空间的火焰图标没有弹出「更新公告」');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await teamNav().waitFor();

  await openSwitcher();
  await press(soloItem());
  await waitHash((h) => h.startsWith('#/cc-agent'), '切回个人模式失败');
  await seen(page.getByRole('button', { name: '查看版本日志', exact: true }), '个人模式左下角没有火焰图标');
  await press(page.getByRole('button', { name: '查看版本日志', exact: true }));
  await seen(dialog, '个人模式点火焰图标没有弹出「更新公告」');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
});
