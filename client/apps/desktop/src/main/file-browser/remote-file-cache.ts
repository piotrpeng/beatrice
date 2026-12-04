/**
 * remote-file-cache — 远程大文件(>2MiB inline 上限)的本地缓存与取回管线。
 *
 * 双 backend,上层(READ_FILE 大文件分级)无感:
 *  - ssh:daemon readFileChunk 分片循环(1MiB/片,base64 over stdio),bytes
 *    走 SSH 直连,不经任何服务器;
 *  - device:被控端 exportFile 上传 OSS → 本端 presign-get 流式直下(bytes
 *    不经 relay),下载完 best-effort 删中转对象。
 *
 * 缓存:userData/remote-file-cache/<版本目录>/<远端原文件名>,版本目录 =
 * sha1(transport+端点+workdir+relPath)-v2-sha256(size+mtimeMs)——远端文件变了
 * 版本目录即变,天然失效;命中直接复用(2GB 不用重拉)。LRU 按字节上限逐出
 * (atime 用文件 mtime 近似:命中时 touch)。
 *
 * 内部标识只出现在目录名上:副本会被「定位 / 复制 / 用默认程序打开」直接端到
 * 用户面前,文件名必须就是远端那个名字。
 *
 * 并发:同 identity 的取回去重(inflight map),进度分发给所有等待者(后到的先补上
 * 最近一次);节流到 ~10Hz 由 caller 侧完成(这里每片/每 chunk 都回调)。
 */
// Modified by the Kwork project.

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

import { dataOwnerStorageKey } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { renameFile } from '../utils/renameFile.js';

const log = createLogger('file-browser/remote-cache');

const CACHE_DIR_NAME = 'remote-file-cache';
const CHAT_ATTACHMENT_CACHE_DIR_NAME = 'chat-attachment-cache';
/** LRU 字节上限:4GB——够放两个 2GB 文件,超出按最旧访问逐出。 */
const MAX_CACHE_BYTES = 4 * 1024 * 1024 * 1024;

export interface RemoteFileIdentity {
  transport: 'ssh' | 'device';
  /** SSH hostId 或 device-link deviceId。 */
  endpointId: string;
  workdir: string;
  relPath: string;
  size: number;
  mtimeMs: number;
}

export type FetchProgressFn = (received: number, total: number, phase?: 'upload' | 'download') => void;

/**
 * 取回执行体:把远端文件完整写到 destPath(临时路径),完成返回。`signal` 在所有等待者
 * 都放弃后触发,执行体应尽快停止读远端、不再写盘。
 */
export type FetchExecutor = (
  destPath: string,
  onProgress: FetchProgressFn,
  signal: AbortSignal,
) => Promise<void>;

/** 调用方放弃取回(用户取消 / 发起窗口关闭)时抛出的错误消息。 */
export const FETCH_CANCELLED = 'FETCH_CANCELLED';

export function isFetchCancelled(err: unknown): boolean {
  return err instanceof Error && err.message === FETCH_CANCELLED;
}

function cacheDir(): string {
  return path.join(app.getPath('userData'), CACHE_DIR_NAME);
}

export function getRemoteFileCacheRoot(): string {
  return cacheDir();
}

function chatAttachmentCacheDir(): string {
  return path.join(app.getPath('userData'), CHAT_ATTACHMENT_CACHE_DIR_NAME);
}

function chatAttachmentOwnerCacheDir(ownerId: string): string {
  return path.join(chatAttachmentCacheDir(), dataOwnerStorageKey(ownerId));
}

export function getChatAttachmentOwnerCacheRoot(ownerId: string): string {
  return chatAttachmentOwnerCacheDir(ownerId);
}

/**
 * Chat history persists staged attachment paths, so this root must not share the
 * bounded remote-file LRU whose entries are disposable fetch copies.
 */
export function getChatAttachmentCacheRoot(): string {
  return chatAttachmentCacheDir();
}

