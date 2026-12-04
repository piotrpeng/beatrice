import { describe, expect, it } from 'vitest';

import { resolveOrcaWorkerTaskAttention } from '../orcaWorkerTaskAttention';

describe('orca worker task attention', () => {
  it('keeps pending interactions visible as awaiting', () => {
    expect(resolveOrcaWorkerTaskAttention(undefined, {
      isRunning: false,
      hasError: false,
      hasPendingAskUser: true,
      hasPendingPermission: false,
      hasPendingPlanReview: false,
      hasPendingPluginSetup: false,
    })).toBe('awaiting');
  });

});
