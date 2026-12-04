/**
 * useKnownAwbProjects — every project the user has, independent of whether it
 * currently holds any conversations.
 *
 * The sidebar derives projects from sessions, which means archiving or
 * deleting the last conversation makes a project disappear — and with it the
 * only way to start a new conversation there. Projects should only go away
 * when the user deletes them, so the sidebar needs a list that outlives their
 * sessions:
 *
 *   AWB workspaces  → `workspace_list` on the Server
 *   SSH directories → the `projects` list on each configured host
 *
 * 取数纪律（模块级 store,所有消费方共享）：
 *
 *   - TTL 内复用缓存,remount 零 RPC;过期后下一个挂载触发一轮重拉。
 *   - inflight singleflight:同一时刻至多一组 workspace+ssh 请求,双 consumer
 *     同帧挂载也只发两次 RPC。
 *   - 数据变化走显式入口:`refreshKnownAwbProjects()` 是唯一的"现在就重拉"门
 *     (项目增删、导入完成、设置页变更),`awb:changed` 广播(login/logout/
 *     workspace 增删)同走这条门。挂载本身永不绕过 TTL。
 */

import { useSyncExternalStore } from 'react';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

import { createLogger } from '@/lib/logger';
import { sshProjectDisplayName, sshScratchWorkspaceName } from '../../shared/awbProfile';

const log = createLogger('useKnownAwbProjects');

export interface KnownAwbProject {
  /** Session workingDir and file-tree root: `awb://<name>` or `ssh://<host><dir>`. */
  workingDir: string;
  /** Sidebar row label. */
  name: string;
  /** `user@hostname` for SSH projects; null for AWB workspaces. */
  hostLabel: string | null;
  /** Configured host id, for SSH projects. */
  host: string | null;
}

/**
 * The fallback workspace every ensure-path points at. It is plumbing rather
 * than a project the user chose, and the project picker already hides it.
 */
const FALLBACK_WORKSPACE = 'default';

/** 缓存有效期:挂载在这个窗口内只复用缓存,不重发 RPC。 */
export const KNOWN_AWB_PROJECTS_TTL_MS = 60_000;

let cache: KnownAwbProject[] = [];
let cacheUpdatedAt = 0;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();
let hookSubscriberCount = 0;
let awbChangeUnsubscribe: (() => void) | null = null;
let importProgressUnsubscribe: (() => void) | null = null;

function notify(): void {
  for (const fn of listeners) fn();
}

function unwrap(res: unknown): unknown {
  return (res as { result?: unknown } | null)?.result ?? res;
}

function parseSshProjects(result: unknown): KnownAwbProject[] {
  const hosts = (result as { hosts?: unknown } | null)?.hosts;
  if (!Array.isArray(hosts)) return [];
  const rows: KnownAwbProject[] = [];
  for (const raw of hosts) {
    const host = String((raw as { id?: unknown })?.id ?? '').trim();
    if (!host) continue;
    const user = String((raw as { user?: unknown })?.user ?? '').trim();
    const hostname = String((raw as { host?: unknown })?.host ?? '').trim();
    const projects = (raw as { projects?: unknown })?.projects;
    if (!Array.isArray(projects)) continue;
    for (const p of projects) {
      const dir = String((p as { dir?: unknown })?.dir ?? '').trim();
      if (!dir.startsWith('/')) continue;
      rows.push({
        workingDir: `ssh://${host}${dir.replace(/\/+$/, '') || '/'}`,
        name: sshProjectDisplayName(String((p as { name?: unknown })?.name ?? ''), dir),
        hostLabel: user && hostname ? `${user}@${hostname}` : host,
        host,
      });
    }
  }
  return rows;
}

/**
 * `ssh://host/dir` 项目的 Claude 跑在 Server 为它建的 scratch 工作区里,那个工作区
 * 会出现在 `workspace_list` 里 —— 但它是管道,不是用户建的项目。按 SSH 项目反推出
 * 精确名字来排除,而不是按 `ssh-` 前缀,免得误伤用户自己起名叫 `ssh-xxx` 的工作区。
 */
export function sshScratchWorkspaceNames(sshHostListResult: unknown): Set<string> {
  return new Set(
    parseSshProjects(unwrap(sshHostListResult)).map((p) => sshScratchWorkspaceName(p.workingDir)),
  );
}

function parseWorkspaces(result: unknown, hidden: ReadonlySet<string>): KnownAwbProject[] {
  const workspaces = (result as { workspaces?: unknown } | null)?.workspaces;
  if (!Array.isArray(workspaces)) return [];
  const rows: KnownAwbProject[] = [];
  for (const raw of workspaces) {
    const name = String((raw as { name?: unknown })?.name ?? '').trim();
    if (!name || name === FALLBACK_WORKSPACE || hidden.has(name)) continue;
    rows.push({ workingDir: `awb://${name}`, name, hostLabel: null, host: null });
  }
  return rows;
}

/**
 * 每次真正发起的 fetch 都占一个新世代;写缓存前核对世代号,乱序落地的旧请求
 * 发现自己已经被更晚发起的一轮取代,直接丢弃结果——不然一个「改动落地前就
 * 发出、这时才姗姗来迟」的旧请求会用过期数据把刚刷新的缓存覆盖回去。
 */
let fetchGeneration = 0;

/**
 * 上一次成功拿到的两份原始结果。某个 RPC 这一轮失败（Server 重启、网络抖动）时沿用它，
 * 不然一次抖动就会让还没有会话的项目从侧栏消失，直到下次有人触发重拉。
 * 只有「没登录」才清空：登出、换账号后不能再显示上一个账号的项目。
 */
