// Team · 补齐 Multica 第四轮 · 评论串与日期（桌面）：D-1480 发评论 / 收到新评论时时间线不整条重画。
// D-1483 命令面板「收起 / 展开全部评论」；D-1484 评论头部吸顶。
// 团队空间、任务、评论经控制面 /team/v1 对外接口准备，收尾删团队空间。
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

async function login(username, password) {
  const r = await api('POST', '/auth/login', { token: null, body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id), name: String(r.user.display_name ?? r.user.name ?? r.user.username ?? username) };
}

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const postComment = (issue, content, parent_id) => api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content, parent_id } });
const getComments = (issue) => api('GET', `/team/v1/issues/${issue.id}/comments`);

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

const composer = () => page.getByRole('textbox', { name: /^写评论/ });
const card = (c) => page.locator(`[data-comment-id="${c.id}"]`);
const thread = (root) => page.locator(`[data-thread="${root.id}"]`);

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

test(acc.case('D-1480', '任务里发评论、或别处来了新评论：新评论立刻出现，已有的评论卡片原样保留，不整条时间线重画'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const first = await postComment(issue, 'acc-第一条');
  await openIssue(space, issue);
  await seen(card(first), '已有评论没显示');
  // 给已有的评论卡片打个记号：如果时间线被整条重画，这个记号会丢
  await card(first).evaluate((el) => el.setAttribute('data-acc-keep', '1'));

  await composer().fill('acc-我发的这条');
  await press(page.getByRole('button', { name: '发送', exact: true }).last());
  await seen(page.getByText('acc-我发的这条', { exact: true }), '发出去的评论没立刻出现在时间线里');
  assert.equal(await card(first).getAttribute('data-acc-keep'), '1', '发评论后已有的评论卡片被重画了');

  // 别处来的评论（接口直发，等价于数字员工或别人评论）经实时事件进来
  await postComment(issue, 'acc-别处来的这条');
  await seen(page.getByText('acc-别处来的这条', { exact: true }), '别处发的评论没有实时出现');
  assert.equal(await card(first).getAttribute('data-acc-keep'), '1', '收到新评论后已有的评论卡片被重画了');
  const texts = (await getComments(issue)).map((c) => c.content);
  assert.ok(texts.includes('acc-我发的这条') && texts.length === 3, `服务端评论不对：${texts}`);
});

test(acc.case('D-1483', 'Ctrl+K 命令面板在任务详情里有「收起全部评论」「展开全部评论」：一次收起 / 展开所有讨论'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const roots = [];
  const replies = [];
  for (let i = 1; i <= 2; i += 1) {
    const r = await postComment(issue, `acc-讨论${i}`);
    roots.push(r);
    replies.push(await postComment(issue, `acc-讨论${i}的回复`, r.id));
  }
  await openIssue(space, issue);
  await seen(card(replies[1]), '回复没显示');

  const input = page.getByRole('combobox', { name: '搜索，或输入要做的事…' });
  await page.keyboard.press('Control+K');
  await input.waitFor();
  await press(page.getByRole('option', { name: '收起全部评论', exact: true }));
  await until(async () => (await page.locator(`[data-comment-id="${replies[0].id}"], [data-comment-id="${replies[1].id}"]`).count()) === 0, '收起全部评论后还有回复显示');
  for (const r of roots) await thread(r).locator('[data-thread-replies]').waitFor();

  await page.keyboard.press('Control+K');
  await input.waitFor();
  await press(page.getByRole('option', { name: '展开全部评论', exact: true }));
  await seen(card(replies[0]), '展开全部评论后第一串的回复没回来');
  await seen(card(replies[1]), '展开全部评论后第二串的回复没回来');
});

test(acc.case('D-1484', '一条很长的评论往下滚时，评论头部（作者、操作按钮）吸在滚动区顶部不走'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const long = Array.from({ length: 80 }, (_, i) => `acc-长评论第 ${i + 1} 行`).join('\n\n');
  const root = await postComment(issue, long);
  await openIssue(space, issue);
  const expand = card(root).getByRole('button', { name: '展开评论', exact: true });
  if (await expand.count()) await press(expand.first());
  const header = card(root).locator('[data-comment-header]').first();
  await header.waitFor();

  const result = await header.evaluate((el) => {
    let scroller = el.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!scroller) return { error: '找不到滚动容器' };
    const before = el.getBoundingClientRect().top;
    const box = scroller.getBoundingClientRect();
    // 滚到评论中部：头部本来早就滚出视口了
    scroller.scrollTop += Math.max(el.offsetHeight, 0) + 600;
    const after = el.getBoundingClientRect().top;
    return { before, after, top: box.top, scrolled: scroller.scrollTop };
  });
  assert.ok(!result.error, result.error);
  assert.ok(result.scrolled > 0, '页面没有滚动，用例没造出长评论');
  assert.ok(Math.abs(result.after - result.top) <= 2, `头部没有吸在滚动区顶部：滚动前 ${result.before}，滚动后 ${result.after}，滚动区顶 ${result.top}`);
});
