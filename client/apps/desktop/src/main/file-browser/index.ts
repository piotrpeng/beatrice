// Modified by the Kwork project.
import { registerHtmlPreviewIpc } from './html-preview-ipc.js';
import type { HtmlPreviewArgs } from './html-preview.js';
import { parseEmployeeRemoteHostId } from '../../shared/awbProfile.js';
import { statSshPreviewMetadata } from './html-preview-read.js';
/**
 * registerFileBrowserIpc — main-side handlers for the workdir file-browser.
 *
 * Registers invoke handlers + 1 push channel:
 *
 *   maker:file-browser:list-dir       readdir one layer (lazy expansion)
 *   maker:file-browser:read-file      read text content (≤2 MiB)
 *   maker:file-browser:stat           cheap size+mtime for unrenderable card
 *   maker:file-browser:write/create/rename/delete   编辑与文件结构操作
 *   maker:file-browser:start-watch    arm watcher for a workdir
 *   maker:file-browser:stop-watch     tear it down
 *   maker:file-browser:event (push)   fs change events for active watchers
 *
 * 每个 handler 按 `remoteHostId` 双路由:空 = 本地 fs(scanner 直调,零变化);
 * 非空 = SSH remote 会话,经 RemoteFileBrowserManager 转发到远端 file-service
 * daemon(@cindy/remote-file-service),语义与本地逐字节一致(daemon 打包同一份
 * @cindy/file-browser-core)。Path traversal 两侧都在 scanner 层拦
 * (`assertInsideWorkdir` + realpath symlink 检查)。本地 watcher 状态在
 * watcherManager;远程 watch 桥接见 remote-watch.ts。
 */

import { withEmployeeScope, withEmployeeScopeArgs } from '../awb/nodeScope.js';
import { ipcMain, BrowserWindow, type WebContents } from 'electron';
import {
  createFile,
  createFolder,
  deleteEntry,
  listAllFiles,
  listDir,
  loadIgnoreMatcher,
  readFile,
  renameEntry,
  setFileBrowserCoreLoggerFactory,
  statEntry,
  writeFile,
} from '@cindy/file-browser-core';

import { constants as fsConstants, promises as fsPromises } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { DL_MEDIA_FETCH_CHANNEL, FILE_BROWSER_REMOTE_OP_CHANNEL } from '@cindy/device-link';

import { createLogger } from '../logger.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { showSaveDialog } from '../openDialog.js';
import { getRipgrepBinaryPath } from '../maker-host/runtime-configs.js';
import { remoteInvoke } from '../device-link/index.js';
import { downloadToFile, removeRemote } from '../device-link/mediaTransfer.js';
import {
  FETCH_CANCELLED,
  fetchRemoteFileToCache,
  findStaleCached,
  isInsideCacheDir,
  putCachedContent,
  sweepCacheOnStartup,
} from './remote-file-cache.js';
import { createFileTransferProgressReporter, fileTransferRequestId } from './transfer-progress.js';
import {
  fetchChatFile,
  statChatFile,
  type ChatFileDeps,
  type ChatFileFetchArgs,
  type ChatFileOrigin,
} from './chat-file.js';
import { isTransientDeviceExportStatusError } from './device-export-status-error.js';
import { makeSshChunkExecutor } from './ssh-media.js';
import { awbWebSocketWatchRegistry } from './awb-watch.js';
import { sshFsStreamRegistry } from './ssh-watch.js';
import { getRemoteFileBrowser } from './remote-deps.js';
import { getRemoteWatchRegistry } from './remote-watch.js';
import { throwRemoteFsIpcError } from './remote.js';
import { watcherManager, type FileTreeEvent } from './watcher.js';
import {
  copyContainedLocalFile,
  executeWorkdirDownload,
  planWorkdirDownload,
  writeWorkdirZip,
  type DownloadEntry,
  type DownloadProgress,
} from './workdir-download.js';
// AWB Server fs_* (Token+HTTP) — product remote path; not SSH file-service.
import {
  isAwbRemoteHostId,
  awbListDir,
  awbListAllFiles,
  awbReadFile,
  awbDownloadFile,
  awbDownloadFileWithContext,
  awbPersonalDownloadWithContext,
  awbPersonalStatWithContext,
  isAwbOutOfScopeError,
  isAwbNotFoundError,
  captureBoundAwbFsContext,
  awbWriteFile,
  awbUploadBytes,
  awbUploadSourceFromBufferFile,
  awbUploadSourceWithContext,
  awbExtractArchive,
  awbCreateFile,
  awbCreateFolder,
  awbAssertEntryFree,
  awbRenameEntry,
  awbDeleteEntry,
  awbStat,
  awbEnsureWorkspaceNamed,
  parseAwbWorkdir,
  AWB_UPLOAD_MAX_BYTES,
  getAwbUploadMaxBytes,
  invalidateAwbScanResultCache,
} from '../awb/fsBridge.js';
import {
  isSshWorkdir,
  parseSshWorkdir,
  resolveSshWorkdir,
  sshAssertEntryFree,
  sshCreateFolder,
  sshDeleteEntry,
  sshDownloadFile,
  sshDownloadFileAbs,
  sshListDir,
  sshReadFile,
  sshRenameEntry,
  sshScanTree,
  sshStat,
  sshStatAbs,
  sshUploadFile,
  sshWriteFile,
} from '../awb/sshFsBridge.js';

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * SSH 写操作的「不是用户的错」翻译成人话:管理端关着开关。其余原样透出。
 *
 * 上传和新建/改名/删除共用同一道闸——管理端的开关字面就叫「允许上传到 SSH
 * 项目」,所以文案照它的名字写,用户才知道去哪儿开。
 */
function describeSshRemoteWriteError(err: unknown): string {
  const text = errorText(err);
  if (/ssh_upload_disabled|disabled by the platform admin/i.test(text)) {
    return '平台管理员未开启「允许上传到 SSH 项目」,无法写入远程机器';
  }
  return text;
}

function sshProjectWorkdir(
  workdir: string | null | undefined,
  remoteHostId?: string | null,
): string | null {
  return resolveSshWorkdir(workdir, remoteHostId) ?? (isSshWorkdir(workdir) ? workdir ?? null : null);
}
import { awbGitCheckIgnore, awbGitStatus } from '../awb/gitStatus.js';
import {
  awbTempArchiveRelPath,
  cleanupPackedFolderArchive,
  FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES,
  isFolderZipTooLargeError,
  packLocalFolderToZip,
  type FolderZipResult,
  type OversizeEntry,
} from '../awb/folderZip.js';
import { readAwbCacheEndpointId } from '../awb/store.js';
import { isBinaryFileReadError, isFileTooLargeReadError } from './binaryReadError.js';

const log = createLogger('file-browser/ipc');
const activeDownloadIds = new Set<string>();

export const FILE_BROWSER_INVOKE = {
  /** 大文件取回:>2MiB inline 上限的远程文件拉到本地缓存(SSH 分片 / device OSS)。 */
  FETCH_REMOTE: 'maker:file-browser:fetch-remote',
  /** 读缓存副本内容(cached 态的应用内文本预览;路径限缓存目录内)。 */
  READ_CACHED: 'maker:file-browser:read-cached',
  /** 远程小文件读成功后的写穿(断线兜底对大小文件语义一致)。 */
  CACHE_PUT: 'maker:file-browser:cache-put',
  LIST_DIR: 'maker:file-browser:list-dir',
  /** 项目级文件名扁平列表(走 ripgrep `--files` honor .gitignore),给 RSB 快速
   *  文件筛选 / Cmd+P 风格 fuzzy finder 用。详见 listAllFiles.ts。 */
  LIST_ALL: 'maker:file-browser:list-all',
  READ_FILE: 'maker:file-browser:read-file',
  WRITE_FILE: 'maker:file-browser:write-file',
  CREATE_FILE: 'maker:file-browser:create-file',
  CREATE_FOLDER: 'maker:file-browser:create-folder',
  RENAME_ENTRY: 'maker:file-browser:rename-entry',
  DELETE_ENTRY: 'maker:file-browser:delete-entry',
  /** 本机文件上传到 workdir(AWB multipart / 本地 copy)。 */
  UPLOAD_LOCAL: 'maker:file-browser:upload-local',
  /** workdir 文件/目录导出；Main 负责 picker、落盘和原子收口。 */
  DOWNLOAD: 'maker:file-browser:download',
  STAT: 'maker:file-browser:stat',
  START_WATCH: 'maker:file-browser:start-watch',
  STOP_WATCH: 'maker:file-browser:stop-watch',
  GIT_STATUS: 'maker:file-browser:git-status',
  GIT_CHECK_IGNORE: 'maker:file-browser:git-check-ignore',
  /** 聊天流文件类交互的远程取回(fetch-到缓存-再操作,见 chat-file.ts)。 */
  CHAT_FILE_FETCH: 'maker:chat-file:fetch',
  /** 聊天流文件 chip 点亮预检(远端精确 stat,见 chat-file.ts statChatFile)。 */
  CHAT_FILE_STAT: 'maker:chat-file:stat',
  /** 取消进行中的聊天文件取回(按发起时的 requestId)。 */
  CHAT_FILE_CANCEL: 'maker:chat-file:cancel',
} as const;

export const FILE_BROWSER_PUSH = {
  EVENT: 'maker:file-browser:event',
  /** 文件取回进度(仅发给发起窗口),订阅按 requestId 区分并发请求。 */
  TRANSFER: 'maker:file-browser:transfer',
  /** 上传规划/文件边界进度；仅发给发起上传的 renderer。 */
  UPLOAD_PROGRESS: 'maker:file-browser:upload-progress',
  /** 下载规划/聚合进度；downloadId 隔离并发请求。 */
  DOWNLOAD_PROGRESS: 'maker:file-browser:download-progress',
} as const;

