// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

import { teamQueryClient } from '../../query/client';
import { createRealtimeSync } from '../../query/realtime';
import { InlineRunBlock, inlineRunsOf } from '../detail/InlineRunBlock';
import { Timeline } from '../detail/Timeline';
import type { TeamComment, TeamIssue, TeamRunMessage, TimelineEntry } from '../types';
import { makeRun } from './runFixtures';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

function comment(over: Partial<TeamComment>): TimelineEntry {
  const base: TeamComment = {
    id: 'c', issue_id: 'i1', space_id: 's1', author_type: 'member', author_id: 'u1', content: 'hello', type: 'comment',
    parent_id: null, thread_root_id: 'c', resolved_at: null, resolved_by_type: null, resolved_by_id: null, conclusion_comment_id: null,
    source_run_id: null, revision: 1, deleted_at: null, created_at: '2026-10-24T10:00:00Z', updated_at: '2026-10-24T10:00:00Z',
    reactions: [], attachments: [], ...over,
  };
  return { ...base, type: 'comment', comment_type: base.type } as TimelineEntry;
}

const sync = createRealtimeSync(teamQueryClient);
/** 服务端每条消息一个 run:message 事件 */
const pushMessage = (m: TeamRunMessage) => act(() => sync.handle({ type: 'run:message', space_id: 's1', payload: { ...m, issue_id: 'i1', chat_id: null } } as never));
const msg = (seq: number, over: Partial<TeamRunMessage>): TeamRunMessage => ({
  run_id: 'r1', seq, type: 'text', tool: null, call_id: null, content: null, input: null, output: null, ...over,
});

beforeEach(() => {
  post.mockReset().mockResolvedValue({});
  get.mockReset().mockResolvedValue([]);
  teamQueryClient.clear();
});
afterEach(cleanup);

describe('inlineRunsOf', () => {
  it('keeps live runs, skips deferred / finished ones, and keeps a failure only when nothing else offers a retry', () => {
    const runs = [
      makeRun({ id: 'q', status: 'queued', created_at: '2026-10-24T10:00:02Z' }),
      makeRun({ id: 'd', status: 'deferred', employee_id: 'e2', created_at: '2026-10-24T10:00:01Z' }),
      makeRun({ id: 'ok', status: 'completed', employee_id: 'e3', created_at: '2026-10-24T10:00:00Z' }),
      makeRun({ id: 'f1', status: 'failed', employee_id: 'e4', created_at: '2026-10-24T09:00:00Z' }),
      makeRun({ id: 'f2', status: 'failed', employee_id: 'e5', created_at: '2026-10-24T09:00:00Z' }),
      makeRun({ id: 'old', status: 'failed', employee_id: 'e6', created_at: '2026-10-24T08:00:00Z' }),
      makeRun({ id: 'new', status: 'running', employee_id: 'e6', created_at: '2026-10-24T08:30:00Z' }),
    ];
    expect(inlineRunsOf(runs, new Set(['f2'])).map((r) => r.id)).toEqual(['new', 'f1', 'q']);
  });
});

