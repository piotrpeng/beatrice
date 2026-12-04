/**
 * Team 模式 IPC：渲染进程只经这里访问控制面 `/team/v1/...`。
 *
 * - `team:request`(method, path, body, readId?) → 服务端 `result`，读请求可由同一窗口取消
 * - `team:upload`(spaceId, {filePath} | {filename, contentType, base64}) → blob 视图
 * - `team:uploadFolder`(spaceId, folderPath) → 本机文件夹打成 zip（同「导入本机文件夹」的跳过规则）传成 blob
 * - `team:openBlob`(blobId, filename)   → 下载到临时目录并用系统程序打开
 * - `team:saveBlob`(blobId, filename)   → 弹「另存为」把文件存到用户选的位置（附件卡片的「下载」）；取消返回 {canceled:true}
 * - `team:readBlob`(blobId)             → 文件字节（应用内预览附件用，超过 TEAM_PREVIEW_MAX_BYTES 报 413）
 * - `team:readBlobThumbnail`(blobId)    → 交付物网格的 WebP 小图字节
 * - `team:htmlPreview:mount`(html)      → 隔离页地址：HTML 交给 MCP Apps 的 `cindy-mcp-app:` 协议托管，带自己的 CSP
 *   （主窗口 CSP 不许内联脚本，srcdoc iframe 会继承它，图表脚本跑不起来）；`team:htmlPreview:unmount`(url) 收回
 * - `team:events:start`()               → 开实时流，之后收 `team:event`
 * - `team:notify`({itemId, spaceName, spaceAvatar, title, body, kind, route}) → 角落角色（和 Solo 会话同一张卡、同一档开关）；点击把发起的窗口拉到前台并推 `team:navigate`(route)
 * - `team:openIssueWindow`(spaceId, issueId) → 新开一个只显示该任务详情的窗口（secondary-windows.ts）
 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BrowserWindow, dialog, ipcMain, shell, type WebContents } from 'electron';

import {
  cleanupPackedFolderArchive,
  FOLDER_ZIP_PROJECT_ARTIFACT_DIR_NAMES,
  FOLDER_ZIP_SHARED_SKIP_DIR_NAMES,
  isFolderZipTooLargeError,
  listLocalFolderFiles,
  packLocalFolderToZip,
} from '../awb/folderZip.js';
import { describeTooLarge } from '../awb/importLocalFolder.js';
import { assertMcpAppDocumentCaller, removeMcpAppDocument, supplyMcpAppDocument } from '../mcp-apps/sandboxProtocol.js';
import { showTeamInboxToast, type TeamInboxToastPayload } from '../notificationService.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { openTeamIssueInNewWindow } from '../secondary-windows.js';
import { projectSshDownloadTarget, saveProjectSsh } from './projectSshDownload.js';
import { type DownloadProgress } from '../file-browser/workdir-download.js';
import { employeeSshHome, openEmployeeWorkspace } from './employeeWorkspace.js';
import { TEAM_CONVERSATION_READ_FILE_CHANNEL, TEAM_CONVERSATION_REPLAY_CHANNEL } from '../../shared/teamConversation.js';
import { parseTeamConversationFileInput, readTeamConversationFile } from './teamConversationFiles.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { parseTeamConversationReplayInput } from './teamConversation.js';
import { teamConversationReplay } from './teamConversationRuntime.js';
import { teamEventStream } from './teamEvents.js';
import {
  TEAM_METHODS,
  TEAM_BLOB_MAX_BYTES,
  TeamHttpError,
  assertTeamPath,
  teamDownloadBlobLimited,
  teamDownloadBlobToFile,
  teamDownloadLimited,
  teamDownloadToFile,
  teamPutFile,
  teamRequest,
  teamUploadBlob,
  teamUploadBlobFromFile,
  type TeamMethod,
} from './teamHttp.js';

let registered = false;
const pendingReads = new WeakMap<WebContents, Map<string, AbortController>>();

function readsFor(sender: WebContents): Map<string, AbortController> {
  const existing = pendingReads.get(sender);
  if (existing) return existing;
  const reads = new Map<string, AbortController>();
  pendingReads.set(sender, reads);
  const clear = () => {
    for (const request of reads.values()) request.abort();
    reads.clear();
  };
  sender.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (!inPlace && mainFrame) clear();
  });
  sender.once('destroyed', clear);
  sender.on('render-process-gone', clear);
  return reads;
}

async function withRead<T>(sender: WebContents, readId: unknown, read: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  if (readId == null) return read();
  if (typeof readId !== 'string' || !/^[0-9a-f-]{36}$/.test(readId)) {
    throw new TeamHttpError('invalid read request id', 'invalid_params', 400);
  }
  const reads = readsFor(sender);
  if (reads.has(readId)) throw new TeamHttpError('duplicate read request id', 'invalid_params', 400);
  const controller = new AbortController();
  reads.set(readId, controller);
  try {
    return await read(controller.signal);
  } finally {
    if (reads.get(readId) === controller) reads.delete(readId);
  }
}

/** 应用内预览读文件的上限（PDF / 图片 / 文本）；更大的只能用系统程序打开 */
export const TEAM_PREVIEW_MAX_BYTES = 30 * 1024 * 1024;