/**
 * 所有 file-browser IPC 参数共享的远程标记:非空 = session 绑定 SSH remote
 * host,workdir 是远端路径,操作经 RemoteFileBrowserManager 转发到远端
 * file-service daemon;空/缺省 = 本地 fs(原有路径,零变化)。renderer 从
 * session.remoteHostId 透传,不做任何判断——local vs remote 的分支只发生在
 * 本文件的 handler 里。
 */
interface RemoteRoutedArgs {
  remoteHostId?: string | null;
}

interface ListDirArgs extends RemoteRoutedArgs {
  workdir: string;
  /** workdir-relative POSIX path; '' for root */
  relPath?: string;
  /** default true — Unity .meta files cut ~47% of typical entries */
  hideMetaFiles?: boolean;
  /** Doc mode: only `.md` files + dirs that contain `.md` descendants. */
  docMode?: boolean;
}

interface ReadFileArgs extends RemoteRoutedArgs {
  workdir: string;
  relPath: string;
}

interface WriteFileArgs extends RemoteRoutedArgs {
  expectedTargetId?: string;
  workdir: string;
  relPath: string;
  content: string;
}

interface MutateEntryArgs extends RemoteRoutedArgs {
  workdir: string;
  relPath: string;
}

/** Upload one or more local absolute paths (files and/or directories) into workdir/destDir. */
interface UploadLocalArgs extends RemoteRoutedArgs {
  /** Renderer-generated correlation id for the dedicated progress channel. */
  uploadId: string;
  workdir: string;
  /** Destination folder relative to workdir; '' = root. */
  destDir?: string;
  /**
   * Absolute local paths from dialog / drag-drop.
   * - File → destDir/<basename>
   * - Directory → destDir/<folderName>/... (relative tree preserved)
   */
  localPaths: string[];
}

interface RenameEntryArgs extends RemoteRoutedArgs {
  workdir: string;
  fromRel: string;
  toRel: string;
}

interface StatArgs extends RemoteRoutedArgs {
  workdir: string;
  relPath: string;
}

interface WatchArgs extends RemoteRoutedArgs {
  workdir: string;
  hideMetaFiles?: boolean;
  subscriptionId?: string;
}

interface GitStatusArgs extends RemoteRoutedArgs {
  workdir: string;
}

interface GitCheckIgnoreArgs extends RemoteRoutedArgs {
  workdir: string;
  paths?: string[];
}

/**
 * device-link remote-op 调用 + 信封解包:remoteInvoke 返回 InvokeResultPayload
 * ({ok,result}|{ok:false,error}),handler 的真实返回值在 result 里——renderer
 * 通路由 ipc.ts 解包,main 直调必须自己解,否则读信封字段恒错(真机实踩)。
 */
async function deviceOpInvoke<T>(deviceId: string, opArgs: Record<string, unknown>): Promise<T> {
  const payload = await remoteInvoke(deviceId, FILE_BROWSER_REMOTE_OP_CHANNEL, [opArgs]);
  if (!payload.ok) {
    throw new Error(`[${payload.error.code}] ${payload.error.message}`);
  }
  return payload.result as T;
}

/**
 * 大文件取回编排:按 transport 选 executor,经 remote-file-cache 落盘去重。
 * 不放 handler 内联是为了可测(依赖均为模块单例,单测用 __testing 注入)。
 */
async function fetchRemoteBigFile(
  args: {
    workdir: string;
    relPath: string;
    size: number;
    mtimeMs: number;
    remoteHostId?: string | null;
    deviceId?: string | null;
  },
  onProgress: (received: number, total: number, phase?: 'upload' | 'download') => void,
  /** 调用方放弃时本调用立刻失败;所有等待者都放弃才停掉底层取回(见 fetchRemoteFileToCache)。 */
  signal?: AbortSignal,
  previewEndpointId?: string,
): Promise<string> {
  if (!args.workdir || !args.relPath || !Number.isFinite(args.size)) {
    throw new Error('bad fetch-remote args');
  }
  if (args.deviceId) {
    const deviceId = args.deviceId;
    return fetchRemoteFileToCache(
      {
        transport: 'device',
        endpointId: previewEndpointId ?? deviceId,
        workdir: args.workdir,
        relPath: args.relPath,
        size: args.size,
        mtimeMs: args.mtimeMs,
      },
      async (destPath, progress, transferSignal) => {
        // 两段式:Start 立即回 transferId(上传在被控端后台跑,2GB 分钟级,
        // 单次 invoke 的 30s 超时罩不住),等待上传终态再下载。
        progress(0, args.size);
        const start = await deviceOpInvoke<{ ok: boolean; transferId?: string; message?: string; waitForProgress?: boolean }>(
          deviceId,
          { op: 'exportFileStart', workdir: args.workdir, relPath: args.relPath },
        );
        if (!start?.ok || !start.transferId) {
          throw new Error(start?.message ?? 'exportFileStart failed on remote device');
        }
        const deadline = Date.now() + 30 * 60_000;
        let key: string | null = null;
        // relay 瞬断容忍:被控端的上传不依赖 relay(直连 OSS),断的只是"问进度"
        // 这条线。瞬态错误(断链/超时/重连中)继续轮询,连续 20 次(约 40s)才
        // 放弃——双实例测试环境的 relay 抢占和生产网络抖动都盖得住。
        let transientFails = 0;
        let uploaded = 0;
        for (;;) {
          if (!start.waitForProgress || transientFails > 0) {
            await new Promise((r) => setTimeout(r, 1500));
          }
          if (transferSignal.aborted) throw new Error(FETCH_CANCELLED);
          if (Date.now() > deadline) throw new Error('remote upload timed out (30min)');
          let st: {
            ok: boolean;
            state?: string;
            key?: string;
            message?: string;
            uploaded?: number;
          };
          try {
            st = await deviceOpInvoke<{
              ok: boolean;
              state?: string;
              key?: string;
              message?: string;
              uploaded?: number;
            }>(deviceId, {
              op: 'exportFileStatus',
              workdir: args.workdir,
              transferId: start.transferId,
              ...(start.waitForProgress ? { knownUploaded: uploaded } : {}),
            });
            if (transferSignal.aborted) throw new Error(FETCH_CANCELLED);
            transientFails = 0;
          } catch (err) {
            const msg = String(err);
            if (isTransientDeviceExportStatusError(err) && ++transientFails <= 20) {
              log.debug('exportFileStatus transient failure, retrying', {
                fails: transientFails,
                msg,
              });
              continue;
            }
            throw err;
          }
          if (!st?.ok) throw new Error(st?.message ?? 'exportFileStatus failed');
          if (st.state === 'error') throw new Error(st.message ?? 'remote upload failed');
          if (st.state === 'done' && st.key) {
            key = st.key;
            break;
          }
          // 上传阶段:被控端回报真实已上传字节(phase=upload,renderer 分相显示)。
          uploaded = st.uploaded ?? uploaded;
          progress(Math.min(uploaded, args.size), args.size, 'upload');
        }
        const res = { key };
        // …再流式直下到随机 part 文件，并由字节计数回调持续上报下载进度。
        try {
          await downloadToFile(res.key, destPath, undefined, (downloaded) => {
            progress(Math.min(downloaded, args.size), args.size, 'download');
          });
          progress(args.size, args.size, 'download');
        } finally {
          void removeRemote(res.key);
        }
      },
      onProgress,
      signal,
      { revalidate: previewEndpointId !== undefined },
    );
  }
  const sshProjectDir = sshProjectWorkdir(args.workdir, args.remoteHostId);
  if (sshProjectDir) {
    // 字节走 Server → SSH helper 的分片读;缓存键用主机 id,与 chat-file 的
    // cacheEndpointId(origin.remoteHostId)对齐,同一文件两条入口共用一份缓存。
    const endpointId = args.remoteHostId?.trim() || parseSshWorkdir(sshProjectDir).host;
    return fetchRemoteFileToCache(
      {
        transport: 'ssh',
        endpointId: previewEndpointId ?? endpointId,
        workdir: args.workdir,
        relPath: args.relPath,
        size: args.size,
        mtimeMs: args.mtimeMs,
      },
      async (destPath, progress, transferSignal) => {
        const handle = await fsPromises.open(destPath, 'wx');
        let received = 0;
        try {
          await sshDownloadFile(sshProjectDir, args.relPath, async (chunk) => {
            // 分片循环没有连接可断:每片落盘前看一眼,放弃后不再向 Server 要下一片。
            if (transferSignal.aborted) throw new Error(FETCH_CANCELLED);
            await handle.write(chunk);
            received += chunk.byteLength;
            progress(Math.min(received, args.size || received), args.size || received, 'download');
          });
          progress(args.size || received, args.size || received, 'download');
        } finally {
          await handle.close();
        }
      },
      onProgress,
      signal,
      { revalidate: previewEndpointId !== undefined },
    );
  }
  if (args.remoteHostId && isAwbRemoteHostId(args.remoteHostId)) {
    const context = captureBoundAwbFsContext();
    return fetchRemoteFileToCache(
      {
        transport: 'ssh',
        endpointId: previewEndpointId ?? context.endpointId,
        workdir: args.workdir,
        relPath: args.relPath,
        size: args.size,
        mtimeMs: args.mtimeMs,
      },
      async (destPath, progress, transferSignal) => {
        const handle = await fsPromises.open(destPath, 'wx');
        let received = 0;
        try {
          await awbDownloadFileWithContext(
            context,
            args.workdir,
            args.relPath,
            async (chunk) => {
              if (transferSignal.aborted) throw new Error(FETCH_CANCELLED);
              await handle.write(chunk);
              received += chunk.byteLength;
              progress(Math.min(received, args.size || received), args.size || received, 'download');
            },
            transferSignal,
          );
          progress(args.size || received, args.size || received, 'download');
        } finally {
          await handle.close();
        }
      },
      onProgress,
      signal,
      { revalidate: previewEndpointId !== undefined },
    );
  }
  if (args.remoteHostId) {
    const hostId = args.remoteHostId;
    // 分片执行体抽在 ssh-media.ts 与聊天媒体管线共享(同缓存、同容错语义)。
    const mgr = getRemoteFileBrowser();
    return fetchRemoteFileToCache(
      {
        transport: 'ssh',
        endpointId: previewEndpointId ?? hostId,
        workdir: args.workdir,
        relPath: args.relPath,
        size: args.size,
        mtimeMs: args.mtimeMs,
      },
      makeSshChunkExecutor(
        (h, method, params) => mgr.request(h, method, params as never) as never,
        hostId,
        args.workdir,
        args.relPath,
      ),
      onProgress,
      signal,
      { revalidate: previewEndpointId !== undefined },
    );
  }
  throw new Error('fetch-remote requires remoteHostId or deviceId');
}

