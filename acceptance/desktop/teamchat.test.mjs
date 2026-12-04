// Team · 对话：D-230 新建对话、开场建议、置顶 / 项目上下文 / 归档 / 删除；D-231 运行状态（跑完才有「查看详情」）、排队编辑、停止、回复；
// D-359 输入框底栏（+ 菜单、项目 chip、员工 pill 只写名字）。
// D-362 窄窗口列表头「新建对话 +」不被窗口关闭钮盖住；D-364 归档写在输入框里、右下「取消归档」。
// D-372 任务页「私聊」停靠分栏、任务引用、列表任务图标；D-373 员工能读到引用任务的描述；D-374 员工按钮（左下紧跟「+」）换员工、运行行写员工名和秒数、已有对话里换员工开新对话。
// D-381 「私聊」宽视口停靠两栏（属性栏收进「属性」）、窄视口浮成抽屉；D-382 从任务发起的对话标题不用任务名（同一任务下能分辨对话）；
// D-391 模型类失败的卡片主按钮「换模型分组」；D-392 回复中列表行第二行扫光「正在回复…」、保留时间，运行行转圈计秒；D-393 「私聊」任务 chip 只写编号、停靠和抽屉同一种底色。
// D-1323 滚到顶自动补更早的消息。
// D-1364 侧栏「对话」行的未读数。
// D-1921 Team / Solo 共用的快捷对话底栏，Team 对话页或打开「私聊」时让位。
// D-1980 浮动面板 / 「私聊」头部的历史对话下拉（切换、记住、归档后切到相邻的）。
// D-1520 搜索面板 ↑↓ 列表跟着滚；D-1521 对话行悬停置顶 / 归档图标。
// D-2247 回复里裸写的任务编号变成任务卡片；D-2258 连问 5 个列任务的问题，回复里卡片旁不再重复任务标题。
// D-2298 前台对话回复触发真正的角落角色和完成音，点击回到该对话。
// 团队空间、数字员工、项目经控制面对外接口准备，收尾经接口删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { acc, accName, admin, after, app, before, CP_URL, detach, fake, go, openTeamQuickChat, PASSWORD, press, quickChatEntry, TEAM_MODEL, teamRefEchoes, test, USER, WEEKLY } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const weekly = { skip: !WEEKLY && '每周档' };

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

/** 团队空间 + 一个「整个团队空间」可调用的数字员工；收尾先删空间，再删数字员工的 AI 账号。 */
async function spaceWithEmployee() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  let emp = null;
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    if (emp) {
      await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: emp.username });
    }
  });
  emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  return { space, emp };
}

/** 团队空间 + 两个可调用的数字员工；收尾先删空间，再删两个 AI 账号。 */
async function spaceWithTwoEmployees() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  const emps = [];
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    for (const emp of emps) {
      await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: emp.username });
    }
  });
  for (let i = 0; i < 2; i += 1) {
    emps.push(await api('POST', `/team/v1/spaces/${space.id}/employees`, { body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' } }));
  }
  return { space, a: emps[0], b: emps[1] };
}

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

const input = () => page.getByRole('textbox', { name: '消息', exact: true });
const ARCHIVED_TEXT = '对话已归档，只读。取消归档后可以继续发送。';

/** 把页面视口模拟成 width × height 跑 fn（只改渲染视口，不动 dev 窗口本身），跑完还原。 */
async function withViewport(width, height, fn) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
    await fn();
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await cdp.detach();
  }
}

/** 经接口给数字员工建一个有标题的对话并打开。 */
async function openChat(space, emp, title) {
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title } });
  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  await page.locator(`[data-chat-id="${chat.id}"]`).waitFor();
  return chat;
}
const chatsOf = (space) => api('GET', `/team/v1/spaces/${space.id}/chats?status=all`);

/** 没有数字员工的团队空间；收尾删空间。 */
async function emptySpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

async function startChat(space, emp) {
  await go(page, `#/team/${space.id}/chat`);
  await press(page.getByRole('button', { name: '新建对话', exact: true }).first());
  await press(page.getByRole('listbox', { name: '新建对话' }).getByRole('option', { name: emp.name }));
}

async function sendText(text) {
  await input().fill(text);
  await press(page.getByRole('button', { name: '发送', exact: true }));
}

test(acc.case('D-2298', '前台对话回复弹角落角色、播放完成音，点开原对话'), async () => {
  await go(page, '#/settings?tab=general');
  const modes = page.getByRole('radiogroup', { name: '选择角落角色提示方式', exact: true });
  const previousMode = (await modes.getByRole('radio', { checked: true }).innerText()).trim();
  cleanups.push(async () => {
    await go(page, '#/settings?tab=general');
    await press(modes.getByRole('radio', { name: previousMode, exact: true }));
  });
  await press(modes.getByRole('radio', { name: '始终弹出', exact: true }));

  const { space, emp } = await spaceWithEmployee();
  const chat = await openChat(space, emp, accName('notify-chat'));
  const marker = accName('reply');
  await page.bringToFront();
  await input().focus();
  await page.waitForFunction(() => document.hasFocus() && document.visibilityState === 'visible');
  await sendText(fake({ text: marker }));

  const { browser } = await app();
  let corner;
  await until(async () => {
    corner = browser.contexts().flatMap((context) => context.pages())
      .find((target) => target.url().startsWith('data:text/html') && target.url().includes('cindy-chibi-activate'));
    if (!corner) return false;
    return corner.evaluate(({ spaceName, reply }) => {
      const audio = document.querySelector('#chime');
      return document.visibilityState === 'visible' &&
        document.querySelector('#source')?.textContent?.trim() === spaceName &&
        document.querySelector('#body')?.textContent?.includes(reply) &&
        audio?.src.startsWith('data:audio/mpeg;base64,') &&
        audio.played.length > 0;
    }, { spaceName: space.name, reply: marker });
  }, '停在同一条对话时，角落角色未出现或完成音未开始播放', 90_000);

  if (process.env.ACC_REPORT_PATH) {
    await corner.screenshot({ path: join(dirname(process.env.ACC_REPORT_PATH), 'D-2298.png'), timeout: 1_000 });
  }
  await go(page, '#/cc-agent');
  await corner.click('#pet', { timeout: 3_000 });
  await page.waitForURL((url) => url.hash === `#/team/${space.id}/chat?session=${chat.id}`, { timeout: 5_000 });
});

