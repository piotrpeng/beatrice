// 截图超时后清掉可能残留在 Kwork-dev 主窗口上的视口模拟，打印当前内容区尺寸。
// 用法（本机）：node .agents/skills/kwork-ui-prototype/scripts/reset-viewport.mjs
// 窗口最小化时读到的尺寸不准；窗口打开后界面仍挤在一小块，让用户按 Ctrl+R。
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../../../client/package.json', import.meta.url));
const { chromium } = require('playwright-core');
const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !/[?&]\w+Window=1/.test(p.url()) && !p.url().startsWith('devtools'));
const s = await page.context().newCDPSession(page);
await s.send('Emulation.clearDeviceMetricsOverride');
await page.waitForTimeout(300);
console.log(JSON.stringify(await page.evaluate(() => ({ inner: [innerWidth, innerHeight], outer: [outerWidth, outerHeight] }))));
process.exit(0);
