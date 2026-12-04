// D-1575 打任务编号变提及。项目描述不收文件（附件只在任务和评论里）。
// 粘贴 / 拖放用页面里构造的 ClipboardEvent / DragEvent（带 DataTransfer 里的 File）派发，和系统剪贴板、真拖动走同一段处理。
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

const projectEditor = () => page.getByRole('textbox', { name: '写点项目背景、目标、约定……', exact: true });
const getProject = (project) => api('GET', `/team/v1/projects/${project.id}`);

async function openProject(space, project) {
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await projectEditor().waitFor();
}

/** 点进项目描述，光标放到末尾 */
async function focusDescription() {
  await projectEditor().click();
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

test(acc.case('D-1575', '项目描述里打完任务编号再敲空格：自动变成任务提及标签，存成 mention://issue/…'), async () => {
  const space = await createSpace();
  const other = await createIssue(space, {});
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj'), description: '依赖' } });
  await openProject(space, project);
  await focusDescription();
  await page.keyboard.type(` ${other.identifier} `);
  await until(async () => ((await getProject(project)).description ?? '').includes(`mention://issue/${other.id}`), '编号没有变成任务提及', 6_000);
  assert.ok((await projectEditor().innerText()).includes(other.identifier), '编辑器里看不到任务编号');
});
