// Team · 动效对齐 Multica · 面板进退场（桌面）：D-1877 任务预览从右滑入、Esc 后先退场再卸；D-1878 批量操作条（任务列表、项目页）上升进场、取消勾选后退场；
// D-1879 任务详情属性栏 Ctrl+/ 收起、展开是宽度过渡；D-1881 系统开「减少动态效果」时预览没有入场动画、Esc 当场消失。D-1880 另在别的文件。
// 动画、宽度、退场态都用页内逐帧采样（requestAnimationFrame）读计算样式，不靠肉眼。团队空间、任务、项目经控制面 /team/v1 对外接口准备，收尾删。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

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

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const createProject = (space) => api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token) };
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

const blur = () => page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());

async function chooseMode(name) {
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}

/**
 * 页内逐帧采样：每帧记下 selector 命中的第一个元素的 data-state、动画名、动画时长、pointer-events、宽度（没命中记 null）。
 * 先开采样、再跑 act、再等 settleMs，返回 act 开始的时刻和这之后的所有帧；时间戳同一个页内时钟。
 */
async function sample(selector, act, settleMs = 900) {
  await page.evaluate((sel) => {
    const frames = [];
    window.__motionFrames = frames;
    const tick = () => {
      const el = document.querySelector(sel);
      if (!el) frames.push({ t: performance.now(), el: null });
      else {
        const cs = getComputedStyle(el);
        frames.push({
          t: performance.now(),
          el: { state: el.getAttribute('data-state'), anim: cs.animationName, dur: cs.animationDuration, pe: cs.pointerEvents, width: el.getBoundingClientRect().width },
        });
      }
      window.__motionRaf = requestAnimationFrame(tick);
    };
    tick();
  }, selector);
  const t0 = await page.evaluate(() => performance.now());
  await act();
  await page.waitForTimeout(settleMs);
  const frames = await page.evaluate(() => {
    cancelAnimationFrame(window.__motionRaf);
    return window.__motionFrames;
  });
  return { t0, frames: frames.filter((f) => f.t >= t0) };
}

/** 退场：采样里出现过 closed 态（带退场动画、点不到），之后元素消失；返回消失用了多久 */
function assertExit(t0, frames, exitAnim, label) {
  const closed = frames.find((f) => f.el?.state === 'closed');
  assert.ok(closed, `${label}：没有出现退场态（data-state=closed），元素是直接消失的`);
  assert.ok(closed.el.anim.includes(exitAnim), `${label}：退场态没有退场动画，动画名是「${closed.el.anim}」`);
  assert.equal(closed.el.pe, 'none', `${label}：退场期间还点得到它（pointer-events=${closed.el.pe}）`);
  const gone = frames.find((f) => f.el === null && f.t > closed.t);
  assert.ok(gone, `${label}：0.9 秒后元素还在页面上`);
  assert.ok(gone.t - t0 < 500, `${label}：退场用了 ${Math.round(gone.t - t0)}ms，超过 0.5 秒`);
}

const peekPanel = () => page.getByRole('complementary', { name: '任务预览', exact: true });
const PEEK = 'aside[aria-label="任务预览"]';

/** 打开列表视图，鼠标放到那一行上按空格；返回采样（含入场） */
async function openPeek(space, issue) {
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const row = page.locator(`[data-issue-id="${issue.id}"]`);
  await row.waitFor();
  await blur();
  await row.hover();
  return sample(PEEK, () => page.keyboard.press('Space'), 700);
}

test(acc.case('D-1877', '任务列表里把指针放在一行上按空格打开预览 → 预览面板带从右滑入的入场动画；按 Esc → 面板先进入退场态（此时点不到它），0.5 秒内从页面上消失'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const { frames } = await openPeek(space, issue);
  const entering = frames.find((f) => f.el?.state === 'open' && f.el.anim.includes('team-slide-in-right'));
  assert.ok(entering, `预览打开后没有看到从右滑入的入场动画：${JSON.stringify(frames.find((f) => f.el)?.el)}`);
  await peekPanel().waitFor();
  await blur();
  const out = await sample(PEEK, () => page.keyboard.press('Escape'));
  assertExit(out.t0, out.frames, 'team-slide-out-right', '预览');
});

