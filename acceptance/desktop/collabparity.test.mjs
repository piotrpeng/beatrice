// D-1932/1933/1934，周档：只走桌面 UI、真实 MCP 工具和节点公开 HTTP/WS。
// 不造模型故障、不注入交互/通知、不改库或 localStorage。D-1932 的真实错误终态、
// 迟到交互，以及 D-1933 的目录失效/满员边界由清单指定的定向单测负责。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, accName, after, app, before, chooseCodexGpt6Model, chooseEngine,
  chooseModel, choosePermission, closeMenus, collapseRightPanel, detach,
  ensureFixtureProject, ensureFixtureSshProject, expandRightPanel, go, node,
  openNewDraftForProject, press, seen, sessionRow, sidebarStatus, test, waitProjectInSidebar, waitSessionIdle,
} from './desktop.mjs';

const weekly = { skip: !WEEKLY && '每周档', timeout: 900_000 };
const WAITING = '有协作者正在等待你处理';
const GIT_ENV = 'export GIT_PAGER=cat;';
const engines = [
  { name: 'Claude', agent: 'claude-code', modelId: 'glm-5.3-flash', pick: (p) => chooseModel(p, 'glm-5.3-flash'), question: 'kwork_helper 的 ask_user_question_async' },
  { name: 'Codex', agent: 'codex', pick: chooseCodexGpt6Model, question: 'request_user_input_async' },
];
let page;
let n;

before(async () => {
  // 快档完全不连接桌面或 lab。
  if (!WEEKLY) return;
  ({ page } = await app());
  n = await node();
});
after(async () => { await detach(); });

const mainStream = () => page.locator('.msg-stream-items').first();
const rail = () => page.locator('[data-panel-drag-root="right-tabs"]');
const shortName = (kind) => accName(kind).slice(0, 20);

async function until(read, message, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await page.waitForTimeout(500);
  }
  assert.fail(message);
}

function unpackJson(text) {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && Array.isArray(value.content)) {
      return value.content.flatMap((part) => part.type === 'text' ? unpackJson(part.text) : []);
    }
    return value && typeof value === 'object' && typeof value.ok === 'boolean' ? [value] : [];
  } catch {
    return [];
  }
}

// 读取用户可展开的原始工具结果，不采信模型最后一条消息对结果的复述。
async function toolResults() {
  const stream = mainStream();
  for (const block of await stream.locator('[data-message-client-ids] > div > button[aria-expanded="false"]').all()) {
    await press(block);
  }
  for (const row of await stream.locator('[data-message-client-id] > button[aria-expanded="false"]').all()) {
    await press(row);
  }
  return (await stream.locator('[data-message-client-id] pre').allTextContents()).flatMap(unpackJson);
}

function rememberResult(ctx, value) {
  if (value.worker_session_id) ctx.workers.add(value.worker_session_id);
  for (const worker of value.workers ?? []) {
    if (worker.sessionId) ctx.workers.add(worker.sessionId);
  }
  for (const result of value.results ?? []) rememberResult(ctx, result);
}

async function sendMain(text) {
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await editor.type(text);
  await page.getByRole('button', { name: '发送消息', exact: true }).first().click();
}

async function callTool(ctx, instruction, match, timeout = 180_000) {
  await go(page, `#/cc-agent/${ctx.lead}`);
  await waitSessionIdle(page, ctx.lead, 180_000);
  const oldCounts = new Map();
  for (const value of await toolResults()) {
    const key = JSON.stringify(value);
    oldCounts.set(key, (oldCounts.get(key) ?? 0) + 1);
  }
  await sendMain(`这是验收任务。${instruction} 严格只执行上述调用，不重试失败调用、不修改参数；结束本轮只回复 acc-done。`);
  const result = await until(async () => {
    const results = await toolResults();
    results.forEach((value) => rememberResult(ctx, value));
    const counts = new Map();
    return results.find((value) => {
      const key = JSON.stringify(value);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return count > (oldCounts.get(key) ?? 0) && match(value);
    });
  }, `没有收到指定工具的真实界面结果：${instruction}`, timeout);
  await waitSessionIdle(page, ctx.lead, 180_000);
  return result;
}

