// D-2208：非 Markdown 文件的统一路由离开确认；只经 UI/Server 公共接口。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, closeMenus, detach, ensureFixtureProject, ensureFixtureSshProject, fileRow, go, node, press, projectMenu, SSH_BASE, SSH_HOST, sshProjectRow, test } from './desktop.mjs';

let page;
let api;
let workspace;
const name = `${accName('leave')}.txt`;
const fixtures = [];
before(async () => {
  ({ page } = await app());
  api = await node();
  workspace = await ensureFixtureProject(page);
});
after(async () => {
  const errors = [];
  try {
    try {
      const dialog = page?.getByRole('alertdialog');
      if (dialog && await dialog.isVisible()) await press(dialog.getByRole('button', { name: '不保存', exact: true }));
      if (page && (await page.evaluate(() => location.hash)).includes('/cc-agent/files/')) {
        await press(page.getByRole('button', { name: '新建', exact: true }).first());
        if (await dialog.waitFor({ timeout: 1500 }).then(() => true, () => false)) await press(dialog.getByRole('button', { name: '不保存', exact: true }));
        await page.waitForFunction(() => location.hash.startsWith('#/cc-agent/new'));
      }
    } catch (error) { errors.push(error); }
    for (const fixture of fixtures) if (fixture.created) {
      try { await fixture.remove(); } catch (error) { errors.push(error); }
    }
  } finally { await detach(); }
  if (errors.length) throw new AggregateError(errors, '文件离开用例清理失败');
});
async function open(fixture) {
  await closeMenus(page);
  await go(page, '#/cc-agent/new');
  if (fixture.kind === 'AWB') await projectMenu(page, workspace, '查看文件');
  else {
    await sshProjectRow(page, fixture.project).click({ button: 'right' });
    await press(page.getByRole('menuitem', { name: '查看文件', exact: true }).first());
  }
  await page.waitForFunction(() => location.hash.includes('/cc-agent/files/'));
  await fileRow(page, name).click();
  await page.locator('.cm-content').first().getByText('before', { exact: true }).waitFor();
}
async function replace(text) {
  await page.locator('.cm-content').first().click();
  await page.keyboard.press('Control+A');
  await page.keyboard.insertText(text);
}

test(acc.case('D-2208', '非 md 文件点新建和设置时确认；取消保留、保存后离开、不保存不落盘（AWB/SSH，引擎中立）'), async () => {
  const sshProject = await ensureFixtureSshProject(page);
  fixtures.push(
    { kind: 'AWB', write: (content) => api.must('fs_write', { workspace, path: name, content }), read: async () => (await api.must('fs_read', { workspace, path: name })).content, remove: () => api.must('fs_delete', { workspace, path: name }) },
    { kind: 'SSH', project: sshProject, write: (content) => api.must('ssh_fs_write', { host: SSH_HOST, path: `${SSH_BASE}/${sshProject}/${name}`, content }), read: async () => (await api.must('ssh_fs_read', { host: SSH_HOST, path: `${SSH_BASE}/${sshProject}/${name}` })).content, remove: () => api.must('ssh_fs_delete', { host: SSH_HOST, path: `${SSH_BASE}/${sshProject}/${name}` }) },
  );
  for (const fixture of fixtures) {
    await fixture.write('before');
    fixture.created = true;
    await open(fixture);
    const route = await page.evaluate(() => location.hash);
    await replace('acc-keep-new-input');
    await press(page.getByRole('button', { name: '新建', exact: true }).first());
    let dialog = page.getByRole('alertdialog');
    await dialog.waitFor();
    await press(dialog.getByRole('button', { name: '取消', exact: true }));
    assert.equal(await page.evaluate(() => location.hash), route);
    assert.match(await page.locator('.cm-content').first().innerText(), /acc-keep-new-input/);
    assert.equal(await fixture.read(), 'before');

    // 外壳的另一条路由出口，不能只修顶部新建按钮。
    await press(page.getByRole('button', { name: '设置', exact: true }).first());
    dialog = page.getByRole('alertdialog'); await dialog.waitFor();
    await press(dialog.getByRole('button', { name: '保存并切换', exact: true }));
    await page.waitForFunction(() => location.hash.startsWith('#/settings'));
    assert.equal(await fixture.read(), 'acc-keep-new-input');

    await fixture.write('before');
    await open(fixture); await replace('acc-discard-input');
    await press(page.getByRole('button', { name: '新建', exact: true }).first());
    dialog = page.getByRole('alertdialog'); await dialog.waitFor();
    await press(dialog.getByRole('button', { name: '不保存', exact: true }));
    await page.waitForFunction(() => location.hash.startsWith('#/cc-agent/new'));
    assert.equal(await fixture.read(), 'before');
  }
});
