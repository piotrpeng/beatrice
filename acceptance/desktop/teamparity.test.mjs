// 只经真实 UI / 对外 HTTP 验证；不导入产品代码，不注入原生 anchor 或 renderer store。
import assert from 'node:assert/strict';
import {
  acc, accName, admin, after, app, before, chooseEngine, chooseModel, CP_URL,
  deleteGitlabRepo, deleteSession, detach, ensureFixtureProject, ensureFixtureSshProject, gitlabEmployeeEnv, gitlabRepo, go, node,
  openNewDraftForProject, openRightTab, press, sendChatMessage, SSH_BASE,
  TEAM_MODEL, test, waitSessionIdle, WEEKLY,
} from './desktop.mjs';

let page;
let token;
let operator;
const weekly = { skip: !WEEKLY && '每周档' };
const cleanup = [];
const stream = () => page.locator('.msg-stream-items');
const input = () => page.getByRole('textbox', { name: '消息', exact: true });
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function api(method, path, body) {
  const response = await fetch(`${CP_URL}${path}`, {
    method, signal: AbortSignal.timeout(120_000),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json();
  assert.ok(response.ok && !json.error, `${method} ${path}: ${response.status}`);
  return json.result;
}

async function until(read, matches, label, timeout = 60_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (matches(value)) return value;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
}

const history = (chat) => api('GET', `/team/v1/chats/${chat.id}/events?after_seq=0&limit=2000`);

async function teamFixture(engine, kind) {
  const name = accName('parity-space');
  const space = await api('POST', '/team/v1/spaces', { name, slug: name });
  let employee;
  cleanup.push(async () => {
    const errors = [];
    for (const action of [
      () => api('DELETE', `/team/v1/spaces/${space.id}`),
      ...(employee ? [
        () => admin('admin_operator_node_data_cleanup', { name: employee.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] }),
        () => admin('admin_operator_delete', { name: employee.username }),
      ] : []),
    ]) {
      try { await action(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Team parity 数据未清理干净');
  });
  const { models } = await api('GET', `/team/v1/spaces/${space.id}/models?engine=${engine}`);
  assert.ok(models.length, `${engine} 没有模型`);
  employee = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    name: accName('parity-employee'), engine, model: models.find((m) => m.id === TEAM_MODEL)?.id ?? models[0].id, access: 'space',
    ...(kind === 'ssh' ? {} : { custom_env: gitlabEmployeeEnv() }),
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { title: accName('parity-project') });
  let resource;
  if (kind === 'ssh') {
    assert.ok(process.env.ACC_SSH_PASSWORD, 'SSH 用例需要环境变量 ACC_SSH_PASSWORD');
    const hostId = accName('parity-ssh');
    await api('POST', `/team/v1/employees/${employee.id}/ssh-hosts`, {
      id: hostId, host: process.env.ACC_SSH_HOST ?? 'kwork-sshd-lab',
      port: Number(process.env.ACC_SSH_PORT ?? 22), user: process.env.ACC_SSH_USER ?? 'sshtest',
      auth: 'password', secret: process.env.ACC_SSH_PASSWORD,
    });
    resource = { kind: 'ssh', ref: { host_id: hostId, dir: process.env.ACC_SSH_DIR ?? (process.env.ACC_SSH_USER ? `/home/${process.env.ACC_SSH_USER}` : SSH_BASE) } };
  } else {
    const gitUrl = await gitlabRepo('parity');
    cleanup.push(() => deleteGitlabRepo(gitUrl));
    resource = { kind: 'awb', ref: { source: 'git', git_url: gitUrl, ref: 'main' } };
  }
  await api('POST', `/team/v1/projects/${project.id}/resources`, resource);
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, {
    employee_id: employee.id, project_id: project.id, title: accName('parity-chat'),
  });
  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  await input().waitFor();
  return { mode: 'Team', engine, kind, space, employee, chat };
}

async function fixture(mode, engine, kind) {
  if (mode === 'Team') return teamFixture(engine, kind);
  const project = kind === 'awb' ? await ensureFixtureProject(page) : await ensureFixtureSshProject(page);
  await openNewDraftForProject(page, project, kind === 'ssh' ? { worktree: null } : {});
  await chooseEngine(page, engine === 'claude' ? 'Claude' : 'Codex');
  await chooseModel(page, process.env.ACC_PARITY_MODEL ?? (engine === 'claude' ? TEAM_MODEL : 'glm-5.3-flash'));
  return { mode, engine, kind, project, id: null, paths: [] };
}

async function send(ctx, text, answer) {
  if (ctx.mode === 'Team') {
    await input().fill(text);
    await press(page.getByRole('button', { name: '发送', exact: true }));
  } else {
    await sendChatMessage(page, text);
    if (!ctx.id) {
      await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash));
      ctx.id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
      cleanup.push(async () => {
        await go(page, `#/cc-agent/${ctx.id}`);
        if (ctx.paths.length) {
          const done = accName('parity-cleaned');
          const paths = ctx.paths.map((p) => `'${p}'`).join(' ');
          const locations = [];
          const listed = await operator.must('workspace_list');
          for (const workspace of listed.workspaces ?? listed) {
            const tree = await operator.must('fs_tree', { workspace: workspace.name, path: '' });
            assert.equal(tree.truncated, false, '清理前公共文件清单被截断，不能确认路径');
            for (const item of tree.items) if (ctx.paths.includes(item.name)) {
              locations.push({ workspace: workspace.name, path: item.relPath, name: item.name });
            }
          }
          for (const path of ctx.paths) assert.ok(locations.some((item) => item.name === path), `清理前未找到实际文件 ${path}`);
          await send(ctx, `在 Server 当前工作目录执行 rm -rf -- ${paths}，再执行 test 确认这些路径均不存在；成功后只回复 ${done}。不要操作 SSH 靶机。`, done);
          for (const location of locations) {
            const parent = location.path.includes('/') ? location.path.slice(0, location.path.lastIndexOf('/')) : '';
            const result = await operator.must('fs_list', { workspace: location.workspace, path: parent });
            assert.ok(!result.entries.some((entry) => entry.name === location.name), `清理后仍存在 ${location.path}`);
          }
        }
        await deleteSession(page, ctx.id);
      });
    }
  }
  await stream().getByText(answer, { exact: true }).waitFor({ timeout: 300_000 });
  await idle(ctx);
}

