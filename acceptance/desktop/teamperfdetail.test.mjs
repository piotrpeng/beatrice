// Team · 性能 · 任务详情与对话（桌面）：D-1840 120 条评论只画可见的一段、滚到底看到最后一条；D-1841 评论链接定位到第 100 条；
// D-1842 120 条评论下评论框打字不卡；D-1844 评论打完立刻发送内容完整。
// D-1846 ~ D-1849 不写端到端（见用例清单）。团队空间、任务、评论经控制面对外接口准备，收尾删空间。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, test, USER } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const COMMENTS = 120;
const LATENCY_P90_MS = 150;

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

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
}

const composer = () => page.getByRole('textbox', { name: /^写评论/ });
const titleBox = () => page.getByRole('textbox', { name: '标题', exact: true });

async function openIssue(space, issue, query = '') {
  await go(page, `#/team/${space.id}/issues/${issue.id}${query}`);
  await titleBox().waitFor();
}

async function issueWithComments(count) {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const c = await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: `acc-评论 ${i} ${'字'.repeat(60)}` } });
    ids.push(String(c.id));
  }
  return { space, issue, ids };
}

/** 在 locator 里逐字打 text，量每次按键到下一帧画完的耗时，返回第 90 百分位（毫秒）。 */
async function typingP90(locator, text) {
  await locator.click();
  await page.evaluate(() => {
    window.__acc_lat = [];
    window.__acc_keydown = () => {
      const t = performance.now();
      requestAnimationFrame(() => setTimeout(() => window.__acc_lat.push(performance.now() - t), 0));
    };
    document.addEventListener('keydown', window.__acc_keydown, true);
  });
  let lat;
  try {
    await page.keyboard.type(text, { delay: 40 });
    await page.waitForTimeout(500);
  } finally {
    lat = await page.evaluate(() => {
      document.removeEventListener('keydown', window.__acc_keydown, true);
      return window.__acc_lat;
    });
  }
  assert.ok(lat.length >= text.length - 2, `只量到 ${lat.length} 次按键`);
  lat.sort((a, b) => a - b);
  return lat[Math.floor(lat.length * 0.9)];
}

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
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

test(acc.case('D-1840', `${COMMENTS} 条评论的任务只画可见的一段，滚到底能看到最后一条`), async () => {
  const { space, issue } = await issueWithComments(COMMENTS);
  await openIssue(space, issue);
  await page.locator('[data-comment-id]').first().waitFor();
  const mounted = await page.locator('[data-comment-id]').count();
  assert.ok(mounted > 0 && mounted < COMMENTS, `页面上有 ${mounted} 条评论节点，应少于 ${COMMENTS}`);
  const last = page.getByText(`acc-评论 ${COMMENTS - 1} `, { exact: false });
  await until(async () => {
    if (await last.first().isVisible().catch(() => false)) return true;
    await page.mouse.move(600, 400);
    await page.mouse.wheel(0, 4000);
    return false;
  }, '滚到底也没看到最后一条评论', 30_000);
});

test(acc.case('D-1841', `带 ?comment= 的地址打开 ${COMMENTS} 条评论的任务，第 100 条落在视口内`), async () => {
  const { space, issue, ids } = await issueWithComments(COMMENTS);
  await openIssue(space, issue, `?comment=${ids[99]}`);
  const target = page.locator(`[data-comment-id="${ids[99]}"]`);
  await until(async () => {
    const box = await target.first().boundingBox().catch(() => null);
    const vh = await page.evaluate(() => window.innerHeight);
    return box && box.y >= 0 && box.y < vh;
  }, '第 100 条评论没有画出来或不在视口内', 20_000);
});

test(acc.case('D-1842', `${COMMENTS} 条评论下新评论框连续打字，按键到出字的第 90 百分位 ≤ ${LATENCY_P90_MS}ms`), async () => {
  const { space, issue } = await issueWithComments(COMMENTS);
  await openIssue(space, issue);
  const p90 = await typingP90(composer(), 'acc-打字不卡测试一二三四五');
  assert.ok(p90 <= LATENCY_P90_MS, `评论框打字 p90 = ${p90.toFixed(0)}ms`);
});

test(acc.case('D-1844', '新评论框打完字不等停顿立刻点发送，发出的评论内容完整'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await composer().click();
  await page.keyboard.type('acc-立刻发送完整内容', { delay: 0 });
  // 真鼠标点：按下时编辑器失焦，失焦补交打的字；press 派发合成事件不移焦点，测不到这条路
  await page.getByRole('button', { name: '发送', exact: true }).last().click({ timeout: 5_000 });
  await until(async () => {
    const entries = (await api('GET', `/team/v1/issues/${issue.id}/timeline`)).entries ?? [];
    return entries.some((e) => e.type === 'comment' && String(e.content).trim() === 'acc-立刻发送完整内容');
  }, '服务端没有内容完整的那条评论');
});
