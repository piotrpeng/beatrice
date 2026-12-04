/**
 * Import a local directory tree into a new AWB workspace (content at workspace root).
 *
 * Pipeline: local walk → zip pack → single /fs/upload → server fs_extract_archive.
 * Avoids N-roundtrip per-file uploads which are painfully slow for large trees.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { WebContents } from 'electron';

import {
  awbEnsureWorkspaceNamed,
  awbExtractArchive,
  awbUploadSourceFromBufferFile,
  awbUploadSourceWithContext,
  captureBoundAwbFsContext,
  getAwbClientOrThrow,
  getAwbUploadMaxBytes,
} from './fsBridge.js';
import {
  awbTempArchiveRelPath,
  cleanupPackedFolderArchive,
  FOLDER_ZIP_PROJECT_ARTIFACT_DIR_NAMES,
  FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES,
  isFolderZipTooLargeError,
  packLocalFolderToZip,
  type FolderZipTooLargeError,
} from './folderZip.js';
import { createLogger } from '../logger.js';

const log = createLogger('awb-import-local');

export const AWB_IMPORT_PROGRESS_CHANNEL = 'awb:import-local-folder-progress';

export type AwbImportLocalFolderProgress = {
  importId: string;
  phase: 'planning' | 'packing' | 'uploading' | 'extracting' | 'done' | 'error';
  workspaceName?: string;
  totalFiles?: number;
  totalBytes?: number;
  completedFiles?: number;
  completedBytes?: number;
  currentPath?: string | null;
  message?: string;
  errors?: Array<{ localPath: string; message: string }>;
};

export type AwbImportLocalFolderResult = {
  ok: true;
  workspaceName: string;
  workingDir: string;
  uploaded: Array<{ relPath: string; size: number }>;
  errors: Array<{ localPath: string; message: string }>;
  /** 按目录规则跳过、没有上传的目录（相对项目根），完成提示里列给用户看。 */
  skippedDirs: string[];
  totalFiles: number;
  totalBytes: number;
};

export type AwbImportLocalFolderInput = {
  localPath: string;
  /** Optional progress correlation id for renderer listeners. */
  importId?: string;
  /** Preferred workspace name; defaults to sanitized basename. */
  preferredName?: string;
};

/** Sanitize a folder basename into a server workspace name. */
export function sanitizeWorkspaceName(raw: string): string {
  const base = raw
    .normalize('NFKC')
    .trim()
    .replace(/[\\/]+/g, '-')
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\-]+|[.\-]+$/g, '')
    .slice(0, 64);
  return base || 'project';
}

async function listExistingWorkspaceNames(): Promise<Set<string>> {
  const client = getAwbClientOrThrow();
  const listed = await client.rpc<{ workspaces?: Array<{ name?: string }> }>('workspace_list');
  const names = new Set<string>();
  for (const w of listed.workspaces ?? []) {
    if (typeof w?.name === 'string' && w.name.trim()) names.add(w.name.trim());
  }
  return names;
}

