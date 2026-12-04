import { describe, expect, it } from 'vitest';

import {
  canOfferGitBranchSwitch,
  canSwitchGitBranch,
  defaultCheckpointMessage,
  filterLocalBranches,
  gitBranchSwitcherCompletionKind,
  shouldShowBranchListSpinner,
  withCurrentLocalBranch,
} from '../gitBranchSwitcherLogic';
import type { ReviewData, ReviewLocalBranch, ReviewSwitchResult } from '@/lib/gitReview.types';

const emptyData = {} as ReviewData;

function branch(name: string, current = false): ReviewLocalBranch {
  return { name, upstream: null, oid: 'abc', committerDate: 1, current };
}

describe('gitBranchSwitcher helpers', () => {
  it('filters by case-insensitive substring', () => {
    expect(filterLocalBranches([branch('main'), branch('feat/Marcus')], 'marcus').map((item) => item.name))
      .toEqual(['feat/Marcus']);
  });

  it('offers switch on local and AWB project sessions only', () => {
    expect(canOfferGitBranchSwitch({ sessionId: 's1' })).toBe(true);
    expect(canOfferGitBranchSwitch({ sessionId: 's1', awbRemote: true, remoteHostId: 'awb' })).toBe(true);
    expect(canOfferGitBranchSwitch({ sessionId: 's1', remoteHostId: 'web-1' })).toBe(false);
    expect(canOfferGitBranchSwitch({ sessionId: 's1', deviceLinkDeviceId: 'dev-1' })).toBe(false);
    expect(canOfferGitBranchSwitch({ sessionId: 's1', isDialogue: true })).toBe(false);
    expect(canOfferGitBranchSwitch({ sessionId: null })).toBe(false);
  });

  it('lets detached/unborn switch while keeping other write gates', () => {
    expect(canSwitchGitBranch({
      hasStatus: true,
      pending: false,
      writeDisabledReasons: ['detached'],
    })).toBe(true);
    expect(canSwitchGitBranch({
      hasStatus: true,
      pending: false,
      writeDisabledReasons: ['unborn'],
    })).toBe(true);
    expect(canSwitchGitBranch({
      hasStatus: true,
      pending: false,
      writeDisabledReasons: ['detached', 'agent-running'],
    })).toBe(false);
    expect(canSwitchGitBranch({
      hasStatus: true,
      pending: true,
      writeDisabledReasons: [],
    })).toBe(false);
  });

  it('keeps the ZCode checkpoint message and completion kinds', () => {
    expect(defaultCheckpointMessage('feat/x')).toBe('chore: checkpoint before switching to feat/x');
    expect(gitBranchSwitcherCompletionKind({
      kind: 'switched',
      branchName: 'main',
      data: emptyData,
    })).toBe('switched');
    expect(gitBranchSwitcherCompletionKind({
      kind: 'needs-commit',
      branchName: 'main',
      create: false,
      issue: 'tracked-changes-would-be-overwritten',
      paths: [],
      extraPathCount: 0,
      stderr: '',
      data: emptyData,
    } satisfies ReviewSwitchResult)).toBeNull();
  });

  it('keeps a cached branch list visible while a later open is loading', () => {
    expect(shouldShowBranchListSpinner(true, 0)).toBe(true);
    expect(shouldShowBranchListSpinner(true, 3)).toBe(false);
    expect(shouldShowBranchListSpinner(false, 0)).toBe(false);
  });

  it('marks the optimistic current branch without dropping the cached list', () => {
    expect(withCurrentLocalBranch([branch('main', true), branch('feat/x')], 'feat/x')).toEqual([
      branch('main', false),
      branch('feat/x', true),
    ]);
  });
});
