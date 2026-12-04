// 桌面验收的最小驱动：附着本机 Kwork-dev（app 从用户那份检出启动），只经界面操作、只看界面现象。
// 需要准备数据或独立核对结果时，经 lab 的对外接口（与 acceptance/lab 同一套入口），不读 app 内部状态。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import * as nodeTest from 'node:test';

export const APP_CHECKOUT = process.env.ACC_APP_CHECKOUT ?? 'D:/Document/项目管理系统/kwork';
export const CDP_URL = process.env.ACC_CDP_URL ?? 'http://127.0.0.1:9222';
export const CP_URL = (process.env.ACC_CP_URL ?? 'http://192.0.2.11:8787').replace(/\/$/, '');
export const ADMIN_TOKEN = process.env.ACC_ADMIN_TOKEN ?? 'admin-docker-token';
export const USER = process.env.ACC_USER ?? 'marcus';
export const PASSWORD = process.env.ACC_PASSWORD ?? '123456Aa';
/** Team 用例建 Claude 数字员工用的模型：不填会落到网关目录第一个 deepseek-flash，lab 上常 500 */
export const TEAM_MODEL = process.env.ACC_TEAM_MODEL ?? 'gpt-6-sol';
export const WEEKLY = process.env.ACC_WEEKLY === '1';
/** 单条用例的时限：到点判失败、接着跑下一条，不让一条卡住拖垮整轮。 */
export const CASE_TIMEOUT = Number(process.env.ACC_CASE_TIMEOUT ?? (WEEKLY ? 600_000 : 180_000));
const HOOK_TIMEOUT = 120_000;

const require = createRequire(path.join(APP_CHECKOUT, 'client', 'package.json'));
const { chromium } = require('playwright-core');

/**
 * 放进发给 agent 的话（或团队任务描述）里，lab 的假模型就按这些步骤回话，不用真模型。
 * 每步一次回话：{ bash } / { tool, input } / { text } / { error }，可带 sleep（秒）。详见 acceptance/fake_model/fake_model.py。
 */
export const fake = (...steps) => `ACC-FAKE ${JSON.stringify(steps)}`;

/** 用例编号标注：test(acc.case('D-01', '标题'), fn)。 */
export const acc = {
  case: (id, title) => `${id} ${title}`,
};

/** 用例文件从这里取 test / before / after：带上时限。 */
export const test = (name, opts, fn) => {
  cleanBeforeEach();
  return typeof opts === 'function'
    ? nodeTest.test(name, { timeout: CASE_TIMEOUT }, opts)
    : nodeTest.test(name, { timeout: CASE_TIMEOUT, ...opts }, fn);
};
export const before = (fn) => nodeTest.before(fn, { timeout: HOOK_TIMEOUT });
export const after = (fn) => nodeTest.after(fn, { timeout: HOOK_TIMEOUT });
export const afterEach = (fn) => nodeTest.afterEach(fn, { timeout: HOOK_TIMEOUT });

// 每条用例从干净的界面起步：上一条失败时留下的菜单、弹窗、表单先关掉。
// 第一次调 test() 时才注册：在顶层注册会让 drive.mjs 这类非用例脚本退出时多打一段 TAP 输出。
let cleanRegistered = false;
function cleanBeforeEach() {
  if (cleanRegistered) return;
  cleanRegistered = true;
  nodeTest.beforeEach(async () => {
    if (!shared) return;
    await closeMenus(shared.page).catch(() => {});
    const close = shared.page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true });
    for (const button of await close.all().catch(() => [])) await press(button).catch(() => {});
  });
}

export function accName(kind) {
  return `acc-${kind}-${randomBytes(4).toString('hex')}`;
}

let shared;
/** 用例入口：附着主窗口，并确认登录的是公用测试账号。 */
export async function app() {
  if (shared) return shared;
  await checkEnv();
  const attached = await attach();
  await ensureTestAccount(attached.page);
  shared = attached;
  return shared;
}

