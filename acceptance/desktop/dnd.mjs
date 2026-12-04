// 真鼠标拖动（dnd-kit 的 PointerSensor 只认按下 → 移动超过 5px → 松开，HTML5 的 dragstart / drop 事件它不认）。
// 看板 / 列表 / 工作流编辑器 / 状态库 / 管理视图的拖动用例共用。
import assert from 'node:assert/strict';

/** 元素和视口相交那块的位置：横纵各取 fx / fy 比例（默认正中），长列也点得到 */
export async function pointOf(page, locator, { fx = 0.5, fy = 0.5 } = {}) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  assert.ok(box, '要拖的 / 要落的元素没有位置（没渲染出来？）');
  const view = page.viewportSize() ?? { width: 1400, height: 900 };
  const left = Math.max(box.x, 0);
  const top = Math.max(box.y, 0);
  const right = Math.min(box.x + box.width, view.width);
  const bottom = Math.min(box.y + box.height, view.height);
  return { x: left + (right - left) * fx, y: top + (bottom - top) * fy };
}

/** 按下 source、慢慢移到 target 上方，不松手；返回前 dnd-kit 已经认定在拖（可以断言拖动中的样子），再调 page.mouse.up() 落下 */
export async function dragHover(page, source, target, { at, from } = {}) {
  const start = await pointOf(page, source, from);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 8, start.y + 8, { steps: 4 }); // 先越过 5px 的起拖距离
  const end = await pointOf(page, target, at);
  await page.mouse.move(end.x, end.y, { steps: 16 });
  await page.waitForTimeout(150); // 让位 / 提示按拖动位置重排完
}

/** 完整一次拖动：按下 → 移到目标 → 松开 */
export async function dragDrop(page, source, target, opts) {
  await dragHover(page, source, target, opts);
  await page.mouse.up();
}

/** 按住空白处平移：从 (x, y) 按下，水平拖 dx 像素后松开 */
export async function panBy(page, x, y, dx) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.waitForTimeout(250);
  await page.mouse.move(x + dx, y, { steps: 12 });
  await page.mouse.up();
}
