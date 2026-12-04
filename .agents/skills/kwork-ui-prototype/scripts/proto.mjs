// 界面原型：附着本机 Kwork-dev，把目标区域深拷贝一份浮在原位置，只改副本、截图，截完删掉副本、切回原地址。
// 真实节点（React 管的）一个都不碰，产品代码不改。
//
// 用法（本机，经 dev 锁排队）：
//   ACC_LOCK_OWNER="<会话标题>" ACC_LOCK_WAIT=60 sh acceptance/ci/dev_lock.sh \
//     node .agents/skills/kwork-ui-prototype/scripts/proto.mjs C:/Temp/ui-proto/<题目>/config.mjs
//
// config.mjs 默认导出：
//   {
//     out: 'C:/Temp/ui-proto/<题目>',            // 截图输出目录
//     shots: [{
//       name: 'inbox-A',                         // 文件名 <out>/<name>.png
//       hash: '#/team/<spaceId>/inbox',          // 可省：沿用上一张所在页面
//       waitFor: '[data-testid="inbox-row"]',    // 页面就绪的标志
//       target: '[data-testid="inbox-list-pane"]', // 要复制的区域
//       height: 345,                             // 可省：截到区域全高
//       mutate: (root, { bg }) => { ... },       // 可省：在副本上改；必须是自包含的箭头函数（在页面里执行，拿不到外部变量）
//     }],
//   }
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(new URL('../../../../client/package.json', import.meta.url));
const { chromium } = require('playwright-core');

const cfgPath = process.argv[2];
if (!cfgPath) {
  console.error('用法：node proto.mjs <config.mjs>');
  process.exit(2);
}
const cfg = (await import(pathToFileURL(resolve(cfgPath)).href)).default;
mkdirSync(cfg.out, { recursive: true });

const browser = await chromium.connectOverCDP(cfg.cdp ?? 'http://127.0.0.1:9222');
const pages = browser.contexts().flatMap((c) => c.pages());
// 主窗口：辅助窗口（资源用量等）的地址带 ?xxxWindow=1
const page = pages.find((p) => !/[?&]\w+Window=1/.test(p.url()) && !p.url().startsWith('devtools'));
if (!page) {
  console.error('没找到 Kwork-dev 主窗口');
  process.exit(1);
}
const original = page.url();

/** 在页面里执行：复制目标区域、浮在原位置、跑 mutate，返回区域位置 */
function overlay(targetSel, mutate) {
  document.getElementById('__ui_proto_overlay')?.remove();
  const target = document.querySelector(targetSel);
  if (!target) throw new Error('找不到目标区域：' + targetSel);
  const r = target.getBoundingClientRect();
  let el = target;
  let bg = 'rgba(0, 0, 0, 0)';
  while (el && (bg = getComputedStyle(el).backgroundColor) === 'rgba(0, 0, 0, 0)') el = el.parentElement;
  if (bg === 'rgba(0, 0, 0, 0)') bg = getComputedStyle(document.body).backgroundColor;
  const host = document.createElement('div');
  host.id = '__ui_proto_overlay';
  Object.assign(host.style, {
    position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px',
    zIndex: '2147483647', background: bg, overflow: 'hidden',
  });
  const clone = target.cloneNode(true);
  clone.style.width = '100%';
  clone.style.height = '100%';
  host.appendChild(clone);
  document.body.appendChild(host);
  if (mutate) mutate(clone, { bg });
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

/** 方法简写（mutate(root) {...}）的 toString 不是合法表达式，补成 function */
const fnSource = (fn) => {
  const src = fn.toString();
  return /^(async\s+)?(function\b|\(|[\w$]+\s*=>)/.test(src) ? src : 'function ' + src;
};

const log = [];
try {
  for (const shot of cfg.shots) {
    if (shot.hash) await page.evaluate((h) => { location.hash = h; }, shot.hash);
    if (shot.waitFor) await page.waitForSelector(shot.waitFor, { timeout: 10_000 });
    await page.waitForTimeout(shot.settle ?? 600);
    const expr = `(${overlay.toString()})(${JSON.stringify(shot.target)}, ${shot.mutate ? fnSource(shot.mutate) : 'null'})`;
    const rect = await page.evaluate(expr);
    await page.waitForTimeout(150);
    try {
      await page.screenshot({
        path: `${cfg.out}/${shot.name}.png`,
        clip: { x: rect.x, y: rect.y, width: rect.w, height: Math.min(shot.height ?? rect.h, rect.h) },
        timeout: 15_000,
      });
    } catch (e) {
      // 窗口最小化时截图会卡住；超时后清掉截图可能留下的视口模拟
      const s = await page.context().newCDPSession(page);
      await s.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
      throw new Error(`${shot.name} 截图失败（窗口最小化或被遮挡时会这样）：${e.message.split('\n')[0]}`);
    }
    await page.evaluate(() => document.getElementById('__ui_proto_overlay')?.remove());
    log.push(`ok ${shot.name}`);
  }
} catch (e) {
  log.push('ERROR ' + e.message);
  process.exitCode = 1;
} finally {
  await page.evaluate(() => document.getElementById('__ui_proto_overlay')?.remove()).catch(() => {});
  if (page.url() !== original) await page.evaluate((u) => { location.href = u; }, original).catch(() => {});
  writeFileSync(`${cfg.out}/log.txt`, log.join('\n'));
}
console.log(log.join('\n'));
// 不调 browser.close()：只断开，不碰 dev 进程
process.exit(process.exitCode ?? 0);
