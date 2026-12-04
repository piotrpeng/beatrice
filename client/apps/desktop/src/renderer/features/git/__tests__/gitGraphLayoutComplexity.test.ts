import { describe, expect, it } from 'vitest';

import type { ReviewGitGraphCommit } from '@/lib/gitReview.types';
import {
  GIT_GRAPH_ROW_HEIGHT,
  GIT_GRAPH_VIRTUAL_OVERSCAN_ROWS,
  gitGraphVisibleRange,
  layoutGitGraph,
} from '../gitGraphLayout';

function commit(hash: string, parents: string[] = []): ReviewGitGraphCommit {
  return { hash, parents, refs: [], subject: hash, authorName: 't', authoredAtMs: 1 };
}

/** 线性历史:子在前、parent 在后(与 git log 顺序一致),e = n - 1。 */
function linearHistory(n: number): ReviewGitGraphCommit[] {
  const commits: ReviewGitGraphCommit[] = [];
  for (let i = 0; i < n; i += 1) {
    commits.push(commit(`h${String(i).padStart(6, '0')}`, i + 1 < n ? [`h${String(i + 1).padStart(6, '0')}`] : []));
  }
  return commits;
}

/**
 * 宽图:每行除 first parent 外再挂一个悬空第二 parent(永不出现在行里)。
 * 每行都要新占一条 lane 且不再释放 → 活跃 lane 数 ≈ n。
 * 旧实现在 occupy 里对 reserved 数组做 findIndex(每条边 O(L))→ 总访问 O(n·L) ≈ O(n²);
 * O(n+e) 实现用 Map + 空闲堆,不做任何数组线性扫描。
 */
function wideHistory(n: number): ReviewGitGraphCommit[] {
  const commits: ReviewGitGraphCommit[] = [];
  for (let i = 0; i < n; i += 1) {
    const parents = i + 1 < n ? [`h${String(i + 1).padStart(6, '0')}`] : [];
    parents.push(`dangling-${String(i).padStart(6, '0')}`.padEnd(40, '0'));
    commits.push(commit(`h${String(i).padStart(6, '0')}`, parents));
  }
  return commits;
}

describe('layoutGitGraph complexity (E4)', () => {
  it('exposes a hash → row index map instead of findIndex per edge', () => {
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const c = 'c'.repeat(40);
    const layout = layoutGitGraph([commit(c, [b]), commit(b, [a]), commit(a)]);

    expect(layout.rowIndex).toBeInstanceOf(Map);
    expect(layout.rowIndex.get(c)).toBe(0);
    expect(layout.rowIndex.get(b)).toBe(1);
    expect(layout.rowIndex.get(a)).toBe(2);
    // 未在图中的 hash 不得误报存在
    expect(layout.rowIndex.has('z'.repeat(40))).toBe(false);
  });

  it('precomputes the parent row index on every edge so rendering never scans rows', () => {
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const merge = '1'.repeat(40);
    const left = '2'.repeat(40);
    const right = '3'.repeat(40);
    const layout = layoutGitGraph([
      commit(merge, [left, right]),
      commit(left, [b]),
      commit(right, [b]),
      commit(b, [a]),
      commit(a),
    ]);

    for (let index = 0; index < layout.rows.length; index += 1) {
      const row = layout.rows[index]!;
      for (const edge of row.parents) {
        const expected = layout.rowIndex.get(edge.hash);
        expect(expected).toBeDefined();
        expect(edge.parentIndex).toBe(expected);
        // childRows 反向索引与边一致
        expect(layout.childRows[edge.parentIndex]).toContain(index);
      }
    }
    // merge 的两条边分别指向 left / right 所在行
    expect(layout.rows[0]?.parents.map((edge) => edge.parentIndex)).toEqual([1, 2]);
  });

  it('dangling parents (not in the loaded window) get parentIndex -1', () => {
    const a = 'a'.repeat(40);
    const layout = layoutGitGraph([commit(a, ['missing'.padEnd(40, '0')])]);
    expect(layout.rows[0]?.parents[0]?.parentIndex).toBe(-1);
  });

  it('keeps layout accesses O(n+e) on a 5k-commit wide graph (no per-edge row/lane scans)', () => {
    const n = 5000;
    const commits = wideHistory(n);
    const originalFindIndex = Array.prototype.findIndex;
    let scanned = 0;
    const patched = function patchedFindIndex(
      this: unknown[],
      predicate: (item: unknown, index: number, array: unknown[]) => unknown,
      thisArg?: unknown,
    ) {
      scanned += this.length;
      return originalFindIndex.call(this, predicate, thisArg);
    } as unknown as typeof Array.prototype.findIndex;
    Array.prototype.findIndex = patched;
    try {
      const started = performance.now();
      const layout = layoutGitGraph(commits);
      const elapsed = performance.now() - started;

      expect(layout.rows.length).toBe(n);
      expect(layout.rowIndex.size).toBe(n);
      // 旧实现 ≈ Σ(lane 数) ≈ n²/2 ≈ 12.5M 次元素访问;O(n+e) 实现为 0 次线性扫描
      expect(scanned).toBeLessThan(100_000);
      expect(elapsed).toBeLessThan(2000);
    } finally {
      Array.prototype.findIndex = originalFindIndex;
    }
  });
});

describe('gitGraphVisibleRange', () => {
  it('covers the viewport plus overscan and clamps to row bounds', () => {
    expect(gitGraphVisibleRange(0, GIT_GRAPH_ROW_HEIGHT * 10, 5000)).toEqual({
      start: 0,
      end: 9 + GIT_GRAPH_VIRTUAL_OVERSCAN_ROWS,
    });
    expect(gitGraphVisibleRange(GIT_GRAPH_ROW_HEIGHT * 100, GIT_GRAPH_ROW_HEIGHT * 10, 5000)).toEqual({
      start: 100 - GIT_GRAPH_VIRTUAL_OVERSCAN_ROWS,
      end: 109 + GIT_GRAPH_VIRTUAL_OVERSCAN_ROWS,
    });
    // 尾部越界收拢
    expect(gitGraphVisibleRange(GIT_GRAPH_ROW_HEIGHT * 4999, GIT_GRAPH_ROW_HEIGHT * 10, 5000)).toEqual({
      start: 4999 - GIT_GRAPH_VIRTUAL_OVERSCAN_ROWS,
      end: 4999,
    });
  });

  it('handles empty and tiny lists', () => {
    expect(gitGraphVisibleRange(0, GIT_GRAPH_ROW_HEIGHT * 10, 0)).toEqual({ start: 0, end: -1 });
    expect(gitGraphVisibleRange(0, GIT_GRAPH_ROW_HEIGHT * 10, 3)).toEqual({
      start: 0,
      end: 2,
    });
    // 负 scrollTop 视为 0
    expect(gitGraphVisibleRange(-500, GIT_GRAPH_ROW_HEIGHT * 10, 100).start).toBe(0);
  });
});