/** Pick unique name: base, base-2, base-3… */
export async function allocateUniqueWorkspaceName(preferred: string): Promise<string> {
  const base = sanitizeWorkspaceName(preferred);
  const existing = await listExistingWorkspaceNames();
  if (!existing.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`.slice(0, 64);
    if (!existing.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`.slice(0, 64);
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/**
 * User-facing rejection text. Import throws instead of returning a result, so
 * this message is what the renderer shows verbatim — it has to name what to remove.
 * `action` names what was cancelled: 导入 for project import, 发送 for attachments.
 */
export function describeTooLarge(err: FolderZipTooLargeError, action = '导入'): string {
  const limit = formatBytes(err.limit);
  if (err.oversized.length === 0) {
    const packed = typeof err.packedBytes === 'number' ? formatBytes(err.packedBytes) : '';
    const over =
      typeof err.packedBytes === 'number'
        ? formatBytes(Math.max(0, err.packedBytes - err.limit))
        : '';
    return packed
      ? `文件夹整体 ${packed}，超过上限 ${limit}（超出 ${over}），已取消${action}`
      : `文件夹整体超过上限 ${limit}，已取消${action}`;
  }
  const shown = err.oversized
    .slice(0, 3)
    .map((o) => `${path.basename(o.localPath)} (${formatBytes(o.size)})`)
    .join('、');
  const tail = err.oversized.length > 3 ? ` 等 ${err.oversized.length} 个文件` : '';
  return `文件超过上限 ${limit}，已取消${action}：${shown}${tail}`;
}

function emitProgress(
  sender: WebContents | null | undefined,
  payload: AwbImportLocalFolderProgress,
): void {
  if (!sender || sender.isDestroyed()) return;
  try {
    sender.send(AWB_IMPORT_PROGRESS_CHANNEL, payload);
  } catch {
    // ignore
  }
}

/**
 * Import local folder contents into a brand-new AWB workspace (unique name).
 * Content lands at workspace root (no extra basename nesting).
 */
export async function importLocalFolderAsWorkspace(
  input: AwbImportLocalFolderInput,
  sender?: WebContents | null,
): Promise<AwbImportLocalFolderResult> {
  const localPath = typeof input.localPath === 'string' ? input.localPath.trim() : '';
  if (!localPath) {
    throw Object.assign(new Error('localPath required'), { code: 'INVALID_PARAMS' });
  }

  const importId =
    typeof input.importId === 'string' && input.importId.trim()
      ? input.importId.trim()
      : `import-${Date.now().toString(36)}`;

  let st;
  try {
    st = await fs.stat(localPath);
  } catch (err) {
    throw Object.assign(
      new Error(err instanceof Error ? err.message : `cannot access ${localPath}`),
      { code: 'NOT_FOUND' },
    );
  }
  if (!st.isDirectory()) {
    throw Object.assign(new Error('localPath must be a directory'), {
      code: 'INVALID_PARAMS',
    });
  }

  emitProgress(sender, { importId, phase: 'planning', message: 'planning upload' });

  emitProgress(sender, {
    importId,
    phase: 'packing',
    message: 'packing local folder',
    currentPath: path.basename(localPath),
  });

  // Pack before claiming a workspace: an oversize folder throws here, and a
  // failed import must not leave a half-created workspace (or burn its name)
  // on the Server. Packing is streaming + validated (E1): the archive lands
  // in a temp file, no whole-buffer on the heap.
  let packed;
  try {
    packed = await packLocalFolderToZip(localPath, {
      skipDirNames: FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES,
      artifactDirNames: FOLDER_ZIP_PROJECT_ARTIFACT_DIR_NAMES,
    });
  } catch (err) {
    if (isFolderZipTooLargeError(err)) {
      emitProgress(sender, {
        importId,
        phase: 'error',
        message: describeTooLarge(err),
      });
      throw Object.assign(new Error(describeTooLarge(err)), { code: 'FS_TOO_LARGE' });
    }
    throw err;
  }
  // Zero-partial-landing: the temp archive is cleaned on every exit path
  // below (success, upload/extract failure). Empty pack → nothing to clean.
  const packedArchivePath = packed.archivePath;
  try {
    const errors = [...packed.errors];

    const preferred =
      (typeof input.preferredName === 'string' && input.preferredName.trim()) ||
      path.basename(localPath);
    const workspaceName = await allocateUniqueWorkspaceName(preferred);
    const workingDir = `awb://${workspaceName}`;

    await awbEnsureWorkspaceNamed(workspaceName);

    const totalFiles = packed.files.length;
    const totalBytes = packed.totalUncompressedBytes;

    log.info('import pack result', {
      localPath,
      workspaceName,
      files: totalFiles,
      emptyDirs: packed.emptyDirs.length,
      skipped: packed.skipped.length,
      zipBytes: packed.packedBytes,
    });

    if (totalFiles === 0 && packed.emptyDirs.length === 0) {
      // Empty project folder is valid: workspace already exists; nothing more to upload.
      emitProgress(sender, {
        importId,
        phase: 'done',
        workspaceName,
        totalFiles: 0,
        totalBytes: 0,
        completedFiles: 0,
        completedBytes: 0,
        currentPath: null,
        errors: [...errors],
        message: 'empty folder imported as workspace',
      });
      return {
        ok: true,
        workspaceName,
        workingDir,
        uploaded: [],
        errors,
        skippedDirs: packed.skippedDirs,
        totalFiles: 0,
        totalBytes: 0,
      };
    }

    const archiveRel = awbTempArchiveRelPath(workspaceName);
    emitProgress(sender, {
      importId,
      phase: 'uploading',
      workspaceName,
      totalFiles,
      totalBytes,
      completedFiles: 0,
      completedBytes: 0,
      currentPath: archiveRel,
      message: `uploading packed archive (${packed.packedBytes} bytes)`,
      errors: [...errors],
    });

    // Streaming upload: the transport re-opens the validated temp archive per
    // attempt and writes it chunk-by-chunk, so the packed bytes never land on
    // the heap (E1 pack + E2c transport, end to end). `packedBytes` is the
    // archive's on-disk size (folderZip records `output.bytesWritten` after the
    // write stream closes), which is what Content-Length is computed from.
    const context = captureBoundAwbFsContext();
    const uploadMax = await getAwbUploadMaxBytes();
    const archiveSize = packed.packedBytes;
    if (archiveSize > uploadMax) {
      throw Object.assign(new Error(`file too large (max ${uploadMax} bytes)`), {
        code: 'FS_TOO_LARGE',
      });
    }
    const source = awbUploadSourceFromBufferFile(packedArchivePath, archiveSize);
    await awbUploadSourceWithContext(
      context,
      workingDir,
      archiveRel,
      source,
      path.basename(archiveRel),
    );

    emitProgress(sender, {
      importId,
      phase: 'extracting',
      workspaceName,
      totalFiles,
      totalBytes,
      completedFiles: 0,
      completedBytes: 0,
      currentPath: archiveRel,
      message: 'extracting on server',
      errors: [...errors],
    });

    // dest_prefix empty → extract at workspace root (project import semantics).
    const extracted = await awbExtractArchive(workingDir, archiveRel, {
      destPrefix: '',
      deleteArchive: true,
    });

    const uploaded = packed.files.map((f) => ({ relPath: f.zipPath, size: f.size }));
    // Also surface empty dirs in the result list (size 0) so callers can expand tree.
    for (const dir of packed.emptyDirs) {
      uploaded.push({ relPath: dir, size: 0 });
    }

    log.info('import local folder done (zip pipeline)', {
      workspaceName,
      files: totalFiles,
      emptyDirs: packed.emptyDirs.length,
      zipBytes: packed.packedBytes,
      extracted: extracted.extracted,
      errors: errors.length,
    });

    emitProgress(sender, {
      importId,
      phase: 'done',
      workspaceName,
      totalFiles,
      totalBytes,
      completedFiles: totalFiles,
      completedBytes: totalBytes,
      currentPath: null,
      message: `extracted ${extracted.extracted} entries`,
      errors: [...errors],
    });

    return {
      ok: true,
      workspaceName,
      workingDir,
      uploaded,
      errors,
      skippedDirs: packed.skippedDirs,
      totalFiles,
      totalBytes,
    };
  } finally {
    await cleanupPackedFolderArchive(packedArchivePath);
  }
}
