import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { runGit } from '../gitRunner';
import { readInProgressState } from '../statusReader';

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('readInProgressState', () => {
  it('reports every present marker in marker order, and nothing on a clean repo', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-git-review-inprogress-'));
    roots.push(repo);
    await runGit(['init', '-b', 'main'], { cwd: repo });
    expect(await readInProgressState(repo)).toEqual([]);

    await fs.writeFile(path.join(repo, '.git', 'CHERRY_PICK_HEAD'), 'x\n');
    await fs.mkdir(path.join(repo, '.git', 'rebase-merge'));
    await fs.writeFile(path.join(repo, '.git', 'MERGE_HEAD'), 'x\n');

    const state = await readInProgressState(repo);
    expect(state.map((item) => [item.kind, item.marker])).toEqual([
      ['merge', 'MERGE_HEAD'],
      ['rebase', 'rebase-merge'],
      ['cherry-pick', 'CHERRY_PICK_HEAD'],
    ]);
    expect(state[0]?.path).toBe(path.join(repo, '.git', 'MERGE_HEAD'));
  });
});
