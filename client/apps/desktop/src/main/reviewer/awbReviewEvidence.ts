/**
 * awbReviewEvidence.ts —— AWB 会话 /review 的 Server 侧 git 证据。
 *
 * 本机 /review 从本地 git 读 status+diff（reviewEvidence.ts）；AWB 会话工作区在
 * Server 上，桌面读不到。这里把 Server `review_evidence` RPC 返回的扁平结构
 * 映射成本地 ReviewWorkspaceEvidence / ReviewBranchEvidence，桌面复用
 * buildReviewPrompt 组同一份 prompt。
 *
 * 证据读取只读；`uploadReviewArtifactsToSnapshot` 把本机附件上传到 Server 工作区
 * 的隔离快照目录（`.cindy-review/<runId>/`），评审员按相对路径读，等同本机评审的
 * 冻结快照语义（远端工作区是活的，但附件目录是本次评审私有、评审完清理）。
 */

import { createHash } from 'node:crypto';

import type {
  FileDiff,
  ReviewCappedDiffData,
  ReviewDiffBucket,
  ReviewDiffSummaryEntry,
} from '../../shared/gitReviewWire.js';
import type {
  ReviewArtifactLabel,
  ReviewBranchEvidence,
  ReviewContextMessage,
  ReviewWorkspaceEvidence,
} from './reviewPrompt.js';
import {
  readReviewContextFingerprint,
  readReviewVisibleRows,
  type LoadedReviewEvidence,
  type ReviewAttachmentBlock,
  type ReviewAttachmentInput,
} from './reviewEvidence.js';
import { sanitizeReviewChangeSet } from './reviewEvidenceSafety.js';
import { listTurnChangeSets, getTurnChangeSets } from '../turn-change-set/store.js';
import { visibleMessageTextForConversationSearch } from '../localDb/conversationSearch.pure.js';
import { getAwbClientOrThrow, parseAwbWorkdirParts } from '../awb/fsBridge.js';

/** Server review_evidence 返回的原始扁平结构（review_evidence.py collect_git_evidence）。 */
export interface AwbReviewEvidenceRaw {
  dirty: boolean;
  total_files: number;
  staged_files: number;
  unstaged_files: number;
  untracked_files: number;
  disabled_reason: string | null;
  disabled_message: string | null;
  diffs: { staged: AwbDiffEntry[]; unstaged: AwbDiffEntry[] };
  capped: { staged: AwbCappedBucket | null; unstaged: AwbCappedBucket | null };
  sensitive_files_omitted: number;
  branch: AwbBranchEvidence | null;
  head_oid: string | null;
  branch_name: string | null;
  repo_root: string | null;
  is_git_repo: boolean;
}

export interface AwbDiffEntry {
  path: string;
  old_path: string | null;
  source: string;
  status: string;
  additions: number;
  deletions: number;
  is_binary: boolean;
  is_submodule: boolean;
  is_too_large: boolean;
  raw_header: string;
  raw_patch?: string;
}

export interface AwbCappedBucket {
  reason: string;
  stats: { file_count: number; total_changed_lines: number; total_changed_bytes: number };
  files: Array<{
    path: string;
    old_path: string | null;
    source: string;
    status: string;
    additions: number;
    deletions: number;
    is_binary: boolean;
    is_submodule: boolean;
  }>;
}

export interface AwbBranchEvidence {
  base_ref: string;
  base_oid: string | null;
  merge_base_oid: string;
  head_oid: string | null;
  file_count: number;
  diffs: AwbDiffEntry[];
  capped: AwbCappedBucket | null;
  sensitive_files_omitted: number;
}

export interface LoadedAwbReviewEvidence {
  workspace: ReviewWorkspaceEvidence;
  workspaceFingerprint: string | null;
  branch: ReviewBranchEvidence | null;
}

const DIFF_CHANGE_KIND: Record<string, FileDiff['status']> = {
  added: 'added',
  modified: 'modified',
  deleted: 'deleted',
  renamed: 'renamed',
  copied: 'copied',
  typechange: 'typechange',
  untracked: 'untracked',
  // 桌面 FileDiff 没有 unmerged 档,冲突态按 unknown 展示。
  unmerged: 'unknown',
  unknown: 'unknown',
};