/** 附着 dev 实例的主窗口。一个 CDP context 里有主界面、资源用量副窗口、语音浮层，按 URL 选主窗口。 */
export async function attach() {
  // isLocal：dev 实例就在本机，setInputFiles 才会把磁盘路径交给页面（和用户从文件框选的一样）。
  const browser = await chromium.connectOverCDP(CDP_URL, { isLocal: true });
  const pages = browser.contexts().flatMap((c) => c.pages());
  const page = pages.find((p) => /^http:\/\/localhost:\d+\/#\//.test(p.url()) || /^http:\/\/localhost:\d+\/?$/.test(p.url()));
  if (!page) throw new Error(`没找到 Kwork 主窗口，当前页面: ${pages.map((p) => p.url()).join(', ')}`);
  page.setDefaultTimeout(15_000);
  await restoreIfMinimized(page);
  return { browser, page };
}

/** 环境坏了（Server 连不上、dev 实例没起来）就立刻失败，不让每条用例各自等到超时。 */
async function checkEnv() {
  for (const [what, url] of [['Server', `${CP_URL}/ready`], ['Kwork-dev', `${CDP_URL}/json/version`]]) {
    const ok = await fetch(url, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false);
    if (!ok) throw new Error(`环境不可用：${what} 连不上（${url}）`);
  }
}

/** 对 dev 实例主窗口依次调用 ShowWindowAsync(cmd)（3 最大化并激活、6 最小化、9 还原），不动发行版 Kwork.exe。 */
export function showDevWindow(...cmds) {
  const calls = cmds.map((c) => `[U.W]::ShowWindowAsync($_.MainWindowHandle, ${c}) | Out-Null; Start-Sleep -Milliseconds 300`).join('; ');
  const ps = [
    "Add-Type -Name W -Namespace U -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr h, int n);'",
    `Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.Path -like '*\\client\\node_modules\\electron\\*' } | ForEach-Object { ${calls} }`,
  ].join('; ');
  execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore' });
}

/** 屏幕物理像素 (x, y) 处最上层顶级窗口的外框宽高（物理像素），用来判断一个窗口是不是被别的窗口压住了。 */
export function topWindowSizeAt(x, y) {
  const ps = [
    "Add-Type -Name P -Namespace U -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware(); [DllImport(\"user32.dll\")] public static extern IntPtr WindowFromPoint(long p); [DllImport(\"user32.dll\")] public static extern IntPtr GetAncestor(IntPtr h, int f); [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr h, int[] r);'",
    '[U.P]::SetProcessDPIAware() | Out-Null',
    `$h = [U.P]::GetAncestor([U.P]::WindowFromPoint(([long]${y} -shl 32) -bor ([long]${x} -band 0xffffffffL)), 2)`,
    '$r = New-Object int[] 4; [U.P]::GetWindowRect($h, $r) | Out-Null',
    '"$($r[2] - $r[0]) $($r[3] - $r[1])"',
  ].join('; ');
  return execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
}

/** 窗口最小化时 Chromium 把动画帧节流到约每秒 1 帧，Playwright 的「稳定」判断和终端刷新都会卡住。 */
async function restoreIfMinimized(page) {
  const [w, h] = await page.evaluate(() => [outerWidth, outerHeight]);
  if (w > 400 && h > 300) return;
  showDevWindow(9);
  await page.waitForFunction(() => outerWidth > 400 && outerHeight > 300, null, { timeout: 5000 }).catch(() => {});
}

/** 让 dev 主窗口失焦再拿回焦点（最小化再还原），模拟用户切走又切回来。 */
export async function refocusWindow(page) {
  showDevWindow(6, 9);
  await page.waitForFunction(() => outerWidth > 400 && outerHeight > 300, null, { timeout: 5000 }).catch(() => {});
}

/** 只断开 CDP，不关应用。 */
export async function detach() {
  if (!shared) return;
  const { browser } = shared;
  shared = undefined;
  await browser.close().catch(() => {});
}

/** 换页面改 hash，不用 page.goto（会重载整个 renderer）。
 * 刚切过 #/ 时，它的重定向会晚一拍把地址改回 #/cc-agent/new、盖掉这次切换；等地址稳住，被盖掉就再切。 */
export async function go(page, hash) {
  if (hash === '#/') { // 根路由本身就会重定向走
    await page.evaluate(() => { location.hash = '#/'; });
    return;
  }
  for (let i = 0; i < 3; i += 1) {
    await page.evaluate((h) => { location.hash = h; }, hash);
    await page.waitForTimeout(300);
    if (await page.evaluate((h) => location.hash === h, hash)) return;
  }
}

/** radix 菜单 / 弹窗常被相邻元素遮挡，.click() 会超时；按真实指针事件序列派发。
 * 侧栏「+」这类按钮外面还包一层 Tip（tooltip provider），偶尔会在定位器刚解析完那一刻
 * 恰好被同一次侧栏重渲染卸载重挂，单次 dispatchEvent 也会连「解析元素」这一步一起超时——
 * 重试几次比死等一次更划算。 */
export async function press(locator, { retries = 3 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      await locator.waitFor({ state: 'attached', timeout: 5_000 });
      // 先拿住元素再逐个派发：radix 菜单在 pointerdown 时就打开并把页面其余部分设为 aria-hidden，
      // 弹层选项在 mousedown 时就选中卸掉；之后每个事件再按定位器解析会找不到它而整轮重试
      const handle = await locator.elementHandle({ timeout: 5_000 });
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        await handle.dispatchEvent(type, { bubbles: true, button: 0 });
      }
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export function quickChatEntry(page) {
  return page.getByTestId('quick-chat-bar').getByRole('button', { name: '问 Kwork', exact: true })
    .or(page.locator('[data-floating-chat="fab"]'));
}

export async function openTeamQuickChat(page, chatId) {
  await quickChatEntry(page).waitFor();
  await press(quickChatEntry(page));
  if (chatId) {
    const panel = page.locator('[data-floating-chat="panel"], [data-floating-chat="drawer"]');
    const row = page.locator(`[data-chat-history-row="${chatId}"]`);
    await panel.getByRole('button', { name: '历史对话', exact: true }).waitFor();
    if (await panel.locator(`[data-chat-id="${chatId}"]`).count()) return;
    await press(panel.getByRole('button', { name: '历史对话', exact: true }));
    await press(row);
  }
}

/** 自绘下拉（SelectField）：点开触发器，再点选项。pick 用 { value } 按选项值选，或 { label } 按显示文案选。 */
export async function pickOption(trigger, pick) {
  await press(trigger);
  const page = trigger.page();
  const option = 'value' in pick
    ? page.locator(`[role="option"][data-value="${pick.value}"]`)
    : page.getByRole('option', { name: pick.label, exact: true });
  await press(option);
}

/** 断言元素在 timeout 内出现：切页签、开弹窗、刷新列表都是异步渲染，立即判 isVisible() 会抢在渲染前。 */
export async function seen(locator, message, timeout = 5_000) {
  const ok = await locator.waitFor({ state: 'visible', timeout }).then(() => true, () => false);
  assert.ok(ok, message);
}

/** 登录面板（含"正在恢复上次登录…"的过渡态）当前是否可见。 */
export async function onLoginPage(page) {
  return page
    .locator('[data-testid="login-panel-awb"], [data-testid="login-panel-awb-restoring"]')
    .first()
    .isVisible()
    .catch(() => false);
}

/** 点侧栏底部头像卡打开设置页，停在「通用」。头像是开关而不是纯链接——已经开着时再点一下会关掉，
 * 所以点完要确认「退出登录」按钮真的出现了，没出现就再点一次（最多 3 次）。
 * 上次停在团队空间时，点头像打开的是这个空间的设置（选中团队空间的分区），要再点一下左栏的「通用」。 */
export async function openProfileSettings(page) {
  await go(page, '#/');
  const avatar = page.getByRole('link', { name: /^设置，当前用户：/ }).first();
  const general = page.locator('#settings-tab-general');
  for (let i = 0; i < 3; i += 1) {
    if (await page.getByRole('button', { name: '退出登录' }).first().isVisible().catch(() => false)) return;
    if (await general.isVisible().catch(() => false)) {
      await general.click();
    } else {
      await avatar.waitFor({ state: 'visible', timeout: 15_000 });
      await avatar.click();
    }
    await page.waitForTimeout(600);
  }
}

/** 当前登录的是不是公用测试账号：侧栏头像的 aria-label 是「设置，当前用户：<显示名>」。
 * 上一轮用例中途失败时可能停在临时账号上（D-01/D-02），这时后面所有用例都会跑在错的账号上。 */
async function ensureTestAccount(page) {
  if (await onLoginPage(page)) return ensureLoggedIn(page);
  const label = await page.getByRole('link', { name: /^设置，当前用户：/ }).first()
    .getAttribute('aria-label', { timeout: 10_000 }).catch(() => null);
  if (!label || label.toLowerCase().endsWith(USER.toLowerCase())) return;
  await openProfileSettings(page);
  await page.getByRole('button', { name: '退出登录' }).first().click();
  await page.waitForSelector('[data-testid="login-panel-awb"]', { timeout: 15_000 });
  await ensureLoggedIn(page);
}

/** 结束状态兜底：不在登录页什么都不做；在登录页则用 marcus 登回主界面。 */
export async function ensureLoggedIn(page, { username = USER, password = PASSWORD, serverUrl = CP_URL } = {}) {
  if (!(await onLoginPage(page))) return;
  await page.waitForSelector('[data-testid="login-panel-awb"]', { timeout: 15_000 });
  const resume = page.getByTestId('login-awb-resume');
  if (await resume.count()) {
    await resume.click();
    await page.waitForTimeout(1000);
    if (!(await onLoginPage(page))) return;
  }
  await page.getByTestId('login-awb-server-url').fill(serverUrl);
  await page.getByPlaceholder('账号').fill(username);
  await page.getByPlaceholder('密码').fill(password);
  await page.getByTestId('login-awb-submit').click();
  await page.waitForFunction(() => !location.hash.startsWith('#/login'), { timeout: 15_000 }).catch(() => {});
  // 主界面渲染有延迟：下一个测试文件是全新进程，一连上 CDP 就会摸侧栏头像，
  // 这里要等到它真的出现才能把 page 交还，否则下一个文件一开局就等不到它。
  await page
    .getByText(USER, { exact: false }) // 不分大小写：显示名默认是首字母大写的用户名
    .first()
    .waitFor({ state: 'visible', timeout: 15_000 })
    .catch(() => {});
}

/** 侧栏项目 hover 后露出的「在此目录新建任务」：创建一条指向该 AWB/SSH 项目的新草稿。
 * API 建的工作区先用 waitProjectInSidebar 等它出现在侧栏。SSH 项目没有 worktree 开关，传 worktree: null
 * （开关的出现和消失都是异步的，按有没有开关判断会误点上一个项目残留的开关）。 */
export async function openNewDraftForProject(page, projectName, { worktree = false } = {}) {
  await closeMenus(page);
  await go(page, '#/cc-agent/new');
  const row = sidebarProject(page, projectName);
  await row.hover();
  await press(row.getByRole('button', { name: '在此目录新建任务' }).first());
  const shell = page.getByTestId('create-agent-shell');
  await shell.getByText(projectName, { exact: true }).first().waitFor();
  if (worktree === null) return;
  // 新建页记住上次的 worktree 开关，每次显式设好；非 git 项目没有这个开关。
  const toggle = shell.getByRole('button', { name: '启用 worktree 隔离' });
  if (!(await toggle.waitFor({ timeout: 3000 }).then(() => true, () => false))) return;
  if ((await toggle.getAttribute('aria-pressed') === 'true') !== worktree) await toggle.click();
  await shell.getByRole('button', { name: '启用 worktree 隔离', pressed: worktree }).waitFor();
}

/** 当前草稿/会话的消息编辑器里输入一段文字并点发送。草稿会记住上次没发出的文字，先清空。 */
export async function sendChatMessage(page, text) {
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await editor.type(text);
  // exact：待发送队列的拖动把手叫「拖动第 N 条待发送消息排序」，模糊匹配会撞上。
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
}

/** 在项目下发一条消息开出一个真实会话，返回会话 id（取自地址栏）。
 * 会话标题由模型按首条消息生成、不可预测，之后一律按 id 定位侧栏行。 */
export async function newSession(page, projectName, text = 'acc：请只回复 OK') {
  await openNewDraftForProject(page, projectName);
  await sendChatMessage(page, text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  return page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
}

/** 关掉残留的菜单 / 弹窗（上一个用例中途失败时可能留着，会挡住后续点击）。 */
export async function closeMenus(page) {
  await restoreIfMinimized(page);
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('Escape');
}

/** 侧栏「整理侧边栏 → 任务状态」切到某个状态（'活跃' | '已归档' | '全部'）。 */
export async function sidebarStatus(page, label) {
  const item = (re) => page.locator('[role^="menuitem"]').filter({ hasText: re }).first();
  const target = item(new RegExp(`^${label}$`));
  // radix 子菜单靠指针悬停展开，展开动画中点击常落空、派发事件又会把菜单关掉重开；
  // 打开根菜单后全程用键盘：聚焦入口 → 方向键右展开 → 回车选中。
  const openSub = async (trigger, next) => {
    await trigger.focus({ timeout: 2000 });
    await page.keyboard.press('ArrowRight');
    await next.waitFor({ timeout: 2000 });
  };
  // 侧栏重渲染（会话自动起标题等）会把整串菜单关掉，任何一步没等到就从根菜单重来。
  let lastError;
  for (let i = 0; i < 4; i += 1) {
    await closeMenus(page);
    try {
      await page.getByRole('button', { name: /^整理侧边栏/ }).click({ force: true });
      await item(/^任务状态/).waitFor({ timeout: 2000 });
      await openSub(item(/^任务状态/), target);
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

/** 右侧栏外框的宽度。量外框不量页签行：收起后里面的内容仍按展开宽排版、只是被外框裁掉。 */
export const rightPanelWidth = (page) => page.evaluate(() =>
  document.querySelector('[data-panel-drag-root="right-tabs"]')?.getBoundingClientRect().width ?? 0);

/** 展开右侧栏（会话页右上角「展开」）。切会话后右侧栏会按该会话记住的开关状态收起 / 展开一次
 * （新会话默认收起），先等它定下来再判断。 */
export async function expandRightPanel(page) {
  let prev = -1;
  for (let i = 0; i < 10; i += 1) {
    const w = await rightPanelWidth(page);
    if (w === prev) break;
    prev = w;
    await page.waitForTimeout(400);
  }
  if (prev < 100) await press(page.locator('button[aria-label="展开"]').first());
  await page.waitForFunction(() => (document.querySelector('[data-panel-drag-root="right-tabs"]')?.getBoundingClientRect().width ?? 0) > 200);
  await page.waitForTimeout(300); // 展开有 250ms 动画
}

/** 收起右侧栏（会话页右上角「收起」），等外框收到 0。 */
export async function collapseRightPanel(page) {
  if ((await rightPanelWidth(page)) > 0) await press(page.locator('button[aria-label="收起"][aria-expanded="true"]').first());
  await page.waitForFunction(() => (document.querySelector('[data-panel-drag-root="right-tabs"]')?.getBoundingClientRect().width ?? 0) < 1);
  await page.waitForTimeout(300); // 收起有 250ms 动画
}

/** 打开右侧栏的某个页签（'审查' | '文件' | ...）：已有就点它，没有就从「添加标签」菜单开。 */
export async function openRightTab(page, name) {
  await expandRightPanel(page);
  const bar = page.getByTestId('right-sidebar-tab-bar');
  const existing = bar.getByText(new RegExp(`^${name}`)).filter({ visible: true }).first();
  if (await existing.count()) { await existing.click(); return; }
  const empty = page.getByRole('button', { name: new RegExp(`^打开${name}`) }).filter({ visible: true }).first();
  if (await empty.count()) { await empty.click(); return; }
  await press(page.locator('button[aria-label="添加标签"]').first());
  await press(page.locator('[role^="menuitem"]').filter({ hasText: new RegExp(`^${name}`) }).first());
  // 菜单新建的页签不一定成为当前页签，再点一下切过去。
  await press(bar.getByText(new RegExp(`^${name}`)).filter({ visible: true }).first());
}

/** 切权限档（'默认权限' | '允许编辑' | '自动审批' | '完全访问'）。 */
export async function choosePermission(page, label) {
  await closeMenus(page);
  await page.getByRole('button', { name: /^选择权限模式：/ }).click();
  await press(page.getByRole('listbox', { name: '权限模式' }).getByText(label, { exact: true }).first());
  // 「完全访问」要在确认框里再点一次「开启 Full access」。
  const confirm = page.getByRole('button', { name: /^开启 Full access/ });
  if (await confirm.waitFor({ timeout: 1500 }).then(() => true, () => false)) await press(confirm.first());
  await page.getByRole('button', { name: `选择权限模式：${label}` }).waitFor();
}

/** 草稿页当前选的引擎（'Claude' | 'Codex'）。 */
export async function currentEngine(page) {
  const label = await page.getByRole('button', { name: /^选择引擎：/ }).getAttribute('aria-label');
  return label.replace('选择引擎：', '');
}

/** 草稿页切引擎。 */
export async function chooseEngine(page, name) {
  await closeMenus(page);
  await page.getByRole('button', { name: /^选择引擎：/ }).click();
  // 下拉展开动画期间会被遮挡、重挂，click() 等不到稳定；按事件派发。
  await press(page.locator('[role^="menuitem"],[role="option"]').filter({ hasText: new RegExp(`^${name}$`) }).first());
  await page.getByRole('button', { name: `选择引擎：${name}` }).waitFor();
}

/** 草稿 / 会话页切模型（按模型名）。 */
export async function chooseModel(page, model) {
  await closeMenus(page);
  await page.getByRole('button', { name: /^选择模型/ }).click();
  const list = page.getByRole('listbox', { name: '模型列表' });
  await list.waitFor();
  await press(list.getByRole('option').filter({ hasText: new RegExp(`^${model}`) }).first());
  await page.getByRole('button', { name: new RegExp(`^选择模型。当前：.*${model}`) }).waitFor();
}

/** Codex 选一个声明了异步提问（目录里带 send_user_message_async）的 gpt-6 模型。lab 的 Codex 两种认证都可能处在：
 * 订阅目录里有 gpt-6-luna（显示名 GPT-6-Luna），网关目录里没有 luna、有 gpt-6-sol。经 agent_capabilities 读当前
 * Codex 目录，有 gpt-6-luna 就选它，没有就选 gpt-6-sol；两个都没有让用例失败。返回选中的目录条目。 */
export async function chooseCodexGpt6Model(page) {
  const n = await node();
  const models = (await n.must('agent_capabilities', { agent: 'codex' })).availableModels ?? [];
  const pick = models.find((m) => m.id === 'gpt-6-luna') ?? models.find((m) => m.id === 'gpt-6-sol');
  assert.ok(pick, `Codex 模型目录里既没有 gpt-6-luna 也没有 gpt-6-sol，实际：${models.map((m) => m.id).join(', ')}`);
  await chooseModel(page, pick.displayName || pick.id);
  return pick;
}

/** 文件树里名字恰为 name 的那一行。项目是 git 仓库时行尾还带状态字母（U / M），不能按整行文字匹配。 */
export function fileRow(page, name) {
  return page.locator('[class*="group/file-row"]').filter({ has: page.getByText(name, { exact: true }), visible: true }).first();
}

/** 侧栏里某个会话的那一行。 */
export function sessionRow(page, id) {
  return page.locator(`[data-sidebar-session-row="true"][data-session-id="${id}"]`);
}

/** 删除会话（清理用）：右键 → 删除 → 确认。行收在「显示更多」里会先展开；展开后仍不在侧栏时什么都不做。 */
export async function deleteSession(page, id) {
  await closeMenus(page);
  const row = sessionRow(page, id);
  // 侧栏每组只显示前几条，其余收在「显示更多」里：先逐个展开再找，找不到才当作已删除。
  for (let i = 0; i < 20 && !(await row.count()); i++) {
    const more = page.getByRole('button', { name: '显示更多', exact: true });
    if (!(await more.count())) break;
    await more.first().click();
    await page.waitForTimeout(200);
  }
  if (!(await row.count())) return;
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^删除/ }).first().click();
  const dialog = page.getByRole('alertdialog');
  await dialog.waitFor();
  await dialog.getByRole('button', { name: /^(删除|确认)/ }).first().click();
  await row.waitFor({ state: 'detached' });
}

/** 等会话这一轮跑完（侧栏行上的「运行中」标记消失）。正在跑的会话不能归档、删除会先停。 */
export async function waitSessionIdle(page, id, timeoutMs = 180_000) {
  await sessionRow(page, id).getByRole('img', { name: '运行中' })
    .waitFor({ state: 'detached', timeout: timeoutMs });
}

/** 自动化页上某个自动化任务的卡片。它生成的会话以同名出现在侧栏里，要排除侧栏行。 */
export function automationCell(page, name) {
  return page.getByRole('button').filter({ hasText: name })
    .and(page.locator(':not([data-sidebar-session-row])')).first();
}

/** 删掉一个自动化任务，连同它已生成的任务一起删（每分钟触发的任务留下会一直开新会话）。不存在就什么都不做。 */
export async function deleteAutomation(page, name) {
  await closeMenus(page);
  const close = page.getByRole('dialog', { name: '创建自动化' }).getByRole('button', { name: '关闭', exact: true });
  if (await close.count()) await press(close.first());
  await go(page, '#/cc-agent/scheduled');
  await page.getByRole('button', { name: '新建自动化', exact: true }).first().waitFor({ timeout: 30_000 });
  const cell = automationCell(page, name);
  if (!(await cell.waitFor({ timeout: 3000 }).then(() => true, () => false))) return;
  await cell.click({ button: 'right' });
  await press(page.getByRole('menuitem', { name: '删除自动化' }).first());
  const dialog = page.getByRole('alertdialog');
  await dialog.waitFor();
  // 删除时要选它已生成的任务怎么处理：一并删除。确认按钮随选项变成「删除自动化和任务」。
  await press(dialog.getByRole('radio', { name: /^删除任务/ }).first());
  await press(dialog.getByRole('button', { name: /删除自动化/ }).first());
  await cell.waitFor({ state: 'detached' });
}

/** 自动化页上名字带 acc- 的自动化任务。 */
export async function accAutomations(page) {
  await closeMenus(page);
  await go(page, '#/cc-agent/scheduled');
  await page.getByRole('button', { name: '新建自动化', exact: true }).first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1000);
  const texts = await page.getByRole('button').filter({ hasText: /acc-auto-/ })
    .and(page.locator(':not([data-sidebar-session-row])')).allTextContents();
  return [...new Set(texts.map((t) => t.match(/acc-auto-(?:ssh-)?[0-9a-f]{8}/)?.[0]).filter(Boolean))];
}

/** 桌面用例共用的 AWB 项目：长期保留，不在用例里删（新建工作区要等侧栏已知项目缓存约 60 秒才出现，
 * 而 Server 上删掉的项目在侧栏里删不掉）。用例只在里面建、删自己的会话和文件。 */
export const FIXTURE_PROJECT = 'acc-desktop';

export async function ensureFixtureProject(page) {
  await go(page, '#/cc-agent/new');
  if (await sidebarProject(page, FIXTURE_PROJECT).waitFor({ timeout: 3000 }).then(() => true, () => false)) {
    return FIXTURE_PROJECT;
  }
  const n = await node();
  const list = await n.must('workspace_list');
  if (!(list.workspaces ?? list).some((w) => w.name === FIXTURE_PROJECT)) {
    await n.must('workspace_create', { name: FIXTURE_PROJECT });
  }
  await waitProjectInSidebar(page, FIXTURE_PROJECT, 120_000);
  return FIXTURE_PROJECT;
}

// ── SSH 项目 ───────────────────────────────────────────────────────────────

export const SSH_HOST = 'sshwalk-target';
export const SSH_BASE = '/home/sshtest';
/** 桌面用例共用的 SSH 项目（远端目录名），同 FIXTURE_PROJECT 长期保留。 */
export const FIXTURE_SSH_PROJECT = 'acc-desktop-ssh';

/** SSH 项目在侧栏的名字由主机和路径拼成，按目录名匹配项目行。 */
export function sshProjectRow(page, dir) {
  return page.locator('[data-project-header="true"]').filter({ hasText: dir }).first();
}

/** 侧栏「新建项目 → 远程连接」，选主机、填远端路径、添加为项目（远端目录里先放一个 seed.txt）。 */
export async function addSshProject(page, dir) {
  const n = await node();
  await n.must('ssh_fs_write', { host: SSH_HOST, path: `${SSH_BASE}/${dir}/seed.txt`, content: 'acc seed\n' });
  await closeMenus(page);
  await go(page, '#/cc-agent/new');
  await press(page.locator('button[aria-label="新建项目"]').first());
  // 菜单可能弹在可视区外，click() 会一直等滚动；按事件派发。
  await press(page.locator('[role^="menuitem"]').filter({ hasText: /^远程连接$/ }).first());
  await pickOption(page.getByRole('dialog').getByRole('combobox').first(), { value: SSH_HOST });
  // 弹窗是个远端目录浏览器：填路径后要点「转到」进到目标目录，「添加为项目」加的是当前所在目录。
  const dialog = page.getByRole('dialog');
  const pathInput = dialog.locator('input[placeholder^="/home/"]').last();
  // 选主机后会异步载入主机的默认目录并改写路径框，等它载完再填，否则会被覆盖。
  await dialog.getByText('显示隐藏目录', { exact: true }).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('[role="dialog"] input')].some((i) => i.value.startsWith('/')));
  await pathInput.fill(`${SSH_BASE}/${dir}`);
  await dialog.getByRole('button', { name: '转到', exact: true }).click();
  // 真正进到了目标目录：列表里不再有它自己（父目录的列表里有），并显示「没有子目录」。
  // 只看路径框不行 —— 刚填进去的值马上就等于目标路径，跳转还没发生。
  await page.waitForFunction((name) => [...document.querySelectorAll('[role="dialog"]')].some((d) =>
    d.innerText.includes('没有子目录') && ![...d.querySelectorAll('button')].some((b) => b.innerText.trim() === name)), dir);
  await dialog.getByRole('button', { name: '添加为项目', exact: true }).click();
  // 添加成功后弹窗关闭，并直接为这个项目开一个新草稿（顶部显示项目名）。
  await page.getByTestId('create-agent-shell').getByText(dir, { exact: false }).first().waitFor({ timeout: 20_000 });
}

/** 新加的 SSH 项目应在侧栏出现（切一下路由触发重新挂载）。默认给 20 秒：再久用户会以为没加上。 */
export async function waitSshProjectRow(page, dir, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await go(page, '#/');
    await go(page, '#/cc-agent/new');
    if (await sshProjectRow(page, dir).waitFor({ timeout: 3000 }).then(() => true, () => false)) return;
  }
  throw new Error(`侧栏 ${timeoutMs / 1000} 秒内没出现 SSH 项目 ${dir}`);
}

