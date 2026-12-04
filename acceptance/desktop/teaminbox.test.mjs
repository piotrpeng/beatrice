// D-255 离开团队空间清掉那里的评论草稿。
// D-2244 Team 收件箱新通知弹角落角色（空间名、任务标题、主题色，点开落到收件箱，主窗口最大化在前台时浮在它上面，正在看时不弹）；
// D-1280 详情头「标记为已完成」。
// 临时号建团队空间、拉我进去、派任务和评论，都经控制面 /team/v1 对外接口准备，收尾删掉。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, go, detach, PASSWORD, press, showDevWindow, test, topWindowSizeAt, USER } from './desktop.mjs';

let page;
const cleanups = [];

async function api(method, path, { token, body } = {}) {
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
  const r = await api('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

/** 临时号建 acc- 团队空间、把我拉进去、给我派一个任务；返回 { me, other, space, issue }。 */
async function setup() {
  const me = await login(USER, PASSWORD);
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const other = await login(username, String(created.initial_password));
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token: other.token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token: other.token }));
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: other.token,
    body: { title: accName('inbox-issue'), assignee_type: 'member', assignee_id: me.userId },
  });
  return { me, other, space, issue };
}

const commentAs = (who, issue, content) =>
  api('POST', `/team/v1/issues/${issue.id}/comments`, { token: who.token, body: { content } });

