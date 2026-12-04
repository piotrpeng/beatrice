// 上游 v0.1.108-beta..9e244c9ad 第二轮（C 档）接入：D-117 富组件回答 [双][A]、D-118 MCP 交互卡片 [A]、
// D-124 右栏页签单独弹成窗口 [A]、D-125 工具结果图片 [双][A]。D-119 走不了端到端，只在清单里。
// D-452 右栏收起时内置浏览器截图 [双][A]。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_CHECKOUT, acc, accName, after, afterEach, app, automationCell, before, chooseEngine, chooseModel, choosePermission, closeMenus, collapseRightPanel, currentEngine, deleteSession, detach, ensureFixtureProject, expandRightPanel, fake, go, newSession, node, openNewDraftForProject, openRightPanel, press, rightPanelWidth, sendChatMessage, serveHtml, sessionRow, test, waitSessionIdle } from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
/** lab 网关的 Claude 通道上能出字、能看图的另一个模型（deepseek-flash 不出字）。 */
const CLAUDE_VISION_MODEL = 'gpt-5.6-terra';
const TOOLS = '#/settings?tab=builtin-tools';
const slow = { timeout: 360_000 };
let page;
let browser;
let n;
let WS;
let originalEngine;
const sessions = [];
const automations = [];
const files = [];

before(async () => {
  ({ page, browser } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
});

after(async () => {
  try {
    for (const name of automations) await removeAutomation(name);
    for (const id of sessions) await deleteSession(page, id).catch(() => {});
    const failures = [];
    for (const p of files) {
      const r = await n.rpc('fs_delete', { workspace: WS, path: p });
      const msg = JSON.stringify(r.body).slice(0, 200);
      if ((r.status !== 200 || r.body.error) && !/not.?found|no such|不存在/i.test(msg)) failures.push(`${p}: ${msg}`);
    }
    assert.deepEqual(failures, [], '用例建的文件没删干净');
    await openNewDraftForProject(page, WS).catch(() => {});
    if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  } finally {
    await detach();
  }
});

// 每条用例跑完就删掉它开的会话：活着的会话各占着本机为它起的本机命令型 MCP 子进程（dev 实例里配的
// filesystem MCP，每个会话约 170 MB），攒到整个文件跑完再删，会把本机的提交内存耗尽、渲染进程 OOM。
afterEach(async () => {
  for (const id of sessions.splice(0)) await deleteSession(page, id);
});

const stream = () => page.locator('.msg-stream-items');
const currentId = () => page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];

/** 等这一轮跑完。侧栏行上的「运行中」比输入框上方的状态行晚亮，刚发出消息就等它消失会立刻返回：
 * 先等状态行出现（这一轮已经跑完的话等不到，不算错），再等状态行和「运行中」都消失。 */
async function waitTurnDone(id, timeout = 180_000) {
  const status = page.locator('[data-running-status-meta="true"]').first();
  await status.waitFor({ state: 'attached', timeout: 15_000 }).catch(() => {});
  await status.waitFor({ state: 'detached', timeout });
  await waitSessionIdle(page, id, timeout);
}

async function startSession(engine, text, { permission = '完全访问', model } = {}) {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, engine);
  if (model) await chooseModel(page, model);
  else if (engine === 'Claude') await chooseModel(page, FAST_MODEL);
  await choosePermission(page, permission);
  await sendChatMessage(page, text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = currentId();
  sessions.push(id);
  return id;
}

/** 删掉一个自动化任务（不存在就跳过）。绑定已有任务的自动化没有「已生成任务」，删除框里不一定有处理方式的选项。 */
async function removeAutomation(name) {
  await closeMenus(page);
  await go(page, '#/cc-agent/scheduled');
  await page.getByRole('button', { name: '新建自动化', exact: true }).first().waitFor({ timeout: 30_000 });
  const cell = automationCell(page, name);
  if (!(await cell.waitFor({ timeout: 3000 }).then(() => true, () => false))) return;
  await cell.click({ button: 'right' });
  await press(page.getByRole('menuitem', { name: '删除自动化' }).first());
  const dialog = page.getByRole('alertdialog');
  await dialog.waitFor();
  await page.waitForTimeout(1000); // 处理方式的选项按已生成任务数异步出现
  const del = dialog.getByRole('radio', { name: /^删除任务/ });
  if (await del.count()) await press(del.first());
  await press(dialog.getByRole('button', { name: /删除自动化|^删除$/ }).first());
  await cell.waitFor({ state: 'detached' });
}

