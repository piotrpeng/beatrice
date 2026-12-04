// @vitest-environment jsdom
import { TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationMessageBackendProvider, type ConversationMessageBackend } from '@/components/chat/ConversationMessageBackend';
import { MessageActionBar } from '@/components/chat/MessageActionBar';
import { SelectionQuoteButton } from '@/components/chat/SelectionQuoteButton';
import { Tooltip } from '@/components/ui/tooltip';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { CommentEditor, type CommentEditorHandle } from '../../comments/CommentEditor';
import { messageLinkMarkdown } from '../model';

afterEach(cleanup);
// jsdom 没有布局：选区定位要用到 Range 的几何方法
const emptyRect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => emptyRect as DOMRect;

async function mount(initial: string) {
  let md = initial;
  const handle = { current: null as CommentEditorHandle | null };
  const { container } = render(
    <CommentEditor ref={(h) => { handle.current = h; }} lists initial={initial} label="desc" onChange={(v) => (md = v)} onTrigger={() => {}} onKeyDown={() => false} />,
  );
  const dom = await waitFor(() => {
    const el = container.querySelector('[aria-label="desc"]') as (HTMLElement & { editor?: { view: EditorView } }) | null;
    if (!el?.editor) throw new Error('editor not ready');
    return el;
  });
  const view = dom.editor!.view;
  return { dom, view, handle: handle.current!, md: () => { handle.current!.flush(); return md; } };
}

const LINK = 'kwork://team/s1/chat/c1?message=m1';

// 团队对话的消息菜单和选中文字浮动按钮都叫「添加到当前对话」；Solo（没有对话后端）仍叫「添加到当前任务」
const teamBackend: ConversationMessageBackend = { shareScope: 'team:space:c1', actions: () => ({}), quote: () => {} };

describe('「添加到当前对话」的文案跟着对话后端走', () => {
  it('团队对话的消息「更多」菜单叫「添加到当前对话」，Solo 叫「添加到当前任务」', async () => {
    const { unmount } = render(
      <Tooltip.Provider>
        <ConversationMessageBackendProvider value={teamBackend}>
          <MessageActionBar copyText="x" align="right" hovered onAddToChat={() => {}} />
        </ConversationMessageBackendProvider>
      </Tooltip.Provider>,
    );
    fireEvent.pointerDown(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    expect(await screen.findByRole('menuitem', { name: 'chat.quote.addToConversation' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'chat.quote.addToChat' })).toBeNull();
    unmount();

    render(
      <Tooltip.Provider>
        <MessageActionBar copyText="x" align="right" hovered onAddToChat={() => {}} />
      </Tooltip.Provider>,
    );
    fireEvent.pointerDown(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    expect(await screen.findByRole('menuitem', { name: 'chat.quote.addToChat' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'chat.quote.addToConversation' })).toBeNull();
  });

  it('选中回复文字后的浮动按钮在团队对话里叫「添加到当前对话」', async () => {
    window.electronAPI = { platform: 'win32', onSelectionContextMenuAddToChat: vi.fn(() => () => {}) } as never;
    const container = document.createElement('div');
    container.innerHTML = '<p>acc 回执已收到</p>';
    document.body.appendChild(container);
    const text = container.querySelector('p')!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 'acc 回执已收到'.length);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });

    // 选区要有可见的矩形，按钮才会定位出来
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      { x: 100, y: 100, top: 100, left: 100, right: 160, bottom: 116, width: 60, height: 16, toJSON: () => ({}) },
    ] as unknown as DOMRectList);
    render(
      <Tooltip.Provider>
        <ConversationMessageBackendProvider value={teamBackend}>
          <SelectionQuoteButton sessionId="c1" containerRef={{ current: container }} />
        </ConversationMessageBackendProvider>
      </Tooltip.Provider>,
    );
    fireEvent.mouseUp(document);
    expect(await screen.findByRole('button', { name: 'chat.quote.addToConversation' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.quote.addToChat' })).toBeNull();
    window.getSelection()?.removeAllRanges();
    container.remove();
    vi.restoreAllMocks();
  });
});

describe('团队对话「添加到当前对话」照 Solo 放进输入框', () => {
  it('消息链接插在上次的光标处，文字是消息摘要', async () => {
    const { dom, view, handle, md } = await mount('hello world');
    fireEvent.focus(dom);
    // 光标放在 hello 后面，再失焦（点消息菜单时输入框会失焦）
    act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 6))));
    fireEvent.blur(dom);
    act(() => handle.insertMarkdown(messageLinkMarkdown('**部署** 已完成\n\n详情见日志', 'm1', LINK), 'cursor'));
    expect(md()).toBe(`hello[部署 已完成 详情见日志](${LINK}) world`);
  });

  it('输入框没聚焦过：链接接在末尾', async () => {
    const { handle, md } = await mount('hello');
    act(() => handle.insertMarkdown(messageLinkMarkdown('hi', 'm1', LINK), 'cursor'));
    expect(md()).toBe(`hello[hi](${LINK})`);
  });

  it('引用块接在正文末尾，光标落在它后面的空行', async () => {
    const { dom, view, handle, md } = await mount('first line');
    fireEvent.focus(dom);
    act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1))));
    act(() => handle.insertMarkdown('> quoted\n> text', 'end'));
    act(() => view.dispatch(view.state.tr.insertText('after')));
    // 团队 Markdown 里单个换行就是换行（remarkBreaks），引用里的分行原样保留
    expect(md()).toBe('first line\n\n> quoted  \n> text\n\nafter');
  });

  it('空输入框放引用：前面不留空行', async () => {
    const { handle, md } = await mount('');
    act(() => handle.insertMarkdown('> quoted', 'end'));
    expect(md()).toBe('> quoted');
  });

  it('没有文字的消息用短 id；方括号不破坏链接语法', () => {
    expect(messageLinkMarkdown('', 'abcdefghijklmnop', LINK)).toBe(`[abcdefgh…mnop](${LINK})`);
    expect(messageLinkMarkdown('see [x] here', 'm1', LINK)).toBe(`[see x here](${LINK})`);
  });
});
