// D-1967：Team Codex 主停止级联到后台及嵌套子代理。只经公开 HTTP 与真实界面驱动。
import assert from 'node:assert/strict';
import {
  acc, accName, admin, after, app, before, CP_URL, deleteGitlabRepo, detach, gitlabEmployeeEnv, gitlabRepo, go, PASSWORD,
  press, SSH_BASE, TEAM_MODEL, test, USER, WEEKLY,
} from './desktop.mjs';

let page;
let token;
const cleanup = [];
const weekly = { skip: !WEEKLY && '每周档' };
async function api(method, path, body) {
  const response = await fetch(`${CP_URL}${path}`, {
    method, signal: AbortSignal.timeout(120_000),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json();
  assert.ok(response.ok && !json.error, `${method} ${path}: ${response.status} ${JSON.stringify(json).slice(0, 500)}`);
  return json.result;
}
async function until(read, matches, label, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (matches(last)) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(`${label}: ${JSON.stringify(last)?.slice(0, 1000)}`);
}
const input = () => page.getByRole('textbox', { name: '消息', exact: true });
const history = async (chat) => {
  const events = [];
  let afterSeq = 0;
  for (;;) {
    const result = await api('GET', `/team/v1/chats/${chat.id}/events?after_seq=${afterSeq}&limit=2000`);
    events.push(...result.events);
    if (result.events.length < 2000) return events;
    afterSeq = result.events.at(-1).seq;
    assert.ok(Number.isInteger(afterSeq), '事件分页没有返回真实 seq');
  }
};
const state = (chat) => api('GET', `/team/v1/chats/${chat.id}/pending`);
async function open(space, chat) {
  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  await input().waitFor();
}
async function send(text) {
  await input().fill(text);
  await press(page.getByRole('button', { name: '发送', exact: true }));
}
async function fixture(kind) {
  const name = accName('stop-subagents');
  const space = await api('POST', '/team/v1/spaces', { name, slug: name });
  let employee;
  cleanup.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    if (employee) {
      await admin('admin_operator_node_data_cleanup', { name: employee.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: employee.username });
    }
  });
  const { models } = await api('GET', `/team/v1/spaces/${space.id}/models?engine=codex`);
  assert.ok(models.length, 'Codex 没有可用模型');
  employee = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    name: accName('emp'), engine: 'codex', model: models.find((m) => m.id === TEAM_MODEL)?.id ?? models[0].id, access: 'space',
    ...(kind === 'ssh' ? {} : { custom_env: gitlabEmployeeEnv() }),
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { title: accName('project') });
  let resource;
  if (kind === 'ssh') {
    assert.ok(process.env.ACC_SSH_PASSWORD, 'SSH 矩阵必须配置 ACC_SSH_PASSWORD');
    const hostId = accName('sshhost');
    const user = process.env.ACC_SSH_USER ?? 'sshtest';
    await api('POST', `/team/v1/employees/${employee.id}/ssh-hosts`, {
      id: hostId, host: process.env.ACC_SSH_HOST ?? 'kwork-sshd-lab',
      port: Number(process.env.ACC_SSH_PORT ?? 22), user, auth: 'password', secret: process.env.ACC_SSH_PASSWORD,
    });
    resource = { kind: 'ssh', ref: { host_id: hostId, dir: process.env.ACC_SSH_DIR ?? (process.env.ACC_SSH_USER ? `/home/${user}` : SSH_BASE) } };
  } else {
    const gitUrl = await gitlabRepo('stop');
    cleanup.push(() => deleteGitlabRepo(gitUrl));
    resource = { kind: 'awb', ref: { source: 'git', git_url: gitUrl, ref: 'main' } };
  }
  await api('POST', `/team/v1/projects/${project.id}/resources`, resource);
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, {
    employee_id: employee.id, project_id: project.id, title: accName('stop-chat'),
  });
  // 另一个对话使用独立 scratch，避免同一个项目的目录锁把它排队。
  const other = await api('POST', `/team/v1/spaces/${space.id}/chats`, {
    employee_id: employee.id, title: accName('unaffected-chat'),
  });
  return { space, chat, other };
}
function turns(rows, runId) {
  const run = rows.filter((r) => r.run_id === runId);
  const root = run.find((r) => r.direction === 'outbound' && r.event.method === 'turn/start')?.event.params.threadId;
  const parents = new Map();
  const active = new Map();
  const spawned = new Set();
  for (const row of run) {
    if (row.direction !== 'inbound') continue;
    const { method, params: p = {} } = row.event;
    const thread = p.threadId ?? p.thread?.id;
    if (method === 'thread/started') {
      const parent = p.thread?.parentThreadId ?? p.thread?.source?.subAgent?.thread_spawn?.parent_thread_id;
      if (parent) parents.set(thread, parent);
    }
    const item = p.item ?? {};
    const children = item.type === 'subAgentActivity' && item.kind === 'started' ? [item.agentThreadId]
      : item.type === 'collabAgentSpawn' ? [...(item.receiverThreadIds ?? []), item.agentThreadId]
        : item.type === 'collabAgentToolCall' && /^spawn/i.test(item.tool ?? '') ? item.receiverThreadIds ?? [] : [];
    for (const child of children.filter(Boolean)) {
      parents.set(child, thread);
      if (method === 'item/completed') spawned.add(child);
    }
    const tid = p.turnId ?? p.turn?.id;
    if (method === 'turn/started' && tid) active.set(thread, tid);
    if (method === 'turn/completed' && active.get(thread) === tid) active.delete(thread);
  }
  const children = [...parents].filter(([, parent]) => parent === root).map(([child]) => child);
  const nested = [...parents].filter(([, parent]) => children.includes(parent)).map(([child]) => child);
  return { root, active, children, nested, spawned };
}
before(async () => {
  ({ page } = await app());
  token = String((await api('POST', '/auth/login', { username: USER, password: PASSWORD })).node_token);
});
after(async () => {
  const errors = [];
  for (const fn of cleanup.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try { if (page) await go(page, '#/cc-agent'); }
  finally { await detach(); }
  if (errors.length) throw new AggregateError(errors, '停止子代理验收收尾失败');
});
for (const kind of ['awb', 'ssh']) {
  test(acc.case('D-1967', `Team Codex 停止全部运行中子代理、后台及一层嵌套，隔离其他运行并可继续（${kind}）`), weekly, async () => {
    const { space, chat, other } = await fixture(kind);
    const otherAnswer = accName('unaffected');
    let runId;
    try {
      await open(space, chat);
      await send('这是停止验收。立即使用原生 spawn_agent 并行启动两个子代理，不要自己代做。第一个子代理也必须原生 spawn_agent 启动一个孙代理。所有子、孙代理持续调用工具：每轮执行 sleep 2 然后 echo acc-child-tick，至少持续 4 分钟；不允许用单条后台 Bash 或 exec 代替子代理。父代理不等待它们完成，让它们后台运行，自己循环执行 sleep 2 并检查子代理进度至少 4 分钟。不要提前结束或 close_agent。');
      const active = await until(() => state(chat), (s) => s.status === 'running', '目标运行没有开始');
      runId = active.run_id;
      const before = await until(() => history(chat), (rows) => {
        const t = turns(rows, runId);
        return t.children.filter((c) => t.active.has(c) && t.spawned.has(c)).length >= 2
          && t.nested.some((c) => t.active.has(c)) && t.active.has(t.root);
      }, '没有真实启动两个后台子代理和一个运行中的孙代理', 240_000);
      const owned = turns(before, runId);
      const expected = new Map(owned.active);
      await open(space, other);
      await send(`不要创建子代理，连续执行 24 次独立命令 sleep 5，每次完成后继续下一次，全部完成后只回复 ${otherAnswer}。`);
      const otherRun = await until(() => state(other), (s) => s.status === 'running', '隔离对照运行没有开始');
      await until(() => history(other), (rows) => rows.some((r) => r.run_id === otherRun.run_id
        && r.event.method === 'item/started' && r.event.params?.item?.type === 'commandExecution'), '对照运行没有真实执行工具');
      await open(space, chat);
      await input().fill('');
      await press(page.getByRole('button', { name: '停止', exact: true }));
      const stopped = await until(() => history(chat), (rows) => [...expected].every(([thread, tid]) => rows.some((r) =>
        r.run_id === runId && r.direction === 'inbound' && r.event.method === 'turn/completed'
        && r.event.params?.threadId === thread && r.event.params?.turn?.id === tid
        && r.event.params.turn.status === 'interrupted')), '父及所有活动子/孙 turn 没有真实中断', 60_000);
      for (const [thread, tid] of expected) assert.ok(stopped.some((r) => r.run_id === runId && r.direction === 'outbound'
        && r.event.method === 'turn/interrupt' && r.event.params?.threadId === thread && r.event.params?.turnId === tid), `缺少真实中断 RPC: ${thread}/${tid}`);
      assert.equal((await api('GET', `/team/v1/runs/${runId}`)).status, 'cancelled');
      assert.equal((await api('GET', `/team/v1/runs/${otherRun.run_id}`)).status, 'running', '停止波及另一个运行');
      await until(() => state(chat), (s) => !s.run_id, '停止后仍占用输入框', 30_000);
      const boundary = Math.max(...stopped.map((r) => r.seq));
      await page.waitForTimeout(6000);
      const afterStop = await history(chat);
      assert.ok(!afterStop.some((r) => r.run_id === runId && r.seq > boundary
        && (r.event.method === 'turn/started' || r.event.method === 'item/started')), '停止后仍有后续工具或自动续跑');
      const answer = accName('continued');
      await send(`不要恢复上次任务，不调用任何工具，只回复 ${answer}。`);
      await page.locator('.msg-stream-items').getByText(answer, { exact: true }).waitFor({ timeout: 180_000 });
      await open(space, other);
      await page.locator('.msg-stream-items').getByText(otherAnswer, { exact: true }).waitFor({ timeout: 180_000 });
      assert.equal((await api('GET', `/team/v1/runs/${otherRun.run_id}`)).status, 'completed');
    } finally {
      for (const current of [chat, other]) {
        const pending = await state(current);
        for (const id of new Set([pending.run_id, ...pending.queued.map((q) => q.run_id)].filter(Boolean))) {
          const run = await api('GET', `/team/v1/runs/${id}`);
          if (!['completed', 'failed', 'cancelled'].includes(run.status)) await api('POST', `/team/v1/runs/${id}/cancel`);
        }
      }
    }
  });
}
