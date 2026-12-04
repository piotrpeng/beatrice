/**
 * Kwork Server (AWB) execution backend for the workspace review panel.
 *
 * AWB sessions keep their worktree on the Server and talk HTTP/token, not SSH.
 * The renderer still sends only a session id; Main resolves the workspace from
 * the session row, then runs the same Git readers/writers against a backend
 * that forwards argv to the Server's `git_exec` RPC (operator identity, fixed
 * command allowlist) and reads worktree bytes through the fs RPCs.
 *
 * Unlike the SSH backend this one is read-write: `git_exec` runs as the
 * operator, so an `add` / `commit` / `push` from the panel leaves the same
 * ownership behind as cc-mgr and /term.
 */

import path from 'node:path';

import { AWB_GIT_EXEC_BATCH_LIMIT, awbGitExecBatch } from '../awb/gitExec.js';
import {
  awbDownloadFile,
  awbStat,
  awbWorkdirScope,
  getAwbClientOrThrow,
} from '../awb/fsBridge.js';
import { ImagePreviewDataUrlCache, type ImagePreviewReaderDeps } from './imageReader.js';
import type { MarkdownPreviewReaderDeps } from './markdownReader.js';
import {
  awbWorkspaceRelPath,
  currentAwbReviewContext,
  withAwbReviewContext,
  type AwbReviewContext,
} from './awbReviewContext.js';
import {
  GitRunError,
  type GitExecutionBackend,
  type GitRunBufferOptions,
  type GitRunBufferResult,
  type GitRunOptions,
  type GitRunResult,
  withGitExecutionBackend,
} from './gitRunner.js';
import { repoRelativeFsPath } from './fsPathGuard.js';
import {
  type ReviewFileExecutionBackend,
  withReviewFileExecutionBackend,
} from './reviewFileRunner.js';
import { withSessionReviewRowSnapshot, type SessionReviewRow } from './scopeResolver.js';
import type { ReviewScope } from './types.js';

const DEFAULT_STDOUT_BYTES = 32 * 1024 * 1024;
/** Mirrors `git_exec.MAX_STDOUT_BYTES_HARD`: the Server clamps every request to this. */
const AWB_GIT_EXEC_MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const PREVIEW_MAX_BYTES = 5 * 1024 * 1024;

/** Mirrors the Server allowlist so a rejected command fails before the round trip. */
const READ_COMMANDS = new Set([
  'cat-file',
  'check-attr',
  'check-ref-format',
  'config',
  'diff',
  'diff-tree',
  'for-each-ref',
  'log',
  'ls-files',
  'merge-base',
  'remote',
  'rev-list',
  'rev-parse',
  'status',
  'symbolic-ref',
]);

const WRITE_COMMANDS = new Set([
  'add',
  'apply',
  'clean',
  'commit',
  'push',
  'reset',
  'restore',
  'rm',
  'switch',
]);

const FORBIDDEN_EXACT = new Set([
  '--ext-diff',
  '--textconv',
  '--filters',
  '--output',
  '--config-env',
  '--exec',
  '--upload-pack',
  '--receive-pack',
]);

const FORBIDDEN_PREFIXES = [
  '--output=',
  '--config-env=',
  '--exec=',
  '--upload-pack=',
  '--receive-pack=',
  '--extcmd=',
];

function runError(args: readonly string[], cwd: string | undefined, message: string): GitRunError {
  return new GitRunError({ args, cwd, exitCode: null, stdout: '', stderr: '', message });
}

function assertAllowedAwbSwitchArgs(args: readonly string[], opts: GitRunOptions): void {
  if (args.length < 3 || args[1] !== '--no-guess') {
    throw runError(args, opts.cwd, 'Kwork Server review only allows git switch --no-guess');
  }
  let rest = args.slice(2);
  if (rest[0] === '-c') {
    if (rest.length !== 2 || !rest[1] || rest[1].startsWith('-')) {
      throw runError(args, opts.cwd, 'Kwork Server review git switch -c requires a branch name');
    }
    return;
  }
  if (rest[0] === '--') rest = rest.slice(1);
  if (rest.length !== 1 || !rest[0] || rest[0].startsWith('-')) {
    throw runError(args, opts.cwd, 'Kwork Server review git switch only accepts a local branch name');
  }
}

