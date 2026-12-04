/**
 * useFileTree — workdir file tree state + main-process integration.
 *
 * Lazy expansion model:
 *   - Tree is a Map<relPath, DirEntry[]> keyed by parent folder relative path.
 *     '' (empty string) = workdir root. Sub-folders only get listed when
 *     toggled open by the user.
 *   - `expanded: Set<string>` tracks which folders are open (also keyed by
 *     relPath; '' is always open implicitly).
 *
 * chokidar push events:
 *   - 'add'/'unlink'/'change' on a file at relPath X → invalidate the dir
 *     containing X by re-listing it (cheap, <12ms even for huge folders).
 *   - 'addDir'/'unlinkDir' similarly.
 *   - The watcher is started on first mount per (workdir, options), stopped
 *     on last unmount (ref-counted).
 *
 * Selection (which file is open in the body view) is intentionally NOT here;
 * it lives in caller (URL search param ?file= for doc mode, plugin state for
 * RSB file-browser tabs).
 *
 * The hook is NOT generic — it's specifically tied to electronAPI.fileBrowser.*
 * IPC. If we ever need a non-electron build this hook becomes the seam.
 *
 * ── 共享 store 设计(2026-07-01) ─────────────────────────────────────────────
 * 早期 useFileTree 是 per-instance React state——同一 workdir 的多个 caller
 * (doc 模式 sidebar / 多个 RSB file-browser tab)各自持一份 entries / expanded /
 * loadingPaths,toggle 一个目录不会同步到其它 caller,反直觉。
 *
 * 现在改成模块级 store(stores Map<key, FileTreeStore>),按 `workdir + 配置`
 * 分片。所有 useFileTree({workdir, ...}) 共享同一份 state——任何 caller
 * toggle / collapseAll / refresh / expandToPath 都立刻反映到所有订阅者(useSyncExternalStore)。
 *
 * 生命周期:
 *   - 首个挂载触发 init(initial listDir root + 恢复 expanded localStorage +
 *     启动 chokidar watcher)
 *   - refCount 归 0 时触发 cleanup(stopWatch + 从 stores Map 移除)
 *   - 切 workdir / 卸载组件 → refCount-- → 视情况 cleanup
 *
 * watcher / IPC token 等"非 React state"挂在 FileTreeStore 自身,
 * 不进 React state,避免 setState 触发不必要的订阅者重渲。
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import { createLogger } from '@/lib/logger';
import {
  fileBrowserApiFor,
  isDeviceTooOldError,
  onFileTreeEventFor,
  startWatchFor,
  stopWatchFor,
} from '@/lib/fileBrowserTransport';
import { loadExpandedSet, saveExpandedSet } from '../lib/expandedStore';
import { fileContentScope, invalidateWorkdirCache } from '../lib/fileContentCache';

const log = createLogger('useFileTree');

export interface DirEntry {
  name: string;
  relPath: string;
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
  /** Optional on older hosts; always relative to the workdir, never an absolute path. */
  symlinkTarget?: string;
}

interface UseFileTreeOptions {
  workdir: string;
  /** Hidden consumers release their share of the directory reader and its watcher. */
  enabled?: boolean;
  /** Directory displayed by this subscriber independently of the tree's expanded rows. */
  displayedDirectory?: string;
  /**
   * 非空 = SSH remote 会话:listDir 经 main 路由到远端 file-service;
   * 本地 watcher 不启动(远端暂无 watch,P4 计划事件推回),树的时效性靠
   * refresh() 手动/聚焦刷新兜底。
   */
  remoteHostId?: string | null;
  /**
   * 非空 = device-link 远程会话(被控设备):全部操作经隧道在被控端执行,
   * watch 走 fs-watch topic 订阅。与 remoteHostId 互斥(嵌套时 deviceId 优先,
   * SSH 二跳由被控端处理)。
   */
  deviceId?: string | null;
  /** default true — Unity .meta files cut ~47% of typical entries */
  hideMetaFiles?: boolean;
  /**
   * Doc mode: only doc/config text files (md/txt/json/yaml/...); only
   * directories with at least one such descendant. Filtering happens in
   * main; watcher events trigger refetch of the full ancestor chain (a
   * new/deleted doc file can change which dirs appear at any depth above).
   */
  docMode?: boolean;
}

