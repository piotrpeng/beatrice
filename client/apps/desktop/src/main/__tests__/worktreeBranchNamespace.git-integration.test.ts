// Modified by the Kwork project.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  blocksManagedWorktreeBranchNamespace,
  getManagedWorktreeReservedName,
} from '../../shared/managedWorktreeBranches';
import { readAttachedWorktreeBranch } from '../worktree/attachedBranch';

const tempDirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      // Git for Windows does not accept Node's extended `\\.\nul` spelling.
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : os.devNull,
    },
  }).trim();
}

function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-branch-namespace-'));
  tempDirs.push(repo);
  git(repo, 'init', '--initial-branch=main');
  git(repo, 'config', 'user.name', 'Kwork Test');
  git(repo, 'config', 'user.email', 'cindy-test@example.invalid');
  fs.writeFileSync(path.join(repo, 'README.md'), 'test\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'init');
  return repo;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('managed Worktree branch namespace', () => {
  it('turns a real descendant ref collision into a reserved name', () => {
    const repo = makeRepo();
    git(repo, 'branch', 'kwork/foo/bar');

    expect(() => git(repo, 'branch', 'kwork/foo')).toThrow();
    const branches = git(repo, 'branch', '--format=%(refname:short)').split(/\r?\n/);
    expect(branches.map(getManagedWorktreeReservedName).filter(Boolean)).toContain('foo');
    expect(() => git(repo, 'branch', 'kwork/foo-2')).not.toThrow();
  });

  it('detects a real namespace-root ref that blocks every kwork/* branch', () => {
    const repo = makeRepo();
    git(repo, 'branch', 'kwork');

    expect(() => git(repo, 'branch', 'kwork/foo')).toThrow();
    expect(blocksManagedWorktreeBranchNamespace('kwork')).toBe(true);
  });

  it('keeps local origin/* branches distinct from origin tracking refs', () => {
    const repo = makeRepo();
    git(repo, 'branch', 'origin/kwork');
    git(repo, 'update-ref', 'refs/remotes/origin/kwork', 'HEAD');

    const refs = git(repo, 'branch', '--all', '--format=%(refname)').split(/\r?\n/);
    expect(refs).toContain('refs/heads/origin/kwork');
    expect(refs).toContain('refs/remotes/origin/kwork');
  });

  it('reads the canonical branch name when a tag has the same short name', async () => {
    const repo = makeRepo();
    git(repo, 'branch', 'kwork/foo');
    git(repo, 'tag', 'kwork/foo');
    git(repo, 'checkout', 'kwork/foo');

    expect(git(repo, 'symbolic-ref', '--quiet', '--short', 'HEAD')).toBe('heads/kwork/foo');
    await expect(readAttachedWorktreeBranch(repo)).resolves.toBe('kwork/foo');
  });
});