/** 用内置浏览器（右栏 webview）运行用例，结束后恢复原设置。 */
async function withEmbeddedBrowser(fn) {
  const state = await page.evaluate(() => window.electronAPI.browserBackend.getState());
  await page.evaluate(() => window.electronAPI.browserBackend.setKind('rsb-webview'));
  try {
    return await fn();
  } finally {
    await page.evaluate((s) => (s.isOverride
      ? window.electronAPI.browserBackend.setKind(s.active)
      : window.electronAPI.browserBackend.reset()), state);
  }
}

// ── D-117 富组件回答 ─────────────────────────────────────────────────────────

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-117', `agent 用回答呈现协议给一个按钮 → 聊天里是按钮不是代码块，点它多出一条用户消息（${engine}）`), slow, async () => {
    const a = 1000 + Math.floor(Math.random() * 8000);
    const b = 1000 + Math.floor(Math.random() * 8000);
    const send = `请计算 ${a} 加 ${b}，只回复结果数字`;
    const id = await startSession(engine,
      '请用 Kwork 的回答呈现协议回答（cindy-ui 组件围栏，围栏的开头行和结尾行都要写）：只放一个 button 组件，'
      + `label 是 acc-ok，send 是字符串「${send}」。除了这个组件块不要输出任何其他内容，也不要调用工具。`);
    await waitTurnDone(id);
    const rich = stream().locator('[data-rich-answer]').last();
    const button = rich.getByRole('button', { name: 'acc-ok', exact: true });
    await button.waitFor({ timeout: 30_000 });
    // 改前围栏原样显示成代码块，里面是一行行 JSON。
    assert.equal(await stream().locator('pre').filter({ hasText: '"op"' }).count(), 0, '组件不应显示成 JSON 代码块');

    // 按钮旁会显示将要发送的句子，所以发出前这句话在消息流里出现一次。
    const before = await stream().getByText(send, { exact: true }).count();
    await button.click();
    for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
      if ((await stream().getByText(send, { exact: true }).count()) > before) break;
      await page.waitForTimeout(300);
    }
    assert.ok((await stream().getByText(send, { exact: true }).count()) > before, '点按钮后应多出一条用户消息');
    await stream().getByText(String(a + b), { exact: true }).first().waitFor({ timeout: 120_000 });
    await waitTurnDone(id);
  });
}

// ── D-118 MCP 交互卡片 ───────────────────────────────────────────────────────

/** 把仓库里的 MCP Apps 演示服务（bun run mcp-apps:mock，原本只开 HTTP / SSE）改接 stdio：
 * AWB 下只有经隧道回桌面的本机命令型 MCP 才出卡片，本机 127.0.0.1 的 HTTP 服务 Server 连不到。 */
function stdioMockScript() {
  const desktop = `${APP_CHECKOUT.replace(/\\/g, '/')}/client/apps/desktop/`;
  return `import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const desktop = ${JSON.stringify(desktop)};
const req = createRequire(desktop + 'package.json');
const { createMockAppServer } = await import(pathToFileURL(desktop + 'scripts/mcp-apps-mock.mjs').href);
const { StdioServerTransport } = await import(pathToFileURL(req.resolve('@modelcontextprotocol/sdk/server/stdio.js')).href);
await createMockAppServer().connect(new StdioServerTransport());
`;
}

