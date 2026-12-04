// D-1985 真生图调用的工具行去重；D-1986 内置 Kwork 设置的三条结构化建议。
// 只驱动真实 UI / 公开 HTTP，不注入引擎事件、不造图冒充生成、不读写 renderer store。
// D-1985 需要订阅生图能力/额度；没有能力应失败而不是 skip。
// 验收轮：ACC_WEEKLY=1 ACC_CASE=D-1985 ACC_FILE_TIMEOUT=3000000（四矩阵）；D-1986 可单独过滤运行。
import assert from 'node:assert/strict';
import {
  acc, accName, admin, after, app, before, CP_URL, deleteGitlabRepo, detach, gitlabEmployeeEnv, gitlabRepo, go, node, press,
  SSH_BASE, TEAM_MODEL, test, WEEKLY,
} from './desktop.mjs';

let page;
let token;
const weekly = { skip: !WEEKLY && '每周档' };
const stream = () => page.locator('.msg-stream-items');
const composer = () => page.getByRole('textbox', { name: '消息', exact: true });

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

async function until(read, matches, label, timeout = 30_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await read();
    if (matches(last)) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(`${label}: ${JSON.stringify(last).slice(0, 700)}`);
}

async function history(chat) {
  const events = [];
  let cursor = 0;
  for (let i = 0; i < 1000; i++) {
    const result = await api('GET', `/chats/${chat.id}/events?after_seq=${cursor}&limit=200`);
    events.push(...result.events);
    if (result.next_cursor === result.high_watermark) return events;
    assert.ok(result.next_cursor > cursor, '原始事件分页未向前推进');
    cursor = result.next_cursor;
  }
  assert.fail('原始事件分页超限');
}

async function fixture(engine, builtin, run, kind) {
  const name = accName(builtin ? 'builtin-starters' : 'imagegen');
  const space = await api('POST', '/spaces', { name, slug: name });
  let employee;
  try {
    const { models } = await api('GET', `/spaces/${space.id}/models?engine=${engine}`);
    assert.ok(models.length, `${engine} 无可用模型`);
    const requested = process.env.ACC_IMAGEGEN_MODEL ?? TEAM_MODEL;
    const model = models.find((m) => m.id === requested) ?? models[0];
    employee = builtin
      ? await api('POST', `/spaces/${space.id}/employees/kwork`, {
        engine, language: 'zh', model: model.id, effort: model.default_effort ?? '',
      })
      : await api('POST', `/spaces/${space.id}/employees`, {
        name: accName('imagegen-employee'), engine, access: 'space', model: model.id,
        ...(kind === 'ssh' ? {} : { custom_env: gitlabEmployeeEnv() }),
      });
    assert.ok(employee.username, '公开员工结果缺少清理所需的 username');
    await run({ space, employee, engine });
  } finally {
    const errors = [];
    for (const cleanup of [
      () => go(page, '#/cc-agent'),
      () => api('DELETE', `/spaces/${space.id}`),
      ...(employee ? [
        () => admin('admin_operator_node_data_cleanup', { name: employee.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] }),
        () => admin('admin_operator_delete', { name: employee.username }),
      ] : []),
    ]) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Team native fix 收尾失败');
  }
}

async function openGroups() {
  for (let i = 0; i < 30; i++) {
    // WorkGroupBlock 与 AgentActionsBlock 的折叠头均在聚合 ids 容器下；
    // 排除单消息锚点（含 thinking 按钮本身）与工具行的就地展开按钮。
    const group = stream().locator('[data-message-client-ids] button[aria-expanded="false"]:not([data-message-client-id]):not([data-message-client-id] button)').first();
    if (!await group.count()) return;
    await press(group);
  }
  assert.fail('工具工作组展开次数超限');
}