export function assertAllowedAwbGitArgs(args: readonly string[], opts: GitRunOptions = {}): void {
  const command = args[0] ?? '';
  if (!READ_COMMANDS.has(command) && !WRITE_COMMANDS.has(command)) {
    throw runError(args, opts.cwd, `Kwork Server review does not allow git ${command || '<empty>'}`);
  }
  if (command === 'config' && args[1] !== '--get' && args[1] !== '--get-all') {
    throw runError(args, opts.cwd, 'Kwork Server review only supports read-only Git config queries');
  }
  if (command === 'symbolic-ref' && args.some((arg) => arg === '-d' || arg === '--delete')) {
    throw runError(args, opts.cwd, 'Kwork Server review does not allow deleting refs');
  }
  if (command === 'switch') {
    assertAllowedAwbSwitchArgs(args, opts);
  }
  for (const arg of args.slice(1)) {
    if (FORBIDDEN_EXACT.has(arg) || FORBIDDEN_PREFIXES.some((prefix) => arg.startsWith(prefix))) {
      throw runError(args, opts.cwd, `Kwork Server review rejected a Git option with external side effects: ${arg}`);
    }
  }
  if (opts.extraEnv && Object.keys(opts.extraEnv).length > 0) {
    throw runError(args, opts.cwd, 'Kwork Server review does not accept custom Git environment variables');
  }
}

function decodeStdin(stdin: string | Buffer | undefined): string | undefined {
  if (stdin === undefined) return undefined;
  return typeof stdin === 'string' ? stdin : stdin.toString('utf8');
}

function settleGitResult(
  args: readonly string[],
  cwd: string,
  opts: GitRunOptions,
  result: Awaited<ReturnType<typeof awbGitExecBatch>>[number],
): { stdout: Buffer; stderr: string; exitCode: number } {
  if (opts.signal?.aborted) {
    throw runError(args, cwd, 'Kwork Server review request was cancelled');
  }
  if (result.timedOut) {
    throw runError(args, cwd, `git ${args[0]} timed out on Kwork Server`);
  }
  const requestedStdoutBytes = opts.maxStdoutBytes ?? DEFAULT_STDOUT_BYTES;
  if (result.truncated) {
    // The Server clamps the requested cap to its own hard ceiling; report what
    // actually applied, not a larger requested value the Server never used.
    const actualLimit = Math.min(requestedStdoutBytes, AWB_GIT_EXEC_MAX_STDOUT_BYTES);
    throw runError(
      args,
      cwd,
      `Kwork Server Git output exceeded the ${actualLimit}-byte review limit`,
    );
  }
  const allowed = new Set(opts.allowedExitCodes ?? [0]);
  if (!allowed.has(result.exitCode)) {
    throw new GitRunError({
      args,
      cwd,
      exitCode: result.exitCode,
      stdout: result.stdout.toString('utf8'),
      stderr: result.stderr,
      message: `git ${args.join(' ')} failed with exit code ${result.exitCode}${
        result.stderr.trim() ? `: ${result.stderr.trim()}` : ''
      }`,
    });
  }
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
}

