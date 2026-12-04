// D-223 在 skill 详情里挂载 / 停用 / 卸载数字员工、删除 skill。
// D-348 详情默认预览、「原文」里改、未保存提示与 Ctrl+S；D-349 列表写挂载员工名字、新建弹窗预填模板；D-350 挂载弹层搜索、点员工名字进员工详情；
// D-352 详情页头就地改名称 / 描述、属性栏挂载 / 卸载 / 版本、删除图标；D-353「保存并离开」、保存只在原文有改动时出现、预览里相对链接打开支持文件；
// D-460 从本机复制：全选、多选、同名全部覆盖。 D-2098 员工详情挂 Skill 弹窗就地新建。
// 团队空间、数字员工、skill 经控制面对外接口准备，收尾经接口删团队空间（skill 随空间删）和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, node, PASSWORD, presetOpenDialog, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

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
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace(token) {
  const name = accName('skills');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

async function createEmployee(token, spaceId) {
  const emp = await api('POST', `/team/v1/spaces/${spaceId}/employees`, {
    token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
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

test(acc.case('D-223', 'skill 详情里挂载、停用、卸载数字员工，删除 skill'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, {
    token: me.token, body: { name: accName('skill'), content: '# acc' },
  });
  await go(page, `#/team/${space.id}/skills/${skill.id}`);
  await press(page.getByRole('button', { name: '挂载', exact: true }));
  await press(page.getByRole('option', { name: emp.name, exact: true }));
  const toggle = page.getByRole('switch', { name: `为 ${emp.name} 启用` });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('data-state'), 'checked', '刚挂载的应是启用');

  await press(toggle);
  await until(async () => {
    const list = await api('GET', `/team/v1/employees/${emp.id}/skills`, { token: me.token });
    return list.some((s) => s.id === skill.id && s.enabled === false);
  }, '关掉开关后服务端没有停用');

  await press(page.getByRole('button', { name: `从 ${emp.name} 卸载` }));
  await toggle.waitFor({ state: 'detached' });
  assert.deepEqual(await api('GET', `/team/v1/employees/${emp.id}/skills`, { token: me.token }), []);

  await press(page.getByRole('button', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await until(async () => (await page.evaluate(() => location.hash)).endsWith('/skills'), '删除后没有回到列表');
  await page.getByRole('button', { name: '新建 Skill', exact: true }).first().waitFor();
  assert.equal(await page.getByRole('row').filter({ hasText: skill.name }).count(), 0, '删掉的 skill 还在列表里');
});

test(acc.case('D-348', 'skill 详情默认看渲染好的 Markdown，「原文」里改；没保存就切文件、离开会问，Ctrl+S 保存'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, {
    token: me.token, body: { name: accName('skill'), content: '# acc 标题\n\nacc 正文', files: [{ path: 'refs/a.md', content: 'acc 支持' }] },
  });
  await go(page, `#/team/${space.id}/skills/${skill.id}`);
  await seen(page.getByRole('heading', { name: 'acc 标题', exact: true }), '默认没有渲染 Markdown 标题');
  assert.equal(await page.getByRole('textbox', { name: 'SKILL.md', exact: true }).count(), 0, '默认不该是原文编辑区');
  const files = page.getByRole('navigation', { name: '文件' });
  await seen(files.getByText('主文件', { exact: true }), '文件区没有「主文件」分组');
  await seen(files.getByText('支持文件 1', { exact: true }), '文件区没有「支持文件」分组');
  await seen(files.getByRole('button', { name: 'refs', exact: true }), '支持文件没有按目录显示');

  await press(page.getByRole('radio', { name: '原文', exact: true }));
  const editor = page.getByRole('textbox', { name: 'SKILL.md', exact: true });
  await editor.fill('# acc 改过');
  await seen(page.getByTitle('有未保存的修改'), '改了没保存，文件名后没有 ●');

  await press(files.getByTitle('refs/a.md', { exact: true }));
  const dialog = page.getByRole('alertdialog');
  await press(dialog.getByRole('button', { name: '继续编辑', exact: true }));
  await until(async () => (await dialog.count()) === 0, '点「继续编辑」后确认框没关');
  assert.equal(await editor.inputValue(), '# acc 改过', '继续编辑后改的内容没了');

  await editor.focus();
  await page.keyboard.press('Control+S');
  await seen(page.getByRole('status').filter({ hasText: '已保存' }), 'Ctrl+S 后没有「已保存」');
  await until(async () => (await api('GET', `/team/v1/skills/${skill.id}`, { token: me.token })).content === '# acc 改过',
    'Ctrl+S 后服务端内容没变');

  await press(files.getByTitle('refs/a.md', { exact: true }));  // 存过了，切文件不再问
  await seen(page.getByText('acc 支持', { exact: true }), '没切到支持文件');
  await press(page.getByRole('radio', { name: '原文', exact: true }));
  await page.getByRole('textbox', { name: 'refs/a.md', exact: true }).fill('acc 不要了');
  await press(page.getByRole('heading', { level: 1 }).getByRole('button', { name: 'Skills', exact: true }));  // 标题行的面包屑
  await press(dialog.getByRole('button', { name: '放弃修改', exact: true }));
  await until(async () => (await page.evaluate(() => location.hash)).endsWith('/skills'), '放弃修改后没有回到列表');
  const fresh = await api('GET', `/team/v1/skills/${skill.id}`, { token: me.token });
  assert.equal(fresh.files.find((f) => f.path === 'refs/a.md')?.content, 'acc 支持', '放弃的修改被存上了');
});

test(acc.case('D-349', 'Skills 列表的「数字员工」列写挂载员工的名字；新建弹窗有说明和 ×，手动创建预填 SKILL.md 模板'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const used = await api('POST', `/team/v1/spaces/${space.id}/skills`, { token: me.token, body: { name: accName('skill'), content: '# acc' } });
  await api('POST', `/team/v1/employees/${emp.id}/skills/add`, { token: me.token, body: { skill_ids: [used.id] } });

  await go(page, `#/team/${space.id}/skills`);
  const row = page.getByRole('row').filter({ hasText: used.name });
  await seen(row.getByText(emp.name, { exact: true }), '「数字员工」列没有写挂载员工的名字');

  await press(page.getByRole('button', { name: '新建 Skill', exact: true }).first());
  await press(page.getByRole('menuitem', { name: /^手动创建/ }));
  const dialog = page.getByRole('dialog');
  const content = dialog.getByLabel('SKILL.md', { exact: true });
  const template = await content.inputValue();
  for (const heading of ['适用场景', '开始前检查', '执行步骤', '交付形式', '何时停下确认']) {
    assert.ok(template.includes(`## ${heading}`), `SKILL.md 模板里没有「${heading}」`);
  }
  await dialog.getByLabel('名称', { exact: true }).fill(accName('skill'));
  await content.fill('');
  assert.ok(await dialog.getByRole('button', { name: '创建', exact: true }).isDisabled(), 'SKILL.md 清空了还能创建');
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await until(async () => (await dialog.count()) === 0, '点 × 弹窗没关');
});

test(acc.case('D-350', 'skill 详情「挂载」弹层能搜数字员工；挂上后点员工名字进员工详情'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, { token: me.token, body: { name: accName('skill'), content: '# acc' } });
  await go(page, `#/team/${space.id}/skills/${skill.id}`);
  await press(page.getByRole('button', { name: '挂载', exact: true }));
  const search = page.getByPlaceholder('搜索…', { exact: true });
  await search.fill('acc-不存在的员工');
  await seen(page.getByText('没有匹配项', { exact: true }), '搜不到时没有「没有匹配项」');
  await search.fill(emp.name);
  await press(page.getByRole('option', { name: emp.name, exact: true }));
  await page.getByRole('switch', { name: `为 ${emp.name} 启用` }).waitFor();

  await press(page.getByRole('button', { name: emp.name, exact: true }));
  await until(async () => (await page.evaluate(() => location.hash)).endsWith(`/employees/${emp.id}`), '点员工名字没有进员工详情');
});

test(acc.case('D-352', 'skill 详情：页头点名称、描述就地改；属性栏「挂载」挂上、开关旁不写字、卸载悬停才出现；「版本」打开历史；删除图标删掉'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, { token: me.token, body: { name: accName('skill'), content: '# acc' } });
  await go(page, `#/team/${space.id}/skills/${skill.id}`);
  const title = page.getByRole('heading', { level: 2 }).getByRole('button', { name: skill.name, exact: true });
  await seen(title, '页头没有可点的名称');
  assert.equal(await page.getByRole('textbox', { name: '名称', exact: true }).count(), 0, '属性栏不该再有常驻的名称框');
  assert.equal(await page.getByRole('textbox', { name: '描述', exact: true }).count(), 0, '属性栏不该再有常驻的描述框');

  const renamed = accName('skill');
  await press(title);
  const nameBox = page.getByRole('textbox', { name: '名称', exact: true });
  await nameBox.fill(renamed);
  await nameBox.press('Enter');
  await until(async () => (await api('GET', `/team/v1/skills/${skill.id}`, { token: me.token })).name === renamed, '改的名称没存到服务端');
  await seen(page.getByRole('heading', { level: 2 }).getByRole('button', { name: renamed, exact: true }), '页头名称没换成新名字');

  await press(page.getByRole('button', { name: '添加描述', exact: true }));
  const descBox = page.getByRole('textbox', { name: '描述', exact: true });
  await descBox.fill('acc 页头描述');
  await descBox.press('Enter');
  await until(async () => (await api('GET', `/team/v1/skills/${skill.id}`, { token: me.token })).description === 'acc 页头描述',
    '改的描述没存到服务端');
  await seen(page.getByRole('button', { name: 'acc 页头描述', exact: true }), '页头没显示新描述');

  assert.equal(await page.getByRole('button', { name: '挂到数字员工', exact: true }).count(), 0, '页头还有「挂到数字员工」');
  assert.equal(await page.getByText(/^1 名数字员工$/).count(), 0, '页头还有「N 名数字员工」元信息');
  const employees = page.getByRole('region', { name: '数字员工（0）', exact: true });
  await press(employees.getByRole('button', { name: '挂载', exact: true }));
  await press(page.getByRole('option', { name: emp.name, exact: true }));
  const toggle = page.getByRole('switch', { name: `为 ${emp.name} 启用` });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('data-state'), 'checked', '从属性栏挂上的应是启用');
  const list = page.getByRole('region', { name: '数字员工（1）', exact: true });
  assert.equal(await list.getByText('启用', { exact: true }).count(), 0, '开关旁还写着「启用」');
  const detach = list.getByRole('button', { name: `从 ${emp.name} 卸载`, exact: true });
  assert.equal(await detach.evaluate((el) => getComputedStyle(el.parentElement.parentElement).opacity), '0', '卸载按钮没悬停就露出来了');
  await list.getByText(emp.name, { exact: true }).hover();
  await until(async () => (await detach.evaluate((el) => getComputedStyle(el.parentElement.parentElement).opacity)) === '1', '悬停这一行卸载按钮没出现');

  const props = page.getByRole('region', { name: '属性', exact: true });
  await seen(props.getByText('1 个文件', { exact: true }), '属性栏「文件」不是「1 个文件」');
  await press(props.getByRole('button', { name: /^第 \d+ 版/ }));
  await seen(page.getByRole('dialog').getByText(`历史版本 · ${renamed}`, { exact: true }), '点属性栏「版本」没打开历史版本');
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });

  await press(page.getByRole('button', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await until(async () => (await page.evaluate(() => location.hash)).endsWith('/skills'), '删除后没有回到列表');
});

