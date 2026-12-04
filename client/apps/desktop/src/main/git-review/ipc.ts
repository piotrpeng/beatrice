/**
 * git-review IPC handlers.
 *
 * M1 exposes read-only status/diff data. Future write operations must enter
 * gitRepoWriteQueue before mutating index/HEAD/refs.
 */
// Modified by the Kwork project.

import { promises as fs } from 'node:fs';

import { BrowserWindow, ipcMain, shell } from 'electron';

import type { AgentKind } from '@cindy/maker-core';

import { isProjectDraftRightSidebarSessionId } from '../../shared/rightSidebarDraftSession.js';

import { requireNonNegativeInt, requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue.js';
import { isSafeBranchBaseRef, readBranchDiff, readBranchFileDiff } from './branchReader.js';
import { commitStagedChanges, GitReviewCommitError } from './commitOps.js';
import { suggestCommitMessage } from './commitMessageSuggest.js';
import { listBranchCommits, readCommitDiff, readCommitFileDiff } from './commitReader.js';
import { readCappedFileDiff, readDiffs } from './diffReader.js';
import { RepoContainedPathError, resolveRepoContainedRealPath } from './fsPathGuard.js';
import { isSafeGitObjectOid, isSafeGitPath, normalizeGitDiffIndexOid } from './gitPath.js';
import { readImagePreview } from './imageReader.js';
import { readMarkdownPreview } from './markdownReader.js';
import { GitReviewPushError, pushBranch } from './pushOps.js';
import { GitReviewSwitchError, listLocalBranches, switchBranch } from './switchOps.js';
import { clampGitGraphWindow, readGitGraph, REVIEW_GIT_GRAPH_PAGE_SIZE } from './graphReader.js';
import { resolveReviewScope } from './scopeResolver.js';
import { createAwbPreviewReaderDeps } from './awbReviewBackend.js';
import { createSshPreviewReaderDeps, withSessionReviewExecution } from './sshReviewBackend.js';
import { readStatus } from './statusReader.js';
import { applyFileBatch, applyHunkSelection, GitReviewStageError } from './stageOps.js';
import type {
  FileDiff,
  GitReviewDeps,
  ReviewCommitDiffData,
  ReviewCommitListData,
  ReviewCommitResult,
  ReviewBranchDiffData,
  ReviewData,
  ReviewDiffReadOptions,
  ReviewDirtySummary,
  ReviewFileDiffData,
  ReviewFileDiffRequest,
  ReviewGitGraphData,
  ReviewFileTarget,
  ReviewImagePreviewData,
  ReviewImagePreviewRequest,
  ReviewMarkdownPreviewData,
  ReviewMarkdownPreviewRequest,
  ReviewLocalBranchListData,
  ReviewPushConfirmForce,
  ReviewPushResult,
  ReviewScope,
  ReviewStageAction,
  ReviewStageOperationResult,
  ReviewStatus,
  ReviewSwitchResult,
} from './types.js';

export const GIT_REVIEW_INVOKE = {
  GET: 'git-review:get',
  SUMMARY: 'git-review:summary',
  COMMITS: 'git-review:commits',
  COMMIT_DIFF: 'git-review:commit-diff',
  BRANCH_DIFF: 'git-review:branch-diff',
  FILE_DIFF: 'git-review:file-diff',
  IMAGE_PREVIEW: 'git-review:image-preview',
  MARKDOWN_PREVIEW: 'git-review:markdown-preview',
  OPEN_FILE: 'git-review:open-file',
  STAGE_FILE: 'git-review:stage-file',
  UNSTAGE_FILE: 'git-review:unstage-file',
  DISCARD_FILE: 'git-review:discard-file',
  STAGE_HUNK: 'git-review:stage-hunk',
  UNSTAGE_HUNK: 'git-review:unstage-hunk',
  DISCARD_HUNK: 'git-review:discard-hunk',
  STAGE_ALL: 'git-review:stage-all',
  UNSTAGE_ALL: 'git-review:unstage-all',
  DISCARD_ALL: 'git-review:discard-all',
  COMMIT: 'git-review:commit',
  SUGGEST_COMMIT_MESSAGE: 'git-review:suggest-commit-message',
  PUSH: 'git-review:push',
  LOCAL_BRANCHES: 'git-review:local-branches',
  SWITCH: 'git-review:switch',
  GRAPH: 'git-review:graph',
} as const;

export function buildDirtySummary(sessionId: string, scope: ReviewScope, status: ReviewStatus | null): ReviewDirtySummary {
  if (!status) {
    return {
      sessionId,
      disabledReason: scope.disabledReason,
      disabledMessage: scope.disabledMessage,
      totalFiles: 0,
      stagedFiles: 0,
      unstagedFiles: 0,
      untrackedFiles: 0,
      unmergedFiles: 0,
      dirty: false,
    };
  }
  return {
    sessionId,
    disabledReason: scope.disabledReason,
    disabledMessage: scope.disabledMessage,
    totalFiles: status.files.length,
    stagedFiles: status.stagedCount,
    unstagedFiles: status.unstagedCount,
    untrackedFiles: status.untrackedCount,
    unmergedFiles: status.unmergedCount,
    dirty: status.dirty,
  };
}

const defaultGitReviewDeps: GitReviewDeps = {
  resolveScope: resolveReviewScope,
  readStatus,
  readDiffs,
};

type GitReviewIpcOptions = Pick<GitReviewDeps, 'isSessionRunning'>;

function isGitReviewDeps(value: unknown): value is GitReviewDeps {
  return Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as GitReviewDeps).resolveScope === 'function' &&
    typeof (value as GitReviewDeps).readStatus === 'function' &&
    typeof (value as GitReviewDeps).readDiffs === 'function';
}

