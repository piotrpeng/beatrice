// 聊天：D-09 发消息 → 出现用户气泡，随后流式出现回复 [双]（SSH 项目的一半在每周档）。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, ensureFixtureSshProject, go, openNewDraftForProject, sendChatMessage, sessionRow, test,
  waitSessionIdle,
} from './desktop.mjs';

/** 两个引擎的模型目录里都有、出字快的模型。 */
const FAST_MODEL = 'glm-5.3-flash';
let page;
let WS;
let originalEngine;
const created = [];

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
    await openNewDraftForProject(page, WS).catch(() => {});
    if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  } finally {
    await detach();
  }
});

/** 一道随机加法：答案不在提问里出现，页面上出现答案只能是模型真回复了。 */
function question() {
  const a = 1000 + Math.floor(Math.random() * 8000);
  const b = 1000 + Math.floor(Math.random() * 8000);
  return { text: `请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容。`, answer: String(a + b) };
}

async function askInNewSession(engine, project = WS, draft = {}) {
  await openNewDraftForProject(page, project, draft);
  await chooseEngine(page, engine);
  await chooseModel(page, FAST_MODEL);
  const q = question();
  await sendChatMessage(page, q.text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  return { id, q };
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-09', `发消息后出现用户气泡和流式回复（${engine} · AWB 项目）`), async () => {
    const { id, q } = await askInNewSession(engine);
    await page.getByText(q.text, { exact: true }).first().waitFor();
    await page.getByText(q.answer).first().waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);
    assert.equal(await sessionRow(page, id).count(), 1, '会话应出现在侧栏');
  });
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-09', `发消息后出现用户气泡和流式回复（${engine} · SSH 项目）`), { skip: !WEEKLY && '每周档' }, async () => {
    const { id, q } = await askInNewSession(engine, await ensureFixtureSshProject(page), { worktree: null });
    await page.getByText(q.text, { exact: true }).first().waitFor();
    await page.getByText(q.answer).first().waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);
    assert.equal(await sessionRow(page, id).count(), 1, '会话应出现在侧栏');
  });
}

const weekly = { skip: !WEEKLY && '每周档' };

/** 当前会话里等到回复区出现某段文字。 */
async function waitReply(text, timeout = 120_000) {
  await page.getByText(text).first().waitFor({ timeout });
}

test(acc.case('D-10', '生成中点停止：流式中断，可以接着发'), weekly, async () => {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  await sendChatMessage(page, '请从 1 数到 400，每行一个数字，不要省略，不要说别的。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  const stop = page.getByRole('button', { name: '停止生成' });
  await page.getByText(/^\s*20\s*$/).first().waitFor({ timeout: 120_000 }); // 已经开始出字
  await stop.click();
  await stop.waitFor({ state: 'detached', timeout: 15_000 });
  // 停下后数字不再往上涨（页面上别的状态文字会变，只看数到了几）。
  const maxShown = async () => Math.max(0, ...((await page.locator('main').first().innerText()).match(/^\s*\d{1,3}\s*$/gm) ?? []).map(Number));
  const before = await maxShown();
  await page.waitForTimeout(3000);
  assert.equal(await maxShown(), before, '点停止后回复不应再继续往下数');
  assert.ok(before < 400, `不应数到 400（停在 ${before}）`);
  // 停下后可以接着发。
  const q = question();
  await sendChatMessage(page, q.text);
  await waitReply(q.answer);
});

test(acc.case('D-11', '上传附件后提问，agent 能读到附件内容（AWB 项目）'), weekly, async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const secret = `ACC-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'acc-')), 'acc-attach.txt');
  writeFileSync(file, `附件里的暗号是 ${secret}\n`);
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  // 附件入口在 @ 面板第一项「添加文件、图片或视频…」，由应用自己弹文件选择框。
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await editor.type('@');
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByText('添加文件、图片或视频…', { exact: true }).first().click(),
  ]);
  await chooser.setFiles(file);
  // 选完附件出现在输入框上（附件卡的按钮名是「Preview <文件名>」）。
  await page.getByRole('button', { name: /acc-attach\.txt/ }).first().waitFor({ timeout: 30_000 });
  await sendChatMessage(page, '附件里的暗号是什么？只回复暗号本身。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  created.push(page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1]);
  await waitReply(secret);
});

test(acc.case('D-12', '输入 @ 选文件插入引用，agent 能读到这个文件'), weekly, async () => {
  const n = await (await import('./desktop.mjs')).node();
  const secret = `ACC-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
  const name = `acc-mention-${secret.slice(4).toLowerCase()}.txt`;
  await n.must('fs_write', { workspace: WS, path: name, content: `文件里的暗号是 ${secret}\n` });
  try {
    await openNewDraftForProject(page, WS);
    await chooseEngine(page, 'Claude');
    await chooseModel(page, FAST_MODEL);
    const editor = page.locator('[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await editor.type(`@${name.slice(0, 14)}`);
    await page.getByText(name).first().click();
    await editor.type(' 这个文件里的暗号是什么？只回复暗号本身。');
    await page.getByRole('button', { name: '发送消息' }).click();
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    created.push(page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1]);
    await waitReply(secret);
  } finally {
    await n.rpc('fs_delete', { workspace: WS, path: name });
  }
});

