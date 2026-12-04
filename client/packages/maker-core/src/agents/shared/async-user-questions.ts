// Modified by the Kwork project.
import { randomUUID } from 'node:crypto';
import { formatAsyncQuestionReplyDisplay, formatAsyncQuestionSupplement } from '@cindy/maker-shared/interaction';
import type { AskUserQuestionItem, InteractionDecision, InteractionRequest } from '../../types/events.js';

type AskDecision = Extract<InteractionDecision, { kind: 'ask_user_question' }>;
interface PendingQuestion {
  generation: number;
  questions: AskUserQuestionItem[];
  abort: AbortController;
  submission?: Promise<void>;
  nativeText?: string;
  displayText?: string;
  answerKey?: string;
  delivered?: boolean;
}

/** Question cards are owned by the live Session, independent of the provider turn. */
export class AsyncUserQuestions {
  private readonly pending = new Map<string, PendingQuestion>();
  private sendTail: Promise<void> = Promise.resolve();

  constructor(private readonly deps: {
    isActive(generation: number): boolean;
    isLateAnswer(generation: number): boolean;
    resolve(request: InteractionRequest): Promise<InteractionDecision>;
    deliver(text: string, signal: AbortSignal, requestId: string, displayText: string): Promise<void>;
    dismiss(requestId: string, reason: string, withdrawalReason?: string): void;
    reportError(error: unknown): void;
  }) {}

  ask(questions: AskUserQuestionItem[], generation: number, requestId = `async-question:${randomUUID()}`): string {
    if (!this.deps.isActive(generation)) throw new Error('No active session for an async question');
    if (!this.pending.has(requestId)) {
      const entry = { generation, questions, abort: new AbortController() };
      this.pending.set(requestId, entry);
      void this.waitForAnswer(requestId, entry);
    }
    return requestId;
  }

  async submit(requestId: string, decision: InteractionDecision): Promise<boolean> {
    const entry = this.pending.get(requestId);
    if (!entry || entry.abort.signal.aborted || decision.kind !== 'ask_user_question') return false;
    if (decision.dismissed) return !entry.submission;
    const displayText = formatAsyncQuestionReplyDisplay(entry.questions, decision.answers);
    if (!displayText) return !entry.submission;
    const answerKey = formatAsyncQuestionSupplement(entry.questions, decision.answers);
    if (entry.answerKey !== undefined && entry.answerKey !== answerKey) return false;
    if (entry.delivered) return true;
    if (!entry.submission) {
      // Keep the same delivery text across races with the provider's turn end.
      entry.answerKey = answerKey;
      entry.displayText ??= displayText;
      entry.nativeText ??= formatAsyncQuestionSupplement(entry.questions, decision.answers,
        { late: this.deps.isLateAnswer(entry.generation) });
      entry.submission = this.sendTail.then(async () => {
        entry.abort.signal.throwIfAborted();
        await this.deps.deliver(entry.nativeText!, entry.abort.signal, requestId, entry.displayText!);
        entry.delivered = true;
      });
      this.sendTail = entry.submission.catch(() => undefined);
    }
    const attempt = entry.submission;
    try {
      await attempt;
      return true;
    } catch (error) {
      if (entry.submission === attempt) entry.submission = undefined;
      throw error;
    }
  }

  list() {
    return [...this.pending].map(([request_id, entry]) => ({
      request_id,
      questions: entry.questions.map(({ question }) => question),
      status: entry.submission ? 'answer_in_flight' as const : 'pending' as const,
    }));
  }

  withdraw(requestIds: string[], reason: string) {
    if (!reason.trim()) throw new Error('A withdrawal reason is required');
    return [...new Set(requestIds)].map((request_id) => {
      const entry = this.pending.get(request_id);
      if (!entry) return { request_id, status: 'not_pending' as const };
      if (entry.submission || entry.delivered) return { request_id, status: 'answer_in_flight' as const };
      this.pending.delete(request_id);
      entry.abort.abort();
      this.deps.dismiss(request_id, 'question_withdrawn', reason.trim());
      return { request_id, status: 'withdrawn' as const };
    });
  }

  expire(reason: string): void {
    for (const [requestId, entry] of this.pending) {
      this.pending.delete(requestId);
      entry.abort.abort();
      if (!entry.delivered) this.deps.dismiss(requestId, reason);
    }
  }

  private async waitForAnswer(requestId: string, entry: PendingQuestion): Promise<void> {
    let onAbort!: () => void;
    const cancelled = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      entry.abort.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const decision = await Promise.race([
        this.deps.resolve({ kind: 'ask_user_question', requestId, questions: entry.questions, delivery: 'async' }),
        cancelled,
      ]);
      if (!decision || decision.kind !== 'ask_user_question' || decision.dismissed || entry.abort.signal.aborted) return;
      await this.submit(requestId, decision satisfies AskDecision);
    } catch (error) {
      if (!entry.abort.signal.aborted) this.deps.reportError(error);
    } finally {
      entry.abort.signal.removeEventListener('abort', onAbort);
      if (this.pending.get(requestId) === entry) this.pending.delete(requestId);
    }
  }
}