type FileTreeStoreOptions = Required<Omit<UseFileTreeOptions, 'displayedDirectory' | 'enabled'>>;

export interface UseFileTreeReturn {
  /** Entries per folder, keyed by relPath ('' = root). */
  entries: ReadonlyMap<string, readonly DirEntry[]>;
  /** Set of expanded folder relPaths. '' (root) is always expanded implicitly. */
  expanded: ReadonlySet<string>;
  /** Folder paths still loading (after expand). */
  loadingPaths: ReadonlySet<string>;
  /** True until the root listDir() call returns the first time. */
  initialLoading: boolean;
  /** root 加载失败标记(device-too-old = 对方设备版本过旧);见 store 注释。 */
  loadError: 'device-too-old' | 'load-failed' | null;

  /** 树身份(workdir + 远端/设备,不含显示模式段)。切项目 / 换远端才变 —— 滚动
   *  锚点继承靠它区分「同树换视口」(可继承位置)与「换树」(位置不得跨树泄漏)。 */
  treeIdentityKey: string;

  storeKey: string;

  toggleFolder: (relPath: string) => void;
  /** Collapse every folder back to root. Also clears persisted state. */
  collapseAll: () => void;
  refresh: () => Promise<void>;
  /**
   * 展开 relPath 的所有祖先目录(让该文件可见),触发未 cache 的目录 lazy fetch,
   * 返回 Promise 等所有 listDir 完成。
   *
   * 用于"筛选文件 / 搜索 / 跳转"等需要把目标文件在树里露出来的场景 —— 上层调
   * 完 expandToPath 再调 FileTreeView 的 scrollToPath 把那一行滚进视口,visual
   * 节奏稳（虚拟化后由 virtualizer.scrollToIndex 完成）。
   *
   * Root 文件(relPath 不含 '/')直接 no-op return —— 它已经在根级,无需展开。
   */
  expandToPath: (relPath: string, kind?: 'file' | 'directory', refreshTarget?: boolean) => Promise<void>;
}

const ROOT_KEY = '';
export const EVENT_REFRESH_COALESCE_MS = 50;
// Bound restore bursts before they reach local filesystem IPC or a remote host.
export const RESTORE_EXPANDED_CONCURRENCY = 8;

/** Directory rows consume both identity and display metadata. */
function entriesStructurallyEqual(
  a: readonly DirEntry[],
  b: readonly DirEntry[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.relPath !== y.relPath) return false;
    if (x.name !== y.name) return false;
    if (x.type !== y.type) return false;
    if (x.type === 'file' && (x.size !== y.size || x.mtimeMs !== y.mtimeMs)) return false;
    if (x.symlinkTarget !== y.symlinkTarget) return false;
  }
  return true;
}

/**
 * 模块级共享 store。
 *
 * snapshot 字段是给 useSyncExternalStore 返回的稳定 readonly 视图(immutable
 * 引用,变化时整体替换),React 据此判断是否触发重渲。其余字段是 store 自管的
 * 非 React state(IPC token / watcher off / listener set / refCount)。
 *
 * 任何 mutation 必须 (a) new 一个新的 snapshot 对象 (b) 调 emit() 通知订阅者。
 */
interface FileTreeStore {
  readonly key: string;
  readonly workdir: string;
  readonly remoteHostId: string | null;
  readonly deviceId: string | null;
  readonly hideMetaFiles: boolean;
  readonly docMode: boolean;
  snapshot: {
    entries: ReadonlyMap<string, readonly DirEntry[]>;
    expanded: ReadonlySet<string>;
    loadingPaths: ReadonlySet<string>;
    initialLoading: boolean;
    /**
     * root listDir 失败的稳定错误标记:'device-too-old' = 对方设备版本过旧
     * (老被控端无 remote-op channel);'load-failed' = 其它失败。非 null 时
     * FileBrowserBody 渲染错误占位而不是永远空树。
     */
    loadError: 'device-too-old' | 'load-failed' | null;
  };
  tokens: Map<string, number>;
  /** Single-flight directory requests plus one dirty bit for a trailing scan. */
  inFlight: Map<string, DirectoryRefresh>;
  /** Changed logical paths observed during the current coalescing window. */
  pendingEventPaths: Set<string>;
  eventFlushTimer: ReturnType<typeof setTimeout> | null;
  /** chokidar listener 取消函数。首个挂载时挂、refCount 归 0 时调。 */
  watcherOff: (() => void) | null;
  /** ref count + listeners 用来驱动 lifecycle 和重渲订阅。 */
  refCount: number;
  /** Invalidates queued restoration work when the final consumer leaves. */
  restoreGeneration: number;
  /** Full refreshes during restoration share its workers and pending paths. */
  restoreQueue: DirectoryRestoreQueue | null;
  listeners: Map<() => void, string>;
}