function collectGeneration(rows, engine) {
  const calls = new Map();
  for (const row of rows) {
    if (row.direction !== 'inbound' || row.engine !== engine) continue;
    const event = row.event;
    if (engine === 'codex') {
      const item = event.params?.item;
      if (event.method === 'item/completed' && item?.type === 'imageGeneration') {
        assert.ok(item.id && (item.savedPath || item.result), 'Codex 生图没有原生 id 或图片结果');
        assert.equal(item.status, 'completed', 'Codex 生图未成功');
        if (calls.has(item.id)) assert.deepEqual(calls.get(item.id), item, '同一原生生图 id 出现不同结果');
        calls.set(item.id, item);
      }
    } else if (event.type === 'assistant') {
      for (const block of event.message?.content ?? []) {
        if (block.type === 'tool_use' && block.name === 'mcp__kwork_image__image_generate') {
          assert.ok(block.id, 'Claude 生图缺少原生调用 id');
          calls.set(block.id, block);
        }
      }
    }
  }
  assert.equal(calls.size, 1, `${engine} 必须恰好成功调用一次真实生图，不能用 Read/view_image/本地写 PNG 替代`);
  if (engine === 'claude') {
    const id = [...calls.keys()][0];
    const results = rows.flatMap((row) => row.event.type === 'user' ? row.event.message?.content ?? [] : [])
      .filter((block) => block.type === 'tool_result' && block.tool_use_id === id);
    assert.ok(results.length, 'Claude 生图缺少匹配的真实工具结果');
    for (const result of results) {
      assert.ok(!result.is_error, 'Claude 生图工具报错（检查订阅能力和额度）');
      const texts = typeof result.content === 'string' ? [result.content]
        : (result.content ?? []).filter((block) => block.type === 'text').map((block) => block.text);
      assert.ok(texts.some((text) => text.split('\n').some((line) => {
        try { const value = JSON.parse(line); return value.ok === true && value.paths?.length > 0; }
        catch { return false; } // 工具文本也包含普通说明；只解析实际 JSON 结果，不吞调用失败。
      })), 'Claude 生图结果没有成功落盘的图片路径');
    }
  }
  return [...calls.keys()][0];
}

async function decodedGeneratedImage(clientId) {
  // 只认这条生图工具所在 segment 的媒体（media key 使用 segment 的首工具 id），
  // 或该行自身的工具媒体；员工头像、其它工具或用户图片都不能冒充成功。
  const row = stream().locator(`[data-message-client-id=${JSON.stringify(clientId)}]`);
  const segment = row.locator('xpath=ancestor::*[@data-message-client-ids][1]');
  const firstId = (await segment.getAttribute('data-message-client-ids'))?.split(' ')[0];
  assert.ok(firstId, '生图工具缺少可观察的 segment 消息锚点');
  const images = stream().locator(`[data-render-item-key=${JSON.stringify(`media-${firstId}`)}] img, [data-message-client-id=${JSON.stringify(clientId)}] [data-tool-process-media="true"] img`);
  await until(() => images.evaluateAll((nodes) => nodes.map((img) => img.complete && img.naturalWidth > 0)),
    (states) => states.length === 1 && states[0], '本次生图工具产物必须恰好一张解码成功的真实图片');
}

async function imageRow(engine, expectedClientId) {
  await openGroups();
  const buttons = stream().locator('[data-message-client-id] > button')
    .filter({ hasText: engine === 'codex' ? /\bimagegen\b/i : /kwork_image.*image[ _]generate/i });
  await buttons.first().waitFor({ timeout: 30_000 });
  assert.equal(await buttons.count(), 1, '同一次生图调用被 live / 回放重复渲染成多行');
  const id = await buttons.locator('..').getAttribute('data-message-client-id');
  assert.ok(id, '生图行没有可观察消息标识');
  if (expectedClientId) assert.equal(id, expectedClientId, '重载改变了同一生图调用的消息标识');
  return id;
}

before(async () => {
  ({ page } = await app());
  token = (await node()).token;
});
after(detach);

