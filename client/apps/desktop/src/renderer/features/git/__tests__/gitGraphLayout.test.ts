import { describe, expect, it } from 'vitest';

import type { ReviewGitGraphCommit } from '@/lib/gitReview.types';
import { layoutGitGraph } from '../gitGraphLayout';

function commit(hash: string, parents: string[] = []): ReviewGitGraphCommit {
  return { hash, parents, refs: [], subject: hash, authorName: 't', authoredAtMs: 1 };
}

describe('layoutGitGraph', () => {
  it('keeps a linear history on one lane', () => {
    const c2 = 'c'.repeat(40);
    const c1 = 'b'.repeat(40);
    const c0 = 'a'.repeat(40);
    const layout = layoutGitGraph([
      commit(c2, [c1]),
      commit(c1, [c0]),
      commit(c0),
    ]);
    expect(layout.rows.map((row) => row.lane)).toEqual([0, 0, 0]);
    expect(layout.laneCount).toBe(1);
  });

  it('gives a merge a second parent lane', () => {
    const merge = '1'.repeat(40);
    const left = '2'.repeat(40);
    const right = '3'.repeat(40);
    const root = '4'.repeat(40);
    const layout = layoutGitGraph([
      commit(merge, [left, right]),
      commit(left, [root]),
      commit(right, [root]),
      commit(root),
    ]);
    expect(layout.rows[0]?.lane).toBe(0);
    expect(layout.rows[0]?.parents.map((parent) => parent.toLane)).toEqual([0, 1]);
    expect(layout.laneCount).toBeGreaterThanOrEqual(2);
  });
});
