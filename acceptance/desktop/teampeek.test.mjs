// Team · 任务侧边预览（补齐 Multica）：D-990 Shift+点击浮出预览、上下切换、在预览里改属性和评论；
// D-997 预览打开时视图让到预览左边、不被盖住；D-2254 预览打开时看板列宽不变；D-992 偏好设置改成悬浮预览。
// 团队空间、任务经控制面 /team/v1 对外接口准备，收尾删掉；改过的偏好放回原值。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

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

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token) };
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
const blur = () => page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
const preview = () => page.getByRole('complementary', { name: '任务预览', exact: true });
const card = (issue) => page.getByRole('main').locator(`button[data-issue-id="${issue.id}"]`);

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

/** 预览里显示的是不是这条任务（看标题框） */
async function previewing(issue, label) {
  await until(async () => (await preview().count()) > 0 && (await preview().getByLabel('标题', { exact: true }).inputValue().catch(() => '')) === issue.title,
    label ?? `预览里不是「${issue.title}」`);
}

/** 看板某一列里卡片的顺序（任务 id） */
const columnIds = (name) =>
  page.getByRole('region', { name, exact: true }).locator('[data-issue-id]').evaluateAll((els) => els.map((el) => el.getAttribute('data-issue-id')));

async function openBoard(space, count) {
  await go(page, `#/team/${space.id}/issues`);
  await until(async () => (await page.getByRole('main').locator('button[data-issue-id]').count()) >= count, '任务页看板上的卡片没出来');
}

test(acc.case('D-990', '任务页看板 Shift+点击浮出预览：上下切换、在预览里改优先级和评论、Esc 关'), async () => {
  const space = await createSpace();
  const issues = [await createIssue(space), await createIssue(space), await createIssue(space)];
  await openBoard(space, 3);
  const order = (await columnIds('待办')).map((id) => issues.find((i) => i.id === id));
  assert.equal(order.length, 3, '「待办」列不是 3 张卡');
  const page0 = await hash();

  await card(order[1]).click({ modifiers: ['Shift'] });
  await previewing(order[1], 'Shift+点击第二张卡没有浮出它的预览');
  await seen(preview().getByText('2 / 3', { exact: true }), '预览头部没写「2 / 3」');
  assert.equal(await hash(), page0, 'Shift+点击后离开了任务页');
  await page.keyboard.press('ArrowDown');
  await previewing(order[2], '按 ↓ 没换成第三条');
  await page.keyboard.press('k');
  await previewing(order[1], '按 K 没回到第二条');

  await press(preview().getByRole('button', { name: '优先级', exact: true }));
  await press(page.getByRole('option', { name: '高', exact: true }));
  await until(async () => (await api('GET', `/team/v1/issues/${order[1].id}`)).priority === 'high', '在预览里改的优先级没存到服务端');

  const text = accName('comment');
  const composer = preview().getByRole('textbox', { name: /^写评论/ });
  await composer.pressSequentially(text);
  await press(preview().getByRole('button', { name: '发送', exact: true }));
  await until(async () => (await api('GET', `/team/v1/issues/${order[1].id}/comments`)).some((c) => c.content.includes(text)),
    '在预览里发的评论没到服务端');

  await blur();
  await page.keyboard.press('Escape');
  await until(async () => (await preview().count()) === 0, '按 Esc 预览没关');
  assert.equal(await hash(), page0, '关预览后不在任务页了');
});

test(acc.case('D-992', '偏好设置选「悬浮预览」后普通点击是预览、Shift+点击进详情页；选回详情页'), async () => {
  const space = await createSpace();
  const [a, b] = [await createIssue(space), await createIssue(space)];
  const choose = async (label) => {
    await go(page, `#/settings?space=${space.id}&team=preferences`);
    const radio = page.getByRole('radio', { name: label, exact: true });
    await press(radio);
    await until(async () => (await radio.getAttribute('aria-checked')) === 'true', `没选上「${label}」`);
  };
  try {
    await choose('悬浮预览');
    await openBoard(space, 2);
    const listPage = await hash();
    await card(a).click();
    await previewing(a, '选了悬浮预览后普通点击没有浮出预览');
    assert.equal(await hash(), listPage, '选了悬浮预览后普通点击离开了任务页');
    await card(b).click({ modifiers: ['Shift'] });
    await until(async () => (await hash()) === `#/team/${space.id}/issues/${b.id}`, '选了悬浮预览后 Shift+点击没进详情页');
  } finally {
    await choose('详情页');
  }
  await openBoard(space, 2);
  await card(a).click();
  await until(async () => (await hash()) === `#/team/${space.id}/issues/${a.id}`, '选回详情页后普通点击没进详情页');
});

