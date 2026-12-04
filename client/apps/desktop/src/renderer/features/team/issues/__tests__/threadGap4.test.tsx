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
import { foldAllThreads, resetThreadFoldForTest, toggleThreadFold, unfoldAllThreads } from '../detail/threadFold';
import { applyResolution, reuseEntries, toCommentEntry, upsertComment } from '../detail/timelineEdits';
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

describe('timelineEdits', () => {
  it('upsertComment 把返回的评论并进时间线、按 id 去重，回复落在已解决的串里同时重开它', () => {
    const root = entry({ id: 'r', thread_root_id: 'r', resolved_at: '2026-10-24T11:00:00Z', conclusion_comment_id: 'x' });
    const reply = raw({ id: 'n', parent_id: 'r', thread_root_id: 'r', created_at: '2026-10-24T12:00:00Z' });
    const once = upsertComment([root], reply);
    expect(once.map((e) => e.id)).toEqual(['r', 'n']);
    expect(once[0]).toMatchObject({ resolved_at: null, conclusion_comment_id: null });
    expect(once[1]).toMatchObject({ type: 'comment', comment_type: 'comment' });
    const twice = upsertComment(once, { ...reply, content: 'edited' });
    expect(twice).toHaveLength(2);
    expect((twice[1] as TeamComment).content).toBe('edited');
  });

  it('applyResolution 只改那一串的首条；传 null 清掉结论', () => {
    const a = entry({ id: 'a', thread_root_id: 'a' });
    const b = entry({ id: 'b', thread_root_id: 'b' });
    const next = applyResolution([a, b], 'a', { resolved_at: 't', resolved_by_type: 'member', resolved_by_id: 'u1', conclusion_comment_id: 'z' });
    expect(next[0]).toMatchObject({ resolved_at: 't', conclusion_comment_id: 'z' });
    expect(next[1]).toBe(b);
    expect(applyResolution(next, 'a', null)[0]).toMatchObject({ resolved_at: null, conclusion_comment_id: null });
  });

  it('reuseEntries 内容没变就沿用旧引用，全部没变返回旧数组', () => {
    const prev: TimelineEntry[] = [entry({ id: 'a', thread_root_id: 'a' }), entry({ id: 'b', thread_root_id: 'b' })];
    const same = JSON.parse(JSON.stringify(prev)) as TimelineEntry[];
    expect(reuseEntries(prev, same)).toBe(prev);
    const changed = [same[0], { ...same[1], content: 'x' } as TimelineEntry];
    const out = reuseEntries(prev, changed);
    expect(out).not.toBe(prev);
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).not.toBe(prev[1]);
  });
});

describe('threadFold 存储', () => {
  it('按任务记住，批量收起 / 展开，刷新后还在', () => {
    toggleThreadFold('i1', 'a');
    expect(JSON.parse(localStorage.getItem('kwork.team.threadFold.v1')!)).toEqual({ i1: ['a'] });
    toggleThreadFold('i1', 'a');
    expect(localStorage.getItem('kwork.team.threadFold.v1')).toBe('{}');
    toggleThreadFold('i2', 'z');
    unfoldAllThreads('i1');
    expect(JSON.parse(localStorage.getItem('kwork.team.threadFold.v1')!)).toEqual({ i2: ['z'] });
  });
});

function Harness({ initial, withEdits = true }: { initial: TimelineEntry[]; withEdits?: boolean }) {
  const [entries, setEntries] = useState(initial);
  return (
    <Timeline
      issue={ISSUE}
      entries={entries}
      runs={[]}
      supplements={{}}
      onChanged={() => {}}
      onComment={withEdits ? (c) => setEntries((p) => upsertComment(p, c)) : undefined}
      onUpdate={withEdits ? setEntries : undefined}
    />
  );
}

const thread = () => [
  entry({ id: 'root', thread_root_id: 'root', content: 'question here', created_at: '2026-10-24T10:00:00Z' }),
  entry({ id: 'r1', parent_id: 'root', thread_root_id: 'root', content: 'first reply', created_at: '2026-10-24T10:01:00Z' }),
  entry({ id: 'r2', parent_id: 'root', thread_root_id: 'root', content: 'second reply', created_at: '2026-10-24T10:02:00Z' }),
];

describe('整串收起', () => {
  it('收起后只剩头部：预览 + 回复数，展开回来，状态记在本机', () => {
    render(<Harness initial={thread()} />);
    expect(screen.getByText('second reply')).toBeTruthy();
    fireEvent.click(document.querySelector('[data-thread-fold]')!);
    expect(screen.queryByText('second reply')).toBeNull();
    expect(document.querySelector('[data-thread-preview]')?.textContent).toBe('question here');
    expect(document.querySelector('[data-thread-replies]')?.textContent).toContain('2');
    expect(JSON.parse(localStorage.getItem('kwork.team.threadFold.v1')!)).toEqual({ i1: ['root'] });
    fireEvent.click(document.querySelector('[data-thread-fold]')!);
    expect(screen.getByText('second reply')).toBeTruthy();
  });

  it('命令面板的收起全部 / 展开全部作用在当前任务的所有串', () => {
    render(<Harness initial={[...thread(), entry({ id: 'other', thread_root_id: 'other', content: 'another', created_at: '2026-10-24T11:00:00Z' })]} />);
    act(() => foldAllThreads('i1'));
    expect(document.querySelectorAll('[data-thread-preview]')).toHaveLength(2);
    act(() => unfoldAllThreads('i1'));
    expect(document.querySelectorAll('[data-thread-preview]')).toHaveLength(0);
    expect(screen.getByText('second reply')).toBeTruthy();
  });

  it('评论头部吸顶（带不透明底），收起时不吸顶', () => {
    render(<Harness initial={thread()} />);
    const header = document.querySelector('[data-comment-id="root"] [data-comment-header]')!;
    expect(header.className).toContain('sticky');
    expect(header.className).toContain('top-0');
    fireEvent.click(document.querySelector('[data-thread-fold]')!);
    expect(document.querySelector('[data-comment-id="root"] [data-comment-header]')!.className).not.toContain('sticky');
  });
});

