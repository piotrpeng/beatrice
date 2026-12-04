// 任务标签：D-37 新建标签打到会话上 → 按标签筛选只剩它，重启桌面后标签仍在 [A/S]；
// D-43 让 agent 自己给当前任务打标签 → 侧栏出现标签，按它筛选只剩这个会话 [A/S]。
// D-56 标签多于 7 个时右键菜单宽度正常，只显示 7 个色点和「更多标签」[A]。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import {
  APP_CHECKOUT, CDP_URL, CP_URL, WEEKLY, acc, after, app, before, chooseEngine, chooseModel, closeMenus, deleteSession, detach,
  ensureFixtureProject, ensureFixtureSshProject, go, openNewDraftForProject, press, sendChatMessage, sessionRow,
  sidebarProject,
  test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
const weekly = { skip: !WEEKLY && '每周档' };
let page;
let WS;
const created = [];
const tagsMade = new Set();

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
});

after(async () => {
  try {
    await filterByTag(null).catch(() => {});
    for (const id of created) await deleteSession(page, id).catch(() => {});
    for (const name of tagsMade) await deleteTag(name);
  } finally {
    await detach();
  }
});

const tagName = () => `acc-tag-${Math.random().toString(36).slice(2, 8)}`;

async function newSession(project, draft = {}) {
  // 侧栏的标签筛选会被记住，开着时没打该标签的新会话不显示。
  await filterByTag(null);
  await openNewDraftForProject(page, project, draft);
  // 草稿记住上次用的引擎，FAST_MODEL 是 Claude 的模型，先切过去。
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  await sendChatMessage(page, '只回复 OK，不要调用工具。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await waitSessionIdle(page, id);
  // 项目在侧栏的折叠状态会被记住，折叠着会话行就不渲染，右键不到。
  const header = sidebarProject(page, project);
  if ((await header.getAttribute('aria-expanded')) === 'false') await header.click();
  await sessionRow(page, id).waitFor({ timeout: 10_000 });
  return id;
}

/** 右键会话行 → 标签区「更多标签」→ 编辑器里新建标签（新建即选中当前任务）→ 完成。 */
async function createTagOn(id, name) {
  await closeMenus(page);
  await sessionRow(page, id).click({ button: 'right' });
  await press(page.getByRole('button', { name: '更多标签' }).first());
  const dialog = page.getByRole('dialog').filter({ hasText: '标签' }).last();
  await press(dialog.getByRole('button', { name: '添加标签' }).first());
  await dialog.getByLabel('名称').fill(name);
  await press(dialog.getByRole('button', { name: '创建' }).first());
  tagsMade.add(name);
  await press(dialog.getByRole('button', { name: '完成' }).first());
  await dialog.waitFor({ state: 'hidden' });
}

/** 侧栏「整理侧边栏 → 按标签筛选」选一个标签；传 null 清除筛选（「全部标签」）。 */
async function filterByTag(name) {
  const item = (re) => page.locator('[role^="menuitem"]').filter({ hasText: re }).first();
  const target = item(name ? new RegExp(`^${name}$`) : /^全部标签$/);
  let lastError;
  for (let i = 0; i < 4; i += 1) {
    await closeMenus(page);
    try {
      await page.getByRole('button', { name: /^整理侧边栏/ }).click({ force: true });
      const sub = item(/^按标签筛选/);
      await sub.waitFor({ timeout: 2000 });
      await sub.focus({ timeout: 2000 });
      await page.keyboard.press('ArrowRight');
      await target.waitFor({ timeout: 2000 });
      await target.focus({ timeout: 2000 });
      await page.keyboard.press('Enter');
      await closeMenus(page);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

/** 侧栏里当前看得见的会话行 id。 */
async function visibleSessionIds() {
  return page.locator('[data-sidebar-session-row="true"]').evaluateAll((rows) =>
    rows.filter((r) => r.getBoundingClientRect().height > 0).map((r) => r.getAttribute('data-session-id')));
}

async function assertOnlySessionWithTag(id, name) {
  await filterByTag(name);
  await sessionRow(page, id).waitFor({ timeout: 10_000 });
  const ids = await visibleSessionIds();
  assert.deepEqual(ids, [id], `按标签 ${name} 筛选后侧栏应只剩这个会话，实际：${ids.join(', ')}`);
  await filterByTag(null);
}

/** 标签编辑器里删掉某个标签（清理用）。删不掉就报错。 */
async function deleteTag(name) {
  await closeMenus(page);
  await filterByTag(null).catch(() => {});
  const any = page.locator('[data-sidebar-session-row="true"]').first();
  await any.click({ button: 'right' });
  await press(page.getByRole('button', { name: '更多标签' }).first());
  const dialog = page.getByRole('dialog').filter({ hasText: '标签' }).last();
  const edit = dialog.getByRole('button', { name: `编辑“${name}”` }).first();
  if (!(await edit.waitFor({ timeout: 3000 }).then(() => true, () => false))) {
    await closeMenus(page);
    return;
  }
  await press(edit);
  await press(dialog.getByRole('button', { name: '删除标签' }).first());
  // 删除确认是单独弹出的确认框，不在编辑弹层里。
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除标签' }).first());
  await edit.waitFor({ state: 'detached', timeout: 10_000 });
  await closeMenus(page);
}

/** 按标准命令重启 Kwork-dev（和 AGENTS.md 里的同一条），等它回来再附着。 */
async function restartDesktop() {
  await detach();
  execFileSync('bash', ['-lc', 'bun run restart:desktop:remote --region=global --isolated=dev'], {
    cwd: path.join(APP_CHECKOUT, 'client'),
    env: { ...process.env, AWB_PRODUCT_MODE: '1', AWB_CONTROL_PLANE_URL: CP_URL, AWB_ACC_NO_BACKGROUND_THROTTLE: '1' },
    stdio: 'ignore',
    timeout: 300_000,
  });
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const ok = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false);
    if (ok) {
      try {
        ({ page } = await app());
        await go(page, '#/cc-agent/new');
        await page.locator('[data-sidebar-session-row="true"]').first().waitFor({ timeout: 30_000 });
        return;
      } catch {
        await detach();
      }
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('重启后 180 秒内没能重新附着 Kwork-dev');
}

for (const [kind, gate] of [['AWB', weekly], ['SSH', weekly]]) {
  test(acc.case('D-37', `新建标签打到会话上，按标签筛选只剩它，重启桌面后仍在（${kind} 项目）`), gate, async () => {
    const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    const id = await newSession(project, kind === 'AWB' ? {} : { worktree: null });
    const name = tagName();
    await createTagOn(id, name);
    await sessionRow(page, id).getByLabel(name).first().waitFor({ timeout: 10_000 });
    await assertOnlySessionWithTag(id, name);

    await restartDesktop();
    await sessionRow(page, id).getByLabel(name).first().waitFor({ timeout: 30_000 });
    await assertOnlySessionWithTag(id, name);
  });
}

for (const [kind, gate] of [['AWB', weekly], ['SSH', weekly]]) {
  test(acc.case('D-43', `让 agent 给当前任务打标签，侧栏出现并能按它筛选（${kind} 项目）`), gate, async () => {
    const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    const id = await newSession(project, kind === 'AWB' ? {} : { worktree: null });
    const name = tagName();
    tagsMade.add(name);
    await sendChatMessage(page, `请用 kwork_helper 的 session_tags 工具给当前任务打上标签 ${name}（这个标签不存在就先创建）。做完只回复 DONE。`);
    await page.locator('.msg-stream-items').getByText('DONE', { exact: true }).first().waitFor({ timeout: 180_000 });
    await waitSessionIdle(page, id);
    await sessionRow(page, id).getByLabel(name).first().waitFor({ timeout: 30_000 });
    await assertOnlySessionWithTag(id, name);
  });
}

test(acc.case('D-56', '标签多于 7 个时，右键菜单只显示 7 个色点和「更多标签」，宽度不被撑开'), async () => {
  const id = await newSession(WS);
  await closeMenus(page);
  await sessionRow(page, id).click({ button: 'right' });
  await press(page.getByRole('button', { name: '更多标签' }).first());
  const dialog = page.getByRole('dialog').filter({ hasText: '标签' }).last();
  await dialog.getByRole('button', { name: '完成' }).first().waitFor();
  let count = await dialog.getByRole('button', { name: /^编辑“/ }).count();
  while (count < 8) {
    const name = tagName();
    await press(dialog.getByRole('button', { name: '添加标签' }).first());
    await dialog.getByLabel('名称').fill(name);
    await press(dialog.getByRole('button', { name: '创建' }).first());
    tagsMade.add(name);
    await dialog.getByRole('button', { name: `编辑“${name}”` }).first().waitFor();
    count += 1;
  }
  await press(dialog.getByRole('button', { name: '完成' }).first());
  await dialog.waitFor({ state: 'hidden' });

  await closeMenus(page);
  await sessionRow(page, id).click({ button: 'right' });
  const menu = page.getByRole('menu').last();
  const group = menu.getByRole('group', { name: '标签' });
  await group.getByRole('button', { name: '更多标签' }).waitFor();
  const dots = await group.getByRole('button').count();
  assert.equal(dots, 8, `标签区应是 7 个色点 + 「更多标签」，实际 ${dots} 个按钮`);
  const { width } = await menu.boundingBox();
  assert.ok(width <= 260, `右键菜单宽度应不超过 260px，实际 ${Math.round(width)}px`);
  await closeMenus(page);
});
