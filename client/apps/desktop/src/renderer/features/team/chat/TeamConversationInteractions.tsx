import { useCallback, useEffect, useRef, useState } from 'react';
import { answerKey } from '@cindy/maker-shared/interaction';
import { AskUserQuestionPrompt } from '@/components/new-chat/AskUserQuestionPrompt';
import { PlanActionCard } from '@/components/new-chat/PlanActionCard';
import { PlanViewerCard } from '@/components/new-chat/PlanViewerCard';
import type { PlanViewerState } from '@/lib/makerChatStore';
import type { ComponentProps, ReactNode } from 'react';
import { teamApi, decodeTeamError } from '../api';
import { useTeamEvents } from '../events';
import { conversationCommand } from './conversationCommands';

interface Interaction {
  id: string;
  run_id: string;
  generation: string;
  request_id: string | number;
  kind: string;
  request: Record<string, unknown>;
  status: 'pending' | 'replied';
}
interface Interactions { interactions: Interaction[]; generation: string; revision: number }

/** `children` (the pinned plan capsule) yields to a pending prompt card, as in Solo. */
export function TeamConversationInteractions({ chatId, engine, onChanged, children }: { chatId: string; engine?: string; onChanged: () => void; children?: ReactNode }) {
  const [data, setData] = useState<(Interactions & { chatId: string }) | null>(null);
  const lifecycle = useRef({ chatId, sequence: 0, active: true, replying: false });
  if (lifecycle.current.chatId !== chatId) {
    lifecycle.current.active = false;
    lifecycle.current = { chatId, sequence: 0, active: true, replying: false };
  }
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const load = useCallback(async () => {
    const owner = lifecycle.current;
    if (!owner.active || owner.chatId !== chatId || owner.replying) return;
    const sequence = ++owner.sequence;
    const current = () => owner.active && lifecycle.current === owner && owner.sequence === sequence;
    try {
      const result = await teamApi.get<Interactions>(`/team/v1/chats/${chatId}/interactions`);
      if (current()) { setData({ ...result, chatId }); setError(null); }
    } catch (failure) { if (current()) setError(decodeTeamError(failure).message); }
  }, [chatId]);
  useEffect(() => {
    const owner = lifecycle.current;
    owner.active = true;
    setError(null);
    void load();
    return () => { owner.active = false; owner.sequence++; };
  }, [load]);
  useTeamEvents((event) => {
    if (event.type === 'reset' || (event.type === 'connection' && event.state === 'open') || (event.payload?.chat_id === chatId && ['chat:interaction', 'chat:done', 'chat:command_result'].includes(event.type))) void load();
  });
  const pending = data?.chatId === chatId ? data.interactions.find((item) => item.generation === data.generation && item.status === 'pending' && ['ask_user_question', 'plan_review', 'item/tool/requestUserInput'].includes(item.kind)) : undefined;
  const kind = pending?.kind === 'item/tool/requestUserInput' ? 'ask_user_question' : pending?.kind;
  const reply = async (response: unknown) => {
    const owner = lifecycle.current;
    if (!pending || !data || owner.replying) return;
    owner.replying = true;
    owner.sequence++;
    setError(null);
    try {
      await conversationCommand(chatId, { expected_revision: data.revision, type: 'reply', interaction_id: pending.id, response });
      if (!owner.active || lifecycle.current !== owner) return;
      owner.replying = false;
      setData((previous) => previous?.chatId === chatId ? { ...previous, interactions: previous.interactions.map((item) => item.id === pending.id ? { ...item, status: 'replied' } : item) } : previous);
      await load();
      if (owner.active && lifecycle.current === owner) onChanged();
    } catch (failure) { if (owner.active && lifecycle.current === owner) { setError(decodeTeamError(failure).message); setAttempt((previous) => previous + 1); } }
    finally { owner.replying = false; }
  };
  const request = (pending?.request.params ?? pending?.request) as Record<string, unknown> | undefined;
  const input = (request?.input ?? request?.arguments ?? request) as Record<string, unknown> | undefined;
  const questions = (input?.questions ?? []) as ComponentProps<typeof AskUserQuestionPrompt>['pending']['questions'];
  return <div className="mb-2 flex flex-col gap-2">
    {error && <p className="text-13 text-[var(--text-secondary)]">{error}</p>}
    {pending && kind === 'ask_user_question' && <TeamQuestionPrompt
      key={`${chatId}:${pending.generation}:${pending.id}:${attempt}`}
      pending={{ requestId: String(pending.request_id), questions }}
      onAnswer={(_id, answers) => {
        if (engine === 'codex') {
          const native = Object.fromEntries(questions.map((question) => {
            const key = answerKey(question);
            const answer = answers[key] ?? answers[question.question] ?? '';
            let values: string[];
            try { const parsed = JSON.parse(answer); values = Array.isArray(parsed) ? parsed : answer ? [answer] : []; } catch { values = answer ? [answer] : []; }
            return [key, { answers: values }];
          }));
          void reply({ answers: native });
        } else {
          const native = Object.fromEntries(questions.flatMap((question) => {
            const answer = answers[answerKey(question)] ?? answers[question.question];
            return answer === undefined ? [] : [[question.question, answer]];
          }));
          void reply({ kind: 'ask_user_question', answers: native });
        }
      }}
    />}
    {pending && kind === 'plan_review' && <TeamPlanReview
      key={`${chatId}:${pending.generation}:${pending.id}`}
      requestId={String(pending.request_id)}
      plan={String(input?.plan ?? request?.plan ?? '')}
      attempt={attempt}
      onReply={(response) => void reply(response)}
    />}
    {!pending && children}
  </div>;
}

