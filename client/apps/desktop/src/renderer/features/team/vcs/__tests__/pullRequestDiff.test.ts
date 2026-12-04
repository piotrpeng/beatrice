import { describe, expect, it } from 'vitest';

import { splitUnifiedDiff, toFileChange } from '../PullRequestDiffDialog';

describe('MR 改动拆成改前 / 改后', () => {
  it('keeps context on both sides, separates hunks with ⋯, drops the no-newline marker', () => {
    const diff = '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n@@ -10,2 +10,3 @@\n x\n+y\n\\ No newline at end of file\n';
    expect(splitUnifiedDiff(diff)).toEqual({ oldContent: 'a\nb\nc\n⋯\nx', newContent: 'a\nB\nc\n⋯\nx\ny' });
  });

  it('maps GitLab file status and marks files without diff text like binaries', () => {
    expect(toFileChange({ old_path: '', new_path: 'n.py', status: 'added', diff: '@@ -0,0 +1 @@\n+z\n', too_large: false }))
      .toMatchObject({ path: 'n.py', kind: 'added', isBinary: false, oldContent: '', newContent: 'z' });
    expect(toFileChange({ old_path: 'a', new_path: 'b', status: 'renamed', diff: '', too_large: true }))
      .toMatchObject({ path: 'a → b', kind: 'modified', isBinary: true });
    expect(toFileChange({ old_path: 'gone', new_path: 'gone', status: 'deleted', diff: '@@ -1 +0,0 @@\n-q\n', too_large: false }).kind)
      .toBe('removed');
  });
});
