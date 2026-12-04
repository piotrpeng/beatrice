// 登录 / 账号状态：D-01、D-02、D-2279。
import assert from 'node:assert/strict';
import {
  CP_URL, PASSWORD, USER, acc, accName, admin, after, app, deleteSession, detach, ensureLoggedIn, go,
  newSession, node, onLoginPage, openProfileSettings, refocusWindow, sessionRow, sidebarProject, test,
  waitProjectInSidebar,
} from './desktop.mjs';

// node --test 不会自动退出：CDP 的 WebSocket 连接一直开着会把进程挂住，
// 每个测试文件跑完必须断开，否则 host_exec 那端要等到超时才回。
// 登出会让 marcus 名下所有 token 作废，且新 token 要等会话代数同步到节点（最长约 15 秒）才能用。
// 所以这个文件排在最后（文件名 zz-），结束时等 marcus 的 token 恢复可用再交还。
after(async () => {
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const r = await node().then((x) => x.rpc('whoami')).catch(() => null);
      if (r?.status === 200) break;
      await new Promise((res) => setTimeout(res, 2000));
    }
  } finally {
    await detach();
  }
});

test(acc.case('D-01', '服务器地址或密码填错提示登录失败，填对进主界面，登出回登录页'), async () => {
  const { page } = await app();
  const username = accName('tmp').replace(/-/g, '_');
  let created;
  try {
    // 登出会把这个账号的全部设备、全部已发 token 一起吊销（会话代数 +1）——marcus
    // 是共用测试账号，同时可能有别的用例 / 用户自己的客户端在用，不能反复登出它。
    // 「登出→回登录页」「填对→进主界面」这两段换成临时账号；只有下面这一次 marcus
    // 登出是把它带到登录页所必需的，后面全程不再对 marcus 做登出。
    created = await admin('admin_operator_create', {
      username,
      display_name: username,
      node_id: 'node_a',
    });
    const tmpPassword = String(created.initial_password);

    await openProfileSettings(page);
    await page.getByRole('button', { name: '退出登录' }).click();
    await page.waitForSelector('[data-testid="login-panel-awb"]', { timeout: 15_000 });

    // 填错密码——用 marcus 的账号名但密码是错的，登录失败不会吊销任何 token。
    await page.getByTestId('login-awb-server-url').fill(CP_URL);
    await page.getByPlaceholder('账号').fill(USER);
    await page.getByPlaceholder('密码').fill('这个密码肯定是错的');
    await page.getByTestId('login-awb-submit').click();
    const errorText = page.getByTestId('login-error-text');
    await errorText.waitFor({ state: 'visible', timeout: 10_000 });
    // 产品现状：wrong-password 走的是 IPC 抛错的原始英文技术信息（"Error invoking
    // remote method 'awb:login': ... login_failed"），不是 loginErrorMessage() 里
    // 映射的「账号或密码错误」——那段代码只认得 auth_invalid_credentials，实际抛出
    // 的错误码是 login_failed，没打中，兜底吐了原始 cleaned 字符串。清单只要求
    // 「提示登录失败」，这条原始信息确实提示了失败，所以不判红，但这是一处真实的
    // 粗糙用户体验，写进报告。
    assert.match(await errorText.innerText(), /error|invalid|failed|错误|失败|失效/i);

    // 填对密码——换成临时账号，不再碰 marcus。
    await page.getByPlaceholder('账号').fill(username);
    await page.getByPlaceholder('密码').fill(tmpPassword);
    await page.getByTestId('login-awb-submit').click();
    await page.waitForFunction(() => !location.hash.startsWith('#/login'), { timeout: 15_000 });
    assert.equal(await onLoginPage(page), false, '填对密码后应进入主界面');
    await page.getByRole('button', { name: '新建' }).first().waitFor({ state: 'visible', timeout: 10_000 });

    // 登出回登录页——登出的是临时账号，不影响 marcus 的会话。
    await openProfileSettings(page);
    await page.getByRole('button', { name: '退出登录' }).click();
    await page.waitForSelector('[data-testid="login-panel-awb"]', { timeout: 15_000 });
    assert.equal(await onLoginPage(page), true);
  } finally {
    if (created) {
      await admin('admin_operator_node_data_cleanup', {
        name: username,
        scopes: ['runtime', 'sessions', 'workspaces', 'isolation'],
      }).catch(() => {});
      await admin('admin_operator_delete', { name: username }).catch(() => {});
    }
    await ensureLoggedIn(page);
  }
});