test(acc.case('D-118', '本机 MCP 表单进出全屏和重开沙箱时保留草稿（Claude · AWB 项目）'), async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acc-mcp-apps-'));
  const script = join(dir, 'server.mjs');
  writeFileSync(script, stdioMockScript());
  const mcpName = accName('mcpapp');
  const mcpRow = () => page.getByText(mcpName, { exact: true }).first();
  try {
    await closeMenus(page);
    await go(page, TOOLS);
    await page.getByText('添加 MCP 服务器', { exact: true }).filter({ visible: true }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByPlaceholder('例如 我的工具箱').fill(mcpName);
    await dialog.getByText('stdio', { exact: true }).click();
    await dialog.getByPlaceholder('如 node、python、uvx').fill('node');
    await dialog.getByPlaceholder('一行一个参数').fill(script);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await mcpRow().waitFor();

    const id = await startSession('Claude', fake(
      { tool: `mcp__custom_${mcpName}__draft_form`, input: { title: 'acc-标题', body: 'acc-内容' } },
      { text: 'DONE' },
    ));
    const card = page.locator(`dialog[aria-label="${mcpName}"]`);
    await card.waitFor({ timeout: 50_000 });
    await card.scrollIntoViewIfNeeded();
    const fullscreen = card.getByRole('button', { name: '全屏', exact: true });
    await fullscreen.waitFor({ timeout: 15_000 });
    assert.equal(await card.getByText('自定义 MCP', { exact: true }).count(), 1);
    const sandbox = card.locator('iframe');
    assert.equal(await sandbox.evaluate((frame) => getComputedStyle(frame).opacity), '1');
    const form = card.frameLocator('iframe').frameLocator('iframe');
    const title = form.getByRole('textbox', { name: '标题', exact: true });
    const body = form.getByRole('textbox', { name: '内容', exact: true });
    await form.getByRole('button', { name: '创建模拟申请', exact: true }).waitFor({ timeout: 15_000 });
    await form.getByText('核对并修改后可创建模拟申请', { exact: true }).waitFor({ timeout: 15_000 });
    assert.equal(await title.inputValue(), 'acc-标题');
    assert.equal(await body.inputValue(), 'acc-内容');
    assert.equal(await card.getByRole('alert').count(), 0, `MCP App 卡片不应加载失败：${await card.innerText()}`);
    await body.fill('acc-草稿');
    await fullscreen.click();
    await card.getByRole('button', { name: '退出全屏', exact: true }).waitFor();
    assert.equal(await body.inputValue(), 'acc-草稿');
    await page.keyboard.press('Escape');
    await fullscreen.waitFor();
    assert.equal(await body.inputValue(), 'acc-草稿');
    await waitSessionIdle(page, id, 20_000);
    const previousView = await sandbox.getAttribute('src');
    await body.fill('acc-离开前的草稿');
    await go(page, '#/cc-agent/new');
    await card.waitFor({ state: 'detached' });
    await go(page, '#/cc-agent/' + id);
    await card.waitFor({ timeout: 15_000 });
    await card.scrollIntoViewIfNeeded();
    await form.getByText('核对并修改后可创建模拟申请', { exact: true }).waitFor({ timeout: 15_000 });
    assert.notEqual(await sandbox.getAttribute('src'), previousView, '重开必须加载新的沙箱');
    assert.equal(await title.inputValue(), 'acc-标题');
    assert.equal(await body.inputValue(), 'acc-离开前的草稿', '重开后应恢复切走前确认保存的草稿');
  } finally {
    await closeMenus(page);
    await go(page, TOOLS);
    if (await mcpRow().waitFor({ timeout: 3000 }).then(() => true, () => false)) {
      const line = page.locator('div').filter({ has: mcpRow() }).filter({ has: page.getByRole('button', { name: '删除' }) }).last();
      await line.getByRole('button', { name: '删除' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: '删除' }).click();
      await mcpRow().waitFor({ state: 'detached' });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test(acc.case('D-2281', 'PR／MR 顶栏关联保存与移除'), async () => {
  const mr = 'https://gitlab.example.invalid/acc/repository/-/merge_requests/42';
  const pr = 'https://github.com/makecindy/cindy/pull/10915';
  const id = await startSession('Claude', fake({ text: '[验收合并请求](' + mr + ')\n\n[验收 PR](' + pr + ')' }));
  const link = stream().getByRole('link', { name: '验收合并请求', exact: true });
  await link.waitFor({ timeout: 55_000 });
  await link.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '添加到任务顶栏', exact: true }).click();
  const badge = page.getByRole('button', { name: '查看 !42 详情', exact: true });
  await badge.waitFor();
  await go(page, '#/cc-agent/new');
  await badge.waitFor({ state: 'hidden' });
  await go(page, '#/cc-agent/' + id);
  await badge.waitFor();
  await badge.click();
  const panel = page.getByRole('dialog');
  await panel.getByRole('button', { name: '复制链接', exact: true }).waitFor();
  await panel.getByRole('button', { name: '从任务顶栏移除', exact: true }).click();
  await badge.waitFor({ state: 'hidden' });

  const prBadge = page.getByRole('button', { name: '查看 #10915 详情', exact: true });
  await prBadge.waitFor();
  await stream().getByRole('link', { name: '验收 PR', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '添加到任务顶栏', exact: true }).click();
  await prBadge.and(page.locator('[data-manual-pr-ref]')).waitFor();
  await prBadge.click();
  await panel.getByRole('button', { name: '从任务顶栏移除', exact: true }).click();
  await prBadge.waitFor({ state: 'hidden' });
  await link.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '添加到任务顶栏', exact: true }).click();
  await badge.waitFor();
  await go(page, '#/cc-agent/new');
  await badge.waitFor({ state: 'hidden' });
  await go(page, '#/cc-agent/' + id);
  await badge.waitFor();
  assert.equal(await prBadge.count(), 0, '从顶栏移除的自动关联 PR 应保持隐藏');
  await waitSessionIdle(page, id, 20_000);
});

