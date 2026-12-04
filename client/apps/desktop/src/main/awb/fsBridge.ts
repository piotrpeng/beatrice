/**
 * Map AWB Server fs_* into file-browser DirEntry / FileReadResult shapes.
 */

import {
  AWB_REMOTE_HOST_ID,
  isAwbRemoteHostId,
  parseAwbWorkdir,
  parseAwbWorkdirParts,
} from '../../shared/awbProfile.js';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../logger.js';
import { AwbHttpClient } from './httpClient.js';
import type { AwbUploadSource } from './httpClient.js';
import { createAwbNodeClient } from './controlPlane.js';
import { currentNodeConnection } from './nodeConnection.js';
import {
  captureAwbCredentialsContext,
  isAwbCredentialsContextCurrent,
  readAwbSessionCredentials,
  type AwbCredentialsContext,
} from './store.js';

export { AWB_REMOTE_HOST_ID, isAwbRemoteHostId, parseAwbWorkdir, parseAwbWorkdirParts };

const log = createLogger('awb/fsBridge');

/**
 * Workdir scope for AWB fs operations. A worktree session's logical workdir is
 * `awb://<ws>/.kwork-worktrees/<name>` — the Server fs_* RPCs take a path
 * relative to the *workspace* root, so every relative path must be prefixed
 * with the worktree sub-path. Callers keep seeing worktree-relative paths.
 */
export interface AwbWorkdirScope {
  workspace: string;
  /** Worktree sub-path under the workspace root ('' for a plain workspace). */
  rel: string;
}

export function awbWorkdirScope(workdir: string | null | undefined): AwbWorkdirScope {
  return parseAwbWorkdirParts(workdir);
}

