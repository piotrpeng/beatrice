// 清掉用例留下的 acc- 自动化任务、项目、会话和文件（用例中途失败时 finally 可能没走完）。
// desktop_test.sh 在桌面用例前后各跑一次；只动名字带 acc- 的东西，共用的测试项目只清里面的文件。
// 带 --after（跑完后那次）：还清出了东西，说明有用例没收拾干净，退出码 2 让这一轮判红。
import {
  FIXTURE_PROJECT, FIXTURE_SSH_PROJECT, accAutomations, app, deleteAutomation, detach, go, node, press, removeProject,
} from './desktop.mjs';

const ACC = /(^|-)acc-[a-z0-9-]+/;

const { page } = await app();
const n = await node();
const removed = [];
const failed = [];
// 自动化任务：先删，免得它在清理过程中又开出新会话。
for (const name of await accAutomations(page)) {
  await deleteAutomation(page, name).then(() => removed.push(`自动化 ${name}`), (e) => failed.push(`自动化 ${name}：${e.message}`));
}

// 残留的模态框会把背景按钮标成 aria-hidden，先关掉。
for (let i = 0; i < 3; i += 1) await page.keyboard.press('Escape');
await go(page, '#/cc-agent/new');
await page.waitForTimeout(800);

const labels = await page.getByRole('button').evaluateAll((els) =>
  els.map((e) => (e.firstElementChild?.textContent ?? e.textContent ?? '').trim()));
const names = [...new Set(labels.filter((t) => /^\S+$/.test(t) && ACC.test(t) && t !== FIXTURE_PROJECT && t !== FIXTURE_SSH_PROJECT))];

for (const name of names) {
  if (await removeProject(page, name).catch(() => false)) removed.push(`项目 ${name}`);
  // Server 上工作区已不在的项目，界面删除只会报「删除项目失败」，删不掉。
  else failed.push(`项目 ${name}`);
}

// 名字带 acc- 的会话：右键删除。
for (let i = 0; i < 50; i += 1) {
  const row = page.getByRole('button').filter({ hasText: ACC }).filter({ hasText: /\d+\s*(秒|分钟|小时|天)/ }).first();
  if (!(await row.count())) break;
  await row.click({ button: 'right' });
  const del = page.getByRole('menuitem', { name: /^删除/ }).first();
  if (!(await del.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false))) {
    await page.keyboard.press('Escape');
    break;
  }
  const title = (await row.textContent()).trim().slice(0, 40);
  await press(del);
  const dialog = page.getByRole('alertdialog');
  if (await dialog.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false)) {
    await press(dialog.getByRole('button', { name: /^(删除|确认)/ }).last());
    await dialog.waitFor({ state: 'hidden' }).catch(() => {});
  }
  removed.push(`会话 ${title}`);
}

// Server 上残留的 acc- 工作区。
const list = await n.must('workspace_list');
for (const w of list.workspaces ?? list) {
  if (String(w.name).startsWith('acc-') && w.name !== FIXTURE_PROJECT) {
    await n.rpc('workspace_delete', { name: w.name, confirm_name: w.name });
    removed.push(`工作区 ${w.name}`);
  }
}

// 共用测试项目里用例留下的文件：文件树是虚拟列表，堆多了新建的行会排到可视区外。
if ((await n.rpc('fs_list', { workspace: FIXTURE_PROJECT, path: '' })).status === 200) {
  await n.shell(FIXTURE_PROJECT, 'rm -rf acc-dir-* acc-mention-* acc-probe acc-top.txt uploads/acc-*').catch(() => {});
  // 开了 worktree 的会话留下的 worktree 和分支、git 用例没走完留下的分支和改动。
  await n.shell(FIXTURE_PROJECT, 'export GIT_PAGER=cat; [ -d .git ] || exit 0; '
    + "git worktree list --porcelain | sed -n 's/^worktree //p' | tail -n +2 | xargs -r -n1 git worktree remove --force; "
    + 'git worktree prune; git switch -q -f main; '
    + "git branch --list 'kwork/*' 'acc-br-*' | tr -d ' *+' | xargs -r git branch -D").catch(() => {});
}

await detach();
const after = process.argv.includes('--after');
for (const x of removed) console.log(`purge: 清掉 ${x}`);
for (const x of failed) console.log(`purge: 没能清掉 ${x}`);
if (after && removed.length) console.log('purge: 用例跑完还有遗留（已清掉），有用例没收拾干净，本轮判失败');
console.log(`purge: 清掉 ${removed.length} 项，失败 ${failed.length} 项`);
process.exit(after && removed.length ? 2 : 0);
