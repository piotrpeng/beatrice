// 壁纸：D-62 选内置壁纸后整个应用背后出现，恢复默认回到「无」。
import assert from 'node:assert/strict';
import { acc, after, app, before, closeMenus, go, detach, test } from './desktop.mjs';

let page;
let original;
before(async () => {
  ({ page } = await app());
  // 壁纸是本机全局外观设置：开跑前记下原值，收尾按原值放回。
  original = await page.evaluate(() => window.electronAPI.appearanceSettings.getSync());
  assert.ok(original, '准备失败：读不到本机外观设置');
});
after(async () => {
  try {
    if (page && original) {
      await page.evaluate((o) => window.electronAPI.appearanceSettings.setPatch({
        wallpaperId: o.wallpaperId,
        wallpaperMotion: o.wallpaperMotion,
        wallpaperOverlay: o.wallpaperOverlay,
        wallpaperVisibility: o.wallpaperVisibility ?? null,
        wallpaperBlur: o.wallpaperBlur ?? null,
      }), original);
    }
  } finally {
    await detach();
  }
});

const SETTINGS = '#/settings?tab=general';
const SCENE = 'Kwork · 蔷薇庭园';

const option = (name) => page.getByRole('radio', { name, exact: true });
const slider = (name) => page.getByRole('slider', { name, exact: true });
const htmlData = (key) => page.evaluate((k) => document.documentElement.dataset[k] ?? null, key);

async function openSettings() {
  await closeMenus(page);
  await go(page, SETTINGS);
  await option('无').waitFor();
}

async function waitFor(fn, expected, label) {
  const deadline = Date.now() + 10_000;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last === expected) return;
    await page.waitForTimeout(200);
  }
  assert.equal(last, expected, label);
}

test(acc.case('D-62', '选内置壁纸后整个应用背后出现，恢复默认回到「无」'), async () => {
  await openSettings();
  await option(SCENE).click();
  await waitFor(() => option(SCENE).getAttribute('aria-checked'), 'true', '点了蔷薇庭园却没有选中');
  await waitFor(() => htmlData('wallpaperActive'), 'true', '选了壁纸，应用背景没有切到壁纸');
  const image = await page.evaluate(() =>
    document.documentElement.style.getPropertyValue('--app-wallpaper-image'));
  assert.match(image, /cindy-window/, `壁纸图片不是蔷薇庭园：${image}`);

  // 切到别的页面，壁纸是整个应用的背景，不只在设置页。
  await go(page, '#/cc-agent/new');
  await waitFor(() => htmlData('wallpaperActive'), 'true', '离开设置页后壁纸消失了');
  await openSettings();
  assert.equal(await option(SCENE).getAttribute('aria-checked'), 'true', '回到设置后蔷薇庭园不是选中态');

  // 字体等设置项也有「恢复默认」，只点壁纸区里的那个。
  await page.locator('#settings-search-settings-appearance-wallpaper')
    .getByRole('button', { name: '恢复默认', exact: true }).click();
  await waitFor(() => option('无').getAttribute('aria-checked'), 'true', '恢复默认后没有回到「无」');
  await waitFor(() => htmlData('wallpaperActive'), null, '恢复默认后背景仍是壁纸');
});
