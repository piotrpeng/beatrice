// @vitest-environment jsdom
import type { EditorView } from '@tiptap/pm/view';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn(), upload: vi.fn(), openBlob: vi.fn(), readBlob: vi.fn() }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: api }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('../AnnotatableDescription', () => ({ AnnotatableDescription: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> }));

import { IssueCatalogProvider } from '../../issues/catalog';
import { IssueDescription } from '../../issues/detail/IssueDescription';
import { ProjectDescription } from '../../projects/ProjectDescription';
import { CommentEditor, EDITOR_DEBOUNCE_MS, type CommentEditorHandle } from '../CommentEditor';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

beforeEach(() => {
  api.patch.mockReset();
  api.get.mockImplementation(async (path: string) => (path === '/team/v1/me' ? { id: 'u1', user_id: 'u1', username: 'me', display_name: 'me' } : []));
});

async function mount(initial: string, opts: { onKeyDown?: (md: string) => void; debounceMs?: number } = {}) {
  const calls: string[] = [];
  const handle = { current: null as CommentEditorHandle | null };
  const { container, unmount } = render(
    <CommentEditor
      ref={(h) => {
        handle.current = h;
      }}
      lists
      initial={initial}
      label="desc"
      debounceMs={'debounceMs' in opts ? opts.debounceMs : EDITOR_DEBOUNCE_MS}
      onChange={(v) => calls.push(v)}
      onTrigger={() => {}}
      onKeyDown={() => (opts.onKeyDown?.(calls[calls.length - 1] ?? initial), false)}
    />,
  );
  const dom = await waitFor(() => {
    const el = container.querySelector('[aria-label="desc"]') as (HTMLElement & { editor?: { view: EditorView } }) | null;
    if (!el?.editor) throw new Error('editor not ready');
    return el;
  });
  return { view: dom.editor!.view, calls, unmount, handle };
}

const type = (view: EditorView, text: string) =>
  act(() => {
    view.dispatch(view.state.tr.insertText(text, view.state.doc.content.size - 1));
  });

