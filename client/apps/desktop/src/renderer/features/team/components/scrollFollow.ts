/**
 * 提交后把新内容带进视口（照 Multica 发评论后的 alignBottom）：找到 `find()` 返回的元素所在的滚动容器，
 * 只改它的 scrollTop（不用 scrollIntoView，免得外层 overflow:hidden 的壳一起被推走），让元素底边落在可见区里。
 * 已经完全可见就不动；`inset()` 是容器底部被吸底评论框盖住的高度。
 * 新内容是异步长出来的（等 React 提交、Markdown / 图片撑高），逐帧重新对齐，连续稳定几帧或满 30 帧收手；
 * 用户中途滚轮 / 触摸就让出控制权。返回取消函数。
 * `afterGrowth`：动作的结果要等服务端事件才长出来（重试、唤醒、快捷操作），不知道几时到：
 * 先记下元素当时的高度，只有它变高了才对齐，最多等约 4 秒；没变高就什么都不动。
 */
const MAX_FRAMES = 30;
const GROWTH_FRAMES = 240;
const STABLE_FRAMES = 6;
const MARGIN = 12;

export function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p);
    if ((overflowY === 'auto' || overflowY === 'scroll') && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

export function revealBottom(find: () => HTMLElement | null, inset: () => number = () => 0, afterGrowth = false): () => void {
  let raf = 0;
  let height = -1;
  let frames = 0;
  let stable = 0;
  let box: HTMLElement | null = null;
  const stop = () => {
    cancelAnimationFrame(raf);
    box?.removeEventListener('wheel', stop);
    box?.removeEventListener('touchstart', stop);
  };
  const tick = () => {
    const el = find();
    if (el) {
      if (!box) {
        box = scrollParent(el);
        box?.addEventListener('wheel', stop, { passive: true });
        box?.addEventListener('touchstart', stop, { passive: true });
      }
      const h = el.getBoundingClientRect().height;
      if (height < 0) height = h;
      const grown = !afterGrowth || h > height;
      if (box && grown) {
        const visibleBottom = box.getBoundingClientRect().bottom - inset() - MARGIN;
        const need = el.getBoundingClientRect().bottom - visibleBottom;
        if (need > 1) {
          box.scrollTop += need;
          stable = 0;
        } else stable += 1;
      }
    }
    if (++frames < (afterGrowth ? GROWTH_FRAMES : MAX_FRAMES) && stable < STABLE_FRAMES) raf = requestAnimationFrame(tick);
    else stop();
  };
  raf = requestAnimationFrame(tick);
  return stop;
}