/** Prefix a caller-relative path for the Server RPC (workspace-root relative). */
export function awbRpcPath(scope: AwbWorkdirScope, relPath: string): string {
  const p = (relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  return scope.rel ? `${scope.rel}/${p}`.replace(/\/+$/, '') : p;
}

/** Strip the worktree prefix from a Server-returned path (for caller display). */
export function awbDisplayPath(scope: AwbWorkdirScope, serverPath: string): string {
  const p = (serverPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!scope.rel) return p;
  if (p === scope.rel) return '';
  const prefix = `${scope.rel}/`;
  return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

export interface AwbDirEntry {
  name: string;
  relPath: string;
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
  symlinkTarget?: string;
}

export interface AwbFileReadResult {
  relPath: string;
  content: string;
  size: number;
  mtimeMs: number;
  truncated: boolean;
  targetId?: string;
}

export function getAwbClientOrThrow(): AwbHttpClient {
  const p = readAwbSessionCredentials();
  if (!p) {
    throw Object.assign(new Error('AWB session not configured'), { code: 'AWB_NOT_CONFIGURED' });
  }
  return createAwbNodeClient();
}

export interface BoundAwbFsContext extends AwbCredentialsContext {
  client: AwbHttpClient;
}

export function captureBoundAwbFsContext(): BoundAwbFsContext {
  const context = captureAwbCredentialsContext();
  return {
    ...context,
    client: createAwbNodeClient(),
  };
}

export function assertBoundAwbFsContextCurrent(
  context: Pick<AwbCredentialsContext, 'generation'>,
): void {
  if (!isAwbCredentialsContextCurrent(context)) {
    throw Object.assign(new Error('AWB session credentials changed during operation'), {
      code: 'AWB_CREDENTIALS_CHANGED',
    });
  }
}

function joinRel(parent: string, name: string): string {
  const p = parent.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return p ? `${p}/${name}` : name;
}

export async function awbListDirWithContext(
  context: BoundAwbFsContext,
  workdir: string,
  relPath = '',
): Promise<AwbDirEntry[]> {
  assertBoundAwbFsContextCurrent(context);
  const scope = awbWorkdirScope(workdir);
  const path = awbRpcPath(scope, relPath);
  const res = await context.client.rpc<{
    path?: string;
    entries?: Array<{ name: string; type: string; size: number; mtime: number; symlinkTarget?: string }>;
  } | null>('fs_list', { workspace: scope.workspace, path });
  // Defensive: empty_result is thrown by rpc(); still guard in case callers mock rpc.
  const entries = Array.isArray(res?.entries) ? res!.entries! : [];
  return entries
    .filter((e) => e && e.name)
    .map<AwbDirEntry>((e) => ({
      name: e.name,
      relPath: joinRel(relPath, e.name),
      type: e.type === 'dir' || e.type === 'directory' ? 'directory' : 'file',
      size: Number(e.size) || 0,
      mtimeMs: (Number(e.mtime) || 0) * (Number(e.mtime) > 1e12 ? 1 : 1000),
      ...(typeof e.symlinkTarget === 'string' && (!scope.rel || e.symlinkTarget === scope.rel ||
        e.symlinkTarget.startsWith(`${scope.rel}/`))
        ? { symlinkTarget: awbDisplayPath(scope, e.symlinkTarget === '.' ? '' : e.symlinkTarget) } : {}),
    }))
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
}

export async function awbListDir(workdir: string, relPath = ''): Promise<AwbDirEntry[]> {
  return awbListDirWithContext(captureBoundAwbFsContext(), workdir, relPath);
}

export async function awbReadFileWithContext(
  context: BoundAwbFsContext,
  workdir: string,
  relPath: string,
): Promise<AwbFileReadResult> {
  assertBoundAwbFsContextCurrent(context);
  const scope = awbWorkdirScope(workdir);
  const path = awbRpcPath(scope, relPath);
  const res = await context.client.rpc<{ path: string; content: string; size: number; targetId?: string }>('fs_read', {
    workspace: scope.workspace,
    path,
  });
  return {
    relPath: awbDisplayPath(scope, res.path ?? path),
    content: res.content ?? '',
    size: Number(res.size) || (res.content ? res.content.length : 0),
    mtimeMs: Date.now(),
    truncated: false,
    targetId: res.targetId,
  };
}

export async function awbReadFile(workdir: string, relPath: string): Promise<AwbFileReadResult> {
  return awbReadFileWithContext(captureBoundAwbFsContext(), workdir, relPath);
}

export async function awbWriteFile(
  workdir: string,
  relPath: string,
  content: string,
  expectedTargetId?: string,
): Promise<void> {
  const scope = awbWorkdirScope(workdir);
  const client = getAwbClientOrThrow();
  const path = awbRpcPath(scope, relPath);
  await client.rpc('fs_write', { workspace: scope.workspace, path, content, expected_target_id: expectedTargetId });
  invalidateAwbScanResultCache(workdir);
}

export async function awbDownloadFileWithContext(
  context: BoundAwbFsContext,
  workdir: string,
  relPath: string,
  onChunk: (chunk: Uint8Array) => Promise<void>,
  /** 中止时断开下载连接(用户取消取回 / 发起窗口关闭)。 */
  signal?: AbortSignal,
): Promise<void> {
  assertBoundAwbFsContextCurrent(context);
  const scope = awbWorkdirScope(workdir);
  const path = awbRpcPath(scope, relPath);
  const response = await context.client.fsDownload(scope.workspace, path, null, signal);
  assertBoundAwbFsContextCurrent(context);
  const reader = response.body!.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      assertBoundAwbFsContextCurrent(context);
      if (value?.byteLength) await onChunk(value);
    }
  } finally {
    // 错误/提前退出时取消网络流,不留一个还在收数据的连接(下载 body 现在直连
    // 网络 stream,不再有「读完就完」的内存副本兜底)。
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function awbDownloadFile(
  workdir: string,
  relPath: string,
  onChunk: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
  return awbDownloadFileWithContext(captureBoundAwbFsContext(), workdir, relPath, onChunk);
}

// ── 工作区之外、个人根之内 ────────────────────────────────────────────────────
// Claude 常往工作区之外、但仍属于同一个 operator 的地方写文件(`~/.claude/skills`、
// `~/tmp`、另一个工作区)。fs_* 的根钉在单个工作区上够不着这些路径,所以按绝对路径
// 走 personal_* 通道,归属由 Server 判定(个人根之外 / `state` 运行时目录 →
// `fs_path_escape`)。只读:写入仍然只走工作区接口。

export async function awbPersonalStatWithContext(
  context: BoundAwbFsContext,
  absPath: string,
): Promise<{ type: 'file' | 'directory'; size: number; mtimeMs: number }> {
  assertBoundAwbFsContextCurrent(context);
  const res = await context.client.rpc<{ type?: string; size?: number; mtime?: number }>(
    'personal_stat',
    { path: absPath },
  );
  return {
    type: res.type === 'dir' || res.type === 'directory' ? 'directory' : 'file',
    size: Number(res.size) || 0,
    mtimeMs: (Number(res.mtime) || 0) * (Number(res.mtime) > 1e12 ? 1 : 1000),
  };
}

/**
 * 按 Range 打开 Server 上的文件,直接把节点响应(200/206 + 网络流)交回调用方。
 * `workdir` 为 null 时 `path` 是工作区外、个人根内的绝对路径。
 */
export async function awbOpenRangeWithContext(
  context: BoundAwbFsContext,
  workdir: string | null,
  path: string,
  range: string | null,
  signal?: AbortSignal,
): Promise<Response> {
  assertBoundAwbFsContextCurrent(context);
  if (workdir === null) return context.client.fsDownload(null, path, range, signal);
  const scope = awbWorkdirScope(workdir);
  return context.client.fsDownload(scope.workspace, awbRpcPath(scope, path), range, signal);
}

export async function awbPersonalDownloadWithContext(
  context: BoundAwbFsContext,
  absPath: string,
  onChunk: (chunk: Uint8Array) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  assertBoundAwbFsContextCurrent(context);
  const response = await context.client.fsDownload(null, absPath, null, signal);
  assertBoundAwbFsContextCurrent(context);
  const reader = response.body!.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      assertBoundAwbFsContextCurrent(context);
      if (value?.byteLength) await onChunk(value);
    }
  } finally {
    // 同 awbDownloadFileWithContext:错误/提前退出必须取消网络流。
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** True when the Server refused a path as outside the operator's own space. */
export function isAwbOutOfScopeError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^(FS_PATH_ESCAPE|FS_PATH_FORBIDDEN|FS_PATH_INVALID)$/i.test(code);
}

export function isAwbNotFoundError(error: unknown): boolean {
  const candidate = error as { code?: unknown; status?: unknown } | null;
  const code = typeof candidate?.code === 'string' ? candidate.code.toUpperCase() : '';
  return candidate?.status === 404 || code === 'NOT_FOUND' || code === 'FS_NOT_FOUND';
}

/** Soft cap kept in sync with server upload limit. */
export const AWB_UPLOAD_MAX_BYTES = 500 * 1024 * 1024;

/**
 * Server 上传上限的运行时值(Web 管理端可在平台设置里改 upload.max_bytes,
 * 通过 agent_capabilities.upload_max_bytes 下发)。带进程内缓存, session credentials
 * 切换/重连后刷新。取不到时回退本地默认(AWB_UPLOAD_MAX_BYTES)。
 */
let awbUploadMaxBytesCache: number | null = null;
let awbUploadMaxBytesCacheKey: string | null = null;

export function resetAwbUploadMaxBytesCache(): void {
  awbUploadMaxBytesCache = null;
  awbUploadMaxBytesCacheKey = null;
}

export async function getAwbUploadMaxBytes(): Promise<number> {
  let credentials;
  try {
    credentials = readAwbSessionCredentials();
  } catch {
    // 非 Electron 环境(纯 Node 打包路径 / 单测): 无 AWB 配置, 回退本地默认。
    return AWB_UPLOAD_MAX_BYTES;
  }
  if (!credentials) return AWB_UPLOAD_MAX_BYTES;
  const key = `${credentials.nodeId.trim()}\0${credentials.operator.trim()}`;
  if (awbUploadMaxBytesCache != null && awbUploadMaxBytesCacheKey === key) {
    return awbUploadMaxBytesCache;
  }
  try {
    const client = createAwbNodeClient();
    // 上传上限是**平台级**设置(服务端从 settings 读,不按引擎分桶),缓存键也只有
    // (nodeId, operator)。`agent` 只是 agent_capabilities 的必填参数,对这一项取值
    // 无意义,所以固定传一个而不是把引擎接进来 —— 接进来会让人以为它是 per-engine 的。
    //
    // 服务端哪天真按引擎分桶 upload_max_bytes,这里必须同时改两处:传会话实际引擎,
    // 且缓存键加上引擎。只改前者会拿到上一个引擎缓存住的值。
    const caps = await client.rpc<{ upload_max_bytes?: unknown }>('agent_capabilities', {
      agent: 'claude-code',
    });
    const raw = caps?.upload_max_bytes;
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isFinite(n) && n > 0) {
      awbUploadMaxBytesCache = Math.floor(n);
      awbUploadMaxBytesCacheKey = key;
      return awbUploadMaxBytesCache;
    }
  } catch (err) {
    log.warn('[awb] agent_capabilities upload_max_bytes lookup failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return AWB_UPLOAD_MAX_BYTES;
}

/**
 * Upload local file bytes into AWB workspace (raw body /fs/upload).
 *
 * 默认不做 workspace 探测：fs_upload 对不存在的工作区返回 404，错误由 Server
 * 给出。批量上传（stageAttachments / file-browser）在批次开头 ensure 一次，
 * 避免每个文件都打一次 workspace_list。
 */
export async function awbUploadBytes(
  workdir: string,
  relPath: string,
  data: Uint8Array,
  filename?: string,
  opts?: { ensureWorkspace?: boolean },
): Promise<{ relPath: string; size: number }> {
  const scope = awbWorkdirScope(workdir);
  if (opts?.ensureWorkspace) {
    await awbEnsureWorkspaceNamed(scope.workspace, { createIfMissing: false });
  }
  const client = getAwbClientOrThrow();
  const path = awbRpcPath(scope, relPath);
  if (!path) {
    throw Object.assign(new Error('upload path required'), { code: 'INVALID_PATH' });
  }
  const uploadMax = await getAwbUploadMaxBytes();
  if (data.byteLength > uploadMax) {
    throw Object.assign(new Error(`file too large (max ${uploadMax} bytes)`), {
      code: 'FS_TOO_LARGE',
    });
  }
  const name = filename || path.split('/').pop() || 'upload.bin';
  const res = await client.fsUpload(scope.workspace, path, data, name);
  invalidateAwbScanResultCache(workdir);
  return {
    relPath: awbDisplayPath(scope, res.path ?? path),
    size: Number(res.size) || data.byteLength,
  };
}

/**
 * Re-openable upload source over a **local file** (E2c contract consumer side).
 *
 * 每次 `openStream()` 重新 createReadStream,401 换票重试时从文件头重新读起,
 * 重试边界上没有完整 Buffer 拷贝。大文件 / 流式 ZIP 产物一律用这个入口上传。
 */
export function awbUploadSourceFromBufferFile(localPath: string, size: number): AwbUploadSource {
  return {
    size,
    openStream: () => {
      // Stop at the stat'd size: a user file still being written (a live log)
      // must not overrun the Content-Length this size was declared as.
      const stream = createReadStream(localPath, size > 0 ? { end: size - 1 } : undefined);
      return {
        [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
      };
    },
  };
}

/**
 * Stream-upload a re-openable source into an AWB workspace (raw body).
 *
 * 与 `awbUploadBytes` 的差异:文件体不进内存,transport 按块写并尊重
 * backpressure。调用方必须先保证 `source.size ≤ getAwbUploadMaxBytes()`
 * (streaming 路径无法先读出字节再校验)。
 */
export async function awbUploadSourceWithContext(
  context: BoundAwbFsContext,
  workdir: string,
  relPath: string,
  source: AwbUploadSource,
  filename?: string,
): Promise<{ relPath: string; size: number }> {
  assertBoundAwbFsContextCurrent(context);
  const scope = awbWorkdirScope(workdir);
  const path = awbRpcPath(scope, relPath);
  if (!path) {
    throw Object.assign(new Error('upload path required'), { code: 'INVALID_PATH' });
  }
  const name = filename || path.split('/').pop() || 'upload.bin';
  const res = await context.client.fsUploadStream(scope.workspace, path, source, name);
  invalidateAwbScanResultCache(workdir);
  return {
    relPath: awbDisplayPath(scope, res.path ?? path),
    size: Number(res.size) || source.size,
  };
}

export type AwbExtractArchiveResult = {
  archive: string;
  dest_prefix?: string;
  extracted: number;
  entries: Array<{ path: string; kind: string; size?: number }>;
  deleted_archive?: boolean;
};

/**
 * Extract a workspace-relative .zip (uploaded via /fs/upload) into the workspace.
 * Prefer deleteArchive=true for temporary folder-upload packs.
 */
export async function awbExtractArchive(
  workdir: string,
  archiveRelPath: string,
  opts?: { destPrefix?: string; deleteArchive?: boolean },
): Promise<AwbExtractArchiveResult> {
  const scope = awbWorkdirScope(workdir);
  const client = getAwbClientOrThrow();
  const path = awbRpcPath(scope, archiveRelPath);
  if (!path) {
    throw Object.assign(new Error('archive path required'), { code: 'INVALID_PATH' });
  }
  const destPrefix = awbRpcPath(scope, opts?.destPrefix || '').replace(/\/+$/, '');
  const result = await client.rpc<AwbExtractArchiveResult>('fs_extract_archive', {
    workspace: scope.workspace,
    path,
    dest_prefix: destPrefix,
    delete_archive: opts?.deleteArchive !== false,
  });
  invalidateAwbScanResultCache(workdir);
  return result;
}

/**
 * 新建文件 / 文件夹前的存在性检查。
 *
 * Server 的 `fs_write` 是 `O_WRONLY|O_CREAT|O_TRUNC`（拿空串新建会把同名文件截成
 * 0 字节），`fs_mkdir` 撞名静默成功 —— 两个都不会告诉用户名字被占了。本地走
 * `fs.open(..., 'wx')`（存在即失败），SSH 侧有 `sshAssertEntryFree`；AWB 在这条
 * 路径上要和它们对齐，宁可回一句「已存在」，也不要无声毁掉一个文件。
 *
 * 判据取父目录的一次 listing，而不是 stat 目标再猜错误码（与 SSH 侧同一理由：
 * 目标不存在与连不上可能同码）。
 */
export async function awbAssertEntryFree(workdir: string, relPath: string): Promise<void> {
  const rel = (relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!rel) throw new Error('a name is required');
  const cut = rel.lastIndexOf('/');
  const parent = cut < 0 ? '' : rel.slice(0, cut);
  const name = cut < 0 ? rel : rel.slice(cut + 1);
  // 传调用方相对路径：awbListDir 自己会按 workdir 的 worktree 子路径补前缀。
  const entries = await awbListDir(workdir, parent);
  if (entries.some((entry) => entry.name === name)) {
    throw new Error(`"${name}" already exists`);
  }
}

export async function awbCreateFile(
  workdir: string,
  relPath: string,
): Promise<{ relPath: string; type: 'file'; size: number; mtimeMs: number }> {
  const path = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  await awbWriteFile(workdir, path, '');
  return { relPath: path, type: 'file', size: 0, mtimeMs: Date.now() };
}

export async function awbCreateFolder(
  workdir: string,
  relPath: string,
): Promise<{ relPath: string; type: 'directory'; size: number; mtimeMs: number }> {
  const scope = awbWorkdirScope(workdir);
  const client = getAwbClientOrThrow();
  const path = awbRpcPath(scope, relPath);
  await client.rpc('fs_mkdir', { workspace: scope.workspace, path });
  invalidateAwbScanResultCache(workdir);
  return { relPath: awbDisplayPath(scope, path), type: 'directory', size: 0, mtimeMs: Date.now() };
}

export async function awbRenameEntry(
  workdir: string,
  fromRel: string,
  toRel: string,
): Promise<{ relPath: string; type: 'file' | 'directory'; size: number; mtimeMs: number }> {
  const scope = awbWorkdirScope(workdir);
  const client = getAwbClientOrThrow();
  const fromPath = awbRpcPath(scope, fromRel);
  const toPath = awbRpcPath(scope, toRel);
  const result = await client.rpc<{
    path: string;
    type: string;
    size: number;
    mtime: number;
  }>('fs_rename', { workspace: scope.workspace, from_path: fromPath, to_path: toPath });
  invalidateAwbScanResultCache(workdir);
  const mtime = Number(result.mtime) || 0;
  return {
    relPath: awbDisplayPath(scope, result.path || toPath),
    type: result.type === 'dir' || result.type === 'directory' ? 'directory' : 'file',
    size: Number(result.size) || 0,
    mtimeMs: mtime * (mtime > 1e12 ? 1 : 1000),
  };
}

export async function awbDeleteEntry(workdir: string, relPath: string): Promise<void> {
  const scope = awbWorkdirScope(workdir);
  const client = getAwbClientOrThrow();
  const path = awbRpcPath(scope, relPath);
  await client.rpc('fs_delete', { workspace: scope.workspace, path });
  invalidateAwbScanResultCache(workdir);
}

export async function awbStatWithContext(
  context: BoundAwbFsContext,
  workdir: string,
  relPath: string,
): Promise<{ relPath: string; type: 'file' | 'directory'; size: number; mtimeMs: number }> {
  assertBoundAwbFsContextCurrent(context);
  const path = (relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!path) {
    return { relPath: '', type: 'directory', size: 0, mtimeMs: Date.now() };
  }
  // list parent and find entry
  const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const name = path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path;
  const entries = await awbListDirWithContext(context, workdir, parent);
  const hit = entries.find((e) => e.name === name);
  if (!hit) {
    // try read as file
    try {
      const f = await awbReadFileWithContext(context, workdir, path);
      return { relPath: path, type: 'file', size: f.size, mtimeMs: f.mtimeMs };
    } catch (error) {
      if (!isAwbNotFoundError(error)) throw error;
      throw Object.assign(new Error(`path not found: ${path}`), { code: 'NOT_FOUND' });
    }
  }
  return {
    relPath: path,
    type: hit.type,
    size: hit.size,
    mtimeMs: hit.mtimeMs,
  };
}

export async function awbStat(
  workdir: string,
  relPath: string,
): Promise<{ relPath: string; type: 'file' | 'directory'; size: number; mtimeMs: number }> {
  return awbStatWithContext(captureBoundAwbFsContext(), workdir, relPath);
}

/**
 * Server `workspace_create` is not idempotent: existing names return
 * HTTP 400 + `workspace already exists` (`workspace_error`).
 * `@` scan / file-browser both call ensure before list; list↔create races
 * (or a flaky workspace_list) used to kill the whole scan with "扫描失败".
 */
export function isAwbWorkspaceAlreadyExistsError(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown } | null;
  const code = typeof candidate?.code === 'string' ? candidate.code : '';
  const message =
    error instanceof Error
      ? error.message
      : typeof candidate?.message === 'string'
        ? candidate.message
        : String(error ?? '');
  if (/workspace already exists/i.test(message)) return true;
  return code === 'workspace_error' && /already exists/i.test(message);
}

export type AwbEnsureWorkspaceOptions = {
  /** 默认 true。打开旧会话 / 续聊时必须 false，避免给新账号偷偷建同名工作区。 */
  createIfMissing?: boolean;
};

export class AwbWorkspaceNotFoundError extends Error {
  readonly code = 'AWB_WORKSPACE_NOT_FOUND';
  readonly workspace: string;
  constructor(workspace: string) {
    super(`AWB workspace not found for current account: ${workspace}`);
    this.name = 'AwbWorkspaceNotFoundError';
    this.workspace = workspace;
  }
}

/** Testable ensure: inject rpc client. */
export async function awbEnsureWorkspaceNamedWithClient(
  client: Pick<AwbHttpClient, 'rpc'>,
  name: string,
  options: AwbEnsureWorkspaceOptions = {},
): Promise<void> {
  const workspace = name.trim();
  if (!workspace) return;
  const createIfMissing = options.createIfMissing !== false;

  let known = false;
  try {
    const listed = await client.rpc<{ workspaces?: Array<{ name?: string }> }>('workspace_list');
    known =
      Array.isArray(listed.workspaces) &&
      listed.workspaces.some((w) => String(w?.name ?? '') === workspace);
  } catch {
    if (!createIfMissing) {
      throw new AwbWorkspaceNotFoundError(workspace);
    }
    // list failed — still try create; already-exists is success below.
  }
  if (known) return;
  if (!createIfMissing) {
    throw new AwbWorkspaceNotFoundError(workspace);
  }

  try {
    await client.rpc('workspace_create', { name: workspace });
  } catch (error) {
    if (isAwbWorkspaceAlreadyExistsError(error)) return;
    throw error;
  }
  // 刚建出一个 Server 端之前没有的新工作区:侧栏的已知项目列表(useKnownAwbProjects)
  // 有 60s TTL,不广播的话新项目要等下一次自然刷新才出现。只在“真的新建了”这条
  // 分支广播——续聊、attach 已存在工作区(known=true 早退)不走到这里,不会刷屏。
  try {
    const { broadcastAwbWorkspaceChanged } = await import('./ipc.js');
    broadcastAwbWorkspaceChanged();
  } catch {
    // 广播只是让侧栏立刻刷新的锦上添花;拿不到 Electron 运行时(如单测)就算了。
  }
}

export async function awbEnsureWorkspaceNamed(
  name: string,
  options: AwbEnsureWorkspaceOptions = {},
): Promise<void> {
  return awbEnsureWorkspaceNamedWithClient(getAwbClientOrThrow(), name, options);
}

const AWB_SCAN_MAX_ITEMS = 20_000;
const AWB_SCAN_MAX_DEPTH = 12;
/**
 * `fs_tree` 的响应上限:2 万条长路径能到十几 MB,默认 2 MiB 装不下。同一个值
 * 作为 `max_bytes` 发给 Server,让它超了就截断而不是发一个读不完的响应。
 */
const AWB_SCAN_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Snapshot age after which the next read triggers a background re-walk. */
const AWB_SCAN_CACHE_TTL_MS = 30_000;

/**
 * LRU bound by workdir: one full-tree snapshot per workdir can reach ~16 MB, and the
 * old unbounded Map kept every workdir the user ever browsed. Map insertion order is
 * access order — a hit re-appends the entry (`touchAwbScanCacheEntry`), so eviction
 * always drops the least recently used workdir's snapshots.
 */
const MAX_CACHED_SCAN_WORKDIRS = 8;

type AwbScanCacheEntry = {
  expiresAt: number;
  value: AwbWorkspaceScanResult;
  /** `${connection}\0${workdir}\0` — lets eviction drop every entry of one workdir. */
  cacheGroup: string;
};

const awbScanResultCache = new Map<string, AwbScanCacheEntry>();

function clampAwbScanCap(cap: number | undefined): number {
  return Math.max(0, Math.min(cap ?? AWB_SCAN_MAX_ITEMS, AWB_SCAN_MAX_ITEMS));
}

function awbScanCacheKey(workdir: string, cap: number, query: string | undefined): string {
  // Include the full logical workdir (workspace + worktree rel) so distinct
  // worktrees under the same workspace never share a scan cache. 员工工位（ADR-0028）
  // 和自己同名的工作区按连接分开。
  return `${scanCachePrefix(workdir)}${cap}\0${(query ?? '').trim().toLowerCase()}`;
}

/** LRU touch: re-insert so the entry moves to the newest slot. */
function touchAwbScanCacheEntry(key: string, entry: AwbScanCacheEntry): void {
  awbScanResultCache.delete(key);
  awbScanResultCache.set(key, entry);
  evictAwbScanCacheOverWorkdirLimit();
}

function evictAwbScanCacheOverWorkdirLimit(): void {
  const groups: string[] = [];
  for (const entry of awbScanResultCache.values()) {
    if (!groups.includes(entry.cacheGroup)) groups.push(entry.cacheGroup);
  }
  while (groups.length > MAX_CACHED_SCAN_WORKDIRS) {
    const oldestGroup = groups.shift();
    if (!oldestGroup) break;
    for (const [key, entry] of awbScanResultCache) {
      if (entry.cacheGroup === oldestGroup) awbScanResultCache.delete(key);
    }
  }
}

function scanCachePrefix(workdir: string): string {
  return `${currentNodeConnection().key}\0${workdir.trim()}\0`;
}

export function invalidateAwbScanResultCache(workdir: string): void {
  const prefix = scanCachePrefix(workdir);
  for (const key of awbScanResultCache.keys()) {
    if (key.startsWith(prefix)) awbScanResultCache.delete(key);
  }
  for (const key of awbScanInflight.keys()) {
    if (key.startsWith(prefix)) awbScanInflight.delete(key);
  }
}

/** Test/ops: drop in-memory `@` scan cache (session switch, tests). */
export function clearAwbScanResultCache(): void {
  awbScanResultCache.clear();
  awbScanInflight.clear();
}

function normalizeAwbScanQuery(query: string | undefined): string {
  return query?.trim().toLowerCase() ?? '';
}

function awbFuzzyInOrder(hay: string, needle: string): boolean {
  if (!needle) return true;
  let i = 0;
  for (const ch of hay) {
    if (ch === needle[i]) i += 1;
    if (i === needle.length) return true;
  }
  return false;
}

function matchesAwbScanQuery(name: string, relPath: string, query: string): boolean {
  if (!query) return true;
  const nameLower = name.toLowerCase();
  const relLower = relPath.toLowerCase();
  return (
    nameLower.includes(query) ||
    relLower.includes(query) ||
    awbFuzzyInOrder(nameLower, query) ||
    awbFuzzyInOrder(relLower, query)
  );
}

/**
 * Split a user `@` query into directory scope + trailing name filter.
 *   ""           → { scopeDir: '', nameQuery: '' }
 *   "src"        → { scopeDir: '', nameQuery: 'src' }
 *   "src/"       → { scopeDir: 'src', nameQuery: '' }  // list children of src
 *   "src/ut"     → { scopeDir: 'src', nameQuery: 'ut' }
 *   "a/b/c.ts"   → { scopeDir: 'a/b', nameQuery: 'c.ts' }
 */
export function parseAwbScanQueryScope(query: string | undefined): {
  scopeDir: string;
  nameQuery: string;
} {
  const q = (query ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!q) return { scopeDir: '', nameQuery: '' };
  const lastSlash = q.lastIndexOf('/');
  if (lastSlash < 0) return { scopeDir: '', nameQuery: q };
  const scopeDir = q.slice(0, lastSlash).replace(/\/+$/g, '');
  const nameQuery = q.slice(lastSlash + 1);
  return { scopeDir, nameQuery };
}

export interface AwbScanResourceItem {
  type: 'file' | 'dir';
  name: string;
  relPath: string;
}

export interface AwbWorkspaceScanResult {
  items: AwbScanResourceItem[];
  truncated: boolean;
}

function filterAwbScanItems(
  all: readonly AwbScanResourceItem[],
  query: string | undefined,
  cap: number,
): AwbWorkspaceScanResult {
  const { scopeDir, nameQuery: rawNameQuery } = parseAwbScanQueryScope(query);
  const nameQuery = normalizeAwbScanQuery(rawNameQuery);
  const listAllInScopeRoot = !!scopeDir && !nameQuery;
  const fullQuery = scopeDir ? nameQuery : normalizeAwbScanQuery(query);
  const items: AwbScanResourceItem[] = [];
  for (const item of all) {
    if (scopeDir) {
      const prefix = scopeDir.endsWith('/') ? scopeDir : `${scopeDir}/`;
      if (item.relPath !== scopeDir && !item.relPath.startsWith(prefix)) continue;
    }
    if (listAllInScopeRoot || matchesAwbScanQuery(item.name, item.relPath, fullQuery)) {
      items.push(item);
    }
    if (items.length >= cap) break;
  }
  return { items, truncated: items.length >= cap };
}

/**
 * One Server `fs_tree` walk. Always requests the unscoped tree so one RTT
 * fills the full cache; query filtering stays on the client.
 */
async function awbScanWorkspaceResourcesViaTree(
  workdir: string,
  cap: number,
): Promise<AwbWorkspaceScanResult> {
  const scope = awbWorkdirScope(workdir);
  // No workspace_list pre-check: a missing workspace already fails fs_tree
  // with not_found, and the extra round trip sat in front of every walk.
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{
    items?: Array<{ type?: string; name?: string; relPath?: string }>;
    truncated?: boolean;
  }>(
    'fs_tree',
    {
      workspace: scope.workspace,
      path: scope.rel,
      cap,
      max_depth: AWB_SCAN_MAX_DEPTH,
      // Server 按 JSON 编码后的 items 计数,信封要再留余量。
      max_bytes: AWB_SCAN_MAX_RESPONSE_BYTES - 64 * 1024,
    },
    { maxResponseBytes: AWB_SCAN_MAX_RESPONSE_BYTES },
  );
  const raw = Array.isArray(res.items) ? res.items : [];
  const items: AwbScanResourceItem[] = [];
  for (const row of raw) {
    const name = String(row?.name ?? '').trim();
    const relPath = awbDisplayPath(scope, String(row?.relPath ?? '').replace(/\\/g, '/'));
    const type = row?.type === 'dir' || row?.type === 'directory' ? 'dir' : 'file';
    if (!name || !relPath) continue;
    items.push({ type, name, relPath });
    if (items.length >= cap) break;
  }
  return {
    items,
    truncated: !!res.truncated || items.length >= cap,
  };
}

/** In-flight full-tree fetches per cache key — keystrokes during the first walk share it. */
const awbScanInflight = new Map<string, Promise<AwbWorkspaceScanResult>>();

function fetchFullTreeShared(
  fullKey: string,
  max: number,
  fetchFullTree: (max: number) => Promise<AwbWorkspaceScanResult>,
  cacheGroup: string,
): Promise<AwbWorkspaceScanResult> {
  const pending = awbScanInflight.get(fullKey);
  if (pending) return pending;
  const started = fetchFullTree(max).then((tree) => {
    // Invalidated mid-flight (forceRefresh / clear): the result predates it,
    // hand it to its callers but keep it out of the cache.
    if (awbScanInflight.get(fullKey) === started) {
      touchAwbScanCacheEntry(fullKey, {
        expiresAt: Date.now() + AWB_SCAN_CACHE_TTL_MS,
        value: { items: tree.items.slice(), truncated: tree.truncated },
        cacheGroup,
      });
    }
    return tree;
  });
  awbScanInflight.set(fullKey, started);
  void started
    .finally(() => {
      if (awbScanInflight.get(fullKey) === started) awbScanInflight.delete(fullKey);
    })
    .catch(() => undefined);
  return started;
}

function applyAwbScanQuery(
  tree: AwbWorkspaceScanResult,
  query: string | undefined,
  max: number,
): AwbWorkspaceScanResult {
  if (!query?.trim()) {
    return { items: tree.items.slice(0, max), truncated: tree.truncated || tree.items.length > max };
  }
  const filtered = filterAwbScanItems(tree.items, query, max);
  return { items: filtered.items, truncated: tree.truncated || filtered.truncated };
}

/**
 * Cache + query-filter wrapper around a full-tree fetch, shared by the AWB and
 * SSH `@` scans: one unscoped tree per workdir fills the cache, every keystroke
 * then filters that snapshot locally instead of hitting the network. Past the
 * TTL the stale snapshot is still served and refreshed in the background, so
 * coming back after a pause never blocks on a full walk.
 */
export async function scanResourcesWithCache(
  workdir: string,
  cap: number | undefined,
  opts: { query?: string } | undefined,
  fetchFullTree: (max: number) => Promise<AwbWorkspaceScanResult>,
): Promise<AwbWorkspaceScanResult> {
  const max = clampAwbScanCap(cap);
  // Empty cap: empty-`@` path — skip network entirely (UI does not list files).
  if (max === 0) {
    return { items: [], truncated: false };
  }
  // The tree is always walked at the full ceiling so `@` (small cap) and the
  // file finder share one snapshot and deep files stay findable; `cap` only
  // bounds what one call returns.
  const fullKey = awbScanCacheKey(workdir, AWB_SCAN_MAX_ITEMS, undefined);
  const cacheGroup = scanCachePrefix(workdir);
  const cached = awbScanResultCache.get(fullKey);
  if (cached) {
    if (cached.expiresAt <= Date.now()) {
      // 过期条目先删掉再后台刷新：刷新失败时也不能让这张旧快照继续占着 LRU 名额、
      // 或在下一次调用里被当成有效缓存再发一次后台请求。本次仍立刻返回旧快照。
      awbScanResultCache.delete(fullKey);
      // Background refresh failures stay silent; the next call retries.
      void fetchFullTreeShared(fullKey, AWB_SCAN_MAX_ITEMS, fetchFullTree, cacheGroup).catch(() => undefined);
    } else {
      touchAwbScanCacheEntry(fullKey, cached);
    }
    return applyAwbScanQuery(cached.value, opts?.query, max);
  }
  const tree = await fetchFullTreeShared(fullKey, AWB_SCAN_MAX_ITEMS, fetchFullTree, cacheGroup);
  return applyAwbScanQuery(tree, opts?.query, max);
}

/** Walk the AWB workspace (Server `fs_tree`, one RTT) for the ChatInput `@` / `+` palette. */
export async function awbScanWorkspaceResources(
  workdir: string,
  cap?: number,
  opts?: { query?: string },
): Promise<AwbWorkspaceScanResult> {
  return scanResourcesWithCache(workdir, cap, opts, (max) =>
    awbScanWorkspaceResourcesViaTree(workdir, max),
  );
}

/** Background warm of `@` scan cache (session open / workingDir bind). */
export async function awbPrefetchWorkspaceScan(
  workdir: string,
  cap = AWB_SCAN_MAX_ITEMS,
): Promise<void> {
  const wd = workdir?.trim();
  if (!wd || !wd.startsWith('awb://')) return;
  try {
    await awbScanWorkspaceResources(wd, cap);
  } catch {
    // Prefetch is best-effort; ignore session/network blips.
  }
}

export interface WorkspaceGrepMatch {
  relPath: string;
  lineNumber: number;
  lineText: string;
  /** UTF-8 byte offsets within `lineText`, same units the renderer expects. */
  submatches: Array<{ start: number; end: number }>;
}

export interface WorkspaceGrepResult {
  matches: WorkspaceGrepMatch[];
  truncated: boolean;
}

/** Shape one Server grep response into the search panel's match list. */
export function parseWorkspaceGrepResponse(
  res: {
    matches?: Array<{
      relPath?: string;
      lineNumber?: number;
      lineText?: string;
      submatches?: Array<{ start?: number; end?: number }>;
    }>;
    truncated?: boolean;
  },
  toDisplayPath: (serverPath: string) => string,
  maxMatches: number,
): WorkspaceGrepResult {
  const matches: WorkspaceGrepMatch[] = [];
  for (const row of Array.isArray(res.matches) ? res.matches : []) {
    const relPath = toDisplayPath(String(row?.relPath ?? '').replace(/\\/g, '/'));
    const lineNumber = Number(row?.lineNumber) || 0;
    if (!relPath || lineNumber <= 0) continue;
    matches.push({
      relPath,
      lineNumber,
      lineText: String(row?.lineText ?? ''),
      submatches: (Array.isArray(row?.submatches) ? row.submatches : [])
        .map((s) => ({ start: Number(s?.start) || 0, end: Number(s?.end) || 0 }))
        .filter((s) => s.end > s.start),
    });
    if (matches.length >= maxMatches) break;
  }
  return { matches, truncated: !!res.truncated || matches.length >= maxMatches };
}

/**
 * Content search across an AWB workspace (Server-side walk, one round trip).
 *
 * Not streaming: the Server returns the whole result and the caller replays it
 * as search events, the same shape device-link search already uses.
 */
export async function awbGrep(
  workdir: string,
  query: string,
  opts: { caseSensitive: boolean; maxMatches: number },
): Promise<WorkspaceGrepResult> {
  const scope = awbWorkdirScope(workdir);
  await awbEnsureWorkspaceNamed(scope.workspace, { createIfMissing: false });
  const res = await getAwbClientOrThrow().rpc<Parameters<typeof parseWorkspaceGrepResponse>[0]>(
    'fs_grep',
    {
      workspace: scope.workspace,
      path: scope.rel,
      pattern: query,
      case_sensitive: opts.caseSensitive,
      max_matches: opts.maxMatches,
    },
  );
  return parseWorkspaceGrepResponse(res, (p) => awbDisplayPath(scope, p), opts.maxMatches);
}

/**
 * Flattened file list for RSB / Cmd+P style finder over AWB workspace.
 * Uses the same BFS as @-scan; returns POSIX rel paths of files only.
 */
export async function awbListAllFiles(
  workdir: string,
  cap?: number,
): Promise<{ files: string[]; truncated: boolean; elapsedMs: number }> {
  const started = Date.now();
  const scanned = await awbScanWorkspaceResources(workdir, cap);
  const files = scanned.items.filter((item) => item.type === 'file').map((item) => item.relPath);
  return {
    files,
    truncated: scanned.truncated,
    elapsedMs: Date.now() - started,
  };
}

export interface AwbRemoteSkill {
  name: string;
  description?: string;
  /** 'user' for command md; 'skill' for SKILL.md folders — matches maker palette. */
  source: 'user' | 'skill' | string;
  /**
   * Server uses `user` for operator personal HOME skills (default install target)
   * and `project` for workspace skills. Desktop palette maps `user` → `global`.
   */
  scope: 'user' | 'project' | 'global' | string;
  path?: string;
  kind?: 'skill' | 'command' | string;
  /** Server 只给 kind=skill 的条目；`false` = 用户在技能中心关掉了。 */
  enabled?: boolean;
  /** 从 URL 导入的才有：「从来源更新」重新拉这个链接 */
  sourceUrl?: string;
}

/** 服务端 skill_list / transcript_* 的引擎取值。RPC 侧必填,没有默认值。 */
export type AwbRpcAgent = 'claude-code' | 'codex';

/**
 * 从 Server 列出某个引擎的技能 / 命令,供 AWB 的 `/` 面板用。
 *
 * 默认面是 **operator 个人**目录,`workdir` 是 `awb://…` 时叠加该工作区的项目技能
 * (同名时项目胜出)。只读远端 —— 从不碰控制端本机的 `~/.claude`。
 *
 * `agent` 决定扫哪几个目录:`claude-code` → `.claude/{skills,commands}` +
 * `.agents/skills`;`codex` → `.codex/skills` + `.agents/skills`(没有 commands,
 * 那是 Claude 专属的 slash 命令格式)。两者互不为超集,所以**盘点类入口要用
 * `awbListAllSkills` 取并集**,只问一个引擎会让另一个引擎独有的技能凭空消失。
 */
export async function awbListSkills(
  workdir: string,
  agent: AwbRpcAgent,
): Promise<AwbRemoteSkill[]> {
  const workspace = parseAwbWorkdir(workdir);
  await awbEnsureWorkspaceNamed(workspace, { createIfMissing: false });
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{
    skills?: Array<Record<string, unknown>>;
    commands?: Array<Record<string, unknown>>;
    default_scope?: string;
  }>('skill_list', {
    agent,
    workspace,
    // Personal first; project optional overlay for this session workspace.
    scopes: ['user', 'project'],
  });
  const raw = Array.isArray(res.skills) ? res.skills : [];
  return raw
    .map((item) => {
      const name = String(item?.name ?? '').trim();
      if (!name) return null;
      const description =
        typeof item.description === 'string' && item.description.trim()
          ? item.description.trim()
          : undefined;
      const source = String(item.source ?? item.kind ?? 'skill');
      // Server: user|project. Normalize aliases for palette consumers.
      const scopeRaw = String(item.scope ?? 'user').toLowerCase();
      const scope =
        scopeRaw === 'project' || scopeRaw === 'workspace'
          ? 'project'
          : scopeRaw === 'global'
            ? 'global'
            : 'user';
      const path = typeof item.path === 'string' ? item.path : undefined;
      const kind = typeof item.kind === 'string' ? item.kind : undefined;
      return {
        name,
        ...(description ? { description } : {}),
        source,
        scope,
        ...(path ? { path } : {}),
        ...(kind ? { kind } : {}),
        ...(typeof item.enabled === 'boolean' ? { enabled: item.enabled } : {}),
        ...(typeof item.source_url === 'string' ? { sourceUrl: item.source_url } : {}),
      } satisfies AwbRemoteSkill;
    })
    .filter((x): x is AwbRemoteSkill => !!x);
}

/**
 * 盘点用:两个引擎的技能并集,按 name 去重。
 *
 * 管理面板与技能蒸馏索引要的是「这个账号装了什么」,不是「当前引擎看得见什么」。
 * 共享目录 `.agents/skills` 的技能两边都会返回,按 name 覆盖即可 —— 同名同物。
 *
 * 单个引擎查失败不吞:两条都失败才算失败,一条失败会让面板缺半边而无从察觉。
 */
export async function awbListAllSkills(workdir: string): Promise<AwbRemoteSkill[]> {
  const [cc, codex] = await Promise.all([
    awbListSkills(workdir, 'claude-code'),
    awbListSkills(workdir, 'codex'),
  ]);
  const merged = new Map<string, AwbRemoteSkill>();
  for (const s of [...cc, ...codex]) merged.set(s.name, s);
  return [...merged.values()];
}

/**
 * Install a skill into the operator's **personal** HOME by default (remote).
 * scope=project requires an AWB workdir and writes under that workspace.
 */
export async function awbInstallSkill(opts: {
  skillMd: string;
  name?: string;
  scope?: 'user' | 'project';
  workdir?: string;
  overwrite?: boolean;
}): Promise<{ name: string; scope: string; path?: string; installed: boolean }> {
  const client = getAwbClientOrThrow();
  const scope = opts.scope ?? 'user';
  const params: Record<string, unknown> = {
    skill_md: opts.skillMd,
    scope,
    overwrite: Boolean(opts.overwrite),
  };
  if (opts.name?.trim()) params.name = opts.name.trim();
  if (scope === 'project') {
    if (!opts.workdir?.trim()) {
      throw new Error('awbInstallSkill: workdir required for project scope');
    }
    const workspace = parseAwbWorkdir(opts.workdir);
    await awbEnsureWorkspaceNamed(workspace, { createIfMissing: false });
    params.workspace = workspace;
  }
  const res = await client.rpc<{
    name?: string;
    scope?: string;
    path?: string;
    installed?: boolean;
  }>('skill_install', params);
  return {
    name: String(res.name ?? opts.name ?? '').trim(),
    scope: String(res.scope ?? scope),
    ...(typeof res.path === 'string' ? { path: res.path } : {}),
    installed: Boolean(res.installed),
  };
}

function toArchiveBase64(zipBytes: Uint8Array | Buffer): string {
  return Buffer.from(zipBytes).toString('base64');
}

/** 技能包客户端上限：超过就直接报错，不再整包读进内存 / base64 进 RPC。 */
export const AWB_PACKAGE_MAX_BYTES = 200 * 1024 * 1024;

/**
 * 技能包安装的临时上传落点。`archive_path` 要求绝对路径且在该 operator 的个人目录内，
 * 而 workspace 就在 `<personal_root>/workspaces/` 下；`default` 是受保护、开户时必建的
 * 工作区，拿它当 staging 不依赖用户当前打开的是哪个会话。
 */
const SKILL_PACKAGE_STAGING_WORKSPACE = 'default';

function tooLargePackageError(size: number, limit: number): Error {
  return Object.assign(new Error(`skill package too large (${size} > ${limit} bytes)`), {
    code: 'package_too_large',
    size,
    limit,
  });
}

async function materializePackageBytes(zipBytes: Uint8Array | Buffer): Promise<{
  dir: string;
  file: string;
}> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kwork-skill-package-'));
  const file = path.join(dir, `${randomUUID()}.zip`);
  try {
    await fs.writeFile(file, Buffer.from(zipBytes));
    return { dir, file };
  } catch (err) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Install a skill zip package into the operator's personal HOME.
 *
 * 大包不再走 `archive_base64`：先把本地 zip 流式传到工作区 `uploads/`，RPC 只带
 * `archive_path`（节点已支持，且会校验它在该 operator 的个人目录内）。传完即删，
 * 不给工作区留垃圾。
 *
 * `zipPath` 优先（packageAdd 用 generateNodeStream 直接落盘）；仍然接受 `zipBytes`
 * 以兼容其它调用方，但内部也会落到临时文件后走同一条流式路径。
 */
export async function awbInstallSkillPackage(opts: {
  zipBytes?: Uint8Array | Buffer;
  zipPath?: string;
  name?: string;
  overwrite?: boolean;
}): Promise<{ name: string; path?: string; installed: boolean }> {
  let tempDir: string | null = null;
  let archivePath: string;
  let archiveSize: number;
  try {
    if (opts.zipPath) {
      archivePath = opts.zipPath;
    } else if (opts.zipBytes) {
      if (opts.zipBytes.byteLength > AWB_PACKAGE_MAX_BYTES) {
        throw tooLargePackageError(opts.zipBytes.byteLength, AWB_PACKAGE_MAX_BYTES);
      }
      const temp = await materializePackageBytes(opts.zipBytes);
      tempDir = temp.dir;
      archivePath = temp.file;
    } else {
      throw Object.assign(new Error('skill package bytes or path required'), {
        code: 'bad_params',
      });
    }
    const stat = await fs.stat(archivePath);
    if (!stat.isFile()) {
      throw Object.assign(new Error('skill package path is not a file'), { code: 'bad_params' });
    }
    archiveSize = stat.size;
    if (archiveSize > AWB_PACKAGE_MAX_BYTES) {
      throw tooLargePackageError(archiveSize, AWB_PACKAGE_MAX_BYTES);
    }

    const client = getAwbClientOrThrow();
    await awbEnsureWorkspaceNamed(SKILL_PACKAGE_STAGING_WORKSPACE, { createIfMissing: true });
    const workspace = await client.rpc<{ path?: string }>('workspace_get', {
      name: SKILL_PACKAGE_STAGING_WORKSPACE,
    });
    const workspaceRoot = typeof workspace?.path === 'string'
      ? workspace.path.trim().replace(/\/+$/, '')
      : '';
    if (!workspaceRoot) {
      throw new Error(`skill package staging workspace has no path: ${SKILL_PACKAGE_STAGING_WORKSPACE}`);
    }
    const workdir = `awb://${SKILL_PACKAGE_STAGING_WORKSPACE}`;
    const relPath = `uploads/.skill-package-${randomUUID()}.zip`;
    const context = captureBoundAwbFsContext();
    const source = awbUploadSourceFromBufferFile(archivePath, archiveSize);
    await awbUploadSourceWithContext(context, workdir, relPath, source, '.skill-package.zip');

    try {
      const params: Record<string, unknown> = {
        archive_path: `${workspaceRoot}/${relPath}`,
        overwrite: Boolean(opts.overwrite),
      };
      if (opts.name?.trim()) params.name = opts.name.trim();
      const res = await client.rpc<{
        name?: string;
        path?: string;
        installed?: boolean;
      }>('skill_install_package', params);
      return {
        name: String(res.name ?? opts.name ?? '').trim(),
        ...(typeof res.path === 'string' ? { path: res.path } : {}),
        installed: Boolean(res.installed),
      };
    } finally {
      await awbDeleteEntry(workdir, relPath).catch((err: unknown) => {
        log.warn('[awb] failed to clean staged skill package', {
          relPath,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export async function awbUninstallSkill(
  name: string,
): Promise<{ name: string; uninstalled: boolean }> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{ name?: string; uninstalled?: boolean }>('skill_uninstall', {
    name,
  });
  return {
    name: String(res.name ?? name).trim(),
    uninstalled: Boolean(res.uninstalled),
  };
}

/** 打开 / 关闭个人目录里的技能，Server 对看得到它的两个引擎一起改。 */
export async function awbSetSkillEnabled(name: string, enabled: boolean): Promise<void> {
  await getAwbClientOrThrow().rpc('skill_set_enabled', { name, enabled });
}

export interface AwbRemotePlugin {
  name: string;
  description?: string;
  path?: string;
  manifest?: string;
  manifestSummary?: { tools?: string[]; hooks?: string[] };
  enabled?: boolean;
  install?: string;
  pluginId?: string;
  marketplace?: string;
  version?: string;
  /** 从 URL 导入的才有：「从来源更新」重新拉这个链接 */
  sourceUrl?: string;
}

export interface AwbRemotePluginCommand {
  name: string;
  description?: string;
  path?: string;
  kind?: string;
  plugin?: string;
  runtimeCommandName?: string;
}

export interface AwbPluginListResult {
  plugins: AwbRemotePlugin[];
  commands: AwbRemotePluginCommand[];
}

function mapRemotePlugin(item: Record<string, unknown>): AwbRemotePlugin | null {
  const name = String(item?.name ?? '').trim();
  if (!name) return null;
  const description =
    typeof item.description === 'string' && item.description.trim()
      ? item.description.trim()
      : undefined;
  const manifestSummary = mapRemoteManifestSummary(item.manifest_summary);
  return {
    name,
    ...(description ? { description } : {}),
    ...(typeof item.path === 'string' ? { path: item.path } : {}),
    ...(typeof item.manifest === 'string' ? { manifest: item.manifest } : {}),
    ...(manifestSummary ? { manifestSummary } : {}),
    ...(typeof item.enabled === 'boolean' ? { enabled: item.enabled } : {}),
    ...(typeof item.install === 'string' ? { install: item.install } : {}),
    ...(typeof item.plugin_id === 'string' ? { pluginId: item.plugin_id } : {}),
    ...(typeof item.marketplace === 'string' ? { marketplace: item.marketplace } : {}),
    ...(typeof item.version === 'string' ? { version: item.version } : {}),
    ...(typeof item.source_url === 'string' ? { sourceUrl: item.source_url } : {}),
  };
}

function mapRemoteManifestSummary(raw: unknown): AwbRemotePlugin['manifestSummary'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const pick = (key: string): string[] | undefined => {
    const value = obj[key];
    if (!Array.isArray(value)) return undefined;
    const items = value
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => x.trim());
    return items.length > 0 ? items : undefined;
  };
  const tools = pick('tools');
  const hooks = pick('hooks');
  if (!tools && !hooks) return undefined;
  return { ...(tools ? { tools } : {}), ...(hooks ? { hooks } : {}) };
}

function mapRemotePluginCommand(item: Record<string, unknown>): AwbRemotePluginCommand | null {
  const name = String(item?.name ?? '').trim();
  if (!name) return null;
  const description =
    typeof item.description === 'string' && item.description.trim()
      ? item.description.trim()
      : undefined;
  const runtime =
    typeof item.runtime_command_name === 'string' && item.runtime_command_name.trim()
      ? item.runtime_command_name.trim()
      : name;
  return {
    name,
    ...(description ? { description } : {}),
    ...(typeof item.path === 'string' ? { path: item.path } : {}),
    ...(typeof item.kind === 'string' ? { kind: item.kind } : {}),
    ...(typeof item.plugin === 'string' ? { plugin: item.plugin } : {}),
    runtimeCommandName: runtime,
  };
}

export async function awbListPlugins(agent: AwbRpcAgent): Promise<AwbPluginListResult> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{
    plugins?: Array<Record<string, unknown>>;
    commands?: Array<Record<string, unknown>>;
  }>('plugin_list', { agent });
  const plugins = (Array.isArray(res.plugins) ? res.plugins : [])
    .map((item) => mapRemotePlugin(item))
    .filter((x): x is AwbRemotePlugin => !!x);
  const commands = (Array.isArray(res.commands) ? res.commands : [])
    .map((item) => mapRemotePluginCommand(item))
    .filter((x): x is AwbRemotePluginCommand => !!x);
  return { plugins, commands };
}

export async function awbInstallPluginPackage(opts: {
  agent: AwbRpcAgent;
  zipBytes: Uint8Array | Buffer;
  name?: string;
  overwrite?: boolean;
}): Promise<{ name: string; path?: string; installed: boolean }> {
  const client = getAwbClientOrThrow();
  const params: Record<string, unknown> = {
    agent: opts.agent,
    archive_base64: toArchiveBase64(opts.zipBytes),
    overwrite: Boolean(opts.overwrite),
  };
  if (opts.name?.trim()) params.name = opts.name.trim();
  const res = await client.rpc<{
    name?: string;
    path?: string;
    installed?: boolean;
  }>('plugin_install_package', params);
  return {
    name: String(res.name ?? opts.name ?? '').trim(),
    ...(typeof res.path === 'string' ? { path: res.path } : {}),
    installed: Boolean(res.installed),
  };
}

export async function awbUninstallPlugin(
  name: string,
  agent: AwbRpcAgent,
  marketplace?: string,
): Promise<{ name: string; uninstalled: boolean }> {
  const client = getAwbClientOrThrow();
  // marketplace 用来在多个 marketplace 有同名插件时选中用户点的那个——平台 zip
  // 装的在 kwork-local，AI 自己 `codex plugin add` 装的在它自己的 marketplace，
  // 只发 name 会删错那一个。
  const res = await client.rpc<{ name?: string; uninstalled?: boolean }>('plugin_uninstall', {
    name,
    agent,
    ...(marketplace ? { marketplace } : {}),
  });
  return {
    name: String(res.name ?? name).trim(),
    uninstalled: Boolean(res.uninstalled),
  };
}

export async function awbSetPluginEnabled(
  name: string,
  enabled: boolean,
  agent: AwbRpcAgent,
  marketplace?: string,
): Promise<{ name: string; enabled: boolean; appliedLive: boolean }> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{
    name?: string;
    enabled?: boolean;
    live?: { applied?: boolean };
  }>('plugin_set_enabled', {
    name,
    enabled: Boolean(enabled),
    agent,
    ...(marketplace ? { marketplace } : {}),
  });
  return {
    name: String(res.name ?? name).trim(),
    enabled: Boolean(res.enabled),
    // codex 的 daemon 没在跑时服务端不上报 live，开关照样落库、下次 spawn 生效，
    // 所以这里只有明确 applied 才算"当场生效"。
    appliedLive: res.live?.applied === true,
  };
}

export function isAwbRemoteSkillPath(p: string | undefined | null): boolean {
  const n = (p ?? '').replace(/\\/g, '/');
  if (!n.startsWith('/')) return false;
  return (
    n.includes('/.claude/skills/') ||
    n.includes('/.claude/commands/') ||
    n.includes('/.agents/skills/')
  );
}

/**
 * `skill_list` 返回的条目是否来自 `.agents/skills` —— 两个引擎共享的 skill 目录。
 *
 * Server 的 `list_agent_skills` 现在按 `agent` 参数选目录集(claude-code →
 * `.claude/{skills,commands}` + `.agents/skills`;codex → `.codex/skills` +
 * `.agents/skills`,见 awb_node/workspace/fs.py),所以「这条技能对方引擎看不看得到」
 * 已经由服务端决定,列表侧不需要再按路径二次过滤。
 *
 * 本判据留给**安装侧**:zip 包安装(`skill_install_package`)会在
 * `.agents/skills/<name>` 建一个指回 `.claude/skills/<name>` 的符号链接,让同一份
 * 内容两个引擎都发现得了;单份 SKILL.md 文本安装(`skill_install`)不建这个链接,
 * 装出来的技能对 codex 不可见。命中这条即代表两边都读得到。
 */
export function isAwbSharedAgentsSkillPath(p: string | undefined | null): boolean {
  return (p ?? '').replace(/\\/g, '/').includes('/.agents/skills/');
}

export async function awbReadSkillFile(
  remotePath: string,
  opts?: { stripFrontmatter?: boolean },
): Promise<{ content: string; path: string }> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{ content?: string; path?: string }>('skill_read', {
    path: remotePath,
    strip_frontmatter: Boolean(opts?.stripFrontmatter),
  });
  return {
    content: typeof res.content === 'string' ? res.content : '',
    path: typeof res.path === 'string' ? res.path : remotePath,
  };
}

export async function awbListSkillFiles(
  remotePath: string,
): Promise<Array<{ name: string; kind: 'file' | 'dir' }>> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{ entries?: Array<Record<string, unknown>> }>('skill_list_files', {
    path: remotePath,
  });
  const raw = Array.isArray(res.entries) ? res.entries : [];
  return raw
    .map((item) => {
      const name = String(item?.name ?? '').trim();
      if (!name) return null;
      const kind = item.kind === 'dir' ? 'dir' : 'file';
      return { name, kind } as const;
    })
    .filter((x): x is { name: string; kind: 'file' | 'dir' } => !!x);
}

export async function awbWriteSkillFile(remotePath: string, content: string): Promise<void> {
  const client = getAwbClientOrThrow();
  await client.rpc('skill_write', { path: remotePath, content });
}

// ── Claude 会话记录（skill 用量统计的样本源） ──────────────────────────────

export interface AwbTranscriptFile {
  /** Server 侧绝对路径（POSIX），既是索引主键也是诊断证据的入口。 */
  path: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface AwbTranscriptChunk {
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  offset: number;
  nextOffset: number;
  eof: boolean;
  /** Server 发现文件被截断/轮转：调用方必须丢掉该文件已读到的内容重来。 */
  reset: boolean;
  content: string;
}

/**
 * 列出该 operator 在 Server 上某个引擎的会话记录。
 *
 * AWB 会话跑在容器里,记录不在桌面本机,所以 skill 用量索引器必须从这里取样。
 * 只返回 path/size/mtime,内容按需增量取。
 *
 * `agent` 决定读哪个 rollout 根:`claude-code` → `claude-home/projects`;
 * `codex` → `codex-home/{sessions,archived_sessions}`。两个引擎的记录格式与目录
 * 分层都不同,不存在"读一个就够"。
 */
export async function awbListTranscripts(
  agent: AwbRpcAgent,
  opts?: {
    sinceMs?: number;
    maxFiles?: number;
  },
): Promise<{ files: AwbTranscriptFile[]; truncated: boolean }> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{ files?: unknown; truncated?: unknown }>('transcript_list', {
    agent,
    ...(opts?.sinceMs ? { since_ms: Math.floor(opts.sinceMs) } : {}),
    ...(opts?.maxFiles ? { max_files: Math.floor(opts.maxFiles) } : {}),
  });
  const raw = Array.isArray(res.files) ? res.files : [];
  const files = raw
    .map((item): AwbTranscriptFile | null => {
      const rec = item as Record<string, unknown>;
      const filePath = String(rec.path ?? '').trim();
      if (!filePath) return null;
      return {
        path: filePath,
        sizeBytes: Number(rec.size ?? 0) || 0,
        mtimeMs: Number(rec.mtimeMs ?? 0) || 0,
      };
    })
    .filter((x): x is AwbTranscriptFile => !!x);
  return { files, truncated: Boolean(res.truncated) };
}

/**
 * Read one transcript from `offset`; content is always cut at a line boundary.
 *
 * `maxBytes` 是这次读取的上限(Server 侧另有 4MB 硬顶,低于 64KB 会被抬到 64KB)。
 * 只在需要「文件一头一尾」的调用方有意义:不传就是 Server 默认,一次最多 4MB。
 */
export async function awbReadTranscriptChunk(
  agent: AwbRpcAgent,
  remotePath: string,
  offset = 0,
  maxBytes?: number,
): Promise<AwbTranscriptChunk | null> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{ transcript?: Record<string, unknown> | null }>('transcript_read', {
    agent,
    path: remotePath,
    offset: Math.max(0, Math.floor(offset)),
    ...(maxBytes ? { max_bytes: Math.floor(maxBytes) } : {}),
  });
  const rec = res.transcript;
  if (!rec) return null;
  return {
    path: String(rec.path ?? remotePath),
    sizeBytes: Number(rec.size ?? 0) || 0,
    mtimeMs: Number(rec.mtimeMs ?? 0) || 0,
    offset: Number(rec.offset ?? 0) || 0,
    nextOffset: Number(rec.nextOffset ?? 0) || 0,
    eof: Boolean(rec.eof),
    reset: Boolean(rec.reset),
    content: typeof rec.content === 'string' ? rec.content : '',
  };
}

// ── kwork_ssh: per-operator remote-host inventory ────────────────────────

export interface AwbRemoteSshHost {
  id: string;
  host: string;
  port: number;
  user: string;
  auth: 'key' | 'password';
}

export async function awbSshHostList(): Promise<AwbRemoteSshHost[]> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{ hosts?: unknown }>('ssh_host_list', {});
  const raw = Array.isArray(res.hosts) ? res.hosts : [];
  return raw
    .map((item): AwbRemoteSshHost | null => {
      const rec = item as Record<string, unknown>;
      const id = String(rec.id ?? '').trim();
      if (!id) return null;
      return {
        id,
        host: String(rec.host ?? '').trim(),
        port: Number(rec.port ?? 22),
        user: String(rec.user ?? '').trim(),
        auth: rec.auth === 'password' ? 'password' : 'key',
      };
    })
    .filter((x): x is AwbRemoteSshHost => !!x);
}

export async function awbSshHostAdd(opts: {
  id: string;
  host: string;
  port: number;
  user: string;
  auth: 'key' | 'password';
  secret: string;
}): Promise<{ id: string; added: boolean }> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{ id?: string; added?: boolean }>('ssh_host_add', {
    id: opts.id,
    host: opts.host,
    port: opts.port,
    user: opts.user,
    auth: opts.auth,
    secret: opts.secret,
  });
  return {
    id: String(res.id ?? opts.id).trim(),
    added: Boolean(res.added),
  };
}

export async function awbSshHostUpdate(opts: {
  id: string;
  host: string;
  port: number;
  user: string;
  auth: 'key' | 'password';
  secret?: string;
}): Promise<{ id: string; updated: boolean }> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{ id?: string; updated?: boolean }>('ssh_host_update', {
    id: opts.id,
    host: opts.host,
    port: opts.port,
    user: opts.user,
    auth: opts.auth,
    ...(opts.secret ? { secret: opts.secret } : {}),
  });
  return {
    id: String(res.id ?? opts.id).trim(),
    updated: Boolean(res.updated),
  };
}

export async function awbSshHostRemove(id: string): Promise<{ id: string; removed: boolean }> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{ id?: string; removed?: boolean }>('ssh_host_remove', { id });
  return { id: String(res.id ?? id).trim(), removed: Boolean(res.removed) };
}