/** 供测试与外部复用：映射单条 Server diff 到桌面 FileDiff。 */
export function mapDiffEntryPrivate(entry: AwbDiffEntry, source: FileDiff['source']): FileDiff {
  return {
    id: `${source}\0${entry.path}\0${entry.old_path ?? ''}`,
    source,
    path: entry.path,
    oldPath: entry.old_path,
    status: DIFF_CHANGE_KIND[entry.status] ?? 'modified',
    kind: entry.is_binary ? 'binary' : entry.is_too_large ? 'large-text' : 'text',
    size: null,
    additions: entry.additions,
    deletions: entry.deletions,
    isBinary: entry.is_binary,
    isSubmodule: entry.is_submodule,
    isTooLarge: entry.is_too_large,
    mode: { old: null, new: null },
    index: { oldOid: null, newOid: null },
    rawHeader: entry.raw_header,
    rawPatch: entry.is_binary || entry.is_too_large ? '' : entry.raw_patch ?? '',
    hunks: [],
    error: null,
  };
}

function mapCappedBucket(
  capped: AwbCappedBucket | null,
  source: FileDiff['source'],
): ReviewCappedDiffData | null {
  if (!capped) return null;
  return {
    reason:
      capped.reason === 'file-count'
        ? 'file-count'
        : capped.reason === 'changed-lines'
          ? 'changed-lines'
          : capped.reason === 'deferred'
            ? 'deferred'
            : 'changed-bytes',
    stats: {
      fileCount: capped.stats.file_count,
      totalChangedLines: capped.stats.total_changed_lines,
      totalChangedBytes: capped.stats.total_changed_bytes,
    },
    files: capped.files.map((f): ReviewDiffSummaryEntry => ({
      id: `${source}\0${f.path}\0${f.old_path ?? ''}`,
      source,
      path: f.path,
      oldPath: f.old_path,
      status: DIFF_CHANGE_KIND[f.status] ?? 'modified',
      additions: f.additions,
      deletions: f.deletions,
      changedLines: f.additions + f.deletions,
      changedBytes: 0,
      isBinary: f.is_binary,
      isSubmodule: f.is_submodule,
    })),
  };
}

function mapDiffBucket(
  raw: AwbReviewEvidenceRaw,
): { staged: FileDiff[]; unstaged: FileDiff[]; capped: ReviewDiffBucket['capped'] } {
  const capped = {
    staged: mapCappedBucket(raw.capped.staged, 'staged'),
    unstaged: mapCappedBucket(raw.capped.unstaged, 'unstaged'),
  };
  return {
    staged: raw.diffs.staged.map((d) => mapDiffEntryPrivate(d, 'staged')),
    unstaged: raw.diffs.unstaged.map((d) => mapDiffEntryPrivate(d, 'unstaged')),
    capped: capped.staged || capped.unstaged ? capped : undefined,
  };
}

function mapBranch(raw: AwbReviewEvidenceRaw): ReviewBranchEvidence | null {
  const branch = raw.branch;
  if (!branch) return null;
  return {
    baseRef: branch.base_ref,
    baseOid: branch.base_oid,
    mergeBaseOid: branch.merge_base_oid,
    fileCount: branch.file_count,
    diffs: branch.diffs.map((d) => mapDiffEntryPrivate(d, 'branch')),
    capped: mapCappedBucket(branch.capped, 'branch'),
    sensitiveFilesOmitted: branch.sensitive_files_omitted,
  };
}

function fingerprint(raw: AwbReviewEvidenceRaw): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        headOid: raw.head_oid,
        branchName: raw.branch_name,
        dirty: raw.dirty,
        status: {
          total: raw.total_files,
          staged: raw.staged_files,
          unstaged: raw.unstaged_files,
          untracked: raw.untracked_files,
        },
        staged: raw.diffs.staged.map((d) => d.path),
        unstaged: raw.diffs.unstaged.map((d) => d.path),
        branch: raw.branch
          ? {
              baseOid: raw.branch.base_oid,
              mergeBaseOid: raw.branch.merge_base_oid,
              headOid: raw.branch.head_oid,
            }
          : null,
      }),
    )
    .digest('hex');
}

