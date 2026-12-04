/**
 * Request-scoped Kwork Server (AWB) review context.
 *
 * Kept dependency-free so `scopeResolver` can read it without importing the
 * backend (which imports the resolver back).
 *
 * An AWB session's workdir is the logical `awb://<workspace>/<rel>` URI, while
 * every Git reader speaks absolute POSIX paths. The context carries both, so
 * the backend can translate an absolute Server path back into the
 * workspace-relative path the fs / git RPCs expect.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';

export interface AwbReviewContext {
  /** Workspace name from `awb://<workspace>/…`. */
  workspace: string;
  /** Worktree sub-path under the workspace root ('' for a plain workspace). */
  relBase: string;
  /** Absolute Server path of the workspace root. */
  rootAbs: string;
  /** Absolute Server path of the session workdir (root + relBase). */
  workdirAbs: string;
}

const awbReviewContext = new AsyncLocalStorage<AwbReviewContext>();

export function withAwbReviewContext<T>(context: AwbReviewContext, task: () => Promise<T>): Promise<T> {
  return awbReviewContext.run(context, task);
}

export function currentAwbReviewContext(): AwbReviewContext | undefined {
  return awbReviewContext.getStore();
}

/**
 * Map an absolute Server path to a workspace-root-relative path.
 * Throws when the path escapes the workspace — the fs / git RPCs would reject
 * it anyway, and failing here keeps the error readable.
 */
export function awbWorkspaceRelPath(context: AwbReviewContext, absPath: string): string {
  const normalized = path.posix.normalize(absPath);
  const rel = path.posix.relative(context.rootAbs, normalized);
  if (rel.startsWith('..') || path.posix.isAbsolute(rel)) {
    throw new Error('Kwork Server review path is outside the workspace');
  }
  return rel;
}
