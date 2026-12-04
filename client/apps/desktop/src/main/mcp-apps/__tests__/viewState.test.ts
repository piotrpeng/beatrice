// Modified by the Kwork project.
import { readFileSync, readdirSync } from 'node:fs';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { tx } from '../../localDb/worker/opHandlers/tx.js';
import type { AppConnection } from '../connection.js';
import { McpAppsHost, appServerRevision } from '../host.js';
import { VIEW_STATE_CAPABILITY, VIEW_STATE_KEY, VIEW_STATE_METHOD, viewStateSnapshot } from '../viewState.js';
import { createViewStateStorage } from '../viewStateStore.js';

const taskId = 'task';
const cardId = 'card';
const caller = 'renderer:1';
const config = { id: 'example', transport: 'stdio' as const, command: 'node' };
const revisionKey = 'persistent owner key for tests';
const resourceUri = 'ui://form';
const tool = {
  name: 'form',
  inputSchema: { type: 'object' as const },
  _meta: { ui: { resourceUri } },
};
const record = {
  version: 1 as const,
  serverId: config.id,
  serverRevision: appServerRevision(config, revisionKey),
  resourceUri,
  tool,
  arguments: {},
  result: { content: [] },
};

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function fixture() {
  const database = new Database(':memory:');
  cleanup.push(() => { database.close(); });
  database.pragma('foreign_keys = ON');
  database.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, cleared_at INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, client_id TEXT, role TEXT, content TEXT,
      agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);`);
  const drizzleDir = new URL('../../../../drizzle/', import.meta.url);
  const migration = readdirSync(drizzleDir).find(file => file.endsWith('_mcp_app_view_state.sql'));
  if (!migration) throw new Error('Missing MCP App View State migration');
  database.exec(readFileSync(new URL(migration, drizzleDir), 'utf8'));
  database.prepare("INSERT INTO sessions VALUES (?, 'active', NULL)").run(taskId);
  database.prepare(`INSERT INTO messages VALUES ('message', ?, ?, 'assistant', ?, '{"mcpApp":true}', 1, NULL)`)
    .run(taskId, cardId, JSON.stringify({ mcpApp: record }));
  const client = {
    queryOne: async (sql: string, parameters: unknown[]) => database.prepare(sql).get(...parameters),
    tx: async (name: string, args: unknown) => tx(database, { name, args }),
  } as DbClient;
  const owner = {};
  const viewState = (sessionId: string, clientId: string) => createViewStateStorage(client, {
    sessionId, clientId, serverId: config.id, serverRevision: record.serverRevision, resourceUri, toolName: tool.name,
  }, () => {});
  const createHost = () => {
    const connection = {
      getClient: async () => ({ getServerCapabilities: () => ({}) }),
      tools: async () => [tool],
      resource: async () => ({
        result: { contents: [{ uri: resourceUri, mimeType: 'text/html;profile=mcp-app', text: '<html>form</html>' }] },
      }),
      listen: () => () => {},
      close: async () => {},
    } as unknown as AppConnection;
    const host = new McpAppsHost({
      owner: () => owner,
      config: () => config,
      revisionKey: () => revisionKey,
      readCard: async () => record,
      writeCard: async () => {},
      authorizeTool: async () => {},
      sendMessage: async () => {},
      connection: () => connection,
      viewState: (_owner, sessionId, clientId) => viewState(sessionId, clientId),
    });
    cleanup.push(() => host.reset());
    return host;
  };
  return { database, storage: viewState(taskId, cardId), createHost };
}

async function initialize(host: McpAppsHost, viewId: string, from = caller) {
  await host.dispatch(from, taskId, viewId, {
    jsonrpc: '2.0',
    id: 'init',
    method: 'ui/initialize',
    params: { protocolVersion: '2026-01-26', appInfo: { name: 'form', version: '1' }, appCapabilities: {} },
  });
  const events = await host.poll(from, taskId, viewId, 0);
  const init = events.find(({ message }) => message && 'id' in message && message.id === 'init');
  expect(init?.message).toMatchObject({ id: 'init', result: {} });
  await host.dispatch(from, taskId, viewId, { jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  return init!.message;
}

it('restores an acknowledged draft on the next local Host initialization only', async () => {
  const f = fixture();
  const first = f.createHost();
  const { viewId, viewStateSdk } = await first.open(caller, taskId, cardId, {});
  const initial = await initialize(first, viewId);
  expect(viewStateSdk).toBe(true);
  expect(initial).toMatchObject({ result: {
    hostCapabilities: { experimental: { [VIEW_STATE_KEY]: VIEW_STATE_CAPABILITY } },
    hostContext: { [VIEW_STATE_KEY]: null },
  } });
  const draft = { version: 1, text: '草稿' };
  await first.dispatch(caller, taskId, viewId, {
    jsonrpc: '2.0', id: 'save', method: VIEW_STATE_METHOD, params: { state: draft },
  });
  let after = 0;
  do {
    const batch = await first.poll(caller, taskId, viewId, after);
    const saved = batch.find(({ message }) => message && 'id' in message && message.id === 'save');
    if (saved) {
      expect(saved.message).toEqual({ jsonrpc: '2.0', id: 'save', result: {} });
      break;
    }
    after = batch.at(-1)?.seq ?? after;
  } while (true);
  expect(await f.storage.read()).toEqual(draft);
  await first.releaseCaller(caller);

  const reopened = f.createHost();
  const next = await reopened.open(caller, taskId, cardId, {});
  expect(await initialize(reopened, next.viewId)).toMatchObject({
    result: { hostContext: { [VIEW_STATE_KEY]: draft } },
  });
  const peer = await reopened.open('device:phone', taskId, cardId, { [VIEW_STATE_KEY]: draft });
  expect(peer.viewStateSdk).toBeUndefined();
  expect(await initialize(reopened, peer.viewId, 'device:phone')).not.toMatchObject({
    result: { hostContext: { [VIEW_STATE_KEY]: draft } },
  });
});

it('fences hidden cards, retains drafts during archive, and clears explicit deletions', async () => {
  const f = fixture();
  const draft = viewStateSnapshot({ version: 1, text: 'untouched' });
  const stateCount = () => f.database.prepare('SELECT * FROM mcp_app_view_states').all().length;
  await f.storage.save(draft);
  f.database.exec("UPDATE sessions SET status = 'archived'");
  await expect(f.storage.save(draft)).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
  expect(stateCount()).toBe(1);
  f.database.exec("UPDATE sessions SET status = 'active', cleared_at = 2");
  await expect(f.storage.read()).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
  expect(stateCount()).toBe(1);
  f.database.exec('UPDATE sessions SET cleared_at = NULL');
  expect(await f.storage.read()).toMatchObject({ text: 'untouched' });
  f.database.exec("UPDATE messages SET role = 'message_tombstone'");
  expect(stateCount()).toBe(0);
  await expect(f.storage.save(draft)).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
  f.database.exec("UPDATE messages SET role = 'assistant'");
  await f.storage.save(draft);
  f.database.exec("UPDATE sessions SET status = 'deleted'");
  expect(stateCount()).toBe(0);
});