/** 拉 Server 评审证据并映射成本地类型。workdir 为 `awb://<ws>[/rel]`。 */
export async function loadAwbReviewEvidence(workdir: string): Promise<LoadedAwbReviewEvidence> {
  const { workspace, rel } = parseAwbWorkdirParts(workdir);
  const client = getAwbClientOrThrow();
  const raw = await client.rpc<AwbReviewEvidenceRaw>('review_evidence', {
    workspace,
    ...(rel ? { cwd: rel } : {}),
  });
  const bucket = mapDiffBucket(raw);
  const workspaceEvidence: ReviewWorkspaceEvidence = {
    dirty: raw.dirty,
    totalFiles: raw.total_files,
    stagedFiles: raw.staged_files,
    unstagedFiles: raw.unstaged_files,
    untrackedFiles: raw.untracked_files,
    disabledReason: (raw.disabled_reason as ReviewWorkspaceEvidence['disabledReason']) ?? null,
    diffs: { staged: bucket.staged, unstaged: bucket.unstaged, ...(bucket.capped ? { capped: bucket.capped } : {}) },
    sensitiveFilesOmitted: raw.sensitive_files_omitted,
  };
  return {
    workspace: workspaceEvidence,
    workspaceFingerprint: fingerprint(raw),
    branch: mapBranch(raw),
  };
}

/** AWB 下重新拉 Server 证据，比对指纹是否变化（verifyBeforeStart/Publish 用）。 */
export async function awbReviewWorkspaceFingerprintIsCurrent(
  workdir: string,
  expected: string | null,
): Promise<boolean> {
  if (!expected) return true;
  try {
    const current = await loadAwbReviewEvidence(workdir);
    return current.workspaceFingerprint === expected;
  } catch {
    return false;
  }
}

/** AWB 下重拉分支基线是否仍一致。 */
export async function awbReviewBranchBaselineIsCurrent(
  workdir: string,
  branch: ReviewBranchEvidence | null,
): Promise<boolean> {
  if (!branch) return true;
  try {
    const current = await loadAwbReviewEvidence(workdir);
    return (
      current.branch?.baseRef === branch.baseRef &&
      current.branch?.mergeBaseOid === branch.mergeBaseOid
    );
  } catch {
    return false;
  }
}

/** 本机附件上传到 Server 工作区隔离快照目录 `.cindy-review/<runId>/`。

 * 支持两类输入：
 * - `attachment.base64`：直接上传字节
 * - `attachment.path`（本机绝对路径）：读本地文件后上传
 * 上传成功后返回 Server 相对路径（含 worktree 前缀，评审员按 cwd 相对读取）。
 */
export async function uploadReviewArtifactsToSnapshot(input: {
  workdir: string;
  runId: string;
  attachments: ReviewAttachmentInput[];
}): Promise<{
  attachmentBlocks: ReviewAttachmentBlock[];
  artifacts: ReviewArtifactLabel[];
  serverPaths: string[];
  cleanup: () => Promise<void>;
}> {
  const { workspace, rel } = parseAwbWorkdirParts(input.workdir);
  const prefix = rel ? `${rel}/` : '';
  const snapshotDir = `${prefix}.cindy-review/${input.runId}`;
  const client = getAwbClientOrThrow();
  await client.rpc('fs_mkdir', { workspace, path: snapshotDir });

  const attachmentBlocks: ReviewAttachmentBlock[] = [];
  const artifacts: ReviewArtifactLabel[] = [];
  const serverPaths: string[] = [];
  let index = 0;
  for (const attachment of input.attachments) {
    const name = attachment.originalName || attachment.name || `attachment-${index + 1}`;
    const serverPath = `${snapshotDir}/${name}`;
    let bytes: Buffer;
    if (attachment.base64) {
      bytes = Buffer.from(attachment.base64, 'base64');
    } else if (attachment.path && /^[a-zA-Z]:[\\/]/.test(attachment.path.replace(/\\/g, '/'))) {
      const fs = await import('node:fs/promises');
      bytes = await fs.readFile(attachment.path);
    } else {
      index += 1;
      continue;
    }
    await client.rpc('fs_write_bytes', {
      workspace,
      path: serverPath,
      content_base64: bytes.toString('base64'),
    });
    const isImage = attachment.category === 'image';
    attachmentBlocks.push({
      type: isImage ? 'image' : 'file',
      path: serverPath,
      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
      originalName: name,
    });
    artifacts.push({ kind: isImage ? 'image' : 'file', label: name });
    serverPaths.push(serverPath);
    index += 1;
  }
  if (index === 0) {
    await client.rpc('fs_delete', { workspace, path: snapshotDir }).catch(() => undefined);
  }
  return {
    attachmentBlocks,
    artifacts,
    serverPaths,
    cleanup: async () => {
      await client.rpc('fs_delete', { workspace, path: snapshotDir }).catch(() => undefined);
    },
  };
}

/** AWB 评审上下文由调用方复用本机 SQLite（reviewEvidence.readReviewVisibleRows）读取，
 *  这里不需要额外实现。 */

