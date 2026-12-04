// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';

import { canAccessBillingSettings, type BillingSettingsIdentity } from '../billingVisibility';

// AWB 产品模式默认开(awbProductMode 默认 true),这里测的是 Cindy 云账号的可见性规则,显式关掉。
vi.stubEnv('AWB_PRODUCT_MODE', '0');

function identity(overrides: Partial<BillingSettingsIdentity> = {}): BillingSettingsIdentity {
  return { mode: 'cloud', membershipKind: 'personal', ...overrides };
}

describe('billingVisibility', () => {
  it('allows only personal cloud accounts', () => {
    expect(canAccessBillingSettings(identity())).toBe(true);
    expect(canAccessBillingSettings(identity({ membershipKind: 'org' }))).toBe(false);
    expect(canAccessBillingSettings(identity({ mode: 'local', membershipKind: null }))).toBe(false);
    expect(canAccessBillingSettings(identity({ mode: 'signed-out', membershipKind: null }))).toBe(
      false,
    );
  });
});
