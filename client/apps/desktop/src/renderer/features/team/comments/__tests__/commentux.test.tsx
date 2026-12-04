// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, put, upload, events, readBlobThumbnail } = vi.hoisted(() => ({
  post: vi.fn(),
  readBlobThumbnail: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
  upload: vi.fn(),
  get: vi.fn(),
  put: vi.fn(),
  events: { handler: null as null | ((e: Record<string, unknown>) => void) },
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, put, upload, readBlobThumbnail, del: vi.fn(), patch: vi.fn() } }));
vi.mock('../../events', () => ({
  useTeamEvents: (h: (e: Record<string, unknown>) => void) => {
    events.handler = h;
  },
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    actorAvatar: () => undefined,
    spaceId: 's1',
    statuses: [],
    labels: [],
    properties: [],
    members: [],
    employees: [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true, skills: [
      { id: 'review', name: 'Review', description: 'Check code', enabled: true },
      { id: 'review-off', name: 'Review disabled', description: '', enabled: false },
    ] }],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: (t: string, id: string) => (({ 'member:u1': 'Alice', 'employee:e1': 'Eve' }) as Record<string, string>)[`${t}:${id}`] ?? '',
  }),
}));

import { CommentComposer } from '../../issues/detail/CommentComposer';
import { Timeline } from '../../issues/detail/Timeline';
import { useIssueDetail } from '../../issues/detail/useIssueDetail';
import { chipMentions } from '../../issues/mentions';
import type { TeamAttachment, TeamComment, TeamIssue, TimelineEntry } from '../../issues/types';
import { useInboxBanner } from '../../inbox/useInboxBanner';
import { NotificationsSettings } from '../../pages/settings/NotificationsSettings';
import { commentDrafts, draftKeys, resetCommentDraftsForTest } from '../drafts';
import { resetComposerPrefsForTest, setComposerPrefs } from '../composerPrefs';
import { MentionChip } from '../MentionChip';
import { teamQueryClient } from '../../query/client';
import { commentLandingTarget } from '../../issues/detail/commentFocus';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

function comment(over: Partial<TeamComment>): TimelineEntry {
  const base = {
    id: 'c1',
    issue_id: 'i1',
    space_id: 's1',
    author_type: 'employee',
    author_id: 'e1',
    content: 'hello world',
    type: 'comment',
    parent_id: null,
    thread_root_id: 'c1',
    resolved_at: null,
    resolved_by_type: null,
    resolved_by_id: null,
    conclusion_comment_id: null,
    source_run_id: null,
    revision: 1,
    deleted_at: null,
    created_at: '2026-10-24T10:00:00Z',
    updated_at: '2026-10-24T10:00:00Z',
    reactions: [],
    attachments: [],
    ...over,
  } as TeamComment;
  return { ...base, type: 'comment', comment_type: base.type } as TimelineEntry;
}

function selectText(el: Element, word: string) {
  const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode() as Text;
  const start = node.data.indexOf(word);
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, start + word.length);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  fireEvent.pointerUp(el);
}

// jsdom 的 Range 没有量尺寸的方法，ProseMirror 在插入文字后滚动到光标时会调它
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

beforeEach(() => {
  localStorage.clear();
  resetCommentDraftsForTest();
  resetComposerPrefsForTest();
  post.mockReset();
  get.mockReset();
  put.mockReset();
  get.mockResolvedValue([]);
  post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? { employees: [], blocked: [] } : { id: 'new' }));
});
afterEach(cleanup);

