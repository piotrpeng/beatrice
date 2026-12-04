// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn(), emit: (_event: unknown) => {} }));
vi.mock('../../api', () => ({ teamApi: { get: api.get }, decodeTeamError: (error: Error) => error }));
vi.mock('../conversationCommands', () => ({ conversationCommand: api.command }));
vi.mock('../../events', () => ({ useTeamEvents: (handler: typeof api.emit) => { api.emit = handler; } }));
vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
import { TeamConversationInteractions } from '../TeamConversationInteractions';
import { Tooltip } from '@/components/ui/tooltip';

const empty = { interactions: [], generation: 'g', revision: 8 };
function pending(kind = 'plan_review') {
  return { generation: 'g', revision: 7, interactions: [{ id: 'interaction', run_id: 'run', request_id: 'native-request', generation: 'g', kind, status: 'pending', request: { params: { plan: '# Native plan', planFilePath: '/server/private/plan.md', questions: [{ id: 'native-question', question: 'Which path?', options: [{ label: 'A' }, { label: 'B' }] }] } } }] };
}
const soloIO = vi.fn();
beforeEach(() => {
  api.get.mockReset().mockResolvedValueOnce(pending()).mockResolvedValue(empty);
  api.command.mockReset().mockResolvedValue({ status: 'completed' });
  soloIO.mockReset();
  window.electronAPI = { platform: 'win32', maker: new Proxy({}, { get: () => soloIO }), openPath: soloIO, showItemInFolder: soloIO } as never;
});
afterEach(cleanup);
function show(engine = 'codex', chatId = 'chat') {
  return render(<Tooltip.Provider><TeamConversationInteractions chatId={chatId} engine={engine} onChanged={() => {}} /></Tooltip.Provider>);
}
async function editPlan(text = '# Edited plan\n\nKeep exact whitespace.  ') {
  fireEvent.click(await screen.findByRole('button', { name: 'newChat.planReview.toolbar.edit' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'newChat.planReview.toolbar.edit' }), { target: { value: text } });
  return text;
}

