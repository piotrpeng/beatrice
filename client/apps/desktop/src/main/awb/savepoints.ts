/**
 * Desktop client for the node's savepoint RPCs (`awb_node/git/savepoints.py`).
 *
 * These exist so an AWB Codex session can do file rewind: Codex has no native
 * file checkpoint, so the node keeps a hidden per-session savepoint chain and
 * the desktop's rewind flow reads/restores through it.
 *
 * Scope handling matches the other AWB bridges: the workspace is derived from
 * the session's `awb://<ws>[/…]` workdir, and a worktree session's logical
 * workdir maps onto its `.kwork-worktrees/<name>` sub-path.
 */

import { createLogger } from '../logger';
import { awbWorkdirScope } from './fsBridge';
import { getAwbClientOrThrow } from './fsBridge';

const log = createLogger('awb/savepoints');

export type AwbSavepointKind =
  | 'turn-start'
  | 'before-edit'
  | 'after-edit'
  | 'manual'
  | 'pre-rollback'
  | 'rewind-blocked'
  | 'rollback'
  | 'rollback-undo';

export interface AwbSavepointEntry {
  commit: string;
  kind: AwbSavepointKind;
  label: string;
  parentCount: number;
  anchor?: string;
  baselineCommit?: string;
  branch?: string;
  baseHead?: string;
  preRollbackCommit?: string;
  rollbackId?: string;
  rollbackTarget?: string;
  reverts?: string[];
}

export interface AwbSavepointCaptureInput {
  sessionId: string;
  kind: AwbSavepointKind;
  label?: string;
  anchor?: string;
  baselineCommit?: string;
  skipIfTreeEquals?: string;
  extraMeta?: Record<string, unknown>;
}

export interface AwbSavepointCaptureResult {
  commit: string | null;
  tree: string;
  skipped: boolean;
}

export interface AwbSavepointRestoreResult {
  restored: string[];
  deleted: string[];
}

/** RPC error codes the caller maps to a user-facing rewind failure. */
export function isAwbSavepointNotGitError(error: unknown): boolean {
  return readAwbRpcCode(error) === 'not_a_git_repo';
}

export function isAwbSavepointBlockedStateError(error: unknown): boolean {
  return readAwbRpcCode(error) === 'blocked_git_state';
}

export function isAwbSavepointPathEscapeError(error: unknown): boolean {
  return readAwbRpcCode(error) === 'path_escapes_repo';
}

function readAwbRpcCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/**
 * Scope key + worktree sub-path for the savepoint RPCs. The node resolves the
 * actual repo directory from `(workspace, cwd)`, so a worktree session's chain
 * lives in the worktree rather than the main workspace (same as the local
 * implementation, where the worktree is the repo root).
 */
function savepointScope(workdir: string): { workspace: string; cwd: string } {
  const scope = awbWorkdirScope(workdir);
  return { workspace: scope.workspace, cwd: scope.rel };
}

export async function awbSavepointCapture(
  workdir: string,
  input: AwbSavepointCaptureInput,
): Promise<AwbSavepointCaptureResult> {
  const client = getAwbClientOrThrow();
  const scope = savepointScope(workdir);
  const res = await client.rpc<AwbSavepointCaptureResult>('savepoint_capture', {
    workspace: scope.workspace,
    cwd: scope.cwd,
    session_id: input.sessionId,
    kind: input.kind,
    ...(input.label ? { label: input.label } : {}),
    ...(input.anchor ? { anchor: input.anchor } : {}),
    ...(input.baselineCommit ? { baseline_commit: input.baselineCommit } : {}),
    ...(input.skipIfTreeEquals ? { skip_if_tree_equals: input.skipIfTreeEquals } : {}),
    ...(input.extraMeta ? { extra_meta: input.extraMeta } : {}),
  });
  return {
    commit: res?.commit ?? null,
    tree: res?.tree ?? '',
    skipped: res?.skipped === true,
  };
}

