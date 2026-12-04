import { randomUUID } from 'node:crypto';

import { routedWorktree, WorktreeManager } from '../worktree/index.js';
import { probeWorkerProject, resolveWorkerWorktreeSourceSelection } from './orcaWorkerProject.js';
import type { HandoffWorktreeDeps } from './handoffWorktree.js';

/** handoff / hook 派发预建 worktree 的真实依赖:按路径分流到本机 git 或 Server RPC。 */
export function createHandoffWorktreeDeps(): HandoffWorktreeDeps {
  return {
    getForSession: WorktreeManager.getForSession,
    listAll: WorktreeManager.listAll,
    detectCwd: routedWorktree.detectCwd,
    suggestName: routedWorktree.suggestName,
    listBranches: routedWorktree.listBranches,
    resolveCommit: routedWorktree.revParseCommit,
    createWorktree: routedWorktree.createWorktree,
    createId: () => randomUUID(),
    resolveBaseRepo: async (directory) => (await probeWorkerProject(directory, false)).baseRepo,
    resolveSourceSelection: (directory, leadDirectory) =>
      resolveWorkerWorktreeSourceSelection(directory, undefined, undefined, leadDirectory),
  };
}
