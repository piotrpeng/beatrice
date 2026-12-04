import { describe, expect, it, vi } from 'vitest';
import { createSessionRuntimeService, type SessionRuntimeServiceDeps, type SessionRuntimeTarget } from '../sessionRuntimeService.js';

function setup(options: { workDir?: string; busy?: boolean; harness?: 'claude-code' | 'codex' } = {}) {
  let owner = 'owner-1';
  let target: SessionRuntimeTarget = {
    profile: { agentKind: options.harness ?? 'codex', model: 'old', providerId: null, effort: 'high', fastMode: false },
    workingDir: options.workDir ?? '/repo', remoteHostId: options.workDir ? 'awb' : null,
    source: null, pendingRevision: 0, pendingProfile: null,
  };
  let lock = Promise.resolve();
  const deps: SessionRuntimeServiceDeps = {
    ownerEpoch: () => owner,
    pendingRevision: () => target.pendingRevision,
    withSessionLock: (_id, run) => {
      const result = lock.then(run);
      lock = result.then(() => {}, () => {});
      return result;
    },
    read: vi.fn(async () => structuredClone(target)),
    isBusy: vi.fn(() => options.busy ?? false),
    resolve: vi.fn(async (profile) => profile),
    persist: vi.fn(async (_id, profile, assertCurrent) => { assertCurrent(); target.profile = profile; }),
    applyLocal: vi.fn(async () => {}),
    retireLocal: vi.fn(async () => {}),
    stageHarness: vi.fn(async (_id, profile, assertCurrent) => {
      assertCurrent(); target.pendingProfile = profile; target.pendingRevision += 1;
      return { deferred: true };
    }),
  };
  const service = createSessionRuntimeService(deps);
  return { service, deps, changeOwner: () => { owner = 'owner-2'; }, target: () => target,
    replace: (next: SessionRuntimeTarget) => { target = next; } };
}

const request = { targetSessionId: 'target', expectedGeneration: 0, patch: { model: 'new' } };