test(acc.case('D-230', '对话：新建选员工、开场建议只填输入框、置顶、项目上下文、归档横幅、删除'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await startChat(space, emp);

  const starters = ['你能帮我做什么？', '建议第一个任务', '推荐一个操作'];
  for (const label of starters) await page.getByRole('button', { name: label, exact: true }).waitFor();
  await press(page.getByRole('button', { name: starters[0], exact: true }));
  assert.equal(await input().textContent(), '你最擅长帮我做什么？请简要介绍。', '开场建议没有填进输入框');
  assert.deepEqual(await chatsOf(space), [], '点开场建议不该建出对话');

  await sendText('acc-你好');
  const chat = await until(async () => (await chatsOf(space))[0], '发送后服务端没有建出对话');
  const row = page.locator(`[data-chat-id="${chat.id}"]`);
  await row.waitFor();
  await page.locator('[data-role="user"]').getByText('acc-你好').waitFor();

  await row.getByRole('button', { name: /的更多操作$/ }).click(); // radix 菜单在 pointerdown 时打开并把页面其余部分设为 aria-hidden，用真实点击
  await press(page.getByRole('menuitem', { name: '置顶', exact: true }));
  await page.getByText('置顶', { exact: true }).first().waitFor();
  await until(async () => (await api('GET', `/team/v1/chats/${chat.id}`)).pinned, '置顶没有保存到服务端');

  await press(page.getByRole('button', { name: '添加', exact: true }));
  await press(page.getByRole('menuitem', { name: '项目上下文', exact: true }));
  await press(page.getByRole('listbox', { name: '项目上下文' }).getByRole('option', { name: project.title }));
  await until(async () => (await api('GET', `/team/v1/chats/${chat.id}`)).project_id === project.id, '项目上下文没有挂上');

  await page.getByRole('button', { name: '对话操作', exact: true }).click(); // radix 菜单在 pointerdown 时打开并把页面其余部分设为 aria-hidden，用真实点击
  await press(page.getByRole('menuitem', { name: '归档', exact: true }));
  await row.waitFor({ state: 'detached' }); // 归档的是正在看的对话：右边切走，它也离开「最近」
  assert.notEqual(await input().getAttribute('placeholder'), ARCHIVED_TEXT, '归档当前对话后右边还停在只读页上');

  await press(page.getByRole('button', { name: /^已归档/ }));
  await page.locator(`[data-chat-id="${chat.id}"]`).click();
  await until(async () => (await input().getAttribute('placeholder')) === ARCHIVED_TEXT, '打开已归档对话没有显示「对话已归档，只读」');
  assert.ok(await input().isDisabled(), '已归档对话的输入框应不可用');
  await page.locator(`[data-chat-id="${chat.id}"]`).getByRole('button', { name: /的更多操作$/ }).click(); // radix 菜单在 pointerdown 时打开并把页面其余部分设为 aria-hidden，用真实点击
  await press(page.getByRole('menuitem', { name: '删除', exact: true }));
  assert.equal(await page.getByRole('alertdialog').count(), 0, '删除对话不该再弹窗');
  await press(page.locator(`[data-chat-id="${chat.id}"] [data-chat-delete-confirm]`).getByRole('button', { name: '删除', exact: true }));
  await page.locator(`[data-chat-id="${chat.id}"]`).waitFor({ state: 'detached' });
  assert.deepEqual(await chatsOf(space), [], '服务端还留着删掉的对话');
});

test(acc.case('D-231', '对话：运行状态条（跑着时没有「查看详情」）、排队消息编辑回输入框、停止、收到回复后「查看详情」看执行记录'), weekly, async () => {
  const { space, emp } = await spaceWithEmployee();
  await startChat(space, emp);
  await sendText('先运行 `sleep 60` 再回复 OK');

  const status = page.getByRole('status', { name: '运行状态' });
  await status.waitFor({ timeout: 60_000 });
  assert.equal(await page.getByRole('button', { name: '查看详情', exact: true }).count(), 0, '运行中不该出现「查看详情」');

  await sendText('acc 第二条');
  const queue = page.locator('[aria-label="排队中的消息"]');
  await queue.getByText('acc 第二条').waitFor();
  await press(queue.getByRole('button', { name: '编辑（放回输入框）', exact: true }));
  await until(async () => (await input().textContent()) === 'acc 第二条', '排队消息没有回到输入框');
  await queue.waitFor({ state: 'detached' });

  await input().fill('');
  // 等 sleep 真跑起来再停：一轮还没产出就停，照 Multica 是把输入还回输入框，不写「已停止。」
  await status.locator('[data-stage]').filter({ hasText: ' · ' }).waitFor({ timeout: 120_000 });
  await press(page.getByRole('button', { name: '停止', exact: true }));
  await status.waitFor({ state: 'detached', timeout: 60_000 });
  await page.locator('[data-role="assistant"]').getByText('已停止。').waitFor({ timeout: 30_000 });

  await sendText('只回复 acc-pong');
  const reply = page.locator('[data-role="assistant"]').filter({ hasText: 'acc-pong' });
  await reply.waitFor({ timeout: 300_000 });
  await press(reply.getByRole('button', { name: /^已工作 / }));
  await press(reply.getByRole('button', { name: '查看详情', exact: true }));
  const dialog = page.getByRole('dialog', { name: new RegExp(`${emp.name} · 执行记录`) });
  await dialog.locator('[data-seq]').first().waitFor({ timeout: 30_000 });
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
});