test(acc.case('D-353', 'skill 详情：预览里点相对链接打开支持文件；「保存」只在原文有改动时出现；离开时 Ctrl+Enter「保存并离开」'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, {
    token: me.token,
    body: { name: accName('skill'), content: '# acc 标题\n\n见 [看参考](refs/a.md)', files: [{ path: 'refs/a.md', content: 'acc 支持' }] },
  });
  await go(page, `#/team/${space.id}/skills/${skill.id}`);
  await seen(page.getByRole('heading', { name: 'acc 标题', exact: true }), '默认没有渲染 Markdown');
  assert.equal(await page.getByRole('button', { name: '保存', exact: true }).count(), 0, '预览里不该有「保存」');

  await press(page.getByRole('button', { name: '看参考', exact: true }));
  await seen(page.getByText('acc 支持', { exact: true }), '点相对链接没有打开支持文件');
  const files = page.getByRole('navigation', { name: '文件' });
  assert.equal(await files.getByTitle('refs/a.md', { exact: true }).getAttribute('aria-current'), 'true', '文件树里没选中这个文件');

  await press(page.getByRole('radio', { name: '原文', exact: true }));
  assert.equal(await page.getByRole('button', { name: '保存', exact: true }).count(), 0, '没改动时不该有「保存」');
  const editor = page.getByRole('textbox', { name: 'refs/a.md', exact: true });
  await editor.fill('acc 改过');
  await seen(page.getByRole('button', { name: '保存', exact: true }), '原文里改了没出现「保存」');

  await press(files.getByTitle('SKILL.md', { exact: true }));
  const dialog = page.getByRole('alertdialog');
  for (const name of ['保存并离开', '放弃修改', '继续编辑']) {
    await seen(dialog.getByRole('button', { name, exact: true }), `离开确认里没有「${name}」`);
  }
  await page.keyboard.press('Control+Enter');
  await until(async () => (await dialog.count()) === 0, 'Ctrl+Enter 后确认框没关');
  await seen(page.getByRole('heading', { name: 'acc 标题', exact: true }), '保存并离开后没有切到 SKILL.md');
  const fresh = await api('GET', `/team/v1/skills/${skill.id}`, { token: me.token });
  assert.equal(fresh.files.find((f) => f.path === 'refs/a.md')?.content, 'acc 改过', '「保存并离开」没有存上');
});