test(acc.case('D-2282', '项目资料保存后刷新侧栏，聊天链接打开电脑操作设置'), async () => {
  const id = await startSession('Claude', fake({
    text: '[打开电脑操作设置](kwork://settings-link/computer-use)',
  }));
  const launcher = page.getByRole('button', { name: '项目资料', exact: true });
  const dialog = page.getByRole('alertdialog');
  const name = dialog.getByRole('textbox', { name: '项目名称', exact: true });
  const icon = dialog.getByRole('combobox', { name: '项目图标', exact: true });
  const open = async () => {
    if (!(await dialog.isVisible())) await launcher.click();
    await name.and(page.locator(':enabled')).waitFor();
    await icon.waitFor();
  };
  const set = async (nextName, nextIcon) => {
    await name.fill(nextName);
    if ((await icon.textContent()).trim() !== nextIcon) {
      await icon.click();
      await press(page.getByRole('option', { name: nextIcon, exact: true }));
    }
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  };

  await open();
  const previousName = await name.inputValue();
  const previousIcon = (await icon.textContent()).trim();
  const nextName = accName('profile');
  const nextIcon = previousIcon === '代码' ? '书本' : '代码';
  try {
    await set(nextName, nextIcon);
    await page.getByText(nextName, { exact: true }).first().waitFor();
    await open();
    assert.equal(await name.inputValue(), nextName);
    assert.equal((await icon.textContent()).trim(), nextIcon);
  } finally {
    await open();
    await set(previousName, previousIcon);
  }

  await stream().getByRole('button', { name: '打开电脑操作设置', exact: true }).click();
  await page.locator('#settings-panel-computer-use #automation-computer').waitFor();
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('section'),
    'settings.computerUse.directControl.title');
  await waitSessionIdle(page, id, 20_000);
});

// ── D-120 设置「外观」栏目 ───────────────────────────────────────────────────

test(acc.case('D-120', '设置里有独立「外观」栏：主题、壁纸、字体（含终端字体）；壁纸 Kwork 三张场景在最前，没有 Cindy 立绘'), async () => {
  await closeMenus(page);
  await go(page, '#/settings?tab=general');
  await press(page.getByRole('tab', { name: '外观' }).first());
  const panel = page.locator('#settings-panel-appearance');
  await panel.waitFor();
  await panel.getByText('主题', { exact: true }).first().waitFor();
  for (const heading of ['壁纸', '字体']) await panel.getByRole('heading', { name: heading, exact: true }).first().waitFor();
  for (const label of ['终端字体', '终端字号']) await panel.getByText(label, { exact: true }).first().waitFor();

  const labels = await panel.getByRole('radiogroup', { name: '壁纸选择' }).getByRole('radio')
    .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
  const scenes = labels.filter((l) => l !== '无');
  assert.deepEqual(scenes.slice(0, 3), ['Kwork · 蔷薇庭园', 'Kwork · 肖像大厅', 'Kwork · 黄金乡'],
    `壁纸图库里 Kwork 的三张场景应排在最前，实际：${labels.join(' / ')}`);
  assert.ok(!labels.some((l) => /Cindy|悄悄话|夜色回眸|赤夜漫步|霓光侧影|棱镜碎光/.test(l)),
    `壁纸图库里不应有 Cindy 立绘：${labels.join(' / ')}`);
});

