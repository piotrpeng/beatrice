/**
 * Stage controller-local attachment bytes into the AWB workspace before the
 * Server-side agent (Claude Code / Codex) sees the user message.
 *
 * Why: normalizeUserMessage rewrites cindy-media:// / xdt-image:// / base64 into
 * desktop absolute paths (Windows userData blob store). Folder @mentions also
 * carry raw controller paths. The remote container cannot read those paths.
 *
 * Contract:
 *   - Upload local-only image/file/mention blocks into workspace `uploads/`
 *   - Directories are pack→upload→extract (same as file-browser AWB folder path)
 *   - Rewrite block.path to a remote-absolute path when workspace_get works
 *   - Images keep their desktop path only when the engine inlines bytes on the
 *     controller (see StageAwbAttachmentOptions); otherwise they are rewritten too
 *   - Leave already-remote / workspace-relative paths (optionally promote to abs)
 *   - Fail the send if any local attachment cannot be staged (do not half-send)
 */
import path from 'node:path';
import { promises as fs } from 'node:fs';

import { claimFreeName, isWorkspaceRelativeAttachmentPath } from '../../shared/attachmentNaming.js';
export { isWorkspaceRelativeAttachmentPath } from '../../shared/attachmentNaming.js';
import { createLogger } from '../logger.js';
import * as cindyMediaBlobStore from '../cindy-media/blobStore.js';
import * as imageCacheStore from '../imageCacheStore.js';
import {
  awbUploadBytes,
  awbUploadSourceFromBufferFile,
  awbUploadSourceWithContext,
  captureBoundAwbFsContext,
  awbExtractArchive,
  awbCreateFolder,
  awbEnsureWorkspaceNamed,
  awbListDir,
  getAwbUploadMaxBytes,
  getAwbClientOrThrow,
  isAwbNotFoundError,
  awbWorkdirScope,
} from './fsBridge.js';
import {
  cleanupPackedFolderArchive,
  awbTempArchiveRelPath,
  FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES,
  isFolderZipTooLargeError,
  packLocalFolderToZip,
} from './folderZip.js';
import { describeTooLarge } from './importLocalFolder.js';

const log = createLogger('awb/stage-attachments');

export const AWB_STAGED_UPLOAD_DIR = 'uploads';

