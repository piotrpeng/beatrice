/**
 * AWB worktree adapter — git worktree lifecycle over Kwork Server RPC.
 *
 * AWB workspaces live on the Server, so the desktop cannot run `git worktree
 * add` locally against `awb://…` logical paths. These helpers mirror the local
 * WorktreeManager IPC contract (DetectCwdResp / ListBranchesResp / SuggestNameResp
 * / CreateWorktreeResp / WorktreeMeta) but execute on the Server via the new
 * `worktree_*` RPC methods, mapping the Server physical path back to the AWB
 * logical path (`awb://<ws>/.kwork-worktrees/<name>`) for desktop-side storage.
 *
 * Routing rule: when `worktree:*` IPC input (cwd / baseRepo) is Server-side
 * (`awb://` workspace or `ssh://` project), `main/worktree/index.ts` dispatches
 * here instead of the local WorktreeManager. Desktop-local paths and
 * device-link keep the local WorktreeManager behavior.
 *
 * SSH projects reach here only to be turned away: their repository lives on the
 * remote machine, which neither the desktop nor the Server can run
 * `git worktree` against. Letting them fall through to the local WorktreeManager
 * would run git against a desktop path that does not exist.
 */

import {
  AWB_REMOTE_HOST_ID,
  isAwbBackedWorkdir,
  isAwbRemoteHostId,
  parseAwbWorkdir,
  parseAwbWorkdirParts,
  SSH_WORKDIR_SCHEME,
} from '../../shared/awbProfile';
import type {
  CreateWorktreeReq,
  CreateWorktreeResp,
  DetectCwdResp,
  ListBranchesResp,
  SuggestNameResp,
  WorktreeMeta,
  WorktreeError,
} from '../worktree/types';
import type { ReviewScope } from '../../shared/gitReviewWire';
import { isManagedWorktreeDirectoryName } from '../../shared/managedWorktreePaths';
import { createLogger } from '../logger';
import { AwbHttpClient, AwbHttpError } from './httpClient';
import { createAwbNodeClient } from './controlPlane';
import * as worktreeStore from '../worktree/worktreeStore';
import { readAwbSessionCredentials } from './store';
import {
  resolveFreshSourceBranch,
  type FreshBaseGit,
  type FreshSourceResolution,
} from '../worktree/freshBase';

const log = createLogger('awb/worktree');

/** True when a worktree IPC input lives on the Server rather than this desktop. */
export function isAwbWorktreeInput(input: string | null | undefined): boolean {
  // `awb://` 工作区与 `ssh://` 项目都在 Server 侧,本机 git 对两者都跑不通。
  return isAwbBackedWorkdir(input);
}

/** SSH 项目的仓库在远程机器上,桌面与 Server 都够不到它去建 worktree。 */
function isSshProjectInput(input: string | null | undefined): boolean {
  return typeof input === 'string' && input.trim().startsWith(SSH_WORKDIR_SCHEME);
}

const SSH_PROJECT_WORKTREE_MESSAGE =
  'SSH 项目的仓库在那台远程机器上,Kwork 无法为它创建 worktree。请直接在远程机器上建 worktree,或改用 AWB 工作区项目。';

function requireAwbClient(): AwbHttpClient {
  const p = readAwbSessionCredentials();
  if (!p) throw new AwbHttpError('AWB session not configured', 'not_configured');
  return createAwbNodeClient();
}

