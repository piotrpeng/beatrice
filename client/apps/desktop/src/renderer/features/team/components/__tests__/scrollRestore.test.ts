// @vitest-environment jsdom
import { fireEvent, render, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createElement, useRef } from 'react';
import { useScrollCaptureRef, useScrollRestore } from '../scrollRestore';

describe('useScrollRestore', () => {
  it('captures the last list position before the browser clamps it on a layout change', () => {
    const element = document.createElement('div');
    const hook = renderHook(
      ({ key }) => useScrollRestore(key, element, true),
      { initialProps: { key: 'list-scroll-test' } },
    );
    element.scrollTop = 250;
    fireEvent.scroll(element);
    element.scrollTop = 520;
    hook.result.current();
    element.scrollTop = 0;
    hook.rerender({ key: 'board-scroll-test' });
    hook.rerender({ key: 'list-scroll-test' });
    expect(element.scrollTop).toBe(520);
  });

  it('captures positions on detach even when the browser has yet to issue a scroll event', () => {
    function View({ id, axis }: { id: string; axis: 'scrollLeft' | 'scrollTop' }) {
      const element = useRef<HTMLDivElement>(null);
      const remember = useScrollRestore(id, element, true, false, axis);
      const capture = useScrollCaptureRef(element, remember);
      return createElement('div', { key: id, ref: capture });
    }
    const list = render(createElement(View, { id: 'latest-list', axis: 'scrollTop' }));
    (list.container.firstElementChild as HTMLElement).scrollTop = 520;
    list.rerender(createElement(View, { id: 'latest-board', axis: 'scrollLeft' }));
    (list.container.firstElementChild as HTMLElement).scrollLeft = 420;
    list.unmount();

    const board = render(createElement(View, { id: 'latest-board', axis: 'scrollLeft' }));
    expect((board.container.firstElementChild as HTMLElement).scrollLeft).toBe(420);
    board.rerender(createElement(View, { id: 'latest-list', axis: 'scrollTop' }));
    expect((board.container.firstElementChild as HTMLElement).scrollTop).toBe(520);
  });
});
