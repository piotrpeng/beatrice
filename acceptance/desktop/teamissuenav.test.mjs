// Team · 任务详情里的导航（桌面）：D-840 任务内查找 Ctrl+F；D-841 快捷跳转小地图；D-842 回到任务滚回原位置；D-843 任务列表返回原位置。
// D-844 右栏拖宽并记住。
// 团队空间、数字员工、任务、评论经控制面对外接口准备，收尾删掉；改过的本机显示偏好（右栏宽度、子任务行属性）放回原值。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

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

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const postComment = (issue, content, parent_id) => api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content, parent_id } });

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

/** 本机显示偏好：先记下原值，收尾放回 */
async function keepLocal(key) {
  const old = await page.evaluate((k) => localStorage.getItem(k), key);
  cleanups.push(() => page.evaluate(([k, v]) => (v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v)), [key, old]));
}

const body = () => page.locator('[data-team-page-body]');
const scrollTop = (loc) => loc.evaluate((el) => el.scrollTop);
async function scrollTo(loc, top) {
  await loc.evaluate((el, t) => {
    el.scrollTop = t;
    el.dispatchEvent(new Event('scroll'));
  }, top);
}

/** 一个有 n 条讨论的任务（第一条带两条回复），讨论写得多一点，正文栏要滚动 */
async function issueWithThreads(space, n) {
  const issue = await createIssue(space, { description: 'acc 小地图' });
  const roots = [];
  for (let i = 1; i <= n; i += 1) roots.push(await postComment(issue, `acc 讨论 ${i}\n\n第二段\n\n第三段`));
  await postComment(issue, 'acc 回复 a', roots[0].id);
  await postComment(issue, 'acc 回复 b', roots[0].id);
  return { issue, roots };
}

const chooseMode = async (name) => {
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
};

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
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

test(acc.case('D-840', '任务内查找：Ctrl+F 出查找条，标题 / 描述 / 折叠的长评论 / 已解决讨论的回复都算，收起的跟着展开，Enter 下一个，Esc 关掉恢复'), async () => {
  const space = await createSpace();
  const needle = 'acczhaozi';
  const issue = await createIssue(space, { title: `${accName('issue')} ${needle} 标题`, description: `描述里有 ${needle}` });
  const long = await postComment(issue, Array.from({ length: 40 }, (_, i) => (i === 30 ? `第 30 行 ${needle}` : `第 ${i} 行`)).join('\n'));
  const root = await postComment(issue, 'acc 已解决的讨论');
  await postComment(issue, 'acc 回复一', root.id);
  const hidden = await postComment(issue, `acc 回复 ${needle}`, root.id);
  await api('POST', `/team/v1/comments/${root.id}/resolve`);
  await openIssue(space, issue);
  const longBody = page.locator(`[data-comment-content="${long.id}"]`);
  const reply = page.locator(`[data-comment-id="${hidden.id}"]`);
  await page.locator(`[data-comment-preview="${long.id}"]`).waitFor();
  assert.equal(await reply.count(), 0, '已解决讨论的回复一开始就露出来了');

  await page.keyboard.press('Control+F');
  const bar = page.locator('[data-issue-find]');
  const input = bar.getByPlaceholder('查找…');
  await input.waitFor();
  await input.fill(needle);
  const counter = bar.locator('[aria-live="polite"]');
  await until(async () => (await counter.textContent()) === '1/4', `计数不是 1/4：${await counter.textContent()}`);
  await longBody.waitFor();
  await reply.waitFor();
  await input.press('Enter');
  await until(async () => (await counter.textContent()) === '2/4', `Enter 后计数不是 2/4：${await counter.textContent()}`);
  await input.press('Escape');
  await bar.waitFor({ state: 'detached' });
  await longBody.waitFor({ state: 'detached' });
  await reply.waitFor({ state: 'detached' });
});

