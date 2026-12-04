import { readFileSync } from 'node:fs';
import * as ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const source = ts.createSourceFile('register.ts', readFileSync(new URL('../register.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
function nodes(predicate: (node: ts.Node) => boolean) {
  const found: ts.Node[] = [];
  function visit(node: ts.Node) { if (predicate(node)) found.push(node); ts.forEachChild(node, visit); }
  visit(source);
  return found;
}
function unique(predicate: (node: ts.Node) => boolean) {
  const found = nodes(predicate);
  expect(found).toHaveLength(1);
  return found[0]!;
}
function evaluate<T>(text: string, bindings: Record<string, unknown>): T {
  const js = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings)) as T;
}
function productionFunction<T>(name: string, bindings: Record<string, unknown>): T {
  const node = unique((n) => ts.isFunctionDeclaration(n) && n.name?.text === name);
  return evaluate(`${node.getText(source).replace(/^export\s+/, '')}\nreturn ${name};`, bindings);
}
function property<T>(owner: string, name: string, bindings: Record<string, unknown>): T {
  const node = unique((n) => (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === owner && !!n.initializer && n.initializer.kind !== ts.SyntaxKind.NullKeyword)
    || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.left.getText(source) === owner));
  const init = ts.isVariableDeclaration(node) ? node.initializer! : (node as ts.BinaryExpression).right;
  const object = ts.isCallExpression(init) ? init.arguments[0]! : init;
  if (!ts.isObjectLiteralExpression(object)) throw new Error(`No object ${owner}`);
  const prop = object.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText(source) === name) as ts.PropertyAssignment;
  if (!prop) throw new Error(`No property ${owner}.${name}`);
  return evaluate(`return (${prop.initializer.getText(source)});`, bindings);
}

