// 用户文档截图：附着本机桌面开发版，按 shots.json 里每张图的配方截图，直接存成 webp。
// 在本机检出里经 dev 锁跑（见 .agents/skills/kwork-user-docs/SKILL.md）：
//
//   ACC_LOCK_OWNER="<会话标题>" sh acceptance/ci/dev_lock.sh node server/control-plane/docs-site/scripts/shoot.mjs [图名 ...]
//
// 不带图名截全部；图名就是 public/img/ 下去掉 .webp 的相对路径（如 team/goal）。
// 产物写到 %TEMP%/kwork-docs-shots/<图名>.webp，不写检出。截图时窗口按 shots.json 的 viewport 排版，结束后还原。
//
// 配方字段（都可选，按下面的顺序执行）：
//   hash      string | string[]  依次切到这些路由
//   hover     定位              悬停
//   click     定位[]            逐个点击；radix 菜单点不开的用 press
//   press     定位[]            按真实指针事件派发点击（desktop.mjs 的 press）
//   rclick    定位[]            右键
//   type      { sel, text }     点一下再输入
//   thenClick 定位[]            输入之后再逐个点击
//   keys      string[]          按键
//   settle    毫秒，截图前等多久（默认 1200）
//   clean     true 时把侧栏里除 keep 项目以外的分组、置顶区、对话分组藏起来（只改样式，截完还原）
//   crop      [x0, y0, x1, y1]  按 CSS 像素裁剪，不填截整窗
//   after     string[]          截完按的键（关菜单等）
//   clear     选择器             截完清空这个输入框（Ctrl+A、Delete）
// 定位：'css' | { css, nth?, last? } | { role, name, exact? } | { text, exact?, nth? }
// 字符串里的 {{变量}} 取 shots.json 的 vars。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attach, go, press } from '../../../../acceptance/desktop/desktop.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const raw = readFileSync(path.join(here, 'shots.json'), 'utf8');
const vars = JSON.parse(raw).vars;
const cfg = JSON.parse(raw.replace(/\{\{(\w+)\}\}/g, (_, k) => {
  if (!(k in vars)) throw new Error(`shots.json 引用了未定义的变量 ${k}`);
  return vars[k];
}));
const wanted = process.argv.slice(2);
const unknown = wanted.filter((n) => !cfg.shots[n]);
if (unknown.length) throw new Error(`shots.json 里没有：${unknown.join(', ')}`);
const names = wanted.length ? wanted : Object.keys(cfg.shots);
const OUT = path.join(tmpdir(), 'kwork-docs-shots');

const { browser, page } = await attach();
const loc = (s) => (typeof s === 'string' ? page.locator(s).first()
  : s.css ? (s.last ? page.locator(s.css).last() : page.locator(s.css).nth(s.nth ?? 0))
  : s.role ? page.getByRole(s.role, { name: s.name, exact: s.exact }).first()
  : page.getByText(s.text, { exact: !!s.exact }).nth(s.nth ?? 0));

function clean(keep) {
  window.__docHidden ??= [];
  const hide = (el) => { if (el && el.style.display !== 'none') { window.__docHidden.push([el, el.style.display]); el.style.display = 'none'; } };
  document.querySelectorAll('[data-project-header="true"]').forEach((h) => { if (!h.innerText.trim().startsWith(keep)) hide(h.parentElement); });
  [...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === '置顶').forEach((b) => hide(b.closest('[class*="group/sidebar-header"]')?.parentElement));
  [...document.querySelectorAll('span')].filter((s) => s.textContent.trim() === '对话' && s.closest('[data-no-drag]')).forEach((s) => hide(s.closest('[data-no-drag]')));
}
const restore = () => { for (const [el, d] of window.__docHidden ?? []) el.style.display = d; window.__docHidden = []; };

// 在页面里用 Chromium 自带的编码器转 webp，不额外装图片库
const toWebp = (b64) => page.evaluate(async ({ b64, quality }) => {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  canvas.getContext('2d').drawImage(bmp, 0, 0);
  const out = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/webp', quality })).arrayBuffer());
  let s = '';
  for (let i = 0; i < out.length; i += 0x8000) s += String.fromCharCode(...out.subarray(i, i + 0x8000));
  return btoa(s);
}, { b64, quality: cfg.quality });

if (await page.getByText(/^唤醒 .+ 中/).isVisible()) throw new Error('桌面开发版还在启动，等它进到主界面再截');
const original = await page.evaluate(() => location.hash);
// 侧栏里 keep 项目折叠着时，它下面的任务不显示，相关的图会截空；先展开，截完再折回去
await go(page, '#/cc-agent/new');
const keepHeader = page.locator('[data-project-header="true"]', { hasText: cfg.keep }).first();
const expandedByUs = (await keepHeader.getAttribute('aria-expanded')) === 'false';
if (expandedByUs) await keepHeader.click();
const failed = [];
await page.setViewportSize(cfg.viewport);
try {
  for (const name of names) {
    const s = cfg.shots[name];
    try {
      for (const h of [].concat(s.hash ?? [])) { await go(page, h); await page.waitForTimeout(1500); }
      if (s.hover) await loc(s.hover).hover();
      for (const c of s.click ?? []) { await loc(c).click(); await page.waitForTimeout(600); }
      for (const c of s.press ?? []) { await press(loc(c)); await page.waitForTimeout(600); }
      for (const c of s.rclick ?? []) { await loc(c).click({ button: 'right' }); await page.waitForTimeout(600); }
      if (s.type) { await loc(s.type.sel).click(); await page.keyboard.type(s.type.text, { delay: 5 }); }
      for (const c of s.thenClick ?? []) { await loc(c).click(); await page.waitForTimeout(600); }
      for (const k of s.keys ?? []) { await page.keyboard.press(k); await page.waitForTimeout(300); }
      await page.waitForTimeout(s.settle ?? 1200);
      if (s.clean) await page.evaluate(clean, cfg.keep);
      const [x0, y0, x1, y1] = s.crop ?? [];
      const png = await page.screenshot({ scale: 'css', ...(s.crop && { clip: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } }) });
      const file = path.join(OUT, `${name}.webp`);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, Buffer.from(await toWebp(png.toString('base64')), 'base64'));
      console.log(`ok ${name}`);
    } catch (e) {
      failed.push(name);
      console.log(`ERR ${name}: ${e.message.split('\n')[0]}`);
    } finally {
      await page.evaluate(restore).catch(() => {});
      for (const k of s.after ?? ['Escape']) await page.keyboard.press(k).catch(() => {});
      if (s.clear) await loc(s.clear).click().then(() => page.keyboard.press('Control+A')).then(() => page.keyboard.press('Delete')).catch(() => {});
    }
  }
} finally {
  if (expandedByUs) await go(page, '#/cc-agent/new').then(() => keepHeader.click()).catch(() => {});
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  if (original.startsWith('#/')) await go(page, original).catch(() => {});
  await browser.close().catch(() => {});
}
console.log(`产物在 ${OUT}${failed.length ? `；失败 ${failed.length} 张：${failed.join(' ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
