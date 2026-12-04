// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, del: vi.fn(), patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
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
    employees: [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true }],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: (_t: string, id: string) => ({ u1: 'Alice', e1: 'Eve' })[id] ?? '',
  }),
}));

import { TeamApiError } from '../../api';
import { CommentFocusContext, type CommentFocus } from '../detail/commentFocus';
import { Timeline } from '../detail/Timeline';
import type { TeamComment, TeamIssue, TimelineEntry } from '../types';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as unknown as TeamIssue;

// 编辑器自动聚焦会量光标位置，jsdom 没有布局
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects = () => [];
  proto.getBoundingClientRect = () => rect;
}

function comment(over: Partial<TeamComment>): TimelineEntry {
  const base = {
    id: 'c',
    issue_id: 'i1',
    space_id: 's1',
    author_type: 'member',
    author_id: 'u1',
    content: 'hello',
    type: 'comment',
    parent_id: null,
    thread_root_id: 'c',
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

const renderTimeline = (entries: TimelineEntry[], focus: CommentFocus) =>
  render(
    <CommentFocusContext.Provider value={focus}>
      <Timeline issue={ISSUE} entries={entries} runs={[]} supplements={{}} onChanged={() => {}} />
    </CommentFocusContext.Provider>,
  );

beforeEach(() => {
  post.mockReset();
  get.mockReset();
  // 常驻的回复框会取快捷操作列表
  get.mockResolvedValue([]);
  localStorage.clear();
});
afterEach(cleanup);
import { SourceContextPreviewCard } from '../detail/SourceContext';
import type { IssueSourceContext, SourceContextAttachment, SourceContextPreview } from '../types';
const SNAP = {
  source_issue: { id: 'i1', identifier: 'ACM-1', number: 1, title: 'Source', description: 'background', created_at: '', attachments: [] },
  comment_thread: [
    { id: 'c1', parent_id: null, type: 'comment', content: 'root', author: { type: 'member', id: 'u1', name: 'Al' }, created_at: '1', attachments: [] },
    { id: 'c2', parent_id: 'c1', type: 'comment', content: 'anchor', author: { type: 'member', id: 'u1', name: 'Al' }, created_at: '2', attachments: [] },
  ],
  anchor_comment_id: 'c2',
} as IssueSourceContext['snapshot'];

function context(over: Partial<IssueSourceContext>): IssueSourceContext {
  return {
    id: 'sc',
    captured_at: '2026-10-24T10:00:00Z',
    display_state: 'unchanged',
    source_issue_state: 'unchanged',
    comment_thread_state: 'unchanged',
    anchor_comment_state: 'available',
    can_open_current_source: true,
    change_reasons: [],
    change_details: { changed_comment_ids: [], added_comments: [], removed_comment_ids: [], description_attachment_changes: [] },
    snapshot: SNAP,
    current_source: { issue_id: 'i1', anchor_comment_id: 'c2', identifier: 'ACM-1' },
    source_author_state: [{ type: 'member', id: 'u1', captured_name: 'Al', current_name: 'Alice', state: 'renamed' }],
    ...over,
  };
}


describe('source preview card in the new issue dialog', () => {
  it('an image embedded in a comment shows in the text and is not listed again as a card; a picked file is still listed', () => {
    const att = (id: string, filename: string, content_type: string, embedded?: boolean): SourceContextAttachment => ({
      id, blob_id: `b-${id}`, owner_type: 'comment', owner_id: 'c2', filename, content_type, size_bytes: 1, created_at: '', ...(embedded ? { embedded } : {}),
    });
    const preview = {
      ...SNAP,
      capture_token: 'sha256:tok:i1',
      source_issue: { ...SNAP.source_issue, attachments: [] },
      comment_thread: [
        SNAP.comment_thread[0],
        { ...SNAP.comment_thread[1], content: 'acc 带图 ![acc-ctx.png](attachment://b-a2)', attachments: [att('a2', 'acc-ctx.png', 'image/png', true), att('a3', 'acc-ctx-clip.txt', 'text/plain')] },
      ],
    } as unknown as SourceContextPreview;
    render(<SourceContextPreviewCard preview={preview} loading={false} error={null} onRetry={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /sourceContext\.previewSummary/ }));
    const body = document.querySelector('[data-source-context-preview]') as HTMLElement;
    const listed = [...body.querySelectorAll('[data-attachment-id]')].map((el) => el.getAttribute('data-attachment-id'));
    expect(listed).toEqual(['a3']);
    expect(body.textContent).toContain('acc-ctx-clip.txt');
  });
});
