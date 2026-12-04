/**
 * Upload controller-local files into an AWB workspace for composer attachments.
 * After upload, attachment paths become workspace-relative so remote Claude can Read them.
 */

import { AWB_REMOTE_HOST_ID } from '@/../shared/awbProfile';
import { extractExt, getMimeType, categorizeFile, categorizeByFilename } from '@/lib/fileTypes';
import type { AttachedFile } from '@/lib/fileTypes';

export const AWB_COMPOSER_UPLOAD_DIR = 'uploads';

function createUploadId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `awb_up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
  );
}

function basename(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || p;
}

export function buildAttachedFromRemote(
  relPath: string,
  size: number,
  localNameHint?: string,
): AttachedFile {
  const name = localNameHint || basename(relPath);
  const ext = extractExt(name) || extractExt(relPath) || '';
  const category = (ext ? categorizeFile(ext) : null) ?? categorizeByFilename(name) ?? 'file';
  const mimeType = getMimeType(ext, category);
  return {
    id: globalThis.crypto?.randomUUID?.() ?? `att_${Date.now()}_${Math.random()}`,
    name,
    // Workspace-relative path — remote Claude Read tool resolves under workspace root.
    path: relPath.replace(/\\/g, '/'),
    ext,
    size,
    category,
    mimeType,
    originalName: name,
  };
}

export interface AwbComposerUploadResult {
  attachments: AttachedFile[];
  errors: Array<{ localPath: string; message: string }>;
}

/**
 * Upload local absolute paths into `workdir` under `uploads/`.
 * Returns AttachedFile rows with workspace-relative paths.
 */
export async function uploadLocalPathsToAwbWorkspace(params: {
  workdir: string;
  localPaths: string[];
  /** Map local absolute path → original display name (optional). */
  nameByLocalPath?: Map<string, string>;
}): Promise<AwbComposerUploadResult> {
  const { workdir, localPaths, nameByLocalPath } = params;
  if (!workdir?.trim() || localPaths.length === 0) {
    return { attachments: [], errors: [] };
  }
  const uploadId = createUploadId();
  const res = await window.electronAPI.fileBrowser.uploadLocal({
    uploadId,
    workdir,
    remoteHostId: AWB_REMOTE_HOST_ID,
    destDir: AWB_COMPOSER_UPLOAD_DIR,
    localPaths,
  });
  if (!res.ok) {
    return {
      attachments: [],
      errors: localPaths.map((localPath) => ({
        localPath,
        message: res.message || 'upload failed',
      })),
    };
  }
  const attachments = (res.uploaded ?? []).map((u) =>
    buildAttachedFromRemote(
      u.relPath,
      u.size,
      nameByLocalPath?.get(
        // try exact and normalized separators
        localPaths.find(
          (p) => p === u.relPath || p.replace(/\\/g, '/').endsWith(`/${basename(u.relPath)}`),
        ) ?? '',
      ) ||
        nameByLocalPath?.get(
          localPaths.find((p) => basename(p) === basename(u.relPath)) ?? '',
        ),
    ),
  );
  // Prefer original File.name when basename matches.
  for (const att of attachments) {
    for (const [localPath, name] of nameByLocalPath ?? []) {
      if (basename(localPath) === basename(att.path) || basename(localPath) === att.name) {
        att.name = name;
        att.originalName = name;
        break;
      }
    }
  }
  return {
    attachments,
    errors: res.errors ?? [],
  };
}

/**
 * Resolve FileList → local absolute paths via Electron bridge, then upload to AWB.
 */
export async function uploadComposerFilesToAwbWorkspace(params: {
  workdir: string;
  files: FileList | readonly File[];
}): Promise<AwbComposerUploadResult> {
  const nameByLocalPath = new Map<string, string>();
  const localPaths: string[] = [];
  for (const f of Array.from(params.files)) {
    let filePath = '';
    try {
      filePath = window.electronAPI.getFilePath(f);
    } catch {
      filePath = (f as File & { path?: string }).path ?? '';
    }
    if (!filePath) {
      return {
        attachments: [],
        errors: [{ localPath: f.name, message: 'local path unavailable' }],
      };
    }
    localPaths.push(filePath);
    nameByLocalPath.set(filePath, f.name);
  }
  return uploadLocalPathsToAwbWorkspace({
    workdir: params.workdir,
    localPaths,
    nameByLocalPath,
  });
}