test(acc.case('D-359', '对话：输入框底栏是「+」菜单、项目 chip、只写员工名的员工 pill 和圆形发送钮'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await startChat(space, emp);

  const placeholder = await input().getAttribute('placeholder');
  assert.match(placeholder, /^给 .+ 发消息…$/, `占位符应是单行「给 <员工> 发消息…」，实际 ${placeholder}`);
  const identity = page.locator('[data-chat-identity]');
  assert.equal((await identity.textContent()).trim(), emp.name, '底栏员工 pill 应只写员工名、不带引擎');

  await press(page.getByRole('button', { name: '添加', exact: true }));
  await page.getByRole('menuitem', { name: '附件', exact: true }).waitFor();
  await press(page.getByRole('menuitem', { name: '项目上下文', exact: true }));
  await press(page.getByRole('listbox', { name: '项目上下文' }).getByRole('option', { name: project.title }));
  const chip = page.locator(`[data-chat-project="${project.id}"]`);
  await chip.getByText(project.title).waitFor();

  await sendText('acc-你好');
  const chat = await until(async () => (await chatsOf(space))[0], '发送后服务端没有建出对话');
  assert.equal(chat.project_id, project.id, '新对话没有带上选好的项目');
  await page.locator('[data-role="user"]').getByText('acc-你好').waitFor();
  await press(page.locator(`[data-chat-project="${project.id}"]`).getByRole('button', { name: '移除项目上下文', exact: true }));
  await until(async () => (await api('GET', `/team/v1/chats/${chat.id}`)).project_id === null, '移除项目上下文没有保存到服务端');
  await chip.waitFor({ state: 'detached' });
});

test(acc.case('D-362', '对话：窄窗口只显示列表时，「新建对话 +」紧跟「对话」标题，中心点点到的是它自己'), async () => {
  const space = await emptySpace();
  await withViewport(900, 800, async () => {
    await go(page, `#/team/${space.id}/chat`);
    const plus = page.getByRole('button', { name: '新建对话', exact: true }).first();
    await plus.waitFor();
    const hit = await plus.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const title = el.previousElementSibling;
      return {
        self: el.contains(top),
        what: top ? top.outerHTML.slice(0, 160) : null,
        title: title?.textContent,
        gap: title ? r.left - title.getBoundingClientRect().right : null,
      };
    });
    assert.ok(hit.self, `900 宽下「新建对话 +」中心点命中的是别的元素：${hit.what}`);
    assert.equal(hit.title, '对话', '「新建对话 +」左边不是「对话」标题');
    assert.ok(hit.gap >= 6 && hit.gap <= 10, `「新建对话 +」离标题应约 8px，实际 ${hit.gap}`);
  });
});

test(acc.case('D-364', '对话：归档当前对话后右边切走；在「已归档」里打开它，原因写在输入框里，右下「取消归档」恢复发送'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const chat = await openChat(space, emp, 'acc-归档');
  await page.getByRole('button', { name: '对话操作', exact: true }).click(); // radix 菜单在 pointerdown 时打开，用真实点击
  await press(page.getByRole('menuitem', { name: '归档', exact: true }));
  await page.locator(`[data-chat-id="${chat.id}"]`).waitFor({ state: 'detached' });
  assert.notEqual(await input().getAttribute('placeholder'), ARCHIVED_TEXT, '归档当前对话后右边还停在只读页上');
  await press(page.getByRole('button', { name: /^已归档/ }));
  await page.locator(`[data-chat-id="${chat.id}"]`).click();
  await until(async () => (await input().getAttribute('placeholder')) === ARCHIVED_TEXT, '打开已归档对话，输入框占位没写「对话已归档，只读」');
  assert.ok(await input().isDisabled(), '已归档对话的输入框应不可用');
  const composer = page.locator('[data-chat-composer]');
  assert.equal(await composer.getByRole('button', { name: '发送', exact: true }).count(), 0, '已归档对话不该还有发送钮');
  await press(composer.getByRole('button', { name: '取消归档', exact: true }));
  await until(async () => !(await input().isDisabled()), '取消归档后输入框没有恢复');
  assert.match(await input().getAttribute('placeholder'), /^给 .+ 发消息…$/);
  assert.equal((await api('GET', `/team/v1/chats/${chat.id}`)).status, 'active', '服务端对话没有取消归档');
});

const dock = () => page.getByRole('complementary', { name: '私聊', exact: true });
const askButton = () => page.getByRole('button', { name: '私聊', exact: true });

test(acc.case('D-372', '对话：任务页「私聊」在右侧停靠分栏打开，默认负责人、带任务引用，列表标任务图标'), async () => {
  const { space, b } = await spaceWithTwoEmployees();
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('ask'), status: 'backlog', assignee_type: 'employee', assignee_id: b.id, suppress_run: true },
  });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await askButton().waitFor();
  assert.equal(await dock().count(), 0, '没点「私聊」时不该有对话分栏');
  await press(askButton());
  await dock().waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0, '「私聊」应是停靠分栏，不是浮层');
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor(); // 任务正文还在
  const identity = dock().locator('[data-chat-identity]');
  assert.ok((await identity.textContent()).startsWith(b.name), '默认员工不是任务负责人');
  await dock().locator(`[data-chat-issue-ref="${issue.id}"]`).getByText(issue.identifier).waitFor();

  await dock().getByRole('textbox', { name: '消息', exact: true }).fill('acc-问员工');
  await press(dock().getByRole('button', { name: '发送', exact: true }));
  await dock().locator('[data-role="user"]').getByText('acc-问员工').waitFor();
  await dock().locator(`[data-role="user"] [data-chat-issue-ref="${issue.id}"]`).waitFor();
  const chat = await until(async () => (await chatsOf(space)).find((c) => c.issue_id === issue.id), '服务端对话没有记下任务');
  assert.equal(chat.employee_id, b.id, '对话员工不是任务负责人');

  await press(dock().getByRole('button', { name: '关闭', exact: true }));
  await dock().waitFor({ state: 'detached' });
  await press(askButton());
  await dock().locator('[data-role="user"]').getByText('acc-问员工').waitFor();

  await go(page, `#/team/${space.id}/chat`);
  await page.locator(`[data-chat-id="${chat.id}"] [data-chat-issue]`).waitFor();
});

