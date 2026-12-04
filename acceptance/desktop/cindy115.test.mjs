// 上游 v0.1.108-beta..9e244c9ad 第一轮接入：D-107 token 速度 [双][A]、D-108 定时任务跑完模型改回原值 [双][A]、
// D-109 浏览器截图交给模型 [双][A]、D-110 提问卡文件引用可点击且保留换行 [A]、D-111 异步提问卡保留作答 [双][A]、
// D-112 已归档视图筛选按钮常驻 [A]、D-113 右栏浏览器切任务不重载 [A]、D-114 终端字体和字号 [A]、
// D-115 排队一条时 Ctrl+Enter 插话 [A]。D-116 走不了端到端，只在清单里。
// 结果核对：文件经 Server 对外接口读，模型目录经 agent_capabilities 读，其余看界面。
import assert from 'node:assert/strict';
import {
  USER, acc, accName, admin, after, afterEach, app, automationCell, before, chooseCodexGpt6Model, chooseEngine, chooseModel,
  choosePermission, closeMenus,
  currentEngine, deleteSession, detach, ensureFixtureProject, expandRightPanel, fake, go, newSession, node,
  openNewDraftForProject, openRightPanel, press, sendChatMessage, serveHtml, sessionRow, sidebarStatus, test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
/** lab 网关的 Claude 通道上能出字、能看图的另一个模型（deepseek-flash 不出字）。 */
const CLAUDE_OTHER_MODEL = 'gpt-5.6-terra';
const slow = { timeout: 360_000 };
let page;
let n;
let WS;
let originalEngine;
const sessions = [];
const automations = [];
const files = [];

before(async () => {
  ({ page } = await app());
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
const finishedTurns = () => stream().getByText(/^已工作/);
/** 消息流最后一条。消息流是虚拟列表，视口外的条目只留一个空的占位 div，要跳过。 */
const lastItem = () => stream().locator(':scope > :not([data-message-placeholder])').last();

/** 等这一轮跑完。侧栏行上的「运行中」比输入框上方的状态行晚亮，刚发出消息就等它消失会立刻返回：
 * 先等状态行出现（这一轮已经跑完的话等不到，不算错），再等状态行和「运行中」都消失。 */
async function waitTurnDone(id, timeout = 180_000) {
  const status = page.locator('[data-running-status-meta="true"]').first();
  await status.waitFor({ state: 'attached', timeout: 15_000 }).catch(() => {});
  await status.waitFor({ state: 'detached', timeout });
  await waitSessionIdle(page, id, timeout);
}

/** 在 acc-desktop 下开一个会话：选引擎、模型（不给就用该引擎默认）、权限档，发第一条消息，返回会话 id。 */
async function startSession(engine, text, { model, pickModel, permission = '完全访问' } = {}) {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, engine);
  if (pickModel) await pickModel(page);
  else if (model) await chooseModel(page, model);
  else if (engine === 'Claude') await chooseModel(page, FAST_MODEL);
  await choosePermission(page, permission);
  await sendChatMessage(page, text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = currentId();
  sessions.push(id);
  return id;
}


async function readWorkspaceFile(rel) {
  const r = await n.rpc('fs_read', { workspace: WS, path: rel });
  return r.status === 200 && !r.body.error ? (r.body.result?.content ?? null) : null;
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

// ── D-107 token 速度 ─────────────────────────────────────────────────────────

/** 这一轮跑的期间每 300ms 读一次状态行右侧的速度，返回读到的所有 tok/s 数值。 */
async function sampleRates(id, timeoutMs = 150_000) {
  const meta = page.locator('[data-running-status-meta="true"]').first();
  const running = sessionRow(page, id).getByRole('img', { name: '运行中' });
  const rates = [];
  let seenRunning = false;
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    const text = await meta.innerText({ timeout: 500 }).catch(() => '');
    const m = text.match(/([\d.]+)\s*tok\/s/);
    if (m) rates.push(Number(m[1]));
    if (await running.count()) seenRunning = true;
    else if (seenRunning) return rates;
    await page.waitForTimeout(300);
  }
  throw new Error(`${timeoutMs / 1000} 秒内会话 ${id} 没跑完`);
}

test(acc.case('D-107', 'Claude 只用一条 Bash 写长 heredoc，回复过程中状态行显示 token 速度'), slow, async () => {
  const file = `${accName('rate')}.txt`;
  files.push(file);
  const id = await startSession('Claude',
    `只调用一次 Bash 工具，用 heredoc 写文件：cat > ${file} <<'EOF' …… EOF，内容是 150 行，`
    + '第 N 行写「第 N 行：acc 速度测试，这一行只是为了让命令参数足够长」。不要用 Write 或 Edit 工具，'
    + '不要分多次写，调用前后都不要输出任何文字，写完只回复 OK。');
  const rates = await sampleRates(id);
  const content = await readWorkspaceFile(file);
  assert.ok((content?.split('\n').length ?? 0) >= 100, `agent 应用 Bash 写出 150 行的 ${file}，实际：${content?.slice(0, 200)}`);
  // 改前只有 Write / Edit 的参数算作输出，这种几乎没有正文的回合状态行显示不出速度或明显偏低。
  assert.ok(rates.length >= 3, `回复过程中状态行应多次显示 tok/s，实际只读到 ${rates.length} 次`);
  assert.ok(Math.max(...rates) >= 10, `读到的速度明显偏低：${rates.join(', ')}`);
});

test(acc.case('D-107', 'Codex 回答一道需要推理的题，回复过程中状态行显示 token 速度'), slow, async () => {
  // Codex 的速度在每次模型调用结束、收到用量时才更新：只调用一次模型的回答在运行中显示不出速度，
  // 让它推理一步就跑一条命令，一轮里分成多次模型调用。
  const id = await startSession('Codex',
    '一个三位数，各位数字之和是 15，百位比个位大 3，十位是百位和个位的平均数，把三个数字倒过来后比原数小 297。'
    + '请分 4 步推理，每一步先写出这一步的推理，再单独调用一次命令行执行 `sleep 2 && echo step<N>`（N 是第几步），'
    + '看到输出后再写下一步；不要把多条命令合并成一次调用。最后单独一行写出这个数。');
  const rates = await sampleRates(id);
  assert.ok(rates.length >= 3, `回复过程中状态行应多次显示 tok/s，实际只读到 ${rates.length} 次`);
  assert.ok(Math.max(...rates) > 0, `读到的速度都是 0：${rates.join(', ')}`);
});

// ── D-108 定时任务跑完模型改回原值 ─────────────────────────────────────────────

/** lab Codex 订阅目录里的模型；账号所在模型分组只放行一个 Codex 模型时，临时把这些也放进去。 */
const CODEX_EXTRA_MODELS = ['gpt-6-sol', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'];

const capabilityModels = async (agent) => (await n.must('agent_capabilities', { agent })).availableModels ?? [];

/** 账号所在模型分组里这个引擎放行的模型不足两个时，临时补上 extra 跑完 fn，再按原清单放回。 */
async function withTwoModels(agent, extra, fn) {
  const groupId = (await admin('admin_operator_get', { name: USER })).model_group_id;
  if (!groupId || (await capabilityModels(agent)).length >= 2) return fn();
  const engineKey = agent === 'codex' ? 'codex' : 'claude';
  const original = (await admin('admin_model_group_list')).groups.find((g) => g.id === groupId).model_ids;
  const current = original[engineKey] ?? [];
  await admin('admin_model_group_update', {
    group_id: groupId, models: { ...original, [engineKey]: [...current, ...extra.filter((m) => !current.includes(m))] },
  });
  try {
    for (const deadline = Date.now() + 60_000; (await capabilityModels(agent)).length < 2 && Date.now() < deadline;) {
      await new Promise((r) => setTimeout(r, 2000));
    }
    return await fn();
  } finally {
    await admin('admin_model_group_update', { group_id: groupId, models: original });
  }
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-108', `会话模型 X，绑定它的自动化指定另一模型 Y，立即运行跑完后选择器仍是 X（${engine}）`), slow, async () => {
    const agent = engine === 'Claude' ? 'claude-code' : 'codex';
    // X 取补模型之前就放行的，桌面模型列表里一定有；Y 只交给 Server 上的自动化用。
    const before = await capabilityModels(agent);
    const x = before.find((m) => m.id === FAST_MODEL) ?? before[0];
    await withTwoModels(agent, engine === 'Codex' ? CODEX_EXTRA_MODELS : [], async () => {
      const models = await capabilityModels(agent);
      const find = (name) => models.find((m) => m.id === name || m.displayName === name);
      const y = (engine === 'Claude' && find(CLAUDE_OTHER_MODEL)) || models.find((m) => m.id !== x?.id);
      assert.ok(x && y, `Server 上 ${agent} 的模型目录不足两个：${models.map((m) => m.id).join(', ')}`);

      const name = accName('auto');
      automations.push(name);
      const args = {
        name, prompt: 'acc：请只回复 OK', kind: 'cron', cronExpr: '0 3 1 1 *', timezone: 'Asia/Shanghai', recurring: true,
        agentKind: agent, model: y.id, bindToCurrentSession: true, useWorktree: false, silentWhenIdle: true,
        notify: { desktop: false, feishu: false },
      };
      const id = await startSession(engine,
        `请调用 kwork_scheduler 的 schedule_create 工具建一个自动化任务，参数原样用这个 JSON：${JSON.stringify(args)}。`
        + '不要加 providerId、effort、workingDir、targetSessionId。建好后只回复 DONE，不要做别的。',
        { model: x.displayName });
      await waitTurnDone(id);

      await closeMenus(page);
      await go(page, '#/cc-agent/scheduled');
      const cell = automationCell(page, name);
      await cell.waitFor({ timeout: 30_000 });
      await press(cell.getByRole('button', { name: '立即运行' }));
      await go(page, `#/cc-agent/${id}`);
      await stream().getByText(`由自动化「${name}」发送`).first().waitFor({ timeout: 60_000 });
      await waitTurnDone(id, 240_000);

      // 改前跑完这一次，会话模型被永久改成 Y。
      const label = await page.getByRole('button', { name: /^选择模型。当前：/ }).first().getAttribute('aria-label');
      assert.ok(label.includes(x.displayName) && !label.includes(y.displayName),
        `自动化跑完后选择器应仍是 ${x.displayName}，实际：${label}`);
    });
  });
}

// ── D-109 浏览器截图交给模型 ─────────────────────────────────────────────────

/** 只把 6 位数字画在 canvas 上：页面文字和 DOM 里都没有这串数字，只有截图里看得到。用大号等宽字（七段笔画模型会把 0 认成 2）。
 * ponytail: 页面源码里有偏移过的字符码，模型硬解码源码也能读出来；够挡住「看不到图就瞎猜」，挡不住刻意解码。 */
function canvasCodeHtml(code) {
  const shifted = [...code].map((d) => d.charCodeAt(0) + 7).join(',');
  return '<body style=margin:0;background:white><canvas id=c width=640 height=200></canvas><script>'
    + "var g=c.getContext('2d');g.fillStyle='black';g.font='bold 120px monospace';"
    + `g.fillText([${shifted}].map(function(x){return String.fromCharCode(x-7)}).join(''),30,150)`
    + '</script></body>';
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-109', `agent 用内置浏览器打开只把暗号画在 canvas 上的页面并截图，说出的暗号正确（${engine}）`), slow, async () => {
    const code = String(100000 + Math.floor(Math.random() * 900000));
    const site = await serveHtml(canvasCodeHtml(code));
    try {
      await withEmbeddedBrowser(async () => {
        const id = await startSession(engine,
          '请用 kwork_browser 的 browser 工具：先 action=open 打开下面这个网址，再用 action=focus 把这个页签切到前台，'
          + '然后 action=screenshot（targetId 用 open 返回的那个）截图。'
          + '页面上画着一串 6 位数字，只能看截图来读，不要用 snapshot、evaluate、extract，也不要分析网址或页面源码。'
          + `读出后只回复这 6 位数字。网址：${site.url}`,
          { model: engine === 'Claude' ? CLAUDE_OTHER_MODEL : undefined });
        // 展开着右栏验；右栏收起时的截图由 D-452 验。
        await expandRightPanel(page);
        await waitTurnDone(id, 240_000);
        const reply = (await lastItem().innerText()).trim();
        // 改前截图只以本机路径或 base64 文字交给模型，Server 上的模型看不到图。
        assert.ok(reply.includes(code), `agent 应从截图里读出 ${code}，实际回复：${reply.slice(0, 200)}`);
      });
    } finally {
      await site.close();
    }
  });
}

