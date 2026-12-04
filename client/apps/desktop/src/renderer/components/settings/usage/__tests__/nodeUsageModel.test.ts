import { describe, expect, it } from 'vitest';
import { nodeUsageDay, quotaState, quotaRemaining, type QuotaMember } from '../nodeUsageModel';
const q: QuotaMember = {
  user_id: 'a',
  name: 'A',
  username: 'a',
  available: true,
  token_quota_used: 40,
  token_quota_limit: 100,
  token_quota_used_percent: 40,
  token_quota_resets_at: 2000000000,
};
describe('node quota accounting states', () => {
  it('distinguishes unavailable and unlimited instead of zero-filling them', () => {
    expect(quotaState({ ...q, available: false, token_quota_used: null })).toBe('unavailable');
    expect(quotaState({ ...q, token_quota_limit: 0 })).toBe('unlimited');
    expect(quotaRemaining({ ...q, token_quota_limit: 0 })).toBeNull();
    expect(quotaState({ ...q, token_quota_used: 0, token_quota_resets_at: null })).toBe('unavailable');
  });
  it('handles warning, exhausted and overshoot, without a negative remaining budget', () => {
    expect(quotaState(q)).toBe('available');
    expect(quotaState({ ...q, token_quota_used: 80 })).toBe('near');
    expect(quotaState({ ...q, token_quota_used: 105 })).toBe('exhausted');
    expect(quotaRemaining({ ...q, token_quota_used: 105 })).toBe(0);
  });
});

it('uses the node ledger day across local time zones', () => {
  expect(nodeUsageDay(new Date('2026-11-17T17:00:00Z'))).toBe('2026-11-18');
});