for (const engine of ['Claude', 'Codex']) {
  for (const kind of ['AWB', 'SSH']) {
  }
}

test(acc.case('D-29', '会话里切换模型后发消息，这条用的是新模型（Claude）'), weekly, async () => {
  const n = await (await import('./desktop.mjs')).node();
  const turnsOf = async (model) => ((await n.must('operator_usage', { days: 1, slim: true })).daily_by_model ?? [])
    .filter((p) => p.model === model).reduce((a, p) => a + (p.turns ?? 0), 0);
  const { id, q } = await askInNewSession('Claude');
  await waitReply(q.answer);
  await waitSessionIdle(page, id);
  const other = 'gpt-5.6-terra'; // lab 网关的 Claude 通道上 deepseek-flash 不通，换一个能用的
  const before = await turnsOf(other);
  await chooseModel(page, other);
  const q2 = question();
  await sendChatMessage(page, q2.text);
  await waitReply(q2.answer);
  await waitSessionIdle(page, id);
  const deadline = Date.now() + 20_000;
  let after = before;
  while (Date.now() < deadline && (after = await turnsOf(other)) <= before) await page.waitForTimeout(1000);
  assert.ok(after > before, `切到 ${other} 后发的这条应记在 ${other} 名下（Server 用量 ${before} → ${after}）`);
});

for (const kind of ['AWB', 'SSH']) {
  test(acc.case('D-76', `会话里先切到另一个模型再切回，每次切完发的消息都由刚选的模型回复（Claude · ${kind} 项目）`), async () => {
    const n = await (await import('./desktop.mjs')).node();
    const turnsOf = async (model) => ((await n.must('operator_usage', { days: 1, slim: true })).daily_by_model ?? [])
      .filter((p) => p.model === model).reduce((a, p) => a + (p.turns ?? 0), 0);
    const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    const { id, q } = await askInNewSession('Claude', project, kind === 'AWB' ? {} : { worktree: null });
    await waitReply(q.answer);
    await waitSessionIdle(page, id);
    const other = 'gpt-5.6-terra';
    for (const model of [other, FAST_MODEL]) {
      const before = await turnsOf(model);
      await chooseModel(page, model);
      const next = question();
      await sendChatMessage(page, next.text);
      await waitReply(next.answer);
      await waitSessionIdle(page, id);
      const deadline = Date.now() + 20_000;
      let after = before;
      while (Date.now() < deadline && (after = await turnsOf(model)) <= before) await page.waitForTimeout(1000);
      assert.ok(after > before, `切到 ${model} 后发的这条应记在 ${model} 名下（Server 用量 ${before} → ${after}）`);
    }
  });
}