// ── D-110 提问卡文件引用可点击、保留换行 ─────────────────────────────────────

/** 提问卡：带「收起问题卡片」按钮和题目滚动区的那张（提问原文也出现在用户消息和思考里）。 */
const questionCard = () => page.locator('div')
  .filter({ has: page.getByRole('button', { name: '收起问题卡片' }) })
  .filter({ has: page.getByTestId('interaction-prompt-scroll-region') })
  .last();

test(acc.case('D-110', 'AskUserQuestion 问一个两行问题带工作区文件路径 → 分两行显示，路径可点开看到文件'), slow, async () => {
  const file = `${accName('ask')}.txt`;
  const line1 = accName('line1');
  const body = accName('body');
  files.push(file);
  await n.must('fs_write', { workspace: WS, path: file, content: `${body}\n` });
  const id = await startSession('Claude',
    '请调用 AskUserQuestion 工具问我一个问题，question 参数必须是两行，中间用换行符分隔：'
    + `第一行是「${line1}」，第二行是「请看 ${file}」。给两个选项 ACC-YES 和 ACC-NO。我回答后只回复 OK。`);
  const card = questionCard();
  await card.waitFor({ timeout: 120_000 });
  const question = card.locator('span.whitespace-pre-wrap').filter({ hasText: line1 }).first();
  await question.waitFor();
  // innerText 按渲染结果取文字：换行被挤成空格时这里拿到的就是一行。
  const shown = await question.innerText();
  assert.match(shown, new RegExp(`${line1}\\s*\\n\\s*请看`), `问题应分两行显示，实际：${JSON.stringify(shown)}`);

  const link = question.locator('a').filter({ hasText: file }).first();
  await link.waitFor({ timeout: 15_000 });
  await link.click();
  await page.getByText(body).first().waitFor({ timeout: 30_000 });
  await page.keyboard.press('Escape');
  await page.getByText(body).first().waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});

  // 收尾：答掉这道题让这一轮结束（Esc 若连带跳过了提问，就没有选项可点了）。
  const yes = card.getByRole('button', { name: /ACC-YES/ });
  if (await yes.count()) await press(yes.first());
  await waitTurnDone(id);
});

