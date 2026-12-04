// 看板跨列 / 列内排序、列表同组排序 / 跨组、拖到交接列的提示、看板空白处平移、落下不闪回旧列、
// 工作流编辑器步骤排序、状态库排序、管理视图排序。全部用真鼠标（dnd-kit 认指针事件，不认 HTML5 拖放事件）。
// 团队空间、数字员工、任务经控制面对外接口准备；收尾删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';
import { dragDrop, pointOf } from './dnd.mjs';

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

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const getIssue = (issue) => api('GET', `/team/v1/issues/${issue.id}`);

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
}

async function chooseMode(name) {
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}

const column = (status) => page.locator(`section[data-status="${status}"]`);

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
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

test(acc.case('D-1424', '看板：在列之间或列底的空白处按住左右拖 → 看板跟着横向平移；按在卡片上拖仍然是拖卡片（状态照改）'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  const scroller = page.locator('[data-board-scroller]');
  await page.locator(`[data-issue-id="${issue.id}"]`).waitFor();
  const scrollable = await scroller.evaluate((el) => el.scrollWidth - el.clientWidth);
  assert.ok(scrollable > 200, `看板窗口里放得下所有列（可滚动宽度只有 ${scrollable}px），平移没法验`);
  await scroller.evaluate((el) => { el.scrollLeft = 0; });

  const blank = await pointOf(page, column('todo'), { fy: 0.95 }); // 「待办」列只有一张卡片，列底是空白
  await page.mouse.move(blank.x, blank.y);
  await page.mouse.down();
  await page.waitForTimeout(250);
  await page.mouse.move(blank.x - 300, blank.y, { steps: 12 });
  await page.mouse.up();
  const moved = await scroller.evaluate((el) => el.scrollLeft);
  assert.ok(moved > 150, `在空白处向左拖 300px，看板只平移了 ${moved}px`);

  await scroller.evaluate((el) => { el.scrollLeft = 0; });
  await dragDrop(page, page.locator(`[data-issue-id="${issue.id}"]`), column('in_progress'));
  await until(async () => (await getIssue(issue)).status === 'in_progress', '拖卡片到「进行中」后状态没变');
});
