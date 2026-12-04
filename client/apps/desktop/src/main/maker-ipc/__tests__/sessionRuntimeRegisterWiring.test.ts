import { readFileSync } from 'node:fs';
import * as ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { createSessionRuntimeService, type SessionRuntimeServiceDeps } from '../sessionRuntimeService.js';
import { createPendingAgentSwitchRegistry, performSessionAgentSwitch } from '../sessionAgentSwitchHandler.js';
import { isAwbBackedSession } from '../../../shared/awbProfile.js';

const source = ts.createSourceFile('register.ts', readFileSync(new URL('../register.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
function runtimeDeps(bindings: Record<string, unknown>): SessionRuntimeServiceDeps {
  const matches: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'createSessionRuntimeService') matches.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(matches).toHaveLength(1);
  const expression = matches[0]!.arguments[0]!.getText(source);
  const output = ts.transpileModule(`return (${expression});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), output)(...Object.values(bindings));
}
function setup(workingDir = '/repo', agentKind = 'codex') {
  let owner = 'owner-1';
  let provider: string | null = 'old-provider';
  const row = { id: 'target', status: 'active', agentKind, model: 'old', providerId: provider,
    effort: 'high', fastMode: false, source: null, workingDir, remoteHostId: null, orcaRole: null, sdkSessionId: null };
  let live: any = { model: 'old', agentKind, isTurnRunning: () => false,
    setModel: vi.fn(async () => {}), setEffort: vi.fn(async () => {}), setFastMode: vi.fn(async () => {}) };
  const originalLive = live;
  const write = vi.fn(async (patch: Record<string, unknown>) => Object.assign(row, patch));
  const db = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [structuredClone(row)] }) }) }),
    update: () => ({ set: (patch: Record<string, unknown>) => ({ where: () => write(patch) }) }),
  };
  const agentSwitchPending = createPendingAgentSwitchRegistry();
  const nativeGuard = vi.fn(async () => undefined);
  const lock = vi.fn(async (_id: string, run: () => Promise<unknown>) => run());
  const close = vi.fn(async () => { live = null; });
  const deps = runtimeDeps({
    captureDataOwnerBroadcastScope: () => ({ ownerScopeKey: owner }),
    withSendToSessionLock: lock, agentSwitchPending,
    getDbClient: () => ({ drizzle: db }), sessions: new Proxy({}, { get: (_target, key) => key }), eq: () => true,
    dbToMakerAgentKind: (kind: string) => kind === 'cc' ? 'claude-code' : kind,
    makerToDbAgentKind: (kind: string) => kind === 'claude-code' ? 'cc' : kind,
    isSessionInTurn: () => false, isAwbBackedSession, AWB_PROVIDER_ID: 'awb-server',
    assertModelRouteUsable: nativeGuard,
    resolveScheduledModelSelectionLive: vi.fn(async (profile) => profile),
    maker: { getSession: () => live, closeSession: close },
    getSessionProvider: () => provider, setSessionProvider: (_id: string, value: string | null) => { provider = value; },
    setSessionEffort: vi.fn(), setSessionFastMode: vi.fn(), broadcastSessionPatched: vi.fn(),
    withRehydrateCloseSuppressed: async (_id: string, run: () => Promise<void>) => run(),
    clearPendingCredentialSwitchForSession: vi.fn(),
    performSessionAgentSwitch,
    agentSwitchDeps: { withSessionLock: lock, assertModelRouteUsable: nativeGuard,
      getSessionRow: async () => structuredClone(row), pendingSwitches: agentSwitchPending,
      supersedePendingCredentialSwitch: vi.fn(), onPendingSwitchChanged: vi.fn(), log: { info: vi.fn(), warn: vi.fn() } },
    sql: () => '',
  });
  return { deps, row, write, close, originalLive, nativeGuard, lock, pending: agentSwitchPending,
    changeOwner: () => { owner = 'owner-2'; } };
}

describe('production register runtime assembly', () => {
  it.each(['awb://workspace/project', 'ssh://host/project'])('%s persists complete profiles for both engines without live setters', async (workingDir) => {
    for (const kind of ['cc', 'codex']) {
      const h = setup(workingDir, kind);
      const service = createSessionRuntimeService(h.deps);
      expect(await service.setSessionRuntime({ targetSessionId: 'target', expectedGeneration: 0,
        patch: { model: 'new', effort: 'low', fastMode: true } })).toMatchObject({ ok: true, effectiveBoundary: 'next_send' });
      expect(h.write).toHaveBeenCalledWith(expect.objectContaining({ agentKind: kind, model: 'new', providerId: 'awb-server', effort: 'low', fastMode: true }));
      expect(h.originalLive.setModel).not.toHaveBeenCalled();
      expect(h.close).not.toHaveBeenCalled();
      expect(h.nativeGuard).not.toHaveBeenCalled();
    }
  });
  it.each(['claude-code', 'codex'] as const)('calls real local %s Session setters with the resolved profile', async (agentKind) => {
    const h = setup('/repo', agentKind);
    await h.deps.applyLocal('target', { agentKind, model: 'new', providerId: 'old-provider', effort: 'low', fastMode: true }, () => {});
    expect(h.originalLive.setModel).toHaveBeenCalled();
    expect(h.originalLive.setEffort).toHaveBeenCalledWith('low');
    expect(h.originalLive.setFastMode).toHaveBeenCalledWith(true);
  });
  it('closes a changed provider instead of hot-switching its route', async () => {
    const h = setup();
    expect(await h.deps.applyLocal('target', { agentKind: 'codex', model: 'new', providerId: 'new-provider', effort: 'low', fastMode: false }, () => {})).toMatchObject({ status: 'deferred' });
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.originalLive.setModel).not.toHaveBeenCalled();
  });
  it('does not close an active local turn when its provider changes', async () => {
    const h = setup();
    h.originalLive.isTurnRunning = () => true;
    await expect(h.deps.applyLocal('target', { agentKind: 'codex', model: 'new', providerId: 'new-provider', effort: 'low', fastMode: false }, () => {})).rejects.toThrow('正在运行');
    expect(h.close).not.toHaveBeenCalled();
    expect(h.originalLive.setModel).not.toHaveBeenCalled();
  });
  it('does not retire an active turn during compensation', async () => {
    const h = setup();
    h.originalLive.isTurnRunning = () => true;
    await expect(h.deps.retireLocal('target', () => {})).rejects.toThrow('正在运行');
    expect(h.close).not.toHaveBeenCalled();
  });
  it('stages through the existing handoff without reacquiring the send lock', async () => {
    const h = setup('awb://workspace/project');
    expect(await createSessionRuntimeService(h.deps).setSessionRuntime({ targetSessionId: 'target', expectedGeneration: 0,
      patch: { harness: 'claude-code', model: 'new' } })).toMatchObject({ ok: true, status: 'deferred' });
    expect(h.pending.get('target')).toMatchObject({ targetAgentKind: 'claude-code', model: 'new', providerId: 'awb-server' });
    expect(h.lock).toHaveBeenCalledTimes(1);
    expect(h.write).not.toHaveBeenCalled();
  });
  it('fences pending ABA during async handoff lookup before publishing an intent', async () => {
    const h = setup();
    const current = () => { if (h.pending.revision!('target') !== 0) throw new Error('stale pending'); };
    h.nativeGuard.mockImplementationOnce(async () => { h.pending.clear('target'); return undefined; });
    await expect(h.deps.stageHarness('target', { agentKind: 'claude-code', model: 'new', providerId: 'old-provider', effort: 'low', fastMode: false }, current)).rejects.toThrow('stale pending');
    expect(h.pending.get('target')).toBeUndefined();
  });
  it('rechecks pending revision between native route admission and live resolution', async () => {
    const h = setup();
    h.nativeGuard.mockImplementationOnce(async () => { h.pending.clear('target'); return undefined; });
    await expect(h.deps.resolve({ agentKind: 'codex', model: 'new', providerId: 'old-provider', effort: 'low', fastMode: false },
      { awbBacked: false, targetSessionId: 'target' })).rejects.toThrow('pending');
  });
  it('encodes a cleared effort without violating the non-null session column', async () => {
    const h = setup();
    await h.deps.persist('target', { agentKind: 'codex', model: 'new', providerId: null, effort: null, fastMode: false }, () => {});
    expect(h.write).toHaveBeenCalledWith(expect.objectContaining({ effort: '' }));
    expect((await h.deps.read('target'))?.profile.effort).toBeNull();
  });
  it('rechecks the callback immediately before SQL writes', async () => {
    const h = setup();
    await expect(h.deps.persist('target', { agentKind: 'codex', model: 'new', providerId: null, effort: null, fastMode: false }, () => { throw new Error('stale owner'); })).rejects.toThrow('stale owner');
    expect(h.write).not.toHaveBeenCalled();
  });
  it('stops remaining local mutations after an async owner transition', async () => {
    const h = setup();
    h.originalLive.setModel.mockImplementationOnce(async () => { h.changeOwner(); });
    expect(await createSessionRuntimeService(h.deps).setSessionRuntime({ targetSessionId: 'target', expectedGeneration: 0, patch: { model: 'new' } })).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(h.originalLive.setEffort).not.toHaveBeenCalled();
    expect(h.originalLive.setFastMode).not.toHaveBeenCalled();
    expect(h.close).not.toHaveBeenCalled();
  });
});
