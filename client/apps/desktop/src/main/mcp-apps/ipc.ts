// Modified by the Kwork project.
import { awbAttachmentWorkdir } from '../../shared/awbProfile.js';
import { awbUploadSourceWithContext, captureBoundAwbFsContext, getAwbUploadMaxBytes } from '../awb/fsBridge.js';
import { ipcMain, shell, webContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { InteractionRequest, InteractionDecision } from '@cindy/maker-core';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { messages, sessions } from '../localDb/schema.js';
import { createMessage, broadcastMessageRow } from '../localDb/ipc/messages.js';
import { messageToCamel } from '../localDb/mapper.js';
import { recomputePrRefsForSession } from '../git-context/prRefsStore.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createLogger } from '../logger.js';
import { getMcpAppRevisionKey } from '../secrets/providerSecretStore.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { appServerRevision, McpAppsHost, type McpAppsHostDeps } from './host.js';
import { createViewStateStorage } from './viewStateStore.js';
import { readAppServer, setMcpAppsHost } from './runtime.js';
import { MCP_APPS_INVOKE, parseMcpAppRecord } from '../../shared/mcpApps.js';
import { handleMcpAppOperation, handleMcpAppFrameOperation } from './operations.js';
import {
  supplyMcpAppDocument,
  removeMcpAppDocument,
  assertMcpAppDocumentCaller,
} from './sandboxProtocol.js';

export function registerMcpAppsIpc(
  send: McpAppsHostDeps['sendMessage'],
  request: (
    sessionId: string,
    input: InteractionRequest,
    signal: AbortSignal,
  ) => Promise<InteractionDecision>,
): void {
  const currentOwner = () => getCurrentDbClientSnapshot() ?? undefined;
  const assertSession = async (sessionId: string) => {
    const owner = currentOwner();
    if (!owner) throw new Error('MCP_APP_OWNER_UNAVAILABLE');
    const [session] = await owner.client.drizzle
      .select()
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (currentOwner() !== owner || !session || session.status !== 'active')
      throw new Error('MCP_APP_SESSION_UNAVAILABLE');
    return { owner, session };
  };
  const pendingComposerAdds = new Map<string, {
    caller: string;
    sessionId: string;
    owner: ReturnType<typeof currentOwner>;
    finish: (added: boolean) => void;
  }>();
  const host = new McpAppsHost({
    owner: currentOwner,
    config: readAppServer,
    revisionKey: getMcpAppRevisionKey,
    viewState: (captured, sessionId, clientId, record) => {
      const owner = currentOwner();
      if (!owner || owner !== captured) throw new Error('MCP_APP_OWNER_CHANGED');
      return createViewStateStorage(owner.client, {
        sessionId,
        clientId,
        serverId: record.serverId,
        serverRevision: record.serverRevision,
        resourceUri: record.resourceUri,
        toolName: record.tool.name,
      }, () => {
        const config = readAppServer(record.serverId);
        if (currentOwner() !== owner || config?.transport !== 'stdio' ||
            appServerRevision(config, getMcpAppRevisionKey()) !== record.serverRevision)
          throw Object.assign(new Error('MCP_APP_CARD_UNAVAILABLE'), { code: 'MCP_APP_CARD_UNAVAILABLE' });
      });
    },
    readCard: async (sessionId, clientId) => {
      const { owner } = await assertSession(sessionId);
      const [row] = await owner.client.drizzle
        .select({ content: messages.content, meta: messages.agentMeta })
        .from(messages)
        .where(
          and(
            eq(messages.sessionId, sessionId),
            eq(messages.clientId, clientId),
            eq(messages.role, 'assistant'),
            isNull(messages.rewindAt),
            sql`EXISTS (SELECT 1 FROM sessions WHERE sessions.id = ${sessionId} AND sessions.status = 'active' AND (sessions.cleared_at IS NULL OR ${messages.createdAt} > sessions.cleared_at))`,
          ),
        )
        .limit(1);
      if (currentOwner() !== owner || !row) throw new Error('MCP_APP_CARD_UNAVAILABLE');
      const meta = row.meta ? JSON.parse(row.meta) : null;
      const record = parseMcpAppRecord(row.content ? JSON.parse(row.content) : null);
      if (!record || meta?.mcpApp !== true) throw new Error('MCP_APP_CARD_UNAVAILABLE');
      return record;
    },
    writeCard: async (sessionId, clientId, record) => {
      const { owner, session } = await assertSession(sessionId);
      const scope = captureDataOwnerBroadcastScope();
      const [row] = await owner.client.drizzle
        .select()
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId)))
        .limit(1);
      if (currentOwner() !== owner) throw new Error('MCP_APP_OWNER_CHANGED');
      if (row) {
        if (row.rewindAt || (session.clearedAt && row.createdAt <= session.clearedAt))
          throw new Error('MCP_APP_CARD_UNAVAILABLE');
        const existing = parseMcpAppRecord(row.content ? JSON.parse(row.content) : null);
        const meta = row.agentMeta ? JSON.parse(row.agentMeta) : null;
        if (
          row.role !== 'assistant' ||
          meta?.mcpApp !== true ||
          !existing ||
          existing.serverRevision !== record.serverRevision
        )
          throw new Error('MCP_APP_CARD_UNAVAILABLE');
        const updated = await owner.client.drizzle
          .update(messages)
          .set({ content: JSON.stringify({ mcpApp: record }) })
          .where(
            and(
              eq(messages.id, row.id),
              isNull(messages.rewindAt),
              sql`EXISTS (SELECT 1 FROM sessions WHERE sessions.id = ${sessionId} AND sessions.status = 'active' AND (sessions.cleared_at IS NULL OR ${messages.createdAt} > sessions.cleared_at))`,
            ),
          )
          .returning();
        if (currentOwner() !== owner || !updated[0]) throw new Error('MCP_APP_CARD_UNAVAILABLE');
        broadcastMessageRow(sessionId, messageToCamel(updated[0]), scope);
        await recomputePrRefsForSession(sessionId);
      } else {
        // Only the pending card may be inserted. Completion cannot resurrect a deleted grant.
        if (record.result !== undefined || record.cancelled !== undefined)
          throw new Error('MCP_APP_CARD_UNAVAILABLE');
        // The clear-boundary compare-and-set keeps a /clear racing this insert
        // from resurrecting the card.
        await createMessage(
          sessionId,
          { clientId, role: 'assistant', content: { mcpApp: record }, agentMeta: { mcpApp: true } },
          { broadcastOwnerScope: scope, expectedClearBoundaryMs: session.clearedAt ?? null },
        );
        if (currentOwner() !== owner) throw new Error('MCP_APP_OWNER_CHANGED');
      }
    },
    authorizeTool: async (sessionId, tool, args, signal) => {
      const { session } = await assertSession(sessionId);
      if (session.permissionMode === 'bypassPermissions') return;
      const decision = await request(
        sessionId,
        {
          kind: 'permission',
          requestId: randomUUID(),
          toolName: `MCP App: ${tool.name}`,
          title: tool.title ?? tool.name,
          description: tool.description,
          input: args,
        },
        signal,
      );
      if (decision.kind !== 'permission' || decision.behavior !== 'allow')
        throw new Error('MCP_APP_TOOL_DENIED');
    },
    sendMessage: send,
    addComposerAttachment: async (caller, sessionId, ticket, resourceKey) => {
      const senderId = /^renderer:(\d+)$/.exec(caller)?.[1];
      const sender = senderId ? webContents.fromId(Number(senderId)) : undefined;
      if (!sender || sender.isDestroyed()) throw new Error('MCP_APP_COMPOSER_ATTACHMENT_INVALID');
      const owner = currentOwner();
      await new Promise<void>((resolve, reject) => {
        const finish = (added: boolean) => {
          clearTimeout(timeout);
          pendingComposerAdds.delete(ticket);
          sender.removeListener('destroyed', destroyed);
          if (added && owner === currentOwner()) resolve();
          else reject(new Error('MCP_APP_COMPOSER_ATTACHMENT_INVALID'));
        };
        const destroyed = () => finish(false);
        const timeout = setTimeout(destroyed, 45_000);
        timeout.unref();
        pendingComposerAdds.set(ticket, { caller, sessionId, owner, finish });
        sender.once('destroyed', destroyed);
        try { sender.send('maker:mcp-app-composer-add', { sessionId, ticket, resourceKey }); }
        catch { finish(false); }
      });
    },
    disposeDocument: removeMcpAppDocument,
    audit: (method) => createLogger('mcp-apps').debug('App request', { method }),
  });
  setMcpAppsHost(host);
  ipcMain.removeHandler(MCP_APPS_INVOKE);
  ipcMain.handle(MCP_APPS_INVOKE, async (event, sessionId: unknown, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'MCP_APP_INVALID_REQUEST');
    const caller = `renderer:${event.sender.id}`;
    try {
      return await handleMcpAppOperation(host, caller, sessionId, raw, {
        finishComposerFile: (currentSessionId, ticket, added) => {
          const pending = pendingComposerAdds.get(ticket);
          if (pending?.caller === caller && pending.sessionId === currentSessionId &&
              pending.owner === currentOwner()) pending.finish(added);
        },
        saveComposerFile: async (currentSessionId, ticket) => {
          const { session, owner } = await assertSession(currentSessionId);
          const workdir = awbAttachmentWorkdir(session.workingDir, session.remoteHostId);
          const context = workdir ? captureBoundAwbFsContext() : undefined;
          const file = await host.takeComposerAttachment(caller, currentSessionId, ticket);
          const refreshed = await assertSession(currentSessionId);
          if (refreshed.owner !== owner || refreshed.session.workingDir !== session.workingDir ||
              refreshed.session.remoteHostId !== session.remoteHostId) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
          if (file.mimeType.startsWith('image/')) return file;
          if (!workdir || !context) throw new Error('MCP_APP_COMPOSER_ATTACHMENT_INVALID');
          if (file.bytes.length > await getAwbUploadMaxBytes() || currentOwner() !== owner)
            throw new Error('MCP_APP_COMPOSER_ATTACHMENT_LIMIT');
          const relPath = `uploads/${randomUUID().slice(0, 12)}-${file.name}`;
          const uploaded = await awbUploadSourceWithContext(context, workdir, relPath, {
            size: file.bytes.length,
            async *openStream() { yield file.bytes; },
          }, file.name);
          if (currentOwner() !== owner) throw new Error('MCP_APP_OWNER_CHANGED');
          return { ...uploaded, name: file.name, mimeType: file.mimeType };
        },
        supply: (document, boundCaller, context) => supplyMcpAppDocument(document, boundCaller, (input) =>
          handleMcpAppFrameOperation(host, boundCaller, sessionId, document.viewId, input, async (url) => {
            assertMcpAppDocumentCaller(document.viewId, boundCaller);
            await shell.openExternal(url);
          }), undefined, context),
      });
    } catch (error) {
      const code =
        error instanceof Error && /^MCP_APP_[A-Z_]+$/.test(error.message)
          ? error.message
          : 'MCP_APP_REQUEST_FAILED';
      throwIpcError('PRECONDITION_FAILED', code);
    }
  });
}