test(acc.case('D-02', '管理员禁用账号后客户端回到登录页或给出提示'), async () => {
  const { page } = await app();
  const username = accName('tmp').replace(/-/g, '_');
  let created;
  try {
    created = await admin('admin_operator_create', {
      username,
      display_name: username,
      node_id: 'node_a',
    });
    const tmpPassword = String(created.initial_password);

    await openProfileSettings(page);
    await page.getByRole('button', { name: '退出登录' }).click();
    await page.waitForSelector('[data-testid="login-panel-awb"]', { timeout: 15_000 });
    await page.getByTestId('login-awb-server-url').fill(CP_URL);
    await page.getByPlaceholder('账号').fill(username);
    await page.getByPlaceholder('密码').fill(tmpPassword);
    await page.getByTestId('login-awb-submit').click();
    await page.waitForFunction(() => !location.hash.startsWith('#/login'), { timeout: 15_000 });
    assert.equal(await onLoginPage(page), false, '临时账号应能正常登录');

    await admin('admin_operator_set_active', { name: username, active: false });

    // 用户停在主界面时，客户端在窗口重新获得焦点时校验登录态（两次校验至少隔 10 秒）。
    let sawEffect = false;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !sawEffect) {
      await page.waitForTimeout(11_000);
      await refocusWindow(page);
      sawEffect = await page.getByText('登录已过期', { exact: true }).first()
        .waitFor({ timeout: 5000 }).then(() => true, () => false);
    }
    assert.equal(sawEffect, true, '账号被禁用后客户端应弹出「登录已过期」');
    await page.getByRole('button', { name: '重新登录', exact: true }).first().click();
    await page.waitForSelector('[data-testid="login-panel-awb"]', { timeout: 15_000 });
    await page.getByText(/账号不可用（可能已被禁用或删除）/).first().waitFor({ timeout: 5000 });
  } finally {
    if (created) {
      await admin('admin_operator_node_data_cleanup', {
        name: username,
        scopes: ['runtime', 'sessions', 'workspaces', 'isolation'],
      }).catch(() => {});
      await admin('admin_operator_delete', { name: username }).catch(() => {});
    }
    await ensureLoggedIn(page);
  }
});


test(acc.case('D-2279', '同一窗口 A → B → A 只显示当前账号的会话、项目和团队空间'), async () => {
  const { page } = await app();
  const accounts = [];
  let sessionId;
  let activeAccount;
  let space;

  async function createAccount() {
    const username = accName('tmp').replace(/-/g, '_');
    const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
    const account = { username, password: String(created.initial_password), project: accName('private-project') };
    accounts.push(account);
    const client = await node(account.username, account.password);
    await client.must('workspace_create', { name: account.project });
    return { ...account, client };
  }

  async function leave() {
    await openProfileSettings(page);
    await page.getByRole('button', { name: '退出登录' }).first().click();
    await page.getByTestId('login-panel-awb').waitFor({ timeout: 15_000 });
    activeAccount = undefined;
  }

  async function signIn(account) {
    activeAccount = account.username;
    await page.getByTestId('login-awb-server-url').fill(CP_URL);
    await page.getByPlaceholder('账号').fill(account.username);
    await page.getByPlaceholder('密码').fill(account.password);
    await page.getByTestId('login-awb-submit').click();
    await page.getByRole('link', { name: `设置，当前用户：${account.username}` })
      .first().waitFor({ timeout: 25_000 });
    await go(page, '#/cc-agent/new');
  }

  async function requestSpace(method, client, id, body) {
    const response = await fetch(`${CP_URL}/team/v1/spaces${id ? `/${id}` : ''}`, {
      method,
      headers: { Authorization: `Bearer ${client.token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.ok(response.ok, `${method} 团队空间失败：${response.status}`);
    return response.status === 204 ? null : (await response.json()).result;
  }

  async function assertSpaceInSwitcher(name, visible) {
    await page.getByRole('button', { name: '切换模式', exact: true }).first().click();
    await page.getByRole('menuitem').first().waitFor();
    const item = page.getByRole('menuitem', { name: new RegExp(name) });
    if (visible) await item.waitFor({ state: 'visible' });
    else assert.equal(await item.count(), 0, '另一个账号的团队空间不应出现在切换器');
    await page.keyboard.press('Escape');
  }

  let accountA;
  try {
    accountA = await createAccount();
    const accountB = await createAccount();
    const name = accName('private-space');
    space = await requestSpace('POST', accountA.client, null, { name, slug: name });

    await leave();
    await signIn(accountA);
    await waitProjectInSidebar(page, accountA.project);
    sessionId = await newSession(page, accountA.project, 'acc：请只回复 OK');
    await sessionRow(page, sessionId).waitFor({ state: 'visible' });
    await assertSpaceInSwitcher(name, true);

    await leave();
    await signIn(accountB);
    await waitProjectInSidebar(page, accountB.project);
    assert.equal(await sidebarProject(page, accountA.project).count(), 0);
    assert.equal(await sessionRow(page, sessionId).count(), 0);
    await assertSpaceInSwitcher(name, false);

    await leave();
    await signIn(accountA);
    await waitProjectInSidebar(page, accountA.project);
    await sessionRow(page, sessionId).waitFor({ state: 'visible' });
    assert.equal(await sidebarProject(page, accountB.project).count(), 0);
    await assertSpaceInSwitcher(name, true);
  } finally {
    const failures = [];
    const cleanup = async (operation) => {
      try { await operation(); } catch (error) { failures.push(error); }
    };
    if (sessionId) await cleanup(async () => {
      if (activeAccount !== accountA.username) {
        if (!(await onLoginPage(page))) await leave();
        await signIn(accountA);
      }
      await go(page, '#/cc-agent/new');
      await deleteSession(page, sessionId);
    });
    if (activeAccount && !(await onLoginPage(page))) await cleanup(leave);
    if (space) await cleanup(async () => {
      const client = await node(accountA.username, accountA.password);
      await requestSpace('DELETE', client, space.id);
    });
    for (const { username } of accounts) {
      await cleanup(() => admin('admin_operator_node_data_cleanup', {
        name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'],
      }));
      await cleanup(() => admin('admin_operator_delete', { name: username }));
    }
    await cleanup(() => ensureLoggedIn(page));
    if (failures.length) throw new AggregateError(failures, '换账号用例收尾失败');
  }
});
