// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));

vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, del: vi.fn(), patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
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
    members: [{ user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' }],
    employees: [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true }],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: () => 'Alice',
  }),
}));

import { Timeline } from '../detail/Timeline';
import { DeferredTimelineReply } from '../detail/DeferredTimelineReply';
import { timelineMatches } from '../detail/IssueFind';
import { CommentFocusContext } from '../detail/commentFocus';
import { jumpToTimelineComment, registerTimelineNav } from '../detail/timelineNav';
import type { TimelineCommentMatch } from '../../query/issueDetail';
import type { TeamComment, TeamIssue, TeamRun, TimelineEntry } from '../types';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

function comment(id: string): TimelineEntry {
  const base: TeamComment = {
    id, issue_id: 'i1', space_id: 's1', author_type: 'member', author_id: 'u1', content: `body ${id}`, type: 'comment',
    parent_id: null, thread_root_id: id, resolved_at: null, resolved_by_type: null, resolved_by_id: null, conclusion_comment_id: null,
    source_run_id: null, revision: 1, deleted_at: null, created_at: '2026-10-24T10:00:00Z', updated_at: '2026-10-24T10:00:00Z',
    reactions: [], attachments: [], quick_action_id: null,
  } as TeamComment;
  return { ...base, type: 'comment', comment_type: 'comment' } as TimelineEntry;
}

const entries = [comment('a'), comment('b'), comment('c')];
const props = { issue: ISSUE, entries, runs: [], supplements: {}, onChanged: () => {} };

beforeEach(() => {
  post.mockReset().mockResolvedValue({});
  get.mockReset().mockResolvedValue([]);
});
afterEach(cleanup);

