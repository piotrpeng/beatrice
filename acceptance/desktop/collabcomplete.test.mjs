// D-1947–D-1950 周档：真实桌面 UI / MCP 工具结果；不读取产品内部状态。
// 精确 I/O 竞态、账号隔离、清除/回退过滤、图片和通知缓存边界由清单指定单测覆盖。
// 每次只跑一个编号 × 引擎 × 项目；其余组合分别执行。场景 10 分钟，文件 12 分钟。
// ACC_WEEKLY=1 ACC_CASE=D-1947 ACC_COLLAB_ENGINE=Claude ACC_COLLAB_PROJECT=AWB ACC_FILE_TIMEOUT=720000 \
//   bash acceptance/ci/desktop_test.sh acceptance/desktop/collabcomplete.test.mjs
// ACC_CASE 可选 D-1947/1948/1949/1950；引擎 Claude/Codex；项目 AWB/SSH。
// D1947 的预留/停止顺序与失败补偿、D1949 的跨账号/跨团队及清除/回退过滤由定向单测覆盖。
// D1950 同引擎阶段只验 CAS；思考/Fast 完整映射与原子应用由定向单测覆盖，E2E 另验真实跨引擎切换。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, accName, after, app, before, chooseCodexGpt6Model, chooseEngine,
  chooseModel, choosePermission, closeMenus, detach, ensureFixtureProject,
  ensureFixtureSshProject, go, node, openNewDraftForProject, press, seen, sendChatMessage,
  test, waitSessionIdle,
} from './desktop.mjs';

const selectedCase = process.env.ACC_CASE;
const selectedEngine = process.env.ACC_COLLAB_ENGINE;
const selectedProject = process.env.ACC_COLLAB_PROJECT;
if (WEEKLY) {
  assert.ok(/^D-194[789]$|^D-1950$/.test(selectedCase ?? ''), '必须通过 ACC_CASE 选择 D-1947/1948/1949/1950，禁止默认整文件跑 16 场景');
  assert.ok(['Claude', 'Codex'].includes(selectedEngine), '必须设置 ACC_COLLAB_ENGINE=Claude 或 Codex');
  assert.ok(['AWB', 'SSH'].includes(selectedProject), '必须设置 ACC_COLLAB_PROJECT=AWB 或 SSH');
  assert.ok(Number(process.env.ACC_FILE_TIMEOUT) >= 720_000, '必须设置 ACC_FILE_TIMEOUT>=720000，为 10 分钟场景和文件退出留出预算');
}
const weekly = { skip: !WEEKLY && '每周档', timeout: 600_000 };
const caseOptions = (id) => ({ ...weekly, skip: weekly.skip || (selectedCase !== id && '本批未选择此编号') });
const engines = [
  { name: 'Claude', agent: 'claude-code', model: 'glm-5.3-flash' },
  { name: 'Codex', agent: 'codex' },
];
let page;
before(async () => { if (WEEKLY) ({ page } = await app()); });
after(async () => { await detach(); });
const stream = () => page.locator('.msg-stream-items').first();
const shortName = (kind) => accName(kind).slice(0, 30);

async function until(read, message, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await page.waitForTimeout(400);
  }
  assert.fail(message);
}

function unpack(text) {
  try {
    const value = JSON.parse(text);
    if (Array.isArray(value?.content)) return value.content.flatMap((part) => part.type === 'text' ? unpack(part.text) : []);
    return value && typeof value === 'object' ? [value] : [];
  } catch { return []; }
}

// 与 collabparity 相同，展开用户可见的原始工具结果；历史页没有 ok 字段。
async function results() {
  for (const selector of [
    '[data-message-client-ids] > div > button[aria-expanded="false"]',
    '[data-message-client-id] > button[aria-expanded="false"]',
  ]) {
    for (const button of await stream().locator(selector).all()) await press(button);
  }
  return (await stream().locator('[data-message-client-id] pre').allTextContents()).flatMap(unpack);
}

function remember(ctx, value) {
  if (value.worker_session_id) ctx.workers.add(value.worker_session_id);
  for (const worker of value.workers ?? []) if (worker.sessionId) ctx.workers.add(worker.sessionId);
  for (const item of value.results ?? []) remember(ctx, item);
}

