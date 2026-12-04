// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { JumpToLatest } from '../detail/JumpToLatest';
import type { TimelineEntry } from '../types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('点到末尾后跟随迟加载内容的高度变化，用户滚动时交还控制', () => {
  let resize: (() => void) | undefined;
  class Observer {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', Observer);
  const scroller = document.createElement('div');
  scroller.append(document.createElement('div'));
  let height = 1000;
  Object.defineProperty(scroller, 'scrollHeight', { get: () => height });
  Object.defineProperty(scroller, 'clientHeight', { value: 400 });
  const entries = [{ id: 'activity', type: 'activity' }] as TimelineEntry[];
  render(<JumpToLatest issueId="i1" scroller={scroller} entries={entries} />);
  fireEvent.click(screen.getByRole('button', { name: 'detail.jumpLatest' }));
  expect(scroller.scrollTop).toBe(1000);
  height = 1300;
  act(() => resize?.());
  expect(scroller.scrollTop).toBe(1300);
  fireEvent.keyDown(document.body, { key: 'PageUp' });
  height = 1400;
  act(() => resize?.());
  expect(scroller.scrollTop).toBe(1300);

  // 页头的跳转按钮已卸载，向上滚动后可以重新打开并跳回末尾。
  scroller.scrollTop = 500;
  fireEvent.scroll(scroller);
  fireEvent.click(screen.getByRole('button', { name: 'detail.jumpLatest' }));
  fireEvent.wheel(scroller, { deltaY: -200 });
  scroller.scrollTop = 500;
  height = 1600;
  act(() => resize?.());
  expect(scroller.scrollTop).toBe(500);

  fireEvent.click(screen.getByRole('button', { name: 'detail.jumpLatest' }));
  scroller.scrollTop = 100;
  fireEvent.scroll(scroller);
  height = 1900;
  act(() => resize?.());
  expect(scroller.scrollTop).toBe(100);
});
