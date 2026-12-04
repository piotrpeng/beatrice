// Modified by the Kwork project.
import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';

export type BillingSettingsIdentity = {
  mode: 'signed-out' | 'local' | 'cloud';
  membershipKind: 'personal' | 'org' | null;
};

export function canAccessBillingSettings(identity: BillingSettingsIdentity): boolean {
  // AWB product mode: no Cindy cloud billing surface (C7). The billing tab is
  // hidden (awbHiddenSettingsTabs) and `?tab=billing` lands on 用量历史, so
  // entry points gated on this keep leading the user to their usage.
  if (isAwbProductModeEnabled()) return true;
  return identity.mode === 'cloud' && identity.membershipKind === 'personal';
}
