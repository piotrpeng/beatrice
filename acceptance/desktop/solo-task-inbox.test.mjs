import assert from 'node:assert/strict';
import { acc, accName, app, closeMenus, deleteSession, detach, ensureFixtureProject, fake, newSession, press, test, waitSessionIdle } from './desktop.mjs';

test(acc.case('D-2299', 'Solo 收件箱延后和归档后可找回原会话'), async () => {
  const { page } = await app();
  let id;
  let startedInInbox;
  const modeToggle = page.locator('[data-task-list-mode-toggle]');
  try {
    await closeMenus(page);
    const workspace = await ensureFixtureProject(page);
    id = await newSession(page, workspace, fake({ text: accName('solo-inbox') }));
    await waitSessionIdle(page, id);
    const inbox = page.getByTestId('solo-task-inbox');
    const row = () => inbox.locator(`[data-session-id="${id}"]`);
    const toggle = () => press(modeToggle);
    startedInInbox = await modeToggle.getAttribute('aria-pressed') === 'true';
    if (!startedInInbox) await toggle();
    await row().hover();
    await row().getByRole('button', { name: '稍后处理', exact: true }).click();
    await page.getByRole('menuitem', { name: /^1 小时后/ }).click();
    await toggle();
    await toggle();
    await press(inbox.getByRole('button', { name: /^稍后处理/ }));
    await row().hover();
    await row().getByRole('button', { name: '稍后处理', exact: true }).click();
    await press(page.getByRole('menuitem', { name: '立即取回' }));
    await row().hover();
    await row().getByRole('button', { name: '完成', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    if (await dialog.waitFor({ state: 'visible', timeout: 2_000 }).then(() => true, () => false)) await press(dialog.getByRole('button', { name: /归档/ }).last());
    await press(inbox.getByRole('button', { name: /^已处理/ }));
    await row().hover();
    const restore = row().getByRole('button', { name: '恢复任务' });
    await restore.click();
    await restore.waitFor({ state: 'detached' });
    assert.equal(await row().count(), 1);
  } finally {
    try {
      if (id) await deleteSession(page, id);
      if (startedInInbox === false && await modeToggle.getAttribute('aria-pressed') === 'true') await press(modeToggle);
    } finally {
      await detach();
    }
  }
});
