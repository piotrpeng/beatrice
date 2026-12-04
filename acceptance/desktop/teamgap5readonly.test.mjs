// D-1600 mermaid 大图导出 PNG / SVG / .mmd。
// 下载会弹系统「另存为」，驱动不了，所以把 <a>.click 换成记录下载名和内容的桩，只验文件名和内容；剪贴板同样用桩接住写入的文字。
// 团队空间、任务、评论经控制面对外接口准备，收尾删空间。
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
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name, issue_prefix: 'ACC' } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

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

async function commentOn(space, content) {
  const issue = await createIssue(space, {});
  const sent = await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content } });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  return { issue, body: page.locator(`[data-comment-content="${sent.id}"]`) };
}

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

test(acc.case('D-1600', '评论里的 mermaid 图：放大后工具条有「导出」，菜单里 PNG / SVG / .mmd 三项，各自下载的文件名和内容正确'), async () => {
  const space = await createSpace();
  const { body } = await commentOn(space, '```mermaid\ngraph TD; A-->B\n```');
  await page.evaluate(() => {
    window.__downloads = [];
    HTMLAnchorElement.prototype.click = function () {
      const { download, href } = this;
      window.__downloads.push(fetch(href).then(async (r) => { const b = await r.blob(); return { download, type: b.type, size: b.size, text: await b.text().catch(() => '') }; }));
    };
  });

  await body.locator('svg').first().waitFor({ timeout: 30_000 });
  await press(body.getByRole('button', { name: '放大', exact: true }));
  const menu = async () => {
    await press(page.getByRole('button', { name: '导出', exact: true }));
    await page.getByRole('menuitem', { name: '下载 PNG', exact: true }).waitFor();
  };
  await menu();
  assert.equal(await page.getByRole('menuitem').count(), 3);
  await press(page.getByRole('menuitem', { name: '下载 .mmd', exact: true }));
  await menu();
  await press(page.getByRole('menuitem', { name: '下载 SVG', exact: true }));
  await menu();
  await press(page.getByRole('menuitem', { name: '下载 PNG', exact: true }));

  const files = await until(async () => {
    const got = await page.evaluate(() => Promise.all(window.__downloads));
    return got.length === 3 ? got : null;
  }, '三种导出没都下载出文件');
  const by = (ext) => files.find((f) => f.download.endsWith(ext));
  assert.equal(by('.mmd').text, 'graph TD; A-->B');
  assert.ok(by('.svg').text.includes('<svg') && by('.svg').text.includes('xmlns="http://www.w3.org/2000/svg"'), 'SVG 内容不对');
  assert.equal(by('.png').type, 'image/png');
  assert.ok(by('.png').size > 100, 'PNG 是空的');
});
