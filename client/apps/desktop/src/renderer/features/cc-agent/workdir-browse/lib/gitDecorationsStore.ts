/**
 * gitDecorationsStore — AWB 文件树 git 装饰的模块级共享 store(E6)。
 *
 * 同一 `workdir + remoteHostId + deviceId` 的多个 consumer(doc 模式 sidebar、
 * 多个 RSB file-browser tab)共享一份 porcelain 状态与同一条刷新链路:
 *
 *   - 一个 watch 订阅(onFileTreeEventFor):事件按 WATCH_DEBOUNCE_MS 折叠,
 *     一批 burst 只触发一次 status 刷新(双 consumer 不翻倍)。
 *   - 目录监听覆盖 Git 元数据时用事件更新；无覆盖或断线时保留 15s 对账。
 *   - gitStatus singleflight:gen 比对丢过期结果;结果经结构等价比较,不变时
 *     快照引用不换(下游 useMemo / memo(FileTreeRow) 链零失效)。
 *   - gitCheckIgnore 按路径 key 增量缓存:listed 路径集合不变 → 零查询;
 *     新增路径 → 只查增量。porcelain 真变化时(.gitignore 语义可能已变)缓存
 *     整体失效一次,由随后的 listed 增查重建;轮询/手动刷新 porcelain 未变时
 *     缓存原样保留,零 ignore 查询。
 *
 * 生命周期与 useFileTree 的 store 同款:retain/release refcount,归零时拆订阅、
 * 清定时器、从 Map 移除。
 */

import { onFileTreeEventFor } from '@/lib/fileBrowserTransport';
import { createLogger } from '@/lib/logger';
import type { DirEntry } from '../hooks/useFileTree';
import {
  dirtyAncestorSetFromStatus,
  ignoredPathSetFromList,
  listedRelPaths,
  normalizeGitRelPath,
  rollupFolderKinds,
  statusMapFromFiles,
  type GitDecorationKind,
} from './gitDecorations';

const log = createLogger('gitDecorationsStore');

const WATCH_DEBOUNCE_MS = 500;
const POLL_MS = 15_000;

export interface GitDecorationSnapshot {
  isGitRepo: boolean;
  truncated: boolean;
  statusByPath: ReadonlyMap<string, GitDecorationKind>;
  folderKinds: ReadonlyMap<string, GitDecorationKind>;
  ignoredPathSet: ReadonlySet<string>;
  /** 「有 dirty 后代」的祖先目录集合(预计算,行渲染 O(1) 询问)。 */
  dirtyAncestors: ReadonlySet<string>;
}

interface GitDecorationStore {
  readonly key: string;
  readonly workdir: string;
  readonly remoteHostId: string | null;
  readonly deviceId: string | null;

  snapshot: GitDecorationSnapshot;

  /** 在途 status 请求代次:resolve 后比对,落后即丢。 */
  statusGen: number;
  statusInFlight: Promise<void> | null;
  /** 结构等价判定用的上一轮原始 porcelain 列表。 */
  lastFiles: ReadonlyArray<{ path: string; kind: GitDecorationKind }>;
  lastIsGitRepo: boolean;
  lastTruncated: boolean;

  /**
   * 已查询过 ignore 的路径集合(工作树生命周期内累计)。status 刷新时清空:
   * .gitignore 规则可能已变化,随后的 listed 全量重查一次。
   */
  ignoreQueried: Set<string>;
  ignoreGen: number;
  ignoreInFlight: Promise<void> | null;
  /** 有 ignore 请求在飞行期间又来过新触发(新增 listed 路径):飞行结束后补跑一轮。 */
  ignoreDirty: boolean;
  /** 最近喂进来的 listed paths(clearListedPaths 时按引用对账移除)。 */
  listedSources: Map<ReadonlyMap<string, readonly DirEntry[]>, readonly string[]>;

  watchOff: (() => void) | null;
  focusOff: (() => void) | null;
  debounceTimer: number | null;
  pollTimer: number | null;
  refCount: number;
  listeners: Set<() => void>;
}

const stores = new Map<string, GitDecorationStore>();

function storeKey(opts: {
  workdir: string;
  remoteHostId: string | null;
  deviceId: string | null;
}): string {
  const remote = opts.remoteHostId ? `::remote=${opts.remoteHostId}` : '';
  const device = opts.deviceId ? `::device=${opts.deviceId}` : '';
  return `${opts.workdir}${remote}${device}`;
}

const EMPTY_SNAPSHOT: GitDecorationSnapshot = {
  isGitRepo: false,
  truncated: false,
  statusByPath: new Map(),
  folderKinds: new Map(),
  ignoredPathSet: new Set(),
  dirtyAncestors: new Set(),
};

function emit(store: GitDecorationStore): void {
  for (const listener of store.listeners) listener();
}