/** 共用 SSH 项目：Server 上没有就加上，有就等它出现在侧栏（侧栏的项目列表是异步拉的）。返回远端目录名。 */
export async function ensureFixtureSshProject(page) {
  const n = await node();
  const { hosts = [] } = await n.must('ssh_host_list');
  const exists = hosts.some((h) => h.id === SSH_HOST
    && (h.projects ?? []).some((p) => p.dir.replace(/\/+$/, '') === `${SSH_BASE}/${FIXTURE_SSH_PROJECT}`));
  if (!exists) await addSshProject(page, FIXTURE_SSH_PROJECT);
  await waitSshProjectRow(page, FIXTURE_SSH_PROJECT);
  return FIXTURE_SSH_PROJECT;
}

export async function waitProjectInSidebar(page, name, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await go(page, '#/');
    await go(page, '#/cc-agent/new');
    if (await sidebarProject(page, name).waitFor({ timeout: 3000 }).then(() => true, () => false)) return;
  }
  throw new Error(`侧栏 ${timeoutMs / 1000} 秒内没出现项目 ${name}`);
}

/** 当前页右侧栏的文件浏览器里等到某个文件。 */
export async function waitFileInRightPanel(page, name, timeout = 20_000) {
  await expandRightPanel(page);
  await openRightPanel(page, '文件浏览器');
  await fileRow(page, name).waitFor({ timeout });
}