function isResolveScopeDeps(value: unknown): value is Pick<GitReviewDeps, 'resolveScope'> {
  return Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as Pick<GitReviewDeps, 'resolveScope'>).resolveScope === 'function';
}

export async function readReviewData(
  sessionId: string,
  optionsOrDeps: ReviewDiffReadOptions | GitReviewDeps = {},
  maybeDeps?: GitReviewDeps,
): Promise<ReviewData> {
  const deps = isGitReviewDeps(optionsOrDeps) ? optionsOrDeps : maybeDeps ?? defaultGitReviewDeps;
  const options = isGitReviewDeps(optionsOrDeps) ? {} : optionsOrDeps;
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    return {
      scope,
      status: null,
      diffs: { staged: [], unstaged: [], capped: { staged: null, unstaged: null } },
      summary: buildDirtySummary(sessionId, scope, null),
    };
  }
  const status = await deps.readStatus(scope);
  const diffs = await deps.readDiffs(status.scope, status, options);
  return {
    scope: status.scope,
    status,
    diffs,
    summary: buildDirtySummary(sessionId, status.scope, status),
  };
}

export async function readReviewSummary(sessionId: string, deps: Pick<GitReviewDeps, 'resolveScope' | 'readStatus'> = {
  resolveScope: resolveReviewScope,
  readStatus,
}): Promise<ReviewDirtySummary> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) return buildDirtySummary(sessionId, scope, null);
  const status = await deps.readStatus(scope);
  return buildDirtySummary(sessionId, status.scope, status);
}

export async function readReviewCommits(sessionId: string, baseRef: string | null, deps: Pick<GitReviewDeps, 'resolveScope'> = {
  resolveScope: resolveReviewScope,
}): Promise<ReviewCommitListData> {
  const scope = await deps.resolveScope(sessionId);
  return listBranchCommits(scope, baseRef);
}

export async function readReviewCommitDiff(
  sessionId: string,
  oid: string,
  optionsOrDeps: ReviewDiffReadOptions | Pick<GitReviewDeps, 'resolveScope'> = {},
  maybeDeps?: Pick<GitReviewDeps, 'resolveScope'>,
): Promise<ReviewCommitDiffData> {
  const deps = isResolveScopeDeps(optionsOrDeps) ? optionsOrDeps : maybeDeps ?? { resolveScope: resolveReviewScope };
  const options = isResolveScopeDeps(optionsOrDeps) ? {} : optionsOrDeps;
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) return { scope, commitOid: oid, diffs: [], capped: null };
  const { commitOid, diffs, capped } = await readCommitDiff(scope, oid, options);
  return { scope, commitOid, diffs, capped };
}

export async function readReviewBranchDiff(
  sessionId: string,
  baseRef: string | null,
  optionsOrDeps: ReviewDiffReadOptions | Pick<GitReviewDeps, 'resolveScope'> = {},
  maybeDeps?: Pick<GitReviewDeps, 'resolveScope'>,
): Promise<ReviewBranchDiffData> {
  const deps = isResolveScopeDeps(optionsOrDeps) ? optionsOrDeps : maybeDeps ?? { resolveScope: resolveReviewScope };
  const options = isResolveScopeDeps(optionsOrDeps) ? {} : optionsOrDeps;
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    return {
      scope,
      baseRef: null,
      baseOid: null,
      headOid: null,
      mergeBaseOid: null,
      candidates: [],
      diffs: [],
      capped: null,
      warning: null,
    };
  }
  return readBranchDiff(scope, baseRef, options);
}

export async function readReviewFileDiff(
  sessionId: string,
  request: ReviewFileDiffRequest,
  deps: GitReviewDeps = { resolveScope: resolveReviewScope, readStatus, readDiffs },
): Promise<ReviewFileDiffData> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) return { scope, diff: null };
  if (request.source === 'staged' || request.source === 'unstaged') {
    const status = await deps.readStatus(scope);
    const diff = await readCappedFileDiff(status.scope, status, request.source, {
      path: request.path,
      oldPath: request.oldPath ?? null,
    }, request);
    return { scope: status.scope, diff };
  }
  if (request.source === 'commit') {
    if (!request.commitOid) throwIpcError('INVALID_PARAMS', 'commitOid is required for commit file diff');
    const { diff } = await readCommitFileDiff(scope, request.commitOid, {
      path: request.path,
      oldPath: request.oldPath ?? null,
    }, request);
    return { scope, diff };
  }
  if (request.source === 'branch') {
    const diff = await readBranchFileDiff(scope, request.branchBaseRef ?? null, {
      path: request.path,
      oldPath: request.oldPath ?? null,
    }, request);
    return { scope, diff };
  }
  throwIpcError('INVALID_PARAMS', 'source must be staged, unstaged, commit, or branch');
}

