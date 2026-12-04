// Team · 任务弹出独立窗口（补齐 Multica）：D-1070 任务详情头部「在新窗口打开」弹出只显示这条任务的窗口、关窗不影响主窗口；
// D-1071 两个窗口数据互通（弹出窗里改的主窗看得到，API 改的两边都看得到）；D-1072 弹出窗里去别的页面弹提示并留在原任务、回任务列表关窗；
// D-1073 在弹出窗里删除任务后窗口自己关掉、主窗口的列表里这条没了。
// 团队空间、任务经控制面 /team/v1 对外接口准备，收尾删掉；用例里弹出的窗口不论成败都关掉。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

let page;
let browser;
let me;
const cleanups = [];
const popups = new Set();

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

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

before(async () => {
  ({ browser, page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token) };
});
after(async () => {
  const errors = [];
  for (const popup of popups) {
    try { await popup.close(); } catch (error) { if (!popup.isClosed()) errors.push(error); }
  }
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

const titleBox = (p) => p.getByRole('textbox', { name: '标题', exact: true });
const openInWindow = (p) => p.getByRole('button', { name: '在新窗口打开', exact: true });
/** 弹出窗口的地址带 teamIssueWindow=1；这里认地址里的任务 id，不会拿到别的用例留下的窗口 */
const popupsOf = (issue) => browser.contexts().flatMap((c) => c.pages())
  .filter((p) => !p.isClosed() && p.url().includes('teamIssueWindow=1') && p.url().includes(issue.id));

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const last = await pred();
    if (last) return last;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

/** 主窗口打开任务详情，点「在新窗口打开」，等弹出窗口把这条任务渲染出来。dev 实例里新窗口要现编渲染层，给足时间。 */
async function popOut(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await titleBox(page).waitFor();
  await press(openInWindow(page));
  const popup = await until(async () => popupsOf(issue)[0], '点「在新窗口打开」后没有出现任务窗口', 60_000);
  popups.add(popup);
  popup.setDefaultTimeout(15_000);
  await titleBox(popup).waitFor({ timeout: 60_000 });
  return popup;
}

test(acc.case('D-1070', '任务详情头部「在新窗口打开」→ 弹出只显示这条任务的窗口（没有团队导航、不再有该按钮）；关掉它主窗口还在原任务'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const popup = await popOut(space, issue);

  assert.equal(await titleBox(popup).inputValue(), issue.title, '弹出窗口里不是这条任务');
  assert.equal(await popup.getByRole('complementary', { name: '团队导航', exact: true }).count(), 0, '弹出窗口里还有团队导航');
  assert.equal(await openInWindow(popup).count(), 0, '弹出窗口里还有「在新窗口打开」');
  assert.equal(await popup.evaluate(() => location.hash), `#/team/${space.id}/issues/${issue.id}`, '弹出窗口的地址不是这条任务');
  // 主窗口没被动：还在这条任务上
  assert.equal(await titleBox(page).inputValue(), issue.title, '弹出后主窗口不在这条任务上了');

  await popup.close();
  popups.delete(popup);
  await until(() => popupsOf(issue).length === 0, '弹出窗口没关掉');
  assert.equal(await titleBox(page).inputValue(), issue.title, '关掉弹出窗口后主窗口变了');
  assert.equal(await page.evaluate(() => location.hash), `#/team/${space.id}/issues/${issue.id}`, '关掉弹出窗口后主窗口地址变了');
});

test(acc.case('D-1071', '弹出窗口里改标题 → 服务端和主窗口都变；用接口再改标题 → 两个窗口都跟着变'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const popup = await popOut(space, issue);

  const first = accName('改名');
  await titleBox(popup).fill(first);
  await titleBox(popup).blur();
  await until(async () => (await api('GET', `/team/v1/issues/${issue.id}`)).title === first, '在弹出窗口里改的标题没存到服务端');
  await until(async () => (await titleBox(page).inputValue()) === first, '主窗口没跟着显示弹出窗口里改的标题');

  const second = accName('再改');
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { title: second } });
  await until(async () => (await titleBox(popup).inputValue()) === second, '弹出窗口没跟着显示接口改的标题');
  await until(async () => (await titleBox(page).inputValue()) === second, '主窗口没跟着显示接口改的标题');
});

test(acc.case('D-1072', '弹出窗口里地址换成收件箱 → 弹出提示「弹出窗口只显示任务详情，其他页面请在主窗口打开」、仍是这条任务；换成任务列表 → 窗口自己关掉'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const popup = await popOut(space, issue);

  await go(popup, `#/team/${space.id}/inbox`);
  await seen(popup.getByText('弹出窗口只显示任务详情，其他页面请在主窗口打开', { exact: true }), '去别的页面时没有提示');
  await until(async () => (await popup.evaluate(() => location.hash)) === `#/team/${space.id}/issues/${issue.id}`, '没有退回这条任务');
  assert.equal(await titleBox(popup).inputValue(), issue.title, '退回后窗口里不是这条任务');

  await popup.evaluate((h) => { location.hash = h; }, `#/team/${space.id}/issues`);
  await until(() => popup.isClosed(), '回任务列表时窗口没关');
  popups.delete(popup);
  assert.equal(await page.evaluate(() => location.hash.startsWith('#/team/')), true, '弹出窗口关掉后主窗口离开了 Team');
});

test(acc.case('D-1073', '弹出窗口里点「删除任务」确认 → 窗口自己关掉；主窗口任务页里这条没了'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  await go(page, `#/team/${space.id}/issues`);
  const row = page.locator(`[data-issue-id="${issue.id}"]`);
  await row.first().waitFor();
  // 弹出窗口要从详情页点开：先在主窗口进详情页，弹出后主窗口回到列表
  const popup = await popOut(space, issue);
  await go(page, `#/team/${space.id}/issues`);
  await row.first().waitFor();

  await press(popup.getByRole('button', { name: '更多操作', exact: true }));
  await press(popup.getByRole('menuitem', { name: '删除任务', exact: true }));
  await press(popup.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await until(() => popup.isClosed(), '删除后弹出窗口没关');
  popups.delete(popup);
  await row.first().waitFor({ state: 'detached' });
  await assert.rejects(api('GET', `/team/v1/issues/${issue.id}`), '服务端这条任务还在');
});
