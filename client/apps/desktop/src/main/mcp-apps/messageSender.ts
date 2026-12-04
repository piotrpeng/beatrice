// Modified by the Kwork project.
import type { McpAppRecord } from '../../shared/mcpApps.js';
import { appMessageInput, type McpAppMessageGuard } from './message.js';

export interface AppMessageSenderDeps {
  /**
   * Hand the App's `ui/message` to the task like any other Main-originated input:
   * queued behind a running turn, otherwise dispatched (a closed task resumes with
   * its stored permission mode, never an elevated one).
   */
  sendToSession(params: {
    sessionId: string;
    message: string;
    persistedContent: string;
  }): Promise<{ ok: boolean }>;
}

/** An App message is never owner authorization; it reaches the task as ordinary user text. */
export function createAppMessageSender(deps: AppMessageSenderDeps) {
  return async (
    sessionId: string,
    _record: McpAppRecord,
    content: unknown[],
    assertViewCurrent: McpAppMessageGuard,
  ): Promise<void> => {
    // ponytail: the card grant is checked once before hand-off; a message already
    // queued behind a running turn is not re-checked at drain time.
    await assertViewCurrent();
    const { text, persistedContent } = appMessageInput(content);
    const result = await deps.sendToSession({ sessionId, message: text, persistedContent });
    if (!result.ok) throw new Error('MCP_APP_MESSAGE_NOT_ACCEPTED');
  };
}