async function waitCurrentIdle(ctx, session, timeout = 120_000) {
  assert.ok(page.url().includes(`/cc-agent/${session}`), '空闲判断必须位于目标会话页面');
  if (session === ctx.lead) await waitSessionIdle(page, session, timeout);
  // Worker 被普通侧栏过滤；等当前页面加载出编辑器，再观察真实停止按钮消失。
  await seen(page.locator('[contenteditable="true"]').first(), '会话编辑器未载入', 30_000);
  await page.getByRole('button', { name: '停止生成', exact: true }).first().waitFor({ state: 'hidden', timeout });
}

async function call(ctx, name, params, match, session = ctx.lead) {
  await go(page, `#/cc-agent/${session}`);
  await waitCurrentIdle(ctx, session);
  const old = new Map();
  for (const value of await results()) {
    const key = JSON.stringify(value);
    old.set(key, (old.get(key) ?? 0) + 1);
  }
  await sendChatMessage(page, `acc 验收：只调用一次 ${name}，参数严格为 ${JSON.stringify(params)}。使用已有的真实工具（协同工具位于 kwork_orca；其他工具按既有包装发现）。不重试、不额外调用、不改参数、不改文件、不创建其他任务。完成后只回复 acc-done。`);
  const result = await until(async () => {
    const counts = new Map();
    const values = await results();
    values.forEach((value) => remember(ctx, value));
    return values.find((value) => {
      const key = JSON.stringify(value);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return count > (old.get(key) ?? 0) && (match(value) || value.ok === false || typeof value.error === 'string');
    });
  }, `${name} 没有返回预期原始工具结果`, 180_000);
  await waitCurrentIdle(ctx, session);
  return result;
}
function success(value) {
  assert.equal(value.ok, true, `工具失败：${JSON.stringify(value)}`);
  return value;
}
async function queue(ctx, worker) {
  return success(await call(ctx, 'get_worker_queue_status', { worker_id: worker.worker_id }, (v) => v.worker_id === worker.worker_id && Array.isArray(v.queue)));
}
async function createWorker(ctx, engine, initialTask) {
  const label = shortName('worker');
  const result = success(await call(ctx, 'create_worker', {
    role: label, label, agent: engine.agent, model: ctx.model,
    ...(initialTask ? { initial_task: initialTask } : {}),
  }, (v) => v.label === label && !!v.worker_session_id));
  assert.ok(result.worker_id);
  ctx.workers.add(result.worker_session_id);
  return result;
}
async function createLead(ctx, engine, projectKind) {
  const project = projectKind === 'SSH' ? await ensureFixtureSshProject(page) : await ensureFixtureProject(page);
  await openNewDraftForProject(page, project, { worktree: projectKind === 'SSH' ? null : false });
  await chooseEngine(page, engine.name);
  if (engine.agent === 'codex') ctx.model = (await chooseCodexGpt6Model(page)).id;
  else { await chooseModel(page, engine.model); ctx.model = engine.model; }
  await choosePermission(page, '完全访问');
  await sendChatMessage(page, 'acc 验收：只调用一次 kwork_orca 的 start_team，worker_permission_mode 填 auto。不创建 Worker、不改文件、不结束团队，只回复 acc-team-ready。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 60_000 });
  ctx.lead = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  await until(async () => (await results()).find((v) => v.ok && v.team_id), 'start_team 未返回成功');
  await waitSessionIdle(page, ctx.lead);
}
async function deleteExact(id) {
  await closeMenus(page);
  await go(page, `#/cc-agent/${id}`);
  await press(page.getByRole('button', { name: '更多操作', exact: true }).first());
  await press(page.getByRole('menuitem', { name: /^删除/ }).first());
  const dialog = page.getByRole('alertdialog');
  await seen(dialog, `会话 ${id} 删除确认框缺失`);
  await press(dialog.getByRole('button', { name: /^(删除|确认)/ }).first());
  await until(async () => !page.url().includes(`/cc-agent/${id}`), `会话 ${id} 未删除`, 20_000);
}
async function withCase(engine, projectKind, run) {
  const ctx = { lead: null, workers: new Set(), model: null };
  const failures = [];
  try { await createLead(ctx, engine, projectKind); await run(ctx); }
  catch (error) { failures.push(error); }
  finally {
    if (ctx.lead) {
      // 即使 create_worker 中途失败，也从公开工具找回已创建的 Worker。
      try { success(await call(ctx, 'list_workers', {}, (v) => Array.isArray(v.workers))); }
      catch (error) { failures.push(new Error(`清理前发现 Worker 失败：${error.message}`)); }
      try { success(await call(ctx, 'end_team', {}, (v) => v.instruction === 'Workflow ended. All workers have been archived.')); }
      catch (error) { failures.push(new Error(`结束 acc 团队失败：${error.message}`)); }
      for (const id of ctx.workers) {
        try { await deleteExact(id); } catch (error) { failures.push(new Error(`删除 acc Worker ${id} 失败：${error.message}`)); }
      }
      try { await deleteExact(ctx.lead); } catch (error) { failures.push(new Error(`删除 acc Lead 失败：${error.message}`)); }
    }
  }
  if (failures.length) throw new AggregateError(failures, failures.map((e) => e.message).join('\n'));
}

async function fillEditor(text) {
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await editor.type(text);
}
// 一次真实工具执行建立忙态；先排入用户消息，再点停止，使用产品已有的保留并暂停队列语义。
async function pausedWorker(ctx, engine, checkBusy = false) {
  const hold = shortName('hold');
  const worker = await createWorker(ctx, engine, `只用命令行工具执行一次 printf '${hold}'; sleep 90; printf '${hold}-end'，等待完成后只回复 acc-hold-done。不调用 send_to_lead，不改文件。`);
  if (checkBusy) {
    const busy = await queue(ctx, worker);
    assert.equal(busy.is_working, true);
    assert.equal(busy.will_queue, true);
  }
  await go(page, `#/cc-agent/${worker.worker_session_id}`);
  await seen(page.getByRole('button', { name: '停止生成', exact: true }).first(), 'Worker 没有进入运行态', 60_000);
  const anchor = `只回复 ${shortName('anchor')}，不调用工具。`;
  await fillEditor(anchor);
  await press(page.getByRole('button', { name: '排队发送', exact: true }).first());
  await seen(page.getByRole('region', { name: '待发送消息队列' }).getByText(anchor, { exact: true }).first(), '用户消息没有排队');
  await press(page.getByRole('button', { name: '停止生成', exact: true }).first());
  await seen(page.getByRole('button', { name: '继续发送队列消息', exact: true }).first(), '停止后队列没有暂停', 30_000);
  const state = await queue(ctx, worker);
  assert.equal(state.queue_paused, true);
  assert.equal(state.will_queue, true);
  assert.ok(state.queue.some((item) => item.source === 'user' && item.content === anchor));
  return worker;
}
async function enqueue(ctx, worker, message) {
  const sent = success(await call(ctx, 'send_to_worker', { target_session_id: worker.worker_session_id, message, delivery: 'queue' }, (v) => v.target_session_id === worker.worker_session_id && !!v.queued_message_id));
  assert.equal(sent.wake_kind, 'queued');
  return sent.queued_message_id;
}

for (const projectKind of ['AWB', 'SSH']) for (const engine of engines) {
  if (WEEKLY && (projectKind !== selectedProject || engine.name !== selectedEngine)) continue;
  const title = `${engine.name} / ${projectKind}`;
  test(acc.case('D-1947', `连续消息原子合并、过期消息拒绝及运行中替换（${title}）`), caseOptions('D-1947'), async () => withCase(engine, projectKind, async (ctx) => {
    const worker = await pausedWorker(ctx, engine);
    const first = `只回复 ${shortName('first')}。`;
    const second = `只回复 ${shortName('second')}。`;
    const mergedText = `只回复 ${shortName('merged')}，不调用工具。`;
    const ids = [await enqueue(ctx, worker, first), await enqueue(ctx, worker, second)];
    const beforeQueue = await queue(ctx, worker);
    const position = beforeQueue.queue.find((item) => item.queued_message_id === ids[0]).position;
    const merged = success(await call(ctx, 'merge_queued_messages', { worker_id: worker.worker_id, queued_message_ids: ids, message: mergedText }, (v) => v.merged_count === 2));
    assert.equal(merged.queued_message_id, ids[0]);
    assert.equal(merged.queue.length, beforeQueue.queue.length - 1);
    assert.equal(merged.queue.find((item) => item.queued_message_id === ids[0]).position, position);
    assert.equal(merged.queue.find((item) => item.queued_message_id === ids[0]).content, mergedText);
    assert.ok(!merged.queue.some((item) => item.queued_message_id === ids[1]));
    const stale = await call(ctx, 'merge_queued_messages', { worker_id: worker.worker_id, queued_message_ids: ids, message: first }, (v) => v.errorCode === 'QUEUE_CHANGED');
    assert.equal(stale.errorCode, 'QUEUE_CHANGED');
    assert.deepEqual((await queue(ctx, worker)).queue, merged.queue, '过期合并改变了队列');
    await go(page, `#/cc-agent/${worker.worker_session_id}`);
    await press(page.getByRole('button', { name: '继续发送队列消息', exact: true }).first());
    await seen(stream().getByText(mergedText.match(/acc-merged-[\da-f]+/)[0], { exact: true }).first(), '合并后的指令没有实际执行', 180_000);
    await waitCurrentIdle(ctx, worker.worker_session_id);
    assert.equal(await stream().getByText(mergedText.match(/acc-merged-[\da-f]+/)[0], { exact: true }).count(), 1, '合并指令重复执行');
    const token = shortName('replacement');
    await sendChatMessage(page, '只用命令行工具执行一次 sleep 120; printf acc-interrupt-old-end，命令超时设为 180000 毫秒，等待前台命令完成后只回复 acc-old-done，不回报 Lead、不启动后台任务。');
    await seen(page.getByRole('button', { name: '停止生成', exact: true }).first(), '替换前 Worker 没有运行', 30_000);
    const running = success(await call(ctx, 'get_session_runtime', { session_id: worker.worker_session_id }, (v) => v.session_id === worker.worker_session_id && 'phase' in v));
    assert.equal(running.active, true, 'interrupt 前公开 runtime 必须仍处于运行态');
    assert.equal(running.phase, 'running');
    const interrupted = success(await call(ctx, 'interrupt_worker', { target_session_id: worker.worker_session_id, message: `替换未完成任务：只回复 ${token}，不调用工具、不回报 Lead。` }, (v) => !!v.stop_outcome));
    assert.ok(interrupted.queued_message_id);
    assert.ok(['requested', 'waiting-for-safe-point'].includes(interrupted.stop_outcome), `必须实际请求运行中停止，不能把空闲投递当中断通过：${interrupted.stop_outcome}`);
    await go(page, `#/cc-agent/${worker.worker_session_id}`);
    const resume = page.getByRole('button', { name: '继续发送队列消息', exact: true }).first();
    if (interrupted.queue_paused) await press(resume);
    await seen(stream().getByText(token, { exact: true }).first(), '预留的替换任务未实际执行', 180_000);
    await waitCurrentIdle(ctx, worker.worker_session_id);
    const finalQueue = await queue(ctx, worker);
    assert.ok(!finalQueue.queue.some((item) => item.queued_message_id === interrupted.queued_message_id));
  }));

  test(acc.case('D-1948', `身份局部更新及真实忙碌/暂停/排队投影（${title}）`), caseOptions('D-1948'), async () => withCase(engine, projectKind, async (ctx) => {
    const worker = await pausedWorker(ctx, engine, true);
    const role = shortName('role');
    const roleResult = success(await call(ctx, 'update_worker', { worker_id: worker.worker_id, role }, (v) => v.instruction === 'Worker identity updated.'));
    assert.equal(roleResult.role, role);
    assert.equal(roleResult.label, worker.label);
    const label = shortName('label');
    const labelResult = success(await call(ctx, 'update_worker', { worker_id: worker.worker_id, label }, (v) => v.instruction === 'Worker identity updated.'));
    assert.equal(labelResult.label, label);
    assert.equal(labelResult.role, role);
    const message = `只回复 ${shortName('queued')}。`;
    const id = await enqueue(ctx, worker, message);
    const state = await queue(ctx, worker);
    assert.equal(state.queue_paused, true);
    assert.equal(state.will_queue, true);
    assert.equal(state.queued_count, state.queue.length);
    assert.ok(state.queue.some((item) => item.queued_message_id === id && item.content === message && item.source === 'lead'));
    const workers = success(await call(ctx, 'list_workers', {}, (v) => Array.isArray(v.workers))).workers;
    assert.ok(workers.some((item) => item.sessionId === worker.worker_session_id && item.role === role && item.label === label));
    await go(page, `#/cc-agent/${worker.worker_session_id}`);
    await seen(page.getByRole('region', { name: '待发送消息队列' }).getByText(message, { exact: true }).first(), '工具中的排队正文没有显示在 UI');
    await seen(page.getByRole('button', { name: '继续发送队列消息', exact: true }).first(), '工具暂停态与 UI 不一致');
  }));

  test(acc.case('D-1949', `Worker 读取所属 Lead 历史并按游标翻页（${title}）`), caseOptions('D-1949'), async () => withCase(engine, projectKind, async (ctx) => {
    const marker = shortName('history');
    await sendChatMessage(page, `这是持久历史口令 ${marker}，只回复 acc-history-recorded，不调用工具。`);
    await seen(stream().getByText('acc-history-recorded', { exact: true }).last(), '历史口令没有完成一轮', 120_000);
    await waitSessionIdle(page, ctx.lead);
    const worker = await createWorker(ctx, engine);
    const foreign = await createWorker(ctx, engine);
    const first = await call(ctx, 'read_lead_history', { worker_id: worker.worker_id, limit: 2 }, (v) => Array.isArray(v.messages) && 'has_more' in v, worker.worker_session_id);
    assert.equal(first.lead_session_id, ctx.lead);
    assert.equal(first.worker_id, worker.worker_id);
    assert.equal(first.messages.length, 2);
    assert.equal(first.has_more, true);
    assert.ok(first.next_cursor);
    const older = await call(ctx, 'read_lead_history', { worker_id: worker.worker_id, limit: 100, cursor: first.next_cursor }, (v) => Array.isArray(v.messages) && 'has_more' in v, worker.worker_session_id);
    assert.equal(older.lead_session_id, ctx.lead);
    assert.ok(older.messages.length > 0);
    assert.ok(older.messages.every((item) => !first.messages.some((recent) => recent.id === item.id)), '历史分页重复消息');
    assert.ok(JSON.stringify([...older.messages, ...first.messages]).includes(marker), '所属 Lead 的持久历史口令丢失');
    assert.ok(older.messages.every((item, index, all) => index === 0 || item.created_at >= all[index - 1].created_at), '页内历史没有按时间正序返回');
    const denied = await call(ctx, 'read_lead_history', { worker_id: foreign.worker_id, limit: 2 }, (v) => typeof v.error === 'string', worker.worker_session_id);
    assert.equal(typeof denied.error, 'string');
    assert.equal(denied.messages, undefined, '冒用其他 Worker id 泄露了历史');
  }));

  test(acc.case('D-1950', `运行配置 CAS、旧版本拒绝及跨引擎下一次发送（${title}）`), caseOptions('D-1950'), async () => withCase(engine, projectKind, async (ctx) => {
    const worker = await createWorker(ctx, engine);
    const read = () => call(ctx, 'get_session_runtime', { session_id: worker.worker_session_id }, (v) => Number.isInteger(v.runtime_generation) && 'phase' in v).then(success);
    const initial = await read();
    // 原值提交专门验证 CAS，不把它当作模型/思考/Fast 发生变化的证据。
    const patch = { model: initial.model, effort: initial.effort, fast: initial.fast };
    const applied = success(await call(ctx, 'set_session_runtime', { session_id: worker.worker_session_id, expected_generation: initial.runtime_generation, patch }, (v) => v.effective_boundary === 'next_send'));
    assert.ok(applied.runtime_generation > initial.runtime_generation);
    assert.equal(applied.model, initial.model);
    assert.equal(applied.effort, initial.effort);
    assert.equal(applied.fast, initial.fast);
    assert.equal(applied.harness, engine.agent);
    const stale = await call(ctx, 'set_session_runtime', { session_id: worker.worker_session_id, expected_generation: initial.runtime_generation, patch: { fast: true } }, (v) => v.errorCode === 'CONFLICT');
    assert.equal(stale.errorCode, 'CONFLICT');
    const unchanged = await read();
    assert.equal(unchanged.runtime_generation, applied.runtime_generation);
    assert.equal(unchanged.fast, initial.fast);
    assert.equal(unchanged.effort, initial.effort);
    const badRoute = await call(ctx, 'set_session_runtime', { session_id: worker.worker_session_id, expected_generation: unchanged.runtime_generation, patch: { provider: 'acc-invalid-provider' } }, (v) => v.errorCode === 'ROUTE_UNAVAILABLE');
    assert.equal(badRoute.errorCode, 'ROUTE_UNAVAILABLE');
    assert.equal((await read()).runtime_generation, unchanged.runtime_generation);
    const token = shortName('runtime');
    success(await call(ctx, 'send_to_worker', { target_session_id: worker.worker_session_id, message: `只回复 ${token}，不调用工具，不回报 Lead。` }, (v) => v.target_session_id === worker.worker_session_id && 'wake_kind' in v));
    await go(page, `#/cc-agent/${worker.worker_session_id}`);
    await seen(stream().getByText(token, { exact: true }).first(), '运行配置提交后下一次发送未完成', 180_000);
    await waitCurrentIdle(ctx, worker.worker_session_id);
    const afterSend = await read();
    assert.equal(afterSend.model, ctx.model);
    assert.equal(afterSend.harness, engine.agent);
    assert.equal(afterSend.fast, initial.fast);
    assert.equal(afterSend.effort, initial.effort);
    // 切到另一个引擎的真实 Server 目录模型，再发一轮落实交接意图。
    const other = engines.find((item) => item.agent !== engine.agent);
    const catalog = (await (await node()).must('agent_capabilities', { agent: other.agent })).availableModels ?? [];
    const otherModel = other.agent === 'codex'
      ? catalog.find((item) => item.id === 'gpt-6-luna') ?? catalog.find((item) => item.id === 'gpt-6-sol')
      : catalog.find((item) => item.id === other.model);
    assert.ok(otherModel, `Server 目录缺少 ${other.name} 验收模型`);
    const switched = success(await call(ctx, 'set_session_runtime', {
      session_id: worker.worker_session_id, expected_generation: afterSend.runtime_generation,
      patch: { harness: other.agent, model: otherModel.id, effort: other.agent === 'codex' ? 'medium' : null, fast: false },
    }, (v) => v.effective_boundary === 'next_send'));
    assert.ok(switched.runtime_generation > afterSend.runtime_generation);
    const desired = switched.pending_mutation ?? switched;
    assert.equal(desired.harness, other.agent);
    assert.equal(desired.model, otherModel.id);
    const switchedToken = shortName('switched');
    success(await call(ctx, 'send_to_worker', { target_session_id: worker.worker_session_id, message: `只回复 ${switchedToken}，不调用工具，不回报 Lead。` }, (v) => v.target_session_id === worker.worker_session_id && 'wake_kind' in v));
    await go(page, `#/cc-agent/${worker.worker_session_id}`);
    await seen(stream().getByText(switchedToken, { exact: true }).first(), '切换引擎后下一轮没有完成', 180_000);
    await waitCurrentIdle(ctx, worker.worker_session_id);
    const effective = await read();
    assert.equal(effective.harness, other.agent);
    assert.equal(effective.model, otherModel.id);
    assert.equal(effective.pending_mutation, null, '下一次发送后仍残留切换意图');
  }));
}
