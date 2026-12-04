// Modified by the Kwork project.
import { createLogger } from '../logger.js';
import type { CreditsSnapshot, RateLimitSnapshot, RateLimitWindow } from '../usageBroadcaster.js';

const log = createLogger('usage:codex-web');

const CODEX_WEB_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const CODEX_WEB_USAGE_TIMEOUT_MS = 5000;

export class CodexWebUsageUnauthorizedError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Codex web usage unauthorized (${status})`);
    this.name = 'CodexWebUsageUnauthorizedError';
    this.status = status;
  }
}

export class CodexWebUsageRateLimitedError extends Error {
  constructor(status = 429) {
    super(`Codex web usage rate limited (${status})`);
    this.name = 'CodexWebUsageRateLimitedError';
  }
}

interface CodexWebUsageWindow {
  limit_window_seconds?: number;
  used_percent?: number;
  reset_at?: number;
  reset_after_seconds?: number;
}

interface CodexWebUsageResponse {
  rate_limit?: {
    limit_reached?: boolean;
    primary_window?: CodexWebUsageWindow;
    secondary_window?: CodexWebUsageWindow;
  };
  plan_type?: string | null;
  credits?: {
    balance?: number | string | null;
    has_credits?: boolean | number | string | null;
    unlimited?: boolean | number | string | null;
  } | null;
}

function clampPercent(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

function toRateLimitWindow(window: CodexWebUsageWindow | undefined): RateLimitWindow | null {
  if (!window) return null;
  const usedPercent = typeof window.used_percent === 'number'
    ? window.used_percent
    : Number(window.used_percent);
  if (!Number.isFinite(usedPercent)) return null;
  const seconds = Number(window.limit_window_seconds);
  return {
    usedPercent: clampPercent(usedPercent),
    windowMinutes: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds / 60) : undefined,
    resetsAt: typeof window.reset_at === 'number' && Number.isFinite(window.reset_at)
      ? window.reset_at
      : undefined,
  };
}

function normalizeCreditBalance(balance: number | string | null | undefined): string | null {
  if (typeof balance === 'number' && Number.isFinite(balance)) return String(balance);
  if (typeof balance !== 'string') return null;
  const trimmed = balance.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeBoolean(value: boolean | number | string | null | undefined): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return null;
}

function normalizeCredits(
  credits: CodexWebUsageResponse['credits'],
): CreditsSnapshot | undefined {
  if (!credits) return undefined;
  const balance = normalizeCreditBalance(credits.balance);
  const explicitHasCredits = normalizeBoolean(credits.has_credits);
  const explicitUnlimited = normalizeBoolean(credits.unlimited);
  const unlimited = explicitUnlimited ?? false;

  if (!balance && explicitHasCredits === null && !unlimited) return undefined;

  return {
    hasCredits: explicitHasCredits ?? Boolean(balance || unlimited),
    unlimited,
    balance: balance ?? undefined,
  };
}

export function codexWebUsageResponseToSnapshot(
  data: CodexWebUsageResponse,
  now: number = Date.now(),
): RateLimitSnapshot | null {
  const primary = toRateLimitWindow(data.rate_limit?.primary_window);
  const secondary = toRateLimitWindow(data.rate_limit?.secondary_window);
  const credits = normalizeCredits(data.credits);

  if (!primary && !secondary && !data.plan_type && !credits) return null;

  return {
    primary,
    secondary,
    credits,
    planType: data.plan_type ?? undefined,
    rateLimitReachedType: data.rate_limit?.limit_reached ? 'rate_limit_reached' : null,
    source: 'openai-web',
    updatedAt: now,
  };
}

/**
 * AWB 会话的 ChatGPT 订阅用量 —— 桌面不持票,改走节点 RPC `codex_subscription_usage`
 * 代查平台共享的那份订阅。RPC 返回形状与
 * chatgpt.com/backend-api/wham/usage 同形,复用同一份 codexWebUsageResponseToSnapshot
 * 解析。这是冷启动补位;会话里的实时额度靠 daemon 每轮推的 account/rateLimits/updated。
 *
 * `rpc` 由调用方注入(main/maker-ipc/usage.ts 用 AwbHttpClient.rpc 绑定),本文件
 * 不直接依赖 AWB 会话/凭证基建,保持与 fetchCodexWebUsageSnapshot 同等的可测试性。
 * 明确没有订阅时调用 onUnavailable 清掉旧窗口；临时查询失败返回 null，
 * 由调用方决定是否保留当前节点的快照。
 */
export async function fetchAwbCodexSubscriptionUsageSnapshot(
  rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  onUnavailable: () => void = () => {},
): Promise<RateLimitSnapshot | null> {
  let raw: unknown;
  try {
    raw = await rpc('codex_subscription_usage', {});
  } catch (err) {
    log.warn('AWB codex subscription usage RPC failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const result = raw as { available?: boolean; reason?: string };
  if (result.available === false) {
    if (result.reason === 'gateway_mode_no_subscription') onUnavailable();
    return null;
  }
  const snapshot = codexWebUsageResponseToSnapshot(raw as CodexWebUsageResponse);
  // 节点读的是平台登录的 account/rateLimits/read,和 daemon 每轮推的
  // account/rateLimits/updated 是同一个账号同一个桶:记进 app-server 槽,
  // 让会话 chip 冷启动(还没收到推送)时就有数。
  return snapshot ? { ...snapshot, source: 'codex-app-server', limitId: 'codex' } : null;
}

export async function fetchCodexWebUsageSnapshot(
  opts: {
    accessToken: string;
    accountId?: string | null;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<RateLimitSnapshot | null> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    opts.timeoutMs ?? CODEX_WEB_USAGE_TIMEOUT_MS,
  );
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${opts.accessToken}`,
      Accept: 'application/json',
    };
    if (opts.accountId) headers['ChatGPT-Account-Id'] = opts.accountId;

    const res = await (opts.fetchFn ?? fetch)(CODEX_WEB_USAGE_URL, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      log.warn('codex web usage fetch failed', { status: res.status });
      if (res.status === 401 || res.status === 403) {
        throw new CodexWebUsageUnauthorizedError(res.status);
      }
      if (res.status === 429) {
        throw new CodexWebUsageRateLimitedError(res.status);
      }
      return null;
    }
    const data = await res.json() as CodexWebUsageResponse;
    const snapshot = codexWebUsageResponseToSnapshot(data);
    return snapshot ? { ...snapshot, accountId: opts.accountId ?? null } : null;
  } catch (err) {
    if (
      err instanceof CodexWebUsageUnauthorizedError
      || err instanceof CodexWebUsageRateLimitedError
    ) throw err;
    log.warn('codex web usage fetch failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