test(acc.case('D-460', '新建 Skill「从本机复制」：全选勾上全部再取消；勾两个其中一个同名 →「全部覆盖」后两个都在、同名的换成本机内容'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const names = [accName('d460a'), accName('d460b')];
  const locals = names.map((name) => nodePath.join(os.homedir(), '.agents', 'skills', name));
  names.forEach((name, i) => {
    fs.mkdirSync(locals[i], { recursive: true });
    fs.writeFileSync(nodePath.join(locals[i], 'SKILL.md'), `---\nname: ${name}\ndescription: acc D-460 本机 Skill\n---\n\n# 本机版本\n`);
  });
  try {
    const old = await api('POST', `/team/v1/spaces/${space.id}/skills`, {
      token: me.token, body: { name: names[0], description: 'acc D-460', content: '# 团队旧内容' },
    });
    await go(page, `#/team/${space.id}/skills`);
    await press(page.getByRole('button', { name: '新建 Skill', exact: true }).first());
    await press(page.getByRole('menuitem', { name: /^从本机复制/ }));
    const dialog = page.getByRole('dialog');
    for (const name of names) await dialog.getByText(name, { exact: true }).waitFor({ timeout: 30_000 });

    const boxes = dialog.getByRole('list').getByRole('checkbox');
    const total = await boxes.count();
    const all = dialog.getByRole('checkbox', { name: `全选（${total} 个）` });
    await press(all);
    for (let i = 0; i < total; i += 1) assert.ok(await boxes.nth(i).isChecked(), '全选后每一项都应勾上');
    await dialog.getByRole('button', { name: total > 1 ? `复制 ${total} 个` : '复制', exact: true }).waitFor();
    await press(all);
    for (let i = 0; i < total; i += 1) assert.ok(!(await boxes.nth(i).isChecked()), '再点全选应全部取消');

    for (const name of names) await press(dialog.getByText(name, { exact: true }));
    await press(dialog.getByRole('button', { name: '复制 2 个', exact: true }));
    await dialog.getByText(`本团队空间已经有同名 Skill：「${names[0]}」。`).waitFor({ timeout: 60_000 });
    await press(dialog.getByRole('button', { name: '全部覆盖', exact: true }));
    await page.getByText('已复制 2 个 Skill').first().waitFor({ timeout: 60_000 });
    await until(async () => !(await dialog.isVisible()), '复制完对话框应关掉');
    assert.match(await page.evaluate(() => location.hash), /\/skills$/, '一次复制多个应留在 Skill 列表');
    for (const name of names) await page.getByText(name, { exact: true }).first().waitFor({ timeout: 15_000 });
    const updated = await api('GET', `/team/v1/skills/${old.id}`, { token: me.token });
    assert.match(updated.content, /本机版本/, '同名的选了全部覆盖，正文应换成本机的');
  } finally {
    for (const dir of locals) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(acc.case('D-2098', '员工详情挂 Skill 弹窗：写明来自团队空间，能就地新建并挂上，全挂完时提示去新建'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const old = await api('POST', `/team/v1/spaces/${space.id}/skills`, { token: me.token, body: { name: accName('skill'), content: '# acc' } });
  const fresh = accName('skill');
  const detail = `#/team/${space.id}/employees/${emp.id}`;
  await go(page, detail);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await press(page.getByRole('tab', { name: 'Skill', exact: true }));

  const openPicker = async () => {
    await press(page.getByRole('button', { name: '添加 Skill', exact: true }));
    const d = page.getByRole('dialog', { name: `给 ${emp.name} 挂上 Skill` });
    await seen(d, '挂 Skill 弹窗标题不对');
    return d;
  };

  let picker = await openPicker();
  await seen(picker.getByText(old.name, { exact: true }), '列表里没有团队空间那个 skill');
  await press(picker.getByRole('button', { name: '新建 Skill', exact: true }));
  const create = page.getByRole('dialog', { name: '新建 Skill' });
  await seen(create.getByText('手动创建', { exact: true }), '没有换成新建弹窗');
  await press(create.getByRole('button', { name: '关闭', exact: true }));
  picker = page.getByRole('dialog', { name: `给 ${emp.name} 挂上 Skill` });
  await seen(picker, '关掉新建弹窗没有回到挂 Skill 弹窗');

  await press(picker.getByRole('button', { name: '新建 Skill', exact: true }));
  const dialog = page.getByRole('dialog');
  await press(dialog.getByText('手动创建', { exact: true }));
  await dialog.getByLabel('名称', { exact: true }).fill(fresh);
  await dialog.getByLabel('SKILL.md', { exact: true }).fill('# acc 新建');
  await press(dialog.getByRole('button', { name: '创建', exact: true }));
  const section = page.getByRole('region', { name: 'Skill', exact: true });
  await seen(section.getByText(fresh, { exact: true }), '新建后员工的 Skill 列表里没有它');
  assert.ok((await page.evaluate(() => location.hash)).startsWith(detail), '新建后离开了员工详情');
  const spaceSkills = await api('GET', `/team/v1/spaces/${space.id}/skills`, { token: me.token });
  const created = spaceSkills.find((s) => s.name === fresh);
  assert.ok(created, '服务端团队空间里没有新建的 skill');
  await until(async () => (await api('GET', `/team/v1/employees/${emp.id}/skills`, { token: me.token }))
    .some((s) => s.id === created.id), '服务端员工没挂上新建的 skill');

  picker = await openPicker();
  await press(picker.getByRole('checkbox'));
  await press(picker.getByRole('button', { name: /^添加/ }));
  await until(async () => (await api('GET', `/team/v1/employees/${emp.id}/skills`, { token: me.token }))
    .some((s) => s.id === old.id), '服务端员工没挂上原来那个 skill');

  picker = await openPicker();
  await seen(picker.getByText('团队空间里的 Skill 都已经挂上了。要加新的，点左下角「新建 Skill」。', { exact: true }), '全挂完时没有提示');
  await seen(picker.getByRole('button', { name: '新建 Skill', exact: true }), '全挂完时没有「新建 Skill」');
  await press(picker.getByRole('button', { name: '取消', exact: true }));
});

test(acc.case('D-2292', '原生目录框一次导入多个团队技能，跳过同名时仍导入其它包'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'acc-skill-folders-'));
  const names = [accName('d2292a'), accName('d2292b')];
  const sources = names.map((name) => nodePath.join(root, name));
  try {
    names.forEach((name, index) => {
      fs.mkdirSync(sources[index]);
      fs.writeFileSync(nodePath.join(sources[index], 'SKILL.md'),
        `---\nname: ${name}\ndescription: acc 多选技能\n---\n\n版本 ${index + 1}\n`);
    });
    await api('POST', `/team/v1/spaces/${space.id}/skills`, {
      token: me.token, body: { name: names[0], content: '保留的旧版本' },
    });
    await go(page, `#/team/${space.id}/skills`);
    await press(page.getByRole('button', { name: '新建 Skill', exact: true }).first());
    await press(page.getByRole('menuitem', { name: /^从本机导入/ }));
    const dialog = page.getByRole('dialog');
    presetOpenDialog(sources);
    await press(dialog.getByRole('button', { name: /选.*文件夹/ }));
    for (const name of names) await dialog.getByText(name, { exact: true }).waitFor();
    await press(dialog.getByRole('button', { name: /导入 2 个/ }));
    await press(dialog.getByRole('button', { name: '全部跳过', exact: true }));
    await dialog.waitFor({ state: 'hidden' });
    const skills = await api('GET', `/team/v1/spaces/${space.id}/skills`, { token: me.token });
    assert.deepEqual(skills.map((skill) => skill.name).sort(), [...names].sort());
    const retained = skills.find((skill) => skill.name === names[0]);
    assert.match((await api('GET', `/team/v1/skills/${retained.id}`, { token: me.token })).content, /保留的旧版本/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
