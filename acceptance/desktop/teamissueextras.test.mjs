// Team · 任务重复与搜索：D-241 状态选择器「标为重复」与侧栏重复区。
// D-2006 命令面板本地秒出跟得上改名、项目行带项目图标、Ctrl+点击任务开独立窗口。
// 团队空间和任务经控制面对外接口准备，收尾经接口删空间。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

let page;
let browser;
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
  return String(r.node_token);
}

async function newSpace(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

before(async () => {
  ({ page, browser } = await app());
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
  while (Date.now() < deadline) {
    if (await pred()) return;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

test(acc.case('D-241', '状态选择器底部「标为重复」：选原任务后侧栏出现重复区，「不是重复」恢复'), async () => {
  const token = await login();
  const space = await newSpace(token);
  const mk = (title) => api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title } });
  const me = await mk(accName('me'));
  const original = await mk(accName('original'));

  await go(page, `#/team/${space.id}/issues/${me.id}`);
  const props = page.getByRole('region', { name: '属性', exact: true });
  await props.waitFor();
  const dups = page.getByRole('region', { name: '重复', exact: true });
  assert.equal(await dups.count(), 0, '没有重复关系时侧栏不该有「重复」区');
  await press(props.getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('button', { name: '标为重复', exact: true }));
  const dialog = page.getByRole('dialog', { name: '标为重复' });
  await dialog.getByRole('textbox', { name: '按编号或标题搜索任务' }).fill(original.identifier);
  await press(dialog.getByRole('option', { name: new RegExp(original.title) }));
  const row = dups.getByTestId('duplicate-of');
  await row.getByText(original.title).waitFor();
  await until(async () => (await api('GET', `/team/v1/issues/${me.id}`, { token })).status === 'cancelled', '标为重复后任务没变成 cancelled');
  await press(props.getByRole('button', { name: '状态', exact: true }));
  await page.getByRole('button', { name: '更改原任务', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await press(row.getByRole('button', { name: '不是重复', exact: true }));
  await dups.waitFor({ state: 'detached' });
  const back = await api('GET', `/team/v1/issues/${me.id}`, { token });
  assert.equal(back.status, 'todo');
  assert.equal(back.duplicate_of, null);
});

test(acc.case('D-2006', 'Ctrl+K：项目行带项目图标，经接口改名后再搜是新标题，Ctrl+点击任务弹出独立窗口、主窗口不动'), async () => {
  const token = await login();
  const space = await newSpace(token);
  const word = accName('cat');
  await api('POST', `/team/v1/spaces/${space.id}/projects`, { token, body: { title: `${word} project`, icon: '🚀' } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title: `${word} issue` } });

  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^搜索/ }).waitFor();
  const input = page.getByRole('combobox', { name: '搜索，或输入要做的事…' });
  await page.keyboard.press('Control+K');
  await input.fill(word);
  await page.getByRole('option', { name: new RegExp(issue.identifier) }).waitFor();
  assert.ok((await page.getByRole('option', { name: /project/ }).innerText()).includes('🚀'), '项目行前没有项目图标 🚀');
  await page.keyboard.press('Escape');
  await input.waitFor({ state: 'detached' });

  const renamed = accName('renamed');
  await api('PATCH', `/team/v1/issues/${issue.id}`, { token, body: { title: renamed } });
  await page.keyboard.press('Control+K');
  await input.fill(renamed);
  const row = page.getByRole('option', { name: new RegExp(issue.identifier) });
  await until(async () => (await row.innerText().catch(() => '')).includes(renamed), '改名后再搜，结果里不是新标题');

  const popupsOf = () => browser.contexts().flatMap((c) => c.pages())
    .filter((p) => !p.isClosed() && p.url().includes('teamIssueWindow=1') && p.url().includes(issue.id));
  cleanups.push(async () => { for (const p of popupsOf()) await p.close(); });
  await row.click({ modifiers: ['Control'] });
  await until(async () => popupsOf().length === 1, 'Ctrl+点击任务后没有弹出独立窗口', 60_000);
  const popup = popupsOf()[0];
  await popup.getByRole('textbox', { name: '标题', exact: true }).waitFor({ timeout: 60_000 });
  assert.equal(await popup.getByRole('textbox', { name: '标题', exact: true }).inputValue(), renamed, '弹出窗口里不是这条任务');
  assert.equal(await page.evaluate(() => location.hash), `#/team/${space.id}/issues`, 'Ctrl+点击后主窗口跳走了');
});
