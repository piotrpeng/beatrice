// @vitest-environment jsdom
import { act, cleanup, fireEvent, render as testingRender, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
const render = (ui: ReactNode) => testingRender(ui, { wrapper: ({ children }) => <MemoryRouter><Tooltip.Provider>{children}</Tooltip.Provider></MemoryRouter> });
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn(), emit: (_event: unknown) => {} }));
const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: toasts }));
vi.mock('../../api', () => ({ teamApi: { get: api.get }, decodeTeamError: (error: Error) => error }));
vi.mock('../conversationCommands', () => ({ conversationCommand: api.command }));
vi.mock('../../events', () => ({ useTeamEvents: (handler: typeof api.emit) => { api.emit = handler; } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }), initReactI18next: { type: '3rdParty', init: () => {} } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirm: async () => true }), useConfirmDialog: () => ({ confirm: async () => true }) }));
vi.mock('../ChatRunSteps', () => ({ ReplyMarkdown: ({ content }: { content: string }) => <p>{content}</p> }));
vi.mock('@/components/new-chat/AskUserQuestionPrompt', () => ({ AskUserQuestionPrompt: ({ pending, onAnswer }: any) => <button onClick={() => onAnswer(pending.requestId, { Question: 'Choice' })}>{pending.questions[0]?.question}</button> }));
vi.mock('@/components/new-chat/PlanActionCard', async () => { const React = await import('react'); return { PlanActionCard: ({ onRespond }: any) => { const [sent, setSent] = React.useState(false); return <button disabled={sent} onClick={() => { setSent(true); onRespond('req', true); }}>approve</button>; } }; });
import { TeamConversationInteractions } from '../TeamConversationInteractions';
import { useTeamConversationActions } from '../TeamConversationActions';
import type { TeamConversationAnchor } from '../../../../../shared/teamConversation';
import { ConversationMessageBackendProvider } from '@/components/chat/ConversationMessageBackend';
import { UserMessage } from '@/components/chat/UserMessage';
import { AssistantMessage } from '@/components/chat/AssistantMessage';
import { ToolPayloadLightbox } from '@/components/chat/ToolPayloadLightbox';
import { ReviewTabBody } from '@/features/right-sidebar/plugins/review/ReviewTabBody';
import type { ReviewState } from '@/features/right-sidebar/plugins/review';
import { Tooltip } from '@/components/ui/tooltip';
const pending = (kind = 'item/tool/requestUserInput', generation = 'g1') => ({ interactions: [{ id: 'i1', generation, request_id: 1, kind, status: 'pending', request: { id: 1, method: kind, params: { questions: [{ id: 'q1', question: 'Question' }], plan: 'Native plan' } } }], generation, revision: 1 });
const empty = { interactions: [], generation: 'g1', revision: 2 };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }

/** Drive native capabilities through the same hook and message UI as the full stream. */
function ActionDriver({ chatId, anchor, revision, content, role, onChanged, onFork }: {
  chatId: string; anchor: TeamConversationAnchor; revision: number; content: string;
  role: 'user' | 'assistant'; onChanged: () => void; onFork: (chatId: string) => void;
}) {
  const actions = useTeamConversationActions({ chatId, anchors: [{ ...anchor, clientId: 'message' }], revision, onChanged, onFork,
    link: (clientId) => `kwork://team/space/chat/${chatId}?message=${clientId}`, addToChat: () => {} });
  return <ConversationMessageBackendProvider value={{ shareScope: `team:space:${chatId}:review`, actions, quote: () => {} }}>
    {role === 'user'
      ? <UserMessage workingDir="" content={content} sessionId={chatId} messageClientId="message" isLastUserMessage allowPrivilegedLinks={false} />
      : <AssistantMessage workingDir="" content={content} currentSessionId={chatId} messageClientId="message" showActionBar allowPrivilegedLinks={false} />}
  </ConversationMessageBackendProvider>;
}

beforeEach(() => {
  api.get.mockReset(); api.command.mockReset(); toasts.error.mockReset();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  window.electronAPI = { platform: 'win32', onSelectionContextMenuAddToChat: vi.fn(() => () => {}) } as never;
});
afterEach(cleanup);

