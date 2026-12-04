// Git：D-19 改文件后审查面板按文件显示改动；切换分支生效。
import assert from 'node:assert/strict';
import {
  acc, accName, after, app, before, closeMenus, deleteSession, detach, ensureFixtureProject, newSession, node,
  openRightTab, test, waitSessionIdle,
} from './desktop.mjs';

let page;
let n;
let WS;
const created = [];
const BRANCH = accName('br');
const FILE = 'acc-git.txt';
const GIT = 'export GIT_PAGER=cat GIT_TERMINAL_PROMPT=0;';

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  // 测试项目第一次用时建成 git 仓库（接口没有 git init，经终端做）。
  await n.shell(WS, `${GIT} [ -d .git ] || { git init -q -b main && git config user.email acc@example.com && git config user.name acc; }; `
    + `echo base > ${FILE} && git add ${FILE} && git commit -qm base --allow-empty; git switch -q main; git branch -f ${BRANCH}`);
});

after(async () => {
  try {
    await n.shell(WS, `${GIT} git checkout -q -- ${FILE}; git switch -q main; git branch -D ${BRANCH}`).catch(() => {});
    for (const id of created) await deleteSession(page, id).catch(() => {});
  } finally {
    await detach();
  }
});

async function headBranch() {
  const out = await n.shell(WS, `${GIT} echo "HEAD=$(git rev-parse --abbrev-ref HEAD)"`);
  return out.match(/HEAD=([\w./-]+)/g).pop().slice(5);
}

test(acc.case('D-19', '改文件后审查面板按文件显示改动；切换分支生效'), async () => {
  const id = await newSession(page, WS);
  created.push(id);

  await n.must('fs_write', { workspace: WS, path: FILE, content: `${accName('changed')}\n` });
  await openRightTab(page, '审查');
  await page.getByText(FILE, { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 20_000 });

  // 会话这一轮还在跑时分支切换器是只读的，等它停下。
  await waitSessionIdle(page, id);
  await closeMenus(page);
  // 会话顶栏也有一个同名的分支徽标，这里点的是右侧栏审查面板里的那个。
  const rightSidebar = page.getByTestId('right-sidebar-tab-bar')
    .locator('xpath=ancestor::*[.//button[@aria-label="切换 Git 分支"]][1]');
  await rightSidebar.getByRole('button', { name: '切换 Git 分支' }).click();
  await page.getByRole('button', { name: BRANCH, exact: true }).click();
  const deadline = Date.now() + 15_000;
  let head = '';
  while (Date.now() < deadline && (head = await headBranch()) !== BRANCH) await page.waitForTimeout(500);
  assert.equal(head, BRANCH, '界面切换分支后，仓库当前分支应变成所选分支');
});
