// Modified by the Kwork project.
import fs from 'node:fs/promises';
import path from 'node:path';

import { parseAwbWorkdirParts } from '../../shared/awbProfile';
import { getNewMakerWorktreeBranchPreference } from '../maker-host/newMakerWorktreeBranchPreferenceCache';

export interface WorkerProjectProbe {
  directory: string;
  baseRepo: string | null;
  branch: string | null;
  headState?: 'branch' | 'detached' | 'unborn';
  exists: boolean;
  dirty: boolean;
  isWorktree: boolean;
  worktreeName?: string;
  commonDir: string | null;
  checkoutRoot: string | null;
  realDirectory: string | null;
}

export interface WorkerWorktreeSourceSelection {
  sourceBranch: string;
  source: 'memory' | 'current' | 'explicit';
  fallbackReason?: string;
}

const identity = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
const isAwb = (directory: string) => directory.startsWith('awb://');
const SSH_MESSAGE =
  'SSH 项目的仓库在远程机器上，当前不支持创建 worktree。请在远程机器上创建，或改用 AWB 工作区项目。';

async function projectPathIdentity(directory: string): Promise<string> {
  if (isAwb(directory)) {
    const { workspace, rel } = parseAwbWorkdirParts(directory);
    return `awb://${workspace}${rel ? `/${path.posix.normalize(rel)}` : ''}`;
  }
  try {
    return identity(await fs.realpath(directory));
  } catch {
    return identity(path.resolve(directory));
  }
}

async function projectGit(
  directory: string,
  argv: string[],
): Promise<{ stdout: string; workspaceRoot?: string }> {
  if (directory.startsWith('ssh://')) throw new Error(SSH_MESSAGE);
  if (isAwb(directory)) {
    const { workspace, rel } = parseAwbWorkdirParts(directory);
    const { awbGitExec } = await import('../awb/gitExec');
    const result = await awbGitExec({ workspace, cwd: rel, argv, timeoutMs: 5000 });
    if (result.exitCode !== 0 || result.truncated || result.timedOut)
      throw new Error(result.stderr || 'Git probe failed');
    return { stdout: result.stdout.toString('utf8'), workspaceRoot: result.workspaceRoot };
  }
  const { gitExec } = await import('../worktree/gitExec');
  return gitExec(argv, directory, { timeoutMs: 5000 });
}

/** Physical Server paths never leave this mapping as desktop-local paths. */
function logicalPath(directory: string, physical: string, workspaceRoot?: string): string {
  if (!isAwb(directory)) return physical;
  if (!workspaceRoot) throw new Error('Missing AWB workspace root');
  const relative = path.posix.relative(workspaceRoot, physical);
  if (relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) {
    throw new Error('Git repository is outside the AWB workspace');
  }
  const { workspace } = parseAwbWorkdirParts(directory);
  return `awb://${workspace}${relative ? `/${relative}` : ''}`;
}

export async function probeWorkerProject(
  directory: string,
  details = true,
): Promise<WorkerProjectProbe> {
  const result: WorkerProjectProbe = {
    directory,
    baseRepo: null,
    branch: null,
    exists: false,
    dirty: false,
    isWorktree: false,
    commonDir: null,
    checkoutRoot: null,
    realDirectory: null,
  };
  if (directory.startsWith('ssh://')) throw new Error(SSH_MESSAGE);
  try {
    if (isAwb(directory)) {
      const { awbStat } = await import('../awb/fsBridge');
      const { workspace, rel } = parseAwbWorkdirParts(directory);
      result.exists = (await awbStat(`awb://${workspace}`, rel)).type === 'directory';
      result.realDirectory = directory;
    } else {
      result.exists = (await fs.stat(directory)).isDirectory();
      if (result.exists) result.realDirectory = await fs.realpath(directory);
    }
  } catch {
    return result;
  }
  if (!result.exists) return result;
  try {
    const { stdout, workspaceRoot } = await projectGit(directory, [
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-common-dir',
      '--git-dir',
      '--show-prefix',
    ]);
    const [root, common, gitDir, prefix = ''] = stdout.trimEnd().split(/\r?\n/);
    if (!root || !common || !gitDir) return result;
    result.checkoutRoot = logicalPath(directory, root, workspaceRoot);
    if (isAwb(directory)) {
      result.realDirectory = logicalPath(directory, path.posix.join(root, prefix), workspaceRoot);
    }
    result.commonDir = isAwb(directory)
      ? `${parseAwbWorkdirParts(directory).workspace}:${common}`
      : await fs.realpath(common);
    result.isWorktree = identity(gitDir) !== identity(common);
    if (result.isWorktree)
      result.worktreeName = (isAwb(directory) ? path.posix : path).basename(root);
    if (isAwb(directory)) {
      const { awbResolveBaseRepo } = await import('../awb/worktree');
      result.baseRepo = await awbResolveBaseRepo(directory);
    } else {
      const { stdout: list } = await projectGit(directory, [
        'worktree',
        'list',
        '--porcelain',
        '-z',
      ]);
      const first = list.split('\0').find((entry) => entry.startsWith('worktree '));
      result.baseRepo = first ? first.slice(9) : root;
    }
    if (!details) return result;
    const { stdout: status } = await projectGit(directory, [
      'status',
      '--porcelain=v2',
      '--branch',
      '--untracked-files=normal',
    ]);
    const lines = status.trimEnd().split(/\r?\n/);
    const oid = lines.find((line) => line.startsWith('# branch.oid '))?.slice(13);
    const head = lines.find((line) => line.startsWith('# branch.head '))?.slice(14);
    if (oid === '(initial)') result.headState = 'unborn';
    else if (oid && head) {
      result.headState = head === '(detached)' ? 'detached' : 'branch';
      result.branch = result.headState === 'detached' ? oid : head;
    }
    result.dirty = lines.some((line) => line.length > 0 && !line.startsWith('# '));
  } catch {
    /* Non-Git directories remain valid projects. */
  }
  return result;
}