export async function openReviewFile(
  sessionId: string,
  gitPath: string,
  deps: Pick<GitReviewDeps, 'resolveScope'> = { resolveScope: resolveReviewScope },
  openPath: (filePath: string) => Promise<string> = shell.openPath,
): Promise<void> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    throwIpcError('PRECONDITION_FAILED', 'No git repository is available for this session');
  }
  if (scope.source === 'remote') {
    throwIpcError('PRECONDITION_FAILED', 'Opening files is unavailable for SSH workspace review');
  }
  let targetReal: string;
  try {
    targetReal = (await resolveRepoContainedRealPath(scope.repoRoot, gitPath)).targetReal;
  } catch (err) {
    if (err instanceof RepoContainedPathError) throwIpcError('PRECONDITION_FAILED', err.message);
    throw err;
  }
  const stat = await fs.stat(targetReal);
  if (!stat.isFile()) {
    throwIpcError('PRECONDITION_FAILED', 'Path is not a file');
  }
  const errMsg = await openPath(targetReal);
  if (errMsg) throwIpcError('INTERNAL', errMsg);
}

/** Rich-preview file reader for the backend that serves this scope. */
function remotePreviewReaderDeps(scope: ReviewScope) {
  if (scope.source !== 'remote') return {};
  return scope.remoteKind === 'awb'
    ? createAwbPreviewReaderDeps(scope)
    : createSshPreviewReaderDeps(scope);
}

export async function readReviewImagePreview(
  sessionId: string,
  request: ReviewImagePreviewRequest,
  deps: Pick<GitReviewDeps, 'resolveScope'> = { resolveScope: resolveReviewScope },
): Promise<ReviewImagePreviewData> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    throwIpcError('PRECONDITION_FAILED', scope.disabledMessage ?? 'git review is unavailable');
  }
  return readImagePreview(scope, request, remotePreviewReaderDeps(scope));
}

export async function readReviewMarkdownPreview(
  sessionId: string,
  request: ReviewMarkdownPreviewRequest,
  deps: Pick<GitReviewDeps, 'resolveScope'> = { resolveScope: resolveReviewScope },
): Promise<ReviewMarkdownPreviewData> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    throwIpcError('PRECONDITION_FAILED', scope.disabledMessage ?? 'git review is unavailable');
  }
  const preview = await readMarkdownPreview(scope, request, remotePreviewReaderDeps(scope));
  // Repository Markdown is rendered with privileged links disabled in the
  // renderer. Clearing a controlled-side baseDir is an additional boundary:
  // future renderer changes cannot reinterpret an SSH path as a controller
  // local file origin.
  return scope.source === 'remote' ? { ...preview, baseDir: null } : preview;
}

async function runQueuedWrite<T>(
  sessionId: string,
  deps: GitReviewDeps,
  task: () => Promise<T>,
): Promise<T> {
  await assertSessionWriteAllowed(sessionId, deps);
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    throwIpcError('PRECONDITION_FAILED', scope.disabledMessage ?? 'git review is unavailable');
  }
  if (scope.source === 'remote' && scope.remoteKind !== 'awb') {
    throwIpcError('PRECONDITION_FAILED', 'SSH workspace review is view-only');
  }
  return enqueueGitRepoWrite(scope.repoRoot, async () => {
    await assertSessionWriteAllowed(sessionId, deps);
    return task();
  });
}

async function assertSessionWriteAllowed(sessionId: string, deps: GitReviewDeps): Promise<void> {
  if (await deps.isSessionRunning?.(sessionId)) {
    throwIpcError('SESSION_RUNNING', 'agent is running; git write operations are temporarily unavailable');
  }
}

function mapWriteError(err: unknown): never {
  if (err instanceof GitReviewStageError || err instanceof GitReviewCommitError || err instanceof GitReviewPushError || err instanceof GitReviewSwitchError) {
    const message = messageWithDetails(err.message, err.stderr);
    if (err instanceof GitReviewStageError && err.kind === 'stale') {
      throwIpcError('STALE_DIFF', message);
    }
    if (err instanceof GitReviewPushError && err.kind === 'lease-expired') {
      throwIpcError('PUSH_LEASE_EXPIRED', message);
    }
    if (err instanceof GitReviewPushError && err.kind === 'no-remote') {
      throwIpcError('PUSH_NO_REMOTE', message);
    }
    throwIpcError('PRECONDITION_FAILED', message);
  }
  if (isForwardableReviewIpcError(err)) throw err;
  throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
}

function isForwardableReviewIpcError(err: unknown): err is Error {
  return err instanceof Error && /\[(INVALID_PARAMS|PRECONDITION_FAILED|STALE_DIFF|PUSH_LEASE_EXPIRED|PUSH_NO_REMOTE|SESSION_RUNNING|SSH_[A-Z_]+)\]/.test(err.message);
}

function rethrowReviewIpcError(err: unknown): never {
  if (isForwardableReviewIpcError(err)) throw err;
  throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
}

function messageWithDetails(message: string, stderr?: string): string {
  const detail = stderr?.trim();
  if (!detail) return message;
  const trimmedMessage = message.trim();
  if (trimmedMessage.includes(detail) || detail.includes(trimmedMessage)) return message;
  return `${message}\n${detail}`;
}

export async function runReviewFileStageOperation(
  sessionId: string,
  action: ReviewStageAction,
  targets: ReviewFileTarget[],
  deps: GitReviewDeps = { resolveScope: resolveReviewScope, readStatus, readDiffs },
): Promise<ReviewStageOperationResult> {
  if (targets.length === 0) throwIpcError('INVALID_PARAMS', 'targets are required');
  try {
    return await runQueuedWrite(sessionId, deps, async () => {
      const scope = await deps.resolveScope(sessionId);
      const status = await deps.readStatus(scope);
      const operation = await applyFileBatch(status.scope, status, action, targets);
      const data = await readReviewData(sessionId, deps);
      return { data, operation };
    });
  } catch (err) {
    mapWriteError(err);
  }
}

