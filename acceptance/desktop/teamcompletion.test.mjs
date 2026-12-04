// Team 增量、文本文件和整轮撤销验收；只用真实 UI 与公共 HTTP。
import assert from 'node:assert/strict';
import {
  acc, accName, admin, after, app, before, CP_URL, deleteGitlabRepo, detach, gitlabEmployeeEnv, gitlabRepo, go, node, press,
  SSH_BASE, TEAM_MODEL, test, WEEKLY,
} from './desktop.mjs';

let page;
let token;
const weekly = { skip: !WEEKLY && '每周档' };
const stream = (view = page) => view.locator('.msg-stream-items');
const composer = (view = page) => view.getByRole('textbox', { name: '消息', exact: true });
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function api(method, path, body) {
  const response = await fetch(`${CP_URL}/team/v1${path}`, {
    method, signal: AbortSignal.timeout(120_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json();
  assert.ok(response.ok && !json.error, `${method} ${path}: ${response.status} ${JSON.stringify(json).slice(0, 500)}`);
  return json.result;
}
async function until(read, matches, label, timeout = 60_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await read();
    if (matches(last)) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(`${label}: ${JSON.stringify(last).slice(0, 700)}`);
}
async function history(chat) {
  const events = [];
  let cursor = 0;
  for (let i = 0; i < 1000; i++) {
    const result = await api('GET', `/chats/${chat.id}/events?after_seq=${cursor}&limit=200`);
    events.push(...result.events);
    if (result.next_cursor === result.high_watermark) return { ...result, events };
    assert.ok(result.next_cursor > cursor, '历史分页没有向前推进');
    cursor = result.next_cursor;
  }
  assert.fail('聊天历史分页超限');
}
async function fixture(engine, kind, run) {
  const name = accName('completion');
  const space = await api('POST', '/spaces', { name, slug: name });
  let employee;
  let gitUrl;
  try {
    const { models } = await api('GET', `/spaces/${space.id}/models?engine=${engine}`);
    assert.ok(models.length);
    employee = await api('POST', `/spaces/${space.id}/employees`, {
      name: accName('completion-employee'), engine, access: 'space',
      model: models.find((model) => model.id === TEAM_MODEL)?.id ?? models[0].id,
      ...(kind === 'ssh' ? {} : { custom_env: gitlabEmployeeEnv() }),
    });
    const project = await api('POST', `/spaces/${space.id}/projects`, { title: accName('completion-project') });
    let resource;
    if (kind === 'ssh') {
      assert.ok(process.env.ACC_SSH_PASSWORD, '需要 ACC_SSH_PASSWORD');
      const host = accName('completion-ssh');
      await api('POST', `/employees/${employee.id}/ssh-hosts`, {
        id: host, host: process.env.ACC_SSH_HOST ?? 'kwork-sshd-lab', port: Number(process.env.ACC_SSH_PORT ?? 22),
        user: process.env.ACC_SSH_USER ?? 'sshtest', auth: 'password', secret: process.env.ACC_SSH_PASSWORD,
      });
      resource = { kind: 'ssh', ref: { host_id: host, dir: process.env.ACC_SSH_DIR ?? SSH_BASE } };
    } else {
      gitUrl = await gitlabRepo('completion');
      resource = { kind: 'awb', ref: { source: 'git', git_url: gitUrl, ref: 'main' } };
    }
    await api('POST', `/projects/${project.id}/resources`, resource);
    const chat = await api('POST', `/spaces/${space.id}/chats`, {
      employee_id: employee.id, project_id: project.id, title: accName('completion-chat'),
    });
    const ctx = { engine, kind, space, employee, project, chat };
    await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
    await composer().waitFor();
    await run(ctx);
  } finally {
    const errors = [];
    for (const cleanup of [
      () => go(page, '#/cc-agent'),
      () => api('DELETE', `/spaces/${space.id}`),
      ...(employee ? [
        () => admin('admin_operator_node_data_cleanup', { name: employee.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] }),
        () => admin('admin_operator_delete', { name: employee.username }),
      ] : []),
      ...(gitUrl ? [() => deleteGitlabRepo(gitUrl)] : []),
    ]) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Team completion 收尾失败');
  }
}
async function idle(chat) {
  await until(() => api('GET', `/chats/${chat.id}/pending`), (state) => !state.run_id && !state.queued.length,
    '聊天未完成', 300_000);
  const result = await history(chat);
  assert.equal(result.events.findLast((row) => row.event.type === 'team_run_finished')?.event.status, 'completed');
  return result;
}
async function send(ctx, text, answer, view = page) {
  await composer(view).fill(text);
  await press(view.getByRole('button', { name: '发送', exact: true }));
  await stream(view).getByText(answer, { exact: true }).waitFor({ timeout: 300_000 });
  return idle(ctx.chat);
}
async function bytes(ctx, chat, filename) {
  const result = await history(chat);
  const rid = result.events.findLast((row) => row.event.type === 'team_run_finished')?.run_id;
  assert.ok(rid);
  const access = await api('POST', `/employees/${ctx.employee.id}/workspace-access`, { run_id: rid });
  assert.ok(access.focus?.workspace && typeof access.focus.path === 'string', '公共运行票缺 focus');
  const path = [access.focus.path, filename].filter((part) => part && part !== '.').join('/');
  const response = await fetch(`${access.node.url.replace(/\/$/, '')}/fs/download?${new URLSearchParams({ workspace: access.focus.workspace, path })}`, {
    headers: { Authorization: `Bearer ${access.token}` }, signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer());
}
async function openGroups() {
  for (let i = 0; i < 20; i++) {
    const group = stream().locator('button[aria-expanded="false"]:not([data-message-client-id] button)').first();
    if (!await group.count()) return;
    await press(group);
  }
}
const changesCard = (name) => stream().locator('section[data-render-item-key]').filter({ hasText: name }).last();
const lightbox = () => page.locator('div[style*="z-index: 9999"]').filter({ has: page.getByRole('button', { name: '关闭', exact: true }) });

before(async () => {
  ({ page } = await app());
  token = (await node()).token;
});
after(async () => { await detach(); });

for (const kind of ['awb', 'ssh']) {
  test(acc.case('D-1963', `Claude 文本结束前可见，消息标识稳定，多视图冷重放不重复（${kind}）`), weekly, async () => {
    await fixture('claude', kind, async (ctx) => {
      const head = accName('live-head');
      const tail = accName('live-tail');
      const text = `先单独输出一段助手正文 ${head}；然后调用命令行 sleep 12；等命令完成后单独回复 ${tail}。不要把第一段移到工具输出里，不要用最终回复代替第一段。`;
      await composer().fill(text);
      await press(page.getByRole('button', { name: '发送', exact: true }));
      const first = stream().locator('[data-message-client-id][data-role="assistant"]').filter({ hasText: head });
      await first.waitFor({ timeout: 300_000 });
      assert.equal(await first.count(), 1);
      const clientId = await first.getAttribute('data-message-client-id');
      assert.ok(clientId);
      assert.ok((await api('GET', `/chats/${ctx.chat.id}/pending`)).run_id, '第一段直到运行结束才渲染');
      assert.equal(await stream().getByText(tail, { exact: true }).count(), 0);
      // 重载真实页面会断开订阅并重新建立；不能注入 SSE 或 renderer 缓存。
      await page.reload();
      await composer().waitFor();
      await stream().getByText(tail, { exact: true }).waitFor({ timeout: 300_000 });
      await idle(ctx.chat);
      await openGroups();
      const finalFirst = stream().locator('[data-message-client-id][data-role="assistant"]').filter({ hasText: head });
      assert.equal(await finalFirst.count(), 1);
      assert.equal(await finalFirst.getAttribute('data-message-client-id'), clientId, '增量切最终时替换了消息标识');
      assert.equal(await stream().getByText(tail, { exact: true }).count(), 1);
      const other = await api('POST', `/spaces/${ctx.space.id}/chats`, { employee_id: ctx.employee.id, title: accName('other-chat') });
      await go(page, `#/team/${ctx.space.id}/chat?session=${other.id}`);
      await composer().waitFor();
      assert.equal(await stream().getByText(head, { exact: true }).count(), 0, '流式缓存泄漏到另一聊天');
      await go(page, `#/team/${ctx.space.id}/chat?session=${ctx.chat.id}`);
      await openGroups();
      assert.equal(await stream().locator(`[data-message-client-id="${clientId}"]`).count(), 1);
      assert.equal(await stream().getByText(tail, { exact: true }).count(), 1);
    });
  });
}

for (const engine of ['claude', 'codex']) for (const kind of ['awb', 'ssh']) {
  const matrix = `${engine} · ${kind}`;
  test(acc.case('D-1964', `真实工具文本 chip、安全源码预览与原图片（${matrix}）`), weekly, async () => {
    await fixture(engine, kind, async (ctx) => {
      const filename = `${accName('text-chip')}.txt`;
      const htmlName = `${accName('source-chip')}.html`;
      const imageName = `${accName('image-chip')}.png`;
      const content = `中文文本 ${accName('chip-body')}\n`;
      const source = `<script>globalThis.accTeamExecuted='${accName('unsafe')}'</script><p>acc-source</p>`;
      const done = accName('files-read');
      await send(ctx, `只在Server当前工作目录操作，必须用原生${engine === 'claude' ? 'Write' : 'apply_patch'}创建两个文本文件：${filename} UTF8内容严格为${JSON.stringify(content)}；${htmlName} 内容严格为${JSON.stringify(source)}；另创建${imageName} base64为${PNG}。然后必须使用原生${engine === 'claude' ? 'Read逐一读取这三个文件' : 'view_image读取PNG；文本创建必须产生真实fileChange完成事件'}。不要写SSH靶机、不要Markdown或外部URL，只回复${done}。`, done);
      const result = await history(ctx.chat);
      const publishedName = (sourceName) => {
        const mappings = result.events.filter((row) => row.event.type === 'team_media'
          && row.event.source_path?.split('/').at(-1) === sourceName && row.event.mime === 'text/plain');
        assert.equal(mappings.length, 1, '文本必须拥有唯一公共发布映射');
        const path = mappings[0].event.path;
        assert.ok(path && path.includes(`/tmp/chats/${ctx.chat.id}/`), '文本入口必须来自当前聊天发布目录');
        return path.split('/').at(-1);
      };
      await openGroups();
      for (const [name, expected] of [[filename, content], [htmlName, source]]) {
        // 发布副本用独立文件名；原路径按钮可能只打开 Write/apply_patch 的本地 diff。
        const chip = stream().getByRole('button', { name: publishedName(name), exact: true });
        await chip.waitFor();
        assert.equal(await chip.count(), 1, '公共文件桥发布文本入口必须唯一');
        await press(chip);
        const overlay = lightbox();
        await overlay.waitFor();
        const text = overlay.getByRole('textbox').first();
        await text.waitFor();
        assert.equal(await text.inputValue(), expected, '文本查看器未展示真实UTF8源文件');
        assert.equal(await overlay.locator('iframe,script,object,embed').count(), 0, '源码被作为主动内容渲染');
        await press(overlay.getByRole('button', { name: '关闭', exact: true }).first());
        await overlay.waitFor({ state: 'detached' });
      }
      await press(stream().locator('[data-message-client-id] > button').filter({ hasText: imageName }).last());
      const image = page.locator('div[style*="z-index: 9999"]').locator('img');
      await until(() => image.evaluateAll((nodes) => nodes.map((img) => img.complete && img.naturalWidth > 0)),
        (values) => values.length === 1 && values[0], '原生图片未解码');
      await page.keyboard.press('Escape');
      await page.reload();
      await stream().getByText(done, { exact: true }).waitFor();
      await openGroups();
      await press(stream().getByRole('button', { name: publishedName(filename), exact: true }));
      await lightbox().getByRole('textbox').first().waitFor();
      assert.equal(await lightbox().getByRole('textbox').first().inputValue(), content);
      await press(lightbox().getByRole('button', { name: '关闭', exact: true }).first());
    });
  });

  test(acc.case('D-1965', `整轮撤销重做、ACK字节与冷状态一致（${matrix}）`), weekly, async () => {
    await fixture(engine, kind, async (ctx) => {
      const filename = `${accName('undo-file')}.txt`;
      const baseline = `${accName('baseline')}\n`;
      const changed = `${accName('changed')}\n`;
      const ready = accName('undo-ready');
      await send(ctx, `在Server当前工作目录创建${filename}，UTF8完整内容为${JSON.stringify(baseline)}。当前目录没有Git就git init；仅git add这个文件并用git -c user.name=acc -c user.email=acc@example.com commit -m acc-undo-base提交，不改其它文件。不写SSH靶机。只回复${ready}。`, ready);
      const done = accName('undo-changed');
      await send(ctx, `仅用原生${engine === 'claude' ? 'Edit' : 'apply_patch'}把${filename}完整内容改为${JSON.stringify(changed)}，不提交Git，只回复${done}。`, done);
      assert.deepEqual(await bytes(ctx, ctx.chat, filename), Buffer.from(changed));
      const original = await history(ctx.chat);
      const selected = original.events.findLast((row) => row.event.type === 'team_turn_change_state' && row.event.is_reversible);
      assert.ok(selected, '修改没有服务端可逆记录');
      for (const [button, nextButton, expected, state] of [
        ['撤销本条消息的改动', '重新应用本条消息的改动', baseline, 'undone'],
        ['重新应用本条消息的改动', '撤销本条消息的改动', changed, 'applied'],
      ]) {
        await press(changesCard(filename).getByRole('button', { name: button, exact: true }));
        await until(() => bytes(ctx, ctx.chat, filename), (value) => value.equals(Buffer.from(expected)), '操作ACK后字节未匹配');
        await changesCard(filename).getByRole('button', { name: nextButton, exact: true }).waitFor();
        const updated = await history(ctx.chat);
        assert.equal(updated.events.findLast((row) => row.event.type === 'team_turn_change_state' && row.event.record_id === selected.event.record_id)?.event.workspace_state, state);
        await page.reload();
        await stream().getByText(done, { exact: true }).waitFor();
        await changesCard(filename).getByRole('button', { name: nextButton, exact: true }).waitFor();
        assert.deepEqual(await bytes(ctx, ctx.chat, filename), Buffer.from(expected));
      }
      // 公共工位写入制造真实文件冲突，旧卡不能先乐观改为已撤销。
      const rid = selected.run_id;
      const access = await api('POST', `/employees/${ctx.employee.id}/workspace-access`, { run_id: rid });
      assert.ok(access.focus);
      const conflict = `${accName('external-edit')}\n`;
      const response = await fetch(`${access.node.url.replace(/\/$/, '')}/rpc`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'fs_write', params: {
          workspace: access.focus.workspace, path: [access.focus.path, filename].filter((part) => part && part !== '.').join('/'), content: conflict,
        } }), signal: AbortSignal.timeout(30_000),
      });
      const write = await response.json();
      assert.ok(response.ok && !write.error);
      await press(changesCard(filename).getByRole('button', { name: '撤销本条消息的改动', exact: true }));
      await page.getByText(/工作区内容已变化|无法安全|冲突|未能应用本条消息的改动/).last().waitFor();
      assert.deepEqual(await bytes(ctx, ctx.chat, filename), Buffer.from(conflict));
      assert.equal(await changesCard(filename).getByRole('button', { name: '重新应用本条消息的改动', exact: true }).count(), 0);
      await page.reload();
      await changesCard(filename).getByRole('button', { name: '撤销本条消息的改动', exact: true }).waitFor();
    });
  });
}