function validateWorktreeSource(sourceBranch: string | undefined): void {
  if (
    sourceBranch !== undefined &&
    (typeof sourceBranch !== 'string' ||
      !sourceBranch.trim() ||
      sourceBranch.length > 1024 ||
      sourceBranch.trimStart().startsWith('-') ||
      Array.from(sourceBranch).some((character) => character.charCodeAt(0) < 32))
  )
    throw new Error('Worktree source_branch must be a valid branch or commit');
}

/** Explicit revision wins; another repository uses its New Maker preference, verified at the target checkout. */
export async function resolveWorkerWorktreeSourceSelection(
  directory: string,
  sourceBranch?: string,
  probe: (directory: string) => Promise<WorkerProjectProbe> = probeWorkerProject,
  leadDirectory?: string | null,
  readPreference = getNewMakerWorktreeBranchPreference,
): Promise<WorkerWorktreeSourceSelection> {
  if (directory.startsWith('ssh://')) throw new Error(SSH_MESSAGE);
  validateWorktreeSource(sourceBranch);
  const info = await probe(directory);
  if (!info.exists) throw new Error('Worker worktree directory does not exist');
  if (!info.baseRepo) throw new Error('Worker worktree requires a Git repository');
  let source: WorkerWorktreeSourceSelection['source'] =
    sourceBranch === undefined ? 'current' : 'explicit';
  let fallbackReason: string | undefined;
  if (sourceBranch === undefined && leadDirectory !== undefined) {
    let sameRepository =
      !!leadDirectory &&
      (await projectPathIdentity(directory)) === (await projectPathIdentity(leadDirectory));
    if (!sameRepository && leadDirectory) {
      try {
        const lead = await probe(leadDirectory);
        sameRepository =
          !!lead.baseRepo &&
          ((!!info.commonDir &&
            !!lead.commonDir &&
            (isAwb(directory)
              ? info.commonDir === lead.commonDir
              : identity(info.commonDir) === identity(lead.commonDir))) ||
            (await projectPathIdentity(info.baseRepo)) ===
              (await projectPathIdentity(lead.baseRepo)));
      } catch {
        /* An unavailable lead cannot supply a repository identity. */
      }
    }
    if (!sameRepository) {
      try {
        sourceBranch = readPreference(info.baseRepo)?.sourceBranch;
      } catch {
        fallbackReason =
          'Could not read the remembered source branch; used the current checkout branch.';
      }
      if (sourceBranch !== undefined) {
        try {
          validateWorktreeSource(sourceBranch);
          const verified = await projectGit(directory, [
            'rev-parse',
            '--verify',
            '--quiet',
            '--end-of-options',
            `${sourceBranch}^{commit}`,
          ]);
          if (/^HEAD(?:$|[~^])/.test(sourceBranch)) sourceBranch = verified.stdout.trim();
          source = 'memory';
        } catch {
          sourceBranch = undefined;
          fallbackReason =
            'The remembered source branch no longer exists or cannot be verified; used the current checkout branch.';
        }
      } else if (!fallbackReason)
        fallbackReason = 'No remembered source branch; used the current checkout branch.';
    }
  }
  if (sourceBranch !== undefined && source === 'explicit') {
    try {
      const verified = await projectGit(directory, [
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        `${sourceBranch}^{commit}`,
      ]);
      if (/^HEAD(?:$|[~^])/.test(sourceBranch)) sourceBranch = verified.stdout.trim();
    } catch {
      throw new Error('Worktree source_branch must reference an existing commit');
    }
  }
  if (sourceBranch !== undefined) return { sourceBranch, source };
  if (info.headState === 'unborn' || !info.branch)
    throw new Error('Worker worktree requires a repository with a commit');
  return { sourceBranch: info.branch, source, ...(fallbackReason ? { fallbackReason } : {}) };
}