function normalizePathForComparison(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Remove renderer-owned draft copies without crossing the current owner boundary.
 * Callers invoke this only for explicit draft-discard paths; successful sends use
 * the non-destructive composer reset instead. The optional guard is checked
 * immediately before unlink so an account switch that happens while filesystem
 * metadata is being read cancels the destructive step.
 */
export async function cleanupOwnedUnpersistedStagedChatAttachments(params: {
  ownerId: string;
  filePaths: readonly string[];
  canRemove?: () => boolean;
}): Promise<void> {
  const ownerDir = normalizePathForComparison(chatAttachmentOwnerCacheDir(params.ownerId));
  await Promise.all(
    params.filePaths.map(async (filePath) => {
      if (
        typeof filePath !== 'string' ||
        !path.isAbsolute(filePath) ||
        path.extname(filePath).toLowerCase() !== '.bin' ||
        normalizePathForComparison(path.dirname(filePath)) !== ownerDir
      ) {
        return;
      }
      try {
        const stat = await fs.lstat(filePath);
        if (!stat.isFile() && !stat.isSymbolicLink()) return;
        if (params.canRemove && !params.canRemove()) return;
        await fs.unlink(filePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ENOENT') {
          log.warn('owned staged chat attachment cleanup failed', {
            filePath,
            error: String(err),
          });
        }
      }
    }),
  );
}

/** 路径身份前缀(不含 size/mtime):断线兜底按它捞最近副本。 */
function prefixHashFor(id: Pick<RemoteFileIdentity, 'transport' | 'endpointId' | 'workdir' | 'relPath'>): string {
  return createHash('sha1')
    .update([id.transport, id.endpointId, id.workdir, id.relPath].join('\n'))
    .digest('hex')
    .slice(0, 20);
}

/**
 * basename 消毒:远端 POSIX 文件名可合法包含 Windows 路径组件禁用字符
 * (`:` `?` `*` `<` `>` `"` `|` 及控制字符),直接拼进本地缓存路径会在
 * Windows 控制端创建 .part 文件时失败。唯一性由版本目录保证,这段只是
 * 展示/扩展名用途,统一替换成 `_` 并去掉 Windows 禁止的结尾点/空格。
 *
 * 文件名独立成段、没有前缀兜底,所以 Windows 设备名(`CON` / `NUL.txt` 等)
 * 也要改写——落盘会直接失败。`.` / `..` 被结尾点规则清空,由调用方回退。
 */
function sanitizeBaseName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '');
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(cleaned) ? `_${cleaned}` : cleaned;
}

/** 截短到 maxBytes UTF-8 字节且**保留扩展名**:缓存副本的应用内预览(xdt-file:// 白名单、
 *  图片/视频分派)按缓存文件名的扩展名判定,截断丢了 .png/.mp4 会 415。
 *  超长"扩展名"(最后一个点离结尾很远)按无扩展名处理,不为它牺牲主干。 */
function shortenKeepExt(name: string, maxBytes: number): string {
  if (Buffer.byteLength(name, 'utf8') <= maxBytes) return name;
  const truncate = (text: string, budget: number) => {
    let result = '';
    for (const character of text) {
      const bytes = Buffer.byteLength(character, 'utf8');
      if (bytes > budget) break;
      result += character;
      budget -= bytes;
    }
    return result;
  };
  const ext = path.extname(name);
  const extBytes = Buffer.byteLength(ext, 'utf8');
  if (ext.length > 1 && extBytes <= 16) {
    return truncate(name.slice(0, -ext.length), maxBytes - extBytes) + ext;
  }
  return truncate(name, maxBytes);
}

