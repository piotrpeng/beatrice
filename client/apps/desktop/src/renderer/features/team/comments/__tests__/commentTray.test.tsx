// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, upload } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), upload: vi.fn() }));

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

import { CommentComposer } from '../../issues/detail/CommentComposer';
import type { UploadedBlob } from '../../issues/attachments';
import type { TeamIssue } from '../../issues/types';
import { commentDrafts, draftKeys, resetCommentDraftsForTest } from '../drafts';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;
const KEY = draftKeys.new('s1', 'i1');

type Box = HTMLElement & {
  editor: { getJSON: () => unknown; commands: { insertContent: (t: string) => void; focus: (at?: string) => void; setTextSelection: (n: number) => void } };
};

const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects = () => [];
  proto.getBoundingClientRect = () => rect;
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
});
afterEach(cleanup);

const pick = (...files: File[]) => fireEvent.change(screen.getByLabelText('attachment.add', { selector: 'input' }), { target: { files } });
const doc = (box: Box) => JSON.stringify(box.editor.getJSON());
const paste = (box: Box, files: File[]) => {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  event.clipboardData = { files, getData: () => '', types: ['Files'] };
  box.dispatchEvent(event);
};
const blob = (id: string, filename: string, content_type: string): UploadedBlob => ({ id, filename, size_bytes: 3, content_type });

describe('comment box: files go to the tray next to the paperclip, pasted images stay in the body', () => {
  it('paperclip: a txt and a png both become chips in the tray, the body is untouched, and they are sent as plain attachments', async () => {
    upload.mockImplementation(async (_space: string, { filename }: { filename: string }) =>
      filename === 'notes.txt' ? blob('f1', 'notes.txt', 'text/plain') : blob('g1', 'shot.png', 'image/png'),
    );
    post.mockImplementation(async (url: string) => {
      if (url.endsWith('/trigger-preview')) return { employees: [], blocked: [] };
      return { id: 'c1', trigger_outcomes: [] };
    });
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText(/^comment\.placeholder/) as Box;
    act(() => box.editor.commands.insertContent('hello'));
    pick(new File(['x'], 'notes.txt', { type: 'text/plain' }), new File(['x'], 'shot.png', { type: 'image/png' }));
    // 上传是异步链：机器忙时一秒不一定够
    await waitFor(() => expect(document.querySelectorAll('[data-attachment-chip]')).toHaveLength(2), { timeout: 3000 });
    await waitFor(() => expect(screen.queryByLabelText(/^upload\.uploadingLabel/)).toBeNull(), { timeout: 3000 });
    expect(doc(box)).not.toContain('attachment://');
    expect(doc(box)).not.toContain('fileCard');
    expect(commentDrafts.get(KEY).attachments.map((a) => [a.id, Boolean(a.embedded)]).sort()).toEqual([
      ['f1', false],
      ['g1', false],
    ]);
    fireEvent.click(await screen.findByRole('button', { name: 'comment.send' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/team/v1/issues/i1/comments',
        expect.objectContaining({ attachment_ids: expect.arrayContaining(['f1', 'g1']), inline_attachment_ids: [] }),
      ),
      { timeout: 3000 },
    );
  });

  it('pasting into the body: the image is embedded at the caret, the pdf goes to the tray; removing the chip drops it', async () => {
    upload.mockImplementation(async (_space: string, { filename }: { filename: string }) =>
      filename === 'spec.pdf' ? blob('p1', 'spec.pdf', 'application/pdf') : blob('i1', 'pic.png', 'image/png'),
    );
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText(/^comment\.placeholder/) as Box;
    act(() => paste(box, [new File(['x'], 'pic.png', { type: 'image/png' }), new File(['y'], 'spec.pdf', { type: 'application/pdf' })]));
    await waitFor(() => expect(doc(box)).toContain('attachment://i1'));
    await waitFor(() => expect(document.querySelector('[data-attachment-chip="spec.pdf"]')).not.toBeNull());
    expect(doc(box)).not.toContain('p1');
    expect(document.querySelector('[data-attachment-chip="pic.png"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'upload.remove spec.pdf' }));
    await waitFor(() => expect(document.querySelector('[data-attachment-chip]')).toBeNull());
    expect(commentDrafts.get(KEY).attachments.map((a) => a.id)).toEqual(['i1']);
  });
});
