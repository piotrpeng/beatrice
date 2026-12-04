// Team · 动效对齐 Multica · 加载（桌面）：D-1875 第一次进任务 / 项目 / 目标 / 收件箱页，数据回来之前画骨架、不空白、不先出空状态；
// D-1876 收件箱切详情时内容区顶部的进度条亮起、切完熄灭。（D-1877 ~ D-1883 的进退场动画不在这份文件。）
// 团队空间、数字员工、项目、目标、任务经控制面对外接口准备；临时号替我「收到通知」；收尾删团队空间、数字员工的 AI 账号和临时号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
let me;
let other;
const cleanups = [];

async function api(method, path, { token = me?.token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function login(username, password) {
  const r = await api('POST', '/auth/login', { token: null, body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

/** 临时号：在 acc- 空间里替我「收到通知」（别人指派任务给我，收件箱才有行）。整个文件共用一个 */
async function tempUser() {
  if (other) return other;
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  other = await login(username, String(created.initial_password));
  return other;
}

/** 我的 acc- 团队空间，临时号是成员；临时号给我指派 3 条任务 = 收件箱 3 条通知 */
async function createSpace() {
  const helper = await tempUser();
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  await api('POST', `/team/v1/spaces/${space.id}/members`, { body: { user_id: helper.userId, role: 'member' } });
  const issues = [];
  for (let n = 0; n < 3; n += 1) {
    issues.push(
      await api('POST', `/team/v1/spaces/${space.id}/issues`, {
        token: helper.token,
        body: { title: accName(`issue${n}`), assignee_type: 'member', assignee_id: me.userId },
      }),
    );
  }
  return { space, issues };
}

async function createEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

/**
 * 点侧栏导航进某一页，从点下去那一刻起每 16ms 看一眼内容区（<main>），直到真实内容出现后再多看 300ms。
 * 点击和采样器在同一次 evaluate 里启动：点击后 React 当场同步渲染，采样看不到点之前上一页的内容。
 * 每次采样归成一类：skeleton（有 [data-skeleton]）/ content（出现了这一页该有的东西）/ empty（出现了「还没有… / 暂无…」）/ blank（以上都不是）。
 */
async function visit(href, { text, selector }) {
  await page.evaluate(
    ({ href, text, selector }) => {
      const log = { samples: [], contentAt: null };
      window.__accLoad = log;
      const t0 = performance.now();
      const classify = () => {
        const main = document.querySelector('main');
        if (!main) return 'blank';
        if (main.querySelector('[data-skeleton]')) return 'skeleton';
        if (selector ? main.querySelector(selector) : main.innerText.includes(text)) return 'content';
        if (/还没有|暂无/.test(main.innerText)) return 'empty';
        return 'blank';
      };
      const timer = setInterval(() => {
        const state = classify();
        log.samples.push({ at: Math.round(performance.now() - t0), state });
        if (state === 'content' && log.contentAt === null) log.contentAt = log.samples.length;
        if (log.contentAt !== null && log.samples.length - log.contentAt >= 19) {
          clearInterval(timer);
          log.done = true;
        }
      }, 16);
      const link = document.querySelector(`aside[aria-label="团队导航"] a[href$="${href}"]`);
      if (!link) {
        clearInterval(timer);
        log.error = `侧栏里找不到 ${href} 的导航链接`;
        log.done = true;
        return;
      }
      link.click();
    },
    { href, text, selector },
  );
  await page.waitForFunction(() => window.__accLoad?.done === true, null, { timeout: 20_000, polling: 100 });
  return page.evaluate(() => window.__accLoad);
}

function assertLoad(log, what) {
  assert.ok(!log.error, log.error);
  const trail = log.samples.map((s) => `${s.at}ms:${s.state}`).join(' ');
  assert.ok(log.contentAt !== null, `${what}：一直没出现内容。${trail}`);
  const bad = log.samples.filter((s) => s.state === 'blank' || s.state === 'empty');
  assert.deepEqual(bad, [], `${what}：加载过程中出现了${bad.some((s) => s.state === 'blank') ? '空白' : '空状态'}。${trail}`);
}

test(acc.case('D-1875', '第一次进任务 / 项目 / 目标 / 收件箱页：每 16ms 取样，内容区要么骨架、要么真实内容，从不空白，也不先出空状态'), async () => {
  const { space, issues } = await createSpace();
  const emp = await createEmployee(space);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const goal = await api('POST', `/team/v1/spaces/${space.id}/goals`, {
    body: {
      title: accName('goal'),
      description: 'acc：验收用例，什么都不用做：不建任务、不改文件，不调 goal_submit / goal_stop，直接结束运行。',
      done_when: '提出人在这个目标下留言 `acc-done`。',
      token_budget: 1_000_000,
      owner_type: 'employee',
      owner_id: emp.id,
    },
  });
  // 这个空间是刚建的，缓存里没有它的任何列表：从没进过的页面都是「重启后第一次进」。先停在一个不取这四份数据的页面
  await go(page, `#/team/${space.id}/usage`);
  await page.locator('aside[aria-label="团队导航"]').waitFor();
  assertLoad(await visit('/issues', { text: issues[0].title }), '任务页');
  assertLoad(await visit('/projects', { text: project.title }), '项目页');
  assertLoad(await visit('/goals', { text: goal.title }), '目标页');
  assertLoad(await visit('/inbox', { selector: '[data-testid="inbox-row"]' }), '收件箱页');
});

test(acc.case('D-1876', '收件箱选中第一条后连按两次下键：切换过程中内容区顶部的进度条亮起过至少一次，切完 1 秒内熄灭'), async () => {
  const { space } = await createSpace();
  const rows = page.getByTestId('inbox-row');
  await go(page, `#/team/${space.id}/inbox`);
  await rows.nth(2).waitFor();
  assert.equal(await rows.count(), 3, '收件箱不是 3 条通知');
  await press(rows.first());
  const title = page.getByRole('textbox', { name: '标题', exact: true });
  await title.waitFor();
  await rows.first().focus(); // 详情载入可能拿走焦点，按键要落在列表里
  // 进度条的 data-team-nav-progress 用 MutationObserver 记：亮得再短也不会漏
  await page.evaluate(() => {
    const bar = document.querySelector('[data-team-nav-progress]');
    const seen = { on: false, log: [bar?.getAttribute('data-team-nav-progress')] };
    window.__accNav = seen;
    new MutationObserver(() => {
      const v = bar.getAttribute('data-team-nav-progress');
      seen.log.push(v);
      if (v === 'on') seen.on = true;
    }).observe(bar, { attributes: true, attributeFilter: ['data-team-nav-progress'] });
  });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const target = rows.nth(2);
  const deadline = Date.now() + 15_000;
  for (;;) {
    const text = await target.innerText();
    if ((await target.getAttribute('aria-current')) === 'true' && text.includes(await title.inputValue())) break;
    assert.ok(Date.now() < deadline, '连按两次下键后，高亮和右侧详情没有停在第 3 行');
    await page.waitForTimeout(100);
  }
  const lit = await page.evaluate(() => window.__accNav);
  assert.ok(lit.on, `切详情的过程中进度条一次都没亮过：${lit.log.join(' → ')}`);
  const off = await page
    .waitForFunction(() => document.querySelector('[data-team-nav-progress]')?.getAttribute('data-team-nav-progress') === 'off', null, { timeout: 1_000 })
    .then(() => true, () => false);
  assert.ok(off, '切完 1 秒后进度条还亮着');
});
