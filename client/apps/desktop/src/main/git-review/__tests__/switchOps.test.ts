import { describe, expect, it } from 'vitest';

import {
  parseGitSwitchIssues,
  parseLocalBranchRecords,
} from '../switchOps';

describe('parseGitSwitchIssues', () => {
  it('detects tracked overwrite and collects indented paths', () => {
    const stderr = [
      'error: Your local changes to the following files would be overwritten by checkout:',
      '        src/a.ts',
      '        src/b.ts',
      'Please commit your changes or stash them before you switch branches.',
    ].join('\n');
    expect(parseGitSwitchIssues(stderr)).toEqual({
      kind: 'tracked-changes-would-be-overwritten',
      paths: ['src/a.ts', 'src/b.ts'],
    });
  });

  it('detects untracked overwrite, already-exists, and other-worktree', () => {
    expect(parseGitSwitchIssues(
      'error: The following untracked working tree files would be overwritten by switch:\n        tmp.log\nPlease move or remove them before you switch branches.\n',
    ).kind).toBe('untracked-changes-would-be-overwritten');
    expect(parseGitSwitchIssues("fatal: a branch named 'feat/x' already exists").kind).toBe('branch-already-exists');
    expect(parseGitSwitchIssues("fatal: 'main' is already used by worktree at '/repo'").kind).toBe('branch-in-other-worktree');
    expect(parseGitSwitchIssues('fatal: invalid reference: missing').kind).toBe('target-branch-not-found');
  });
});

describe('parseLocalBranchRecords', () => {
  it('puts the current branch first, then newest commit time', () => {
    const stdout = [
      ['dev', 'origin/dev', 'aaa', '100'].join('\0'),
      ['main', 'origin/main', 'bbb', '50'].join('\0'),
      ['feat/z', '', 'ccc', '200'].join('\0'),
    ].join('\n');
    expect(parseLocalBranchRecords(stdout, 'main').map((branch) => branch.name)).toEqual([
      'main',
      'feat/z',
      'dev',
    ]);
  });

  it('drops unsafe names', () => {
    const stdout = [
      ['-evil', '', 'aaa', '1'].join('\0'),
      ['ok', '', 'bbb', '1'].join('\0'),
    ].join('\n');
    expect(parseLocalBranchRecords(stdout, null).map((branch) => branch.name)).toEqual(['ok']);
  });
});
