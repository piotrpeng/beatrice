// @vitest-environment jsdom
// 运行中的员工：勾「停止并重新开始」后，发送按钮文案切为停止并发送（渲染层，mock 掉 API）。
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, patch } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), patch: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, patch, del: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    actorAvatar: () => undefined,
    spaceId: 's1',
    statuses: [],
    labels: [],
    properties: [],
    members: [{ user_id: 'u1', role: 'admin', username: 'alice', display_name: 'Alice' }],
    employees: [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true }],
    squads: [],
    projects: [{ id: 'p1', title: 'Apollo', icon: '🚀' }],
    loaded: true,
    me: { user_id: 'u1', role: 'admin', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: (t: string, id: string) => (({ 'member:u1': 'Alice', 'employee:e1': 'Eve' }) as Record<string, string>)[`${t}:${id}`] ?? '',
  }),
}));

import { MentionChip } from '../../comments/MentionChip';
import { teamQueryClient } from '../../query/client';
import { resetComposerPrefsForTest, setComposerPrefs } from '../../comments/composerPrefs';
import { resetCommentDraftsForTest } from '../../comments/drafts';
import { CommentComposer } from '../detail/CommentComposer';
import { chipMentions, mentionMarkdown, parseMentions } from '../mentions';
import type { TeamComment, TeamIssue, TeamRun } from '../types';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;
const PREVIEW = { employees: [{ id: 'e1', name: 'Eve', source: 'issue_assignee', reason: '' }], blocked: [] };

function typeInto(label: string, text: string): HTMLElement {
  const el = screen.getByLabelText(label) as HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };
  act(() => el.editor.commands.insertContent(text));
  return el;
}

// 编辑器聚焦会量光标位置，jsdom 没有布局
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

const run = (over: Partial<TeamRun>): TeamRun =>
  ({ id: 'live', employee_id: 'e1', employee_name: 'Eve', status: 'running', trigger_comment_id: null, ...over }) as TeamRun;

beforeEach(() => {
  localStorage.clear();
  resetCommentDraftsForTest();
  resetComposerPrefsForTest();
  teamQueryClient.clear();
  post.mockReset();
  get.mockReset();
  patch.mockReset();
  get.mockResolvedValue([]);
});
afterEach(cleanup);

describe('running employee: stop-and-restart label', () => {
  it('ticking "stop and start over" switches the send button to the stop-and-send label', async () => {
    post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? PREVIEW : { id: 'c1' }));
    render(<CommentComposer issue={ISSUE} runs={[run({})]} />);
    typeInto('comment.placeholder|Enter', 'actually do Y');
    await screen.findByLabelText('steer.restartOption|Eve', {}, { timeout: 2000 });
    expect(screen.getByRole('button', { name: 'comment.send' })).toBeTruthy();
    fireEvent.click(screen.getByLabelText('steer.restartOption|Eve'));
    expect(screen.queryByRole('button', { name: 'comment.send' })).toBeNull();
    expect(screen.getByRole('button', { name: 'steer.restartSend' })).toBeTruthy();
  });
});
