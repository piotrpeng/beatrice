// Team · 数字员工的工位（ADR-0028）：D-1817 详情页「工位」页签看它的工作目录、开终端；
// D-1818 SSH 项目：从任务执行记录「打开工位」直达这次运行的项目，看靶机上的目录、切到 Server 侧临时目录；
// D-1870 不派任务直接浏览它登记的 SSH 主机，改动记录写清进了哪、在哪开了终端；
// 团队空间、数字员工、它的工作区和里面的文件都经控制面 / 节点对外接口准备；收尾删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, fake, fileRow, go, PASSWORD, press, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const aiUsers = [];
const weekly = { skip: !WEEKLY && '每周档' };
const TARGET = { host: 'kwork-sshd-lab', user: 'sshtest', password: 'sshtest123' };

async function api(method, path, { token = me?.token, body, base = CP_URL } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await pred();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  assert.fail(`${label}${lastError ? `（最后一次：${lastError.message}）` : ''}`);
}

async function setup(instructions = '按任务描述做，不做别的。') {
  const login = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(login.node_token) };
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, instructions },
  });
  aiUsers.push(emp.username);
  return { space, emp };
}

before(async () => {
  ({ page } = await app());
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  for (const username of aiUsers) {
    try {
      await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: username });
    } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

const workspaceTab = () => page.getByTestId('employee-workspace');
const workspaceItem = (name) => workspaceTab().locator(`[data-workspace="${name}"]`);

/** 在工位终端里跑一条命令，等输出里出现 pattern，返回第一个分组。 */
async function terminalRun(command, pattern) {
  const term = page.getByTestId('employee-workspace-terminal').locator('.xterm');
  await term.waitFor({ timeout: 20_000 });
  const screen = async () => (await term.locator('.xterm-rows').innerText()).replace(/\n/g, '');
  const ready = Date.now() + 20_000;
  while (!(await screen()).trim() && Date.now() < ready) await page.waitForTimeout(300);
  await page.waitForTimeout(1000);
  await term.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type(`${command}\n`);
  return until(async () => (await screen()).match(pattern)?.[1], `终端里没等到 ${pattern}`);
}

test(acc.case('D-1817', '数字员工详情「工位」页签：看它的工作目录、打开文件、开终端'), async () => {
  // 员工的工作目录是它跑任务时在节点上建的（管理端不替数字员工建工作区）：派一条任务，跑着的时候看它的工位
  const { space, emp } = await setup(fake({ bash: 'sleep 600' }, { text: 'OK' }));
  await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), assignee_type: 'employee', assignee_id: emp.id },
  });
  cleanups.push(() => api('POST', `/team/v1/employees/${emp.id}/cancel-tasks`));
  const run = await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/runs?employee_id=${emp.id}&status=active`))
    .find((r) => r.status === 'running'), '派给它的任务没开跑', 120_000);
  const access = await until(async () => {
    const a = await api('POST', `/team/v1/employees/${emp.id}/workspace-access`, { body: { run_id: run.id } });
    return a.focus && a;
  }, '这次运行的工作目录没出现在工位里', 60_000);
  const ws = access.focus.workspace;
  await api('POST', '/rpc', {
    base: access.node.url,
    token: access.token,
    body: { jsonrpc: '2.0', id: 1, method: 'fs_write', params: { workspace: ws, path: 'acc-note.txt', content: 'acc-由测试写入' } },
  });

  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  await press(page.getByRole('tab', { name: '工位', exact: true }));
  await press(workspaceItem(ws));
  await press(fileRow(page, 'acc-note.txt'));
  await page.getByText('acc-由测试写入').first().waitFor({ timeout: 15_000 });

  await press(page.getByTestId('employee-workspace-terminal-toggle'));
  const who = await terminalRun('echo acc-who-$((1+1))-$(whoami)', /acc-who-2-(\S+)/);
  assert.match(who, /^awb_emp/, `终端里不是数字员工自己的 Linux 用户：${who}`);
  assert.notEqual(who, 'awb_marcus');
});

test(acc.case('D-1818', 'SSH 项目：从执行记录「打开工位」看靶机上的目录，再切到 Server 侧临时目录'), weekly, async () => {
  const { space, emp } = await setup();
  const hostId = accName('sshhost');
  const secret = accName('d1818');
  const dir = `/home/${TARGET.user}/${secret}`;
  await api('POST', `/team/v1/employees/${emp.id}/ssh-hosts`, {
    body: { id: hostId, host: TARGET.host, port: 22, user: TARGET.user, auth: 'password', secret: TARGET.password },
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, { body: { kind: 'ssh', ref: { host_id: hostId, dir } } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: {
      title: accName('issue'), status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id,
      description: `Using your SSH tools, on host \`${hostId}\` run \`mkdir -p ${dir}\` and write a file \`${dir}/${secret}.txt\` whose only content is \`${secret}\`. Do nothing else.`,
    },
  });
  const run = await until(async () => {
    const [latest] = [...(await api('GET', `/team/v1/issues/${issue.id}/runs`))].sort((a, b) => b.created_at.localeCompare(a.created_at));
    return latest && ['completed', 'failed', 'cancelled'].includes(latest.status) && latest;
  }, '运行没有结束', 480_000);
  assert.equal(run.status, 'completed', `运行没成功：${run.failure_reason} ${run.error ?? ''}`);
  cleanups.push(async () => {
    const access = await api('POST', `/team/v1/employees/${emp.id}/workspace-access`, { body: {} });
    await api('POST', '/rpc', {
      base: access.node.url,
      token: access.token,
      body: { jsonrpc: '2.0', id: 1, method: 'ssh_fs_delete', params: { host: hostId, path: dir } },
    });
  });

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const open = page.getByRole('button', { name: '打开工位', exact: true }).first();
  await open.waitFor({ state: 'attached', timeout: 20_000 });
  await press(open);
  await workspaceTab().waitFor({ timeout: 20_000 });
  const selected = workspaceTab().locator('[role="option"][aria-selected="true"]');
  await until(async () => (await selected.innerText()).includes(`${hostId}:${dir}`), '没有选中这次运行所在的 SSH 项目');
  await fileRow(page, `${secret}.txt`).waitFor({ timeout: 30_000 });

  await press(workspaceTab().getByRole('radio', { name: 'Server 侧临时目录', exact: true }));
  await until(async () => (await fileRow(page, `${secret}.txt`).count()) === 0, '切到 Server 侧临时目录后还显示靶机上的文件');
});

