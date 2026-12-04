// Team 原生聊天。公共 HTTP 准备数据，真实界面发送和观察；不读写 renderer store / 产品内部对象。
import assert from 'node:assert/strict';
import {
  acc, accName, admin, after, app, before, CP_URL, deleteGitlabRepo, detach, ensureFixtureProject, gitlabEmployeeEnv, gitlabRepo, go,
  openNewDraftForProject, PASSWORD, press, SSH_BASE, TEAM_MODEL, test, USER, WEEKLY,
} from './desktop.mjs';

let page;
let token;
const cleanup = [];
const weekly = { skip: !WEEKLY && '每周档' };
const engines = ['claude', 'codex'];

function sshTarget() {
  const password = process.env.ACC_SSH_PASSWORD;
  assert.ok(password, 'SSH 矩阵运行前必须通过环境变量配置 ACC_SSH_PASSWORD');
  const user = process.env.ACC_SSH_USER ?? 'sshtest';
  const port = Number(process.env.ACC_SSH_PORT ?? 22);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'ACC_SSH_PORT 必须是有效端口');
  return {
    host: process.env.ACC_SSH_HOST ?? 'kwork-sshd-lab',
    port,
    user,
    password,
    dir: process.env.ACC_SSH_DIR ?? (process.env.ACC_SSH_USER ? `/home/${user}` : SSH_BASE),
  };
}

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

async function until(read, matches, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (matches(last)) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(`${label}: ${JSON.stringify(last)?.slice(0, 600)}`);
}

async function fixture(engine, projectKind) {
  const target = projectKind === 'ssh' ? sshTarget() : null;
  const name = accName('native');
  const space = await api('POST', '/team/v1/spaces', { name, slug: name });
  let employee;
  cleanup.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    if (employee) {
      await admin('admin_operator_node_data_cleanup', { name: employee.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: employee.username });
    }
  });
  const { models } = await api('GET', `/team/v1/spaces/${space.id}/models?engine=${engine}`);
  assert.ok(models.length, `${engine} 没有可用模型`);
  const model = models.find((m) => m.id === TEAM_MODEL)?.id ?? models[0].id;
  employee = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    name: accName('emp'), engine, model, access: 'space',
    ...(projectKind === 'awb' ? { custom_env: gitlabEmployeeEnv() } : {}),
  });
  let projectId;
  if (projectKind) {
    const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { title: accName('native-project') });
    projectId = project.id;
    let resource;
    if (projectKind === 'ssh') {
      const hostId = accName('sshhost');
      await api('POST', `/team/v1/employees/${employee.id}/ssh-hosts`, {
        id: hostId, host: target.host, port: target.port, user: target.user, auth: 'password', secret: target.password,
      });
      resource = { kind: 'ssh', ref: { host_id: hostId, dir: target.dir } };
    } else {
      const gitUrl = await gitlabRepo('native');
      cleanup.push(() => deleteGitlabRepo(gitUrl));
      resource = { kind: 'awb', ref: { source: 'git', git_url: gitUrl, ref: 'main' } };
    }
    await api('POST', `/team/v1/projects/${projectId}/resources`, resource);
  }
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, {
    employee_id: employee.id, title: accName('chat'), ...(projectId ? { project_id: projectId } : {}),
  });
  return { space, employee, chat };
}

const input = () => page.getByRole('textbox', { name: '消息', exact: true });
// 共享 MessageStream 已有可观察 DOM，避免为 Team 猜测新内部表示。
const stream = () => page.locator('.msg-stream-items');
const pending = () => page.locator('[aria-label="排队中的消息"]');
const open = async (space, chat) => {
  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  await input().waitFor();
};
const send = async (text) => {
  await input().fill(text);
  await press(page.getByRole('button', { name: '发送', exact: true }));
};
const state = (chat) => api('GET', `/team/v1/chats/${chat.id}/pending`);
const history = (chat) => api('GET', `/team/v1/chats/${chat.id}/events?after_seq=0&limit=2000`);
async function finished(chat) {
  for (let after = 0; ;) {
    const page = await api('GET', `/team/v1/chats/${chat.id}/events?after_seq=${after}&limit=2000`);
    if (page.events.some((e) => e.event.type === 'team_run_finished')) return true;
    if (page.next_cursor >= page.high_watermark) return false;
    after = page.next_cursor;
  }
}

async function pasteTextFile(name, text) {
  await input().evaluate((element, file) => {
    const data = new DataTransfer();
    data.items.add(new File([file.text], file.name, { type: 'text/plain' }));
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  }, { name, text });
  await page.getByRole('button', { name: `移除 ${name}`, exact: true }).waitFor();
}

