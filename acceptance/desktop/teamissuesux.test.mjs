// D-2043（「在工作」从运行胶囊打开、存进视图，切走再回来还在）、D-2046（保存的视图带「在工作」：打开是按下的，关掉存回去就没了）。
// D-2275（任务详情顶栏只留私聊、新窗口、更多；订阅挪到「动态」标题旁）。
// 团队空间、数字员工、任务经控制面对外接口准备；收尾删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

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

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

/** 数字员工：Access 整个团队空间；收尾删它的 AI 账号和节点数据（删空间在它之后跑）。 */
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
const findIssues = async (space, q) => (await api('GET', `/team/v1/spaces/${space.id}/issues?q=${encodeURIComponent(q)}`)).issues;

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

/** 视图在一个带文字的下拉里（「看板 ▾」）：点开再选 */
const viewMenu = () => page.getByRole('button', { name: /^视图：/ });
async function chooseMode(name) {
  await viewMenu().click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}
const newIssueButton = () => page.getByRole('main').getByRole('button', { name: '新建任务', exact: true });
const createDialog = () => page.getByRole('dialog', { name: '新建任务' });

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

test(acc.case('D-268', '列表：空分组默认收起；在分组标题「+」里新建，任务落在这一组并提示已创建'), async () => {
  const space = await createSpace();
  const todo = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  await page.locator(`[data-issue-id="${todo.id}"]`).waitFor();

  const started = page.locator('section[data-status="in_progress"]');
  const toggle = started.locator('header button[aria-expanded]');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false', '空的「进行中」分组没有默认收起');
  assert.equal(await page.locator('section[data-status="todo"] header button[aria-expanded]').getAttribute('aria-expanded'), 'true');

  await press(started.getByRole('button', { name: '在「进行中」里新建任务', exact: true }));
  const title = accName('issue');
  await createDialog().getByLabel('标题', { exact: true }).fill(title);
  await press(createDialog().getByRole('button', { name: '创建任务', exact: true }));
  await createDialog().waitFor({ state: 'detached' });
  await page.getByText(/^已创建 /).first().waitFor();
  const [created] = await until(async () => {
    const list = await findIssues(space, title);
    return list.length && list;
  }, `任务「${title}」没建出来`);
  assert.equal(created.status, 'in_progress', '在「进行中」分组里新建的任务状态不是进行中');
  await started.locator(`[data-issue-id="${created.id}"]`).waitFor();
});

