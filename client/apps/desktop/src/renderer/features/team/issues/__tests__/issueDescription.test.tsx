// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { api, me } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn(), upload: vi.fn(), openBlob: vi.fn(), readBlob: vi.fn() },
  me: { current: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' } as Record<string, string> },
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: api }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('../../comments/AnnotatableDescription', () => ({
  AnnotatableDescription: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ me: me.current, actorName: () => 'Alice' }),
}));

import { TeamApiError } from '../../api';
// 描述编辑器是懒加载的，先载好免得第一条用例等它
import '../../comments/CommentEditor';
import { canDeleteAttachment, AttachmentCards, PreviewSequenceProvider } from '../attachments';
import { IssueDescription } from '../detail/IssueDescription';
import { collectIssuePreviewSequence } from '../markdownMedia';
import { revisionConflictRows, saveTextField } from '../detail/RevisionConflict';
import type { TeamAttachment, TeamIssue, TeamMember } from '../types';

const ISSUE = { id: 'i1', identifier: 'T-1', space_id: 's1', title: 'T', description: 'first', revision: 3, attachments: [], reactions: [] } as unknown as TeamIssue;
const conflictError = () => new TeamApiError('x', 'team_issue_revision_conflict', 409);

function att(over: Partial<TeamAttachment> = {}): TeamAttachment {
  return {
    id: 'a1', blob_id: 'b1', issue_id: 'i1', comment_id: null, filename: 'spec.pdf', content_type: 'application/pdf',
    size_bytes: 2048, uploader_type: 'member', uploader_id: 'u1', created_at: '2026-10-27T00:00:00Z', ...over,
  };
}

/** 往描述编辑器（Tiptap）末尾打字 */
async function typeDescription(text: string) {
  const el = (await screen.findByLabelText('create.descriptionPlaceholder')) as HTMLElement & {
    editor: { commands: { insertContent: (t: string) => void; focus: (at: string) => void } };
  };
  act(() => {
    el.editor.commands.focus('end');
    el.editor.commands.insertContent(text);
  });
}

// 编辑器自动聚焦会量光标位置，jsdom 没有布局
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects = () => [];
  proto.getBoundingClientRect = () => rect;
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  me.current = { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' };
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
});
afterEach(cleanup);

it('keeps a linked PNG in the attachment area and opens its image preview by metadata', async () => {
  const png = att({ filename: 'shot.png', content_type: 'image/png' });
  const issue = { ...ISSUE, description: '[Screenshot](attachment://b1)', attachments: [png] };
  api.readBlob.mockResolvedValue(new Uint8Array([1, 2, 3]));
  const { container } = render(
    <PreviewSequenceProvider items={collectIssuePreviewSequence({ content: issue.description, attachments: issue.attachments }, [], [])}>
      <IssueDescription issue={issue} onIssue={vi.fn()} onReload={vi.fn()} onError={vi.fn()} />
    </PreviewSequenceProvider>,
  );
  const link = await screen.findByRole('button', { name: 'Screenshot' });
  expect(container.querySelector('[data-description-image]')).toBeNull();
  expect(await screen.findByText('shot.png')).toBeTruthy();
  fireEvent.click(link);
  await waitFor(() => expect(api.readBlob).toHaveBeenCalledWith('b1', expect.any(AbortSignal)));
  expect(document.querySelector('[data-preview-fallback]')).toBeNull();
});

