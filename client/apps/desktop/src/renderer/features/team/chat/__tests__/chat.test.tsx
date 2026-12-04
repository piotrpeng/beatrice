// @vitest-environment jsdom
import { act, cleanup, fireEvent, render as testingRender, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Tooltip } from '@/components/ui/tooltip';
const render = (ui: ReactNode) => testingRender(<Tooltip.Provider>{ui}</Tooltip.Provider>);
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';
import { createRealtimeSync, type RealtimeSync } from '../../query/realtime';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));
/** 每次渲染注册的实时事件回调；emit 时都叫一遍（状态更新都是函数式的，旧回调也安全） */
const events = vi.hoisted(() => ({ handlers: new Set<(e: { type: string; payload?: unknown }) => void>() }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
/** Markdown 渲染次数：消息气泡重渲染就会涨 */
const mdRenders = vi.hoisted(() => ({ n: 0 }));

vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));
vi.mock('../../../../i18n', () => ({ default: { resolvedLanguage: 'zh-CN' } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm }),
  useOptionalConfirmDialog: () => ({ confirm }),
}));
vi.mock('@/lib/toast', () => ({ toast: toasts }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => {
    mdRenders.n += 1;
    return <div>{content}</div>;
  },
}));
vi.mock('../../events', () => ({
  useTeamEvents: (h: (e: { type: string; payload?: unknown }) => void) => {
    events.handlers.add(h);
  },
}));
const emit = (type: string, payload: unknown) =>
  act(() => {
    events.handlers.forEach((h) => h({ type, payload }));
    sync.handle({ type, space_id: 's1', payload } as never);
  });
vi.mock('../../nav', async (orig) => ({ ...(await orig<typeof import('../../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));

import { __test_internals as expandedBlocks } from '@/hooks/useExpandedBlockMemory';
import { _resetMessageNavRailPreferenceForTests } from '@/hooks/useMessageNavRailPreference';
import { commentDrafts, draftKeys, resetCommentDraftsForTest } from '../../comments/drafts';
import { SpaceCatalogProvider } from '../../issues/catalog';
import { ChatPage } from '../../pages/ChatPage';
import { issueChatLayout } from '../../pages/IssueDetailPage';
import { IssueChatDock } from '../IssueChatDock';
import { parseRawError } from '../../issues/detail/RunFailureNotice';
import { formatChatTime, formatTeamReplyTime, groupChats, pickStage, splitIssueRef, toPreview, withIssueRef, type TeamChat } from '../model';
import { __resetAppliedRestoresForTest } from '../ChatWindow';
import { RenameInput } from '../ChatMenu';

/** 对话输入框是富文本编辑器（contenteditable），Tiptap 把 editor 挂在 DOM 节点上：测试经它读写 */
type Box = HTMLElement & { editor: { getText: () => string; commands: { clearContent: (emit?: boolean) => void; insertContent: (t: string) => void } } };
const boxText = (el: Box) => el.editor.getText();
const typeIn = (el: Box, text: string) =>
  act(() => {
    el.editor.commands.clearContent(true);
    if (text) el.editor.commands.insertContent(text);
  });
// 编辑器量选区位置，jsdom 没有布局
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const chat = (id: string, extra: Partial<TeamChat> = {}): TeamChat => ({
  id, space_id: 's1', employee_id: 'e1', employee_name: 'Eve', employee_archived: false,
  can_invoke: true, user_id: 'u1', title: `Chat ${id}`, project_id: null, issue_id: null, status: 'active', pinned: false,
  pinned_at: null, has_unread: false, unread_count: 0, last_message: null, created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z', ...extra,
});
const emp = { id: 'e1', name: 'Eve', avatar: '', engine: 'codex', can_invoke: true, archived_at: null, description: '', starters: [] as { label: string; prompt: string }[] };
const emp2 = { ...emp, id: 'e2', name: 'Max', engine: 'claude' };
const msg = (id: string, role: 'user' | 'assistant', content: string, runId: string | null, extra = {}) => ({
  id, chat_id: 'c1', role, content, run_id: runId, failure_reason: null, elapsed_ms: null,
  created_at: '2026-10-01T00:00:00Z', attachments: [], ...extra,
});

/** 打开对话会发已读回执（POST …/read），断言「没有别的写请求」时不把它算进去 */
const nonReadPosts = () => api.post.mock.calls.filter(([p]) => !String(p).endsWith('/read'));

let routes: Record<string, unknown>;
function serve(extra: Record<string, unknown>) {
  routes = {
    '/team/v1/spaces/s1/employees?include_archived=true': [emp],
    '/team/v1/spaces/s1/projects': [{ id: 'p1', title: 'Chip' }],
    '/team/v1/spaces/s1/chats?status=active': [],
    '/team/v1/spaces/s1/chats?status=archived': [],
    '/team/v1/spaces/s1/chats/pending': [],
    '/team/v1/spaces/s1/statuses': [],
    '/team/v1/spaces/s1/labels': [],
    '/team/v1/spaces/s1/properties': [],
    '/team/v1/spaces/s1/members': [],
    '/team/v1/spaces/s1/squads': [],
    '/team/v1/spaces/s1/squads?include_archived=true': [],
    '/team/v1/spaces/s1/assignee-frequency': [],
    ...extra,
  };
  api.get.mockImplementation(async (path: string) => {
    if (path in routes) return routes[path];
    if (path.endsWith('/interactions')) return { interactions: [], generation: 'g1', revision: 0 };
    if (/^\/team\/v1\/runs\/[^/]+$/.test(path)) return { id: path.split('/').at(-1), model: 'test-model', status: 'completed', started_at: '2026-10-01T00:00:00Z', completed_at: '2026-10-01T00:00:01Z', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd: 0 } };
    if (path.startsWith('/team/v1/runs/')) return [];
    throw new Error(`unexpected ${path}`);
  });
}

let location = '';
function Where() {
  const loc = useLocation();
  location = loc.pathname + loc.search;
  return null;
}

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/team/:spaceId/chat" element={<SpaceCatalogProvider><ChatPage /><Where /></SpaceCatalogProvider>} />
        <Route path="/team/:spaceId/employees" element={<Where />} />
        <Route path="/team/:spaceId/employees/:employeeId" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

function openAnchoredPicker(trigger: HTMLElement) {
  // jsdom has no viewport geometry. These standalone pickers hide detached anchors.
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 40, 120, 30));
  vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1000);
  vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800);
  fireEvent.click(trigger);
}

