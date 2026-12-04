// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { revealBottom } from '../scrollFollow';

/** 容器可见区 0–500；目标元素底边 = `bottom() - scrollTop`，随滚动上移 */
function setup(bottom: () => number) {
  const box = document.createElement('div');
  box.style.overflowY = 'auto';
  Object.defineProperty(box, 'scrollHeight', { value: 2000 });
  Object.defineProperty(box, 'clientHeight', { value: 500 });
  box.getBoundingClientRect = () => ({ bottom: 500 }) as DOMRect;
  const el = document.createElement('div');
  el.getBoundingClientRect = () => ({ bottom: bottom() - box.scrollTop }) as DOMRect;
  box.append(el);
  document.body.append(box);
  return { box, el };
}

describe('revealBottom', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] }));
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('scrolls down so the bottom clears the sticky dock', () => {
    const { box, el } = setup(() => 800);
    revealBottom(() => el, () => 100);
    vi.advanceTimersByTime(100);
    // 可见底边 = 500 - 100 - 12 = 388；800 - scrollTop = 388
    expect(box.scrollTop).toBe(412);
  });

  it('leaves the scroll alone when the element is already visible', () => {
    const { box, el } = setup(() => 300);
    revealBottom(() => el);
    vi.advanceTimersByTime(600);
    expect(box.scrollTop).toBe(0);
  });

  it('follows content that grows after the first frames', () => {
    let bottom = 300;
    const { box, el } = setup(() => bottom);
    revealBottom(() => el);
    vi.advanceTimersByTime(40);
    expect(box.scrollTop).toBe(0);
    bottom = 900;
    vi.advanceTimersByTime(100);
    expect(box.scrollTop).toBe(412);
  });

  it('waits for the element to appear', () => {
    let el: HTMLElement | null = null;
    const made = setup(() => 800);
    revealBottom(() => el);
    vi.advanceTimersByTime(60);
    expect(made.box.scrollTop).toBe(0);
    el = made.el;
    vi.advanceTimersByTime(100);
    expect(made.box.scrollTop).toBe(312);
  });

  it('stops when the user scrolls with the wheel', () => {
    let bottom = 800;
    const { box, el } = setup(() => bottom);
    revealBottom(() => el);
    vi.advanceTimersByTime(20);
    expect(box.scrollTop).toBe(312);
    box.dispatchEvent(new Event('wheel'));
    bottom = 1200;
    vi.advanceTimersByTime(600);
    expect(box.scrollTop).toBe(312);
  });
});