export async function runReviewHunkStageOperation(
  sessionId: string,
  action: ReviewStageAction,
  diff: FileDiff,
  hunkIndex: number,
  options: ReviewDiffReadOptions = {},
  deps: GitReviewDeps = { resolveScope: resolveReviewScope, readStatus, readDiffs },
): Promise<ReviewStageOperationResult> {
  try {
    return await runQueuedWrite(sessionId, deps, async () => {
      const scope = await deps.resolveScope(sessionId);
      const status = await deps.readStatus(scope);
      const hunk = diff.hunks.find((item) => item.index === hunkIndex);
      if (!hunk) throwIpcError('INVALID_PARAMS', 'hunk not found');
      await applyHunkSelection(status.scope, status, action, diff, {
        lines: [{ hunkIndex, lineIndices: hunk.selectableLines }],
      }, options);
      const data = await readReviewData(sessionId, deps);
      return {
        data,
        operation: {
          action,
          succeeded: [diff.path],
          failed: [],
          partial: false,
        },
      };
    });
  } catch (err) {
    mapWriteError(err);
  }
}

export async function runReviewCommit(
  sessionId: string,
  message: string,
  includeUnstaged = false,
  deps: GitReviewDeps = { resolveScope: resolveReviewScope, readStatus, readDiffs },
): Promise<ReviewCommitResult> {
  try {
    return await runQueuedWrite(sessionId, deps, async () => {
      const scope = await deps.resolveScope(sessionId);
      const status = await deps.readStatus(scope);
      const commit = await commitStagedChanges(status.scope, status, message, { includeUnstaged });
      const data = await readReviewData(sessionId, deps);
      return { data, ...commit };
    });
  } catch (err) {
    mapWriteError(err);
  }
}

export async function runReviewPush(
  sessionId: string,
  confirmForce?: ReviewPushConfirmForce,
  deps: GitReviewDeps = { resolveScope: resolveReviewScope, readStatus, readDiffs },
  confirmProtected = false,
): Promise<ReviewPushResult> {
  try {
    return await runQueuedWrite(sessionId, deps, async () => {
      const scope = await deps.resolveScope(sessionId);
      const status = await deps.readStatus(scope);
      const push = await pushBranch(status.scope, status, confirmForce, confirmProtected);
      // Nothing changed until the user confirms; skip the full review re-read.
      if (push.kind === 'needs-force' || push.kind === 'needs-confirm') return push;
      const data = await readReviewData(sessionId, deps);
      return { data, ...push, aheadBehind: data.scope.aheadBehind };
    });
  } catch (err) {
    mapWriteError(err);
  }
}

/**
 * Suggest a commit message for the staged change set. Read-only: it never
 * touches index/HEAD, so it stays outside the write queue and is allowed while
 * the agent is running.
 */
export async function runReviewCommitMessageSuggestion(
  sessionId: string,
  includeUnstaged: boolean,
  deps: Pick<GitReviewDeps, 'resolveScope'> = { resolveScope: resolveReviewScope },
  draftAgentKind: AgentKind | null = null,
): Promise<{ message: string | null }> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    throwIpcError('PRECONDITION_FAILED', scope.disabledMessage ?? 'git review is unavailable');
  }
  const [{ getResolvedMainLocale }, { readSessionAgentKind }] = await Promise.all([
    import('../i18n.js'),
    import('./sessionAgentKind.js'),
  ]);
  const message = await suggestCommitMessage({
    sessionId,
    scope,
    agentKind: draftAgentKind ?? await readSessionAgentKind(sessionId),
    includeUnstaged,
    language: getResolvedMainLocale(),
  });
  return { message };
}

/**
 * 新会话还没发消息时没有会话行，引擎只能由渲染端报输入框当前的选择；
 * 真实会话一律以会话行为准，传了也不认。
 */
export function parseDraftAgentKind(sessionId: string, value: unknown): AgentKind | null {
  if (value === undefined || !isProjectDraftRightSidebarSessionId(sessionId)) return null;
  if (value !== 'claude-code' && value !== 'codex' && value !== 'pi') {
    throwIpcError('INVALID_PARAMS', 'draftAgentKind is invalid');
  }
  return value;
}

export function parseSessionId(payload: unknown): string {
  const obj = requireObject(payload);
  return requireString(obj.sessionId, 'sessionId');
}

function readOptionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throwIpcError('INVALID_PARAMS', `${key} must be a boolean`);
  return value;
}

function readDiffOptions(obj: Record<string, unknown>): ReviewDiffReadOptions {
  return { ignoreWhitespace: readOptionalBoolean(obj, 'ignoreWhitespace') === true };
}

export function parseReviewDataPayload(payload: unknown): { sessionId: string; options: ReviewDiffReadOptions } {
  const obj = requireObject(payload);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    options: readDiffOptions(obj),
  };
}