const EMPTY_TREE: FileTreeStore['snapshot'] = {
  entries: new Map(),
  expanded: new Set([ROOT_KEY]),
  loadingPaths: new Set(),
  initialLoading: true,
  loadError: null,
};

interface DirectoryRestoreQueue {
  /** Refresh retries precede untouched restoration paths without adding workers. */
  priority: string[];
  pending: Set<string>;
  promise: Promise<void>;
}

interface DirectoryRefresh {
  promise: Promise<void>;
  trailing: boolean;
  /** At most one trailing scan may be queued for this refresh lifecycle. */
  trailingScheduled: boolean;
}

/** 全局 stores 表。key 由 storeKey() 算,同 (workdir, options) 共享同一份。 */
const stores = new Map<string, FileTreeStore>();

export function hasFileTreeWatcher(workdir: string, remoteHostId: string | null, deviceId: string | null): boolean {
  for (const tree of stores.values()) {
    if (tree.refCount > 0 && tree.workdir === workdir && tree.remoteHostId === remoteHostId && tree.deviceId === deviceId) {
      return true;
    }
  }
  return false;
}

type AliasChange = { workdir: string; remoteHostId: string | null; deviceId: string | null; relPath: string };
const aliasChangeListeners = new Set<(change: AliasChange) => void>();
/** Directory refresh can discover a retarget even when the watcher missed it. */
export function onDirectoryAliasChange(listener: (change: AliasChange) => void): () => void {
  aliasChangeListeners.add(listener);
  return () => { aliasChangeListeners.delete(listener); };
}


/** Share the currently browsed aliases with content-cache invalidation. The
 * existing stores own their lifetime and endpoint scope; no disk scan or
 * separate long-lived alias registry is needed. */
export function fileTreeEventPaths(
  workdir: string,
  relPath: string,
  remoteHostId: string | null,
  deviceId: string | null,
): Set<string> {
  const paths = new Set([relPath]);
  for (const store of stores.values()) {
    if (store.workdir !== workdir || store.remoteHostId !== remoteHostId || store.deviceId !== deviceId) continue;
    for (const entries of store.snapshot.entries.values()) {
      for (const entry of entries) {
        const alias = directoryAliasEventPath(entry, relPath);
        if (alias !== null) paths.add(alias);
      }
    }
  }
  return paths;
}

function directoryAliasEventPath(entry: DirEntry, eventRelPath: string): string | null {
  if (entry.type !== 'directory' || entry.symlinkTarget === undefined) return null;
  if (eventRelPath === entry.symlinkTarget || entry.symlinkTarget.startsWith(`${eventRelPath}/`)) return entry.relPath;
  const prefix = entry.symlinkTarget === '' ? '' : `${entry.symlinkTarget}/`;
  return eventRelPath.startsWith(prefix) ? `${entry.relPath}/${eventRelPath.slice(prefix.length)}` : null;
}

function storeKey(opts: FileTreeStoreOptions): string {
  const remote = opts.remoteHostId ? `::remote=${opts.remoteHostId}` : '';
  const device = opts.deviceId ? `::device=${opts.deviceId}` : '';
  return `${opts.workdir}::doc=${opts.docMode}::hideMeta=${opts.hideMetaFiles}${remote}${device}`;
}

function treeIdentityKey(
  workdir: string,
  remoteHostId: string | null,
  deviceId: string | null,
): string {
  const remote = remoteHostId ? `::remote=${remoteHostId}` : '';
  const device = deviceId ? `::device=${deviceId}` : '';
  return `${workdir}${remote}${device}`;
}

function emit(store: FileTreeStore): void {
  for (const notify of store.listeners.keys()) notify();
}