// ── D-111 异步提问卡保留作答 ─────────────────────────────────────────────────

const ASYNC = [
  { engine: 'Claude', tool: 'kwork_helper 的 ask_user_question_async 工具' },
  { engine: 'Codex', tool: '异步提问工具 request_user_input_async', pickModel: chooseCodexGpt6Model },
];

for (const { engine, tool, pickModel } of ASYNC) {
  test(acc.case('D-111', `异步提问作答到一半这一轮就结束 → 卡片和作答都还在，「发送并继续」补发后 agent 接着回复（${engine}）`), slow, async () => {
    const pick = accName('pick').toUpperCase();
    const other = accName('other').toUpperCase();
    const typed = accName('typed');
    await startSession(engine,
      `请先调用${tool}问我两个问题：第一题「acc 第一题」，选项 ${pick} 和 ${other}；第二题「acc 第二题」，选项 ACC-Y 和 ACC-N。`
      + '调用后不要等我回答，立刻用命令行执行 `sleep 25 && echo slept`，然后只回复「已提问」结束这一轮。'
      + '之后如果收到我对这两个问题的回答，只回复我第一题选的代号和第二题写的内容，不要别的。',
      { pickModel });
    const card = questionCard();
    await card.waitFor({ timeout: 120_000 });
    assert.equal(await finishedTurns().count(), 0, '提问卡出现时这一轮应还在跑');

    // 第一题选一个选项（自动翻到第二题，还没提交），第二题写到一半不提交。
    await press(card.getByRole('button', { name: new RegExp(pick) }).first());
    await card.getByText('acc 第二题').first().waitFor();
    await press(page.getByText('输入其他回答…', { exact: true }).first());
    const box = page.getByPlaceholder('请输入回答…');
    await box.click();
    await page.keyboard.type(typed);
    assert.equal(await finishedTurns().count(), 0, '作答时这一轮应还在跑，否则测不到「轮次结束后保留」');

    // 改前这一轮结束时卡片被收走，作答丢失。
    await finishedTurns().first().waitFor({ timeout: 180_000 });
    await page.waitForTimeout(2000);
    assert.ok(await card.isVisible(), '这一轮结束后提问卡应仍在');
    assert.equal(await box.inputValue(), typed, '这一轮结束后第二题写到一半的内容应保留');
    const send = page.getByRole('button', { name: '发送并继续', exact: true }).first();
    await send.waitFor({ timeout: 10_000 });
    await press(send);

    // 补发成一条用户消息（第二题写的内容只在这条里出现），agent 接着回复。
    await stream().getByText(typed).first().waitFor({ timeout: 30_000 });
    for (const deadline = Date.now() + 180_000; (await finishedTurns().count()) < 2 && Date.now() < deadline;) {
      await page.waitForTimeout(1000);
    }
    const reply = (await lastItem().innerText()).trim();
    assert.ok(reply.includes(pick), `agent 应用上补发的答案回复 ${pick}，实际：${reply.slice(0, 200)}`);
  });
}