async function idle(ctx) {
  if (ctx.mode === 'Solo') return waitSessionIdle(page, ctx.id);
  await until(() => api('GET', `/team/v1/chats/${ctx.chat.id}/pending`), (s) => !s.run_id && !s.queued.length, 'Team 未结束', 300_000);
  const { events } = await history(ctx.chat);
  const finishes = events.filter((e) => e.event.type === 'team_run_finished');
  assert.equal(finishes.at(-1)?.event.status, 'completed', 'Team 最后一轮未成功完成');
}

function messageBlock(text, button) {
  return stream().getByText(text, { exact: true }).first()
    .locator(`xpath=ancestor::div[.//button[@aria-label="${button}"]][1]`);
}

async function edit(ctx, oldText, newText, answer) {
  await stream().getByText(oldText, { exact: true }).hover();
  const block = messageBlock(oldText, '编辑');
  await press(block.getByRole('button', { name: '编辑', exact: true }));
  const box = stream().locator('textarea').first();
  await box.fill(newText);
  await press(stream().getByRole('button', { name: '发送', exact: true }).first());
  await stream().getByText(answer, { exact: true }).waitFor({ timeout: 300_000 });
  await idle(ctx);
}

async function reload(ctx) {
  await page.reload();
  if (ctx.mode === 'Team') await input().waitFor();
  else await stream().waitFor();
}

const card = (filename) => stream().locator('section[data-render-item-key]').filter({ hasText: filename });