export function parseCommitDiffPayload(payload: unknown): { sessionId: string; oid: string; options: ReviewDiffReadOptions } {
  const obj = requireObject(payload);
  const oid = requireString(obj.oid, 'oid');
  if (!isSafeGitObjectOid(oid)) throwIpcError('INVALID_PARAMS', 'oid must be a commit hash');
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    oid,
    options: readDiffOptions(obj),
  };
}

export function parseGraphPayload(payload: unknown): { sessionId: string; skip: number; maxCount: number } {
  const obj = requireObject(payload);
  const skip = obj.skip === undefined ? 0 : requireNonNegativeInt(obj.skip, 'skip');
  const maxCount = obj.maxCount === undefined
    ? REVIEW_GIT_GRAPH_PAGE_SIZE
    : requireNonNegativeInt(obj.maxCount, 'maxCount');
  const window = clampGitGraphWindow(skip, maxCount);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    skip: window.skip,
    maxCount: window.maxCount,
  };
}

export async function readReviewGitGraph(
  sessionId: string,
  skip = 0,
  maxCount = REVIEW_GIT_GRAPH_PAGE_SIZE,
  deps: Pick<GitReviewDeps, 'resolveScope'> = { resolveScope: resolveReviewScope },
): Promise<ReviewGitGraphData> {
  const scope = await deps.resolveScope(sessionId);
  return readGitGraph(scope, skip, maxCount);
}

export function parseCommitsPayload(payload: unknown): { sessionId: string; baseRef: string | null } {
  const obj = requireObject(payload);
  const rawBaseRef = typeof obj.baseRef === 'string' && obj.baseRef.trim() ? obj.baseRef.trim() : null;
  if (rawBaseRef && !isSafeBranchBaseRef(rawBaseRef)) {
    throwIpcError('INVALID_PARAMS', 'baseRef is invalid');
  }
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    baseRef: rawBaseRef,
  };
}

export function parseBranchDiffPayload(payload: unknown): { sessionId: string; baseRef: string | null; options: ReviewDiffReadOptions } {
  const obj = requireObject(payload);
  const rawBaseRef = typeof obj.baseRef === 'string' && obj.baseRef.trim() ? obj.baseRef.trim() : null;
  if (rawBaseRef && !isSafeBranchBaseRef(rawBaseRef)) {
    throwIpcError('INVALID_PARAMS', 'baseRef is invalid');
  }
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    baseRef: rawBaseRef,
    options: readDiffOptions(obj),
  };
}

export function parseFileDiffPayload(payload: unknown): { sessionId: string; request: ReviewFileDiffRequest } {
  const obj = requireObject(payload);
  const source = obj.source === 'staged' || obj.source === 'unstaged' || obj.source === 'commit' || obj.source === 'branch'
    ? obj.source
    : throwIpcError('INVALID_PARAMS', 'source must be staged, unstaged, commit, or branch');
  const commitOid = typeof obj.commitOid === 'string' && obj.commitOid ? obj.commitOid : null;
  const branchBaseRef = typeof obj.branchBaseRef === 'string' && obj.branchBaseRef.trim() ? obj.branchBaseRef.trim() : null;
  if (source === 'commit') {
    if (!commitOid) throwIpcError('INVALID_PARAMS', 'commitOid is required for commit file diff');
    if (!isSafeGitObjectOid(commitOid)) throwIpcError('INVALID_PARAMS', 'commitOid must be a commit hash');
  }
  if (source === 'branch' && branchBaseRef && !isSafeBranchBaseRef(branchBaseRef)) {
    throwIpcError('INVALID_PARAMS', 'branchBaseRef is invalid');
  }
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    request: {
      source,
      path: requireSafeGitPath(obj.path, 'path'),
      oldPath: readOptionalSafeGitPath(obj.oldPath, 'oldPath'),
      commitOid,
      branchBaseRef,
      ...readDiffOptions(obj),
    },
  };
}

export function parseOpenFilePayload(payload: unknown): { sessionId: string; path: string } {
  const obj = requireObject(payload);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    path: requireSafeGitPath(obj.path, 'path'),
  };
}

function parsePreviewDiffPayload(value: unknown): FileDiff {
  const diff = requireObject(value, 'diff') as unknown as FileDiff;
  if (diff.source !== 'staged' && diff.source !== 'unstaged' && diff.source !== 'commit' && diff.source !== 'branch') {
    throwIpcError('INVALID_PARAMS', 'diff.source must be staged, unstaged, commit, or branch');
  }
  if (typeof diff.id !== 'string' || !diff.id) throwIpcError('INVALID_PARAMS', 'diff.id is required');
  const pathValue = requireSafeGitPath(diff.path, 'diff.path');
  const oldPath = readOptionalSafeGitPath(diff.oldPath, 'diff.oldPath');
  const rawIndex = diff.index && typeof diff.index === 'object'
    ? diff.index as { oldOid?: unknown; newOid?: unknown }
    : {};
  return {
    ...diff,
    path: pathValue,
    oldPath,
    index: {
      oldOid: normalizeGitDiffIndexOid(rawIndex.oldOid),
      newOid: normalizeGitDiffIndexOid(rawIndex.newOid),
    },
  };
}

function parseWritableDiffPayload(value: unknown): FileDiff {
  const diff = parsePreviewDiffPayload(value);
  if (diff.source !== 'staged' && diff.source !== 'unstaged') {
    throwIpcError('INVALID_PARAMS', 'diff.source must be staged or unstaged');
  }
  return diff;
}

