// D-1404 粘贴图片就地显示并随描述存下；D-1405 拖进描述的非图片文件列在下方、点开预览；D-1406 勾描述里的待办。
// D-1407 评论框也是所见即所得；D-1409 描述里打任务编号变提及。
// 粘贴 / 拖放用页面里构造的 ClipboardEvent / DragEvent（带 DataTransfer 里的 File）派发，和系统剪贴板、真拖动走同一段处理。
// 团队空间、任务、项目经控制面对外接口准备，收尾删团队空间。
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

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

const descEditor = () => page.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
const commentEditor = () => page.getByRole('textbox', { name: /^写评论…/ });
const bubble = (name) => page.getByRole('button', { name, exact: true });

// 1×1 PNG
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** 往 locator 粘贴一张图片（页面里构造 ClipboardEvent） */
const pasteImage = (locator, name) =>
  locator.evaluate(
    (el, { name, base64 }) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], name, { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    },
    { name, base64: PNG_BASE64 },
  );

/** 点进描述，光标放到末尾 */
async function focusDescription() {
  await descEditor().waitFor();
  await descEditor().click();
  await page.keyboard.press('Control+End');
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

test(acc.case('D-1404', '描述里粘贴图片：当场显示在光标处，存成 ![名字](attachment://…) 并挂成任务附件；换个页面再回来图片还在'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '看图' });
  await openIssue(space, issue);
  await focusDescription();
  await pasteImage(descEditor(), 'acc-shot.png');
  await descEditor().locator('img').first().waitFor();
  const saved = await until(async () => {
    const got = await getIssue(issue);
    return /!\[acc-shot\.png\]\(attachment:\/\/[^)]+\)/.test(got.description) && got;
  }, '服务端描述里没有图片引用', 8_000);
  assert.ok(saved.attachments.some((a) => a.filename === 'acc-shot.png'), '图片没有挂成任务附件');
  assert.equal(await page.locator('[data-attachment-id]').filter({ hasText: 'acc-shot.png' }).count(), 0, '正文里已有的图片又在下面的附件行重复列了一遍');

  await go(page, `#/team/${space.id}/issues`);
  await openIssue(space, issue);
  await descEditor().locator('img').first().waitFor();
});

test(acc.case('D-1405', '描述里拖进非图片文件：挂成任务附件、列在描述下方，不进正文；点开是应用内预览'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '看文件' });
  await openIssue(space, issue);
  await focusDescription();
  await descEditor().evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['acc 文件内容'], 'acc-note.txt', { type: 'text/plain' }));
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  const card = page.locator('[data-attachment-id]').filter({ hasText: 'acc-note.txt' });
  await card.waitFor();
  assert.equal(await descEditor().locator('[data-file-card]').count(), 0, '拖进描述的非图片文件不该嵌进正文');
  await until(async () => (await getIssue(issue)).attachments.some((a) => a.filename === 'acc-note.txt' && !a.embedded), '服务端任务上没有这个普通附件', 8_000);
  assert.doesNotMatch((await getIssue(issue)).description, /attachment:\/\//, '描述里不该有文件链接');
  await press(card.getByText('acc-note.txt').first());
  await page.getByText('acc 文件内容').first().waitFor();
});

test(acc.case('D-1406', '描述里的待办清单：直接点复选框勾上，存成 [x]；再点一次取消，存回 [ ]；不用进什么编辑状态'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '- [ ] acc 一\n- [x] acc 二' });
  await openIssue(space, issue);
  const boxes = descEditor().locator('[data-task-checkbox]');
  await boxes.nth(1).waitFor();
  assert.equal(await boxes.count(), 2, '待办清单没有渲染成两个复选框');
  assert.equal(await boxes.nth(0).isChecked(), false);
  assert.equal(await boxes.nth(1).isChecked(), true);
  await boxes.nth(0).click();
  await until(async () => (await getIssue(issue)).description === '- [x] acc 一\n- [x] acc 二', '勾上第一项后服务端描述不对', 6_000);
  await boxes.nth(0).click();
  await until(async () => (await getIssue(issue)).description === '- [ ] acc 一\n- [x] acc 二', '取消第一项后服务端描述不对', 6_000);
});

test(acc.case('D-1407', '评论框是所见即所得：「- 」成列表、回车续项（不发送）；选中文字出浮动工具栏；发送后评论是列表'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await commentEditor().click();
  await page.keyboard.type('- acc 甲');
  await page.keyboard.press('Enter');
  await page.keyboard.type('acc 乙');
  assert.equal(await commentEditor().locator('li').count(), 2, '评论框里回车没有续出第二项');
  assert.equal((await api('GET', `/team/v1/issues/${issue.id}/comments`)).length, 0, '列表里按回车把评论发出去了');
  await page.keyboard.press('Shift+Home');
  await bubble('加粗').waitFor();
  await press(bubble('加粗'));
  await press(page.getByRole('button', { name: '发送', exact: true }));
  const sent = await until(async () => (await api('GET', `/team/v1/issues/${issue.id}/comments`))[0], '评论没发出去');
  assert.ok(sent.content.includes('- acc 甲') && sent.content.includes('**acc 乙**'), `评论内容不是列表加粗：${sent.content}`);
});

test(acc.case('D-1409', '描述里打完任务编号再敲空格：自动变成任务提及标签，存成 mention://issue/…'), async () => {
  const space = await createSpace();
  const other = await createIssue(space, {});
  const issue = await createIssue(space, { description: '依赖' });
  await openIssue(space, issue);
  await focusDescription();
  await page.keyboard.type(` ${other.identifier} `);
  await until(async () => (await getIssue(issue)).description.includes(`mention://issue/${other.id}`), '编号没有变成任务提及', 6_000);
  assert.ok((await descEditor().innerText()).includes(other.identifier), '编辑器里看不到任务编号');
});