test(acc.case('D-373', '对话：带着任务私聊，员工能读到任务描述'), weekly, async () => {
  const { space } = await spaceWithEmployee();
  const secret = accName('暗号');
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('secret'), status: 'backlog', description: `这个任务的暗号是 ${secret}。` },
  });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await press(askButton());
  await dock().getByRole('textbox', { name: '消息', exact: true }).fill('这个任务描述里的暗号是什么？只回复暗号本身');
  await press(dock().getByRole('button', { name: '发送', exact: true }));
  await dock().locator('[data-role="assistant"]').getByText(secret).first().waitFor({ timeout: 300_000 });
});

test(acc.case('D-374', '对话：员工按钮在输入框左下紧跟「+」，新对话里换员工草稿留着；运行行写员工名和秒数；发出后换员工开新对话'), async () => {
  const { space, a, b } = await spaceWithTwoEmployees();
  await startChat(space, a);
  await input().fill('acc-保留');
  const pill = page.locator('[data-chat-employee-pill]');
  assert.ok((await pill.locator('[data-chat-identity]').textContent()).startsWith(a.name));
  const [plusBox, pillBox, sendBox] = await Promise.all([
    page.getByRole('button', { name: '添加', exact: true }).boundingBox(),
    pill.boundingBox(),
    page.getByRole('button', { name: '发送', exact: true }).boundingBox(),
  ]);
  assert.ok(pillBox.x >= plusBox.x + plusBox.width && pillBox.x - (plusBox.x + plusBox.width) < 16, '员工按钮没有紧跟在「+」后面');
  assert.ok(sendBox.x - (pillBox.x + pillBox.width) > 40, '员工按钮还贴着发送钮');
  assert.equal(await pill.evaluate((el) => getComputedStyle(el).borderTopWidth), '0px', '员工按钮不该带边框');
  await press(page.getByRole('button', { name: '切换数字员工', exact: true }));
  await press(page.getByRole('listbox', { name: '切换数字员工' }).getByRole('option', { name: new RegExp(b.name) }));
  await until(async () => (await pill.locator('[data-chat-identity]').textContent()).startsWith(b.name), 'pill 没有换成 B');
  assert.equal(await input().getAttribute('placeholder'), `给 ${b.name} 发消息…`);
  assert.equal(await input().textContent(), 'acc-保留', '换员工后输入框里的字没了');

  await press(page.getByRole('button', { name: '发送', exact: true }));
  const status = page.getByRole('status', { name: '运行状态' });
  await status.waitFor({ timeout: 60_000 });
  const line = await status.textContent();
  assert.ok(line.includes(b.name) && /· \d+s/.test(line), `运行行没写员工名和秒数：${line}`);
  const chat = await until(async () => (await chatsOf(space))[0], '发送后服务端没有建出对话');
  assert.equal(chat.employee_id, b.id, '对话员工不是换过去的 B');
  await page.locator(`[data-chat-id="${chat.id}"][aria-current="true"]`).waitFor();
  await press(page.getByRole('button', { name: '切换数字员工', exact: true }));
  await press(page.getByRole('listbox', { name: '切换数字员工' }).getByRole('option', { name: new RegExp(a.name) }));
  await until(async () => (await page.locator('header [data-chat-title]').textContent()) === '新对话', '已有对话里换员工后没有开新对话');
  await until(async () => (await pill.locator('[data-chat-identity]').textContent()).startsWith(a.name), '新对话的员工不是 A');
  assert.equal(await page.locator(`[data-chat-id="${chat.id}"]`).count(), 1, '刚才那段对话不在列表里了');
  assert.equal((await chatsOf(space)).length, 1, '换员工不该替刚才的对话改员工或多建对话');
});

test(acc.case('D-381', '对话：「私聊」宽视口和任务详情并排、属性栏收进「属性」；窄视口浮成抽屉，任务详情不被挤'), async () => {
  const { space, b } = await spaceWithTwoEmployees();
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('dock'), status: 'backlog', assignee_type: 'employee', assignee_id: b.id, suppress_run: true },
  });
  const titleBox = () => page.getByRole('textbox', { name: '标题', exact: true });
  const properties = () => page.getByRole('button', { name: '属性', exact: true });
  await withViewport(1600, 900, async () => {
    await go(page, `#/team/${space.id}/issues/${issue.id}`);
    await press(askButton());
    await dock().waitFor();
    assert.equal(await dock().getAttribute('data-issue-chat-dock'), 'docked', '宽视口下「私聊」应停靠在右侧');
    await properties().waitFor();
    assert.equal(await properties().getAttribute('aria-pressed'), 'false', '分栏打开时属性栏应收进「属性」按钮');
    const [t, d] = [await titleBox().boundingBox(), await dock().boundingBox()];
    assert.ok(t.x + t.width <= d.x + 1, '任务标题和对话分栏重叠了');
    assert.equal((await dock().locator('header [data-chat-title]').textContent()).trim(), '新对话', '分栏头部标题不是「新对话」');
    assert.equal(await dock().locator('header [data-chat-employee]').count(), 0, '分栏头部不该再挂员工名');
    const identity = (await dock().locator('[data-chat-identity]').textContent()).trim();
    assert.equal(identity, b.name, `分栏里员工 pill 应只写员工名，实际 ${identity}`);
    await press(dock().getByRole('button', { name: '关闭', exact: true }));
    await dock().waitFor({ state: 'detached' });
  });
  await withViewport(900, 800, async () => {
    await go(page, `#/team/${space.id}/issues/${issue.id}`);
    await press(askButton());
    await dock().waitFor();
    assert.equal(await dock().getAttribute('data-issue-chat-dock'), 'drawer', '窄视口下「私聊」应浮成抽屉');
    assert.equal(await page.getByRole('dialog').count(), 0, '抽屉不该是弹窗');
    const t = await titleBox().boundingBox();
    assert.ok(t.width >= 400, `任务标题被挤成 ${t.width}px`);
    const id = page.locator('h1').getByText(issue.identifier, { exact: true });
    const visible = await id.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    });
    assert.ok(visible, '任务编号被盖住了');
    await press(dock().getByRole('button', { name: '关闭', exact: true }));
    await dock().waitFor({ state: 'detached' });
  });
});

