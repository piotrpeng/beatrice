import { describe, expect, it } from 'vitest';

import {
  clampGitGraphWindow,
  parseGitGraphDecorations,
  parseGitGraphLog,
  REVIEW_GIT_GRAPH_MAX_COUNT,
  REVIEW_GIT_GRAPH_PAGE_SIZE,
} from '../graphReader';

describe('parseGitGraphDecorations', () => {
  it('parses HEAD, local branch, tag, and remote refs', () => {
    expect(parseGitGraphDecorations('HEAD -> main, tag: v1.0, origin/main, feature')).toEqual([
      { kind: 'head', name: 'HEAD' },
      { kind: 'branch', name: 'main' },
      { kind: 'tag', name: 'v1.0' },
      { kind: 'remote', name: 'origin/main' },
      { kind: 'branch', name: 'feature' },
    ]);
  });

  it('dedupes repeated HEAD chips', () => {
    expect(parseGitGraphDecorations('HEAD, HEAD -> main')).toEqual([
      { kind: 'head', name: 'HEAD' },
      { kind: 'branch', name: 'main' },
    ]);
  });
});

describe('parseGitGraphLog', () => {
  it('parses NUL fields and RS-separated records', () => {
    const a = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const b = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const stdout = [
      `${a}\0${b}\0Ada\0${1700000000}\0first\0HEAD -> main\x1e`,
      `${b}\0\0Ada\0${1690000000}\0root\0\x1e`,
    ].join('');
    const commits = parseGitGraphLog(stdout);
    expect(commits).toHaveLength(2);
    expect(commits[0]).toMatchObject({
      hash: a,
      parents: [b],
      authorName: 'Ada',
      subject: 'first',
      refs: [
        { kind: 'head', name: 'HEAD' },
        { kind: 'branch', name: 'main' },
      ],
    });
    expect(commits[1]?.parents).toEqual([]);
  });

  it('drops records without a commit hash', () => {
    expect(parseGitGraphLog(['not-a-hash', '', 'A', '0', 'x', ''].join('\0') + '\x1e')).toEqual([]);
  });
});

describe('clampGitGraphWindow', () => {
  it('defaults and caps the page size', () => {
    expect(clampGitGraphWindow(-1, 0)).toEqual({ skip: 0, maxCount: REVIEW_GIT_GRAPH_PAGE_SIZE });
    expect(clampGitGraphWindow(10, 999)).toEqual({ skip: 10, maxCount: REVIEW_GIT_GRAPH_MAX_COUNT });
  });
});