/**
 * 团队空间里的 HTML（```html 代码块、HTML 附件）在隔离页里跑：iframe 另加 sandbox="allow-scripts"（不给 same-origin，照 Multica），
 * 这里的 CSP 放行内联脚本和 https 上的脚本 / 样式 / 图片（图表库常从 CDN 引），不许联网请求、嵌套页面和表单。
 */
export const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' https:",
  "style-src 'unsafe-inline' https:",
  'img-src data: blob: https:',
  'media-src data: blob: https:',
  'font-src data: https:',
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/** 和 MCP Apps 文档同一个上限 */
const HTML_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
const HTML_PREVIEW_URL = /^cindy-mcp-app:\/\/([0-9a-f-]{36})-view\/resource$/;

/** 托管一段 HTML，返回 iframe 地址；渲染进程刷新 / 关闭时 sandboxProtocol 按 caller 一并收回 */
export function mountHtmlPreview(html: unknown, caller: string): string {
  if (typeof html !== 'string' || Buffer.byteLength(html) > HTML_PREVIEW_MAX_BYTES) {
    throw new TeamHttpError('html too large', 'invalid_params', 400);
  }
  const viewId = randomUUID();
  supplyMcpAppDocument({ viewId, html, csp: HTML_PREVIEW_CSP, prefersBorder: false }, caller);
  return `cindy-mcp-app://${viewId}-view/resource`;
}

export function unmountHtmlPreview(url: unknown, caller: string): void {
  const id = typeof url === 'string' ? HTML_PREVIEW_URL.exec(url)?.[1] : undefined;
  if (!id) return;
  assertMcpAppDocumentCaller(id, caller);
  removeMcpAppDocument(id);
}

/** 空文件夹也要传一个合法的 zip（只有 end-of-central-directory 记录）。 */
const EMPTY_ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]);

/**
 * 把本机文件夹打成 zip 传成团队空间的 blob（共享文件夹的初始内容、从本机文件夹导入技能）。
 * 跳过规则同共享文件夹上传（`FOLDER_ZIP_SHARED_SKIP_DIR_NAMES`）；`skippedDirs` 是整个没传的目录，界面要告诉用户。
 */
export async function uploadFolderAsBlob(
  spaceId: string,
  folderPath: string,
): Promise<{ blob: unknown; skippedDirs: string[] }> {
  if (!spaceId) throw new TeamHttpError('spaceId required', 'invalid_params', 400);
  const st = await fs.stat(folderPath).catch(() => null);
  if (!st?.isDirectory()) throw new TeamHttpError('folder not found', 'invalid_params', 400);
  let packed;
  try {
    packed = await packLocalFolderToZip(folderPath, {
      skipDirNames: FOLDER_ZIP_SHARED_SKIP_DIR_NAMES,
      artifactDirNames: FOLDER_ZIP_PROJECT_ARTIFACT_DIR_NAMES,
    });
  } catch (error) {
    if (isFolderZipTooLargeError(error)) throw new TeamHttpError(describeTooLarge(error, '上传'), 'fs_too_large', 413);
    throw error;
  }
  try {
    const filename = `${path.basename(folderPath) || 'folder'}.zip`;
    const blob = packed.archivePath
      ? await teamUploadBlobFromFile(spaceId, packed.archivePath, { filename, contentType: 'application/zip' })
      : await teamUploadBlob(spaceId, { filename, contentType: 'application/zip', data: EMPTY_ZIP });
    return { blob, skippedDirs: packed.skippedDirs };
  } finally {
    await cleanupPackedFolderArchive(packed.archivePath);
  }
}

