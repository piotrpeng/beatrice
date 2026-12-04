/**
 * useAwbClaudeSubscriptionUsage — 节点共享 Claude 订阅余量。
 *
 * 桌面不持有订阅票；节点 RPC `claude_subscription_usage` 代查
 * GET /api/oauth/usage，返回额度窗口和套餐显示信息。网关模式 reason=gateway。
 *
 * 轮询纪律（模块级共享 store）:
 *   - 订阅余量是节点级事实,所有 chip 实例看同一份:快照、inflight、3 分钟
 *     共享 timer 都在模块层,双实例挂载只发一次 RPC、只跑一份 timer。
 *   - refcount:最后一个实例卸载就停 timer,不留后台轮询。
 *   - visibility:页面隐藏时轮询没有观众,停掉;回到 visible 且数据已超过
 *     轮询窗口时立刻补一次,并把共享 timer 拉回正常节奏。
 *   - 留住上一份:节点没查到(上游 429、网络错、RPC 抛错)时继续显示上一份订阅窗口,
 *     悬浮卡按快照 updatedAt 提示数据已过几分钟;只有节点明确说没有订阅
 *     (NO_SUBSCRIPTION_REASONS)才清掉。
 */

import { useCallback, useEffect, useState } from 'react';

import { getAwbUsageGeneration, watchAwbUsageIdentity } from './awbUsageIdentity';

import type {
  ClaudeExtraUsageSnapshot,
  ClaudeScopedUsageWindow,
  ClaudeSubscriptionUsageSnapshot,
  ClaudeUsageWindow,
} from '../../shared/claudeSubscriptionUsage';

export type AwbClaudeSubscriptionUsageState = {
  snapshot: ClaudeSubscriptionUsageSnapshot | null;
  available: boolean;
  reason: string | null;
  status: 'idle' | 'ready' | 'error';
  refresh: (force?: boolean) => void;
};

const POLL_MS = 180_000;

/** 节点明确说没有可显示的订阅窗口;其余原因(rate_limited、error、http_5xx…)都是一时查不到。 */
const NO_SUBSCRIPTION_REASONS = new Set([
  'gateway',
  'unconfigured',
  'missing_credentials',
  'unauthorized',
  'empty',
]);

function finiteNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseWindow(v: unknown): ClaudeUsageWindow | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const rec = v as Record<string, unknown>;
  const utilization = finiteNumber(rec.utilization);
  if (utilization === null) return null;
  const resetsAt = finiteNumber(rec.resetsAt);
  const severity = typeof rec.severity === 'string' ? rec.severity : null;
  return {
    utilization,
    resetsAt: resetsAt === null ? null : Math.floor(resetsAt),
    severity,
  };
}

function parseExtraUsage(v: unknown): ClaudeExtraUsageSnapshot | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const rec = v as Record<string, unknown>;
  const isEnabled = rec.isEnabled === true;
  const utilization = finiteNumber(rec.utilization);
  const usedCredits = finiteNumber(rec.usedCredits);
  const monthlyLimit = finiteNumber(rec.monthlyLimit);
  if (!isEnabled && utilization === null && usedCredits === null) return null;
  return {
    isEnabled,
    utilization,
    usedCredits,
    monthlyLimit,
  };
}

export function parseAwbClaudeSubscriptionUsage(raw: unknown): {
  snapshot: ClaudeSubscriptionUsageSnapshot | null;
  available: boolean;
  reason: string | null;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { snapshot: null, available: false, reason: 'error' };
  }
  const rec = raw as Record<string, unknown>;
  const available = rec.available === true;
  const reason = typeof rec.reason === 'string' ? rec.reason : null;
  if (!available) {
    return { snapshot: null, available: false, reason };
  }
  const fiveHour = parseWindow(rec.fiveHour);
  const sevenDay = parseWindow(rec.sevenDay);
  const scoped: ClaudeScopedUsageWindow[] = Array.isArray(rec.scoped)
    ? rec.scoped.flatMap((item) => {
        const window = parseWindow(item);
        if (!window || !item || typeof item !== 'object' || Array.isArray(item)) return [];
        const displayName = (item as { modelDisplayName?: unknown }).modelDisplayName;
        if (typeof displayName !== 'string' || !displayName.trim()) return [];
        const modelId = (item as { modelId?: unknown }).modelId;
        return [
          {
            ...window,
            modelDisplayName: displayName.trim(),
            modelId: typeof modelId === 'string' ? modelId : null,
          },
        ];
      })
    : [];
  const extraUsage = parseExtraUsage(rec.extraUsage);
  const hasExtraReading = extraUsage?.isEnabled === true &&
    (extraUsage.usedCredits != null || extraUsage.utilization != null);
  if (!fiveHour && !sevenDay && scoped.length === 0 && !hasExtraReading) {
    return { snapshot: null, available: false, reason: reason ?? 'empty' };
  }
  const updatedAt = finiteNumber(rec.updatedAt);
  return {
    available: true,
    reason: null,
    snapshot: {
      fiveHour,
      sevenDay,
      scoped,
      extraUsage,
      subscriptionType: typeof rec.subscriptionType === 'string' ? rec.subscriptionType : null,
      planDisplayName: typeof rec.planDisplayName === 'string' ? rec.planDisplayName : null,
      planTier: typeof rec.planTier === 'string' ? rec.planTier : null,
      source: typeof rec.source === 'string' ? rec.source : 'oauth-endpoint',
      updatedAt,
    },
  };
}

