import { describe, expect, it, vi } from 'vitest';
import { createOrcaTaskActionAuthority, type OrcaTaskActionAuthorityDeps } from '../orcaTaskActionAuthority';
import type { OrcaDeliveryLiveSnapshot, OrcaDeliverySessionRowSnapshot } from '../orcaTeamService';

function setup() {
  let currentOwner = true;
  let row: OrcaDeliverySessionRowSnapshot | null = { status: 'active', clearedAt: null, permissionMode: 'auto', planModeEnabled: false };
  let team: { id: string } | null = { id: 'team-1' };
  let live: OrcaDeliveryLiveSnapshot | null = null;
  const deps: OrcaTaskActionAuthorityDeps = {
    assertOwnerCurrent: vi.fn(() => { if (!currentOwner) throw new Error('account changed'); }),
    readSessionRow: vi.fn(async () => row),
    getLiveSession: vi.fn(() => live),
    getActiveTeamByLead: vi.fn(async () => team),
  };
  return { deps, authority: createOrcaTaskActionAuthority(deps), setOwner(value: boolean) { currentOwner = value; },
    setRow(value: OrcaDeliverySessionRowSnapshot | null) { row = value; },
    setTeam(value: { id: string } | null) { team = value; },
    setLive(value: OrcaDeliveryLiveSnapshot | null) { live = value; } };
}

describe('OrcaTaskActionAuthority D1943', () => {
  it('rejects account changes during the initial session lookup', async () => {
    const { authority, deps, setOwner } = setup();
    vi.mocked(deps.readSessionRow).mockImplementation(async () => { setOwner(false); return null; });
    await expect(authority.capture('lead')).rejects.toThrow('account changed');
    expect(deps.getActiveTeamByLead).not.toHaveBeenCalled();
  });

  it('requires an active team by default and allows the start-team capture without one', async () => {
    const { authority, setTeam } = setup();
    setTeam(null);
    await expect(authority.capture('lead')).rejects.toThrow('team is no longer active');
    const guard = await authority.capture('lead', { requireActiveTeam: false });
    await expect(guard()).resolves.toBeUndefined();
  });

  it.each(['deleted', 'archived'])('rejects a %s lead at capture', async (status) => {
    const { authority, setRow } = setup();
    setRow({ status, clearedAt: null, permissionMode: 'auto', planModeEnabled: false });
    await expect(authority.capture('lead')).rejects.toThrow('no longer active');
  });

  it('rejects team replacement instead of following a new active team', async () => {
    const { authority, setTeam } = setup();
    const guard = await authority.capture('lead');
    setTeam({ id: 'replacement' });
    await expect(guard()).rejects.toThrow('team ownership changed');
  });

  it.each([
    { status: 'active', clearedAt: 123, permissionMode: 'auto', planModeEnabled: false },
    { status: 'archived', clearedAt: null, permissionMode: 'auto', planModeEnabled: false },
    { status: 'active', clearedAt: null, permissionMode: 'bypassPermissions', planModeEnabled: false },
    { status: 'active', clearedAt: null, permissionMode: 'auto', planModeEnabled: true },
    null,
  ])('rejects persisted task or permission changes %#', async (nextRow) => {
    const { authority, setRow } = setup();
    const guard = await authority.capture('lead');
    setRow(nextRow);
    await expect(guard()).rejects.toThrow('PERMISSION_DENIED');
  });

  it('uses the runtime generation baseline even when persisted permissions have not changed', async () => {
    const { authority, setLive } = setup();
    setLive({ stablePermissionModeState: { mode: 'auto', generation: 1 }, stablePlanModeState: { enabled: false, generation: 1 } });
    const guard = await authority.capture('lead');
    setLive({ stablePermissionModeState: { mode: 'auto', generation: 3 }, stablePlanModeState: { enabled: false, generation: 1 } });
    await expect(guard()).rejects.toThrow('permissions-changed');
  });

  it('rejects runtime permissions in transition rather than capturing an incomplete baseline', async () => {
    const { authority, setLive } = setup();
    setLive({ stablePermissionModeState: null, stablePlanModeState: { enabled: false } });
    await expect(authority.capture('lead')).rejects.toThrow('permissions-changing');
  });

  it('rechecks persisted and runtime permissions changed during the team lookup', async () => {
    const { authority, deps, setRow, setLive } = setup();
    const guard = await authority.capture('lead');
    vi.mocked(deps.getActiveTeamByLead).mockImplementation(async () => {
      setRow({ status: 'active', clearedAt: null, permissionMode: 'bypassPermissions', planModeEnabled: false });
      setLive({ stablePermissionModeState: { mode: 'bypassPermissions', generation: 2 }, stablePlanModeState: { enabled: false } });
      return { id: 'team-1' };
    });
    await expect(guard()).rejects.toThrow('permissions-changed');
  });

  it('checks ownership after a delayed active-team lookup in the returned guard', async () => {
    const { authority, deps, setOwner } = setup();
    const guard = await authority.capture('lead');
    vi.mocked(deps.getActiveTeamByLead).mockImplementation(async () => { setOwner(false); return { id: 'team-1' }; });
    await expect(guard()).rejects.toThrow('account changed');
  });
});
