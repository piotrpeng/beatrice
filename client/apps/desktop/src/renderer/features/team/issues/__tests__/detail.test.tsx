// @vitest-environment jsdom
import { pricedUsage } from './runFixtures';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, del } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), del: vi.fn() }));

vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));
vi.mock('react-i18next', () => ({
  // 执行记录复用 Solo 的工具行，它那条依赖链会初始化 i18n
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, del, patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: [],
    labels: [],
    properties: [],
    members: [{ user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' }],
    employees: [
      { id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true, skills: [
        { id: 's1', name: 'review-code', description: 'Review changes', enabled: true },
        { id: 's2', name: 'review-disabled', description: '', enabled: false },
      ] },
      { id: 'e2', name: 'Max', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true,
        skills: [{ id: 's3', name: 'review-data', description: '', enabled: true }] },
    ],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: (t: string, id: string) => (({ 'member:u1': 'Alice', 'employee:e1': 'Eve' }) as Record<string, string>)[`${t}:${id}`] ?? '',
    actorAvatar: () => undefined,
  }),
}));

import { _resetComposerSendShortcutPreferenceForTests } from '@/hooks/useComposerSendShortcutPreference';
import { TeamApiError } from '../../api';
import { resetCommentDraftsForTest } from '../../comments/drafts';
import { mentionQueryAt } from '../../comments/CommentEditor';
import { teamQueryClient } from '../../query/client';
import { createRealtimeSync } from '../../query/realtime';
import { CommentFocusContext } from '../detail/commentFocus';
import { CommentComposer, linkIssueRefs } from '../detail/CommentComposer';
import {
  buildTranscript,
  ExecutionLog,
  FailedRunBanner,
  LatestRunChip,
  latestFailedRun,
  RunTranscriptDialog,
  shouldFollowTranscript,
  summarizeTeamResult,
} from '../detail/ExecutionLog';
import { collectTextMatches, FindQueryProvider, type IssueFind } from '../detail/IssueFind';
import { PropertyStrip } from '../detail/IssueProperties';
import { loadSubIssueDisplay, SubIssues } from '../detail/SubIssues';
import { commentTitle, minimapItems, ThreadMinimap } from '../detail/ThreadMinimap';
import { coalesceActivities, mergeHandoffs, Timeline } from '../detail/Timeline';
import { displayMentions, parseMentions } from '../mentions';
import type { TeamComment, TeamIssue, TeamRun, TeamRunMessage, TimelineEntry } from '../types';
import type { TFunction } from 'i18next';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

/** 往评论框（Tiptap）里打字：光标在末尾 */
function typeInto(label: string, text: string): HTMLElement {
  const el = screen.getByLabelText(label) as HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };
  act(() => el.editor.commands.insertContent(text));
  return el;
}

function comment(over: Partial<TeamComment>): TimelineEntry {
  const base: TeamComment = {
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
  };
  return { ...base, type: 'comment', comment_type: base.type } as TimelineEntry;
}

function run(over: Partial<TeamRun>): TeamRun {
  return {
    id: 'r',
    space_id: 's1',
    employee_id: 'e1',
    employee_name: 'Eve',
    kind: 'issue',
    issue_id: 'i1',
    status: 'running',
    trigger_source: 'mention',
    trigger_comment_id: null,
    trigger_summary: null,
    attempt: 1,
    failure_reason: null,
    error: null,
    cancelled_by_type: null,
    cancelled_by_id: null,
    cancelled_by_name: '',
    created_at: '2026-10-24T10:00:00Z',
    started_at: null,
    completed_at: null,
    ...over,
  };
}

beforeEach(() => {
  localStorage.clear();
  teamQueryClient.clear();
  resetCommentDraftsForTest();
  post.mockReset();
  get.mockReset();
  get.mockResolvedValue([]);
  del.mockReset();
});
afterEach(cleanup);

describe('mentions', () => {
  it('parses structured mentions only and renders them bold', () => {
    const text = 'hi [@Eve](mention://employee/e1) and @plain and [ACM-2](mention://issue/i2)';
    expect(parseMentions(text).map((m) => `${m.kind}:${m.id}`)).toEqual(['employee:e1', 'issue:i2']);
    expect(displayMentions(text)).toBe('hi **@Eve** and @plain and **ACM-2**');
    expect(mentionQueryAt('ping @Ev', 8)).toEqual([5, 'Ev']);
    expect(mentionQueryAt('mail a@b', 8)).toBeNull();
    // 紧跟中文 / 中文标点也能弹候选；紧跟 chip、链接不弹
    expect(mentionQueryAt('总结差异，@', 6)).toEqual([5, '']);
    expect(mentionQueryAt('请@前端', 4)).toEqual([1, '前端']);
    expect(mentionQueryAt('\ufffc@x', 3)).toBeNull();
    expect(mentionQueryAt('http://u@h', 10)).toBeNull();
  });

  it('turns plain issue identifiers into issue mentions', async () => {
    get.mockResolvedValue({ issues: [{ id: 'i9', identifier: 'ACM-9' }] });
    expect(await linkIssueRefs('see ACM-9 please', 'ACM', 's1')).toBe('see [ACM-9](mention://issue/i9) please');
  });
});