export async function resolveWorkerWorktreeSource(
  directory: string,
  sourceBranch?: string,
): Promise<string> {
  return (await resolveWorkerWorktreeSourceSelection(directory, sourceBranch)).sourceBranch;
}

export async function getWorkerOwnedWorktree(
  sessionId: string,
): Promise<{ path: string; branch: string } | undefined> {
  const { WorktreeManager } = await import('../worktree/index');
  const meta = WorktreeManager.getForSession(sessionId);
  return meta ? { path: meta.path, branch: meta.branch } : undefined;
}

/** Compensate only a registered checkout whose admission still has no session owner. */
export async function discardUnownedWorkerWorktree(
  sessionId: string,
  canRemove: () => Promise<boolean>,
): Promise<void> {
  const { WorktreeManager } = await import('../worktree/index');
  const registered = WorktreeManager.getForSession(sessionId);
  if (!registered) return;
  const snapshot = { ...registered };
  let preserved = false;
  const stillUnowned = async (): Promise<boolean> => {
    if (preserved) return false;
    const allowed = await canRemove();
    const current = WorktreeManager.getForSession(sessionId);
    const sameRegistration =
      current !== null &&
      current !== undefined &&
      Object.keys(snapshot).every(
        (key) => current[key as keyof typeof snapshot] === snapshot[key as keyof typeof snapshot],
      );
    if (!allowed || !sameRegistration) preserved = true;
    return !preserved;
  };
  if (!(await stillUnowned())) return;
  if (!isAwb(snapshot.path)) {
    const result = await WorktreeManager.discardPrecreatedWorktree(sessionId, snapshot.path, {
      canRemove: stillUnowned,
    });
    if (result.status !== 'discarded' && result.status !== 'absent' && !preserved) {
      throw new Error('Worker worktree compensation preserved the registered checkout');
    }
    return;
  }
  const [{ awbRemoveWorktree }, worktreeStore] = await Promise.all([
    import('../awb/worktree'),
    import('../worktree/worktreeStore'),
  ]);
  await awbRemoveWorktree(snapshot, { strict: true, canRemove: stillUnowned });
  if (preserved || !(await stillUnowned())) return;
  worktreeStore.del(sessionId);
}

export async function createWorkerWorktree(
  sessionId: string,
  directory: string,
  sourceBranch: string,
  name = '',
): Promise<string> {
  const info = await probeWorkerProject(directory);
  if (!info.baseRepo) throw new Error('Worker worktree requires a Git repository');
  const { routedWorktree, WorktreeManager } = await import('../worktree/index');
  const created = isAwb(info.baseRepo)
    ? await routedWorktree.createWorktree({
        sessionId,
        baseRepo: info.baseRepo,
        name,
        sourceBranch,
      })
    : await WorktreeManager.createWorktree(
        { sessionId, baseRepo: info.baseRepo, name, sourceBranch },
        { trackBackgroundCheckout: true },
      );
  if (!created.ok) throw new Error(`Worker worktree creation failed: ${created.error.message}`);
  const paths = isAwb(directory) ? path.posix : path;
  const relative =
    info.checkoutRoot && info.realDirectory
      ? paths.relative(info.checkoutRoot, info.realDirectory)
      : '';
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${paths.sep}`) ||
    paths.isAbsolute(relative)
  )
    return created.meta.path;
  if (!isAwb(directory)) await WorktreeManager.awaitBackgroundCheckout(sessionId);
  const subproject = isAwb(directory)
    ? `${created.meta.path}/${relative}`
    : path.join(created.meta.path, relative);
  try {
    if (isAwb(directory)) {
      const { awbStat } = await import('../awb/fsBridge');
      const { workspace, rel } = parseAwbWorkdirParts(subproject);
      if ((await awbStat(`awb://${workspace}`, rel)).type === 'directory') return subproject;
    } else {
      const [root, target] = await Promise.all([
        fs.realpath(created.meta.path),
        fs.realpath(subproject),
      ]);
      const within = path.relative(identity(root), identity(target));
      if (
        within &&
        within !== '..' &&
        !within.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(within) &&
        (await fs.stat(target)).isDirectory()
      )
        return subproject;
    }
  } catch {
    /* The selected source may not contain this subproject. */
  }
  return created.meta.path;
}