function commitStatus(
  store: GitDecorationStore,
  isGitRepo: boolean,
  truncated: boolean,
  files: ReadonlyArray<{ path: string; kind: GitDecorationKind }>,
): boolean {
  const unchanged =
    store.lastIsGitRepo === isGitRepo &&
    store.lastTruncated === truncated &&
    files.length === store.lastFiles.length &&
    files.every((file, index) => {
      const prev = store.lastFiles[index];
      return (
        prev.kind === file.kind &&
        normalizeGitRelPath(prev.path) === normalizeGitRelPath(file.path)
      );
    });
  store.lastFiles = files;
  store.lastIsGitRepo = isGitRepo;
  store.lastTruncated = truncated;
  if (unchanged) return false;

  const statusByPath = statusMapFromFiles(files);
  store.snapshot = {
    isGitRepo,
    truncated,
    statusByPath,
    folderKinds: rollupFolderKinds(statusByPath),
    ignoredPathSet: store.snapshot.ignoredPathSet,
    dirtyAncestors: dirtyAncestorSetFromStatus(statusByPath),
  };
  emit(store);
  return true;
}

/**
 * status 刷新:singleflight —— 已有在途请求时挂同一条 Promise,不并发重发。
 * porcelain 真变化时 ignore 缓存整体失效,由随后的 listed 集合增查补齐。
 */
function refreshStatus(store: GitDecorationStore): Promise<void> {
  if (store.statusInFlight) return store.statusInFlight;
  const gen = ++store.statusGen;
  let run: Promise<void> | null = null;
  run = (async () => {
    try {
      const result = await window.electronAPI.fileBrowser.gitStatus({
        workdir: store.workdir,
        remoteHostId: store.remoteHostId,
      });
      if (gen !== store.statusGen) return;
      const files = Array.isArray(result?.files) ? result.files : [];
      const changed = commitStatus(
        store,
        Boolean(result?.isGitRepo),
        Boolean(result?.truncated),
        files,
      );
      // porcelain 真变化时 .gitignore 语义才可能变:整体失效一次,由随后的
      // listed 集合增查重建。porcelain 没变(轮询 tick 常态)→ 缓存原样保留,
      // 这正是「路径不变零 ignore 查询」的主通道。
      if (changed) {
        store.ignoreQueried.clear();
        await refreshIgnoredForCurrentListed(store);
      }
    } catch (err) {
      log.warn('gitStatus failed', err);
      if (gen !== store.statusGen) return;
      commitStatus(store, false, false, []);
    } finally {
      if (store.statusInFlight === run) store.statusInFlight = null;
    }
  })();
  store.statusInFlight = run;
  return run;
}

function computePendingIgnorePaths(store: GitDecorationStore): string[] {
  const pending: string[] = [];
  const seen = new Set<string>();
  for (const paths of store.listedSources.values()) {
    for (const raw of paths) {
      const path = normalizeGitRelPath(raw);
      if (!path || seen.has(path) || store.ignoreQueried.has(path)) continue;
      seen.add(path);
      pending.push(path);
    }
  }
  return pending;
}

/**
 * 对所有 listed 源并集中尚未查过缓存的路径发一次增量 check-ignore。
 * singleflight:同窗口内的多个触发点(status 收敛 / setListedPaths)共享同一次
 * RPC;缓存语义是「已查路径不重查」。pending 为空时直接返回、不占 in-flight 槽
 * (否则空窗口会闩死后续所有增查)。飞行期间又有新触发(新增 listed 路径)时置
 * ignoreDirty,飞行结束后补跑一轮,不丢被短路掉的那批新路径。
 */
function refreshIgnoredForCurrentListed(store: GitDecorationStore): Promise<void> {
  if (store.ignoreInFlight) {
    store.ignoreDirty = true;
    return store.ignoreInFlight;
  }
  const pending = computePendingIgnorePaths(store);
  if (pending.length === 0) return Promise.resolve();
  const gen = ++store.ignoreGen;
  let run: Promise<void> | null = null;
  run = (async () => {
    try {
      const result = await window.electronAPI.fileBrowser.gitCheckIgnore({
        workdir: store.workdir,
        remoteHostId: store.remoteHostId,
        paths: pending,
      });
      if (gen !== store.ignoreGen) return;
      for (const path of pending) store.ignoreQueried.add(path);
      const ignored = ignoredPathSetFromList(Array.isArray(result?.paths) ? result.paths : []);
      const current = store.snapshot.ignoredPathSet;
      let next: Set<string> | null = null;
      // 只对本轮实际查过的路径做增删对账:被判 ignored 的加入,不再是
      // ignored(取消忽略/重新纳入 git)的从集合里删掉,未查过的路径不动。
      for (const path of pending) {
        const nowIgnored = ignored.has(path);
        const wasIgnored = current.has(path);
        if (nowIgnored === wasIgnored) continue;
        const set = (next ??= new Set(current));
        if (nowIgnored) set.add(path);
        else set.delete(path);
      }
      let changed = next !== null;
      if (result?.truncated && !store.snapshot.truncated) {
        store.snapshot = { ...store.snapshot, truncated: true };
        changed = true;
      }
      if (changed) {
        store.snapshot = { ...store.snapshot, ignoredPathSet: next ?? current };
        emit(store);
      }
    } catch (err) {
      log.warn('gitCheckIgnore failed', err);
    } finally {
      if (store.ignoreInFlight === run) {
        store.ignoreInFlight = null;
        if (store.ignoreDirty) {
          store.ignoreDirty = false;
          void refreshIgnoredForCurrentListed(store);
        }
      }
    }
  })();
  store.ignoreInFlight = run;
  return run;
}

