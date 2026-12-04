/**
 * useAwbRemoteCatalog — Kwork Server 的模型/能力目录（AWB 会话专用）。
 *
 * 目录唯一来源是 Server 的 `agent_capabilities({ agent })`。旧实现失败时回落
 * `model_list` 拼第二份目录,但两条链路常年漂移(模型清单、权限档各说各话),
 * 现在按冻结决策直接删掉双来源:capabilities 够不着就是「目录不可用」,给出
 * 空目录 + error 让用户重试,不再拿旧链路顶上。
 *
 * 缓存按 (agent, 凭证身份) 分 key —— Claude 与 Codex 的模型目录、权限档、
 * effort 档完全不同,共用会把一个引擎的目录污染成另一个的(实际发生过);
 * 换账号 / 换节点后同一 agent 的目录也属于另一个 Server,必须作废。
 * 凭证身份取自 `awb:changed` 广播的 AwbPublicSnapshot(operator + nodeId,
 * 与 main 侧 awbCacheEndpointId 同一口径);模块级监听只挂一份。
 *
 * 取数纪律:TTL 内 remount 零 RPC;过期后 inflight singleflight,多 consumer
 * 共享一轮拉取。长挂载时由目录变更和重新连接触发重取，短暂失败有限重试。
 */

import { useCallback, useEffect, useState } from 'react';

import {
  fallbackAwbRemoteCatalog,
  parseAwbRemoteCatalog,
  toAwbCatalogAgent,
  type AwbCatalogAgent,
  type AwbRemoteCatalog,
} from '../../shared/awbRemoteCatalog';
import { isAwbRemoteHostId } from '../../shared/awbProfile';
import { isAwbProductModeEnabled } from '../../shared/awbProductMode';
import { createLogger } from '@/lib/logger';
import { subscribeTeamEvents } from '@/features/team/events';

const log = createLogger('useAwbRemoteCatalog');

const CACHE_TTL_MS = 60_000;
/** 读取失败时的空目录兜底只挂这么久就重拉:它说明的是「这次没读到」,不是目录现状。 */
const ERROR_RETRY_MS = 5_000;
/** 调用方不指定 agent 时的回落值,与历史上写死的 'claude-code' 保持一致。 */
const DEFAULT_AGENT: AwbCatalogAgent = 'claude-code';

export type AwbCatalogEvent =
  | { status: 'loading' }
  | { status: 'ready'; catalog: AwbRemoteCatalog }
  | { status: 'error'; error: string; catalog: AwbRemoteCatalog };

/** 缓存条目的凭证身份:与 main 的 awbCacheEndpointId(operator+node)同一口径。 */
interface CatalogIdentity {
  operator: string | null;
  nodeId: string | null;
}

interface CatalogCacheEntry {
  cache: AwbRemoteCatalog | null;
  cacheUpdatedAt: number;
  /** 这份缓存多久后过期:正常目录 CACHE_TTL_MS,读取失败的兜底 ERROR_RETRY_MS。 */
  cacheTtlMs: number;
  inflight: Promise<AwbRemoteCatalog> | null;
  /** 有订阅者时，短暂失败由这一份定时器重试。 */
  refreshTimer: ReturnType<typeof setTimeout> | null;
  retries: number;
  unsubscribeChanges?: () => void;
  gen: number;
  /** 最近一次拉取失败的原因；缓存里存的是兜底目录时靠它如实告诉用户读取失败。 */
  lastError: string | null;
  listeners: Set<(event: AwbCatalogEvent) => void>;
}

function sameIdentity(a: CatalogIdentity, b: CatalogIdentity): boolean {
  return (a.operator ?? null) === (b.operator ?? null) && (a.nodeId ?? null) === (b.nodeId ?? null);
}

/** 每个 (agent, 凭证身份) 一份独立缓存条目,惰性创建。 */
const entries = new Map<string, CatalogCacheEntry>();

function entryKey(agent: AwbCatalogAgent, identity: CatalogIdentity): string {
  return `${agent}@@${identity.operator ?? ''}@@${identity.nodeId ?? ''}`;
}

function currentIdentity(): CatalogIdentity {
  // 模块闭包里的最新广播快照;初始 null 表示「尚无任何身份信息」,登录前与
  // 登录后必然不同,天然完成第一轮隔离。
  return moduleIdentity;
}

let moduleIdentity: CatalogIdentity = { operator: null, nodeId: null };

function entryFor(agent: AwbCatalogAgent, identity: CatalogIdentity): CatalogCacheEntry {
  const key = entryKey(agent, identity);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      cache: null,
      cacheUpdatedAt: 0,
      cacheTtlMs: CACHE_TTL_MS,
      inflight: null,
      refreshTimer: null,
      retries: 0,
      gen: 0,
      lastError: null,
      listeners: new Set(),
    };
    entries.set(key, entry);
  }
  return entry;
}

