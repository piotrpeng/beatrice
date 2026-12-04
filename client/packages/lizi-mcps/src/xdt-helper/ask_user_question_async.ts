// Modified by the Kwork project.
import type { Session } from '@cindy/maker-core';
import { z } from 'zod';
import type { LiziMcpSessionContext } from '../types.js';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

export const ASYNC_QUESTION_TOOL_NAME = 'ask_user_question_async';

export type AskUserQuestionAsyncCallback = (
  context: LiziMcpSessionContext,
  questions: Parameters<Session['askUserQuestionAsync']>[0],
) => string;

// Only Claude Code delivers the answer as same-turn input through this card.
// Codex async questions belong to its native app-server protocol.
export function supportsAsyncQuestionTool(context: { agentKind?: string }): boolean {
  return context.agentKind === 'claude-code';
}

export function registerAsyncQuestionTool(
  registry: XdtHelperToolRegistry,
  getContext: () => LiziMcpSessionContext,
  ask: AskUserQuestionAsyncCallback,
): void {
  registry.register({
    name: ASYNC_QUESTION_TOOL_NAME,
    category: 'kwork',
    description: 'Ask optional questions in Kwork cards and immediately continue independent work. '
      + 'This returns a pending receipt. User answers arrive in the current or a later turn. '
      + 'An unanswered question persists after execution. Use manage_user_questions to withdraw an obsolete question. '
      + 'Use your synchronous question tool when work must wait for the answer. Not for permissions or approvals.',
    inputShape: {
      questions: z.array(z.object({
        question: z.string().trim().min(1).max(2000),
        options: z.array(z.object({
          label: z.string().trim().min(1).max(256),
          description: z.string().max(1000).optional(),
        }).strict()).min(2).max(6).optional(),
      }).strict()).min(1).max(3).refine(
        (questions) => new Set(questions.map((q) => q.question)).size === questions.length,
        'Questions must be distinct',
      ),
    },
    handler: async ({ questions }) => {
      const context = getContext();
      if (!context.sessionId || !context.sessionInstanceId) {
        return errorPayload('NO_SESSION_CONTEXT', 'No current task instance for this question.');
      }
      if (!supportsAsyncQuestionTool(context)) {
        return errorPayload('CAPABILITY_NOT_AVAILABLE', 'Use your native question tool.');
      }
      if (context.mcpCallerKind !== 'root' || context.mcpCallerAttested !== true) {
        return errorPayload('ROOT_REQUIRED', 'Ask the parent agent to relay the question.');
      }
      try {
        const requestId = ask(context, questions as Parameters<AskUserQuestionAsyncCallback>[1]);
        return okPayload({ request_id: requestId, status: 'pending' });
      } catch {
        return errorPayload('QUESTION_UNAVAILABLE', 'No active task with question UI and same-turn input support.');
      }
    },
  });
}

export type ManageUserQuestionsCallback = (
  context: LiziMcpSessionContext,
  input: Parameters<Session['manageAsyncUserQuestions']>[0],
) => ReturnType<Session['manageAsyncUserQuestions']>;

export function registerManageUserQuestionsTool(
  registry: XdtHelperToolRegistry,
  getContext: () => LiziMcpSessionContext,
  manage: ManageUserQuestionsCallback,
): void {
  registry.register({
    name: 'manage_user_questions',
    category: 'kwork',
    description: 'List or withdraw the current task’s unanswered asynchronous questions. '
      + 'Provide a short reason in the user’s language when withdrawing obsolete questions.',
    inputShape: {
      action: z.enum(['list', 'withdraw']),
      request_ids: z.array(z.string().trim().min(1).max(1024)).min(1).optional(),
      reason: z.string().trim().min(1).max(200).optional(),
    },
    handler: async ({ action, request_ids, reason }) => {
      const context = getContext();
      if (!context.sessionId || !context.sessionInstanceId)
        return errorPayload('NO_SESSION_CONTEXT', 'No current task instance.');
      if (context.agentKind !== 'claude-code' && context.agentKind !== 'codex')
        return errorPayload('CAPABILITY_NOT_AVAILABLE', 'Question management is unavailable in this task.');
      if (context.mcpCallerKind !== 'root' || context.mcpCallerAttested !== true)
        return errorPayload('ROOT_REQUIRED', 'Ask the parent agent to manage its questions.');
      if (action === 'list' && (request_ids || reason))
        return errorPayload('INVALID_ARGS', 'List takes no request IDs or reason.');
      if (action === 'withdraw' && (!request_ids?.length || !reason))
        return errorPayload('INVALID_ARGS', 'Withdrawal requires request IDs and a user-facing reason.');
      try {
        return okPayload(manage(context, action === 'list'
          ? { action } : { action, request_ids: request_ids!, reason: reason! }));
      } catch {
        return errorPayload('QUESTION_UNAVAILABLE', 'The current task instance is no longer active.');
      }
    },
  });
}
