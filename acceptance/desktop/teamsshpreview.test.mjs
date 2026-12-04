import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, node, press, SSH_BASE, SSH_HOST, test, withSshUploadEnabled } from './desktop.mjs';

let page;
let connection;

before(async () => {
  ({ page } = await app());
  connection = await node();
});
after(async () => {
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
});

async function api(method, path, body) {
  const response = await fetch(`${CP_URL}/team/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${connection.token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  assert.ok(response.ok && !result.error, `${method} ${path}: ${response.status} ${result.code ?? ''}`);
  return result.result;
}

test(acc.case('D-2310', '团队项目 SSH 文件能预览脚本、配置和日志'), () => withSshUploadEnabled(async () => {
  const name = accName('ssh-preview');
  const root = `${SSH_BASE}/${name}`;
  const space = await api('POST', '/spaces', { name, slug: name });
  const files = [
    ['.acc-deploy.sh', '#!/bin/sh\nprintf acc-script-preview\n', 'acc-script-preview'],
    ['.bash_profile', 'export ACC_PROFILE=acc-profile-preview\n', 'acc-profile-preview'],
    ['acc-service.log', 'acc-log-preview\n', 'acc-log-preview'],
    ['acc-data.bin', '\0acc-binary', null],
  ];
  try {
    for (const [filename, content] of files) {
      const path = `${root}/${filename}`;
      if (filename.endsWith('.bin')) {
        await connection.must('ssh_fs_write_chunk', {
          host: SSH_HOST, path, data_b64: Buffer.from(content).toString('base64'), offset: 0, last: true,
        });
      } else {
        await connection.must('ssh_fs_write', { host: SSH_HOST, path, content });
      }
    }
    const project = await api('POST', `/spaces/${space.id}/projects`, { title: name });
    const resource = await api('POST', `/projects/${project.id}/resources`, {
      kind: 'ssh',
      ref: { host: 'kwork-sshd-lab', port: 22, user: 'sshtest', auth: 'password', dir: root },
      secret: 'sshtest123',
    });
    await go(page, `#/team/${space.id}/projects/${project.id}/files?resource=${resource.id}`);
    const [first] = files[0];
    await press(page.getByRole('button', { name: first, exact: true }));
    for (const [index, [filename, , marker]] of files.toSorted(([a], [b]) => a.localeCompare(b)).entries()) {
      const dialog = page.getByRole('dialog').filter({ hasText: filename });
      if (marker) {
        try {
          await dialog.getByText(marker, { exact: false }).first().waitFor({ timeout: 18000 });
        } catch (error) {
          throw new Error(`${filename} 的预览没有显示正文。界面显示：${await dialog.innerText()}`, { cause: error });
        }
      } else {
        await dialog.getByText('这种文件不能在应用里预览').waitFor();
      }
      if (index === 0) {
        await page.keyboard.press('Control+f');
        const search = dialog.locator('[data-doc-search-bar]');
        await search.getByRole('textbox').fill(marker);
        await search.getByText('1/1', { exact: true }).waitFor();
        await search.getByRole('button').last().click();
      }
      if (index < files.length - 1) await dialog.getByRole('button', { name: '下一个', exact: true }).click();
    }
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '上一个', exact: true }).click();
    await dialog.getByText('这种文件不能在应用里预览').waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  } finally {
    try {
      await connection.must('ssh_fs_delete', { host: SSH_HOST, path: root });
    } finally {
      await api('DELETE', `/spaces/${space.id}`);
    }
  }
}));