test(acc.case('D-382', '对话：从任务发起的对话，标题按用户原话起，不用任务名'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('title'), status: 'backlog', assignee_type: 'employee', assignee_id: emp.id, suppress_run: true },
  });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await press(askButton());
  await dock().getByRole('textbox', { name: '消息', exact: true }).fill('acc-标题看任务');
  await press(dock().getByRole('button', { name: '发送', exact: true }));
  const chat = await until(async () => (await chatsOf(space)).find((c) => c.issue_id === issue.id), '服务端对话没有记下任务');
  // 标题可能是用户原话的占位，也可能是 AI 起的名字；两种都不能是任务名（同一任务下多段对话要分得清）
  const titleOf = async () => (await chatsOf(space)).find((c) => c.id === chat.id).title;
  await until(async () => {
    const title = await titleOf();
    return Boolean(title) && !title.includes(issue.title);
  }, '服务端对话标题一直是任务名');
  const title = await titleOf();
  assert.ok(!title.includes(issue.title), '对话标题不该用任务名');
  await until(async () => (await dock().locator('header [data-chat-title]').textContent()).trim() === (await titleOf()), '分栏头部标题不是对话标题');
  await go(page, `#/team/${space.id}/chat`);
  await page.locator(`[data-chat-id="${chat.id}"]`).getByText(await titleOf(), { exact: true }).waitFor();
});

const SETTINGS_FIXES = ['agent_error.model_not_found_or_unavailable', 'agent_error.provider_quota_limit', 'agent_error.provider_auth_or_access'];

test(acc.case('D-391', '对话：模型类失败的卡片主按钮是「换模型分组」，重试降成文字按钮，详情先写中文原因，点了进员工设置'), weekly, async () => {
  const { space, emp } = await spaceWithEmployee();
  await api('PATCH', `/team/v1/employees/${emp.id}`, { body: { model: 'acc-no-such-model' } });
  await startChat(space, emp);
  await sendText('acc-换模型');
  const chat = await until(async () => (await chatsOf(space))[0], '发送后服务端没有建出对话');
  const failed = await until(
    async () => (await api('GET', `/team/v1/chats/${chat.id}/messages?limit=50`)).messages.find((m) => m.failure_reason),
    '这一轮一直没有失败',
    300_000,
  );
  assert.ok(SETTINGS_FIXES.includes(failed.failure_reason), `lab 没造出模型类错误，实际 ${failed.failure_reason}`);

  const card = page.locator('[data-role="assistant"] [role="alert"]');
  await card.waitFor({ timeout: 30_000 });
  const buttons = card.getByRole('button');
  assert.equal((await buttons.first().textContent()).trim(), '换模型分组', '主按钮不是「换模型分组」');
  const retry = card.getByRole('button', { name: '重试', exact: true });
  assert.equal(await retry.locator('svg').count(), 0, '「重试」应是没有图标的次要文字按钮');
  await press(card.getByRole('button', { name: '错误详情', exact: true }));
  const detail = (await card.locator('pre').innerText()).trim();
  assert.match(detail.split('\n')[0], /[一-龥]/, `错误详情第一行不是中文原因：${detail.slice(0, 80)}`);
  assert.ok(detail.includes(failed.content.trim().split('\n')[0].slice(0, 30)), '错误详情里没有原始报错');

  await press(card.getByRole('button', { name: '换模型分组', exact: true }));
  await until(async () => page.url().includes(`/team/${space.id}/employees/${emp.id}?tab=settings`), '没有进到这个员工的设置');
  await until(async () => (await page.getByRole('tab', { name: '设置', exact: true }).getAttribute('aria-selected')) === 'true', '员工详情没有停在「设置」页签');
});

test(acc.case('D-392', '对话：回复中列表行第二行扫光「正在回复…」、时间留着；运行行带转圈、秒数在涨'), weekly, async () => {
  const { space, emp } = await spaceWithEmployee();
  await startChat(space, emp);
  await sendText('先运行 `sleep 20` 再只回复 acc-done');
  const chat = await until(async () => (await chatsOf(space))[0], '发送后服务端没有建出对话');
  const row = page.locator(`[data-chat-id="${chat.id}"]`);
  await row.locator('[data-chat-typing].shimmer-text', { hasText: '正在回复…' }).waitFor({ timeout: 60_000 });
  assert.equal(await row.getByText(/^你：先运行 sleep 20/).count(), 0, '在跑时第二行还是消息预览，没换成「正在回复…」');
  await row.getByText(/^\d{1,2}:\d{2}$/).waitFor(); // 在跑时右侧时间照旧显示，不被状态替掉

  const status = page.getByRole('status', { name: '运行状态' });
  await status.waitFor({ timeout: 60_000 });
  assert.ok(await status.locator('.animate-spinner').count(), '运行行没有转圈');
  const seconds = async () => Number((await status.locator('[data-waited]').textContent()).replace(/\D/g, ''));
  const first = await seconds();
  await page.waitForTimeout(3_000);
  if (await status.count()) assert.ok((await seconds()) > first, '运行行的秒数没有在涨');
});