before(async () => {
  ({ page } = await app());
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

const rows = () => page.getByTestId('inbox-row');

test(acc.case('D-2291', '通过实际 Team IPC 取消收件箱读取，下一次读取正常'), async () => {
  const { space, issue } = await setup();
  await go(page, `#/team/${space.id}/inbox`);
  const result = await page.evaluate(async ({ spaceId, issueId }) => {
    const team = window.electronAPI.team;
    const path = `/team/v1/spaces/${encodeURIComponent(spaceId)}/inbox`;
    const readId = crypto.randomUUID();
    const first = team.request('GET', path, undefined, readId).then(
      () => ({ code: 'completed', status: 200 }),
      (error) => {
        const message = String(error.message ?? error);
        const from = message.indexOf('{"team":true');
        return from >= 0 ? JSON.parse(message.slice(from)) : { code: message, status: 0 };
      },
    );
    await team.cancelRequest(readId);
    const failure = await first;
    const next = await team.request('GET', path, undefined, crypto.randomUUID());
    return { code: failure.code, status: failure.status, found: next.items.some((item) => item.issue_id === issueId) };
  }, { spaceId: space.id, issueId: issue.id });
  assert.deepEqual(result, { code: 'request_canceled', status: 499, found: true });
});

async function until(pred, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

/** 角落角色窗口（main 管的透明窗，壳里写着点击信号 cindy-chibi-activate）；还没弹过时为 undefined */
function chibiToast() {
  return app().then(({ browser }) =>
    browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith('data:text/html') && p.url().includes('cindy-chibi-activate')));
}
const toastText = (toast) => toast.evaluate(() => ({
  source: document.getElementById('source')?.textContent ?? '',
  title: document.getElementById('title')?.textContent ?? '',
  body: document.getElementById('body')?.textContent ?? '',
  visible: document.visibilityState === 'visible',
  background: getComputedStyle(document.querySelector('.card')).backgroundColor,
}));

test(acc.case('D-2244', 'Team 收件箱新通知弹角落角色：空间名、任务标题、主题色；点开落到收件箱；主窗口最大化在前台时浮在它上面；正在看时不弹'), async () => {
  // 「角落角色」设成「始终弹出」（窗口在前台也弹），收尾还原
  await go(page, '#/settings?tab=general');
  const modes = page.getByRole('radiogroup', { name: '选择角落角色提示方式', exact: true });
  const before = await modes.getByRole('radio', { checked: true }).innerText();
  cleanups.push(async () => {
    await go(page, '#/settings?tab=general');
    await press(modes.getByRole('radio', { name: before.trim(), exact: true }));
  });
  await press(modes.getByRole('radio', { name: '始终弹出', exact: true }));

  await go(page, '#/cc-agent');
  await page.bringToFront();
  const { other, space, issue } = await setup(); // 临时号把任务派给我 → 我的收件箱来一条「已分配」

  let toast;
  await until(async () => {
    toast = await chibiToast();
    if (!toast) return false;
    const now = await toastText(toast).catch(() => null);
    return now?.visible && now.title === issue.title;
  }, '停在 Solo 页面时没弹出这条任务的角落角色', 20_000);
  const shown = await toastText(toast);
  assert.equal(shown.source.trim(), space.name, '卡片第一行不是团队空间的名字');
  // 卡片底色 = 主窗口当前主题的面板底色
  const expected = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.background = 'var(--cmd-palette-bg)';
    document.body.appendChild(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
  assert.equal(shown.background, expected, '卡片底色没跟 Kwork 当前主题走');

  await toast.click('#pet');
  await until(async () => page.url().includes(`#/team/${space.id}/inbox?issue=${issue.id}`), '点角色后主窗口没打开这个空间的收件箱');
  const selected = page.locator('[data-testid="inbox-row"][aria-current="true"]');
  await until(async () => (await selected.count()) === 1 && (await selected.innerText()).includes(issue.title), '收件箱里选中的不是这个任务');

  // 停在团队页面、主窗口最大化在前台（角色上一轮已收起）时再来一条 → 角色浮在主窗口上面，不是只响一声
  await go(page, `#/team/${space.id}/issues`);
  showDevWindow(3);
  cleanups.push(() => showDevWindow(9));
  await commentAs(other, issue, 'acc-团队页面上的评论');
  await until(async () => {
    const now = await toastText(toast).catch(() => null);
    return now?.visible && now.body.includes('acc-团队页面上的评论');
  }, '停在团队页面时没弹出新评论的角落角色', 20_000);
  const at = await toast.evaluate(() => {
    const r = document.getElementById('chibi').getBoundingClientRect();
    const dpr = devicePixelRatio;
    return { x: Math.round((screenX + r.left + r.width / 2) * dpr), y: Math.round((screenY + r.top + r.height / 2) * dpr), w: Math.round(outerWidth * dpr) };
  });
  const [topWidth] = topWindowSizeAt(at.x, at.y);
  assert.ok(Math.abs(topWidth - at.w) <= 2, `角落角色压在别的窗口下面：角色位置最上层的窗口宽 ${topWidth}，角色窗口宽 ${at.w}`);

  // 正停在这个任务上：临时号再评论 → 收件箱有这条，但不弹
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.bringToFront();
  await page.getByText(issue.identifier, { exact: true }).first().waitFor();
  await commentAs(other, issue, 'acc-正在看时的评论');
  const me = await login(USER, PASSWORD);
  await until(async () => {
    const { items } = await api('GET', `/team/v1/spaces/${space.id}/inbox`, { token: me.token });
    return JSON.stringify(items).includes('acc-正在看时的评论');
  }, '我的收件箱没收到那条评论');
  await page.waitForTimeout(3_000);
  assert.ok(!(await toastText(toast)).body.includes('acc-正在看时的评论'), '正在看这个任务时还是弹了');
});

test(acc.case('D-255', '离开团队空间后，那里没发出去的评论草稿被清掉'), async () => {
  const { me, other, space, issue } = await setup();
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const composer = page.getByRole('textbox', { name: /^写评论/ });
  await composer.fill('acc-没发的草稿');
  await page.reload();
  await until(async () => (await composer.innerText().catch(() => '')).includes('acc-没发的草稿'), '刷新后草稿没了，看不出离开时清了');

  await go(page, `#/settings?space=${space.id}&team=general`);
  await press(page.getByRole('button', { name: '离开', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '离开', exact: true }));
  await until(async () => page.url().includes('#/cc-agent'), '离开后没回到 Solo');

  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await composer.waitFor();
  assert.equal((await composer.innerText()).trim(), '', '离开团队空间后草稿还在');
});

// D-261 归档后撤销与空状态；D-262 从任务页回到收件箱恢复选中；D-263 子任务结束通知带当时的子任务数；
// D-264 我的任务页签、按状态筛选的分组、从任务页回来；D-265 我的任务为空时新建任务。

/** 临时号建 acc- 团队空间、把我拉进去，不派任务；返回 { me, other, space }。 */
async function setupBare() {
  const me = await login(USER, PASSWORD);
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const other = await login(username, String(created.initial_password));
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token: other.token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token: other.token }));
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  return { me, other, space };
}

const createIssue = (who, space, body) =>
  api('POST', `/team/v1/spaces/${space.id}/issues`, { token: who.token, body: { title: accName('issue'), ...body } });