describe('设为结论 / 重新打开乐观', () => {
  const open = async (id: string, label: string) => {
    fireEvent.contextMenu(document.querySelector(`[data-comment-id="${id}"]`)!, { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByText(label));
  };

  it('先变后同步：请求还没回来，界面已经显示已解决', async () => {
    let done!: () => void;
    post.mockImplementation(() => new Promise<void>((r) => (done = r)));
    render(<Harness initial={thread()} />);
    await open('r1', 'comment.markConclusion');
    expect(await screen.findByText(/comment\.resolvedBy/)).toBeTruthy();
    expect(screen.queryByText('second reply')).toBeNull();
    await act(async () => done());
    expect(toastError).not.toHaveBeenCalled();
  });

  it('失败回滚并弹 toast', async () => {
    post.mockRejectedValue(new Error('boom'));
    render(<Harness initial={thread()} />);
    await open('r1', 'comment.markConclusion');
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(screen.queryByText(/comment\.resolvedBy/)).toBeNull();
    expect(screen.getByText('second reply')).toBeTruthy();
  });
});

describe('编辑保存 / 重新打开立刻可见（acc）', () => {
  it('saving an edit shows the new text as soon as the save lands, the old text is gone', async () => {
    patch.mockResolvedValue(raw({ id: 'r1', parent_id: 'root', thread_root_id: 'root', content: 'edited reply', revision: 2, created_at: '2026-10-24T10:01:00Z' }));
    render(<Harness initial={thread()} />);
    fireEvent.contextMenu(document.querySelector('[data-comment-id="r1"]')!, { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByText('action.edit'));
    const ed = (await screen.findByLabelText('action.edit')) as HTMLElement & { editor: { commands: { clearContent: (x?: boolean) => void; insertContent: (t: string) => void } } };
    act(() => {
      ed.editor.commands.clearContent(true);
      ed.editor.commands.insertContent('edited reply');
    });
    fireEvent.click(screen.getByRole('button', { name: 'action.save' }));
    await waitFor(() => expect(screen.getByText('edited reply')).toBeTruthy());
    expect(screen.queryByText('first reply')).toBeNull();
    expect(patch).toHaveBeenCalledWith('/team/v1/comments/r1', expect.objectContaining({ content: 'edited reply', expected_revision: 1 }));
  });

  it('reopening a resolved thread brings its replies back at once', async () => {
    del.mockResolvedValue(undefined);
    const resolvedThread = [
      entry({
        id: 'root',
        thread_root_id: 'root',
        content: 'question here',
        resolved_at: '2026-10-24T11:00:00Z',
        resolved_by_type: 'member',
        resolved_by_id: 'u1',
        conclusion_comment_id: 'r1',
      }),
      entry({ id: 'r1', parent_id: 'root', thread_root_id: 'root', content: 'the conclusion', created_at: '2026-10-24T10:01:00Z' }),
      entry({ id: 'r2', parent_id: 'root', thread_root_id: 'root', content: 'hidden reply', created_at: '2026-10-24T10:02:00Z' }),
    ];
    render(<Harness initial={resolvedThread} />);
    expect(screen.queryByText('hidden reply')).toBeNull();
    fireEvent.contextMenu(document.querySelector('[data-comment-id="root"]')!, { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByText('comment.reopen'));
    expect(screen.getByText('hidden reply')).toBeTruthy();
    expect(screen.queryByText(/comment\.resolvedBy/)).toBeNull();
  });
});

describe('表情回应按人切换（acc）', () => {
  const reacted = (actor: string) =>
    entry({ id: 'root', thread_root_id: 'root', content: 'q', reactions: [{ emoji: '👍', actor_type: 'member', actor_id: actor }] as TeamComment['reactions'] });

  it('pressing a reaction you already gave removes it', async () => {
    del.mockResolvedValue(undefined);
    render(<Harness initial={[reacted('u1')]} />);
    const chip = screen.getByRole('button', { name: /👍\s*1/ });
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(chip);
    await waitFor(() => expect(del).toHaveBeenCalledWith('/team/v1/comments/root/reactions', { emoji: '👍' }));
    expect(post).not.toHaveBeenCalled();
  });

  it('pressing someone else\'s reaction adds yours', async () => {
    post.mockResolvedValue(undefined);
    render(<Harness initial={[reacted('u2')]} />);
    const chip = screen.getByRole('button', { name: /👍\s*1/ });
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(chip);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/team/v1/comments/root/reactions', { emoji: '👍' }));
    expect(del).not.toHaveBeenCalled();
  });
});
