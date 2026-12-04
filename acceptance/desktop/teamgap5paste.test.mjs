// D-1564 评论框里粘贴的非图片文件进附件小条。
// 粘贴 / 拖放用页面里构造的 ClipboardEvent / DragEvent（带 DataTransfer 里的 File / 文本）派发，和系统剪贴板、真拖动走同一段处理。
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
const commentsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/comments`);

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

const commentBox = () => page.getByRole('textbox', { name: /^写评论/ });
/** 回形针右边附件小条上的一个附件 */
const draftChip = (name) => page.locator(`[data-attachment-chip="${name}"]`);
const sendButton = () => page.getByRole('button', { name: '发送', exact: true });
const placeholder = () => page.locator('[data-upload-placeholder]');

// 1×1 PNG
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** 往 locator 派发 paste / drop：files 是 [{ name, type, base64? , text?, size? }]，data 是 { 'text/plain': …, 'text/html': … } */
function dispatch(locator, kind, { files = [], data = {} } = {}) {
  return locator.evaluate(
    (el, { kind, files, data }) => {
      const dt = new DataTransfer();
      for (const f of files) {
        const body = f.base64 ? Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0)) : f.size ? new Uint8Array(f.size) : f.text ?? f.name;
        dt.items.add(new File([body], f.name, { type: f.type }));
      }
      for (const [type, value] of Object.entries(data)) dt.setData(type, value);
      const init = { bubbles: true, cancelable: true };
      el.dispatchEvent(kind === 'paste' ? new ClipboardEvent('paste', { ...init, clipboardData: dt }) : new DragEvent(kind, { ...init, dataTransfer: dt }));
    },
    { kind, files, data },
  );
}
const png = (name) => ({ name, type: 'image/png', base64: PNG_BASE64 });
const txt = (name) => ({ name, type: 'text/plain', text: name });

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

test(acc.case('D-1564', '评论框里粘贴文件：非图片进回形针右边的附件小条，不进评论正文；发送后评论带着这个附件，正文里没有它的链接，评论下面的附件区显示一份'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await commentBox().click();
  await page.keyboard.type('acc 看文件');
  await dispatch(commentBox(), 'paste', { files: [txt('acc-paste.txt')] });
  await draftChip('acc-paste.txt').waitFor();
  assert.equal(await commentBox().locator('[data-file-card]').count(), 0, '粘贴的非图片文件不该嵌进评论正文');
  await until(async () => !(await sendButton().isDisabled()), '附件传完后发送按钮还不能点');
  await press(sendButton());
  const sent = await until(async () => (await commentsOf(issue)).find((c) => c.content.includes('acc 看文件')), '评论没发出去');
  assert.doesNotMatch(sent.content, /attachment:\/\//, '评论正文里不该有附件链接');
  assert.deepEqual(sent.attachments.map((a) => a.filename), ['acc-paste.txt']);
  const entry = page.locator(`[data-comment-id="${sent.id}"]`);
  await entry.locator('[data-attachment-id]').filter({ hasText: 'acc-paste.txt' }).waitFor();
  assert.equal(await entry.locator('[data-attachment-id]').count(), 1, '评论下面的附件区该正好显示一份');
});