export function parseImagePreviewPayload(payload: unknown): { sessionId: string; request: ReviewImagePreviewRequest } {
  const obj = requireObject(payload);
  const diff = parsePreviewDiffPayload(obj.diff);
  const commitOid = typeof obj.commitOid === 'string' && obj.commitOid ? obj.commitOid : null;
  const branchBaseRef = typeof obj.branchBaseRef === 'string' && obj.branchBaseRef.trim() ? obj.branchBaseRef.trim() : null;
  if (commitOid && !isSafeGitObjectOid(commitOid)) throwIpcError('INVALID_PARAMS', 'commitOid must be a commit hash');
  if (diff.source === 'commit' && !commitOid) throwIpcError('INVALID_PARAMS', 'commitOid is required for commit image preview');
  if (diff.source === 'branch') {
    if (!branchBaseRef) throwIpcError('INVALID_PARAMS', 'branchBaseRef is required for branch image preview');
    if (!isSafeBranchBaseRef(branchBaseRef)) throwIpcError('INVALID_PARAMS', 'branchBaseRef is invalid');
  }
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    request: {
      diff,
      commitOid,
      branchBaseRef,
    },
  };
}

export function parseMarkdownPreviewPayload(payload: unknown): { sessionId: string; request: ReviewMarkdownPreviewRequest } {
  const obj = requireObject(payload);
  const diff = parsePreviewDiffPayload(obj.diff);
  const commitOid = typeof obj.commitOid === 'string' && obj.commitOid ? obj.commitOid : null;
  const branchBaseRef = typeof obj.branchBaseRef === 'string' && obj.branchBaseRef.trim() ? obj.branchBaseRef.trim() : null;
  if (commitOid && !isSafeGitObjectOid(commitOid)) throwIpcError('INVALID_PARAMS', 'commitOid must be a commit hash');
  if (diff.source === 'commit' && !commitOid) throwIpcError('INVALID_PARAMS', 'commitOid is required for markdown preview');
  if (diff.source === 'branch') {
    if (!branchBaseRef) throwIpcError('INVALID_PARAMS', 'branchBaseRef is required for markdown preview');
    if (!isSafeBranchBaseRef(branchBaseRef)) throwIpcError('INVALID_PARAMS', 'branchBaseRef is invalid');
  }
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    request: {
      diff,
      commitOid,
      branchBaseRef,
    },
  };
}

function requireSafeGitPath(value: unknown, name: string): string {
  const gitPath = requireString(value, name);
  if (!isSafeGitPath(gitPath)) throwIpcError('INVALID_PARAMS', `${name} is invalid`);
  return gitPath;
}

function readOptionalSafeGitPath(value: unknown, name: string): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', `${name} must be a string`);
  if (!isSafeGitPath(value)) throwIpcError('INVALID_PARAMS', `${name} is invalid`);
  return value;
}

export function parseTarget(value: unknown): ReviewFileTarget {
  const obj = requireObject(value, 'target');
  const source = obj.source === 'staged' || obj.source === 'unstaged'
    ? obj.source
    : throwIpcError('INVALID_PARAMS', 'target.source must be staged or unstaged');
  return {
    path: requireSafeGitPath(obj.path, 'target.path'),
    oldPath: readOptionalSafeGitPath(obj.oldPath, 'target.oldPath'),
    source,
  };
}

function parseTargets(payload: unknown): { sessionId: string; targets: ReviewFileTarget[] } {
  const obj = requireObject(payload);
  const rawTargets = obj.targets;
  if (!Array.isArray(rawTargets)) throwIpcError('INVALID_PARAMS', 'targets must be an array');
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    targets: rawTargets.map(parseTarget),
  };
}

export function parseHunkPayload(payload: unknown): { sessionId: string; diff: FileDiff; hunkIndex: number; options: ReviewDiffReadOptions } {
  const obj = requireObject(payload);
  const diff = parseWritableDiffPayload(obj.diff);
  if (typeof obj.hunkIndex !== 'number' || !Number.isInteger(obj.hunkIndex) || obj.hunkIndex < 0) {
    throwIpcError('INVALID_PARAMS', 'hunkIndex must be a non-negative integer');
  }
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    diff,
    hunkIndex: obj.hunkIndex,
    options: readDiffOptions(obj),
  };
}

function parseCommitPayload(payload: unknown): { sessionId: string; message: string; includeUnstaged: boolean } {
  const obj = requireObject(payload);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    message: requireString(obj.message, 'message'),
    includeUnstaged: obj.includeUnstaged === true,
  };
}

function parseSwitchPayload(payload: unknown): {
  sessionId: string;
  branchName: string;
  create: boolean;
  confirmLeaveManaged: boolean;
} {
  const obj = requireObject(payload);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    branchName: requireString(obj.branchName, 'branchName'),
    create: obj.create === true,
    confirmLeaveManaged: obj.confirmLeaveManaged === true,
  };
}

async function managedWorktreeBranchForSession(sessionId: string): Promise<string | null> {
  try {
    const { get } = await import('../worktree/worktreeStore.js');
    return get(sessionId)?.branch?.trim() || null;
  } catch {
    return null;
  }
}

function broadcastWorktreeChanged(sessionId: string): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('worktree:changed', { sessionId });
  }
}

