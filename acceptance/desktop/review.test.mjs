// /review：D-86 分支上有新提交、同时还有未提交修改 → 结论同时覆盖两部分；侧栏不出现审查子任务，结论回到发起的任务 [A]。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, accName, after, app, before, deleteSession, detach, ensureFixtureProject, newSession, node,
  sendChatMessage, sessionRow, test, waitSessionIdle,
} from './desktop.mjs';

const weekly = { skip: !WEEKLY && '每周档' };
const GIT = 'export GIT_PAGER=cat GIT_TERMINAL_PROMPT=0;';
const BRANCH = accName('review');
// 一处已提交、一处未提交，各带一个一眼可见的错误，审查结论必须同时点到两个文件。
const COMMITTED = 'acc-review-committed.js';
const UNCOMMITTED = 'acc-review-uncommitted.js';

let page;
let n;
let WS;
const created = [];

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  await n.shell(WS, `${GIT} [ -d .git ] || { git init -q -b main && git config user.email acc@example.com && git config user.name acc; }; `
    + 'git commit -qm base --allow-empty; git switch -q main; '
    + `git switch -q -c ${BRANCH} && printf '%s\\n' 'export function add(a, b) {' '  return a - b; // 加法写成了减法' '}' > ${COMMITTED} `
    + `&& git add ${COMMITTED} && git commit -qm acc-review-committed`);
  await n.must('fs_write', {
    workspace: WS,
    path: UNCOMMITTED,
    content: 'export function isEven(n) {\n  return n % 2 === 1; // 判断偶数写反了\n}\n',
  });
});

after(async () => {
  try {
    // 来源任务按结论修复时会改这两个文件，先还原再切回 main，分支才删得掉。
    await n.shell(WS, `${GIT} rm -f ${UNCOMMITTED}; git checkout -q -- ${COMMITTED}; git switch -q main; git branch -D ${BRANCH}`);
    for (const id of created) await deleteSession(page, id).catch(() => {});
  } finally {
    await detach();
  }
});

const stream = () => page.locator('.msg-stream-items');
const sidebarRows = () => page.locator('[data-sidebar-session-row="true"]');

test(acc.case('D-86', '/review 同时审分支提交和未提交修改；审查任务不进侧栏，结论回到发起的任务'), weekly, async () => {
  const id = await newSession(page, WS);
  created.push(id);
  await waitSessionIdle(page, id);
  const rowIdsBefore = new Set(await sidebarRows().evaluateAll((rows) => rows.map((r) => r.getAttribute('data-session-id'))));

  await sendChatMessage(page, '/review');
  // 审查卡片：带「打开审查任务」入口的那张圆角卡片。
  const card = stream().locator('div.rounded-lg')
    .filter({ has: page.getByText('审查完成', { exact: true }) })
    .filter({ has: page.getByRole('button', { name: '打开审查任务' }) })
    .last();
  await card.waitFor({ timeout: 360_000 });
  const conclusion = await card.innerText();
  assert.ok(conclusion.includes(COMMITTED), `结论应覆盖分支上已提交的 ${COMMITTED}，实际：${conclusion.slice(0, 500)}`);
  assert.ok(conclusion.includes(UNCOMMITTED), `结论应覆盖未提交的 ${UNCOMMITTED}，实际：${conclusion.slice(0, 500)}`);

  // 审查子任务不进侧栏：侧栏里没有多出任何会话行。
  const rowIdsAfter = await sidebarRows().evaluateAll((rows) => rows.map((r) => r.getAttribute('data-session-id')));
  const added = rowIdsAfter.filter((rowId) => !rowIdsBefore.has(rowId));
  assert.deepEqual(added, [], `侧栏不应出现审查子任务，多出：${added.join(', ')}`);

  // 结论自动回到发起的任务：来源任务接着跑一轮，在审查卡片之后给出回复。
  await sessionRow(page, id).getByRole('img', { name: '运行中' }).waitFor({ timeout: 60_000 });
  await waitSessionIdle(page, id, 180_000);
  const afterCard = await stream().evaluate((root) => {
    const cards = [...root.querySelectorAll('*')].filter((el) => el.textContent?.trim() === '审查完成');
    const cardEl = cards.at(-1);
    if (!cardEl) return '';
    let text = '';
    let reached = false;
    for (const item of root.children) {
      if (item.contains(cardEl)) { reached = true; continue; }
      if (reached) text += item.textContent ?? '';
    }
    return text.trim();
  });
  assert.ok(afterCard.length > 0, '审查卡片之后应有来源任务对结论的回复');
});