test(acc.case('D-455', '我的任务：第一次打开默认是看板，换「我创建的」「我的数字员工」页签，视图仍是看板，换回来也是；换成列表同理'), async () => {
  const space = await createSpace();
  await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/my-issues`);
  await page.getByRole('button', { name: '视图：看板', exact: true }).waitFor();
  for (const tab of ['我创建的', '我的数字员工', '分配给我']) {
    await press(page.getByRole('tab', { name: tab, exact: true }));
    await page.getByRole('button', { name: '视图：看板', exact: true }).waitFor();
  }
  await chooseMode('列表');
  await press(page.getByRole('tab', { name: '我创建的', exact: true }));
  await page.getByRole('button', { name: '视图：列表', exact: true }).waitFor();
});

test(acc.case('D-277', '新建任务的描述：「- 」变成项目符号、没有「预览」；建好后留在原页面提示「已创建 · 查看」'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  const before = page.url();
  // 左侧导航的「新建任务」（命令面板同一个弹窗）
  await press(page.getByRole('complementary', { name: '团队导航', exact: true }).getByRole('button', { name: '新建任务', exact: true }));
  const dialog = createDialog();
  const title = accName('issue');
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  const editor = dialog.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  await press(editor);
  await page.keyboard.type('目标：');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- 写清楚');
  await page.keyboard.press('Enter');
  await page.keyboard.type('两条');
  await until(async () => (await editor.locator('ul > li').count()) === 2, '描述里「- 」没有变成两项的项目符号列表');
  assert.equal(await dialog.getByRole('button', { name: '预览', exact: true }).count(), 0, '还有「预览」开关');

  await press(dialog.getByRole('button', { name: '创建任务', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  const [created] = await until(async () => {
    const list = await findIssues(space, title);
    return list.length && list;
  }, `任务「${title}」没建出来`);
  assert.equal(created.description, '目标：\n- 写清楚\n- 两条', '存下来的描述不是 Markdown 列表');
  const toast = page.getByText(`已创建 ${created.identifier}`, { exact: true });
  await toast.waitFor();
  assert.equal(page.url(), before, '建好后离开了任务页');
  await press(page.getByRole('button', { name: '查看', exact: true }));
  await until(async () => page.url().includes(`/issues/${created.id}`), '点提示里的「查看」没有进入任务详情');
});

/** 描述里的块结构：段落、列表项、代码块各一条（列表项里的 <p> 不另算），再加行内代码 */
const descriptionShape = (locator) =>
  locator.evaluate((root) => {
    const blocks = [...root.querySelectorAll('p, li, pre')]
      .filter((el) => !(el.tagName === 'P' && el.parentElement?.tagName === 'LI'))
      .map((el) => `${el.tagName.toLowerCase()}:${(el.tagName === 'LI' ? (el.firstChild?.textContent ?? '') : el.textContent ?? '').trim()}`);
    const codes = [...root.querySelectorAll('code')].filter((el) => !el.closest('pre')).map((el) => `code:${el.textContent}`);
    return [...blocks, ...codes];
  });

test(acc.case('D-291', '新建任务的描述所见即所得：列表、段落、代码块、行内代码存下来和详情页一致'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  await press(newIssueButton());
  const dialog = createDialog();
  const title = accName('issue');
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  const editor = dialog.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  await press(editor);
  const enter = async (n = 1) => {
    for (let i = 0; i < n; i++) await page.keyboard.press('Enter');
  };
  await page.keyboard.type('要检查：');
  await enter();
  await page.keyboard.type('- 列表视图');
  await enter();
  await page.keyboard.type('- 看板拖拽');
  await enter(2);
  await page.keyboard.type('命令示例：`bun run`');
  await enter();
  await page.keyboard.type('第二段');
  await enter();
  await page.keyboard.type('```');
  await enter();
  await page.keyboard.type('git fetch');
  await enter(3);
  await page.keyboard.type('收尾');

  const expected = ['p:要检查：', 'li:列表视图', 'li:看板拖拽', 'p:命令示例：bun run', 'p:第二段', 'pre:git fetch', 'p:收尾', 'code:bun run'];
  assert.deepEqual(await descriptionShape(editor), expected, '弹窗里的描述结构不对');
  assert.equal(await editor.locator('ul ul').count(), 0, '列表项里又打「- 」多出了一层圆点');

  await press(dialog.getByRole('button', { name: '创建任务', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  const [created] = await until(async () => {
    const list = await findIssues(space, title);
    return list.length && list;
  }, `任务「${title}」没建出来`);
  assert.equal(
    created.description,
    '要检查：\n- 列表视图\n- 看板拖拽\n\n命令示例：`bun run`\n\n第二段\n\n```\ngit fetch\n```\n\n收尾',
    '存下来的描述 Markdown 不对',
  );
  await go(page, `#/team/${space.id}/issues/${created.id}`);
  const description = page.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  await description.locator('pre').waitFor();
  assert.deepEqual(await descriptionShape(description), expected, '详情页描述的结构和弹窗里不一样');
});

test(acc.case('D-324', '任务页工具栏：视图是带文字的下拉（底部「保存当前视图…」）、搜索是放大镜按 / 展开；空空间页头有「新建任务」；删除任务后提示「已删除」'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  const main = page.getByRole('main');
  await main.getByText('还没有任务', { exact: true }).waitFor();
  assert.equal(await newIssueButton().count(), 1, '空空间的任务页「新建任务」不是只有页头一个');

  const issue = await createIssue(space, {});
  await go(page, `#/team/${space.id}/my-issues`);
  await go(page, `#/team/${space.id}/issues`);
  const row = page.locator(`[data-issue-id="${issue.id}"]`);
  await row.waitFor();
  assert.equal(await page.getByRole('radio', { name: '看板', exact: true }).count(), 0, '工具栏上还平铺着视图图标');
  await viewMenu().click();
  for (const name of ['看板', '列表', '表格', '泳道', '甘特']) await page.getByRole('menuitemradio', { name, exact: true }).waitFor();
  assert.deepEqual((await page.getByRole('menuitemradio').allInnerTexts()).map((t) => t.trim()), ['看板', '列表', '表格', '泳道', '甘特'], '视图下拉的顺序不是看板、列表、表格、泳道、甘特');
  await page.getByRole('menuitem', { name: '保存当前视图…', exact: true }).waitFor();
  await press(page.getByRole('menuitemradio', { name: '看板', exact: true }));
  await page.getByRole('button', { name: '视图：看板', exact: true }).waitFor();
  await chooseMode('列表');

  const search = page.getByRole('textbox', { name: '搜索标题或编号', exact: true });
  assert.equal(await search.count(), 0, '搜索框没收成放大镜');
  await page.keyboard.press('/');
  await search.waitFor();
  await search.fill('acc-没有这条任务');
  await row.waitFor({ state: 'detached' });
  await search.press('Escape');
  await search.waitFor({ state: 'detached' });
  await row.waitFor();

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await press(page.getByRole('button', { name: '更多操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '删除任务', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await page.getByText(`已删除 ${issue.identifier}`, { exact: true }).waitFor();
  assert.ok(!page.url().includes(issue.id), '删除后没有回到任务页');
});

test(acc.case('D-337', '保存的视图在视图下拉里、工具栏不多一组页签；搜索时只列命中的状态分组；「显示」里是开关'), async () => {
  const space = await createSpace();
  const todo = await createIssue(space, { status: 'todo' });
  const doing = await createIssue(space, { status: 'in_progress' });
  const name = accName('view');
  const view = await api('POST', `/team/v1/spaces/${space.id}/issue-views`, {
    body: { name, shared: false, config: { scope: 'issues', mode: 'board' } },
  });
  cleanups.unshift(() => api('DELETE', `/team/v1/issue-views/${view.id}`));
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${todo.id}"]`).waitFor();
  assert.equal(await page.getByRole('tab', { name: '全部任务', exact: true }).count(), 0, '工具栏上又多出「全部任务」页签');
  assert.equal(await page.getByRole('tab', { name, exact: true }).count(), 0, '保存的视图还是工具栏上的页签');

  await viewMenu().click();
  await page.getByRole('menuitemradio', { name: '全部任务', exact: true }).waitFor();
  await press(page.getByRole('menuitemradio', { name, exact: true }));
  await page.getByRole('button', { name: '视图：看板', exact: true }).waitFor();
  assert.ok((await viewMenu().textContent()).includes(name), '视图按钮上没写当前视图名');
  await viewMenu().click();
  await page.getByRole('menuitem', { name: '保存当前视图…', exact: true }).waitFor();
  await page.getByRole('menuitem', { name: '管理视图…', exact: true }).waitFor();
  await press(page.getByRole('menuitemradio', { name: '全部任务', exact: true }));
  await until(async () => !page.url().includes('view='), '选「全部任务」后还停在保存的视图上');
  await chooseMode('列表');

  const search = page.getByRole('textbox', { name: '搜索标题或编号', exact: true });
  await page.keyboard.press('/');
  await search.fill(todo.title);
  await page.locator(`[data-issue-id="${doing.id}"]`).waitFor({ state: 'detached' });
  await page.locator('section[data-status="todo"]').locator(`[data-issue-id="${todo.id}"]`).waitFor();
  for (const status of ['backlog', 'in_progress', 'done'])
    assert.equal(await page.locator(`section[data-status="${status}"]`).count(), 0, `搜索时还列着没有命中的「${status}」分组`);
  await search.press('Escape');
  await page.locator(`[data-issue-id="${doing.id}"]`).waitFor();

  await press(page.getByRole('button', { name: '显示', exact: true }));
  await page.getByRole('switch', { name: '显示子任务', exact: true }).waitFor();
  assert.equal(await page.locator('[data-radix-popper-content-wrapper] input[type="checkbox"]').count(), 0, '「显示」里还有浏览器自带的复选框');
  await page.keyboard.press('Escape');
});

test(acc.case('D-341', '看板右边还有列时右缘是圆形「›」，不盖住列头的「+」；点一次滚一列，滚到最右后左缘出「‹」，也是一次一列'), async () => {
  const space = await createSpace();
  const todo = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${todo.id}"]`).waitFor();
  try {
    await chooseMode('看板');
    await page.getByRole('menu').waitFor({ state: 'detached' }); // 视图菜单收起动画还盖在看板右上角
    const board = page.locator('div[aria-label="看板"]');
    await board.locator(`[data-issue-id="${todo.id}"]`).waitFor();
    // 看得见的每一列：列头「+」中心点上就是它自己，没被别的按钮盖住
    const covered = await board.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return [...el.querySelectorAll('section header button[aria-label^="在「"]')]
        .filter((b) => {
          const r = b.getBoundingClientRect();
          if (r.left < box.left || r.right > box.right) return false;
          return !b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        })
        .map((b) => b.getAttribute('aria-label'));
    });
    assert.deepEqual(covered, [], `列头的「+」被盖住：${covered}`);

    const more = page.getByTestId('board-more');
    const back = page.getByTestId('scroll-left');
    if (!(await board.evaluate((el) => el.scrollWidth > el.clientWidth + 1))) {
      assert.equal(await more.count(), 0, '所有列都放得下时还有「›」');
      return; // 窗口够宽，后半段由组件单测覆盖
    }
    await more.waitFor();
    assert.equal(await more.locator('xpath=ancestor::header').count(), 0, '「›」还在列头里');
    assert.match(await more.getAttribute('title'), /^(还有 \d+ 列：|向右滚动$)/, '「›」的悬停提示不对');
    assert.equal(await back.count(), 0, '还在最左边就有「‹」');
    // 一次一列：每点一下滚动的距离不超过一列宽（最宽一列 + 列间距 12px，留 4px 余量），点到头「›」消失
    const step = await board.evaluate((el) => Math.max(...[...el.querySelectorAll(':scope > *')].map((c) => c.getBoundingClientRect().width)) + 16);
    const settled = async () => {
      let prev = -1;
      return until(async () => {
        const x = await board.evaluate((el) => el.scrollLeft);
        const still = x === prev;
        prev = x;
        if (!still) await page.waitForTimeout(150);
        return still && { x };
      }, '看板一直在滚');
    };
    let { x } = await settled();
    let clicks = 0;
    while (await more.count()) {
      assert.ok(++clicks <= 12, '点了 12 次「›」还没滚到最右');
      await more.click(); // 真实点击：被盖住会点不到
      const now = (await settled()).x;
      assert.ok(now > x, '点「›」后看板没往右滚');
      assert.ok(now - x <= step, `点一次「›」滚了 ${now - x}px，超过一列（${step}px）`);
      x = now;
    }
    assert.ok(await board.evaluate((el) => el.scrollLeft + el.clientWidth >= el.scrollWidth - 1), '「›」没了但看板没到最右');
    await back.waitFor();
    clicks = 0;
    while (await back.count()) {
      assert.ok(++clicks <= 12, '点了 12 次「‹」还没回到最左');
      await back.click();
      const now = (await settled()).x;
      assert.ok(now < x, '点「‹」后看板没往左滚');
      assert.ok(x - now <= step, `点一次「‹」滚了 ${x - now}px，超过一列（${step}px）`);
      x = now;
    }
    assert.ok(x <= 1, '「‹」没了但看板没回到最左');
  } finally {
    await chooseMode('列表');
  }
});

/** 经接口把这个团队空间里还在排队 / 运行的运行都停掉 */
async function stopActiveRuns(space) {
  const runs = await api('GET', `/team/v1/spaces/${space.id}/runs?status=active&limit=500`);
  for (const r of runs) await api('POST', `/team/v1/runs/${r.id}/cancel`);
}

async function latestRun(issue) {
  const runs = await api('GET', `/team/v1/issues/${issue.id}/runs`);
  return [...runs].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
}

test(acc.case('D-355', '运行状态胶囊点开：工作中列出谁在做哪条、运行失败列出哪条，点行进详情；计数跟着筛选走'), weekly, async () => {
  const space = await createSpace();
  const failer = await createEmployee(space);
  const worker = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '收到任何任务都先用 Bash 执行 `sleep 120`，结束后只回复 OK，不做别的。' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: worker.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: worker.username });
  });
  cleanups.unshift(() => stopActiveRuns(space));
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'svn', ref: { host_id: 'acc-unreachable', url: 'svn://acc-unreachable.invalid/acc/broken' } },
  });
  const broken = await createIssue(space, { status: 'todo', priority: 'high', project_id: project.id, assignee_type: 'employee', assignee_id: failer.id });
  const failedRun = await until(async () => {
    const run = await latestRun(broken);
    return run && ['completed', 'failed', 'cancelled'].includes(run.status) && run;
  }, '运行没有结束', 300_000);
  assert.equal(failedRun.status, 'failed', `仓库拉不下来，运行却是 ${failedRun.status}`);
  const busy = await createIssue(space, { status: 'todo', assignee_type: 'employee', assignee_id: worker.id });
  await until(async () => (await latestRun(busy))?.status === 'running', '第二位数字员工的运行没开始', 300_000);

  await go(page, `#/team/${space.id}/issues`);
  const main = page.getByRole('main');
  const chip = main.getByRole('button', { name: '1 工作中 · 1 失败', exact: true });
  await chip.waitFor();
  assert.equal(await chip.getByTestId('runs-avatars').locator('[data-avatar="employee"]').count(), 1, '胶囊上的头像不是一个');
  await chip.click();
  const popover = page.getByRole('dialog', { name: '运行状态' });
  const workingRow = popover.locator('[data-run-row="working"]');
  await workingRow.filter({ hasText: busy.identifier }).waitFor();
  const workingText = await workingRow.innerText();
  assert.ok(workingText.includes(worker.name) && workingText.includes(busy.title), `「工作中」那一行没写员工和任务：${workingText}`);
  assert.equal(await workingRow.locator('[title^="已运行 "]').count(), 1, '「工作中」那一行没写已运行多久');
  const failedRow = popover.locator('[data-run-row="failed"]');
  assert.ok((await failedRow.innerText()).includes(broken.identifier), '「运行失败」那一行不是失败的任务');
  await press(failedRow.getByRole('button', { name: '执行记录', exact: true }));
  const transcript = page.getByRole('dialog', { name: new RegExp(`${failer.name} · 执行记录`) });
  await transcript.locator('[data-status="failed"]').waitFor();
  await press(transcript.getByRole('button', { name: '关闭', exact: true }));
  if (await popover.isVisible()) await page.keyboard.press('Escape');
  await popover.waitFor({ state: 'detached' });
  await chip.click();
  await press(workingRow.filter({ hasText: busy.identifier }));
  await until(async () => page.url().includes(`/issues/${busy.id}`), '点「工作中」那一行没进任务详情');

  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${busy.id}"]`).waitFor();
  await press(page.getByRole('button', { name: '筛选', exact: true }));
  await press(page.getByRole('menuitem', { name: '优先级', exact: true }));
  await press(page.getByRole('option', { name: '高', exact: true }));
  await page.keyboard.press('Escape');
  await page.locator(`[data-issue-id="${busy.id}"]`).waitFor({ state: 'detached' });
  await main.getByRole('button', { name: '1 失败 · 当前筛选', exact: true }).waitFor();
  assert.equal(await main.getByRole('button', { name: /工作中/ }).count(), 0, '筛掉了在工作的任务，胶囊还写着工作中');
  await press(page.locator('[data-filter-chip="priority"]').getByRole('button'));
});