test(acc.case('D-393', '对话：「私聊」任务 chip 只写编号、悬停看标题；停靠和抽屉同一种不透明底色、有分隔线'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('chip'), status: 'backlog', assignee_type: 'employee', assignee_id: emp.id, suppress_run: true },
  });
  const look = () =>
    dock().evaluate((el) => {
      const s = getComputedStyle(el);
      const bg = s.backgroundColor;
      const alpha = bg.includes('/') ? Number(bg.split('/').pop().replace(')', '')) : bg.startsWith('rgba(') ? Number(bg.split(',').pop().replace(')', '')) : 1;
      return { bg, alpha, border: s.borderLeftWidth };
    });
  let docked;
  await withViewport(1600, 900, async () => {
    await go(page, `#/team/${space.id}/issues/${issue.id}`);
    await press(askButton());
    await dock().waitFor();
    assert.equal(await dock().getAttribute('data-issue-chat-dock'), 'docked');
    const chip = dock().locator(`[data-chat-issue-ref="${issue.id}"]`);
    assert.equal((await chip.innerText()).trim(), issue.identifier, '任务 chip 应只写编号');
    assert.equal(await chip.getAttribute('title'), `${issue.identifier} ${issue.title}`, '任务 chip 悬停提示不是「编号 标题」');
    docked = await look();
    assert.equal(docked.alpha, 1, `停靠分栏底色不是不透明的：${docked.bg}`);
    assert.equal(docked.border, '1px', '停靠分栏左边没有分隔线');
    await press(dock().getByRole('button', { name: '关闭', exact: true }));
  });
  await withViewport(900, 800, async () => {
    await go(page, `#/team/${space.id}/issues/${issue.id}`);
    await press(askButton());
    await dock().waitFor();
    assert.equal(await dock().getAttribute('data-issue-chat-dock'), 'drawer');
    assert.deepEqual(await look(), docked, '抽屉和停靠的面板底色 / 分隔线不一样');
    await press(dock().getByRole('button', { name: '关闭', exact: true }));
  });
});

test(acc.case('D-1323', '对话：消息区滚到最上面自动补更早的消息，位置不跳'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title: accName('older') } });
  await api('POST', `/team/v1/chats/${chat.id}/messages`, { body: { locale: 'zh-CN', content: 'acc 先运行 `sleep 60`，结束后只回复 OK' } });
  for (let i = 0; i < 55; i += 1) await api('POST', `/team/v1/chats/${chat.id}/messages`, { body: { locale: 'zh-CN', content: `acc-m${i}` } });
  const all = (await api('GET', `/team/v1/chats/${chat.id}/messages?limit=200`)).messages;
  assert.ok(all.length > 52, `接口只留下 ${all.length} 条消息，凑不出第二页`);

  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  const scroller = page.locator('div[aria-label="消息"]');
  await scroller.waitFor();
  const newest = scroller.getByText('acc-m54', { exact: true });
  await newest.waitFor();
  assert.equal(await scroller.getByText('acc-m0', { exact: true }).count(), 0, '第一页就带出了最早的消息');
  await scroller.getByText(all.slice(-50)[0].content, { exact: true }).first().waitFor();
  const firstShown = all.slice(-50)[0].content; // 第一页最上面那条
  assert.equal(await page.getByRole('button', { name: /加载更早|更早的消息/ }).count(), 0, '不该有加载更早消息的按钮');

  await scroller.evaluate((el) => { el.scrollTop = 0; });
  await scroller.getByText('acc-m0', { exact: true }).waitFor({ timeout: 15_000 });
  const [sb, anchor] = [await scroller.boundingBox(), await scroller.getByText(firstShown, { exact: true }).first().boundingBox()];
  assert.ok(anchor.y - sb.y < 150, `补出更早消息后原来最上面那条被顶到了 ${Math.round(anchor.y - sb.y)}px 以下`);
});

