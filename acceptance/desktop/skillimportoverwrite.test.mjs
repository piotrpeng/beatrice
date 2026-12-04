// D-2210：个人技能同名本地导入的取消/覆盖；只走 UI 与节点公开 RPC。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acc, accName, after, app, before, detach, go, node, presetOpenDialog, test, USER_DATA } from './desktop.mjs';

let page;
before(async () => { ({ page } = await app()); });
after(detach);

test(acc.case('D-2210', '本地导入同名 Skill：取消保留旧版，确认后两个引擎都读到新版'), async () => {
  const n = await node();
  const name = accName('d2210');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-skill-import-'));
  const source = path.join(temp, name);
  fs.mkdirSync(source);
  const md = path.join(source, 'SKILL.md');
  const write = (version) => fs.writeFileSync(md, `---\nname: ${name}\ndescription: acc import regression\n---\n\n# acc-${version}\n`);
  const read = async (agent) => {
    const result = await n.must('skill_list', { agent });
    const skill = result.skills.find((entry) => entry.name === name);
    assert.ok(skill, `${agent} 应发现共享个人技能`);
    return (await n.must('skill_read', { path: skill.path })).content;
  };
  const installed = async (marker) => {
    await page.getByRole('dialog', { name: '选择导入位置' }).waitFor({ state: 'hidden', timeout: 30_000 });
    const deadline = Date.now() + 30_000;
    let matched = false;
    while (Date.now() < deadline) {
      const content = await read('claude-code');
      if (content.includes(marker)) { matched = true; break; }
      await page.waitForTimeout(200);
    }
    assert.ok(matched, `服务端正文应更新为 ${marker}`);
  };
  const choose = async () => {
    await go(page, '#/skillhub');
    await page.getByRole('button', { name: '添加 Skill', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('从本地导入', { exact: true }).click();
    presetOpenDialog([source]);
    await dialog.getByRole('button', { name: '选择文件夹…', exact: true }).click();
    await page.getByRole('button', { name: /远程个人/ }).click({ timeout: 30_000 });
  };
  try {
    write('v1');
    await choose();
    await installed('acc-v1');
    write('v2');
    await choose();
    const confirmation = page.getByRole('alertdialog', { name: '目标目录已存在同名 Skill' });
    await confirmation.waitFor({ timeout: 30_000 });
    assert.doesNotMatch(await confirmation.innerText(), /备份目录|原文件不会丢失/, '远程覆盖不应承诺本机备份');
    await confirmation.getByRole('button', { name: '取消', exact: true }).click();
    for (const agent of ['claude-code', 'codex']) assert.match(await read(agent), /acc-v1/);
    // 取消仅关闭确认，不消耗本地文件选择授权；同一安装器可再次尝试。
    await page.getByRole('button', { name: /远程个人/ }).click();
    await confirmation.getByRole('button', { name: '覆盖安装', exact: true }).click({ timeout: 30_000 });
    await installed('acc-v2');
    for (const agent of ['claude-code', 'codex']) {
      const content = await read(agent);
      assert.match(content, /acc-v2/);
      assert.doesNotMatch(content, /acc-v1/);
    }
  } finally {
    const failures = [];
    for (const cleanup of [
      async () => {
        const rows = (await n.must('skill_list', { agent: 'claude-code' })).skills;
        if (rows.some((entry) => entry.name === name)) await n.must('skill_uninstall', { name });
      },
      () => {
        const resolved = path.resolve(temp);
        assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep));
        fs.rmSync(resolved, { recursive: true, force: true });
      },
      () => {
        const response = path.resolve(USER_DATA, 'acc-dialog-response.json');
        if (!fs.existsSync(response)) return;
        const pending = JSON.parse(fs.readFileSync(response, 'utf8'));
        // 只收回本例未消费的预设，不删其他预设。
        if (pending.filePaths?.length === 1 && pending.filePaths[0] === source) fs.unlinkSync(response);
      },
    ]) {
      try { await cleanup(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, '本地技能导入验收收尾失败');
  }
});
