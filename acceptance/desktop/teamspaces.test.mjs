// D-1545 标签使用数、删除确认写影响数量、取色器；D-464 设置·属性删除；D-371 从团队空间进设置时左栏下面接着这个空间一块。
// D-380 窄窗口时团队空间设置仍在左栏竖排；D-389 900 宽直接打开后面的分区时它在左栏露出并高亮。
// 临时号、任务经控制面对外接口准备，团队空间收尾经接口删掉。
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
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

async function tmpAccount() {
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  return { username, ...(await login(username, String(created.initial_password))) };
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

/** 设置页里团队空间那一块的小组，自上而下（D-371）；第一组「空间信息 / 成员 / 团队模板」直接挂在组头下面 */
const TEAM_GROUPS = ['任务与工作流', '个人', '连接'];
/** 设置页左栏里团队空间那一块 */
const teamBlock = () => page.getByRole('group', { name: '团队空间', exact: true });
/** 设置页左栏整列（应用设置 + 团队空间） */
const settingsColumn = () => page.getByRole('complementary', { name: '设置', exact: true });

/** 进团队空间的某个设置分区（设置页 ?space= 是哪个空间、?team= 是哪个分区）。 */
async function openSettings(space, tab) {
  await go(page, `#/settings?space=${space.id}&team=${tab}`);
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
}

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

test(acc.case('D-1545', '设置·标签：表里写每个标签的使用数；删除确认写明会从几个任务上摘掉；颜色除了色板还能用取色器'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('used');
  const label = await api('POST', `/team/v1/spaces/${space.id}/labels`, { token: me.token, body: { name, color: '#3b82f6' } });
  for (const n of ['a', 'b']) {
    await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName(`issue${n}`), label_ids: [label.id] } });
  }
  await openSettings(space, 'labels');

  const row = page.getByRole('row').filter({ hasText: name });
  await row.getByText('2 个任务', { exact: true }).waitFor();

  await press(row.getByRole('button', { name: `${name} 的操作`, exact: true }));
  await press(page.getByRole('menuitem', { name: '删除', exact: true }));
  const confirm = page.getByRole('alertdialog');
  await confirm.getByText('它将从 2 个任务上摘掉', { exact: false }).waitFor();
  await press(confirm.getByRole('button', { name: '取消', exact: true }));
  await confirm.waitFor({ state: 'detached' });
  assert.equal((await api('GET', `/team/v1/spaces/${space.id}/labels`, { token: me.token })).length, 1, '取消后标签被删了');

  await press(page.getByRole('button', { name: '新建标签', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建标签' });
  await dialog.getByLabel('名称', { exact: true }).fill(accName('picked'));
  await press(dialog.getByRole('button', { name: '自定义颜色', exact: true }));
  await page.getByLabel('十六进制色值', { exact: true }).fill('#123abc');
  await page.keyboard.press('Escape'); // 收起取色面板，弹窗还在
  await press(dialog.getByRole('button', { name: '创建', exact: true }));
  await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/labels`, { token: me.token })).some((l) => l.color === '#123abc'), '取色器选的颜色没有存到服务端');
});

test(acc.case('D-371', '从团队空间进设置：左栏上面是「应用」一组，下面是这个团队空间一块（组头是空间头像和名字，分「任务与工作流」「个人」「连接」小组）；空间信息页有「基本信息」卡片和「危险区」'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const block = teamBlock();
  const appGroup = page.getByRole('tablist', { name: '应用', exact: true });
  await withViewport(1400, 900, async () => {
    await openSettings(space, 'general');
    await seen(appGroup, '左栏没有「应用」一组');
    await seen(block.getByText(space.name, { exact: true }), '团队空间那一块的组头没有空间名');
    assert.ok((await block.locator('[data-avatar="space"]').count()) > 0, '团队空间那一块的组头没有空间头像');
    for (const name of ['空间信息', '成员', '团队模板']) await seen(block.getByRole('button', { name, exact: true }), `团队空间那一块没有「${name}」`);
    const groupLabels = await block.getByRole('group').evaluateAll((gs) => gs.map((g) => g.getAttribute('aria-label')));
    assert.deepEqual(groupLabels, TEAM_GROUPS, '团队空间那一块的小组不是 任务与工作流 → 个人 → 连接');
    const [appBox, teamBox] = await Promise.all([appGroup.boundingBox(), block.boundingBox()]);
    assert.ok(appBox.y + appBox.height <= teamBox.y + 1, '团队空间那一块不在应用设置下面');
    assert.equal(await block.locator('[aria-current="page"]').textContent(), '空间信息', '选中的不是「空间信息」');
    await seen(page.getByRole('heading', { level: 2, name: '空间信息', exact: true }), '右侧大标题不是「空间信息」');
    await seen(page.getByRole('region', { name: '基本信息', exact: true }), '「空间信息」页没有「基本信息」卡片');
    await seen(page.getByRole('region', { name: '危险区', exact: true }), '「空间信息」页没有单独的「危险区」');
  });
});

/** 1×1 的 PNG：裁剪框能读出尺寸，存下来的是裁成 256px 的 WebP */
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** 圆角 / 边长：圆角方形约 0.22，圆是 0.5 */
const radiusRatio = (locator) => locator.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) / el.getBoundingClientRect().width);

test(acc.case('D-1988', '设置·空间信息：空间图标能上传图片，裁剪后自动存；左上角切换器里空间头像换成这张图，是圆角方形'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const remote = () => api('GET', `/team/v1/spaces/${space.id}`, { token: me.token });
  await openSettings(space, 'general');
  await press(page.getByRole('button', { name: '更换头像', exact: true }));
  const pop = page.locator('[data-avatar-popover]');
  await seen(pop.getByRole('tab', { name: '表情', exact: true }), '空间头像弹层没有「表情」页签');
  await seen(pop.getByText('上传图片', { exact: true }), '空间头像弹层没有「上传图片」');
  await page.keyboard.press('Escape');

  await page.getByTestId('avatar-file').setInputFiles({ name: 'acc-space.png', mimeType: 'image/png', buffer: TINY_PNG });
  const dialog = page.getByRole('dialog', { name: '编辑头像' });
  await seen(dialog.locator('[data-avatar-crop-view] img'), '选完图片没有弹出裁剪框');
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  await until(async () => (await remote()).icon.startsWith('data:image/'), '上传的空间图标没有自动保存到服务端');

  const face = switcher().locator('[data-avatar="space"]');
  await seen(face.locator('img[src^="data:image/"]'), '左上角切换器里的空间头像没有换成上传的图');
  const ratio = await radiusRatio(face);
  assert.ok(ratio > 0.15 && ratio < 0.3, `切换器里的空间头像不是圆角方形：圆角 / 边长 = ${ratio}`);
});

test(acc.case('D-380', '窄窗口（700 宽）的设置页：团队空间那一块仍在左栏竖排，点一项就切过去'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await withViewport(700, 800, async () => {
    await openSettings(space, 'general');
    const code = teamBlock().getByRole('button', { name: '代码', exact: true });
    await code.scrollIntoViewIfNeeded();
    await press(code);
    await seen(page.getByRole('heading', { level: 2, name: '代码', exact: true }), '点「代码」后内容区大标题不是「代码」');
    await until(async () => (await hash()).includes('team=code'), '点「代码」后地址没切到 team=code');
  });
});

test(acc.case('D-389', '900 宽视口直接打开排在后面的团队空间设置分区：左栏里它整个露出来并高亮'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const column = settingsColumn();
  const shown = async (name) => {
    const box = await column.boundingBox();
    const item = await teamBlock().getByRole('button', { name, exact: true }).boundingBox();
    return Boolean(box && item && item.y >= box.y - 1 && item.y + item.height <= box.y + box.height + 1);
  };
  await withViewport(900, 800, async () => {
    for (const [tab, name] of [['quick-actions', '快捷操作'], ['code', '代码']]) {
      await openSettings(space, tab);
      await page.getByRole('heading', { level: 2, name, exact: true }).waitFor();
      await until(() => shown(name), `900 宽视口打开「${name}」后，它没有整个露在左栏里`);
      assert.equal(await teamBlock().locator('[aria-current="page"]').textContent(), name, `左栏里高亮的不是「${name}」`);
    }
  });
});

test(acc.case('D-464', '设置·属性：行尾「…」→「删除」并确认，打开「显示已归档」也看不到它'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('prop');
  await api('POST', `/team/v1/spaces/${space.id}/properties`, { token: me.token, body: { name, type: 'text' } });
  await openSettings(space, 'properties');
  const row = page.getByRole('row').filter({ hasText: name });
  await press(row.getByRole('button', { name: `${name} 的操作`, exact: true }));
  await press(page.getByRole('menuitem', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await row.waitFor({ state: 'detached' });
  await press(page.getByRole('switch', { name: '显示已归档', exact: true }));
  await page.waitForTimeout(500);
  assert.equal(await row.count(), 0, '打开「显示已归档」后删掉的属性又出现了');
  const props = await api('GET', `/team/v1/spaces/${space.id}/properties?include_archived=true`, { token: me.token });
  assert.ok(!props.some((p) => p.name === name), '服务端「已归档」列表里还有这个属性');
});

test(acc.case('D-1380', '设置页搜索也搜团队空间：输入设置名（含拼音）列出命中项并写明在哪个空间、哪个分区，回车跳到那个分区并让那一行闪一下；没有匹配写「没有匹配的设置」；× 清空'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const column = settingsColumn();
  const box = column.getByRole('combobox', { name: '搜索设置', exact: true });
  const results = column.getByRole('listbox', { name: '设置搜索结果', exact: true });
  await withViewport(1400, 900, async () => {
    await openSettings(space, 'general');
    await box.fill('zzzz-acc-不存在');
    await seen(results.getByText('没有匹配的设置', { exact: true }), '搜不到时没有写「没有匹配的设置」');
    await press(column.getByRole('button', { name: '清除搜索', exact: true }));
    assert.equal(await box.inputValue(), '', '点 × 后搜索框没有清空');
    assert.equal(await results.count(), 0, '点 × 后结果列表还在');

    await box.fill('renwuqianzhui');
    const hit = results.getByRole('option').filter({ hasText: '任务前缀' });
    await seen(hit.first(), '拼音「renwuqianzhui」没有搜到团队空间的「任务前缀」');
    await seen(hit.first().getByText(`${space.name} · 空间信息`, { exact: true }), '结果里没有写它在哪个空间、哪个分区');
    await box.press('Enter');
    await seen(page.getByRole('heading', { level: 2, name: '空间信息', exact: true }), '回车后没有跳到「空间信息」');
    const row = page.locator('[data-settings-anchor="prefix"]');
    await until(async () => (await row.getAttribute('data-flash')) === 'true', '跳过去后「任务前缀」这一行没有闪');
    await until(async () => (await row.getAttribute('data-flash')) === null, '闪过之后高亮没有消失', 4000);
    assert.equal(await box.inputValue(), '', '跳转后搜索框没有清空');

    await box.fill('添加成员');
    await press(results.getByRole('option').filter({ hasText: '添加成员' }).first());
    await seen(page.getByRole('heading', { level: 2, name: '成员', exact: true }), '点结果「添加成员」没有跳到「成员」');
  });
});

test(acc.case('D-1382', '设置·成员：行尾菜单「更改角色」下每个角色带图标和说明，当前角色打勾；「添加成员」弹窗的角色下拉里也带说明'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const other = await tmpAccount();
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: me.token, body: { user_id: other.userId, role: 'member' } });
  await openSettings(space, 'members');
  const row = page.getByRole('row').filter({ hasText: other.username });
  await row.waitFor();
  await press(row.getByRole('button', { name: `${other.username} 的操作` }));
  const menu = page.getByRole('menu');
  await seen(menu.getByText('更改角色', { exact: true }), '菜单里没有「更改角色」小标题');
  await seen(menu.getByText('完全访问权限，可管理所有设置', { exact: true }), '「所有者」没有说明');
  await seen(menu.getByText('管理成员与设置', { exact: true }), '「管理员」没有说明');
  const current = menu.getByRole('menuitem', { name: '成员', exact: true });
  await seen(current, '当前角色「成员」那一项没有（应只写角色名、不写「设为」）');
  assert.ok((await current.locator('svg').count()) >= 2, '当前角色那一项没有「图标 + 勾」');
  assert.equal(await menu.getByRole('menuitem', { name: '设为管理员', exact: true }).locator('svg').count(), 1, '「管理员」那一项应有图标、没有勾');
  await page.keyboard.press('Escape');

  await press(page.getByRole('button', { name: '添加成员', exact: true }));
  const dialog = page.getByRole('dialog', { name: '添加成员' });
  await seen(dialog, '点页头「添加成员」没有弹出添加成员的弹窗');
  await press(dialog.getByRole('combobox', { name: '角色', exact: true }));
  await seen(page.getByRole('option').filter({ hasText: '创建并处理任务' }).first(), '添加成员的角色下拉里「成员」没有说明');
  await seen(page.getByRole('option').filter({ hasText: '管理成员与设置' }).first(), '添加成员的角色下拉里「管理员」没有说明');
  await page.keyboard.press('Escape');
});
