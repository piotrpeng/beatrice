// D-1618 重开任务公式与代码块还在、Markdown 不变。
// 团队空间、任务经控制面对外接口准备，收尾删团队空间。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, test, USER } from './desktop.mjs';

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

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

const descEditor = () => page.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });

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

test(acc.case('D-1610', '描述里 ```mermaid 流程图：块上方当场画出图（有 svg），源码还在下面；点「显示源码」→ 图收起，再点「显示预览」→ 图回来；存下来的 Markdown 不变'), async () => {
  const space = await createSpace();
  const md = '```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```';
  const issue = await createIssue(space, { description: md });
  await openIssue(space, issue);
  const preview = descEditor().locator('[data-code-preview="mermaid"]');
  await preview.locator('svg').first().waitFor({ timeout: 20_000 });
  assert.match(await descEditor().locator('pre').innerText(), /graph TD/, '预览打开时源码不见了');
  await descEditor().getByRole('button', { name: '显示源码', exact: true }).click();
  assert.equal(await preview.count(), 0, '点「显示源码」后图还在');
  await descEditor().getByRole('button', { name: '显示预览', exact: true }).click();
  await preview.locator('svg').first().waitFor({ timeout: 20_000 });
  assert.equal((await getIssue(issue)).description, md, '切换预览动了描述');
});

test(acc.case('D-1618', '描述里同时有 python 代码块、$$ 整块公式、行内公式；离开任务页再回来 → 三样都在（有高亮、有公式渲染），没动手时服务端描述（含 revision）一字不变'), async () => {
  const space = await createSpace();
  const md = '```python\ndef f(x):\n    return x\n```\n\n$$\nE = mc^2\n$$\n\n行内 $a_1$ 在这';
  const issue = await createIssue(space, { description: md });
  await openIssue(space, issue);
  const check = async () => {
    await descEditor().locator('pre .hljs-keyword').first().waitFor();
    await descEditor().locator('[data-math="block"] .katex-display').waitFor();
    await descEditor().locator('[data-math="inline"] .katex').waitFor();
  };
  await check();
  await go(page, `#/team/${space.id}/issues`);
  await openIssue(space, issue);
  await check();
  await page.waitForTimeout(1500);
  const got = await getIssue(issue);
  assert.equal(got.description, md, '重开后描述变了');
  assert.equal(got.revision, issue.revision, '没动手却存了一次');
});