function cachePathFor(id: RemoteFileIdentity): string {
  // 版本目录 `<路径身份>-v2-<size+mtime 精确哈希>` 变 = 新版本;前缀段稳定 =
  // 断线时可按它找"最近一次成功取回的副本"。v2 段避免旧版本(直接拼
  // Math.round(mtimeMs))里被取整抹掉的亚毫秒差异,被误当成同一版本命中——
  // 两份 mtimeMs 只差零点几毫秒时会四舍五入成同一个整数,取整方案会把
  // 后一份内容当作命中前一份的旧缓存直接复用,读到过期字节。旧格式目录
  // 名不再匹配新计算方式,不会被误当精确命中(findStaleCached 兜底扫描
  // 仍能找到它们离线展示)。文件名保持远端原名给用户看。
  const base = shortenKeepExt(sanitizeBaseName(path.basename(id.relPath)) || 'file', 80);
  const version = createHash('sha256')
    .update(JSON.stringify([id.size, id.mtimeMs]))
    .digest('hex')
    .slice(0, 20);
  return path.join(cacheDir(), `${prefixHashFor(id)}-v2-${version}`, base);
}

/** 版本目录里的成品副本(`.part` 是取回中的临时文件,不算);不是目录返回 null。 */
async function completedCopyIn(versionDir: string): Promise<string | null> {
  const names = await fs.readdir(versionDir).catch(() => [] as string[]);
  const name = names.find((n) => !n.endsWith('.part'));
  return name ? path.join(versionDir, name) : null;
}

/** 断线兜底:按路径身份前缀找最近的已缓存副本(可能不是最新版本)。 */
export async function findStaleCached(
  id: Pick<RemoteFileIdentity, 'transport' | 'endpointId' | 'workdir' | 'relPath'>,
): Promise<string | null> {
  const prefix = `${prefixHashFor(id)}-`;
  let names: string[];
  try {
    names = await fs.readdir(cacheDir());
  } catch {
    return null;
  }
  let best: { p: string; mtimeMs: number } | null = null;
  for (const n of names) {
    if (!n.startsWith(prefix)) continue;
    const copy = await completedCopyIn(path.join(cacheDir(), n));
    if (!copy) continue;
    try {
      const st = await fs.stat(copy);
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { p: copy, mtimeMs: st.mtimeMs };
    } catch {
      // 竞态删除,忽略
    }
  }
  return best?.p ?? null;
}

/** READ_CACHED 的路径守卫:只允许读缓存目录内的文件(挡 renderer 传任意路径)。 */
export function isInsideCacheDir(p: string): boolean {
  return path.resolve(p).startsWith(cacheDir() + path.sep);
}

/**
 * 小文件写穿:远程 inline 读成功后把内容写进磁盘缓存,让"断线看缓存"对
 * 大小文件语义一致(renderer 内存缓存不跨重启、容量仅 16MiB)。原子写
 * (.part → rename),失败静默——写穿是增益路径,不许影响主流程。
 */
