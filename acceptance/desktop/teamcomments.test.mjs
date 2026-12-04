// Team · 评论体验与角落角色开关（桌面）：D-243 选区批注（评论「加入回复」、描述「加入评论」、草稿刷新可恢复、合并发送）；
// D-244 提及 chip、时间线一次全取、设置·通知「弹出角落角色」开关。团队空间、数字员工、任务、评论经控制面对外接口准备，收尾删掉。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';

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

async function createEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const postComment = (issue, content, parent_id) => api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content, parent_id } });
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

/** 用鼠标从左到右拖选一段文字（选区工具条在松开时出现） */
async function dragSelect(locator) {
  // 滚到视口中间：贴着顶边时会落在吸顶的任务标题栏下面，拖选打在标题栏上
  await locator.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  const box = await locator.boundingBox();
  assert.ok(box, '要选的文字不在界面上');
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  // 页面 reload 之后，附着 CDP 的鼠标拖选在 Electron 窗口里选不中文字：退回用 Range 选中，再按真实拖选结束派发 pointerup
  if (!(await page.evaluate(() => String(window.getSelection()).length > 0))) {
    await locator.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
  }
}

/** 评论框的提及 / 快捷操作弹层在 mousedown 时就选中并关闭（保住输入框焦点），只发这一个事件。 */
async function pick(option) {
  await option.waitFor();
  await option.dispatchEvent('mousedown', { bubbles: true, button: 0 });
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

test(acc.case('D-243', '选区批注：评论「加入回复」、描述「加入评论」，草稿刷新可恢复，合并成一条评论发出'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: 'acc描述原文甲乙丙丁' });
  const root = await postComment(issue, '/note acc批注原文甲乙丙丁');
  await openIssue(space, issue);

  const thread = page.locator(`[data-thread="${root.id}"]`);
  await dragSelect(thread.locator(`[data-comment-content="${root.id}"] p`).first());
  await press(page.getByRole('button', { name: '加入回复', exact: true }));
  const note = page.getByRole('textbox', { name: '批注', exact: true });
  assert.equal(await page.getByRole('button', { name: '添加批注', exact: true }).isDisabled(), true, '空意见也能确认');
  await note.fill('acc-意见');
  await note.press('Enter');
  await page.getByRole('button', { name: '编辑批注 1', exact: true }).waitFor();
  await thread.getByRole('button', { name: '1 条批注', exact: true }).waitFor();

  // 草稿只存本机：刷新后回复框仍打开、批注还在
  await page.reload();
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await thread.getByRole('button', { name: '1 条批注', exact: true }).waitFor();
  await thread.getByRole('textbox', { name: '回复…' }).fill('acc-整体回复');
  await press(thread.getByRole('button', { name: '发送', exact: true }));

  const reply = await until(async () => (await commentsOf(issue)).find((c) => c.content.includes('acc-整体回复')), '回复没发出去');
  assert.equal(reply.parent_id, root.id, '回复目标不是被批注的那条评论');
  assert.ok(reply.content.startsWith('> ') && reply.content.includes('批注原文'), `批注没拼成引用：${reply.content}`);
  assert.ok(reply.content.endsWith('acc-意见\n\n---\n\nacc-整体回复'), `引用、意见、分隔线、整体回复顺序不对：${reply.content}`);
  await thread.getByText('acc-整体回复').waitFor();
  await thread.locator('hr').first().waitFor();
  assert.equal(await page.getByRole('button', { name: '编辑批注 1', exact: true }).count(), 0, '发出后编号标记还在');

  // 描述：「加入评论」进新评论草稿，发送后是一条新讨论
  await dragSelect(page.locator(`[data-comment-content="description:${issue.id}"] p`).first());
  await press(page.getByRole('button', { name: '加入评论', exact: true }));
  await note.fill('acc-描述意见');
  await note.press('Enter');
  const bottom = page.locator(`[data-comment-draft="${space.id}:new:${issue.id}"]`);
  await bottom.getByRole('button', { name: '1 条批注', exact: true }).waitFor();
  await press(bottom.getByRole('button', { name: '发送', exact: true }));
  const fresh = await until(async () => (await commentsOf(issue)).find((c) => c.content.endsWith('acc-描述意见')), '描述批注没发出去');
  assert.equal(fresh.parent_id, null, '描述批注应开一条新讨论');
  assert.ok(fresh.content.startsWith('> ') && fresh.content.includes('描述原文'), `描述批注没拼成引用：${fresh.content}`);
});

