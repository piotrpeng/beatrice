// 扫描修复的桌面用例：D-2122 worktree 会话的附件 / @ 引用落在 worktree 内；
// D-2123 SSH 项目 @ 面板列远端项目文件。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SSH_BASE, SSH_HOST, WEEKLY, acc, after, app, before, chooseEngine, chooseModel, deleteSession, detach, ensureFixtureProject, ensureFixtureSshProject, node, openNewDraftForProject, sendChatMessage, test, waitSessionIdle, withSshUploadEnabled } from './desktop.mjs';

/** 目录里都有的快模型。 */
const FAST_MODEL = 'glm-5.3-flash';
const GIT = 'export GIT_PAGER=cat;';
const weekly = { skip: !WEEKLY && '每周档' };

let page;
let n;
let WS;
const created = [];
const localDirs = [];

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  // worktree 需要 fixture 项目本身是个 git 仓库。
  await n.shell(WS, `${GIT} [ -d .git ] || { git init -q -b main && git config user.email acc@example.com && git config user.name acc && git commit -q --allow-empty -m base; }`);
  // 文件树是虚拟列表：先清掉以前留下的 acc- 文件，免得新建的行排到可视区外。
  await n.shell(WS, 'rm -rf acc-guard-* acc-doc-*');
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
    for (const d of localDirs) rmSync(d, { recursive: true, force: true });
    await n.shell(WS, 'rm -rf acc-guard-* acc-doc-*').catch(() => {});
  } finally {
    await detach();
  }
});

async function worktrees() {
  const out = await n.shell(WS, `${GIT} git worktree list --porcelain | sed -n 's/^worktree //p' | sed 's/^/WT=/'`);
  return [...out.matchAll(/^WT=(\S+)\s*$/gm)].map((m) => m[1]);
}

test(acc.case('D-2122', 'worktree 会话：附件和 @ 引用都按 worktree 内的路径交给 agent'), weekly, async () => {
  const attachSecret = `ACC-WTA-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
  const mentionSecret = `ACC-WTM-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
  const attachName = `acc-wt-attach-${attachSecret.slice(-4).toLowerCase()}.txt`;
  const mentionName = `acc-wt-secret-${mentionSecret.slice(-4).toLowerCase()}.txt`;
  const dir = mkdtempSync(path.join(tmpdir(), 'acc-wt-'));
  localDirs.push(dir);
  writeFileSync(path.join(dir, attachName), `附件里的暗号是 ${attachSecret}\n`);

  const prior = await worktrees();
  const okToken = `ACC-OK-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  await openNewDraftForProject(page, WS, { worktree: true });
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  await sendChatMessage(page, `只回复 ${okToken}`);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 60_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await page.getByText(okToken, { exact: true }).first().waitFor({ timeout: 120_000 });
  await waitSessionIdle(page, id);

  let added = [];
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && added.length === 0) {
    added = (await worktrees()).filter((w) => !prior.includes(w));
    if (added.length === 0) await page.waitForTimeout(1000);
  }
  assert.equal(added.length, 1, '应新建出一个 worktree');
  const wt = added[0];
  try {
    // 只写在 worktree 里、主检出没有的文件：agent 若拿到主检出路径就读不到。
    await n.must('fs_write', {
      workspace: WS,
      path: `.kwork-worktrees/${path.basename(wt)}/${mentionName}`,
      content: `被 @ 的文件里的暗号是 ${mentionSecret}\n`,
    });

    const editor = page.locator('[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await editor.type('@');
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByText('添加文件、图片或视频…', { exact: true }).first().click(),
    ]);
    await chooser.setFiles(path.join(dir, attachName));
    await page.getByRole('button', { name: new RegExp(attachName) }).first().waitFor({ timeout: 30_000 });
    await editor.type(`@${mentionName.slice(0, 16)}`);
    await page.getByText(mentionName, { exact: true }).first().waitFor({ timeout: 20_000 });
    await page.getByText(mentionName, { exact: true }).first().click();
    await editor.type(' 这两个文件里的暗号分别是什么？只回复两个暗号，用逗号分隔。');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await page.waitForFunction(
      ([a, b]) => document.body.innerText.includes(a) && document.body.innerText.includes(b),
      [attachSecret, mentionSecret],
      { timeout: 180_000 },
    );
  } finally {
    await n.shell(WS, `${GIT} b=$(git -C '${wt}' rev-parse --abbrev-ref HEAD 2>/dev/null); git worktree remove --force '${wt}' 2>/dev/null; [ -n "$b" ] && git branch -D "$b" 2>/dev/null; true`).catch(() => {});
  }
});

test(acc.case('D-2123', 'SSH 项目 @ 面板列出远端项目文件（不是 scratch 工作区）'), async () => {
  const name = `acc-ssh-${Math.random().toString(36).slice(2, 8)}.txt`;
  const dir = await ensureFixtureSshProject(page);
  await withSshUploadEnabled(async () => {
    await n.must('ssh_fs_write', { host: SSH_HOST, path: `${SSH_BASE}/${dir}/${name}`, content: 'ssh mention seed\n' });
    try {
      await openNewDraftForProject(page, dir, { worktree: null });
      const editor = page.locator('[contenteditable="true"]').first();
      await editor.click();
      await page.keyboard.type(`@${name.slice(0, 14)}`);
      await page.getByText(name, { exact: true }).first().waitFor({ timeout: 20_000 });
      await page.getByText(name, { exact: true }).first().click();
      const text = await editor.innerText();
      assert.ok(text.includes(name), `输入框里应有 ${name} 的引用，实际：${text}`);
    } finally {
      await n.rpc('ssh_fs_delete', { host: SSH_HOST, path: `${SSH_BASE}/${dir}/${name}` }).catch(() => {});
    }
  });
});