function getOrCreateStore(opts: FileTreeStoreOptions): FileTreeStore {
  const key = storeKey(opts);
  const existing = stores.get(key);
  if (existing) return existing;
  const store: FileTreeStore = {
    key,
    workdir: opts.workdir,
    remoteHostId: opts.remoteHostId,
    deviceId: opts.deviceId,
    hideMetaFiles: opts.hideMetaFiles,
    docMode: opts.docMode,
    snapshot: EMPTY_TREE,
    tokens: new Map(),
    inFlight: new Map(),
    pendingEventPaths: new Set(),
    eventFlushTimer: null,
    watcherOff: null,
    refCount: 0,
    restoreGeneration: 0,
    restoreQueue: null,
    listeners: new Map(),
  };
  stores.set(key, store);
  return store;
}

/** Invalidate cached descendants and outstanding reads of a directory that disappeared. */
function dropMissingDirectories(store: FileTreeStore, entries: Map<string, readonly DirEntry[]>, missing: ReadonlySet<string>): void {
  if (!missing.size) return;
  for (const path of new Set([...entries.keys(), ...store.inFlight.keys()])) {
    let ancestor = path;
    while (ancestor && !missing.has(ancestor)) ancestor = parentPath(ancestor);
    if (!ancestor) continue;
    entries.delete(path);
    store.tokens.set(path, (store.tokens.get(path) ?? 0) + 1);
    const request = store.inFlight.get(path);
    if (request) request.trailing = false;
  }
}

/** 把 fetchDir 抽成 store 方法 —— 所有订阅者(无论挂在哪个 hook 实例)共享同
 *  一份 entries / loadingPaths 状态。 */
async function fetchDirOnce(store: FileTreeStore, relPath: string): Promise<void> {
  const myToken = (store.tokens.get(relPath) ?? 0) + 1;
  store.tokens.set(relPath, myToken);

  // loadingPaths 设置
  try {
    const list: DirEntry[] = await fileBrowserApiFor(store.deviceId).listDir({
      workdir: store.workdir,
      remoteHostId: store.remoteHostId,
      relPath,
      hideMetaFiles: store.hideMetaFiles,
      docMode: store.docMode,
    });
    if (store.tokens.get(relPath) !== myToken) return; // stale
    if (relPath === ROOT_KEY && store.snapshot.loadError) {
      store.snapshot = { ...store.snapshot, loadError: null };
      emit(store);
    }
    const prevList = store.snapshot.entries.get(relPath);
    if (prevList && entriesStructurallyEqual(prevList, list)) return;
    const nextEntries = new Map(store.snapshot.entries);
    const directoriesAndLinks = new Map(list.filter(entry => entry.type === 'directory' || entry.symlinkTarget !== undefined)
      .map(entry => [entry.relPath, entry]));
    const missing = new Set((prevList ?? [])
      .filter(old => old.type === 'directory' && directoriesAndLinks.get(old.relPath)?.type !== 'directory')
      .map(old => old.relPath));
    dropMissingDirectories(store, nextEntries, missing);
    const retargeted = (prevList ?? []).filter(old => old.symlinkTarget !== directoriesAndLinks.get(old.relPath)?.symlinkTarget);
    const displayed = retargeted.length ? displayedDirectoryPaths(store) : undefined;
    const reload: string[] = [];
    for (const key of nextEntries.keys()) {
      if (retargeted.some(entry => key === entry.relPath || key.startsWith(`${entry.relPath}/`))) {
        nextEntries.delete(key);
        store.tokens.set(key, (store.tokens.get(key) ?? 0) + 1);
        if (store.snapshot.expanded.has(key) || displayed?.has(key)) reload.push(key);
      }
    }
    nextEntries.set(relPath, list);
    store.snapshot = { ...store.snapshot, entries: nextEntries };
    emit(store);
    for (const entry of retargeted) {
      for (const listener of aliasChangeListeners) listener({ workdir: store.workdir,
        remoteHostId: store.remoteHostId, deviceId: store.deviceId, relPath: entry.relPath });
    }
    for (const key of reload) void fetchDir(store, key);
  } catch (err) {
    if (store.tokens.get(relPath) !== myToken) return;
    log.warn(`listDir failed for ${relPath}`, err);
    // root 失败要可见:空树 + 无提示会被读成"项目是空的"。device-link 的
    // 版本偏差(老被控端无 remote-op channel)单独标记,渲染升级提示。
    if (relPath === ROOT_KEY) {
      store.snapshot = {
        ...store.snapshot,
        loadError: isDeviceTooOldError(err) ? 'device-too-old' : 'load-failed',
      };
      emit(store);
    } else if (/\b(?:ENOENT|ENOTDIR|NOT_FOUND|(?:remote directory|path) not found)\b/.test(String((err as { code?: unknown })?.code) + ' ' + String(err))) {
      const entries = new Map(store.snapshot.entries);
      dropMissingDirectories(store, entries, new Set([relPath]));
      const expanded = new Set([...store.snapshot.expanded].filter(path =>
        path !== relPath && !path.startsWith(relPath + '/')));
      if (expanded.size !== store.snapshot.expanded.size) saveExpandedSet(store.workdir, expanded);
      store.snapshot = { ...store.snapshot, entries, expanded };
      emit(store);
    }
  }
}

