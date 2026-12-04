// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, upload } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), upload: vi.fn() }));

vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, upload, put: vi.fn(), del: vi.fn(), patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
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
    employees: [],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: () => '',
  }),
}));

const navigate = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', async (orig) => ({ ...((await orig()) as object), useNavigate: () => navigate }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirmThree: vi.fn() }) }));
vi.mock('../../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u1', username: 'alice', display_name: 'Alice' }) }));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '' }),
}));

import { ChatComposer } from '../../chat/ChatComposer';
import { CreateIssueDialog } from '../../issues/CreateIssueDialog';
import { CommentComposer } from '../../issues/detail/CommentComposer';
import type { UploadedBlob } from '../../issues/attachments';
import type { TeamIssue } from '../../issues/types';
import { commentDrafts, draftKeys, resetCommentDraftsForTest } from '../drafts';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;
const KEY = draftKeys.new('s1', 'i1');
const blob = (id: string, filename: string): UploadedBlob => ({ id, filename, size_bytes: 3, content_type: 'image/png' });

function pasteFiles(target: Element, files: File[]) {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  event.clipboardData = { files, types: ['Files'], getData: () => '' };
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
  localStorage.clear();
  resetCommentDraftsForTest();
  post.mockReset();
  get.mockReset();
  upload.mockReset();
  get.mockResolvedValue([]);
  post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? { employees: [], blocked: [] } : { id: 'new', trigger_outcomes: [] }));
});
afterEach(cleanup);