test(acc.case('D-1364', '经接口让 acc- 数字员工在一个对话里回复一条，我停在任务页 → 侧栏「对话」行尾有未读数 1；点「对话」行进这个对话 → 未读数消失，服务端这个对话未读数是 0'), weekly, async () => {
  const { space, emp } = await spaceWithEmployee();
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id } });
  await api('POST', `/team/v1/chats/${chat.id}/messages`, { body: { locale: 'zh-CN', content: 'acc：请只回复 OK' } });
  await until(async () => (await api('GET', `/team/v1/chats/${chat.id}/messages?limit=50`)).messages.some((m) => m.role === 'assistant'), '数字员工没有回复', 240_000);
  await go(page, `#/team/${space.id}/issues`);
  const nav = page.getByRole('complementary', { name: '团队导航', exact: true });
  const chatLink = nav.getByRole('link', { name: /^对话/ });
  await until(async () => (await chatLink.innerText()).replace(/\s+/g, '') === '对话1', '侧栏「对话」行没有未读数 1');
  await press(chatLink);
  await page.locator(`[data-chat-id="${chat.id}"]`).waitFor();
  await until(async () => (await chatLink.innerText()).replace(/\s+/g, '') === '对话', '进了对话，侧栏「对话」行的未读数没有消失');
  await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/chats/unread-count`)).count === 0, '服务端未读数没有归零');
});

test(acc.case('D-1520', '搜索面板：连按 ↓ / ↑，高亮的那一行始终在结果列表的可视范围内'), async () => {
  const space = await emptySpace();
  const word = accName('find');
  for (let i = 0; i < 25; i += 1) await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: `${word} ${i}` } });
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^搜索/ }).waitFor();
  await page.keyboard.press('Control+K');
  const box = page.getByRole('combobox', { name: '搜索，或输入要做的事…' });
  await box.fill(word);
  const options = page.getByRole('option');
  await until(async () => (await options.count()) >= 20, '搜索结果不够多，撑不满列表');
  const list = page.getByRole('listbox');
  assert.ok(await list.evaluate((el) => el.scrollHeight > el.clientHeight), '结果列表没有溢出，测不出滚动');
  const activeInView = () => list.evaluate((el) => {
    const row = el.querySelector('[role="option"][aria-selected="true"]');
    if (!row) return false;
    const [a, b] = [el.getBoundingClientRect(), row.getBoundingClientRect()];
    return b.top >= a.top - 1 && b.bottom <= a.bottom + 1;
  });
  for (let i = 0; i < 12; i += 1) {
    await box.press('ArrowDown');
    assert.ok(await activeInView(), `连按 ↓ 第 ${i + 1} 次后高亮行滑出了列表`);
  }
  for (let i = 0; i < 14; i += 1) await box.press('ArrowUp'); // 12 → 0 → 回绕到最后一条
  assert.ok(await activeInView(), '回绕到最后一条后它不在列表可视范围内');
});

test(acc.case('D-1521', '对话列表行悬停：置顶 / 归档图标直接点，已归档行是取消归档 / 删除'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const other = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title: 'acc-行-另一个' } });
  const current = await openChat(space, emp, 'acc-行-当前');
  const row = page.locator(`[data-chat-id="${other.id}"]`);
  await row.waitFor();
  await row.hover();
  await row.getByRole('button', { name: '置顶', exact: true }).waitFor();
  await row.getByRole('button', { name: '归档', exact: true }).waitFor();
  await press(row.getByRole('button', { name: '置顶', exact: true }));
  await until(async () => (await api('GET', `/team/v1/chats/${other.id}`)).pinned, '点行上的「置顶」后服务端没有置顶');
  await row.hover();
  await row.getByRole('button', { name: '取消置顶', exact: true }).waitFor();

  await press(row.getByRole('button', { name: '归档', exact: true }));
  await row.waitFor({ state: 'detached' });
  await until(async () => (await api('GET', `/team/v1/chats/${other.id}`)).status === 'archived', '点行上的「归档」后服务端没有归档');
  assert.ok((await page.evaluate(() => location.hash)).includes(current.id), '归档的不是正在看的对话，右边却切走了');

  await press(page.getByRole('button', { name: /^已归档/ }));
  await row.hover();
  await row.getByRole('button', { name: '取消归档', exact: true }).waitFor();
  await row.getByRole('button', { name: '删除', exact: true }).waitFor();
  assert.equal(await row.getByRole('button', { name: '置顶', exact: true }).count(), 0, '已归档的行不该有「置顶」');
});

const teamQuickChat = () => quickChatEntry(page);
const floatPanel = () => page.locator('[data-floating-chat="panel"], [data-floating-chat="drawer"]');

test(acc.case('D-1921', 'Team 和 Solo 共用底栏，Team 能新建并从历史继续对话'), async () => withViewport(1440, 900, async () => {
  const { space, emp } = await spaceWithEmployee();
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('float'), status: 'backlog', suppress_run: true } });
  const toggle = () => page.getByRole('switch', { name: '显示快捷对话', exact: true });
  try {
    await go(page, `#/team/${space.id}/inbox`);
    const bar = page.getByTestId('quick-chat-bar');
    await bar.waitFor();
    const teamBar = await bar.boundingBox();
    await openTeamQuickChat(page);
    await floatPanel().waitFor();
    assert.ok((await floatPanel().locator('[data-chat-identity]').first().textContent()).startsWith(emp.name), '默认员工不是空间里的数字员工');
    await floatPanel().getByRole('textbox', { name: '消息', exact: true }).fill('acc-浮动对话');
    await press(floatPanel().getByRole('button', { name: '发送', exact: true }));
    await floatPanel().locator('[data-role="user"]').getByText('acc-浮动对话').waitFor();
    const chat = await until(async () => (await chatsOf(space)).find((c) => c.employee_id === emp.id), '服务端没有这段对话');
    assert.equal(chat.issue_id ?? null, null, '浮动对话不该绑任务');

    await press(floatPanel().getByRole('button', { name: '最小化', exact: true }));
    await floatPanel().waitFor({ state: 'detached' });
    await openTeamQuickChat(page, chat.id);
    await floatPanel().locator('[data-role="user"]').getByText('acc-浮动对话').waitFor();

    await press(floatPanel().getByRole('button', { name: '在对话页打开', exact: true }));
    await page.locator(`[data-chat-id="${chat.id}"]`).first().waitFor();
    assert.equal(await teamQuickChat().count() + await floatPanel().count(), 0, '对话页不该有浮动对话');
    await go(page, `#/team/${space.id}/inbox`);
    await teamQuickChat().waitFor();
    assert.equal(await floatPanel().count(), 0, '从对话页回来面板不该自己弹出');

    await go(page, `#/team/${space.id}/issues/${issue.id}`);
    await teamQuickChat().waitFor();
    await press(askButton());
    await dock().waitFor();
    await teamQuickChat().waitFor({ state: 'detached' });
    await press(dock().getByRole('button', { name: '关闭', exact: true }));
    await teamQuickChat().waitFor();

    await go(page, `#/settings?space=${space.id}&team=preferences`);
    assert.equal(await toggle().getAttribute('aria-checked'), 'true', '默认应显示快捷对话');
    await press(toggle());
    await go(page, `#/team/${space.id}/inbox`);
    await page.waitForTimeout(1000);
    assert.equal(await teamQuickChat().count(), 0, '关掉之后不该有快捷对话入口');
    await go(page, `#/settings?space=${space.id}&team=preferences`);
    await press(toggle());
    await go(page, `#/team/${space.id}/inbox`);
    await teamQuickChat().waitFor();

    await go(page, '#/cc-agent/new');
    await bar.waitFor();
    assert.deepEqual(await bar.boundingBox(), teamBar, '两种模式的底栏位置和高度应一致');
    await press(bar.getByRole('button', { name: '问 Kwork', exact: true }));
    const soloPanel = page.getByTestId('solo-quick-chat-panel');
    await soloPanel.locator('[contenteditable="true"]').first().waitFor();
    assert.equal(await page.evaluate(() => location.hash), '#/cc-agent/new', 'Solo 浮动输入框不离开当前页面');
    await press(soloPanel.getByRole('button', { name: '最小化', exact: true }));
    await soloPanel.waitFor({ state: 'hidden' });
  } finally {
    await go(page, `#/settings?space=${space.id}&team=preferences`);
    if ((await toggle().getAttribute('aria-checked')) !== 'true') await press(toggle());
  }
}));