// ── D-112 已归档视图筛选按钮常驻 ─────────────────────────────────────────────

test(acc.case('D-112', '侧栏切到「已归档」→ 不悬停也看得到整理侧边栏按钮，并带提醒点'), async () => {
  await go(page, '#/cc-agent/new');
  await sidebarStatus(page, '已归档');
  try {
    // 移开指针、去掉焦点：悬停或键盘焦点都会让按钮显出来，要看的是都没有时。
    await page.evaluate(() => document.activeElement?.blur?.());
    const main = await page.getByTestId('create-agent-main').boundingBox();
    await page.mouse.move(main.x + main.width / 2, main.y + main.height / 2);
    await page.waitForTimeout(500);
    const trigger = page.getByRole('button', { name: /^整理侧边栏/ })
      .filter({ has: page.locator('span[aria-hidden].rounded-full') }).first();
    await trigger.waitFor({ state: 'attached', timeout: 5000 })
      .catch(() => assert.fail('「已归档」视图下整理侧边栏按钮上应有提醒点'));
    const opacity = await trigger.evaluate((el) => {
      let o = 1;
      for (let x = el; x; x = x.parentElement) o *= Number(getComputedStyle(x).opacity);
      return o;
    });
    assert.equal(opacity, 1, `不悬停时整理侧边栏按钮应常驻可见，实际叠加透明度 ${opacity}`);
  } finally {
    await sidebarStatus(page, '活跃');
  }
});

