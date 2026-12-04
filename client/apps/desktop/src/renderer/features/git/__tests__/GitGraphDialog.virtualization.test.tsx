// @vitest-environment jsdom
/**
 * GitGraphDialog 虚拟化与 memo 契约(E4):
 * - 挂载的行按钮 DOM 数有界(可见区间 + overscan),5k commit 也不全量挂载;
 * - 滚动换窗:深处行挂载、窗口外行卸载,DOM 行数不随总量增长;
 * - 窗口内行的边照画(parentIndex 预计算),悬空 parent 的边跳过;
 * - GraphRow 为 memo:hover 一行只重渲染 hover 状态翻转的行(按行渲染计数断言)。
 */
import { memo, useCallback } from 'react';
import { cleanup, fireEvent, render, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

vi.mock('@/lib/gitReviewTransport', () => ({
  gitReviewApiFor: () => ({
    graph: vi.fn(async (request: { skip?: number }) => {
      if (request.skip) throw new Error('append not expected in this fixture');
      return graphFixture;
    }),
  }),
}));

const { rowRenderCounts } = vi.hoisted(() => ({ rowRenderCounts: { current: new Map<number, number>() } }));

vi.mock('../GraphRow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../GraphRow')>();
  return {
    ...actual,
    // 计数代理:保留真实渲染,外层 memo 语义与生产一致(浅比较 props)。
    GraphRow: memo(function CountingGraphRow(props: Parameters<typeof actual.GraphRowInner>[0]) {
      rowRenderCounts.current.set(props.index, (rowRenderCounts.current.get(props.index) ?? 0) + 1);
      return actual.GraphRowInner(props);
    }),
  };
});

import { GitGraphDialog } from '../GitGraphDialog';
import type { ReviewGitGraphCommit, ReviewGitGraphData } from '@/lib/gitReview.types';

let graphFixture: ReviewGitGraphData;

