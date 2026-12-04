import { describe, expect, it } from 'vitest';

import { canMoveSessionWorkspace } from '../features/cc-agent/sidebar/canMoveSessionWorkspace';

describe('canMoveSessionWorkspace', () => {
  it('allows AWB sessions — product mode has no other kind, so blocking them removes the feature', () => {
    expect(canMoveSessionWorkspace({ remoteHostId: 'awb' })).toBe(true);
  });

  it('allows SSH projects: they run on the Server too, only the host differs', () => {
    expect(canMoveSessionWorkspace({ remoteHostId: 'my-ssh-host' })).toBe(true);
  });

  it('allows plain local sessions', () => {
    expect(canMoveSessionWorkspace({ remoteHostId: null })).toBe(true);
  });

  it('blocks device-link sessions: the workspace lives on the paired device', () => {
    expect(canMoveSessionWorkspace({ remoteHostId: 'awb', deviceLinkDeviceId: 'dev-1' })).toBe(false);
  });
});