async function seed(ctx) {
  const dir = accName('parity-files');
  const filename = `${dir}/acc-value.txt`;
  const before = `${accName('baseline')}\n`;
  const after = `${accName('changed')}\n`;
  const ready = accName('seeded');
  if (ctx.mode === 'Solo') ctx.paths.push(dir);
  // Git 必须在引擎 cwd，不能在子仓库建好后误声称 cwd 的快照捕获到了它。
  await send(ctx, `在 Server 引擎当前工作目录（不要使用 SSH 靶机）创建 ${filename}，字节为 UTF-8 ${JSON.stringify(before)}。当前目录若无 Git 则 git init；仅 git add 这个文件并用 git -c user.name=acc -c user.email=acc@example.com commit -m acc-parity-base 提交基线，不提交其它文件。不要切换分支或改已有 Git 配置。成功后只回复 ${ready}。`, ready);
  return { dir, filename, before, after };
}

async function modify(ctx, data) {
  const done = accName('modified');
  const matching = card(data.filename.split('/').at(-1));
  data.previousCardCount = await matching.count();
  await send(ctx, `只修改 Server 当前目录下 ${data.filename}，完整内容替换为 UTF-8 ${JSON.stringify(data.after)}，不要提交 Git。${ctx.engine === 'claude' ? '使用 Edit 工具' : '使用 apply_patch 工具'}完成。只回复 ${done}，不要附 diff 或 Markdown。`, done);
  await until(() => matching.count(), (count) => count === data.previousCardCount + 1, '修改轮应恰好新增一张整轮卡');
  await matching.last().waitFor();
  return done;
}

async function review(ctx, data) {
  const matching = card(data.filename.split('/').at(-1));
  assert.equal(await matching.count(), data.previousCardCount + 1, '整轮改动卡数量不匹配');
  const selected = matching.last();
  await press(selected.getByRole('button', { name: '审查', exact: true }));
  if (ctx.mode === 'Solo') await openRightTab(page, '审查');
  const panel = ctx.mode === 'Team' ? page.getByRole('dialog', { name: '审查', exact: true }) : page.locator('[data-panel-drag-root="right-tabs"]');
  await panel.getByText(data.before.trim(), { exact: false }).first().waitFor();
  await panel.getByText(data.after.trim(), { exact: false }).first().waitFor();
  if (ctx.mode === 'Team') await press(panel.getByRole('button', { name: '移除', exact: true }));
}

function selectedTurn(ctx, snapshot, text) {
  const rows = snapshot.events;
  const matches = rows.filter((row) => {
    if (row.direction !== 'inbound' || row.engine !== ctx.engine) return false;
    const event = row.event;
    if (ctx.engine === 'claude') return event.type === 'assistant' && !event.parent_tool_use_id
      && event.message?.content?.some((block) => block.type === 'text' && block.text === text);
    const { item } = event.params ?? {};
    return event.method === 'item/completed' && item?.type === 'agentMessage' && item.text === text;
  });
  assert.equal(matches.length, 1, '所选助手正文必须唯一对应公共原始消息');
  const selected = matches[0];
  const user = rows.findLast((row) => row.run_id === selected.run_id && row.seq < selected.seq
    && row.direction === 'outbound' && row.event.type === 'user' && !row.event.parent_tool_use_id);
  const identity = ctx.engine === 'claude' ? selected.event.uuid : selected.event.params.item.id;
  const nativeTurnId = ctx.engine === 'claude' ? user?.event.uuid : selected.event.params.turnId;
  assert.ok(identity && nativeTurnId && selected.run_id, '所选助手缺少原生消息或轮身份');
  const state = rows.findLast((row) => row.run_id === selected.run_id
    && row.event.type === 'team_turn_change_state' && row.event.native_turn_id === nativeTurnId);
  assert.ok(state, '所选助手轮缺少持久化改动状态');
  assert.equal(state.event.is_reversible, true, '普通文本改动必须可逆');
  assert.equal(state.event.workspace_state, 'applied');
  return { runId: selected.run_id, identity, nativeTurnId };
}