/** 供 register.ts 复用：把 Server 相对路径转成 prompt 可见的相对路径提示。 */
export function awbSnapshotRelPath(workdir: string, serverPath: string): string {
  const { rel } = parseAwbWorkdirParts(workdir);
  const base = rel ? `${rel}/` : '';
  if (!base) return serverPath;
  if (serverPath.startsWith(base)) return serverPath.slice(base.length);
  return serverPath;
}

/** AWB 评审证据装载入口：本机 context/changeSet + Server git 证据 + 附件上传快照。 */
export async function loadAwbReviewEvidenceAll(input: {
  sourceSessionId: string;
  workingDir: string;
  runId: string;
  focus?: string;
  attachments: ReviewAttachmentInput[];
}): Promise<{ evidence: LoadedReviewEvidence; cleanup: () => Promise<void> }> {
  const { sourceSessionId, workingDir, runId, focus, attachments } = input;
  const visibleRows = await readReviewVisibleRows(sourceSessionId);
  const context: ReviewContextMessage[] = visibleRows
    .map((row) => ({
      role: row.role as 'user' | 'assistant',
      text: visibleMessageTextForConversationSearch(row.role, row.content),
    }))
    .filter((message) => message.text.length > 0);
  const contextFingerprint = await readReviewContextFingerprint(sourceSessionId);

  const summaries = await listTurnChangeSets(sourceSessionId);
  const latestSummary =
    summaries.length > 0 ? [...summaries].sort((a, b) => b.completedAt - a.completedAt)[0] : null;
  const rawChangeSet = latestSummary
    ? ((await getTurnChangeSets(sourceSessionId, [latestSummary.id]))[0] ?? null)
    : null;
  const changeSet = sanitizeReviewChangeSet(rawChangeSet).value;

  const remote = await loadAwbReviewEvidence(workingDir);
  const { workspace, workspaceFingerprint, branch } = remote;

  // 附件：base64 直接随 prompt（评审员能读）；本机绝对路径上传快照目录。
  const attachmentBlocks: ReviewAttachmentBlock[] = [];
  const artifacts: ReviewArtifactLabel[] = [];
  const reviewReadPaths: string[] = [];
  let focusPath: string | null = null;
  let snapshotCleanup: (() => Promise<void>) | null = null;

  const localPathAttachments = attachments.filter(
    (a) =>
      a.path &&
      /^[a-zA-Z]:[\\/]/.test(a.path.replace(/\\/g, '/')) &&
      !a.path.startsWith('awb://'),
  );
  const inlineAttachments = attachments.filter((a) => a.base64);
  for (const attachment of inlineAttachments) {
    const isImage = attachment.category === 'image';
    attachmentBlocks.push({
      type: isImage ? 'image' : 'file',
      base64: attachment.base64,
      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
      originalName: attachment.originalName || attachment.name,
    });
    artifacts.push({ kind: isImage ? 'image' : 'file', label: attachment.originalName || attachment.name });
  }
  if (localPathAttachments.length > 0) {
    const uploaded = await uploadReviewArtifactsToSnapshot({
      workdir: workingDir,
      runId,
      attachments: localPathAttachments,
    });
    snapshotCleanup = uploaded.cleanup;
    attachmentBlocks.push(...uploaded.attachmentBlocks);
    artifacts.push(...uploaded.artifacts);
    reviewReadPaths.push(...uploaded.serverPaths);
  }

  // focus：工作区相对路径原样给 prompt（focusPath=null → buildReviewPrompt 用 request.focus）；
  // 本机绝对路径 → 上传快照后 focusPath 指 Server 相对路径。
  const cleanFocus = (focus ?? '').trim();
  if (cleanFocus && /^[a-zA-Z]:[\\/]/.test(cleanFocus.replace(/\\/g, '/'))) {
    const uploaded = await uploadReviewArtifactsToSnapshot({
      workdir: workingDir,
      runId,
      attachments: [{ name: cleanFocus.split(/[\\/]/).pop() || 'focus', path: cleanFocus }],
    });
    snapshotCleanup = uploaded.cleanup;
    focusPath = uploaded.serverPaths[0] ?? null;
    if (focusPath) reviewReadPaths.push(focusPath);
  }

  return {
    evidence: {
      context,
      contextFingerprint,
      workspace,
      workspaceFingerprint,
      branch,
      changeSet,
      artifacts,
      artifactExcerpts: [],
      artifactWarnings: [],
      attachmentBlocks,
      readRoots: [],
      reviewReadPaths,
      focusPath,
      artifactsOmitted: false,
    },
    cleanup: async () => {
      await snapshotCleanup?.();
    },
  };
}
