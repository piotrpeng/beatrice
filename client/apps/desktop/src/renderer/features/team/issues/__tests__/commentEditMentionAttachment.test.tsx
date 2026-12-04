// @vitest-environment jsdom
// 编辑评论（对应桌面 D-780）：编辑框里 @ 数字员工出发送后开始工作的预览；回形针选的文件进附件小条而不进正文；
// 保存的内容带结构化提及，文件作为普通附件挂到评论上。
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, patch, upload } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), patch: vi.fn(), upload: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, patch, upload, del: vi.fn(), put: vi.fn() } }));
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
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'admin', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: (t: string, id: string) => (({ 'employee:e1': 'Eve' }) as Record<string, string>)[`${t}:${id}`] ?? '',
  }),
}));

import { CommentComposer } from '../detail/CommentComposer';
import { resetComposerPrefsForTest } from '../../comments/composerPrefs';
import { resetCommentDraftsForTest } from '../../comments/drafts';
import { teamQueryClient } from '../../query/client';
import type { TeamComment, TeamIssue, TeamRun } from '../types';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;
const PREVIEW = { employees: [{ id: 'e1', name: 'Eve', source: 'mention', reason: '' }], blocked: [] };
const comment = { id: 'c7', issue_id: 'i1', parent_id: null, content: 'old text', revision: 3 } as TeamComment;
const run = (over: Partial<TeamRun>): TeamRun =>
  ({ id: 'live', employee_id: 'e1', employee_name: 'Eve', status: 'running', trigger_comment_id: null, ...over }) as TeamRun;

const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

beforeEach(() => {
  localStorage.clear();
  resetCommentDraftsForTest();
  resetComposerPrefsForTest();
  teamQueryClient.clear();
  post.mockReset();
  get.mockReset();
  patch.mockReset();
  upload.mockReset();
  get.mockResolvedValue({ issues: [] });
  post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? PREVIEW : { id: 'c7' }));
  patch.mockResolvedValue({ id: 'c7' });
  upload.mockResolvedValue({ id: 'b1', filename: 'acc-edit.txt', size_bytes: 3, content_type: 'text/plain' });
});
afterEach(cleanup);

describe('editing a comment: @ employee and a picked file', () => {
  it('@ 数字员工出发送后开始工作的预览；回形针的文件进附件小条不进正文；保存带结构化提及和普通附件', async () => {
    render(<CommentComposer issue={ISSUE} runs={[run({})]} editing={comment} onSent={() => {}} onCancel={() => {}} />);
    const box = screen.getByLabelText('action.edit') as HTMLElement & { editor: { commands: { focus: (at: 'end') => void; insertContent: (t: string) => void } } };
    act(() => {
      box.editor.commands.focus('end');
      box.editor.commands.insertContent(' acc 改过 @Ev');
    });
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Eve/ }));
    await waitFor(() => expect(box.querySelector('[data-mention="employee"]')).toBeTruthy());
    // 编辑框里 @ 了数字员工：下方出发送后开始工作的预览
    await screen.findByText('preview.willStartOne|Eve');

    // 回形针选的文件：进小条，正文里没有文件卡片
    const file = new File(['acc'], 'acc-edit.txt', { type: 'text/plain' });
    await act(async () => {
      fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
    });
    await waitFor(() => expect(document.querySelector('[data-attachment-chip="acc-edit.txt"]')).toBeTruthy());
    expect(box.querySelector('[data-file-card]')).toBeNull();
    await waitFor(() => expect((screen.getByRole('button', { name: 'action.save' }) as HTMLButtonElement).disabled).toBe(false));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'action.save' }));
    });
    expect(patch).toHaveBeenCalledTimes(1);
    const [path, body] = patch.mock.calls[0];
    expect(path).toBe('/team/v1/comments/c7');
    expect(body.content).toContain('(mention://employee/e1)');
    expect(body.content).not.toMatch(/attachment:\/\//);
    expect(body.attachment_ids).toEqual(['b1']);
    expect(body.inline_attachment_ids).toEqual([]);
  });
});