// ── D-121 取文件可取消 ───────────────────────────────────────────────────────

test(acc.case('D-121', '聊天里点开工作区一个大文件 → 出现带进度和「取消」的提示，取消后提示消失、文件没被打开'), slow, async () => {
  // ponytail: 局域网取回很快，取回不到 600ms 不弹提示；放 300 MB 保证点「取消」时还在取。
  const file = `${accName('big')}.bin`;
  files.push(file);
  await n.shell(WS, `head -c 300000000 /dev/urandom > ${file}`, 60_000);
  const entry = ((await n.must('fs_list', { workspace: WS, path: '' })).entries ?? []).find((e) => e.name === file);
  assert.ok((entry?.size ?? 0) >= 300_000_000, `准备的大文件不对：${JSON.stringify(entry)}`);

  const id = await startSession('Claude',
    `请把冒号后面这段原样作为你的完整回复，不要改动、不要加任何其他内容，也不要调用工具：文件 \`${file}\``);
  await waitTurnDone(id);
  const chip = stream().locator('code[role="button"]').filter({ hasText: file }).last();
  await chip.waitFor({ timeout: 30_000 });
  await chip.click();

  const toast = page.locator('[data-download-toast]');
  await toast.getByText(/正在(下载|从远端获取)/).first().waitFor({ timeout: 15_000 });
  await press(toast.getByRole('button', { name: '取消', exact: true }).first());
  await toast.waitFor({ state: 'detached', timeout: 10_000 });
  await page.waitForTimeout(3000);
  assert.equal(await page.getByText('从远端获取文件失败').count(), 0, '取消后不应再弹失败提示');
  assert.equal(await page.locator('[data-download-toast]').count(), 0, '取消后不应接着取、再弹进度提示');
});

// ── D-122 归档绑了自动化的任务 ───────────────────────────────────────────────

test(acc.case('D-122', '归档绑了自动化的任务先弹确认、说明下次运行会恢复；立即运行后任务被恢复出来并跑完'), slow, async () => {
  const name = accName('auto');
  automations.push(name);
  const args = {
    name, prompt: 'acc：请只回复 OK', kind: 'cron', cronExpr: '0 3 1 1 *', timezone: 'Asia/Shanghai', recurring: true,
    agentKind: 'claude-code', bindToCurrentSession: true, useWorktree: false, silentWhenIdle: true,
    notify: { desktop: false, feishu: false },
  };
  const id = await startSession('Claude',
    `请调用 kwork_scheduler 的 schedule_create 工具建一个自动化任务，参数原样用这个 JSON：${JSON.stringify(args)}。`
    + '不要加 model、providerId、effort、workingDir、targetSessionId。建好后只回复 DONE，不要做别的。');
  await waitTurnDone(id);

  await closeMenus(page);
  const row = sessionRow(page, id);
  await row.click({ button: 'right' });
  await press(page.getByRole('menuitem', { name: '归档', exact: true }).first());
  // 改前直接归档，下次触发时自动化被暂停。
  const dialog = page.getByRole('alertdialog');
  await dialog.waitFor({ timeout: 10_000 });
  await dialog.getByText(new RegExp(`${name}.*仍会运行，并恢复此任务`)).first().waitFor();
  await press(dialog.getByRole('button', { name: '确认', exact: true }));
  await row.waitFor({ state: 'detached', timeout: 15_000 });

  await go(page, '#/cc-agent/scheduled');
  const cell = automationCell(page, name);
  await cell.waitFor({ timeout: 30_000 });
  await press(cell.getByRole('button', { name: '立即运行' }));
  await cell.click();
  await page.getByLabel('状态：成功').first().waitFor({ timeout: 180_000 });
  await go(page, '#/cc-agent/new');
  await sessionRow(page, id).waitFor({ timeout: 30_000 });
  await sessionRow(page, id).click();
  await stream().getByText(`由自动化「${name}」发送`).first().waitFor({ timeout: 30_000 });
});