function createGitBackend(context: AwbReviewContext): GitExecutionBackend {
  type QueuedGit = {
    args: readonly string[];
    opts: GitRunOptions;
    cwd: string;
    resolve: (value: { stdout: Buffer; stderr: string; exitCode: number }) => void;
    reject: (error: Error) => void;
  };
  let queue: QueuedGit[] = [];
  let flushScheduled = false;

  const flush = (): void => {
    flushScheduled = false;
    const batch = queue;
    queue = [];
    if (batch.length === 0) return;
    void (async () => {
      try {
        for (let offset = 0; offset < batch.length; offset += AWB_GIT_EXEC_BATCH_LIMIT) {
          const slice = batch.slice(offset, offset + AWB_GIT_EXEC_BATCH_LIMIT);
          const results = await awbGitExecBatch(
            context.workspace,
            slice.map((item) => ({
              workspace: context.workspace,
              cwd: awbWorkspaceRelPath(context, item.cwd),
              argv: item.args,
              stdin: decodeStdin(item.opts.stdin),
              timeoutMs: item.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
              maxStdoutBytes: item.opts.maxStdoutBytes ?? DEFAULT_STDOUT_BYTES,
            })),
          );
          slice.forEach((item, index) => {
            try {
              item.resolve(settleGitResult(item.args, item.cwd, item.opts, results[index]));
            } catch (error) {
              item.reject(error instanceof Error ? error : new Error(String(error)));
            }
          });
        }
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        for (const item of batch) item.reject(err);
      }
    })();
  };

  const execute = (
    args: readonly string[],
    opts: GitRunOptions,
  ): Promise<{ stdout: Buffer; stderr: string; exitCode: number }> => {
    assertAllowedAwbGitArgs(args, opts);
    const cwd = opts.cwd ?? context.workdirAbs;
    if (opts.signal?.aborted) {
      return Promise.reject(runError(args, cwd, 'Kwork Server review request was cancelled'));
    }
    return new Promise((resolve, reject) => {
      queue.push({ args, opts, cwd, resolve, reject });
      if (!flushScheduled) {
        flushScheduled = true;
        setImmediate(flush);
      }
    });
  };

  return {
    async run(args: readonly string[], opts: GitRunOptions = {}): Promise<GitRunResult> {
      const result = await execute(args, opts);
      return { ...result, stdout: result.stdout.toString('utf8') };
    },
    runBuffer(args: readonly string[], opts: GitRunBufferOptions = {}): Promise<GitRunBufferResult> {
      return execute(args, opts);
    },
  };
}

/** fs RPC scope: paths are workspace-root relative, so drop the worktree prefix. */
function workspaceUri(context: AwbReviewContext): string {
  return `awb://${context.workspace}`;
}

/** Sentinel: a prefix read is complete, stop pulling chunks (not an error). */
const PREFIX_COMPLETE = Symbol('awb-review-prefix-complete');

async function readWorkspaceFile(
  context: AwbReviewContext,
  absPath: string,
  maxBytes: number,
  mode: 'full' | 'prefix' = 'full',
): Promise<Buffer> {
  const rel = awbWorkspaceRelPath(context, absPath);
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    await awbDownloadFile(workspaceUri(context), rel, async (chunk) => {
      if (mode === 'full' && total + chunk.byteLength > maxBytes) {
        throw new Error('Kwork Server review file exceeds the read limit');
      }
      chunks.push(Buffer.from(chunk));
      total += chunk.byteLength;
      // A prefix read only sniffs the head of the file (binary detection,
      // Markdown preview): stop the stream instead of failing on a big file.
      if (mode === 'prefix' && total >= maxBytes) throw PREFIX_COMPLETE;
    });
  } catch (err) {
    if (err !== PREFIX_COMPLETE) throw err;
  }
  const buffer = Buffer.concat(chunks);
  return mode === 'prefix' ? buffer.subarray(0, maxBytes) : buffer;
}

async function statWorkspacePath(
  context: AwbReviewContext,
  absPath: string,
): Promise<{ type: 'file' | 'directory'; size: number; mtimeMs: number }> {
  return awbStat(workspaceUri(context), awbWorkspaceRelPath(context, absPath));
}

