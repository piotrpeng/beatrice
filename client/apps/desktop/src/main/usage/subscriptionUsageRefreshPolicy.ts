/**
 * Shared refresh policy for subscription usage readers.
 *
 * Claude and Codex use different upstream endpoints, but their local reader
 * must obey the same cache, throttle, and rate-limit backoff rules.
 */

export interface SubscriptionUsageRefreshPolicyOptions {
  throttleMs: number;
  rateLimitBackoffInitialMs: number;
  rateLimitBackoffMaxMs: number;
}

export interface SubscriptionUsageRefreshPolicy {
  canStart(now: number): boolean;
  markStarted(now: number): void;
  markSuccess(): void;
  markRateLimited(now: number): void;
  reset(): void;
  getBackoffUntil(): number;
}

export function createSubscriptionUsageRefreshPolicy(
  options: SubscriptionUsageRefreshPolicyOptions,
): SubscriptionUsageRefreshPolicy {
  let lastRefreshAt = 0;
  let backoffMs = 0;
  let backoffUntil = 0;

  return {
    canStart(now: number): boolean {
      if (now < backoffUntil) return false;
      return lastRefreshAt <= 0 || now - lastRefreshAt >= options.throttleMs;
    },

    markStarted(now: number): void {
      lastRefreshAt = now;
    },

    markSuccess(): void {
      backoffMs = 0;
      backoffUntil = 0;
    },

    markRateLimited(now: number): void {
      backoffMs =
        backoffMs > 0
          ? Math.min(backoffMs * 2, options.rateLimitBackoffMaxMs)
          : options.rateLimitBackoffInitialMs;
      backoffUntil = now + backoffMs;
    },

    reset(): void {
      lastRefreshAt = 0;
      backoffMs = 0;
      backoffUntil = 0;
    },

    getBackoffUntil(): number {
      return backoffUntil;
    },
  };
}
