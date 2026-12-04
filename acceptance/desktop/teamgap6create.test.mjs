// D-1690 新建任务草稿恢复后，描述里粘贴的图照样绑到新任务。
// D-1693 新建项目弹窗的描述是富文本（列表、@ 任务）。
// D-1695 新建任务描述里拖入的非图片文件进附件小条、不进描述。
// 粘贴 / 拖放用页面里构造的 ClipboardEvent / DragEvent（带 DataTransfer 里的 File）派发，和系统剪贴板、真拖动走同一段处理。
// 团队空间、任务、评论经控制面对外接口准备，收尾删团队空间（项目、上传的文件随之删除）。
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
const getProject = (project) => api('GET', `/team/v1/projects/${project.id}`);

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

const placeholder = () => page.locator('[data-upload-placeholder]');
/** 回形针右边附件小条上的一个附件；uploaded 是传完的（文件名是能点开预览的按钮） */
const draftChip = (name) => page.locator(`[data-attachment-chip="${name}"]`);
const uploaded = (name) => draftChip(name).getByRole('button', { name, exact: true });
const listed = (name) => page.locator('[data-attachment-id]').filter({ hasText: name });
const issueDialog = () => page.getByRole('dialog', { name: '新建任务' });
const issueDesc = () => issueDialog().getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
const projectEditor = () => page.getByRole('textbox', { name: '写点项目背景、目标、约定……', exact: true });
const projectDialog = () => page.getByRole('dialog', { name: '新建项目' });
const projectDesc = () => projectDialog().getByRole('textbox', { name: '描述', exact: true });
const projectCreateButton = () => projectDialog().getByRole('button', { name: '创建', exact: true });

async function openIssueDialog(space) {
  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  await issueDialog().waitFor();
}

async function createdIssue(space, title) {
  return until(async () => (await api('GET', `/team/v1/spaces/${space.id}/issues?q=${encodeURIComponent(title)}`)).issues[0], `任务「${title}」没建出来`);
}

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

test(acc.case('D-1690', '新建任务：描述里粘贴一张图，关掉弹窗再打开（草稿恢复）→ 图还在描述里；点「创建任务」→ 服务端任务描述引用这张图，附件是嵌入的，附件列表里不重复列出'), async () => {
  const space = await createSpace();
  await openIssueDialog(space);
  const title = accName('issue');
  await issueDialog().getByLabel('标题', { exact: true }).fill(title);
  await issueDesc().click();
  await page.keyboard.type('acc 草稿配图');
  await dispatch(issueDesc(), 'paste', [png('acc-draft.png')]);
  await issueDesc().locator('img').first().waitFor();
  assert.equal(await draftChip('acc-draft.png').count(), 0, '描述里粘贴的图不该进待提交附件条');

  await press(issueDialog().getByRole('button', { name: '关闭', exact: true }));
  await issueDialog().waitFor({ state: 'detached' });
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  await issueDialog().getByText('已恢复上次没提交的草稿', { exact: true }).waitFor();
  await issueDesc().locator('img').first().waitFor();

  await press(issueDialog().getByRole('button', { name: '创建任务', exact: true }));
  const created = await createdIssue(space, title);
  const got = await getIssue(created);
  assert.match(got.description, /!\[[^\]]*\]\(attachment:\/\/[^)]+\)/, '服务端任务描述里没有这张图的引用');
  assert.deepEqual(got.attachments.map((a) => [a.filename, a.embedded]), [['acc-draft.png', true]], '恢复草稿后创建，图没有作为嵌入附件绑到新任务');
  await go(page, `#/team/${space.id}/issues/${created.id}`);
  await page.locator('img').first().waitFor();
  assert.equal(await listed('acc-draft.png').count(), 0, '描述里有图，下面的附件列表又列了一遍');
});

test(acc.case('D-1693', '新建项目弹窗的描述是富文本编辑器：输入「- 条目」成列表，打「@」弹任务候选、选中成提及；创建后项目详情里描述同样是列表和提及标签'), async () => {
  const space = await createSpace();
  const other = await createIssue(space, {});
  await go(page, `#/team/${space.id}/projects`);
  await press(page.getByRole('button', { name: '新建项目' }).first());
  await projectDialog().waitFor();
  const title = accName('proj');
  await projectDialog().getByLabel('名称', { exact: true }).fill(title);
  await projectDesc().click();
  await page.keyboard.type('- 条目一');
  await page.keyboard.press('Enter');
  await page.keyboard.type('条目二 @' + other.title.slice(0, 12));
  const list = page.getByRole('listbox', { name: '提及', exact: true });
  await list.waitFor();
  await press(list.getByRole('option').first());
  assert.equal(await projectDesc().locator('li').count(), 2, '描述里没有变成两条列表项');

  await press(projectCreateButton());
  await page.waitForFunction(() => /#\/team\/[^/]+\/projects\/tpj_/.test(location.hash));
  const projectId = page.url().match(/projects\/(tpj_[^/?#]+)/)[1];
  const got = await getProject({ id: projectId });
  assert.match(got.description ?? '', /^- 条目一\n- 条目二/m, `服务端项目描述不是列表：${got.description}`);
  assert.ok((got.description ?? '').includes(`mention://issue/${other.id}`), '服务端项目描述里没有任务提及');
  await projectEditor().waitFor();
  assert.equal(await projectEditor().locator('li').count(), 2, '项目详情里的描述不是两条列表项');
});

test(acc.case('D-1695', '新建任务：往描述里拖入一个非图片文件 → 进回形针右边的附件小条，不进描述；创建后任务附件是普通附件，任务详情里列在描述下面、描述里没有它'), async () => {
  const space = await createSpace();
  await openIssueDialog(space);
  const title = accName('issue');
  await issueDialog().getByLabel('标题', { exact: true }).fill(title);
  await issueDesc().click();
  await page.keyboard.type('acc 拖入文件');
  await dispatch(issueDesc(), 'drop', [txt('acc-drag.txt')]);
  await uploaded('acc-drag.txt').waitFor();
  assert.equal(await issueDesc().locator('[data-file-card]').count(), 0, '拖进描述的非图片文件不该嵌进描述');

  await press(issueDialog().getByRole('button', { name: '创建任务', exact: true }));
  const created = await createdIssue(space, title);
  const got = await getIssue(created);
  assert.deepEqual(got.attachments.map((a) => [a.filename, Boolean(a.embedded)]), [['acc-drag.txt', false]], '拖入的文件没有作为普通附件绑到新任务');
  assert.doesNotMatch(got.description, /attachment:\/\//, '描述里不该有文件链接');
  await go(page, `#/team/${space.id}/issues/${created.id}`);
  await listed('acc-drag.txt').waitFor();
  assert.equal(await page.locator('[data-file-card]').filter({ hasText: 'acc-drag.txt' }).count(), 0, '描述里不该有这个文件的卡片');
});
