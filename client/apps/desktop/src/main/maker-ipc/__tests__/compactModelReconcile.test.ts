import { readFileSync } from 'node:fs';
import * as ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { isAwbBackedSession } from '../../../shared/awbProfile.js';
import { liveSessionNeedsModelRebuild } from '../../awb/sessionModelStale.js';

// Exercise the production history runtime with a saved model change and a live Codex thread.
const source = ts.createSourceFile('register.ts', readFileSync(new URL('../register.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
function readHistoryRuntime(bindings: Record<string, unknown>) {
  let runtime: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left) && node.left.text === 'historyRuntime') runtime = node.right;
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!runtime) throw new Error('Missing historyRuntime assignment');
  const expression = runtime.getText(source).replace("await import('../awb/chatTransport.js')", 'chatTransport');
  const compiled = ts.transpileModule(`return (${expression});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(bindings), compiled)(...Object.values(bindings));
}

function setup(workDir: string, model: string, busy = false) {
  const row = { status: 'active', workingDir: workDir, model: 'model-b', agentKind: 'codex' };
  const original = { id: 'task', workDir, model, agentKind: row.agentKind, isTurnRunning: () => busy };
  let live: typeof original | undefined = original;
  const compact = vi.fn(async () => live?.model);
  const close = vi.fn(async () => { live = undefined; });
  const bootstrap = vi.fn(async (options: { model: string }) => {
    const session = { ...original, model: options.model };
    live = session;
    return { session };
  });
  const runtime = readHistoryRuntime({
    withSendToSessionLock: async (_id: string, action: () => Promise<unknown>) => action(),
    maker: { getSession: () => live, closeSession: close },
    isAwbBackedSession, liveSessionNeedsModelRebuild, getAwbModelIdsSnapshot: () => ['model-a', 'model-b'],
    withRehydrateCloseSuppressed: async (_id: string, action: () => Promise<unknown>) => action(),
    getDbClient: () => ({ drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }) } }),
    sessions: { id: 'id' }, eq: () => true,
    throwIpcError: (_code: string, message: string) => { throw new Error(message); },
    dbToMakerAgentKind: (kind: string) => kind,
    reconstructSshProjectWorkingDir: () => null,
    claudeResumeSessionId: () => undefined,
    chatTransport: { readAwbNativeHistoryResumeId: async () => 'original-thread' },
    AWB_PROVIDER_ID: 'awb-server',
    buildCreateOptsWithStderr: (options: unknown) => options,
    permissionModeOrAsk: () => 'ask',
    checkWorkDirExists: async () => true, synthesizeOrcaVendorOptionsFromDb: async () => {},
    readSessionExtraDirsFromDb: async () => [], ensureRemoteReadyForSessionStart: async () => {},
    bootstrapSession: bootstrap, markOrcaRoleIfNeeded: async () => {},
  });
  return { compact, close, bootstrap, run: () => runtime('task', compact, { reconcileCodexModel: true }, () => {}) };
}

describe('manual Codex compaction runtime', () => {
  it.each(['awb://workspace', 'ssh://host/repo'])('resumes the same %s thread with the selected model before compacting', async (workDir) => {
    const task = setup(workDir, 'model-a');
    await expect(task.run()).resolves.toBe('model-b');
    expect(task.bootstrap).toHaveBeenCalledWith(expect.objectContaining({
      model: 'model-b', resumeSessionId: 'original-thread', requireNativeResume: true,
    }), expect.any(Function), expect.any(Function));
    expect(task.close.mock.invocationCallOrder[0]).toBeLessThan(task.bootstrap.mock.invocationCallOrder[0]);
    expect(task.close).toHaveBeenCalledTimes(1);
    expect(task.bootstrap.mock.invocationCallOrder[0]).toBeLessThan(task.compact.mock.invocationCallOrder[0]);
  });

  it('reuses an idle thread with the same model', async () => {
    const task = setup('awb://workspace', 'model-b');
    await expect(task.run()).resolves.toBe('model-b');
    expect(task.close).not.toHaveBeenCalled();
    expect(task.bootstrap).not.toHaveBeenCalled();
  });

  it('leaves an active turn intact if its model is stale', async () => {
    const task = setup('awb://workspace', 'model-a', true);
    await expect(task.run()).rejects.toThrow('already running a turn');
    expect(task.close).not.toHaveBeenCalled();
    expect(task.compact).not.toHaveBeenCalled();
  });
});