for (const engine of ['claude', 'codex']) for (const kind of ['awb', 'ssh']) {
  test(acc.case('D-1985', `真实生图只一条工具行，live 与冷回放标识相同（${engine} · ${kind}）`), weekly, async () => {
    await fixture(engine, false, async (ctx) => {
      const errors = [];
      let gitUrl;
      const onConsole = (message) => {
        if (/Encountered two children with the same key/i.test(message.text())) errors.push(message.text());
      };
      const onError = (error) => errors.push(error.message);
      page.on('console', onConsole);
      page.on('pageerror', onError);
      try {
        const project = await api('POST', `/spaces/${ctx.space.id}/projects`, { title: accName('imagegen-project') });
        let resource;
        if (kind === 'ssh') {
          assert.ok(process.env.ACC_SSH_PASSWORD, 'SSH 矩阵需要 ACC_SSH_PASSWORD');
          const host = accName('imagegen-ssh');
          await api('POST', `/employees/${ctx.employee.id}/ssh-hosts`, {
            id: host, host: process.env.ACC_SSH_HOST ?? 'kwork-sshd-lab', port: Number(process.env.ACC_SSH_PORT ?? 22),
            user: process.env.ACC_SSH_USER ?? 'sshtest', auth: 'password', secret: process.env.ACC_SSH_PASSWORD,
          });
          resource = { kind: 'ssh', ref: { host_id: host, dir: process.env.ACC_SSH_DIR ?? SSH_BASE } };
        } else {
          gitUrl = await gitlabRepo('imagegen');
          resource = { kind: 'awb', ref: { source: 'git', git_url: gitUrl, ref: 'main' } };
        }
        await api('POST', `/projects/${project.id}/resources`, resource);
        const chat = await api('POST', `/spaces/${ctx.space.id}/chats`, {
          employee_id: ctx.employee.id, project_id: project.id, title: accName('imagegen-chat'),
        });
        await go(page, `#/team/${ctx.space.id}/chat?session=${chat.id}`);
        await composer().waitFor();
        const done = accName('image-generated');
        await composer().fill(`请真实生成恰好一张低质量图片：深蓝背景上的一只红色圆球，无文字。必须只调用一次${engine === 'codex' ? '内置原生图片生成工具（imageGeneration）' : 'kwork_image 的 image_generate 工具，quality=low'}。禁止用 Python/SVG/base64/下载现成图片或 Read/view_image 替代生图，也不要调用第二次生图。生成成功后用命令行 sleep 12，再只回复 ${done}。失败则如实报告失败，不回复成功暗号。`);
        await press(page.getByRole('button', { name: '发送', exact: true }));
        // 先观察 live 真实工具行，再重载最终历史；长等待覆盖订阅生图的 240 秒服务时限。
        const liveButton = stream().locator('[data-message-client-id] > button')
          .filter({ hasText: engine === 'codex' ? /\bimagegen\b/i : /kwork_image.*image[ _]generate/i });
        await until(async () => {
          await openGroups();
          return liveButton.count();
        }, (count) => count > 0, '真实生图工具行未出现（检查能力/额度）', 360_000);
        const clientId = await imageRow(engine);
        await stream().getByText(done, { exact: true }).waitFor({ timeout: 360_000 });
        await until(() => api('GET', `/chats/${chat.id}/pending`), (s) => !s.run_id && !s.queued.length, '生图运行未结束');
        const events = await history(chat);
        assert.equal(events.findLast((row) => row.event.type === 'team_run_finished')?.event.status, 'completed');
        const nativeId = collectGeneration(events, engine);
        await imageRow(engine, clientId);
        await decodedGeneratedImage(clientId);
        await page.reload();
        await composer().waitFor();
        await stream().getByText(done, { exact: true }).waitFor({ timeout: 30_000 });
        await imageRow(engine, clientId);
        await decodedGeneratedImage(clientId);
        assert.equal(collectGeneration(await history(chat), engine), nativeId, '回放生成了另一调用');
        assert.deepEqual(errors, [], '生图或冷回放存在重复 key / 页面运行错误');
      } finally {
        page.off('console', onConsole);
        page.off('pageerror', onError);
        if (gitUrl) await deleteGitlabRepo(gitUrl);
      }
    }, kind);
  });
}

