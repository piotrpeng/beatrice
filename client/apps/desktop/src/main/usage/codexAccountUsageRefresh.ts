// Modified by the Kwork project.
import type { RateLimitSnapshot } from '../usageBroadcaster.js';
import {
  createSubscriptionUsageRefreshPolicy,
  type SubscriptionUsageRefreshPolicy,
} from './subscriptionUsageRefreshPolicy.js';

interface CodexWebUsageRefreshDeps {
  readAccessToken(): Promise<string | null>;
  readAccountId(): Promise<string | null>;
  fetchWebUsageSnapshot(args: {
    accessToken: string;
    accountId: string | null;
  }): Promise<RateLimitSnapshot | null>;
  recordSnapshot(snapshot: RateLimitSnapshot): Promise<void>;
  clearSnapshot(): Promise<void>;
  readCachedSnapshot(): Promise<RateLimitSnapshot | null>;
  now(): number;
  isUnauthorizedError?(err: unknown): boolean;
  isRateLimitedError?(err: unknown): boolean;
  onRefreshError(err: unknown): void;
}

interface CodexWebUsageRefreshOptions {
  throttleMs?: number;
}

interface RefreshInFlight {
  promise: Promise<void>;
}

const DEFAULT_THROTTLE_MS = 10_000;
const DEFAULT_RATE_LIMIT_BACKOFF_INITIAL_MS = 5 * 60_000;
const DEFAULT_RATE_LIMIT_BACKOFF_MAX_MS = 30 * 60_000;

function refreshKey(accessToken: string, accountId: string | null): string {
  return `${accountId ?? ''}\0${accessToken}`;
}

/**
 * Creates a cached-first Codex account usage reader.
 *
 * IPC reads should preserve the immediate warm-start path from SQLite and let
 * the slower ChatGPT web usage fetch update the shared snapshot in the
 * background. Refreshes are coalesced to avoid piling up WHAM requests during
 * dense turn completion bursts.
 */
export function createCodexAccountUsageSnapshotReader(
  deps: CodexWebUsageRefreshDeps,
  options: CodexWebUsageRefreshOptions = {},
): () => Promise<RateLimitSnapshot | null> {
  const throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
  const refreshInFlightByKey = new Map<string, RefreshInFlight>();
  const refreshPolicyByKey = new Map<string, SubscriptionUsageRefreshPolicy>();
  let lastUnknownAccountSnapshotAccessToken: string | null = null;

  function policyFor(key: string): SubscriptionUsageRefreshPolicy {
    let policy = refreshPolicyByKey.get(key);
    if (!policy) {
      policy = createSubscriptionUsageRefreshPolicy({
        throttleMs,
        rateLimitBackoffInitialMs: DEFAULT_RATE_LIMIT_BACKOFF_INITIAL_MS,
        rateLimitBackoffMaxMs: DEFAULT_RATE_LIMIT_BACKOFF_MAX_MS,
      });
      refreshPolicyByKey.set(key, policy);
    }
    return policy;
  }

  async function clearCachedSnapshot(): Promise<void> {
    refreshPolicyByKey.clear();
    refreshInFlightByKey.clear();
    lastUnknownAccountSnapshotAccessToken = null;
    try {
      await deps.clearSnapshot();
    } catch (err) {
      deps.onRefreshError(err);
    }
  }

  async function isRefreshStillCurrent(accessToken: string, accountId: string | null): Promise<boolean> {
    try {
      const currentAccessToken = await deps.readAccessToken();
      if (currentAccessToken !== accessToken) return false;
      const currentAccountId = await deps.readAccountId();
      return currentAccountId === accountId;
    } catch (err) {
      deps.onRefreshError(err);
      return false;
    }
  }

  function triggerRefresh(accessToken: string, accountId: string | null): Promise<void> {
    const key = refreshKey(accessToken, accountId);
    const existing = refreshInFlightByKey.get(key);
    if (existing) return existing.promise;

    const now = deps.now();
    const policy = policyFor(key);
    if (!policy.canStart(now)) return Promise.resolve();

    policy.markStarted(now);
    const refreshInFlight: RefreshInFlight = { promise: Promise.resolve() };
    refreshInFlightByKey.set(key, refreshInFlight);
    refreshInFlight.promise = (async () => {
      try {
        const webSnapshot = await deps.fetchWebUsageSnapshot({
          accessToken,
          accountId,
        });
        if (webSnapshot) {
          if (!await isRefreshStillCurrent(accessToken, accountId)) return;
          await deps.recordSnapshot(webSnapshot);
          lastUnknownAccountSnapshotAccessToken =
            accountId === null && (webSnapshot.accountId ?? null) === null
              ? accessToken
              : null;
        }
        policy.markSuccess();
      } catch (err) {
        if (deps.isUnauthorizedError?.(err)) {
          if (await isRefreshStillCurrent(accessToken, accountId)) {
            await clearCachedSnapshot();
          }
          return;
        }
        if (deps.isRateLimitedError?.(err)) {
          policy.markRateLimited(deps.now());
          return;
        }
        deps.onRefreshError(err);
      } finally {
        if (refreshInFlightByKey.get(key) === refreshInFlight) {
          refreshInFlightByKey.delete(key);
        }
      }
    })();

    return refreshInFlight.promise;
  }

  return async () => {
    let accessToken: string | null;
    try {
      accessToken = await deps.readAccessToken();
    } catch (err) {
      deps.onRefreshError(err);
      return await deps.readCachedSnapshot();
    }
    if (!accessToken) {
      await clearCachedSnapshot();
      return null;
    }

    let accountId: string | null = null;
    try {
      accountId = await deps.readAccountId();
    } catch (err) {
      deps.onRefreshError(err);
    }

    const cachedSnapshot = await deps.readCachedSnapshot();
    const cachedAccountId = cachedSnapshot?.accountId ?? null;
    if (cachedSnapshot && cachedAccountId !== accountId) {
      await clearCachedSnapshot();
      void triggerRefresh(accessToken, accountId);
      return null;
    }
    if (cachedSnapshot && accountId === null && lastUnknownAccountSnapshotAccessToken !== accessToken) {
      await clearCachedSnapshot();
      void triggerRefresh(accessToken, accountId);
      return null;
    }
    void triggerRefresh(accessToken, accountId);
    return cachedSnapshot;
  };
}
