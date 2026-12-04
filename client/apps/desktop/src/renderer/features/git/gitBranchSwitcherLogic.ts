import type { ReviewLocalBranch, ReviewSwitchResult } from '@/lib/gitReview.types';

export function filterLocalBranches(branches: ReviewLocalBranch[], query: string): ReviewLocalBranch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return branches;
  return branches.filter((branch) => branch.name.toLowerCase().includes(needle));
}

export function defaultCheckpointMessage(branchName: string): string {
  return `chore: checkpoint before switching to ${branchName}`;
}

export function isTrustedGitHeadSource(source: string | null | undefined): boolean {
  return source === 'telemetry' || source === 'worktree' || source === 'remote';
}

export function canOfferGitBranchSwitch(opts: {
  sessionId: string | null | undefined;
  /** 对话会话没有可切分支的项目仓库。 */
  isDialogue?: boolean;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
  awbRemote?: boolean;
}): boolean {
  if (!opts.sessionId) return false;
  if (opts.isDialogue) return false;
  if (opts.deviceLinkDeviceId) return false;
  if (opts.remoteHostId && !opts.awbRemote) return false;
  return true;
}

/** Detached / unborn still allow switching onto or creating a local branch. */
export function isGitBranchSwitchWriteReasonAllowed(reason: string): boolean {
  return reason === 'detached' || reason === 'unborn';
}

export function canSwitchGitBranch(opts: {
  hasStatus: boolean;
  pending: boolean;
  writeDisabledReasons: readonly string[];
}): boolean {
  if (!opts.hasStatus || opts.pending) return false;
  return opts.writeDisabledReasons.every((reason) => isGitBranchSwitchWriteReasonAllowed(reason));
}

export function gitBranchSwitcherCompletionKind(
  result: ReviewSwitchResult,
): 'switched' | 'created' | 'already-on-branch' | null {
  if (result.kind === 'switched' || result.kind === 'created' || result.kind === 'already-on-branch') {
    return result.kind;
  }
  return null;
}

export function shouldShowBranchListSpinner(loading: boolean, branchCount: number): boolean {
  return loading && branchCount === 0;
}

export function withCurrentLocalBranch(
  branches: readonly ReviewLocalBranch[],
  currentBranch: string | null,
): ReviewLocalBranch[] {
  return branches.map((branch) => ({
    ...branch,
    current: currentBranch !== null && branch.name === currentBranch,
  }));
}