test(acc.case('D-263', '子任务结束通知写明当时结束了几个子任务，动态里写明是哪条唤醒'), async () => {
  const { me, other, space } = await setupBare();
  const parent = await createIssue(other, space, { title: accName('parent'), status: 'todo', assignee_type: 'member', assignee_id: me.userId });
  await createIssue(other, space, { title: accName('child'), parent_id: parent.id, status: 'done' });
  await go(page, `#/team/${space.id}/inbox`);
  const row = rows().filter({ hasText: parent.title });
  await until(async () => (await row.count()) === 1 && (await row.innerText()).includes('1 个子任务已全部结束'), '通知没写「1 个子任务已全部结束」');
  await press(row);
  await page.getByText('唤醒已触发：当子任务全部结束时 · 1/1 已结束').waitFor();
});

test(acc.case('D-264', '我的任务：页签在标题旁；按状态筛选只剩那一组；点开任务后点面包屑「我的任务」回到原页签'), async () => {
  const { me, space } = await setupBare();
  const doing = await createIssue(me, space, { title: accName('doing'), status: 'in_progress' });
  const todo = await createIssue(me, space, { title: accName('todo'), status: 'todo' });
  await go(page, `#/team/${space.id}/my-issues`);
  await page.getByRole('button', { name: /^视图：/ }).click(); // 默认是看板，这条断言的是列表分组
  await press(page.getByRole('menuitemradio', { name: '列表', exact: true }));
  const heading = page.getByRole('heading', { name: /^我的任务/ });
  await heading.getByRole('tab', { name: '我创建的', exact: true }).waitFor();
  await press(heading.getByRole('tab', { name: '我创建的', exact: true }));
  await page.getByText(todo.title, { exact: true }).waitFor();

  await press(page.getByRole('button', { name: '筛选', exact: true }));
  await press(page.getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('listbox', { name: '状态' }).getByRole('option', { name: '进行中', exact: true }));
  await page.keyboard.press('Escape');
  await until(async () => (await page.getByText(todo.title, { exact: true }).count()) === 0, '筛「进行中」后待办任务还在');
  const groups = await page.locator('section[data-status]').evaluateAll((els) => els.map((e) => e.getAttribute('data-status')));
  assert.deepEqual(groups, ['in_progress'], '筛「进行中」后还列着别的状态分组');

  await press(page.getByText(doing.title, { exact: true }));
  await until(async () => page.url().includes(`/issues/${doing.id}`), '没有进入任务页');
  await press(page.getByRole('button', { name: '我的任务', exact: true }));
  await until(async () => page.url().includes('/my-issues'), '点面包屑「我的任务」没回去');
  const tab = page.getByRole('tab', { name: '我创建的', exact: true });
  await until(async () => (await tab.getAttribute('aria-selected')) === 'true', '回来后不在「我创建的」页签');
});

test(acc.case('D-1280', '收件箱选中一条通知，详情头的「标记为已完成」把任务改成已完成并归档这条通知，选中的行消失'), async () => {
  const { me, space, issue } = await setup();
  await go(page, `#/team/${space.id}/inbox`);
  await until(async () => (await rows().count()) === 1, '收件箱里没有派给我的任务');
  await press(rows().first());
  const done = page.getByRole('button', { name: '标记为已完成', exact: true });
  await done.waitFor();
  await press(done);
  await until(async () => (await rows().count()) === 0, '点「标记为已完成」后这一行没消失');
  await until(async () => (await api('GET', `/team/v1/issues/${issue.id}`, { token: me.token })).status === 'done', '任务没变成已完成');
  await press(page.getByRole('button', { name: '已归档', exact: true }));
  await until(async () => (await rows().count()) === 1, '「已归档」里看不到它');
});

test(acc.case('D-2033', '普通成员打开 owner 建的任务：「…」里「删除任务」灰着点不了；打开自己建的任务：能删'), async () => {
  const { me: mine, space, issue } = await setup();
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await press(page.getByRole('button', { name: '更多操作', exact: true }));
  const del = page.getByRole('menuitem', { name: '删除任务', exact: true });
  await del.waitFor();
  assert.ok(
    (await del.getAttribute('data-disabled')) !== null || (await del.getAttribute('aria-disabled')) === 'true',
    '别人建的任务，「删除任务」没有灰掉',
  );
  await page.keyboard.press('Escape');

  const own = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: mine.token, body: { title: accName('mine') } });
  await go(page, `#/team/${space.id}/issues/${own.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await press(page.getByRole('button', { name: '更多操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '删除任务', exact: true }));
  await press(page.getByRole('button', { name: '删除', exact: true }));
  await until(async () => {
    try {
      await api('GET', `/team/v1/issues/${own.id}`, { token: mine.token });
      return false;
    } catch {
      return true;
    }
  }, '删除自己建的任务没成功');
});
