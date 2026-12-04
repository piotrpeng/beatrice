import type { AgentEvent } from '@cindy/maker-core';
import { withToolProcessMedia, type NativeToolMedia, type ProcessMediaRef } from '@cindy/maker-shared/tool-process-media';

/** Main-owned presentation data, independent of the persistence destination. */
export interface ProjectedConversationEvent {
  event: AgentEvent;
  persistId?: string;
  resolvedContent?: string;
}

export interface PendingToolResult { text: string; createdAt: number; processMedia?: NativeToolMedia[] }

export interface ToolResultProjectionState {
  ids: Map<string, string>;
  pending: Map<string, PendingToolResult>;
  contents: Map<string, string>;
}

export interface ToolResultProjection {
  persistId: string;
  content: string;
  previousContent?: string;
  created: boolean;
  changed: boolean;
  createdAt: number;
  bufferedToolUseId?: string;
  processMedia?: NativeToolMedia[];
}

export function createToolResultProjectionState(): ToolResultProjectionState {
  return { ids: new Map(), pending: new Map(), contents: new Map() };
}

export function toolResultUseIds(data: { toolUseId?: unknown; toolUseIds?: unknown }): string[] {
  return Array.isArray(data.toolUseIds)
    ? data.toolUseIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : typeof data.toolUseId === 'string' && data.toolUseId ? [data.toolUseId] : [];
}

export function markFailedToolResultText(text: string, isError: boolean): string {
  if (!isError || text.includes('<tool_use_error>')) return text;
  return `<tool_use_error>${text}</tool_use_error>`;
}

/** Shared result state machine. Callers own clocks, identities, IO and turn lifetime. */
export function projectToolResult(
  state: ToolResultProjectionState,
  type: 'tool_result' | 'tool_result_full',
  data: { toolUseId?: unknown; toolUseIds?: unknown; summary?: unknown; fullText?: unknown; isError?: unknown; processMedia?: unknown },
  options: { createId: () => string; now: number; knownToolUseIds?: ReadonlySet<string>; allowUnknownFull?: boolean },
): ToolResultProjection | null {
  const ids = type === 'tool_result_full'
    ? typeof data.toolUseId === 'string' && data.toolUseId ? [data.toolUseId] : []
    : toolResultUseIds(data);
  if (type === 'tool_result_full' && (!ids.length || typeof data.fullText !== 'string')) return null;
  let content = type === 'tool_result_full'
    ? markFailedToolResultText(data.fullText as string, data.isError === true)
    : markFailedToolResultText(typeof data.summary === 'string' ? data.summary : '', data.isError === true);
  let createdAt = options.now;
  const processMedia: NativeToolMedia[] = Array.isArray(data.processMedia) ? [...data.processMedia] : [];
  let bufferedToolUseId: string | undefined;
  if (type === 'tool_result') {
    for (const id of ids) {
      const buffered = state.pending.get(id);
      if (buffered?.processMedia) processMedia.push(...buffered.processMedia);
      if (buffered && buffered.text.length > content.length) {
        content = buffered.text;
        createdAt = buffered.createdAt;
        bufferedToolUseId = id;
      }
      state.pending.delete(id);
    }
  }
  const existing = ids.map(id => state.ids.get(id)).find((id): id is string => id !== undefined);
  if (!existing && type === 'tool_result_full' && !options.allowUnknownFull && !options.knownToolUseIds?.has(ids[0]!)) {
    state.pending.set(ids[0]!, { text: content, createdAt, ...(processMedia.length ? { processMedia } : {}) });
    return null;
  }
  const persistId = existing ?? options.createId();
  for (const id of ids) state.ids.set(id, persistId);
  state.pending.delete(ids[0] ?? '');
  const previousContent = state.contents.get(persistId);
  if (existing && type === 'tool_result' && previousContent !== undefined && content.length <= previousContent.length) content = previousContent;
  const changed = previousContent !== content && !(existing && type === 'tool_result' && previousContent === undefined);
  if (changed) state.contents.set(persistId, content);
  if (existing && type === 'tool_result_full' && !changed && !processMedia.length) return null;
  return { persistId, content, previousContent, created: !existing, changed, createdAt,
    ...(processMedia.length ? { processMedia } : {}),
    ...(bufferedToolUseId ? { bufferedToolUseId } : {}) };
}

export function flushPendingToolResults(state: ToolResultProjectionState, options: { createId: () => string; now: number }): { toolUseId: string; projection: ToolResultProjection }[] {
  const results: { toolUseId: string; projection: ToolResultProjection }[] = [];
  for (const [toolUseId, pending] of [...state.pending]) {
    const projection = projectToolResult(state, 'tool_result_full', { toolUseId, fullText: pending.text, processMedia: pending.processMedia },
      { ...options, now: pending.createdAt, allowUnknownFull: true });
    if (projection) results.push({ toolUseId, projection });
  }
  return results;
}

/** Generated MCP images use their original workspace paths, shared by both destinations. */
export function generatedImageMedia(toolName: string | undefined, text: string): NativeToolMedia[] {
  if (!toolName || !/^mcp__kwork_image__/.test(toolName)) return [];
  try {
    const parsed = JSON.parse(text.split('\n', 1)[0] ?? '') as { paths?: unknown } | null;
    if (!Array.isArray(parsed?.paths)) return [];
    return parsed.paths.filter((value): value is string => typeof value === 'string' && value.startsWith('/'))
      .map(path => ({ kind: 'image', path, delivered: true }));
  } catch { return []; }
}

export function mergeToolProcessMedia(previous: ProcessMediaRef[], incoming: ProcessMediaRef[]): ProcessMediaRef[] {
  return [...new Map([...previous, ...incoming].map(item => [item.kind + ':' + item.url, item])).values()];
}

/** Materialization policy is injected: Solo ingests, Team uses its chat-scoped reader. */
export async function projectToolProcessMedia(
  text: string,
  items: NativeToolMedia[],
  resolve: (items: NativeToolMedia[]) => Promise<ProcessMediaRef[]>,
  previous: ProcessMediaRef[] | ((incoming: ProcessMediaRef[]) => ProcessMediaRef[]) = [],
  fallback: NativeToolMedia[] = [],
): Promise<{ content: string; media: ProcessMediaRef[]; resolvedIncoming: boolean }> {
  let incoming = items.length ? await resolve(items) : [];
  if (!incoming.length && fallback.length) incoming = await resolve(fallback);
  const media = typeof previous === 'function' ? previous(incoming) : mergeToolProcessMedia(previous, incoming);
  return { content: media.length ? withToolProcessMedia(text, media) : text, media, resolvedIncoming: incoming.length > 0 };
}