/** Question state is scoped to its chat/generation key, never a previous chat's draft. */
function TeamQuestionPrompt({ pending, onAnswer }: Pick<ComponentProps<typeof AskUserQuestionPrompt>, 'pending' | 'onAnswer'>) {
  const [viewer, setViewer] = useState<'expanded' | 'minimized'>('expanded');
  const [draft, setDraft] = useState<ComponentProps<typeof AskUserQuestionPrompt>['draft']>(null);
  return <AskUserQuestionPrompt pending={pending} onAnswer={onAnswer}
    viewerState={viewer} onViewerStateChange={setViewer} draft={draft} onDraftChange={setDraft} />;
}

/** Keep drafts with the native interaction, including across a failed command retry. */
function TeamPlanReview({ requestId, plan, attempt, onReply }: {
  requestId: string;
  plan: string;
  attempt: number;
  onReply: (response: Record<string, unknown>) => void;
}) {
  const [viewerState, setViewerState] = useState<PlanViewerState>('expanded');
  const [lastExpandedState, setLastExpandedState] = useState<'expanded' | 'half' | 'edit'>('expanded');
  const [editedPlan, setEditedPlan] = useState<string | null>(null);
  const cancel = () => onReply({ kind: 'plan_review', behavior: 'deny', dismissed: true });
  return <div className="flex min-h-0 flex-col gap-2">
    <PlanViewerCard
      pending={{ requestId, plan: editedPlan ?? plan, planFilePath: '' }}
      workingDir=""
      sizing="container"
      allowPrivilegedLinks={false}
      viewerState={viewerState}
      lastExpandedState={lastExpandedState}
      onStateChange={(next) => {
        setViewerState(next);
        if (next !== 'minimized') setLastExpandedState(next);
      }}
      onPlanContentChange={(_id, _path, content) => setEditedPlan(content)}
      onCancel={cancel}
    />
    <PlanActionCard
      key={attempt}
      requestId={requestId}
      onRespond={(_id, approved, feedback) => onReply({
        kind: 'plan_review', behavior: approved ? 'allow' : 'deny',
        ...(feedback ? { reason: feedback } : {}),
        ...(editedPlan !== null ? { editedPlan } : {}),
      })}
      onCancel={cancel}
    />
  </div>;
}