test(acc.case('D-356', '删个人视图的确认框写「删除后无法恢复」，删共享视图仍写「会对所有能看到它的人删除」'), async () => {
  const space = await createSpace();
  await createIssue(space, { status: 'todo' });
  const view = async (shared) => {
    const v = await api('POST', `/team/v1/spaces/${space.id}/issue-views`, {
      body: { name: accName('view'), shared, config: { scope: 'issues', mode: 'list' } },
    });
    cleanups.unshift(() => api('DELETE', `/team/v1/issue-views/${v.id}`));
    return v;
  };
  const personal = await view(false);
  const shared = await view(true);
  await go(page, `#/team/${space.id}/issues`);
  await viewMenu().click();
  await press(page.getByRole('menuitem', { name: '管理视图…', exact: true }));
  const manage = page.getByRole('dialog', { name: '管理视图' });
  for (const [v, text] of [
    [personal, `「${personal.name}」删除后无法恢复。`],
    [shared, `「${shared.name}」会对所有能看到它的人删除。`],
  ]) {
    await press(manage.locator(`[data-view-id="${v.id}"]`).getByRole('button', { name: '删除', exact: true }));
    const confirm = page.getByRole('alertdialog');
    await confirm.getByText(text, { exact: true }).waitFor();
    await press(confirm.getByRole('button', { name: '取消', exact: true }));
    await confirm.waitFor({ state: 'detached' });
  }
  await manage.locator(`[data-view-id="${personal.id}"]`).waitFor();
  await manage.locator(`[data-view-id="${shared.id}"]`).waitFor();
  await press(manage.getByRole('button', { name: '关闭', exact: true }));
});