function clearRefreshTimer(entry: CatalogCacheEntry): void {
  if (entry.refreshTimer) {
    clearTimeout(entry.refreshTimer);
    entry.refreshTimer = null;
  }
}

function scheduleRefresh(agent: AwbCatalogAgent, entry: CatalogCacheEntry): void {
  clearRefreshTimer(entry);
  if (!entry.cacheUpdatedAt || !entry.lastError || entry.retries >= 3 || entry.listeners.size === 0) return;
  const delay = Math.max(0, entry.cacheUpdatedAt + entry.cacheTtlMs - Date.now());
  entry.refreshTimer = setTimeout(() => {
    entry.refreshTimer = null;
    entry.retries += 1;
    void fetchCatalog(agent, entry).finally(() => scheduleRefresh(agent, entry));
  }, delay);
}

function notify(entry: CatalogCacheEntry, event: AwbCatalogEvent): void {
  for (const l of entry.listeners) l(event);
}

async function fetchCatalog(
  agent: AwbCatalogAgent,
  entry: CatalogCacheEntry,
): Promise<AwbRemoteCatalog> {
  if (entry.cache && Date.now() - entry.cacheUpdatedAt < entry.cacheTtlMs) return entry.cache;
  if (entry.inflight) return entry.inflight;
  const startGen = entry.gen;
  const api = window.electronAPI?.awb;
  if (!api?.rpc) {
    const fb = fallbackAwbRemoteCatalog(agent);
    entry.cache = fb;
    entry.cacheUpdatedAt = Date.now();
    return fb;
  }
  const hadCache = entry.cache != null;
  const p = (async () => {
    try {
      // agent_capabilities 是目录唯一来源;失败即目录不可用,不再回落 model_list。
      const caps = await api.rpc('agent_capabilities', { agent });
      const result = (caps as { result?: unknown })?.result ?? caps;
      const catalog = parseAwbRemoteCatalog(result, agent);
      if (startGen === entry.gen) {
        entry.cache = catalog;
        entry.cacheUpdatedAt = Date.now();
        entry.cacheTtlMs = CACHE_TTL_MS;
        entry.inflight = null;
        entry.lastError = null;
        entry.retries = 0;
        notify(entry, { status: 'ready', catalog });
      }
      return catalog;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.warn('AWB catalog fetch failed, using fallback', { err: msg, agent });
      const catalog = fallbackAwbRemoteCatalog(agent);
      if (startGen === entry.gen) {
        entry.cache = catalog;
        entry.cacheUpdatedAt = Date.now();
        entry.cacheTtlMs = ERROR_RETRY_MS;
        entry.inflight = null;
        entry.lastError = msg;
        notify(entry, { status: 'error', error: msg, catalog });
      }
      return catalog;
    }
  })();
  entry.inflight = p;
  if (!hadCache) notify(entry, { status: 'loading' });
  return p;
}

/**
 * 广播监听在模块 import 时挂一份:身份(operator+nodeId)变了,作废全部旧条目并
 * 通知挂载中的 UI 重挂到新身份的缓存上;workspace 之类的其它广播不动目录缓存。
 * 挂在 import 时而不是首个挂载者身上,登录先于任何目录消费发生时身份也能收到。
 *
 * 若 import 那一刻 preload 还没把 awb 桥暴露出来,这里不能就此放弃:留一个
 * 未绑定标记,由首个挂载者再试一次,否则身份永远停在 null,跨账号隔离静默失效。
 */
let identityListenerBound = false;
function ensureIdentityListener(): boolean {
  if (identityListenerBound) return true;
  const api = window.electronAPI?.awb;
  if (!api?.onChanged) return false;
  identityListenerBound = true;
  api.onChanged((snap) => {
    const next = snap as Partial<CatalogIdentity> | null;
    const candidate: CatalogIdentity = {
      operator: typeof next?.operator === 'string' ? next.operator : null,
      nodeId: typeof next?.nodeId === 'string' ? next.nodeId : null,
    };
    if (sameIdentity(candidate, moduleIdentity)) return;
    moduleIdentity = candidate;
    for (const entry of [...entries.values()]) {
      entry.gen += 1;
      entry.cache = null;
      entry.cacheUpdatedAt = 0;
      entry.inflight = null;
      entry.lastError = null;
      entry.retries = 0;
      clearRefreshTimer(entry);
      notify(entry, { status: 'loading' });
    }
  });
  return true;
}
ensureIdentityListener();

/** 测试与「读取失败 → 刷新」入口:丢掉当前身份条目的缓存。 */
export function evictAwbRemoteCatalog(agent?: AwbCatalogAgent | null): void {
  const identity = currentIdentity();
  const targets = agent
    ? [entries.get(entryKey(agent, identity))].filter((e): e is CatalogCacheEntry => !!e)
    : [...entries.values()];
  for (const entry of targets) {
    entry.gen += 1;
    entry.cache = null;
    entry.cacheUpdatedAt = 0;
    entry.inflight = null;
    entry.lastError = null;
    entry.retries = 0;
    clearRefreshTimer(entry);
  }
}