export async function putCachedContent(id: RemoteFileIdentity, content: string): Promise<void> {
  try {
    const dest = cachePathFor(id);
    try {
      const st = await fs.stat(dest);
      if (st.size > 0) return; // 已有同版本副本
    } catch {
      // miss → 写入
    }
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.part`;
    await fs.writeFile(tmp, content, 'utf8');
    await renameFile(tmp, dest);
  } catch (err) {
    log.debug('cache write-through failed', { relPath: id.relPath, error: String(err) });
  }
}

type InflightRead = {
  promise: Promise<string>;
  /** 最后一个等待者离开时中止共享取回。 */
  controller: AbortController;
  /** 每个等待者各自的进度回调：同一份取回的进度分发给所有等待者，而不只是发起方。 */
  consumers: Set<FetchProgressFn>;
  lastProgress?: Parameters<FetchProgressFn>;
};
const inflight = new Map<string, InflightRead>();

/** 一个已关掉的界面不能让共享取回对其他等待者失败。 */
function safeProgress(onProgress: FetchProgressFn, signal?: AbortSignal): FetchProgressFn {
  return (...args) => {
    if (signal?.aborted) return;
    try {
      onProgress(...args);
    } catch {
      log.debug('cache progress consumer unavailable');
    }
  };
}

/**
 * 取回远程文件到本地缓存,返回缓存绝对路径。命中(size 一致)直接复用并
 * touch;未命中经 executor 写临时文件后原子 rename,再做 LRU 逐出。
 *
 * `signal` 只代表本调用方:它放弃时本调用立刻以 FETCH_CANCELLED 失败;同一文件
 * 的其它等待者照常收完,全部等待者都放弃才中止底层取回。
 */
export async function fetchRemoteFileToCache(
  id: RemoteFileIdentity,
  executor: FetchExecutor,
  onProgress: FetchProgressFn,
  signal?: AbortSignal,
  options: { revalidate?: boolean } = {},
): Promise<string> {
  if (signal?.aborted) throw new Error(FETCH_CANCELLED);
  const dest = cachePathFor(id);
  const consumer = safeProgress(onProgress, signal);
  const existing = inflight.get(dest);
  if (existing && !existing.controller.signal.aborted) {
    // 后到的等待者先补上最近一次进度，之后随发起方一起收到后续进度。
    existing.consumers.add(consumer);
    if (existing.lastProgress) consumer(...existing.lastProgress);
    try {
      return await raceWithAbort(existing.promise, signal);
    } finally {
      releaseInflightConsumer(existing, consumer);
    }
  }

  const controller = new AbortController();
  const owner: Omit<InflightRead, 'promise'> = { controller, consumers: new Set([consumer]) };
  const assertActive = () => {
    if (controller.signal.aborted) throw new Error(FETCH_CANCELLED);
  };
  const report: FetchProgressFn = (...args) => {
    if (controller.signal.aborted) return;
    owner.lastProgress = args;
    for (const progress of owner.consumers) progress(...args);
  };
  const run = (async () => {
    if (!options.revalidate) {
      try {
        const st = await fs.stat(dest);
        if (st.size === id.size) {
          // 命中:touch 更新 LRU 位次,秒回。
          const now = new Date();
          await fs.utimes(dest, now, now).catch(() => undefined);
          report(id.size, id.size);
          return dest;
        }
        assertActive();
        await fs.rm(dest, { force: true });
      } catch (err) {
        if (isFetchCancelled(err)) throw err;
        // miss
      }
    }
    assertActive();
    await fs.mkdir(path.dirname(dest), { recursive: true });
    // 被放弃的执行体可能还在收尾时,下一次取回已经开始:临时文件各用各的。
    const tmp = path.join(path.dirname(dest), `${randomUUID()}.part`);
    try {
      await executor(tmp, report, controller.signal);
      assertActive();
      const got = await fs.stat(tmp);
      if (got.size !== id.size) {
        // 远端文件在取回途中变化(size 对不上)——废弃,让 caller 报错重试。
        throw new Error(`fetched size mismatch: got ${got.size}, expect ${id.size}`);
      }
      assertActive();
      await renameFile(tmp, dest);
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
    // 不再在新版本落地时连带清掉同路径的其它版本目录:另一个预览可能正
    // 打开着刚被换下的旧版本(同一远端路径、旧 size/mtime),这里在它文件
    // 描述符仍然有效时把目录整个删掉,会让那个预览当场读不到文件。旧版本
    // 的回收交给按字节预算 + mtime 的既有 LRU(evictLru 的 protectPath 只
    // 保护本次刚落地的这份,其余按访问时间正常参与竞争,不再被这里抢跑)。
    void evictLru(dest).catch((err) => log.warn('cache cleanup failed', { error: String(err) }));
    return dest;
  })();

  const entry: InflightRead = Object.assign(owner, { promise: run });
  inflight.set(dest, entry);
  const settle = () => {
    if (inflight.get(dest) === entry) inflight.delete(dest);
  };
  void run.then(settle, settle);
  try {
    return await raceWithAbort(run, signal);
  } finally {
    releaseInflightConsumer(entry, consumer);
  }
}

function releaseInflightConsumer(owner: InflightRead, consumer: FetchProgressFn): void {
  owner.consumers.delete(consumer);
  if (owner.consumers.size === 0 && !owner.controller.signal.aborted) owner.controller.abort();
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error(FETCH_CANCELLED));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error(FETCH_CANCELLED));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Dangerous local chat attachments are copied here before entering renderer
 * state. The display name is retained separately, while the physical cache
 * filename always ends in `.bin` so a stale/open-by-path path cannot execute it.
 */
export async function stageLocalFileToCache(params: {
  ownerId: string;
  suggestedName: string;
  expectedSize: bigint;
  copyTo(targetPath: string): Promise<void>;
}): Promise<string> {
  const ownerDir = chatAttachmentOwnerCacheDir(params.ownerId);
  await fs.mkdir(ownerDir, { recursive: true });
  const base = shortenKeepExt(
    sanitizeBaseName(path.basename(params.suggestedName)) || 'attachment',
    80,
  );
  const dest = path.join(ownerDir, `${randomUUID()}-${base}.bin`);
  const tmp = `${dest}.part`;
  try {
    await params.copyTo(tmp);
    const got = await fs.stat(tmp, { bigint: true });
    if (!got.isFile() || got.size !== params.expectedSize) {
      throw new Error(
        `staged size mismatch: got ${got.size.toString()}, expect ${params.expectedSize.toString()}`,
      );
    }
    await renameFile(tmp, dest);
    return dest;
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
}

/**
 * 按 mtime(≈最近使用)逐出,直到总字节 ≤ 上限。
 * @param protectPath 本轮刚取回落地的文件:即便超上限也不逐出(mtime 最新
 *   不保证排序安全,被逐出会让刚等完下载的 cached 预览 / 本地打开当场 404),
 *   但其体积**计入总量**——其余文件按 LRU 正常回收,缓存实际占用最多为
 *   MAX + 保护文件超出部分(SSH 通路对单文件大小无上限是产品要求),不会
 *   随多次取回持续漂移超容。
 */
async function evictLru(protectPath?: string): Promise<void> {
  const dir = cacheDir();
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  const versions: Array<{ dir: string; size: number; mtimeMs: number }> = [];
  let total = 0;
  for (const n of names) {
    const versionDir = path.join(dir, n);
    const copy = await completedCopyIn(versionDir);
    if (!copy) continue;
    try {
      const st = await fs.stat(copy);
      if (!st.isFile()) continue;
      total += st.size;
      // 保护文件计入 total,但不进删除候选。
      if (protectPath && copy === protectPath) continue;
      versions.push({ dir: versionDir, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // 竞态删除,忽略
    }
  }
  if (total <= MAX_CACHE_BYTES) return;
  versions.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const v of versions) {
    if (total <= MAX_CACHE_BYTES) break;
    try {
      await fs.rm(v.dir, { recursive: true, force: true });
      total -= v.size;
      log.info('cache evicted', { dir: path.basename(v.dir), size: v.size });
    } catch {
      // 打开中被占用等,下轮再试
    }
  }
}

/**
 * 启动清扫:补上"上次会话超容量但没再取回"的场景,并清掉残留 .part。
 * 缓存根下只应有版本目录,散落的普通文件是上一版扁平命名留下的副本——新布局
 * 永远不会再命中它们,evictLru 也不认,原地删掉,否则会一直占着 4GB 上限。
 */
export async function sweepCacheOnStartup(): Promise<void> {
  const root = cacheDir();
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (!entry.isDirectory()) {
      await fs.rm(full, { force: true }).catch(() => undefined);
      continue;
    }
    const inner = await fs.readdir(full).catch(() => [] as string[]);
    for (const name of inner) {
      if (name.endsWith('.part')) {
        await fs.rm(path.join(full, name), { force: true }).catch(() => undefined);
      }
    }
  }
  await evictLru().catch(() => undefined);
}

export const __cacheTesting = { cachePathFor, evictLru };