test(acc.case('D-2043', '「在工作」存进视图：运行胶囊里点「只看这些」筛出在跑的任务，存成视图后切走再回来还在，服务端 config 里有 working'), weekly, async () => {
  const space = await createSpace();
  const worker = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '收到任何任务都先用 Bash 执行 `sleep 120`，结束后只回复 OK，不做别的。' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: worker.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: worker.username });
  });
  cleanups.unshift(() => stopActiveRuns(space));
  const idle = await createIssue(space, { status: 'todo' });
  const busy = await createIssue(space, { status: 'todo', assignee_type: 'employee', assignee_id: worker.id });
  await until(async () => (await latestRun(busy))?.status === 'running', '数字员工没开始运行', 300_000);

  await go(page, `#/team/${space.id}/issues`);
  const main = page.getByRole('main');
  await press(main.getByRole('button', { name: /1 工作中/ }));
  const popover = page.getByRole('dialog', { name: '运行状态' });
  await press(popover.locator('section[aria-label="工作中"]').getByRole('button', { name: '只看这些', exact: true }));
  await page.keyboard.press('Escape');
  await page.locator(`[data-issue-id="${busy.id}"]`).waitFor();
  await page.locator(`[data-issue-id="${idle.id}"]`).waitFor({ state: 'detached' });
  await page.locator('[data-filter-chip="working"]').waitFor();

  const name = accName('view');
  await press(page.getByRole('button', { name: /^视图：/ }));
  await press(page.getByRole('menuitem', { name: '保存当前视图…', exact: true }));
  const dialog = page.getByRole('dialog', { name: '保存视图' });
  await dialog.getByRole('textbox', { name: '视图名称' }).fill(name);
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  await until(async () => page.url().includes('view='), '保存后地址没带上视图');

  await press(page.getByRole('button', { name: /^视图：/ }));
  await press(page.getByRole('menuitemradio', { name: '全部任务', exact: true }));
  await page.locator('[data-filter-chip="working"]').waitFor({ state: 'detached' });
  await page.locator(`[data-issue-id="${idle.id}"]`).waitFor();

  await press(page.getByRole('button', { name: /^视图：/ }));
  await press(page.getByRole('menuitemradio', { name, exact: true }));
  await page.locator('[data-filter-chip="working"]').waitFor();
  await page.locator(`[data-issue-id="${idle.id}"]`).waitFor({ state: 'detached' });
  await page.locator(`[data-issue-id="${busy.id}"]`).waitFor();

  const views = await api('GET', `/team/v1/spaces/${space.id}/issue-views`);
  const saved = views.find((v) => v.name === name);
  assert.equal(saved?.config?.filters?.working, true, `服务端视图没存「在工作」：${JSON.stringify(saved?.config)}`);
});

