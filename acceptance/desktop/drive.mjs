// 交互式走查：附着本机 Kwork-dev 主窗口，执行从 stdin（或文件参数）读进来的一段脚本，执行完断开。
// 一次 host_exec 就能看界面、点几下、截图，不用先写临时文件。用法见 .agents/skills/kwork-desktop-drive/SKILL.md。
//
//   ACC_LOCK_OWNER="<会话标题>" ACC_LOCK_WAIT=60 sh acceptance/ci/dev_lock.sh node acceptance/desktop/drive.mjs <<'EOF'
//   await go(page, '#/settings')
//   log(await snap('main'))
//   await click('e12')
//   await shot()
//   EOF
//
// 脚本是 async 函数体，能直接用：page、browser、desktop.mjs 的全部导出（go / press / openRightTab ...），以及下面的
// log / snap / ref / click / fill / shot。只附着、不关窗口，不碰登录态。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as desktop from './desktop.mjs';

const OUT = path.join(tmpdir(), 'kwork-drive');
const SNAP_FILE = path.join(OUT, 'last-snap.json');
mkdirSync(OUT, { recursive: true });

const source = process.argv[2] ? readFileSync(process.argv[2], 'utf8') : readFileSync(0, 'utf8');
if (!source.trim()) {
  console.error('没有脚本：从 stdin 喂一段，或把脚本文件路径作为参数');
  process.exit(2);
}

const { browser, page } = await desktop.attach();

/** 唯一的输出口：字符串原样打，其余转 JSON。 */
const log = (...values) => console.log(values.map((v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2))).join(' '));

/** Playwright 的 AI 快照原文（带编号的整棵语义树），存一份给下次运行的 ref() 核对用。 */
let snappedThisRun = false;
async function rawSnap(scope) {
  const text = await (scope ? page.locator(scope).first() : page).ariaSnapshot({ mode: 'ai' });
  writeFileSync(SNAP_FILE, JSON.stringify({ scope: scope ?? null, text }));
  snappedThisRun = true;
  return text;
}

// 默认只给能操作的元素和标题：新建页整棵树 2.2 万字符，大头是没名字的 generic / img 包装层，压完约 3 千。
const ACTIONABLE = /^- (heading|button|link|textbox|searchbox|combobox|checkbox|switch|radio|slider|spinbutton|tab|menuitem|menuitemcheckbox|menuitemradio|option|treeitem)\b/;
const compact = (text) => {
  const lines = text.split('\n').map((l) => l.trim().replace(/ \[cursor=pointer\]/g, '').replace(/:$/, '')).filter((l) => ACTIONABLE.test(l));
  return lines.length ? lines.join('\n') : '（这块没有能操作的元素；要看文字用 snap(scope, { full: true })）';
};

/** 带编号的快照。scope 是 CSS 选择器，只看那一块；默认是可操作元素的扁平列表，full: true 给完整语义树（含普通文字）。 */
async function snap(scope, { full = false } = {}) {
  const text = await rawSnap(scope);
  return full ? text : compact(text);
}

/** 编号对应的元素。编号只对最近一次快照有效：本次运行还没 snap 时，按上次运行存下的快照重拍一次同一块，
 * 那一行（角色、名字）没变才认，变了就报错，不会点错东西。跨多次运行要稳定引用，改用 data-testid。 */
async function ref(r) {
  if (!snappedThisRun) {
    let last;
    try {
      last = JSON.parse(readFileSync(SNAP_FILE, 'utf8'));
    } catch {
      throw new Error(`还没有快照，先 snap() 再按编号 ${r} 操作`);
    }
    // 只比角色和名字：焦点（[active]）、勾选、输入框里的值变了还是同一个元素。
    const whoIs = (text) => text.split('\n').find((l) => l.includes(`[ref=${r}]`))?.trim().match(/^- [\w-]+(?: "(?:[^"\\]|\\.)*")?/)?.[0];
    const was = whoIs(last.text);
    if (!was) throw new Error(`上次快照里没有 ${r}`);
    const now = whoIs(await rawSnap(last.scope ?? undefined));
    if (now !== was) throw new Error(`界面变了：${r} 上次是「${was}」，现在是「${now ?? '没有'}」，重新 snap 再操作`);
  }
  return page.locator(`aria-ref=${r}`);
}

/** 目标可以是编号（e12）、CSS 选择器或 Locator。 */
const target = async (t) => (typeof t !== 'string' ? t : /^e\d+$/.test(t) ? ref(t) : page.locator(t).first());
const click = async (t) => (await target(t)).click();
const fill = async (t, text) => (await target(t)).fill(text);

/** 截图存到本机临时目录并打印路径（再用 host_download 取回）。scope 只截那一块。 */
async function shot(file, scope) {
  const out = file ?? path.join(OUT, `${Date.now()}.png`);
  await (scope ? page.locator(scope).first() : page).screenshot({ path: out });
  log(`截图：${out}`);
  return out;
}

const scope = { ...desktop, browser, page, log, snap, ref, click, fill, shot };
const AsyncFunction = (async () => {}).constructor;
let code = 0;
try {
  await new AsyncFunction(...Object.keys(scope), source)(...Object.values(scope));
} catch (error) {
  console.error(error?.stack ?? String(error));
  code = 1;
}
// 只断开 CDP：process.exit 不会关掉 dev 窗口（ADR-0017）。
process.exit(code);
