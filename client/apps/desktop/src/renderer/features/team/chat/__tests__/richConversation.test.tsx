// @vitest-environment jsdom
import { snapshotOf } from '../../../../../test/vitest/teamConversationReplay';
import { cleanup, fireEvent, render as testingRender, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
const wrap = (ui: ReactNode) => <MemoryRouter><Tooltip.Provider><ConfirmDialogProvider>{ui}</ConfirmDialogProvider></Tooltip.Provider></MemoryRouter>;
const render = (ui: ReactNode) => testingRender(ui, { wrapper: ({ children }) => wrap(children) });
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { teamProcessMediaUrl, withToolProcessMedia } from '@cindy/maker-shared/tool-process-media';
import type { TurnChangeSetDetail } from '../../../../../shared/turnChangeSet';
import { createTeamEngineAdapter } from '@cindy/maker-core';
import { projectGeneratedImageDelivery } from '../../../../../main/cindy-media/generatedImageDelivery';
import { TeamConversationReplayService } from '../../../../../main/team/teamConversation';
import { createInitialState, reduceConversationEvent, type ChatMessage } from '@/lib/makerChatStore';
import { buildRenderItems, MessageStream, type ConversationStreamContract, type InlinePlanVisibility } from '@/components/chat/MessageStream';
import { PinnedPlanPanel } from '@/components/new-chat/PinnedPlanPanel';
import { AgentActionRow } from '@/components/chat/AgentActionRow';
import { TurnChangesCard } from '@/components/chat/TurnChangesCard';
import { TeamConversationMedia } from '../TeamConversationMedia';
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return { ...react, useSyncExternalStore: (subscribe: Parameters<typeof react.useSyncExternalStore>[0], getSnapshot: () => unknown, getServerSnapshot?: () => unknown) => react.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot ?? getSnapshot) };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }), initReactI18next: { type: '3rdParty', init: () => {} } }));
vi.mock('@/hooks/useStableTranslation', () => ({ useStableTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/chat/ToolPayloadLightbox', () => ({ ToolPayloadLightbox: ({ payload, allowRevealFile }: { payload: unknown; allowRevealFile?: boolean }) => <div data-testid="diff" data-allow-reveal={String(allowRevealFile)}>{JSON.stringify(payload)}</div> }));
const io = vi.hoisted(() => ({ turnChangeSets: [] as unknown[], solo: vi.fn(), read: vi.fn(), subscribe: vi.fn(() => () => {}) }));
vi.mock('@/components/chat/useTurnChangeSets', () => ({ useTurnChangeSets: () => io.turnChangeSets }));
vi.mock('@/components/chat/ChatImageView', () => ({ ChatImageView: ({ src }: { src: string }) => <img src={src} alt="" /> }));
vi.mock('@/components/chat/ChatSessionFileContext', async (original) => ({ ...await original<typeof import('@/components/chat/ChatSessionFileContext')>(), useChatSessionFileValue: () => ({ origin: { kind: 'local' } }) }));
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  // Chromium supplies CSS.escape; fixture client ids use only safe characters.
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= function (x?: ScrollToOptions | number) { this.scrollTop = typeof x === 'number' ? x : x?.top ?? this.scrollTop; };
  io.subscribe.mockClear();
  io.turnChangeSets = [];
  io.solo.mockReset();
  io.read.mockReset().mockResolvedValue({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png', byteLength: 8 });
  window.electronAPI = { platform: 'win32', onSelectionContextMenuAddToChat: io.subscribe, team: { readConversationFile: io.read }, maker: new Proxy({}, { get: () => io.solo }), gitReview: new Proxy({}, { get: () => io.solo }), showItemInFolder: io.solo, openPath: io.solo } as never;
});
afterEach(cleanup);
const display: ConversationStreamContract = {
  shareScope: 'team:space:chat:rich',
  actions: () => ({}),
  quote: vi.fn(),
  loadAround: async () => false,
  toolPresentation: {
    renderContent: (text) => <div>{text}</div>,
    renderMedia: (url, kind) => <TeamConversationMedia chatId="chat" url={url} kind={kind} />,
    onOpenFile: vi.fn(),
  },
};
function show(messages: ChatMessage[]) { return render(<MessageStream workingDir="" historyLoaded messages={messages} conversation={display} />); }

describe('Team shared rich stream', () => {
  it('uses the real Codex translator and reducer for file diffs and plan cards', () => {
    const adapter = createTeamEngineAdapter();
    adapter.start({ run_id: 'r', generation: 'g', engine: 'codex' });
    const events = [
      ...adapter.accept({ run_id: 'r', generation: 'g', engine: 'codex', direction: 'inbound', event: { method: 'item/completed', params: { threadId: 'th', turnId: 'turn', item: { type: 'fileChange', id: 'file', changes: [{ path: 'a.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-old\n+new' }], status: 'completed' } } } }),
      ...adapter.accept({ run_id: 'r', generation: 'g', engine: 'codex', direction: 'inbound', event: { method: 'turn/plan/updated', params: { threadId: 'th', turnId: 'turn', plan: [{ step: 'Read source', status: 'completed' }, { step: 'Validate change', status: 'inProgress' }] } } }),
    ];
    expect(events.some((event) => event.type === 'tool_use')).toBe(true);
    let state = createInitialState('codex');
    events.forEach((event, eventIndex) => { state = reduceConversationEvent(state, { event, eventIndex, seq: eventIndex + 1, persistId: `m${eventIndex}`, runId: 'r', generation: 'g', engine: 'codex', createdAt: 1700000000000 + eventIndex }); });
    const view = show(state.messages);
    expect(view.container.textContent).toContain('Read source');
    expect(view.container.textContent).toContain('Validate change');
    const group = view.container.querySelector('button[aria-expanded="false"]');
    if (group) fireEvent.click(group);
    expect(view.container.querySelector('[data-message-client-id]')).toBeTruthy();
    const toolButton = view.container.querySelector('[data-message-client-id] button');
    expect(toolButton).toBeTruthy();
    fireEvent.click(toolButton!);
    expect(screen.getByTestId('diff').textContent).toContain('a.ts');
    expect(screen.getByTestId('diff').getAttribute('data-allow-reveal')).toBe('false');
    adapter.dispose();
  });

  it.each(['claude', 'codex'] as const)('reports the Team inline plan card so the pinned capsule can take over once it scrolls away (%s)', (engine) => {
    const adapter = createTeamEngineAdapter();
    adapter.start({ run_id: 'r', generation: 'g', engine });
    const raw = engine === 'codex'
      ? { method: 'turn/plan/updated', params: { threadId: 'th', turnId: 'turn', plan: [{ step: 'Read source', status: 'completed' }, { step: 'Validate change', status: 'inProgress' }] } }
      : { type: 'assistant', session_id: 's', message: { id: 'msg', role: 'assistant', content: [{ type: 'tool_use', id: 'todo', name: 'TodoWrite', input: { todos: [
        { content: 'Read source', status: 'completed', activeForm: 'Reading source' },
        { content: 'Validate change', status: 'in_progress', activeForm: 'Validating change' },
      ] } }] } };
    const events = adapter.accept({ run_id: 'r', generation: 'g', engine, direction: 'inbound', event: raw });
    let state = createInitialState(engine === 'codex' ? 'codex' : 'claude-code');
    events.forEach((event, eventIndex) => { state = reduceConversationEvent(state, { event, eventIndex, seq: eventIndex + 1, persistId: `m${eventIndex}`, runId: 'r', generation: 'g', engine, createdAt: 1700000000000 + eventIndex }); });
    const reports: (InlinePlanVisibility | null)[] = [];
    render(<MessageStream workingDir="" historyLoaded isSessionStreaming messages={state.messages} conversation={display} onInlinePlanVisibilityChange={(value) => reports.push(value)} />);
    const key = reports.at(-1)?.key;
    expect(key).toBeTruthy();
    const pinned = (visible: boolean) => render(<PinnedPlanPanel sessionId="team:space:chat" messages={state.messages} animated streaming width={640} inlinePlanVisibility={{ key: key!, visible }} />).container;
    expect(pinned(true).querySelector('[data-pinned-plan]')).toBeNull();
    expect(pinned(false).querySelector('[data-pinned-plan]')).toBeTruthy();
    expect(io.solo).not.toHaveBeenCalled();
    adapter.dispose();
  });

  it('shows delivered inline images outside the tool work group without invoking local file protocols', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const view = show([{ clientId: 'tool', role: 'tool_use', content: '', toolName: 'image_generate', toolUseId: 't' }, { clientId: 'result', role: 'tool_result', toolUseId: 't', content: JSON.stringify({ xdt_image_url: png }) }]);
    await waitFor(() => expect(view.container.querySelector('img')?.getAttribute('src')).toBe(png));
    expect(view.container.querySelector('img[src^="xdt-file:"]')).toBeNull();
  });

  it('previews the already received Read text instead of opening a source path as an image', () => {
    const open = vi.fn();
    render(<AgentActionRow message={{ clientId: 'read', role: 'tool_use', content: '', toolName: 'Read', toolInput: { file_path: '/repo/a.ts' } }} toolResult="export const value = 1;" conversation={{ renderContent: (text) => text, renderMedia: () => null, onOpenFile: open }} />);
    fireEvent.click(screen.getByRole('button'));
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByTestId('diff').textContent).toContain('export const value = 1;');
    expect(screen.getByTestId('diff').getAttribute('data-allow-reveal')).toBe('false');
  });

  it('renders actual translated Codex generated images with the Team read bridge', async () => {
    const service = new TeamConversationReplayService({
      createAdapter: () => createTeamEngineAdapter(),
      getScope: () => 'test-account',
      resolveMedia: async (chatId, _runId, items) => items.map((item) => ({ kind: item.kind, url: teamProcessMediaUrl(chatId, item.path!), delivered: true })),
      fetchPage: async () => ({ events: [{ chat_id: 'chat', run_id: 'r', engine: 'codex', seq: 1, run_seq: 1, generation: 'g', direction: 'inbound', created_at: '2026-10-30T12:00:00Z', event: { method: 'item/completed', params: { threadId: 'th', turnId: 'turn', item: { type: 'imageGeneration', id: 'image', savedPath: '/tmp/generated.png', status: 'completed' } } } }], next_cursor: 1, high_watermark: 1, generation: 'g', revision: 1 }),
    });
    const replayed = snapshotOf(await service.replay({ chatId: 'chat', reset: true }));
    expect(replayed.events.some((entry) => entry.event.type === 'tool_use')).toBe(true);
    let state = createInitialState('codex');
    replayed.events.forEach((entry) => { state = reduceConversationEvent(state, entry); });
    const read = vi.fn().mockResolvedValue({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png', byteLength: 8 });
    window.electronAPI = { ...window.electronAPI, team: { readConversationFile: read } } as never;
    const view = show(state.messages);
    await waitFor(() => expect(view.container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo='));
    expect(read).toHaveBeenCalledWith({ chatId: 'chat', path: '/tmp/generated.png' });
  });

  it('does not expand the subagent card inline; child prose stays in the subagents panel', () => {
    const view = show([{ clientId: 'agent', role: 'tool_use', content: '', toolName: 'Agent', toolUseId: 'toolu_task', toolInput: { description: 'Inspect module' } }, { clientId: 'child', role: 'assistant', content: 'Detailed child finding', parentToolUseId: 'toolu_task' }]);
    expect(view.container.querySelector('details')).toBeNull();
    expect(view.container.querySelector('summary')).toBeNull();
    expect(screen.queryByText('Detailed child finding')).toBeNull();
  });
});

const changeSet: TurnChangeSetDetail = {
  id: 'turn-1', sessionId: 'chat', anchorClientId: 'user', anchorRunId: 'run-1',
  provider: 'codex', providerTurnId: 'native-turn', cwd: '/repo', state: 'complete',
  workspaceState: 'applied', isReversible: false, incompleteReasons: [], createdAt: 1, completedAt: 8,
  files: [{ id: 'diff-1', path: 'src/parity.ts', oldPath: null, status: 'modified', additions: 1, deletions: 1 }],
  fileCount: 1, additions: 1, deletions: 1, diffs: [],
};

function nativeTaskMessages(engine: 'cc' | 'codex'): ChatMessage[] {
  const adapter = createTeamEngineAdapter();
  const run = { run_id: 'r', generation: 'g', engine: engine === 'cc' ? 'claude' as const : 'codex' as const };
  adapter.start(run);
  const raw = engine === 'cc' ? [
    { type: 'assistant', uuid: 'a-spawn', message: { content: [{ type: 'tool_use', id: 'toolu_task', name: 'Agent', input: { description: 'Inspect child source' } }] } },
    { type: 'assistant', uuid: 'a-child', parent_tool_use_id: 'toolu_task', message: { content: [{ type: 'text', text: 'Detailed child finding' }] } },
  ] : [
    { method: 'thread/started', params: { thread: { id: 'root', cwd: '/repo' } } },
    { method: 'turn/started', params: { threadId: 'root', turn: { id: 'rootTurn' } } },
    { method: 'thread/started', params: { thread: { id: 'child', parentThreadId: 'root' } } },
    { method: 'item/started', params: { threadId: 'root', turnId: 'rootTurn', item: { id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child'], status: 'inProgress' } } },
    { method: 'turn/started', params: { threadId: 'child', turn: { id: 'childTurn' } } },
    { method: 'item/agentMessage/delta', params: { threadId: 'child', turnId: 'childTurn', itemId: 'childText', delta: 'Detailed child finding' } },
  ];
  let state = createInitialState(engine === 'cc' ? 'claude-code' : 'codex');
  raw.forEach((event, index) => adapter.accept({ ...run, direction: 'inbound', event }).forEach((translated, eventIndex) => {
    state = reduceConversationEvent(state, { event: translated, runId: 'r', generation: 'g', engine: run.engine, seq: index + 1, eventIndex, createdAt: 1700000000000 + index });
  }));
  adapter.dispose();
  expect(state.messages.some((message) => message.parentToolUseId === (engine === 'cc' ? 'toolu_task' : 'spawn'))).toBe(true);
  return state.messages;
}

describe('production Solo and Team viewport parity', () => {
  it.each(['cc', 'codex'] as const)('dispatches compact, work tools/media, turn changes and child prose through the same cards (%s)', (agentKind) => {
    const messages: ChatMessage[] = [
      { clientId: 'user', role: 'user', content: 'Inspect source' },
      { clientId: 'compact', role: 'assistant', content: 'must not become prose', systemCardType: 'compact', systemCardData: {} },
      { clientId: 'think', role: 'thinking', content: 'Inspecting the source', thinkingDurationMs: 2000 },
      { clientId: 'read', role: 'tool_use', content: '', toolName: 'Read', toolUseId: 'read-call', toolInput: { file_path: '/repo/a.ts' } },
      { clientId: 'read-result', role: 'tool_result', toolUseId: 'read-call', content: withToolProcessMedia('source text', [{ kind: 'image', url: teamProcessMediaUrl('chat', '/repo/step.png') }]) },
      ...nativeTaskMessages(agentKind),
      { clientId: 'answer', role: 'assistant', content: 'Final answer', turnCompleted: true },
    ];
    io.turnChangeSets = [changeSet];
    const props = { sessionId: 'chat', agentKind, remoteHostId: 'awb', workingDir: '', historyLoaded: true, messages };
    const soloHtml = renderToStaticMarkup(wrap(<MessageStream {...props} />));
    const teamHtml = renderToStaticMarkup(wrap(<MessageStream {...props} conversation={{ ...display, turnChangeSets: [changeSet], turnChangeActions: { openReview: vi.fn() } }} />));
    const dom = (html: string) => { const node = document.createElement('div'); node.innerHTML = html; return node; };
    const solo = dom(soloHtml);
    const team = dom(teamHtml);
    const shape = (node: HTMLElement) => [...node.querySelectorAll('[data-render-item-key]')].map((entry) => entry.getAttribute('data-render-item-key'));
    expect(shape(team)).toEqual(shape(solo));
    for (const node of [solo, team]) {
      expect(node.textContent).not.toContain('must not become prose');
      expect(node.textContent).toContain('src/parity.ts');
      expect(node.querySelectorAll('[data-agent-task-status]')).toHaveLength(1);
      expect(node.querySelector('details')).toBeNull();
      expect(node.textContent).not.toContain('Detailed child finding');
      expect(node.querySelectorAll('section')).toHaveLength(1);
    }
    expect(io.solo).not.toHaveBeenCalled();
  });

  it('hides undo and reapply when the backend supplies no apply capability', () => {
    render(<TurnChangesCard sessionId="chat" changeSet={{ ...changeSet, isReversible: true }} actions={{ openReview: vi.fn() }} />);
    expect(screen.queryByRole('button', { name: 'chat.turnChanges.undoAria' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.turnChanges.reapplyAria' })).toBeNull();
    expect(screen.queryByText('chat.turnChanges.undo')).toBeNull();
    expect(screen.queryByText('chat.turnChanges.reapply')).toBeNull();
    expect(io.solo).not.toHaveBeenCalled();
  });

  it('mounts Team work/tools/media, compact and review actions without Solo IO; task children stay out of the card', async () => {
    const openReview = vi.fn();
    const messages: ChatMessage[] = [
      { clientId: 'user', role: 'user', content: 'Inspect source' },
      { clientId: 'compact', role: 'assistant', content: 'not prose', systemCardType: 'compact', systemCardData: {} },
      { clientId: 'read', role: 'tool_use', content: '', toolName: 'Read', toolUseId: 'read-call', toolInput: { file_path: '/repo/a.ts' } },
      { clientId: 'read-result', role: 'tool_result', toolUseId: 'read-call', content: withToolProcessMedia('source text', [{ kind: 'image', url: teamProcessMediaUrl('chat', '/repo/step.png') }]) },
      ...nativeTaskMessages('codex'),
      { clientId: 'answer', role: 'assistant', content: 'Final answer', turnCompleted: true },
    ];
    const view = render(<MessageStream sessionId="chat" agentKind="codex" remoteHostId="awb" workingDir="" historyLoaded messages={messages} conversation={{ ...display, turnChangeSets: [changeSet], turnChangeActions: { openReview } }} />);
    for (let index = 0; index < 8; index++) {
      const closed = view.container.querySelector<HTMLButtonElement>('button[data-scroll-disclosure-header][aria-expanded="false"]');
      if (!closed) break;
      fireEvent.click(closed);
    }
    expect(view.container.querySelector('details')).toBeNull();
    const readButton = view.container.querySelector<HTMLButtonElement>('[data-message-client-id="read"] button');
    expect(readButton).toBeTruthy();
    fireEvent.click(readButton!);
    await waitFor(() => expect(io.read).toHaveBeenCalledWith({ chatId: 'chat', path: '/repo/step.png' }));
    expect(view.container.querySelector('img')?.getAttribute('src')).toContain('data:image/png;base64,');
    expect(view.container.textContent).not.toContain('not prose');
    expect(view.container.textContent).not.toContain('Detailed child finding');
    fireEvent.click(screen.getByRole('button', { name: 'chat.turnChanges.review' }));
    expect(openReview).toHaveBeenCalledWith(changeSet, undefined);
    fireEvent.contextMenu(screen.getByRole('button', { name: /src\/parity.ts/ }));
    expect(io.solo).not.toHaveBeenCalled();
  });

  it.each(['cc', 'codex'] as const)('keeps child delivered media in the parent artifact region and child messages out of the card (%s)', async (agentKind) => {
    const child = nativeTaskMessages(agentKind);
    const owner = agentKind === 'cc' ? 'toolu_task' : 'spawn';
    const url = teamProcessMediaUrl('chat', '/repo/child-generated.png');
    const delivered = projectGeneratedImageDelivery({ type: 'image', source: 'codex', data: { kind: 'generation', blockId: 'child-generated' }, agentMeta: { parentUuid: owner } }, { url, filename: 'child-generated.png' })!;
    let state = { ...createInitialState(agentKind === 'cc' ? 'claude-code' : 'codex'), messages: child };
    delivered.events.forEach((entry, eventIndex) => {
      state = reduceConversationEvent(state, { ...entry, runId: 'r', generation: 'g', engine: agentKind === 'cc' ? 'claude' : 'codex', seq: 20, eventIndex, createdAt: 1700000000020 });
    });
    expect(state.messages.find((message) => message.clientId === delivered.resultClientId)?.parentToolUseId).toBe(owner);
    const messages: ChatMessage[] = [{ clientId: 'user', role: 'user', content: 'Parent input' }, ...state.messages,
      { clientId: 'child-user', role: 'user', content: 'Internal child instruction', parentToolUseId: owner },
      { clientId: 'answer', role: 'assistant', content: 'Final answer', turnCompleted: true }];
    expect(buildRenderItems(messages).items.filter((item) => item.type === 'tool_media')).toEqual([
      expect.objectContaining({ key: 'subagent-media-user', items: [expect.objectContaining({ url })] }),
    ]);
    const props = { sessionId: 'chat', agentKind, remoteHostId: 'awb', workingDir: '', historyLoaded: true, messages };
    for (const conversation of [undefined, display]) {
      const teamDisplay = conversation ? { ...conversation, toolPresentation: { ...conversation.toolPresentation, renderMedia: (src: string) => <img src={src} alt="" /> } } : undefined;
      const html = renderToStaticMarkup(wrap(<MessageStream {...props} conversation={teamDisplay} />));
      const node = document.createElement('div'); node.innerHTML = html;
      expect(node.querySelectorAll('img')).toHaveLength(1);
      expect(node.querySelector('details')).toBeNull();
      expect(node.textContent).not.toContain('Internal child instruction');
      expect(io.solo).not.toHaveBeenCalled();
    }
    const view = render(<MessageStream {...props} conversation={display} />);
    await waitFor(() => expect(view.container.querySelectorAll('img')).toHaveLength(1));
    expect(view.container.querySelector('details')).toBeNull();
    expect(view.container.textContent).not.toContain('Internal child instruction');
    expect(io.solo).not.toHaveBeenCalled();
  });

  it('decodes a short process-media URI only at the Team file read bridge', async () => {
    const url = teamProcessMediaUrl('chat', '/repo/step with space.png');
    const view = render(<TeamConversationMedia chatId="chat" url={url} />);
    await waitFor(() => expect(view.container.querySelector('img')?.src).toContain('data:image/png;base64,'));
    expect(io.read).toHaveBeenCalledExactlyOnceWith({ chatId: 'chat', path: '/repo/step with space.png' });
    expect(io.solo).not.toHaveBeenCalled();
  });

  it.each(['team-media://chats/other/%2Frepo%2Fstep.png', 'team-media://chats/chat/%ZZ', 'team-media://chats/chat/path/extra', 'xdt-file:///repo/step.png'])('rejects foreign or malformed media without Solo IPC (%s)', (url) => {
    render(<TeamConversationMedia chatId="chat" url={url} />);
    expect(io.read).not.toHaveBeenCalled();
    expect(io.solo).not.toHaveBeenCalled();
  });
});
