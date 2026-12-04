// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get: vi.fn(async () => []), del: vi.fn(), patch: vi.fn() } }));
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

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

function systemError(): TimelineEntry {
  const base: TeamComment = {
    id: 'k2', issue_id: 'i1', space_id: 's1', author_type: 'employee', author_id: 'e1', content: 'fatal: x', type: 'system',
    parent_id: null, thread_root_id: 'k2', resolved_at: null, resolved_by_type: null, resolved_by_id: null, conclusion_comment_id: null,
    source_run_id: 'r8', revision: 1, deleted_at: null, created_at: '2026-10-24T10:00:00Z', updated_at: '2026-10-24T10:00:00Z',
    reactions: [], attachments: [],
  };
  return { ...base, type: 'comment', comment_type: base.type } as TimelineEntry;
}

beforeEach(() => {
  post.mockReset();
  teamQueryClient.clear();
});
afterEach(() => {
  cleanup();
  teamQueryClient.clear();
});

describe('运行报错评论上的「重试这次运行」', () => {
  it('点下去按钮马上不能再点，连点也只发出一次重试', async () => {
    let finish!: () => void;
    post.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    render(<Timeline issue={ISSUE} entries={[systemError()]} runs={[]} supplements={{}} onChanged={() => {}} />);
    const btn = screen.getByRole('button', { name: 'comment.retryRun' }) as HTMLButtonElement;
    fireEvent.click(btn);
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    fireEvent.click(btn);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith('/team/v1/runs/r8/retry', { fresh: false });

    await act(async () => finish());
    await waitFor(() => expect((screen.getByRole('button', { name: 'comment.retryRun' }) as HTMLButtonElement).disabled).toBe(false));
    expect(post).toHaveBeenCalledTimes(1);
  });
});