// ── 会话工作目录之外的绝对路径(聊天里点文件)────────────────────────────────
// Claude 常往工作目录之外写文件——AWB 会话写进 operator 个人根的别处
// (`~/.claude/skills`、`~/tmp`、另一个工作区),SSH 项目写进那台机器上项目目录之外
// 的路径。两种都还在用户自己的地盘上,不该因为「算不出相对路径」就打不开。
// 边界由远端判:AWB 交给 Server 的个人根归属校验,SSH 交给那台机器上的 SSH 凭证。

/** `null` = 这条路径不在可访问范围内(或该传输没有绝对路径通道)。 */
async function statOutsideWorkdir(
  origin: ChatFileOrigin,
  workdir: string,
  absPath: string,
): Promise<{ type: 'file' | 'directory'; size: number; mtimeMs: number } | null> {
  if (origin.kind !== 'ssh') return null;
  if (isAwbRemoteHostId(origin.remoteHostId)) {
    try {
      return await awbPersonalStatWithContext(captureBoundAwbFsContext(), absPath);
    } catch (err) {
      if (isAwbOutOfScopeError(err)) return null;
      throw err;
    }
  }
  const sshProjectDir = sshProjectWorkdir(workdir, origin.remoteHostId);
  // 上游 device-link SSH 主机的 stat 通道是 workdir 相对的,没有绝对路径入口。
  if (!sshProjectDir) return null;
  return sshStatAbs(sshProjectDir, absPath);
}

async function fetchOutsideWorkdirFile(
  args: {
    origin: ChatFileOrigin;
    workdir: string;
    absPath: string;
    size: number;
    mtimeMs: number;
  },
  onProgress: (received: number, total: number, phase?: 'upload' | 'download') => void,
  signal?: AbortSignal,
): Promise<string> {
  const { origin, workdir, absPath, size, mtimeMs } = args;
  if (origin.kind !== 'ssh') throw new Error('fetch-outside requires an ssh origin');
  const isAwb = isAwbRemoteHostId(origin.remoteHostId);
  const context = isAwb ? captureBoundAwbFsContext() : null;
  const sshProjectDir = isAwb ? null : sshProjectWorkdir(workdir, origin.remoteHostId);
  if (!isAwb && !sshProjectDir) throw new Error('fetch-outside has no channel for this host');
  return fetchRemoteFileToCache(
    {
      transport: 'ssh',
      endpointId: context ? context.endpointId : origin.remoteHostId,
      // device workdir 外同款 identity:workdir 空 + 绝对路径作 relPath。
      workdir: '',
      relPath: absPath.replace(/\\/g, '/'),
      size,
      mtimeMs,
    },
    async (destPath, progress, transferSignal) => {
      const handle = await fsPromises.open(destPath, 'wx');
      let received = 0;
      const write = async (chunk: Uint8Array) => {
        if (transferSignal.aborted) throw new Error(FETCH_CANCELLED);
        await handle.write(chunk);
        received += chunk.byteLength;
        progress(Math.min(received, size || received), size || received, 'download');
      };
      try {
        if (context) await awbPersonalDownloadWithContext(context, absPath, write, transferSignal);
        else await sshDownloadFileAbs(sshProjectDir!, absPath, write);
        progress(size || received, size || received, 'download');
      } finally {
        await handle.close();
      }
    },
    onProgress,
    signal,
  );
}

/** 进行中的聊天文件取回:发起窗口 + requestId → 中止器(供提示条上的「取消」)。 */
const chatTransfers = new Map<string, AbortController>();

/** requestId 与进度事件同一判据(非空且 ≤64 字符),不合格时不登记、不可取消。 */
function chatTransferKey(wc: WebContents, requestId: unknown): string | null {
  const id = fileTransferRequestId(requestId);
  return id ? `${wc.id}:${id}` : null;
}

/** 用户取消、发起窗口关闭或渲染进程崩溃时中止:停止向远端要数据,不再落盘。 */
function beginChatTransfer(wc: WebContents, requestId: unknown) {
  const abort = new AbortController();
  const key = chatTransferKey(wc, requestId);
  if (key) chatTransfers.set(key, abort);
  const onGone = () => abort.abort();
  wc.once('destroyed', onGone);
  wc.once('render-process-gone', onGone);
  return {
    signal: abort.signal,
    end: () => {
      if (key && chatTransfers.get(key) === abort) chatTransfers.delete(key);
      wc.removeListener('destroyed', onGone);
      wc.removeListener('render-process-gone', onGone);
    },
  };
}

/**
 * Register all file-browser IPC handlers. Idempotent — safe to call once
 * during bootstrap. The handlers themselves are stateless beyond the
 * watcherManager singleton.
 */
function htmlPreviewCacheId(origin: HtmlPreviewArgs['origin'], owner: string): string {
  return JSON.stringify(['html-preview', owner, origin]);
}