describe('Timeline', () => {
  it('renders activity sentences, tombstones, and folds resolved threads to the conclusion', () => {
    const entries: TimelineEntry[] = [
      { type: 'activity', id: 'a1', issue_id: 'i1', actor_type: 'member', actor_id: 'u1', action: 'run_cancelled', details: { employee_id: 'e1' }, created_at: '2026-10-24T09:00:00Z' },
      comment({ id: 'root', thread_root_id: 'root', content: 'question', resolved_at: '2026-10-24T11:00:00Z', resolved_by_type: 'member', resolved_by_id: 'u1', conclusion_comment_id: 'r2' }),
      comment({ id: 'r1', thread_root_id: 'root', parent_id: 'root', content: 'first answer' }),
      comment({ id: 'r2', thread_root_id: 'root', parent_id: 'root', content: 'the answer' }),
      comment({ id: 'gone', thread_root_id: 'gone', content: '', deleted_at: '2026-10-24T12:00:00Z' }),
    ];
    render(<Timeline issue={ISSUE} entries={entries} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(activitySentence('activity.runCancelled|Alice|Eve')).toBeTruthy();
    expect(screen.getByText('the answer')).toBeTruthy();
    expect(screen.queryByText('first answer')).toBeNull();
    fireEvent.click(screen.getByText('comment.showReplies|1'));
    expect(screen.getByText('first answer')).toBeTruthy();
    expect(document.querySelector('[data-comment-id="gone"][data-deleted]')?.textContent).toBe('comment.deleted');
  });

  it('shows who asked a digital employee to create the issue', () => {
    render(<Timeline issue={{ ...ISSUE, requester_id: 'u1' }} entries={[{
      type: 'activity', id: 'created', issue_id: ISSUE.id, actor_type: 'employee', actor_id: 'e1',
      action: 'created', details: {}, created_at: '2026-10-24T09:00:00Z',
    }]} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(activitySentence('activity.createdFor|Eve|Alice')).toBeTruthy();
  });

  it('shows steer delivery status on the comment', () => {
    render(
      <Timeline
        issue={ISSUE}
        entries={[comment({ id: 'c1', thread_root_id: 'c1' })]}
        runs={[]}
        supplements={{ c1: { id: 'sp', run_id: 'r', comment_id: 'c1', status: 'delivered', failure_reason: null, delivered_at: null } }}
        onChanged={() => {}}
      />,
    );
    expect(document.querySelector('[data-supplement="delivered"]')?.textContent).toBe('steer.status.delivered');
  });

  it('right-clicking a comment opens its 「…」 menu', async () => {
    post.mockResolvedValue({});
    render(<Timeline issue={ISSUE} entries={[comment({ id: 'c1', thread_root_id: 'c1', content: 'hello' })]} runs={[]} supplements={{}} onChanged={() => {}} />);
    fireEvent.contextMenu(screen.getByText('hello'), { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'comment.resolve' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/team/v1/comments/c1/resolve'));
  });

  it('groups the 「…」 menu like Multica: resolve / edit | copy | delete alone', async () => {
    render(<Timeline issue={ISSUE} entries={[comment({ id: 'c1', thread_root_id: 'c1', content: 'hello' })]} runs={[]} supplements={{}} onChanged={() => {}} />);
    fireEvent.contextMenu(screen.getByText('hello'), { clientX: 5, clientY: 5 });
    await screen.findAllByRole('menuitem');
    const rows = screen.getAllByRole('menu')[0].querySelectorAll('[role="menuitem"], [role="separator"]');
    expect([...rows].map((r) => (r.getAttribute('role') === 'separator' ? '|' : r.textContent))).toEqual([
      'comment.resolve',
      'action.edit',
      '|',
      'comment.copy',
      '|',
      'action.delete',
    ]);
  });

  it('the 「…」 menu of a comment also offers 从这条评论创建子任务 when the page wires a sub-issue handler', async () => {
    render(
      <CommentFocusContext.Provider value={{ target: null, highlighted: null, onCreateSubIssue: vi.fn() }}>
        <Timeline issue={ISSUE} entries={[comment({ id: 'c1', thread_root_id: 'c1', content: 'hello' })]} runs={[]} supplements={{}} onChanged={() => {}} />
      </CommentFocusContext.Provider>,
    );
    fireEvent.contextMenu(screen.getByText('hello'), { clientX: 5, clientY: 5 });
    await screen.findAllByRole('menuitem');
    const items = [...screen.getAllByRole('menu')[0].querySelectorAll('[role="menuitem"]')].map((r) => r.textContent);
    expect(items).toHaveLength(5);
    expect(items[0]).toBe('comment.resolve');
    expect(items[items.length - 1]).toBe('action.delete');
    expect(items).toContain('sourceContext.createAction');
  });

  it('a deleted reply that still has replies is not drawn as a placeholder; its child reply stays', () => {
    const entries = [
      comment({ id: 'root', thread_root_id: 'root', content: 'acc 首条' }),
      comment({ id: 'a', thread_root_id: 'root', parent_id: 'root', content: '', deleted_at: '2026-10-24T12:00:00Z' }),
      comment({ id: 'b', thread_root_id: 'root', parent_id: 'a', content: 'acc 回复乙' }),
      comment({ id: 'c', thread_root_id: 'root', parent_id: 'root', content: 'acc 回复丙' }),
    ];
    render(<Timeline issue={ISSUE} entries={entries} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(screen.getByText('acc 回复乙')).toBeTruthy();
    expect(screen.getByText('acc 回复丙')).toBeTruthy();
    expect(document.querySelector('[data-comment-id="a"]')).toBeNull();
    expect(document.querySelector('[data-deleted]')).toBeNull();
  });

  it('folds a resolved thread without a conclusion into one bar and expands / collapses it on click', () => {
    const entries = [
      comment({ id: 'root', thread_root_id: 'root', content: 'question', resolved_at: '2026-10-24T11:00:00Z', resolved_by_type: 'member', resolved_by_id: 'u1' }),
      comment({ id: 'r1', thread_root_id: 'root', parent_id: 'root', content: 'first answer' }),
    ];
    render(<Timeline issue={ISSUE} entries={entries} runs={[]} supplements={{}} onChanged={() => {}} />);
    const bar = document.querySelector('[data-resolved-bar]')!;
    expect(bar.textContent).toContain('question');
    expect(bar.textContent).toContain('comment.replyCount|1');
    expect(document.querySelector('[data-comment-id]')).toBeNull();
    expect(document.querySelector('[data-reply-shell]')).toBeNull();
    fireEvent.click(bar);
    expect(document.querySelector('[data-resolved-bar]')).toBeNull();
    expect(document.querySelector('[data-comment-id="root"]')).toBeTruthy();
    expect(document.querySelector('[data-comment-id="r1"]')).toBeTruthy();
    fireEvent.click(screen.getByText('comment.collapse'));
    expect(document.querySelector('[data-resolved-bar]')).toBeTruthy();
  });

  it('opens the resolved thread for a pinned unread run that left no comment or output', () => {
    const root = comment({ id: 'root', thread_root_id: 'root', resolved_at: '2026-10-24T11:00:00Z' });
    const completed = run({ id: 'r-no-reply', status: 'completed', trigger_comment_id: 'root' });
    const timeline = (unreadRunId?: string) =>
      <Timeline issue={ISSUE} entries={[root]} runs={[completed]} unreadRunId={unreadRunId} supplements={{}} onChanged={() => {}} />;
    const view = render(timeline());
    expect(document.querySelector('[data-resolved-bar]')).toBeTruthy();
    expect(document.querySelector('[data-inline-run]')).toBeNull();
    view.rerender(timeline(completed.id));
    expect(document.querySelector('[data-resolved-bar]')).toBeNull();
    expect(document.querySelector('[data-thread="root"] [data-inline-run="r-no-reply"]')).toBeTruthy();
  });
});

describe('Timeline workflow & quick actions', () => {
  type Activity = Extract<TimelineEntry, { type: 'activity' }>;
  const activity = (id: string, action: string, details: Record<string, unknown>, at = '2026-10-24T09:00:00Z',
    actor: Partial<Activity> = {}): TimelineEntry => ({
    type: 'activity', id, issue_id: 'i1', actor_type: 'member', actor_id: 'u1', action, details, created_at: at, ...actor,
  });

  it('folds the status / assignee change of a workflow handoff into one sentence', () => {
    const entries = [
      activity('s', 'status_changed', { from: 'todo', to: 'in_review' }),
      activity('a', 'assignee_changed', { to_type: 'employee', to_id: 'e1' }, '2026-10-24T09:00:01Z'),
      activity('h', 'workflow_handoff', { workflow: 'Delivery', status: 'in_review', to_type: 'employee', to_id: 'e1', run: true }, '2026-10-24T09:00:01Z'),
      activity('later', 'status_changed', { from: 'in_review', to: 'done' }, '2026-10-24T10:00:00Z'),
    ];
    expect(mergeHandoffs(entries).map((e) => e.id)).toEqual(['h', 'later']);
    render(<Timeline issue={ISSUE} entries={entries} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(activitySentence('activity.workflowHandoff|Alice|statusName.in_review|in_review|Eve')).toBeTruthy();
    expect(document.querySelectorAll('[data-activity]').length).toBe(2);
  });

  it('describes merge-request auto completion and squad leader evaluations', () => {
    render(
      <Timeline
        issue={ISSUE}
        entries={[
          activity('p', 'pr_auto_completed', { from: 'in_review', to: 'done', pull_requests: '!12' }, undefined, { actor_type: 'system', actor_id: '' }),
          activity('q', 'squad_leader_evaluated', { squad_id: 'sq', outcome: 'no_action', reason: 'already done' }, undefined, { actor_type: 'employee', actor_id: 'e1' }),
        ]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    expect(screen.getByText('activity.prAutoCompleted|!12|statusName.done|done')).toBeTruthy();
    expect(activitySentence('activity.squadEvaluatedReason|Eve|activity.someone|activity.evalOutcome.no_action|already done')).toBeTruthy();
  });

  it('describes the sub-issue wakeup rule with the progress at the time it fired', () => {
    render(
      <Timeline
        issue={ISSUE}
        entries={[activity('w', 'wakeup_triggered', { rule: 'child_done', total: 1, outcome: 'notified' }, undefined, { actor_type: 'system', actor_id: '' })]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    expect(screen.getByText('activity.wakeupTriggered|system.title_all · system.progress|1|1')).toBeTruthy();
  });

  it('renders quick-action comments as a collapsed card', () => {
    render(
      <Timeline
        issue={ISSUE}
        entries={[comment({ id: 'qa', thread_root_id: 'qa', quick_action_id: 'act1', content: '[@Eve](mention://employee/e1)\n\nReview this' })]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    const card = document.querySelector('[data-quick-action="act1"]')!;
    expect(card.textContent).toContain('card.usedFor|Eve');
    expect(card.querySelector('[aria-expanded="false"]')).toBeTruthy();
  });
});

describe('CommentComposer', () => {
  it('inserts a structured mention from the @ popover and shows trigger outcomes after sending', async () => {
    post.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-preview')) throw new TeamApiError('nf', 'not_found', 404);
      return { id: 'c9', trigger_outcomes: [{ target_type: 'employee', target_id: 'e1', status: 'queued', reason_code: 'queued' }] };
    });
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('comment.placeholder|Enter', 'hey @Ev');
    fireEvent.mouseDown(screen.getByRole('option', { name: /@Eve/ }));
    // 框里是整块的 chip，发出去是结构化提及
    await waitFor(() => expect(box.textContent).toBe('hey @Eve '));
    expect(box.querySelector('[data-mention="employee"]')?.textContent).toBe('@Eve');
    // 照 Multica：编辑器停笔 100ms 才回调内容，发送按钮随之可点
    await waitFor(() => expect((screen.getByRole('button', { name: 'comment.send' }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    await waitFor(() => expect(document.querySelector('[data-outcome="queued"]')).toBeTruthy());
    const send = post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments');
    expect(send?.[1]).toMatchObject({ content: 'hey [@Eve](mention://employee/e1)', suppress_employee_ids: [] });
  });
});

describe('CommentComposer 发送键跟随应用设置', () => {
  afterEach(() => {
    localStorage.removeItem('chat.sendShortcutPreference');
    _resetComposerSendShortcutPreferenceForTests();
  });
  const sent = () => post.mock.calls.filter(([p]) => p === '/team/v1/issues/i1/comments').length;
  const preview = async (path: string) => (path.endsWith('/trigger-preview') ? { employees: [], blocked: [] } : { id: 'c12' });

  it('默认 Enter 发送，Shift+Enter 不发', async () => {
    post.mockImplementation(preview);
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('comment.placeholder|Enter', 'hello');
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(sent()).toBe(0);
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' });
    });
    await waitFor(() => expect(sent()).toBe(1));
  });

  it('设成 Ctrl+Enter 发送后，Enter 只换行', async () => {
    localStorage.setItem('chat.sendShortcutPreference', 'modifier-enter');
    _resetComposerSendShortcutPreferenceForTests();
    post.mockImplementation(preview);
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('comment.placeholder|Ctrl+Enter', 'hello');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(sent()).toBe(0);
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    });
    await waitFor(() => expect(sent()).toBe(1));
  });
});

describe('CommentComposer quick actions', () => {
  it('immediately filters skills for the assignee and lets a current server preview block them', async () => {
    post.mockResolvedValue({ employees: [], blocked: [] });
    render(<CommentComposer issue={{ ...ISSUE, assignee_type: 'employee', assignee_id: 'e1' }} runs={[]} />);
    const box = typeInto('comment.placeholder|Enter', '/');
    expect(screen.getByRole('option', { name: /\/note/ })).toBeTruthy();
    expect(screen.queryByRole('option', { name: /review-code/ })).toBeNull();
    typeInto('comment.placeholder|Enter', 'rev');
    expect(screen.getByRole('option', { name: /review-code/ })).toBeTruthy();
    expect(screen.queryByRole('option', { name: /review-disabled|review-data/ })).toBeNull();
    expect(post).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('option', { name: /review-code/ })).toBeNull());
    expect(box.textContent).toContain('/rev');
  });

  it('offers skills from an employee in the reply thread before considering the issue assignee', async () => {
    const root = comment({ id: 'root1', author_type: 'employee', author_id: 'e2' }) as TeamComment;
    render(<CommentComposer issue={{ ...ISSUE, assignee_type: 'employee', assignee_id: 'e1' }} runs={[]}
                            parentId="root1" thread={[root]} />);
    const box = typeInto('comment.replyPlaceholder', '/rev');
    const candidate = screen.getByRole('option', { name: /review-data/ });
    expect(screen.queryByRole('option', { name: /review-code/ })).toBeNull();
    await act(async () => { fireEvent.mouseDown(candidate); });
    await waitFor(() => expect(box.querySelector('[data-mention="skill"]')).toBeTruthy());
    expect(post).not.toHaveBeenCalled();
  });

  it('lists quick actions after "/" and puts the rendered request into the draft', async () => {
    get.mockImplementation(async (path: string) =>
      path.includes('/quick-actions')
        ? [{ id: 'qa1', name: 'Review', description: '', status: 'active', target_name: 'Eve' }]
        : { issues: [] },
    );
    post.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-preview')) throw new TeamApiError('nf', 'not_found', 404);
      if (path.endsWith('/quick-actions/qa1/render')) return { content: '[@Eve](mention://employee/e1) please review' };
      return {};
    });
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    await waitFor(() => expect(get).toHaveBeenCalledWith(expect.stringContaining('/quick-actions')));
    const box = typeInto('comment.placeholder|Enter', 'note /rev');
    const option = await screen.findByRole('option', { name: /Review/ });
    await act(async () => {
      fireEvent.mouseDown(option);
    });
    await waitFor(() => expect(box.textContent).toBe('note @Eve please review'));
    expect(box.querySelector('[data-mention="employee"]')).toBeTruthy();
    expect(post).not.toHaveBeenCalledWith('/team/v1/issues/i1/comments', expect.anything());
  });
});

describe('CommentComposer steer', () => {
  it('offers "weave into the current turn" when the comment routes to a running employee and sends steer_run_ids', async () => {
    post.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-preview')) return { employees: [{ id: 'e1', name: 'Eve', source: 'mention', reason: '' }], blocked: [] };
      return { id: 'c10', trigger_outcomes: [{ target_type: 'employee', target_id: 'e1', status: 'steered', reason_code: 'steered' }] };
    });
    render(<CommentComposer issue={ISSUE} runs={[run({ id: 'live', status: 'running' })]} />);
    typeInto('comment.placeholder|Enter', '[@Eve](mention://employee/e1) also check X');
    const steer = await screen.findByLabelText('steer.option|Eve', {}, { timeout: 2000 });
    expect((steer as HTMLInputElement).checked).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    await waitFor(() => expect(document.querySelector('[data-outcome="steered"]')).toBeTruthy());
    const send = post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments');
    expect(send?.[1]).toMatchObject({ steer_run_ids: ['live'] });
  });

  it('does not steer when the employee is not running or was unticked', async () => {
    post.mockImplementation(async (path: string) =>
      path.endsWith('/trigger-preview') ? { employees: [{ id: 'e1', name: 'Eve', source: 'mention', reason: '' }], blocked: [] } : { id: 'c11' },
    );
    render(<CommentComposer issue={ISSUE} runs={[run({ id: 'q', status: 'queued' })]} />);
    typeInto('comment.placeholder|Enter', 'go [@Eve](mention://employee/e1)');
    await screen.findByText('preview.willStartOne|Eve', {}, { timeout: 2000 });
    expect(screen.queryByLabelText('steer.option|Eve')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    const send = post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments');
    expect(send?.[1]).toMatchObject({ steer_run_ids: [] });
  });
});

describe('ExecutionLog', () => {
  it('lists active runs first with a stop button, then the latest ended runs, and offers retry on failed runs', async () => {
    post.mockResolvedValue({});
    const onChanged = vi.fn();
    render(
      <ExecutionLog
        runs={[run({ id: 'live' }), run({ id: 'old', status: 'failed', failure_reason: 'timeout' })]}
        onChanged={onChanged}
      />,
    );
    expect(document.querySelector('[data-run-id="live"]')).toBeTruthy();
    expect(document.querySelector('[data-run-id="old"]')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'stop' }));
    });
    expect(post).toHaveBeenCalledWith('/team/v1/runs/live/cancel');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    });
    expect(post).toHaveBeenCalledWith('/team/v1/runs/old/retry', { fresh: false });
    expect(onChanged).toHaveBeenCalledTimes(2);
  });
});