test(acc.case('D-841', '快捷跳转小地图：正文栏右缘最上面一道「概览」，接着每条讨论一道刻度、每条回复一道短刻度；悬停出提纲，点一条跳到那条讨论'), async () => {
  const space = await createSpace();
  const { issue, roots } = await issueWithThreads(space, 15);
  await openIssue(space, issue);
  const ticks = page.locator('[data-thread-minimap] [data-tick]');
  await until(async () => (await ticks.count()) === 18, `刻度数不是 18（概览 + 15 条讨论 + 2 条回复）：${await ticks.count()}`);
  assert.deepEqual(await ticks.evaluateAll((els) => els.slice(0, 5).map((e) => e.getAttribute('data-tick'))), ['overview', 'thread', 'reply', 'reply', 'thread']);

  await ticks.last().hover();
  const outline = page.getByRole('list', { name: '快捷跳转' });
  await outline.waitFor();
  await press(outline.getByRole('button', { name: 'acc 讨论 15', exact: true }));
  const last = page.locator(`[data-thread="${roots[14].id}"]`);
  await until(async () => {
    const [b, t] = await Promise.all([body().boundingBox(), last.boundingBox()]);
    return b && t && t.y >= b.y - 1 && t.y < b.y + b.height;
  }, '点提纲最后一条没有跳到那条讨论');
  await until(async () => (await ticks.last().getAttribute('data-in-view')) !== null, '跳过去后最后一道刻度没变成「在屏幕上」');
});

test(acc.case('D-842', '离开任务再回来：正文栏滚回上次的位置'), async () => {
  const space = await createSpace();
  const { issue } = await issueWithThreads(space, 15);
  await openIssue(space, issue);
  await page.locator('[data-thread]').last().waitFor();
  const max = await body().evaluate((el) => el.scrollHeight - el.clientHeight);
  assert.ok(max > 300, `正文栏不够长，滚不动（最多 ${max}px）`);
  const target = Math.round(max / 2);
  await scrollTo(body(), target);
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^视图：/ }).waitFor();
  await openIssue(space, issue);
  await until(async () => Math.abs((await scrollTop(body())) - target) <= 2, `回到任务后没滚回 ${target}px：${await scrollTop(body())}`);
});

test(acc.case('D-843', '任务列表进任务详情再返回：列表停在原来的位置'), async () => {
  const space = await createSpace();
  const issues = [];
  for (let i = 0; i < 40; i += 1) issues.push(await createIssue(space, { status: 'todo' }));
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const list = page.getByTestId('issues-body');
  await page.locator(`[data-issue-id="${issues[0].id}"]`).waitFor();
  const max = await list.evaluate((el) => el.scrollHeight - el.clientHeight);
  assert.ok(max > 300, `列表不够长，滚不动（最多 ${max}px）`);
  const target = Math.round(max / 2);
  await scrollTo(list, target);
  const row = await until(
    () => list.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return [...el.querySelectorAll('[data-issue-id]')].find((r) => r.getBoundingClientRect().top > box.top + 40)?.getAttribute('data-issue-id');
    }),
    '列表里找不到一行可点',
  );
  await press(page.locator(`[data-issue-id="${row}"] button`).first());
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await page.goBack();
  await list.waitFor();
  await until(async () => Math.abs((await scrollTop(list)) - target) <= 2, `返回列表后没停在 ${target}px：${await scrollTop(list)}`);
});

test(acc.case('D-844', '任务详情右栏左缘可拖宽，换个任务也是这个宽度；双击拖柄回到默认'), async () => {
  await keepLocal('team.issueAsideWidth');
  const space = await createSpace();
  const a = await createIssue(space);
  const b = await createIssue(space);
  await page.evaluate(() => localStorage.removeItem('team.issueAsideWidth'));
  await openIssue(space, a);
  const handle = page.getByTestId('aside-resize');
  await handle.waitFor();
  const aside = handle.locator('xpath=following-sibling::aside');
  const width = async () => Math.round((await aside.boundingBox()).width);
  const start = await width();
  const h = await handle.boundingBox();
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  for (let dx = 10; dx <= 60; dx += 10) await page.mouse.move(h.x + h.width / 2 - dx, h.y + h.height / 2);
  await page.mouse.up();
  const dragged = await width();
  assert.ok(dragged > start + 30, `往左拖 60px 后右栏没变宽：${start} → ${dragged}`);
  await openIssue(space, b);
  await page.getByTestId('aside-resize').waitFor();
  assert.ok(Math.abs((await width()) - dragged) <= 1, `换个任务右栏宽度没记住：${dragged} → ${await width()}`);
  await page.getByTestId('aside-resize').dblclick();
  await until(async () => Math.abs((await width()) - start) <= 1, `双击拖柄没回到默认 ${start}px：${await width()}`);
});
