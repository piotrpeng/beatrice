// 核对当前窗口。热复用仅在窗口仍是旧提交时刷新一次。
import { app, attach, detach, go } from '/workspace/acceptance/desktop/desktop.mjs';

const [sha, option] = process.argv.slice(2);
const readSha = () => document.querySelector('meta[name="kwork-selftest-sha"]')?.content;
if (option === '--route') {
  const hash = process.env.ACC_SELFTEST_READY_HASH;
  const selector = process.env.ACC_SELFTEST_READY_SELECTOR;
  if (!hash?.startsWith('#/') || !selector) throw new Error('请同时提供业务页 hash 和就绪选择器');
  try {
    const { page } = await app();
    const original = await page.evaluate(() => {
      delete window.__selftestReadySince;
      return location.hash;
    });
    try {
      await go(page, hash);
      await page.waitForFunction(({ sha, hash, selector }) => {
        const element = document.querySelector(selector);
        const ready = location.hash === hash &&
          document.querySelector('meta[name="kwork-selftest-sha"]')?.content === sha &&
          Boolean(element?.getClientRects().length) && getComputedStyle(element).visibility === 'visible';
        if (!ready) {
          delete window.__selftestReadySince;
          return false;
        }
        window.__selftestReadySince ??= performance.now();
        return performance.now() - window.__selftestReadySince >= 1000;
      }, { sha, hash, selector }, { timeout: 90000 });
    } finally {
      await page.evaluate(() => { delete window.__selftestReadySince; });
      await go(page, original || '#/');
    }
  } finally {
    await detach();
  }
} else {
  const { page, browser } = await attach();
  try {
    if (option === '--refresh' && await page.evaluate(readSha) !== sha) {
      await page.reload({ waitUntil: 'domcontentloaded' });
    }
    await page.waitForFunction(sha =>
      document.querySelector('meta[name="kwork-selftest-sha"]')?.content === sha &&
      document.querySelector('#root')?.childElementCount > 0, sha, { timeout: 15000 });
    await page.getByTestId('login-awb-submit').or(page.getByRole('link', { name: /^设置，当前用户：/ })).first()
      .waitFor({ state: 'visible', timeout: 60000 });
    if (option && option !== '--refresh') await page.screenshot({ path: option });
  } finally {
    await browser.close();
  }
}