before(async () => {
  ({ page } = await app());
  const login = await api('POST', '/auth/login', { username: USER, password: PASSWORD });
  token = String(login.node_token);
});
after(async () => {
  const errors = [];
  for (const fn of cleanup.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try { if (page) await go(page, '#/cc-agent'); }
  finally { await detach(); }
  if (errors.length) throw new AggregateError(errors, '原生聊天验收收尾失败');
});

for (const engine of engines) {
  for (const projectKind of ['awb', 'ssh']) {
  test(acc.case('D-1936', `原生聊天实时文字只出现一份，重载冷重放不重复、不显示控制事件（${engine} · ${projectKind}）`), weekly, async () => {
    const { space, chat } = await fixture(engine, projectKind);
    const answer = accName('native-answer');
    await open(space, chat);
    await send(`只回复 ${answer}，不要调用工具或添加解释。`);
    await stream().getByText(answer, { exact: true }).waitFor({ timeout: 300_000 });
    await until(() => history(chat), (s) => s.events.some((e) => e.event.type === 'team_run_finished'), '原始流没有完成');
    assert.equal(await stream().getByText(answer, { exact: true }).count(), 1, '原生正文和旧摘要重复显示');
    assert.doesNotMatch(await stream().innerText(), /team_run_started|team_run_finished/, '控制事件成了可见输出');
    await page.reload();
    await input().waitFor();
    await stream().getByText(answer, { exact: true }).waitFor({ timeout: 30_000 });
    assert.equal(await stream().getByText(answer, { exact: true }).count(), 1, '重载后重复显示原生正文');
    assert.doesNotMatch(await stream().innerText(), /team_run_started|team_run_finished/);
  });
  }

  test(acc.case('D-2091', `长对话离开再进来，之前的回复立刻在，不用等历史重新拉完（${engine}）`), weekly, async () => {
    const { space, chat } = await fixture(engine);
    const end = accName('reenter-end');
    await open(space, chat);
    // 逐字键入：fill 一次性写入带数字的整段文字时，输入框不认这份草稿、发送按钮一直灰着
    await input().click();
    await page.keyboard.type(`不要调用工具。写一篇约 3000 字的中文短文，主题随意；正文写完后另起一行，只写 ${end}。`);
    await press(page.getByRole('button', { name: '发送', exact: true }));
    await stream().getByText(end).first().waitFor({ timeout: 600_000 });
    // 长回复的原始事件超过一页，要翻到 high_watermark 才看得到 team_run_finished
    await until(() => finished(chat), Boolean, '长回复没有完成', 120_000);
    await go(page, `#/team/${space.id}/inbox`);
    await until(() => stream().count(), (n) => n === 0, '离开对话页后消息区还在');
    const started = Date.now();
    await open(space, chat);
    await stream().getByText(end).first().waitFor({ timeout: 30_000 });
    const elapsed = Date.now() - started;
    // 旧实现每次进页面都把整段历史从 0 重新分页拉完才显示，长对话要等好几秒。
    assert.ok(elapsed < 1500, `重新进入后 ${elapsed}ms 才显示之前的回复`);
  });

  test(acc.case('D-1937', `任务引用与文本附件送入原生聊天，引擎读取两处暗号，重载后正文和附件可见（${engine}）`), weekly, async () => {
    const { space, employee } = await fixture(engine);
    const issueCode = accName('issue-secret');
    const fileCode = accName('file-secret');
    const filename = `${accName('native-attachment')}.txt`;
    const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
      title: accName('reference'), status: 'backlog', assignee_type: 'employee', assignee_id: employee.id,
      suppress_run: true, description: `引用任务暗号：${issueCode}`,
    });
    await go(page, `#/team/${space.id}/issues/${issue.id}`);
    await press(page.getByRole('button', { name: '私聊', exact: true }));
    await input().waitFor();
    await page.locator(`[data-chat-issue-ref="${issue.id}"]`).getByText(issue.identifier).waitFor();
    await pasteTextFile(filename, `文件暗号：${fileCode}`);
    await send('读取引用任务描述里的暗号和所附文本文件里的暗号，只按「任务暗号|文件暗号」回复，不要解释。');
    const expected = `${issueCode}|${fileCode}`;
    await stream().getByText(expected, { exact: true }).waitFor({ timeout: 300_000 });
    const chat = await until(() => api('GET', `/team/v1/spaces/${space.id}/chats`),
      (rows) => rows.some((c) => c.issue_id === issue.id), '带引用的对话没有保存');
    const current = chat.find((c) => c.issue_id === issue.id);
    await open(space, current);
    await page.reload();
    await input().waitFor();
    await stream().getByText(expected, { exact: true }).waitFor();
    await stream().getByText(filename, { exact: true }).first().waitFor();
    assert.equal(await stream().getByText(expected, { exact: true }).count(), 1);
  });

  test(acc.case('D-1938', `原生聊天运行中排队，编辑回草稿，切换隔离，恢复后仍只发送一轮（${engine}）`), weekly, async () => {
    const { space, employee, chat } = await fixture(engine);
    const other = await api('POST', `/team/v1/spaces/${space.id}/chats`, { employee_id: employee.id, title: accName('other') });
    const draft = `只回复 ${accName('queue-answer')}`;
    await open(space, chat);
    await send('先用命令行执行 sleep 60，结束后只回复 acc-queue-first。');
    const active = await until(() => state(chat), (s) => s.status === 'running', '第一轮没有开始', 120_000);
    try {
      await send(draft);
      await pending().getByText(draft, { exact: true }).waitFor();
      const queued = await state(chat);
      assert.equal(queued.queued.length, 1);
      await press(pending().getByRole('button', { name: '编辑（放回输入框）', exact: true }));
      await until(() => input().textContent(), (text) => text === draft, '排队编辑没有恢复草稿');
      assert.deepEqual((await state(chat)).queued, []);
      await open(space, other);
      assert.equal(await input().textContent(), '', '另一个对话带上了前一个的草稿');
      await open(space, chat);
      await until(() => input().textContent(), (text) => text === draft, '切回来草稿丢失');
      await api('POST', `/team/v1/runs/${active.run_id}/cancel`);
      await until(() => state(chat), (s) => !s.run_id, '停止后第一轮还在运行', 60_000);
      await input().fill(draft);
      await press(page.getByRole('button', { name: '发送', exact: true }));
      await stream().getByText(draft.slice('只回复 '.length), { exact: true }).waitFor({ timeout: 300_000 });
      const { events } = await history(chat);
      // 只计真实 team_run_started，用户正文 / 摘要都不参与统计。
      assert.equal(new Set(events.filter((e) => e.event.type === 'team_run_started' && e.run_id !== active.run_id)
        .map((e) => e.run_id)).size, 1, '恢复草稿造成重复运行');
    } finally {
      const remaining = await state(chat);
      for (const id of new Set([active.run_id, remaining.run_id, ...remaining.queued.map((q) => q.run_id)].filter(Boolean))) {
        const run = await api('GET', `/team/v1/runs/${id}`);
        if (!['completed', 'failed', 'cancelled'].includes(run.status)) await api('POST', `/team/v1/runs/${id}/cancel`);
      }
    }
  });

  test(acc.case('D-1940', `模型不可用时原生聊天有可见失败，重载仍保留本轮输入（${engine}）`), weekly, async () => {
    const { space, employee, chat } = await fixture(engine);
    await api('PATCH', `/team/v1/employees/${employee.id}`, { model: 'acc-no-such-native-model' });
    await open(space, chat);
    const text = accName('native-input');
    await send(text);
    await until(() => history(chat), (s) => s.events.some((e) => e.event.type === 'team_run_finished'
      && e.event.status === 'failed'), '无效模型没有真实失败', 300_000);
    // 不约束失败卡片内部结构；原生流正文必须有用户可识别错误。
    const errorText = /失败|错误|不可用|无法|error|failed|unavailable/i;
    await until(() => stream().innerText(), (body) => errorText.test(body), '原生失败没有可见提示');
    await page.reload();
    await input().waitFor();
    await stream().getByText(text, { exact: true }).waitFor();
    await until(() => stream().innerText(), (body) => errorText.test(body), '重载后失败消失');
    assert.equal(await stream().getByText(text, { exact: true }).count(), 1, '失败输入重放重复');
  });

  test(acc.case('D-1939', `Team 对话不出现在 Solo 会话列表，原有 Solo 会话行仍在（${engine}）`), weekly, async () => {
    const project = await ensureFixtureProject(page);
    await openNewDraftForProject(page, project);
    await page.locator('[data-sidebar-session-row="true"]').first().waitFor();
    // 只采公共界面内容；本项不声称能证明 SQLite 从未写入（见清单单测项）。
    const soloIds = await page.locator('[data-sidebar-session-row="true"][data-session-id]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-session-id')));
    const { space, chat } = await fixture(engine);
    const marker = accName('team-only');
    await open(space, chat);
    await send(`只回复 ${marker}。`);
    await stream().getByText(marker, { exact: true }).waitFor({ timeout: 300_000 });
    await openNewDraftForProject(page, project);
    assert.equal(await page.locator('[data-session-id]').filter({ hasText: marker }).count(), 0, 'Team 原生对话漏进 Solo 会话列表');
    for (const id of soloIds) {
      const row = page.locator(`[data-sidebar-session-row="true"][data-session-id="${id}"]`);
      assert.equal(await row.count(), 1, '原有 Solo 会话消失');
    }
  });
}
