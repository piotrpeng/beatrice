// 文档类入口（评论框、回复框、编辑评论、任务描述含外圈、新建任务弹窗两种模式、项目描述、新建项目描述）里，
// 回形针选的、拖到外圈的文件（含图片），以及粘贴 / 拖进正文的非图片，都进回形针右边的附件小条，按普通附件提交；只有粘贴 / 拖进正文的图片嵌在光标处。
// 任务描述那里没有小条：文件传完直接挂成任务附件，列在描述下方。
// 粘贴 / 拖放用页面里构造的 ClipboardEvent / DragEvent（带 DataTransfer 里的 File）派发，回形针用选文件框，和真操作走同一段处理。
// 团队空间、任务、评论、项目经控制面对外接口准备，收尾删团队空间（项目、上传的文件随之删除）。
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

// 1×1 PNG
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG = Buffer.from(PNG_BASE64, 'base64');

/** 往 locator 派发 paste / drop：files 是 [{ name, type, base64? , text?, size? }] */
function dispatch(locator, kind, files) {
  return locator.evaluate(
    (el, { kind, files }) => {
      const dt = new DataTransfer();
      for (const f of files) {
        const body = f.base64 ? Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0)) : f.size ? new Uint8Array(f.size) : f.text ?? f.name;
        dt.items.add(new File([body], f.name, { type: f.type }));
      }
      const init = { bubbles: true, cancelable: true };
      el.dispatchEvent(kind === 'paste' ? new ClipboardEvent('paste', { ...init, clipboardData: dt }) : new DragEvent(kind, { ...init, dataTransfer: dt }));
    },
    { kind, files },
  );
}
const png = (name) => ({ name, type: 'image/png', base64: PNG_BASE64 });
const txt = (name) => ({ name, type: 'text/plain', text: name });

/** 传完的附件：小条上的文件名是能点开预览的按钮 */
const uploadedChip = (root, name) => root.locator(`[data-attachment-chip="${name}"]`).getByRole('button', { name, exact: true });
const listed = (name) => page.locator('[data-attachment-id]').filter({ hasText: name });
const file = (name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) });

/** 编辑器内容按顺序拆成「文字 / 卡片」，用来断言文件插在哪 */
const sequence = (editor) =>
  editor.evaluate((root) => {
    const out = [];
    const walk = (node) => {
      if (node.nodeType === 3) {
        const t = (node.textContent || '').replace(/[\u200b\ufeff]/g, '').trim();
        if (t) out.push(t);
      } else if (node instanceof Element) {
        if (node.matches('[data-file-card]')) out.push('卡片');
        else if (node.tagName === 'IMG') out.push('图');
        else node.childNodes.forEach(walk);
      }
    };
    walk(root);
    return out;
  });

const descEditor = () => page.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
const issueBar = () => page.locator('[data-issue-reactions]');
const thread = (root) => page.locator(`[data-thread="${root.id}"]`);

const postComment = (issue, content, parent_id) => api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content, parent_id } });
const getComments = (issue) => api('GET', `/team/v1/issues/${issue.id}/comments`);

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

/** 在编辑器里打 AB，把光标放在 A、B 之间 */
async function typeABCaretMiddle(editor) {
  await editor.click();
  await page.keyboard.type('AB');
  await page.keyboard.press('ArrowLeft');
}

const embeddedOf = (got) => got.attachments.map((a) => [a.filename, a.embedded]).sort();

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

test(acc.case('D-1783', '编辑已有评论：编辑框外圈拖入一个文件、再点回形针选一个 → 都进编辑框的附件小条，不进正文；保存 → 两个附件都是普通附件，评论正文没有链接，评论卡片下面列出这两个附件'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const original = await postComment(issue, '/note acc 原文');
  await openIssue(space, issue);
  const card = page.locator(`[data-comment-id="${original.id}"]`);
  await press(card.getByRole('button', { name: '更多', exact: true }));
  await press(page.getByRole('menuitem', { name: '编辑', exact: true }));
  const box = card.getByRole('textbox', { name: '编辑', exact: true });
  await box.waitFor();
  const draft = card.locator('[data-comment-draft]');

  await dispatch(draft, 'drop', [txt('acc-edit-drop.txt')]);
  await uploadedChip(draft, 'acc-edit-drop.txt').waitFor();
  await draft.locator('input[type="file"]').setInputFiles(file('acc-edit-clip.txt'));
  await uploadedChip(draft, 'acc-edit-clip.txt').waitFor();
  assert.equal(await box.locator('[data-file-card]').count(), 0, '文件不该嵌进编辑框正文');

  await press(card.getByRole('button', { name: '保存', exact: true }));
  const saved = await until(async () => {
    const c = (await getComments(issue)).find((x) => x.id === original.id);
    return c && c.attachments?.length === 2 ? c : null;
  }, '保存后评论没带上两个附件');
  assert.deepEqual(embeddedOf(saved), [['acc-edit-clip.txt', false], ['acc-edit-drop.txt', false]], '编辑评论加的文件该是普通附件');
  assert.doesNotMatch(saved.content, /attachment:\/\//, '评论正文里不该有附件链接');
  await until(async () => (await card.locator('[data-attachment-id]').count()) === 2, '评论卡片下面没列出这两个附件');
});

test(acc.case('D-1784', '任务描述：光标放在「AB」之间，点描述下面一行的回形针选文件、往描述区外圈（含那一行）拖入图 → 都直接挂成任务附件、列在描述下方，描述还是「AB」；两个附件都是普通附件'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '' });
  await openIssue(space, issue);
  await typeABCaretMiddle(descEditor());

  await issueBar().locator('input[type="file"]').setInputFiles(file('acc-desc-clip.txt'));
  await listed('acc-desc-clip.txt').waitFor();
  await dispatch(issueBar(), 'drop', [png('acc-desc-ring.png')]);
  await listed('acc-desc-ring.png').waitFor();
  assert.deepEqual(await sequence(descEditor()), ['AB'], '回形针选的、拖到外圈的文件不该进描述');

  const got = await until(async () => {
    const g = await getIssue(issue);
    return g.attachments.length === 2 && g.description.includes('AB') ? g : null;
  }, '服务端任务没挂上两个附件', 20_000);
  assert.deepEqual(embeddedOf(got), [['acc-desc-clip.txt', false], ['acc-desc-ring.png', false]], '描述下方加的附件该是普通附件');
  assert.doesNotMatch(got.description, /attachment:\/\//, `描述里不该有附件链接：${got.description}`);
});

test(acc.case('D-1785', '任务描述里已经有「AB」，打开任务后不点描述，直接点描述下面的回形针选文件 → 列在描述下方，描述不变；附件是普通附件'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: 'AB' });
  await openIssue(space, issue);
  await descEditor().waitFor();

  await issueBar().locator('input[type="file"]').setInputFiles(file('acc-desc-tail.txt'));
  await listed('acc-desc-tail.txt').waitFor();
  assert.deepEqual(await sequence(descEditor()), ['AB'], '回形针选的文件不该进描述');
  const got = await until(async () => {
    const g = await getIssue(issue);
    return g.attachments.length === 1 ? g : null;
  }, '服务端任务没有这个附件', 20_000);
  assert.deepEqual(embeddedOf(got), [['acc-desc-tail.txt', false]], '附件该是普通附件');
  assert.equal(got.description, 'AB', `描述不该变：${got.description}`);
});
