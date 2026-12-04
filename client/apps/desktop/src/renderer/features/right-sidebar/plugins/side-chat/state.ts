// Modified by the Kwork project.
import type { ChatQuote } from '@/lib/chatQuotes';

/** 辅助对话 tab 的持久化状态。 */
export interface SideChatState {
  /** null = 还没建出来(首次挂载 / 上次建失败)。 */
  sessionId: string | null;
  /**
   * 从主任务的哪条消息处分叉(messages.client_id)。
   * 空 = 从最新处分叉(右侧栏「+」/ `/side`);有值 = 消息旁的分叉按钮点出来的。
   * 只在建会话那一刻用得到,建完由会话行接管。
   */
  forkAtMessageClientId?: string | null;
  /**
   * 选中文字「在辅助对话中提问」带进来的引用。会话建好后写进它的输入框草稿,
   * 随即清掉。
   */
  pendingQuote?: ChatQuote | null;
}

function readString(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key];
  return typeof value === 'string' && value ? value : null;
}

function readQuote(raw: unknown): ChatQuote | null {
  if (!raw || typeof raw !== 'object') return null;
  const q = raw as Record<string, unknown>;
  if (typeof q.text !== 'string' || !q.text) return null;
  return {
    text: q.text,
    ...(typeof q.sourcePath === 'string' && q.sourcePath ? { sourcePath: q.sourcePath } : {}),
    ...(Number.isInteger(q.startLine) ? { startLine: q.startLine as number } : {}),
    ...(Number.isInteger(q.endLine) ? { endLine: q.endLine as number } : {}),
  };
}

export function hydrateSideChatState(raw: unknown): SideChatState {
  if (!raw || typeof raw !== 'object') return { sessionId: null };
  const obj = raw as Record<string, unknown>;
  return {
    sessionId: readString(obj, 'sessionId'),
    forkAtMessageClientId: readString(obj, 'forkAtMessageClientId'),
    pendingQuote: readQuote(obj.pendingQuote),
  };
}
