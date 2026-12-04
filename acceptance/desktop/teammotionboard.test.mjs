// Team · 动效对齐 Multica（桌面）· 看板：D-1880 拖着卡片经过的列底色高亮，Esc 取消后恢复。
// 团队空间、任务经控制面对外接口准备；收尾删团队空间。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';
import { dragHover } from './dnd.mjs';

let page;
let me;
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

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

async function until(pred, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(100);
  }
  assert.fail(label);
}

async function chooseMode(name) {
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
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

const column = (status) => page.locator(`section[data-status="${status}"]`);
const background = (status) => column(status).evaluate((el) => getComputedStyle(el).backgroundColor);

test(acc.case('D-1880', '看板拖一张「待办」卡片经过「进行中」列 → 那一列底色变成高亮色，与没经过的列不同；按 Esc 取消拖拽后恢复原底色'), async () => {
  const space = await createSpace();
  const card = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  const el = page.locator(`[data-issue-id="${card.id}"]`);
  await el.waitFor();
  await column('in_progress').waitFor();

  const idle = await background('in_progress');
  const others = await background('done');
  assert.equal(idle, others, '没拖动时「进行中」和「已完成」列底色本该一样（都是中性列底）');

  try {
    // 真鼠标：按下 → 越过 5px 起拖距离 → 慢慢移到「进行中」列上方，不松手
    await dragHover(page, el, column('in_progress'));
    await until(async () => (await background('in_progress')) !== idle, '拖着卡片经过「进行中」列，那一列底色没变（还是 ' + idle + '）');
    // 底色过渡（transition-colors）走完后，经过的列和没经过的列要有可见的差别
    await page.waitForTimeout(400);
    const over = await background('in_progress');
    assert.notEqual(over, idle, '过渡结束后高亮色又退回去了');
    assert.equal(await background('done'), others, '没经过的「已完成」列底色也变了');

    await page.keyboard.press('Escape');
    await until(async () => (await background('in_progress')) === idle, '按 Esc 取消拖拽后，「进行中」列底色没有恢复到 ' + idle);
  } finally {
    await page.mouse.up(); // 取消之后松手没有副作用；断言失败时也要把鼠标放开，免得影响后面的用例
  }
  const saved = await api('GET', `/team/v1/issues/${card.id}`);
  assert.equal(saved.status, 'todo', '按 Esc 取消拖拽后任务状态却变了');
});