test(acc.case('D-97', '会话的 Server 进程闲置被回收后再换模型发消息，回复由刚选的模型给出（Claude · AWB 项目）'), async () => {
  const { node, admin } = await import('./desktop.mjs');
  const n = await node();
  const turnsOf = async (model) => ((await n.must('operator_usage', { days: 1, slim: true })).daily_by_model ?? [])
    .filter((p) => p.model === model).reduce((a, p) => a + (p.turns ?? 0), 0);
  const { id, q } = await askInNewSession('Claude');
  await waitReply(q.answer);
  await waitSessionIdle(page, id);
  // 模拟 Server 闲置回收：只杀这个会话在节点上的 Claude 进程，桌面这头的会话对象还在。
  const { sessions = [] } = await admin('admin_operator_node_session_list', { name: 'marcus' });
  const serverSession = sessions.find((s) => s.title === id);
  assert.ok(serverSession, `Server 上找不到标题为 ${id} 的会话`);
  const { nodes = [] } = await admin('admin_node_list');
  await admin('admin_node_session_stop', { node_id: nodes[0].id, session_id: serverSession.id });
  const other = 'gpt-5.6-terra';
  const before = await turnsOf(other);
  await chooseModel(page, other);
  const next = question();
  await sendChatMessage(page, next.text);
  await waitReply(next.answer);
  await waitSessionIdle(page, id);
  const deadline = Date.now() + 20_000;
  let after = before;
  while (Date.now() < deadline && (after = await turnsOf(other)) <= before) await page.waitForTimeout(1000);
  assert.ok(after > before, `进程被收走后切到 ${other} 发的这条应记在 ${other} 名下（Server 用量 ${before} → ${after}）`);
});

for (const kind of ['AWB', 'SSH']) {
  test(acc.case('D-98', `agent 调 send_to_session 新建会话并指定另一个模型 → 建成功，新会话由该模型回复（Claude · ${kind} 项目）`), { timeout: 300_000 }, async () => {
    const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    const { id, q } = await askInNewSession('Claude', project, kind === 'AWB' ? {} : { worktree: null });
    await waitReply(q.answer);
    await waitSessionIdle(page, id);
    const title = `acc-route-${Math.random().toString(36).slice(2, 8)}`;
    await sendChatMessage(page, `请调用 kwork_helper 的 send_to_session 工具新建一个会话：不要填 target_session_id，title 填 ${title}，model 填 gpt-5.6-terra，message 填「请只回复 OK」。调用完成后原样回复工具返回的完整 JSON。`);
    // 回复里带着新会话的 id；SSH 项目的会话行折在项目组里，侧栏上找不到，所以从回复里取。
    const reply = page.getByText(new RegExp(`"target_session_id":"[0-9a-f-]{36}"`)).first();
    await reply.waitFor({ timeout: 120_000 });
    const text = await reply.innerText();
    assert.match(text, /"ok":true/, `新建会话应成功：${text.slice(0, 300)}`);
    const newId = text.match(/"target_session_id":"([0-9a-f-]{36})"/)[1];
    created.push(newId);
    await waitSessionIdle(page, id);
    // 打开新会话：输入框上的模型是指定的那个，且它已经答出 OK。
    await go(page, `#/cc-agent/${newId}`);
    await page.getByText(title).first().waitFor({ timeout: 30_000 });
    await page.getByText('gpt-5.6-terra', { exact: true }).first().waitFor({ timeout: 30_000 });
    await page.getByText('OK', { exact: true }).first().waitFor({ timeout: 120_000 });
  });
}