describe('Team production native interaction cards', () => {
  it('shows the pinned plan slot only while no prompt card is pending', async () => {
    const view = render(<Tooltip.Provider><TeamConversationInteractions chatId="chat" engine="claude" onChanged={() => {}}><span>pinned-plan</span></TeamConversationInteractions></Tooltip.Provider>);
    await screen.findByRole('button', { name: 'newChat.planReview.approve' });
    expect(screen.queryByText('pinned-plan')).toBeNull();
    api.get.mockReset().mockResolvedValue(empty);
    await act(async () => { api.emit({ type: 'chat:interaction', payload: { chat_id: 'chat' } }); });
    await screen.findByText('pinned-plan');
    view.unmount();
  });

  it.each(['claude', 'codex'])('edits and approves using the native command including editedPlan (%s)', async (engine) => {
    show(engine);
    const editedPlan = await editPlan();
    fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.approve' }));
    await waitFor(() => expect(api.command).toHaveBeenCalledExactlyOnceWith('chat', {
      expected_revision: 7, type: 'reply', interaction_id: 'interaction',
      response: { kind: 'plan_review', behavior: 'allow', editedPlan },
    }));
    expect(soloIO).not.toHaveBeenCalled();
  });

  it('keeps feedback and edited source in the same native reply', async () => {
    show();
    const editedPlan = await editPlan();
    fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.feedbackPlaceholder' }));
    fireEvent.change(screen.getByPlaceholderText('newChat.planReview.feedbackPlaceholder'), { target: { value: '  Clarify step two  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.submitFeedbackAria' }));
    await waitFor(() => expect(api.command).toHaveBeenCalledWith('chat', expect.objectContaining({ response: {
      kind: 'plan_review', behavior: 'deny', reason: 'Clarify step two', editedPlan,
    } })));
    expect(soloIO).not.toHaveBeenCalled();
  });

  it('keeps the latest edited source when a failed approval is retried', async () => {
    api.command.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ status: 'completed' });
    show();
    const editedPlan = await editPlan();
    fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.approve' }));
    await screen.findByText('offline');
    expect((screen.getByRole('textbox', { name: 'newChat.planReview.toolbar.edit' }) as HTMLTextAreaElement).value).toBe(editedPlan);
    fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.approve' }));
    await waitFor(() => expect(api.command).toHaveBeenCalledTimes(2));
    expect(api.command.mock.calls[1][1].response).toEqual({ kind: 'plan_review', behavior: 'allow', editedPlan });
  });

  it('uses the container height and restores the editor after minimize without submitting', async () => {
    const { container } = show();
    const editedPlan = await editPlan();
    expect(container.querySelector('[class*="55cqh"]')).toBeTruthy();
    expect(container.querySelector('[class*="100vh"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.toolbar.minimize' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'newChat.planReview.restoreAria' }));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(editedPlan);
    expect(api.command).not.toHaveBeenCalled();
  });

  it('never resolves server plan links or planFilePath through local privileged IO', async () => {
    const interaction = pending();
    interaction.interactions[0].request.params.plan = '[Local](file:///private/plan.md) [Internal](xdt-file:///private/plan.md)';
    api.get.mockReset().mockResolvedValueOnce(interaction).mockResolvedValue(empty);
    const { container } = show();
    await screen.findByText('Local');
    expect(container.querySelector('a[href^="file:"], a[href^="xdt-"]')).toBeNull();
    expect(soloIO).not.toHaveBeenCalled();
  });

  it('cancels through the native deny/dismissed response', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'newChat.planReview.cancel (Esc)' }));
    await waitFor(() => expect(api.command).toHaveBeenCalledWith('chat', expect.objectContaining({ response: { kind: 'plan_review', behavior: 'deny', dismissed: true } })));
  });

  it.each(['claude', 'codex'])('answers through the real Solo question card with engine-native shape (%s)', async (engine) => {
    api.get.mockReset().mockResolvedValueOnce(pending(engine === 'codex' ? 'item/tool/requestUserInput' : 'ask_user_question')).mockResolvedValue(empty);
    show(engine);
    fireEvent.click(await screen.findByRole('button', { name: /^A\s*1$/ }));
    await waitFor(() => expect(api.command).toHaveBeenCalledWith('chat', expect.objectContaining({ response: engine === 'codex'
      ? { answers: { 'native-question': { answers: ['A'] } } }
      : { kind: 'ask_user_question', answers: { 'Which path?': 'A' } },
    })));
  });

  it('answers Claude questions from the original permission request input', async () => {
    const data = pending('ask_user_question');
    data.interactions[0].request = { params: {
      subtype: 'can_use_tool', tool_name: 'AskUserQuestion',
      input: { questions: [{ question: 'Which path?', options: [{ label: 'A' }, { label: 'B' }] }] },
    } } as never;
    api.get.mockReset().mockResolvedValueOnce(data).mockResolvedValue(empty);
    show('claude');
    fireEvent.click(await screen.findByRole('button', { name: /^A\s*1$/ }));
    await waitFor(() => expect(api.command).toHaveBeenCalledExactlyOnceWith('chat', {
      expected_revision: 7, type: 'reply', interaction_id: 'interaction',
      response: { kind: 'ask_user_question', answers: { 'Which path?': 'A' } },
    }));
    expect(soloIO).not.toHaveBeenCalled();
  });

  it.each(['input', 'arguments'] as const)('answers nested native Codex questions from %s without Solo IO', async (field) => {
    const data = pending('ask_user_question');
    const questions = [
      { id: 'stable-id', question: 'Which path?', options: [{ label: 'A' }, { label: 'B' }] },
    ];
    data.interactions[0].request = { params: { [field]: { questions } } } as never;
    api.get.mockReset().mockResolvedValueOnce(data).mockResolvedValue(empty);
    show('codex');
    fireEvent.click(await screen.findByRole('button', { name: /^A\s*1$/ }));
    await waitFor(() => expect(api.command).toHaveBeenCalledExactlyOnceWith('chat', {
      expected_revision: 7, type: 'reply', interaction_id: 'interaction',
      response: { answers: { 'stable-id': { answers: ['A'] } } },
    }));
    expect(soloIO).not.toHaveBeenCalled();
  });

  it('answers a dynamic question without a native id by its original question text', async () => {
    const data = pending('ask_user_question');
    data.interactions[0].request = { params: {
      tool: 'cindy__ask_user_question',
      arguments: { questions: [{ question: 'Which path?', options: [{ label: 'A' }, { label: 'B' }] }] },
    } } as never;
    api.get.mockReset().mockResolvedValueOnce(data).mockResolvedValue(empty);
    show('codex');
    fireEvent.click(await screen.findByRole('button', { name: /^A\s*1$/ }));
    await waitFor(() => expect(api.command).toHaveBeenCalledExactlyOnceWith('chat', {
      expected_revision: 7, type: 'reply', interaction_id: 'interaction',
      response: { answers: { 'Which path?': { answers: ['A'] } } },
    }));
    expect(soloIO).not.toHaveBeenCalled();
  });

  it('preserves the Solo empty-answer semantics when skipping a Codex dynamic question', async () => {
    const data = pending('ask_user_question');
    data.interactions[0].request = { params: {
      arguments: { questions: [{ id: 'skip-id', question: 'Which path?', options: [{ label: 'A' }, { label: 'B' }] }] },
    } } as never;
    api.get.mockReset().mockResolvedValueOnce(data).mockResolvedValue(empty);
    show('codex');
    fireEvent.click(await screen.findByRole('button', { name: 'chat.askUserQuestion.skip' }));
    await waitFor(() => expect(api.command).toHaveBeenCalledExactlyOnceWith('chat', {
      expected_revision: 7, type: 'reply', interaction_id: 'interaction',
      response: { answers: { 'skip-id': { answers: [] } } },
    }));
    expect(soloIO).not.toHaveBeenCalled();
  });

  it('isolates edited source when switching to another chat with the same request id', async () => {
    api.get.mockReset().mockResolvedValue(pending());
    const view = show();
    await editPlan('Private draft in chat one');
    view.rerender(<Tooltip.Provider><TeamConversationInteractions chatId="other" engine="codex" onChanged={() => {}} /></Tooltip.Provider>);
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    await editPlan('# Other chat plan');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).not.toContain('Private draft');
    act(() => api.emit({ type: 'chat:interaction', payload: { chat_id: 'other' } }));
  });
});
