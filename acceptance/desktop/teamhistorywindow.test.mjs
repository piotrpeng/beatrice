// D-2211：长 Team 对话的可见原生回复与 CP 用户/附件按同一历史窗口翻页；真实运行，不注入事件或 renderer store。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, deleteGitlabRepo, detach, gitlabEmployeeEnv, gitlabRepo, go, node, press, SSH_BASE, TEAM_MODEL, test, WEEKLY } from './desktop.mjs';

let page;
let token;
const weekly = { skip: !WEEKLY && '每周档' };
const input = () => page.getByRole('textbox', { name: '消息', exact: true });
const stream = () => page.locator('.msg-stream-items');
const scroller = () => page.locator('[data-scroll-container]').filter({ has: stream() }).last();
async function api(method, path, body) {
  const response = await fetch(`${CP_URL}/team/v1${path}`, { method, signal: AbortSignal.timeout(120_000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  assert.ok(response.ok && !data.error, `${method} ${path}: ${response.status} ${JSON.stringify(data).slice(0, 300)}`);
  return data.result;
}
async function until(read, matches, label, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  let value;
  while (Date.now() < deadline) {
    value = await read();
    if (matches(value)) return value;
    await page.waitForTimeout(200);
  }
  assert.fail(`${label}: ${JSON.stringify(value).slice(0, 300)}`);
}
async function idle(chat) {
  await until(() => api('GET', `/chats/${chat.id}/pending`), (state) => !state.run_id && !state.queued.length, '聊天没有收尾', 300_000);
}
async function fixture(engine, kind, run) {
  const title = accName('history-window');
  const space = await api('POST', '/spaces', { name: title, slug: title });
  let employee;
  let gitUrl;
  try {
    const { models } = await api('GET', `/spaces/${space.id}/models?engine=${engine}`);
    assert.ok(models.length, `${engine}没有模型`);
    employee = await api('POST', `/spaces/${space.id}/employees`, { name: accName('history-employee'), engine,
      model: models.find((model) => model.id === TEAM_MODEL)?.id ?? models[0].id, access: 'space',
      ...(kind === 'ssh' ? {} : { custom_env: gitlabEmployeeEnv() }) });
    const project = await api('POST', `/spaces/${space.id}/projects`, { title: accName('history-project') });
    let resource;
    if (kind === 'ssh') {
      assert.ok(process.env.ACC_SSH_PASSWORD, 'SSH矩阵需要ACC_SSH_PASSWORD');
      const host = accName('history-ssh');
      await api('POST', `/employees/${employee.id}/ssh-hosts`, { id: host, host: process.env.ACC_SSH_HOST ?? 'kwork-sshd-lab',
        port: Number(process.env.ACC_SSH_PORT ?? 22), user: process.env.ACC_SSH_USER ?? 'sshtest', auth: 'password', secret: process.env.ACC_SSH_PASSWORD });
      resource = { kind: 'ssh', ref: { host_id: host, dir: process.env.ACC_SSH_DIR ?? SSH_BASE } };
    } else {
      gitUrl = await gitlabRepo('history');
      resource = { kind: 'awb', ref: { source: 'git', git_url: gitUrl, ref: 'main' } };
    }
    await api('POST', `/projects/${project.id}/resources`, resource);
    const chat = await api('POST', `/spaces/${space.id}/chats`, { employee_id: employee.id, project_id: project.id, title });
    await run({ space, employee, chat });
  } finally {
    const errors = [];
    for (const cleanup of [() => go(page, '#/cc-agent'), () => api('DELETE', `/spaces/${space.id}`), ...(employee ? [
      () => admin('admin_operator_node_data_cleanup', { name: employee.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] }),
      () => admin('admin_operator_delete', { name: employee.username }),
    ] : []), ...(gitUrl ? [() => deleteGitlabRepo(gitUrl)] : [])]) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, '长历史窗口验收收尾失败');
  }
}
before(async () => { ({ page } = await app()); token = (await node()).token; });
after(async () => { await detach(); });

for (const engine of ['claude', 'codex']) for (const kind of ['awb', 'ssh']) {
  test(acc.case('D-2211', `长Team对话按页成对恢复用户、原生回复和附件，回退后不复活（${engine} · ${kind}）`), weekly, async () => {
    await fixture(engine, kind, async ({ space, chat }) => {
      const prefix = accName('history');
      const filename = `${prefix}-first.txt`;
      const upload = await fetch(`${CP_URL}/team/v1/spaces/${space.id}/blobs`, { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'X-Filename': filename, 'Content-Type': 'text/plain' }, body: prefix,
        signal: AbortSignal.timeout(30_000) });
      const uploaded = await upload.json();
      assert.ok(upload.ok && !uploaded.error, `附件上传失败：${JSON.stringify(uploaded)}`);
      // 每条请求创建真实运行；31轮>50条CP消息，回复留足高度避免“内容不足一屏”自动补齐掩盖回归。
      for (let index = 0; index < 31; index++) {
        const marker = `${prefix}-answer-${index}`;
        await api('POST', `/chats/${chat.id}/messages`, { locale: 'zh-CN', content: `${prefix}-question-${index}\n不要调用工具。先输出四行“行1”到“行4”，最后单独一行只写 ${marker}。`,
          attachment_ids: index === 0 ? [uploaded.result.id] : [] });
        await idle(chat);
        const newest = await api('GET', `/chats/${chat.id}/messages?limit=2`);
        assert.ok(newest.messages.some((message) => message.role === 'assistant' && message.content.includes(marker)), `第${index}轮没有真实完成`);
      }
      const latest = await api('GET', `/chats/${chat.id}/messages?limit=50`);
      assert.equal(latest.messages.length, 50);
      assert.equal(latest.has_more, true);
      const firstLoadedQuestion = latest.messages.find((message) => message.role === 'user');
      const firstLoadedIndex = Number(firstLoadedQuestion.content.match(/-question-(\d+)/)[1]);
      const answer = (index) => stream().locator('[data-message-client-id][data-role="assistant"]').filter({ hasText: new RegExp(`${prefix}-answer-${index}(?!\\d)`) });
      const question = (index) => stream().locator('[data-message-client-id][data-role="user"]').filter({ hasText: new RegExp(`${prefix}-question-${index}(?!\\d)`) });
      await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
      await page.reload(); // 冷 renderer/query cache；不读写产品内部对象。
      await input().waitFor();
      await answer(30).waitFor({ timeout: 60_000 });
      // 等首屏窗口扩到第一页用户边界，避免仅检查首次15条快速绘制时漏掉旧raw。
      await question(firstLoadedIndex).waitFor();
      // 可见DOM中的旧助手不能越过CP第一页的用户边界；正文raw仍全量留在main回放中。
      for (let index = 0; index < firstLoadedIndex; index++) {
        assert.equal(await answer(index).count(), 0, `第${index}轮助手先于对应用户页泄漏到信息流`);
      }
      await until(async () => {
        // 不要求所有已渲染助手在同一虚拟窗口里同时有用户DOM：窗口本身可能从一轮中间截起。
        // 回归判据是上面首屏不泄漏尚未取到metadata的旧回复，以及分页后最早轮的正文/附件可恢复。
        await scroller().evaluate((element) => { element.scrollTop = 0; element.dispatchEvent(new Event('scroll', { bubbles: true })); });
        return { question: await question(0).count(),
          answer: await answer(0).count(), file: await stream().getByText(filename, { exact: true }).count() };
      }, (state) => state.question > 0 && state.answer === 1 && state.file > 0, '上滚分页未成对恢复最早用户、回复及附件', 60_000);
      assert.equal(await answer(0).count(), 1);
      // 用真实消息菜单回退到较早回复，重新分页不能把已回退的尾轮复活。
      // CP消息行保留审计历史；回退的权威边界是原生分支generation，不是删除metadata。
      const beforeRollback = await api('GET', `/chats/${chat.id}/events?after_seq=0&limit=1`);
      const source = answer(0).last();
      await source.hover();
      await press(source.getByRole('button', { name: '更多消息操作', exact: true }));
      await press(page.getByRole('menuitem', { name: '回到此处', exact: true }));
      await press(page.getByRole('alertdialog').getByRole('button', { name: '回到此处', exact: true }));
      await until(() => api('GET', `/chats/${chat.id}/events?after_seq=0&limit=1`), (state) => state.generation !== beforeRollback.generation, '回退没有提交新的原生分支', 60_000);
      await page.reload();
      await input().waitFor();
      await until(async () => {
        await scroller().evaluate((element) => { element.scrollTop = 0; element.dispatchEvent(new Event('scroll', { bubbles: true })); });
        assert.equal(await answer(30).count(), 0, '分页复活了回退后的回复');
        return { question: await question(0).count(), answer: await answer(0).count() };
      }, (state) => state.question > 0 && state.answer === 1, '回退分支重载后未恢复保留的首轮', 60_000);
    });
  });
}
