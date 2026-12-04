// Modified by the Kwork project.
import type { AgentEvent } from '@cindy/maker-core';

export interface GeneratedImageDeliveryMessageBody {
  clientId: string;
  role: 'tool_use' | 'tool_result';
  content: unknown;
  toolUseId: string;
  agentKind: 'codex';
  agentMeta?: Record<string, unknown> | null;
  createdAt: number;
}

export interface GeneratedImageDeliverySession {
  status: string;
  clearedAt: number | null;
}

export interface GeneratedImageDeliveryDeps {
  materialize(
    sessionId: string,
    data: Record<string, unknown>,
  ): Promise<{ url: string; filename: string } | null>;
  readSession(sessionId: string): Promise<GeneratedImageDeliverySession | null>;
  createMessage(
    sessionId: string,
    body: GeneratedImageDeliveryMessageBody,
    options: {
      shouldBroadcast: () => boolean;
      expectedClearBoundaryMs: number | null;
      broadcastOwnerScope?: unknown;
    },
  ): Promise<unknown>;
  commitMedia(sessionId: string, content: string): Promise<void>;
  broadcastMessageRow(sessionId: string, message: unknown, ownerScope?: unknown): void;
  publish(
    sessionId: string,
    event: AgentEvent,
    persistId: string,
    resolvedContent?: string,
    ownerScope?: unknown,
  ): void;
  ownerScope?: unknown;
  getOwnerScope?: () => unknown;
  isOwnerScopeCurrent?: (scope: unknown) => boolean;
}

interface CodexImageData {
  kind?: unknown;
  blockId?: unknown;
  path?: unknown;
  url?: unknown;
  revisedPrompt?: unknown;
  status?: unknown;
  [key: string]: unknown;
}

function isGenerationEvent(event: AgentEvent): event is AgentEvent & { data: CodexImageData } {
  if (event.type !== 'image' || event.source !== 'codex') return false;
  if (!event.data || typeof event.data !== 'object' || Array.isArray(event.data)) return false;
  const { kind, blockId } = event.data as CodexImageData;
  return kind === 'generation' && typeof blockId === 'string' && blockId.length > 0;
}

function stableImageIds(blockId: string): { toolUseId: string; useClientId: string; resultClientId: string } {
  const toolUseId = `codex-image-${blockId}`;
  return {
    toolUseId,
    useClientId: `${toolUseId}-use`,
    resultClientId: `${toolUseId}-result`,
  };
}

export function projectGeneratedImageDelivery(event: AgentEvent, materialized: { url: string; filename: string }) {
  if (!isGenerationEvent(event)) return null;
  const data = event.data;
  const ids = stableImageIds(data.blockId as string);
  const input = {
    ...(typeof data.revisedPrompt === 'string' ? { prompt: data.revisedPrompt } : {}),
    ...(typeof data.status === 'string' ? { status: data.status } : {}),
  };
  const content = JSON.stringify({ ok: true, kind: 'generation', text: 'image generated',
    xdt_image_url: materialized.url, filename: materialized.filename,
    ...(typeof data.revisedPrompt === 'string' ? { revised_prompt: data.revisedPrompt } : {}),
    ...(typeof data.status === 'string' ? { status: data.status } : {}) });
  const useData = { toolUseId: ids.toolUseId, toolName: 'imagegen', input };
  const wrap = (type: AgentEvent['type'], data: unknown): AgentEvent => ({ type, source: 'codex', agentMeta: event.agentMeta, data });
  return { ...ids, content, useData, events: [
    { event: wrap('tool_use', useData), persistId: ids.useClientId },
    { event: wrap('tool_result_full', { toolUseId: ids.toolUseId, fullText: content, isError: false }), persistId: ids.resultClientId, resolvedContent: content },
    { event: wrap('tool_result', { summary: 'image generated', toolUseIds: [ids.toolUseId] }), persistId: ids.resultClientId, resolvedContent: content },
  ] };
}

/**
 * Turns a Codex native image event into the same durable tool-result contract as
 * MCP image tools. The media reference is committed before any live event is
 * published, so a renderer cannot race the cindy-media protocol with an
 * uncommitted blob.
 */
export function createGeneratedImageDelivery(deps: GeneratedImageDeliveryDeps) {
  const inFlight = new Map<string, Promise<void>>();
  const published = new Set<string>();

  async function deliver(sessionId: string, event: AgentEvent): Promise<void> {
    if (!isGenerationEvent(event)) return;
    const data = event.data;
    const blockId = data.blockId as string;
    const key = `${sessionId}:${blockId}`;
    if (published.has(key)) return;
    const existing = inFlight.get(key);
    if (existing) return existing;
    const operation = persist(sessionId, event, key);
    inFlight.set(key, operation);
    try {
      await operation;
    } finally {
      if (inFlight.get(key) === operation) inFlight.delete(key);
    }
  }

  async function persist(sessionId: string, event: AgentEvent, key: string): Promise<void> {
    const before = await deps.readSession(sessionId);
    if (!before || before.status === 'deleted') return;

    const data = event.data as CodexImageData;
    const materialized = await deps.materialize(sessionId, data);
    if (!materialized) return;

    const current = await deps.readSession(sessionId);
    if (
      !current ||
      current.status === 'deleted' ||
      current.clearedAt !== before.clearedAt
    ) return;

    const projection = projectGeneratedImageDelivery(event, materialized)!;
    const { toolUseId, useClientId, resultClientId, content, useData } = projection;
    const createdAt = Date.now();
    const ownerScope = deps.getOwnerScope?.() ?? deps.ownerScope;
    const meta = event.agentMeta ?? null;
    const shouldBroadcast = () => false;
    const writeOptions = {
      shouldBroadcast,
      expectedClearBoundaryMs: before.clearedAt,
      broadcastOwnerScope: ownerScope,
    };

    const useMessage = await deps.createMessage(
      sessionId,
      {
        clientId: useClientId,
        role: 'tool_use',
        content: useData,
        toolUseId,
        agentKind: 'codex',
        agentMeta: meta,
        createdAt,
      },
      writeOptions,
    );
    const resultMessage = await deps.createMessage(
      sessionId,
      {
        clientId: resultClientId,
        role: 'tool_result',
        content,
        toolUseId,
        agentKind: 'codex',
        agentMeta: meta,
        createdAt: createdAt + 1,
      },
      writeOptions,
    );

    // createMessage's generic hook is intentionally fire-and-forget for tool
    // rows. Await the same commit here before exposing the URL to any renderer.
    await deps.commitMedia(sessionId, content);

    const after = await deps.readSession(sessionId);
    if (
      !after ||
      after.status === 'deleted' ||
      after.clearedAt !== before.clearedAt
    ) return;
    if (ownerScope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(ownerScope)) {
      return;
    }

    deps.broadcastMessageRow(sessionId, useMessage, ownerScope);
    deps.broadcastMessageRow(sessionId, resultMessage, ownerScope);
    for (const projected of projection.events) {
      deps.publish(sessionId, projected.event, projected.persistId, projected.resolvedContent, ownerScope);
    }
    published.add(key);
  }

  return { deliver };
}

export { stableImageIds };