describe('Timeline inline run block', () => {
  const entries = [comment({ id: 'root', thread_root_id: 'root' }), comment({ id: 'reply', thread_root_id: 'root', parent_id: 'root', created_at: '2026-10-24T10:01:00Z' })];

  it('puts the block above the reply box of the thread that triggered it, and the rest at the end', () => {
    const runs = [
      makeRun({ id: 'r1', status: 'running', trigger_comment_id: 'reply' }),
      makeRun({ id: 'r2', status: 'queued', employee_id: 'e2', employee_name: 'Bob', trigger_comment_id: null }),
    ];
    render(<Timeline issue={ISSUE} entries={entries} runs={runs} supplements={{}} onChanged={() => {}} />);
    const thread = document.querySelector('[data-thread="root"]')!;
    expect(thread.querySelector('[data-inline-run="r1"]')).toBeTruthy();
    expect(thread.querySelector('[data-inline-run="r2"]')).toBeNull();
    expect(document.querySelector('[data-inline-runs-loose] [data-inline-run="r2"]')).toBeTruthy();
  });

  it('does not repeat the retry that the 「run failed」 system comment already offers', () => {
    const sys = comment({ id: 'sys', thread_root_id: 'sys', author_type: 'system', source_run_id: 'rf' });
    const runs = [makeRun({ id: 'rf', status: 'failed', trigger_comment_id: 'root' })];
    render(<Timeline issue={ISSUE} entries={[...entries, sys]} runs={runs} supplements={{}} onChanged={() => {}} />);
    expect(document.querySelector('[data-inline-run]')).toBeNull();
  });

  it('offers a retry on a failed run that has no system comment', async () => {
    const runs = [makeRun({ id: 'rf', status: 'failed', trigger_comment_id: 'root', failure_reason: 'agent_error', error: 'boom' })];
    render(<Timeline issue={ISSUE} entries={entries} runs={runs} supplements={{}} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/team/v1/runs/rf/retry', { fresh: false }));
  });

  it('offers a retry in a new session next to the plain retry, and sends fresh only for that one', async () => {
    const runs = [makeRun({ id: 'rf', status: 'failed', trigger_comment_id: 'root', failure_reason: 'agent_error', error: 'boom' })];
    render(<Timeline issue={ISSUE} entries={entries} runs={runs} supplements={{}} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'retryFresh' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/team/v1/runs/rf/retry', { fresh: true }));
  });

  it('locks the retry button as soon as it is clicked and releases it only if the call fails', async () => {
    let fail!: (e: Error) => void;
    post.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const runs = [makeRun({ id: 'rf', status: 'failed', trigger_comment_id: 'root', failure_reason: 'agent_error', error: 'boom' })];
    render(<Timeline issue={ISSUE} entries={entries} runs={runs} supplements={{}} onChanged={() => {}} />);
    const button = screen.getByRole('button', { name: 'retry' }) as HTMLButtonElement;
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(true));
    expect(post).toHaveBeenCalledTimes(1);
    await act(async () => fail(new Error('boom')));
    await waitFor(() => expect((screen.getByRole('button', { name: 'retry' }) as HTMLButtonElement).disabled).toBe(false));
  });
});

describe('InlineRunBlock', () => {
  it('shows the queue state without loading steps', () => {
    render(<InlineRunBlock run={makeRun({ id: 'r1', status: 'queued' })} onChanged={() => {}} />);
    expect(screen.getByRole('region', { name: 'inline.label|Eve' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('inline.queued');
    expect(get).not.toHaveBeenCalledWith(expect.stringContaining('/messages'));
  });

  it('says the node is busy when the run waits for node memory', () => {
    render(<InlineRunBlock run={makeRun({ id: 'r1', status: 'queued', wait_reason: 'node_busy' })} onChanged={() => {}} />);
    expect(screen.getByRole('status').textContent).toBe('inline.nodeBusy');
  });

  it('says the goal is paused when the run waits for its goal to resume', () => {
    render(<InlineRunBlock run={makeRun({ id: 'r1', status: 'queued', wait_reason: 'goal_paused' })} onChanged={() => {}} />);
    expect(screen.getByRole('status').textContent).toBe('inline.goalPaused');
  });

  it('follows the latest step from run:message, dedupes by seq, and expands the step list', async () => {
    get.mockResolvedValue([msg(1, { type: 'thinking', content: 'plan the work' })]);
    render(<InlineRunBlock run={makeRun({ id: 'r1', status: 'running', started_at: '2026-10-24T10:00:00Z' })} onChanged={() => {}} />);
    await waitFor(() => expect(get).toHaveBeenCalledWith('/team/v1/runs/r1/messages?after=0'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('plan the work'));
    expect(document.querySelector('[data-inline-timer]')).toBeTruthy();

    pushMessage(msg(2, { type: 'text', content: 'writing the patch' }));
    pushMessage(msg(2, { type: 'text', content: 'writing the patch' }));
    pushMessage(msg(9, { run_id: 'other', content: 'not mine' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('writing the patch'));

    const toggle = screen.getByRole('button', { name: /inline.viewActivity/ });
    expect(toggle.textContent).toContain('inline.steps|2');
    fireEvent.click(toggle);
    expect(document.querySelectorAll('[data-inline-steps] [data-seq]')).toHaveLength(2);
    expect(screen.getByRole('button', { name: /inline.fullLog/ })).toBeTruthy();
  });

  it('lists each step on one line, folds repeated tool calls, and opens a step in place', async () => {
    const call = (seq: number, id: string) => [
      msg(seq, { type: 'tool_use', tool: 'mcp__kwork_team__call_tool', call_id: `c${seq}`, input: { name: 'issue_get', args: { issue_id: id } } }),
      msg(seq + 1, { type: 'tool_result', call_id: `c${seq}`, output: '{"ok":true}' }),
    ];
    get.mockResolvedValue([msg(1, { content: '结论：开工\n第二段细节' }), ...call(2, 'ACM-1'), ...call(4, 'ACM-2'), ...call(6, 'ACM-3')]);
    render(<InlineRunBlock run={makeRun({ id: 'r1', status: 'running' })} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /inline.viewActivity/ }));
    await waitFor(() => expect(document.querySelectorAll('[data-inline-steps] > [role="list"] > [role="listitem"]')).toHaveLength(2));

    const reply = await screen.findByRole('button', { name: /结论：开工/ });
    expect(reply.textContent).not.toContain('第二段细节');
    fireEvent.click(reply);
    expect(document.querySelector('[data-inline-steps]')!.textContent).toContain('第二段细节');

    const group = screen.getByRole('button', { name: /ACM-1、ACM-2、ACM-3/ });
    expect(group.textContent).toContain('inline.steps|3');
    fireEvent.click(group);
    expect(document.querySelectorAll('[data-type="group"] [role="listitem"]')).toHaveLength(3);
  });

  it('stops the run after the confirm and shows the stopping state', async () => {
    render(<InlineRunBlock run={makeRun({ id: 'r1', status: 'running' })} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'stop' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/team/v1/runs/r1/cancel'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'inline.stopping' }).hasAttribute('disabled')).toBe(true));
  });
});