export function prefetchAwbRemoteCatalog(agent: AwbCatalogAgent = DEFAULT_AGENT): void {
  const entry = entryFor(agent, currentIdentity());
  void fetchCatalog(agent, entry).catch(() => {
    /* notified */
  });
}

export interface UseAwbRemoteCatalogResult {
  /** True when remoteHostId is AWB and catalog should drive selectors. */
  active: boolean;
  providers: AwbRemoteCatalog['providers'];
  capabilities: AwbRemoteCatalog['capabilities'] | null;
  /** 新会话起点模型;目录为空时 null。 */
  startModel: string | null;
  loading: boolean;
  error: string | null;
  source: string | null;
  authMode: string | null;
  /** 丢掉缓存重新拉一次目录，供「读取失败 → 刷新」这类入口调用。 */
  refetch: () => void;
}

export function useAwbRemoteCatalog(
  remoteHostId?: string | null,
  /** 目标引擎;不传回落 'claude-code'(历史默认值)。Server 供不出目录的引擎(pi)一律 inactive。 */
  agent?: string | null,
): UseAwbRemoteCatalogResult {
  // 不传 = 沿用历史默认;传了但 Server 供不出(pi) = 这条链路对该会话不适用,
  // 而不是拿 Claude 的目录顶上。
  const serverAgent = agent == null ? DEFAULT_AGENT : toAwbCatalogAgent(agent);
  const resolvedAgent: AwbCatalogAgent = serverAgent ?? DEFAULT_AGENT;
  const active =
    serverAgent !== null &&
    (remoteHostId === undefined ? isAwbProductModeEnabled() : isAwbRemoteHostId(remoteHostId));
  const identity = currentIdentity();
  const entryKeyStr = entryKey(resolvedAgent, identity);
  const [entryVersion, setEntryVersion] = useState(0);
  const [catalog, setCatalog] = useState<AwbRemoteCatalog | null>(() =>
    active ? (entries.get(entryKeyStr)?.cache ?? null) : null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(() =>
    active ? (entries.get(entryKeyStr)?.lastError ?? null) : null,
  );

  useEffect(() => {
    // import 期若 preload 桥还没就绪,ensureIdentityListener 会返回 false;
    // 首个挂载者在这里补挂一次,否则身份永远停在 null、跨账号隔离失效。
    ensureIdentityListener();
    if (!active) {
      setCatalog(null);
      setLoading(false);
      setError(null);
      return undefined;
    }
    const entry = entryFor(resolvedAgent, identity);
    const onEvent = (event: AwbCatalogEvent): void => {
      if (event.status === 'loading') {
        setLoading(true);
        return;
      }
      if (event.status === 'error') {
        setCatalog(event.catalog);
        setLoading(false);
        setError(event.error);
        return;
      }
      setCatalog(event.catalog);
      setLoading(false);
      setError(null);
    };
    entry.listeners.add(onEvent);
    const team = window.electronAPI?.team;
    if (entry.listeners.size === 1 && typeof team?.onEvent === 'function' && typeof team?.startEvents === 'function') {
      entry.unsubscribeChanges = subscribeTeamEvents(event => {
        if (entryKey(resolvedAgent, currentIdentity()) !== entryKeyStr) return;
        if (event.type === 'model_catalog:changed' || (event.type === 'connection' && event.state === 'open')) {
          evictAwbRemoteCatalog(resolvedAgent);
          void fetchCatalog(resolvedAgent, entry).finally(() => scheduleRefresh(resolvedAgent, entry));
        }
      });
    }
    if (entry.cache) {
      setCatalog(entry.cache);
      setLoading(false);
      setError(entry.lastError);
      if (Date.now() - entry.cacheUpdatedAt >= entry.cacheTtlMs) {
        void fetchCatalog(resolvedAgent, entry).finally(() => scheduleRefresh(resolvedAgent, entry));
      } else scheduleRefresh(resolvedAgent, entry);
    } else {
      setLoading(true);
      void fetchCatalog(resolvedAgent, entry).then(() => {
        scheduleRefresh(resolvedAgent, entry);
      });
    }
    return () => {
      entry.listeners.delete(onEvent);
      if (entry.listeners.size === 0) {
        clearRefreshTimer(entry);
        entry.unsubscribeChanges?.();
        entry.unsubscribeChanges = undefined;
      }
    };
  }, [active, resolvedAgent, entryKeyStr, entryVersion]);

  const refetch = useCallback(() => {
    if (!active) return;
    evictAwbRemoteCatalog(resolvedAgent);
    setEntryVersion((n) => n + 1);
  }, [active, resolvedAgent]);

  return {
    active,
    providers: catalog?.providers ?? [],
    capabilities: catalog?.capabilities ?? null,
    startModel: catalog?.startModel ?? null,
    loading,
    error,
    source: catalog?.source ?? null,
    authMode: catalog?.authMode ?? null,
    refetch,
  };
}
