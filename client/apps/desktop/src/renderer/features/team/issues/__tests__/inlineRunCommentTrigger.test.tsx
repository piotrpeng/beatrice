// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post: vi.fn(async () => ({})), get: vi.fn(async () => []), del: vi.fn(), patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    actorAvatar: () => undefined, spaceId: 's1', statuses: [], labels: [], properties: [],
    members: [{ user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' }],
    employees: [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true }],
    squads: [], projects: [], loaded: true,
    me: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' },
    refresh: () => {}, status: () => undefined, actorName: () => 'Alice',
  }),
}));

import { teamQueryClient } from '../../query/client';
import { Timeline } from '../detail/Timeline';
import type { TeamComment, TeamIssue, TimelineEntry } from '../types';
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

afterEach(() => {
  cleanup();
  teamQueryClient.clear();
});

describe('评论 @ 员工叫起的运行块', () => {
  const entries = [comment({ id: 'root', thread_root_id: 'root' }), comment({ id: 'reply', thread_root_id: 'root', parent_id: 'root', created_at: '2026-10-24T10:01:00Z' })];

  it('运行块在触发评论所在的那串里；运行停掉后块消失', () => {
    const running = [makeRun({ id: 'r1', status: 'running', trigger_comment_id: 'root' })];
    const { container, rerender } = render(<Timeline issue={ISSUE} entries={entries} runs={running} supplements={{}} onChanged={() => {}} />);
    const thread = container.querySelector('[data-thread="root"]')!;
    expect(thread.querySelector('[data-inline-run="r1"]')).toBeTruthy();
    expect(container.querySelectorAll('[data-inline-run]').length).toBe(1);
    expect(container.querySelector('[data-inline-runs-loose]')?.querySelector('[data-inline-run]')).toBeFalsy();

    const stopped = [makeRun({ id: 'r1', status: 'cancelled', trigger_comment_id: 'root' })];
    rerender(<Timeline issue={ISSUE} entries={entries} runs={stopped} supplements={{}} onChanged={() => {}} />);
    expect(container.querySelector('[data-inline-run]')).toBeNull();
  });
});
