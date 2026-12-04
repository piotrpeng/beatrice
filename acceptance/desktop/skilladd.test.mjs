// Skill / 插件页的「添加」对话框：D-446 手动创建与同名覆盖；D-447 从本机复制。
// D-449 Skill 详情「从来源更新」（要 Server 连得上 GitHub）；D-451 从本机复制多选、同名全部跳过；
// 装到 marcus 的个人目录，收尾经节点 RPC 卸掉；D-447 在本机 ~/.agents/skills 种的 acc- Skill 收尾删掉。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acc, accName, after, app, before, detach, go, node, test } from './desktop.mjs';

let page;
before(async () => { ({ page } = await app()); });
after(detach);

async function openAddSkill() {
  await go(page, '#/skillhub');
  await page.getByRole('button', { name: '添加 Skill' }).click();
  return page.getByRole('dialog');
}

async function remoteSkillPath(n, name) {
  const rows = (await n.rpc('skill_list', { agent: 'claude-code' })).body.result?.skills ?? [];
  return rows.find((s) => s.name === name)?.path ?? null;
}

test(acc.case('D-446', 'Skill 页「添加 Skill」→ 四种方式；手动创建出现在列表里，同名再建点「覆盖」后正文换成新的'), async () => {
  const n = await node();
  const name = accName('d446');
  try {
    let dialog = await openAddSkill();
    for (const title of ['手动创建', '从本地导入', '从 URL 导入', '从本机复制']) {
      await dialog.getByText(title, { exact: true }).waitFor();
    }
    const create = async (body) => {
      await dialog.getByText('手动创建', { exact: true }).click();
      await dialog.getByLabel('名称').fill(name);
      await dialog.getByLabel('描述').fill('acc D-446 手动创建的 Skill');
      await dialog.getByLabel('SKILL.md').fill(body);
      await dialog.getByRole('button', { name: '创建' }).click();
    };
    await create('# 第一次');
    await page.getByText(`已安装 Skill ${name}`).first().waitFor({ timeout: 30_000 });
    await page.getByText(name, { exact: true }).first().waitFor({ timeout: 15_000 });

    dialog = await openAddSkill();
    await create('# 第二次');
    await dialog.getByText(/个人目录里已有同名 Skill/).waitFor({ timeout: 30_000 });
    await dialog.getByRole('button', { name: '覆盖' }).click();
    await page.getByText(`已安装 Skill ${name}`).first().waitFor({ timeout: 30_000 });
    const skillPath = await remoteSkillPath(n, name);
    assert.ok(skillPath, '服务端 Skill 列表里应有它');
    const content = (await n.rpc('skill_read', { path: skillPath })).body.result?.content ?? '';
    assert.match(content, /第二次/, '覆盖后正文应是第二次填的');
    assert.doesNotMatch(content, /第一次/);
  } finally {
    await n.rpc('skill_uninstall', { name });
  }
});

test(acc.case('D-447', '本机 ~/.agents/skills 里的 acc- Skill →「从本机复制」后出现在 Skill 列表里'), async () => {
  const n = await node();
  const name = accName('d447');
  const local = path.join(os.homedir(), '.agents', 'skills', name);
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, 'SKILL.md'), `---\nname: ${name}\ndescription: acc D-447 本机 Skill\n---\n\n# ${name}\n`);
  try {
    const dialog = await openAddSkill();
    await dialog.getByText('从本机复制', { exact: true }).click();
    await dialog.getByText(name, { exact: true }).click({ timeout: 30_000 });
    await dialog.getByRole('button', { name: '复制' }).click();
    await page.getByText(`已安装 Skill ${name}`).first().waitFor({ timeout: 30_000 });
    await page.getByText(name, { exact: true }).first().waitFor({ timeout: 15_000 });
    assert.ok(await remoteSkillPath(n, name), '服务端 Skill 列表里应有它');
  } finally {
    fs.rmSync(local, { recursive: true, force: true });
    await n.rpc('skill_uninstall', { name });
  }
});

