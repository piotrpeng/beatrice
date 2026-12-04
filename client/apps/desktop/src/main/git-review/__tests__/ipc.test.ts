// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';

import {
  parseCommitDiffPayload,
  parseDraftAgentKind,
  parseGraphPayload,
  parseHunkPayload,
  parseImagePreviewPayload,
  parseMarkdownPreviewPayload,
  parseOpenFilePayload,
  parseTarget,
  openReviewFile,
  readReviewData,
  readReviewLocalBranches,
  runReviewFileStageOperation,
  runReviewSwitch,
} from '../ipc';
import type { FileDiff, GitReviewDeps, ReviewScope, ReviewStatus } from '../types';
import { makeProjectDraftRightSidebarSessionId } from '../../../shared/rightSidebarDraftSession';

const HEX_OID = '0123456789abcdef0123456789abcdef01234567';
const SHORT_HEX_OID = 'abc1234';

function baseDiff(patch: Partial<FileDiff> = {}): FileDiff {
  return {
    id: 'unstaged:file.txt',
    source: 'unstaged',
    path: 'file.txt',
    oldPath: null,
    status: 'modified',
    kind: 'text',
    size: 10,
    additions: 1,
    deletions: 0,
    isBinary: false,
    isSubmodule: false,
    isTooLarge: false,
    mode: { old: null, new: null },
    index: { oldOid: null, newOid: null },
    rawHeader: '',
    rawPatch: '',
    hunks: [{
      index: 0,
      header: '@@ -1 +1 @@',
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 1,
      section: '',
      lines: [],
      selectableLines: [],
      raw: '',
    }],
    error: null,
    ...patch,
  };
}

describe('git-review IPC payload guards', () => {
  it('clamps git graph skip/maxCount and requires a session', () => {
    expect(parseGraphPayload({ sessionId: 's1' })).toEqual({ sessionId: 's1', skip: 0, maxCount: 50 });
    expect(parseGraphPayload({ sessionId: 's1', skip: 50, maxCount: 999 })).toEqual({
      sessionId: 's1',
      skip: 50,
      maxCount: 200,
    });
    expect(() => parseGraphPayload({ skip: 0 })).toThrow(/\[INVALID_PARAMS\]/);
    expect(() => parseGraphPayload({ sessionId: 's1', skip: -1 })).toThrow(/\[INVALID_PARAMS\]/);
  });

  it('takes the composer engine only for a not-yet-sent draft', () => {
    const draft = makeProjectDraftRightSidebarSessionId('awb://ws-1', 'awb');
    expect(parseDraftAgentKind(draft, 'codex')).toBe('codex');
    expect(parseDraftAgentKind(draft, undefined)).toBeNull();
    expect(parseDraftAgentKind('session-uuid-1', 'codex')).toBeNull();
    expect(() => parseDraftAgentKind(draft, 'gpt')).toThrow(/\[INVALID_PARAMS\]/);
  });

  it('rejects unsafe file targets before write operations reach stageOps', () => {
    expect(() => parseTarget({ source: 'unstaged', path: '../secret.txt' })).toThrow(/\[INVALID_PARAMS\]/);
    expect(() => parseTarget({ source: 'unstaged', path: 'C:\\Users\\secret.txt' })).toThrow(/\[INVALID_PARAMS\]/);
    expect(() => parseTarget({ source: 'unstaged', path: 'file.txt', oldPath: '../old.txt' })).toThrow(/\[INVALID_PARAMS\]/);
  });

  it('rejects unsafe open-file paths before resolving the worktree file', () => {
    expect(() => parseOpenFilePayload({ sessionId: 's1', path: '../secret.txt' })).toThrow(/\[INVALID_PARAMS\]/);
    expect(() => parseOpenFilePayload({ sessionId: 's1', path: 'C:\\Users\\secret.txt' })).toThrow(/\[INVALID_PARAMS\]/);
  });

  it('rejects unsafe hunk diff paths from renderer payloads', () => {
    expect(() => parseHunkPayload({
      sessionId: 's1',
      diff: baseDiff({ path: 'docs/../secret.md' }),
      hunkIndex: 0,
    })).toThrow(/\[INVALID_PARAMS\]/);
    expect(() => parseHunkPayload({
      sessionId: 's1',
      diff: baseDiff({ oldPath: '../old.txt' }),
      hunkIndex: 0,
    })).toThrow(/\[INVALID_PARAMS\]/);
  });

  it('requires hunk ignoreWhitespace to be a strict boolean when provided', () => {
    expect(parseHunkPayload({
      sessionId: 's1',
      diff: baseDiff(),
      hunkIndex: 0,
      ignoreWhitespace: true,
    }).options).toEqual({ ignoreWhitespace: true });
    expect(() => parseHunkPayload({
      sessionId: 's1',
      diff: baseDiff(),
      hunkIndex: 0,
      ignoreWhitespace: 'true',
    })).toThrow(/\[INVALID_PARAMS\]/);
  });

  it('keeps hex diff index oids, including git abbreviations, and drops non-hex revspecs', () => {
    const image = parseImagePreviewPayload({
      sessionId: 's1',
      diff: baseDiff({
        source: 'staged',
        kind: 'binary',
        path: 'asset.png',
        index: { oldOid: SHORT_HEX_OID, newOid: HEX_OID },
      }),
    });
    const markdown = parseMarkdownPreviewPayload({
      sessionId: 's1',
      diff: baseDiff({
        path: 'README.md',
        index: { oldOid: HEX_OID, newOid: 'main:README.md' },
      }),
    });

    expect(image.request.diff.index).toEqual({ oldOid: SHORT_HEX_OID, newOid: HEX_OID });
    expect(markdown.request.diff.index).toEqual({ oldOid: HEX_OID, newOid: null });
  });

  it('rejects non-hex commit ids for commit diffs and preview requests', () => {
    expect(() => parseCommitDiffPayload({ sessionId: 's1', oid: 'HEAD' })).toThrow(/\[INVALID_PARAMS\]/);
    expect(() => parseImagePreviewPayload({
      sessionId: 's1',
      diff: baseDiff({ source: 'commit', kind: 'binary', path: 'asset.png' }),
      commitOid: 'HEAD',
    })).toThrow(/\[INVALID_PARAMS\]/);
    expect(() => parseMarkdownPreviewPayload({
      sessionId: 's1',
      diff: baseDiff({ source: 'commit', path: 'README.md' }),
      commitOid: 'feature',
    })).toThrow(/\[INVALID_PARAMS\]/);
  });
});

