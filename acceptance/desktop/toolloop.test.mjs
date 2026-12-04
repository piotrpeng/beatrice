// 重复工具调用：D-49 agent 连续多次执行同一条命令，这一轮不会被当成死循环打断 [双]。
import {
  WEEKLY, acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, node, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
const weekly = { skip: !WEEKLY && '每周档' };
let page;
let WS;
let n;
let originalEngine;
const created = [];

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
  n = await node();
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

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-49', `连续 5 次相同命令不被判死循环（${engine} · AWB 项目）`), weekly, async () => {
    const file = `acc-loop-${engine.toLowerCase()}.txt`;
    await n.shell(WS, `rm -f ${file}`);
    try {
      await openNewDraftForProject(page, WS);
      await chooseEngine(page, engine);
      await chooseModel(page, FAST_MODEL);
      // 输入和输出每次都完全一样：旧的检测在第 4 次就会打断这一轮。
      await sendChatMessage(page,
        `请用终端命令工具分 5 次单独执行这条命令，每次只执行它一条，不要合并、不要改写、不要用循环：echo acc >> ${file}\n全部执行完后只回复「acc-loop-done」。`);
      await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
      const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
      created.push(id);
      await waitSessionIdle(page, id);

      const out = await n.shell(WS, `echo "lines=$(grep -c acc ${file})"`);
      const lines = Number(out.match(/lines=(\d+)/)?.[1]);
      if (lines !== 5) throw new Error(`期望命令执行 5 次，实际 ${lines} 次`);
      await page.locator('.msg-stream-items').getByText('acc-loop-done').last().waitFor({ timeout: 20_000 });
    } finally {
      await n.shell(WS, `rm -f ${file}`);
    }
  });
}