test(acc.case('D-449', '记着 GitHub 来源的 acc- Skill 详情页「从来源更新」→ 正文换成来源上的；没来源的没有这个按钮'), async () => {
  const n = await node();
  const name = accName('d449');
  const plain = accName('d449plain');
  const md = (title) => `---\nname: ${title}\ndescription: acc D-449\n---\n\n# acc 旧内容\n`;
  const installed = await n.must('skill_install', { skill_md: md(name), name });
  await n.must('skill_install', { skill_md: md(plain), name: plain });
  try {
    const dir = installed.path.replace(/\/SKILL\.md$/i, '');
    await n.writeOperatorFile(`${dir}/.kwork-origin.json`, JSON.stringify({
      type: 'github', source_url: 'https://github.com/anthropics/skills/tree/main/skills/brand-guidelines',
    }));
    await go(page, '#/cc-agent/new');
    await go(page, `#/skillhub/local/skill/global/${plain}`);
    await page.getByRole('switch', { name: `启用 Skill「${plain}」` }).waitFor({ timeout: 30_000 });
    assert.equal(await page.getByRole('button', { name: '从来源更新' }).count(), 0, '没来源的 Skill 不该有「从来源更新」');

    await go(page, `#/skillhub/local/skill/global/${name}`);
    await page.getByRole('button', { name: '从来源更新' }).click({ timeout: 30_000 });
    await page.getByText(`已从来源更新 ${name}`).first().waitFor({ timeout: 90_000 });
    const content = (await n.must('skill_read', { path: installed.path })).content ?? '';
    assert.doesNotMatch(content, /acc 旧内容/, '更新后正文应换成来源上的');
    assert.match(content, /brand/i);
  } finally {
    await n.rpc('skill_uninstall', { name });
    await n.rpc('skill_uninstall', { name: plain });
  }
});

test(acc.case('D-451', '从本机复制勾三个、其中一个同名 →「全部跳过」后只装上另外两个，同名的没被覆盖'), async () => {
  const n = await node();
  const names = [accName('d451a'), accName('d451b'), accName('d451c')];
  const locals = names.map((name) => path.join(os.homedir(), '.agents', 'skills', name));
  names.forEach((name, i) => {
    fs.mkdirSync(locals[i], { recursive: true });
    fs.writeFileSync(path.join(locals[i], 'SKILL.md'), `---\nname: ${name}\ndescription: acc D-451 本机 Skill\n---\n\n# 本机版本\n`);
  });
  await n.must('skill_install', { skill_md: `---\nname: ${names[0]}\ndescription: acc D-451\n---\n\n# 服务端原有\n`, name: names[0] });
  try {
    const dialog = await openAddSkill();
    await dialog.getByText('从本机复制', { exact: true }).click();
    for (const name of names) await dialog.getByText(name, { exact: true }).click({ timeout: 30_000 });
    await dialog.getByRole('button', { name: '复制 3 个' }).click();
    await dialog.getByText(new RegExp(`个人目录里已有同名 Skill：「${names[0]}」`)).waitFor({ timeout: 60_000 });
    await dialog.getByRole('button', { name: '全部跳过' }).click();
    await page.getByText('已复制 2 个 Skill，跳过 1 个').first().waitFor({ timeout: 30_000 });
    for (const name of names.slice(1)) assert.ok(await remoteSkillPath(n, name), `服务端应装上了 ${name}`);
    const kept = (await n.must('skill_read', { path: await remoteSkillPath(n, names[0]) })).content ?? '';
    assert.match(kept, /服务端原有/, '同名的选了跳过，不该被覆盖');
  } finally {
    for (const dir of locals) fs.rmSync(dir, { recursive: true, force: true });
    for (const name of names) await n.rpc('skill_uninstall', { name });
  }
});