async function workspaceAccess(ctx, chat, runId) {
  assert.ok(runId, '必须指定所选消息对应的运行');
  const run = await api('GET', `/team/v1/runs/${runId}`);
  assert.equal(run.chat_id, chat.id, '工位运行必须属于实际目标聊天');
  const access = await api('POST', `/team/v1/employees/${ctx.employee.id}/workspace-access`, { run_id: runId });
  assert.ok(access.focus?.workspace && typeof access.focus.path === 'string', '工位票没有运行 cwd 的 focus');
  return access;
}

async function fileBytes(ctx, chat, runId, path) {
  const access = await workspaceAccess(ctx, chat, runId);
  const relativePath = [access.focus.path, path].filter((part) => part && part !== '.').join('/');
  const query = new URLSearchParams({ workspace: access.focus.workspace, path: relativePath });
  const response = await fetch(`${access.node.url.replace(/\/$/, '')}/fs/download?${query}`, {
    headers: { Authorization: `Bearer ${access.token}` }, signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200, '公共只读下载失败');
  return Buffer.from(await response.arrayBuffer());
}

before(async () => {
  ({ page } = await app());
  operator = await node();
  token = operator.token;
});
after(async () => {
  const errors = [];
  for (const fn of cleanup.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try { if (page) await go(page, '#/cc-agent'); } catch (error) { errors.push(error); }
  finally { await detach(); }
  if (errors.length) throw new AggregateError(errors, 'Team parity 验收收尾失败');
});

for (const engine of ['claude', 'codex']) for (const kind of ['awb', 'ssh']) {
  for (const mode of ['Solo', 'Team']) {
    const matrix = `${mode} · ${engine} · ${kind}`;
    if (mode === 'Solo') test(acc.case('D-1958', `Solo 参照消息操作和真实收尾元数据（${matrix}）`), weekly, async () => {
      const ctx = await fixture(mode, engine, kind);
      for (let index = 0; index < 2; index++) {
        const answer = accName('solo-metadata');
        await send(ctx, `不要调用工具，只回复 ${answer}。`, answer);
        const block = messageBlock(answer, '复制消息');
        await stream().getByText(answer, { exact: true }).hover();
        assert.equal(await block.getByRole('button', { name: '复制消息', exact: true }).count(), 1);
        assert.equal(await block.locator('time[datetime]').count(), 1);
        const usage = block.locator('span').filter({ hasText: /^(?:[\d.,KkMm]+ tokens|价值 |[$¥€£])/ }).last();
        await usage.hover();
        const tooltip = page.getByRole('tooltip').last();
        await tooltip.waitFor();
        assert.match(await tooltip.innerText(), /模型|model/i);
        assert.match(await tooltip.innerText(), /token|输入|输出/i);
        assert.match(await tooltip.innerText(), /耗时|用时|时长|duration/i);
        await page.mouse.move(1, 1);
        await reload(ctx);
        await stream().getByText(answer, { exact: true }).waitFor();
        assert.equal(await stream().getByText(answer, { exact: true }).count(), 1);
      }
    });
    test(acc.case('D-1952', `用户编辑在 before 边界重建上下文、两个暗号反证（${matrix}）`), weekly, async () => {
      const ctx = await fixture(mode, engine, kind);
      const keep = accName('retained');
      const removed = accName('removed');
      const ack = accName('old-answer');
      const first = `记住第一暗号 ${keep}。只回复 ${keep}，不要工具。`;
      const second = `记住第二暗号 ${removed}。只回复 ${ack}，不要工具。`;
      await send(ctx, first, keep);
      await send(ctx, second, ack);
      const replacement = '第一暗号和第二暗号分别是什么？不知道的填 UNKNOWN，只按 第一暗号|第二暗号 回复，不要工具和解释。';
      const expected = `${keep}|UNKNOWN`;
      await edit(ctx, second, replacement, expected);
      assert.equal(await stream().getByText(second, { exact: true }).count(), 0);
      assert.equal(await stream().getByText(ack, { exact: true }).count(), 0);
      assert.equal(await stream().getByText(first, { exact: true }).count(), 1);
      assert.ok(!(await stream().innerText()).includes(removed), '旧轮暗号仍然可见');
      await reload(ctx);
      await stream().getByText(expected, { exact: true }).waitFor();
      assert.equal(await stream().getByText(expected, { exact: true }).count(), 1);
      assert.equal(await stream().getByText(first, { exact: true }).count(), 1);
      assert.equal(await stream().getByText(second, { exact: true }).count(), 0);
    });

    test(acc.case('D-1953', `原生读取图片工具预览和冷重放唯一（${matrix}）`), weekly, async () => {
      const ctx = await fixture(mode, engine, kind);
      const filename = `${accName('parity-image')}.png`;
      if (mode === 'Solo') ctx.paths.push(filename);
      const done = accName('image-read');
      await send(ctx, `在 Server 当前工作目录创建 ${filename}，base64 字节是 ${PNG}。然后必须使用 ${engine === 'claude' ? 'Read' : 'view_image'} 原生工具读取这个 PNG。不要用 cat、用户附件、Markdown 或外部 URL 代替读取。读完只回复 ${done}。`, done);
      async function preview() {
        // 只打开真实工作组和工具行，不把任何聊天图片当作工具图。
        for (let i = 0; i < 12; i++) {
          const closed = stream().locator('button[aria-expanded="false"]:not([data-message-client-id] button)').first();
          if (!await closed.count()) break;
          await press(closed);
        }
        const toolButtons = stream().locator('[data-message-client-id] > button').filter({ hasText: filename })
          .filter({ hasText: engine === 'claude' ? /读取|Read/i : /图片|image|读取|查看/i });
        assert.equal(await toolButtons.count(), 1, '原生图片读取行必须唯一');
        await press(toolButtons);
        const overlay = page.locator('div[style*="z-index: 9999"]').filter({ has: page.locator('img') });
        await overlay.waitFor();
        const images = overlay.locator('img');
        await until(() => images.evaluateAll((nodes) => nodes.map((img) => img.complete && img.naturalWidth > 0)),
          (states) => states.length === 1 && states[0], '工具预览必须恰好一张解码成功的真图');
        await page.keyboard.press('Escape');
        await overlay.waitFor({ state: 'detached' });
      }
      await preview();
      await reload(ctx);
      await stream().getByText(done, { exact: true }).waitFor();
      await preview();
      assert.equal(await stream().getByText(done, { exact: true }).count(), 1);
    });

    test(acc.case('D-1954', `整轮改动卡唯一、原审查展示真实 diff、重载保持（${matrix}）`), weekly, async () => {
      const ctx = await fixture(mode, engine, kind);
      const data = await seed(ctx);
      await modify(ctx, data);
      await review(ctx, data);
      await reload(ctx);
      await card(data.filename.split('/').at(-1)).last().waitFor();
      await review(ctx, data);
    });
  }

  test(acc.case('D-1955', `助手 fork 继承历史，消息回退恢复真实文件字节（Team · ${engine} · ${kind}）`), weekly, async () => {
    const ctx = await teamFixture(engine, kind);
    const data = await seed(ctx);
    const baselineReply = accName('baseline-anchor');
    await send(ctx, `不要修改文件或调用工具，只回复 ${baselineReply}。`, baselineReply);
    const changedReply = await modify(ctx, data);
    const sourceHistory = await history(ctx.chat);
    const sourceTurn = selectedTurn(ctx, sourceHistory, changedReply);
    const sourceRun = sourceTurn.runId;
    assert.deepEqual(await fileBytes(ctx, ctx.chat, sourceRun, data.filename), Buffer.from(data.after));
    const sourceFocus = (await workspaceAccess(ctx, ctx.chat, sourceRun)).focus;
    assert.ok(sourceFocus?.workspace);
    await stream().getByText(changedReply, { exact: true }).hover();
    await press(messageBlock(changedReply, '开启一个新任务').getByRole('button', { name: '开启一个新任务', exact: true }));
    await until(() => page.url(), (url) => new URL(url).hash.includes('session=') && !url.includes(`session=${ctx.chat.id}`), '分叉没有切到新聊天');
    const target = { id: new URLSearchParams(page.url().split('?')[1]).get('session') };
    assert.ok(target.id);
    const targetRows = await history(target);
    const targetTurn = selectedTurn(ctx, targetRows, changedReply);
    assert.equal(targetTurn.identity, sourceTurn.identity, '分支必须继承选定原生助手消息');
    assert.equal(targetTurn.nativeTurnId, sourceTurn.nativeTurnId, '分支必须继承选定原生轮');
    const targetRun = targetTurn.runId;
    assert.notEqual(targetRun, sourceRun, '分支必须拥有克隆运行');
    const targetFocus = (await workspaceAccess(ctx, target, targetRun)).focus;
    assert.ok(targetFocus?.workspace);
    assert.notDeepEqual(targetFocus, sourceFocus, '分支必须定位独立cwd');
    await stream().getByText(baselineReply, { exact: true }).waitFor();
    await stream().getByText(changedReply, { exact: true }).waitFor();
    assert.equal(await card(data.filename.split('/').at(-1)).count(), data.previousCardCount + 1, '继承卡缺失或重复');
    const inheritedCard = card(data.filename.split('/').at(-1)).last();
    assert.deepEqual(await fileBytes(ctx, target, targetRun, data.filename), Buffer.from(data.after));
    await press(inheritedCard.getByRole('button', { name: '撤销本条消息的改动', exact: true }));
    await until(() => fileBytes(ctx, target, targetRun, data.filename), (bytes) => bytes.equals(Buffer.from(data.before)), '继承文本撤销未恢复基线字节');
    assert.deepEqual(await fileBytes(ctx, ctx.chat, sourceRun, data.filename), Buffer.from(data.after), '目标撤销污染源文件');
    assert.deepEqual(await history(ctx.chat), sourceHistory, '目标撤销修改源历史');
    const reapply = inheritedCard.getByRole('button', { name: '重新应用本条消息的改动', exact: true });
    await reapply.waitFor();
    await press(reapply);
    await until(() => fileBytes(ctx, target, targetRun, data.filename), (bytes) => bytes.equals(Buffer.from(data.after)), '继承文本重新应用未恢复修改字节');
    assert.deepEqual(await fileBytes(ctx, ctx.chat, sourceRun, data.filename), Buffer.from(data.after), '目标重新应用污染源文件');
    assert.deepEqual(await history(ctx.chat), sourceHistory, '目标重新应用修改源历史');
    await stream().getByText(baselineReply, { exact: true }).hover();
    await press(messageBlock(baselineReply, '更多消息操作').getByRole('button', { name: '更多消息操作', exact: true }));
    await press(page.getByRole('menuitem', { name: '回到此处', exact: true }));
    await press(page.getByRole('alertdialog').getByRole('button', { name: '回到此处', exact: true }));
    await until(() => fileBytes(ctx, target, targetRun, data.filename), (bytes) => bytes.equals(Buffer.from(data.before)), '继承消息回退未恢复基线字节');
    await stream().getByText(changedReply, { exact: true }).waitFor({ state: 'detached' });
    await reload({ ...ctx, chat: target });
    await stream().getByText(baselineReply, { exact: true }).waitFor();
    assert.deepEqual(await fileBytes(ctx, target, targetRun, data.filename), Buffer.from(data.before));
    assert.deepEqual(await fileBytes(ctx, ctx.chat, sourceRun, data.filename), Buffer.from(data.after), '目标回退污染源文件');
    assert.deepEqual(await history(ctx.chat), sourceHistory, '分支操作修改了源历史');
  });
}