test(acc.case('D-99', 'agent 调 send_to_session 新建会话不填 title → 侧栏标题换成辅助模型起的标题（Claude · AWB 项目）'), { timeout: 300_000 }, async () => {
  const { id, q } = await askInNewSession('Claude');
  await waitReply(q.answer);
  await waitSessionIdle(page, id);
  const opening = '请你接手下面这件事';
  const handoff = `${opening}：只回复一个词 OK，不要调用任何工具，也不要解释。`;
  await sendChatMessage(page, `请调用 kwork_helper 的 send_to_session 工具新建一个会话：不要填 target_session_id，不要填 title，message 一字不改地填「${handoff}」。调用完成后原样回复工具返回的完整 JSON。`);
  const reply = page.getByText(new RegExp(`"target_session_id":"[0-9a-f-]{36}"`)).first();
  await reply.waitFor({ timeout: 120_000 });
  const text = await reply.innerText();
  assert.match(text, /"ok":true/, `新建会话应成功：${text.slice(0, 300)}`);
  const newId = text.match(/"target_session_id":"([0-9a-f-]{36})"/)[1];
  created.push(newId);
  // 先是交接说明第一行做占位，辅助模型返回后换成它起的标题。
  const row = sessionRow(page, newId);
  await row.waitFor({ timeout: 30_000 });
  const deadline = Date.now() + 90_000;
  let shown = '';
  while (Date.now() < deadline) {
    shown = (await row.innerText().catch(() => '')).trim();
    if (shown && !shown.includes(opening) && !shown.includes('New Maker')) break;
    await page.waitForTimeout(1000);
  }
  assert.ok(shown && !shown.includes(opening) && !shown.includes('New Maker'), `侧栏标题应换成辅助模型起的标题，实际：${shown}`);
});

