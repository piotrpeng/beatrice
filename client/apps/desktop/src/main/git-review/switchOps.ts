/**
 * Explicit user branch switch / create-and-switch for git-review.
 *
 * Matches ZCode 3.8.1: local heads only, `git switch --no-guess`, create from
 * current HEAD with `-c`. Dirty trees come along unless Git would overwrite
 * files — that case is returned to the renderer as `needs-commit`, not forced
 * here. The caller must hold gitRepoWriteQueue before mutating HEAD.
 */

import { isSafeBranchBaseRef } from '../../shared/reviewBranchRef.js';
import { GitRunError, runGit } from './gitRunner.js';
import type { ReviewLocalBranch, ReviewScope, ReviewStatus } from './types.js';

const GIT_WRITE_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const LIST_FORMAT = '%(refname:short)%00%(upstream:short)%00%(objectname)%00%(committerdate:unix)';

export type GitReviewSwitchIssue =
  | 'invalid-branch-name'
  | 'tracked-changes-would-be-overwritten'
  | 'untracked-changes-would-be-overwritten'
  | 'branch-already-exists'
  | 'target-branch-not-found'
  | 'branch-in-other-worktree'
  | 'conflicts-present'
  | 'operation-in-progress'
  | 'unknown';

export class GitReviewSwitchError extends Error {
  readonly kind: GitReviewSwitchIssue;
  readonly stderr?: string;
  readonly paths: string[];
  readonly extraPathCount: number;

  constructor(
    message: string,
    kind: GitReviewSwitchIssue = 'unknown',
    stderr?: string,
    paths: string[] = [],
    extraPathCount = 0,
  ) {
    super(message);
    this.name = 'GitReviewSwitchError';
    this.kind = kind;
    this.stderr = stderr;
    this.paths = paths;
    this.extraPathCount = extraPathCount;
  }
}

export interface SwitchBranchOptions {
  create?: boolean;
}

export type SwitchBranchOutcome =
  | {
      kind: 'switched' | 'created' | 'already-on-branch';
      branchName: string;
      stdout: string;
      stderr: string;
    }
  | {
      kind: 'needs-commit';
      branchName: string;
      create: boolean;
      issue: 'tracked-changes-would-be-overwritten' | 'untracked-changes-would-be-overwritten';
      paths: string[];
      extraPathCount: number;
      stderr: string;
    };

const OVERWRITE_PATH_LIMIT = 8;

export function parseGitSwitchIssues(stderr: string): {
  kind: GitReviewSwitchIssue;
  paths: string[];
} {
  const text = stderr.replace(/\r\n/g, '\n');
  const paths = collectOverwrittenPaths(text);
  if (/your local changes to the following files would be overwritten by (checkout|switch)/i.test(text)) {
    return { kind: 'tracked-changes-would-be-overwritten', paths };
  }
  if (/the following untracked working tree files would be overwritten by (checkout|switch)/i.test(text)) {
    return { kind: 'untracked-changes-would-be-overwritten', paths };
  }
  if (/already exists/i.test(text) && /branch/i.test(text)) {
    return { kind: 'branch-already-exists', paths: [] };
  }
  if (/is already used by worktree/i.test(text) || /already checked out at/i.test(text)) {
    return { kind: 'branch-in-other-worktree', paths: [] };
  }
  if (/invalid reference/i.test(text) || /a branch is expected/i.test(text) || /did not match any file/i.test(text)) {
    return { kind: 'target-branch-not-found', paths: [] };
  }
  if (/not a valid branch name/i.test(text) || /is not a valid branch name/i.test(text)) {
    return { kind: 'invalid-branch-name', paths: [] };
  }
  return { kind: 'unknown', paths: [] };
}

function collectOverwrittenPaths(stderr: string): string[] {
  const paths: string[] = [];
  let collecting = false;
  for (const line of stderr.split('\n')) {
    if (/would be overwritten by (checkout|switch)/i.test(line)) {
      collecting = true;
      continue;
    }
    if (!collecting) continue;
    if (/please commit your changes or stash them/i.test(line)
      || /please move or remove them/i.test(line)
      || /error:/i.test(line)
      || /fatal:/i.test(line)
      || line.trim() === '') {
      collecting = false;
      continue;
    }
    const indented = /^\s+(.+)$/.exec(line);
    if (indented) {
      paths.push(indented[1].trim());
      continue;
    }
    collecting = false;
  }
  return paths;
}

function clipPaths(paths: string[]): { paths: string[]; extraPathCount: number } {
  if (paths.length <= OVERWRITE_PATH_LIMIT) return { paths, extraPathCount: 0 };
  return {
    paths: paths.slice(0, OVERWRITE_PATH_LIMIT),
    extraPathCount: paths.length - OVERWRITE_PATH_LIMIT,
  };
}

function assertCanMutateHead(scope: ReviewScope, status: ReviewStatus): string {
  if (scope.disabledReason || !scope.repoRoot) {
    throw new GitReviewSwitchError(scope.disabledMessage ?? 'git review is unavailable');
  }
  if (status.unmergedCount > 0 || status.writeDisabledReasons.includes('unmerged')) {
    throw new GitReviewSwitchError('Repository still has unresolved conflicts.', 'conflicts-present');
  }
  if (status.inProgress.length > 0 || status.writeDisabledReasons.includes('in-progress')) {
    throw new GitReviewSwitchError('Another Git operation is still in progress.', 'operation-in-progress');
  }
  if (status.writeDisabledReasons.includes('remote-ssh')) {
    throw new GitReviewSwitchError('SSH workspace review is view-only.');
  }
  return scope.repoRoot;
}

