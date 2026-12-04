// 量界面：附着本机 Kwork-dev，量列表行（或任意重复元素）的尺寸、字号、字重、行高、颜色和位置，输出 JSON。
// 用来核对「两处界面看起来一样吗」：两边各量一次，逐项对比，别只比类名。
//
// 用法（本机，经 dev 锁排队）：
//   ACC_LOCK_OWNER="<会话标题>" ACC_LOCK_WAIT=60 sh acceptance/ci/dev_lock.sh \
//     node .agents/skills/kwork-ui-prototype/scripts/measure.mjs C:/Temp/ui-proto/<题目>/measure.config.mjs
//
// config 默认导出：
//   {
//     out: 'C:/Temp/ui-proto/<题目>',
//     shots: [{ name: 'inbox', hash: '#/team/<spaceId>/inbox', waitFor: '[data-testid="inbox-row"]',
//               rows: '[data-testid="inbox-row"]', pane: '[data-testid="inbox-list-pane"]', count: 3 }],
//   }
// 结果写到 <out>/measure.json，并打印到标准输出。
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(new URL('../../../../client/package.json', import.meta.url));
const { chromium } = require('playwright-core');

const cfg = (await import(pathToFileURL(resolve(process.argv[2])).href)).default;
mkdirSync(cfg.out, { recursive: true });
const browser = await chromium.connectOverCDP(cfg.cdp ?? 'http://127.0.0.1:9222');
const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !/[?&]\w+Window=1/.test(p.url()) && !p.url().startsWith('devtools'));
const original = page.url();

function measure({ rows: rowSel, pane: paneSel, count }) {
  const rows = [...document.querySelectorAll(rowSel)].slice(0, count ?? 3);
  if (!rows.length) return { found: 0 };
  const pane = paneSel ? document.querySelector(paneSel) : rows[0].parentElement;
  const pr = pane.getBoundingClientRect();
  const header = pane.querySelector('header') ?? [...pane.querySelectorAll('div')].find((d) => d.className.includes('h-[46px]'));
  const hr = header?.getBoundingClientRect();
  return {
    found: document.querySelectorAll(rowSel).length,
    pane: { w: Math.round(pr.width), h: Math.round(pr.height) },
    header: hr ? { h: Math.round(hr.height), borderBottom: getComputedStyle(header).borderBottomWidth } : null,
    rows: rows.map((row) => {
      const rr = row.getBoundingClientRect();
      const cs = getComputedStyle(row);
      const texts = [];
      row.querySelectorAll('*').forEach((el) => {
        const own = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).map((n) => n.textContent.trim()).join(' ');
        if (!own) return;
        const s = getComputedStyle(el);
        if (s.visibility === 'hidden' || s.display === 'none') return;
        const r = el.getBoundingClientRect();
        texts.push({
          text: own.slice(0, 24), fontSize: s.fontSize, fontWeight: s.fontWeight, lineHeight: s.lineHeight, color: s.color,
          x: Math.round(r.left - rr.left), y: Math.round(r.top - rr.top), rightGap: Math.round(rr.right - r.right),
        });
      });
      const first = row.firstElementChild?.getBoundingClientRect();
      return {
        h: rr.height, w: Math.round(rr.width), toPaneLeft: Math.round(rr.left - pr.left), toPaneRight: Math.round(pr.right - rr.right),
        padding: cs.padding, gap: cs.gap, radius: cs.borderRadius, bg: cs.backgroundColor,
        firstChild: first && { x: Math.round(first.left - rr.left), w: first.width, h: first.height },
        texts,
      };
    }),
  };
}

const result = {};
try {
  for (const shot of cfg.shots) {
    if (shot.hash) await page.evaluate((h) => { location.hash = h; }, shot.hash);
    await page.waitForSelector(shot.waitFor ?? shot.rows, { timeout: 10_000 });
    await page.waitForTimeout(shot.settle ?? 600);
    result[shot.name] = await page.evaluate(measure, shot);
  }
} catch (e) {
  result.error = e.message.split('\n')[0];
  process.exitCode = 1;
} finally {
  if (page.url() !== original) await page.evaluate((u) => { location.href = u; }, original).catch(() => {});
  writeFileSync(`${cfg.out}/measure.json`, JSON.stringify(result, null, 1));
}
console.log(JSON.stringify(result, null, 1));
process.exit(process.exitCode ?? 0);