function setDirectoryLoading(store: FileTreeStore, relPath: string, loading: boolean): void {
  const alreadyLoading = store.snapshot.loadingPaths.has(relPath);
  if (alreadyLoading === loading) return;
  const nextLoading = new Set(store.snapshot.loadingPaths);
  if (loading) nextLoading.add(relPath);
  else nextLoading.delete(relPath);
  store.snapshot = { ...store.snapshot, loadingPaths: nextLoading };
  emit(store);
}

/**
 * Fetch one directory at a time. Calls made while the request is running set
 * one trailing bit; the request loop consumes that bit after the current
 * result is applied. The trailing budget is capped at one scan per lifecycle,
 * so a watcher storm cannot keep the loop alive indefinitely.
 */
function fetchDir(store: FileTreeStore, relPath: string): Promise<void> {
  const current = store.inFlight.get(relPath);
  if (current) {
    if (!current.trailingScheduled) {
      current.trailingScheduled = true;
      current.trailing = true;
    }
    return current.promise;
  }

  const refresh: DirectoryRefresh = {
    promise: Promise.resolve(),
    trailing: false,
    trailingScheduled: false,
  };
  refresh.promise = (async () => {
    do {
      refresh.trailing = false;
      await fetchDirOnce(store, relPath);
    } while (refresh.trailing);
  })().finally(() => {
    if (store.inFlight.get(relPath) === refresh) {
      store.inFlight.delete(relPath);
    }
    setDirectoryLoading(store, relPath, false);
  });
  store.inFlight.set(relPath, refresh);
  setDirectoryLoading(store, relPath, true);
  return refresh.promise;
}

function parentPath(relPath: string): string {
  const slashIdx = relPath.lastIndexOf('/');
  return slashIdx < 0 ? ROOT_KEY : relPath.slice(0, slashIdx);
}

function addDocModeAncestors(
  store: FileTreeStore,
  parent: string,
  targets: Set<string>,
): void {
  let cursor: string | null = parent;
  while (cursor !== null) {
    // An ancestor can still be warming during initial restore. Include an
    // in-flight directory as a target so a watcher event arriving in that
    // window gets a trailing refresh instead of being lost before the first
    // result is committed.
    if (store.snapshot.entries.has(cursor) || store.inFlight.has(cursor)) {
      targets.add(cursor);
    }
    if (cursor === ROOT_KEY) break;
    cursor = parentPath(cursor);
  }
}

/**
 * Coalesce synchronous IPC deliveries by parent directory. The IPC contract
 * intentionally remains one event per changed path; only tree refresh work is
 * merged here. In doc mode every cached ancestor is retained because a
 * directory can disappear when its last visible descendant is removed.
 */