/** 打开右侧栏的一个面板 tab（'文件浏览器' | '审查' | '终端' 等）。空态直接有对应按钮；
 * 已有别的 tab 打开时走顶部「添加标签」菜单；已经开过同名 tab 就直接点它切过去。 */
export async function openRightPanel(page, kind) {
  const directOpen = page.getByText(`打开${kind}`, { exact: true });
  if (await directOpen.count()) {
    await press(directOpen.first());
    await page.waitForTimeout(400);
    return;
  }
  const addTab = page.locator('button[aria-label="添加标签"]');
  if (await addTab.count()) {
    await press(addTab.first());
    await page.waitForTimeout(200);
    const menuItem = page.getByText(kind, { exact: true }).last();
    if (await menuItem.count()) {
      await press(menuItem);
      await page.waitForTimeout(400);
      return;
    }
    await page.keyboard.press('Escape');
  }
  await press(page.getByText(kind, { exact: true }).last());
  await page.waitForTimeout(400);
}

/** 侧栏里名字精确等于 name 的项目行。 */
export function sidebarProject(page, name) {
  return page.locator('[data-project-header="true"]').filter({ has: page.getByText(name, { exact: true }) }).first();
}

/** 右键侧栏项目并点菜单项（'从侧栏移除项目' | '移除项目' | '删除项目' | '查看文件' | ...）。
 * 删除类操作会弹确认框，点其中的确认按钮。项目不在侧栏时返回 false。 */