describe('thread reply box', () => {
  const shell = () => document.querySelector('[data-reply-shell]') as HTMLElement | null;
  const placeholder = () => shell()!.querySelector('[role="button"]') as HTMLElement;
  const editorOf = (box: HTMLElement) => box as HTMLElement & { editor: { getText: () => string } };

  it('starts as a static shell that looks like the box but exposes no editor and no send button', () => {
    render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(shell()).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'comment.replyPlaceholder' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'comment.send' })).toBeNull();
    expect(shell()!.textContent).toContain('comment.replyPlaceholder');
  });

  // tiptap 的 focus 命令在下一帧才真正聚焦，所以等一帧再看
  it('mounts the real editor on click with the caret already in it', async () => {
    render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    fireEvent.click(shell()!);
    const box = screen.getByRole('textbox', { name: 'comment.replyPlaceholder' });
    expect(shell()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(screen.getByRole('button', { name: 'comment.send' })).toBeTruthy();
  });

  it('keeps the first character typed on the shell', async () => {
    render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    fireEvent.keyDown(placeholder(), { key: 'h' });
    const box = screen.getByRole('textbox', { name: 'comment.replyPlaceholder' });
    expect(editorOf(box).editor.getText()).toBe('h');
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  it('the paperclip on the shell opens the file picker right away and the picked file lands in the draft', async () => {
    upload.mockResolvedValue({ id: 'b1', filename: 'a.txt', size_bytes: 1, content_type: 'text/plain' });
    const opened = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'attachment.add' }));
    expect(opened).toHaveBeenCalledTimes(1);
    expect((opened.mock.contexts[0] as HTMLInputElement).type).toBe('file');
    expect(shell()).toBeTruthy(); // 选文件之前不挂编辑器
    opened.mockRestore();
    fireEvent.change(shell()!.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'a.txt', { type: 'text/plain' })] } });
    expect(shell()).toBeNull();
    expect(screen.getByRole('textbox', { name: 'comment.replyPlaceholder' })).toBeTruthy();
    await waitFor(() => expect(commentDrafts.get(draftKeys.reply('s1', 'i1', 'c1')).attachments.map((a) => a.id)).toEqual(['b1']));
  });

  it('wakes on an unsent draft without taking the focus', () => {
    commentDrafts.setContent(draftKeys.reply('s1', 'i1', 'c1'), 'half a thought');
    render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(shell()).toBeNull();
    expect(editorOf(screen.getByRole('textbox', { name: 'comment.replyPlaceholder' })).editor.getText()).toBe('half a thought');
    expect(document.activeElement).not.toBe(screen.getByRole('textbox', { name: 'comment.replyPlaceholder' }));
  });

  it('is not offered under a deleted thread root', () => {
    render(<Timeline issue={ISSUE} entries={[comment({ deleted_at: '2026-10-24T11:00:00Z', content: '' })]} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(shell()).toBeNull();
    expect(screen.queryByLabelText('comment.replyPlaceholder')).toBeNull();
  });

  it('header actions are always visible: react + more, no reply icon', () => {
    render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(screen.queryByRole('button', { name: 'comment.reply' })).toBeNull();
    const react = screen.getByRole('button', { name: 'comment.react' });
    expect(react.closest('[class*="opacity-0"]')).toBeNull();
  });

  type Ed = HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };

  it('sends a typed reply into the same thread, keeps the box empty for the next one, and the focus leaves the editor', async () => {
    const { rerender } = render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    fireEvent.click(shell()!);
    const box = screen.getByRole('textbox', { name: 'comment.replyPlaceholder' }) as Ed;
    await waitFor(() => expect(document.activeElement).toBe(box));
    act(() => box.editor.commands.insertContent('acc-回复一'));
    await waitFor(() => expect((screen.getByRole('button', { name: 'comment.send' }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    const first = post.mock.calls.find(([p, b]) => p === '/team/v1/issues/i1/comments' && b?.content === 'acc-回复一');
    expect(first?.[1]).toMatchObject({ parent_id: 'c1' });
    // 发完焦点离开编辑器，页面快捷键不再被吞
    await waitFor(() => expect(document.activeElement?.closest('[contenteditable="true"]')).toBeFalsy());
    // 回复归在同一条讨论里，回复框还在且已清空
    rerender(
      <Timeline issue={ISSUE} entries={[comment({}), comment({ id: 'c2', thread_root_id: 'c1', parent_id: 'c1', content: 'acc-回复一' })]} runs={[]} supplements={{}} onChanged={() => {}} />,
    );
    expect(screen.getByText('acc-回复一')).toBeTruthy();
    const again = screen.getByRole('textbox', { name: 'comment.replyPlaceholder' }) as Ed & { editor: { getText: () => string } };
    expect(again.editor.getText().trim()).toBe('');
    act(() => again.editor.commands.insertContent('acc-回复二'));
    await waitFor(() => expect((screen.getByRole('button', { name: 'comment.send' }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    const second = post.mock.calls.find(([p, b]) => p === '/team/v1/issues/i1/comments' && b?.content === 'acc-回复二');
    expect(second?.[1]).toMatchObject({ parent_id: 'c1' });
  });

  it('an unsent reply survives a refresh and nothing is posted for it', async () => {
    const first = render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    fireEvent.click(shell()!);
    const box = screen.getByRole('textbox', { name: 'comment.replyPlaceholder' }) as Ed;
    await waitFor(() => expect(document.activeElement).toBe(box));
    act(() => box.editor.commands.insertContent('acc-没发的回复'));
    first.unmount();
    resetCommentDraftsForTest(); // 刷新：内存清空，只剩本机草稿
    render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(shell()).toBeNull();
    const restored = screen.getByRole('textbox', { name: 'comment.replyPlaceholder' }) as Ed & { editor: { getText: () => string } };
    expect(restored.editor.getText()).toBe('acc-没发的回复');
    expect(post.mock.calls.some(([p]) => p === '/team/v1/issues/i1/comments')).toBe(false);
  });

  it('a file picked on the reply shell goes to the attachment tray (not the body) and is sent as a plain attachment', async () => {
    upload.mockResolvedValue({ id: 'b1', filename: 'acc-reply.txt', size_bytes: 1, content_type: 'text/plain' });
    render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    fireEvent.change(shell()!.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'acc-reply.txt', { type: 'text/plain' })] } });
    await waitFor(() => expect(commentDrafts.get(draftKeys.reply('s1', 'i1', 'c1')).attachments.map((a) => a.id)).toEqual(['b1']));
    const reply = screen.getByRole('textbox', { name: 'comment.replyPlaceholder' }) as Ed;
    expect(document.querySelector('[data-file-card]')).toBeNull();
    expect(document.querySelector('[data-attachment-chip="acc-reply.txt"]')).toBeTruthy();
    act(() => reply.editor.commands.insertContent('acc-带附件的回复'));
    await waitFor(() => expect((screen.getByRole('button', { name: 'comment.send' }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    const send = post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments');
    expect(send?.[1]).toMatchObject({ parent_id: 'c1', attachment_ids: ['b1'], inline_attachment_ids: [] });
    expect(String(send?.[1].content)).not.toMatch(/attachment:\/\//);
  });
});

it('offers only enabled skills for the comment delivery preview targets', async () => {
  post.mockImplementation(async (path: string) => path.endsWith('/trigger-preview')
    ? { employees: [{ id: 'e1', name: 'Eve', source: 'issue_assignee', reason: 'assigned' }], blocked: [] }
    : { id: 'new' });
  render(<CommentComposer issue={ISSUE} runs={[]} autoFocus />);
  const input = screen.getByRole('textbox', { name: /comment.placeholder/ }) as HTMLElement & {
    editor: { commands: { insertContent: (value: string) => void } };
  };
  await waitFor(() => expect(document.activeElement).toBe(input));
  act(() => input.editor.commands.insertContent('/rev'));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/team/v1/issues/i1/comments/trigger-preview',
    expect.objectContaining({ content: '/rev' })));
  const skill = await screen.findByRole('option', { name: /^\/Review/ });
  expect(screen.queryByRole('option', { name: /Review disabled/ })).toBeNull();
  fireEvent.mouseDown(skill);
  await waitFor(() => expect(input.textContent).toContain('/Review'));
});

describe('selection annotations on comments', () => {
  it('adds an annotation from the selection toolbar into the thread reply draft and sends it as quote + note + reply', async () => {
    render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    selectText(document.querySelector('[data-comment-content="c1"]')!, 'world');
    // jsdom 没有 Range 的位置，浮层一直是 visibility:hidden（不进无障碍树），按文字找
    fireEvent.click(await screen.findByText('annotation.add'));
    const note = screen.getByLabelText('annotation.noteLabel');
    expect((screen.getByText('annotation.confirmAdd') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(note, { target: { value: 'say hi' } });
    fireEvent.keyDown(note, { key: 'Enter', shiftKey: true });
    expect(screen.getByLabelText('annotation.noteLabel')).toBe(note);
    fireEvent.keyDown(note, { key: 'Enter' });

    const key = draftKeys.reply('s1', 'i1', 'c1');
    resetCommentDraftsForTest();
    expect(commentDrafts.get(key).annotations).toMatchObject([{ quote: 'world', note: 'say hi', sourceCommentId: 'c1' }]);
    // 回复框自动打开，显示批注计数，原文旁出现编号 1
    expect(await screen.findByText('annotation.count|1')).toBeTruthy();
    expect(document.querySelector('[data-annotation-marker="1"]')).toBeTruthy();

    const reply = screen.getByLabelText('comment.replyPlaceholder') as HTMLElement & { editor: { commands: { focus: (at: 'end') => void; insertContent: (t: string) => void } } };
    act(() => reply.editor.commands.insertContent('overall'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    const send = post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments');
    expect(send?.[1]).toMatchObject({ content: '> world\n\nsay hi\n\n---\n\noverall', parent_id: 'c1' });
    expect(commentDrafts.get(key).annotations).toEqual([]);
  });

  it.each(['ctrlKey', 'metaKey'] as const)('sends the saved note and the entire thread draft with %s+Enter', async (modifier) => {
    const key = draftKeys.reply('s1', 'i1', 'c1');
    commentDrafts.setContent(key, 'overall ![image](attachment://inline)');
    commentDrafts.addAnnotation(key, { id: 'existing', sourceCommentId: 'c1', sourceActorName: 'Eve',
      quote: 'hello', note: 'first note', start: 0, prefix: '', suffix: '' });
    commentDrafts.addAttachments(key, [
      { id: 'file', filename: 'notes.txt', size_bytes: 4, content_type: 'text/plain' },
      { id: 'inline', filename: 'image.png', size_bytes: 4, content_type: 'image/png', embedded: true },
    ], commentDrafts.generation(key));
    render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    selectText(document.querySelector('[data-comment-content="c1"]')!, 'world');
    fireEvent.click(await screen.findByText('annotation.add'));
    const note = screen.getByLabelText('annotation.noteLabel');
    fireEvent.change(note, { target: { value: 'second note' } });
    expect(document.querySelector('button[aria-label="annotation.sendDraft"]')).toBeTruthy();
    await act(async () => { fireEvent.keyDown(note, { key: 'Enter', [modifier]: true }); });
    const sent = post.mock.calls.filter(([path]) => path === '/team/v1/issues/i1/comments');
    expect(sent).toHaveLength(1);
    expect(sent[0][1]).toMatchObject({
      content: '> hello\n\nfirst note\n\n&nbsp;\n\n> world\n\nsecond note\n\n---\n\noverall ![image](attachment://inline)',
      parent_id: 'c1', attachment_ids: ['file'], inline_attachment_ids: ['inline'],
    });
    expect(commentDrafts.get(key).annotations).toEqual([]);
  });

  it('sends a note even when the associated thread composer has not mounted yet', async () => {
    render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(document.querySelector('[data-reply-shell]')).toBeTruthy();
    selectText(document.querySelector('[data-comment-content="c1"]')!, 'world');
    fireEvent.click(await screen.findByText('annotation.add'));
    fireEvent.change(screen.getByLabelText('annotation.noteLabel'), { target: { value: 'note only' } });
    fireEvent.click(document.querySelector('button[aria-label="annotation.sendDraft"]')!);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/team/v1/issues/i1/comments',
      expect.objectContaining({ content: '> world\n\nnote only', parent_id: 'c1' })));
  });

  it('blocks sending when the reply target was deleted', () => {
    const key = draftKeys.reply('s1', 'i1', 'c1');
    commentDrafts.addAnnotation(key, { id: 'a', sourceCommentId: 'gone', sourceActorName: 'Eve', quote: 'q', note: 'n', start: 0, prefix: '', suffix: '' });
    render(<Timeline issue={ISSUE} entries={[comment({})]} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(screen.getByText('annotation.targetDeleted')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'comment.send' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

it('uses thumbnails for sent comment images until the full-size preference is selected', () => {
  const attachment = { id: 'a1', blob_id: 'b1', filename: 'wide.png', content_type: 'image/png',
    size_bytes: 4, image_width: 640, image_height: 320 } as TeamAttachment;
  const { container } = render(<Timeline issue={ISSUE} entries={[comment({ attachments: [attachment] })]} runs={[]} supplements={{}} onChanged={() => {}} />);
  const image = container.querySelector<HTMLElement>('[data-image-variant="thumbnail"]');
  expect(image?.style.width).toBe('160px');
  expect(readBlobThumbnail).toHaveBeenCalledWith('b1', expect.any(AbortSignal));
  expect(image?.style.aspectRatio).toBe('2 / 1');
  act(() => setComposerPrefs({ imageLayout: 'full' }));
  expect(container.querySelector<HTMLElement>('[data-image-variant="full"]')?.style.width).toBe('640px');
  resetComposerPrefsForTest();
  expect(localStorage.getItem('kwork.team.commentComposer.v1')).toContain('"imageLayout":"full"');
});

describe('deleted comments', () => {
  const gone = { deleted_at: '2026-10-24T11:00:00Z', content: '' };
  const root = comment({ id: 'c1' });
  const r1 = comment({ id: 'c2', thread_root_id: 'c1', parent_id: 'c1', content: 'reply one' });
  const r2 = comment({ id: 'c3', thread_root_id: 'c1', parent_id: 'c1', ...gone });

  it('draws nothing for a deleted reply but keeps a placeholder for a deleted thread root (Multica)', () => {
    const { container, rerender } = render(<Timeline issue={ISSUE} entries={[root, r1, r2]} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(screen.getByText('reply one')).toBeTruthy();
    expect(container.querySelectorAll('[data-deleted]').length).toBe(0);
    expect(container.querySelector('[data-comment-id="c3"]')).toBeNull();
    rerender(<Timeline issue={ISSUE} entries={[comment({ id: 'c1', ...gone }), r1]} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(container.querySelectorAll('[data-deleted]').length).toBe(1);
    expect(screen.getByText('reply one')).toBeTruthy();
  });

  it('lands a link to a deleted reply on the nearest earlier visible reply, else the thread root', () => {
    const r3 = comment({ id: 'c4', thread_root_id: 'c1', parent_id: 'c1', ...gone });
    const entries = [root, r1, r2, r3];
    expect(commentLandingTarget('c4', entries)).toBe('c2');
    expect(commentLandingTarget('c2', entries)).toBe('c2');
    expect(commentLandingTarget('c3', [root, comment({ id: 'c3', thread_root_id: 'c1', ...gone })])).toBe('c1');
    expect(commentLandingTarget('c1', [comment({ id: 'c1', ...gone })])).toBe('c1');
    expect(commentLandingTarget('nope', entries)).toBe('nope');
    expect(commentLandingTarget(null, entries)).toBeNull();
  });
});

describe('comment draft', () => {
  it('restores the unsent comment after a remount (refresh)', async () => {
    commentDrafts.setContent(draftKeys.new('s1', 'i1'), 'half written [@Eve](mention://employee/e1)');
    resetCommentDraftsForTest();
    const first = render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText('comment.placeholder|Enter') as HTMLElement & { editor: { commands: { focus: (at: 'end') => void; insertContent: (t: string) => void } } };
    await waitFor(() => expect(box.textContent).toBe('half written @Eve'));
    expect(box.querySelector('[data-mention="employee"]')).toBeTruthy();
    act(() => {
      box.editor.commands.focus('end');
      box.editor.commands.insertContent(' more');
    });
    first.unmount();
    resetCommentDraftsForTest();
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    await waitFor(() => expect(screen.getByLabelText('comment.placeholder|Enter').textContent).toBe('half written @Eve more'));
    expect(commentDrafts.get(draftKeys.new('s1', 'i1')).content).toBe('half written [@Eve](mention://employee/e1) more');
  });
});

describe('comment draft cleanup', () => {
  it('drops one space on space delete / removal and everything on logout', () => {
    commentDrafts.setContent(draftKeys.new('s1', 'i1'), 'a');
    commentDrafts.setContent(draftKeys.reply('s1', 'i1', 'c1'), 'b');
    commentDrafts.setContent(draftKeys.new('s2', 'i2'), 'c');
    commentDrafts.clearSpace('s1');
    resetCommentDraftsForTest();
    expect(commentDrafts.get(draftKeys.new('s1', 'i1')).content).toBe('');
    expect(commentDrafts.get(draftKeys.reply('s1', 'i1', 'c1')).content).toBe('');
    expect(commentDrafts.get(draftKeys.new('s2', 'i2')).content).toBe('c');
    commentDrafts.clearAll();
    resetCommentDraftsForTest();
    expect(commentDrafts.get(draftKeys.new('s2', 'i2')).content).toBe('');
  });
});

describe('mention chips', () => {
  function Where() {
    return <span data-testid="where">{useLocation().pathname}</span>;
  }
  it('renders posted mentions as chips that open the employee / issue page', () => {
    expect(chipMentions('hi [@Eve](mention://employee/e1) [ACM-2](mention://issue/i2)')).toBe(
      'hi [@Eve](https://mention.kwork.invalid/employee/e1) [ACM-2](https://mention.kwork.invalid/issue/i2)',
    );
    render(
      <MemoryRouter initialEntries={['/team/s1/issues/i1']}>
        <Routes>
          <Route
            path="/team/:spaceId/*"
            element={
              <>
                <MentionChip kind="employee" id="e1" label="@Eve" />
                <MentionChip kind="member" id="u1" label="@Alice" />
                <Where />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link', { name: '@Alice' })).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: '@Eve' }));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/employees/e1');
  });

  it('keeps the written name for people but shows the live identifier and title for issues', async () => {
    teamQueryClient.clear();
    get.mockImplementation(async (path: string) =>
      path === '/team/v1/issues/i2' ? { id: 'i2', identifier: 'ACM-9', title: 'Renamed', status: 'todo', status_category: 'unstarted' } : [],
    );
    render(
      <>
        <MentionChip kind="employee" id="e1" label="@Old name" />
        <MentionChip kind="issue" id="i2" label="ACM-2" />
      </>,
    );
    expect(document.querySelector('[data-mention="employee"]')?.textContent).toBe('@Old name');
    await waitFor(() => expect(document.querySelector('[data-mention="issue"]')?.textContent).toBe('ACM-9Renamed'));
  });
});

describe('timeline', () => {
  it('shows the targeted discussion before the latest activity page returns', async () => {
    teamQueryClient.clear();
    const target = comment({ id: 'old', thread_root_id: 'old', created_at: '2026-10-23T10:00:00Z' });
    let finishPage!: (page: { entries: TimelineEntry[]; next_cursor: null }) => void;
    const latest = new Promise<{ entries: TimelineEntry[]; next_cursor: null }>((resolve) => { finishPage = resolve; });
    get.mockImplementation(async (path: string) => {
      if (path.endsWith('/timeline/thread/old')) return [target];
      if (path.endsWith('/timeline')) return latest;
      return path.endsWith('/runs') ? [] : { id: 'i1' };
    });
    const { result } = renderHook(() => useIssueDetail('i1', 'old'));
    await waitFor(() => expect(result.current.entries.map((entry) => entry.id)).toEqual(['old']));
    expect(result.current.timelineLoaded).toBe(true);
    act(() => finishPage({ entries: [comment({})], next_cursor: null }));
    await waitFor(() => expect(result.current.entries.map((entry) => entry.id)).toEqual(['old', 'c1']));
  });

  it('keeps current activity visible and lets the reader retry a failed old discussion', async () => {
    teamQueryClient.clear();
    let fails = true;
    get.mockImplementation(async (path: string) => {
      if (path.endsWith('/timeline')) return { entries: [comment({})], next_cursor: 'older' };
      if (path.endsWith('/timeline/thread/old')) {
        if (fails) throw new Error('offline');
        return [comment({ id: 'old', thread_root_id: 'old', created_at: '2026-10-23T10:00:00Z' })];
      }
      return path.endsWith('/runs') ? [] : { id: 'i1' };
    });
    const { result } = renderHook(() => useIssueDetail('i1', 'old'));
    await waitFor(() => expect(result.current.threadError).toBe(true), { timeout: 2500 });
    expect(result.current.entries.map((entry) => entry.id)).toEqual(['c1']);
    fails = false;
    act(() => result.current.loadThread());
    await waitFor(() => expect(result.current.threadError).toBe(false));
    await waitFor(() => expect(result.current.entries.some((entry) => entry.id === 'old')).toBe(true));
  });

  it('fetches earlier activity only on demand and deduplicates context roots', async () => {
    teamQueryClient.clear();
    const root = comment({ id: 'root', thread_root_id: 'root', created_at: '2026-10-22T10:00:00Z' });
    get.mockImplementation(async (path: string) => {
      if (path.endsWith('/timeline')) return { entries: [root, comment({})], next_cursor: 'boundary' };
      if (path.includes('/timeline?cursor=')) return { entries: [root, comment({ id: 'old', created_at: '2026-10-23T10:00:00Z' })], next_cursor: null };
      return path.endsWith('/runs') ? [] : { id: 'i1' };
    });
    const { result } = renderHook(() => useIssueDetail('i1'));
    await waitFor(() => expect(result.current.entries.map((e) => e.id)).toEqual(['root', 'c1']));
    expect(get).toHaveBeenCalledWith('/team/v1/issues/i1/timeline', expect.any(AbortSignal));
    expect(get).not.toHaveBeenCalledWith('/team/v1/issues/i1/timeline?cursor=boundary', expect.any(AbortSignal));
    act(() => result.current.loadOlder());
    await waitFor(() => expect(result.current.entries.map((e) => e.id)).toEqual(['root', 'old', 'c1']));
    expect(get).toHaveBeenCalledWith('/team/v1/issues/i1/timeline?cursor=boundary', expect.any(AbortSignal));
  });
});

describe('inbox corner character', () => {
  const notify = vi.fn();
  let navigateCb: ((route: string) => void) | null = null;
  beforeEach(() => {
    teamQueryClient.clear();
    notify.mockReset().mockResolvedValue(true);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      team: {
        notify,
        onNavigate: (cb: (route: string) => void) => {
          navigateCb = cb;
          return () => {};
        },
      },
    };
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const answer = (prefs: Record<string, string>) =>
    get.mockImplementation(async (path: string) =>
      path === '/team/v1/spaces' ? [{ id: 's2', name: '演示空间', slug: 'demo', icon: '🚀', role: 'member' }] : { preferences: prefs },
    );
  function Host() {
    useInboxBanner();
    const loc = useLocation();
    return <span data-testid="where">{loc.pathname + loc.search}</span>;
  }
  const item = { id: 'n1', space_id: 's2', issue_id: 'i9', type: 'new_comment', title: 'Fix login', body: 'look', details: {} };

  it('pops the corner character even while focused (mode is judged in main), opens that inbox row on click and marks it read', async () => {
    answer({});
    render(
      <MemoryRouter initialEntries={['/cc-agent']}>
        <Host />
      </MemoryRouter>,
    );
    act(() => events.handler?.({ type: 'inbox:new', space_id: 's2', payload: { item } }));
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith({
        itemId: 'n1',
        spaceName: '演示空间',
        spaceAvatar: '🚀',
        title: 'Fix login',
        body: 'look',
        kind: 'needs-reply',
        route: '/team/s2/inbox?issue=i9',
      }),
    );
    expect(get).toHaveBeenCalledWith('/team/v1/spaces/s2/notification-preferences');
    act(() => navigateCb?.('/team/s2/inbox?issue=i9'));
    expect(screen.getByTestId('where').textContent).toBe('/team/s2/inbox?issue=i9');
    expect(post).toHaveBeenCalledWith('/team/v1/inbox/n1/read');
  });

  it('uses the failure line and the failure pose for a failed run', async () => {
    answer({});
    render(
      <MemoryRouter>
        <Host />
      </MemoryRouter>,
    );
    act(() => events.handler?.({ type: 'inbox:new', space_id: 's2', payload: { item: { ...item, id: 'n2', type: 'task_failed', body: 'boom' } } }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ itemId: 'n2', kind: 'error', body: 'failure.generic' })));
  });

  const chatReply = { chat_id: 'c7', notification_title: 'My chat', message: { id: 'm1', content: 'Reply' } };
  const chatRoute = '/team/s2/chat?session=c7';

  it.each([
    [chatRoute, 'visible'],
    [chatRoute, 'hidden'],
    ['/cc-agent', 'visible'],
  ] as const)('hands chat replies to desktop on %s when %s', async (path, visibilityState) => {
    answer({});
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visibilityState);
    render(<MemoryRouter initialEntries={[path]}><Host /></MemoryRouter>);
    act(() => events.handler?.({ type: 'chat:done', space_id: 's2', payload: chatReply }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      itemId: 'chat:m1', kind: 'done', route: chatRoute,
    })));
  });

  it.each(['system_notifications', 'chat_replies'])('suppresses chat replies when %s is muted', async (key) => {
    answer({ [key]: 'muted' });
    render(<MemoryRouter initialEntries={[chatRoute]}><Host /></MemoryRouter>);
    await act(async () => events.handler?.({ type: 'chat:done', space_id: 's2', payload: chatReply }));
    expect(get).toHaveBeenCalledWith('/team/v1/spaces/s2/notification-preferences');
    expect(notify).not.toHaveBeenCalled();
  });

  it('stays quiet when the space is muted or while I am looking at that issue', async () => {
    answer({ system_notifications: 'muted' });
    const { unmount } = render(
      <MemoryRouter>
        <Host />
      </MemoryRouter>,
    );
    act(() => events.handler?.({ type: 'inbox:new', space_id: 's2', payload: { item } }));
    await waitFor(() => expect(get).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    unmount();

    answer({});
    for (const where of ['/team/s2/issues/i9', '/team/s2/inbox?issue=i9']) {
      const view = render(
        <MemoryRouter initialEntries={[where]}>
          <Host />
        </MemoryRouter>,
      );
      act(() => events.handler?.({ type: 'inbox:new', space_id: 's2', payload: { item } }));
      await new Promise((r) => setTimeout(r, 10));
      view.unmount();
    }
    expect(notify).not.toHaveBeenCalled();

    // 同一个地址，但窗口不在前台：照弹
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    render(
      <MemoryRouter initialEntries={['/team/s2/issues/i9']}>
        <Host />
      </MemoryRouter>,
    );
    act(() => events.handler?.({ type: 'inbox:new', space_id: 's2', payload: { item } }));
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  });

  it('settings toggle stores system_notifications in the notification preferences', async () => {
    get.mockResolvedValue({ preferences: { comments: 'muted' } });
    put.mockResolvedValue({});
    render(
      <MemoryRouter initialEntries={['/team/s1/settings']}>
        <Routes>
          <Route path="/team/:spaceId/settings" element={<NotificationsSettings />} />
        </Routes>
      </MemoryRouter>,
    );
    const toggle = await screen.findByRole('switch', { name: 'settings.system.label' });
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith('/team/v1/spaces/s1/notification-preferences', {
        preferences: { comments: 'muted', system_notifications: 'muted' },
      }),
    );
  });
});
