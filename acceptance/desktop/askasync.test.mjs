// 异步提问：D-87 agent 用异步提问问一个问题后接着干活 → 聊天里出现提问卡、agent 不停；回答后同一轮里收到答复并用上 [双][A]。
// Claude 走 kwork_helper 的 ask_user_question_async，Codex 走 codex 原生的 request_user_input_async。
import assert from 'node:assert/strict';
import {
  acc, accName, after, app, before, chooseCodexGpt6Model, chooseEngine, chooseModel, choosePermission, currentEngine,
  deleteSession, detach, ensureFixtureProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

/** Claude 用出字快、照指令走的模型；Codex 用模型目录里声明了异步提问的 gpt-6 模型（订阅下是 gpt-6-luna，网关下是 gpt-6-sol）。 */
const FAST_MODEL = 'glm-5.3-flash';
const ENGINES = [
  { engine: 'Claude', tool: 'kwork_helper 的 ask_user_question_async 工具', chooseModel: (p) => chooseModel(p, FAST_MODEL) },
  { engine: 'Codex', tool: '异步提问工具 request_user_input_async', chooseModel: chooseCodexGpt6Model },
];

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

const stream = () => page.locator('.msg-stream-items');

for (const { engine, tool, chooseModel: pickModel } of ENGINES) {
  test(acc.case('D-87', `异步提问出卡后 agent 不停，回答在同一轮里送回并被用上（${engine}）`), { timeout: 360_000 }, async () => {
    const question = `acc 选哪个代号`;
    const pick = accName('pick').toUpperCase();
    const other = accName('other').toUpperCase();
    await openNewDraftForProject(page, WS);
    await chooseEngine(page, engine);
    await pickModel(page);
    await choosePermission(page, '完全访问');
    await sendChatMessage(page,
      `请先调用${tool}问我一个问题「${question}」，`
      + `给两个选项 ${pick} 和 ${other}。调用后不要等我回答，立刻用命令行执行 sleep 60。`
      + 'sleep 结束后只回复我选中的那个代号；如果到那时还没收到我的回答，就只回复 NONE。');
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);

    // 提问卡出现时 agent 仍在跑（异步提问不阻塞这一轮）。提问原文、选项也出现在用户消息和思考里，
    // 只认带「收起问题卡片」按钮的那张卡。
    const card = page.locator('div')
      .filter({ has: page.getByRole('button', { name: '收起问题卡片' }) })
      .filter({ has: page.getByTestId('interaction-prompt-scroll-region') })
      .last();
    await card.waitFor({ timeout: 120_000 });
    await card.getByText(question).first().waitFor();
    const option = card.getByRole('button', { name: new RegExp(pick) }).first();
    await option.waitFor();
    // 提问卡占着输入框（没有「停止生成」），侧栏行也不标「运行中」；这一轮还在跑看消息流里「正在工作…」那一行。
    // 回答送进这一轮后，消息流里答复下面会再接一段「正在工作…」，所以只看第一个。
    const working = stream().getByRole('button', { name: /^正在工作/ }).first();
    assert.ok(await working.isVisible(), '提问卡出现时 agent 应仍在运行，没有停下等回答');

    await option.click();
    const submit = card.getByRole('button', { name: '提交', exact: true });
    if (await submit.isVisible().catch(() => false)) await submit.click();

    // 回答后这一轮还在跑（sleep 没结束），答复作为同一轮的输入送达，最后的回复用上了它。
    assert.ok(await working.isVisible(), '回答后不应另起一轮：原来这一轮应仍在运行');
    await working.waitFor({ state: 'detached', timeout: 240_000 });
    await waitSessionIdle(page, id);
    const finalReply = (await stream().locator(':scope > *').last().innerText()).trim();
    assert.ok(finalReply.includes(pick), `最后的回复应是选中的代号 ${pick}，实际：${finalReply.slice(0, 200)}`);
    assert.ok(!finalReply.includes('NONE'), 'agent 应在同一轮里收到答复，而不是回复 NONE');
    assert.ok(!finalReply.includes(other), 'agent 用的应是选中的代号');
  });
}
