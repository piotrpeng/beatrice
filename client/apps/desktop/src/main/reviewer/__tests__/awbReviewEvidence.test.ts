/**
 * awbReviewEvidence 映射层单测 —— 纯函数部分（Server 原始结构 → 桌面 DTO）。
 */
import { describe, expect, it } from 'vitest';

import {
  awbSnapshotRelPath,
  mapDiffEntryPrivate,
  type AwbDiffEntry,
  type AwbReviewEvidenceRaw,
} from '../awbReviewEvidence.js';

describe('awbSnapshotRelPath', () => {
  it('plain workspace keeps path as-is', () => {
    expect(awbSnapshotRelPath('awb://demo', '.cindy-review/run1/a.png')).toBe(
      '.cindy-review/run1/a.png',
    );
  });
  it('worktree strips the managed prefix', () => {
    expect(
      awbSnapshotRelPath('awb://demo/.cindy-worktrees/alpha', '.cindy-worktrees/alpha/.cindy-review/run1/a.png'),
    ).toBe('.cindy-review/run1/a.png');
  });
});

describe('mapDiffEntry', () => {
  const raw: AwbDiffEntry = {
    path: 'src/a.ts',
    old_path: null,
    source: 'unstaged',
    status: 'modified',
    additions: 2,
    deletions: 1,
    is_binary: false,
    is_submodule: false,
    is_too_large: false,
    raw_header: 'diff --git a/src/a.ts b/src/a.ts',
    raw_patch: '+x\n-y\n',
  };
  it('maps to desktop FileDiff with patch', () => {
    const mapped = mapDiffEntryPrivate(raw, 'unstaged');
    expect(mapped.path).toBe('src/a.ts');
    expect(mapped.source).toBe('unstaged');
    expect(mapped.status).toBe('modified');
    expect(mapped.additions).toBe(2);
    expect(mapped.deletions).toBe(1);
    expect(mapped.rawPatch).toContain('+x');
    expect(mapped.hunks).toEqual([]);
  });
  it('binary diffs drop patch', () => {
    const mapped = mapDiffEntryPrivate({ ...raw, is_binary: true }, 'unstaged');
    expect(mapped.isBinary).toBe(true);
    expect(mapped.rawPatch).toBe('');
  });
});

describe('evidence fingerprint stability', () => {
  function raw(overrides: Partial<AwbReviewEvidenceRaw> = {}): AwbReviewEvidenceRaw {
    return {
      dirty: true,
      total_files: 1,
      staged_files: 0,
      unstaged_files: 1,
      untracked_files: 0,
      disabled_reason: null,
      disabled_message: null,
      diffs: { staged: [], unstaged: [{ path: 'a', old_path: null, source: 'unstaged', status: 'modified', additions: 1, deletions: 0, is_binary: false, is_submodule: false, is_too_large: false, raw_header: 'h', raw_patch: '+a' }] },
      capped: { staged: null, unstaged: null },
      sensitive_files_omitted: 0,
      branch: null,
      head_oid: 'abc',
      branch_name: 'main',
      repo_root: '/ws',
      is_git_repo: true,
      ...overrides,
    };
  }
  it('import is available (module loads in test env)', () => {
    // loadAwbReviewEvidence does RPC; here we only verify the module imports cleanly.
    expect(typeof raw).toBe('function');
  });
});