/** 先在靶机上登记，返回主机名和清理函数 */
async function registerTarget(emp) {
  const hostId = accName('sshhost');
  await api('POST', `/team/v1/employees/${emp.id}/ssh-hosts`, {
    body: { id: hostId, host: TARGET.host, port: 22, user: TARGET.user, auth: 'password', secret: TARGET.password },
  });
  return hostId;
}

async function revisionTexts() {
  await press(page.getByRole('tab', { name: '设置', exact: true }));
  await press(page.getByRole('tab', { name: '改动记录', exact: true }));
  const rows = page.locator('[data-revision-action^="workspace_"]');
  await rows.first().waitFor({ timeout: 15_000 });
  return rows.allInnerTexts();
}

test(acc.case('D-1870', '「工位」里直接浏览它登记的 SSH 主机，改动记录写清进了哪、在哪开了终端'), async () => {
  const { space, emp } = await setup();
  const hostId = await registerTarget(emp);
  const home = `/home/${TARGET.user}`;
  const note = `${accName('d1870')}.txt`;
  const access = await api('POST', `/team/v1/employees/${emp.id}/workspace-access`, { body: {} });
  const rpc = (method, params) =>
    api('POST', '/rpc', { base: access.node.url, token: access.token, body: { jsonrpc: '2.0', id: 1, method, params } });
  await rpc('ssh_fs_write', { host: hostId, path: `${home}/${note}`, content: 'acc-靶机家目录' });
  cleanups.push(() => rpc('ssh_fs_delete', { host: hostId, path: `${home}/${note}` }));

  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  await press(page.getByRole('tab', { name: '工位', exact: true }));
  const group = workspaceTab().locator('[data-workspace-group="host"]');
  await group.getByText('SSH 主机', { exact: true }).waitFor({ timeout: 20_000 });
  await press(group.locator(`[data-ssh-host="${hostId}"]`));
  await press(fileRow(page, note));
  await page.getByText('acc-靶机家目录').first().waitFor({ timeout: 30_000 });
  // 文件树在正文左边
  const tree = await workspaceTab().locator('.rsb-fbody-tree-pane').boundingBox();
  const body = await page.getByText('acc-靶机家目录').first().boundingBox();
  assert.ok(tree && body && tree.x + tree.width <= body.x + 1, '文件树不在正文左边');

  await press(page.getByTestId('employee-workspace-terminal-toggle'));
  const who = await terminalRun('echo acc-who-$((1+1))-$(whoami)', /acc-who-2-(\S+)/);
  assert.equal(who, TARGET.user, `远程终端不是靶机账号：${who}`);

  const where = `${hostId}:${home}`;
  const texts = await until(async () => {
    const all = await revisionTexts();
    return all.some((x) => x.includes(`打开了 ${where}`)) && all.some((x) => x.includes(`在 ${where} 开了终端`)) && all;
  }, '改动记录里没有进目录和开终端这两条', 20_000);
  assert.ok(texts.every((x) => !x.includes(emp.name)), '改动记录把操作人记成了数字员工');
});