/** 项目文件（共享文件夹 / Git 和 SSH 只读浏览）能下载的地址：只认这几种，渲染进程给的地址不可信 */
const PROJECT_FILE_URL = /^\/team\/v1\/project-resources\/[A-Za-z0-9_-]+\/(files\/content|files\/archive|git\/(?:content|archive)|ssh\/(?:content|archive))\?[^#\s]*$/;

export function projectFileUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !PROJECT_FILE_URL.test(raw)) throw new TeamHttpError('invalid project file url', 'invalid_params', 400);
  return raw;
}

/** 往共享文件夹逐个传文件时的并发数 */
const SHARED_UPLOAD_CONCURRENCY = 4;

/**
 * 把本机的文件 / 文件夹放进共享文件夹的 `destDir` 下（文件夹保留结构）。
 * 一个文件一次流式 PUT（服务端每个文件记版本和修改人），4 个并发；跳过规则同 `uploadFolderAsBlob`。
 * 先列完再传：有超限的文件时一个都不传。返回传了几个、跳过了哪些目录。
 */
export async function uploadToSharedFolder(
  resourceId: string,
  destDir: string,
  localPaths: string[],
): Promise<{ uploaded: number; skippedDirs: string[] }> {
  if (!/^[A-Za-z0-9_-]+$/.test(resourceId)) throw new TeamHttpError('resourceId required', 'invalid_params', 400);
  const base = destDir.replace(/^\/+|\/+$/g, '');
  const jobs: Array<{ file: string; rel: string }> = [];
  const skippedDirs: string[] = [];
  try {
    for (const local of localPaths) {
      const st = await fs.stat(local).catch(() => null);
      if (!st) continue;
      const name = path.basename(local);
      if (st.isFile()) {
        if (st.size > TEAM_BLOB_MAX_BYTES) throw new TeamHttpError('file too large', 'team_project_file_too_large', 413);
        jobs.push({ file: local, rel: name });
      } else if (st.isDirectory()) {
        const listed = await listLocalFolderFiles(local, {
          maxFileBytes: TEAM_BLOB_MAX_BYTES,
          skipDirNames: FOLDER_ZIP_SHARED_SKIP_DIR_NAMES,
          artifactDirNames: FOLDER_ZIP_PROJECT_ARTIFACT_DIR_NAMES,
        });
        for (const f of listed.files) jobs.push({ file: f.localPath, rel: `${name}/${f.zipPath}` });
        for (const dir of listed.skippedDirs) skippedDirs.push(`${name}/${dir}`);
      }
    }
  } catch (error) {
    if (isFolderZipTooLargeError(error)) throw new TeamHttpError(describeTooLarge(error, '上传'), 'team_project_file_too_large', 413);
    throw error;
  }
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const { file, rel } = jobs[next++]!;
      const target = base ? `${base}/${rel}` : rel;
      await teamPutFile(`/team/v1/project-resources/${resourceId}/files/content?path=${encodeURIComponent(target)}`, file);
    }
  };
  await Promise.all(Array.from({ length: Math.min(SHARED_UPLOAD_CONCURRENCY, jobs.length) }, worker));
  return { uploaded: jobs.length, skippedDirs };
}

const TEAM_NOTIFY_KINDS = new Set(['done', 'error', 'needs-reply']);

