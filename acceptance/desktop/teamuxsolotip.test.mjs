// Team · 交互细节对齐 Multica：Solo 模式的提示框延迟不受 Team 改动影响。
// D-1894 Solo 侧栏「全部任务」段头的「新建项目」＋按钮仍是全局 Tip 的默认 500ms
// （ProjectsSection.tsx 里 <Tip text={t('ccAgent.sidebar.newProject')} side="bottom">，没有传 delay；
//  Team 的 TeamTip 另在 features/team 里固定 200ms，不碰全局 Tip）。
// 只读，不建任何数据。
import assert from 'node:assert/strict';
import { acc, after, app, before, closeMenus, detach, go, test } from './desktop.mjs';

let page;

before(async () => {
  ({ page } = await app());
});
after(async () => {
  await page?.mouse.move(0, 0).catch(() => {});
  await detach();
});

test(acc.case('D-1894', 'Solo 模式指针停在会话侧栏顶部带提示的图标按钮上 → 0.3 秒时还没有提示框，1 秒内出现（仍是原来的 500ms，不受 Team 改动影响）'), async () => {
  await closeMenus(page);
  await go(page, '#/cc-agent/new');
  const header = page.getByRole('button', { name: '全部任务', exact: true }).first();
  await header.waitFor({ timeout: 30_000 });
  const plus = page.locator('button[aria-label="新建项目"]').first();
  const tooltips = page.locator('[role="tooltip"]');

  // 先让指针离开、已有的提示框收掉，再从头计时
  await page.mouse.move(0, 0);
  await page.waitForTimeout(800);
  assert.equal(await tooltips.count(), 0, '指针离开后不该还有提示框');

  // ＋按钮只在段头悬停时才接收指针，先停到段头上
  await header.hover();
  await page.waitForTimeout(400);
  assert.equal(await tooltips.count(), 0, '指针只在段头上时不该有提示框');

  await plus.hover();
  const t0 = Date.now();
  while (Date.now() - t0 < 300) await page.waitForTimeout(20);
  assert.equal(await tooltips.count(), 0, '指针停在＋按钮上 0.3 秒时不该已经有提示框');

  let shownAt;
  while (Date.now() - t0 < 1000) {
    if ((await tooltips.count()) > 0) { shownAt = Date.now() - t0; break; }
    await page.waitForTimeout(20);
  }
  assert.ok(shownAt !== undefined, '指针停在＋按钮上 1 秒内没有出现提示框');
  assert.match((await tooltips.first().textContent()) ?? '', /新建项目/, '提示框文字不是「新建项目」');
});
