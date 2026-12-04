/**
 * 工作区级终端 store —— 终端归属的真相面。
 *
 * 与 `features/right-sidebar/store.ts` 的关系：两者都做「乐观更新 + IPC 写 + 失败
 * 回滚」，但**键不同**，因此不能共用。RSB 那个按 sessionId 分桶（文件树 / 审查 /
 * 浏览器等都属于一个对话），这个按 workspaceKey 分桶（终端属于一台机器）。
 *
 * 一个工作区一组终端：
 *   - 切到同工作区的另一个对话 → 看到同一组（cache 命中，不重拉）；
 *   - 换工作区 → 另一组，互不可见；
 *   - 删掉某个对话 → 终端照旧在（表里没有指向 sessions 的外键）。
 *
 * 服务端才是条数的闸（每工作区 / 每账号），这里不做上限判断 —— 多存一行不额外
 * 占资源（PTY 在服务端），被回收的结果由退出帧的 reason 告诉用户。
 */

import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import type { AwbPublicSnapshot } from '../../../shared/awbProfile';

const log = createLogger('workspaceTerminal.store');

/** 一个工作区的终端列表 + 激活项。 */
export interface WorkspaceTerminalBucket {
  /** false = 尚未从 IPC 加载，调用方应渲染占位而不是「没有终端」。 */
  hydrated: boolean;
  tabs: WorkspaceTerminalTab[];
  activeTabId: string | null;
}

export interface WorkspaceTerminalTab {
  id: string;
  state: unknown;
  /**
   * 打开时刻（epoch ms）。页签下拉用它显示「刚刚 / N 分钟前」，让用户在页签条认不全
   * 的时候还能靠"哪个是刚开的"认出目标。乐观新增时先填本地当前时间，不回读落库值
   * —— 两者最多差一次 IPC 往返，而显示粒度是分钟。
   */
  createdAt: number;
}

type Listener = (workspaceKey: string) => void;

/** cache miss 时返回的稳定单例 —— useSyncExternalStore 用 Object.is 比 snapshot，
 *  每次返回新对象会无限重渲染。语义是「还没加载」，调用方据此渲染占位。 */
const EMPTY_BUCKET: WorkspaceTerminalBucket = { hydrated: false, tabs: [], activeTabId: null };

const cache = new Map<string, WorkspaceTerminalBucket>();
const inflight = new Map<string, Promise<void>>();
const listeners = new Set<Listener>();

function notify(workspaceKey: string): void {
  for (const listener of listeners) listener(workspaceKey);
}

function ipcApi() {
  return typeof window !== 'undefined'
    ? window.electronAPI?.localDb?.workspaceTerminalTabs
    : undefined;
}