function queueEventRefresh(store: FileTreeStore, eventRelPath: string): void {
  store.pendingEventPaths.add(eventRelPath);
  if (store.eventFlushTimer) return;
  store.eventFlushTimer = setTimeout(() => {
    store.eventFlushTimer = null;
    const events = [...store.pendingEventPaths];
    store.pendingEventPaths.clear();
    if (store.refCount === 0) return;
    const parents = new Set(events.map(parentPath));
    // Watchers report real target paths rather than every directory alias. Map
    // only aliases already present in this lazy tree; never scan/follow the disk
    // to discover aliases or refresh unrelated cached directories.
    for (const entries of store.snapshot.entries.values()) {
      for (const entry of entries) {
        if (entry.type !== 'directory' || entry.symlinkTarget === undefined) continue;
        const target = entry.symlinkTarget;
        for (const eventRelPath of events) {
          const alias = directoryAliasEventPath(entry, eventRelPath);
          if (alias !== null) parents.add(parentPath(alias));
          // A removed target/ancestor hides the link; a retargeted link also needs
          // its cached children refreshed even when its logical name stays put.
          if (eventRelPath === target || target.startsWith(`${eventRelPath}/`)
              || eventRelPath === entry.relPath) {
            parents.add(parentPath(entry.relPath));
            parents.add(entry.relPath);
          }
        }
      }
    }
    const targets = new Set<string>();
    for (const parent of parents) {
      if (store.docMode) {
        addDocModeAncestors(store, parent, targets);
      } else if (store.snapshot.entries.has(parent) || store.inFlight.has(parent)) {
        targets.add(parent);
      }
    }
    for (const target of targets) void fetchDir(store, target);
  }, EVENT_REFRESH_COALESCE_MS);
}

/** The first subscription starts the watcher and restores the shared directory tree. */
async function initStore(store: FileTreeStore): Promise<void> {
  const generation = ++store.restoreGeneration;
  const restored = loadExpandedSet(store.workdir);
  const nextExpanded = new Set<string>([ROOT_KEY, ...restored, ...store.snapshot.expanded]);
  store.snapshot = { ...store.snapshot, expanded: nextExpanded };
  emit(store);

  // watcher 监听:per workdir 启停。共享 store 后只挂一次,所有订阅者共享。
  // doc 模式 / 默认模式的差异在 onEvent handler 里按 store.docMode 分支处理。
  // 三路同语义:本地 chokidar / SSH 远端 daemon fs.watch / device-link 被控端
  // watch(fs-watch topic 订阅驱动)——事件 payload 完全同形,handler 无分支。
  {
    void startWatchFor(store.deviceId, {
      workdir: store.workdir,
      remoteHostId: store.remoteHostId,
      hideMetaFiles: store.hideMetaFiles,
    }).catch((err) => log.warn('startWatch failed', err));

    store.watcherOff = onFileTreeEventFor(store.deviceId, (event) => {
      if (event.workdir !== store.workdir) return;
      queueEventRefresh(store, event.relPath);
    });
  }

  const paths = [...new Set([ROOT_KEY, ...nextExpanded])];
  const queue: DirectoryRestoreQueue = { priority: [], pending: new Set(paths), promise: Promise.resolve() };
  store.restoreQueue = queue;
  // Publish queued loading paths together. Otherwise every newly freed slot
  // introduces another synchronous store notification/render during restoration.
  store.snapshot = {
    ...store.snapshot,
    loadingPaths: new Set([...store.snapshot.loadingPaths, ...paths]),
  };
  emit(store);
  let next = 0;
  queue.promise = Promise.all(Array.from({ length: Math.min(RESTORE_EXPANDED_CONCURRENCY, paths.length) }, async () => {
    while ((queue.priority.length > 0 || next < paths.length) && store.restoreGeneration === generation) {
      const path = queue.priority.shift() ?? paths[next++];
      queue.pending.delete(path);
      await fetchDir(store, path);
      if (path === ROOT_KEY && store.restoreGeneration === generation && store.snapshot.initialLoading) {
        store.snapshot = { ...store.snapshot, initialLoading: false };
        emit(store);
      }
    }
  })).then(() => undefined);
  await queue.promise;
  if (store.restoreGeneration !== generation) return;
  store.restoreQueue = null;
  store.snapshot = { ...store.snapshot, initialLoading: false };
  emit(store);
}

/** 最后一个订阅者离开:停 watcher、从 stores 表移除。store 对象被回收。 */
function disposeStore(store: FileTreeStore): void {
  store.restoreGeneration++;
  store.restoreQueue = null;
  if (store.eventFlushTimer) clearTimeout(store.eventFlushTimer);
  store.eventFlushTimer = null;
  store.pendingEventPaths.clear();
  for (const request of store.inFlight.values()) request.trailing = false;
  store.inFlight.clear();
  store.tokens.clear(); // Results from the released endpoint must not repopulate the snapshot.
  if (store.watcherOff) {
    store.watcherOff();
    store.watcherOff = null;
  }
  void stopWatchFor(store.deviceId, {
    workdir: store.workdir,
    remoteHostId: store.remoteHostId,
  }).catch(() => {});
  stores.delete(store.key);
  // Missed events after the last watcher stops also invalidate other cached
  // files in this workdir that the user might open after switching back.
  if (!hasFileTreeWatcher(store.workdir, store.remoteHostId, store.deviceId)) {
    invalidateWorkdirCache(fileContentScope(store.workdir, store.remoteHostId, store.deviceId));
  }
}