// ── D-113 右栏浏览器切任务不重载 ─────────────────────────────────────────────

test(acc.case('D-113', '任务 A 的右栏浏览器打开页面，切到任务 B 再切回 → 页面没有重新加载'), async () => {
  const a = await newSession(page, WS);
  sessions.push(a);
  const b = await newSession(page, WS);
  sessions.push(b);
  await waitTurnDone(b);
  await sessionRow(page, a).click();
  await waitSessionIdle(page, a);

  await expandRightPanel(page);
  await openRightPanel(page, '浏览器');
  // 地址栏是「刷新」后面那颗按钮，点了才变成输入框。
  await press(page.getByRole('button', { name: '刷新', exact: true }).filter({ visible: true }).last()
    .locator('xpath=following::button[1]'));
  // 每次加载都换一个随机标题；页签显示页面标题，标题变了就是重新加载过。
  const url = 'data:text/html,<script>document.title="acc-t-"+Math.random().toString(36).slice(2,10)</script>';
  await page.getByPlaceholder('输入网址或搜索关键词').fill(url);
  await page.keyboard.press('Enter');
  const pill = page.getByTestId('right-sidebar-tab-bar').getByText(/^acc-t-/).first();
  await pill.waitFor({ timeout: 15_000 });
  const title = (await pill.innerText()).trim();

  await sessionRow(page, b).click();
  await page.waitForFunction((id) => location.hash.includes(id), b);
  await page.waitForTimeout(2000);
  await sessionRow(page, a).click();
  await page.waitForFunction((id) => location.hash.includes(id), a);
  await pill.waitFor({ timeout: 15_000 });
  await page.waitForTimeout(3000); // 重新加载的话，新标题会在这段时间里换上
  assert.equal((await pill.innerText()).trim(), title, '切回任务 A 后浏览器页面不应重新加载');
});