test(acc.case('D-1980', '对话：浮动面板和「私聊」分栏头部的「标题 ▾」历史对话下拉，能切换、记住、归档后切到相邻的'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const x = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title: accName('hist-x') } });
  const y = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title: accName('hist-y') } });
  const history = () => floatPanel().getByRole('button', { name: '历史对话', exact: true });
  const titleOf = () => floatPanel().locator('header [data-chat-title]').textContent();
  await go(page, `#/team/${space.id}/inbox`);
  await openTeamQuickChat(page);
  await press(floatPanel().getByRole('button', { name: '新对话', exact: true }));
  await until(async () => (await titleOf()) === '新对话', '浮动面板没有回到新对话');
  await press(history());
  const row = (c) => page.locator(`[data-chat-history-row="${c.id}"]`);
  await row(x).waitFor();
  await row(y).waitFor();
  await press(row(x));
  await until(async () => (await titleOf()) === x.title, '点历史里的 X 后头部标题没换成 X');
  await press(floatPanel().getByRole('button', { name: '最小化', exact: true }));
  await openTeamQuickChat(page, x.id);
  await until(async () => (await titleOf()) === x.title, '关掉再打开没有接着 X');

  await press(history());
  await row(x).hover();
  await press(row(x).locator('[data-chat-history-archive]'));
  await until(async () => (await titleOf()) === y.title, '归档正在看的 X 后没有切到 Y');
  await until(async () => (await chatsOf(space)).find((c) => c.id === x.id)?.status === 'archived', '服务端 X 没有归档');
  await press(history());
  await row(y).waitFor();
  assert.equal(await row(x).count(), 0, '归档后的 X 还在历史里');
  await page.keyboard.press('Escape');
  await press(floatPanel().getByRole('button', { name: '最小化', exact: true }));

  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('hist'), status: 'backlog' } });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await press(askButton());
  await press(dock().getByRole('button', { name: '历史对话', exact: true }));
  await row(y).waitFor();
});

test(acc.case('D-2247', '对话回复里裸写的任务编号变成任务卡片（状态图标 + 编号 + 标题），点了进这条任务'), weekly, async () => {
  const { space, emp } = await spaceWithEmployee();
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('ref') } });
  const chat = await openChat(space, emp, accName('引用卡片'));
  await api('POST', `/team/v1/chats/${chat.id}/messages`, {
    body: { locale: 'zh-CN', content: `acc 只原样回复下面这一行，不要加任何别的字，也不要加格式：\n见 ${issue.identifier}` },
  });
  const chip = page.locator('[data-role="assistant"] [data-mention="issue"]').filter({ hasText: issue.identifier });
  await chip.first().waitFor({ timeout: 300_000 });
  assert.ok((await chip.first().innerText()).includes(issue.title), '任务卡片里没有任务标题');
  await press(chip.first());
  await until(async () => (await page.evaluate(() => location.hash)).includes(`/issues/${issue.id}`), '点任务卡片没进那条任务');
});

test(acc.case('D-2258', '对话里连问 5 个会列任务的问题：回复里有任务卡片，卡片旁不再重复任务标题，卡片不超出回复区'), { ...weekly, timeout: 1_800_000 }, async () => {
  const { space, emp } = await spaceWithEmployee();
  const issues = [];
  for (const [title, priority] of [['移动端价格页按钮被遮挡', 'urgent'], ['官网首页改版', 'high'], ['支付回调偶发超时', 'medium']]) {
    issues.push(await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title, priority, status: 'in_progress' } }));
  }
  const chat = await openChat(space, emp, accName('echo'));
  const replies = async () => (await api('GET', `/team/v1/chats/${chat.id}/messages?limit=50`)).messages.filter((m) => m.role === 'assistant').length;
  const prompts = [
    '这个团队空间现在有哪些进行中的任务？',
    '用表格列出进行中的任务，带上优先级。',
    '哪个任务最紧急？说说为什么。',
    '把进行中的任务按优先级从高到低排一下。',
    `${issues[1].identifier} 是什么任务？`,
  ];
  for (const [i, text] of prompts.entries()) {
    await api('POST', `/team/v1/chats/${chat.id}/messages`, { body: { locale: 'zh-CN', content: text } });
    await until(async () => (await replies()) > i, `第 ${i + 1} 个问题数字员工没有回复`, 300_000);
  }
  await until(async () => (await page.locator('[data-role="assistant"]').count()) >= prompts.length, '界面上的回复没有到齐', 30_000);
  const refs = issues.map((x) => ({ identifier: x.identifier, title: x.title }));
  // 去重要等卡片的标题取回来；等到没有重复为止，超时再拿最后一次的结果报
  let last;
  await until(async () => {
    last = await teamRefEchoes(page, refs);
    return last.chips >= prompts.length && !last.echoes.length;
  }, '等去重', 20_000).catch(() => {});
  console.log(`D-2258 卡片 ${last.chips} 张，重复 ${last.echoes.length} 处，溢出 ${last.overflow} 张`);
  assert.ok(last.chips >= prompts.length, `5 条回复里一共只有 ${last.chips} 张任务卡片`);
  assert.deepEqual(last.echoes, [], '卡片旁又写了一遍任务标题');
  assert.equal(last.overflow, 0, '有任务卡片超出了回复区');
});
