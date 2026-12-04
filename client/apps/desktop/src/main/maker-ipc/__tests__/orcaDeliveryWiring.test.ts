import { readFileSync } from 'node:fs';

import Database from 'better-sqlite3';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Session } from '../../../../../../packages/maker-core/src/session.js';

import { visibleMessageTextForConversationSearch } from '../../localDb/conversationSearch.pure.js';
import { messages, orcaTeams, sessions } from '../../localDb/schema.js';
import { AcceptedCallbackDispatchCancelled, runAcceptedCallback } from '../acceptedCallbackRunner.js';
import { readOrcaWorkerOutputReadOnly, type OrcaDiagnosticsDeps } from '../orcaDiagnostics.js';
import {
  captureOrcaDeliveryBaselines,
  createOrcaTeamService,
  evaluateOrcaDeliveryScope,
  type OrcaTeamServiceDeps,
  type OrcaWorkerRecordSnapshot,
} from '../orcaTeamService.js';
import * as turnErrorQuery from '../orcaTurnErrorQuery.js';

const dbState = vi.hoisted(() => ({ current: null as { drizzle: ReturnType<typeof drizzle> } | null }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => dbState.current }));

// Parse declarations and property initializers, then execute their unchanged production bodies.
// Only host dependencies are injected; delivery decisions and SQL remain production code.
const registerSource = ts.createSourceFile('register.ts',
  readFileSync(new URL('../register.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);

function findNode<T extends ts.Node>(predicate: (node: ts.Node) => node is T): T {
  const found: T[] = [];
  const visit = (node: ts.Node): void => {
    if (predicate(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(registerSource);
  if (found.length !== 1) throw new Error(`Expected one production declaration, found ${found.length}`);
  return found[0]!;
}

function declaration(name: string): ts.FunctionDeclaration {
  return findNode((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === name);
}

const teamInitializer = findNode((node): node is ts.VariableDeclaration =>
  ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'orcaTeamService').initializer;
if (!teamInitializer || !ts.isCallExpression(teamInitializer)) throw new Error('Expected Orca service factory call');
const teamDeps = teamInitializer.arguments[0];
if (!teamDeps || !ts.isObjectLiteralExpression(teamDeps)) throw new Error('Expected production Orca dependencies');
const teamProperties = teamDeps.properties;

function callback(name: string): ts.Expression {
  const property = teamProperties.find((node) =>
    ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === name);
  if (!property || !ts.isPropertyAssignment(property)) throw new Error(`Missing production callback ${name}`);
  return property.initializer;
}

function evaluate<T>(source: string, bindings: Record<string, unknown>): T {
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), compiled)(...Object.values(bindings)) as T;
}

function productionFunction<T>(name: string, bindings: Record<string, unknown>): T {
  return evaluate<T>(`${declaration(name).getText(registerSource)}\nreturn ${name};`, bindings);
}

function productionCallback<T>(name: string, bindings: Record<string, unknown>): T {
  return evaluate<T>(`return (${callback(name).getText(registerSource)});`, bindings);
}

function diagnosticImportBindings(): Record<string, unknown> {
  const imported = findNode((node): node is ts.ImportDeclaration =>
    ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
    && node.moduleSpecifier.text === './orcaTurnErrorQuery.js');
  const named = imported.importClause?.namedBindings;
  if (!named || !ts.isNamedImports(named)) throw new Error('Expected named turn-error query imports');
  return Object.fromEntries(named.elements.map((element) => {
    const exported = (element.propertyName ?? element.name).text;
    const value = Reflect.get(turnErrorQuery, exported);
    if (typeof value !== 'function') throw new Error(`Missing production query export ${exported}`);
    return [element.name.text, value];
  }));
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function createLiveSession() {
  let plan = false;
  let planSwitch: ((enabled: boolean) => Promise<void>) | undefined;
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
  const session = new Session({
    id: 'lead-1', agentKind: 'codex', workDir: 'C:\\repo', permissionMode: 'bypassPermissions',
    capabilities: {
      planMode: { supported: true }, setPermissionModeMidSession: { supported: true },
      permissionModes: [{ id: 'bypassPermissions' }, { id: 'ask' }],
    } as ConstructorParameters<typeof Session>[0]['capabilities'],
    handle: {
      id: 'lead-sdk', agentKind: 'codex', model: 'gpt-5.4',
      setInteractionResolver() {}, getPlanMode: () => plan,
      async setPlanMode(enabled: boolean) { await planSwitch?.(enabled); plan = enabled; },
      async setPermissionMode() {}, async close() {}, async detach() {},
    } as unknown as ConstructorParameters<typeof Session>[0]['handle'],
    logger, turnStallMs: 0,
  });
  return { session, setPlanSwitch: (fn: typeof planSwitch) => { planSwitch = fn; } };
}

const worker: OrcaWorkerRecordSnapshot = {
  id: 'worker-1', teamId: 'team-1', leadSessionId: 'lead-1', sessionId: 'worker-session-1',
  status: 'idle', label: 'developer', role: 'Developer', focused: false, idleSince: null,
  session: { title: 'Worker', agentKind: 'codex', model: 'gpt-5.4', effort: null,
    permissionMode: 'bypassPermissions', fastMode: false },
};

type DeliveryGuard = () => Promise<void>;
let sqlite: Database.Database;
let queryCount: number;
let queryHooks: Map<number, () => void>;
let liveSessions: Session[];

beforeEach(() => {
  queryCount = 0;
  queryHooks = new Map();
  liveSessions = [];
  sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL,
      cleared_at INTEGER, permission_mode TEXT NOT NULL, plan_mode_enabled INTEGER NOT NULL);
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT NOT NULL,
      status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL, rewind_at INTEGER);
    INSERT INTO sessions VALUES ('lead-1', 'active', NULL, 'bypassPermissions', 0);
    INSERT INTO sessions VALUES ('worker-session-1', 'active', NULL, 'bypassPermissions', 0);
    INSERT INTO orca_teams VALUES ('team-1', 'lead-1', 'active', 1, 1);
  `);
  dbState.current = { drizzle: drizzle(sqlite, { schema: { sessions, messages, orcaTeams }, logger: {
    logQuery() {
      const hook = queryHooks.get(++queryCount);
      if (hook) queueMicrotask(hook);
    },
  } }) };
});

afterEach(async () => {
  await Promise.all(liveSessions.map((session) => session.close()));
  sqlite.close();
  dbState.current = null;
});

function createHost() {
  const runtime = createLiveSession();
  liveSessions.push(runtime.session);
  let live: Session | null = runtime.session;
  let epoch: { client: NonNullable<typeof dbState.current> } | null = { client: dbState.current! };
  let boundaryPending = false;
  const bindings = {
    getDbClient: () => dbState.current,
    getCurrentDbClientSnapshot: () => epoch,
    isAppSessionBoundaryPending: () => boundaryPending,
    maker: { getSession: (id: string) => id === 'lead-1' ? live : null },
    sessions, messages, orcaTeams, and, desc, eq, isNull,
    captureOrcaDeliveryBaselines, evaluateOrcaDeliveryScope,
  };
  const readTeam = productionFunction<OrcaDiagnosticsDeps['readActiveTeam']>('readActiveOrcaTeamByLeadReadOnly', bindings);
  const capture = productionCallback<(leadSessionId: string) => Promise<DeliveryGuard>>('captureDeliveryAuthority', {
    ...bindings, getActiveTeamByLead: readTeam,
  });
  return {
    ...runtime, bindings, readTeam, capture,
    replaceEpoch: () => { epoch = { client: dbState.current! }; },
    removeEpoch: () => { epoch = null; },
    startAccountSwitch: () => { boundaryPending = true; },
    releaseRuntime: () => { live = null; },
  };
}

describe('production register Orca delivery wiring', () => {
  it('constructs diagnostics deps with the actual imported readLatestTurnError and reads a real worker tail error', async () => {
    const h = createHost();
    sqlite.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, NULL)')
      .run('error-1', 'error-1', worker.sessionId, 'error', JSON.stringify({ message: 'vendor failed' }), 1000);
    const deps = productionFunction<() => OrcaDiagnosticsDeps>('createOrcaDiagnosticsDeps', {
      ...h.bindings, ...diagnosticImportBindings(),
      readActiveOrcaTeamByLeadReadOnly: h.readTeam,
      listWorkersByLead: async () => [{ ...worker, updatedAt: '2026-10-30T00:00:00Z',
        session: { ...worker.session, workingDir: 'C:\\repo' } }],
      orcaSessionStatus: productionFunction('orcaSessionStatus', h.bindings),
      readLatestWorkerAssistantMessage: productionFunction('readLatestWorkerAssistantMessage', {
        ...h.bindings, visibleMessageTextForConversationSearch,
      }),
    })();
    expect(deps.readLatestTurnError).toBe(turnErrorQuery.readLatestWorkerTurnError);
    await expect(readOrcaWorkerOutputReadOnly(deps, 'lead-1', worker.id)).resolves.toMatchObject({
      ok: true, turnError: { message: 'vendor failed', createdAt: '1970-01-01T00:00:01.000Z' },
    });
    sqlite.prepare('UPDATE sessions SET cleared_at = 1000 WHERE id = ?').run(worker.sessionId);
    await expect(readOrcaWorkerOutputReadOnly(deps, 'lead-1', worker.id)).resolves.toMatchObject({ ok: true, turnError: null });
  });

  it('accepts unchanged DB, team and real Session baselines, including a no-op Plan selection', async () => {
    const h = createHost();
    const guard = await h.capture('lead-1');
    await h.session.setPlanMode(false);
    expect(h.session.stablePlanModeState).toEqual({ enabled: false, generation: 0 });
    await expect(guard()).resolves.toBeUndefined();
    h.releaseRuntime();
    await expect(guard()).resolves.toBeUndefined();
  });

  it.each(['storage-unavailable', 'account-switching', 'team-ended'] as const)('fails closed at capture for %s', async (reason) => {
    const h = createHost();
    if (reason === 'storage-unavailable') h.removeEpoch();
    if (reason === 'account-switching') h.startAccountSwitch();
    if (reason === 'team-ended') sqlite.exec("UPDATE orca_teams SET status = 'completed'");
    await expect(h.capture('lead-1')).rejects.toThrow(reason === 'storage-unavailable'
      ? 'HOST_NOT_READY: task storage unavailable' : reason === 'account-switching'
        ? 'HOST_NOT_READY: account is switching' : 'team is no longer active');
  });

  it.each([
    ['capture session read', 1], ['capture team read', 2],
    ['validation team read', 3], ['validation session read', 4],
  ] as const)('rejects a delivery epoch replaced across await at %s', async (_boundary, query) => {
    const h = createHost();
    queryHooks.set(query, h.replaceEpoch);
    if (query <= 2) await expect(h.capture('lead-1')).rejects.toThrow('PERMISSION_DENIED: account changed');
    else {
      const guard = await h.capture('lead-1');
      await expect(guard()).rejects.toThrow('PERMISSION_DENIED: account changed');
    }
    expect(queryCount).toBe(query);
  });

  it.each(['ended', 'replaced'] as const)('revokes captured team ownership when the team is %s', async (change) => {
    const h = createHost();
    const guard = await h.capture('lead-1');
    sqlite.exec("UPDATE orca_teams SET status = 'completed'");
    if (change === 'replaced') sqlite.exec("INSERT INTO orca_teams VALUES ('team-2', 'lead-1', 'active', 2, 2)");
    await expect(guard()).rejects.toThrow('PERMISSION_DENIED: Orca team ownership changed');
  });

  it.each(['clear', 'delete', 'missing'] as const)('cancels authority when the persisted task changes by %s', async (change) => {
    const h = createHost();
    const guard = await h.capture('lead-1');
    sqlite.exec(change === 'clear' ? "UPDATE sessions SET cleared_at = 100 WHERE id = 'lead-1'"
      : change === 'delete' ? "UPDATE sessions SET status = 'deleted' WHERE id = 'lead-1'"
        : "DELETE FROM sessions WHERE id = 'lead-1'");
    await expect(guard()).rejects.toThrow('PERMISSION_DENIED: Orca task is no longer deliverable');
  });

  it('rechecks the account switch boundary after the final DB await', async () => {
    const h = createHost();
    const guard = await h.capture('lead-1');
    queryHooks.set(4, h.startAccountSwitch);
    await expect(guard()).rejects.toThrow('HOST_NOT_READY: account is switching');
  });

  it('cancels old authority after real Session Plan toggles return to the captured value', async () => {
    const h = createHost();
    const guard = await h.capture('lead-1');
    await h.session.setPlanMode(true);
    await h.session.setPlanMode(false);
    expect(h.session.stablePlanModeState).toEqual({ enabled: false, generation: 2 });
    await expect(guard()).rejects.toThrow('PERMISSION_DENIED: Task permissions changed before delivery');
  });

  it('cancels old authority after real Session permission toggles return to the captured value', async () => {
    const h = createHost();
    const guard = await h.capture('lead-1');
    await h.session.setPermissionMode('ask');
    await h.session.setPermissionMode('bypassPermissions');
    expect(h.session.stablePermissionModeState).toEqual({ mode: 'bypassPermissions', generation: 2 });
    await expect(guard()).rejects.toThrow('PERMISSION_DENIED: Task permissions changed before delivery');
  });

  it('fails closed while a real Plan RPC is pending and after its rejected generation settles', async () => {
    const h = createHost();
    const guard = await h.capture('lead-1');
    const rpc = deferred();
    h.setPlanSwitch(() => rpc.promise);
    const switching = h.session.setPlanMode(true);
    const rejected = expect(switching).rejects.toThrow('Plan RPC failed');
    expect(h.session.stablePlanModeState).toBeNull();
    await expect(guard()).rejects.toThrow('PERMISSION_DENIED: Task permissions are changing');
    rpc.reject(new Error('Plan RPC failed'));
    await rejected;
    expect(h.session.stablePlanModeState).toEqual({ enabled: false, generation: 1 });
    await expect(guard()).rejects.toThrow('PERMISSION_DENIED: Task permissions changed before delivery');
  });

  it('keeps runtime and persisted baselines separate after releasing a real Session', async () => {
    const h = createHost();
    const guard = await h.capture('lead-1');
    await h.session.setPlanMode(true);
    await h.session.setPlanMode(false);
    h.releaseRuntime();
    await expect(guard()).resolves.toBeUndefined();
    sqlite.exec("UPDATE sessions SET plan_mode_enabled = 1 WHERE id = 'lead-1'");
    await expect(guard()).rejects.toThrow('PERMISSION_DENIED: Task permissions changed before delivery');
  });

  it.each(['team-ownership', 'clear', 'Plan-generation'] as const)(
    'propagates %s revocation as accepted cancellation through the actual service and register adapter', async (revocation) => {
      const h = createHost();
      const mutations: string[] = [];
      let queuedAcceptance: (() => void | Promise<void>) | undefined;
      const adapter = productionCallback<OrcaTeamServiceDeps['dispatchWorkerMessage']>('dispatchWorkerMessage', {
        dispatchOrEnqueueOrcaInterAgentMessage: async (params: {
          onAccepted?: () => void | Promise<void>;
        }) => {
          queuedAcceptance = params.onAccepted;
          return { ok: true, mode: 'queued', clientId: 'queued-1',
            dispatchOutcome: { kind: 'session-dispatch', source: 'orca', dispatched: true, wakeKind: 'queued' } };
        },
      });
      const deps = {
        captureDeliveryAuthority: h.capture,
        getWorkerLinkBySessionId: async () => ({ workerId: worker.id, teamId: worker.teamId,
          workerSessionId: worker.sessionId, leadSessionId: worker.leadSessionId }),
        listWorkersByLead: async () => [worker],
        getLiveSession: () => ({ isTurnRunning: () => false }),
        getManualInterrupt: () => ({ reason: 'user-stop' }),
        clearManualInterrupt: () => { mutations.push('clear-interrupt'); },
        updateWorkerStatus: async () => { mutations.push('running'); },
        dispatchWorkerMessage: adapter,
        log: { info() {}, warn() {} },
      } as unknown as OrcaTeamServiceDeps;
      const service = createOrcaTeamService(deps);
      await expect(service.dispatchWorkerTask({ targetSessionId: worker.sessionId, message: 'work',
        dispatchMeta: { source: 'orca', context: 'production-wiring-test' } })).resolves.toMatchObject({ queued: true });
      if (revocation === 'team-ownership') sqlite.exec("UPDATE orca_teams SET status = 'completed'");
      if (revocation === 'clear') sqlite.exec("UPDATE sessions SET cleared_at = 100 WHERE id = 'lead-1'");
      if (revocation === 'Plan-generation') {
        await h.session.setPlanMode(true);
        await h.session.setPlanMode(false);
      }
      expect(queuedAcceptance).toBeTypeOf('function');
      const vendor = vi.fn();
      const delivery = async () => {
        await runAcceptedCallback(queuedAcceptance, worker.sessionId, 'queued-1', { warn() {} });
        vendor();
      };
      await expect(delivery()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
      expect(vendor).not.toHaveBeenCalled();
      expect(mutations).toEqual([]);
    });
});
