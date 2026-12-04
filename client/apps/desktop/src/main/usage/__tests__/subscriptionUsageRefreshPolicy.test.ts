import { describe, expect, it } from 'vitest';
import { createSubscriptionUsageRefreshPolicy } from '../subscriptionUsageRefreshPolicy';

describe('subscription usage refresh policy', () => {
  it('shares throttle and rate-limit backoff semantics across engines', () => {
    const policy = createSubscriptionUsageRefreshPolicy({
      throttleMs: 10_000,
      rateLimitBackoffInitialMs: 60_000,
      rateLimitBackoffMaxMs: 240_000,
    });

    expect(policy.canStart(10_000)).toBe(true);
    policy.markStarted(10_000);
    expect(policy.canStart(19_999)).toBe(false);
    expect(policy.canStart(20_000)).toBe(true);

    policy.markRateLimited(20_000);
    expect(policy.canStart(79_999)).toBe(false);
    expect(policy.canStart(80_000)).toBe(true);
    policy.markStarted(80_000);
    policy.markRateLimited(80_000);
    expect(policy.getBackoffUntil()).toBe(200_000);

    policy.markSuccess();
    expect(policy.getBackoffUntil()).toBe(0);
  });
});