/** Map a Server RPC failure onto the desktop WorktreeError contract. */
function toWorktreeError(err: unknown): WorktreeError {
  if (err instanceof AwbHttpError) {
    const code = String(err.code || '').toLowerCase();
    const kind: WorktreeError['kind'] =
      code === 'not_a_git_repo'
        ? 'not-a-git-repo'
        : code === 'git_not_installed'
          ? 'git-not-installed'
          : 'unknown';
    return { kind, message: err.message };
  }
  return {
    kind: 'unknown',
    message: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Detect AWB workspace git eligibility (`worktree:detect-cwd` for `awb://` cwd).
 * The Server returns the physical repo root; we expose the *logical* repo root
 * (`awb://<ws>`) so the rest of the desktop worktree flow keeps working with
 * logical paths (branch list / suggest / create all re-dispatch on `awb://`).
 */
export async function awbDetectCwd(cwd: string): Promise<DetectCwdResp> {
  // SSH 项目:报「不是 git 仓库」,界面据此不提供 worktree 入口。不能拿它的 scratch
  // 工作区去探测 —— 那个目录跟用户的远程仓库不是一回事,探出来的分支会张冠李戴。
  if (isSshProjectInput(cwd)) {
    return {
      isGitRepo: false,
      isInsideWorktree: false,
      gitInstalled: true,
      supportsRecoveryKeyDiscard: false,
    };
  }
  const { workspace, rel } = parseAwbWorkdirParts(cwd);
  const client = requireAwbClient();
  const res = await client.rpc<{
    is_git_repo?: boolean;
    is_inside_worktree?: boolean;
    git_installed?: boolean;
    current_branch?: string | null;
    repo_root?: string | null;
    repo_rel?: string | null;
    base_repo_rel?: string | null;
  }>('worktree_detect', { workspace, ...(rel ? { cwd: rel } : {}) });
  return {
    isGitRepo: res.is_git_repo === true,
    isInsideWorktree: res.is_inside_worktree === true,
    gitInstalled: res.git_installed !== false,
    currentBranch: res.current_branch || undefined,
    repoRoot:
      res.is_git_repo && typeof res.repo_rel === 'string'
        ? `awb://${workspace}${res.repo_rel ? `/${res.repo_rel}` : ''}`
        : undefined,
    supportsRecoveryKeyDiscard: false,
  };
}

/** Canonical main checkout reported by the execution node, including unregistered linked worktrees. */
export async function awbResolveBaseRepo(directory: string): Promise<string | null> {
  if (isSshProjectInput(directory)) throw new Error(SSH_PROJECT_WORKTREE_MESSAGE);
  const { workspace, rel } = parseAwbWorkdirParts(directory);
  const result = await requireAwbClient().rpc<{ base_repo_rel?: string }>('worktree_detect', {
    workspace,
    ...(rel ? { cwd: rel } : {}),
  });
  return typeof result.base_repo_rel === 'string'
    ? `awb://${workspace}${result.base_repo_rel ? `/${result.base_repo_rel}` : ''}`
    : null;
}

type AwbSessionHead = {
  kind: 'branch' | 'detached';
  branch: string | null;
  shortSha: string | null;
};

type ReadSessionReviewScope = (
  sessionId: string,
) => Promise<
  Pick<ReviewScope, 'repoRoot' | 'branch' | 'headOid' | 'isDetached' | 'disabledReason'>
>;

async function readSessionReviewScope(sessionId: string) {
  const { withSessionReviewExecution } = await import('../git-review/sshReviewBackend.js');
  const { resolveReviewScope } = await import('../git-review/scopeResolver.js');
  return withSessionReviewExecution(sessionId, () => resolveReviewScope(sessionId));
}

/**
 * Session-header git context for AWB (`remoteHostId=awb`).
 * Reads HEAD from the same Server directory the review panel and branch
 * switcher use (workspace root + session sub-path, e.g. a managed worktree),
 * so the header branch and the switcher's checked branch cannot disagree.
 * SSH projects keep no header branch: their scratch workspace is not the
 * user's remote repository.
 */
export async function awbSessionGitContext(
  sessionId: string,
  workdir: string | null | undefined,
  readScope: ReadSessionReviewScope = readSessionReviewScope,
): Promise<{
  workdir: string | null;
  head: AwbSessionHead | null;
  source: 'remote' | null;
}> {
  const raw = (workdir ?? '').trim();
  if (!raw) return { workdir: null, head: null, source: null };
  if (isSshProjectInput(raw)) return { workdir: raw, head: null, source: 'remote' };
  try {
    const scope = await readScope(sessionId);
    if (!scope.repoRoot) {
      return scope.disabledReason === 'non-git'
        ? { workdir: raw, head: null, source: 'remote' }
        : { workdir: null, head: null, source: null };
    }
    const head: AwbSessionHead | null = scope.isDetached
      ? { kind: 'detached', branch: null, shortSha: scope.headOid?.slice(0, 8) ?? 'HEAD' }
      : scope.branch
        ? { kind: 'branch', branch: scope.branch, shortSha: null }
        : null;
    return { workdir: raw, head, source: 'remote' };
  } catch (err) {
    log.warn('[awb session git] detect failed', {
      workdir: raw,
      error: err instanceof Error ? err.message : String(err),
    });
    return { workdir: null, head: null, source: null };
  }
}

/** `worktree:list-branches` for `awb://` baseRepo. */
export async function awbListBranches(repoDir: string): Promise<ListBranchesResp> {
  if (isSshProjectInput(repoDir)) throw new Error(SSH_PROJECT_WORKTREE_MESSAGE);
  // repoDir 可以是 worktree 路径(`awb://<ws>/.kwork-worktrees/<name>`):带上 rel,
  // current 才是那个 worktree 自己检出的分支,而不是工作区主检出的。
  const { workspace, rel } = parseAwbWorkdirParts(repoDir);
  const client = requireAwbClient();
  const res = await client.rpc<{
    branches?: string[];
    current?: string;
  }>('worktree_branches', { workspace, ...(rel ? { cwd: rel } : {}) });
  return {
    branches: Array.isArray(res.branches) ? res.branches : [],
    current: res.current || '',
  };
}

/** `worktree:suggest-name` for `awb://` baseRepo. */
export async function awbSuggestName(baseRepo: string): Promise<SuggestNameResp> {
  if (isSshProjectInput(baseRepo)) throw new Error(SSH_PROJECT_WORKTREE_MESSAGE);
  const { workspace, rel } = parseAwbWorkdirParts(baseRepo);
  const client = requireAwbClient();
  const res = await client.rpc<{ name?: string }>('worktree_suggest_name', {
    workspace,
    ...(rel ? { cwd: rel } : {}),
  });
  return { name: res.name || '' };
}

/** `ref` 在 repoDir(`awb://<ws>[/rel]`)里解析出的 commit SHA;解析不了返回 null。 */
export async function awbRevParseCommit(repoDir: string, ref: string): Promise<string | null> {
  const { workspace, rel } = parseAwbWorkdirParts(repoDir);
  try {
    const { awbGitExec } = await import('./gitExec');
    const res = await awbGitExec({
      workspace,
      cwd: rel,
      argv: ['rev-parse', '--verify', `${ref}^{commit}`],
    });
    const sha = res.stdout.toString('utf8').trim();
    return res.exitCode === 0 && sha ? sha : null;
  } catch {
    return null;
  }
}

/**
 * 新任务 worktree 的基底:与本机同一套 fetch 远端默认分支的逻辑,git 在 Server 上以
 * operator 身份跑(git_exec RPC)。任何一步失败都回退 fallback。
 */
export async function awbResolveFreshSource(
  baseRepo: string,
  fallback: string,
): Promise<FreshSourceResolution> {
  const { workspace, rel } = parseAwbWorkdirParts(baseRepo);
  // 懒加载:gitExec → fsBridge 会拉进 electron-store,只有真用到时才加载。
  const { awbGitExec } = await import('./gitExec');
  const git: FreshBaseGit = async (args, _cwd, opts) => {
    const res = await awbGitExec({
      workspace,
      cwd: rel,
      argv: args,
      ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
    if (res.exitCode !== 0) {
      throw new Error(
        `git ${args.join(' ')} failed with exit code ${res.exitCode}: ${res.stderr.trim()}`,
      );
    }
    return { stdout: res.stdout.toString('utf8') };
  };
  return resolveFreshSourceBranch(baseRepo, fallback, undefined, git);
}

/**
 * `worktree:create` for `awb://` baseRepo.
 *
 * The Server creates `<ws>/.kwork-worktrees/<name>` on branch `kwork/<name>` and
 * returns the physical path. We persist a WorktreeMeta keyed by desktop sessionId
 * (logical path + baseRepo) so badges / session view / recycle all keep working.
 */
export async function awbCreateWorktree(req: CreateWorktreeReq): Promise<CreateWorktreeResp> {
  if (isSshProjectInput(req.baseRepo)) {
    return { ok: false, error: { kind: 'unknown', message: SSH_PROJECT_WORKTREE_MESSAGE } };
  }
  const { workspace, rel } = parseAwbWorkdirParts(req.baseRepo);
  const client = requireAwbClient();
  try {
    const res = await client.rpc<{
      name?: string;
      branch?: string;
      path?: string;
      rel?: string;
      base_repo?: string;
    }>('worktree_create', {
      workspace,
      ...(rel ? { cwd: rel } : {}),
      name: req.name,
      source_branch: req.sourceBranch || 'HEAD',
    });
    if (!res.name || !res.branch || !res.rel) {
      return { ok: false, error: { kind: 'unknown', message: 'worktree 创建返回异常' } };
    }
    const name = res.name;
    const logicalPath = `awb://${workspace}/${res.rel}`;
    const meta: WorktreeMeta = {
      sessionId: req.sessionId,
      name,
      path: logicalPath,
      baseRepo: req.baseRepo,
      branch: res.branch,
      sourceBranch: req.sourceBranch || 'HEAD',
      createdAt: new Date().toISOString(),
      ephemeral: req.ephemeral ?? false,
    };
    await worktreeStore.set(req.sessionId, meta);
    return { ok: true, meta };
  } catch (err) {
    log.warn('[awb worktree create] failed', {
      workspace,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, error: toWorktreeError(err) };
  }
}

export async function awbRestoreWorktree(
  worktreePath: string,
  apply: boolean,
): Promise<{ state: 'present' | 'restorable' | 'gone'; branch?: string; baseRepo: string; name: string }> {
  const { workspace, rel } = parseAwbWorkdirParts(worktreePath);
  const parts = rel.split('/');
  const dir = parts.at(-2);
  const name = parts.at(-1);
  if (!dir || !name || !isManagedWorktreeDirectoryName(dir)) {
    return { state: 'gone', baseRepo: '', name: '' };
  }
  const cwd = parts.slice(0, -2).join('/');
  const baseRepo = `awb://${workspace}${cwd ? `/${cwd}` : ''}`;
  const result = await requireAwbClient().rpc<{ state: 'present' | 'restorable' | 'gone'; branch?: string }>(
    'worktree_restore', { workspace, ...(cwd ? { cwd } : {}), name, dir, apply },
  );
  return { ...result, baseRepo, name };
}

/**
 * Remove a managed AWB worktree (`worktree_remove` RPC). Called from the local
 * recycle chain when the registered meta.path is an AWB logical path — the
 * desktop cannot run git against it locally, so the Server does the removal.
 */
export async function awbRemoveWorktree(
  meta: Pick<WorktreeMeta, 'path'>,
  options: { strict?: boolean; canRemove?: () => Promise<boolean> } = {},
): Promise<void> {
  const { workspace, rel } = parseAwbWorkdirParts(meta.path);
  const segments = rel.split('/').filter(Boolean);
  const managedIndex = segments.findIndex(isManagedWorktreeDirectoryName);
  if (managedIndex < 0 || managedIndex !== segments.length - 2) {
    log.warn('[awb worktree remove] not a managed AWB worktree path', { path: meta.path });
    if (options.strict) throw new Error('Cannot remove an unmanaged AWB worktree path');
    return;
  }
  const dir = segments[managedIndex];
  const name = segments[managedIndex + 1];
  const cwd = segments.slice(0, managedIndex).join('/');
  const client = requireAwbClient();
  try {
    if (options.canRemove && !(await options.canRemove())) return;
    const result = await client.rpc<{ removed?: boolean }>('worktree_remove', {
      workspace,
      ...(cwd ? { cwd } : {}),
      dir,
      name,
    });
    if (options.strict && result?.removed !== true) {
      throw new Error('AWB worktree removal was not confirmed by the execution node');
    }
  } catch (err) {
    log.warn('[awb worktree remove] RPC failed', {
      workspace,
      name,
      error: err instanceof Error ? err.message : String(err),
    });
    // Recycle is best-effort; surface the failure to the caller so it can decide.
    throw err;
  }
}

/** Re-export the AWB remote host identity helpers for the dispatch module. */
export { AWB_REMOTE_HOST_ID, isAwbRemoteHostId, parseAwbWorkdir };
