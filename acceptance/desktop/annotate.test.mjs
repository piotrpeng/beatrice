// 图片标注：D-38 AWB 会话粘贴图片、在图上圈出一处后发送 → 工作区 uploads/ 出现新图片，agent 说得出圈的是什么 [A]。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, node, openNewDraftForProject, test, waitSessionIdle,
} from './desktop.mjs';

/** 要看得懂图片的模型。 */
const VISION_MODEL = 'gpt-5.6-terra';
const weekly = { skip: !WEEKLY && '每周档' };
let page;
let WS;
let n;
let originalEngine;
const created = [];

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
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

async function uploads() {
  const r = await n.rpc('fs_list', { workspace: WS, path: 'uploads' });
  if (r.status !== 200 || r.body.error) return [];
  const entries = r.body.result?.entries ?? r.body.result ?? [];
  return entries.map((e) => e.name ?? e.path ?? String(e));
}

test(acc.case('D-38', '粘贴图片并标注后发送，uploads/ 出现新图片，agent 说得出标注内容（AWB 项目）'), weekly, async () => {
  const fileName = `acc-annot-${Math.random().toString(36).slice(2, 8)}.png`;
  const before = new Set(await uploads());
  try {
    await openNewDraftForProject(page, WS);
    await chooseEngine(page, 'Claude');
    await chooseModel(page, VISION_MODEL);
    const editor = page.locator('[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');

    // 一张白底图：左边大写 A、右边大写 B。经剪贴板事件粘进输入框（和用户 Ctrl+V 一张截图一样）。
    await page.evaluate(async (name) => {
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 400;
      const g = canvas.getContext('2d');
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, 800, 400);
      g.fillStyle = '#000000';
      g.font = 'bold 200px sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('A', 200, 200);
      g.fillText('B', 600, 200);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], name, { type: 'image/png' }));
      const target = document.querySelector('[contenteditable="true"]');
      target.focus();
      target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, fileName);

    // 点开输入框里的图片 → 标注 → 在 B 周围画一圈 → 保存标注。
    const thumb = page.locator('[data-composer-attachments] img, [aria-label^="Preview"] img').first();
    await thumb.waitFor({ timeout: 30_000 });
    await thumb.click();
    await page.getByRole('button', { name: '标注', exact: true }).first().click();
    const img = page.getByRole('dialog').locator('img').first();
    const box = await img.boundingBox();
    assert.ok(box, '标注界面应显示图片');
    const cx = box.x + box.width * 0.75;
    const cy = box.y + box.height * 0.5;
    const r = box.height * 0.35;
    await page.mouse.move(cx + r, cy);
    await page.mouse.down();
    for (let i = 1; i <= 36; i += 1) {
      const a = (i / 36) * Math.PI * 2;
      await page.mouse.move(cx + r * Math.cos(a), cy + r * Math.sin(a), { steps: 2 });
    }
    await page.mouse.up();
    await page.getByRole('button', { name: '保存标注', exact: true }).first().click();
    await page.getByRole('button', { name: '保存标注', exact: true }).first().waitFor({ state: 'detached', timeout: 15_000 });
    await page.keyboard.press('Escape');

    await editor.click();
    await editor.type('图片里有两个字母，其中一个被手绘的圈圈了起来。被圈起来的是哪个字母？只回复这个字母本身。');
    await page.getByRole('button', { name: '发送消息' }).click();
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);
    const stream = page.locator('.msg-stream-items');
    await stream.getByText(/^\s*B\s*$/).first().waitFor({ timeout: 180_000 });
    await waitSessionIdle(page, id);

    const added = (await uploads()).filter((f) => !before.has(f));
    assert.ok(added.some((f) => /\.(png|jpe?g|webp)$/i.test(f)), `工作区 uploads/ 应出现这次发送的图片，新增：${added.join(', ') || '无'}`);
  } finally {
    for (const f of (await uploads()).filter((x) => !before.has(x))) {
      const r = await n.rpc('fs_delete', { workspace: WS, path: `uploads/${f}` });
      if (r.status !== 200 || r.body.error) throw new Error(`清理 uploads/${f} 失败：${JSON.stringify(r.body).slice(0, 200)}`);
    }
  }
});