function makeTerminalId(): string {
  return `wst_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function setBucket(
  workspaceKey: string,
  next: Partial<WorkspaceTerminalBucket>,
): WorkspaceTerminalBucket {
  const base: WorkspaceTerminalBucket =
    cache.get(workspaceKey) ?? { hydrated: true, tabs: [], activeTabId: null };
  const merged = { ...base, ...next };
  cache.set(workspaceKey, merged);
  notify(workspaceKey);
  return merged;
}

export function getBucket(workspaceKey: string | null | undefined): WorkspaceTerminalBucket {
  if (!workspaceKey) return EMPTY_BUCKET;
  return cache.get(workspaceKey) ?? EMPTY_BUCKET;
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function awbIdentityOf(snap: Pick<AwbPublicSnapshot, 'configured' | 'controlPlaneUrl' | 'operator'> | null | undefined): string {
  // 登出后身份为空字符串 —— 与任何"真身份"字符串都不同,视为一次变化。
  if (!snap?.configured) return '';
  return `${snap.controlPlaneUrl ?? ''}|${snap.operator ?? ''}`;
}

/** 当前登录身份的基线，renderer 启动时由 awb.get() 填上；填上之前收到的第一条
 *  awb:changed 只当基线。连接检测等不换身份的广播也走 onChanged，不能当成换号。 */
let lastAwbIdentity: string | undefined;

/**
 * 换 AWB 账号（同一桌面进程内登出再登入另一账号，登出后身份变空也算）时，
 * cache/inflight 里可能留着上一个账号的终端列表 —— 按 workspaceKey 分桶，不认
 * operator，B 打开跟 A 同名的工作区会直接命中 A 的缓存。清空后逐个原有 key
 * notify，让已挂载的 useSyncExternalStore 订阅方重新走 ensureHydrated。
 *
 * 不调 `_resetStore()`：它连 listeners 一起清，会让当前挂载的订阅方再也收不到
 * 后续通知。
 */
function handleAwbIdentityChanged(snap: AwbPublicSnapshot | null | undefined): void {
  const identity = awbIdentityOf(snap);
  if (lastAwbIdentity === undefined) {
    // 还没拿到基线（启动时的 awb.get() 未返回）：这条只当基线，不清缓存。
    lastAwbIdentity = identity;
    return;
  }
  if (identity === lastAwbIdentity) return;
  lastAwbIdentity = identity;
  const keys = Array.from(cache.keys());
  cache.clear();
  inflight.clear();
  for (const key of keys) notify(key);
  // 动态 import:这个 store 的单测跑在不带 DOM 的 node 环境,xtermPool 静态 import
  // 会带上 @xterm/xterm + CSS,只在真的发生身份变化时才需要付这个代价。
  void import('./lib/xtermPool')
    .then(({ disposeAllXterm }) => disposeAllXterm())
    .catch((err) => log.warn('dispose xterm pool on identity change failed', { err }));
}

/** 测试辅助：直接触发一次身份变化，不必真的搭一条 IPC。 */
export function __triggerAwbIdentityChangeForTesting(snap: AwbPublicSnapshot | null): void {
  handleAwbIdentityChanged(snap);
}

/** 测试辅助：把身份基线复位为「未观察到过」，隔离用例之间的状态。 */
export function __resetAwbIdentityForTesting(): void {
  lastAwbIdentity = undefined;
}

(function subscribeToAwbIdentityChanges(): void {
  const api = typeof window !== 'undefined' ? window.electronAPI?.awb : undefined;
  if (!api?.onChanged) return;
  api.onChanged((snap: unknown) => handleAwbIdentityChanged(snap as AwbPublicSnapshot));
  void api
    .get?.()
    .then((snap: AwbPublicSnapshot) => {
      if (lastAwbIdentity === undefined) lastAwbIdentity = awbIdentityOf(snap);
    })
    .catch(() => {});
})();

/** 首次访问某工作区时拉列表；命中 cache 即 noop。并发调用 dedupe。 */
export async function ensureHydrated(workspaceKey: string): Promise<void> {
  if (!workspaceKey) return;
  if (cache.get(workspaceKey)?.hydrated) return;
  const existing = inflight.get(workspaceKey);
  if (existing) return existing;
  const ipc = ipcApi();
  if (!ipc) {
    // preload 未就绪（测试 / SSR）：标记空 hydrated，避免调用方无限重试。
    setBucket(workspaceKey, { hydrated: true, tabs: [], activeTabId: null });
    return;
  }
  const promise = (async () => {
    try {
      const result = (await ipc.list({ workspaceKey })) as {
        tabs: Array<{ id: string; state: unknown; createdAt: number }>;
        activeTabId: string | null;
      };
      setBucket(workspaceKey, {
        hydrated: true,
        tabs: result.tabs.map((row) => ({
          id: row.id,
          state: row.state,
          createdAt: row.createdAt,
        })),
        activeTabId: result.activeTabId,
      });
    } catch (err) {
      // 拉不到就停在未 hydrated：下次挂载会重试，比把空列表当真相好。
      log.error('workspace terminal hydrate failed', { workspaceKey, err });
      throw err;
    } finally {
      inflight.delete(workspaceKey);
    }
  })();
  inflight.set(workspaceKey, promise);
  return promise;
}

/**
 * 新增一条终端。乐观插入 + IPC upsert，失败回滚。
 * `position` 取当前末尾；服务端才是条数上限的判据，这里不预判。
 */
export async function addTerminal(
  workspaceKey: string,
  initialState: unknown = null,
): Promise<WorkspaceTerminalTab> {
  const prev = getBucket(workspaceKey);
  const id = makeTerminalId();
  const tab: WorkspaceTerminalTab = { id, state: initialState, createdAt: Date.now() };
  setBucket(workspaceKey, { tabs: [...prev.tabs, tab], activeTabId: id });
  const ipc = ipcApi();
  if (!ipc) return tab;
  try {
    await ipc.upsert({
      id,
      workspaceKey,
      position: prev.tabs.length,
      state: initialState,
    });
    await ipc.setActive({ workspaceKey, id });
    return tab;
  } catch (err) {
    log.error('addTerminal failed; rolling back', { workspaceKey, id, err });
    setBucket(workspaceKey, { tabs: prev.tabs, activeTabId: prev.activeTabId });
    throw err;
  }
}

/** 关闭一条终端。乐观移除 + IPC close，失败回滚。 */
export async function closeTerminal(workspaceKey: string, tabId: string): Promise<void> {
  const prev = getBucket(workspaceKey);
  const idx = prev.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return;
  const nextTabs = prev.tabs.filter((t) => t.id !== tabId);
  const nextActiveId =
    prev.activeTabId === tabId ? (nextTabs[idx]?.id ?? nextTabs[idx - 1]?.id ?? null) : prev.activeTabId;
  setBucket(workspaceKey, { tabs: nextTabs, activeTabId: nextActiveId });
  const ipc = ipcApi();
  if (!ipc) return;
  try {
    await ipc.close({ id: tabId });
  } catch (err) {
    // 行本来就不在（并发关闭 / 已被清理）视作成功 —— 与 cache 已一致，不回滚。
    if (extractIpcError(err)?.code === 'NOT_FOUND') return;
    log.error('closeTerminal failed; rolling back', { workspaceKey, tabId, err });
    setBucket(workspaceKey, { tabs: prev.tabs, activeTabId: prev.activeTabId });
    throw err;
  }
  if (nextActiveId !== prev.activeTabId) {
    try {
      await ipc.setActive({ workspaceKey, id: nextActiveId });
    } catch (err) {
      // 删除已落库，绝不回滚。active 落库失败只留日志：下次点击会重新落。
      log.warn('closeTerminal: setActive after close failed', { workspaceKey, nextActiveId, err });
    }
  }
}

/** 切换激活终端。同 id noop；失败回滚。 */
export async function setActiveTerminal(
  workspaceKey: string,
  tabId: string | null,
): Promise<void> {
  const prev = getBucket(workspaceKey);
  if (tabId === prev.activeTabId) return;
  // 已从 bucket 移除的 id 不可激活（closeTerminal 与点击并发时）。
  if (tabId !== null && !prev.tabs.some((t) => t.id === tabId)) return;
  setBucket(workspaceKey, { activeTabId: tabId });
  const ipc = ipcApi();
  if (!ipc) return;
  try {
    await ipc.setActive({ workspaceKey, id: tabId });
  } catch (err) {
    log.error('setActiveTerminal failed; rolling back', { workspaceKey, tabId, err });
    setBucket(workspaceKey, { activeTabId: prev.activeTabId });
    throw err;
  }
}

/** 改写某条终端的 state（title / shellId / exited 等）。乐观更新 + IPC 写。 */
export function patchTerminalState(
  workspaceKey: string,
  tabId: string,
  patch: (current: unknown) => unknown,
): void {
  const prev = getBucket(workspaceKey);
  const idx = prev.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return;
  const nextTabs = [...prev.tabs];
  const nextState = patch(prev.tabs[idx].state);
  nextTabs[idx] = { ...prev.tabs[idx], state: nextState };
  setBucket(workspaceKey, { tabs: nextTabs });
  const ipc = ipcApi();
  if (!ipc) return;
  void ipc
    .upsert({ id: tabId, workspaceKey, position: idx, state: nextState })
    .catch((err) => log.warn('patchTerminalState write failed', { workspaceKey, tabId, err }));
}

/**
 * 重排。orderedIds 必须是当前全部 id 的一种排列，否则放弃（不写坏顺序）。
 */
export async function reorderTerminals(
  workspaceKey: string,
  orderedIds: string[],
): Promise<void> {
  const prev = getBucket(workspaceKey);
  if (orderedIds.length !== prev.tabs.length) return;
  const byId = new Map(prev.tabs.map((t) => [t.id, t]));
  const nextTabs: WorkspaceTerminalTab[] = [];
  for (const id of orderedIds) {
    const tab = byId.get(id);
    if (!tab) return;
    nextTabs.push(tab);
  }
  setBucket(workspaceKey, { tabs: nextTabs });
  const ipc = ipcApi();
  if (!ipc) return;
  try {
    await ipc.reorder({ workspaceKey, orderedIds });
  } catch (err) {
    log.error('reorderTerminals failed; rolling back', { workspaceKey, err });
    setBucket(workspaceKey, { tabs: prev.tabs });
    throw err;
  }
}

/** 测试用：只清 cache/inflight/listeners，不动 lastAwbIdentity 基线。 */
export function _resetStore(): void {
  cache.clear();
  inflight.clear();
  listeners.clear();
}

/** 测试辅助：直接注入一个已 hydrated 的桶。 */
export function __setBucketForTesting(
  workspaceKey: string,
  bucket: Partial<WorkspaceTerminalBucket>,
): void {
  setBucket(workspaceKey, bucket);
}