describe('D1950 session runtime CAS', () => {
  it('accepts only one concurrent writer for the same generation', async () => {
    const { service, deps } = setup();
    const results = await Promise.all([service.setSessionRuntime(request), service.setSessionRuntime(request)]);
    expect(results[0]).toMatchObject({ ok: true, generation: 1 });
    expect(results[1]).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(deps.persist).toHaveBeenCalledTimes(1);
  });

  it.each(['awb://workspace/project', 'ssh://host/project'])('%s persists both engines without local runtime model mutation', async (workDir) => {
    for (const harness of ['claude-code', 'codex'] as const) {
      const { service, deps, target } = setup({ workDir, harness });
      expect(await service.setSessionRuntime(request)).toMatchObject({ ok: true, effectiveBoundary: 'next_send' });
      expect(target().profile).toMatchObject({ agentKind: harness, model: 'new', providerId: 'awb-server' });
      expect(deps.applyLocal).not.toHaveBeenCalled();
      expect(deps.resolve).toHaveBeenCalledWith(expect.objectContaining({ agentKind: harness }), expect.objectContaining({ awbBacked: true }));
    }
  });

  it('reports a preserved pending handoff as deferred after a same-engine patch', async () => {
    const { service, target } = setup({ workDir: 'awb://workspace/project' });
    target().pendingProfile = { ...target().profile, agentKind: 'claude-code', model: 'pending' };
    expect(await service.setSessionRuntime(request)).toMatchObject({
      ok: true, status: 'deferred', effectiveBoundary: 'next_send',
      configuration: { agentKind: 'codex', model: 'new' },
      pendingMutation: { profile: { agentKind: 'claude-code', model: 'pending' } },
    });
  });

  it('rejects local providers on Server routes before changing anything', async () => {
    const { service, deps } = setup({ workDir: 'ssh://host/project' });
    expect(await service.setSessionRuntime({ ...request, patch: { providerId: 'local-key' } })).toMatchObject({ ok: false, errorCode: 'ROUTE_UNAVAILABLE', message: expect.stringContaining('Server') });
    expect(deps.persist).not.toHaveBeenCalled();
  });

  it('keeps native provider selection available on local sessions', async () => {
    const { service, target } = setup();
    expect(await service.setSessionRuntime({ ...request, patch: { providerId: 'native' } })).toMatchObject({ ok: true });
    expect(target().profile.providerId).toBe('native');
  });

  it.each(['claude-code', 'codex'] as const)('rejects a busy native %s provider change resolved from a model-only patch', async (harness) => {
    const { service, deps, target } = setup({ harness, busy: true });
    vi.mocked(deps.resolve).mockImplementationOnce(async (profile) => ({ ...profile, providerId: 'resolved-provider' }));
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'SESSION_BUSY' });
    expect(target().profile.providerId).toBeNull();
    expect(deps.persist).not.toHaveBeenCalled();
    expect(deps.applyLocal).not.toHaveBeenCalled();
    expect(deps.retireLocal).not.toHaveBeenCalled();
    expect(await service.getSessionRuntimeConfiguration({ targetSessionId: 'target' })).toMatchObject({ runtimeGeneration: 0, recoveryRequired: false });
  });

  it('rechecks native provider busy status after the latest asynchronous read', async () => {
    const { service, deps, target } = setup();
    vi.mocked(deps.resolve).mockImplementationOnce(async (profile) => ({ ...profile, providerId: 'resolved-provider' }));
    vi.mocked(deps.read).mockResolvedValueOnce(structuredClone(target())).mockImplementationOnce(async () => {
      await Promise.resolve();
      vi.mocked(deps.isBusy).mockReturnValue(true);
      return structuredClone(target());
    });
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'SESSION_BUSY' });
    expect(deps.persist).not.toHaveBeenCalled();
    expect(deps.applyLocal).not.toHaveBeenCalled();
    expect(deps.retireLocal).not.toHaveBeenCalled();
  });

  it('allows a busy native model change when its resolved provider is unchanged', async () => {
    const { service, deps } = setup({ busy: true });
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: true });
    expect(deps.persist).toHaveBeenCalledTimes(1);
    expect(deps.retireLocal).not.toHaveBeenCalled();
  });

  it.each(['awb://workspace/project', 'ssh://host/project'])('keeps busy Server provider normalization available for %s and both engines', async (workDir) => {
    for (const harness of ['claude-code', 'codex'] as const) {
      const { service, deps, target } = setup({ busy: true, workDir, harness });
      expect(await service.setSessionRuntime(request)).toMatchObject({ ok: true, effectiveBoundary: 'next_send' });
      expect(target().profile.providerId).toBe('awb-server');
      expect(deps.persist).toHaveBeenCalledTimes(1);
      expect(deps.applyLocal).not.toHaveBeenCalled();
      expect(deps.retireLocal).not.toHaveBeenCalled();
    }
  });

  it('recovers a partial local apply by retiring the session and restoring the complete row', async () => {
    const { service, deps, target } = setup();
    vi.mocked(deps.applyLocal).mockRejectedValueOnce(new Error('fast apply failed after model changed'));
    expect(await service.setSessionRuntime({ ...request, patch: { model: 'new', effort: 'low', fastMode: true } })).toMatchObject({ ok: false, errorCode: 'APPLY_FAILED' });
    expect(deps.retireLocal).toHaveBeenCalledTimes(1);
    expect(target().profile).toMatchObject({ model: 'old', effort: 'high', fastMode: false });
    expect(await service.getSessionRuntimeConfiguration({ targetSessionId: 'target' })).toMatchObject({ ok: true, runtimeGeneration: 1, recoveryRequired: false });
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(await service.setSessionRuntime({ ...request, expectedGeneration: 1 })).toMatchObject({ ok: true });
  });

  it('reports recovery required and fences further writes if session retirement fails', async () => {
    const { service, deps } = setup();
    vi.mocked(deps.applyLocal).mockRejectedValue(new Error('partially applied'));
    vi.mocked(deps.retireLocal).mockRejectedValue(new Error('close failed'));
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'RECOVERY_REQUIRED' });
    expect(await service.getSessionRuntimeConfiguration({ targetSessionId: 'target' })).toMatchObject({ ok: true, recoveryRequired: true, runtimeGeneration: 1 });
    expect(await service.setSessionRuntime({ ...request, expectedGeneration: 1 })).toMatchObject({ ok: false, errorCode: 'RECOVERY_REQUIRED' });
  });

  it('does not apply or compensate into the next owner after an async boundary', async () => {
    const { service, deps, changeOwner } = setup();
    vi.mocked(deps.resolve).mockImplementationOnce(async (profile) => { changeOwner(); return profile; });
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(deps.persist).not.toHaveBeenCalled();
    expect(deps.applyLocal).not.toHaveBeenCalled();
    expect(deps.retireLocal).not.toHaveBeenCalled();
  });

  it('does not run recovery against a new owner if local apply switches accounts', async () => {
    const { service, deps, changeOwner } = setup();
    vi.mocked(deps.applyLocal).mockImplementationOnce(async () => { changeOwner(); throw new Error('owner changed'); });
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(deps.retireLocal).not.toHaveBeenCalled();
    expect(deps.persist).toHaveBeenCalledTimes(1);
  });

  it('rejects a busy task harness selection without staging an intent', async () => {
    const { service, deps } = setup({ busy: true, workDir: 'ssh://host/project' });
    expect(await service.setSessionRuntime({ ...request, patch: { harness: 'claude-code', model: 'claude' } })).toMatchObject({ ok: false, errorCode: 'SESSION_BUSY' });
    expect(deps.stageHarness).not.toHaveBeenCalled();
    expect(deps.persist).not.toHaveBeenCalled();
    expect(deps.applyLocal).not.toHaveBeenCalled();
  });

  it('stages an idle task harness selection through the existing next-send handoff', async () => {
    const { service, deps } = setup({ workDir: 'ssh://host/project' });
    expect(await service.setSessionRuntime({ ...request, patch: { harness: 'claude-code', model: 'claude' } })).toMatchObject({ ok: true, status: 'deferred', effectiveBoundary: 'next_send', pendingMutation: { profile: { agentKind: 'claude-code' } } });
    expect(deps.stageHarness).toHaveBeenCalledTimes(1);
    expect(deps.persist).not.toHaveBeenCalled();
    expect(deps.applyLocal).not.toHaveBeenCalled();
  });

  it('rejects harness switching for true SSH remote sessions', async () => {
    const { service, target, replace, deps } = setup();
    replace({ ...target(), workingDir: 'C:/native-remote-project', remoteHostId: 'remote-host' });
    expect(await service.setSessionRuntime({ ...request, patch: { harness: 'claude-code', model: 'claude' } })).toMatchObject({ ok: false, errorCode: 'ROUTE_UNAVAILABLE' });
    expect(deps.stageHarness).not.toHaveBeenCalled();
  });

  it('detects changes made by existing model handlers after the getter', async () => {
    const { service, target } = setup();
    await service.getSessionRuntimeConfiguration({ targetSessionId: 'target' });
    target().profile.model = 'changed-by-picker';
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  });

  it('detects pending intent ABA even when the profile comes back to the same value', async () => {
    const { service, target, deps } = setup();
    await service.getSessionRuntimeConfiguration({ targetSessionId: 'target' });
    target().pendingRevision += 2;
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(deps.persist).not.toHaveBeenCalled();
  });

  it('rechecks pending revision and busy status after resolving the catalog', async () => {
    const { service, target, deps } = setup();
    vi.mocked(deps.resolve).mockImplementationOnce(async (profile) => { target().pendingRevision += 1; return profile; });
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(deps.persist).not.toHaveBeenCalled();
    const other = setup();
    vi.mocked(other.deps.resolve).mockImplementationOnce(async (profile) => { vi.mocked(other.deps.isBusy).mockReturnValue(true); return profile; });
    expect(await other.service.setSessionRuntime({ ...request, patch: { harness: 'claude-code', model: 'claude' } })).toMatchObject({ ok: false, errorCode: 'SESSION_BUSY' });
    expect(other.deps.stageHarness).not.toHaveBeenCalled();
  });

  it('rejects a write queued before an owner change without reading the next owner', async () => {
    const { service, deps, changeOwner } = setup();
    const result = service.setSessionRuntime(request);
    changeOwner();
    expect(await result).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(deps.read).not.toHaveBeenCalled();
  });

  it('consumes a generation and fences incomplete handoff mutations', async () => {
    const { service, deps, target } = setup();
    vi.mocked(deps.stageHarness).mockImplementationOnce(async () => {
      target().pendingRevision += 1;
      throw new Error('handoff failed after staging');
    });
    expect(await service.setSessionRuntime({ ...request, patch: { harness: 'claude-code', model: 'claude' } })).toMatchObject({ ok: false, errorCode: 'RECOVERY_REQUIRED' });
    expect(await service.getSessionRuntimeConfiguration({ targetSessionId: 'target' })).toMatchObject({ ok: true, runtimeGeneration: 1, recoveryRequired: true });
    expect(await service.setSessionRuntime({ ...request, expectedGeneration: 1 })).toMatchObject({ ok: false, errorCode: 'RECOVERY_REQUIRED' });
  });

  it('does not reuse an old generation after changing owners with the same profile', async () => {
    const { service, changeOwner, deps } = setup();
    await service.getSessionRuntimeConfiguration({ targetSessionId: 'target' });
    changeOwner();
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(deps.persist).not.toHaveBeenCalled();
    expect(await service.getSessionRuntimeConfiguration({ targetSessionId: 'target' })).toMatchObject({ runtimeGeneration: 1 });
  });

  it('does not run recovery against a new owner if retirement changes accounts', async () => {
    const { service, deps, changeOwner } = setup();
    vi.mocked(deps.applyLocal).mockRejectedValueOnce(new Error('partial apply'));
    vi.mocked(deps.retireLocal).mockImplementationOnce(async () => { changeOwner(); });
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(deps.persist).toHaveBeenCalledTimes(1);
  });

  it('restores the complete Server profile when persistence fails without mutating live runtime', async () => {
    const { service, deps, target } = setup({ workDir: 'awb://workspace/project' });
    vi.mocked(deps.persist).mockImplementationOnce(async (_id, profile, assertCurrent) => {
      assertCurrent(); target().profile = profile;
      throw new Error('write committed but notification failed');
    });
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'APPLY_FAILED' });
    expect(target().profile).toMatchObject({ model: 'old', providerId: null, effort: 'high', fastMode: false });
    expect(deps.retireLocal).not.toHaveBeenCalled();
    expect(deps.applyLocal).not.toHaveBeenCalled();
    expect(await service.getSessionRuntimeConfiguration({ targetSessionId: 'target' })).toMatchObject({ runtimeGeneration: 1, recoveryRequired: false });
  });

  it('fences a native row restoration failure', async () => {
    const { service, deps } = setup();
    vi.mocked(deps.applyLocal).mockRejectedValueOnce(new Error('partial apply'));
    vi.mocked(deps.persist).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('restore failed'));
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'RECOVERY_REQUIRED' });
    expect(await service.setSessionRuntime({ ...request, expectedGeneration: 1 })).toMatchObject({ ok: false, errorCode: 'RECOVERY_REQUIRED' });
  });

  it('rejects a getter snapshot if its pending revision is already stale', async () => {
    const { service, deps, target } = setup();
    vi.mocked(deps.read).mockImplementationOnce(async () => {
      const snapshot = structuredClone(target());
      target().pendingRevision += 1;
      return snapshot;
    });
    expect(await service.getSessionRuntimeConfiguration({ targetSessionId: 'target' })).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  });

  it('guards the handoff adapter before it can stage over a newer intent', async () => {
    const { service, deps, target } = setup();
    vi.mocked(deps.stageHarness).mockImplementationOnce(async (_id, profile, assertCurrent) => {
      await Promise.resolve();
      target().pendingRevision += 1;
      assertCurrent();
      target().pendingProfile = profile;
      return { deferred: true };
    });
    expect(await service.setSessionRuntime({ ...request, patch: { harness: 'claude-code', model: 'claude' } })).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(target().pendingProfile).toBeNull();
  });

  it('fences pending intent ABA inside persistence before its side effect', async () => {
    const { service, deps, target } = setup();
    vi.mocked(deps.persist).mockImplementationOnce(async (_id, profile, assertCurrent) => {
      await Promise.resolve();
      target().pendingRevision += 2;
      assertCurrent();
      target().profile = profile;
    });
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(target().profile.model).toBe('old');
    expect(deps.persist).toHaveBeenCalledTimes(1);
    expect(deps.retireLocal).not.toHaveBeenCalled();
  });

  it('does not overwrite a newer intent while compensating a partial local apply', async () => {
    const { service, deps, target } = setup();
    vi.mocked(deps.applyLocal).mockRejectedValueOnce(new Error('partial apply'));
    vi.mocked(deps.retireLocal).mockImplementationOnce(async (_id, assertCurrent) => {
      await Promise.resolve();
      target().pendingRevision += 1;
      assertCurrent();
    });
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(deps.persist).toHaveBeenCalledTimes(1);
    expect(await service.getSessionRuntimeConfiguration({ targetSessionId: 'target' })).toMatchObject({ ok: true, recoveryRequired: true });
  });

  it('fences unknown post-commit state if the confirmation read fails', async () => {
    const { service, deps } = setup();
    const read = vi.mocked(deps.read).getMockImplementation()!;
    vi.mocked(deps.read).mockImplementationOnce(read).mockImplementationOnce(read).mockRejectedValueOnce(new Error('read failed'));
    expect(await service.setSessionRuntime(request)).toMatchObject({ ok: false, errorCode: 'RECOVERY_REQUIRED' });
    expect(await service.getSessionRuntimeConfiguration({ targetSessionId: 'target' })).toMatchObject({ ok: true, recoveryRequired: true });
  });

  it('rejects missing generation, empty patches and harness without model', async () => {
    const { service, deps } = setup();
    for (const params of [
      { ...request, expectedGeneration: undefined },
      { ...request, patch: {} },
      { ...request, patch: { harness: 'claude-code' } },
    ]) expect(await service.setSessionRuntime(params as typeof request)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(deps.persist).not.toHaveBeenCalled();
  });
});
