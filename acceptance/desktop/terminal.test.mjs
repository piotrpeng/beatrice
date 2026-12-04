// 终端：D-18 打开终端执行命令有回显，所在目录是项目目录；D-2212 中文跨帧输出不出替换符。
import assert from 'node:assert/strict';
import { acc, after, app, before, deleteSession, detach, ensureFixtureProject, expandRightPanel, newSession, test } from './desktop.mjs';

let page;
let WS;
const created = [];

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
  } finally {
    await detach();
  }
});

/** 新开会话、展开右侧栏、打开终端，等 shell 连上并清掉残留输入；返回整屏文字（去掉换行）的读取函数。 */
async function openTerminal() {
  const id = await newSession(page, WS);
  created.push(id);
  // 新会话右侧栏默认收起：先展开，再从空态入口或已有的终端页签打开终端。
  await expandRightPanel(page);
  const open = page.getByRole('button', { name: /^打开终端/ }).filter({ visible: true }).first();
  if (await open.count()) await open.click();
  else await page.getByTestId('right-sidebar-tab-bar').getByText(/^终端 \d+$/).first().click();
  const term = page.locator('.xterm').filter({ visible: true }).first();
  await term.waitFor({ timeout: 20_000 });
  const width = await term.evaluate((el) => el.getBoundingClientRect().width);
  assert.ok(width > 50, `终端面板宽度只有 ${width}px，看不见也输入不了`);
  // 终端按列宽折行，按整屏文字（去掉换行）判断。
  const screen = async () => (await term.locator('.xterm-rows').innerText()).replace(/\n/g, '');
  // 新开的终端要等后台 shell 连上（开始有输出）再输入，否则按键会丢。
  const ready = Date.now() + 20_000;
  while (!(await screen()).trim() && Date.now() < ready) await page.waitForTimeout(300);
  await page.waitForTimeout(1000);
  await term.locator('.xterm-helper-textarea').focus();
  // 终端进程在收起、切会话时都不结束，可能停在分页或补全提问里：先退出，再回车把残留的一行交掉
  // （这个 shell 没有作业控制，Ctrl+C 不一定能清掉当前行）。
  for (const key of ['q', 'Control+C', 'Enter']) await page.keyboard.press(key);
  return screen;
}

async function waitScreen(screen, ok, message) {
  const deadline = Date.now() + 15_000;
  let text = '';
  while (Date.now() < deadline) {
    text = await screen();
    if (ok(text)) return text;
    await page.waitForTimeout(300);
  }
  throw new Error(`${message}，实际末尾：${text.slice(-200)}`);
}

test(acc.case('D-18', '打开终端执行命令有回显'), async () => {
  const screen = await openTerminal();
  // 命令里没有 42，只有真的执行了输出里才会出现 acc-42。
  await page.keyboard.type('echo acc-$((20+22)); pwd\n');
  await waitScreen(screen, (text) => text.includes('acc-42') && text.includes(`/${WS}`), `终端里应出现 acc-42 和项目目录 /${WS}`);
});

test(acc.case('D-2212', '中文被拆在两次输出里也显示完整'), async () => {
  const screen = await openTerminal();
  // 「中」= e4 b8 ad，「文」= e6 96 87：切口落在两个字中间，每段之间停一下，节点必然分两帧发。
  // 命令本身只有转义序列，屏幕上出现「acc-中文-ok」只能来自输出。
  await page.keyboard.type(String.raw`printf 'acc-\xe4\xb8'; sleep 0.3; printf '\xad\xe6\x96'; sleep 0.3; printf '\x87-ok\n'` + '\n');
  // 宽字符在 DOM 渲染里可能带占位空格，去掉空白再比。
  const text = await waitScreen(
    screen,
    (t) => t.replace(/\s/g, '').includes('acc-中文-ok') || t.includes('\uFFFD'),
    '终端里应出现完整的 acc-中文-ok',
  );
  assert.ok(!text.includes('\uFFFD'), `终端里出现了替换符：${text.slice(-200)}`);
  assert.ok(text.replace(/\s/g, '').includes('acc-中文-ok'));
});
