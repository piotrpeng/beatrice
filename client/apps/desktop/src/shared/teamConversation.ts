import type { AgentEvent } from '@cindy/maker-core';
import type { TurnChangeSetDetail } from './turnChangeSet.js';

/** Team 的独立展示事件；标识只用于内存投影，不对应本地消息数据库。 */
export interface TeamConversationEvent {
  event: AgentEvent;
  persistId?: string;
  resolvedContent?: string;
  createdAt: number;
  runId: string;
  seq: number;
  eventIndex: number;
  generation: string;
  engine: 'claude' | 'codex';
}

/** Renderer 只能选择聊天和回放位置，不能提交 SDK / JSON-RPC 事件。 */
export interface TeamConversationReplayInput {
  chatId: string;
  afterSeq?: number;
  reset?: boolean;
}

/** 原引擎的定位锚点，供分叉/回溯选择真实 SDK 位置，不能用展示 ID 替代。 */
export interface TeamConversationAnchor {
  kind: 'user' | 'assistant';
  fileSnapshot?: { sessionId: string; runId: string; commit: string; anchorId: string } | null;
  runId: string;
  seq: number;
  generation: string;
  engine: 'claude' | 'codex';
  clientId?: string;
  sessionId?: string;
  userUuid?: string;
  assistantUuid?: string;
  turnId?: string;
  threadStart?: boolean;
}

export interface TeamConversationMedia {
  runId: string;
  seq: number;
  sourcePath: string;
  path: string;
  mime: string;
  blobId?: string;
}

/** 游标基于 CP 原始事件；同一 seq 可以产生多个展示事件。 */
export interface TeamConversationReplaySnapshot {
  events: TeamConversationEvent[];
  anchors: TeamConversationAnchor[];
  visibleRunIds: string[];
  media: TeamConversationMedia[];
  turnChangeSets: TurnChangeSetDetail[];
  next_cursor: number;
  high_watermark: number;
  generation: string;
  revision: number;
  /** 为 true 时，events 是从 0 重建的快照，调用方应替换展示状态。 */
  reset?: true;
  unchanged?: never;
}

/**
 * 主进程投影自上次回放后没有任何变化（没有新事件、锚点 / 媒体也没动）：只带游标和版本，
 * 调用方只推进游标，不重建展示状态、不 setSnapshot。不带历史，免得每次对账都把整段对话跨 IPC 克隆一遍。
 */
export interface TeamConversationReplayUnchanged {
  unchanged: true;
  next_cursor: number;
  high_watermark: number;
  generation: string;
  revision: number;
}

export type TeamConversationReplayResult = TeamConversationReplaySnapshot | TeamConversationReplayUnchanged;

export const TEAM_CONVERSATION_REPLAY_CHANNEL = 'team:replayConversation';

export interface TeamConversationFileInput { chatId: string; path: string }
export type TeamConversationFileResult =
  | { kind?: 'image'; dataUrl: string; mimeType: string; byteLength: number; text?: never; fileName?: never }
  | { kind: 'text'; text: string; fileName: string; mimeType: 'text/plain'; byteLength: number; dataUrl?: never };
export const TEAM_CONVERSATION_READ_FILE_CHANNEL = 'team:readConversationFile';


/** 正文 / 思考的流式增量：同一块相邻的几条只差 text，reducer 对它们只做拼接。 */
function streamDeltaKey(entry: TeamConversationEvent): string | null {
  const { event } = entry;
  const data = event.data as Record<string, unknown> | null;
  if (!data || typeof data.text !== 'string' || entry.resolvedContent !== undefined) return null;
  if (!(event.type === 'text' && data.isFinal === false) && !(event.type === 'thinking' && data.stage === 'delta')) return null;
  const { text: _text, ...rest } = data;
  return JSON.stringify([event.type, entry.persistId, entry.runId, entry.generation, entry.engine, event.source, event.agentMeta, rest]);
}

/**
 * 完整快照把同一块相邻的流式增量拼成一条，保留第一条的 seq / eventIndex / createdAt：
 * 重放结果不变，长对话切回时要重放的事件从几万条降到几百条。
 * 只用于 reset 快照——挂着的窗口按游标增量对账，投影本身不能改。
 */
export function compactStreamDeltas(events: readonly TeamConversationEvent[]): TeamConversationEvent[] {
  const out: TeamConversationEvent[] = [];
  let open = null as { key: string; at: number; texts: string[] } | null;
  const close = () => {
    if (open && open.texts.length > 1) {
      const first = out[open.at];
      out[open.at] = { ...first, event: { ...first.event, data: { ...(first.event.data as object), text: open.texts.join('') } } };
    }
    open = null;
  };
  for (const entry of events) {
    const key = streamDeltaKey(entry);
    if (key && open?.key === key) {
      open.texts.push((entry.event.data as { text: string }).text);
      continue;
    }
    close();
    out.push(entry);
    if (key) open = { key, at: out.length - 1, texts: [(entry.event.data as { text: string }).text] };
  }
  close();
  return out;
}
