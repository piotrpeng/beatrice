// D-1586 评论框里同样能建。
// D-1588 不写（见用例清单）。D-1594 ~ D-1595 未使用。
// 团队空间、任务、评论经控制面对外接口准备，收尾删团队空间。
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

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const childrenOf = async (space, issue) => (await api('GET', `/team/v1/spaces/${space.id}/issues?parent_id=${issue.id}`)).issues;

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

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

const commentEditor = () => page.getByRole('textbox', { name: /^写评论…/ });
const bubble = (name) => page.getByRole('button', { name, exact: true });
const SUB_ISSUE = '用选中内容创建子任务';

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

test(acc.case('D-1586', '评论框里选中文字也能建子任务：子任务挂在当前任务下，评论框里选区变成任务提及，评论还没发出去'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await commentEditor().click();
  await page.keyboard.type('acc 评论里拆出的活');
  await page.keyboard.press('Control+A');
  await bubble('加粗').waitFor();
  await press(bubble(SUB_ISSUE));
  const [child] = await until(async () => {
    const kids = await childrenOf(space, issue);
    return kids.length && kids;
  }, '服务端没有多出子任务');
  assert.equal(child.title, 'acc 评论里拆出的活');
  await commentEditor().locator('[data-mention="issue"]').waitFor();
  assert.equal((await api('GET', `/team/v1/issues/${issue.id}/comments`)).length, 0, '评论被发出去了');
});
