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
import { CreateIssueDialog } from '../CreateIssueDialog';
import { CommentFocusContext, useCommentLanding, type CommentFocus } from '../detail/commentFocus';
import { SourceContextBadge } from '../detail/SourceContext';
import { Timeline } from '../detail/Timeline';
import type { IssueSourceContext, SourceContextAttachment, SourceContextPreview, TeamComment, TeamIssue, TimelineEntry } from '../types';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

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

describe('comment menu and focus', () => {
  it('offers 「create sub-issue」 on ordinary comments only', async () => {
    const onCreateSubIssue = vi.fn();
    renderTimeline(
      [comment({ id: 'c1', thread_root_id: 'c1', content: 'plain' }), comment({ id: 'p1', thread_root_id: 'p1', type: 'progress_update', content: 'progress' })],
      { target: null, highlighted: null, onCreateSubIssue },
    );
    fireEvent.contextMenu(screen.getByText('progress'), { clientX: 5, clientY: 5 });
    await screen.findByRole('menuitem', { name: 'comment.resolve' });
    expect(screen.queryByRole('menuitem', { name: 'sourceContext.createAction' })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    fireEvent.contextMenu(screen.getByText('plain'), { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'sourceContext.createAction' }));
    expect(onCreateSubIssue).toHaveBeenCalledWith('c1');
  });

  it('unfolds the resolved thread and the long comment that hold the target, and marks it highlighted', () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    renderTimeline(
      [
        comment({ id: 'root', thread_root_id: 'root', content: 'q', resolved_at: '2026-10-24T11:00:00Z', conclusion_comment_id: 'r2' }),
        comment({ id: 'r1', thread_root_id: 'root', parent_id: 'root', content: long }),
        comment({ id: 'r2', thread_root_id: 'root', parent_id: 'root', content: 'answer' }),
      ],
      { target: 'r1', highlighted: 'r1' },
    );
    const el = document.querySelector('[data-comment-id="r1"]');
    expect(el?.getAttribute('data-highlighted')).toBe('true');
    // 长评论展开了全文，不是两行预览
    expect(el?.querySelector('[data-comment-preview]')).toBeNull();
    expect(el?.textContent).toContain('line 29');
  });

  it('useCommentLanding highlights the comment once it renders, then fades', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    try {
      let value: string | null = null;
      function Probe({ ready }: { ready: boolean }) {
        value = useCommentLanding('c9', ready);
        return <div data-comment-id="c9" />;
      }
      const { rerender } = render(<Probe ready={false} />);
      await act(async () => vi.advanceTimersByTime(100));
      expect(value).toBeNull();
      rerender(<Probe ready />);
      await act(async () => vi.advanceTimersByTime(50));
      expect(value).toBe('c9');
      await act(async () => vi.advanceTimersByTime(2600));
      expect(value).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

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

function Where() {
  const loc = useLocation();
  return <div data-testid="where">{loc.pathname + loc.search}</div>;
}

describe('SourceContextBadge', () => {
  it('flags the source as changed, marks what changed in the viewer, and jumps to the source comment', () => {
    render(
      <MemoryRouter initialEntries={['/team/s1/issues/child']}>
        <Routes>
          <Route
            path="/team/:spaceId/*"
            element={
              <>
                <SourceContextBadge
                  context={context({
                    display_state: 'changed',
                    comment_thread_state: 'changed',
                    change_reasons: ['issue_title', 'comment_thread'],
                    change_details: {
                      changed_comment_ids: ['c1'],
                      added_comments: [{ ...SNAP.comment_thread[0], id: 'c3', content: 'later', created_at: '3' }],
                      removed_comment_ids: [],
                      description_attachment_changes: [],
                    },
                  })}
                  parent={null}
                />
                <Where />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    expect(document.querySelector('[data-source-context-summary]')?.textContent).toContain('sourceContext.summaryChanged');
    fireEvent.click(screen.getByText('sourceContext.contextSnapshot'));
    expect(document.querySelector('[data-source-context-changes]')?.textContent).toContain('sourceContext.changeSubject.issue_title');
    expect(document.querySelector('[data-source-comment="c1"] [data-change-kind]')?.getAttribute('data-change-kind')).toBe('changed');
    expect(document.querySelector('[data-source-comment="c3"] [data-change-kind]')?.getAttribute('data-change-kind')).toBe('added');
    expect(document.querySelector('[data-source-comment="c2"]')?.textContent).toContain('sourceContext.authorRenamed|Al|Alice');
    fireEvent.click(screen.getByRole('button', { name: 'sourceContext.openCurrent' }));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/issues/i1?comment=c2');
  });

  it('lists only attachments that are not embedded in the text; embedded ones show in the text where they were put', () => {
    const att = (id: string, filename: string, embedded?: boolean): SourceContextAttachment => ({
      id, blob_id: `b-${id}`, owner_type: 'comment', owner_id: 'c2', filename, content_type: 'text/plain', size_bytes: 1, created_at: '', ...(embedded ? { embedded } : {}),
    });
    const snapshot = {
      ...SNAP,
      source_issue: { ...SNAP.source_issue, attachments: [att('a0', 'desc-pic.png', true), att('a1', 'desc-clip.txt')] },
      comment_thread: [SNAP.comment_thread[0], { ...SNAP.comment_thread[1], attachments: [att('a2', 'shot.png', true), att('a3', 'clip.txt')] }],
    };
    render(
      <MemoryRouter>
        <SourceContextBadge context={context({ snapshot })} parent={null} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('sourceContext.contextSnapshot'));
    const listed = [...document.querySelectorAll('[data-source-context-content] [data-attachment-id]')].map((el) => el.getAttribute('data-attachment-id'));
    expect(listed.sort()).toEqual(['a1', 'a3']);
  });

  it('offers no jump when the source comment is gone', () => {
    render(
      <MemoryRouter>
        <SourceContextBadge
          context={context({ anchor_comment_state: 'deleted', can_open_current_source: false, current_source: null, display_state: 'deleted', source_issue_state: 'deleted' })}
          parent={null}
        />
      </MemoryRouter>,
    );
    expect(document.querySelector('[data-source-context-summary]')?.textContent).toContain('sourceContext.issueDeleted');
    fireEvent.click(screen.getByText('sourceContext.contextSnapshot'));
    expect(screen.queryByRole('button', { name: 'sourceContext.openCurrent' })).toBeNull();
  });
});

describe('CreateIssueDialog from a comment', () => {
  const preview: SourceContextPreview = { ...SNAP, capture_token: 'sha256:tok:i1' };
  const open = () =>
    render(
      <MemoryRouter>
        <CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} anchorCommentId="c2" defaults={{ parent_id: 'i1' }} />
      </MemoryRouter>,
    );

  it('starts with the employee, shows the preview, and posts the sub-issue with the capture token', async () => {
    get.mockImplementation((path: string) => Promise.resolve(path.includes('sub-issue-preview') ? preview : { issues: [], total: 0 }));
    post.mockResolvedValue({ run_id: 'r1' });
    open();
    expect(screen.getByText('quick.title')).toBeTruthy();
    await screen.findByText('sourceContext.previewSummary|ACM-1|2');
    expect(get).toHaveBeenCalledWith('/team/v1/comments/c2/sub-issue-preview');
    const editor = (await screen.findByLabelText('quick.placeholder')) as HTMLElement & {
      editor: { commands: { insertContent: (t: string) => void } };
    };
    act(() => {
      editor.editor.commands.insertContent('split it');
    });
    fireEvent.click(screen.getByRole('button', { name: 'quick.submit' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    const [path, body] = post.mock.calls[0];
    expect(path).toBe('/team/v1/comments/c2/sub-issues');
    expect(body).toMatchObject({ mode: 'agent', capture_token: 'sha256:tok:i1', quick_create: { employee_id: 'e1', prompt: 'split it' } });
  });

  it('manual mode posts the issue; a changed source refetches the preview and says so', async () => {
    get.mockImplementation((path: string) => Promise.resolve(path.includes('sub-issue-preview') ? preview : { issues: [], total: 0 }));
    post.mockRejectedValueOnce(new TeamApiError('changed', 'source_context_changed', 409));
    open();
    fireEvent.click(screen.getByText('quick.toManual'));
    await screen.findByText('sourceContext.previewSummary|ACM-1|2');
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Child' } });
    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    await screen.findByText('sourceContext.errorSourceChanged');
    const [path, body] = post.mock.calls[0];
    expect(path).toBe('/team/v1/comments/c2/sub-issues');
    expect(body).toMatchObject({ mode: 'manual', capture_token: 'sha256:tok:i1', issue: { title: 'Child' } });
    expect(get.mock.calls.filter(([p]) => p.includes('sub-issue-preview'))).toHaveLength(2);
  });
});