describe('Timeline render modes', () => {
  it('renders through Virtuoso (role=feed list, one item per thread) once the scroll container is known', () => {
    const scroller = document.createElement('div');
    render(<Timeline {...props} scroller={scroller} />);
    expect(document.querySelector('[data-virtuoso-stub]')).toBeTruthy();
    expect(document.querySelector('[role="feed"]')).toBeTruthy();
    expect([...document.querySelectorAll('[data-thread]')].map((e) => (e as HTMLElement).dataset.thread)).toEqual(['a', 'b', 'c']);
  });

  it('keeps the virtual list when locating a comment', () => {
    const scroller = document.createElement('div');
    render(
      <CommentFocusContext.Provider value={{ target: 'b', highlighted: null }}>
        <Timeline {...props} scroller={scroller} />
      </CommentFocusContext.Provider>,
    );
    expect(document.querySelector('[data-virtuoso-stub]')).toBeTruthy();
    expect(document.querySelector('[role="feed"]')).toBeTruthy();
    expect(document.querySelectorAll('[data-thread]')).toHaveLength(3);
  });

  it('shows a skeleton until the scroll container exists, and renders flat without one', () => {
    const { unmount } = render(<Timeline {...props} scroller={null} />);
    expect(document.querySelector('[data-thread]')).toBeNull();
    unmount();
    render(<Timeline {...props} />);
    expect(document.querySelectorAll('[data-thread]')).toHaveLength(3);
  });

  it('does not mount an offscreen reply body in a long thread until the reader lands on it', () => {
    vi.stubGlobal('IntersectionObserver', class {
      observe() {}
      disconnect() {}
    });
    try {
      const scroller = document.createElement('div');
      const root = comment('root');
      const replies = Array.from({ length: 18 }, (_, index): TimelineEntry => ({
        ...comment(`reply-${index}`) as TeamComment,
        type: 'comment',
        comment_type: 'comment',
        parent_id: 'root',
        thread_root_id: 'root',
      }));
      const view = (target: string | null) => (
        <CommentFocusContext.Provider value={{ target, highlighted: null }}>
          <Timeline {...props} entries={[root, ...replies]} scroller={scroller} />
        </CommentFocusContext.Provider>
      );
      const result = render(view(null));
      expect(document.querySelectorAll('[data-reply-anchor]')).toHaveLength(replies.length);
      expect(document.querySelector('[data-comment-content="reply-17"]')).toBeNull();
      result.rerender(view('reply-17'));
      expect(document.querySelector('[data-comment-content="reply-17"]')?.textContent).toBe('body reply-17');
      expect(document.querySelector('[data-comment-content="reply-0"]')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('defers a short list of long replies and restores a measured height after remount', () => {
    vi.stubGlobal('IntersectionObserver', class {
      observe() {}
      disconnect() {}
    });
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, 500, this.dataset.replyAnchor === 'long-reply-11' ? 386 : 50);
    });
    try {
      const scroller = document.createElement('div');
      const root = comment('long-root');
      const replies = Array.from({ length: 12 }, (_, index): TimelineEntry => ({
        ...comment(`long-reply-${index}`) as TeamComment,
        type: 'comment',
        comment_type: 'comment',
        parent_id: 'long-root',
        thread_root_id: 'long-root',
        content: 'a'.repeat(2_000),
      }));
      const view = (target: string | null, entries = [root, ...replies]) => (
        <CommentFocusContext.Provider value={{ target, highlighted: null }}>
          <Timeline {...props} entries={entries} scroller={scroller} />
        </CommentFocusContext.Provider>
      );
      const first = render(view('long-reply-11'));
      expect(document.querySelectorAll('[data-reply-anchor] [data-comment-content]')).toHaveLength(1);
      first.unmount();

      const remounted = render(view(null));
      const placeholder = () => document.querySelector<HTMLElement>('[data-reply-anchor="long-reply-11"]')!;
      expect(placeholder().style.height).toBe('386px');
      expect(document.querySelectorAll('[data-reply-anchor] [data-comment-content]')).toHaveLength(0);
      const edited = { ...replies[11], revision: 2 } as TimelineEntry;
      remounted.rerender(view(null, [root, ...replies.slice(0, -1), edited]));
      expect(placeholder().style.height).toBe('240px');
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('keeps an open reply editor when new content first makes the thread virtual', () => {
    let observeVisibility: ((intersects: boolean) => void) | undefined;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) {
        observeVisibility = (intersects) => callback([{ isIntersecting: intersects }] as IntersectionObserverEntry[], this as unknown as IntersectionObserver);
      }
      observe() {}
      disconnect() {}
    });
    try {
      const scroller = document.createElement('div');
      const view = (virtualize: boolean) => (
        <DeferredTimelineReply id="live-editor" revision={1} targeted={false} scroller={scroller} virtualize={virtualize}>
          <div contentEditable suppressContentEditableWarning data-testid="reply-editor" />
        </DeferredTimelineReply>
      );
      const reply = render(view(false));
      const editor = screen.getByTestId('reply-editor');
      editor.textContent = 'draft reply';
      reply.rerender(view(true));
      act(() => observeVisibility?.(false));
      expect(screen.getByTestId('reply-editor')).toBe(editor);
      expect(editor.textContent).toBe('draft reply');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('timeline find', () => {
  const match = (id: string): TimelineCommentMatch => ({
    id, content: 'found', thread_root_id: 'root', thread_created_at: '2026-10-24T10:00:00Z',
    thread_resolved: true, conclusion_comment_id: 'conclusion', thread_is_quick_action: false,
  });
  const run = {
    id: 'r1', employee_id: 'e1', employee_name: 'Eve', status: 'completed', trigger_comment_id: null,
    timeline_output: 'Found **again found**', created_at: '2026-10-24T10:05:00Z',
  } as TeamRun;
  const comments = [match('root'), match('hidden'), match('conclusion')];

  it('counts only bodies exposed by the current thread state', () => {
    const ids = (collapsed: string[], expanded: string[]) =>
      timelineMatches(comments, [], [run], collapsed, expanded, 'found').map(({ id, count }) => [id, count]);
    expect(ids([], [])).toEqual([['root', 1], ['conclusion', 1], ['r1', 2]]);
    expect(ids(['root'], [])).toEqual([['r1', 2]]);
    expect(ids([], ['root'])).toEqual([['root', 1], ['hidden', 1], ['conclusion', 1], ['r1', 2]]);
    expect(timelineMatches([{ ...match('root'), conclusion_comment_id: null }], [], [], [], [], 'found')).toEqual([]);
  });

  it('renders searchable output only when the run has no comment', () => {
    const linked = { ...comment('reply'), source_run_id: 'r2' } as TimelineEntry;
    const r2 = { ...run, id: 'r2', timeline_output: 'Found twice' };
    const scroller = document.createElement('div');
    render(<Timeline {...props} entries={[linked]} scroller={scroller} runs={[run, r2]} />);
    expect(document.querySelector('[data-run-output="r1"]')?.textContent).toBe('Found **again found**');
    expect(document.querySelector('[data-run-output="r2"]')).toBeNull();
    expect(timelineMatches([], [linked], [run, r2], [], [], 'found').map(({ id }) => id)).toEqual(['r1']);
  });

  it('counts escaped punctuation and entities without spanning formatting boundaries', () => {
    const input = { ...match('root'), content: 'a\\*b and tea &amp; milk. Plain **bold**.' };
    expect(timelineMatches([input], [], [], [], [], 'a*b')[0]?.count).toBe(1);
    expect(timelineMatches([input], [], [], [], [], 'tea & milk')[0]?.count).toBe(1);
    expect(timelineMatches([input], [], [], [], [], 'plain bold')).toHaveLength(0);
  });
});

describe('timelineNav', () => {
  it('routes a minimap jump to the Timeline registered for that issue, and drops it on cleanup', () => {
    const jump = vi.fn();
    const off = registerTimelineNav('i1', { comment: jump, run: () => false });
    jumpToTimelineComment('i1', 'c');
    jumpToTimelineComment('other', 'c');
    expect(jump).toHaveBeenCalledTimes(1);
    expect(jump).toHaveBeenCalledWith('c');
    off();
    jumpToTimelineComment('i1', 'c');
    expect(jump).toHaveBeenCalledTimes(1);
  });
});