let lastWorkspaces: unknown = null;
let lastHosts: unknown = null;

const NOT_SIGNED_IN = 'AWB session not configured';

function rpcOrLast(method: 'workspace_list' | 'ssh_host_list', last: unknown): Promise<unknown> {
  return window.electronAPI.awb.rpc(method).catch((err: unknown) => {
    log.debug(`${method} failed`, { error: String(err) });
    return String(err).includes(NOT_SIGNED_IN) ? null : last;
  });
}

async function fetchOnce(): Promise<void> {
  const gen = ++fetchGeneration;
  const owner = getDataOwnerGeneration();
  const [workspaces, hosts] = await Promise.all([
    rpcOrLast('workspace_list', lastWorkspaces),
    rpcOrLast('ssh_host_list', lastHosts),
  ]);
  if (gen !== fetchGeneration || !isDataOwnerGenerationCurrent(owner)) return;
  lastWorkspaces = workspaces;
  lastHosts = hosts;
  cache = [
    ...parseWorkspaces(unwrap(workspaces), sshScratchWorkspaceNames(hosts)),
    ...parseSshProjects(unwrap(hosts)),
  ];
  cacheUpdatedAt = Date.now();
  notify();
}

/** 发起一轮新 fetch 并记为当前 inflight(不管之前是否已有别的在跑)。 */
function startFetch(): Promise<void> {
  const p = fetchOnce()
    .catch((err: unknown) => {
      log.debug('known projects refresh failed', { error: String(err) });
    })
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

/** 被动刷新(mount 触发的 TTL 检查):有正在跑的就复用,避免同一轮挂载重复发请求。 */
function refetchShared(): Promise<void> {
  return inflight ?? startFetch();
}

function ensureFresh(): Promise<void> {
  if (inflight) return inflight;
  if (cacheUpdatedAt > 0 && Date.now() - cacheUpdatedAt < KNOWN_AWB_PROJECTS_TTL_MS) {
    return Promise.resolve();
  }
  return refetchShared();
}

/**
 * 显式 invalidate:绕过 TTL 立即重拉一轮。项目增删、导入完成、登录登出这类
 * 「我们刚知道 Server 变了」的入口走这里。
 *
 * 不能像 ensureFresh 那样复用已有的 inflight:调用这里时可能已经有一个由
 * 别的挂载点(其它消费方 mount 时的 ensureFresh)在改动落地**之前**发起的
 * fetch 正跑着,那一轮请求里还看不到刚做的改动——直接 join 它会让调用方
 * 拿到一份仍然缺新项目的缓存,且此后没有计时器兜底重拉,只能等下一次自然
 * 挂载才会再试(SSH 项目新建到出现在侧栏因此可能卡到几分钟)。这里总是
 * 强开一轮新请求,和旧的并行跑;哪个先落地不重要,fetchOnce 的世代号保证
 * 旧请求即便后到也不会用过期数据覆盖新数据。
 */
export function refreshKnownAwbProjects(): Promise<void> {
  if (!window.electronAPI?.awb?.rpc) return Promise.resolve();
  return startFetch();
}

function subscribeToAwbWorkspaceChanges(): void {
  if (awbChangeUnsubscribe) return;
  const api = window.electronAPI?.awb;
  if (!api?.onChanged) return;
  // workspace_delete / login / logout already broadcast this; one module-level
  // listener is enough even though the sidebar mounts several grouping hooks.
  awbChangeUnsubscribe = api.onChanged(() => {
    void refreshKnownAwbProjects();
  });
}

function unsubscribeFromAwbWorkspaceChanges(): void {
  awbChangeUnsubscribe?.();
  awbChangeUnsubscribe = null;
}

/**
 * 导入本机文件夹落成新工作区后不会走 awb:changed(那条只覆盖 workspace_delete /
 * login / logout),这里单独订阅 import 的 done 事件,让新工作区立即出现在
 * 所有消费方(项目选择器、侧栏分组)而不必等 60s TTL。
 */
function subscribeToImportProgress(): void {
  if (importProgressUnsubscribe) return;
  const api = window.electronAPI?.awb;
  if (!api?.onImportLocalFolderProgress) return;
  importProgressUnsubscribe = api.onImportLocalFolderProgress((payload) => {
    if (payload.phase === 'done') void refreshKnownAwbProjects();
  });
}

function unsubscribeFromImportProgress(): void {
  importProgressUnsubscribe?.();
  importProgressUnsubscribe = null;
}

export function resetKnownAwbProjects(): void {
  fetchGeneration += 1;
  cache = [];
  cacheUpdatedAt = 0;
  inflight = null;
  lastWorkspaces = null;
  lastHosts = null;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  hookSubscriberCount += 1;
  if (hookSubscriberCount === 1) {
    subscribeToAwbWorkspaceChanges();
    subscribeToImportProgress();
  }
  void ensureFresh();
  return () => {
    listeners.delete(listener);
    hookSubscriberCount -= 1;
    if (hookSubscriberCount === 0) {
      unsubscribeFromAwbWorkspaceChanges();
      unsubscribeFromImportProgress();
    }
  };
}

const getSnapshot = (): KnownAwbProject[] => cache;

export function useKnownAwbProjects(): KnownAwbProject[] {
  return useSyncExternalStore(subscribe, getSnapshot);
}

export { parseSshProjectWorkingDir } from '../../shared/awbProfile';