async function listWorkers(ctx) {
  const result = await callTool(ctx, '只调用一次 list_workers。', (value) => value.ok && Array.isArray(value.workers));
  return result.workers;
}

async function createLead(ctx, projectName, engine, projectKind) {
  await openNewDraftForProject(page, projectName, projectKind === 'SSH' ? { worktree: null } : { worktree: false });
  await chooseEngine(page, engine.name);
  const model = await engine.pick(page);
  ctx.model = model?.id ?? engine.modelId;
  await choosePermission(page, '完全访问');
  await sendMain('这是 acc 协同验收。只调用一次 start_team，worker_permission_mode 明确填 auto，不创建 Worker，不改文件、不结束 team，成功后只回复 acc-team-ready。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 60_000 });
  ctx.lead = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  await until(async () => (await toolResults()).find((value) => value.ok && value.team_id), 'start_team 没有返回真实成功结果');
  await seen(page.getByRole('button', { name: '创建新 Worker', exact: true }).first(), '开启协同后缺少创建 Worker 入口', 20_000);
}

async function deleteExactSession(id) {
  await closeMenus(page);
  await go(page, `#/cc-agent/${id}`);
  // Worker 不保证在普通侧栏行中出现，直接打开它自己的会话头部菜单删除。
  await press(page.getByRole('button', { name: '更多操作', exact: true }).first());
  await press(page.getByRole('menuitem', { name: /^删除/ }).first());
  const dialog = page.getByRole('alertdialog');
  await seen(dialog, `删除 ${id} 未出现确认框`);
  await press(dialog.getByRole('button', { name: /^(删除|确认)/ }).first());
  await until(async () => !page.url().includes(`/cc-agent/${id}`), `会话 ${id} 删除后仍停在原路由`, 20_000);
}

async function cleanup(ctx) {
  const failures = [];
  // 无论验收在哪一步失败，都尝试从公开工具发现面板刚建出、尚未登记的 Worker。
  if (ctx.lead) {
    try { await listWorkers(ctx); } catch (error) { failures.push(new Error(`清理前读取 Worker 失败：${error.message}`)); }
    try {
      await callTool(ctx, '只调用一次 end_team。', (value) => value.ok && value.instruction === 'Workflow ended. All workers have been archived.');
    } catch (error) { failures.push(new Error(`关闭验收 team 失败：${error.message}`)); }
    for (const id of ctx.workers) {
      try { await deleteExactSession(id); } catch (error) { failures.push(new Error(`清理 Worker ${id} 失败：${error.message}`)); }
    }
    try { await deleteExactSession(ctx.lead); } catch (error) { failures.push(new Error(`清理 Lead ${ctx.lead} 失败：${error.message}`)); }
  }
  for (const workspace of [...ctx.workspaces].reverse()) {
    try {
      await n.must('workspace_delete', { name: workspace, confirm_name: workspace });
      const list = await n.must('workspace_list');
      assert.ok(!(list.workspaces ?? list).some((item) => item.name === workspace), `工作区 ${workspace} 清理后仍存在`);
    } catch (error) { failures.push(new Error(`清理工作区 ${workspace} 失败：${error.message}`)); }
  }
  if (failures.length) throw new AggregateError(failures, 'acc 协同验收清理失败');
}

async function withCase(fn) {
  const ctx = { lead: null, workers: new Set(), workspaces: [], model: null };
  const failures = [];
  try { await fn(ctx); } catch (error) { failures.push(error); }
  finally {
    try { await cleanup(ctx); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, failures.map((error) => error.message).join('\n'));
}

async function createViaTool(ctx, spec) {
  const result = await callTool(ctx, `只调用一次 create_worker，参数严格为 ${JSON.stringify(spec)}。`,
    (value) => value.label === spec.label || value.ok === false);
  assert.equal(result.ok, true, `create_worker 失败：${JSON.stringify(result)}`);
  assert.ok(result.worker_session_id, '工具成功结果缺少 Worker session id');
  return result;
}

async function archiveViaTool(ctx, workerId) {
  const result = await callTool(ctx, `只调用一次 archive_worker，worker_id 填 ${JSON.stringify(workerId)}。`,
    (value) => value.ok && value.worker_id === workerId && value.instruction === 'Worker archived.' || value.ok === false);
  assert.equal(result.ok, true, `归档 ${workerId} 失败：${JSON.stringify(result)}`);
}

async function createInPanel(ctx, engine, role, task) {
  await press(page.getByRole('button', { name: '创建新 Worker', exact: true }).first());
  const dialog = page.getByRole('dialog', { name: '创建新 Worker', exact: true });
  await seen(dialog, '没有打开创建 Worker 面板');
  await dialog.getByPlaceholder('+ 自定义角色名（可选）', { exact: true }).fill(role);
  await press(dialog.getByRole('tab', { name: engine.name, exact: true }));
  await press(dialog.getByRole('button', { name: /^选择模型/ }));
  const models = page.getByRole('listbox', { name: '模型列表' });
  await press(models.getByRole('option').filter({ hasText: new RegExp((ctx.model).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }).first());
  const modelTrigger = dialog.getByRole('button', { name: /^选择模型/ });
  const selectedLabel = await modelTrigger.getAttribute('aria-label');
  const fastMode = await modelTrigger.locator('[aria-label="快速"]').count() > 0;
  assert.ok(selectedLabel?.toLowerCase().includes(ctx.model.toLowerCase()), `面板没有选中 ${ctx.model}：${selectedLabel}`);
  if (task) await dialog.getByPlaceholder('给这个 Worker 的可选第一条任务', { exact: true }).fill(task);
  await press(dialog.getByRole('button', { name: '创建 Worker', exact: true }));
  await dialog.waitFor({ state: 'hidden', timeout: 30_000 });
  const workers = await listWorkers(ctx);
  const worker = workers.find((item) => item.role === role);
  assert.ok(worker, `面板创建的 ${role} 未出现在真实 list_workers 结果里`);
  assert.equal(worker.agent, engine.agent);
  assert.equal(worker.model, ctx.model);
  return { worker, fastMode };
}

for (const projectKind of ['AWB', 'SSH']) {
  for (const engine of engines) {
    const title = `${engine.name} / ${projectKind}`;
    const fixture = () => projectKind === 'AWB' ? ensureFixtureProject(page) : ensureFixtureSshProject(page);

    test(acc.case('D-1932', `Worker 真实提问等待点在处理前保留、回答后清除（${title}）`), weekly, async () => withCase(async (ctx) => {
      await createLead(ctx, await fixture(), engine, projectKind);
      const label = shortName('wait');
      const question = accName('question');
      const answer = accName('answer');
      const task = `只调用一次 ${engine.question}，问题为 ${question}，给两个选项 ${answer} 和 acc-other。之后执行 sleep 45，收到回答后调用 send_to_lead 原样回报回答，再结束；不要再提第二个问题。`;
      const worker = await createViaTool(ctx, { role: label, label, agent: engine.agent, model: ctx.model, initial_task: task });
      await until(async () => (await page.locator(`[aria-label="${WAITING}"]`).count()) > 0, '真实 Worker 提问出现后没有等待标记', 180_000);
      await sidebarStatus(page, '全部');
      await seen(sessionRow(page, ctx.lead), 'Lead 没有出现在侧栏');
      await until(async () => await sessionRow(page, ctx.lead).locator('[class*="card-status-awaiting"]').count() > 0,
        'Worker 等待没有聚合到 Lead 侧栏入口');
      await collapseRightPanel(page);
      const bar = page.getByTestId('right-sidebar-tab-bar');
      await expandRightPanel(page);
      await seen(bar.locator(`[aria-label="${WAITING}"]`), '协作入口没有保留 Worker 等待标记');
      await go(page, `#/cc-agent/${ctx.lead}?worker=${worker.worker_session_id}`);
      const card = rail().locator('div').filter({ has: page.getByRole('button', { name: '收起问题卡片' }) })
        .filter({ has: page.getByTestId('interaction-prompt-scroll-region') }).last();
      await seen(card, 'Worker 面板没有显示真实提问卡', 120_000);
      await seen(card.getByText(question).first(), '提问卡不是本次 Worker 的问题');
      assert.ok(await rail().locator(`[aria-label="${WAITING}"]`).count(), '仅查看 Worker 不应清除等待标记');
      await press(card.getByRole('button', { name: new RegExp(answer) }).first());
      const submit = card.getByRole('button', { name: '提交', exact: true });
      if (await submit.isVisible()) await press(submit);
      await until(async () => await page.locator(`[aria-label="${WAITING}"]`).count() === 0,
        '回答 Worker 后头像/列表/协作入口仍有等待标记');
      await until(async () => await sessionRow(page, ctx.lead).locator('[class*="card-status-awaiting"]').count() === 0,
        '回答 Worker 后 Lead 侧栏仍有等待点');
    }));

    test(acc.case('D-1933', `面板选择经工具继承、显式模型优先、重名先于模型准入（${title}）`), weekly, async () => withCase(async (ctx) => {
      await createLead(ctx, await fixture(), engine, projectKind);
      const role = shortName('panel');
      const { worker, fastMode } = await createInPanel(ctx, engine, role);
      const label = shortName('memory');
      const inherited = await createViaTool(ctx, { role: label, label });
      assert.equal(inherited.defaults?.source, 'memory', '省略 agent/model 时没有复用面板最后提交选择');
      assert.deepEqual(inherited.resolved, {
        agent: engine.agent, model: worker.model, effort: worker.effort, fastMode, providerId: null,
      }, '工具创建没有复用面板完整有效选择（含 effort/Fast/Server 来源）');
      const other = engines.find((item) => item !== engine);
      const catalog = (await n.must('agent_capabilities', { agent: other.agent })).availableModels ?? [];
      const explicitModel = other.agent === 'codex'
        ? catalog.find((item) => item.id === 'gpt-6-luna') ?? catalog.find((item) => item.id === 'gpt-6-sol')
        : catalog.find((item) => item.id === 'glm-5.3-flash');
      assert.ok(explicitModel, '缺少可稳定运行的显式覆盖模型');
      const explicitLabel = shortName('explicit');
      const explicit = await createViaTool(ctx, { role: explicitLabel, label: explicitLabel, agent: other.agent, model: explicitModel.id });
      assert.equal(explicit.defaults?.source, 'explicit');
      assert.equal(explicit.resolved?.agent, other.agent);
      assert.equal(explicit.resolved?.model, explicitModel.id);
      const duplicate = await callTool(ctx, `只调用一次 create_worker，参数为 ${JSON.stringify({ role: label, label, agent: engine.agent, model: 'acc-model-does-not-exist' })}。`,
        (value) => value.ok === false);
      assert.equal(duplicate.errorCode, 'DUPLICATE_LABEL', '重名准入必须先于不存在的模型解析');
      assert.equal((await listWorkers(ctx)).length, 3, '重名失败创建了额外 Worker');
    }));

    test(acc.case('D-1934', `Worker worktree 跟随目标 checkout、记忆与显式来源；SSH 明确拒绝（${title}）`), weekly, async () => withCase(async (ctx) => {
      if (projectKind === 'SSH') {
        await createLead(ctx, await fixture(), engine, projectKind);
        const label = shortName('ssh-wt');
        const rejected = await callTool(ctx, `只调用一次 create_worker，参数为 ${JSON.stringify({ role: label, label, agent: engine.agent, model: ctx.model, new_worktree: { name: label } })}。`,
          (value) => value.ok === false);
        assert.equal(rejected.errorCode, 'INVALID_PARAMS');
        assert.match(rejected.data?.hint ?? '', /SSH.*(?:不支持|无法).*worktree/i, 'SSH worktree 必须明确拒绝，不能在 scratch 仓库创建');
        assert.equal((await listWorkers(ctx)).length, 0, 'SSH worktree 拒绝后仍创建了 Worker');
        return;
      }
      const ws = shortName('wt-repo');
      const otherWs = shortName('wt-other');
      for (const workspace of [ws, otherWs]) {
        await n.must('workspace_create', { name: workspace });
        ctx.workspaces.push(workspace);
        await waitProjectInSidebar(page, workspace, 120_000);
      }
      const setup = await n.shell(ws, `${GIT_ENV} (set -eu; git init -q -b acc-main; git config user.email acc@example.com; git config user.name acc; mkdir acc-sub; printf base > acc-sub/acc-source.txt; git add acc-sub; git commit -qm acc-base; git branch acc-remembered; printf main > acc-sub/acc-source.txt; git commit -qam acc-main; git worktree add -q -b acc-linked acc-linked acc-remembered; printf linked > acc-linked/acc-sub/acc-source.txt; git -C acc-linked commit -qam acc-linked; git worktree add -q --detach acc-detached acc-remembered; printf '\\nACC_SETUP_OK\\n')`, 30_000);
      assert.match(setup, /ACC_SETUP_OK\r?\n/, '临时 Git 仓库准备失败');
      const otherSetup = await n.shell(otherWs, `${GIT_ENV} (set -eu; git init -q -b acc-other; git config user.email acc@example.com; git config user.name acc; printf other > acc-source.txt; git add acc-source.txt; git commit -qm acc-other; git branch acc-other-memory; printf current > acc-source.txt; git commit -qam acc-other-current; printf '\\nACC_OTHER_OK\\n')`);
      assert.match(otherSetup, /ACC_OTHER_OK\r?\n/, '其他 Git 仓库准备失败');
      await createLead(ctx, ws, engine, projectKind);
      const expected = {};
      for (const [key, cwd, revision] of [
        ['main', '', 'HEAD'], ['linked', 'acc-linked', 'HEAD'], ['detached', 'acc-detached', 'HEAD'],
        ['explicit', '', 'acc-remembered'],
      ]) {
        const value = await n.must('git_exec', { workspace: ws, cwd, argv: ['rev-parse', '--verify', revision] });
        assert.equal(value.exitCode, 0);
        expected[key] = value.stdout.trim();
      }
      const otherHead = await n.must('git_exec', { workspace: otherWs, argv: ['rev-parse', '--verify', 'acc-other-memory'] });
      assert.equal(otherHead.exitCode, 0);
      expected.other = otherHead.stdout.trim();
      const check = async (target, expectedHead, sourceBranch, workspace = ws) => {
        const name = shortName('new-wt');
        const result = await createViaTool(ctx, {
          role: name, label: name, agent: engine.agent, model: ctx.model,
          working_dir: `awb://${workspace}${target ? `/${target}` : ''}`,
          new_worktree: { name, ...(sourceBranch ? { source_branch: sourceBranch } : {}) },
        });
        const cwd = `.kwork-worktrees/${name}`;
        const head = await n.must('git_exec', { workspace, cwd, argv: ['rev-parse', '--verify', 'HEAD'] });
        assert.equal(head.exitCode, 0, `Worker ${name} 没有真实 worktree`);
        assert.equal(head.stdout.trim(), expectedHead, `目标 ${target || '主 checkout'} 的实际 worktree 基点错误`);
        assert.ok(result.worker_session_id);
        await archiveViaTool(ctx, result.worker_id);
      };
      await check('acc-sub', expected.main);
      await check('', expected.main);
      await check('acc-linked', expected.linked);
      await check('acc-detached', expected.detached);
      await check('acc-linked', expected.explicit, 'acc-remembered');
      // 新建页的分支选择是仓库记忆的公开写入口；只操作这个临时仓库。
      await openNewDraftForProject(page, otherWs, { worktree: true });
      const draft = page.getByTestId('create-agent-shell');
      await press(draft.getByRole('button', { name: '分支', exact: true }));
      await press(page.getByRole('listbox', { name: '分支', exact: true }).getByRole('option', { name: 'acc-other-memory', exact: true }));
      await seen(draft.getByRole('button', { name: '分支', exact: true }).getByText('acc-other-memory', { exact: true }), '新建页未选中其他仓库的记忆分支');
      await go(page, `#/cc-agent/${ctx.lead}`);
      await check('', expected.other, undefined, otherWs);
    }));
  }
}