/** 只接受 Team 页面路由和已知的角色姿势，文字截断（payload 来自渲染进程，不可信）。 */
export function parseTeamNotify(raw: unknown): (TeamInboxToastPayload & { route: string }) | null {
  const p = (raw ?? {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : null);
  const rawItemId = typeof p.itemId === 'string' ? p.itemId : '';
  const isChatReply = rawItemId.startsWith('chat:');
  const itemId = isChatReply ? rawItemId : rawItemId.slice(0, 128);
  const spaceName = str(p.spaceName, 200)?.trim();
  const spaceAvatar = str(p.spaceAvatar, 2_000_000);
  const title = str(p.title, 200)?.trim();
  const body = str(p.body, 500);
  const route = typeof p.route === 'string' ? p.route : '';
  if (!itemId || !spaceName || spaceAvatar === null || !title || body === null) return null;
  if (typeof p.kind !== 'string' || !TEAM_NOTIFY_KINDS.has(p.kind)) return null;
  if (isChatReply) {
    if (p.kind !== 'done' || !/^chat:[\w-]{1,128}$/.test(itemId) ||
        !/^\/team\/[\w-]{1,128}\/chat\?session=[\w-]{1,128}$/.test(route)) return null;
  } else if (!/^[\w-]+$/.test(itemId) || !/^\/team\/[^/?#\s]+\/[\w\-/%.]*(\?issue=[\w\-%.]+)?$/.test(route)) {
    return null;
  }
  return { itemId, spaceName, spaceAvatar, title, body, kind: p.kind as TeamInboxToastPayload['kind'], route };
}

/** 空间 / 任务 id 来自渲染进程，只收字母数字和 `_-`，拼进窗口地址前先过这一关。 */
export function parseTeamIssueTarget(spaceId: unknown, issueId: unknown): { spaceId: string; issueId: string } | null {
  const ok = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{1,128}$/.test(v);
  return ok(spaceId) && ok(issueId) ? { spaceId, issueId } : null;
}

/** IPC 错误带 code/status 回到渲染进程（Electron 只透传 message，这里编码进去）。 */
function rethrow(error: unknown): never {
  if (error instanceof TeamHttpError) {
    throw new Error(JSON.stringify({ team: true, message: error.message, code: error.code, status: error.status, data: error.data }));
  }
  throw error instanceof Error ? error : new Error(String(error));
}

export function registerTeamIpc(): void {
  if (registered) return;
  registered = true;

  ipcMain.handle(TEAM_CONVERSATION_READ_FILE_CHANNEL, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    let input;
    try { input = parseTeamConversationFileInput(raw); }
    catch { return throwIpcError('INVALID_PARAMS', 'Invalid Team conversation file input'); }
    try {
      // 对账与映射留在 main：inline 也必须重新鉴权，但不需要任何 UI 历史快照。
      return await teamConversationReplay.readMediaFile(input,
        target => readTeamConversationFile({ chatId: input.chatId, path: target }));
    }
    catch { return throwIpcError('INTERNAL', 'Unable to read Team conversation file'); }
  });

  const mountedConversations = new Map<number, Map<string, () => void>>();
  ipcMain.handle('team:retainConversation', (event, chatId: unknown, viewId: unknown, retain: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof chatId !== 'string' || !/^[\w-]{1,128}$/.test(chatId) ||
        typeof viewId !== 'string' || !/^[\w-]{1,128}$/.test(viewId) || typeof retain !== 'boolean') {
      return throwIpcError('INVALID_PARAMS', 'Invalid Team conversation subscription');
    }
    const sender = event.sender;
    let views = mountedConversations.get(sender.id);
    if (!views && retain) {
      views = new Map();
      mountedConversations.set(sender.id, views);
      const releaseAll = () => {
        for (const release of mountedConversations.get(sender.id)?.values() ?? []) release();
        mountedConversations.get(sender.id)?.clear();
      };
      sender.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
        if (mainFrame && !inPlace) releaseAll();
      });
      sender.on('render-process-gone', releaseAll);
      sender.once('destroyed', () => {
        releaseAll();
        mountedConversations.delete(sender.id);
      });
    }
    if (!views) return;
    if (retain) {
      if (!views.has(viewId)) views.set(viewId, teamConversationReplay.retain(chatId));
    } else {
      views.get(viewId)?.();
      views.delete(viewId);
    }
  });

  ipcMain.handle(TEAM_CONVERSATION_REPLAY_CHANNEL, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    let input;
    try {
      input = parseTeamConversationReplayInput(raw);
    } catch {
      return throwIpcError('INVALID_PARAMS', 'Invalid Team conversation replay input');
    }
    try {
      return await teamConversationReplay.replay(input);
    } catch {
      // CP 错误和 SDK 诊断可能含原始内容或内部路径；边界只返回固定错误。
      return throwIpcError('INTERNAL', 'Unable to replay Team conversation');
    }
  });

  ipcMain.handle('team:request', async (event, methodRaw: unknown, pathRaw: unknown, body: unknown, readId: unknown) => {
    assertTrustedAppRendererEvent(event);
    const method = String(methodRaw).toUpperCase() as TeamMethod;
    try {
      if (!TEAM_METHODS.includes(method)) throw new TeamHttpError('invalid method', 'invalid_method', 400);
      const target = assertTeamPath(pathRaw);
      const endpoint = decodeURIComponent(target.split(/[?#]/)[0]).replace(/\/+$/, '');
      if (/^\/team\/v1\/chats\/[^/]+\/events$/.test(endpoint)) {
        return throwIpcError('INVALID_PARAMS', 'Use Team conversation replay for conversation events');
      }
      if (/^\/team\/v1\/chats\/[^/]+\/file-access$/.test(endpoint)) {
        return throwIpcError('INVALID_PARAMS', 'Use Team conversation image reader for file access');
      }
      if (readId != null && method !== 'GET') {
        throw new TeamHttpError('invalid read request id', 'invalid_params', 400);
      }
      return await withRead(event.sender, readId, (signal) => signal
        ? teamRequest(method, target, body ?? undefined, signal)
        : teamRequest(method, target, body ?? undefined));
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:request-cancel', (event, readId: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof readId === 'string') pendingReads.get(event.sender)?.get(readId)?.abort();
  });

  ipcMain.handle('team:openEmployeeWorkspace', async (event, employeeIdRaw: unknown, runIdRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      return await openEmployeeWorkspace(
        typeof employeeIdRaw === 'string' ? employeeIdRaw : '',
        typeof runIdRaw === 'string' && runIdRaw ? runIdRaw : null,
      );
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:employeeSshHome', async (event, employeeIdRaw: unknown, hostRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      return await employeeSshHome(
        typeof employeeIdRaw === 'string' ? employeeIdRaw : '',
        typeof hostRaw === 'string' ? hostRaw : '',
      );
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:upload', async (event, spaceIdRaw: unknown, fileRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const spaceId = typeof spaceIdRaw === 'string' ? spaceIdRaw : '';
      const file = (fileRaw ?? {}) as { filePath?: string; filename?: string; contentType?: string; base64?: string; guestCommentId?: string };
      if (!spaceId) throw new TeamHttpError('spaceId required', 'invalid_params', 400);
      if (typeof file.filePath === 'string' && file.filePath) {
        // 从文件流式上传：大文件不再整份 readFile 进内存。
        return await teamUploadBlobFromFile(spaceId, file.filePath, {
          filename: file.filename || path.basename(file.filePath),
          contentType: file.contentType,
          guestCommentId: file.guestCommentId,
        });
      }
      if (typeof file.base64 !== 'string') throw new TeamHttpError('file required', 'invalid_params', 400);
      return await teamUploadBlob(spaceId, {
        filename: file.filename || 'file',
        contentType: file.contentType,
        guestCommentId: file.guestCommentId,
        data: Buffer.from(file.base64, 'base64'),
      });
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:uploadFolder', async (event, spaceIdRaw: unknown, folderRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      return await uploadFolderAsBlob(
        typeof spaceIdRaw === 'string' ? spaceIdRaw : '',
        typeof folderRaw === 'string' ? folderRaw : '',
      );
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:openBlob', async (event, blobIdRaw: unknown, filenameRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const blobId = typeof blobIdRaw === 'string' ? blobIdRaw : '';
      const filename = path.basename(typeof filenameRaw === 'string' && filenameRaw ? filenameRaw : blobId);
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kwork-team-'));
      const target = path.join(dir, filename);
      await teamDownloadBlobToFile(blobId, target);
      await shell.openPath(target);
      return { path: target };
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:saveBlob', async (event, blobIdRaw: unknown, filenameRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const blobId = typeof blobIdRaw === 'string' ? blobIdRaw : '';
      const filename = path.basename(typeof filenameRaw === 'string' && filenameRaw ? filenameRaw : blobId);
      const win = BrowserWindow.fromWebContents(event.sender);
      const options = { defaultPath: filename };
      const picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
      if (picked.canceled || !picked.filePath) return { canceled: true };
      await teamDownloadBlobToFile(blobId, picked.filePath);
      return { canceled: false, path: picked.filePath };
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:readBlob', async (event, blobIdRaw: unknown, readId?: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const blobId = typeof blobIdRaw === 'string' ? blobIdRaw : '';
      const data = await withRead(event.sender, readId, (signal) => teamDownloadBlobLimited(blobId, TEAM_PREVIEW_MAX_BYTES, signal));
      return new Uint8Array(data);
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:readBlobThumbnail', async (event, blobIdRaw: unknown, readId?: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const blobId = typeof blobIdRaw === 'string' ? blobIdRaw : '';
      const url = `/team/v1/blobs/${encodeURIComponent(blobId)}/thumbnail`;
      const data = await withRead(event.sender, readId, (signal) => teamDownloadLimited(url, 8 * 1024 * 1024, signal));
      return new Uint8Array(data);
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:projectFile:open', async (event, urlRaw: unknown, filenameRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const url = projectFileUrl(urlRaw);
      const filename = path.basename(typeof filenameRaw === 'string' && filenameRaw ? filenameRaw : 'file');
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kwork-team-'));
      const target = path.join(dir, filename);
      const ssh = projectSshDownloadTarget(url);
      if (ssh && !ssh.directory) {
        try {
          await saveProjectSsh(ssh, target, () => {});
        } catch (error) {
          await fs.rm(dir, { recursive: true, force: true });
          throw error;
        }
      } else {
        await teamDownloadToFile(url, target);
      }
      await shell.openPath(target);
      return { path: target };
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:projectFile:save', async (event, urlRaw: unknown, filenameRaw: unknown, downloadId?: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const url = projectFileUrl(urlRaw);
      const filename = path.basename(typeof filenameRaw === 'string' && filenameRaw ? filenameRaw : 'file');
      return await withRead(event.sender, downloadId, async (signal) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        const options = { defaultPath: filename };
        const picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
        if (picked.canceled || !picked.filePath) return { canceled: true };
        signal?.throwIfAborted();
        let lastProgress = 0;
        let lastPhase: DownloadProgress['phase'] | undefined;
        const emit = (progress: DownloadProgress): void => {
          const now = Date.now();
          if (progress.phase === lastPhase && now - lastProgress < 100) return;
          lastProgress = now;
          lastPhase = progress.phase;
          if (downloadId && !event.sender.isDestroyed()) {
            event.sender.send('maker:file-browser:download-progress', { downloadId, workdir: '', ...progress });
          }
        };
        emit({ phase: 'preparing', totalFiles: 0, completedFiles: 0, totalBytes: 0, completedBytes: 0, currentPath: filename });
        const ssh = projectSshDownloadTarget(url);
        if (ssh) {
          await saveProjectSsh(ssh, picked.filePath, emit, signal);
        } else {
          await teamDownloadToFile(url, picked.filePath, {
            maxBytes: url.includes('/git/archive?') ? Number.POSITIVE_INFINITY : 4 * 1024 * 1024 * 1024,
            signal,
            onProgress: (bytes, total) => emit({
              phase: 'downloading', totalFiles: 1, completedFiles: 0,
              totalBytes: total, completedBytes: bytes, currentPath: filename,
            }),
          });
        }
        return { canceled: false, path: picked.filePath };
      });
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:projectFile:read', async (event, urlRaw: unknown, readId?: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const path = projectFileUrl(urlRaw);
      return new Uint8Array(await withRead(event.sender, readId, (signal) => teamDownloadLimited(path, TEAM_PREVIEW_MAX_BYTES, signal)));
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:projectFile:upload', async (event, resourceRaw: unknown, destRaw: unknown, pathsRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const paths = Array.isArray(pathsRaw) ? pathsRaw.filter((p): p is string => typeof p === 'string' && !!p) : [];
      return await uploadToSharedFolder(
        typeof resourceRaw === 'string' ? resourceRaw : '',
        typeof destRaw === 'string' ? destRaw : '',
        paths,
      );
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:htmlPreview:mount', (event, html: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      return mountHtmlPreview(html, `renderer:${event.sender.id}`);
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:htmlPreview:unmount', (event, url: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      unmountHtmlPreview(url, `renderer:${event.sender.id}`);
    } catch {
      // 已经收回（渲染进程刷新时一并清掉）
    }
    return true;
  });

  ipcMain.handle('team:notify', (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const payload = parseTeamNotify(raw);
    if (!payload) return false;
    const sender = event.sender;
    return showTeamInboxToast(
      () => BrowserWindow.fromWebContents(sender),
      payload,
      () => {
        if (!sender.isDestroyed()) sender.send('team:navigate', payload.route);
      },
    );
  });

  ipcMain.handle('team:openIssueWindow', (event, spaceId: unknown, issueId: unknown) => {
    assertTrustedAppRendererEvent(event);
    const target = parseTeamIssueTarget(spaceId, issueId);
    if (!target) return false;
    openTeamIssueInNewWindow(target.spaceId, target.issueId, BrowserWindow.fromWebContents(event.sender));
    return true;
  });

  ipcMain.handle('team:events:start', (event) => {
    assertTrustedAppRendererEvent(event);
    teamEventStream.start();
    return true;
  });
}
