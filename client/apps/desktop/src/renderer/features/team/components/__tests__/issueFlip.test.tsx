// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useIssueFlip } from '../motion';

const ROW = 40;

function List({ ids, skip = false }: { ids: string[]; skip?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useIssueFlip(ref, ids, skip);
  return (
    <div ref={ref}>
      {ids.map((id) => (
        <div key={id} data-issue-id={id} />
      ))}
    </div>
  );
}

let animate: ReturnType<typeof vi.fn>;

beforeEach(() => {
  document.documentElement.style.setProperty('--motion-base', '200ms');
  document.documentElement.style.setProperty('--motion-fast', '150ms');
  animate = vi.fn();
  HTMLElement.prototype.animate = animate as never;
  // 每一行的位置 = 它在父节点里的序号 × 行高
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const top = this.parentElement ? [...this.parentElement.children].indexOf(this) * ROW : 0;
    return { top, left: 0, width: 100, height: ROW } as DOMRect;
  };
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => (cb(0), 0));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('style');
});

const moved = () => animate.mock.calls.filter(([frames]) => 'transform' in frames[0] && !('opacity' in frames[0]));

describe('useIssueFlip：数据变了，卡片从旧位置滑到新位置', () => {
  it('换了顺序：移动的两行各从旧位置滑过来，新来的一条浮上来', () => {
    const { rerender } = render(<List ids={['a', 'b', 'c']} />);
    expect(animate).not.toHaveBeenCalled();
    rerender(<List ids={['b', 'a', 'c', 'd']} />);
    expect(moved().map(([frames]) => frames[0].transform)).toEqual(['translate(0px, 40px)', 'translate(0px, -40px)']);
    expect(animate.mock.calls.filter(([frames]) => 'opacity' in frames[0])).toHaveLength(1);
  });

  it('拖拽刚松手：不动（落位动画归拖拽）', () => {
    const { rerender } = render(<List ids={['a', 'b']} skip />);
    rerender(<List ids={['b', 'a']} skip />);
    expect(animate).not.toHaveBeenCalled();
  });

  it('一次动太多（换筛选 / 排序）：直接换', () => {
    const ids = Array.from({ length: 40 }, (_, i) => `i${i}`);
    const { rerender } = render(<List ids={ids} />);
    rerender(<List ids={[...ids].reverse()} />);
    expect(animate).not.toHaveBeenCalled();
  });
});
