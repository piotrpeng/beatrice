/**
 * AWB git_status / git_check_ignore RPC adapters for file-tree decorations.
 *
 * Porcelain kind map + per-listing ignore set. Failures collapse to empty
 * so the explorer never depends on these calls.
 */

import { parseAwbWorkdirParts } from '../../shared/awbProfile.js';
import { createLogger } from '../logger.js';
import { createAwbNodeClient } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';

const log = createLogger('awb/gitStatus');

export const GIT_DECORATION_KINDS = [
  'untracked',
  'added',
  'modified',
  'deleted',
  'renamed',
] as const;

export type GitDecorationKind = (typeof GIT_DECORATION_KINDS)[number];

export interface AwbGitStatusFile {
  path: string;
  kind: GitDecorationKind;
}

export interface AwbGitStatusResult {
  isGitRepo: boolean;
  files: AwbGitStatusFile[];
  truncated: boolean;
}

export interface AwbGitCheckIgnoreResult {
  paths: string[];
  truncated: boolean;
}

const EMPTY: AwbGitStatusResult = { isGitRepo: false, files: [], truncated: false };
const EMPTY_IGNORE: AwbGitCheckIgnoreResult = { paths: [], truncated: false };

function asKind(raw: unknown): GitDecorationKind | null {
  return GIT_DECORATION_KINDS.includes(raw as GitDecorationKind)
    ? (raw as GitDecorationKind)
    : null;
}

export async function awbGitStatus(workdir: string): Promise<AwbGitStatusResult> {
  if (!readAwbSessionCredentials()) return EMPTY;
  const scope = parseAwbWorkdirParts(workdir);
  try {
    const client = createAwbNodeClient();
    const res = await client.rpc<{
      is_git_repo?: boolean;
      files?: Array<{ path?: string; kind?: string }>;
      truncated?: boolean;
    }>('git_status', {
      workspace: scope.workspace,
      cwd: scope.rel || undefined,
    });
    const files: AwbGitStatusFile[] = [];
    for (const row of Array.isArray(res?.files) ? res.files : []) {
      const path = typeof row?.path === 'string' ? row.path.replace(/\\/g, '/').replace(/^\/+/, '') : '';
      const kind = asKind(row?.kind);
      if (!path || !kind) continue;
      files.push({ path, kind });
    }
    return {
      isGitRepo: Boolean(res?.is_git_repo),
      files,
      truncated: Boolean(res?.truncated),
    };
  } catch (err) {
    log.warn('git_status failed', { workdir, error: String(err) });
    return EMPTY;
  }
}

export async function awbGitCheckIgnore(
  workdir: string,
  paths: readonly string[],
): Promise<AwbGitCheckIgnoreResult> {
  if (!readAwbSessionCredentials() || paths.length === 0) return EMPTY_IGNORE;
  const scope = parseAwbWorkdirParts(workdir);
  try {
    const client = createAwbNodeClient();
    const res = await client.rpc<{
      paths?: string[];
      truncated?: boolean;
    }>('git_check_ignore', {
      workspace: scope.workspace,
      cwd: scope.rel || undefined,
      paths: paths.slice(),
    });
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of Array.isArray(res?.paths) ? res.paths : []) {
      if (typeof raw !== 'string') continue;
      const path = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (!path || seen.has(path)) continue;
      seen.add(path);
      out.push(path);
    }
    return { paths: out, truncated: Boolean(res?.truncated) };
  } catch (err) {
    log.warn('git_check_ignore failed', { workdir, error: String(err) });
    return EMPTY_IGNORE;
  }
}