async function persistManagedWorktreeBranch(sessionId: string, branchName: string): Promise<void> {
  try {
    const store = await import('../worktree/worktreeStore.js');
    const meta = store.get(sessionId);
    if (!meta || meta.branch === branchName) return;
    await store.set(sessionId, { ...meta, branch: branchName });
    broadcastWorktreeChanged(sessionId);
  } catch {
    // Tests and hosts without electron-store still switch HEAD; recycle metadata
    // is best-effort.
  }
}

export async function readReviewStatusSnapshot(
  sessionId: string,
  deps: GitReviewDeps = { resolveScope: resolveReviewScope, readStatus, readDiffs },
): Promise<ReviewData> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    return {
      scope,
      status: null,
      diffs: { staged: [], unstaged: [], capped: { staged: null, unstaged: null } },
      summary: buildDirtySummary(sessionId, scope, null),
    };
  }
  const status = await deps.readStatus(scope);
  return {
    scope: status.scope,
    status,
    diffs: { staged: [], unstaged: [], capped: { staged: null, unstaged: null } },
    summary: buildDirtySummary(sessionId, status.scope, status),
  };
}

export async function readReviewLocalBranches(
  sessionId: string,
  deps: Pick<GitReviewDeps, 'resolveScope'> = { resolveScope: resolveReviewScope },
): Promise<ReviewLocalBranchListData> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    return {
      scope,
      currentBranch: scope.branch,
      isDetached: scope.isDetached,
      dirtyFileCount: 0,
      managedWorktreeBranch: await managedWorktreeBranchForSession(sessionId),
      branches: [],
    };
  }
  return {
    scope,
    currentBranch: scope.branch,
    isDetached: scope.isDetached,
    dirtyFileCount: 0,
    managedWorktreeBranch: await managedWorktreeBranchForSession(sessionId),
    branches: await listLocalBranches(scope, scope.branch),
  };
}

export async function runReviewSwitch(
  sessionId: string,
  branchName: string,
  create = false,
  confirmLeaveManaged = false,
  deps: GitReviewDeps = { resolveScope: resolveReviewScope, readStatus, readDiffs },
): Promise<ReviewSwitchResult> {
  try {
    return await runQueuedWrite(sessionId, deps, async () => {
      const scope = await deps.resolveScope(sessionId);
      const status = await deps.readStatus(scope);
      const managedBranch = await managedWorktreeBranchForSession(sessionId);
      const leavingManaged = Boolean(
        managedBranch
        && status.scope.branch === managedBranch
        && branchName !== managedBranch,
      );
      // managedBranch 一起判:leavingManaged 本就蕴含它非空,写出来才能让类型收窄。
      if (managedBranch && leavingManaged && !confirmLeaveManaged) {
        const data = await readReviewStatusSnapshot(sessionId, deps);
        return {
          kind: 'needs-leave-managed' as const,
          data,
          branchName,
          create,
          managedBranch,
        };
      }
      const outcome = await switchBranch(status.scope, status, branchName, { create });
      if (outcome.kind === 'needs-commit') {
        const data = await readReviewStatusSnapshot(sessionId, deps);
        return { data, ...outcome };
      }
      if (managedBranch) {
        await persistManagedWorktreeBranch(sessionId, outcome.branchName);
      }
      const data = await readReviewStatusSnapshot(sessionId, deps);
      return {
        kind: outcome.kind,
        data,
        branchName: outcome.branchName,
      };
    });
  } catch (err) {
    mapWriteError(err);
  }
}

function parsePushPayload(payload: unknown): {
  sessionId: string;
  confirmForce?: ReviewPushConfirmForce;
  confirmProtected: boolean;
} {
  const obj = requireObject(payload);
  let confirmForce: ReviewPushConfirmForce | undefined;
  if (obj.confirmForce !== undefined) {
    const rawConfirm = requireObject(obj.confirmForce, 'confirmForce');
    confirmForce = {
      remoteRef: requireString(rawConfirm.remoteRef, 'confirmForce.remoteRef'),
      expectedOid: requireString(rawConfirm.expectedOid, 'confirmForce.expectedOid'),
    };
  }
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    confirmForce,
    confirmProtected: readOptionalBoolean(obj, 'confirmProtected') === true,
  };
}