test(acc.case('D-244', '提及 chip 可点开员工 / 任务；时间线一次全显示；设置·通知有「弹出角落角色」开关'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const other = await createIssue(space, {});
  const issue = await createIssue(space, {});
  await postComment(issue, `/note acc-提及 [@${emp.name}](mention://employee/${emp.id}) 和 [${other.identifier}](mention://issue/${other.id})`);
  for (let i = 1; i <= 55; i++) await postComment(issue, `/note acc-分页 ${i}`);
  // 评论发出后再改被提到的任务的标题：任务 chip 显示现在的标题（照 Multica），人名 chip 仍是写评论时的名字
  const renamed = accName('renamed');
  await api('PATCH', `/team/v1/issues/${other.id}`, { body: { title: renamed } });
  await openIssue(space, issue);

  // 不分页：最新的和最早的都在，没有「加载更早的动态」
  await page.getByText(/acc-分页 55$/).first().waitFor(); // 内容带 /note 前缀，按结尾匹配
  await page.getByText(/acc-分页 1$/).first().waitFor();
  assert.equal(await page.getByRole('button', { name: '加载更早的动态', exact: true }).count(), 0, '还在分页');

  // 已发评论里的提及是 chip：员工 → 员工详情，任务 → 任务详情
  const mentionCard = page.locator('[data-comment-content]').filter({ hasText: 'acc-提及' });
  const issueChip = () => page.locator('[data-comment-content]').filter({ hasText: 'acc-提及' }).locator('[data-mention="issue"]');
  await until(async () => (await issueChip().innerText()).includes(renamed), '任务 chip 没显示改过的标题');
  assert.ok((await issueChip().innerText()).includes(other.identifier), '任务 chip 没显示编号');
  await press(mentionCard.getByRole('link', { name: `@${emp.name}`, exact: true }));
  await until(async () => page.url().includes(`/employees/${emp.id}`), '点员工 chip 没进员工详情');
  await openIssue(space, issue);
  await press(issueChip());
  await until(async () => page.url().includes(`/issues/${other.id}`), '点任务 chip 没进任务详情');

  // 评论框是富文本编辑器：选中的提及是整块的 @名字 chip，退格一下整块删掉
  const composer = page.getByRole('textbox', { name: /^写评论/ });
  await composer.pressSequentially(`@${emp.name.slice(0, 6)}`);
  await pick(page.getByRole('listbox', { name: '提及' }).getByRole('option', { name: new RegExp(emp.name) }));
  assert.equal((await composer.innerText()).trim(), `@${emp.name}`, '评论框里没显示成 @名字');
  await composer.locator('[data-mention="employee"]').first().waitFor();
  await composer.press('End');
  await composer.press('Backspace'); // 删掉 chip 后面的空格
  await composer.press('Backspace');
  await until(async () => (await composer.locator('[data-mention]').count()) === 0, '退格没把 chip 整块删掉');
  assert.equal((await composer.innerText()).trim(), '', `退格后评论框里还剩：${await composer.innerText()}`);

  // 设置·通知：关掉「弹出角落角色」→ 刷新仍关，服务端偏好记成 muted
  await go(page, `#/settings?space=${space.id}&team=notifications`);
  const toggle = page.getByRole('switch', { name: '弹出角落角色', exact: true });
  await until(async () => (await toggle.getAttribute('aria-checked')) === 'true' && (await toggle.isEnabled()), '「弹出角落角色」开关没就绪');
  await press(toggle);
  await until(
    async () => (await api('GET', `/team/v1/spaces/${space.id}/notification-preferences`)).preferences.system_notifications === 'muted',
    '服务端偏好没记成 muted',
  );
  await page.reload();
  await until(async () => (await toggle.getAttribute('aria-checked')) === 'false' && (await toggle.isEnabled()), '刷新后开关不是关的');
});