test(acc.case('D-1878', '任务列表勾选一行 → 底部批量操作条带上升的入场动画出现；取消勾选 → 操作条进入退场态，0.5 秒内消失。项目页勾选一个项目，批量条同样有进退场'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const project = await createProject(space);

  // 任务列表：批量条（BatchToolbar）
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const row = page.locator(`[data-issue-id="${issue.id}"]`);
  await row.waitFor();
  await row.hover();
  const box = row.getByRole('checkbox');
  const bar = '[role="toolbar"][aria-label="批量操作"]';
  const entered = await sample(bar, () => box.check(), 700);
  assert.ok(entered.frames.some((f) => f.el?.state === 'open' && f.el.anim.includes('team-rise-in')), '任务列表勾选后批量条没有上升的入场动画');
  const left = await sample(bar, () => box.uncheck());
  assertExit(left.t0, left.frames, 'team-rise-out', '任务列表批量条');

  // 项目页：ListBatchBar
  await go(page, `#/team/${space.id}/projects`);
  const pick = page.getByRole('checkbox', { name: `选中 ${project.title}`, exact: true });
  await pick.waitFor();
  const listBar = '[role="toolbar"][aria-label^="已选"]';
  const pEntered = await sample(listBar, () => pick.check(), 700);
  assert.ok(pEntered.frames.some((f) => f.el?.state === 'open' && f.el.anim.includes('team-rise-in')), '项目页勾选后批量条没有上升的入场动画');
  const pLeft = await sample(listBar, () => pick.uncheck());
  assertExit(pLeft.t0, pLeft.frames, 'team-rise-out', '项目页批量条');
});

test(acc.case('D-1879', '任务详情（窗口够宽、属性栏常驻）按 Ctrl+/ 收起属性栏 → 收起过程中属性栏宽度落在 0 和原宽之间（是过渡、不是一下没了），0.5 秒内收完；再按一次同样以过渡展开回原宽'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  const dock = page.getByTestId('aside-dock');
  await dock.waitFor();
  const full = (await dock.boundingBox()).width;
  assert.ok(full > 200, `属性栏常驻时宽度只有 ${full}px，窗口不够宽或属性栏没常驻`);
  const DOCK = '[data-testid="aside-dock"]';
  const widths = (frames) => frames.map((f) => f.el?.width ?? 0);
  const settled = (frames, want, label) => {
    const w = widths(frames);
    const mid = w.filter((x) => x > 2 && x < full - 2);
    assert.ok(mid.length > 0, `${label}：宽度没有经过 0 和 ${Math.round(full)}px 之间的值，是一下跳变的：${w.slice(0, 12).map(Math.round)}`);
    assert.ok(Math.abs(w[w.length - 1] - want) <= 1, `${label}：最后宽度是 ${Math.round(w[w.length - 1])}px，应为 ${Math.round(want)}px`);
  };

  await blur();
  const closing = await sample(DOCK, () => page.keyboard.press('Control+/'), 700);
  settled(closing.frames, 0, 'Ctrl+/ 收起');
  const done = closing.frames.find((f) => (f.el?.width ?? 0) <= 1);
  assert.ok(done && done.t - closing.t0 < 500, `收起用了 ${done ? Math.round(done.t - closing.t0) : '>700'}ms，超过 0.5 秒`);

  const opening = await sample(DOCK, () => page.keyboard.press('Control+/'), 700);
  settled(opening.frames, full, 'Ctrl+/ 展开');
  const back = opening.frames.find((f) => Math.abs((f.el?.width ?? 0) - full) <= 1);
  assert.ok(back && back.t - opening.t0 < 500, `展开用了 ${back ? Math.round(back.t - opening.t0) : '>700'}ms，超过 0.5 秒`);
});

test(acc.case('D-1881', '系统开「减少动态效果」（Playwright 模拟 prefers-reduced-motion: reduce）→ 打开任务预览没有入场动画（动画时长为 0）、按 Esc 后面板当场消失；收尾恢复模拟'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    const { frames } = await openPeek(space, issue);
    const shown = frames.filter((f) => f.el);
    assert.ok(shown.length > 0, '减少动态效果下空格没有打开预览');
    for (const f of shown) {
      assert.ok(parseFloat(f.el.dur) === 0 || f.el.anim === 'none', `减少动态效果下预览还有入场动画：${f.el.anim} ${f.el.dur}`);
    }
    await peekPanel().waitFor();
    await blur();
    const out = await sample(PEEK, () => page.keyboard.press('Escape'), 400);
    const gone = out.frames.find((f) => f.el === null);
    assert.ok(gone, '减少动态效果下按 Esc 后 0.4 秒预览还在');
    assert.ok(gone.t - out.t0 < 150, `减少动态效果下预览没有当场消失，用了 ${Math.round(gone.t - out.t0)}ms`);
  } finally {
    await page.emulateMedia({ reducedMotion: null });
  }
});