export function registerGitReviewIpc(options: GitReviewIpcOptions = {}): void {
  const writeDeps: GitReviewDeps = {
    ...defaultGitReviewDeps,
    isSessionRunning: options.isSessionRunning,
  };

  ipcMain.handle(GIT_REVIEW_INVOKE.GET, async (_event, payload: unknown) => {
    try {
      const { sessionId, options } = parseReviewDataPayload(payload);
      return await withSessionReviewExecution(sessionId, () => readReviewData(sessionId, options));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.SUMMARY, async (_event, payload: unknown) => {
    try {
      const sessionId = parseSessionId(payload);
      return await withSessionReviewExecution(sessionId, () => readReviewSummary(sessionId));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.COMMITS, async (_event, payload: unknown) => {
    try {
      const { sessionId, baseRef } = parseCommitsPayload(payload);
      return await withSessionReviewExecution(sessionId, () => readReviewCommits(sessionId, baseRef));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.COMMIT_DIFF, async (_event, payload: unknown) => {
    try {
      const { sessionId, oid, options } = parseCommitDiffPayload(payload);
      return await withSessionReviewExecution(sessionId, () => readReviewCommitDiff(sessionId, oid, options));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.BRANCH_DIFF, async (_event, payload: unknown) => {
    try {
      const { sessionId, baseRef, options } = parseBranchDiffPayload(payload);
      return await withSessionReviewExecution(sessionId, () => readReviewBranchDiff(sessionId, baseRef, options));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.FILE_DIFF, async (_event, payload: unknown) => {
    try {
      const { sessionId, request } = parseFileDiffPayload(payload);
      return await withSessionReviewExecution(sessionId, () => readReviewFileDiff(sessionId, request));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.IMAGE_PREVIEW, async (_event, payload: unknown) => {
    try {
      const { sessionId, request } = parseImagePreviewPayload(payload);
      return await withSessionReviewExecution(sessionId, () => readReviewImagePreview(sessionId, request));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.MARKDOWN_PREVIEW, async (_event, payload: unknown) => {
    try {
      const { sessionId, request } = parseMarkdownPreviewPayload(payload);
      return await withSessionReviewExecution(sessionId, () => readReviewMarkdownPreview(sessionId, request));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.OPEN_FILE, async (_event, payload: unknown) => {
    try {
      const { sessionId, path: gitPath } = parseOpenFilePayload(payload);
      await withSessionReviewExecution(sessionId, () => openReviewFile(sessionId, gitPath));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.STAGE_FILE, async (_event, payload: unknown) => {
    const { sessionId, targets } = parseTargets(payload);
    return withSessionReviewExecution(sessionId, () => runReviewFileStageOperation(sessionId, 'stage', targets.slice(0, 1), writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.UNSTAGE_FILE, async (_event, payload: unknown) => {
    const { sessionId, targets } = parseTargets(payload);
    return withSessionReviewExecution(sessionId, () => runReviewFileStageOperation(sessionId, 'unstage', targets.slice(0, 1), writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.DISCARD_FILE, async (_event, payload: unknown) => {
    const { sessionId, targets } = parseTargets(payload);
    return withSessionReviewExecution(sessionId, () => runReviewFileStageOperation(sessionId, 'discard', targets.slice(0, 1), writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.STAGE_ALL, async (_event, payload: unknown) => {
    const { sessionId, targets } = parseTargets(payload);
    return withSessionReviewExecution(sessionId, () => runReviewFileStageOperation(sessionId, 'stage', targets, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.UNSTAGE_ALL, async (_event, payload: unknown) => {
    const { sessionId, targets } = parseTargets(payload);
    return withSessionReviewExecution(sessionId, () => runReviewFileStageOperation(sessionId, 'unstage', targets, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.DISCARD_ALL, async (_event, payload: unknown) => {
    const { sessionId, targets } = parseTargets(payload);
    return withSessionReviewExecution(sessionId, () => runReviewFileStageOperation(sessionId, 'discard', targets, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.STAGE_HUNK, async (_event, payload: unknown) => {
    const { sessionId, diff, hunkIndex, options } = parseHunkPayload(payload);
    return withSessionReviewExecution(sessionId, () => runReviewHunkStageOperation(sessionId, 'stage', diff, hunkIndex, options, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.UNSTAGE_HUNK, async (_event, payload: unknown) => {
    const { sessionId, diff, hunkIndex, options } = parseHunkPayload(payload);
    return withSessionReviewExecution(sessionId, () => runReviewHunkStageOperation(sessionId, 'unstage', diff, hunkIndex, options, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.DISCARD_HUNK, async (_event, payload: unknown) => {
    const { sessionId, diff, hunkIndex, options } = parseHunkPayload(payload);
    return withSessionReviewExecution(sessionId, () => runReviewHunkStageOperation(sessionId, 'discard', diff, hunkIndex, options, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.COMMIT, async (_event, payload: unknown) => {
    const { sessionId, message, includeUnstaged } = parseCommitPayload(payload);
    return withSessionReviewExecution(sessionId, () => runReviewCommit(sessionId, message, includeUnstaged, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.SUGGEST_COMMIT_MESSAGE, async (_event, payload: unknown) => {
    const obj = requireObject(payload);
    const sessionId = requireString(obj.sessionId, 'sessionId');
    const includeUnstaged = readOptionalBoolean(obj, 'includeUnstaged') === true;
    const draftAgentKind = parseDraftAgentKind(sessionId, obj.draftAgentKind);
    try {
      return await withSessionReviewExecution(sessionId, () =>
        runReviewCommitMessageSuggestion(sessionId, includeUnstaged, undefined, draftAgentKind));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.PUSH, async (_event, payload: unknown) => {
    const { sessionId, confirmForce, confirmProtected } = parsePushPayload(payload);
    return withSessionReviewExecution(sessionId, () =>
      runReviewPush(sessionId, confirmForce, writeDeps, confirmProtected));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.LOCAL_BRANCHES, async (_event, payload: unknown) => {
    try {
      const sessionId = parseSessionId(payload);
      return await withSessionReviewExecution(sessionId, () => readReviewLocalBranches(sessionId, writeDeps));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.SWITCH, async (_event, payload: unknown) => {
    const { sessionId, branchName, create, confirmLeaveManaged } = parseSwitchPayload(payload);
    return withSessionReviewExecution(sessionId, () =>
      runReviewSwitch(sessionId, branchName, create, confirmLeaveManaged, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.GRAPH, async (_event, payload: unknown) => {
    try {
      const { sessionId, skip, maxCount } = parseGraphPayload(payload);
      return await withSessionReviewExecution(sessionId, () => readReviewGitGraph(sessionId, skip, maxCount));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });
}