export function registerFileBrowserIpc(): void {
  // 员工工位（ADR-0028）：remoteHostId=awb-employee:<id> 的调用换回 'awb'，并切到员工那张工位票
  const handle: typeof ipcMain.handle = (channel, listener) =>
    ipcMain.handle(channel, (event, args, ...rest) =>
      withEmployeeScopeArgs(args, (scoped) => listener(event, scoped, ...rest)),
    );

  // file-browser-core 是宿主无关的共享包(也跑在远端 file-service daemon 里),
  // 日志设施由宿主注入——desktop 侧接统一 logger(规则 12),scope 与抽包前一致。
  setFileBrowserCoreLoggerFactory(createLogger);
  registerHtmlPreviewIpc({
    cached: (args, root, relPath, owner) => {
      if (args.origin.kind !== 'ssh' || parseEmployeeRemoteHostId(args.origin.remoteHostId)) {
        return Promise.resolve(null);
      }
      return findStaleCached({
        transport: 'ssh',
        endpointId: htmlPreviewCacheId(args.origin, owner),
        workdir: root, relPath,
      });
    },
    stat: async (args, root, relPath, signal) => {
      signal?.throwIfAborted();
      if (args.origin.kind === 'device') {
        return deviceOpInvoke<import('@cindy/file-browser-core').FileStat>(args.origin.deviceId, {
          op: 'stat', workdir: root, relPath,
        });
      }
      if (args.origin.kind === 'local') throw new Error('BAD_ARGS');
      const origin = args.origin;
      return withEmployeeScope(origin.remoteHostId, async (host) => {
        const sshDir = sshProjectWorkdir(root, host);
        if (sshDir) return { ...await sshStat(sshDir, relPath), relPath };
        if (isAwbRemoteHostId(host)) return { ...await awbStat(root, relPath), relPath };
        const stat = await statSshPreviewMetadata(getRemoteFileBrowser(), args, root, relPath, signal);
        return { ...stat, relPath };
      });
    },
    read: (args, root, entry, owner, signal) => {
      if (!owner) throw new Error('HTML preview has no active owner');
      const deviceId = args.origin.kind === 'device' ? args.origin.deviceId : undefined;
      const host = args.origin.kind === 'ssh' ? args.origin.remoteHostId : undefined;
      return withEmployeeScope(host, (remoteHostId) => fetchRemoteBigFile({
        workdir: root, relPath: entry.relPath, size: entry.size, mtimeMs: entry.mtimeMs, deviceId, remoteHostId,
      }, () => {}, signal, htmlPreviewCacheId(args.origin, owner)));
    },
  });

  // 缓存启动清扫(残留 .part + 超容量 LRU),异步不阻塞注册。
  void sweepCacheOnStartup();

  // ── 大文件取回:>2MiB inline 上限的远程文件拉到本地缓存 ────────────────
  // ssh backend = daemon readFileChunk 分片循环(bytes 走 SSH 直连);
  // device backend = 被控端 exportFile 上 OSS → 本端流式直下(bytes 不经 relay)。
  // 进度经 FILE_BROWSER_PUSH.TRANSFER 发回发起窗口(~10Hz 节流)。
  handle(
    FILE_BROWSER_INVOKE.FETCH_REMOTE,
    async (
      event,
      args: {
        workdir: string;
        relPath: string;
        size: number;
        mtimeMs: number;
        remoteHostId?: string | null;
        deviceId?: string | null;
        requestId?: string;
      },
    ) => {
      const wc = event.sender;
      const onProgress = createFileTransferProgressReporter(args, (progress) => {
        if (!wc.isDestroyed()) wc.send(FILE_BROWSER_PUSH.TRANSFER, progress);
      });
      try {
        const cachePath = await fetchRemoteBigFile(args, onProgress);
        return { ok: true as const, cachePath, stale: false };
      } catch (err) {
        // 断线兜底:取回失败但本地有该路径的历史副本 → 降级展示(可能非最新)。
        const transport = args.deviceId ? ('device' as const) : ('ssh' as const);
        const endpointId = args.deviceId
          ? args.deviceId
          : args.remoteHostId && isAwbRemoteHostId(args.remoteHostId)
            ? readAwbCacheEndpointId()
            : (args.remoteHostId ?? '');
        if (endpointId) {
          const stalePath = await findStaleCached({
            transport,
            endpointId,
            workdir: args.workdir,
            relPath: args.relPath,
          }).catch(() => null);
          if (stalePath) {
            log.info('fetch-remote failed, serving stale cache', { relPath: args.relPath });
            return { ok: true as const, cachePath: stalePath, stale: true };
          }
        }
        log.warn('fetch-remote failed', { args: { ...args }, error: String(err) });
        return { ok: false as const, message: String(err) };
      }
    },
  );

  // ── 聊天流文件取回:远端绝对路径 → 本地缓存副本(chat-file.ts 编排)────
  // 进度沿用 FILE_BROWSER_PUSH.TRANSFER,relPath 保留原始 absPath;
  // 订阅以 requestId 关联,同路径的并发取回不串线。
  const chatFileDeps: ChatFileDeps = {
    // AWB reuses the ssh origin kind with remoteHostId='awb'. Route those
    // stats/downloads through Token+HTTP fs_* instead of SSH file-service.
    sshStat: async (hostId, workdir, relPath) => {
      if (isAwbRemoteHostId(hostId)) {
        const st = await awbStat(workdir, relPath);
        return { type: st.type, size: st.size, mtimeMs: st.mtimeMs };
      }
      const sshWorkdir = sshProjectWorkdir(workdir, hostId);
      if (sshWorkdir) {
        const st = await sshStat(sshWorkdir, relPath);
        return { type: st.type, size: st.size, mtimeMs: st.mtimeMs };
      }
      return getRemoteFileBrowser().request(hostId, 'stat', { workdir, relPath }) as Promise<{
        type: 'file' | 'directory';
        size: number;
        mtimeMs: number;
      }>;
    },
    deviceStat: (deviceId, workdir, relPath) =>
      deviceOpInvoke<{ type: 'file' | 'directory'; size: number; mtimeMs: number }>(deviceId, {
        op: 'stat',
        workdir,
        relPath,
      }),
    statOutside: statOutsideWorkdir,
    fetchOutside: fetchOutsideWorkdirFile,
    fetchBigFile: fetchRemoteBigFile,
    deviceMediaFetch: async (deviceId, url) => {
      const res = await remoteInvoke(deviceId, DL_MEDIA_FETCH_CHANNEL, [{ url }]);
      if (!res.ok) {
        throw new Error(`media:fetch ${res.error?.code ?? 'FAIL'}: ${res.error?.message ?? ''}`);
      }
      return res.result as { ossKey: string; size: number };
    },
    downloadToFile,
    removeRemote: (key) => void removeRemote(key),
    cacheEndpointId: (origin) =>
      origin.kind === 'ssh' && isAwbRemoteHostId(origin.remoteHostId)
        ? readAwbCacheEndpointId()
        : origin.kind === 'ssh'
          ? origin.remoteHostId
          : origin.deviceId,
    fetchToCache: fetchRemoteFileToCache,
    findStale: findStaleCached,
  };
  handle(FILE_BROWSER_INVOKE.CHAT_FILE_FETCH, async (event, args: ChatFileFetchArgs) => {
    const wc = event.sender;
    const onProgress = createFileTransferProgressReporter(
      { workdir: args?.workdir ?? '', relPath: args?.absPath ?? '', requestId: args?.requestId },
      (progress) => {
        if (!wc.isDestroyed()) wc.send(FILE_BROWSER_PUSH.TRANSFER, progress);
      },
    );
    const transfer = beginChatTransfer(wc, args?.requestId);
    const result = await fetchChatFile(args, onProgress, chatFileDeps, transfer.signal).finally(
      transfer.end,
    );
    if (!result.ok) {
      log.warn('chat-file fetch failed', {
        code: result.code,
        absPath: args?.absPath,
        message: result.message,
      });
    }
    return result;
  });

  handle(FILE_BROWSER_INVOKE.CHAT_FILE_CANCEL, (event, requestId: unknown) => {
    // 会中止主进程里的传输:只接受 Kwork 自有页面发起。
    assertTrustedAppRendererEvent(event);
    const key = chatTransferKey(event.sender, requestId);
    if (key) chatTransfers.get(key)?.abort();
  });

  // chip 点亮预检:远端精确 stat,verdict 见 statChatFile 注释。查询型接口,
  // 任何异常都折叠进 verdict(unknown),不 throw。
  handle(FILE_BROWSER_INVOKE.CHAT_FILE_STAT, async (_event, args: ChatFileFetchArgs) => {
    try {
      return { verdict: await statChatFile(args, chatFileDeps) };
    } catch (err) {
      log.warn('chat-file stat failed', { absPath: args?.absPath, error: String(err) });
      return { verdict: 'unknown' as const };
    }
  });

  // 远程小文件写穿:fire-and-forget,内容上限 2.5MB(inline 路径本身 ≤2MiB)。
  handle(
    FILE_BROWSER_INVOKE.CACHE_PUT,
    async (
      _event,
      args: {
        workdir: string;
        relPath: string;
        size: number;
        mtimeMs: number;
        content: string;
        remoteHostId?: string | null;
        deviceId?: string | null;
      },
    ) => {
      const endpointId = args?.deviceId
        ? args.deviceId
        : args?.remoteHostId && isAwbRemoteHostId(args.remoteHostId)
          ? readAwbCacheEndpointId()
          : args?.remoteHostId;
      if (!endpointId || !args.workdir || !args.relPath) return { ok: false as const };
      if (typeof args.content !== 'string' || args.content.length > 2_621_440) {
        return { ok: false as const };
      }
      await putCachedContent(
        {
          transport: args.deviceId ? 'device' : 'ssh',
          endpointId,
          workdir: args.workdir,
          relPath: args.relPath,
          size: args.size,
          mtimeMs: args.mtimeMs,
        },
        args.content,
      );
      return { ok: true as const };
    },
  );

  // 读缓存副本内容(cached 态的应用内文本预览)。路径必须在缓存目录内。
  handle(FILE_BROWSER_INVOKE.READ_CACHED, async (_event, args: { cachePath: string }) => {
    if (!args?.cachePath || !isInsideCacheDir(args.cachePath)) {
      return { ok: false as const, message: 'path outside cache dir' };
    }
    try {
      const st = await fsPromises.stat(args.cachePath);
      const CAP = 32 * 1024 * 1024;
      const handle = await fsPromises.open(args.cachePath, 'r');
      try {
        const buf = Buffer.alloc(Math.min(st.size, CAP));
        // fs.read 可能短读,循环读满(同 file-browser-core readFileChunk 教训:
        // 单次 read 短读会让尾部残留 0x00,这里还会被误判成二进制)。
        let filled = 0;
        while (filled < buf.length) {
          const { bytesRead } = await handle.read(buf, filled, buf.length - filled, filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        if (buf.subarray(0, Math.min(filled, 4096)).includes(0)) {
          return { ok: true as const, kind: 'binary' as const };
        }
        return {
          ok: true as const,
          kind: 'text' as const,
          content: buf.subarray(0, filled).toString('utf8'),
          truncated: st.size > CAP,
        };
      } finally {
        await handle.close();
      }
    } catch (err) {
      return { ok: false as const, message: String(err) };
    }
  });

  handle(FILE_BROWSER_INVOKE.LIST_DIR, async (_event, args: ListDirArgs) => {
    // The workdir scheme, not remoteHostId, picks the backend: an AWB session
    // browsing an SSH host keeps remoteHostId='awb' and only swaps its root.
    const sshWorkdir = resolveSshWorkdir(args.workdir, args.remoteHostId) ?? (isSshWorkdir(args.workdir) ? args.workdir : null);
    if (sshWorkdir) {
      try {
        return await sshListDir(sshWorkdir, args.relPath ?? '');
      } catch (err) {
        log.warn('ssh list-dir failed', { workdir: args.workdir, error: String(err) });
        throwRemoteFsIpcError(err);
      }
    }
    if (isAwbRemoteHostId(args.remoteHostId)) {
      try {
        await awbEnsureWorkspaceNamed(parseAwbWorkdir(args.workdir), { createIfMissing: false });
        return await awbListDir(args.workdir, args.relPath ?? '');
      } catch (err) {
        // 目录不存在是预期状态（展开过的目录被删了），renderer 会自行收起它。
        if (isAwbNotFoundError(err)) log.debug('awb list-dir: path gone', { workdir: args.workdir, relPath: args.relPath });
        else log.warn('awb list-dir failed', { workdir: args.workdir, error: String(err) });
        throwRemoteFsIpcError(err);
      }
    }
    if (args.remoteHostId) {
      try {
        const { entries } = await getRemoteFileBrowser().request(args.remoteHostId, 'listDir', {
          workdir: args.workdir,
          relPath: args.relPath ?? '',
          hideMetaFiles: args.hideMetaFiles ?? true,
          docMode: args.docMode,
        });
        return entries;
      } catch (err) {
        log.warn('remote list-dir failed', { hostId: args.remoteHostId, error: String(err) });
        throwRemoteFsIpcError(err);
      }
    }
    const matcher = await loadIgnoreMatcher(args.workdir, {
      hideMetaFiles: args.hideMetaFiles ?? true,
      honorVcsIgnore: false,
    });
    return listDir(args.workdir, args.relPath ?? '', matcher, {
      docMode: args.docMode,
    });
  });

  handle(
    FILE_BROWSER_INVOKE.LIST_ALL,
    async (_event, args: { workdir: string; cap?: number } & RemoteRoutedArgs) => {
      // AWB has no remote rg daemon; BFS via fs_list instead of SSH file-service.
      const sshWorkdir = resolveSshWorkdir(args.workdir, args.remoteHostId) ?? (isSshWorkdir(args.workdir) ? args.workdir : null);
      if (sshWorkdir) {
        // One remote `find`, not a per-directory walk.
        try {
          const cap = args.cap ?? 2000;
          const { items, truncated } = await sshScanTree(sshWorkdir, cap);
          return {
            files: items.filter((i) => i.type === 'file').map((i) => i.relPath),
            truncated,
            elapsedMs: 0,
          };
        } catch (err) {
          log.warn('ssh list-all failed', { workdir: args.workdir, error: String(err) });
          return { files: [] as string[], truncated: false, elapsedMs: 0, error: String(err) };
        }
      }
      if (isAwbRemoteHostId(args.remoteHostId)) {
        try {
          return await awbListAllFiles(args.workdir, args.cap);
        } catch (err) {
          log.warn('awb list-all failed', { workdir: args.workdir, error: String(err) });
          return {
            files: [] as string[],
            truncated: false,
            elapsedMs: 0,
            error: String(err),
          };
        }
      }
      if (args.remoteHostId) {
        // 远端 daemon 内 spawn 远端 rg;远端无 rg 时 daemon 返回 BAD_REQUEST,
        // 走同款空 fallback(renderer 渲染"未索引"占位),不 throw。
        try {
          return await getRemoteFileBrowser().request(args.remoteHostId, 'listAllFiles', {
            workdir: args.workdir,
            cap: args.cap,
          });
        } catch (err) {
          log.warn('remote list-all failed', { hostId: args.remoteHostId, error: String(err) });
          // RG_UNAVAILABLE 透传稳定 token(renderer 按码映射"远端无 ripgrep"文案),
          // 其余保留原始描述进通用"索引失败"占位。
          const code = (err as Error & { code?: string }).code;
          return {
            files: [] as string[],
            truncated: false,
            elapsedMs: 0,
            error: code === 'RG_UNAVAILABLE' ? 'RG_UNAVAILABLE' : String(err),
          };
        }
      }
      try {
        const rgPath = getRipgrepBinaryPath();
        return await listAllFiles({ workdir: args.workdir, rgPath, cap: args.cap });
      } catch (err) {
        log.warn('list-all failed', { workdir: args.workdir, error: String(err) });
        // 查询型 handler:rg 跑挂 / 二进制缺失等情况下,renderer 仍需要一个合法
        // 空结果 fallback 渲染("没索引到文件"占位),所以返回 success:false 而不
        // 是 throw(规则 13 例外条款,跟 LIST_AGENT_SKILLS 同模式)。
        return {
          files: [] as string[],
          truncated: false,
          elapsedMs: 0,
          error: String(err),
        };
      }
    },
  );

  handle(FILE_BROWSER_INVOKE.READ_FILE, async (_event, args: ReadFileArgs) => {
    try {
      const sshWorkdir = resolveSshWorkdir(args.workdir, args.remoteHostId) ?? (isSshWorkdir(args.workdir) ? args.workdir : null);
      if (sshWorkdir) {
        const data = await sshReadFile(sshWorkdir, args.relPath);
        return { ok: true as const, data };
      }
      if (isAwbRemoteHostId(args.remoteHostId)) {
        try {
          const data = await awbReadFile(args.workdir, args.relPath);
          return { ok: true as const, data };
        } catch (err) {
          if (!isFileTooLargeReadError(err)) throw err;
          const st = await awbStat(args.workdir, args.relPath);
          return {
            ok: false as const,
            code: 'OVERSIZE' as const,
            stat: { relPath: st.relPath, type: 'file' as const, size: st.size, mtimeMs: st.mtimeMs },
          };
        }
      }
      const data = args.remoteHostId
        ? await getRemoteFileBrowser().request(args.remoteHostId, 'readFile', {
            workdir: args.workdir,
            relPath: args.relPath,
          })
        : await readFile(args.workdir, args.relPath);
      return { ok: true as const, data };
    } catch (err) {
      // BINARY_FILE is the expected "not previewable" path — surface it
      // explicitly so the renderer can show the unrenderable placeholder
      // without log spam. 远程侧 daemon 透传同一 code(FileServiceRpcError);
      // AWB Server fs_read 用 fs_binary(utf-8 only MVP),映射成同一合同信号,
      // 让 useFileContent 走既有 fetchRemote → 本地缓存预览。
      if (isBinaryFileReadError(err)) {
        return { ok: false as const, code: 'BINARY_FILE' as const };
      }
      log.warn('read-file failed', { args, error: String(err) });
      return {
        ok: false as const,
        code: 'READ_FAILED' as const,
        message: String(err),
      };
    }
  });

  handle(FILE_BROWSER_INVOKE.STAT, async (_event, args: StatArgs) => {
    const sshWorkdir = resolveSshWorkdir(args.workdir, args.remoteHostId) ?? (isSshWorkdir(args.workdir) ? args.workdir : null);
    if (sshWorkdir) {
      try {
        return await sshStat(sshWorkdir, args.relPath);
      } catch (err) {
        throwRemoteFsIpcError(err);
      }
    }
    if (isAwbRemoteHostId(args.remoteHostId)) {
      try {
        return await awbStat(args.workdir, args.relPath);
      } catch (err) {
        throwRemoteFsIpcError(err);
      }
    }
    if (args.remoteHostId) {
      try {
        return await getRemoteFileBrowser().request(args.remoteHostId, 'stat', {
          workdir: args.workdir,
          relPath: args.relPath,
        });
      } catch (err) {
        throwRemoteFsIpcError(err);
      }
    }
    return statEntry(args.workdir, args.relPath);
  });

  handle(FILE_BROWSER_INVOKE.WRITE_FILE, async (_event, args: WriteFileArgs) => {
    try {
      const sshWorkdir = resolveSshWorkdir(args.workdir, args.remoteHostId) ?? (isSshWorkdir(args.workdir) ? args.workdir : null);
      if (sshWorkdir) {
        await sshWriteFile(sshWorkdir, args.relPath, args.content, args.expectedTargetId);
        return { ok: true as const, relPath: args.relPath, size: args.content.length };
      }
      if (isAwbRemoteHostId(args.remoteHostId)) {
        await awbWriteFile(args.workdir, args.relPath, args.content, args.expectedTargetId);
        return { ok: true as const, relPath: args.relPath, size: args.content.length };
      }
      const result = args.remoteHostId
        ? await getRemoteFileBrowser().request(args.remoteHostId, 'writeFile', {
            workdir: args.workdir,
            relPath: args.relPath,
            content: args.content,
          })
        : await writeFile(args.workdir, args.relPath, args.content);
      return { ok: true as const, ...result };
    } catch (err) {
      log.warn('write-file failed', { relPath: args.relPath, error: String(err) });
      return { ok: false as const, message: String(err) };
    }
  });

  handle(FILE_BROWSER_INVOKE.CREATE_FILE, async (_event, args: MutateEntryArgs) => {
    try {
      const sshWorkdir = sshProjectWorkdir(args.workdir, args.remoteHostId);
      if (sshWorkdir) {
        // 远端建文件 = 写一个空文件。先确认目标空着:ssh_fs_write 会把同名文件
        // 截成空,而本地 createFile 是 'wx'(存在即失败),这里跟本地对齐。
        await sshAssertEntryFree(sshWorkdir, args.relPath);
        await sshWriteFile(sshWorkdir, args.relPath, '');
        return {
          ok: true as const,
          stat: { relPath: args.relPath, type: 'file' as const, size: 0, mtimeMs: Date.now() },
        };
      }
      if (isAwbRemoteHostId(args.remoteHostId)) {
        // 同 SSH：fs_write 写空串会把同名文件截断，先确认目标空着。
        await awbAssertEntryFree(args.workdir, args.relPath);
        const stat = await awbCreateFile(args.workdir, args.relPath);
        return { ok: true as const, stat };
      }
      const stat = args.remoteHostId
        ? await getRemoteFileBrowser().request(args.remoteHostId, 'createFile', {
            workdir: args.workdir,
            relPath: args.relPath,
          })
        : await createFile(args.workdir, args.relPath);
      return { ok: true as const, stat };
    } catch (err) {
      log.warn('create-file failed', { relPath: args.relPath, error: String(err) });
      return { ok: false as const, message: describeSshRemoteWriteError(err) };
    }
  });

  handle(FILE_BROWSER_INVOKE.CREATE_FOLDER, async (_event, args: MutateEntryArgs) => {
    try {
      const sshWorkdir = sshProjectWorkdir(args.workdir, args.remoteHostId);
      if (sshWorkdir) {
        // 同 CREATE_FILE:ssh_fs_mkdir 是 mkdir -p,撞名会静默成功。
        await sshAssertEntryFree(sshWorkdir, args.relPath);
        await sshCreateFolder(sshWorkdir, args.relPath);
        return {
          ok: true as const,
          stat: { relPath: args.relPath, type: 'directory' as const, size: 0, mtimeMs: Date.now() },
        };
      }
      if (isAwbRemoteHostId(args.remoteHostId)) {
        // 同 SSH：fs_mkdir 撞名静默成功，先确认目标空着。
        await awbAssertEntryFree(args.workdir, args.relPath);
        const stat = await awbCreateFolder(args.workdir, args.relPath);
        return { ok: true as const, stat };
      }
      const stat = args.remoteHostId
        ? await getRemoteFileBrowser().request(args.remoteHostId, 'createFolder', {
            workdir: args.workdir,
            relPath: args.relPath,
          })
        : await createFolder(args.workdir, args.relPath);
      return { ok: true as const, stat };
    } catch (err) {
      log.warn('create-folder failed', { relPath: args.relPath, error: String(err) });
      return { ok: false as const, message: describeSshRemoteWriteError(err) };
    }
  });

  handle(FILE_BROWSER_INVOKE.RENAME_ENTRY, async (_event, args: RenameEntryArgs) => {
    try {
      const sshWorkdir = sshProjectWorkdir(args.workdir, args.remoteHostId);
      if (sshWorkdir) {
        const stat = await sshRenameEntry(sshWorkdir, args.fromRel, args.toRel);
        return { ok: true as const, stat };
      }
      if (isAwbRemoteHostId(args.remoteHostId)) {
        const stat = await awbRenameEntry(args.workdir, args.fromRel, args.toRel);
        return { ok: true as const, stat };
      }
      const stat = args.remoteHostId
        ? await getRemoteFileBrowser().request(args.remoteHostId, 'renameEntry', {
            workdir: args.workdir,
            fromRel: args.fromRel,
            toRel: args.toRel,
          })
        : await renameEntry(args.workdir, args.fromRel, args.toRel);
      return { ok: true as const, stat };
    } catch (err) {
      log.warn('rename-entry failed', {
        fromRel: args.fromRel,
        toRel: args.toRel,
        error: String(err),
      });
      return { ok: false as const, message: describeSshRemoteWriteError(err) };
    }
  });

  handle(FILE_BROWSER_INVOKE.DELETE_ENTRY, async (_event, args: MutateEntryArgs) => {
    try {
      const sshWorkdir = sshProjectWorkdir(args.workdir, args.remoteHostId);
      if (sshWorkdir) {
        await sshDeleteEntry(sshWorkdir, args.relPath);
        return { ok: true as const };
      }
      if (isAwbRemoteHostId(args.remoteHostId)) {
        await awbDeleteEntry(args.workdir, args.relPath);
        return { ok: true as const };
      }
      if (args.remoteHostId) {
        await getRemoteFileBrowser().request(args.remoteHostId, 'deleteEntry', {
          workdir: args.workdir,
          relPath: args.relPath,
        });
      } else {
        await deleteEntry(args.workdir, args.relPath);
      }
      return { ok: true as const };
    } catch (err) {
      log.warn('delete-entry failed', { relPath: args.relPath, error: String(err) });
      return { ok: false as const, message: describeSshRemoteWriteError(err) };
    }
  });

  handle(
    FILE_BROWSER_INVOKE.DOWNLOAD,
    async (
      event,
      args: {
        downloadId: string;
        workdir: string;
        relPath: string;
        remoteHostId?: string | null;
        deviceId?: string | null;
        maxFiles?: number;
      },
    ) => {
      if (!args?.downloadId || !args.workdir || typeof args.relPath !== 'string') {
        return { ok: false as const, message: 'downloadId, workdir and relPath required' };
      }
      if (activeDownloadIds.has(args.downloadId)) {
        return { ok: false as const, message: 'download already active' };
      }
      activeDownloadIds.add(args.downloadId);
      const owner = BrowserWindow.fromWebContents(event.sender);
      const emit = (payload: DownloadProgress): void => {
        if (!event.sender.isDestroyed()) {
          event.sender.send(FILE_BROWSER_PUSH.DOWNLOAD_PROGRESS, {
            downloadId: args.downloadId,
            workdir: args.workdir,
            ...payload,
          });
        }
      };
      try {
        emit({
          phase: 'preparing',
          totalFiles: 0,
          totalBytes: 0,
          completedFiles: 0,
          completedBytes: 0,
          currentPath: null,
        });
        const sshWorkdir = sshProjectWorkdir(args.workdir, args.remoteHostId);
        const stat = async (relPath: string) => {
          if (sshWorkdir) return sshStat(sshWorkdir, relPath);
          if (isAwbRemoteHostId(args.remoteHostId)) return awbStat(args.workdir, relPath);
          if (args.deviceId)
            return deviceOpInvoke<{ type: 'file' | 'directory'; size: number; mtimeMs: number }>(
              args.deviceId,
              { op: 'stat', workdir: args.workdir, relPath },
            );
          if (args.remoteHostId)
            return getRemoteFileBrowser().request(args.remoteHostId, 'stat', {
              workdir: args.workdir,
              relPath,
            });
          return statEntry(args.workdir, relPath);
        };
        const list = async (relPath: string): Promise<DownloadEntry[]> => {
          if (sshWorkdir) return sshListDir(sshWorkdir, relPath);
          if (isAwbRemoteHostId(args.remoteHostId)) return awbListDir(args.workdir, relPath);
          if (args.deviceId)
            return deviceOpInvoke<DownloadEntry[]>(args.deviceId, {
              op: 'listDir',
              workdir: args.workdir,
              relPath,
              hideMetaFiles: false,
            });
          if (args.remoteHostId)
            return getRemoteFileBrowser()
              .request(args.remoteHostId, 'listDir', {
                workdir: args.workdir,
                relPath,
                hideMetaFiles: false,
              })
              .then((result) => result.entries);
          const matcher = await loadIgnoreMatcher(args.workdir, {
            hideMetaFiles: false,
            honorVcsIgnore: false,
          });
          return listDir(args.workdir, relPath, matcher);
        };
        const plan = await planWorkdirDownload(
          args.relPath,
          { stat, listDir: list },
          args.maxFiles,
        );
        const rootStat = await stat(args.relPath);
        const normalizedRel = args.relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        const workdirName = isAwbRemoteHostId(args.remoteHostId)
          ? parseAwbWorkdir(args.workdir)
          : args.workdir.split(/[/\\]/).filter(Boolean).pop() || 'workspace';
        const basename = path.posix.basename(normalizedRel) || workdirName;
        const defaultPath = rootStat.type === 'directory' ? `${basename}.zip` : basename;
        const picked = await showSaveDialog(owner, { defaultPath });
        if (picked.canceled || !picked.filePath) {
          return { ok: true as const, canceled: true as const };
        }
        const destination = picked.filePath;
        const writeFile = async (
          relPath: string,
          partPath: string,
          onBytes: (bytes: number) => void,
        ) => {
          // SSH 项目先判:workdir 是 ssh:// 而 remoteHostId 为空时,不能落到本机
          // copyContainedLocalFile 去(那会把远端路径当本机路径读)。
          if (sshWorkdir) {
            const handle = await fsPromises.open(partPath, 'wx');
            try {
              await sshDownloadFile(sshWorkdir, relPath, async (chunk) => {
                await handle.write(chunk);
                onBytes(chunk.byteLength);
              });
            } finally {
              await handle.close();
            }
            return;
          }
          if (!args.remoteHostId && !args.deviceId)
            return copyContainedLocalFile(args.workdir, relPath, partPath, onBytes);
          if (isAwbRemoteHostId(args.remoteHostId)) {
            const handle = await fsPromises.open(partPath, 'wx');
            try {
              await awbDownloadFile(args.workdir, relPath, async (chunk) => {
                await handle.write(chunk);
                onBytes(chunk.byteLength);
              });
            } finally {
              await handle.close();
            }
            return;
          }
          const fileStat = await stat(relPath);
          let reported = 0;
          const cachePath = await fetchRemoteBigFile(
            {
              workdir: args.workdir,
              relPath,
              size: fileStat.size,
              mtimeMs: fileStat.mtimeMs,
              remoteHostId: args.remoteHostId,
              deviceId: args.deviceId,
            },
            (received, _total, phase) => {
              if (phase === 'upload') return;
              const next = Math.max(reported, received);
              onBytes(next - reported);
              reported = next;
            },
          );
          await fsPromises.copyFile(cachePath, partPath, fsConstants.COPYFILE_EXCL);
        };
        if (rootStat.type === 'file') {
          await executeWorkdirDownload(plan, destination, false, { writeFile }, emit);
        } else {
          const stagingDir = await fsPromises.mkdtemp(path.join(tmpdir(), 'kwork-download-'));
          try {
            await executeWorkdirDownload(plan, stagingDir, true, { writeFile }, emit);
            await writeWorkdirZip(plan, stagingDir, destination, basename, emit);
          } finally {
            await fsPromises
              .rm(stagingDir, { recursive: true, force: true })
              .catch(() => undefined);
          }
        }
        return {
          ok: true as const,
          canceled: false as const,
          destination,
          files: plan.files.length,
        };
      } catch (error) {
        log.warn('download failed', { relPath: args.relPath, error: String(error) });
        return {
          ok: false as const,
          message: error instanceof Error ? error.message : String(error),
        };
      } finally {
        activeDownloadIds.delete(args.downloadId);
      }
    },
  );

  handle(FILE_BROWSER_INVOKE.UPLOAD_LOCAL, async (event, args: UploadLocalArgs) => {
    const emitProgress = (payload: Record<string, unknown>): void => {
      if (!args?.uploadId || event.sender.isDestroyed()) return;
      event.sender.send(FILE_BROWSER_PUSH.UPLOAD_PROGRESS, {
        uploadId: args.uploadId,
        workdir: args.workdir,
        ...payload,
      });
    };
    try {
      const destDir = (args.destDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const paths = Array.isArray(args.localPaths) ? args.localPaths.filter(Boolean) : [];
      if (!args.uploadId || !args.workdir || paths.length === 0) {
        return { ok: false as const, message: 'uploadId, workdir and localPaths required' };
      }
      const uploaded: Array<{ relPath: string; size: number }> = [];
      const errors: Array<{ localPath: string; message: string }> = [];
      const pathMod = await import('node:path');
      // Product AWB sessions should always pass remoteHostId='awb', but also
      // detect awb:// workdir so a missing host id cannot fall through to
      // local copyFile (which would create a bogus empty tree).
      const sshWorkdir = sshProjectWorkdir(args.workdir, args.remoteHostId);
      const isAwb =
        isAwbRemoteHostId(args.remoteHostId) ||
        (typeof args.workdir === 'string' &&
          args.workdir.trim().toLowerCase().startsWith('awb://'));
      // Server 上传上限(Web 管理端可配置 upload.max_bytes), 打包/单文件统一用。
      // SSH 项目的字节不落 Server, 但同一条上限对用户是同一个概念, 沿用不另立。
      const uploadMax =
        isAwb || sshWorkdir ? await getAwbUploadMaxBytes() : AWB_UPLOAD_MAX_BYTES;
      // 批次开头 ensure 一次工作区，逐文件上传不再重复打 workspace_list。
      if (isAwb) {
        const ws = parseAwbWorkdir(args.workdir);
        // `ssh-*` 是 ssh:// 项目的 scratch 工作区(名字由 host+dir 推导,不是用户输入),
        // 由会话创建时按需建。草稿页还没发第一条消息就拖文件时它还不存在,这里补建。
        await awbEnsureWorkspaceNamed(ws, { createIfMissing: ws.startsWith('ssh-') });
      }

      type Planned = { localPath: string; relPath: string; size: number };
      const plannedFiles: Planned[] = [];
      type PlannedFolder = { localPath: string; destRel: string; base: string };
      const plannedFolders: PlannedFolder[] = [];
      const plannedEmptyDirs: Array<{ relBase: string; dirAbs: string }> = [];
      // Files over the cap. Collected across the whole plan so the user gets one
      // rejection listing every offender, instead of fixing them one at a time.
      const oversized: OversizeEntry[] = [];

      function planEmptyDir(relBase: string, dirAbs: string): void {
        if (!relBase) return;
        plannedEmptyDirs.push({ relBase, dirAbs });
      }

      async function ensureEmptyDir(relBase: string, dirAbs: string): Promise<void> {
        if (!relBase) return;
        try {
          if (sshWorkdir) {
            await sshCreateFolder(sshWorkdir, relBase);
          } else if (isAwb) {
            await awbCreateFolder(args.workdir, relBase);
          } else if (!args.remoteHostId) {
            const destAbs = pathMod.join(args.workdir, ...relBase.split('/'));
            await fsPromises.mkdir(destAbs, { recursive: true });
          }
        } catch (err) {
          errors.push({
            localPath: dirAbs,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }

      /** Recursively collect files under dirAbs; relBase is workspace-relative parent. */
      async function walkDir(dirAbs: string, relBase: string): Promise<void> {
        let entries: import('node:fs').Dirent[];
        try {
          entries = await fsPromises.readdir(dirAbs, { withFileTypes: true });
        } catch (err) {
          errors.push({
            localPath: dirAbs,
            message: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        if (entries.length === 0) {
          planEmptyDir(relBase, dirAbs);
          return;
        }
        for (const ent of entries) {
          if (ent.name === 'node_modules' || ent.name === '.DS_Store' || ent.name === 'Thumbs.db') {
            continue;
          }
          const childAbs = pathMod.join(dirAbs, ent.name);
          const childRel = relBase ? `${relBase}/${ent.name}` : ent.name;
          if (ent.isDirectory()) {
            await walkDir(childAbs, childRel);
          } else if (ent.isFile()) {
            try {
              const st = await fsPromises.stat(childAbs);
              if (st.size > uploadMax) {
                oversized.push({ localPath: childAbs, size: st.size });
                continue;
              }
              plannedFiles.push({ localPath: childAbs, relPath: childRel, size: st.size });
            } catch (err) {
              errors.push({
                localPath: childAbs,
                message: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
      }

      for (const localPath of paths) {
        try {
          const st = await fsPromises.stat(localPath);
          const base =
            localPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'upload.bin';
          if (st.isFile()) {
            if (st.size > uploadMax) {
              oversized.push({ localPath, size: st.size });
              continue;
            }
            plannedFiles.push({
              localPath,
              relPath: destDir ? `${destDir}/${base}` : base,
              size: st.size,
            });
          } else if (st.isDirectory()) {
            const folderRel = destDir ? `${destDir}/${base}` : base;
            if (isAwb) {
              // AWB: pack → single upload → server extract (avoids N multipart RTTs).
              plannedFolders.push({ localPath, destRel: folderRel, base });
            } else {
              await walkDir(localPath, folderRel);
            }
          } else {
            errors.push({ localPath, message: 'not a file or directory' });
          }
        } catch (err) {
          errors.push({
            localPath,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // ── AWB folder pack (local only — nothing is uploaded in this pass) ──
      // Packing every folder before the first upload is what makes an oversize
      // rejection leave zero files on the Server.
      const packedFolders: Array<{ folder: PlannedFolder; packed: FolderZipResult }> = [];
      /** Set when a packed archive as a whole exceeds the cap (no single offender). */
      let oversizedArchiveMessage: string | null = null;
      let packedBytes: number | undefined;
      for (const folder of plannedFolders) {
        emitProgress({
          phase: 'packing',
          totalFiles: 0,
          totalBytes: 0,
          completedFiles: 0,
          completedBytes: 0,
          currentPath: folder.base,
          errors: [...errors],
        });
        try {
          // File-browser only skips node_modules — .git is kept so the uploaded
          // tree stays a real repo on the Server (branch/worktree isolation).
          const packed = await packLocalFolderToZip(folder.localPath, {
            skipDirNames: FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES,
          });
          for (const e of packed.errors) errors.push(e);

          log.info('AWB folder pack result', {
            localPath: folder.localPath,
            destRel: folder.destRel,
            files: packed.files.length,
            emptyDirs: packed.emptyDirs.length,
            skipped: packed.skipped.length,
            zipBytes: packed.packedBytes,
            errors: packed.errors.length,
          });
          packedFolders.push({ folder, packed });
        } catch (err) {
          if (isFolderZipTooLargeError(err)) {
            for (const o of err.oversized) oversized.push(o);
            if (err.oversized.length === 0) {
              oversizedArchiveMessage ??= err.message;
              if (typeof err.packedBytes === 'number') {
                packedBytes = Math.max(packedBytes ?? 0, err.packedBytes);
              }
            }
            continue;
          }
          log.warn('AWB folder pack failed', {
            localPath: folder.localPath,
            error: String(err),
          });
          errors.push({
            localPath: folder.localPath,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // ── Reject the whole batch when anything exceeds the cap ─────────────
      // Uploading the rest would land a tree that looks complete but silently
      // misses files, so nothing goes up until the user is under the limit.
      if (oversized.length > 0 || oversizedArchiveMessage) {
        log.info('upload rejected: over size cap', {
          workdir: args.workdir,
          limit: uploadMax,
          oversized: oversized.length,
          archiveTooLarge: Boolean(oversizedArchiveMessage),
        });
        // The batch loop below is where packed temp archives get cleaned; this
        // early return sits before it, so remove what we already packed here —
        // otherwise the oversize path (the whole point of pre-packing) leaks.
        for (const { packed } of packedFolders) {
          await cleanupPackedFolderArchive(packed.archivePath);
        }
        return {
          ok: false as const,
          code: 'FS_TOO_LARGE' as const,
          limit: uploadMax,
          packedBytes,
          oversized,
          message:
            oversizedArchiveMessage ??
            `file too large (max ${uploadMax} bytes): ${oversized
              .map((o) => `${o.localPath} (${o.size} bytes)`)
              .join(', ')}`,
          uploaded: [] as Array<{ relPath: string; size: number }>,
          errors,
        };
      }

      for (const { relBase, dirAbs } of plannedEmptyDirs) {
        await ensureEmptyDir(relBase, dirAbs);
      }

      // ── AWB folder upload / extract ──────────────────────────────────────
      for (const { folder, packed } of packedFolders) {
        // Zero-partial-landing: the temp archive is removed on every exit
        // path below (success, upload/extract failure).
        const packedArchivePath = packed.archivePath;
        try {
          if (packed.files.length === 0 && packed.emptyDirs.length === 0) {
            // Empty folder is a valid upload: just create the destination dir.
            // If everything was filtered (node_modules), still land an empty
            // shell and surface a soft warning instead of failing hard.
            await awbCreateFolder(args.workdir, folder.destRel);
            uploaded.push({ relPath: folder.destRel, size: 0 });
            if (packed.skipped.length > 0) {
              errors.push({
                localPath: folder.localPath,
                message:
                  `empty folder created; skipped ${packed.skipped.length} ` +
                  `(${packed.skipped
                    .slice(0, 3)
                    .map((s) => s.reason)
                    .join('; ')}${packed.skipped.length > 3 ? '…' : ''})`,
              });
            }
            emitProgress({
              phase: 'uploading',
              totalFiles: 1,
              totalBytes: 0,
              completedFiles: 1,
              completedBytes: 0,
              currentPath: folder.destRel,
              errors: [...errors],
            });
            continue;
          }

          const archiveRel = awbTempArchiveRelPath(folder.base);
          const totalBytes = Math.max(packed.totalUncompressedBytes, packed.packedBytes);
          emitProgress({
            phase: 'uploading',
            totalFiles: Math.max(1, packed.files.length),
            totalBytes,
            completedFiles: 0,
            completedBytes: 0,
            currentPath: archiveRel,
            errors: [...errors],
          });

          // Stream the validated temp archive straight off disk — the file body
          // never enters the main-process heap. `packed.packedBytes` is the
          // WriteStream's bytesWritten after 'close', i.e. the archive's real
          // on-disk size, so it is exactly what Content-Length will advertise.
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
            args.workdir,
            archiveRel,
            source,
            pathMod.basename(archiveRel),
          );

          emitProgress({
            phase: 'extracting',
            totalFiles: Math.max(1, packed.files.length),
            totalBytes,
            completedFiles: 0,
            completedBytes: 0,
            currentPath: folder.destRel,
            errors: [...errors],
          });

          const extracted = await awbExtractArchive(args.workdir, archiveRel, {
            destPrefix: folder.destRel,
            deleteArchive: true,
          });

          log.info('AWB folder extract result', {
            destRel: folder.destRel,
            archiveRel,
            extracted: extracted.extracted,
          });

          // Ensure parent folder exists even if zip only had nested paths.
          try {
            await awbCreateFolder(args.workdir, folder.destRel);
          } catch {
            // parent may already exist from extract
          }

          for (const f of packed.files) {
            uploaded.push({
              relPath: `${folder.destRel}/${f.zipPath}`,
              size: f.size,
            });
          }
          for (const d of packed.emptyDirs) {
            uploaded.push({ relPath: `${folder.destRel}/${d}`, size: 0 });
          }
          if (packed.files.length === 0 && packed.emptyDirs.length > 0) {
            // empty-dir-only pack: surface the folder root itself
            uploaded.push({ relPath: folder.destRel, size: 0 });
          }

          emitProgress({
            phase: 'uploading',
            totalFiles: Math.max(1, packed.files.length),
            totalBytes,
            completedFiles: Math.max(1, packed.files.length),
            completedBytes: totalBytes,
            currentPath: folder.destRel,
            errors: [...errors],
          });
        } catch (err) {
          log.warn('AWB folder upload failed', {
            localPath: folder.localPath,
            error: String(err),
          });
          errors.push({
            localPath: folder.localPath,
            message: err instanceof Error ? err.message : String(err),
          });
        } finally {
          await cleanupPackedFolderArchive(packedArchivePath);
        }
      }

      // ── Per-file upload (SSH chunks / AWB single files / local copy) ─────
      const totalBytes = plannedFiles.reduce((sum, item) => sum + item.size, 0);
      if (plannedFiles.length > 0) {
        emitProgress({
          phase: 'uploading',
          totalFiles: plannedFiles.length,
          totalBytes,
          completedFiles: 0,
          completedBytes: 0,
          currentPath: plannedFiles[0]?.relPath ?? null,
          errors: [...errors],
        });
      }

      let completedFiles = 0;
      let completedBytes = 0;
      for (const item of plannedFiles) {
        emitProgress({
          phase: 'uploading',
          totalFiles: plannedFiles.length,
          totalBytes,
          completedFiles,
          completedBytes,
          currentPath: item.relPath,
          errors: [...errors],
        });
        try {
          const base = item.relPath.split('/').pop() || 'upload.bin';
          if (sshWorkdir) {
            // 大文件按块推,进度跟着块走——一个 300MB 的包不该在进度条上一动不动。
            let sent = 0;
            const res = await sshUploadFile(sshWorkdir, item.relPath, item.localPath, (bytes) => {
              sent += bytes;
              emitProgress({
                phase: 'uploading',
                totalFiles: plannedFiles.length,
                totalBytes,
                completedFiles,
                completedBytes: completedBytes + sent,
                currentPath: item.relPath,
                errors: [...errors],
              });
            });
            uploaded.push(res);
          } else if (isAwb) {
            const buf = await fsPromises.readFile(item.localPath);
            const res = await awbUploadBytes(args.workdir, item.relPath, buf, base);
            uploaded.push(res);
          } else if (args.remoteHostId) {
            errors.push({
              localPath: item.localPath,
              message: 'binary upload to this remote is not supported',
            });
          } else {
            const destAbs = pathMod.join(args.workdir, ...item.relPath.split('/'));
            await fsPromises.mkdir(pathMod.dirname(destAbs), { recursive: true });
            await fsPromises.copyFile(item.localPath, destAbs);
            uploaded.push({ relPath: item.relPath, size: item.size });
          }
        } catch (err) {
          errors.push({
            localPath: item.localPath,
            message: sshWorkdir ? describeSshRemoteWriteError(err) : errorText(err),
          });
        }
        completedFiles += 1;
        completedBytes += item.size;
        emitProgress({
          phase: 'uploading',
          totalFiles: plannedFiles.length,
          totalBytes,
          completedFiles,
          completedBytes,
          currentPath: item.relPath,
          errors: [...errors],
        });
      }

      if (uploaded.length === 0 && errors.length > 0) {
        return {
          ok: false as const,
          message: errors.map((e) => `${e.localPath}: ${e.message}`).join('; '),
          uploaded,
          errors,
        };
      }
      return { ok: true as const, uploaded, errors };
    } catch (err) {
      log.warn('upload-local failed', { error: String(err) });
      return { ok: false as const, message: String(err) };
    }
  });

  handle(FILE_BROWSER_INVOKE.START_WATCH, async (event, args: WatchArgs) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) throw new Error('no window for sender');
    const sshDir = sshProjectWorkdir(args.workdir, args.remoteHostId);
    if (sshDir) {
      // SSH 项目:桌面没有远端凭证,watch 走 Server 的 /ssh-fs 桥;远端 daemon
      // 内 fs.watch(recursive) 的 fileTree 事件经桥推到这张窗口。首连瞬态失败
      // 由注册表后台重连;节点没有 /ssh-fs 路由时回 UNSUPPORTED,renderer 渲染
      // 手动刷新占位,与 AWB 分支同口径。
      try {
        await sshFsStreamRegistry.startWatch(
          window,
          sshDir,
          (fsEvent) => {
            if (window.isDestroyed()) return;
            window.webContents.send(FILE_BROWSER_PUSH.EVENT, fsEvent);
          },
          args.subscriptionId,
        );
      } catch (err) {
        log.warn('ssh start-watch failed', { workdir: sshDir, error: String(err) });
      }
      return { ok: true };
    }
    if (isAwbRemoteHostId(args.remoteHostId)) {
      // /fs/watch 是 AWB 文件树的唯一推送通道,main 侧不存在任何轮询兜底。
      try {
        await awbWebSocketWatchRegistry.start(
          window,
          args.workdir,
          { hideMetaFiles: args.hideMetaFiles ?? true, subscriptionId: args.subscriptionId },
          (fsEvent) => {
            if (
              fsEvent.type === 'add' ||
              fsEvent.type === 'unlink' ||
              fsEvent.type === 'addDir' ||
              fsEvent.type === 'unlinkDir' ||
              fsEvent.type === 'resync'
            ) {
              invalidateAwbScanResultCache(fsEvent.workdir);
            }
            if (window.isDestroyed()) return;
            window.webContents.send(FILE_BROWSER_PUSH.EVENT, fsEvent);
          },
        );
      } catch (err) {
        log.warn('AWB start-watch failed', { workdir: args.workdir, error: String(err) });
      }
      return { ok: true };
    }
    if (args.remoteHostId) {
      // 远程:daemon 内 fs.watch(recursive),fileTree 事件帧经注册表转发成
      // 与本地完全同形的 FILE_BROWSER_PUSH.EVENT;失败不 throw(renderer 靠
      // 聚焦刷新兜底,watch 是增强不是硬依赖)。
      try {
        await getRemoteWatchRegistry(getRemoteFileBrowser()).start(
          window,
          args.remoteHostId,
          args.workdir,
          { hideMetaFiles: args.hideMetaFiles ?? true },
          (fsEvent) => {
            if (window.isDestroyed()) return;
            window.webContents.send(FILE_BROWSER_PUSH.EVENT, fsEvent);
          },
        );
      } catch (err) {
        log.warn('remote start-watch failed', { hostId: args.remoteHostId, error: String(err) });
      }
      return { ok: true };
    }
    await watcherManager.start(
      window,
      args.workdir,
      { hideMetaFiles: args.hideMetaFiles ?? true },
      (fsEvent: FileTreeEvent) => {
        if (window.isDestroyed()) return;
        window.webContents.send(FILE_BROWSER_PUSH.EVENT, fsEvent);
      },
    );
    return { ok: true };
  });

  handle(FILE_BROWSER_INVOKE.STOP_WATCH, async (event, args: WatchArgs) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) return { ok: true };
    const sshDir = sshProjectWorkdir(args.workdir, args.remoteHostId);
    if (sshDir) {
      sshFsStreamRegistry.stopWatch(window.id, sshDir, args.subscriptionId);
      return { ok: true };
    }
    if (isAwbRemoteHostId(args.remoteHostId)) {
      awbWebSocketWatchRegistry.stop(window.id, args.workdir, args.subscriptionId);
      return { ok: true };
    }
    if (args.remoteHostId) {
      await getRemoteWatchRegistry(getRemoteFileBrowser()).stop(
        window.id,
        args.remoteHostId,
        args.workdir,
      );
      return { ok: true };
    }
    await watcherManager.stop(window.id, args.workdir);
    return { ok: true };
  });

  handle(FILE_BROWSER_INVOKE.GIT_STATUS, async (_event, args: GitStatusArgs) => {
    if (!args?.workdir) {
      return { isGitRepo: false, files: [], truncated: false };
    }
    if (isAwbRemoteHostId(args.remoteHostId)) {
      return awbGitStatus(args.workdir);
    }
    return { isGitRepo: false, files: [], truncated: false };
  });

  handle(FILE_BROWSER_INVOKE.GIT_CHECK_IGNORE, async (_event, args: GitCheckIgnoreArgs) => {
    if (!args?.workdir) {
      return { paths: [], truncated: false };
    }
    const paths = Array.isArray(args.paths) ? args.paths : [];
    if (isAwbRemoteHostId(args.remoteHostId)) {
      return awbGitCheckIgnore(args.workdir, paths);
    }
    return { paths: [], truncated: false };
  });

  log.info('file-browser IPC registered');
}

export type { DirEntry, FileReadResult, FileStat } from '@cindy/file-browser-core';
export type { FileTreeEvent, FileTreeEventType } from './watcher.js';