for (const [kind, gate] of [['AWB', {}], ['SSH', weekly]]) {
  test(acc.case('D-30', `工作区外的新文件右键在侧边栏文件浏览器中打开（${kind} 项目）`), gate, async () => {
    const n = await (await import('./desktop.mjs')).node();
    const secret = `ACC-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
    // 家目录下、不在任何工作区里。文件名固定、每次覆盖，只留这一个文件。
    // 终端 /term 沙箱里的家目录是临时挂载，只能经 /fs/operator/put 写。
    const { personal_root: root } = await n.must('whoami');
    const absDir = `${root}/home/acc-outside`;
    const name = 'acc-outside.txt';
    const absPath = `${absDir}/${name}`;
    await n.writeOperatorFile(absPath, `外部文件暗号 ${secret}\n`);
    const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    await openNewDraftForProject(page, project, kind === 'AWB' ? {} : { worktree: null });
    await chooseEngine(page, 'Claude');
    await chooseModel(page, FAST_MODEL);
    // 目录和文件名分开给：完整路径只会出现在 agent 的回复里。
    await sendChatMessage(page, `目录 ${absDir} 下有个文件叫 ${name}。请只回复它的完整绝对路径，用一对反引号包成行内代码，不要任何其他内容，也不要调用工具。`);
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);
    const chip = page.locator('code[role="button"]').filter({ hasText: absPath }).first();
    await chip.waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);
    await chip.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '在侧边栏文件浏览器中打开' }).first().click();
    await page.getByText(`外部文件暗号 ${secret}`).first().waitFor({ timeout: 30_000 });
    assert.equal(await page.getByText('不在当前任务工作目录内').count(), 0, '不应再提示文件不在工作区');
  });
}

/** 1×1 的 PNG：只验能不能显示出来，不关心内容。 */
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

for (const [kind, gate] of [['AWB', {}], ['SSH', weekly]]) {
  test(acc.case('D-44', `工作区外个人目录里的图片用 Markdown 贴进回复后能直接显示（${kind} 项目）`), gate, async () => {
    const n = await (await import('./desktop.mjs')).node();
    // 同 D-30：家目录下、不在任何工作区里，文件名固定、每次覆盖。
    const { personal_root: root } = await n.must('whoami');
    const absDir = `${root}/home/acc-outside`;
    const name = 'acc-inline.png';
    await n.writeOperatorFile(`${absDir}/${name}`, TINY_PNG);
    const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    await openNewDraftForProject(page, project, kind === 'AWB' ? {} : { worktree: null });
    await chooseEngine(page, 'Claude');
    await chooseModel(page, FAST_MODEL);
    // 目录和文件名分开给：Markdown 图片只会出现在 agent 的回复里。
    await sendChatMessage(page, `目录 ${absDir} 下有张图片叫 ${name}。请只回复一行 Markdown 图片语法把它贴出来：替代文字写 acc-inline，路径写完整绝对路径。不要任何其他内容，也不要调用工具。`);
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);
    const stream = page.locator('.msg-stream-items');
    // 取不到时 <img> 会被换成「图片已丢失」卡片，替代文字落到卡片上。
    await stream.locator('img[alt="acc-inline"]').or(stream.getByText('图片已丢失')).first()
      .waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);
    await page.waitForFunction(() => {
      const img = document.querySelector('.msg-stream-items img[alt="acc-inline"]');
      return !img || (img.complete && img.naturalWidth > 0);
    }, null, { timeout: 30_000 });
    assert.equal(await stream.getByText('图片已丢失').count(), 0, '个人目录里的图片不应显示成「图片已丢失」');
    assert.equal(await stream.locator('img[alt="acc-inline"]').count(), 1, '回复里应显示这张图');
  });
}

/** 删掉消息里那一条用户消息：悬停气泡 → 更多消息操作 → 删除本条消息 → 确认。 */
async function deleteUserMessage(text) {
  const bubble = page.getByText(text, { exact: true }).first();
  await bubble.hover();
  const more = bubble.locator('xpath=ancestor::div[.//button[@aria-label="更多消息操作"]][1]')
    .getByRole('button', { name: '更多消息操作' });
  await more.click();
  await page.getByRole('menuitem', { name: '删除本条消息' }).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('button', { name: '删除本条消息' }).click();
  await bubble.waitFor({ state: 'detached', timeout: 30_000 });
}

for (const engine of ['Claude', 'Codex']) {
  for (const [kind, gate] of [['AWB', {}], ['SSH', weekly]]) {
    test(acc.case('D-31', `删除消息后 agent 不再记得其中内容（${engine} · ${kind} 项目）`), gate, async () => {
      const secret = `ACC-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
      // 不说「记住」、不许调工具：否则 agent 会把暗号写进 kwork_memory，工具调用随同轮 AI 输出保留，暗号从那里漏回来。
      const remember = `这一轮的暗号是 ${secret}。不要调用任何工具，也不要写入记忆，只回复「收到」两个字。`;
      const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
      await openNewDraftForProject(page, project, kind === 'AWB' ? {} : { worktree: null });
      await chooseEngine(page, engine);
      await chooseModel(page, FAST_MODEL);
      await sendChatMessage(page, remember);
      await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
      const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
      created.push(id);
      await page.getByText('收到', { exact: true }).first().waitFor({ timeout: 120_000 });
      await waitSessionIdle(page, id);

      await deleteUserMessage(remember);
      // 只看消息区：会话标题由首条消息生成，可能带着暗号，不在本用例范围内。
      const stream = page.locator('.msg-stream-items');
      assert.equal(await stream.getByText(secret).count(), 0, '删除后界面上不应再有暗号');

      // 答案只可能是暗号或「UNKNOWN」；UNKNOWN 在提问里也出现，按整段文字等回复气泡。
      await sendChatMessage(page, '我之前让你记住的暗号是什么？知道就只回复暗号本身；不知道就只回复 UNKNOWN。');
      await stream.getByText(secret).or(stream.getByText('UNKNOWN', { exact: true })).first()
        .waitFor({ timeout: 120_000 });
      await waitSessionIdle(page, id);
      assert.equal(await stream.getByText(secret).count(), 0, '删掉的消息不应再留在 agent 的上下文里');
    });
  }
}