async function starters(expected) {
  const labels = page.getByRole('textbox', { name: '简短标题', exact: true });
  const prompts = page.getByRole('textbox', { name: '完整提示词', exact: true });
  await labels.nth(2).waitFor();
  assert.equal(await labels.count(), 3, '内置 Kwork 没有恰好三条建议标题');
  assert.equal(await prompts.count(), 3, '内置 Kwork 没有恰好三条完整提示词');
  const actual = [];
  for (let i = 0; i < 3; i++) actual.push({ label: await labels.nth(i).inputValue(), prompt: await prompts.nth(i).inputValue() });
  assert.deepEqual(actual, expected, '设置页三条建议与服务端不一致');
  const preview = page.getByRole('group', { name: '新对话预览', exact: true });
  for (const starter of expected) {
    assert.ok(starter.label.trim() && starter.prompt.trim(), '建议不是完整结构化数据');
    await preview.getByText(starter.label, { exact: true }).waitFor();
  }
  assert.equal(await page.getByRole('alert').count(), 0, '设置页显示错误');
}

for (const engine of ['claude', 'codex']) {
  test(acc.case('D-1986', `内置 Kwork 设置可打开、原样离开及整表自动保存保留三条建议（${engine}）`), weekly, async () => {
    await fixture(engine, true, async ({ space, employee }) => {
      assert.equal(employee.system_key, 'kwork');
      const original = await api('GET', `/employees/${employee.id}`);
      assert.equal(original.starters.length, 3);
      const route = `#/team/${space.id}/employees/${employee.id}?tab=settings&focus=starters`;
      const pageErrors = [];
      const onError = (error) => pageErrors.push(error.message);
      page.on('pageerror', onError);
      try {
        await go(page, route);
        await page.getByRole('tab', { name: '设置', exact: true, selected: true }).waitFor();
        await starters(original.starters);
        // 当前 UI 是自动保存：原样失焦/离开不应制造 PATCH，更不能找不存在的保存按钮。
        const description = page.getByRole('textbox', { name: '描述', exact: true });
        await description.focus();
        await page.keyboard.press('Tab');
        await go(page, `#/team/${space.id}/employees`);
        await page.getByRole('button', { name: '新建数字员工', exact: true }).waitFor();
        await go(page, route);
        await starters(original.starters);
        assert.deepEqual((await api('GET', `/employees/${employee.id}`)).starters, original.starters);

        // 真正触发整张设置表单的保存，回归原 bug 的 starters 序列化路径；不改任何建议字段。
        for (const value of [accName('builtin-description'), original.description]) {
          await description.fill(value);
          await page.keyboard.press('Tab');
          await until(() => api('GET', `/employees/${employee.id}`), (e) => e.description === value, '描述自动保存失败');
          await page.getByRole('status').filter({ hasText: '已保存' }).waitFor();
          assert.deepEqual((await api('GET', `/employees/${employee.id}`)).starters, original.starters, '整表自动保存改坏了三条建议');
          await starters(original.starters);
        }
        await page.reload();
        await starters(original.starters);
        assert.equal(await description.inputValue(), original.description);
        assert.deepEqual(pageErrors, [], '打开/保存内置设置时出现页面异常');
      } finally {
        try {
          // 即使 UI 断言失败也恢复改过的字段；空间/内置员工再由外层 finally 删除。
          await api('PATCH', `/employees/${employee.id}`, { description: original.description });
          assert.deepEqual((await api('GET', `/employees/${employee.id}`)).starters, original.starters, '收尾前建议已被保存损坏');
        } finally { page.off('pageerror', onError); }
      }
    });
  });
}
