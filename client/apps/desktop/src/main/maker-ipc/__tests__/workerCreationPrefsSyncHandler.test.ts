// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';

import { createWorkerCreationPrefsSyncHandler } from '../workerCreationPrefsSyncHandler.js';

describe('worker creation prefs sync IPC boundary', () => {
  it('rejects an untrusted sender before parsing or mutating the process-wide cache', () => {
    const denied = new Error('[PERMISSION_DENIED] untrusted renderer');
    const assertTrustedSender = vi.fn(() => {
      throw denied;
    });
    const setWorkerPermissionMode = vi.fn();
    const handler = createWorkerCreationPrefsSyncHandler({
      assertTrustedSender,
      getCurrentOwner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      isBoundaryPending: () => false,
      setWorkerPermissionMode,
    });

    expect(() =>
      handler({ sender: 'webview' }, { dataOwnerId: 'owner', ownerGeneration: 1, workerPermissionMode: 'bypassPermissions' }),
    ).toThrow(denied);
    expect(setWorkerPermissionMode).not.toHaveBeenCalled();
  });

  it('rejects stale owners and pending boundaries before replacing the complete selection', () => {
    const setCreationSelection = vi.fn();
    const setWorkerPermissionMode = vi.fn();
    let pending = false;
    const handler = createWorkerCreationPrefsSyncHandler({
      assertTrustedSender: vi.fn(),
      getCurrentOwner: () => ({ dataOwnerId: 'owner', ownerGeneration: 2 }),
      isBoundaryPending: () => pending,
      setCreationSelection, setWorkerPermissionMode,
    });
    const lastSelection = { agent: 'codex', model: 'gpt-5.5', providerId: 'xd', agentDeviceId: null, effort: 'high', fast: true };
    handler({}, { dataOwnerId: 'owner', ownerGeneration: 1, lastSelection });
    handler({}, { dataOwnerId: 'old', ownerGeneration: 2, lastSelection });
    pending = true;
    handler({}, { dataOwnerId: 'owner', ownerGeneration: 2, lastSelection });
    expect(setCreationSelection).not.toHaveBeenCalled();
    pending = false;
    handler({}, { dataOwnerId: 'owner', ownerGeneration: 2, lastSelection });
    expect(setCreationSelection).toHaveBeenLastCalledWith(lastSelection);
    handler({}, { dataOwnerId: 'owner', ownerGeneration: 2, lastSelection: { ...lastSelection, fast: 'yes' } });
    expect(setCreationSelection).toHaveBeenLastCalledWith(null);
  });

  it('accepts only supported permission modes from a trusted renderer', () => {
    const assertTrustedSender = vi.fn();
    const setWorkerPermissionMode = vi.fn();
    const handler = createWorkerCreationPrefsSyncHandler({
      assertTrustedSender,
      getCurrentOwner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      isBoundaryPending: () => false,
      setWorkerPermissionMode,
    });

    handler({ sender: 'app' }, { dataOwnerId: 'owner', ownerGeneration: 1, workerPermissionMode: 'bypassPermissions' });
    handler({ sender: 'app' }, { workerPermissionMode: 'root' });
    handler({ sender: 'app' }, null);

    expect(assertTrustedSender).toHaveBeenCalledTimes(3);
    expect(setWorkerPermissionMode).toHaveBeenCalledTimes(1);
    expect(setWorkerPermissionMode).toHaveBeenCalledWith('bypassPermissions');
  });
});