export async function projectMenu(page, name, item) {
  const row = sidebarProject(page, name);
  if (!(await row.count())) return false;
  await row.click({ button: 'right' });
  // 菜单弹出动画期间 click() 常因「不稳定 / 被重挂」超时，按事件派发。
  await press(page.getByRole('menuitem', { name: item, exact: true }).first());
  const dialog = page.getByRole('alertdialog');
  if (await dialog.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false)) {
    // 删除 AWB 项目要先输入项目名再点「永久删除」。
    const confirmInput = dialog.locator('input');
    if (await confirmInput.count()) await confirmInput.fill(name);
    await dialog.getByRole('button', { name: /^(永久删除|删除|移除|确认|确定)/ }).first().click();
    await dialog.waitFor({ state: 'hidden' });
  }
  return true;
}

/** 从侧栏去掉一个项目：AWB 项目删除、SSH 项目移除，已不存在的只从侧栏移除。去掉了返回 true。 */
export async function removeProject(page, name) {
  for (const item of ['删除项目', '移除项目', '从侧栏移除项目']) {
    const row = sidebarProject(page, name);
    if (!(await row.count())) return false;
    await page.keyboard.press('Escape');
    await row.click({ button: 'right' });
    const entry = page.getByRole('menuitem', { name: item, exact: true }).first();
    const has = await entry.waitFor({ state: 'visible', timeout: 1000 }).then(() => true, () => false);
    await page.keyboard.press('Escape');
    if (has) {
      await projectMenu(page, name, item);
      return row.waitFor({ state: 'detached', timeout: 10_000 }).then(() => true, () => false);
    }
  }
  return false;
}