// ── Public actions (store-level,跟 UseFileTreeReturn 的同名方法对应) ────────

function toggleFolder(store: FileTreeStore, relPath: string): void {
  if (relPath === ROOT_KEY) return;
  const prev = store.snapshot.expanded;
  const next = new Set(prev);
  if (next.has(relPath)) {
    next.delete(relPath);
  } else {
    next.add(relPath);
    if (!store.snapshot.entries.has(relPath)) {
      void fetchDir(store, relPath);
    }
  }
  saveExpandedSet(store.workdir, next);
  store.snapshot = { ...store.snapshot, expanded: next };
  emit(store);
}

/** Keep each open pane's directory and its ancestors (including any directory aliases). */
function displayedDirectoryPaths(store: FileTreeStore): Set<string> {
  const paths = new Set([ROOT_KEY]);
  for (let dir of store.listeners.values()) {
    while (!paths.has(dir)) {
      paths.add(dir);
      dir = parentPath(dir);
    }
  }
  return paths;
}

function collapseAll(store: FileTreeStore): void {
  const nextEntries = new Map<string, readonly DirEntry[]>();
  for (const dir of displayedDirectoryPaths(store)) {
    const entries = store.snapshot.entries.get(dir);
    if (entries) nextEntries.set(dir, entries);
  }
  saveExpandedSet(store.workdir, new Set());
  store.snapshot = {
    ...store.snapshot,
    expanded: new Set([ROOT_KEY]),
    entries: nextEntries,
  };
  emit(store);
}

async function refresh(store: FileTreeStore, requested?: ReadonlySet<string>): Promise<void> {
  // 手动刷新要重读根目录、正文和已展开的目录，即使上次读取失败、还没有缓存。
  // 标签页恢复则只传缺失的目录，避免重新扫描其它页签。
  const targets = requested ?? new Set<string>([
    ...displayedDirectoryPaths(store),
    ...store.snapshot.entries.keys(),
    ...store.snapshot.expanded,
  ]);
  const queue = store.restoreQueue;
  if (queue) {
    const running: Promise<void>[] = [];
    const added: string[] = [];
    for (const path of targets) {
      // A queued read has not observed the filesystem yet; it already covers
      // this refresh. In-flight reads still need the normal trailing scan.
      if (queue.pending.has(path)) continue;
      if (store.inFlight.has(path)) {
        running.push(fetchDir(store, path));
      } else {
        // targets starts with root: retry it at the next free slot rather than
        // leaving a stale/error root behind many remote restoration round trips.
        queue.priority.push(path);
        queue.pending.add(path);
        added.push(path);
      }
    }
    if (added.length > 0) {
      store.snapshot = {
        ...store.snapshot,
        loadingPaths: new Set([...store.snapshot.loadingPaths, ...added]),
      };
      emit(store);
    }
    await Promise.all([queue.promise, ...running]);
    return;
  }
  await Promise.all([...targets].map((p) => fetchDir(store, p)));
}

async function expandToPath(store: FileTreeStore, relPath: string, kind: 'file' | 'directory' = 'file', refreshTarget = false): Promise<void> {
  if (!relPath) {
    if (refreshTarget && kind === 'directory') await fetchDir(store, ROOT_KEY);
    return;
  }
  const parts = relPath.split('/');
  const depth = kind === 'directory' ? parts.length : parts.length - 1;
  if (!depth) return;
  const ancestors: string[] = [];
  for (let i = 1; i <= depth; i++) {
    ancestors.push(parts.slice(0, i).join('/'));
  }
  // 一次性写 expanded set
  const nextExpanded = new Set(store.snapshot.expanded);
  for (const a of ancestors) nextExpanded.add(a);
  saveExpandedSet(store.workdir, nextExpanded);
  store.snapshot = { ...store.snapshot, expanded: nextExpanded };
  emit(store);
  // 未 cache 的祖先并行 fetch
  const toFetch = ancestors.filter((a) => !store.snapshot.entries.has(a) || (refreshTarget && a === relPath));
  await Promise.all(toFetch.map((a) => fetchDir(store, a)));
}