// ── D-123 对话分组右键菜单 ───────────────────────────────────────────────────

// ── D-124 右栏页签单独弹成窗口 ───────────────────────────────────────────────

test(acc.case('D-124', '右栏文件浏览器页签右键「在独立窗口中打开」→ 新窗口里面板正常；「合并回侧边栏」→ 窗口关闭、页签回到侧栏'), slow, async () => {
  const file = `${accName('popout')}.txt`;
  files.push(file);
  await n.must('fs_write', { workspace: WS, path: file, content: 'acc popout\n' });
  const id = await newSession(page, WS);
  sessions.push(id);
  await waitTurnDone(id);
  await expandRightPanel(page);
  await openRightPanel(page, '文件浏览器');
  const bar = page.getByTestId('right-sidebar-tab-bar');
  const tab = bar.getByText(/^文件浏览器/).filter({ visible: true }).first();
  await tab.waitFor();
  const popOut = async () => {
    await tab.click({ button: 'right' });
    await press(page.getByRole('menuitem', { name: '在独立窗口中打开' }).first());
  };
  // 页签窗口和后台预热的备用窗口地址一样（都带 sidebarTabWindow=1）。
  const tabWindows = () => browser.contexts().flatMap((c) => c.pages()).filter((x) => x.url().includes('sidebarTabWindow=1'));
  const findPopup = async (timeoutMs) => {
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await page.waitForTimeout(500)) {
      for (const p of tabWindows()) {
        if (await p.getByTestId('sidebar-tab-window-merge-back').isVisible().catch(() => false)) return p;
      }
    }
    return undefined;
  };
  // 备用窗口渲染层挂好、还没承载页签时显示「侧边栏标签 / 正在加载…」。
  const spareReady = async () => {
    for (const p of tabWindows()) if (await p.getByText('侧边栏标签', { exact: true }).count().catch(() => 0)) return true;
    return false;
  };
  // 准备：dev 实例里冷建的页签窗口要从 Vite 现编整个渲染层，常超过产品给窗口的 15 秒就绪时限，页签被退回右栏；
  // 产品在第一次弹出之后才后台预热备用窗口。还没有备用窗口时先弹一次（成败不论）把它热起来，再验。
  if (!(await spareReady())) {
    await popOut();
    const warm = await findPopup(30_000);
    if (warm) await warm.getByTestId('sidebar-tab-window-merge-back').click();
    await tab.waitFor({ timeout: 30_000 });
    for (const deadline = Date.now() + 60_000; !(await spareReady()) && Date.now() < deadline;) await page.waitForTimeout(1000);
  }

  await popOut();
  const popup = await findPopup(30_000);
  assert.ok(popup, '应出现一个单独的页签窗口');
  const mergeBack = popup.getByTestId('sidebar-tab-window-merge-back');
  const directoryEntry = popup.getByRole('button', { name: new RegExp(file.replace(/\./g, '\\.')) });
  await directoryEntry.waitFor({ timeout: 30_000 });
  const gridToggle = popup.getByRole('button', { name: '缩略图', exact: true });
  await gridToggle.click();
  assert.equal(await gridToggle.getAttribute('aria-pressed'), 'true');
  await directoryEntry.waitFor({ timeout: 30_000 });
  assert.equal(await popup.getByText('面板加载失败').count(), 0, '弹出窗口里的面板不应加载失败');

  await mergeBack.click();
  for (const deadline = Date.now() + 15_000; !popup.isClosed() && Date.now() < deadline;) await page.waitForTimeout(300);
  assert.ok(popup.isClosed(), '合并回侧边栏后窗口应关闭');
  await bar.getByText(/^文件浏览器/).filter({ visible: true }).first().waitFor({ timeout: 10_000 });
});