/** dev 实例的 userData 目录。 */
export const USER_DATA = process.env.ACC_USER_DATA ?? `${process.env.APPDATA}/Kwork-dev`;

/** 预设下一次原生「打开文件 / 文件夹」框的结果（dev 版读到即删，只生效一次）。 */
export function presetOpenDialog(filePaths) {
  writeFileSync(`${USER_DATA}/acc-dialog-response.json`, JSON.stringify({ filePaths }));
}

/** 预设下一次原生「另存为」框选中的保存路径（同上，一次性）。 */
export function presetSaveDialog(filePath) {
  writeFileSync(`${USER_DATA}/acc-dialog-response.json`, JSON.stringify({ filePath }));
}

/** 在 dev 实例所在的电脑启动一个回环 HTTP 服务，供浏览器工具读取测试页面。用完调 close()。 */
export async function serveHtml(html) {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/acc`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

// ── lab 对外接口：准备数据、独立核对 ─────────────────────────────────────────

async function http(method, url, { body, token } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text || '{}'); } catch { json = { raw: text }; }
  return { status: res.status, body: json };
}

/** 删团队空间时服务端在后台把空间里数字员工的 AI 账号一起清掉；用例收尾再清同一个号，碰上已经清掉就算清干净了。 */
const GONE_IS_DONE = new Set(['admin_operator_delete', 'admin_operator_node_data_cleanup']);

export async function admin(method, params = {}) {
  const r = await http('POST', `${CP_URL}/rpc`, { body: { method, params }, token: ADMIN_TOKEN });
  if (GONE_IS_DONE.has(method)) {
    const operatorMissing = r.status === 404 && /user not found/.test(JSON.stringify(r.body));
    // 控制面把节点的 404 包成了 400，空间清理先一步删掉员工时同样算清理完成。
    const nodeOperatorMissing = r.status === 400 && r.body.code === 'control_plane_error'
      && r.body.error === 'execution node returned HTTP 404: user not found';
    if (operatorMissing || nodeOperatorMissing) return null;
  }
  if (r.status !== 200 || r.body.error) throw new Error(`${method} 失败: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body.result;
}

