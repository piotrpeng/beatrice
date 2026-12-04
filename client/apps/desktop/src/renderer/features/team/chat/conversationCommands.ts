import { teamApi } from '../api';
import { subscribeTeamEvents } from '../events';

export interface ConversationCommandResult {
  command_id: string;
  status: string;
  revision: number;
  generation: string;
  result?: { target_chat_id?: string };
  error?: unknown;
}

const TERMINAL = new Set(['completed', 'succeeded', 'failed', 'rejected', 'cancelled']);

/** Preserve one idempotency key per user action and wait for its engine acknowledgement. */
export async function conversationCommand(chatId: string, body: Record<string, unknown>): Promise<ConversationCommandResult> {
  const path = `/team/v1/chats/${chatId}/commands`;
  let commandId: string | undefined;
  let received: ConversationCommandResult | undefined;
  let needsCheck = false;
  let checking = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = Promise.withResolvers<ConversationCommandResult>();

  const reconcile = async () => {
    if (!commandId || checking) { needsCheck = true; return; }
    checking = true;
    try {
      do {
        needsCheck = false;
        const result = await teamApi.get<ConversationCommandResult>(`${path}/${commandId}`);
        if (TERMINAL.has(result.status)) {
          finished.resolve(result);
          return;
        }
      } while (needsCheck);
    } catch {
      // A reconnect can retry. The deadline still bounds how long this action waits.
    } finally {
      checking = false;
    }
  };

  const off = subscribeTeamEvents((event) => {
    if (event.type === 'reset' || (event.type === 'connection' && event.state === 'open')) {
      void reconcile();
      return;
    }
    const payload = event.payload;
    if (event.type !== 'chat:command_result' || payload?.chat_id !== chatId ||
        typeof payload.command_id !== 'string' || typeof payload.status !== 'string' ||
        !TERMINAL.has(payload.status)) return;
    const result = payload as unknown as ConversationCommandResult;
    if (result.command_id === commandId) finished.resolve(result);
    else if (!commandId) received = result;
  });

  try {
    let result = await teamApi.post<ConversationCommandResult>(path, { ...body, request_id: crypto.randomUUID() });
    commandId = result.command_id;
    if (!TERMINAL.has(result.status)) {
      if (received?.command_id === commandId) finished.resolve(received);
      // Covers a completion before the stream's first ready and before the POST response.
      void reconcile();
      timer = setTimeout(() => finished.reject(new Error('Command acknowledgement timed out')), 60_000);
      result = await finished.promise;
    }
    if (result.error || ['failed', 'rejected', 'cancelled'].includes(result.status)) {
      throw new Error(typeof result.error === 'string' ? result.error : JSON.stringify(result.error ?? result.status));
    }
    return result;
  } finally {
    clearTimeout(timer);
    off();
  }
}