// ── D-125 工具结果图片 ───────────────────────────────────────────────────────

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-125', `agent 用浏览器截一张图 → 工作详情里直接显示这张图片（${engine}）`), slow, async () => {
    const site = await serveHtml('<h1>acc-shot</h1>');
    try {
      await withEmbeddedBrowser(async () => {
        const id = await startSession(engine,
          `请用 kwork_browser 的 browser 工具：先 action=open 打开网址 ${site.url}，再用 action=focus 把这个页签切到前台，`
          + '然后 action=screenshot（targetId 用 open 返回的那个）截一张图。截完只回复 DONE。');
        // 展开着右栏验；右栏收起时的截图由 D-452 验。
        await expandRightPanel(page);
        await waitTurnDone(id, 240_000);
        // 这一轮跑完后工具步骤收进「已工作」折叠，点开看工作详情。
        await press(stream().getByRole('button', { name: /^已工作/ }).last());
        const image = stream().locator('[data-tool-process-media="true"] img').first();
        await image.waitFor({ timeout: 30_000 });
        // 改前工作详情里只有工具返回的文字，没有图。
        await page.waitForFunction((el) => el.complete && el.naturalWidth > 0, await image.elementHandle(), { timeout: 30_000 });
      });
    } finally {
      await site.close();
    }
  });
}

// ── D-452 右栏收起时内置浏览器截图 ───────────────────────────────────────────

/** 只把 6 位数字画在 canvas 上：页面文字和 DOM 里都没有这串数字，只有截图里看得到。用大号等宽字（七段笔画模型会把 0 认成 2）。
 * ponytail: 页面源码里有偏移过的字符码，模型硬解码源码也能读出来；够挡住「看不到图就瞎猜」，挡不住刻意解码。 */
function canvasCodeHtml(code) {
  const shifted = [...code].map((d) => d.charCodeAt(0) + 7).join(',');
  return '<body style=margin:0;background:white><canvas id=c width=640 height=200></canvas><script>'
    + "var g=c.getContext('2d');g.fillStyle='black';g.font='bold 120px monospace';"
    + `g.fillText([${shifted}].map(function(x){return String.fromCharCode(x-7)}).join(''),30,150)`
    + '</script></body>';
}

const stableReply = () => stream().locator(':scope > :not([data-message-placeholder])').last();

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-452', `右栏收起后让 agent 截内置浏览器里的页面 → 说出的暗号正确，右栏仍是收起的（${engine}）`), slow, async () => {
    const code = String(100000 + Math.floor(Math.random() * 900000));
    const site = await serveHtml(canvasCodeHtml(code));
    try {
      // 右栏开合按会话记，会话在 afterEach 里删掉，右栏状态随之消失；浏览器后端由 withEmbeddedBrowser 放回。
      await withEmbeddedBrowser(async () => {
        const id = await startSession(engine,
          `请用 kwork_browser 的 browser 工具 action=open 打开这个网址：${site.url}。打开后只回复 DONE，这一轮不要截图、不要做别的。`,
          { model: engine === 'Claude' ? CLAUDE_VISION_MODEL : undefined });
        await waitTurnDone(id, 240_000);
        // agent 开页签时右栏会自动展开；像用户一样把它收起来，再让 agent 截图。
        await collapseRightPanel(page);
        await sendChatMessage(page,
          '请用 kwork_browser 的 browser 工具 action=screenshot 截一张刚才打开的那个页签（targetId 用上一轮 open 返回的那个）。'
          + '不要 open、focus、navigate，也不要用 snapshot、evaluate、extract，不要分析网址或页面源码。'
          + '页面上画着一串 6 位数字，只能看截图来读，读出后只回复这 6 位数字。');
        await waitTurnDone(id, 240_000);
        const reply = (await stableReply().innerText()).trim();
        // 改前右栏收起时 webview 是 0×0，截到空图，agent 说不出暗号。
        assert.ok(reply.includes(code), `agent 应从截图里读出 ${code}，实际回复：${reply.slice(0, 200)}`);
        assert.ok((await rightPanelWidth(page)) < 1, '截图不应把收起的右栏展开');
      });
    } finally {
      await site.close();
    }
  });
}