beforeEach(() => {
  rowRenderCounts.current = new Map<number, number>();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function makeCommit(i: number, parents: string[]): ReviewGitGraphCommit {
  return {
    hash: `h${String(i).padStart(6, '0')}`,
    parents,
    refs: [],
    subject: `subject ${i}`,
    authorName: 'tester',
    authoredAtMs: 1_700_000_000_000,
  };
}

/** n 条线性历史:h0 → h1 → …(每行 parent 是下一行)。 */
function linearData(n: number): ReviewGitGraphData {
  const commits: ReviewGitGraphCommit[] = [];
  for (let i = 0; i < n; i += 1) {
    commits.push(makeCommit(i, i + 1 < n ? [`h${String(i + 1).padStart(6, '0')}`] : []));
  }
  return {
    scope: {} as ReviewGitGraphData['scope'],
    commits,
    hasMore: false,
  };
}

  // 计量基准:scroll 补量触发一次全窗口渲染后,清零计数。
  // 此后的断言只看交互(hover/selected)带来的增量。
  async function renderGraph(n: number, viewportRows: number) {
    const utils = await renderGraphRaw(n, viewportRows);
    rowRenderCounts.current = new Map<number, number>();
    return utils;
  }

  // 不清计数版本:边/节点数量断言用;fixture 可传入自定义数据(默认线性 n 行)
  async function renderGraphRaw(
    n: number,
    viewportRows: number,
    fixture?: ReviewGitGraphData,
  ) {
    graphFixture = fixture ?? linearData(n);
    const utils = render(<GitGraphDialog open sessionId="s" onOpenChange={vi.fn()} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const scroller = utils.container.querySelector('div.overflow-auto') as HTMLElement | null;
    expect(scroller).toBeTruthy();
    const scrollerEl = scroller as HTMLElement;
    Object.defineProperty(scrollerEl, 'clientHeight', { value: viewportRows * 42, configurable: true });
    Object.defineProperty(scrollerEl, 'scrollHeight', { value: 42 * n, configurable: true });
    Object.defineProperty(scrollerEl, 'scrollTop', { value: 0, writable: true, configurable: true });
    act(() => {
      scrollerEl.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    return { ...utils, scroller: scrollerEl };
  }

function mountedRows(container: HTMLElement): number {
  return container.querySelectorAll('button[data-graph-row]').length;
}

describe('GitGraphDialog virtualization (E4)', () => {
  it('keeps column headers in normal scroll flow with opaque backgrounds', async () => {
    const { getByText } = await renderGraph(40, 10);
    const graphHeader = getByText('rightSidebar.review.graph.column.graph');
    const headerRow = graphHeader.parentElement;
    const headerKeys = [
      'rightSidebar.review.graph.column.graph',
      'rightSidebar.review.graph.column.description',
      'rightSidebar.review.graph.column.date',
      'rightSidebar.review.graph.column.author',
      'rightSidebar.review.graph.column.commit',
    ];

    expect(headerRow?.classList.contains('sticky')).toBe(false);
    for (const key of headerKeys) {
      expect(getByText(key).classList.contains('bg-[var(--surface)]')).toBe(true);
    }
  });

  it('starts without a selected row or inspector and toggles both on click', async () => {
    const { container, queryByText } = await renderGraph(40, 10);
    const row0 = container.querySelector('button[data-graph-row="0"]') as HTMLElement;

    const inspectorSubjectKey = 'rightSidebar.review.graph.detail.subject';
    expect(row0.getAttribute('aria-pressed')).toBe('false');
    expect(queryByText(inspectorSubjectKey)).toBeNull();

    fireEvent.click(row0);
    expect(row0.getAttribute('aria-pressed')).toBe('true');
    expect(queryByText(inspectorSubjectKey)).toBeTruthy();

    fireEvent.click(row0);
    expect(row0.getAttribute('aria-pressed')).toBe('false');
    expect(queryByText(inspectorSubjectKey)).toBeNull();
  });

  it('mounts only the visible window plus overscan for a 5k history', async () => {
    const { container } = await renderGraph(5000, 10);
    // 10 行视口 + 两侧 overscan(6),不允许出现 5k 全量挂载;首窗 start 钳 0 → 上侧 overscan 只补下半
    expect(mountedRows(container)).toBeLessThanOrEqual(10 + 2 * 6);
    expect(container.querySelector('button[data-graph-row="0"]')).toBeTruthy();
    expect(container.querySelector('button[data-graph-row="3000"]')).toBeNull();
  });

  it('scrolling swaps mounted rows without growing DOM', async () => {
    const { container, scroller } = await renderGraph(5000, 10);
    const countAtTop = mountedRows(container);
    act(() => {
      Object.defineProperty(scroller, 'scrollTop', { value: 42 * 2500, configurable: true });
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    // 10 行视口 + 上下 overscan;跨界时先扩后缩,允许 1 行容差
    expect(mountedRows(container)).toBeLessThanOrEqual(10 + 2 * 6 + 2);
    expect(container.querySelector('button[data-graph-row="2500"]')).toBeTruthy();
    expect(container.querySelector('button[data-graph-row="0"]')).toBeNull();
  });

  it('draws window edges from precomputed parent rows and skips dangling parents', async () => {
    // 线性 40 行,h0 的 parent 换成悬空 hash(不在图内)
    const base = linearData(40);
    const fixture: ReviewGitGraphData = {
      ...base,
      commits: base.commits.map((c, i) =>
        i === 0 ? { ...makeCommit(0, ['missing'.padEnd(40, '0')]) } : c,
      ),
    };
    const { container } = await renderGraphRaw(40, 10, fixture);
    const svg = container.querySelector('svg[data-graph-svg]') as SVGSVGElement | null;
    expect(svg).toBeTruthy();
    const svgEl = svg as SVGSVGElement;
    // 窗口 [0..15]:行 1..15 各 1 条边(行 0 的 parent 悬空,跳过)→ 恰 15 条 path
    expect(svgEl.querySelectorAll('path').length).toBe(15);
    // 窗口内 16 个节点；初始不选中，因此没有额外选中圆环。
    expect(svgEl.querySelectorAll('circle').length).toBe(16);
  });

  it('memoized rows: hovering one row re-renders only that row', async () => {
    const { container } = await renderGraph(40, 10);
    // renderGraph 清零后,窗口行尚未再渲染 → 计数 0 是「无重渲染」的基准
    const initial = (i: number) => rowRenderCounts.current.get(i) ?? 0;
    expect(initial(1)).toBe(0);
    expect(initial(2)).toBe(0);

    fireEvent.mouseEnter(container.querySelector('button[data-graph-row="1"]') as HTMLElement);
    // 行 1 hovered 翻转 → 恰好 1 次重渲染;行 2 props 全等 → memo 跳过
    expect((rowRenderCounts.current.get(1) ?? 0)).toBe(1);
    expect(initial(2)).toBe(0);
    expect(initial(3)).toBe(0);

    fireEvent.mouseLeave(container.querySelector('button[data-graph-row="1"]') as HTMLElement);
    expect((rowRenderCounts.current.get(1) ?? 0)).toBe(2);
    expect(initial(0)).toBe(0);
    expect(initial(2)).toBe(0);
  });

  it('exposes stable row callbacks across hover re-renders (props remain shallow-equal)', async () => {
    const { container } = await renderGraph(40, 10);
    const row2 = container.querySelector('button[data-graph-row="2"]') as HTMLElement;
    // hover 别的行再回来,行 2 不应重渲染(memo + 稳定回调)
    fireEvent.mouseEnter(container.querySelector('button[data-graph-row="0"]') as HTMLElement);
    fireEvent.mouseLeave(container.querySelector('button[data-graph-row="0"]') as HTMLElement);
    expect(rowRenderCounts.current.get(2) ?? 0).toBe(0);
    fireEvent.click(row2);
    // 点击选中行 2 → selected 翻转,恰好一次重渲染
    expect(rowRenderCounts.current.get(2) ?? 0).toBe(1);
  });
});

// useCallback 仅用于类型/依赖 lint 对齐,不参与断言
void useCallback;
