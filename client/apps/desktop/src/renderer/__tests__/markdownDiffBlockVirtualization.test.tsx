// @vitest-environment jsdom
/**
 * markdownDiffBlockVirtualization.test.tsx
 * ---------------------------------------------------------------------------
 * #20: fenced ```diff blocks now share DiffView's virtualization contract and
 * cap the preview while the message is still streaming.
 *
 * What is asserted (rendered DOM, not source text):
 *   - rows > DIFF_VIRTUALIZE_THRESHOLD mount only a visible window and expose
 *     the full row count / virtual height (same estimateSize/overscan as DiffView);
 *   - streaming=true renders at most DIFF_MAX_PREVIEW_ROWS rows;
 *   - flipping streaming off restores the complete (virtualized) block;
 *   - small diffs keep the plain, fully-rendered row list;
 *   - the chat MarkdownRenderer actually threads `isStreaming` into the block.
 */

import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DIFF_VIRTUAL_ROW_HEIGHT_PX } from '@/components/chat/DiffView';
import { MarkdownDiffBlock } from '@/components/chat/MarkdownDiffBlock';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import {
  DIFF_MAX_PREVIEW_ROWS,
  DIFF_VIRTUALIZE_THRESHOLD,
} from '@/lib/agent-actions/diffStats';

function diffRaw(lineCount: number): string {
  return Array.from({ length: lineCount }, (_, index) => `+ added line ${index}`).join('\n');
}

const clientHeightDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'clientHeight',
);
const offsetHeightDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'offsetHeight',
);
const rectDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'getBoundingClientRect',
);

beforeEach(() => {
  // jsdom has no layout: give the virtualizer a viewport so it mounts a window
  // instead of either 0 rows or every row.
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 400,
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get: () => 400,
  });
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: function (this: HTMLElement) {
      const height = this.classList.contains('diff-hscroll') ? 400 : DIFF_VIRTUAL_ROW_HEIGHT_PX;
      return {
        bottom: height,
        height,
        left: 0,
        right: 800,
        top: 0,
        width: 800,
        x: 0,
        y: 0,
      };
    },
  });
});

afterEach(() => {
  cleanup();
  if (clientHeightDescriptor) {
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeightDescriptor);
  }
  if (offsetHeightDescriptor) {
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', offsetHeightDescriptor);
  }
  if (rectDescriptor) {
    Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', rectDescriptor);
  }
});

function rowCount(container: HTMLElement): number {
  return Number(container.querySelector<HTMLElement>('pre')?.dataset.diffRowCount);
}

function renderedRowCount(container: HTMLElement): number {
  return container.querySelectorAll<HTMLElement>('[data-index]').length;
}

describe('MarkdownDiffBlock — 超过阈值虚拟化', () => {
  it('超过 DIFF_VIRTUALIZE_THRESHOLD 行时只挂载可见窗口，行数仍按全部行计', () => {
    const lineCount = DIFF_VIRTUALIZE_THRESHOLD + 140;
    const { container } = render(<MarkdownDiffBlock raw={diffRaw(lineCount)} />);
    const scroller = container.querySelector<HTMLElement>('[data-diff-virtualized="true"]');
    expect(scroller).toBeTruthy();
    expect(rowCount(container)).toBe(lineCount);
    // 虚拟总高按行数预留（横滚 / 滚动条依赖它）。jsdom 量出来的行高可能被
    // offsetHeight 桩抬高，这里只锚定下界。
    expect(
      Number.parseFloat(scroller!.querySelector<HTMLPreElement>('pre')!.style.height),
    ).toBeGreaterThanOrEqual(lineCount * DIFF_VIRTUAL_ROW_HEIGHT_PX);

    // 只挂可见窗口，不是整段行子树。
    expect(renderedRowCount(container)).toBeGreaterThan(0);
    expect(renderedRowCount(container)).toBeLessThan(lineCount);
  });

  it('小 diff 保持原来的全量渲染（不虚拟化）', () => {
    const { container } = render(<MarkdownDiffBlock raw={diffRaw(3)} />);
    expect(container.querySelector('[data-diff-virtualized="true"]')).toBeNull();
    expect(container.querySelectorAll('pre > div')).toHaveLength(3);
  });
});

describe('MarkdownDiffBlock — 流式只渲染前 DIFF_MAX_PREVIEW_ROWS 行', () => {
  it('streaming=true 时行数封顶，超出部分不参与渲染', () => {
    const lineCount = DIFF_MAX_PREVIEW_ROWS + 400;
    const { container } = render(<MarkdownDiffBlock raw={diffRaw(lineCount)} streaming />);
    const scroller = container.querySelector<HTMLElement>('[data-diff-virtualized="true"]');
    expect(scroller).toBeTruthy();
    expect(rowCount(container)).toBe(DIFF_MAX_PREVIEW_ROWS);
  });

  it('流式结束后恢复完整行数（终版仍虚拟化）', () => {
    const lineCount = DIFF_MAX_PREVIEW_ROWS + 400;
    const view = render(<MarkdownDiffBlock raw={diffRaw(lineCount)} streaming />);
    expect(rowCount(view.container)).toBe(DIFF_MAX_PREVIEW_ROWS);

    view.rerender(<MarkdownDiffBlock raw={diffRaw(lineCount)} />);
    expect(rowCount(view.container)).toBe(lineCount);
    expect(
      view.container.querySelector('[data-diff-virtualized="true"]'),
    ).toBeTruthy();
  });
});

describe('MarkdownRenderer 把流式状态接进 fenced diff', () => {
  it('聊天流式渲染长 ```diff 时按 DIFF_MAX_PREVIEW_ROWS 封顶', () => {
    const lineCount = DIFF_MAX_PREVIEW_ROWS + 200;
    const markdown = ['```diff', diffRaw(lineCount), '```'].join('\n');
    const { container } = render(
      <MarkdownRenderer workingDir="" content={markdown} isStreaming />,
    );
    expect(container.querySelector('[data-diff-virtualized="true"]')).toBeTruthy();
    expect(rowCount(container)).toBe(DIFF_MAX_PREVIEW_ROWS);
  });
});