describe('编辑器层防抖 onChange（照 Multica ContentEditor）', () => {
  it('不传 debounceMs 的编辑器每次编辑马上回调', async () => {
    const { view, calls } = await mount('hi', { debounceMs: undefined });
    type(view, 'a');
    expect(calls).toEqual(['hia']);
  });

  it('评论 / 对话的 100ms：连续打字只在停笔后回调一次，带着全部内容', async () => {
    const { view, calls } = await mount('hi');
    vi.useFakeTimers();
    type(view, 'a');
    type(view, 'b');
    type(view, 'c');
    expect(calls.length).toBe(0);
    act(() => vi.advanceTimersByTime(EDITOR_DEBOUNCE_MS - 1));
    expect(calls.length).toBe(0);
    act(() => vi.advanceTimersByTime(1));
    expect(calls).toEqual(['hiabc']);
  });

  it('每次编辑重置计时，不到停笔时长不回调', async () => {
    const { view, calls } = await mount('hi', { debounceMs: 1500 });
    vi.useFakeTimers();
    type(view, 'a');
    act(() => vi.advanceTimersByTime(1400));
    type(view, 'b');
    act(() => vi.advanceTimersByTime(1400));
    expect(calls.length).toBe(0);
    act(() => vi.advanceTimersByTime(100));
    expect(calls).toEqual(['hiab']);
  });

  it('改回上次回调过的内容不再回调', async () => {
    const { view, calls } = await mount('hi');
    vi.useFakeTimers();
    type(view, 'a');
    act(() => vi.advanceTimersByTime(EDITOR_DEBOUNCE_MS));
    expect(calls).toEqual(['hia']);
    type(view, 'b');
    act(() => {
      view.dispatch(view.state.tr.delete(view.state.doc.content.size - 2, view.state.doc.content.size - 1));
    });
    act(() => vi.advanceTimersByTime(EDITOR_DEBOUNCE_MS));
    expect(calls).toEqual(['hia']);
  });

  it('按键处理前先补发，回车发送读到最新内容', async () => {
    const seen: string[] = [];
    const { view, calls } = await mount('hi', { onKeyDown: (md) => seen.push(md) });
    type(view, 'z');
    expect(calls.length).toBe(0);
    act(() => {
      view.someProp('handleKeyDown', (f) => f(view, new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    });
    expect(seen[0]).toBe('hiz');
    expect(calls).toEqual(['hiz']);
  });

  it('flush() 马上发出没回调的变更，之后计时到点不重复回调', async () => {
    const { view, calls, handle } = await mount('hi');
    vi.useFakeTimers();
    type(view, 'q');
    act(() => handle.current!.flush());
    expect(calls).toEqual(['hiq']);
    act(() => vi.advanceTimersByTime(1000));
    expect(calls).toEqual(['hiq']);
  });

  it('卸载时补发没发出去的变更', async () => {
    const { view, calls, unmount } = await mount('hi', { debounceMs: 1500 });
    type(view, 'q');
    unmount();
    expect(calls).toEqual(['hiq']);
  });

  it('外部 setContent 后，打出和之前回调过的相同内容仍会回调', async () => {
    const { view, calls, handle } = await mount('hi');
    vi.useFakeTimers();
    type(view, 'a');
    act(() => vi.advanceTimersByTime(EDITOR_DEBOUNCE_MS));
    act(() => handle.current!.setContent('hi'));
    type(view, 'a');
    act(() => vi.advanceTimersByTime(EDITOR_DEBOUNCE_MS));
    expect(calls).toEqual(['hia', 'hia']);
  });
});

// 任务 / 项目描述（常驻编辑器）：切走时未存的字存到它自己的任务 / 项目里，点在段落中间字落在那里
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects = () => [];
  proto.getBoundingClientRect = () => rect;
}
type DescEditor = HTMLElement & { editor: { commands: { insertContent: (t: string) => void; focus: (at: string | number) => void; setTextSelection: (at: number) => void } } };

describe('描述编辑器：切走补存、停笔自动存', () => {
  it('a project description typed in project A is saved to A when you leave, and never shows up in project B', async () => {
    api.patch.mockImplementation(async (_path: string, body: { description: string }) => ({ id: 'pA', description: body.description }));
    const Wrap = (props: ComponentProps<typeof ProjectDescription>) => (
      <IssueCatalogProvider spaceId="s1">
        <ProjectDescription {...props} />
      </IssueCatalogProvider>
    );
    const a = render(<Wrap spaceId="s1" projectId="pA" value="acc A 原描述" onSaved={() => {}} />);
    const editorA = (await screen.findByLabelText('detail.descriptionPlaceholder')) as DescEditor;
    act(() => {
      editorA.editor.commands.focus('end');
      editorA.editor.commands.insertContent(' acc-刚打的字');
    });
    a.unmount();
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/pA', { description: 'acc A 原描述 acc-刚打的字' }));

    render(<Wrap spaceId="s1" projectId="pB" value="acc B 原描述" onSaved={() => {}} />);
    const editorB = (await screen.findByLabelText('detail.descriptionPlaceholder')) as DescEditor;
    await waitFor(() => expect(editorB.textContent).toContain('acc B 原描述'));
    expect(editorB.textContent).not.toContain('acc-刚打的字');
    expect(api.patch.mock.calls.some((c) => c[0] === '/team/v1/projects/pB')).toBe(false);
  });

  it('a click in the middle of the first paragraph puts the typed letter there, with no edit or done button, and it autosaves', async () => {
    const issue = { id: 'i1', identifier: 'T-1', space_id: 's1', title: 'T', description: '前半后半\n\n第二段', revision: 3, attachments: [], reactions: [] };
    api.patch.mockImplementation(async (_path: string, body: { description: string }) => ({ ...issue, description: body.description, revision: 4 }));
    render(
      <IssueCatalogProvider spaceId="s1">
        <IssueDescription issue={issue as never} onIssue={() => {}} onReload={() => {}} onError={() => {}} />
      </IssueCatalogProvider>,
    );
    const el = (await screen.findByLabelText('create.descriptionPlaceholder')) as DescEditor;
    expect(screen.queryByRole('button', { name: 'detail.editDescription' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'detail.doneEditing' })).toBeNull();
    // 「前半」后面的位置（文档从 1 开始，每个汉字占 1 格）
    act(() => {
      el.editor.commands.setTextSelection(3);
      el.editor.commands.insertContent('X');
    });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1', { description: '前半X后半\n\n第二段', expected_revision: 3 }), { timeout: 4000 });
    expect(screen.getByLabelText('create.descriptionPlaceholder')).toBeTruthy();
  });
});