/** 模块级共享 store:节点级事实,所有实例看同一份。 */
interface SharedState {
  snapshot: ClaudeSubscriptionUsageSnapshot | null;
  available: boolean;
  reason: string | null;
  status: 'idle' | 'ready' | 'error';
}

const shared: SharedState = { snapshot: null, available: false, reason: null, status: 'idle' };
const listeners = new Set<() => void>();
let refCount = 0;
let inflight: Promise<void> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let lastFetchedAt = 0;
/** 强制下一轮带 {force:true}(用户主动 refresh)。 */
let forceNext = false;
/** hidden 期间的补偿请求排到 visible 时执行。 */
let pendingFetchOnVisible = false;

function notify(): void {
  for (const l of [...listeners]) l();
}

function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

async function fetchOnce(): Promise<void> {
  if (inflight) return inflight;
  const generation = getAwbUsageGeneration();
  const force = forceNext;
  forceNext = false;
  const p = (async () => {
    try {
      const api = window.electronAPI?.awb;
      if (!api?.rpc) {
        throw new Error('Cannot connect to the Kwork service');
      }
      const snap = await api.get();
      if (generation !== getAwbUsageGeneration()) return;
      if (!snap?.configured) {
        shared.snapshot = null;
        shared.available = false;
        shared.reason = 'unconfigured';
        shared.status = 'idle';
        notify();
        return;
      }
      const res = await api.rpc('claude_subscription_usage', force ? { force: true } : {});
      if (generation !== getAwbUsageGeneration()) return;
      const raw = (res as { result?: unknown })?.result ?? res;
      const parsed = parseAwbClaudeSubscriptionUsage(raw);
      if (!parsed.reason || NO_SUBSCRIPTION_REASONS.has(parsed.reason) || !shared.snapshot) {
        shared.snapshot = parsed.snapshot;
        shared.available = parsed.available;
      }
      shared.reason = parsed.reason;
      shared.status = 'ready';
      lastFetchedAt = Date.now();
      notify();
    } catch (e) {
      if (generation !== getAwbUsageGeneration()) return;
      shared.reason = e instanceof Error ? e.message : 'error';
      shared.status = 'error';
      if (!shared.snapshot) shared.available = false;
      notify();
    }
  })().finally(() => {
    if (inflight === p) inflight = null;
  });
  inflight = p;
  return p;
}

let identityListenerBound = false;
function ensureIdentityListener(): void {
  if (identityListenerBound) return;
  identityListenerBound = true;
  watchAwbUsageIdentity(() => {
    shared.snapshot = null;
    shared.available = false;
    shared.reason = null;
    shared.status = 'idle';
    inflight = null;
    lastFetchedAt = 0;
    forceNext = false;
    pendingFetchOnVisible = false;
    notify();
    ensureStarted();
  });
}

/** 需要新数据吗:从未拉过、已被强制、或已超过轮询窗口。 */
function needsFetch(): boolean {
  if (forceNext) return true;
  return lastFetchedAt === 0 || Date.now() - lastFetchedAt >= POLL_MS;
}

function startPollTimer(): void {
  if (pollTimer || refCount === 0) return;
  // timer 常驻(refCount > 0 期间),hidden 时回调里跳过 —— 这样 visible 后恢复的
  // 仍是同一份节奏,不会因反复 stop/start 打乱相位。
  pollTimer = setInterval(() => {
    if (!isDocumentVisible()) return;
    void fetchOnce();
  }, POLL_MS);
}

function stopPollTimer(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function ensureStarted(): void {
  if (refCount === 0) return;
  if (isDocumentVisible()) {
    if (needsFetch()) void fetchOnce();
  } else if (needsFetch()) {
    // hidden 时挂载(罕见):数据过期就登记补偿,等 visible 再拉。
    pendingFetchOnVisible = true;
  }
  startPollTimer();
}

/** visibilitychange 只挂一份:hidden 停轮询(回调跳过),visible 过期立即补一次。 */
let visibilityListenerBound = false;
function ensureVisibilityListener(): void {
  if (visibilityListenerBound) return;
  visibilityListenerBound = true;
  document.addEventListener('visibilitychange', () => {
    if (refCount === 0) return;
    if (document.visibilityState === 'hidden') return;
    if (pendingFetchOnVisible || needsFetch()) {
      pendingFetchOnVisible = false;
      void fetchOnce();
    }
  });
}

export function useAwbClaudeSubscriptionUsage(
  enabled: boolean,
): AwbClaudeSubscriptionUsageState {
  const [state, setState] = useState<SharedState>(() =>
    enabled ? { ...shared } : { snapshot: null, available: false, reason: null, status: 'idle' },
  );

  useEffect(() => {
    if (!enabled) return undefined;
    ensureVisibilityListener();
    listeners.add(sync);
    refCount += 1;
    ensureIdentityListener();
    sync();
    ensureStarted();
    return () => {
      listeners.delete(sync);
      refCount -= 1;
      if (refCount === 0) stopPollTimer();
    };
  }, [enabled]);

  const sync = useCallback(() => {
    setState({ ...shared });
  }, []);

  useEffect(() => {
    if (!enabled) {
      setState({ snapshot: null, available: false, reason: null, status: 'idle' });
    }
  }, [enabled]);

  const refresh = useCallback((force = false) => {
    forceNext = force;
    void fetchOnce();
  }, []);

  return { ...state, refresh };
}
