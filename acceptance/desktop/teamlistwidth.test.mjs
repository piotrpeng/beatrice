// Team 列宽：D-2026 收件箱与对话的列表栏共用一个宽度，拖一处两处都变，双击还原 320；
// D-2027 设置页左栏和 Team 主导航同宽（两边共用一份侧栏宽度）。
// 团队空间经控制面 /team/v1 对外接口准备，收尾删掉。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

let page;
const cleanups = [];

async function api(method, path, { token, body } = {}) {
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
  const r = await api('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id), name: String(r.user.display_name || r.user.username) };
}

async function createSpace(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

before(async () => {
  ({ page } = await app());
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

const switcher = () => page.getByRole('button', { name: '切换模式', exact: true });
const teamNav = () => page.getByRole('complementary', { name: '团队导航', exact: true });
const sidebarToggle = () => page.getByRole('button', { name: '切换侧边栏', exact: true });

/** 列表栏 / 分隔条的 data-testid 对应的 DOM 宽度（样式里写的像素值，不受屏幕缩放影响） */
const styleWidth = (testId) => page.getByTestId(testId).evaluate((el) => el.style.width);

/** 按住分隔条横向拖 dx 像素再松手 */
async function dragBy(locator, dx) {
  const box = await locator.boundingBox();
  assert.ok(box, '分隔条不可见');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 6 });
  await page.mouse.up();
}

test(acc.case('D-2026', '收件箱与对话的列表栏共用一个宽度：拖一处两处一起变，双击还原 320'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await go(page, '#/cc-agent');
  if ((await sidebarToggle().getAttribute('aria-expanded')) === 'false') await press(sidebarToggle());
  await switcher().waitFor();
  // 从默认值开始：清掉上次跑残留的列表宽度存档
  await page.evaluate(() => localStorage.removeItem('team.listWidth'));
  await go(page, `#/team/${space.id}/inbox`);
  await teamNav().waitFor();

  // 默认 320（收件箱和对话原来各自 360 / 280，统一后都是 320）
  await seen(page.getByTestId('inbox-list-pane'), '收件箱列表栏没出现');
  assert.equal(await styleWidth('inbox-list-pane'), '320px');

  // 收件箱里拖宽 60px → 380
  await dragBy(page.getByTestId('inbox-list-resize'), 60);
  assert.equal(await styleWidth('inbox-list-pane'), '380px', '收件箱拖动后宽度没变');

  // 切到对话页：同一个宽度，没有重新回到 320
  await go(page, `#/team/${space.id}/chat`);
  await seen(page.getByTestId('chat-list-pane'), '对话列表栏没出现');
  assert.equal(await styleWidth('chat-list-pane'), '380px', '对话列表没沿用收件箱拖过的宽度');

  // 在对话页双击还原 → 两边都回到 320
  await page.getByTestId('chat-list-resize').dblclick();
  assert.equal(await styleWidth('chat-list-pane'), '320px');
  await go(page, `#/team/${space.id}/inbox`);
  await seen(page.getByTestId('inbox-list-pane'), '收件箱列表栏没出现');
  assert.equal(await styleWidth('inbox-list-pane'), '320px', '双击还原后收件箱没跟着回到 320');
});

test(acc.case('D-2027', '设置页左栏和 Team 主导航同宽：在 Team 里把导航拖宽后点账号卡的齿轮进设置，设置左栏也是这个宽度'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await go(page, '#/cc-agent');
  if ((await sidebarToggle().getAttribute('aria-expanded')) === 'false') await press(sidebarToggle());
  await switcher().waitFor();
  await go(page, `#/team/${space.id}/inbox`);
  await teamNav().waitFor();
  const widthOf = async (locator) => (await locator.boundingBox()).width;
  const navBefore = await widthOf(teamNav());

  // 拖主导航右缘 60px
  const navBox = await teamNav().boundingBox();
  const handle = { x: navBox.x + navBox.width - 2, y: navBox.y + navBox.height / 2 };
  await page.mouse.move(handle.x, handle.y);
  await page.mouse.down();
  await page.mouse.move(handle.x + 60, handle.y, { steps: 6 });
  await page.mouse.up();
  const navAfter = await widthOf(teamNav());
  assert.ok(navAfter > navBefore + 40, `主导航没拖宽：${navBefore} → ${navAfter}`);

  try {
    // 点账号卡上的齿轮进设置：设置左栏和刚拖宽的主导航一样宽
    await press(page.getByRole('button', { name: '设置', exact: true }));
    const settingsMenu = page.getByRole('complementary', { name: '设置', exact: true });
    await settingsMenu.waitFor();
    const menu = await widthOf(settingsMenu);
    assert.ok(Math.abs(navAfter - menu) <= 2, `设置左栏（${menu}）和主导航（${navAfter}）不同宽`);
    await press(page.getByRole('button', { name: '返回', exact: true }));
    await teamNav().waitFor();
  } finally {
    // 还原主导航宽度，别把存档留在拖宽后的值
    await go(page, `#/team/${space.id}/inbox`);
    const box = await teamNav().boundingBox();
    await page.mouse.dblclick(box.x + box.width - 2, box.y + box.height / 2);
    await page.waitForFunction(() => localStorage.getItem('sidebar-width') === '260');
  }
});