function createFileBackend(context: AwbReviewContext): ReviewFileExecutionBackend {
  const absolutePath = (repoRoot: string, gitPath: string) => repoRelativeFsPath(repoRoot, gitPath);
  return {
    async lstat(repoRoot, gitPath) {
      const stat = await statWorkspacePath(context, absolutePath(repoRoot, gitPath));
      // The fs RPC resolves symlinks and rejects anything escaping the
      // workspace, so the contained target is what callers get to see.
      return { size: stat.size, isSymlink: false };
    },
    readFile: (repoRoot, gitPath, maxBytes) =>
      readWorkspaceFile(context, absolutePath(repoRoot, gitPath), maxBytes),
    readPrefix: (repoRoot, gitPath, maxBytes) =>
      readWorkspaceFile(context, absolutePath(repoRoot, gitPath), maxBytes, 'prefix'),
    async exists(absPath) {
      try {
        await statWorkspacePath(context, absPath);
        return true;
      } catch {
        return false;
      }
    },
    async removeUntracked(repoRoot, gitPath) {
      // `git clean` instead of an fs delete: it runs inside the repo on the
      // Server, removes a directory recursively, and never follows a symlink
      // out of the worktree.
      const backend = createGitBackend(context);
      await backend.run(['clean', '-fdq', '--', `:(literal)${gitPath}`], { cwd: repoRoot });
    },
  };
}

export type AwbPreviewReaderDeps = Pick<
  ImagePreviewReaderDeps & MarkdownPreviewReaderDeps,
  'lstat' | 'realpath' | 'stat' | 'readFile'
> &
  Pick<ImagePreviewReaderDeps, 'cache'>;

const previewCaches = new WeakMap<AwbReviewContext, ImagePreviewDataUrlCache>();

/** Server worktree reader used only for image / Markdown rich previews. */
export function createAwbPreviewReaderDeps(scope: ReviewScope): AwbPreviewReaderDeps {
  const context = currentAwbReviewContext();
  if (!context) throw new Error('Kwork Server review execution context is unavailable');
  if (!scope.repoRoot) throw new Error('Kwork Server review repository is unavailable');
  let cache = previewCaches.get(context);
  if (!cache) {
    cache = new ImagePreviewDataUrlCache();
    previewCaches.set(context, cache);
  }
  const statLike = async (filePath: string) => {
    const stat = await statWorkspacePath(context, filePath);
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      isFile: () => stat.type === 'file',
      isDirectory: () => stat.type === 'directory',
      isSymbolicLink: () => false,
    } as unknown as Awaited<ReturnType<ImagePreviewReaderDeps['stat']>>;
  };
  return {
    lstat: statLike,
    // The Server resolves and contains paths on its own side; identity here
    // keeps the controller's node:fs away from a Server POSIX path.
    realpath: async (filePath: string) => filePath,
    stat: statLike,
    readFile: (filePath: string) => readWorkspaceFile(context, filePath, PREVIEW_MAX_BYTES),
    cache,
  };
}

async function readWorkspaceRoot(workspace: string): Promise<string> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{ path?: string }>('workspace_get', { name: workspace });
  const root = typeof res?.path === 'string' ? res.path.trim() : '';
  if (!root || !path.posix.isAbsolute(root)) {
    throw new Error('Kwork Server did not return a workspace path');
  }
  return path.posix.normalize(root);
}

export async function buildAwbReviewContext(row: SessionReviewRow): Promise<AwbReviewContext> {
  const scope = awbWorkdirScope(row.workingDir);
  const rootAbs = await readWorkspaceRoot(scope.workspace);
  return {
    workspace: scope.workspace,
    relBase: scope.rel,
    rootAbs,
    workdirAbs: scope.rel ? path.posix.join(rootAbs, scope.rel) : rootAbs,
  };
}

/** Run one complete review request against the session's Kwork Server workspace. */
export async function withAwbReviewExecution<T>(row: SessionReviewRow, task: () => Promise<T>): Promise<T> {
  const context = await buildAwbReviewContext(row);
  return withSessionReviewRowSnapshot(row, () =>
    withAwbReviewContext(context, () =>
      withGitExecutionBackend(createGitBackend(context), () =>
        withReviewFileExecutionBackend(createFileBackend(context), task))),
  );
}

export const __awbReviewBackendTesting = {
  createGitBackend,
  createFileBackend,
};
