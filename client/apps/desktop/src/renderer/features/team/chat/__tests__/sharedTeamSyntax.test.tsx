// @vitest-environment jsdom
import { snapshotOf } from '../../../../../test/vitest/teamConversationReplay';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useMemo } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { MessageStream, type ConversationStreamContract } from '@/components/chat/MessageStream';
import { TeamChatLink, teamChatLinkRoute } from '@/components/chat/TeamChatLink';
import { shareSelectionStore } from '@/components/chat/shareSelectionStore';
import { queryShareableMessageIds } from '@/lib/shareConversationImage';
import { createInitialState, reduceConversationEvent, type ChatMessage } from '@/lib/makerChatStore';
import { createTeamEngineAdapter } from '@cindy/maker-core';
import { TeamConversationReplayService } from '../../../../../main/team/teamConversation';
import { attachmentLinks, chipMentions, renderAttachmentImage, renderMentionLink } from '../../issues/mentions';
import { useTeamConversationActions } from '../TeamConversationActions';
import { TeamConversationMedia } from '../TeamConversationMedia';

const io = vi.hoisted(() => ({ solo: vi.fn(), read: vi.fn(), readBlob: vi.fn(), command: vi.fn(), subscribe: vi.fn(() => () => {}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }), initReactI18next: { type: '3rdParty', init: () => {} } }));
vi.mock('@/hooks/useStableTranslation', () => ({ useStableTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../conversationCommands', () => ({ conversationCommand: io.command }));
vi.mock('../../api', async (original) => ({ ...await original<typeof import('../../api')>(), teamApi: { readBlob: io.readBlob } }));
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
const png = 'data:image/png;base64,iVBORw0KGgo=';
let location = '';
function Location() { const current = useLocation(); location = current.pathname + current.search; return null; }
function Shell({ children }: { children: React.ReactNode }) {
  return <MemoryRouter initialEntries={['/team/space/chat?session=chat']}><Tooltip.Provider><ConfirmDialogProvider>
    <Routes><Route path="/team/:spaceId/*" element={<>{children}<Location /></>} /></Routes>
  </ConfirmDialogProvider></Tooltip.Provider></MemoryRouter>;
}
function Stream({ messages, view = 'main' }: { messages: ChatMessage[]; view?: string }) {
  const actions = useTeamConversationActions({ chatId: 'chat', anchors: [], revision: 1, onChanged: () => {}, onFork: () => {},
    link: (clientId) => `kwork://team/space/chat/chat?message=${encodeURIComponent(clientId)}`, addToChat: () => {} });
  const backend = useMemo<ConversationStreamContract>(() => ({
    shareScope: `team:space:chat:${view}`, actions, quote: () => {}, loadAround: async () => false,
    transformMarkdown: (content) => attachmentLinks(chipMentions(content)), renderLink: renderMentionLink, renderImage: renderAttachmentImage,
    toolPresentation: { renderContent: (text) => text, renderMedia: (url, kind) => <TeamConversationMedia chatId="chat" url={url} kind={kind} />, onOpenFile: io.solo },
  }), [actions, view]);
  return <div data-testid={`view-${view}`}><MessageStream sessionId={`team:space:chat:${view}`} workingDir="" historyLoaded messages={messages} conversation={backend} /></div>;
}
beforeEach(() => {
  io.solo.mockReset(); io.read.mockReset().mockResolvedValue({ dataUrl: png, mimeType: 'image/png', byteLength: 8 });
  io.readBlob.mockReset().mockResolvedValue(new Uint8Array([137, 80, 78, 71])); io.command.mockReset(); io.subscribe.mockClear();
  location = ''; shareSelectionStore.exit();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  vi.stubGlobal('CSS', { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character}`) });
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= function (x?: ScrollToOptions | number) { this.scrollTop = typeof x === 'number' ? x : x?.top ?? this.scrollTop; };
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:team-attachment') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
  window.electronAPI = { platform: 'win32', onSelectionContextMenuAddToChat: io.subscribe, team: { readConversationFile: io.read }, maker: new Proxy({}, { get: () => io.solo }), gitReview: new Proxy({}, { get: () => io.solo }), openPath: io.solo, showItemInFolder: io.solo, openExternal: io.solo } as never;
});
afterEach(() => { cleanup(); shareSelectionStore.exit(); vi.unstubAllGlobals(); });

describe('Team syntax through the production shared conversation body', () => {
  it.each(['user', 'assistant'] as const)('keeps mention and slash chips inside the real %s body and shared action bar', (role) => {
    const messages: ChatMessage[] = [{ clientId: 'syntax', role, content: 'Ask [@Eve](mention://employee/eve) with [/Review](slash://skill/review).', ...(role === 'assistant' ? { turnCompleted: true } : {}) }];
    const view = render(<Shell><Stream messages={messages} /></Shell>);
    const row = view.container.querySelector('[data-message-client-id="syntax"]')!;
    expect(row.querySelector('[data-mention="employee"]')?.textContent).toBe('@Eve');
    expect(row.querySelector('[data-mention="skill"]')?.textContent).toBe('/Review');
    expect(within(row as HTMLElement).getByRole('button', { name: 'chat.messageActionBar.copy' })).toBeTruthy();
    expect(row.textContent).not.toContain('mention://');
    expect(row.textContent).not.toContain('slash://');
    expect(io.solo).not.toHaveBeenCalled();
  });

  it('renders attachment images and file links through the real assistant Markdown plugin hooks', async () => {
    const view = render(<Shell><Stream messages={[{ clientId: 'attachment', role: 'assistant', content: '![sample.png](attachment://syntax-image)\n\n[report.txt](attachment://syntax-file)', turnCompleted: true }]} /></Shell>);
    await waitFor(() => expect(view.container.querySelector('img[data-description-image]')?.getAttribute('src')).toBe('blob:team-attachment'));
    expect(io.readBlob).toHaveBeenCalledExactlyOnceWith('syntax-image');
    expect(view.container.querySelector('[data-file-link="syntax-file"]')?.textContent).toBe('report.txt');
    expect(screen.getByRole('button', { name: 'chat.messageActionBar.copy' })).toBeTruthy();
    expect(io.solo).not.toHaveBeenCalled();
  });

  it.each(['user', 'assistant'] as const)('routes a production generated encoded Team anchor from the real %s body', async (role) => {
    const service = new TeamConversationReplayService({
      createAdapter: () => createTeamEngineAdapter(), getScope: () => 'account',
      fetchPage: async () => ({ events: [{ chat_id: 'chat', run_id: 'run', engine: 'codex', seq: 1, run_seq: 1, generation: 'generation', direction: 'inbound', created_at: '2026-10-31T12:00:00Z', event: { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { type: 'agentMessage', id: 'answer', text: 'Original answer' } } } }], next_cursor: 1, high_watermark: 1, generation: 'generation', revision: 1 }),
    });
    const replay = snapshotOf(await service.replay({ chatId: 'chat', reset: true }));
    let state = createInitialState('codex');
    replay.events.forEach((entry) => { state = reduceConversationEvent(state, entry); });
    const clientId = state.messages.find((message) => message.role === 'assistant')!.clientId;
    expect(clientId.startsWith('team:chat:generation:run:')).toBe(true);
    const href = `kwork://team/space/chat/chat?message=${encodeURIComponent(clientId)}`;
    const route = teamChatLinkRoute(href);
    expect(route).toBe(`/team/space/chat?session=chat&message=${encodeURIComponent(clientId)}`);
    render(<Shell><Stream messages={[{ clientId: 'link', role, content: role === 'assistant' ? `[Original answer](${href})` : href, ...(role === 'assistant' ? { turnCompleted: true } : {}) }]} /></Shell>);
    const link = screen.getByRole('link', { name: role === 'assistant' ? 'Original answer' : href });
    fireEvent.click(link);
    expect(location).toBe(route);
    expect(io.solo).not.toHaveBeenCalled();
  });

  it('keeps malformed encoded Team links inert without privileged IO', () => {
    const view = render(<Shell><TeamChatLink href="kwork://team/space/chat/chat?message=%ZZ">broken link</TeamChatLink></Shell>);
    expect(teamChatLinkRoute('kwork://team/space/chat/chat?message=%ZZ')).toBeNull();
    expect(view.container.querySelector('a')).toBeNull();
    expect(screen.getByText('broken link')).toBeTruthy();
    expect(io.solo).not.toHaveBeenCalled();
  });

  it.each(['kwork://team/space/chat/chat?message=m%0A', 'kwork://team/space/chat/chat?message=m\n'])('rejects a control character in the Team anchor without navigation (%j)', (href) => {
    render(<Shell><TeamChatLink href={href}>unsafe anchor</TeamChatLink></Shell>);
    expect(teamChatLinkRoute(href)).toBeNull();
    expect(screen.queryByRole('link', { name: 'unsafe anchor' })).toBeNull();
    fireEvent.click(screen.getByText('unsafe anchor'));
    expect(location).toBe('/team/space/chat?session=chat');
    expect(io.solo).not.toHaveBeenCalled();
  });

  it('shares body and delivered tool media within one view while isolating another view of the same chat', async () => {
    const messages: ChatMessage[] = [
      { clientId: 'user', role: 'user', content: 'Create an image' },
      { clientId: 'image-tool', role: 'tool_use', content: '', toolName: 'image_generate', toolUseId: 'image-call' },
      { clientId: 'image-result', role: 'tool_result', content: JSON.stringify({ xdt_image_url: png }), toolUseId: 'image-call' },
      { clientId: 'answer', role: 'assistant', content: 'Image created', turnCompleted: true },
    ];
    render(<Shell><Stream messages={messages} view="main" /><Stream messages={messages} view="dock" /></Shell>);
    const main = screen.getByTestId('view-main'); const dock = screen.getByTestId('view-dock');
    await waitFor(() => expect(main.querySelectorAll('img')).toHaveLength(1));
    const mainIds = queryShareableMessageIds('team:space:chat:main');
    const dockIds = queryShareableMessageIds('team:space:chat:dock');
    expect(mainIds).toContain('user'); expect(mainIds).toContain('answer');
    const mediaId = main.querySelector('[data-share-message-id]:has(img)')?.getAttribute('data-share-message-id');
    expect(mediaId).toBeTruthy(); expect(mainIds).toContain(mediaId); expect(dockIds).toContain(mediaId);
    expect(mainIds).toEqual(dockIds);
    expect(queryShareableMessageIds('team:space:chat')).toEqual([]);
    act(() => shareSelectionStore.enter('team:space:chat:main', 'user'));
    expect(main.querySelectorAll('[role="checkbox"]')).toHaveLength(3);
    expect(dock.querySelectorAll('[role="checkbox"]')).toHaveLength(0);
    expect(io.solo).not.toHaveBeenCalled();
  });
});