describe('Timeline long comments', () => {
  const long = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
  const tl = (over: Partial<TeamComment>) => (
    <Timeline issue={ISSUE} entries={[comment({ id: 'big', thread_root_id: 'big', content: long, ...over })]} runs={[]} supplements={{}} onChanged={() => {}} />
  );

  it('folds a long comment to a preview, expands with the body button and collapses with the one under the body', () => {
    render(tl({}));
    expect(document.querySelector('[data-comment-content="big"]')).toBeNull();
    expect(document.querySelector('[data-comment-preview="big"]')?.textContent).toContain('line 0 line 1');
    expect(screen.queryByRole('button', { name: 'comment.expandComment' })).toBeNull();
    fireEvent.click(screen.getByText('comment.expandFull'));
    expect(document.querySelector('[data-comment-content="big"]')).toBeTruthy();
    fireEvent.click(document.querySelector('[data-comment-collapse="big"]')!);
    expect(document.querySelector('[data-comment-content="big"]')).toBeNull();
  });

  it('shows a run-log button in the header of a comment produced by a run', () => {
    get.mockResolvedValue([]);
    render(
      <Timeline
        issue={ISSUE}
        entries={[comment({ id: 'c1', thread_root_id: 'c1', content: 'hi', source_run_id: 'r1' }), comment({ id: 'c2', thread_root_id: 'c2', content: 'yo', source_run_id: null })]}
        runs={[run({ id: 'r1', status: 'completed' })]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    expect(document.querySelectorAll('[data-comment-run-log]')).toHaveLength(1);
    fireEvent.click(document.querySelector('[data-comment-run-log="r1"]')!);
    expect(get).toHaveBeenCalledWith(expect.stringContaining('/team/v1/runs/r1'));
  });
});

describe('run log from a comment', () => {
  it('the run log button of a comment opens the transcript of that run', async () => {
    const r1 = run({ id: 'r1', status: 'completed', employee_name: 'Eve' });
    get.mockImplementation(async (path: string) => (path.includes('/messages') ? [] : r1));
    render(
      <Timeline
        issue={ISSUE}
        entries={[comment({ id: 'c1', thread_root_id: 'c1', content: 'hi', source_run_id: 'r1' })]}
        runs={[r1]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    fireEvent.click(document.querySelector('[data-comment-run-log="r1"]')!);
    expect(await screen.findByRole('dialog', { name: 'transcriptTitle|Eve' })).toBeTruthy();
  });
});

const DICT: Record<string, string> = {
  teamServer: '团队',
  'teamTool.verb.get': '查看',
  'teamTool.noun.issue': '任务',
  'teamTool.phrase': '{{verb}}{{noun}}',
  'teamTool.joiner': '',
};
const ft = ((k: string, o?: Record<string, string>) =>
  (DICT[k] ?? o?.defaultValue ?? k).replace(/{{(\w+)}}/g, (_: string, n: string) => o?.[n] ?? '')) as unknown as TFunction;
const msg = (over: Partial<TeamRunMessage>): TeamRunMessage => ({ run_id: 'r', seq: 1, type: 'text', tool: null, call_id: null, content: null, input: null, output: null, ...over });

/** 动态那句话里操作人名字单独包了一层加粗，整句文字要按行的 textContent 找 */
const activitySentence = (text: string) =>
  screen.getByText((_, el) => el?.parentElement?.hasAttribute('data-activity') === true && el.textContent === text);

describe('run transcript', () => {
  it('pairs tool calls with results and turns team call_tool into a readable action', () => {
    const items = buildTranscript(
      [
        msg({ seq: 1, type: 'thinking', content: 'plan' }),
        msg({ seq: 2, type: 'tool_use', tool: 'mcp__kwork_team__call_tool', call_id: 'c1', input: { name: 'issue_get', args: { issue_id: 'UX-16' } } }),
        msg({ seq: 3, type: 'tool_result', call_id: 'c1', output: '{"ok":true}' }),
        msg({ seq: 4, type: 'tool_use', tool: 'shell', call_id: 'c2', input: { command: 'ls' } }),
        msg({ seq: 5, type: 'text', content: 'done' }),
      ],
      run({ status: 'completed', result_output: 'done' }),
      ft,
    );
    expect(items.map((i) => i.kind)).toEqual(['thinking', 'tool', 'tool', 'text']);
    expect(items[1]).toMatchObject({ toolName: 'mcp__团队__查看任务 UX-16', input: { issue_id: 'UX-16' }, output: '{"ok":true}' });
    expect(items[2].toolName).toBe('exec');
  });

  it('shows the run error once: no duplicate text / error events, and appends a final output that was not streamed', () => {
    const err = 'API Error: 500 boom';
    const items = buildTranscript(
      [msg({ seq: 1, type: 'text', content: err }), msg({ seq: 2, type: 'error', content: err }), msg({ seq: 3, type: 'error', content: 'other' }), msg({ seq: 4, type: 'error', content: 'other' })],
      run({ status: 'failed', error: err, result_output: 'partial' }),
      ft,
    );
    expect(items.map((i) => `${i.kind}:${i.content}`)).toEqual(['error:other', 'text:partial']);
  });

  it('opens with one failure block and no empty-state line for a run that failed before any event', async () => {
    const failed = run({ id: 'f1', status: 'failed', failure_reason: 'environment_prepare_failed', error: 'fatal: clone failed' });
    get.mockImplementation(async (path: string) => (path.endsWith('/messages?after=0') ? [] : failed));
    render(<RunTranscriptDialog run={failed} onClose={() => {}} />);
    const alert = await screen.findByRole('alert');
    expect(alert.getAttribute('data-failure')).toBe('environment_prepare_failed');
    expect(alert.textContent).toContain('fatal: clone failed');
    expect(screen.queryByText('noMessages')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'transcriptTitle|Eve' })).toBeTruthy();
  });

  it('shows mounted Skill versions only inside the collapsed context receipt', async () => {
    const done = run({
      status: 'completed',
      skill_versions: { review: 2 },
      context_receipt: {
        brief_bytes: 10,
        input_bytes: 20,
        inline_skill_bytes: 0,
        resumed: false,
        packages: [{ id: 'review', name: 'review-code', version: 2, size_bytes: 30, delivery: 'mounted' }],
      },
    });
    get.mockImplementation(async (path: string) => path.endsWith('/messages?after=0') ? [] : done);

    render(<RunTranscriptDialog run={done} onClose={() => {}} />);

    const summary = await screen.findByText('contextReceipt.title');
    const receipt = summary.closest('details')!;
    expect(receipt.open).toBe(false);
    expect(within(receipt).getByText('review-code · v2')).toBeTruthy();
    expect(within(receipt).getByText('contextReceipt.mounted · 30 B')).toBeTruthy();
    expect(screen.queryByTestId('run-skill-versions')).toBeNull();
    expect(get).not.toHaveBeenCalledWith('/team/v1/spaces/s1/skills');
  });

  it('renders events with the Solo tool row / thinking block and filters to tools only', async () => {
    const done = run({ id: 'd1', status: 'completed', started_at: '2026-10-24T10:00:00Z', completed_at: '2026-10-24T10:01:05Z' });
    get.mockImplementation(async (path: string) =>
      path.endsWith('/messages?after=0')
        ? [
            msg({ seq: 1, type: 'thinking', content: 'plan', created_at: '2026-10-24T10:00:01Z' }),
            msg({ seq: 2, type: 'tool_use', tool: 'mcp__kwork_team__call_tool', call_id: 'c1', input: { name: 'issue_get', args: { issue_id: 'UX-1' } } }),
            msg({ seq: 3, type: 'tool_result', call_id: 'c1', output: 'ok' }),
            msg({ seq: 4, type: 'text', content: '**done**' }),
          ]
        : done,
    );
    render(<RunTranscriptDialog run={done} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelectorAll('[data-seq]').length).toBe(3));
    expect(document.querySelector('[data-type="thinking"] [aria-expanded="false"]')).toBeTruthy();
    expect(document.body.textContent).not.toContain('mcp__kwork_team__call_tool');
    expect(document.body.textContent).toContain('meta.events|3');
  });

  it('searches steps by tool name / input / output / text, filters by several kinds, and remembers the filter', async () => {
    localStorage.clear();
    const done = run({ id: 'd2', status: 'completed', started_at: '2026-10-24T10:00:00Z', completed_at: '2026-10-24T10:01:05Z' });
    get.mockImplementation(async (path: string) =>
      path.endsWith('/messages?after=0')
        ? [
            msg({ seq: 1, type: 'tool_use', tool: 'Bash', call_id: 'c1', input: { command: 'ls src/needle.ts' } }),
            msg({ seq: 2, type: 'tool_result', call_id: 'c1', output: 'needle.ts' }),
            msg({ seq: 3, type: 'text', content: 'all fine' }),
            msg({ seq: 4, type: 'error', content: 'boom' }),
          ]
        : done,
    );
    const { unmount } = render(<RunTranscriptDialog run={done} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelectorAll('[data-seq]').length).toBe(3));
    const box = screen.getByRole('searchbox', { name: 'search.placeholder' });
    fireEvent.change(box, { target: { value: 'NEEDLE' } });
    expect([...document.querySelectorAll('[data-seq]')].map((r) => r.getAttribute('data-type'))).toEqual(['tool']);
    fireEvent.change(box, { target: { value: 'nothing-like-this' } });
    expect(document.querySelectorAll('[data-seq]').length).toBe(0);
    expect(screen.getByText('filter.empty')).toBeTruthy();
    fireEvent.change(box, { target: { value: '' } });
    // 类型过滤可多选：工具 + 错误
    const pick = async (name: string) => {
      const trigger = screen.getByRole('button', { name: /filter\.label/ });
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
      if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitem', { name }));
    };
    await pick('filter.tools');
    await pick('filter.errors');
    expect([...document.querySelectorAll('[data-seq]')].map((r) => r.getAttribute('data-type'))).toEqual(['tool', 'error']);
    expect(JSON.parse(localStorage.getItem('team.runTranscript.prefs')!).kinds).toEqual(['tool', 'error']);
    // 重新打开仍是这两个类型
    unmount();
    render(<RunTranscriptDialog run={done} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelectorAll('[data-seq]').length).toBe(2));
  });

  it('appends new steps of a live run in seq order and follows them only while pinned to the bottom of an oldest-first list', async () => {
    const running = run({ id: 'l1', status: 'running', started_at: '2026-10-24T10:00:00Z' });
    get.mockImplementation(async (path: string) => (path.endsWith('/messages?after=0') ? [msg({ seq: 1, type: 'text', content: 'a' })] : running));
    render(<RunTranscriptDialog run={running} onClose={() => {}} />);
    const list = await screen.findByRole('list', { name: 'transcript' });
    await waitFor(() => expect(list.querySelectorAll('[data-seq]').length).toBe(1));
    const sync = createRealtimeSync(teamQueryClient);
    for (const seq of [3, 2, 4]) {
      act(() => sync.handle({ type: 'run:message', space_id: 's1', payload: { ...msg({ seq, type: 'text', content: `m${seq}` }), run_id: 'l1', issue_id: 'i1', chat_id: null } } as never));
    }
    await waitFor(() => expect([...list.querySelectorAll('[data-seq]')].map((r) => r.getAttribute('data-seq'))).toEqual(['1', '2', '3', '4']));
    // 跟随策略：只在进行中、最旧在前、停在底部时跟
    expect(shouldFollowTranscript(true, false, true)).toBe(true);
    expect(shouldFollowTranscript(true, false, false)).toBe(false);
    expect(shouldFollowTranscript(true, true, true)).toBe(false);
    expect(shouldFollowTranscript(false, false, true)).toBe(false);
  });

  it('says so when a tool output was cut by the server and never asks for the full text', async () => {
    const done = run({ id: 'tr', status: 'completed' });
    get.mockImplementation(async (path: string) =>
      path.endsWith('/messages?after=0')
        ? [msg({ seq: 1, type: 'tool_use', tool: 'Bash', call_id: 'c1', input: { command: 'cat big' } }), msg({ seq: 2, type: 'tool_result', call_id: 'c1', output: 'head', output_truncated: true })]
        : done,
    );
    render(<RunTranscriptDialog run={done} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-truncated]')?.textContent).toBe('outputTruncated'));
    expect(get.mock.calls.filter((c) => String(c[0]).includes('/messages'))).toHaveLength(1);
  });

  it('flags the latest failed run under the title and opens the history in the execution log', () => {
    const runs = [run({ id: 'ok', status: 'completed', created_at: '2026-10-24T09:00:00Z' }), run({ id: 'bad', status: 'failed', failure_reason: 'timeout' })];
    expect(latestFailedRun(runs)?.id).toBe('bad');
    expect(latestFailedRun([...runs, run({ id: 'live' })])).toBeNull();
    render(
      <>
        <FailedRunBanner runs={runs} onChanged={() => {}} />
        <ExecutionLog runs={runs} onChanged={() => {}} />
      </>,
    );
    const banner = document.querySelector('[data-failed-run="bad"]') as HTMLElement;
    expect(banner.textContent).toContain('failedBanner|Eve|failure.timeout');
    // 只给本地化原因，不露内部原因码（正文和悬停都不放）
    expect(banner.querySelector('.font-mono')).toBeNull();
    expect(banner.querySelector('[title="timeout"]')).toBeNull();
    expect(document.querySelector('[data-run-id="bad"] [title="timeout"]')).toBeNull();
    expect(document.querySelector('[data-run-id="bad"]')).toBeTruthy();
  });
});

