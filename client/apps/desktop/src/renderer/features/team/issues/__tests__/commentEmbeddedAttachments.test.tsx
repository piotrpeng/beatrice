// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, del, patch, toastError } = vi.hoisted(() => ({ post: vi.fn(), del: vi.fn(), patch: vi.fn(), toastError: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, del, get: vi.fn().mockResolvedValue([]), put: vi.fn(), patch } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('@/lib/toast', () => ({ toast: { error: toastError, success: vi.fn() } }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../catalog', async (orig) => ({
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
    actorName: (t: string, id: string) => (({ 'member:u1': 'Alice' }) as Record<string, string>)[`${t}:${id}`] ?? '',
  }),
}));

import { Timeline } from '../detail/Timeline';
import { resetThreadFoldForTest } from '../detail/threadFold';
import { toCommentEntry, upsertComment } from '../detail/timelineEdits';
import type { TeamComment, TeamIssue, TimelineEntry } from '../types';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

function raw(over: Partial<TeamComment>): TeamComment {
  return {
    id: 'c1',
    issue_id: 'i1',
    space_id: 's1',
    author_type: 'member',
    author_id: 'u1',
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
}
const entry = (over: Partial<TeamComment>) => toCommentEntry(raw(over));

beforeEach(() => {
  localStorage.clear();
  resetThreadFoldForTest();
  post.mockReset();
  del.mockReset();
  patch.mockReset();
  toastError.mockReset();
});
afterEach(cleanup);

function Harness({ initial }: { initial: TimelineEntry[] }) {
  const [entries, setEntries] = useState(initial);
  return (
    <Timeline issue={ISSUE} entries={entries} runs={[]} supplements={{}} onChanged={() => {}} onComment={(c) => setEntries((p) => upsertComment(p, c))} onUpdate={setEntries} />
  );
}

const img = (over: Record<string, unknown> = {}) => ({
  id: 'a1', blob_id: 'b1', issue_id: 'i1', comment_id: 'c1', filename: 'acc-cmt.png', content_type: 'image/png', size_bytes: 1,
  uploader_type: 'member', uploader_id: 'u1', created_at: '2026-10-24T10:00:00Z', embedded: true, ...over,
});

describe('comment attachments under the comment body', () => {
  it('a pasted image in a comment is not listed under it, and a plain attachment still is', () => {
    const plain = img({ id: 'a2', blob_id: 'b2', filename: 'plain.txt', content_type: 'text/plain', embedded: false });
    render(<Harness initial={[entry({ id: 'c1', content: '![acc-cmt.png](attachment://b1)', attachments: [img(), plain] as never })]} />);
    expect(screen.queryByText('acc-cmt.png', { selector: 'span.truncate' })).toBeNull();
    expect(screen.getByText('plain.txt')).toBeTruthy();
  });

  it('editing the comment to remove the image and saving keeps it out of the list below', async () => {
    const embedded = img();
    patch.mockResolvedValue(raw({ id: 'c1', content: 'acc 评论配图', revision: 2, attachments: [embedded] as never }));
    render(<Harness initial={[entry({ id: 'c1', content: 'acc 评论配图', attachments: [embedded] as never })]} />);
    fireEvent.contextMenu(document.querySelector('[data-comment-id="c1"]')!, { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByText('action.edit'));
    const ed = (await screen.findByLabelText('action.edit')) as HTMLElement & { editor: { commands: { clearContent: (x?: boolean) => void; insertContent: (t: string) => void } } };
    act(() => {
      ed.editor.commands.clearContent(true);
      ed.editor.commands.insertContent('acc 评论配图');
    });
    fireEvent.click(screen.getByRole('button', { name: 'action.save' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/comments/c1', expect.objectContaining({ content: 'acc 评论配图', expected_revision: 1 })));
    await waitFor(() => expect(document.querySelector('[data-comment-id="c1"]')?.textContent).toContain('acc 评论配图'));
    expect(screen.queryByText('acc-cmt.png', { selector: 'span.truncate' })).toBeNull();
  });
});