// ── Hook ────────────────────────────────────────────────────────────────────

export function useFileTree({
  workdir,
  displayedDirectory = ROOT_KEY,
  enabled = true,
  remoteHostId = null,
  deviceId = null,
  hideMetaFiles = true,
  docMode = false,
}: UseFileTreeOptions): UseFileTreeReturn {
  // store 实例按 (workdir + options) 共享 —— 多个 hook 实例订阅同一份。
  // memo 用 dep 化 options,确保 workdir 切换会换 store。
  const options = useMemo(() => ({
    workdir, remoteHostId, deviceId, hideMetaFiles, docMode,
  }), [workdir, remoteHostId, deviceId, hideMetaFiles, docMode]);
  const reader = useMemo(() => ({
    store: null as FileTreeStore | null,
    getSnapshot: () => enabled ? getOrCreateStore(options).snapshot : EMPTY_TREE,
  }), [enabled, options]);

  // Claim the current store at commit. All incoming tabs have claimed theirs
  // before React cleans up the outgoing tabs' passive subscriptions.
  useLayoutEffect(() => {
    if (!enabled) return;
    const store = getOrCreateStore(options);
    reader.store = store;
    store.refCount++;
    return () => {
      reader.store = null;
      store.refCount--;
    };
  }, [enabled, options, reader]);

  // 订阅 store snapshot 变化。useSyncExternalStore 保证多个订阅者 + concurrent
  // mode 下 tearing-free。
  const snapshot = useSyncExternalStore(
    useCallback(
      (cb) => {
        const store = reader.store;
        if (!store) return () => {};
        store.listeners.set(cb, displayedDirectory);
        if (!store.watcherOff) void initStore(store);
        return () => {
          store.listeners.delete(cb);
          if (!store.refCount && !store.listeners.size) disposeStore(store);
        };
      },
      [reader, displayedDirectory],
    ),
    reader.getSnapshot,
    reader.getSnapshot,
  );

  // Restoring a tab's directory must also work with a collapsed tree. Share
  // the bounded restore workers, and leave the user's expanded rows untouched.
  useEffect(() => {
    const store = reader.store;
    if (!store || !displayedDirectory) return;
    const missing = displayedDirectoryPaths(store);
    for (const path of missing) {
      if (store.snapshot.entries.has(path) || store.snapshot.loadingPaths.has(path)) missing.delete(path);
    }
    if (missing.size) void refresh(store, missing);
  }, [reader, displayedDirectory]);

  // 把 store-level actions wrap 成跟 store 绑死的稳定引用。
  const toggleFolderCb = useCallback((relPath: string) => {
    if (reader.store) toggleFolder(reader.store, relPath);
  }, [reader]);
  const collapseAllCb = useCallback(() => {
    if (reader.store) collapseAll(reader.store);
  }, [reader]);
  const refreshCb = useCallback(() => reader.store ? refresh(reader.store) : Promise.resolve(), [reader]);
  const expandToPathCb = useCallback(
    (relPath: string, kind?: 'file' | 'directory', refreshTarget?: boolean) =>
      reader.store ? expandToPath(reader.store, relPath, kind, refreshTarget) : Promise.resolve(),
    [reader],
  );

  return useMemo(
    () => ({
      entries: snapshot.entries,
      expanded: snapshot.expanded,
      loadingPaths: snapshot.loadingPaths,
      initialLoading: snapshot.initialLoading,
      loadError: snapshot.loadError,
      // 非 device 会话恒 true;device 会话见上面探测注释。
      storeKey: storeKey(options),
      treeIdentityKey: treeIdentityKey(workdir, remoteHostId, deviceId),
      toggleFolder: toggleFolderCb,
      collapseAll: collapseAllCb,
      refresh: refreshCb,
      expandToPath: expandToPathCb,
    }),
    [snapshot, options, toggleFolderCb, collapseAllCb, refreshCb, expandToPathCb, workdir, remoteHostId],
  );
}