describe('activity folding', () => {
  type Activity = Extract<TimelineEntry, { type: 'activity' }>;
  const act1 = (id: string, action: string, details: Record<string, unknown>, at: string, actor = 'u1'): Activity => ({
    type: 'activity', id, issue_id: 'i1', actor_type: 'member', actor_id: actor, action, details, created_at: at,
  });

  it('merges repeated edits of one field by one person within 5 minutes and keeps round trips as a reverted line', () => {
    const rows = coalesceActivities([
      act1('p1', 'priority_changed', { from: 'urgent', to: 'low' }, '2026-10-24T09:00:00Z'),
      act1('s1', 'status_changed', { from: 'todo', to: 'in_progress' }, '2026-10-24T09:01:00Z'),
      act1('p2', 'priority_changed', { from: 'low', to: 'urgent' }, '2026-10-24T09:02:00Z'),
      act1('s2', 'status_changed', { from: 'in_progress', to: 'in_review' }, '2026-10-24T09:03:00Z'),
      act1('s3', 'status_changed', { from: 'in_review', to: 'done' }, '2026-10-24T09:30:00Z'),
      act1('o1', 'status_changed', { from: 'done', to: 'todo' }, '2026-10-24T09:31:00Z', 'u2'),
    ]);
    // 优先级紧急 → 低 → 紧急：留一行标 reverted；状态 todo → in_review 合成一行 ×2；30 分钟后那次、别人改的各自一行
    expect(rows.map((r) => `${r.entry.id}:${r.count}:${String(r.entry.details.from)}>${String(r.entry.details.to)}${r.entry.details.reverted ? ':reverted' : ''}`)).toEqual([
      'p2:2:urgent>urgent:reverted',
      's2:2:todo>in_review',
      's3:1:in_review>done',
      'o1:1:done>todo',
    ]);
  });

  it('keeps a long unbroken run of activities linear: distinct actors stay apart, one actor chained every 4 minutes folds into one line', () => {
    const at = (min: number) => new Date(Date.UTC(2026, 9, 24, 9) + min * 60_000).toISOString();
    const apart = Array.from({ length: 2000 }, (_, i) => act1(`a${i}`, 'status_changed', { from: 'todo', to: 'done' }, at(i / 100), `u${i}`));
    const chain = Array.from({ length: 300 }, (_, i) => act1(`c${i}`, 'status_changed', { from: `s${i}`, to: `s${i + 1}` }, at(100 + i * 4), 'me'));
    const rows = coalesceActivities([...apart, ...chain]);
    expect(rows).toHaveLength(2001);
    expect(rows[2000]).toMatchObject({ count: 300, entry: { id: 'c299', details: { from: 's0', to: 's300' } } });
  });

  it('writes a reverted priority round trip in grey with the value it passed through', () => {
    render(<Timeline issue={ISSUE} entries={[act1('p1', 'priority_changed', { from: 'urgent', to: 'low' }, '2026-10-24T09:00:00Z'), act1('p2', 'priority_changed', { from: 'low', to: 'urgent' }, '2026-10-24T09:01:00Z')]} runs={[]} supplements={{}} onChanged={() => {}} />);
    const line = document.querySelector('[data-activity="priority_changed"]') as HTMLElement;
    expect(line.dataset.reverted).toBe('true');
    expect(line.className).toContain('text-[var(--text-tertiary)]');
    expect(line.textContent).toContain('activity.revertedVia|Alice|field.priority|priority.low|priority.urgent');
    expect(line.querySelector('[data-coalesced="2"]')).toBeTruthy();
  });

  it('keeps the middle step when two different status changes are merged', () => {
    const [row] = coalesceActivities([
      act1('s1', 'status_changed', { from: 'todo', to: 'in_progress' }, '2026-10-24T09:00:00Z'),
      act1('s2', 'status_changed', { from: 'in_progress', to: 'backlog' }, '2026-10-24T09:01:00Z'),
    ]);
    expect(row.count).toBe(2);
    expect(row.entry.details).toMatchObject({ from: 'todo', to: 'backlog', via: ['in_progress'] });
    render(<Timeline issue={ISSUE} entries={[act1('s1', 'status_changed', { from: 'todo', to: 'in_progress' }, '2026-10-24T09:00:00Z'), act1('s2', 'status_changed', { from: 'in_progress', to: 'backlog' }, '2026-10-24T09:01:00Z')]} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(document.querySelector('[data-activity="status_changed"]')?.textContent).toContain('activity.via');
  });

  it('folds a run of activities between two comments into one "N activities" line; the last run stays open', () => {
    const entries: TimelineEntry[] = [
      act1('c', 'created', {}, '2026-10-24T08:00:00Z'),
      act1('a', 'assignee_changed', { to_type: 'member', to_id: 'u1' }, '2026-10-24T08:10:00Z'),
      act1('d', 'due_date_changed', { to: '2026-11-01' }, '2026-10-24T08:20:00Z'),
      comment({ id: 'k1', thread_root_id: 'k1', created_at: '2026-10-24T09:00:00Z' }),
      act1('t', 'title_changed', { to: 'x' }, '2026-10-24T10:00:00Z'),
      act1('u', 'description_updated', {}, '2026-10-24T10:10:00Z'),
    ];
    render(<Timeline issue={ISSUE} entries={entries} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(document.querySelector('[data-activity="created"]')).toBeNull();
    expect(document.querySelector('[data-activity="title_changed"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /activity\.count\|3/ }));
    expect(document.querySelector('[data-activity="created"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /activity\.count\|3/ }));
    expect(document.querySelector('[data-activity="created"]')).toBeNull();
  });
});

describe('label activity, run chip and system comments', () => {
  const lab = (id: string, from: string[], to: string[], names: Record<string, string>, at: string): TimelineEntry => ({
    type: 'activity', id, issue_id: 'i1', actor_type: 'member', actor_id: 'u1', action: 'labels_changed',
    details: { from, to, names }, created_at: at,
  });

  it('records label adds in one merged line with the names, and keeps an add-then-remove as a reverted line', () => {
    render(
      <Timeline
        issue={ISSUE}
        entries={[
          lab('l1', [], ['a'], { a: 'bug' }, '2026-10-24T09:00:00Z'),
          lab('l2', ['a'], ['a', 'b'], { a: 'bug', b: 'ui' }, '2026-10-24T09:01:00Z'),
        ]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    expect(activitySentence('activity.labelsAdded|Alice|bug、ui')).toBeTruthy();
    cleanup();
    render(
      <Timeline
        issue={ISSUE}
        entries={[
          lab('l1', [], ['a'], { a: 'bug' }, '2026-10-24T09:00:00Z'),
          lab('l2', ['a'], [], { a: 'bug' }, '2026-10-24T09:01:00Z'),
        ]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    const line = document.querySelector('[data-activity="labels_changed"]');
    expect(line?.hasAttribute('data-reverted')).toBe(true);
    expect(line?.textContent).toContain('activity.reverted|Alice|field.labels');
  });

  it('shows the latest run as one chip that opens the transcript; a failed one offers retry', async () => {
    get.mockResolvedValue({ run: run({ id: 'r1' }), messages: [] });
    render(<LatestRunChip runs={[run({ id: 'r1', status: 'completed', started_at: '2026-10-24T09:00:00Z', completed_at: '2026-10-24T09:01:19Z' })]} onChanged={() => {}} />);
    const chip = document.querySelector('[data-latest-run="completed"]') as HTMLElement;
    expect(chip.textContent).toContain('status.completed');
    expect(chip.textContent).toContain('transcript');
    cleanup();
    post.mockResolvedValue({});
    render(<LatestRunChip runs={[run({ id: 'r2', status: 'failed' })]} onChanged={() => {}} />);
    expect(document.querySelector('[data-latest-run="failed"]')?.textContent).toContain('failedTag');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /retry/ }));
    });
    expect(post).toHaveBeenCalledWith('/team/v1/runs/r2/retry', { fresh: false });
  });

  it('the compact property strip shows status, priority, the assignee with a running dot, and the latest run', () => {
    get.mockResolvedValue([]);
    const issue = { ...ISSUE, status: 'todo', priority: 'high', labels: [], assignee_type: 'employee', assignee_id: 'e1' } as unknown as TeamIssue;
    render(
      <PropertyStrip
        issue={issue}
        runs={[run({ id: 'r1', status: 'running', started_at: '2026-10-24T09:00:00Z' })]}
        onChange={() => {}}
        onRunsChanged={() => {}}
      />,
    );
    const strip = document.querySelector('[data-property-strip]') as HTMLElement;
    expect(strip.textContent).toContain('Eve');
    expect(strip.querySelector('[data-latest-run="running"]')).toBeTruthy();
  });

  it('marks the error a failed run left under the employee as a run error, with retry', async () => {
    post.mockResolvedValue({});
    render(
      <Timeline
        issue={ISSUE}
        entries={[comment({ id: 'k1', thread_root_id: 'k1', author_type: 'employee', author_id: 'e1', type: 'system', content: 'fatal: x', source_run_id: 'r9' })]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    expect(document.querySelector('[data-system-comment]')?.textContent).toBe('comment.systemTag');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.retryRun' }));
    });
    expect(post).toHaveBeenCalledWith('/team/v1/runs/r9/retry', { fresh: false });
  });

  it('shows a notice the platform posted (author is system) as a plain comment, not a run error', () => {
    render(
      <Timeline
        issue={ISSUE}
        entries={[comment({ id: 'k3', thread_root_id: 'k3', author_type: 'system', author_id: '', type: 'system', content: '以下 @ 没有触发' })]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    expect(document.querySelector('[data-system-comment]')).toBeNull();
    expect(document.querySelector('[data-comment-content="k3"]')?.textContent).toContain('以下 @ 没有触发');
    expect(screen.queryByRole('button', { name: 'comment.showLog' })).toBeNull();
  });

  it('renders the platform sentence of a stuck-issue notice from its details, not the English content', () => {
    render(
      <Timeline
        issue={ISSUE}
        entries={[comment({ id: 'k4', thread_root_id: 'k4', author_type: 'system', author_id: '', type: 'system',
          content: 'This issue is stuck: ...', details: { text: 'escalation', status: 'in_progress' } })]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    const body = document.querySelector('[data-comment-content="k4"]')?.textContent ?? '';
    expect(body).toContain('platform.escalation');
    expect(body).not.toContain('This issue is stuck');
  });

  it('releases the retry button once the request returns, so the failed card does not spin forever', async () => {
    post.mockClear();
    post.mockResolvedValue({});
    render(
      <Timeline
        issue={ISSUE}
        entries={[comment({ id: 'k2', thread_root_id: 'k2', author_type: 'employee', author_id: 'e1', type: 'system', content: 'fatal: x', source_run_id: 'r8' })]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    const btn = () => screen.getByRole('button', { name: 'comment.retryRun' }) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(btn());
    });
    expect(btn().disabled).toBe(false);
    expect(btn().querySelector('.animate-spinner')).toBeNull();
    await act(async () => {
      fireEvent.click(btn());
    });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('merges identical run errors into the latest one marked ×N and folds the raw log', () => {
    const err = (id: string, at: string, run: string, content = 'fatal: unable to access') =>
      comment({ id, thread_root_id: id, author_type: 'employee', author_id: 'e1', type: 'system', content, source_run_id: run, created_at: at });
    render(
      <Timeline
        issue={ISSUE}
        entries={[
          err('k1', '2026-10-24T10:00:00Z', 'r1'),
          err('k2', '2026-10-24T10:05:00Z', 'r2'),
          err('k3', '2026-10-24T10:06:00Z', 'r3', 'something else'),
        ]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    expect(document.querySelectorAll('[data-system-comment]')).toHaveLength(2);
    expect(document.querySelector('[data-comment-id="k1"]')).toBeNull();
    const merged = document.querySelector('[data-comment-id="k2"]')!;
    expect(merged.querySelector('[data-repeat]')?.textContent).toBe('×2');
    expect(document.querySelector('[data-comment-id="k3"] [data-repeat]')).toBeNull();
    expect(screen.queryByText('fatal: unable to access')).toBeNull();
    fireEvent.click(within(merged as HTMLElement).getByRole('button', { name: 'comment.showLog' }));
    expect(screen.getByText('fatal: unable to access')).toBeTruthy();
  });
});

describe('run log layout', () => {
  it('lists the latest 3 ended runs and points to the timeline for the rest; the header sums runs and tokens', () => {
    const ended = (id: string, at: string, cost = 0) =>
      run({ id, status: 'completed', created_at: at, started_at: at, completed_at: at, usage: cost ? pricedUsage(100, 50, cost) : undefined });
    render(
      <ExecutionLog
        runs={[
          ended('r1', '2026-10-24T08:00:00Z', 0.5),
          ended('r2', '2026-10-24T09:00:00Z', 1),
          ended('r3', '2026-10-24T10:00:00Z'),
          ended('r4', '2026-10-24T11:00:00Z', 0.25),
        ]}
        onChanged={() => {}}
      />,
    );
    const ids = [...document.querySelectorAll('[data-run-id]')].map((el) => el.getAttribute('data-run-id'));
    expect(ids).toEqual(['r4', 'r3', 'r2']);
    expect(screen.getByText('openTimeline · moreRuns|1')).toBeTruthy();
    // 头部合计：4 次运行 · 三次有用量记录的 450 token；没有用量的那次行上写「—」，有用量的写 token
    expect(document.querySelector('[data-runs-total]')?.textContent).toBe('summaryRuns|4 · 450');
    expect(document.querySelector('[data-run-id="r3"]')?.textContent).toContain('—');
    expect(document.querySelector('[data-run-id="r2"]')?.textContent).toContain('150');
    expect(document.querySelector('[data-run-id="r2"]')?.getAttribute('title')).toContain('$1.00');
    expect(document.querySelectorAll('[data-run-cost-bars] [data-bar-status]')).toHaveLength(4);
  });

  it('ticks the elapsed time of a running row and the header counts what is active', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-24T10:01:00Z'));
    render(<ExecutionLog runs={[run({ id: 'live', started_at: '2026-10-24T10:00:00Z' })]} onChanged={() => {}} />);
    const timer = () => document.querySelector('[data-run-id="live"] [data-run-timer]')?.textContent;
    const before = timer();
    act(() => void vi.advanceTimersByTime(5000));
    expect(timer()).not.toBe(before);
    expect(document.querySelector('[data-active-count]')?.textContent).toBe('1');
    vi.useRealTimers();
  });

  it('opens the run history from the header total and switches the cumulative metric', async () => {
    render(
      <ExecutionLog
        runs={[run({ id: 'a', status: 'completed', started_at: '2026-10-24T09:00:00Z', completed_at: '2026-10-24T09:05:00Z', model: 'anthropic/foo-model-20250101', usage: pricedUsage(10, 5, 2) })]}
        onChanged={() => {}}
      />,
    );
    await act(async () => {
      fireEvent.click(document.querySelector('[data-runs-total]')!);
    });
    expect(screen.getByRole('dialog').textContent).toContain('timelineTitle');
    expect(document.querySelector('[data-stat="spent"]')?.textContent).toContain('$2.00');
    expect(document.querySelector('[data-timeline-run="a"]')?.textContent).toContain('foo-model');
    fireEvent.click(screen.getByText('viewCumulative'));
    fireEvent.click(screen.getByRole('button', { name: 'history.cost' }));
    expect(screen.getByRole('button', { name: 'history.cost' }).getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[data-view-panel="cumulative"]')?.textContent).toContain('$2.00');
    fireEvent.click(screen.getByRole('button', { name: 'history.work' }));
    expect(document.querySelector('[data-view-panel="cumulative"]')?.textContent).not.toContain('$2.00');
    expect(document.querySelector('[data-view-panel="cumulative"] svg')).toBeTruthy();
  });

  it('the run history opens with tokens as its first stat, and the header total is in tokens', async () => {
    render(
      <ExecutionLog
        runs={[run({ id: 'a', status: 'completed', started_at: '2026-10-24T09:00:00Z', completed_at: '2026-10-24T09:05:00Z', usage: pricedUsage(10, 5, 2) })]}
        onChanged={() => {}}
      />,
    );
    expect(document.querySelector('[data-runs-total]')?.textContent).toBe('summaryRuns|1 · 15');
    expect(document.querySelector('[data-run-id="a"]')?.textContent).toContain('15');
    await act(async () => {
      fireEvent.click(document.querySelector('[data-runs-total]')!);
    });
    await waitFor(() => expect(document.querySelector('[data-run-stats] [data-stat]')).toBeTruthy());
    expect(document.querySelector('[data-run-stats] [data-stat]')?.getAttribute('data-stat')).toBe('tokens');
  });

  it('turns a team tool result into one readable line', () => {
    expect(summarizeTeamResult('{"id":"tcmt_504e1234567890abcdef","author_id":"x","revision":1}', ft)).toBe('teamTool.result.done');
    expect(summarizeTeamResult('{"ok":true,"data":{"issues":[{},{}]}}', ft)).toBe('teamTool.result.list');
    expect(summarizeTeamResult('{"ok":false,"error":"nope"}', ft)).toBe('teamTool.result.failed');
    expect(summarizeTeamResult('plain text', ft)).toBe('plain text');
  });
});

describe('trigger preview chip', () => {
  it('says who will start and lists each employee with the reason; unticking skips it', async () => {
    post.mockImplementation(async (path: string) =>
      path.endsWith('/trigger-preview') ? { employees: [{ id: 'e1', name: 'Eve', source: 'mention', reason: '' }], blocked: [] } : { id: 'c12' },
    );
    render(<CommentComposer issue={ISSUE} runs={[]} parentId="root1" />);
    typeInto('comment.replyPlaceholder', 'go [@Eve](mention://employee/e1)');
    const chip = await screen.findByText('preview.willStartOne|Eve', {}, { timeout: 2000 });
    fireEvent.click(chip);
    expect(await screen.findByText(/^preview.source.mention/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    const send = post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments');
    expect(send?.[1]).toMatchObject({ parent_id: 'root1', suppress_employee_ids: ['e1'] });
  });
});

describe('in-issue find', () => {
  const findOn = (q: string) => ({ hitQuery: q }) as IssueFind;

  it('collects case-insensitive matches in text nodes, skipping inputs and [data-find-ignore]', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>Needle and needle</p><textarea>needle</textarea><div data-find-ignore><span>needle</span></div><b>NEEDLE</b>';
    const matches = collectTextMatches(root, 'needle');
    expect(matches.map((m) => [m.node.nodeValue, m.start])).toEqual([
      ['Needle and needle', 0],
      ['Needle and needle', 11],
      ['NEEDLE', 0],
    ]);
    expect(collectTextMatches(root, '')).toEqual([]);
  });

  it('shows matches in a long comment and keeps resolved replies hidden until the discussion is opened', () => {
    const long = Array.from({ length: 40 }, (_, i) => (i === 30 ? 'the Needle line' : `line ${i}`)).join('\n');
    const entries = [
      comment({ id: 'big', thread_root_id: 'big', content: long }),
      comment({ id: 'root', thread_root_id: 'root', content: 'question', resolved_at: '2026-10-24T11:00:00Z', created_at: '2026-10-24T10:01:00Z' }),
      comment({ id: 'reply', thread_root_id: 'root', parent_id: 'root', content: 'hidden needle reply', created_at: '2026-10-24T10:02:00Z' }),
    ];
    const ui = (q: string) => (
      <FindQueryProvider find={findOn(q)}>
        <Timeline issue={ISSUE} entries={entries} runs={[]} supplements={{}} onChanged={() => {}} />
      </FindQueryProvider>
    );
    const { rerender } = render(ui(''));
    expect(document.querySelector('[data-comment-content="big"]')).toBeNull();
    expect(document.querySelector('[data-comment-id="reply"]')).toBeNull();
    rerender(ui('needle'));
    expect(document.querySelector('[data-comment-content="big"]')).toBeTruthy();
    expect(document.querySelector('[data-comment-id="reply"]')).toBeNull();
    fireEvent.click(document.querySelector('[data-resolved-bar]')!);
    expect(document.querySelector('[data-comment-id="reply"]')).toBeTruthy();
    // 关掉查找恢复收起
    rerender(ui(''));
    expect(document.querySelector('[data-comment-content="big"]')).toBeNull();
  });
});

describe('ThreadMinimap', () => {
  const c = (over: Partial<TeamComment>) => comment(over) as unknown as TeamComment;

  it('flattens markdown to a one-line title', () => {
    expect(commentTitle('```\ncode\n```\n\n- **Fix** the [login](http://x) bug\nmore')).toBe('Fix the login bug');
  });

  it('opens with the overview tick, then a long tick per thread and a short one per reply; resolved threads keep only the root; nothing without threads or sub-issues', () => {
    const open = { root: c({ id: 'a', thread_root_id: 'a', content: 'first' }), replies: [c({ id: 'a1', thread_root_id: 'a', content: 'r1' })] };
    const resolved = {
      root: c({ id: 'b', thread_root_id: 'b', content: 'second', resolved_at: '2026-10-24T11:00:00Z' }),
      replies: [c({ id: 'b1', thread_root_id: 'b', content: 'r2' })],
    };
    expect(minimapItems([open, resolved]).map((i) => `${i.kind}:${i.comment.id}`)).toEqual(['thread:a', 'reply:a1', 'thread:b']);
    const scroller = document.createElement('div');
    const { rerender } = render(<ThreadMinimap issueTitle="Fix it" threads={[]} scroller={scroller} />);
    expect(document.querySelector('[data-thread-minimap]')).toBeNull();
    // 一条讨论也出（照 Multica #8135：概览总在最前）
    rerender(<ThreadMinimap issueTitle="Fix it" threads={[open]} scroller={scroller} />);
    expect([...document.querySelectorAll('[data-tick]')].map((e) => e.getAttribute('data-tick'))).toEqual(['overview', 'thread', 'reply']);
    rerender(<ThreadMinimap issueTitle="Fix it" threads={[open, resolved]} scroller={scroller} />);
    expect([...document.querySelectorAll('[data-tick]')].map((e) => e.getAttribute('data-tick'))).toEqual(['overview', 'thread', 'reply', 'thread']);
    expect(screen.getByRole('button', { name: 'threadNav.resolvedLabel|second' })).toBeTruthy();
  });

  it('with sub-issues the rail shows even without threads; the overview tick scrolls to the top, the sub-issues one calls onJump (照 Multica #8135)', () => {
    vi.useFakeTimers();
    try {
      const scroller = document.createElement('div');
      scroller.scrollTop = 300;
      const onJump = vi.fn();
      render(<ThreadMinimap issueTitle="Fix it" threads={[]} subIssues={{ done: 1, total: 3, onJump }} scroller={scroller} />);
      expect([...document.querySelectorAll('[data-tick]')].map((e) => e.getAttribute('data-tick'))).toEqual(['overview', 'subIssues']);
      fireEvent.click(screen.getByRole('button', { name: 'detail.subIssues' }));
      expect(onJump).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'threadNav.overview' }));
      expect(scroller.scrollTop).toBe(0);
      // 提纲里概览行写任务标题，子任务行带完成进度
      fireEvent.pointerEnter(screen.getByRole('button', { name: 'threadNav.overview' }));
      act(() => void vi.advanceTimersByTime(200));
      expect(document.querySelector('[data-outline-row="overview"]')?.textContent).toBe('Fix it');
      expect(document.querySelector('[data-outline-row="subIssues"]')?.textContent).toContain('1/3');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SubIssues', () => {
  const child = (id: string, over: Partial<TeamIssue> = {}) =>
    ({ id, space_id: 's1', identifier: id.toUpperCase(), title: `child ${id}`, status: 'todo', status_category: 'unstarted', priority: 'high', labels: [], properties: {}, ...over }) as TeamIssue;
  const data = { issues: [child('c1'), child('c2')], groups: [{ stage: null, total: 2, closed: 0, issue_ids: ['c1', 'c2'] }] };

  it('defaults every row property on and merges new keys into a stored preference', () => {
    expect(loadSubIssueDisplay().card).toEqual({ priority: true, labels: true, childProgress: true, dueDate: true, assignee: true });
    localStorage.setItem('team.subIssueDisplay', JSON.stringify({ card: { priority: false }, propertyIds: ['p1', 3] }));
    expect(loadSubIssueDisplay()).toEqual({
      card: { priority: false, labels: true, childProgress: true, dueDate: true, assignee: true },
      propertyIds: ['p1'],
    });
  });

  it('shows how many employees work on the children, and the display switches hide row properties and persist', async () => {
    get.mockImplementation(async (path: string) =>
      path.includes('/runs?status=active')
        ? [run({ id: 'r1', issue_id: 'c1', employee_id: 'e1', employee_name: 'Eve' }), run({ id: 'r2', issue_id: 'other', employee_id: 'e2', employee_name: 'Zed' })]
        : [],
    );
    render(
      <MemoryRouter>
        <SubIssues issue={ISSUE} data={data as never} />
      </MemoryRouter>,
    );
    const chip = await screen.findByTestId('sub-issues-working');
    expect(chip.textContent).toContain('filter.workingCount|1');
    expect(chip.getAttribute('title')).toBe('Eve');
    expect(screen.getAllByTestId('working-badge')).toHaveLength(1);
    // 行首优先级图标（悬停时让位给勾选框）；关掉「优先级」就不画
    expect(screen.getAllByTestId('sub-row-priority')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'detail.subIssueDisplay' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'card.priority' }));
    expect(screen.queryAllByTestId('sub-row-priority')).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem('team.subIssueDisplay')!).card.priority).toBe(false);
  });
});

describe('Timeline wakeup created wording', () => {
  // 照 Multica #9497：定时规则的说明自己带「唤醒」，不再套「设置了唤醒：」；条件 / 事件规则的句子不变
  const created = (id: string, wakeup: Record<string, unknown>): TimelineEntry => ({
    type: 'activity', id, issue_id: 'i1', actor_type: 'member', actor_id: 'u1', action: 'wakeup_created',
    details: { wakeup }, created_at: '2026-10-24T09:00:00Z',
  });
  const sentence = (prefix: string) =>
    screen.getByText((_, el) => el?.parentElement?.hasAttribute('data-activity') === true && !!el.textContent?.startsWith(prefix));

  it('timed rules say "scheduled" instead of "set a wakeup", condition rules keep the old sentence', () => {
    render(<Timeline issue={ISSUE} runs={[]} supplements={{}} onChanged={() => {}} entries={[
      created('timed', { id: 'w1', kind: 'at', condition: null, next_fire_at: '2026-10-24T06:00:00Z' }),
      created('cond', { id: 'w2', kind: 'event', condition: { type: 'issue_field', field: 'status', value: 'in_review' } }),
    ]} />);
    expect(sentence('activity.wakeupCreatedScheduled|Alice|at_time|')).toBeTruthy();
    expect(sentence('activity.wakeupCreated|Alice|cond.status|')).toBeTruthy();
    expect(screen.queryByText((_, el) => !!el?.textContent?.startsWith('activity.wakeupCreated|Alice|at_time'))).toBeNull();
  });
});
