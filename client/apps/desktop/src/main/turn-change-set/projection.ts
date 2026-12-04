import path from 'node:path';
import type { PersistedTurnChangeSetV1, TurnChangeFileSummary, TurnChangeIncompleteReason, TurnChangeSetDetail, TurnChangeSetSummary, TurnChangeWorkspaceState } from '../../shared/turnChangeSet.js';
import { TURN_CHANGE_SET_MAX_DIFF_BYTES } from '../../shared/turnChangeSet.js';
import type { FileDiff } from '../../shared/gitReviewWire.js';
import { parseGitDiffs } from '../git-review/diffParser.js';
import { detectSensitivePath } from '../security/sensitivePath.js';

export const MAX_SUMMARY_FILES = 50;
export function safeRelativeTarget(cwd: string, targetPath: string, pathFlavor: 'native' | 'posix' = 'native'): { absolutePath: string; relativePath: string } | null {
  if (!cwd || !targetPath) return null;
  if (pathFlavor === 'posix' && (targetPath.includes('\\') || /^[a-z]:/i.test(targetPath))) return null;
  const paths = pathFlavor === 'posix' ? path.posix : path;
  const root = paths.resolve(cwd);
  const absolutePath = paths.resolve(root, targetPath);
  const relativePath = paths.relative(root, absolutePath);
  if (relativePath === '' || relativePath === '..' || relativePath.startsWith(`..${paths.sep}`) || paths.isAbsolute(relativePath)) return null;
  return { absolutePath, relativePath: relativePath.split(paths.sep).join('/') };
}

export function parseDiffs(idPrefix: string, unifiedDiff: string): FileDiff[] {
  return parseGitDiffs(unifiedDiff, { source: 'turn', idPrefix }).map(diff => ({ ...diff,
    status: diff.status !== 'unknown' ? diff.status : diff.hunks.length > 0 || diff.isBinary ? 'modified' : 'unknown' }));
}
export function summarizeDiffs(diffs: FileDiff[]): TurnChangeFileSummary[] {
  return diffs.map(({ id, path, oldPath, status, additions, deletions }) => ({ id, path, oldPath, status, additions, deletions }));
}

export function filterSensitiveDiffBlocks(pending: { id: string; cwd: string; incompleteReasons: Set<TurnChangeIncompleteReason> }, unifiedDiff: string, pathFlavor: 'native' | 'posix' = 'native'): string {
  const blocks = unifiedDiff.split(/(?=^diff --git )/m).filter(Boolean);
  if (blocks.length === 0) return unifiedDiff;
  const safe: string[] = [];
  for (const block of blocks) {
    const files = parseDiffs(pending.id, block);
    if (files.length !== 1 || files.some(file => !file.path || !safeRelativeTarget(pending.cwd, file.path, pathFlavor) ||
      (file.oldPath !== null && (!file.oldPath || !safeRelativeTarget(pending.cwd, file.oldPath, pathFlavor))))) {
      pending.incompleteReasons.add('outside-workspace'); continue;
    }
    if (files.some(file => detectSensitivePath(file.path, { allowEnvTemplates: true }) ||
      (file.oldPath && detectSensitivePath(file.oldPath, { allowEnvTemplates: true })))) pending.incompleteReasons.add('sensitive-file');
    else safe.push(block);
  }
  return safe.join('');
}

export function projectTurnChangeSet(input: Omit<PersistedTurnChangeSetV1, 'version' | 'files' | 'state'> & { terminalState: 'complete' | 'partial' }, pathFlavor: 'native' | 'posix' = 'native'): PersistedTurnChangeSetV1 {
  const reasons = new Set(input.incompleteReasons);
  if (input.terminalState === 'partial') reasons.add('turn-failed');
  let unifiedDiff = filterSensitiveDiffBlocks({ ...input, incompleteReasons: reasons }, input.unifiedDiff, pathFlavor);
  if (Buffer.byteLength(unifiedDiff, 'utf8') > TURN_CHANGE_SET_MAX_DIFF_BYTES) { reasons.add('diff-too-large'); unifiedDiff = ''; }
  const { terminalState, ...identity } = input;
  return { ...identity, version: 1, unifiedDiff, files: summarizeDiffs(parseDiffs(input.id, unifiedDiff)),
    state: terminalState === 'complete' && !reasons.size ? 'complete' : 'partial', incompleteReasons: [...reasons] };
}

export function summarizeTurnChangeSet(value: PersistedTurnChangeSetV1, workspaceState: TurnChangeWorkspaceState, isReversible: boolean): TurnChangeSetSummary {
  const { id, sessionId, anchorClientId, provider, providerTurnId, cwd, state, incompleteReasons, createdAt, completedAt } = value;
  return { id, sessionId, anchorClientId, provider, providerTurnId, cwd, state, incompleteReasons, createdAt, completedAt,
    workspaceState, isReversible, files: value.files.slice(0, MAX_SUMMARY_FILES), fileCount: value.files.length,
    additions: value.files.reduce((sum, file) => sum + file.additions, 0), deletions: value.files.reduce((sum, file) => sum + file.deletions, 0) };
}

export function detailTurnChangeSet(value: PersistedTurnChangeSetV1, workspaceState: TurnChangeWorkspaceState = 'applied', isReversible = false): TurnChangeSetDetail {
  return { ...summarizeTurnChangeSet(value, workspaceState, isReversible), diffs: parseDiffs(value.id, value.unifiedDiff) };
}
