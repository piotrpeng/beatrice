// 完整共享信息流 D-1958..D-1961、D-2022（计划清单置顶胶囊）、D-2110（两个窗口同看一段聊天）。D-1962依清单用定向原生响应/Renderer测试，不能注入计划伪造E2E。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, deleteGitlabRepo, detach, gitlabEmployeeEnv, gitlabRepo, go, node, openTeamQuickChat, press, SSH_BASE, TEAM_MODEL, test, WEEKLY } from './desktop.mjs';

let page;
let browser;
let token;
const weekly = { skip: !WEEKLY && '每周档' };
const stream = (view = page) => view.locator('.msg-stream-items');
const input = (view = page) => view.getByRole('textbox', { name: '消息', exact: true });
const message = (text, view = page) => stream(view).locator('[data-message-client-id][data-role]').filter({ hasText: text }).last();
const floating = () => page.locator('[data-floating-chat="panel"], [data-floating-chat="drawer"]');
const scroller = (view = page) => view.locator('[data-scroll-container]').filter({ has: stream(view) }).last();

async function api(method, path, body) {
  const response = await fetch(`${CP_URL}/team/v1${path}`, { method, signal: AbortSignal.timeout(120_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const value = await response.json();
  assert.ok(response.ok && !value.error, `${method} ${path}: ${response.status} ${JSON.stringify(value).slice(0, 300)}`);
  return value.result;
}
async function until(read, matches, label, timeout = 60_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await read();
    if (matches(last)) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(`${label}: ${JSON.stringify(last).slice(0, 300)}`);
}
async function fixture(engine, kind, run) {
  const name = accName('fullstream');
  const space = await api('POST', '/spaces', { name, slug: name });
  let employee;
  let gitUrl;
  try {
    const { models } = await api('GET', `/spaces/${space.id}/models?engine=${engine}`);
    assert.ok(models.length);
    employee = await api('POST', `/spaces/${space.id}/employees`, {
      name: accName('fullstream-employee'), engine, model: models.find((model) => model.id === TEAM_MODEL)?.id ?? models[0].id, access: 'space',
      ...(kind === 'ssh' ? {} : { custom_env: gitlabEmployeeEnv() }),
    });
    const issue = await api('POST', `/spaces/${space.id}/issues`, {
      title: accName('fullstream-issue'), status: 'backlog', suppress_run: true,
      assignee_type: 'employee', assignee_id: employee.id,
    });
    const project = await api('POST', `/spaces/${space.id}/projects`, { title: accName('fullstream-project') });
    let resource;
    if (kind === 'ssh') {
      assert.ok(process.env.ACC_SSH_PASSWORD, 'SSH验收需要ACC_SSH_PASSWORD');
      const host = accName('fullstream-ssh');
      await api('POST', `/employees/${employee.id}/ssh-hosts`, {
        id: host, host: process.env.ACC_SSH_HOST ?? 'kwork-sshd-lab', port: Number(process.env.ACC_SSH_PORT ?? 22),
        user: process.env.ACC_SSH_USER ?? 'sshtest', auth: 'password', secret: process.env.ACC_SSH_PASSWORD,
      });
      resource = { kind: 'ssh', ref: { host_id: host, dir: process.env.ACC_SSH_DIR ?? SSH_BASE } };
    } else {
      gitUrl = await gitlabRepo('fullstream');
      resource = { kind: 'awb', ref: { source: 'git', git_url: gitUrl, ref: 'main' } };
    }
    await api('POST', `/projects/${project.id}/resources`, resource);
    // 从真实浮窗发首条消息，建立它的「上次对话」和公开任务引用，供停靠窗继续同一聊天。
    await go(page, `#/team/${space.id}/inbox`);
    await openTeamQuickChat(page);
    await input(floating()).waitFor();
    await press(floating().getByRole('button', { name: '添加', exact: true }));
    await press(page.getByRole('menuitem', { name: '项目上下文', exact: true }));
    await press(page.getByRole('listbox', { name: '项目上下文' }).getByRole('option', { name: project.title, exact: true }));
    const ready = accName('fullstream-ready');
    await input(floating()).fill(`[${issue.identifier} ${issue.title}](mention://issue/${issue.id})\n不要调用工具，只回复 ${ready}。`);
    await press(floating().getByRole('button', { name: '发送', exact: true }));
    await stream(floating()).getByText(ready, { exact: true }).waitFor({ timeout: 300_000 });
    const chats = await api('GET', `/spaces/${space.id}/chats`);
    const chat = chats.find((item) => item.employee_id === employee.id);
    assert.ok(chat);
    assert.equal(chat.project_id, project.id);
    assert.equal(chat.issue_id, issue.id);
    await idle(chat);
    await press(floating().getByRole('button', { name: '在对话页打开', exact: true }));
    await input().waitFor();
    await run({ engine, kind, space, employee, issue, project, chat, ready });
  } finally {
    const errors = [];
    for (const cleanup of [() => go(page, '#/cc-agent'), () => api('DELETE', `/spaces/${space.id}`), ...(employee ? [
      () => admin('admin_operator_node_data_cleanup', { name: employee.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] }),
      () => admin('admin_operator_delete', { name: employee.username }),
    ] : []), ...(gitUrl ? [() => deleteGitlabRepo(gitUrl)] : [])]) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, '共享信息流收尾失败');
  }
}
async function idle(chat) {
  await until(() => api('GET', `/chats/${chat.id}/pending`), (state) => !state.run_id && !state.queued.length, '等待聊天收尾', 300_000);
}
async function send(ctx, text, expected, view = page) {
  await input(view).fill(text);
  await press(view.getByRole('button', { name: '发送', exact: true }));
  await stream(view).getByText(expected, { exact: true }).waitFor({ timeout: 300_000 });
  await idle(ctx.chat);
}
async function openFloating(ctx) {
  await go(page, `#/team/${ctx.space.id}/inbox`);
  await openTeamQuickChat(page, ctx.chat.id);
  await input(floating()).waitFor();
  await stream(floating()).getByText(ctx.ready, { exact: true }).waitFor();
  return floating();
}
async function metadata(text, view = page) {
  const block = message(text, view);
  await block.hover();
  assert.equal(await block.getByRole('button', { name: '复制消息', exact: true }).count(), 1, '收尾操作栏必须唯一');
  const time = block.locator('time[datetime]');
  assert.equal(await time.count(), 1, '收尾消息缺时间');
  assert.ok(Number.isFinite(Date.parse(await time.getAttribute('datetime'))));
  const usage = block.locator('span').filter({ hasText: /^(?:[\d.,KkMm]+ tokens|价值 |[$¥€£])/ }).last();
  await usage.waitFor();
  await usage.hover();
  const tooltip = page.getByRole('tooltip').last();
  await tooltip.waitFor();
  assert.match(await tooltip.innerText(), /token|输入|输出/i, '用量明细没有真实token');
  assert.match(await tooltip.innerText(), /模型|model/i, '用量明细缺少实际模型');
  assert.match(await tooltip.innerText(), /耗时|用时|时长|duration/i, '用量明细缺少耗时');
  await page.mouse.move(1, 1);
}
async function menu(text) {
  await message(text).hover();
  await press(message(text).getByRole('button', { name: '更多消息操作', exact: true }));
}
before(async () => { ({ browser, page } = await app()); token = (await node()).token; });
after(async () => { await detach(); });

for (const engine of ['claude', 'codex']) for (const kind of ['awb', 'ssh']) {
  test(acc.case('D-1958', `共享消息正文、悬停操作与真实收尾元数据（Team ${engine}）`), weekly, async () => {
    await fixture(engine, kind, async (ctx) => {
      const second = accName('metadata-second');
      await send(ctx, `不要调用工具，只回复 ${second}。`, second);
      for (const text of [ctx.ready, second]) {
        assert.equal(await stream().getByText(text, { exact: true }).count(), 1);
        await metadata(text);
      }
      const finalId = await message(second).getAttribute('data-message-client-id');
      await page.reload();
      await stream().getByText(second, { exact: true }).waitFor();
      assert.equal(await message(second).getAttribute('data-message-client-id'), finalId);
      await metadata(second);
      const view = await openFloating(ctx);
      await stream(view).getByText(second, { exact: true }).waitFor();
      await metadata(second, view);
      const third = accName('metadata-floating');
      await send(ctx, `只回复 ${third}，不要工具。`, third, view);
      await press(view.getByRole('button', { name: '在对话页打开', exact: true }));
      await stream().getByText(third, { exact: true }).waitFor();
      assert.equal(await stream().getByText(third, { exact: true }).count(), 1);
      await go(page, `#/team/${ctx.space.id}/issues/${ctx.issue.id}`);
      await press(page.getByRole('button', { name: '私聊', exact: true }));
      const dock = page.getByRole('complementary', { name: '私聊', exact: true });
      await stream(dock).getByText(third, { exact: true }).waitFor();
      await metadata(third, dock);
      const fourth = accName('metadata-dock');
      await send(ctx, `不要调用工具，只回复 ${fourth}。`, fourth, dock);
      await press(dock.getByRole('button', { name: '在对话页打开', exact: true }));
      await stream().getByText(fourth, { exact: true }).waitFor();
      assert.equal(await stream().getByText(fourth, { exact: true }).count(), 1);
    });
  });

  test(acc.case('D-1959', `提问导航、上翻未读和回到最新回复（Team ${engine}）`), weekly, async () => {
    await fixture(engine, kind, async (ctx) => {
      const questions = [];
      for (let index = 0; index < 4; index++) {
        const answer = accName(`navigation-${index}`);
        const text = `只输出一段20行编号清单，每行是${answer}加编号；最后单独一段原样回复 ${answer}。不要调用工具。`;
        questions.push({ text, answer });
        await send(ctx, text, answer);
      }
      const rail = page.getByRole('navigation', { name: '提问导航', exact: true });
      await rail.waitFor();
      await press(rail.getByRole('button', { name: /跳转到第 2 条提问/ }));
      await message(questions[0].text).waitFor();
      assert.ok(await message(questions[0].text).isVisible(), '提问导航没定位对应问题');
      const top = await scroller().evaluate((element) => element.scrollTop);
      assert.ok(top < await scroller().evaluate((element) => element.scrollHeight - element.clientHeight - 40));
      const incoming = accName('incoming');
      // 公共消息入口模拟同一聊天另一视图发出消息，避免当前输入框发送自动跟随到底。
      await api('POST', `/chats/${ctx.chat.id}/messages`, { locale: 'zh-CN', content: `不要调用工具，只回复 ${incoming}。` });
      await idle(ctx.chat);
      const unread = page.getByRole('button', { name: /回到底部，查看 \d+ 条新消息/ });
      await unread.waitFor({ timeout: 300_000 });
      assert.ok(Math.abs((await scroller().evaluate((element) => element.scrollTop)) - top) < 100, '上翻期间新消息强制跳底');
      await press(unread);
      await stream().getByText(incoming, { exact: true }).waitFor();
      await unread.waitFor({ state: 'detached' });
      await scroller().evaluate((element) => { element.scrollTop = Math.max(0, element.scrollTop - element.clientHeight); });
      await press(page.getByRole('button', { name: '跳到底部', exact: true }));
      assert.ok(await stream().getByText(incoming, { exact: true }).isVisible());
      await scroller().evaluate((element) => { element.scrollTop = 0; });
      const saved = await scroller().evaluate((element) => element.scrollTop);
      await go(page, `#/team/${ctx.space.id}/inbox`);
      await go(page, `#/team/${ctx.space.id}/chat?session=${ctx.chat.id}`);
      await until(() => scroller().evaluate((element) => element.scrollTop), (value) => Math.abs(value - saved) < 100, '切回聊天没有保留阅读位置');
    });
  });

  test(acc.case('D-1960', `选择引用与消息链接只定位当前Team聊天（${engine}）`), weekly, async () => {
    await fixture(engine, kind, async (ctx) => {
      const text = accName('quote-source');
      await send(ctx, `只回复 ${text}，不要工具。`, text);
      const sourceId = await message(text).getAttribute('data-message-client-id');
      const body = stream().getByText(text, { exact: true });
      // DOM选择等同用户拖选正文；不写任何产品store或原生anchor。
      await body.evaluate((element) => {
        const range = document.createRange(); range.selectNodeContents(element);
        const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
        element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
      await press(page.getByRole('button', { name: '添加到当前任务', exact: true }).last());
      assert.ok((await input().innerText()).includes(text), '选中正文没有进入当前草稿');
      await menu(text);
      await press(page.getByRole('menuitem', { name: '添加到当前任务', exact: true }));
      const expectedLink = `kwork://team/${ctx.space.id}/chat/${ctx.chat.id}?message=${encodeURIComponent(sourceId)}`;
      assert.ok((await input().innerText()).includes(expectedLink), '消息菜单没有添加原消息链接');
      await menu(text);
      await press(page.getByRole('menuitem', { name: '复制当前消息链接', exact: true }));
      const link = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(link, expectedLink);
      const quoted = accName('quote-accepted');
      await input().fill(`${await input().innerText()}\n只回复 ${quoted}，不要工具。`);
      await press(page.getByRole('button', { name: '发送', exact: true }));
      await stream().getByText(quoted, { exact: true }).waitFor({ timeout: 300_000 });
      await idle(ctx.chat);
      const other = await api('POST', `/spaces/${ctx.space.id}/chats`, { employee_id: ctx.employee.id, title: accName('other-quote') });
      await go(page, `#/team/${ctx.space.id}/chat?session=${other.id}`);
      await input().waitFor();
      assert.equal((await input().innerText()).trim(), '', '引用污染另一聊天草稿');
      const destination = accName('link-destination');
      await send({ ...ctx, chat: other }, `${link}\n不要调用工具，只回复 ${destination}。`, destination);
      for (let attempt = 0; attempt < 2; attempt++) {
        await go(page, `#/team/${ctx.space.id}/chat?session=${other.id}`);
        if (attempt) await page.reload();
        const renderedLink = stream().locator('a').filter({ hasText: link });
        await renderedLink.waitFor();
        assert.equal(await renderedLink.getAttribute('href'), link);
        await press(renderedLink);
        await until(() => new URL(page.url()).hash,
          (hash) => hash.includes(`session=${ctx.chat.id}`) && hash.includes(`message=${encodeURIComponent(sourceId)}`),
          '真实消息链接没有定位源聊天');
        await message(text).waitFor();
        assert.equal(await message(text).getAttribute('data-message-client-id'), sourceId);
        assert.ok(await message(text).isVisible());
        assert.match(await message(text).getAttribute('class'), /search-match-bg/, '消息链接没有高亮目标');
      }
    });
  });

  test(acc.case('D-1961', `共享多消息选择和复制图片，退出恢复输入（${engine}）`), weekly, async () => {
    await fixture(engine, kind, async (ctx) => {
      const text = `${accName('share-source')}-${'W'.repeat(80)}`;
      await send(ctx, `只回复 ${text}，不要工具。`, text);
      async function copySelection() {
        await page.evaluate(() => navigator.clipboard.writeText(''));
        await press(page.getByRole('button', { name: '复制为图片', exact: true }));
        await page.getByText('分享对话', { exact: true }).waitFor({ state: 'detached' });
        const image = await page.evaluate(async () => {
          const items = await navigator.clipboard.read();
          for (const item of items) if (item.types.includes('image/png')) {
            const blob = await item.getType('image/png');
            const bitmap = await createImageBitmap(blob);
            const canvas = document.createElement('canvas');
            canvas.width = bitmap.width; canvas.height = bitmap.height;
            const context = canvas.getContext('2d');
            context.drawImage(bitmap, 0, 0);
            const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
            let edges = 0;
            for (let offset = 4; offset < pixels.length; offset += 4) {
              if (Math.abs(pixels[offset] - pixels[offset - 4])
                + Math.abs(pixels[offset + 1] - pixels[offset - 3])
                + Math.abs(pixels[offset + 2] - pixels[offset - 2]) > 80) edges++;
            }
            const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', pixels))]
              .map((value) => value.toString(16).padStart(2, '0')).join('');
            const result = { size: blob.size, width: bitmap.width, height: bitmap.height, edges, digest };
            bitmap.close();
            return result;
          }
          return null;
        });
        assert.ok(image && image.size > 100 && image.width > 0 && image.height > 0 && image.edges > 100,
          '剪贴板没有包含可见内容的真实PNG');
        return image;
      }
      await message(text).hover();
      await press(message(text).getByRole('button', { name: '分享为图片', exact: true }));
      await page.getByText('分享对话', { exact: true }).waitFor();
      const singleBoxes = stream().getByRole('checkbox', { name: '选择这条消息', exact: true });
      assert.equal(await singleBoxes.evaluateAll((elements) => elements.filter((element) => element.getAttribute('aria-checked') === 'true').length), 1);
      const single = await copySelection();
      await message(text).hover();
      await press(message(text).getByRole('button', { name: '分享为图片', exact: true }));
      await page.getByText('分享对话', { exact: true }).waitFor();
      const boxes = stream().getByRole('checkbox', { name: '选择这条消息', exact: true });
      assert.ok(await boxes.count() >= 4, '已渲染的两轮消息没有共享选择框');
      const selectAll = page.getByRole('checkbox', { name: '全选', exact: true });
      await press(selectAll);
      assert.equal(await selectAll.getAttribute('aria-checked'), 'true');
      assert.ok((await boxes.evaluateAll((elements) => elements.every((element) => element.getAttribute('aria-checked') === 'true'))));
      await scroller().evaluate((element) => { element.scrollTop = 0; });
      await scroller().evaluate((element) => { element.scrollTop = element.scrollHeight; });
      assert.ok((await boxes.evaluateAll((elements) => elements.every((element) => element.getAttribute('aria-checked') === 'true'))), '滚动丢失选择');
      const all = await copySelection();
      assert.equal(all.width, single.width, '相同分享宽度不应随选择改变');
      assert.ok(all.height > single.height, '全选图片必须包含比单条更多的消息内容');
      assert.notEqual(all.digest, single.digest, '不同消息选择导出了相同像素');
      assert.ok(all.edges > single.edges, '全选图片没有增加正文像素');
      await page.getByText('分享对话', { exact: true }).waitFor({ state: 'detached' });
      await selectAll.waitFor({ state: 'detached' });
      assert.equal(await stream().getByRole('checkbox', { name: '选择这条消息', exact: true }).count(), 0);
      await input().waitFor();
      assert.ok(await input().isEditable());
      const view = await openFloating(ctx);
      assert.equal(await stream(view).getByRole('checkbox', { name: '选择这条消息', exact: true }).count(), 0, '分享状态泄漏到浮窗');
    });
  });

  test(acc.case('D-2022', `计划清单滚出视野后输入框上方接力显示，跑完收起（Team ${engine}）`), weekly, async () => {
    await fixture(engine, kind, async (ctx) => {
      const steps = [1, 2, 3].map((index) => accName(`plan-step-${index}`));
      const done = accName('plan-done');
      const tool = engine === 'codex' ? 'update_plan' : 'TodoWrite';
      await input().fill(`先用 ${tool} 工具建一个三步计划，三步依次叫 ${steps.join('、')}，把第一步标成进行中。` +
        `然后直接输出 150 行编号清单（每行一个数字），不要调用其他工具。最后把三步都标成已完成，单独一段原样回复 ${done}。`);
      await press(page.getByRole('button', { name: '发送', exact: true }));
      const pinned = page.locator('[data-pinned-plan]');
      // 流内计划卡被长清单顶出视野后，胶囊在输入框上方接力。
      await pinned.waitFor({ timeout: 300_000 });
      await pinned.locator('[data-plan-pill-anchor]').hover();
      const flyout = page.locator('[data-plan-flyout-positioner]');
      await flyout.getByText(steps[0]).waitFor();
      assert.ok(await flyout.getByText(steps[2]).count(), '浮层缺少完整计划清单');
      await page.mouse.move(1, 1);
      await stream().getByText(done, { exact: true }).waitFor({ timeout: 300_000 });
      await idle(ctx.chat);
      await pinned.waitFor({ state: 'detached' });
      assert.ok(await stream().locator('[data-inline-plan-card]').filter({ hasText: steps[0] }).count(), '计划卡没有留在对话里');
      await page.reload();
      await stream().getByText(done, { exact: true }).waitFor();
      assert.equal(await pinned.count(), 0, '跑完的计划重载后又冒出胶囊');
    });
  });
}

// 两个 Electron 窗口同看一段聊天：主窗口在对话页，任务弹出窗口开着「私聊」。主进程的回放快照按聊天共用，
// 先追上的窗口不能让另一个窗口拿到「没变化」而漏掉新回复。只跑 AWB：这是桌面主进程的回放，和 SSH 无关。
for (const engine of ['claude', 'codex']) {
  test(acc.case('D-2110', `两个窗口同看一段 Team 聊天，两边都收到对方发的回复（${engine}）`), weekly, async () => {
    await fixture(engine, 'awb', async (ctx) => {
      const chatHash = await page.evaluate(() => location.hash);
      await go(page, `#/team/${ctx.space.id}/issues/${ctx.issue.id}`);
      await press(page.getByRole('button', { name: '在新窗口打开', exact: true }));
      const popupOf = () => browser.contexts().flatMap((c) => c.pages())
        .find((p) => !p.isClosed() && p.url().includes('teamIssueWindow=1') && p.url().includes(ctx.issue.id)) ?? null;
      const popup = await until(async () => popupOf(), (p) => p !== null, '点「在新窗口打开」后没有出现任务窗口');
      try {
        popup.setDefaultTimeout(60_000);
        await press(popup.getByRole('button', { name: '私聊', exact: true }));
        const dock = popup.getByRole('complementary', { name: '私聊', exact: true });
        await stream(dock).getByText(ctx.ready, { exact: true }).waitFor();
        await go(page, chatHash);
        await stream().getByText(ctx.ready, { exact: true }).waitFor();
        for (const [from, other, label] of [[page, dock, 'main'], [dock, page, 'popup']]) {
          const reply = accName(`two-windows-${label}`);
          await send(ctx, `不要调用工具，只回复 ${reply}。`, reply, from);
          await stream(other).getByText(reply, { exact: true }).waitFor({ timeout: 30_000 });
          assert.equal(await stream(other).getByText(reply, { exact: true }).count(), 1, `另一个窗口里 ${reply} 不是恰好一条`);
          assert.equal(await stream(from).getByText(reply, { exact: true }).count(), 1, `发送窗口里 ${reply} 不是恰好一条`);
        }
      } finally {
        await popup.close();
      }
    });
  });
}