/** 对话缓存靠实时同步更新：emit 的事件也送给它 */
let sync: RealtimeSync;
beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.stubGlobal('CSS', { ...CSS, escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character}`) });
  window.electronAPI = { ...window.electronAPI, onSelectionContextMenuAddToChat: vi.fn(() => () => {}), team: { ...window.electronAPI?.team, readConversationFile: vi.fn().mockResolvedValue({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png', byteLength: 8 }) } } as never;
  Element.prototype.scrollTo ??= function (x?: ScrollToOptions | number) { this.scrollTop = typeof x === 'number' ? x : x?.top ?? this.scrollTop; };
  teamQueryClient.clear();
  sync = createRealtimeSync(teamQueryClient);
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
  api.post.mockResolvedValue({}); // 打开对话会发已读回执，默认成功
  confirm.mockClear();
  events.handlers.clear();
  toasts.error.mockClear();
  localStorage.clear();
  resetCommentDraftsForTest();
  __resetAppliedRestoresForTest();
  expandedBlocks.reset(); // 「已工作」的展开记忆是模块级的，不能带到下一条用例
});

afterEach(() => {
  cleanup();
  sync.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('chat model', () => {
  it('groups pinned first, then recent, archived separately', () => {
    const g = groupChats([
      chat('a', { updated_at: '2026-10-02' }),
      chat('b', { pinned: true, pinned_at: '2026-10-01' }),
      chat('c', { status: 'archived' }),
      chat('d', { updated_at: '2026-10-03' }),
    ]);
    expect(g.pinned.map((c) => c.id)).toEqual(['b']);
    expect(g.recent.map((c) => c.id)).toEqual(['d', 'a']);
    expect(g.archived.map((c) => c.id)).toEqual(['c']);
  });

  it('picks the running stage from the queue status and the engine status', () => {
    expect(pickStage('queued', null)).toBe('queued');
    expect(pickStage('deferred', null)).toBe('retrying');
    expect(pickStage('waiting_local_directory', null)).toBe('waiting');
    expect(pickStage('running', null)).toBe('starting');
    expect(pickStage('running', 'Generating...')).toBe('agent');
  });
});

describe('chat list helpers', () => {
  it('collapses markdown into a one-line preview', () => {
    expect(toPreview('# Title\n\n```js\nx()\n```\n**bold** `code`  next')).toBe('Title bold code next');
    expect(toPreview('[UX-16 Demo](mention://issue/i16)\n\nsum it up')).toBe('UX-16 Demo sum it up');
  });

  it('puts the issue reference in front of the first message and splits it back out', () => {
    const content = withIssueRef({ id: 'i16', identifier: 'UX-16', title: 'Demo [x]' }, 'sum it up');
    expect(content).toBe('[UX-16 Demo x](mention://issue/i16)\n\nsum it up');
    expect(splitIssueRef(content)).toEqual({ ref: { id: 'i16', label: 'UX-16 Demo x' }, text: 'sum it up' });
    expect(splitIssueRef('plain [UX-1](mention://issue/i1)').ref).toBeNull();
  });

  it('includes the date and year of older replies while keeping the time of day', () => {
    const now = new Date(2026, 10, 25, 13);
    const date = (year: number, day: number) => new Date(year, 10, day, 10, 45).toISOString();
    expect(formatTeamReplyTime(date(2026, 25), 'en-GB', now)).toBe('10:45');
    expect(formatTeamReplyTime(date(2026, 24), 'en-GB', now)).toMatch(/24.*11.*10:45/);
    expect(formatTeamReplyTime(date(2025, 24), 'en-GB', now)).toMatch(/24.*11.*2025.*10:45/);
  });

  it('formats list times like an IM: clock today, month/day this year, full date before', () => {
    const now = new Date(2026, 9, 25, 15, 0);
    expect(formatChatTime(new Date(2026, 9, 25, 9, 5).toISOString(), 'en-US', now)).toMatch(/09:05/);
    expect(formatChatTime(new Date(2026, 2, 3).toISOString(), 'en-US', now)).toBe('3/3');
    expect(formatChatTime(new Date(2025, 2, 3).toISOString(), 'en-US', now)).toBe('3/3/2025');
    expect(formatChatTime('bad', 'en-US', now)).toBe('');
  });
});

describe('ChatPage', () => {
  it('拖会话列表右缘的分隔条改宽度、记在本机、重新挂载仍是拖过的宽度，双击还原', async () => {
    serve({});
    const pane = () => screen.getByTestId('chat-list-pane');
    renderAt('/team/s1/chat');
    await screen.findByRole('separator');
    expect(pane().style.width).toBe('320px');
    fireEvent.pointerDown(screen.getByRole('separator'), { button: 0, clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(document, { clientX: 380, pointerId: 1 });
    fireEvent.pointerUp(document, { pointerId: 1 });
    expect(pane().style.width).toBe('400px');
    expect(localStorage.getItem('team.listWidth')).toBe('400');
    cleanup();
    renderAt('/team/s1/chat');
    await screen.findByRole('separator');
    expect(pane().style.width).toBe('400px');
    fireEvent.doubleClick(screen.getByRole('separator'));
    expect(pane().style.width).toBe('320px');
    expect(localStorage.getItem('team.listWidth')).toBe('320');
  });

  it('starts a new chat lazily: starters only fill the input, the first send creates the chat then sends', async () => {
    serve({});
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/chats') return chat('c9', { title: '' });
      if (path === '/team/v1/chats/c9/messages') return { message: msg('m1', 'user', 'x', 'r1'), run_id: 'r1', queued: false };
      throw new Error(`unexpected post ${path}`);
    });
    renderAt('/team/s1/chat?employee=e1');
    const starter = await screen.findByRole('button', { name: 'starters.capabilities.label' });
    fireEvent.click(starter);
    const input = screen.getByRole('textbox', { name: 'input.label' }) as Box;
    await waitFor(() => expect(document.activeElement).toBe(input)); // 点开场建议后光标落进输入框（编辑器的聚焦是异步的）
    expect(boxText(input)).toBe('starters.capabilities.prompt');
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'input.send' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c9/messages', {
        content: 'starters.capabilities.prompt',
        attachment_ids: [],
        locale: 'zh-CN',
        request_id: expect.any(String),
        steer: true,
      }),
    );
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/chats', { employee_id: 'e1', project_id: null });
    await waitFor(() => expect(location).toBe('/team/s1/chat?session=c9&employee=e1'));
  });

  it('what is typed while the first message of a new chat is still sending stays in the box', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c9', { title: '' })],
      '/team/v1/chats/c9/messages?limit=50': { messages: [msg('m1', 'user', '第一句', 'r1')], has_more: false, next_cursor: null },
      '/team/v1/chats/c9/pending': { run_id: null, status: null, queued: [] },
    });
    let answer!: (v: unknown) => void;
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/chats') return chat('c9', { title: '' });
      if (path === '/team/v1/chats/c9/messages') return new Promise((r) => (answer = r));
      throw new Error(`unexpected post ${path}`);
    });
    renderAt('/team/s1/chat?employee=e1');
    await screen.findByRole('button', { name: 'starters.capabilities.label' }); // 员工加载好了才能发
    const input = screen.getByRole('textbox', { name: 'input.label' }) as Box;
    typeIn(input, '第一句');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c9/messages', expect.anything()));
    typeIn((await screen.findByRole('textbox', { name: 'input.label' })) as Box, '第二句');
    // 输入框到草稿有防抖：等这句真落进「新对话」草稿，再让第一条的发送返回
    await waitFor(() => expect(commentDrafts.get(draftKeys.chat('s1', 'new')).content).toBe('第二句'));
    await act(async () => answer({ message: msg('m1', 'user', '第一句', 'r1'), run_id: 'r1', queued: false }));
    await waitFor(() => expect(location).toBe('/team/s1/chat?session=c9&employee=e1'));
    await waitFor(async () => expect(boxText((await screen.findByRole('textbox', { name: 'input.label' })) as Box)).toBe('第二句'));
  });

  it('a starter click focuses the input with the caret at the end, so typing continues the prompt', async () => {
    serve({});
    renderAt('/team/s1/chat?employee=e1');
    fireEvent.click(await screen.findByRole('button', { name: 'starters.capabilities.label' }));
    const input = () => screen.getByRole('textbox', { name: 'input.label' }) as Box;
    await waitFor(() => expect(boxText(input())).toBe('starters.capabilities.prompt'));
    await waitFor(() => expect(document.activeElement).toBe(input()));
    const caretAtEnd = () => {
      const { selection, doc } = (input() as unknown as { editor: { state: { selection: { empty: boolean; from: number }; doc: { content: { size: number } } } } }).editor.state;
      return selection.empty && selection.from === doc.content.size - 1;
    };
    expect(caretAtEnd()).toBe(true);
    act(() => input().editor.commands.insertContent('接着写'));
    expect(boxText(input())).toBe('starters.capabilities.prompt接着写');
  });

  it('a first send that fails after the chat was created reuses that chat on retry instead of creating another', async () => {
    serve({});
    let sends = 0;
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/chats') return chat('c9', { title: '' });
      if (path === '/team/v1/chats/c9/messages') {
        if (++sends === 1) throw new Error('boom');
        return { message: msg('m1', 'user', 'x', 'r1'), run_id: 'r1', queued: false };
      }
      throw new Error(`unexpected post ${path}`);
    });
    renderAt('/team/s1/chat?employee=e1');
    fireEvent.click(await screen.findByRole('button', { name: 'starters.capabilities.label' }));
    const input = () => screen.getByRole('textbox', { name: 'input.label' }) as Box;
    await waitFor(() => expect(boxText(input())).toBe('starters.capabilities.prompt'));
    fireEvent.click(screen.getByRole('button', { name: 'input.send' }));
    await waitFor(() => expect(sends).toBe(1));
    await waitFor(() => expect(boxText(input())).toBe('starters.capabilities.prompt'));
    fireEvent.click(screen.getByRole('button', { name: 'input.send' }));
    await waitFor(() => expect(sends).toBe(2));
    expect(api.post.mock.calls.filter((c) => c[0] === '/team/v1/spaces/s1/chats')).toHaveLength(1);
  });

  it('the input is a rich editor: `/` lists only the employee\'s enabled skills and a pick is sent as a slash://skill link', async () => {
    serve({
      '/team/v1/spaces/s1/employees?include_archived=true': [
        { ...emp, skills: [{ id: 'k1', name: 'review', description: 'Review code', enabled: true }, { id: 'k2', name: 'rebase', description: '', enabled: false }] },
      ],
    });
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/chats') return chat('c9', { title: '' });
      if (path === '/team/v1/chats/c9/messages') return { message: msg('m1', 'user', 'x', 'r1'), run_id: 'r1', queued: false };
      throw new Error(`unexpected post ${path}`);
    });
    renderAt('/team/s1/chat?employee=e1');
    // 员工到了以后输入框会从「不可用」的版面重挂成可用的，等自动聚焦落到可编辑的那个再输入
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'input.label' })));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'input.label' }).getAttribute('contenteditable')).toBe('true'));
    const box = screen.getByRole('textbox', { name: 'input.label' }) as Box;
    typeIn(box, '/re');
    const list = await screen.findByRole('listbox', { name: 'slash.label' });
    expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual(['/reviewReview code']); // 没启用的 rebase 不列
    fireEvent.mouseDown(within(list).getByRole('option'));
    await waitFor(() => expect(screen.queryByRole('listbox', { name: 'slash.label' })).toBeNull());
    await waitFor(() => expect((screen.getByRole('button', { name: 'input.send' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'input.send' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c9/messages', { content: '[/review](slash://skill/k1)', attachment_ids: [], locale: 'zh-CN', request_id: expect.any(String), steer: true }),
    );
  });

  it('shows only fully written starters; people who can edit the employee get 「自定义开场建议」 to its settings', async () => {
    serve({
      '/team/v1/spaces/s1/employees?include_archived=true': [
        { ...emp, can_manage: true, starters: [{ label: 'Review', prompt: 'Review the PR' }, { label: '', prompt: 'half done' }] },
      ],
    });
    renderAt('/team/s1/chat?employee=e1');
    expect(await screen.findByRole('button', { name: 'Review' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'starters.capabilities.label' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'starters.customize' }));
    await waitFor(() => expect(location).toBe('/team/s1/employees/e1?tab=settings&focus=starters'));
  });

  it('readers do not get 「自定义开场建议」', async () => {
    serve({});
    renderAt('/team/s1/chat?employee=e1');
    await screen.findByRole('button', { name: 'starters.capabilities.label' });
    expect(screen.queryByRole('button', { name: 'starters.customize' })).toBeNull();
  });

  it('lists chats, opens one, and stopping an unstarted turn puts its text back in the input', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1'), chat('c2', { pinned: true, pinned_at: '2026-10-01' })],
      '/team/v1/spaces/s1/chats?status=archived': [chat('c3', { status: 'archived' })],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'please do it', 'r1')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: 'r1', status: 'queued', queued: [] },
    });
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/runs/r1/cancel') {
        routes['/team/v1/chats/c1/messages?limit=50'] = { messages: [], has_more: false, next_cursor: null };
        routes['/team/v1/chats/c1/pending'] = { run_id: null, status: null, queued: [] };
        routes['/team/v1/chats/c1/draft-restores'] = { restores: [{ id: 'd1', content: 'please do it' }] };
        return {};
      }
      throw new Error(`unexpected post ${path}`);
    });
    renderAt('/team/s1/chat?session=c1');
    expect(await screen.findByText('please do it')).toBeTruthy();
    expect(screen.getByText('list.pinnedGroup')).toBeTruthy();
    expect(screen.queryByText('Chat c3')).toBeNull(); // 已归档收在底部入口
    expect(screen.getByRole('button', { name: /list.archived/ })).toBeTruthy();
    const status = screen.getByRole('status', { name: 'status.label' });
    expect(within(status).getAllByText('stage.queued').length).toBeGreaterThan(0); // 扫光文字带一份高光副本
    fireEvent.click(screen.getByRole('button', { name: 'input.stop' }));
    await waitFor(() => expect(boxText(screen.getByRole('textbox', { name: 'input.label' }) as Box)).toBe('please do it'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/runs/r1/cancel');
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/chats/c1/draft-restores/d1'));
  });

  it('typing only re-renders the input: the message bubbles stay put and the draft reaches the box', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': {
        messages: [msg('m1', 'user', 'please do it', null), msg('m2', 'assistant', 'done, here it is', null)],
        has_more: false,
        next_cursor: null,
      },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
      '/team/v1/chats/c1/draft-restores': { restores: [] },
    });
    renderAt('/team/s1/chat?session=c1');
    expect(await screen.findByText('done, here it is')).toBeTruthy();
    const box = (await screen.findByRole('textbox', { name: 'input.label' })) as Box;
    await waitFor(() => expect(teamQueryClient.isFetching()).toBe(0));
    await act(async () => {});
    const before = mdRenders.n;
    for (const text of ['h', 'he', 'hel', 'hell', 'hello'])
      act(() => commentDrafts.setContent(draftKeys.chat('s1', 'c1'), text));
    await waitFor(() => expect(boxText(box)).toBe('hello'));
    expect(mdRenders.n).toBe(before);
  });

  it('a cancelled input the server kept (cancelled elsewhere / while away) lands in the input on open and on chat:done, once, then is consumed', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m0', 'assistant', 'hello', 'r0')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
      '/team/v1/chats/c1/draft-restores': { restores: [{ id: 'd0', content: 'late one' }] },
    });
    api.del.mockRejectedValueOnce(new Error('offline')); // 消费失败：下次再取到同一条也不能重复放（记录 id 全局唯一，模块级记录跨用例不清，所以和上一条用例用不同 id）
    renderAt('/team/s1/chat?session=c1');
    const box = () => screen.getByRole('textbox', { name: 'input.label' }) as Box;
    await waitFor(() => expect(boxText(box())).toBe('late one'));
    expect(api.del).toHaveBeenCalledWith('/team/v1/chats/c1/draft-restores/d0');

    routes['/team/v1/chats/c1/draft-restores'] = { restores: [{ id: 'd0', content: 'late one' }, { id: 'd2', content: 'later one' }] };
    emit('chat:done', { chat_id: 'c1', run_id: 'r9', status: 'cancelled', restored: [] });
    await waitFor(() => expect(boxText(box())).toBe('later one\n\nlate one'));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/chats/c1/draft-restores/d2'));

    emit('chat:done', { chat_id: 'c2', run_id: 'r9', status: 'cancelled', restored: [] }); // 别的对话的事件不取
    emit('chat:done', { chat_id: 'c1', run_id: 'r10', status: 'completed', restored: [] });
    await new Promise((r) => setTimeout(r, 30));
    expect(boxText(box())).toBe('later one\n\nlate one');
  });

  it('an archived chat says so in the disabled input, with unarchive in the send button spot', async () => {
    serve({
      // 直达一个已归档对话：主列表里没有，按 id 补一次 GET
      '/team/v1/chats/c1': chat('c1', { status: 'archived' }),
      '/team/v1/chats/c1/messages?limit=50': { messages: [], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.patch.mockResolvedValue(chat('c1'));
    renderAt('/team/s1/chat?session=c1');
    // 历史到了以后输入框会从「读取中」的版面搬进空对话的版面（重挂），所以每次现取
    const input = () => screen.getByRole('textbox', { name: 'input.label' }) as Box;
    await screen.findByRole('textbox', { name: 'input.label' });
    await waitFor(() => expect(input().getAttribute('placeholder')).toBe('blocked.archived'));
    await waitFor(() => expect(input().getAttribute('aria-disabled')).toBe('true'));
    expect(screen.queryByRole('button', { name: 'input.send' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'menu.unarchive' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/chats/c1/archive', { archived: false }));
  });

  it('the header has two lines: the title (click to rename) over employee · description; its menu pins, renames with focus in the input, and deletes without archiving', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'hi', null)], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.patch.mockResolvedValue(chat('c1'));
    api.del.mockResolvedValue({});
    const { container } = renderAt('/team/s1/chat?session=c1');
    await screen.findByText('hi');
    const header = container.querySelector('header') as HTMLElement;
    expect(header.querySelector('[data-chat-title]')?.textContent).toBe('Chat c1');
    expect(header.querySelector('[data-chat-employee]')?.textContent).toBe('Eve');
    expect(header.querySelector('[data-chat-description]')).toBeNull(); // 员工没写简介时第二行只有员工名
    const openMenu = () => fireEvent.keyDown(screen.getByRole('button', { name: 'window.menu' }), { key: 'Enter' });

    openMenu();
    const items = (await screen.findAllByRole('menuitem')).map((i) => i.textContent);
    expect(items).toEqual(['menu.pin', 'menu.rename', 'menu.archive', 'menu.delete']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'menu.rename' }));
    const rename = (await within(header).findByRole('textbox', { name: 'menu.rename' })) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(rename));
    expect([rename.selectionStart, rename.selectionEnd]).toEqual([0, 'Chat c1'.length]);
    fireEvent.change(rename, { target: { value: 'renamed' } });
    fireEvent.keyDown(rename, { key: 'Enter' });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/chats/c1', { title: 'renamed' }));
    expect(within(header).queryByRole('textbox')).toBeNull();

    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'menu.delete' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/chats/c1'));
    expect(confirm).toHaveBeenCalled();
    await waitFor(() => expect(location).toBe('/team/s1/chat'));
  });

  it('Esc leaves a rename without saving', async () => {
    serve({ '/team/v1/spaces/s1/chats?status=active': [chat('c1')] });
    renderAt('/team/s1/chat');
    fireEvent.keyDown(await screen.findByRole('button', { name: 'list.menu' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'menu.rename' }));
    const rename = await screen.findByRole('textbox', { name: 'menu.rename' });
    await waitFor(() => expect(document.activeElement).toBe(rename));
    fireEvent.change(rename, { target: { value: 'nope' } });
    fireEvent.keyDown(rename, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'menu.rename' })).toBeNull());
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('right-clicking a chat in the list opens the same menu as 「…」', async () => {
    serve({ '/team/v1/spaces/s1/chats?status=active': [chat('c1')] });
    renderAt('/team/s1/chat');
    const row = (await screen.findByRole('button', { name: 'list.menu' })).closest('[data-chat-id]') as HTMLElement;
    fireEvent.contextMenu(row, { clientX: 5, clientY: 5 });
    expect((await screen.findAllByRole('menuitem')).map((n) => n.textContent)).toEqual(['menu.pin', 'menu.rename', 'menu.archive', 'menu.delete']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'menu.rename' }));
    expect(await screen.findByRole('textbox', { name: 'menu.rename' })).toBeTruthy();
  });

  it('sending clears the input at once and shows the bubble before the server answers', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m0', 'user', 'earlier', null)], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    let answer: (v: unknown) => void = () => {};
    api.post.mockImplementation(() => new Promise((r) => (answer = r)));
    const { container } = renderAt('/team/s1/chat?session=c1');
    await screen.findByText('earlier');
    const input = screen.getByRole('textbox', { name: 'input.label' }) as Box;
    typeIn(input, 'right now');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(boxText(input)).toBe('');
    expect(within(container.querySelector('[aria-label="window.messages"]') as HTMLElement).getByText('right now')).toBeTruthy();
    routes['/team/v1/chats/c1/messages?limit=50'] = {
      messages: [msg('m0', 'user', 'earlier', null), msg('m1', 'user', 'right now', 'r1')],
      has_more: false,
      next_cursor: null,
    };
    answer({ message: msg('m1', 'user', 'right now', 'r1'), run_id: 'r1', queued: false });
    await waitFor(() => expect(container.querySelector('[data-message-id="m1"]')).toBeTruthy());
    expect(container.querySelector('[data-message-id="optimistic"]')).toBeNull();
  });

  it('a failed send puts the text back in the input', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m0', 'user', 'earlier', null)], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.post.mockRejectedValue(new Error('boom'));
    const { container } = renderAt('/team/s1/chat?session=c1');
    await screen.findByText('earlier');
    const input = screen.getByRole('textbox', { name: 'input.label' }) as Box;
    typeIn(input, 'oops');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(boxText(input)).toBe('oops'));
    expect(container.querySelector('[data-message-id="optimistic"]')).toBeNull();
  });

  it('queued follow-ups can be moved back to the input', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'first', 'r1')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': {
        run_id: 'r1', status: 'running', queued: [{ run_id: 'r2', status: 'queued', created_at: '', message_id: 'm2', content: 'second' }],
      },
    });
    api.del.mockResolvedValue({ cancelled: [{ run_id: 'r2', content: 'second' }] });
    renderAt('/team/s1/chat?session=c1');
    fireEvent.click(await screen.findByRole('button', { name: 'queue.edit' }));
    await waitFor(() => expect(boxText(screen.getByRole('textbox', { name: 'input.label' }) as Box)).toBe('second'));
    expect(api.del).toHaveBeenCalledWith('/team/v1/chats/c1/queued?run_id=r2');
  });

  it('a sent message shows its images as one group and its files as another, above the text bubble (like Solo)', async () => {
    // Keep the thumbnails outside the mock viewport so they don't fall back to file cards in jsdom.
    vi.stubGlobal('IntersectionObserver', class {
      observe() {}
      disconnect() {}
    });
    const att = (id: string, filename: string, content_type: string) => ({
      id, blob_id: `b-${id}`, issue_id: null, comment_id: null, filename, content_type, size_bytes: 10,
      uploader_type: 'member', uploader_id: 'u1', embedded: false, created_at: '',
    });
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': {
        messages: [
          msg('m1', 'user', 'see these', 'r1', {
            attachments: [att('a1', 'one.png', 'image/png'), att('a2', 'spec.pdf', 'application/pdf'), att('a3', 'two.png', 'image/png')],
          }),
        ],
        has_more: false,
        next_cursor: null,
      },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    const { container } = renderAt('/team/s1/chat?session=c1');
    const bubble = await screen.findByText('see these');
    const images = container.querySelector('[data-user-images]') as HTMLElement;
    const files = container.querySelector('[data-user-files]') as HTMLElement;
    expect([...images.querySelectorAll('[data-attachment-id]')].map((e) => e.getAttribute('data-attachment-id'))).toEqual(['a1', 'a3']);
    expect([...files.querySelectorAll('[data-attachment-id]')].map((e) => e.getAttribute('data-attachment-id'))).toEqual(['a2']);
    expect(screen.getByRole('button', { name: 'one.png' })).toBeTruthy();
    expect(screen.queryByText('one.png')).toBeNull();
    expect(screen.queryByText('two.png')).toBeNull();
    expect(screen.getByText('spec.pdf')).toBeTruthy();
    // 附件组在文字气泡上方
    expect(images.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(files.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps PDF and ZIP metadata on the last native reply even when CP and raw message ids differ', async () => {
    const attachment = (id: string, filename: string, content_type: string) => ({ id, blob_id: `b-${id}`, issue_id: null, comment_id: null, filename, content_type, size_bytes: 10, uploader_type: 'employee', uploader_id: 'e1', embedded: false, created_at: '' });
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('cp-final', 'assistant', 'CP final must not duplicate', 'r1', { attachments: [attachment('pdf', 'result.pdf', 'application/pdf'), attachment('zip', 'source.zip', 'application/zip')], elapsed_ms: 4000 })], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    const previous = window.electronAPI;
    window.electronAPI = { ...previous, team: { ...previous?.team, replayConversation: vi.fn().mockResolvedValue({ events: [{ event: { type: 'text', data: { text: 'Native final', isFinal: true } }, persistId: 'raw-final', createdAt: 1700000000000, runId: 'r1', seq: 1, eventIndex: 0, generation: 'g', engine: 'codex' }], anchors: [], visibleRunIds: ['r1'], media: [], turnChangeSets: [], next_cursor: 1, high_watermark: 1, generation: 'g', revision: 1, reset: true }) } } as never;
    try {
      const view = renderAt('/team/s1/chat?session=c1');
      await screen.findByText('Native final');
      expect(screen.queryByText('CP final must not duplicate')).toBeNull();
      expect(view.container.querySelectorAll('[data-attachment-id="pdf"]')).toHaveLength(1);
      expect(view.container.querySelectorAll('[data-attachment-id="zip"]')).toHaveLength(1);
    } finally { window.electronAPI = previous; }
  });

  it.each(['onlyimage', 'onlychild'] as const)('keeps PDF metadata in a reply slot for %s runs without root prose', async (kind) => {
    const attachment = { id: 'pdf', blob_id: 'b-pdf', issue_id: null, comment_id: null, filename: 'result.pdf', content_type: 'application/pdf', size_bytes: 10, uploader_type: 'employee', uploader_id: 'e1', embedded: false, created_at: '' };
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('cp-final', 'assistant', 'CP prose must not duplicate', 'r1', { attachments: [attachment], elapsed_ms: 4000 })], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    const events = kind === 'onlyimage' ? [
      { event: { type: 'tool_use', data: { toolUseId: 'codex-image-native', toolName: 'imagegen', input: {} } }, persistId: 'native-use' },
      { event: { type: 'tool_result_full', data: { toolUseId: 'codex-image-native' } }, persistId: 'native-result', resolvedContent: JSON.stringify({ ok: true, xdt_image_url: 'data:image/png;base64,iVBORw0KGgo=' }) },
    ] : [{ event: { type: 'text', data: { text: 'Child detail', isFinal: true }, agentMeta: { parentUuid: 'toolu_child' } }, persistId: 'raw-only' }];
    const previous = window.electronAPI;
    window.electronAPI = { ...previous, team: { ...previous?.team, replayConversation: vi.fn().mockResolvedValue({ events: events.map((entry, eventIndex) => ({ ...entry, createdAt: 1700000000000, runId: 'r1', seq: 1, eventIndex, generation: 'g', engine: 'codex' })), anchors: [], visibleRunIds: ['r1'], media: [], turnChangeSets: [], next_cursor: 1, high_watermark: 1, generation: 'g', revision: 1, reset: true }) } } as never;
    try {
      const view = renderAt('/team/s1/chat?session=c1');
      await waitFor(() => expect(view.container.querySelectorAll('[data-attachment-id="pdf"]')).toHaveLength(1));
      await waitFor(() => expect(view.container.querySelector('[data-message-id="cp-final"]')).toBeTruthy());
      expect(screen.queryByText('CP prose must not duplicate')).toBeNull();
      expect(view.container.querySelectorAll('[data-attachment-id="pdf"]')).toHaveLength(1);
      if (kind === 'onlyimage') expect(view.container.querySelector('img[src^="data:image/png"]')).toBeTruthy();
    } finally { window.electronAPI = previous; }
  });

  it('a message without attachments has no attachment groups', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'plain', 'r1')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    const { container } = renderAt('/team/s1/chat?session=c1');
    await screen.findByText('plain');
    expect(container.querySelector('[data-user-images], [data-user-files]')).toBeNull();
  });

  it('stopping an unstarted turn also restores the attachments', async () => {
    const att = { id: 'a1', blob_id: 'b1', issue_id: null, comment_id: null, filename: 'spec.pdf',
      content_type: 'application/pdf', size_bytes: 10, uploader_type: 'member', uploader_id: 'u1', embedded: false, created_at: '' };
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'see this', 'r1', { attachments: [att] })], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: 'r1', status: 'queued', queued: [] },
    });
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/runs/r1/cancel') {
        routes['/team/v1/chats/c1/messages?limit=50'] = { messages: [], has_more: false, next_cursor: null };
        routes['/team/v1/chats/c1/pending'] = { run_id: null, status: null, queued: [] };
        routes['/team/v1/chats/c1/draft-restores'] = { restores: [{ id: 'd1', content: 'see this', attachments: [att] }] };
        return {};
      }
      throw new Error(`unexpected post ${path}`);
    });
    renderAt('/team/s1/chat?session=c1');
    await screen.findByText('see this');
    fireEvent.click(screen.getByRole('button', { name: 'input.stop' }));
    // 文字回到输入框，附件也跟着回来
    await waitFor(() => expect(boxText(screen.getByRole('textbox', { name: 'input.label' }) as Box)).toBe('see this'));
    await waitFor(() => expect(screen.getByText('spec.pdf')).toBeTruthy());
  });

  it('sends an attachment-only message (long paste folded into a file)', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.post.mockResolvedValue({ message: msg('m1', 'user', '', 'r1'), run_id: 'r1', queued: false });
    renderAt('/team/s1/chat?session=c1');
    await screen.findByRole('textbox', { name: 'input.label' });
    await waitFor(() => expect(document.querySelector('[data-skeleton]')).toBeNull());
    // 长粘贴折成 pasted-text.txt 后正文是空的，只剩附件
    act(() => {
      commentDrafts.setAttachments(draftKeys.chat('s1', 'c1'), [
        { id: 'b1', filename: 'pasted-text.txt', size_bytes: 5000, content_type: 'text/plain' },
      ]);
    });
    await waitFor(() => expect(screen.getByText('pasted-text.txt')).toBeTruthy());
    // 只有附件也能发（照 Solo 的判空）
    fireEvent.click(await screen.findByRole('button', { name: 'input.send' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c1/messages', { content: '', attachment_ids: ['b1'], locale: 'zh-CN', request_id: expect.any(String), steer: true }));
  });

  it('sends with Enter in an existing chat', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.post.mockResolvedValue({ message: msg('m1', 'user', 'hi', 'r1'), run_id: 'r1', queued: false });
    renderAt('/team/s1/chat?session=c1');
    await screen.findByRole('textbox', { name: 'input.label' });
    await waitFor(() => expect(document.querySelector('[data-skeleton]')).toBeNull()); // 历史回来后空对话换成开场页，输入框跟着换
    const input = screen.getByRole('textbox', { name: 'input.label' }) as Box;
    typeIn(input, 'hi');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c1/messages', { content: 'hi', attachment_ids: [], locale: 'zh-CN', request_id: expect.any(String), steer: true }));
    expect(location).toBe('/team/s1/chat?session=c1');
  });

  it('keeps the submission key after reopening without restoring a withdrawn message from its receipt', async () => {
    const path = '/team/v1/chats/c1/messages?limit=50';
    const emptyHistory = { messages: [], has_more: false, next_cursor: null };
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      [path]: emptyHistory,
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    const accepted = { message: msg('m1', 'user', 'retry me', 'r1'), run_id: 'r1', queued: false };
    let times = 0;
    api.post.mockImplementation(async (path: string) => {
      if (path.endsWith('/messages') && times++ === 0) throw new Error('Lost connection');
      return accepted;
    });
    const firstView = renderAt('/team/s1/chat?session=c1');
    await screen.findByRole('textbox', { name: 'input.label' });
    await waitFor(() => expect(document.querySelector('[data-skeleton]')).toBeNull());
    const input = screen.getByRole('textbox', { name: 'input.label' }) as Box;
    typeIn(input, 'retry me');
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByText('Lost connection');
    await waitFor(() => expect(boxText(screen.getByRole('textbox', { name: 'input.label' }) as Box)).toBe('retry me'));
    firstView.unmount();
    resetCommentDraftsForTest();
    const { container } = renderAt('/team/s1/chat?session=c1');
    await waitFor(() => expect(boxText(screen.getByRole('textbox', { name: 'input.label' }) as Box)).toBe('retry me'));
    const originalGet = api.get.getMockImplementation()!;
    let completeHistory!: (result: typeof emptyHistory) => void;
    const pendingHistory = new Promise<typeof emptyHistory>((resolve) => { completeHistory = resolve; });
    const loadHistory = vi.fn(() => pendingHistory);
    api.get.mockImplementation((url: string) => url === path ? loadHistory() : originalGet(url));
    fireEvent.click(screen.getByRole('button', { name: 'input.send' }));
    const sends = () => api.post.mock.calls.filter(([path]) => String(path).endsWith('/messages'));
    try {
      await waitFor(() => expect(loadHistory).toHaveBeenCalled());
      expect(sends()).toHaveLength(2);
      expect(sends()[0][1]).toEqual(sends()[1][1]);
      expect(container.querySelector('[data-message-id="m1"]')).toBeNull();
    } finally {
      await act(async () => completeHistory(emptyHistory));
    }
  });

  it('adds a note to a selected completed reply and sends it as the next message', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': {
        messages: [msg('reply-1', 'assistant', 'Original line', 'r0')], has_more: false, next_cursor: null,
      },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.post.mockResolvedValue({ message: msg('m1', 'user', 'annotation', 'r1'), run_id: 'r1', queued: false });
    const selectionRect = { ...rect, right: 60, width: 60, bottom: 20, height: 20 };
    const bounds = vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(selectionRect as DOMRect);
    const rects = vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([selectionRect] as unknown as DOMRectList);
    try {
      renderAt('/team/s1/chat?session=c1');
      const input = await screen.findByRole('textbox', { name: 'input.label' });
      await waitFor(() => expect(document.activeElement).toBe(input));
      const text = await screen.findByText('Original line');
      expect(text.closest('[data-comment-content]')?.getAttribute('data-comment-content')).toBe('reply-1');
      input.blur();
      const node = text.firstChild as Text;
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, node.length);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      expect(window.getSelection()?.toString()).toBe('Original line');
      fireEvent.mouseUp(text);
      await screen.findByRole('button', { name: 'chat.quote.addToConversation' });
      fireEvent.click(await screen.findByRole('button', { name: 'annotation.add' }));
      fireEvent.change(await screen.findByRole('textbox', { name: 'annotation.noteLabel' }), { target: { value: 'Expand this' } });
      fireEvent.click(screen.getByRole('button', { name: 'annotation.confirmAdd' }));
      fireEvent.click(screen.getByRole('button', { name: 'input.send' }));
      await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c1/messages',
        expect.objectContaining({ content: '> Original line\n\nExpand this' })));
      await waitFor(() => expect(commentDrafts.get(draftKeys.chat('s1', 'c1')).annotations).toEqual([]));
    } finally {
      bounds.mockRestore();
      rects.mockRestore();
      window.getSelection()?.removeAllRanges();
    }
  });

  it('list rows show the last message (kept while replying), a working ring on the avatar, and an unread dot', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [
        chat('c1', { last_message: { role: 'user', content: '**hello**\nthere', failure_reason: null, created_at: '2026-10-01T00:00:00Z' } }),
        chat('c2', { has_unread: true, last_message: { role: 'assistant', content: 'done', failure_reason: null, created_at: '2026-10-01T00:00:00Z' } }),
        chat('c3', { last_message: { role: 'assistant', content: 'x', failure_reason: 'timeout', created_at: '2026-10-01T00:00:00Z' } }),
      ],
      '/team/v1/spaces/s1/chats/pending': [{ run_id: 'r1', status: 'running', chat_id: 'c2' }],
    });
    const { container } = renderAt('/team/s1/chat');
    const row = (id: string) => container.querySelector(`[data-chat-id="${id}"]`) as HTMLElement;
    await waitFor(() => expect(row('c2').querySelector('[data-chat-typing]')).toBeTruthy());
    expect(within(row('c1')).getByText('list.youhello there')).toBeTruthy();
    // 在跑：第二行换成扫光的「正在回复…」
    const typing = row('c2').querySelector('[data-chat-typing]');
    expect(typing?.className).toContain('shimmer-text');
    expect(typing?.firstChild?.textContent).toBe('list.typing');
    expect(within(row('c2')).queryByText('done')).toBeNull();
    expect(row('c1').querySelector('[data-chat-typing]')).toBeNull();
    // 扫光表示「在干活」、点表示「要我处理」，两者同时出现：在跑不盖住未读点
    expect(within(row('c2')).getByLabelText('list.unread')).toBeTruthy();
    // 失败只亮红点，预览照旧是最后一条消息（照 Solo：error 在状态位）
    expect(within(row('c3')).getByLabelText('list.failed')).toBeTruthy();
    expect(within(row('c3')).getByText('x')).toBeTruthy();
  });

  it('list rows show one unread dot with no count, and it clears the moment the chat is opened', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [
        chat('c1', { has_unread: true, unread_count: 3 }),
        chat('c2', { has_unread: true, unread_count: 120 }),
      ],
    });
    const { container } = renderAt('/team/s1/chat');
    const dot = (id: string) => container.querySelector(`[data-chat-id="${id}"] [data-chat-unread]`);
    await waitFor(() => expect(dot('c1')).toBeTruthy());
    expect(dot('c2')).toBeTruthy();
    expect(container.querySelector('[data-chat-unread-count]')).toBeNull();
    fireEvent.click(container.querySelector('[data-chat-id="c1"]') as HTMLElement);
    await waitFor(() => expect(dot('c1')).toBeNull());
    expect(dot('c2')).toBeTruthy();
  });

  it('opening an unread chat sends the read receipt, even though the click already cleared its dot locally', async () => {
    serve({ '/team/v1/spaces/s1/chats?status=active': [chat('c1', { has_unread: true, unread_count: 1 })] });
    const { container } = renderAt('/team/s1/chat');
    await waitFor(() => expect(container.querySelector('[data-chat-id="c1"] [data-chat-unread]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-chat-id="c1"]') as HTMLElement);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c1/read'));
  });

  it('waits to send the read receipt until the chat window is visible and focused', async () => {
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    serve({ '/team/v1/spaces/s1/chats?status=active': [chat('c1', { has_unread: true, unread_count: 1 })] });
    const { container } = renderAt('/team/s1/chat?session=c1');
    await waitFor(() => expect(container.querySelector('[data-chat-id="c1"]')).toBeTruthy());
    expect(api.post).not.toHaveBeenCalledWith('/team/v1/chats/c1/read');
    visible.mockReturnValue('visible');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c1/read'));
  });

  it('a failed read receipt is sent once and not retried in a loop', async () => {
    serve({ '/team/v1/spaces/s1/chats?status=active': [chat('c1', { has_unread: true, unread_count: 1 })] });
    api.post.mockRejectedValue(new Error('offline'));
    const { container } = renderAt('/team/s1/chat');
    await waitFor(() => expect(container.querySelector('[data-chat-id="c1"] [data-chat-unread]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-chat-id="c1"]') as HTMLElement);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c1/read'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(api.post.mock.calls.filter(([p]) => p === '/team/v1/chats/c1/read')).toHaveLength(1);
  });

  it('an archived chat with an unread reply shows no unread dot in the archived list', async () => {
    serve({ '/team/v1/spaces/s1/chats?status=archived': [chat('c3', { status: 'archived', has_unread: true, unread_count: 2 })] });
    const { container } = renderAt('/team/s1/chat');
    fireEvent.click(await screen.findByRole('button', { name: /list.archived/ }));
    await waitFor(() => expect(container.querySelector('[data-chat-id="c3"]')).toBeTruthy());
    expect(container.querySelector('[data-chat-id="c3"] [data-chat-unread]')).toBeNull();
  });

  it('list rows show a blue dot for a reply waiting for the user, ahead of the typing spinner', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1'), chat('c2')],
      '/team/v1/spaces/s1/chats/pending': [{ run_id: 'r1', status: 'running', chat_id: 'c2', awaiting: true }],
    });
    const { container } = renderAt('/team/s1/chat');
    const row = (id: string) => container.querySelector(`[data-chat-id="${id}"]`) as HTMLElement;
    await waitFor(() => expect(row('c2').querySelector('[data-chat-awaiting]')).toBeTruthy());
    expect(row('c2').querySelector('[data-chat-typing]')).toBeNull();
    expect(row('c1').querySelector('[data-chat-awaiting]')).toBeNull();
  });

  it('the rename box regenerates a title into the box without saving it; Enter saves it', async () => {
    const onDone = vi.fn();
    const onRegenerate = vi.fn().mockResolvedValue({ title: '新标题', reason: null });
    testingRender(<RenameInput initial="旧标题" onDone={onDone} onRegenerate={onRegenerate} />);
    fireEvent.click(screen.getByLabelText('common:ccAgent.rename.aiRename'));
    await waitFor(() => expect((screen.getByLabelText('menu.rename') as HTMLInputElement).value).toBe('新标题'));
    expect(onRegenerate).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByLabelText('menu.rename'), { key: 'Enter' });
    expect(onDone).toHaveBeenCalledWith('新标题');
  });

  it('the rename box says why it could not title a chat with no messages, and leaves the box alone', async () => {
    toasts.warning.mockClear();
    const onDone = vi.fn();
    const onRegenerate = vi.fn().mockResolvedValue({ title: null, reason: 'no_messages' });
    testingRender(<RenameInput initial="新对话" onDone={onDone} onRegenerate={onRegenerate} />);
    fireEvent.click(screen.getByLabelText('common:ccAgent.rename.aiRename'));
    await waitFor(() => expect(toasts.warning).toHaveBeenCalledWith('aiRename:noMaterial'));
    expect((screen.getByLabelText('menu.rename') as HTMLInputElement).value).toBe('新对话');
    expect(onDone).not.toHaveBeenCalled();
  });

  it('a failed Magic shows the same failure toast as Solo, and never saves by itself', async () => {
    toasts.warning.mockClear();
    const onDone = vi.fn();
    const onRegenerate = vi.fn().mockResolvedValue({ title: null, reason: 'model_failed' });
    testingRender(<RenameInput initial="旧标题" onDone={onDone} onRegenerate={onRegenerate} />);
    fireEvent.click(screen.getByLabelText('common:ccAgent.rename.aiRename'));
    await waitFor(() => expect(toasts.warning).toHaveBeenCalledWith('common:ccAgent.rename.aiRenameFailed'));
    expect((screen.getByLabelText('menu.rename') as HTMLInputElement).value).toBe('旧标题');
    expect(onDone).not.toHaveBeenCalled();
  });

  it('opening a chat paints a skeleton until its history arrives, not the empty starter page', async () => {
    let release: (v: unknown) => void = () => {};
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    const history = { messages: [msg('m1', 'user', 'hi', null)], has_more: false, next_cursor: null };
    const base = api.get.getMockImplementation() as (p: string) => Promise<unknown>;
    api.get.mockImplementation((path: string) =>
      path === '/team/v1/chats/c1/messages?limit=50' ? new Promise((r) => (release = r)) : base(path),
    );
    const { container } = renderAt('/team/s1/chat?session=c1');
    await waitFor(() => expect(container.querySelector('[data-chat-skeleton]')).toBeTruthy());
    expect(screen.queryByText('hi')).toBeNull();
    await act(async () => release(history));
    expect(await screen.findByText('hi')).toBeTruthy();
    expect(container.querySelector('[data-chat-skeleton]')).toBeNull();
  });

  it('"steer" on a queued message raises it on the server, then stops the turn the server names', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'first', 'r1')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': {
        run_id: 'r1', status: 'running',
        queued: [{ run_id: 'r2', status: 'queued', created_at: '', message_id: 'm2', content: 'second' }],
      },
    });
    api.post.mockImplementation(async (path: string) =>
      path.endsWith('/prioritize') ? { run_id: 'r2', active_run_id: 'r1' } : {},
    );
    renderAt('/team/s1/chat?session=c1');
    fireEvent.click(await screen.findByRole('button', { name: 'queue.steer' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/runs/r1/cancel'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c1/queued/r2/prioritize');
    expect(nonReadPosts().map((c) => c[0])).toEqual(['/team/v1/chats/c1/queued/r2/prioritize', '/team/v1/runs/r1/cancel']);
  });

  it('"steer" waits until the current turn has started (it is disabled while the head is only queued)', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'first', 'r1')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': {
        run_id: 'r1', status: 'queued',
        queued: [{ run_id: 'r2', status: 'queued', created_at: '', message_id: 'm2', content: 'second' }],
      },
    });
    renderAt('/team/s1/chat?session=c1');
    const steer = (await screen.findByRole('button', { name: 'queue.steer' })) as HTMLButtonElement;
    expect(steer.disabled).toBe(true);
  });

  it('keeps one input draft per chat: switching away and back restores it, sending clears it', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1'), chat('c2', { employee_id: 'e1' })],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'one', null)], has_more: false, next_cursor: null },
      '/team/v1/chats/c2/messages?limit=50': { messages: [{ ...msg('m2', 'user', 'two', null), chat_id: 'c2' }], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
      '/team/v1/chats/c2/pending': { run_id: null, status: null, queued: [] },
    });
    const { container } = renderAt('/team/s1/chat?session=c1');
    await screen.findByText('one');
    const box = () => screen.getByRole('textbox', { name: 'input.label' }) as Box;
    typeIn(box(), 'half-written');
    fireEvent.click(container.querySelector('[data-chat-id="c2"]') as HTMLElement);
    await screen.findByText('two');
    expect(boxText(box())).toBe('');
    typeIn(box(), 'other draft');
    fireEvent.click(container.querySelector('[data-chat-id="c1"]') as HTMLElement);
    await screen.findByText('one');
    expect(boxText(box())).toBe('half-written');
    expect(commentDrafts.get(draftKeys.chat('s1', 'c2')).content).toBe('other draft');

    api.post.mockResolvedValue({ message: msg('m3', 'user', 'half-written', 'r1'), run_id: 'r1', queued: false });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c1/messages', { content: 'half-written', attachment_ids: [], locale: 'zh-CN', request_id: expect.any(String), steer: true }));
    await waitFor(() => expect(commentDrafts.get(draftKeys.chat('s1', 'c1')).content).toBe(''));
  });

  it('D-2211 pages CP users, attachments and native replies as one window instead of exposing the full raw history', async () => {
    // The short fixture must not trigger optional nav-rail idle backfill before the explicit scroll.
    localStorage.setItem('chat.messageNavRail.enabled', 'false');
    _resetMessageNavRailPreferenceForTests();
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000);
    const at = (index: number) => new Date(1700000000000 + index * 1000).toISOString();
    const user = (index: number) => msg(`user-${index}`, 'user', `history question ${index}`, `r${index}`, { created_at: at(index * 2) });
    const reply = (index: number) => msg(`reply-${index}`, 'assistant', `CP reply ${index}`, `r${index}`, { created_at: at(index * 2 + 1) });
    const attachment = { id: 'history-file', blob_id: 'history-file', filename: 'acc-history.txt', content_type: 'text/plain', size: 8, url: '/file' };
    const first = [user(1), reply(1), user(2), reply(2)];
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: first, has_more: true, next_cursor: 'older' },
      '/team/v1/chats/c1/messages?before=older&limit=50': { messages: [{ ...user(0), attachments: [attachment] }, reply(0)], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    const previous = window.electronAPI;
    window.electronAPI = { ...previous, team: { ...previous?.team, replayConversation: vi.fn().mockResolvedValue({
      events: [0, 1, 2].map((index) => ({ event: { type: 'text', data: { text: `Native reply ${index}`, isFinal: true } }, persistId: `raw-${index}`, createdAt: Date.parse(at(index * 2 + 1)), runId: `r${index}`, seq: index + 1, eventIndex: 0, generation: 'g', engine: 'codex' })),
      anchors: [], visibleRunIds: ['r0', 'r1', 'r2'], media: [], turnChangeSets: [], next_cursor: 3, high_watermark: 3, generation: 'g', revision: 1, reset: true,
    }) } } as never;
    try {
      const { container } = renderAt('/team/s1/chat?session=c1');
      await screen.findByText('Native reply 2');
      expect(screen.getByText('history question 1')).toBeTruthy();
      expect(screen.queryByText('Native reply 0')).toBeNull();
      expect(screen.queryByText('history question 0')).toBeNull();
      expect(api.get.mock.calls.filter(([path]) => String(path).includes('before='))).toHaveLength(0);
      const scroll = container.querySelector('[data-scroll-container]') as HTMLElement;
      Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 500 });
      Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 2000 });
      scroll.scrollTop = 0;
      fireEvent.scroll(scroll);
      await screen.findByText('history question 0');
      expect(screen.getAllByText('Native reply 0')).toHaveLength(1);
      expect(screen.getByText('acc-history.txt')).toBeTruthy();
      expect(api.get.mock.calls.filter(([path]) => String(path).includes('before=older'))).toHaveLength(1);
    } finally { window.electronAPI = previous; height.mockRestore(); scrollHeight.mockRestore(); _resetMessageNavRailPreferenceForTests(); }
  });

  it.each(['success', 'failure', 'stalled'] as const)('D-2211 skips rolled-back-only pages and permits retry without draining valid history (%s)', async (mode) => {
    const previous = window.electronAPI;
    const nativeEvent = { event: { type: 'text', data: { text: 'Retained native answer', isFinal: true } }, persistId: 'retained-raw', createdAt: 1700000001000, runId: 'retained', seq: 1, eventIndex: 0, generation: 'g2', engine: 'codex' };
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('deleted-user', 'user', 'Rolled back question', 'removed'), msg('deleted-reply', 'assistant', 'Rolled back answer', 'removed')], has_more: true, next_cursor: 'older' },
      '/team/v1/chats/c1/messages?before=older&limit=50': { messages: [msg('retained-user', 'user', 'Retained question', 'retained')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    const get = api.get.getMockImplementation()!;
    let failed = false;
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('before=older') && !failed && mode !== 'success') {
        failed = true;
        if (mode === 'failure') throw new Error('history fetch failed');
        return { messages: [], has_more: true, next_cursor: 'older' };
      }
      return get(path);
    });
    window.electronAPI = { ...previous, team: { ...previous?.team, replayConversation: vi.fn().mockResolvedValue({ events: [nativeEvent], anchors: [], visibleRunIds: ['retained'], media: [], turnChangeSets: [], next_cursor: 1, high_watermark: 1, generation: 'g2', revision: 2, reset: true }) } } as never;
    try {
      renderAt('/team/s1/chat?session=c1');
      if (mode !== 'success') {
        const retry = await screen.findByRole('button', { name: 'state.retry' });
        expect(api.get.mock.calls.filter(([path]) => String(path).includes('before=older'))).toHaveLength(1);
        fireEvent.click(retry);
      }
      await screen.findByText('Retained question');
      expect(screen.getAllByText('Retained native answer')).toHaveLength(1);
      expect(screen.queryByText('Rolled back question')).toBeNull();
      expect(screen.queryByText('Rolled back answer')).toBeNull();
      expect(api.get.mock.calls.filter(([path]) => String(path).includes('before=older'))).toHaveLength(mode === 'success' ? 1 : 2);
    } finally { window.electronAPI = previous; }
  });

  it('scrolling to the top loads the earlier page once, without a button', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m9', 'user', 'newer', null)], has_more: true, next_cursor: 'cur1' },
      '/team/v1/chats/c1/messages?before=cur1&limit=50': { messages: [msg('m1', 'user', 'older', null)], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    const { container } = renderAt('/team/s1/chat?session=c1');
    await screen.findByText('newer');
    expect(screen.queryByText('older')).toBeNull();
    const scroller = container.querySelector('[aria-label="window.messages"]') as HTMLElement;
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    fireEvent.scroll(scroller); // 抖动的第二次滚动不重复请求
    expect(await screen.findByText('older')).toBeTruthy();
    const loads = api.get.mock.calls.filter((c) => String(c[0]).includes('before=cur1'));
    expect(loads).toHaveLength(1);
    fireEvent.scroll(scroller); // 补完了不再请求
    expect(api.get.mock.calls.filter((c) => String(c[0]).includes('before='))).toHaveLength(1);
  });

  it('the message list is virtual, and a pushed chat:message lands in the cache without refetching the history', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'first', null)], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    const { container } = renderAt('/team/s1/chat?session=c1');
    await screen.findByText('first');
    expect(container.querySelector('[aria-label="window.messages"] [data-message-viewport]')).toBeTruthy();
    const stream = container.querySelector('[aria-label="window.messages"]') as HTMLElement;
    emit('chat:message', { chat_id: 'c1', message: msg('m2', 'assistant', 'pushed reply', 'r1', { quick_actions: [] }) });
    expect(await within(stream).findByText('pushed reply')).toBeTruthy();
    expect(api.get.mock.calls.filter((c) => String(c[0]).startsWith('/team/v1/chats/c1/messages'))).toHaveLength(1);
    // 同一条再推一次（自己发的消息有回声）不重复
    emit('chat:message', { chat_id: 'c1', message: msg('m2', 'assistant', 'pushed reply', 'r1', { quick_actions: [] }) });
    expect(within(stream).getAllByText('pushed reply')).toHaveLength(1);
  });

  it('switching away and back shows the cached history at once instead of the skeleton', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1'), chat('c2')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'in c1', null)], has_more: false, next_cursor: null },
      '/team/v1/chats/c2/messages?limit=50': { messages: [msg('m2', 'user', 'in c2', null)], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
      '/team/v1/chats/c2/pending': { run_id: null, status: null, queued: [] },
    });
    renderAt('/team/s1/chat?session=c1');
    await screen.findByText('in c1');
    fireEvent.click(await screen.findByText('Chat c2'));
    await screen.findByText('in c2');
    fireEvent.click(await screen.findByText('Chat c1'));
    expect(screen.getByText('in c1')).toBeTruthy();
    expect(document.querySelector('[data-chat-skeleton]')).toBeNull();
    expect(api.get.mock.calls.filter((c) => String(c[0]) === '/team/v1/chats/c1/messages?limit=50')).toHaveLength(1);
  });

  it('a running row has an inline stop: first click asks, "keep" backs out, "stop" cancels the head run', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1'), chat('c2')],
      '/team/v1/spaces/s1/chats/pending': [{ run_id: 'r7', status: 'running', chat_id: 'c2' }],
    });
    api.post.mockResolvedValue({});
    const { container } = renderAt('/team/s1/chat');
    const row = (id: string) => container.querySelector(`[data-chat-id="${id}"]`) as HTMLElement;
    await waitFor(() => expect(row('c2').querySelector('[data-chat-stop]')).toBeTruthy());
    expect(row('c1').querySelector('[data-chat-stop]')).toBeNull(); // 没在跑的行没有停止
    fireEvent.click(row('c2').querySelector('[data-chat-stop]') as HTMLElement);
    expect(row('c2').querySelector('[data-chat-stop-confirm]')).toBeTruthy();
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(within(row('c2')).getByRole('button', { name: 'list.stopKeep' }));
    expect(row('c2').querySelector('[data-chat-stop-confirm]')).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(row('c2').querySelector('[data-chat-stop]') as HTMLElement);
    fireEvent.click(within(row('c2')).getByRole('button', { name: 'list.stopConfirm' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/runs/r7/cancel'));
  });

  it('keeps pin and archive actions in the row menu instead of duplicating them on hover', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [
        chat('c1', { updated_at: '2026-10-03' }),
        chat('c2', { updated_at: '2026-10-02' }),
      ],
    });
    api.patch.mockResolvedValue({});
    const { container } = renderAt('/team/s1/chat?session=c1&employee=e1');
    const row = (id: string) => container.querySelector(`[data-chat-id="${id}"]`) as HTMLElement;
    await waitFor(() => expect(row('c1')).toBeTruthy());
    expect(within(row('c2')).queryByRole('button', { name: 'menu.pin' })).toBeNull();
    expect(within(row('c2')).queryByRole('button', { name: 'menu.archive' })).toBeNull();
    fireEvent.keyDown(within(row('c2')).getByRole('button', { name: 'list.menu' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'menu.pin' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/chats/c2/pin', { pinned: true }));
    fireEvent.keyDown(within(row('c1')).getByRole('button', { name: 'list.menu' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'menu.archive' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/chats/c1/archive', { archived: true }));
    await waitFor(() => expect(location).toBe('/team/s1/chat?session=c2&employee=e1'));
  });

  it('Enter on a button inside a row does not also open the row; Enter on the row itself opens it', async () => {
    serve({ '/team/v1/spaces/s1/chats?status=active': [chat('c1'), chat('c2')] });
    const { container } = renderAt('/team/s1/chat?session=c1&employee=e1');
    const row = (id: string) => container.querySelector(`[data-chat-id="${id}"]`) as HTMLElement;
    await waitFor(() => expect(row('c2')).toBeTruthy());
    fireEvent.keyDown(within(row('c2')).getByRole('button', { name: 'list.menu' }), { key: 'Enter' });
    expect(location).toBe('/team/s1/chat?session=c1&employee=e1');
    fireEvent.keyDown(row('c2'), { key: 'Enter' });
    await waitFor(() => expect(location).toContain('session=c2'));
  });

  it('deleting a chat from the row asks inline (no dialog) and then deletes', async () => {
    serve({ '/team/v1/spaces/s1/chats?status=archived': [chat('c1', { status: 'archived' })] });
    api.del.mockResolvedValue({});
    const { container } = renderAt('/team/s1/chat');
    const row = () => container.querySelector('[data-chat-id="c1"]') as HTMLElement;
    fireEvent.click(await screen.findByRole('button', { name: /list\.archived/ })); // 已归档的在底部「已归档」视图里
    await waitFor(() => expect(row()).toBeTruthy());
    expect(within(row()).queryByRole('button', { name: 'menu.unarchive' })).toBeNull();
    expect(within(row()).queryByRole('button', { name: 'menu.delete' })).toBeNull();
    fireEvent.keyDown(within(row()).getByRole('button', { name: 'list.menu' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'menu.delete' }));
    expect(row().querySelector('[data-chat-delete-confirm]')).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
    expect(api.del).not.toHaveBeenCalled();
    fireEvent.click(within(row()).getByRole('button', { name: 'list.deleteCancel' }));
    expect(row().querySelector('[data-chat-delete-confirm]')).toBeNull();
    fireEvent.keyDown(within(row()).getByRole('button', { name: 'list.menu' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'menu.delete' }));
    fireEvent.click(within(row()).getByRole('button', { name: 'delete.confirm' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/chats/c1'));
  });

  it('a space without usable employees says so and links to creating one', async () => {
    serve({ '/team/v1/spaces/s1/employees?include_archived=true': [] });
    const { container } = renderAt('/team/s1/chat');
    // 列表只写「还没有对话」，去创建的按钮只在主区；「+」置灰并说明要先创建员工
    await waitFor(() => expect(screen.getByRole('button', { name: 'list.new' })).toBeTruthy());
    act(() => screen.getByRole('button', { name: 'list.new' }).focus());
    expect((await screen.findByRole('tooltip')).textContent).toBe('list.needEmployee');
    const list = container.querySelector('[data-chat-list-empty]') as HTMLElement;
    expect(list.textContent).toBe('list.empty');
    expect(screen.getAllByRole('button', { name: 'list.createEmployee' })).toHaveLength(1);
    // 点「+」弹出说明和「去创建数字员工」
    fireEvent.click(screen.getByRole('button', { name: 'list.new' }));
    expect(await screen.findByText('list.noEmployees')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'list.createEmployee' })).toHaveLength(2);
    // 主区只有「先创建一个数字员工」一个空状态，不再让人「新建对话」
    expect(await screen.findByText('window.noEmployees')).toBeTruthy();
    expect(screen.queryByText('window.pick')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'list.createEmployee' })[0]);
    await waitFor(() => expect(location).toBe('/team/s1/employees?new=1'));
  });

  it('the composer footer pill shows only the employee name, and the + menu attaches a project', async () => {
    serve({
      '/team/v1/spaces/s1/employees?include_archived=true': [emp, emp2],
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'hi', 'r1')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.patch.mockImplementation(async (_path: string, body: { project_id: string | null }) => chat('c1', body));
    const { container } = renderAt('/team/s1/chat?session=c1');
    await screen.findByText('hi');
    const identity = container.querySelector('[data-chat-identity]') as HTMLElement; // 底栏员工 pill 只写员工名，不带引擎（照 Multica）
    expect(identity.textContent).toBe('Eve');
    // 员工按钮紧跟在「+」后面（照 Multica：左下角）
    const pill = container.querySelector('[data-chat-employee-pill]') as HTMLElement;
    expect(screen.getByRole('button', { name: 'input.add' }).compareDocumentPosition(pill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pill.compareDocumentPosition(screen.getByRole('button', { name: 'input.send' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pill.className).not.toContain('border');
    // 输入框的自动聚焦落定以后再操作（它晚到会把刚开的菜单 / 改名框顶掉）
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'input.label' })));
    fireEvent.keyDown(screen.getByRole('button', { name: 'input.add' }), { key: 'Enter' });
    const projectTrigger = await screen.findByRole('menuitem', { name: 'project.label' });
    fireEvent.keyDown(projectTrigger, { key: 'ArrowRight' });
    const search = within(await screen.findByRole('menu', { name: 'project.label' })).getByPlaceholderText('picker.search');
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: 'Chip' } });
    expect(within(screen.getByRole('listbox', { name: 'project.label' })).getByRole('option', { name: 'Chip' })).toBeTruthy();
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/chats/c1', { project_id: 'p1' }));
    // 已有对话里也能换员工：选同一个员工不动，选别人 = 开这个员工的新对话
    openAnchoredPicker(screen.getByRole('button', { name: 'input.switchEmployee' }));
    fireEvent.click(within(await screen.findByRole('listbox', { name: 'input.switchEmployee' })).getByRole('option', { name: /Eve/ }));
    expect(location).toBe('/team/s1/chat?session=c1');
    openAnchoredPicker(screen.getByRole('button', { name: 'input.switchEmployee' }));
    fireEvent.click(within(await screen.findByRole('listbox', { name: 'input.switchEmployee' })).getByRole('option', { name: /Max/ }));
    await waitFor(() => expect(location).toBe('/team/s1/chat?employee=e2'));
    await waitFor(() => expect(document.querySelector('header [data-chat-title]')?.textContent).toBe('window.newChat'));
  });

  it('a finished reply has a collapsed steps row above, loaded on expand, and a footer with copy', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1', { project_id: 'p1' })],
      '/team/v1/chats/c1/messages?limit=50': {
        messages: [msg('m1', 'user', 'hi', 'r1'), msg('m2', 'assistant', 'final answer', 'r1', { elapsed_ms: 12_000 })],
        has_more: false,
        next_cursor: null,
      },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.get.mockClear();
    const { container } = renderAt('/team/s1/chat?session=c1');
    expect(await screen.findByText('final answer')).toBeTruthy();
    expect(container.querySelector('[data-chat-project="p1"]')).toBeTruthy();
    const reply = container.querySelector('[data-role="assistant"]') as HTMLElement;
    expect(within(reply).queryByText('message.replied')).toBeNull();
    expect(within(reply).getByRole('button', { name: 'chat.messageActionBar.copy' })).toBeTruthy();
    expect(api.get).not.toHaveBeenCalledWith('/team/v1/runs/r1/messages?after=0');
    fireEvent.click(within(reply).getAllByRole('button', { expanded: false })[0]);
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/runs/r1/messages?after=0'));
    expect(await within(reply).findByText('steps.none')).toBeTruthy();
    // 用户气泡是 Solo 的实底气泡
    expect(container.querySelector('[data-role="user"] .bg-\\[var\\(--msg-user-bg\\)\\]')).toBeTruthy();
  });

  it('shows which run will receive the input when sending during a turn', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'first', 'r1')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: 'r1', status: 'running', can_supplement: true, queued: [] },
    });
    renderAt('/team/s1/chat?session=c1');
    expect(await screen.findByRole('button', { name: 'input.stop' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'input.send' })).toBeNull();
    typeIn(screen.getByRole('textbox', { name: 'input.label' }) as Box, 'more');
    expect(await screen.findByRole('button', { name: 'input.send' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'input.stop' })).toBeNull();
    expect(await screen.findByText('input.sendCurrentRun')).toBeTruthy();
  });

  it('narrow windows show one pane: the list, or the chat with a back button', async () => {
    const mm = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) => ({ matches: query === '(max-width: 1099px)', addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
    );
    try {
      serve({
        '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
        '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'hi', null)], has_more: false, next_cursor: null },
        '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
      });
      renderAt('/team/s1/chat?session=c1');
      fireEvent.click(await screen.findByRole('button', { name: 'list.back' }));
      await waitFor(() => expect(location).toBe('/team/s1/chat'));
      expect(screen.queryByRole('textbox', { name: 'input.label' })).toBeNull();
      expect(screen.getByText('Chat c1')).toBeTruthy();
      // 列表单独占满：「新建对话 +」紧跟「对话」标题，标题行右侧给窗口控制区让位（不会压在关闭钮下）
      const plus = screen.getAllByRole('button', { name: 'list.new' })[0];
      const head = screen.getByText('list.title').parentElement as HTMLElement;
      expect(head.contains(plus)).toBe(true);
      expect(head.className).toContain('pr-36');
      // 「+」外面包了一层免拖拽（标题行本身可以拖动窗口），紧挨着「对话」标题
      expect(plus.parentElement?.previousElementSibling?.textContent).toBe('list.title');
      expect(head.className).toContain('gap-2');
    } finally {
      mm.mockRestore();
    }
  });

  it('a new chat can switch employee from the composer pill before the first message, keeping the draft', async () => {
    serve({ '/team/v1/spaces/s1/employees?include_archived=true': [emp, emp2] });
    renderAt('/team/s1/chat?employee=e1');
    const pill = await screen.findByRole('button', { name: 'input.switchEmployee' });
    const textbox = () => screen.getByRole('textbox', { name: 'input.label' }) as Box;
    // 输入框是富文本编辑器，挂上后会自动聚焦；等它聚焦完再打字、开选择器，否则焦点被抢走、浮层被收起
    await waitFor(() => expect(document.activeElement).toBe(textbox()));
    typeIn(textbox(), 'keep me');
    openAnchoredPicker(pill);
    fireEvent.click(within(await screen.findByRole('listbox', { name: 'input.switchEmployee' })).getByRole('option', { name: /Max/ }));
    await waitFor(() => expect(location).toBe('/team/s1/chat?employee=e2'));
    expect(boxText(textbox())).toBe('keep me');
    expect(document.querySelector('[data-chat-identity]')?.textContent).toBe('Max');
  });

  it('the running line names the employee and counts the seconds waited', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'first', 'r1')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: 'r1', status: 'running', created_at: new Date(Date.now() - 12_000).toISOString(), queued: [] },
    });
    renderAt('/team/s1/chat?session=c1');
    const status = await screen.findByRole('status', { name: 'status.label' });
    expect(within(status).getByText('Eve')).toBeTruthy();
    await waitFor(() => expect(status.querySelector('[data-waited]')?.textContent).toMatch(/^· 1[23]s$/));
    const line = status.querySelector('[data-stage]')?.parentElement as HTMLElement;
    expect(line.className).toContain('text-14'); // 和 Solo 工作组标题一样大，不再是 13px 灰字
    expect(line.querySelector('.animate-spinner')).toBeTruthy(); // 转圈一直在
    expect(line.querySelector('button')).toBeNull(); // 运行中状态行不放「查看详情」
    expect(status.closest('[aria-label="window.messages"]')).toBeNull(); // 钉在输入框上方，不随消息流飘到顶上
  });

  it('the waited seconds start from now when the server clock runs ahead', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'first', 'r1')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: 'r1', status: 'running', created_at: new Date(Date.now() + 60_000).toISOString(), queued: [] },
    });
    renderAt('/team/s1/chat?session=c1');
    const status = await screen.findByRole('status', { name: 'status.label' });
    await waitFor(() => expect(status.querySelector('[data-waited]')?.textContent).toBe('· 1s'), { timeout: 2500 });
  });

  it('with nothing picked the main pane is a new chat with the employee used last', async () => {
    localStorage.setItem('team-chat-last-employee:s1', 'e2');
    try {
      serve({ '/team/v1/spaces/s1/employees?include_archived=true': [emp, emp2] });
      const { container } = renderAt('/team/s1/chat');
      await screen.findByRole('textbox', { name: 'input.label' });
      expect(container.querySelector('[data-chat-identity]')?.textContent).toBe('Max');
      expect(screen.getByRole('button', { name: 'starters.capabilities.label' })).toBeTruthy();
      expect(container.querySelector('[data-chat-main-empty]')).toBeNull();
    } finally {
      localStorage.removeItem('team-chat-last-employee:s1');
    }
  });

  it('a failed turn is one error card (reason, hint, raw text under details) with retry; its steps skip the error', async () => {
    const failed = msg('m2', 'assistant', 'API Error: 503 upstream overloaded', 'r1', {
      failure_reason: 'agent_error.provider_server_error',
    });
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'hi', 'r1'), failed], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.get.mockImplementation(async (path: string) => {
      if (path in routes) return routes[path];
      if (path === '/team/v1/runs/r1/messages?after=0')
        return [
          { seq: 1, type: 'tool_use', tool: 'Bash', input: { command: 'ls' } },
          { seq: 2, type: 'error', content: 'API Error: 503 upstream overloaded' },
        ];
      throw new Error(`unexpected ${path}`);
    });
    api.post.mockResolvedValue({ run_id: 'r2' });
    const { container } = renderAt('/team/s1/chat?session=c1');
    const card = (await screen.findByRole('alert')) as HTMLElement;
    expect(card.textContent).toContain('failure.generic · failure.agent_error.provider_server_error');
    expect(card.textContent).toContain('failureHint.agent_error.provider_server_error');
    expect(card.textContent).not.toContain('upstream overloaded'); // 原文收在「错误详情」里
    expect(card.dataset.failureFix).toBe('retry');
    const reply = container.querySelector('[data-role="error"]') as HTMLElement;
    fireEvent.click(within(reply).getAllByRole('button', { expanded: false })[0]); // 「已工作」在失败卡片上面
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/runs/r1/messages?after=0'));
    expect(await within(reply).findByText('steps.details')).toBeTruthy(); // 跑完了才有「查看详情」
    expect(reply.textContent).not.toContain('upstream overloaded'); // 展开区只列步骤，报错不重复
    fireEvent.click(within(card).getByRole('button', { name: 'retry' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/runs/r1/retry', { fresh: false }));
  });

  it('a failed turn card has a dismiss action: it posts to dismiss-failure and the card goes away', async () => {
    const failed = msg('m2', 'assistant', 'boom', 'r1', { failure_reason: 'agent_error.unknown' });
    const messagesAt = (dismissed: boolean) => ({
      messages: [msg('m1', 'user', 'hi', 'r1'), { ...failed, failure_dismissed: dismissed }],
      has_more: false,
      next_cursor: null,
    });
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': messagesAt(false),
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.get.mockImplementation(async (path: string) => {
      if (path in routes) return routes[path];
      throw new Error(`unexpected ${path}`);
    });
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/chats/c1/messages/m2/dismiss-failure') {
        serve({
          '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
          '/team/v1/chats/c1/messages?limit=50': messagesAt(true),
          '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
        });
        return { ...chat('c1'), last_message: { role: 'assistant', content: 'boom', failure_reason: null, created_at: '' } };
      }
      return { run_id: 'r2' };
    });
    renderAt('/team/s1/chat?session=c1');
    const card = (await screen.findByRole('alert')) as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'failure.dismiss' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c1/messages/m2/dismiss-failure'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  const QUOTA_RAW = 'Failed to authenticate. API Error: 403 Insufficient account balance (request id: 20261026ab9d6wuRn81bF)';
  function serveQuota(employee: typeof emp & { can_manage?: boolean }) {
    serve({
      '/team/v1/spaces/s1/employees?include_archived=true': [employee],
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': {
        messages: [msg('m1', 'user', 'hi', 'r1'), msg('m2', 'assistant', QUOTA_RAW, 'r1', { failure_reason: 'agent_error.provider_quota_limit' })],
        has_more: false,
        next_cursor: null,
      },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
  }

  it('a quota failure without rights to the employee offers "copy for admin" first and demotes retry; details lead with a plain cause', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { toast } = await import('@/lib/toast');
    serveQuota({ ...emp, can_manage: false });
    renderAt('/team/s1/chat?session=c1');
    const card = (await screen.findByRole('alert')) as HTMLElement;
    expect(card.dataset.failureFix).toBe('copy');
    const buttons = within(card).getAllByRole('button').map((b) => b.textContent);
    expect(buttons[0]).toBe('fix.copyForAdmin'); // 主按钮在最前
    expect(within(card).queryByRole('button', { name: 'fix.openSettings' })).toBeNull();
    // 重试降成次要文字按钮（没有图标、不是 Button）
    expect(within(card).getByRole('button', { name: 'retry' }).querySelector('svg')).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'fix.copyForAdmin' }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(String(writeText.mock.calls[0]?.[0]).split('\n')).toEqual([
      'fix.reportEmployee',
      'fix.reportError',
      'fix.reportCause',
      'fix.reportRun',
      'fix.reportRequest',
    ]);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('fix.copied'));
    // 错误详情：先一句人话原因（带状态码），原文在下面
    fireEvent.click(within(card).getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
    expect(card.querySelector('pre')?.textContent).toMatch(/^failureCause\.agent_error\.provider_quota_limit（403）\n\nrawError\nFailed to authenticate/);
  });

  it('a quota failure for someone who can manage the employee opens its settings tab', async () => {
    serveQuota({ ...emp, can_manage: true });
    renderAt('/team/s1/chat?session=c1');
    const card = (await screen.findByRole('alert')) as HTMLElement;
    expect(card.dataset.failureFix).toBe('settings');
    fireEvent.click(within(card).getByRole('button', { name: 'fix.openSettings' }));
    await waitFor(() => expect(location).toBe('/team/s1/employees/e1?tab=settings'));
  });

  it('parses the HTTP status and request id out of the raw error', () => {
    expect(parseRawError(QUOTA_RAW)).toEqual({ status: '403', requestId: '20261026ab9d6wuRn81bF' });
    expect(parseRawError('boom')).toEqual({ status: null, requestId: null });
  });

  it('shows a finished reply time only in the footer and reveals copy on hover, Solo style', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': {
        messages: [msg('m1', 'user', 'hi', 'r1'), msg('m2', 'assistant', 'final answer', 'r1', { elapsed_ms: 15_000 })],
        has_more: false,
        next_cursor: null,
      },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    const { container } = renderAt('/team/s1/chat?session=c1');
    await screen.findByText('final answer');
    const reply = container.querySelector('[data-role="assistant"]') as HTMLElement;
    const copy = within(reply).getByRole('button', { name: 'chat.messageActionBar.copy' });
    const times = reply.querySelectorAll('time');
    expect(times).toHaveLength(1);
    expect(times[0].parentElement).toBe(copy.parentElement);
    expect(copy.parentElement?.className).toContain('opacity-0');
    fireEvent.mouseEnter(reply.firstElementChild!);
    await waitFor(() => expect(copy.parentElement?.className).toContain('opacity-100'));
  });

  it('clicking the title renames it in place; the second line shows employee · description', async () => {
    serve({
      '/team/v1/spaces/s1/employees?include_archived=true': [{ ...emp, description: 'Reviews pull requests' }],
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'hi', null)], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.patch.mockResolvedValue(chat('c1'));
    const { container } = renderAt('/team/s1/chat?session=c1');
    await screen.findByText('hi');
    const header = container.querySelector('header') as HTMLElement;
    const employee = header.querySelector('[data-chat-employee]') as HTMLElement;
    expect(employee.textContent).toBe('Eve');
    expect(header.querySelector('[data-chat-description]')?.textContent).toBe('Reviews pull requests');
    // 标题和员工名不在同一行：员工名是标题元素后面的另一行
    const title = header.querySelector('[data-chat-title]') as HTMLElement;
    expect(title.parentElement).toBe(employee.parentElement?.parentElement);

    // 输入框的自动聚焦落定以后再操作（它晚到会把刚开的菜单 / 改名框顶掉）
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'input.label' })));
    fireEvent.click(title);
    const rename = (await within(header).findByRole('textbox', { name: 'menu.rename' })) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(rename));
    expect([rename.selectionStart, rename.selectionEnd]).toEqual([0, 'Chat c1'.length]);
    expect(header.querySelector('[data-chat-employee]')).toBeTruthy(); // 改名时第二行还在
    fireEvent.change(rename, { target: { value: 'renamed in place' } });
    fireEvent.keyDown(rename, { key: 'Enter' });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/chats/c1', { title: 'renamed in place' }));
  });

  it('chats started from an issue show a task icon in the list and the issue chip above the first bubble', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1', { issue_id: 'i16' })],
      '/team/v1/chats/c1/messages?limit=50': {
        messages: [msg('m1', 'user', '[UX-16 Demo](mention://issue/i16)\n\nsum it up', null)],
        has_more: false,
        next_cursor: null,
      },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    const { container } = renderAt('/team/s1/chat?session=c1');
    expect(await screen.findByText('sum it up')).toBeTruthy();
    expect(container.querySelector('[data-chat-id="c1"] [data-chat-issue]')).toBeTruthy();
    const bubble = container.querySelector('[data-role="user"]') as HTMLElement;
    expect(bubble.querySelector('[data-chat-issue-ref="i16"]')?.textContent).toBe('UX-16 Demo');
  });

  it('Shift+Enter starts a new line without sending; Enter sends both lines and clears the box', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.post.mockResolvedValue({ message: msg('m1', 'user', 'acc 第一行\nacc 第二行', 'r1'), run_id: 'r1', queued: false });
    renderAt('/team/s1/chat?session=c1');
    await screen.findByRole('textbox', { name: 'input.label' });
    await waitFor(() => expect(document.querySelector('[data-skeleton]')).toBeNull());
    const input = () => screen.getByRole('textbox', { name: 'input.label' }) as Box;
    typeIn(input(), 'acc 第一行');
    fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true });
    expect(nonReadPosts()).toEqual([]); // 打开对话的已读回执不算
    act(() => input().editor.commands.insertContent('acc 第二行'));
    expect(boxText(input())).toContain('acc 第二行');
    fireEvent.keyDown(input(), { key: 'Enter' });
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c1/messages', {
        content: expect.stringMatching(/acc 第一行[\s\S]*acc 第二行/),
        attachment_ids: [],
        locale: 'zh-CN',
        request_id: expect.any(String),
        steer: true,
      }),
    );
    await waitFor(() => expect(boxText(input())).toBe(''));
  });

  it('archiving the open chat opens the one below, then the one above, then the new-chat page once none is left', async () => {
    const active = [
      chat('c1', { updated_at: '2026-10-03' }),
      chat('c2', { updated_at: '2026-10-02' }),
      chat('c3', { updated_at: '2026-10-01' }),
    ];
    serve({
      '/team/v1/spaces/s1/chats?status=active': active,
      ...Object.fromEntries(
        ['c1', 'c2', 'c3'].flatMap((id) => [
          [`/team/v1/chats/${id}/messages?limit=50`, { messages: [], has_more: false, next_cursor: null }],
          [`/team/v1/chats/${id}/pending`, { run_id: null, status: null, queued: [] }],
        ]),
      ),
    });
    // 归档后从列表里拿掉，和服务端一致
    api.patch.mockImplementation(async (path: string) => {
      const archivedId = path.split('/')[4];
      const list = routes['/team/v1/spaces/s1/chats?status=active'] as TeamChat[];
      routes['/team/v1/spaces/s1/chats?status=active'] = list.filter((c) => c.id !== archivedId);
      emit('chat:archived', { chat: { ...list.find((c) => c.id === archivedId), status: 'archived' } });
      return {};
    });
    renderAt('/team/s1/chat?session=c2&employee=e1');
    const sessionNow = () => new URLSearchParams(location.split('?')[1] ?? '').get('session');
    const archiveOpenChat = async () => {
      fireEvent.keyDown(await screen.findByRole('button', { name: 'window.menu' }), { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'menu.archive' }));
    };
    await waitFor(() => expect(sessionNow()).toBe('c2'));
    await archiveOpenChat();
    await waitFor(() => expect(sessionNow()).toBe('c3'));
    expect(api.patch).toHaveBeenLastCalledWith('/team/v1/chats/c2/archive', { archived: true });
    await archiveOpenChat();
    await waitFor(() => expect(sessionNow()).toBe('c1'));
    await archiveOpenChat();
    await waitFor(() => expect(sessionNow()).toBeNull());
    expect(api.patch).toHaveBeenCalledTimes(3);
  });

  it('the header 「employee settings」 button opens that employee on the settings tab', async () => {
    serve({
      '/team/v1/spaces/s1/employees?include_archived=true': [{ ...emp, can_manage: true }],
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'hi', null)], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    renderAt('/team/s1/chat?session=c1');
    await screen.findByText('hi');
    fireEvent.click(await screen.findByRole('button', { name: 'window.employeeSettings' }));
    await waitFor(() => expect(location).toBe('/team/s1/employees/e1?tab=settings'));
  });

  it('a running row keeps its stop out of the 「…」 menu', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1'), chat('c2')],
      '/team/v1/spaces/s1/chats/pending': [{ run_id: 'r7', status: 'running', chat_id: 'c2' }],
    });
    const { container } = renderAt('/team/s1/chat');
    const row = await waitFor(() => {
      const el = container.querySelector('[data-chat-id="c2"]') as HTMLElement | null;
      expect(el?.querySelector('[data-chat-stop]')).toBeTruthy();
      return el as HTMLElement;
    });
    fireEvent.keyDown(within(row).getByRole('button', { name: 'list.menu' }), { key: 'Enter' });
    const items = (await screen.findAllByRole('menuitem')).map((i) => i.textContent ?? '');
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((text) => /stop/i.test(text))).toBe(false);
  });

  it('the empty main pane offers creating an employee, never a new chat', async () => {
    serve({ '/team/v1/spaces/s1/employees?include_archived=true': [] });
    const { container } = renderAt('/team/s1/chat');
    await waitFor(() => expect(container.querySelector('[data-chat-main-empty]')).toBeTruthy());
    const main = container.querySelector('[data-chat-main-empty]') as HTMLElement;
    expect(within(main).getByText('window.noEmployees')).toBeTruthy();
    expect(within(main).queryByRole('button', { name: 'list.new' })).toBeNull();
    fireEvent.click(within(main).getByRole('button', { name: 'list.createEmployee' }));
    await waitFor(() => expect(location).toBe('/team/s1/employees?new=1'));
  });
});

describe('chat next-prompt prediction & quick employee bar', () => {
  const qa = [{ label: '把超时改成 60 秒', prompt: '把超时改成 60 秒', primary: true }];
  const openChat = (replyQa: typeof qa | [] = []) => {
    serve({
      '/team/v1/spaces/s1/chats?status=active': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': {
        messages: [msg('m1', 'user', 'hi', 'r1'), msg('m2', 'assistant', 'final answer', 'r1', { quick_actions: replyQa })],
        has_more: false,
        next_cursor: null,
      },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
      '/team/v1/spaces/s1/chat-pinned-employees': [],
    });
    return renderAt('/team/s1/chat?session=c1');
  };

  it('the predicted next prompt shows as grey text in the empty input; Tab fills it without sending; typing hides it', async () => {
    const { container } = openChat();
    await screen.findByText('final answer');
    expect(container.querySelector('[data-chat-prediction]')).toBeNull();
    emit('chat:quick_actions', { chat_id: 'c1', message_id: 'm2', quick_actions: qa, failed: false });
    await waitFor(() => expect(container.querySelector('[data-chat-prediction]')?.textContent).toContain('把超时改成 60 秒'));
    // 回复下面不再有「后续提问」胶囊行
    expect(container.querySelector('[data-chat-quick-actions]')).toBeNull();
    const box = screen.getByRole('textbox', { name: 'input.label' }) as Box;
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(boxText(box)).toBe('把超时改成 60 秒');
    expect(nonReadPosts()).toEqual([]);
    expect(container.querySelector('[data-chat-prediction]')).toBeNull();
    // 清空后又出现；点右侧徽标同样填入
    typeIn(box, '');
    fireEvent.click(await screen.findByRole('button', { name: /把超时改成 60 秒/ }));
    expect(boxText(box)).toBe('把超时改成 60 秒');
  });

  it('「换一句」请求重新预测最新那条回复；服务端推 failed 时提示', async () => {
    const { container } = openChat(qa);
    await waitFor(() => expect(container.querySelector('[data-chat-prediction]')).not.toBeNull());
    api.post.mockResolvedValue({ message_id: 'm2' });
    fireEvent.click(screen.getByRole('button', { name: 'input.regeneratePrediction' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c1/quick-actions/regenerate', { message_id: 'm2' }),
    );
    emit('chat:quick_actions', { chat_id: 'c1', message_id: 'm2', quick_actions: qa, failed: true });
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith('input.regeneratePredictionFailed'));
  });

  it('no prediction while a turn is running', async () => {
    const { container } = openChat(qa);
    await waitFor(() => expect(container.querySelector('[data-chat-prediction]')).not.toBeNull());
    routes['/team/v1/chats/c1/pending'] = { run_id: 'r2', status: 'running', queued: [] };
    emit('run:status', { chat_id: 'c1', run_id: 'r2' });
    await waitFor(() => expect(container.querySelector('[data-chat-prediction]')).toBeNull());
  });

  it('pinned employees sit above the list: click starts a new chat, + pins one, right-click unpins', async () => {
    serve({
      '/team/v1/spaces/s1/employees?include_archived=true': [emp, emp2],
      '/team/v1/spaces/s1/chat-pinned-employees': [{ employee_id: 'e2', position: 1 }],
    });
    api.post.mockResolvedValue({ employee_id: 'e1', position: 2 });
    api.del.mockResolvedValue({});
    const { container } = renderAt('/team/s1/chat');
    const bar = await waitFor(() => {
      const el = container.querySelector('[data-chat-quick-bar]') as HTMLElement;
      expect(within(el).getByRole('button', { name: 'Max' })).toBeTruthy();
      return el;
    });
    fireEvent.click(within(bar).getByRole('button', { name: 'Max' }));
    await waitFor(() => expect(location).toContain('employee=e2'));
    // 新对话的输入框是富文本编辑器，挂上后会自动聚焦；等它聚焦完再开选择器，否则焦点被抢走、浮层被收起
    const box = await screen.findByRole('textbox', { name: 'input.label' });
    await waitFor(() => expect(document.activeElement).toBe(box));
    openAnchoredPicker(within(bar).getByRole('button', { name: 'list.addPinned' }));
    fireEvent.click(within(await screen.findByRole('listbox', { name: 'list.addPinned' })).getByRole('option', { name: /Eve/ }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/chat-pinned-employees', { employee_id: 'e1' }));
    fireEvent.contextMenu(within(bar).getByRole('button', { name: 'Max' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'list.unpinEmployee' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/spaces/s1/chat-pinned-employees/e2'));
  });
});

describe('IssueChatDock', () => {
  const issue = { id: 'i16', identifier: 'UX-16', title: 'Demo', status: 'todo', status_category: 'unstarted', assignee_type: 'employee', assignee_id: 'e2', project_id: null } as never;

  function renderDock(drawer = false) {
    return render(
      <MemoryRouter initialEntries={['/team/s1/issues/i16']}>
        <Routes>
          <Route
            path="/team/:spaceId/issues/:issueId"
            element={<SpaceCatalogProvider><IssueChatDock issue={issue} drawer={drawer} maxWidth={600} onClose={() => {}} /><Where /></SpaceCatalogProvider>}
          />
          <Route path="/team/:spaceId/chat" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('defaults to the assignee and sends the first message with the issue reference', async () => {
    serve({ '/team/v1/spaces/s1/employees?include_archived=true': [emp, emp2] });
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/chats') return chat('c9', { employee_id: 'e2', title: '' });
      if (path === '/team/v1/chats/c9/messages') return { message: msg('m1', 'user', 'x', 'r1'), run_id: 'r1', queued: false };
      throw new Error(`unexpected post ${path}`);
    });
    const { container } = renderDock();
    const input = (await screen.findByRole('textbox', { name: 'input.label' })) as Box;
    // 名字最宽 160px、员工按钮不被任务引用挤没
    expect(container.querySelector('[data-chat-identity]')?.textContent).toBe('Max');
    expect((container.querySelector('[data-chat-employee-pill]') as HTMLElement).className).toContain('shrink-0');
    // 头部：新对话、「标题 ▾」历史对话下拉（单行省略，新对话写「新对话」）、在对话页打开、关闭；不再挂员工名
    const header = container.querySelector('header') as HTMLElement;
    const title = header.querySelector('[data-chat-title]') as HTMLElement;
    expect(title.textContent).toBe('window.newChat');
    expect(title.className).toContain('truncate');
    expect(header.querySelector('[data-chat-employee]')).toBeNull();
    expect(within(header).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'dock.new',
      'dock.history',
      'dock.expand',
      'dock.close',
    ]);
    expect(container.querySelector('[data-issue-chat-dock]')?.getAttribute('data-issue-chat-dock')).toBe('docked');
    const chip = container.querySelector('[data-chat-issue-ref="i16"]') as HTMLElement;
    expect(chip.textContent).toBe('UX-16'); // 只放状态图标 + 编号，标题在悬停提示里
    expect(chip.getAttribute('title')).toBe('UX-16 Demo');
    expect(container.querySelector('[data-issue-chat-dock]')?.className).toContain('bg-[var(--surface)]');
    typeIn(input, 'sum it up');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c9/messages', {
        content: '[UX-16 Demo](mention://issue/i16)\n\nsum it up',
        attachment_ids: [],
        locale: 'zh-CN',
        request_id: expect.any(String),
        steer: true,
      }),
    );
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/chats', { employee_id: 'e2', project_id: null });
  });

  it('only attachments in the first message still carry the issue reference', async () => {
    serve({ '/team/v1/spaces/s1/employees?include_archived=true': [emp, emp2] });
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/chats') return chat('c9', { employee_id: 'e2', title: '' });
      if (path === '/team/v1/chats/c9/messages') return { message: msg('m1', 'user', 'x', 'r1'), run_id: 'r1', queued: false };
      throw new Error(`unexpected post ${path}`);
    });
    renderDock();
    await screen.findByRole('textbox', { name: 'input.label' });
    act(() => {
      commentDrafts.setAttachments(draftKeys.chat('s1', 'new:dock'), [
        { id: 'b1', filename: 'shot.png', size_bytes: 10, content_type: 'image/png' },
      ]);
    });
    await waitFor(() => expect(screen.getByText('shot.png')).toBeTruthy());
    fireEvent.click(await screen.findByRole('button', { name: 'input.send' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c9/messages', {
        content: '[UX-16 Demo](mention://issue/i16)\n\n',
        attachment_ids: ['b1'],
        locale: 'zh-CN',
        request_id: expect.any(String),
        steer: true,
      }),
    );
  });

  it('picks up the latest chat about this issue and opens it in the chat page', async () => {
    serve({
      '/team/v1/spaces/s1/employees?include_archived=true': [emp, emp2],
      '/team/v1/spaces/s1/chats?status=active': [chat('c1', { issue_id: 'i16' }), chat('c2')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'earlier', null)], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    renderDock();
    expect(await screen.findByText('earlier')).toBeTruthy();
    expect(document.querySelector('header [data-chat-title]')?.textContent).toBe('Chat c1');
    fireEvent.click(screen.getByRole('button', { name: 'dock.expand' }));
    await waitFor(() => expect(location).toBe('/team/s1/chat?session=c1'));
  });

  it('floats as a drawer when the issue page cannot keep 480px beside it', async () => {
    serve({ '/team/v1/spaces/s1/employees?include_archived=true': [emp, emp2] });
    const { container } = renderDock(true);
    await screen.findByRole('textbox', { name: 'input.label' });
    const dock = container.querySelector('[data-issue-chat-dock]') as HTMLElement;
    expect(dock.getAttribute('data-issue-chat-dock')).toBe('drawer');
    expect(dock.className).toContain('absolute');
    expect(dock.className).toContain('w-[min(560px,calc(100%-48px))]');
    expect(dock.className).toContain('bg-[var(--surface)]'); // 和停靠时同一种实底面板
    expect(dock.className).toContain('border-l');
    expect(screen.queryByRole('separator')).toBeNull(); // 抽屉不能拖宽
    // 900 = 任务详情最少 480 + 对话 420：到了就停靠，不到就抽屉；任务详情窄于 720 时头部收紧
    expect(issueChatLayout(900, 480)).toEqual({ docked: true, dockMaxWidth: 420, tight: true });
    expect(issueChatLayout(899, 899)).toMatchObject({ docked: false, tight: false });
    expect(issueChatLayout(1600, 1180)).toEqual({ docked: true, dockMaxWidth: 1120, tight: false });
  });
});
