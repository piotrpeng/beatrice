import { describe, expect, it } from 'vitest';

import { parseAwbClaudeSubscriptionUsage } from '../useAwbClaudeSubscriptionUsage';

describe('parseAwbClaudeSubscriptionUsage', () => {
  it('maps a node snapshot without inventing windows', () => {
    const parsed = parseAwbClaudeSubscriptionUsage({
      available: true,
      shared: true,
      fiveHour: { utilization: 40, resetsAt: 1_800_000_100, severity: 'normal' },
      sevenDay: null,
      scoped: [{ utilization: 22, resetsAt: 99, modelDisplayName: 'Fable', modelId: null }],
      extraUsage: { isEnabled: true, utilization: null, usedCredits: null, monthlyLimit: null },
      subscriptionType: 'max',
      planDisplayName: 'Ultra',
      planTier: 'max_20x',
      source: 'oauth-endpoint',
      updatedAt: 1_800_000_000_000,
    });
    expect(parsed.available).toBe(true);
    expect(parsed.snapshot?.fiveHour?.utilization).toBe(40);
    expect(parsed.snapshot?.scoped?.[0]).toMatchObject({ modelDisplayName: 'Fable', utilization: 22 });
    expect(parsed.snapshot?.extraUsage?.isEnabled).toBe(true);
    expect(parsed.snapshot).toMatchObject({ subscriptionType: 'max', planDisplayName: 'Ultra', planTier: 'max_20x' });
  });

  it('keeps gateway mode unavailable so the chip stays off', () => {
    const parsed = parseAwbClaudeSubscriptionUsage({
      available: false,
      reason: 'gateway',
      shared: true,
    });
    expect(parsed.available).toBe(false);
    expect(parsed.reason).toBe('gateway');
    expect(parsed.snapshot).toBeNull();
  });

  it('drops malformed available payloads', () => {
    const parsed = parseAwbClaudeSubscriptionUsage({
      available: true,
      fiveHour: { utilization: 'nope' },
      scoped: [{ utilization: 1 }],
    });
    expect(parsed.available).toBe(false);
    expect(parsed.snapshot).toBeNull();
  });
});
