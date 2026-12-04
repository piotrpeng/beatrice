// D-1625 描述里的图片悬停工具条（查看 / 下载 / 复制链接 / 复制图片 / 删除）。
// 「下载」会弹系统的「另存为」，驱动不了，只验按钮在、不点；粘贴用页面里构造的 ClipboardEvent（带 File）派发。
// 团队空间、任务、评论经控制面对外接口准备，收尾删团队空间。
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

const descEditor = () => page.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });

// 1×1 PNG
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const pasteImage = (locator, name) =>
  locator.evaluate(
    (el, { name, base64 }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], name, { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    },
    { name, base64: PNG_BASE64 },
  );

const savedDescription = (issue, pattern, label) => until(async () => pattern.test((await getIssue(issue)).description) && (await getIssue(issue)).description, label);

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

test(acc.case('D-1625', '描述里粘贴一张图 `acc-shot.png` 后鼠标放到图上 → 出一排按钮：查看图片、下载、复制链接、复制图片、删除；点「查看图片」开应用内看图层，Esc 关；点「复制链接」提示「已复制链接」；点「删除」→ 图从描述里消失，服务端描述不再含 attachment://'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '看图' });
  await openIssue(space, issue);
  await descEditor().click();
  await page.keyboard.press('Control+End');
  await pasteImage(descEditor(), 'acc-shot.png');
  const img = descEditor().locator('img').first();
  await img.waitFor();
  await savedDescription(issue, /attachment:\/\//, '服务端描述里没有图片引用');
  await img.hover();
  const btn = (name) => descEditor().getByRole('button', { name, exact: true });
  for (const name of ['查看图片', '下载', '复制链接', '复制图片', '删除']) await btn(name).waitFor();
  await btn('查看图片').click();
  await page.locator('[data-team-preview]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[data-team-preview]').waitFor({ state: 'detached' });
  await img.hover();
  await btn('复制链接').click();
  await page.getByText('已复制链接', { exact: true }).first().waitFor();
  await img.hover();
  await btn('删除').click();
  await descEditor().locator('img').waitFor({ state: 'detached' });
  await until(async () => !(await getIssue(issue)).description.includes('attachment://'), '删除后服务端描述里还有图片引用');
});