export async function awbSavepointMarker(
  workdir: string,
  input: {
    sessionId: string;
    kind: AwbSavepointKind;
    label?: string;
    anchor?: string;
    extraMeta?: Record<string, unknown>;
  },
): Promise<string | null> {
  const client = getAwbClientOrThrow();
  const scope = savepointScope(workdir);
  const res = await client.rpc<{ commit: string | null }>('savepoint_marker', {
    workspace: scope.workspace,
    cwd: scope.cwd,
    session_id: input.sessionId,
    kind: input.kind,
    ...(input.label ? { label: input.label } : {}),
    ...(input.anchor ? { anchor: input.anchor } : {}),
    ...(input.extraMeta ? { extra_meta: input.extraMeta } : {}),
  });
  return res?.commit ?? null;
}

export async function awbListSavepoints(
  workdir: string,
  sessionId: string,
): Promise<AwbSavepointEntry[]> {
  const client = getAwbClientOrThrow();
  const scope = savepointScope(workdir);
  try {
    const res = await client.rpc<{ entries?: AwbSavepointEntry[] }>('savepoint_list', {
      workspace: scope.workspace,
      cwd: scope.cwd,
      session_id: sessionId,
    });
    return res?.entries ?? [];
  } catch (err) {
    // A non-git workspace simply has no chain; callers treat that as "no
    // savepoints" and fall back to conversation-only rewind.
    if (isAwbSavepointNotGitError(err)) return [];
    throw err;
  }
}

/**
 * Restore the worktree to `targetCommit`'s tree.
 *
 * Paths are omitted when a rewind must put back *everything* that differs from
 * the target (the usual case). When provided, they are worktree-relative and get
 * re-prefixed for the wire (mirrors `awbRpcPath`).
 */
export async function awbRestoreSavepointPaths(
  workdir: string,
  input: { sessionId: string; targetCommit: string; paths?: readonly string[] },
): Promise<AwbSavepointRestoreResult> {
  const client = getAwbClientOrThrow();
  const scope = savepointScope(workdir);
  const paths = input.paths?.map((p) => {
    const rel = (p || '').replace(/\\/g, '/').replace(/^\/+/, '');
    return scope.cwd ? `${scope.cwd}/${rel}`.replace(/\/+$/, '') : rel;
  });
  log.debug('restore savepoint paths', {
    count: paths?.length ?? 'all',
    commit: input.targetCommit.slice(0, 8),
  });
  const res = await client.rpc<AwbSavepointRestoreResult>('savepoint_restore', {
    workspace: scope.workspace,
    session_id: input.sessionId,
    target_commit: input.targetCommit,
    ...(paths ? { paths } : {}),
  });
  return { restored: res?.restored ?? [], deleted: res?.deleted ?? [] };
}

export interface AwbSavepointDiffPreview {
  paths: string[];
  insertions: number;
  deletions: number;
}

/**
 * Rewind preview: which paths differ from the target snapshot, and by how many
 * lines. Counts are in the direction the rewind will apply (worktree → target),
 * so they feed the dialog directly without swapping.
 */
export async function awbPreviewSavepointDiff(
  workdir: string,
  input: { sessionId: string; targetCommit: string },
): Promise<AwbSavepointDiffPreview> {
  const client = getAwbClientOrThrow();
  const scope = savepointScope(workdir);
  const res = await client.rpc<{
    paths?: string[];
    insertions?: number;
    deletions?: number;
  }>('savepoint_changed_paths', {
    workspace: scope.workspace,
    session_id: input.sessionId,
    target_commit: input.targetCommit,
  });
  // The node reports workspace-relative paths; callers work in worktree scope.
  const prefix = scope.cwd ? `${scope.cwd}/` : '';
  const paths = (res?.paths ?? []).map((p) =>
    prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p,
  );
  return {
    paths,
    insertions: Number.isFinite(res?.insertions) ? Number(res?.insertions) : 0,
    deletions: Number.isFinite(res?.deletions) ? Number(res?.deletions) : 0,
  };
}
