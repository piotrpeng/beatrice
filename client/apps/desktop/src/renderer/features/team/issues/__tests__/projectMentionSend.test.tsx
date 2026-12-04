// @vitest-environment jsdom
// @项目：候选标「项目」、选中后是项目 chip、发出的是项目提及、不出现「发送后开始工作」、不带员工，点 chip 进项目详情。
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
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
    actorName: () => '',
  }),
}));

import { MentionChip } from '../../comments/MentionChip';
import { resetComposerPrefsForTest } from '../../comments/composerPrefs';
import { resetCommentDraftsForTest } from '../../comments/drafts';
import { CommentComposer } from '../detail/CommentComposer';
import type { TeamIssue } from '../types';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

// 服务端只对员工提及给出触发预览（员工会被叫醒）；项目提及不产生任何触发
const serverPreview = (body: string) => ({
  employees: body.includes('mention://employee/') ? [{ id: 'e1', name: 'Eve', source: 'mention', reason: '' }] : [],
  blocked: [],
});

const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

beforeEach(() => {
  localStorage.clear();
  resetCommentDraftsForTest();
  resetComposerPrefsForTest();
  post.mockReset();
  get.mockReset();
  patch.mockReset();
  post.mockImplementation(async (path: string, body: { content?: string }) =>
    path.endsWith('/trigger-preview') ? serverPreview(body.content ?? '') : { id: 'c1' },
  );
  get.mockResolvedValue({ issues: [] });
});
afterEach(cleanup);

describe('@ project mention', () => {
  it('lists the project as a 项目 candidate, picks it as a project chip, and sends it without waking an employee', async () => {
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText('comment.placeholder|Enter') as HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };
    act(() => box.editor.commands.insertContent('acc 见 @Apo'));

    const option = await screen.findByRole('option', { name: /Apollo/ });
    expect(option.textContent).toContain('mention.kind.project');
    fireEvent.mouseDown(option);

    await waitFor(() => expect(box.querySelector('[data-mention="project"]')?.textContent).toContain('Apollo'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(document.querySelector('[data-trigger-preview]')).toBeNull();

    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    });
    await waitFor(() => expect(post.mock.calls.some(([p]) => p === '/team/v1/issues/i1/comments')).toBe(true));
    const sent = post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments')![1] as { content: string };
    expect(sent.content).toContain('[Apollo](mention://project/p1)');
    expect(sent.content).not.toContain('mention://employee/');
    expect(post.mock.calls.some(([p]) => String(p).includes('/runs'))).toBe(false);
  });

  it('clicking the project chip opens the project page', async () => {
    let at = '';
    const Probe = () => {
      at = useLocation().pathname;
      return null;
    };
    render(
      <MemoryRouter initialEntries={['/team/s1/issues/i1']}>
        <Routes>
          <Route
            path="/team/:spaceId/issues/:issueId"
            element={
              <>
                <MentionChip kind="project" id="p1" label="Apollo" />
                <Probe />
              </>
            }
          />
          <Route path="*" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('link', { name: /Apollo/ }));
    await waitFor(() => expect(at).toMatch(/\/projects\/p1$/));
  });
});
