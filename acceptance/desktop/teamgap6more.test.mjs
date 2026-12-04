// D-1763 技能列表行尾「⋯」挂到数字员工 / 删除。
// D-1764 评论框 @ 候选列表 Ctrl+N / P / J / K 移动高亮。
// D-1766 命令面板「复制任务链接」，粘贴进评论变任务卡片。
// 团队空间、数字员工、任务、技能经控制面对外接口准备，收尾经接口删团队空间和数字员工的 AI 账号。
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

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token), userId: String(r.user.id) };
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
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

test(acc.case('D-1763', 'acc- 技能列表有 A、B 两个 skill 和一名数字员工：A 行尾「⋯」→「挂到数字员工」→ 点员工名，A 挂上、B 没动，不用先勾选；再点 A 的「⋯」→ 删除并确认 → A 消失、B 还在'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const a = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill-a'), content: '# a' } });
  const b = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill-b'), content: '# b' } });
  await go(page, `#/team/${space.id}/skills`);
  await seen(page.getByRole('button', { name: `${a.name} 的操作`, exact: true }), '列表行尾没有「⋯」');

  await press(page.getByRole('button', { name: `${a.name} 的操作`, exact: true }));
  await press(page.getByRole('menuitem', { name: '挂到数字员工', exact: true }));
  await press(page.getByRole('menuitem', { name: emp.name, exact: true }));
  const attached = async (skill) => (await api('GET', `/team/v1/employees/${emp.id}`)).skills?.some((s) => s.id === skill.id);
  await until(() => attached(a), 'A 没有挂到数字员工');
  assert.ok(!(await attached(b)), 'B 不该被挂上');
  assert.equal(await page.getByText(/已选择/).count(), 0, '行菜单不该选中行、弹出底部浮条');

  await press(page.getByRole('button', { name: `${a.name} 的操作`, exact: true }));
  await press(page.getByRole('menuitem', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await until(async () => {
    const names = (await api('GET', `/team/v1/spaces/${space.id}/skills`)).map((s) => s.name);
    return !names.includes(a.name) && names.includes(b.name);
  }, '删除后 A 没消失或 B 被误删');
});

test(acc.case('D-1764', 'acc- 任务评论框输入 @acc-emp 列出两个数字员工，第一项高亮：Ctrl+N 高亮到第二项，Ctrl+P 回第一项，Ctrl+J 再到第二项，Ctrl+K 回第一项（不弹出命令面板）；再 Ctrl+N 选到第二项回车 → 评论框里插入的就是它'), async () => {
  const space = await createSpace();
  await createEmployee(space);
  await createEmployee(space);
  const issue = await createIssue(space);
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const composer = page.getByRole('textbox', { name: /^写评论/ });
  await composer.waitFor();
  await composer.pressSequentially('@acc-emp');
  const list = page.getByRole('listbox', { name: '提及' });
  const options = list.getByRole('option');
  await until(async () => (await options.count()) >= 2, '提及候选不够两个');
  const activeIndex = () => options.evaluateAll((els) => els.findIndex((el) => el.getAttribute('aria-selected') === 'true'));
  assert.equal(await activeIndex(), 0, '刚弹出时第一项不是高亮');
  for (const [key, want] of [['Control+N', 1], ['Control+P', 0], ['Control+J', 1], ['Control+K', 0]]) {
    await page.keyboard.press(key);
    assert.equal(await activeIndex(), want, `${key} 之后高亮不在第 ${want + 1} 项`);
  }
  assert.equal(await page.getByRole('combobox', { name: '搜索，或输入要做的事…' }).count(), 0, '候选列表开着时 Ctrl+K 不该弹出命令面板');

  await page.keyboard.press('Control+N');
  const picked = (await options.nth(1).innerText()).split('\n')[0].trim();
  await page.keyboard.press('Enter');
  await until(async () => (await composer.innerText()).includes(picked), `回车后评论框里不是第二项（${picked}）`);
});

test(acc.case('D-1766', 'acc- 打开任务详情后 Ctrl+K，搜「复制」→ 有「复制任务链接」，回车 → 提示「已复制任务链接」；在评论框粘贴 → 变成这个任务的卡片（含任务编号），不是一串 mention:// 文字'), async () => {
  const space = await createSpace();
  const target = await createIssue(space);
  const host = await createIssue(space);
  await go(page, `#/team/${space.id}/issues/${target.id}`);
  const title = page.getByRole('textbox', { name: '标题', exact: true });
  await until(async () => (await title.inputValue().catch(() => '')) === target.title, '没打开目标任务');
  await page.keyboard.press('Control+K');
  const box = page.getByRole('combobox', { name: '搜索，或输入要做的事…' });
  await box.fill('复制');
  const command = page.getByRole('option', { name: '复制任务链接', exact: true });
  await seen(command, '命令面板里没有「复制任务链接」');
  await press(command);
  await seen(page.getByText(/已复制任务链接/), '没有提示已复制');
  await box.waitFor({ state: 'detached' });

  await go(page, `#/team/${space.id}/issues/${host.id}`);
  const composer = page.getByRole('textbox', { name: /^写评论/ });
  await composer.waitFor();
  await composer.click();
  await page.keyboard.press('Control+V');
  const chip = composer.locator('[data-mention="issue"]');
  await until(async () => (await chip.count()) === 1 && (await chip.innerText()).includes(target.identifier), `粘贴后评论框里没有 ${target.identifier} 的任务卡片`);
  assert.ok(!(await composer.innerText()).includes('mention://'), '粘贴后评论框里露出了 mention:// 原文');
});