// ── D-114 终端字体和字号 ─────────────────────────────────────────────────────

test(acc.case('D-114', '设置 → 外观里终端字体改 Consolas、字号改 16 → 工作区终端按新字体字号显示'), async () => {
  const original = await page.evaluate(() => window.electronAPI.appearanceSettings.getSync());
  assert.ok(original, '准备失败：读不到本机外观设置');
  try {
    await closeMenus(page);
    await go(page, '#/settings?tab=appearance');
    await press(page.getByRole('button', { name: '选择终端字体', exact: true }));
    await page.getByPlaceholder('输入 font-family').fill('Consolas');
    await press(page.getByRole('button', { name: '应用', exact: true }).first());
    const size = page.getByRole('spinbutton', { name: '终端字号', exact: true });
    await size.fill('16');
    await size.press('Enter');
    await page.getByRole('button', { name: '选择终端字体', exact: true }).getByText('Consolas').waitFor();

    const id = await newSession(page, WS);
    sessions.push(id);
    await expandRightPanel(page);
    const open = page.getByRole('button', { name: /^打开终端/ }).filter({ visible: true }).first();
    if (await open.count()) await open.click();
    else await page.getByTestId('right-sidebar-tab-bar').getByText(/^终端 \d+$/).first().click();
    const rows = page.locator('.xterm').filter({ visible: true }).first().locator('.xterm-rows');
    await rows.waitFor({ timeout: 20_000 });
    const font = await rows.evaluate((el) => ({ family: getComputedStyle(el).fontFamily, size: getComputedStyle(el).fontSize }));
    assert.match(font.family, /Consolas/, `终端字体应是 Consolas，实际：${font.family}`);
    assert.equal(font.size, '16px', `终端字号应是 16，实际：${font.size}`);
  } finally {
    await page.evaluate((o) => window.electronAPI.appearanceSettings.setPatch({
      terminalFamily: o.terminalFamily ?? '',
      terminalSize: o.terminalSize ?? 13,
    }), original);
  }
});

// ── D-115 排队一条时 Ctrl+Enter 插话 ────────────────────────────────────────

test(acc.case('D-115', 'agent 回复中排队一条，清空输入框按 Ctrl+Enter → 排队消息立刻作为插话发出'), slow, async () => {
  const preference = page.getByRole('combobox', { name: 'Solo 运行中的发送方式' });
  const setMode = async (mode) => {
    await go(page, '#/settings?tab=general');
    await preference.click();
    await press(page.getByRole('option', { name: mode, exact: true }));
    await preference.getByText(mode, { exact: true }).waitFor();
  };
  await go(page, '#/settings?tab=general');
  const previousMode = (await preference.textContent()).trim();
  const changedMode = previousMode !== '等本轮结束';
  try {
    if (changedMode) await setMode('等本轮结束');
    const queued = accName('steer-input');
    const steer = accName('steer-reply');
    const id = await startSession('Claude', fake(
      { when: queued, text: steer },
      { text: steer, sleep: 32 },
    ));
    await sessionRow(page, id).getByRole('img', { name: '运行中' }).waitFor({ timeout: 60_000 });
    const composer = page.locator('[data-chat-input-root]').first();
    const editor = composer.locator('[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await editor.type(queued);
    await composer.getByRole('button', { name: '排队发送', exact: true }).click();
    const queue = page.getByRole('region', { name: '待发送消息队列' });
    await queue.getByText(queued).first().waitFor({ timeout: 5_000 });

    await editor.click();
    assert.equal((await editor.innerText()).trim(), '', '已排队的消息应清空输入框');
    await page.keyboard.press('Control+Enter');
    await queue.getByText(queued).first().waitFor({ state: 'detached', timeout: 5_000 });
    await stream().getByText(queued).first().waitFor({ timeout: 10_000 });
    assert.equal(await finishedTurns().count(), 0, '排队消息应在这一轮还在跑时作为插话发出');
    await stream().getByText(steer, { exact: true }).first().waitFor({ timeout: 180_000 });
    await waitTurnDone(id);
  } finally {
    if (changedMode) await setMode(previousMode);
  }
});