export async function assertSafeLocalBranchName(repoRoot: string, name: string): Promise<string> {
  const trimmed = name.trim();
  if (!isSafeBranchBaseRef(trimmed)) {
    throw new GitReviewSwitchError('Branch name is invalid.', 'invalid-branch-name');
  }
  try {
    await runGit(['check-ref-format', '--branch', trimmed], { cwd: repoRoot });
  } catch (err) {
    if (err instanceof GitRunError) {
      throw new GitReviewSwitchError('Branch name is invalid.', 'invalid-branch-name', err.stderr);
    }
    throw err;
  }
  return trimmed;
}

async function localBranchExists(repoRoot: string, name: string): Promise<boolean> {
  const result = await runGit(['rev-parse', '--verify', `refs/heads/${name}^{commit}`], {
    cwd: repoRoot,
    allowedExitCodes: [0, 1],
  });
  return result.exitCode === 0 && Boolean(result.stdout.trim());
}

function isUnknownSwitchCommand(err: GitRunError): boolean {
  const text = `${err.stderr}\n${err.message}`.toLowerCase();
  return text.includes("is not a git command") || text.includes('unknown command');
}

async function runSwitchArgv(
  repoRoot: string,
  argv: readonly string[],
  fallback: readonly string[],
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await runGit(argv, {
      cwd: repoRoot,
      timeoutMs: 120_000,
      maxStdoutBytes: GIT_WRITE_MAX_STDOUT_BYTES,
    });
  } catch (err) {
    if (err instanceof GitRunError && isUnknownSwitchCommand(err) && fallback.length > 0) {
      return runGit(fallback, {
        cwd: repoRoot,
        timeoutMs: 120_000,
        maxStdoutBytes: GIT_WRITE_MAX_STDOUT_BYTES,
      });
    }
    throw err;
  }
}

function toSwitchError(err: unknown, fallbackMessage: string): GitReviewSwitchError {
  if (err instanceof GitReviewSwitchError) return err;
  if (err instanceof GitRunError) {
    const parsed = parseGitSwitchIssues(err.stderr || err.message);
    const clipped = clipPaths(parsed.paths);
    return new GitReviewSwitchError(
      err.stderr?.trim() || err.message || fallbackMessage,
      parsed.kind,
      err.stderr,
      clipped.paths,
      clipped.extraPathCount,
    );
  }
  return new GitReviewSwitchError(err instanceof Error ? err.message : fallbackMessage);
}

export function parseLocalBranchRecords(stdout: string, currentBranch: string | null): ReviewLocalBranch[] {
  const branches: ReviewLocalBranch[] = [];
  for (const record of stdout.split(/\r?\n/)) {
    if (!record) continue;
    const [name, upstream, oid, dateRaw] = record.split('\0');
    if (!name || !isSafeBranchBaseRef(name)) continue;
    const committerDate = Number.parseInt(dateRaw ?? '', 10);
    branches.push({
      name,
      upstream: upstream || null,
      oid: oid || '',
      committerDate: Number.isFinite(committerDate) ? committerDate : 0,
      current: Boolean(currentBranch) && name === currentBranch,
    });
  }
  branches.sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    if (a.committerDate !== b.committerDate) return b.committerDate - a.committerDate;
    return a.name.localeCompare(b.name);
  });
  return branches;
}

export async function listLocalBranches(
  scope: ReviewScope,
  currentBranch: string | null = scope.branch,
): Promise<ReviewLocalBranch[]> {
  if (!scope.repoRoot) return [];
  const { stdout } = await runGit(
    ['for-each-ref', 'refs/heads', `--format=${LIST_FORMAT}`],
    { cwd: scope.repoRoot },
  );
  return parseLocalBranchRecords(stdout, currentBranch);
}

export async function switchBranch(
  scope: ReviewScope,
  status: ReviewStatus,
  target: string,
  options: SwitchBranchOptions = {},
): Promise<SwitchBranchOutcome> {
  const repoRoot = assertCanMutateHead(scope, status);
  const branchName = await assertSafeLocalBranchName(repoRoot, target);
  const create = options.create === true;

  if (!create && status.scope.branch === branchName && !status.scope.isDetached) {
    return { kind: 'already-on-branch', branchName, stdout: '', stderr: '' };
  }

  if (!create && !(await localBranchExists(repoRoot, branchName))) {
    throw new GitReviewSwitchError('Target branch was not found.', 'target-branch-not-found');
  }

  const argv = create
    ? ['switch', '--no-guess', '-c', branchName]
    : ['switch', '--no-guess', '--', branchName];
  const fallback = create
    ? ['checkout', '--no-guess', '-b', branchName]
    : ['checkout', '--no-guess', '--', branchName];

  try {
    const result = await runSwitchArgv(repoRoot, argv, fallback);
    return {
      kind: create ? 'created' : 'switched',
      branchName,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } catch (err) {
    const mapped = toSwitchError(err, 'Git could not complete the branch operation.');
    if (
      mapped.kind === 'tracked-changes-would-be-overwritten'
      || mapped.kind === 'untracked-changes-would-be-overwritten'
    ) {
      return {
        kind: 'needs-commit',
        branchName,
        create,
        issue: mapped.kind,
        paths: mapped.paths,
        extraPathCount: mapped.extraPathCount,
        stderr: mapped.stderr ?? mapped.message,
      };
    }
    throw mapped;
  }
}