test(acc.case('D-997', '预览打开时看板、列表、表格都能露出被预览盖住的内容：卡片滚到预览左边并留 16px，行右端和最后一列不被盖'), async () => {
  const space = await createSpace();
  const todo = await createIssue(space);
  const done = await createIssue(space, { status: 'done' });
  await openBoard(space, 2);
  const right = (locator) => locator.evaluate((el) => el.getBoundingClientRect().right);
  const panelLeft = () => preview().evaluate((el) => el.getBoundingClientRect().left);
  const clear = async (locator, label) => {
    const [panel, edge] = [await panelLeft(), await right(locator)];
    assert.ok(edge <= panel + 1, `${label}被预览盖住：右边缘 ${edge} > 预览左边缘 ${panel}`);
  };
  const chooseMode = async (name) => {
    await page.getByRole('button', { name: /^视图：/ }).click();
    await press(page.getByRole('menuitemradio', { name, exact: true }));
  };
  const rowOf = (issue) => page.getByRole('main').locator(`[data-issue-id="${issue.id}"]`).first();

  try {
    await card(done).click({ modifiers: ['Shift'] });
    await previewing(done, 'Shift+点击「已完成」列的卡没有浮出预览');
    // 看板是平滑滚动，等它停下来；卡片和预览之间要留出 16px（照 Multica），不能贴着
    await until(async () => (await right(card(done))) <= (await panelLeft()) - 16 + 1, '看板没有把「已完成」列的卡滚到预览左边、留出 16px');
    await blur();
    await page.keyboard.press('Escape');
    await until(async () => (await preview().count()) === 0, '按 Esc 预览没关');

    await chooseMode('列表');
    await seen(rowOf(todo), '切到列表后没看到这条任务');
    await rowOf(todo).click({ modifiers: ['Shift'] });
    await previewing(todo);
    await clear(rowOf(todo), '列表行');
    await blur();
    await page.keyboard.press('Escape');
    await until(async () => (await preview().count()) === 0, '列表里按 Esc 预览没关');

    await chooseMode('表格');
    await seen(rowOf(todo), '切到表格后没看到这条任务');
    await rowOf(todo).click({ modifiers: ['Shift'] });
    await previewing(todo);
    const table = page.getByRole('table', { name: '表格', exact: true });
    await table.evaluate((el) => {
      const scroller = el.closest('.overflow-auto');
      scroller.scrollLeft = scroller.scrollWidth;
    });
    await clear(table.locator('thead th[data-column]').last(), '表格最后一列');
  } finally {
    await chooseMode('看板');
  }
});

test(acc.case('D-2254', '预览打开时看板各列宽度不变：给预览让位只加长横向滚动，不把列挤窄'), async () => {
  const space = await createSpace();
  await createIssue(space);
  const done = await createIssue(space, { status: 'done' });
  await openBoard(space, 2);
  const widths = () => page.locator('[data-board-scroller] [data-peek-column]').evaluateAll((els) => els.map((el) => Math.round(el.parentElement.getBoundingClientRect().width)));
  const same = (a, b) => a.length === b.length && a.every((w, i) => Math.abs(w - b[i]) <= 1);
  const before = await widths();
  assert.ok(before.length >= 2, `看板列没出来：${before}`);

  await card(done).click({ modifiers: ['Shift'] });
  await previewing(done, 'Shift+点击「已完成」列的卡没有浮出预览');
  const panelLeft = () => preview().evaluate((el) => el.getBoundingClientRect().left);
  await until(async () => (await card(done).evaluate((el) => el.getBoundingClientRect().right)) <= (await panelLeft()) - 16 + 1, '看板没有把「已完成」列的卡滚到预览左边');
  const opened = await widths();
  assert.ok(same(before, opened), `打开预览后列宽变了：打开前 ${before}，打开后 ${opened}`);

  await blur();
  await page.keyboard.press('Escape');
  await until(async () => (await preview().count()) === 0, '按 Esc 预览没关');
  const closed = await widths();
  assert.ok(same(before, closed), `关掉预览后列宽变了：打开前 ${before}，关掉后 ${closed}`);
});