describe('git-review evidence failures', () => {
  it.each(['resolveScope', 'readStatus', 'readDiffs'] as const)(
    'propagates %s errors instead of manufacturing an empty non-Git result',
    async (failingStage) => {
      const failure = new Error(`${failingStage} failed`);
      const scope = { disabledReason: null, repoRoot: '/repo' } as ReviewScope;
      const status = { scope } as ReviewStatus;
      const deps: GitReviewDeps = {
        resolveScope: vi.fn(async () => {
          if (failingStage === 'resolveScope') throw failure;
          return scope;
        }),
        readStatus: vi.fn(async () => {
          if (failingStage === 'readStatus') throw failure;
          return status;
        }),
        readDiffs: vi.fn(async () => {
          if (failingStage === 'readDiffs') throw failure;
          return { staged: [], unstaged: [], capped: { staged: null, unstaged: null } };
        }),
      };

      await expect(readReviewData('s1', deps)).rejects.toBe(failure);
    },
  );
});

describe('git-review write busy gate', () => {
  it('rejects queued writes before resolving or touching a repository', async () => {
    const deps: GitReviewDeps = {
      resolveScope: vi.fn(),
      readStatus: vi.fn(),
      readDiffs: vi.fn(),
      isSessionRunning: () => true,
    };

    await expect(runReviewFileStageOperation('s1', 'stage', [
      { source: 'unstaged', path: 'file.txt', oldPath: null },
    ], deps)).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    expect(deps.resolveScope).not.toHaveBeenCalled();
  });

  it('rejects SSH workspace writes before reading status or mutating Git', async () => {
    const deps: GitReviewDeps = {
      resolveScope: vi.fn().mockResolvedValue({
        disabledReason: null,
        repoRoot: '/remote/repo',
        source: 'remote',
      } as ReviewScope),
      readStatus: vi.fn(),
      readDiffs: vi.fn(),
    };

    await expect(runReviewFileStageOperation('s1', 'stage', [
      { source: 'unstaged', path: 'file.txt', oldPath: null },
    ], deps)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(deps.readStatus).not.toHaveBeenCalled();
  });

  it('lets Kwork Server workspace writes through the queue', async () => {
    const deps: GitReviewDeps = {
      resolveScope: vi.fn().mockResolvedValue({
        disabledReason: null,
        repoRoot: '/data/operators/o1/workspaces/proj',
        source: 'remote',
        remoteKind: 'awb',
      } as ReviewScope),
      readStatus: vi.fn().mockRejectedValue(new Error('reached readStatus')),
      readDiffs: vi.fn(),
    };

    await expect(runReviewFileStageOperation('s1', 'stage', [
      { source: 'unstaged', path: 'file.txt', oldPath: null },
    ], deps)).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(deps.readStatus).toHaveBeenCalled();
  });

  it('rejects queued branch switches before resolving a repository', async () => {
    const deps: GitReviewDeps = {
      resolveScope: vi.fn(),
      readStatus: vi.fn(),
      readDiffs: vi.fn(),
      isSessionRunning: () => true,
    };

    await expect(runReviewSwitch('s1', 'main', false, false, deps)).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    expect(deps.resolveScope).not.toHaveBeenCalled();
  });

  it('rejects SSH workspace branch switches before mutating Git', async () => {
    const deps: GitReviewDeps = {
      resolveScope: vi.fn().mockResolvedValue({
        disabledReason: null,
        repoRoot: '/remote/repo',
        source: 'remote',
      } as ReviewScope),
      readStatus: vi.fn(),
      readDiffs: vi.fn(),
    };

    await expect(runReviewSwitch('s1', 'main', false, false, deps)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(deps.readStatus).not.toHaveBeenCalled();
  });

  it('lists local branches from scope without a full git status', async () => {
    const deps: GitReviewDeps = {
      resolveScope: vi.fn().mockResolvedValue({
        disabledReason: null,
        repoRoot: null,
        branch: 'main',
        isDetached: false,
      } as ReviewScope),
      readStatus: vi.fn(),
      readDiffs: vi.fn(),
    };

    const result = await readReviewLocalBranches('s1', deps);
    expect(result.currentBranch).toBe('main');
    expect(result.branches).toEqual([]);
    expect(deps.readStatus).not.toHaveBeenCalled();
    expect(deps.readDiffs).not.toHaveBeenCalled();
  });

  it('rejects opening a controlled-side file with the local shell', async () => {
    const openPath = vi.fn();
    const resolveScope = vi.fn().mockResolvedValue({
      disabledReason: null,
      repoRoot: '/remote/repo',
      source: 'remote',
    } as ReviewScope);

    await expect(openReviewFile('s1', 'file.txt', { resolveScope }, openPath))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(openPath).not.toHaveBeenCalled();
  });
});

describe('git-review hunk IPC serialization', () => {
  function parseSerializedHunk(diff: FileDiff, ignoreWhitespace = false) {
    return parseHunkPayload(JSON.parse(JSON.stringify({
      sessionId: 's1',
      diff,
      hunkIndex: diff.hunks[0].index,
      ignoreWhitespace,
    })));
  }

  it('preserves abbreviated index oids', () => {
    const diff = baseDiff({
      index: { oldOid: SHORT_HEX_OID, newOid: HEX_OID },
    });

    const parsed = parseSerializedHunk(diff);

    expect(parsed.diff.index).toEqual(diff.index);
  });

  it('preserves hidden-whitespace options and line selection', () => {
    const diff = baseDiff({
      hunks: [{
        index: 3,
        header: '@@ -1,2 +1,2 @@',
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        section: '',
        lines: [],
        selectableLines: [0, 1],
        raw: '',
      }],
    });

    const parsed = parseSerializedHunk(diff, true);

    expect(parsed.hunkIndex).toBe(3);
    expect(parsed.options).toEqual({ ignoreWhitespace: true });
    expect(parsed.diff.hunks[0].selectableLines).toEqual([0, 1]);
  });
});