test(acc.case('D-2046', '保存的视图带「在工作」：打开时工具栏的「数字员工工作中」是按下的，关掉存回去后服务端没有这个筛选'), async () => {
  const space = await createSpace();
  const view = await api('POST', `/team/v1/spaces/${space.id}/issue-views`, {
    body: { name: accName('view'), config: { scope: 'issues', mode: 'list', filters: { working: true } } },
  });
  await go(page, `#/team/${space.id}/issues?view=${view.id}`);
  const toggle = page.getByRole('button', { name: /数字员工工作中 0/ });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true', '打开保存的视图后「在工作」没按下');
  await page.locator('[data-filter-chip="working"]').waitFor();

  await press(toggle);
  await until(async () => (await toggle.getAttribute('aria-pressed')) === 'false', '点了「在工作」没关掉');
  await press(page.getByRole('button', { name: '保存', exact: true }));
  await until(async () => {
    const saved = (await api('GET', `/team/v1/spaces/${space.id}/issue-views`)).find((v) => v.id === view.id);
    return saved && saved.config?.filters?.working === undefined;
  }, '服务端视图还带着「在工作」');
});

test(acc.case('D-2275', '任务详情顶栏只留「私聊」、在新窗口打开、更多操作；删除在「…」里，订阅按钮和订阅者头像在「动态」标题旁'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  const header = page.locator('header').filter({ has: page.getByRole('button', { name: '私聊', exact: true }) });
  await header.waitFor();
  for (const name of ['在新窗口打开', '更多操作']) {
    assert.equal(await header.getByRole('button', { name, exact: true }).count(), 1, `顶栏没有「${name}」`);
  }
  for (const name of ['删除任务', '取消订阅', '订阅', '订阅者']) {
    assert.equal(await header.getByRole('button', { name, exact: true }).count(), 0, `顶栏不该再有「${name}」`);
  }
  const activity = page.getByRole('region', { name: '动态', exact: true });
  await activity.getByRole('button', { name: '取消订阅', exact: true }).waitFor();
  await activity.getByRole('button', { name: '订阅者', exact: true }).waitFor();
  await press(header.getByRole('button', { name: '更多操作', exact: true }));
  await page.getByRole('menuitem', { name: '删除任务', exact: true }).waitFor();
  await page.keyboard.press('Escape');
});