describe('Team conversation review regressions', () => {
  it('renders the native Codex interaction kind and preserves the native answer object', async () => {
    api.get.mockResolvedValueOnce(pending()).mockResolvedValue(empty);
    api.command.mockResolvedValue({ status: 'completed' });
    render(<TeamConversationInteractions chatId="c1" engine="codex" onChanged={() => {}} />);
    fireEvent.click(await screen.findByText('Question'));
    await waitFor(() => expect(api.command).toHaveBeenCalledWith('c1', expect.objectContaining({ response: { answers: { q1: { answers: ['Choice'] } } } })));
  });

  it('ignores a late pending GET after a successful reply has loaded the replied state', async () => {
    const stale = deferred<ReturnType<typeof pending>>();
    api.get.mockResolvedValueOnce(pending()).mockReturnValueOnce(stale.promise).mockResolvedValue(empty);
    api.command.mockResolvedValue({ status: 'completed' });
    render(<TeamConversationInteractions chatId="c1" engine="codex" onChanged={() => {}} />);
    await screen.findByText('Question');
    act(() => api.emit({ type: 'chat:interaction', payload: { chat_id: 'c1' } }));
    fireEvent.click(screen.getByText('Question'));
    await waitFor(() => expect(screen.queryByText('Question')).toBeNull());
    await act(async () => stale.resolve(pending()));
    expect(screen.queryByText('Question')).toBeNull();
  });

  it('does not let a previous chat response replace the newly selected chat', async () => {
    const stale = deferred<ReturnType<typeof pending>>();
    api.get.mockReturnValueOnce(stale.promise).mockResolvedValue(empty);
    const view = render(<TeamConversationInteractions chatId="c1" engine="codex" onChanged={() => {}} />);
    view.rerender(<TeamConversationInteractions chatId="c2" engine="codex" onChanged={() => {}} />);
    await act(async () => stale.resolve(pending()));
    expect(screen.queryByText('Question')).toBeNull();
  });

  it('remounts a submitted native plan card after command failure so approval can be retried', async () => {
    api.get.mockResolvedValueOnce(pending('plan_review')).mockResolvedValue(empty);
    api.command.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ status: 'completed' });
    render(<TeamConversationInteractions chatId="c1" engine="codex" onChanged={() => {}} />);
    fireEvent.click(await screen.findByText('approve'));
    await screen.findByText('offline');
    expect((screen.getByText('approve') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByText('approve'));
    await waitFor(() => expect(api.command).toHaveBeenCalledTimes(2));
  });

  it('does not offer or call local reveal from a Team diff lightbox', () => {
    const reveal = vi.fn();
    const previous = window.electronAPI;
    window.electronAPI = { showItemInFolder: reveal } as never;
    try {
      render(<Tooltip.Provider><ToolPayloadLightbox allowRevealFile={false} payload={{ kind: 'diff', files: [{ key: 'file', filePath: '/remote/a.ts', diffs: [{ key: 'change', oldString: 'old', newString: 'new' }] }] }} onClose={() => {}} /></Tooltip.Provider>);
      expect(screen.queryByRole('button', { name: 'chat.lightbox.openInExplorer' })).toBeNull();
      expect(reveal).not.toHaveBeenCalled();
    } finally { window.electronAPI = previous; }
  });

  it('mounts the same review body from memory without Solo git, reveal or apply IO', () => {
    const solo = vi.fn(() => { throw new Error('Solo IO must not run'); });
    const previous = window.electronAPI;
    window.electronAPI = { platform: 'win32', maker: new Proxy({}, { get: () => solo }), gitReview: new Proxy({}, { get: () => solo }), showItemInFolder: solo } as never;
    const descriptor = { kind: 'turn-set' as const, targetSessionId: 'native', changeSetIds: ['set'] };
    try {
      const view = render(<Tooltip.Provider><ReviewTabBody
        state={{ descriptor, messageSnapshot: descriptor, diffsExpanded: true, richMarkdownPreview: false } as ReviewState}
        memoryTurnChangeSets={[{ id: 'set', state: 'complete', diffs: [{ id: 'diff', source: 'unstaged', path: 'src/team-review.ts', oldPath: null, status: 'modified', kind: 'text', size: 10, additions: 1, deletions: 1, isBinary: false, isSubmodule: false, isTooLarge: false, mode: { old: null, new: null }, index: { oldOid: null, newOid: null }, rawHeader: '', rawPatch: '@@ -1 +1 @@\n-old\n+new', hunks: [], error: null }] } as never]}
        ctx={{ tabId: 'review', sessionId: 'chat', workdir: '', remoteHostId: null, patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} }}
      /></Tooltip.Provider>);
      expect(view.container.textContent).toContain('team-review.ts');
      expect(view.container.querySelector('[data-review-action-reveal]')).toBeNull();
      expect(solo).not.toHaveBeenCalled();
    } finally { window.electronAPI = previous; }
  });

  it.each(['user', 'assistant'] as const)('forks from the real %s action bar through the native command', async (role) => {
    api.command.mockResolvedValue({ status: 'completed', result: { target_chat_id: 'forked-chat' } });
    const onFork = vi.fn();
    const onChanged = vi.fn();
    render(<ActionDriver chatId="chat" anchor={{ kind: role, runId: 'run', seq: 12, generation: 'generation', engine: 'codex', sessionId: 'native-session', turnId: 'native-turn' }} revision={9} content="native content" role={role} onChanged={onChanged} onFork={onFork} />);
    fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.fork' }));
    await waitFor(() => expect(api.command).toHaveBeenCalledExactlyOnceWith('chat', {
      expected_revision: 9, type: 'fork', anchor: { kind: role, session_id: 'native-session', user_uuid: undefined, assistant_uuid: undefined, turn_id: 'native-turn', thread_start: undefined, seq: 12, run_id: 'run' },
    }));
    expect(onFork).toHaveBeenCalledWith('forked-chat');
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it.each(['user', 'assistant'] as const)('rewinds from the real %s More menu through the native command', async (role) => {
    api.command.mockResolvedValue({ status: 'completed' });
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(<ActionDriver chatId="chat" anchor={{ kind: role, runId: 'run', seq: 12, generation: 'generation', engine: 'codex', sessionId: 'native-session', turnId: 'native-turn' }} revision={9} content="native content" role={role} onChanged={onChanged} onFork={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'chat.messageActionBar.rewind' }));
    await waitFor(() => expect(api.command).toHaveBeenCalledExactlyOnceWith('chat', {
      expected_revision: 9, type: 'rollback', anchor: { kind: role, session_id: 'native-session', user_uuid: undefined, assistant_uuid: undefined, turn_id: 'native-turn', thread_start: undefined, seq: 12, run_id: 'run' },
    }));
    expect(onChanged).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.edit' }) === null).toBe(role === 'assistant');
  });

  it('shows a failed assistant rollback once and permits a successful retry from the same More menu', async () => {
    api.command.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ status: 'completed' });
    const onChanged = vi.fn();
    const unhandled = vi.fn((event: PromiseRejectionEvent) => event.preventDefault());
    window.addEventListener('unhandledrejection', unhandled);
    try {
      const user = userEvent.setup();
      render(<ActionDriver chatId="chat" anchor={{ kind: 'assistant', runId: 'run', seq: 12, generation: 'generation', engine: 'codex', sessionId: 'native-session', turnId: 'native-turn' }} revision={9} content="native content" role="assistant" onChanged={onChanged} onFork={() => {}} />);
      await user.click(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }));
      await user.click(await screen.findByRole('menuitem', { name: 'chat.messageActionBar.rewind' }));
      await waitFor(() => expect(toasts.error).toHaveBeenCalledExactlyOnceWith('offline'));
      expect(onChanged).toHaveBeenCalledOnce();
      expect(unhandled).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }));
      await user.click(await screen.findByRole('menuitem', { name: 'chat.messageActionBar.rewind' }));
      await waitFor(() => expect(api.command).toHaveBeenCalledTimes(2));
      expect(onChanged).toHaveBeenCalledTimes(2);
      expect(toasts.error).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally { window.removeEventListener('unhandledrejection', unhandled); }
  });

  it('edits and resends from the real user edit box through the native command', async () => {
    api.command.mockResolvedValue({ status: 'completed' });
    const onChanged = vi.fn();
    render(<ActionDriver chatId="chat" anchor={{ kind: 'user', runId: 'run', seq: 12, generation: 'generation', engine: 'claude', sessionId: 'native-session', userUuid: 'native-user', assistantUuid: 'native-assistant' }} revision={9} content="original message" role="user" onChanged={onChanged} onFork={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.edit' }));
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'edited message' } });
    fireEvent.click(screen.getByRole('button', { name: 'chat.userMessage.editSend' }));
    await waitFor(() => expect(api.command).toHaveBeenCalledExactlyOnceWith('chat', {
      expected_revision: 9, type: 'edit_resend', text: 'edited message', anchor: { kind: 'user', session_id: 'native-session', user_uuid: 'native-user', assistant_uuid: 'native-assistant', turn_id: undefined, thread_start: undefined, seq: 12, run_id: 'run' },
    }));
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('offers edit only for user messages and gates restore separately from user uuid', () => {
    const props = { chatId: 'c', anchor: { kind: 'assistant' as const, runId: 'r', seq: 1, generation: 'g', engine: 'codex' as const, sessionId: 's', turnId: 'turn' }, revision: 1, content: 'assistant prose', onChanged: () => {}, onFork: () => {} };
    const view = render(<ActionDriver {...props} role="assistant" />);
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.edit' })).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.messageActionBar.fork' })).toBeTruthy();
    view.rerender(<ActionDriver {...props} role="user" anchor={{ ...props.anchor, kind: 'user' }} />);
    expect(screen.getByRole('button', { name: 'chat.messageActionBar.edit' })).toBeTruthy();
    view.rerender(<ActionDriver {...props} role="user" anchor={{ ...props.anchor, kind: 'user', engine: 'claude', turnId: undefined, userUuid: 'user' }} />);
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.fork' })).toBeNull();
  });
});