/** Best-effort Server absolute workspace root (for @path mentions on remote Claude). */
async function resolveAwbWorkspaceAbsRoot(workspace: string): Promise<string | null> {
  try {
    const client = getAwbClientOrThrow();
    const got = await client.rpc<{ path?: string }>('workspace_get', { name: workspace });
    const p = typeof got?.path === 'string' ? got.path.trim() : '';
    return p || null;
  } catch (err) {
    log.debug('workspace_get for staged abs path failed; using relative path', {
      workspace,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Caller-relative path → the absolute path the Server-side agent must use.
 *
 * Must carry the worktree sub-path (`awb://<ws>/.kwork-worktrees/<name>`):
 * Server fs_* paths are workspace-root relative, and the same relative path also
 * exists in the main checkout. Without the prefix the agent opens/edits the main
 * checkout while the bytes were staged inside the worktree (or not found at all).
 */
function toRemoteAgentPath(
  relPath: string,
  workspaceAbsRoot: string | null,
  workspaceRel: string,
): string {
  const rel = [workspaceRel, relPath]
    .map((p) => p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, ''))
    .filter(Boolean)
    .join('/');
  if (!workspaceAbsRoot) return rel;
  const root = workspaceAbsRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  return `${root}/${rel}`;
}

type AttachmentBlock = {
  type?: unknown;
  path?: unknown;
  base64?: unknown;
  mimeType?: unknown;
  originalName?: unknown;
  originalPath?: unknown;
  name?: unknown;
  kind?: unknown;
  [k: string]: unknown;
};

type UserMessageShape =
  | string
  | {
      type?: unknown;
      content?: unknown;
    };

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
};

/** image / file / mention — all can carry a path the remote agent must open. */
function isAttachmentBlock(block: unknown): block is AttachmentBlock {
  if (!block || typeof block !== 'object') return false;
  const type = (block as AttachmentBlock).type;
  return type === 'image' || type === 'file' || type === 'mention';
}


/** 桌面托管目录标记：Linux 桌面的 userData 在 /home/<用户>/.config 下，不能被远端根白名单当成 Server 路径。 */
function hasControllerStoreMarker(norm: string): boolean {
  return (
    norm.startsWith('/tmp/cindy-') ||
    norm.includes('/cindy-attachments/') ||
    norm.includes('/cindy-media/') ||
    norm.includes('/AppData/') ||
    norm.includes('/Kwork/') ||
    norm.includes('/KworkGlobal/') ||
    norm.includes('/KworkDev/') ||
    norm.includes('/KworkGlobal/') ||
    norm.includes('/Cindy/')
  );
}

/** Known remote absolute roots (AWB / typical Linux remote workspaces). */
export function isRemoteAbsoluteAttachmentPath(p: string): boolean {
  const s = p.trim().replace(/\\/g, '/');
  if (!s.startsWith('/')) return false;
  if (hasControllerStoreMarker(s)) return false;
  return (
    s.startsWith('/data/operators/') ||
    s.startsWith('/data/') ||
    s.startsWith('/workspace/') ||
    s.startsWith('/workspaces/') ||
    s.startsWith('/home/') ||
    s.startsWith('/root/') ||
    s.startsWith('/opt/') ||
    s.startsWith('/srv/') ||
    s.startsWith('/var/lib/') ||
    s.startsWith('/mnt/') ||
    s.startsWith('/media/')
  );
}

/** Controller-local media refs / absolute paths that the remote agent cannot open. */
export function isControllerLocalAttachmentRef(ref: string): boolean {
  const s = ref.trim();
  if (!s) return false;
  if (s.startsWith('cindy-media://')) return true;
  if (s.startsWith('xdt-image://') || s.startsWith('xdt-file://') || s.startsWith('xdt-video://')) {
    return true;
  }
  if (s.startsWith('clipboard://')) return true;
  if (s.startsWith('file://')) return true;
  const norm = s.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(norm)) return true;
  if (norm.startsWith('//')) return true; // UNC
  if (hasControllerStoreMarker(norm)) return true;
  // Already on the remote host — do not re-stage / re-read on the controller.
  if (isRemoteAbsoluteAttachmentPath(norm)) return false;
  if (
    norm.startsWith('/Users/') ||
    norm.startsWith('/var/folders/') ||
    norm.startsWith('/private/var/folders/')
  ) {
    return true;
  }
  // Other unix absolute paths on a mac/linux controller (temp materializations).
  // Only treat as local when they look like controller temp/home — not remote roots
  // (already excluded above).
  if (norm.startsWith('/tmp/') || norm.startsWith('/private/tmp/')) return true;
  return false;
}

/**
 * 上传名清洗:只去掉路径分隔符、控制字符和 Windows 非法字符(副本会被下载回
 * 桌面),其余原样保留——中文 / 日文 / 西里尔文件名都要能活下来。
 */
function sanitizeBasename(name: string): string {
  const base = name.replace(/\\/g, '/').split('/').pop() || 'attachment.bin';
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim();
  return cleaned.slice(0, 120) || 'attachment.bin';
}

function extFromMime(mimeType: string | undefined): string {
  if (!mimeType) return '';
  return EXT_BY_MIME[mimeType] ?? '';
}

function pickRemoteName(block: AttachmentBlock, fallbackExt: string): string {
  const original =
    (typeof block.originalName === 'string' && block.originalName) ||
    (typeof block.name === 'string' && block.name) ||
    (typeof block.path === 'string' && !String(block.path).includes('://')
      ? path.basename(String(block.path))
      : '') ||
    '';
  let name = sanitizeBasename(original || `attachment${fallbackExt || '.bin'}`);
  if (!path.extname(name) && fallbackExt) name = `${name}${fallbackExt}`;
  return name;
}

function localFsPathFromRef(ref: string): string | null {
  if (!ref) return null;
  if (ref.startsWith('file://')) {
    return decodeURIComponent(ref.replace(/^file:\/\//, '').replace(/^\/([A-Za-z]:)/, '$1'));
  }
  if (ref.includes('://')) return null;
  const norm = ref.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(norm) || norm.startsWith('//')) return ref;
  if (isControllerLocalAttachmentRef(ref) && !ref.includes('://')) return ref;
  return null;
}

type ResolvedAttachment = { mimeType?: string; name: string; size: number } & (
  | { bytes: Uint8Array }
  | { localPath: string }
);

/** Stat only — the bytes stream off disk at upload time, never whole into the heap. */
async function localFileAttachment(
  absPath: string,
  mimeType: string | undefined,
  name: string,
): Promise<ResolvedAttachment> {
  const st = await fs.stat(absPath);
  if (!st.isFile()) throw new Error(`not a file: ${path.basename(absPath)}`);
  return { localPath: absPath, size: st.size, mimeType, name };
}

async function resolveLocalAttachment(block: AttachmentBlock): Promise<ResolvedAttachment | null> {
  const mimeType = typeof block.mimeType === 'string' ? block.mimeType : undefined;
  const fallbackExt = extFromMime(mimeType);

  // 1) Inline base64 (F6 / uncached paste) — prefer before path so we don't need a local file.
  if (typeof block.base64 === 'string' && block.base64) {
    const bytes = Buffer.from(block.base64, 'base64');
    return { bytes, size: bytes.byteLength, mimeType, name: pickRemoteName(block, fallbackExt || '.bin') };
  }

  const rawPath = typeof block.path === 'string' ? block.path : '';
  if (!rawPath) return null;

  // 2) Managed media URLs → resolveSafe absolute path.
  if (rawPath.startsWith('cindy-media://')) {
    const resolved = cindyMediaBlobStore.resolveSafe(rawPath);
    return localFileAttachment(
      resolved.absPath,
      mimeType ?? resolved.mimeType,
      pickRemoteName(block, path.extname(resolved.absPath) || fallbackExt),
    );
  }
  if (rawPath.startsWith('xdt-image://')) {
    const resolved = imageCacheStore.resolveSafe(rawPath);
    return localFileAttachment(
      resolved.absPath,
      mimeType ?? resolved.mimeType,
      pickRemoteName(block, path.extname(resolved.absPath) || fallbackExt),
    );
  }

  // 3) Plain absolute / temp path (normalizeUserMessage materialization / mention chips).
  const fsPath = localFsPathFromRef(rawPath);
  if (fsPath) {
    return localFileAttachment(fsPath, mimeType, pickRemoteName(block, path.extname(fsPath) || fallbackExt));
  }

  return null;
}

/**
 * `uploads/` 里已占用的名字。附件用原名落盘,重名时按 `名字 (2).ext` 让号——
 * 用户和远端 Claude 看到的都得是那个文件本来的名字。整条消息只列一次目录。
 */
async function loadTakenUploadNames(workdir: string): Promise<Set<string>> {
  try {
    const entries = await awbListDir(workdir, AWB_STAGED_UPLOAD_DIR);
    return new Set(entries.map((e) => e.name));
  } catch (err) {
    // uploads/ 还不存在是最常见的情况(工作区第一次收附件)。
    if (!isAwbNotFoundError(err)) {
      log.debug('listing uploads/ for name collision check failed; uploading under plain names', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return new Set();
  }
}

function stagedRelPath(name: string, taken: Set<string>): string {
  return `${AWB_STAGED_UPLOAD_DIR}/${claimFreeName(sanitizeBasename(name), taken)}`;
}

async function stageLocalDirectory(
  workdir: string,
  localDir: string,
  displayName: string,
  taken: Set<string>,
): Promise<string> {
  const base = sanitizeBasename(displayName || path.basename(localDir) || 'folder');
  const destRel = stagedRelPath(base, taken);
  // E1: streaming pack into a temp file; every exit path below cleans it.
  const packed = await packLocalFolderToZip(localDir, {
    skipDirNames: FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES,
  });
  const packedArchivePath = packed.archivePath;
  try {
    if (packed.files.length === 0 && packed.emptyDirs.length === 0) {
      await awbCreateFolder(workdir, destRel);
      return destRel;
    }
    const archiveRel = awbTempArchiveRelPath(base);
    // E2c: stream the packed archive off disk straight into the multipart
    // transport — the whole zip never enters the main-process heap. `packedBytes`
    // is the WriteStream byte count for exactly this file (same value the packer
    // returned and validated), so it is the Content-Length the transport uses.
    const context = captureBoundAwbFsContext();
    const uploadMax = await getAwbUploadMaxBytes();
    const archiveSize = packed.packedBytes;
    if (archiveSize > uploadMax) {
      // 与 packLocalFolderToZip 的整包超限同形,调用方能按同一套文案报给用户。
      throw Object.assign(new Error(`file too large (max ${uploadMax} bytes)`), {
        code: 'FS_TOO_LARGE',
        oversized: [],
        limit: uploadMax,
        packedBytes: archiveSize,
      });
    }
    const source = awbUploadSourceFromBufferFile(packedArchivePath, archiveSize);
    await awbUploadSourceWithContext(context, workdir, archiveRel, source, path.basename(archiveRel));
    await awbExtractArchive(workdir, archiveRel, {
      destPrefix: destRel,
      deleteArchive: true,
    });
    try {
      await awbCreateFolder(workdir, destRel);
    } catch {
      // parent may already exist from extract
    }
    return destRel;
  } finally {
    await cleanupPackedFolderArchive(packedArchivePath);
  }
}

/**
 * Upload controller-local attachment blocks into the AWB workspace and rewrite
 * their path to a path the remote agent can Read.
 */
export interface StageAwbAttachmentOptions {
  /**
   * 本引擎的发送链路是否会在**桌面端**把图片字节读出来内联进请求(Claude / Pi 是,
   * Codex 不是;判据在 maker-core `agentInlinesControllerImageBytes`)。
   *
   * 为真时图片保留桌面本机路径,交给那条内联链路读字节;为假时图片与其它附件一样
   * 改写成工作区 Server 路径 —— 引擎只会把路径原样交给 Server 自己去读,留桌面路径
   * 等于让 Server 去读一个 Windows 路径,读不到且不报错。
   */
  canInlineImagesOnController: boolean;
}

export async function stageAwbLocalAttachments(
  workdir: string,
  message: UserMessageShape,
  options: StageAwbAttachmentOptions,
): Promise<UserMessageShape> {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return message;
  if (!Array.isArray(message.content)) return message;

  const content = message.content as unknown[];
  let changed = false;
  const out: unknown[] = [];
  // 批次开头 ensure 一次工作区，逐附件上传不再重复打 workspace_list。
  // worktree 会话的 workdir 带 `.kwork-worktrees/<name>` 子路径：Server RPC 收
  // 工作区根相对路径，上传由 awbRpcPath 补前缀；改写给 agent 的绝对路径同样要补。
  const { workspace, rel: workspaceRel } = awbWorkdirScope(workdir);
  await awbEnsureWorkspaceNamed(workspace, { createIfMissing: false });
  // Resolve once per message: absolute Server path makes @"…" mentions robust
  // even if Claude cwd drifts from the workspace root.
  let workspaceAbsRoot: string | null | undefined;
  // Resolve once per message: Server 上传上限(Web 管理端可配置 upload.max_bytes)。
  const uploadMax = await getAwbUploadMaxBytes();

  const ensureWorkspaceAbsRoot = async (): Promise<string | null> => {
    if (workspaceAbsRoot !== undefined) return workspaceAbsRoot;
    workspaceAbsRoot = await resolveAwbWorkspaceAbsRoot(workspace);
    return workspaceAbsRoot;
  };

  // 只在真有附件要暂存时才列 uploads/;纯文本消息不多打一次 RPC。
  let takenUploadNames: Set<string> | undefined;
  const ensureTakenUploadNames = async (): Promise<Set<string>> => {
    if (!takenUploadNames) takenUploadNames = await loadTakenUploadNames(workdir);
    return takenUploadNames;
  };

  for (const raw of content) {
    if (!isAttachmentBlock(raw)) {
      out.push(raw);
      continue;
    }

    const block = { ...raw } as AttachmentBlock;
    const pathStr = typeof block.path === 'string' ? block.path : '';
    const hasBase64 = typeof block.base64 === 'string' && !!block.base64;

    // Already a remote absolute path — leave alone.
    if (pathStr && isRemoteAbsoluteAttachmentPath(pathStr) && !hasBase64) {
      out.push(block);
      continue;
    }

    // Already a workspace-relative path from composer upload — promote to abs
    // remote path when possible so Claude Read/@mention works reliably.
    if (pathStr && isWorkspaceRelativeAttachmentPath(pathStr) && !hasBase64) {
      const root = await ensureWorkspaceAbsRoot();
      const remotePath = toRemoteAgentPath(pathStr, root, workspaceRel);
      if (remotePath !== pathStr) {
        block.path = remotePath;
        changed = true;
      }
      out.push(block);
      continue;
    }

    // Nothing local to stage (e.g. empty / unsupported).
    const needsStage =
      hasBase64 ||
      (pathStr && isControllerLocalAttachmentRef(pathStr)) ||
      (pathStr.startsWith('clipboard://') && hasBase64);

    if (!needsStage) {
      out.push(block);
      continue;
    }

    // Directory mention / folder drop: pack → upload → extract.
    const localPath = localFsPathFromRef(pathStr);
    if (localPath && !hasBase64) {
      let isDirectory = false;
      try {
        isDirectory = (await fs.stat(localPath)).isDirectory();
      } catch (err) {
        // Unreadable — fall through to file byte staging, which reports it.
        log.debug('local path stat for dir stage failed; trying file stage', {
          path: pathStr.slice(0, 120),
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (isDirectory) {
        const displayName =
          (typeof block.originalName === 'string' && block.originalName) ||
          (typeof block.name === 'string' && block.name) ||
          path.basename(localPath);
        let relPath: string;
        try {
          relPath = await stageLocalDirectory(
            workdir,
            localPath,
            displayName,
            await ensureTakenUploadNames(),
          );
        } catch (err) {
          log.warn('AWB folder attachment stage failed', {
            path: pathStr.slice(0, 120),
            error: err instanceof Error ? err.message : String(err),
          });
          const tooLarge = isFolderZipTooLargeError(err);
          throw Object.assign(
            new Error(
              tooLarge
                ? describeTooLarge(err, '发送')
                : `文件夹上传到远程工作区失败：${err instanceof Error ? err.message : String(err)}`,
            ),
            { code: tooLarge ? 'AWB_ATTACHMENT_TOO_LARGE' : 'AWB_ATTACHMENT_STAGE_FAILED' },
          );
        }
        const root = await ensureWorkspaceAbsRoot();
        const remotePath = toRemoteAgentPath(relPath, root, workspaceRel);
        log.info('staged local directory into AWB workspace', {
          localPath: localPath.slice(0, 160),
          relPath,
          remotePath,
        });
        block.path = remotePath;
        if (typeof block.originalPath === 'string') delete block.originalPath;
        // Keep mention kind=dir if present; file/image blocks become path refs.
        changed = true;
        out.push(block);
        continue;
      }
    }

    let resolved: ResolvedAttachment | null;
    try {
      resolved = await resolveLocalAttachment(block);
    } catch (err) {
      log.warn('AWB attachment resolve failed', {
        path: pathStr.slice(0, 120),
        error: err instanceof Error ? err.message : String(err),
      });
      throw Object.assign(
        new Error(
          `无法读取本地附件以上传到远程工作区：${err instanceof Error ? err.message : String(err)}`,
        ),
        { code: 'AWB_ATTACHMENT_STAGE_FAILED' },
      );
    }

    if (!resolved) {
      // Clipboard placeholder with no bytes — drop like normalizeUserMessage.
      if (pathStr.startsWith('clipboard://')) {
        log.warn('dropping clipboard placeholder without bytes for AWB stage');
        changed = true;
        continue;
      }
      out.push(block);
      continue;
    }

    if (resolved.size > uploadMax) {
      throw Object.assign(
        new Error(`附件过大，无法上传到远程工作区（max ${uploadMax} bytes）`),
        { code: 'AWB_ATTACHMENT_TOO_LARGE' },
      );
    }

    const relPath = stagedRelPath(resolved.name, await ensureTakenUploadNames());
    try {
      if ('bytes' in resolved) {
        await awbUploadBytes(workdir, relPath, resolved.bytes, resolved.name);
      } else {
        const source = awbUploadSourceFromBufferFile(resolved.localPath, resolved.size);
        await awbUploadSourceWithContext(captureBoundAwbFsContext(), workdir, relPath, source, resolved.name);
      }
    } catch (err) {
      log.warn('AWB attachment upload failed', {
        relPath,
        error: err instanceof Error ? err.message : String(err),
      });
      throw Object.assign(
        new Error(
          `附件上传到远程工作区失败：${err instanceof Error ? err.message : String(err)}`,
        ),
        { code: 'AWB_ATTACHMENT_STAGE_FAILED' },
      );
    }

    const root = await ensureWorkspaceAbsRoot();
    const remotePath = toRemoteAgentPath(relPath, root, workspaceRel);
    log.info('staged local attachment into AWB workspace', {
      relPath,
      remotePath,
      bytes: resolved.size,
      mimeType: resolved.mimeType,
      type: block.type,
    });

    // 图片是否保留桌面本机路径，取决于**本引擎有没有桌面端内联通道**：
    //   - Claude / Pi：桌面端把图读出来内联成模型原生 image block，模型这一轮就能
    //     看见画面，而不是拿到一个路径还得自己去 Read（可能压根不去读）。所以保留
    //     本机路径；上传照做——工作区里留一份，用户后面还能让 agent 再打开它。
    //   - Codex：协议里只有「本地路径让 Server 自己读」，没有 base64 变体。留桌面
    //     路径就是让 Server 去读一个 Windows 路径——读不到、模型看不见图，且不报错。
    //     所以与其它附件一样改写成工作区 Server 路径，字节本来就已经传进 uploads/。
    // 只在路径确实是本机可读文件时才谈保留；读不到的（还留着 URL / 只有 base64）
    // 一律改写成远端路径，否则内联不成、附件也丢了。
    const keepLocalPathForInline =
      options.canInlineImagesOnController &&
      block.type === 'image' &&
      Boolean(localFsPathFromRef(pathStr));
    if (!keepLocalPathForInline) {
      block.path = remotePath;
      // pathOrigin 声明的是「这个 path 在桌面本机」；改写成 Server 路径后该声明不再
      // 成立，留着会让下游按本机路径解读它。
      delete block.pathOrigin;
    }
    if (resolved.mimeType && !block.mimeType) block.mimeType = resolved.mimeType;
    delete block.base64;
    // Never forward controller absolute originalPath to the remote agent.
    if (typeof block.originalPath === 'string') delete block.originalPath;
    changed = true;
    out.push(block);
  }

  if (!changed) return message;
  return { ...message, content: out };
}