/** watch burst 折叠窗口:一次事件风暴只排一次 status 刷新。 */
function scheduleWatchRefresh(store: GitDecorationStore): void {
  if (store.debounceTimer !== null) return;
  store.debounceTimer = window.setTimeout(() => {
    store.debounceTimer = null;
    void refreshStatus(store);
  }, WATCH_DEBOUNCE_MS);
}

/** getOrCreate:首个 consumer 建立 store,启动唯一一条刷新链路。 */
export function consumeGitDecorationStore(opts: {
  workdir: string;
  remoteHostId: string | null;
  deviceId: string | null;
}): GitDecorationStoreHandle {
  const key = storeKey(opts);
  const existing = stores.get(key);
  if (existing) return buildHandle(existing);

  const store: GitDecorationStore = {
    key,
    workdir: opts.workdir,
    remoteHostId: opts.remoteHostId,
    deviceId: opts.deviceId,
    snapshot: EMPTY_SNAPSHOT,
    statusGen: 0,
    statusInFlight: null,
    lastFiles: [],
    lastIsGitRepo: false,
    lastTruncated: false,
    ignoreQueried: new Set(),
    ignoreGen: 0,
    ignoreInFlight: null,
    ignoreDirty: false,
    listedSources: new Map(),
    watchOff: null,
    focusOff: null,
    debounceTimer: null,
    pollTimer: null,
    refCount: 0,
    listeners: new Set(),
  };
  stores.set(key, store);
  return buildHandle(store);
}

/**
 * 首个 retain 才启动 watch / 轮询 / focus / 首刷。与 useFileTree 的 initStore 同款:
 * store 对象在 render 期(useMemo)建出来是纯的,真正的副作用推迟到这里,这样
 * React 丢弃一次未提交的 render(并发渲染 / StrictMode 双调用)时不会留下
 * refCount=0 却已挂上定时器与订阅的孤儿 store。
 */
function activateStore(store: GitDecorationStore): void {
  if (store.watchOff || store.pollTimer !== null) return;
  const startFallback = () => {
    if (store.pollTimer !== null) return;
    store.pollTimer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void refreshStatus(store);
    }, POLL_MS);
  };
  startFallback();
  store.watchOff = onFileTreeEventFor(store.deviceId, (event) => {
    if (event.workdir !== store.workdir) return;
    if (event.gitStatusWatched === true && store.pollTimer !== null) {
      window.clearInterval(store.pollTimer);
      store.pollTimer = null;
    } else if (event.gitStatusWatched === false) {
      startFallback();
    }
    scheduleWatchRefresh(store);
  });

  const onFocus = (): void => {
    void refreshStatus(store);
  };
  window.addEventListener('focus', onFocus);
  store.focusOff = () => window.removeEventListener('focus', onFocus);

  void refreshStatus(store);
}

function disposeStore(store: GitDecorationStore): void {
  if (store.watchOff) {
    store.watchOff();
    store.watchOff = null;
  }
  if (store.focusOff) {
    store.focusOff();
    store.focusOff = null;
  }
  if (store.debounceTimer !== null) {
    window.clearTimeout(store.debounceTimer);
    store.debounceTimer = null;
  }
  if (store.pollTimer !== null) {
    window.clearInterval(store.pollTimer);
    store.pollTimer = null;
  }
  stores.delete(store.key);
}

// ── store 公共方法(hook 经稳定 wrapper 调用)────────────────────────────────

export interface GitDecorationStoreHandle {
  retain(): void;
  release(): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): GitDecorationSnapshot;
  /** 喂入一个 consumer 的 listed entries;路径集合增量变化时触发 ignore 增查。 */
  setListedPaths(entries: ReadonlyMap<string, readonly DirEntry[]>): void;
  /** 该 consumer 离开:按引用对账移除它的 listed 集合。 */
  clearListedPaths(entries: ReadonlyMap<string, readonly DirEntry[]>): void;
  /** 手动刷新(轮询/focus 由 store 自理):只刷 status,ignore 按缓存增量。 */
  refresh(): Promise<void>;
}

function buildHandle(store: GitDecorationStore): GitDecorationStoreHandle {
  return {
    retain: () => {
      store.refCount += 1;
      if (store.refCount === 1) activateStore(store);
    },
    release: () => {
      store.refCount -= 1;
      if (store.refCount <= 0) disposeStore(store);
    },
    subscribe: (listener: () => void) => {
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    getSnapshot: () => store.snapshot,
    setListedPaths: (entries) => {
      const paths = listedRelPaths(entries);
      store.listedSources.set(entries, paths);
      void refreshIgnoredForCurrentListed(store);
    },
    clearListedPaths: (entries) => {
      store.listedSources.delete(entries);
      // 剩余 consumer 还在时不收缩:已查缓存留着,集合再次出现零成本复用。
    },
    refresh: () => refreshStatus(store),
  };
}