describe('Orca task production authority wiring D1943', () => {
  it.each(['SESSION_ENABLE_ORCA', 'SESSION_DISABLE_ORCA', 'WORKER_CREATE', 'WORKER_SWITCH_FOCUS', 'TEAM_END'])('rejects an untrusted UI sender before reading arguments at %s', async (channel) => {
    const node = unique((n) => ts.isCallExpression(n) && n.expression.getText(source) === 'ipcMain.handle' && n.arguments[0]?.getText(source) === `MAKER_INVOKE.${channel}`) as ts.CallExpression;
    const trusted = vi.fn(() => { throw new Error('untrusted'); });
    const handler = evaluate<(event: unknown) => Promise<unknown>>(`return (${node.arguments[1]!.getText(source)});`, { assertTrustedAppRendererEvent: trusted });
    await expect(handler({})).rejects.toThrow('untrusted');
    expect(trusted).toHaveBeenCalledOnce();
  });

  it('does not wait for a cold runtime when switching focus and carries authority into background resume', async () => {
    const guard = vi.fn(async () => undefined);
    const target = { id: 'worker', sessionId: 'session', teamId: 'team', status: 'idle' };
    const background = vi.fn();
    const focus = vi.fn(async () => undefined);
    const run = productionFunction<(lead: string, worker: string) => Promise<unknown>>('switchOrcaWorkerFocus', {
      captureOrcaTaskAuthority: vi.fn(async () => guard), listWorkersByLead: async () => [target],
      findFocusTargetWorker: () => target, setWorkerFocus: focus,
      orcaWorkerResumeScheduler: { requestInBackground: background },
      broadcastToAllWindows: vi.fn(), MAKER_PUSH: { ORCA_WORKER_CHANGED: 'changed' },
    });
    await expect(run('lead', 'worker')).resolves.toEqual({ ok: true, workerId: 'worker' });
    expect(background).toHaveBeenCalledWith(target, guard);
    expect(focus).toHaveBeenCalledWith('team', 'worker');
  });

  it('does not mutate focus after authority changes during worker lookup', async () => {
    let current = true;
    const setFocus = vi.fn();
    const run = productionFunction<(lead: string, worker: string) => Promise<unknown>>('switchOrcaWorkerFocus', {
      captureOrcaTaskAuthority: async () => async () => { if (!current) throw new Error('revoked'); },
      listWorkersByLead: async () => { current = false; return []; }, setWorkerFocus: setFocus,
    });
    await expect(run('lead', 'worker')).rejects.toThrow('revoked');
    expect(setFocus).not.toHaveBeenCalled();
  });

  it('rechecks MCP start-team authority after asynchronous Full access confirmation', async () => {
    let current = true;
    const start = vi.fn();
    const guard = async () => { if (!current) throw new Error('confirmation revoked'); };
    const run = property<(params: unknown) => Promise<unknown>>('orcaCollabServiceHolder', 'startTeam', {
      captureOrcaTaskAuthority: async () => guard, assertLeadCollabProjectEnabled: async () => undefined,
      startOrcaTeamWithPermissionGate: async (params: unknown, deps: { startTeam(params: unknown): Promise<unknown> }) => {
        current = false;
        return deps.startTeam(params);
      },
      getWorkerPermissionModeFromCreationPrefs: () => 'auto', orcaLifecycleService: { startTeam: start },
    });
    await expect(run({ leadSessionId: 'lead' })).resolves.toMatchObject({ ok: false, message: 'confirmation revoked' });
    expect(start).not.toHaveBeenCalled();
  });

  it('rechecks ready-message authority inside the shared send lock before sending', async () => {
    let current = true;
    const send = vi.fn();
    const ready = property<(params: unknown, guard: () => Promise<void>) => Promise<void>>('orcaLifecycleService', 'sendWorkerReadyPlaceholder', {
      withSendToSessionLock: async (_id: string, operation: () => Promise<void>) => { current = false; return operation(); },
      maker: { getSession: () => ({ send }) },
    });
    await expect(ready({ workerSessionId: 'worker' }, async () => { if (!current) throw new Error('revoked'); })).rejects.toThrow('revoked');
    expect(send).not.toHaveBeenCalled();
  });

  it('passes the same guard to lifecycle creation and initial dispatch adapters', async () => {
    const guard = async () => undefined;
    const create = vi.fn(async () => ({ ok: true }));
    const dispatch = vi.fn(async () => ({ dispatched: false }));
    const createAdapter = property<(params: unknown, guard: () => Promise<void>) => Promise<unknown>>('orcaLifecycleService', 'createWorkerInTeam', { orcaWorkerCreationService: { createWorkerInTeam: create } });
    const sendAdapter = property<(params: unknown, guard: () => Promise<void>) => Promise<unknown>>('orcaLifecycleService', 'dispatchWorkerTask', { orcaTeamService: { dispatchWorkerTask: dispatch } });
    await createAdapter({ teamId: 'team' }, guard);
    await sendAdapter({ targetSessionId: 'worker' }, guard);
    expect(create).toHaveBeenCalledWith({ teamId: 'team' }, guard);
    expect(dispatch).toHaveBeenCalledWith({ targetSessionId: 'worker' }, guard);
  });

  it('cancels pending cold resumes before releasing owner session bindings', () => {
    const calls: string[] = [];
    const release = productionFunction<() => void>('releaseSessionBindingsForOwnerBoundary', {
      cancelOrcaWorkerResumesForOwnerBoundary: () => calls.push('cancel'),
      clearWorkerCreationSelectionCache: () => calls.push('clear'),
      wiredSessionsById: new Map([['worker', {}]]), releaseWiredSessionRegistration: () => calls.push('release'),
    });
    release();
    expect(calls).toEqual(['cancel', 'clear', 'release']);
  });

  it('cancels cold resumes before taking each worker send lock and completes its own ended team', async () => {
    let active: { id: string } | null = { id: 'team' };
    const calls: string[] = [];
    const run = productionFunction<(lead: string) => Promise<unknown>>('disableOrcaInternal', {
      captureOrcaTaskAuthority: async () => async () => undefined,
      getActiveTeamByLead: async () => active,
      listWorkersByLead: async () => [{ id: 'worker', sessionId: 'session', teamId: 'team' }],
      orcaWorkerResumeScheduler: { cancel: () => calls.push('cancel') },
      withSendToSessionLock: async (_id: string, operation: () => Promise<void>) => { calls.push('lock'); return operation(); },
      orcaTeamService: { clearAutoBridgeState() {} }, maker: { getSession: () => null },
      cleanupPendingInteractionsForSession() {}, forgetKnownOrcaWorkerSession() {},
      markTeamEnded: async () => { active = null; calls.push('ended'); }, markWorkersStatusByTeam: async () => calls.push('workers'),
      captureSessionRecycleScope: () => ({}), archiveWorkersByTeam: async () => [],
      clearLeadOrcaRoleState: async (_id: string, guard: () => Promise<void>) => { await guard(); calls.push('clear'); },
      log: { info() {} },
    });
    await expect(run('lead')).resolves.toEqual({ ok: true });
    expect(calls).toEqual(['cancel', 'lock', 'ended', 'workers', 'clear']);
  });
});