/** SSH 侧新建/改名/删除服务端由 upload_ssh_enabled 这个平台开关兜底（desktop 只是隐藏了菜单项，
 * 真正的门在服务端）。这个开关是全平台共享状态，跑的时候临时开一下、跑完照原样恢复，
 * 别把别的并行用例（比如验这个开关本身的 C-02）落地的值覆盖掉。 */
async function setSshUploadEnabled(value) {
  const result = await admin('admin_platform_settings_set', { upload_ssh_enabled: value });
  const desired = result?.revision;
  // 值本身在 CP 侧立即可读，但真正挡 ssh_fs_mkdir/delete 的是执行节点 node_a 拉到并
  // applied 这条 revision——期间可能被并行跑 C-02 的用例连续抢着改，desired 也会跳动，
  // 所以按 node_a 是否追上「这一次」的 desired 判定，不是傻等一个固定时长。
  for (let i = 0; i < 20; i += 1) {
    const current = await admin('admin_platform_settings_get');
    const nodeA = current?.sync?.nodes?.find((n) => n.node_id === 'node_a');
    if (Boolean(current?.upload?.ssh_enabled) === value && nodeA?.applied_revision >= desired) return;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

export async function withSshUploadEnabled(fn) {
  const before = await admin('admin_platform_settings_get');
  const original = Boolean(before?.upload?.ssh_enabled);
  await setSshUploadEnabled(true);
  try {
    return await fn();
  } finally {
    await setSshUploadEnabled(original).catch(() => {});
  }
}

/** marcus（或给定账号）在自己节点上的 RPC 客户端。 */
export async function node(username = USER, password = PASSWORD) {
  const r = await http('POST', `${CP_URL}/auth/login`, { body: { username, password } });
  if (r.status !== 200) throw new Error(`登录 ${username} 失败: ${r.status}`);
  const res = r.body.result ?? r.body;
  const url = String(res.node.url).replace(/\/$/, '');
  const token = String(res.node_token);
  return {
    url,
    token,
    async rpc(method, params = {}) {
      return http('POST', `${url}/rpc`, { body: { jsonrpc: '2.0', id: 1, method, params }, token });
    },
    /** 读 operator 名下任意文件（工作区外也行，用来核对 agent 在家目录写的东西）。不存在返回 null。 */
    async readOperatorFile(path) {
      const res = await fetch(`${url}/fs/operator/get?path=${encodeURIComponent(path)}`, { headers: { Authorization: `Bearer ${token}` } });
      return res.ok ? res.text() : null;
    },
    /** 以 operator 身份写它名下任意文件（工作区外也行，已存在则覆盖）。 */
    async writeOperatorFile(path, content) {
      // 元数据走 query，body 是原始字节（节点先鉴权、再按 Content-Length 读）。
      const query = new URLSearchParams({ path, overwrite: 'true' });
      const res = await fetch(`${url}/fs/operator/put?${query}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body: content,
      });
      if (!res.ok) throw new Error(`写 ${path} 失败: ${res.status} ${(await res.text()).slice(0, 300)}`);
    },
    /** 准备数据用：经节点 /term 在工作区里跑一段 shell（git init 这类接口没有的操作），返回输出。 */
    async shell(workspace, script, timeoutMs = 20_000) {
      const wsUrl = `${url.replace(/^http/, 'ws')}/term?workspace=${encodeURIComponent(workspace)}&token=${encodeURIComponent(token)}`;
      const sock = new WebSocket(wsUrl);
      const marker = `__acc_done_${randomBytes(3).toString('hex')}__`;
      let out = '';
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { sock.close(); reject(new Error(`shell 超时，输出：${out.slice(-300)}`)); }, timeoutMs);
        sock.onopen = () => sock.send(`${script}\necho ${marker.slice(0, 6)}""${marker.slice(6)}\n`);
        sock.onmessage = async (ev) => {
          out += typeof ev.data === 'string' ? ev.data : Buffer.from(await ev.data.arrayBuffer()).toString();
          if (out.includes(marker)) { clearTimeout(timer); sock.close(); resolve(); }
        };
        sock.onerror = () => { clearTimeout(timer); reject(new Error(`打开 /term 失败：${wsUrl.split('?')[0]}`)); };
      });
      return out;
    },
    async must(method, params = {}) {
      const x = await this.rpc(method, params);
      if (x.status !== 200 || x.body.error) throw new Error(`${method} 失败: ${x.status} ${JSON.stringify(x.body).slice(0, 300)}`);
      return x.body.result;
    },
  };
}

// ---------------------------------------------------------------------------
// 验收用的真 GitLab（公司 GitLab）：只在组 ACC_GITLAB_GROUP（默认 kwork-acc）里建 / 删 acc- 仓库。
// 令牌 ACC_GITLAB_TOKEN 是这个组 Owner 的 api 令牌，放本机环境变量，不进仓库。
// ---------------------------------------------------------------------------

export const GITLAB_URL = (process.env.ACC_GITLAB_URL ?? 'http://192.0.2.12').replace(/\/$/, '');
export const GITLAB_GROUP = process.env.ACC_GITLAB_GROUP ?? 'kwork-acc';

export function gitlabToken() {
  const token = process.env.ACC_GITLAB_TOKEN;
  assert.ok(token, '需要 ACC_GITLAB_TOKEN：公司 GitLab 上 kwork-acc 组 Owner 的 api 令牌，放本机环境变量');
  return token;
}

export async function gitlab(method, apiPath, body, { ok404 = false } = {}) {
  const res = await fetch(`${GITLAB_URL}/api/v4${apiPath}`, {
    method,
    headers: { 'PRIVATE-TOKEN': gitlabToken(), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (ok404 && res.status === 404) return null;
  const text = await res.text();
  assert.ok(res.ok, `GitLab ${method} ${apiPath} → ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const repoPath = (gitUrl) => gitUrl.replace(`${GITLAB_URL}/`, '').replace(/\.git$/, '');

/** 在验收组里建一个只有 README 的 acc- 仓库（数字员工 clone 用），返回 http 地址；收尾用 deleteGitlabRepo。 */
export async function gitlabRepo(kind = 'repo') {
  const group = await gitlab('GET', `/namespaces/${encodeURIComponent(GITLAB_GROUP)}`);
  const project = await gitlab('POST', '/projects', {
    name: accName(kind), namespace_id: group.id, visibility: 'private', initialize_with_readme: true, default_branch: 'main',
  });
  return project.http_url_to_repo;
}

/** 删用例建的 acc- 仓库；已经没了不算错。 */
export async function deleteGitlabRepo(gitUrl) {
  const p = repoPath(gitUrl);
  assert.ok(p.startsWith(`${GITLAB_GROUP}/acc-`), `只删用例建的 acc- 仓库: ${p}`);
  await gitlab('DELETE', `/projects/${encodeURIComponent(p)}`, undefined, { ok404: true });
}

/** 读仓库某个分支上的文件；没有返回 null。 */
export async function gitlabFile(gitUrl, ref, filePath) {
  const got = await gitlab('GET', `/projects/${encodeURIComponent(repoPath(gitUrl))}/repository/files/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(ref)}`, undefined, { ok404: true });
  return got ? Buffer.from(got.content, 'base64').toString() : null;
}

/** 数字员工的环境变量：它用这个令牌 clone / push（令牌只发给这个 GitLab 主机）。 */
export function gitlabEmployeeEnv() {
  return { GITLAB_TOKEN: gitlabToken(), GITLAB_URL };
}

/**
 * 助手回复里的任务卡片和标题重复（卡片已显示「编号 + 标题」）：`echoes` 是标题紧挨着又出现一次的地方
 * （「标题 + 分隔 / 括号 + 同一标题」或「标题（编号 标题）」），`chips` 是任务卡片总数，`overflow` 是右边超出回复区的卡片数。
 */
export async function teamRefEchoes(page, issues) {
  return page.evaluate((list) => {
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const echoes = [];
    let chips = 0;
    let overflow = 0;
    for (const msg of document.querySelectorAll('[data-role="assistant"]')) {
      const text = msg.innerText;
      const right = msg.getBoundingClientRect().right;
      for (const chip of msg.querySelectorAll('[data-mention="issue"]')) {
        chips += 1;
        if (chip.getBoundingClientRect().right > right + 1) overflow += 1;
      }
      for (const { identifier, title } of list) {
        const t = esc(title);
        for (const re of [new RegExp(`${t}[\\s：:\\-–—"“”「」『』《》（）()*]*${t}`), new RegExp(`${t}[\\s：:\\-–—（(]*${esc(identifier)}\\s*${t}`)]) {
          const m = re.exec(text);
          if (m) echoes.push(`${identifier}: …${text.slice(Math.max(0, m.index - 15), m.index + m[0].length + 15)}…`);
        }
      }
    }
    return { echoes, chips, overflow };
  }, issues);
}