it('loads authorized metadata for a link outside the task attachment list', async () => {
  const png = att({ filename: 'shot.png', content_type: 'image/png' });
  api.get.mockResolvedValue(png);
  api.readBlob.mockResolvedValue(new Uint8Array([1, 2, 3]));
  render(<IssueDescription issue={{ ...ISSUE, description: '[Screenshot](attachment://b1)' }}
    onIssue={vi.fn()} onReload={vi.fn()} onError={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Screenshot' }));
  await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/blobs/b1/metadata', expect.any(AbortSignal)));
  await waitFor(() => expect(api.readBlob).toHaveBeenCalledWith('b1', expect.any(AbortSignal)));
  expect(document.querySelector('[data-preview-fallback]')).toBeNull();
});

describe('saveTextField', () => {
  it('saves with the latest revision, and retries once when only other fields moved the revision', async () => {
    api.patch.mockRejectedValueOnce(conflictError()).mockResolvedValueOnce({ ...ISSUE, description: 'mine', revision: 5 });
    api.get.mockResolvedValueOnce({ ...ISSUE, status: 'in_progress', revision: 4 });
    const r = await saveTextField(ISSUE, 'description', 'mine', 'first');
    expect(r).toEqual({ issue: expect.objectContaining({ description: 'mine', revision: 5 }), conflict: false });
    expect(api.patch.mock.calls.map((c) => c[1])).toEqual([
      { description: 'mine', expected_revision: 3 },
      { description: 'mine', expected_revision: 4 },
    ]);
  });

  it('reports a conflict without saving when someone else changed this field', async () => {
    api.patch.mockRejectedValueOnce(conflictError());
    api.get.mockResolvedValueOnce({ ...ISSUE, title: 'theirs', revision: 4 });
    const r = await saveTextField(ISSUE, 'title', 'mine', 'T');
    expect(r).toEqual({ issue: expect.objectContaining({ title: 'theirs' }), conflict: true });
    expect(api.patch).toHaveBeenCalledTimes(1);
    // 已经知道别人改过：不发请求
    expect((await saveTextField({ ...ISSUE, title: 'theirs' }, 'title', 'mine', 'T')).conflict).toBe(true);
    expect(api.patch).toHaveBeenCalledTimes(1);
  });

  it('pairs removed and added lines side by side', () => {
    expect(revisionConflictRows('a\nb\nc', 'a\nB\nc\nd')).toEqual([
      { server: { text: 'a', changed: false }, local: { text: 'a', changed: false } },
      { server: { text: 'b', changed: true }, local: { text: 'B', changed: true } },
      { server: { text: 'c', changed: false }, local: { text: 'c', changed: false } },
      { server: undefined, local: { text: 'd', changed: true } },
    ]);
  });
});

describe('IssueDescription', () => {
  const props = () => ({ onIssue: vi.fn(), onReload: vi.fn(), onError: vi.fn() });

  it('autosaves 1.5s after the last keystroke and keeps editing open', async () => {
    api.patch.mockResolvedValue({ ...ISSUE, description: 'first more', revision: 4 });
    const p = props();
    render(<IssueDescription issue={ISSUE} {...p} />);
    await typeDescription(' more');
    expect(api.patch).not.toHaveBeenCalled();
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1', { description: 'first more', expected_revision: 3 });
    expect(p.onIssue).toHaveBeenCalledWith(expect.objectContaining({ revision: 4 }));
    expect(screen.getByLabelText('create.descriptionPlaceholder')).toBeTruthy();
    // 没有「编辑」「完成」按钮：描述一直是编辑器
    expect(screen.queryByRole('button', { name: 'detail.editDescription' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'detail.doneEditing' })).toBeNull();
  });

  it('shows the description as an editor right away, with no click needed', async () => {
    render(<IssueDescription issue={ISSUE} {...props()} />);
    const el = (await screen.findByLabelText('create.descriptionPlaceholder')) as HTMLElement & { editor: { getText: () => string } };
    expect(el.getAttribute('contenteditable')).toBe('true');
    expect(el.editor.getText()).toBe('first');
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('replaces the editor with what someone else wrote when there is nothing unsaved', async () => {
    const p = props();
    const { rerender } = render(<IssueDescription issue={ISSUE} {...p} />);
    await screen.findByLabelText('create.descriptionPlaceholder');
    rerender(<IssueDescription issue={{ ...ISSUE, description: '员工改过了', revision: 4 }} {...p} />);
    await waitFor(() => {
      const el = screen.getByLabelText('create.descriptionPlaceholder') as HTMLElement & { editor: { getText: () => string } };
      expect(el.editor.getText()).toBe('员工改过了');
    });
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('saves what is pending when the page goes away', async () => {
    api.patch.mockResolvedValue({ ...ISSUE, description: 'first!', revision: 4 });
    const { unmount } = render(<IssueDescription issue={ISSUE} {...props()} />);
    await typeDescription('!');
    unmount();
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1', { description: 'first!', expected_revision: 3 }));
  });

  it('keeps the local version on conflict and resubmits it with the latest revision on "keep mine"', async () => {
    const p = props();
    const { rerender } = render(<IssueDescription issue={ISSUE} {...p} />);
    await typeDescription(' mine');
    // 别人这期间把描述改了（实时推来的新版本）
    const theirs = { ...ISSUE, description: 'theirs', revision: 4 };
    rerender(<IssueDescription issue={theirs} {...p} />);
    // 停笔后自动保存：发现服务端版本变了，出对比
    const compare = await screen.findByRole('alert', undefined, { timeout: 3000 });
    expect(compare.textContent).toContain('theirs');
    expect(compare.textContent).toContain('first mine');
    expect(api.patch).not.toHaveBeenCalled();
    expect(screen.getByLabelText('create.descriptionPlaceholder')).toBeTruthy();

    api.patch.mockResolvedValue({ ...theirs, description: 'first mine', revision: 5 });
    fireEvent.click(screen.getByRole('button', { name: 'revision.keepLocal' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1', { description: 'first mine', expected_revision: 4 }),
    );
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('drops the local version on "use latest"', async () => {
    const p = props();
    const { rerender } = render(<IssueDescription issue={ISSUE} {...p} />);
    await typeDescription(' mine');
    rerender(<IssueDescription issue={{ ...ISSUE, description: 'theirs', revision: 4 }} {...p} />);
    fireEvent.click(await screen.findByRole('button', { name: 'revision.useServer' }, { timeout: 3000 }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    await waitFor(() => {
      const el = screen.getByLabelText('create.descriptionPlaceholder') as HTMLElement & { editor: { getText: () => string } };
      expect(el.editor.getText()).toBe('theirs');
    });
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('reacts to the issue itself and toggles its own reaction off', async () => {
    api.post.mockResolvedValue({});
    api.del.mockResolvedValue({});
    const p = props();
    const issue = { ...ISSUE, reactions: [{ id: 'x', target_type: 'issue', target_id: 'i1', actor_type: 'member', actor_id: 'u1', emoji: '👍', created_at: '' }] } as TeamIssue;
    render(<IssueDescription issue={issue} {...p} />);
    fireEvent.click(screen.getByRole('button', { name: /👍/ }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/issues/i1/reactions', { emoji: '👍' }));
    fireEvent.click(screen.getByRole('button', { name: 'detail.reactIssue' }));
    fireEvent.click(await screen.findByRole('button', { name: '🎉' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/reactions', { emoji: '🎉' }));
    expect(p.onReload).toHaveBeenCalled();
  });

  it('lists leftover attachments, the paperclip attaches the picked file to the issue (not the body), and one can be deleted', async () => {
    api.upload.mockResolvedValue({ id: 'b2', filename: 'b.txt', size_bytes: 1, content_type: 'text/plain' });
    api.patch.mockResolvedValue({ ...ISSUE, revision: 4 });
    api.del.mockResolvedValue({ deleted: true });
    const p = props();
    render(<IssueDescription issue={{ ...ISSUE, attachments: [att()] }} {...p} />);
    const editor = (await screen.findByLabelText('create.descriptionPlaceholder')) as HTMLElement & { editor: { getJSON: () => unknown } };
    expect(screen.getByText('spec.pdf')).toBeTruthy();
    const input = screen.getByLabelText('attachment.add', { selector: 'input' });
    fireEvent.change(input, { target: { files: [new File(['x'], 'b.txt', { type: 'text/plain' })] } });
    // 回形针选的文件直接挂成任务附件（非嵌入），列在描述下面的附件卡片里，正文不动
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1', { attachment_ids: ['b2'] }));
    await waitFor(() => expect(p.onIssue).toHaveBeenCalledWith({ ...ISSUE, revision: 4 }));
    expect(api.patch).not.toHaveBeenCalledWith('/team/v1/issues/i1', { inline_attachment_ids: ['b2'] });
    expect(JSON.stringify(editor.editor.getJSON())).not.toContain('"fileCard"');
    fireEvent.click(screen.getByRole('button', { name: 'attachment.delete' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/attachments/a1'));
    expect(p.onReload).toHaveBeenCalled();
  });

  it('光标在描述里时，回形针加的文件也只挂成任务附件，列在描述下面，不嵌进正文', async () => {
    api.upload.mockResolvedValue({ id: 'b5', filename: 'c.txt', size_bytes: 1, content_type: 'text/plain' });
    api.patch.mockResolvedValue({ ...ISSUE, revision: 4 });
    const p = props();
    render(<IssueDescription issue={{ ...ISSUE, description: 'acc 描述', attachments: [] }} {...p} />);
    const editor = (await screen.findByLabelText('create.descriptionPlaceholder')) as HTMLElement & { editor: { getJSON: () => unknown; commands: { focus: (pos: string) => void } } };
    act(() => editor.editor.commands.focus('end'));
    fireEvent.change(screen.getByLabelText('attachment.add', { selector: 'input' }), { target: { files: [new File(['x'], 'c.txt', { type: 'text/plain' })] } });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1', { attachment_ids: ['b5'] }));
    expect(api.patch).not.toHaveBeenCalledWith('/team/v1/issues/i1', expect.objectContaining({ inline_attachment_ids: ['b5'] }));
    expect(JSON.stringify(editor.editor.getJSON())).not.toContain('"fileCard"');
    expect(JSON.stringify(editor.editor.getJSON())).not.toContain('attachment://b5');
  });

  it('a file dropped around the description is attached as a plain attachment; an image pasted into the editor is embedded and not listed twice', async () => {
    api.upload.mockResolvedValueOnce({ id: 'b3', filename: 'drop.png', size_bytes: 1, content_type: 'image/png' });
    api.upload.mockResolvedValueOnce({ id: 'b4', filename: 'paste.png', size_bytes: 1, content_type: 'image/png' });
    api.patch.mockImplementation(async (_url: string, body: Record<string, unknown>) =>
      body.description !== undefined
        ? { ...ISSUE, description: body.description, revision: 5 }
        : { ...ISSUE, revision: 4, attachments: [att({ id: 'a4', blob_id: 'b4', filename: 'paste.png', content_type: 'image/png', embedded: true })] },
    );
    const { rerender } = render(<IssueDescription issue={ISSUE} {...props()} />);
    const editor = (await screen.findByLabelText('create.descriptionPlaceholder')) as HTMLElement & {
      editor: { getJSON: () => { content: { content?: { type: string; attrs?: { src: string } }[] }[] } };
    };
    const zone = editor.closest('.mt-3.relative') as HTMLElement;
    const dataTransfer = { types: ['Files'], files: [new File(['x'], 'drop.png', { type: 'image/png' })] };
    fireEvent.dragEnter(zone, { dataTransfer });
    expect(zone.querySelector('[data-file-drop-overlay]')).toBeTruthy();
    fireEvent.drop(zone, { dataTransfer });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1', { attachment_ids: ['b3'] }));
    expect(JSON.stringify(editor.editor.getJSON())).not.toContain('attachment://b3');

    const paste = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
    paste.clipboardData = { files: [new File(['y'], 'paste.png', { type: 'image/png' })], types: ['Files'], getData: () => '' };
    act(() => {
      editor.dispatchEvent(paste);
    });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1', { inline_attachment_ids: ['b4'] }));
    // 图片就地进了正文，随后自动存成 ![名字](attachment://blob_id)
    await waitFor(() => expect(JSON.stringify(editor.editor.getJSON())).toContain('attachment://b4'));
    await waitFor(
      () => expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1', { description: expect.stringContaining('![paste.png](attachment://b4)'), expected_revision: 3 }),
      { timeout: 3000 },
    );
    // 嵌进正文的图，下面的附件卡片行不列；把图从正文删掉后也不冒出来（附件记录留着，撤销能恢复）
    const embedded = att({ id: 'a4', blob_id: 'b4', filename: 'paste.png', embedded: true });
    rerender(<IssueDescription issue={{ ...ISSUE, revision: 5, description: 'first![paste.png](attachment://b4)', attachments: [embedded] }} {...props()} />);
    expect(screen.queryByText('paste.png', { selector: 'span.truncate' })).toBeNull();
    rerender(<IssueDescription issue={{ ...ISSUE, revision: 6, description: 'first', attachments: [embedded] }} {...props()} />);
    expect(screen.queryByText('paste.png', { selector: 'span.truncate' })).toBeNull();
    expect(api.del).not.toHaveBeenCalled();
    // 员工传的 / 旧数据里非嵌入的附件，正文没引用也照列
    rerender(<IssueDescription issue={{ ...ISSUE, revision: 6, description: 'first', attachments: [embedded, att({ id: 'a5', blob_id: 'b5', filename: 'clip.pdf' })] }} {...props()} />);
    expect(screen.getByText('clip.pdf')).toBeTruthy();
  });
});

describe('attachment delete permission (Multica DeleteAttachment)', () => {
  const member = (role: string, user_id = 'u2') => ({ user_id, role, username: 'x', display_name: 'X' }) as TeamMember;
  it('lets the uploader and owner / admin delete, nobody else', () => {
    expect(canDeleteAttachment(att(), member('member', 'u1'))).toBe(true);
    expect(canDeleteAttachment(att(), member('member'))).toBe(false);
    expect(canDeleteAttachment(att(), member('admin'))).toBe(true);
    expect(canDeleteAttachment(att(), member('owner'))).toBe(true);
    expect(canDeleteAttachment(att({ uploader_type: 'employee', uploader_id: 'u1' }), member('member', 'u1'))).toBe(false);
    expect(canDeleteAttachment(att(), undefined)).toBe(false);
  });

  it('shows no delete button without permission', () => {
    render(<AttachmentCards attachments={[att()]} canDelete={() => false} onDelete={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'attachment.delete' })).toBeNull();
  });
});