describe('comment draft attachments', () => {
  it('keeps uploaded attachments in the draft across a refresh and drops them once sent', () => {
    commentDrafts.setContent(KEY, 'hi');
    commentDrafts.addAttachments(KEY, [blob('b1', 'a.png')], commentDrafts.generation(KEY));
    resetCommentDraftsForTest();
    expect(commentDrafts.get(KEY).attachments.map((a) => a.id)).toEqual(['b1']);
    // 只有附件也算草稿
    commentDrafts.setContent(KEY, '');
    resetCommentDraftsForTest();
    expect(commentDrafts.get(KEY).attachments).toHaveLength(1);
    commentDrafts.removeAttachment(KEY, 'b1');
    resetCommentDraftsForTest();
    expect(commentDrafts.get(KEY).attachments).toEqual([]);
  });

  it('an upload that finishes after the draft was sent does not land in the next draft', () => {
    const generation = commentDrafts.generation(KEY);
    commentDrafts.setContent(KEY, 'x');
    commentDrafts.clear(KEY);
    commentDrafts.addAttachments(KEY, [blob('late', 'late.png')], generation);
    expect(commentDrafts.get(KEY).attachments).toEqual([]);
  });

  it('a pasted screenshot is embedded in the comment body (not the strip), survives a remount, and goes out as an inline attachment', async () => {
    let finish: (b: UploadedBlob) => void = () => {};
    upload.mockReturnValue(new Promise<UploadedBlob>((r) => (finish = r)));
    const first = render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText(/^comment\.placeholder/) as HTMLElement & { editor: { getJSON: () => unknown } };
    const event = pasteFiles(box, [new File(['png'], 'shot.png', { type: 'image/png' })]);
    expect(event.defaultPrevented).toBe(true);
    // 还在传：原位一个占位，发送被挡住
    await waitFor(() => expect(document.querySelector('[data-upload-placeholder]')).toBeTruthy());
    expect((screen.getByRole('button', { name: 'comment.send' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('upload.blocked')).toBeTruthy();
    await act(async () => finish(blob('b9', 'shot.png')));
    await waitFor(() => expect(commentDrafts.get(KEY).attachments).toEqual([{ ...blob('b9', 'shot.png'), embedded: true }]));
    expect(upload).toHaveBeenCalledWith('s1', expect.objectContaining({ filename: 'shot.png', contentType: 'image/png' }));
    // 占位换成了正文里的图，附件小条里没有它
    expect(document.querySelector('[data-upload-placeholder]')).toBeNull();
    expect(JSON.stringify(box.editor.getJSON())).toContain('attachment://b9');
    expect(document.querySelector('[data-draft-attachment="shot.png"]')).toBeNull();

    first.unmount();
    resetCommentDraftsForTest();
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    expect(commentDrafts.get(KEY).content).toContain('attachment://b9');
    fireEvent.click(await screen.findByRole('button', { name: 'comment.send' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/team/v1/issues/i1/comments',
        expect.objectContaining({ content: expect.stringContaining('![shot.png](attachment://b9)'), inline_attachment_ids: ['b9'] }),
      ),
    );
    await waitFor(() => expect(commentDrafts.get(KEY).attachments).toEqual([]));
  });

  it('a failed paste upload leaves a red removable placeholder that still blocks sending until removed', async () => {
    upload.mockRejectedValue(new Error('boom'));
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText(/^comment\.placeholder/) as HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };
    act(() => box.editor.commands.insertContent('see'));
    pasteFiles(box, [new File(['png'], 'shot.png', { type: 'image/png' })]);
    await waitFor(() => expect(document.querySelector('[data-upload-state="failed"]')).toBeTruthy());
    expect((screen.getByRole('button', { name: 'comment.send' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'upload.remove' }));
    expect(document.querySelector('[data-upload-placeholder]')).toBeNull();
    await waitFor(() => expect((screen.getByRole('button', { name: 'comment.send' }) as HTMLButtonElement).disabled).toBe(false));
    expect(commentDrafts.get(KEY).attachments).toEqual([]);
  });

  it('a file dropped anywhere on the comment box uploads too, with a dashed overlay while dragging', async () => {
    upload.mockResolvedValue(blob('b2', 'notes.txt'));
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const zone = document.querySelector(`[data-comment-draft="${KEY}"]`) as HTMLElement;
    const dataTransfer = { types: ['Files'], files: [new File(['x'], 'notes.txt', { type: 'text/plain' })] };
    fireEvent.dragEnter(zone, { dataTransfer });
    expect(zone.querySelector('[data-file-drop-overlay]')).toBeTruthy();
    fireEvent.drop(zone, { dataTransfer });
    expect(zone.querySelector('[data-file-drop-overlay]')).toBeNull();
    await waitFor(() => expect(commentDrafts.get(KEY).attachments.map((a) => a.id)).toEqual(['b2']));
  });
});

describe('chat composer paste', () => {
  const renderChat = (onAttachments: (v: UploadedBlob[]) => void, onChange = vi.fn(), value = '') =>
    render(
      <ChatComposer
        spaceId="s1"
        value={value}
        onChange={onChange}
        attachments={[]}
        onAttachments={onAttachments}
        name="Eve"
        employees={[]}
        onPickEmployee={() => {}}
        disabled={false}
        running={false}
        sending={false}
        error={null}
        projects={[]}
        projectId={null}
        onProject={() => {}}
        onSend={() => {}}
        onStop={() => {}}
      />,
    );

  it('turns a paste longer than 4000 characters into pasted-text.txt (Multica paste-as-file)', async () => {
    upload.mockResolvedValue(blob('t1', 'pasted-text.txt'));
    const onAttachments = vi.fn();
    const onChange = vi.fn();
    renderChat(onAttachments, onChange);
    const input = screen.getByRole('textbox', { name: 'input.label' });
    fireEvent.paste(input, { clipboardData: { files: [], getData: () => 'short' } });
    expect(upload).not.toHaveBeenCalled();
    // 短文本进了编辑器：等它的 onChange 到了再清，负载高时它会晚到，落在后面的断言里
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    onChange.mockClear();
    fireEvent.paste(input, { clipboardData: { files: [], getData: () => 'x'.repeat(4001) } });
    await waitFor(() => expect(onAttachments).toHaveBeenCalledWith([blob('t1', 'pasted-text.txt')]));
    expect(upload).toHaveBeenCalledWith('s1', expect.objectContaining({ filename: 'pasted-text.txt', contentType: 'text/plain' }));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('puts the long text back in the input when its upload fails', async () => {
    upload.mockRejectedValue(new Error('boom'));
    const onChange = vi.fn();
    renderChat(vi.fn(), onChange);
    fireEvent.paste(screen.getByRole('textbox', { name: 'input.label' }), { clipboardData: { files: [], getData: () => 'y'.repeat(4001) } });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('y'.repeat(4001)));
  });

  it('uploads pasted files into the tray (not the body)', async () => {
    upload.mockResolvedValue(blob('p1', 'shot.png'));
    const onAttachments = vi.fn();
    renderChat(onAttachments);
    fireEvent.paste(screen.getByRole('textbox', { name: 'input.label' }), {
      clipboardData: { files: [new File(['png'], 'shot.png', { type: 'image/png' })], getData: () => '' },
    });
    await waitFor(() => expect(onAttachments).toHaveBeenCalledWith([blob('p1', 'shot.png')]));
  });

  it('keeps send disabled while a pasted file is still uploading, then enables it', async () => {
    let done: (b: UploadedBlob[] | UploadedBlob) => void = () => {};
    upload.mockImplementation(() => new Promise((r) => (done = r)));
    renderChat(vi.fn(), vi.fn(), 'hello');
    const send = () => screen.getByRole('button', { name: 'input.send' }) as HTMLButtonElement;
    expect(send().disabled).toBe(false);
    fireEvent.paste(screen.getByRole('textbox', { name: 'input.label' }), {
      clipboardData: { files: [new File(['png'], 'shot.png', { type: 'image/png' })], getData: () => '' },
    });
    await waitFor(() => expect(send().disabled).toBe(true));
    await waitFor(() => expect(upload).toHaveBeenCalled()); // 文件读完才开始传
    await act(async () => done(blob('p1', 'shot.png')));
    await waitFor(() => expect(send().disabled).toBe(false));
  });
});

// 附件小条的上传：回形针选的文件转圈、传的期间挡住发送并写明原因，传完才能发，发出去的是普通附件（不进正文）
describe('comment tray uploads (acc)', () => {
  const sentPost = () => post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments');

  it('a file picked with the paperclip spins in the tray, blocks sending with the reason until it lands, then goes out as a plain attachment', async () => {
    let finish: (b: UploadedBlob) => void = () => {};
    upload.mockReturnValue(new Promise<UploadedBlob>((r) => (finish = r)));
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText(/^comment\.placeholder/) as HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };
    act(() => box.editor.commands.insertContent('acc 带大文件'));
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File(['x'], 'big.bin', { type: 'application/octet-stream' })] },
    });
    await waitFor(() => expect(document.querySelector('[data-attachment-chip="big.bin"]')).toBeTruthy());
    expect(screen.getByLabelText('upload.uploadingLabel|big.bin')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'comment.send' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('upload.blocked')).toBeTruthy();

    await act(async () => finish(blob('b5', 'big.bin')));
    await waitFor(() => expect(screen.queryByLabelText('upload.uploadingLabel|big.bin')).toBeNull());
    expect(screen.getByRole('button', { name: 'upload.remove big.bin' })).toBeTruthy();
    expect(screen.queryByText('upload.blocked')).toBeNull();
    await waitFor(() => expect((screen.getByRole('button', { name: 'comment.send' }) as HTMLButtonElement).disabled).toBe(false));
    expect(document.querySelector('[data-file-card]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    await waitFor(() => expect(sentPost()).toBeTruthy());
    expect(sentPost()?.[1]).toMatchObject({ attachment_ids: ['b5'], inline_attachment_ids: [] });
    expect(String(sentPost()?.[1].content)).not.toMatch(/attachment:\/\//);
  });

  it('a non-image pasted into the body goes to the tray, not the body; the comment is sent with it and no link in the text', async () => {
    upload.mockResolvedValue(blob('p2', 'acc-paste.txt'));
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText(/^comment\.placeholder/) as HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };
    act(() => box.editor.commands.insertContent('acc 看文件'));
    pasteFiles(box, [new File(['x'], 'acc-paste.txt', { type: 'text/plain' })]);
    await waitFor(() => expect(document.querySelector('[data-attachment-chip="acc-paste.txt"]')).toBeTruthy());
    expect(document.querySelector('[data-file-card]')).toBeNull();
    await waitFor(() => expect((screen.getByRole('button', { name: 'comment.send' }) as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    await waitFor(() => expect(sentPost()).toBeTruthy());
    expect(sentPost()?.[1]).toMatchObject({ attachment_ids: ['p2'], inline_attachment_ids: [] });
    expect(String(sentPost()?.[1].content)).not.toMatch(/attachment:\/\//);
  });

  it('after a refresh with AB typed, a picked file then a dropped one sit in the tray in that order, and the body stays AB', async () => {
    commentDrafts.setContent(KEY, 'AB');
    resetCommentDraftsForTest();
    upload.mockResolvedValueOnce(blob('f1', 'acc-first.txt')).mockResolvedValueOnce(blob('f2', 'acc-second.txt'));
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText(/^comment\.placeholder/) as HTMLElement & { editor: { getJSON: () => unknown } };
    expect(JSON.stringify(box.editor.getJSON())).toContain('AB');

    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File(['x'], 'acc-first.txt', { type: 'text/plain' })] },
    });
    await waitFor(() => expect(document.querySelector('[data-attachment-chip="acc-first.txt"]')).toBeTruthy());
    const zone = document.querySelector(`[data-comment-draft="${KEY}"]`) as HTMLElement;
    fireEvent.drop(zone, { dataTransfer: { types: ['Files'], files: [new File(['y'], 'acc-second.txt', { type: 'text/plain' })] } });
    await waitFor(() => expect(document.querySelector('[data-attachment-chip="acc-second.txt"]')).toBeTruthy());

    const names = () => [...document.querySelectorAll('[data-attachment-chip]')].map((el) => el.getAttribute('data-attachment-chip'));
    await waitFor(() => expect(names()).toEqual(['acc-first.txt', 'acc-second.txt']));
    expect(JSON.stringify(box.editor.getJSON())).not.toContain('attachment://');
    expect(commentDrafts.get(KEY).content).toBe('AB');
  });

  it('a reply box: a file dropped on its outer ring goes to the reply tray, the body stays AB, and the reply goes out as a plain attachment', async () => {
    upload.mockResolvedValue(blob('r1', 'acc-reply-ring.txt'));
    render(<CommentComposer issue={ISSUE} runs={[]} parentId="c1" />);
    const box = screen.getByLabelText(/^comment\.replyPlaceholder/) as HTMLElement & { editor: { getJSON: () => unknown; commands: { insertContent: (t: string) => void } } };
    act(() => box.editor.commands.insertContent('AB'));
    const zone = document.querySelector('[data-comment-draft]') as HTMLElement;
    fireEvent.drop(zone, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'acc-reply-ring.txt', { type: 'text/plain' })] } });
    await waitFor(() => expect(document.querySelector('[data-attachment-chip="acc-reply-ring.txt"]')).toBeTruthy());
    expect(document.querySelector('[data-file-card]')).toBeNull();
    expect(JSON.stringify(box.editor.getJSON())).not.toContain('attachment://');
    await waitFor(() => expect((screen.getByRole('button', { name: 'comment.send' }) as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    await waitFor(() => expect(sentPost()).toBeTruthy());
    expect(sentPost()?.[1]).toMatchObject({ parent_id: 'c1', attachment_ids: ['r1'], inline_attachment_ids: [] });
    expect(String(sentPost()?.[1].content)).toContain('AB');
    expect(String(sentPost()?.[1].content)).not.toMatch(/attachment:\/\//);
  });
});

// 对话输入框：附件还在传时回车也发不出去；传完待发条上有「移除 <文件>」，回车照常发
describe('chat composer while a file uploads (acc)', () => {
  const chatProps = (over: Partial<ComponentProps<typeof ChatComposer>> = {}) => ({
    spaceId: 's1',
    value: 'acc 带大文件',
    onChange: vi.fn(),
    attachments: [] as UploadedBlob[],
    onAttachments: vi.fn(),
    name: 'Eve',
    employees: [],
    onPickEmployee: () => {},
    disabled: false,
    running: false,
    sending: false,
    error: null,
    projects: [],
    projectId: null,
    onProject: () => {},
    onSend: vi.fn(),
    onStop: () => {},
    ...over,
  });

  it('Enter does not send while the file is uploading; after it lands the removable chip shows and Enter sends', async () => {
    let finish: (b: UploadedBlob) => void = () => {};
    upload.mockReturnValue(new Promise<UploadedBlob>((r) => (finish = r)));
    const onSend = vi.fn();
    const props = chatProps({ onSend });
    const view = render(<ChatComposer {...props} />);
    const input = screen.getByRole('textbox', { name: 'input.label' });
    fireEvent.paste(input, { clipboardData: { files: [new File(['x'], 'acc-big.bin', { type: 'application/octet-stream' })], getData: () => '' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'input.send' }) as HTMLButtonElement).disabled).toBe(true));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();

    await act(async () => finish(blob('big', 'acc-big.bin')));
    expect(props.onAttachments).toHaveBeenCalledWith([blob('big', 'acc-big.bin')]);
    view.rerender(<ChatComposer {...props} attachments={[blob('big', 'acc-big.bin')]} />);
    expect(screen.getByRole('button', { name: 'input.removeAttachment|acc-big.bin' })).toBeTruthy();
    await waitFor(() => expect((screen.getByRole('button', { name: 'input.send' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
  });
});

// 新建任务弹窗的描述：图片拖进编辑器，嵌进描述、不进附件小条，创建时按 inline_attachment_ids 提交
describe('new issue description drop (acc)', () => {
  it('a picture dropped into the description editor is embedded in the description, not in the tray, and creates with it inline', async () => {
    // jsdom 没有布局，编辑器聚焦时量光标用
    const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
    for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
      proto.getClientRects ??= () => [];
      proto.getBoundingClientRect ??= () => rect;
    }
    upload.mockResolvedValue(blob('d1', 'acc-new.png'));
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'T' } });
    const ed = (await screen.findByLabelText('create.descriptionPlaceholder')) as HTMLElement & { editor: { getJSON: () => unknown } };
    // 投放位置要 posAtCoords 定光标，jsdom 没有布局：给一个落在正文开头的位置
    (ed.editor as unknown as { view: { posAtCoords: () => unknown } }).view.posAtCoords = () => ({ pos: 1, inside: -1 });
    fireEvent.drop(ed, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'acc-new.png', { type: 'image/png' })], getData: () => '' } });
    await waitFor(() => expect(JSON.stringify(ed.editor.getJSON())).toContain('attachment://d1'));
    expect(document.querySelector('[data-attachment-chip="acc-new.png"]')).toBeNull();

    const submit = () => screen.getByRole('button', { name: 'create.submit' }) as HTMLButtonElement;
    await waitFor(() => expect(submit().disabled).toBe(false));
    fireEvent.click(submit());
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/team/v1/spaces/s1/issues',
        expect.objectContaining({ description: '![acc-new.png](attachment://d1)', attachment_ids: [], inline_attachment_ids: ['d1'] }),
      ),
    );
  });
});
