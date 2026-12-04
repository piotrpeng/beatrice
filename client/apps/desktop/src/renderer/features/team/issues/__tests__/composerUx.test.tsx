// @vitest-environment jsdom
// 评论框：编辑走同一个评论框、停止并重新开始、回复运行中员工的默认方式、@项目、边打边转任务编号、悬停卡片。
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
import { CommentEditor } from '../../comments/CommentEditor';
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

describe('rich text in the comment box', () => {
  type Ed = HTMLElement & { editor: { commands: { insertContent: (t: unknown) => void; focus: (at: string) => void }; getJSON: () => { content: { type: string; content?: unknown[] }[] } } };
  const list = (text: string) => ({
    type: 'bulletList',
    content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }],
  });

  it('Enter inside a list continues the list instead of sending; Enter on a plain line sends', async () => {
    post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? PREVIEW : { id: 'c1' }));
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText('comment.placeholder|Enter') as Ed;
    act(() => {
      box.editor.commands.focus('end');
      box.editor.commands.insertContent(list('first'));
    });
    fireEvent.keyDown(box, { key: 'Enter' });
    const bullets = box.editor.getJSON().content.find((n) => n.type === 'bulletList');
    expect(bullets?.content).toHaveLength(2);
    expect(post.mock.calls.some(([p]) => String(p).endsWith('/comments'))).toBe(false);
  });

  it('sends the typed list as Markdown', async () => {
    post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? PREVIEW : { id: 'c1' }));
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText('comment.placeholder|Enter') as Ed;
    act(() => {
      box.editor.commands.focus('end');
      box.editor.commands.insertContent(list('first'));
    });
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    });
    await waitFor(() => expect(post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments')?.[1]).toMatchObject({ content: '- first' }));
  });
});

describe('project mentions', () => {
  it('are structured links without @ and render as project chips', () => {
    const md = mentionMarkdown('project', 'p1', 'Apollo');
    expect(md).toBe('[Apollo](mention://project/p1)');
    expect(parseMentions(`see ${md}`)).toEqual([{ kind: 'project', id: 'p1', label: 'Apollo' }]);
    expect(chipMentions(md)).toBe('[Apollo](https://mention.kwork.invalid/project/p1)');
    render(<MentionChip kind="project" id="p1" label="Old" />);
    expect(document.querySelector('[data-mention="project"]')?.textContent).toBe('🚀Apollo');
  });

  it('are offered in the @ list once you type, and insert a project mention', async () => {
    post.mockResolvedValue({ employees: [], blocked: [] });
    get.mockResolvedValue({ issues: [] });
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('comment.placeholder|Enter', 'see @apo');
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Apollo/ }));
    await waitFor(() => expect(box.querySelector('[data-mention="project"]')).toBeTruthy());
  });
});

describe('employee mentions from the @ list', () => {
  it('pick an employee into a chip, and the sent comment carries the mention link', async () => {
    post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? PREVIEW : { id: 'c1' }));
    get.mockResolvedValue({ issues: [] });
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('comment.placeholder|Enter', 'ping @Ev');
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Eve/ }));
    await waitFor(() => expect(box.querySelector('[data-mention="employee"]')).toBeTruthy());
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    });
    await waitFor(() =>
      expect(String(post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments')?.[1]?.content)).toContain('mention://employee/e1'),
    );
  });
});

describe('running employee: steer / after this turn / stop and start over', () => {
  it('stops the run first, then sends without steering, when "stop and start over" is ticked', async () => {
    post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? PREVIEW : { id: 'c1' }));
    render(<CommentComposer issue={ISSUE} runs={[run({})]} />);
    typeInto('comment.placeholder|Enter', 'actually do Y');
    fireEvent.click(await screen.findByLabelText('steer.restartOption|Eve', {}, { timeout: 2000 }));
    expect((screen.getByLabelText('steer.option|Eve') as HTMLInputElement).checked).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'steer.restartSend' }));
    });
    const paths = post.mock.calls.map(([p]) => p).filter((p) => !String(p).endsWith('/trigger-preview'));
    expect(paths).toEqual(['/team/v1/runs/live/cancel', '/team/v1/issues/i1/comments']);
    expect(post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments')?.[1]).toMatchObject({ steer_run_ids: [] });
  });

  it('keeps the draft when the run cannot be stopped', async () => {
    post.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-preview')) return PREVIEW;
      if (path.endsWith('/cancel')) throw new Error('boom');
      return { id: 'c1' };
    });
    render(<CommentComposer issue={ISSUE} runs={[run({ status: 'dispatched' })]} />);
    typeInto('comment.placeholder|Enter', 'redo');
    // 刚领走还没跑起来：不能织进，只能停止重来或等这一轮
    fireEvent.click(await screen.findByLabelText('steer.restartOption|Eve', {}, { timeout: 2000 }));
    expect(screen.queryByLabelText('steer.option|Eve')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'steer.restartSend' }));
    });
    expect(screen.getByText('steer.restartFailed')).toBeTruthy();
    expect(post).not.toHaveBeenCalledWith('/team/v1/issues/i1/comments', expect.anything());
  });

  it('defaults to "after this turn" when the personal preference says so', async () => {
    setComposerPrefs({ runningReply: 'after_run' });
    post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? PREVIEW : { id: 'c1' }));
    render(<CommentComposer issue={ISSUE} runs={[run({})]} />);
    typeInto('comment.placeholder|Enter', 'later is fine');
    const steer = (await screen.findByLabelText('steer.option|Eve', {}, { timeout: 2000 })) as HTMLInputElement;
    expect(steer.checked).toBe(false);
    expect(screen.getByText('steer.afterRunHint|Eve')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    expect(post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments')?.[1]).toMatchObject({ steer_run_ids: [] });
  });

  it('a reply only steers the run its own thread started by default', async () => {
    post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? PREVIEW : { id: 'c1' }));
    const { unmount } = render(<CommentComposer issue={ISSUE} runs={[run({ trigger_comment_id: 'other' })]} parentId="root1" />);
    typeInto('comment.replyPlaceholder', 'hm');
    expect(((await screen.findByLabelText('steer.option|Eve', {}, { timeout: 2000 })) as HTMLInputElement).checked).toBe(false);
    unmount();
    resetCommentDraftsForTest();
    render(<CommentComposer issue={ISSUE} runs={[run({ trigger_comment_id: 'root1' })]} parentId="root1" />);
    typeInto('comment.replyPlaceholder', 'hm');
    expect(((await screen.findByLabelText('steer.option|Eve', {}, { timeout: 2000 })) as HTMLInputElement).checked).toBe(true);
  });
});

describe('editing a comment', () => {
  const comment = {
    id: 'c7',
    issue_id: 'i1',
    parent_id: null,
    content: 'old text',
    revision: 3,
  } as TeamComment;

  it('uses the same composer: preview for the edit, extra attachments and unticked employees go with the save', async () => {
    post.mockResolvedValue(PREVIEW);
    patch.mockResolvedValue({ id: 'c7' });
    const onSent = vi.fn();
    render(<CommentComposer issue={ISSUE} runs={[run({})]} editing={comment} onSent={onSent} onCancel={() => {}} />);
    const box = screen.getByLabelText('action.edit') as HTMLElement & {
      editor: { commands: { focus: (at: 'end') => void; insertContent: (t: string) => void } };
    };
    expect(box.textContent).toBe('old text');
    act(() => {
      box.editor.commands.focus('end');
      box.editor.commands.insertContent(' more');
    });
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/team/v1/issues/i1/comments/trigger-preview', {
        content: 'old text more',
        parent_id: null,
        editing_comment_id: 'c7',
      }),
    );
    // 编辑不织进、不停止运行
    await screen.findByText('preview.willStartOne|Eve');
    expect(screen.queryByLabelText('steer.option|Eve')).toBeNull();
    expect(screen.queryByLabelText('steer.restartOption|Eve')).toBeNull();
    fireEvent.click(screen.getByText('preview.willStartOne|Eve'));
    fireEvent.click(await screen.findByRole('checkbox'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'action.save' }));
    });
    expect(patch).toHaveBeenCalledWith('/team/v1/comments/c7', {
      content: 'old text more',
      expected_revision: 3,
      attachment_ids: [],
      inline_attachment_ids: [],
      suppress_employee_ids: ['e1'],
    });
    expect(onSent).toHaveBeenCalled();
  });
});

describe('issue identifiers turn into chips as you type', () => {
  it('replaces a finished identifier with an issue mention', async () => {
    post.mockResolvedValue({ employees: [], blocked: [] });
    get.mockImplementation(async (path: string) =>
      path.startsWith('/team/v1/spaces/s1/issues?q=ACM-5') ? { issues: [{ id: 'i5', identifier: 'ACM-5' }] } : null,
    );
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('comment.placeholder|Enter', 'see ACM-5 ');
    typeInto('comment.placeholder|Enter', 'and OTHER-2 ');
    await waitFor(() => expect(box.querySelector('[data-mention="issue"]')).toBeTruthy());
    // 别的前缀不查
    expect(get.mock.calls.some(([p]) => String(p).includes('OTHER-2'))).toBe(false);
    expect(box.textContent).toContain('OTHER-2');
  });
});

describe('hover cards', () => {
  it('opens an issue card after hovering the chip', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      get.mockImplementation(async (path: string) =>
        path === '/team/v1/issues/i2'
          ? { id: 'i2', identifier: 'ACM-2', title: 'Fix the thing', status: 'todo', status_category: 'unstarted', priority: 'high', description: 'Long **story**', assignee_type: 'employee', assignee_id: 'e1', project_id: 'p1', due_date: null }
          : [],
      );
      render(<MentionChip kind="issue" id="i2" label="ACM-2" />);
      fireEvent.mouseEnter(document.querySelector('[data-mention="issue"]')!.parentElement!);
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      const card = await screen.findByRole('dialog', { name: 'ACM-2' });
      await waitFor(() => expect(card.querySelector('[data-hover-card="issue"]')?.textContent).toContain('Fix the thing'));
      expect(card.textContent).toContain('Eve');
      expect(card.textContent).toContain('Apollo');
      expect(card.textContent).toContain('Long story');
      expect(card.textContent).toContain('priority.high');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('employee and project hover cards', () => {
  it('opens the employee card after hovering the employee chip', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      get.mockImplementation(async (path: string) =>
        path === '/team/v1/employees/e1'
          ? { id: 'e1', space_id: 's1', name: 'Eve', avatar: '', description: '', owner_id: 'u1', owner_name: 'Alice', engine: 'codex', model: 'gpt', skills: [], archived_at: null }
          : [],
      );
      render(<MentionChip kind="employee" id="e1" label="Eve" />);
      fireEvent.mouseEnter(document.querySelector('[data-mention="employee"]')!.parentElement!);
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      await waitFor(() => expect(document.querySelector('[data-hover-card="employee"]')?.textContent).toContain('Eve'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the project card with its description after hovering the project chip', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      get.mockImplementation(async (path: string) =>
        path === '/team/v1/projects/p1'
          ? { id: 'p1', title: 'Apollo', icon: '🚀', description: 'Apollo 项目说明', status: 'active', lead_type: 'member', lead_id: 'u1' }
          : [],
      );
      render(<MentionChip kind="project" id="p1" label="Apollo" />);
      fireEvent.mouseEnter(document.querySelector('[data-mention="project"]')!.parentElement!);
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      await waitFor(() => expect(document.querySelector('[data-hover-card="project"]')?.textContent).toContain('Apollo 项目说明'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the link card with the address, copy and open-in-browser buttons after hovering an http link', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const openExternal = vi.fn();
    const writeText = vi.fn(() => Promise.resolve());
    Object.assign(window, { electronAPI: { openExternal } });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      render(<CommentEditor lists initial="[链接](https://example.com/acc-hover)" label="comment.placeholder|Enter" onChange={() => {}} onTrigger={() => {}} onKeyDown={() => false} />);
      fireEvent.mouseOver(document.querySelector('a[href="https://example.com/acc-hover"]')!);
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      const card = await waitFor(() => {
        const el = document.querySelector('[data-hover-card="link"]') as HTMLElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      expect(card.textContent).toContain('https://example.com/acc-hover');
      fireEvent.click(card.querySelector('button[aria-label="hoverCard.copyLink"]')!);
      expect(writeText).toHaveBeenCalledWith('https://example.com/acc-hover');
      fireEvent.click(card.querySelector('button[aria-label="hoverCard.openLink"]')!);
      expect(openExternal).toHaveBeenCalledWith('https://example.com/acc-hover');
    } finally {
      vi.useRealTimers();
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    }
  });
});

describe('focus after a posted comment', () => {
  type Ed = HTMLElement & { editor: { commands: { focus: (at: string) => void; insertContent: (t: unknown) => void } } };
  const cases: [string, { parentId?: string }, string][] = [
    ['top-level comment', {}, 'comment.placeholder|Enter'],
    ['thread reply', { parentId: 'c1' }, 'comment.replyPlaceholder'],
  ];
  for (const [name, props, label] of cases) {
    it(`takes the caret out of the box after a posted ${name}, so page shortcuts are not swallowed`, async () => {
      post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? PREVIEW : { id: 'c2' }));
      render(<CommentComposer issue={ISSUE} runs={[]} {...props} />);
      const box = screen.getByLabelText(label) as Ed;
      act(() => {
        box.editor.commands.focus('end');
        box.editor.commands.insertContent('posted text');
      });
      await act(async () => {
        fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
      });
      await waitFor(() => expect(post.mock.calls.some(([p]) => String(p).endsWith('/comments'))).toBe(true));
      await waitFor(() => expect(box.contains(document.activeElement)).toBe(false));
    });
  }

  it('keeps the caret when the send fails, so the typed text is not lost to a focus jump', async () => {
    post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? PREVIEW : Promise.reject(new Error('boom'))));
    render(<CommentComposer issue={ISSUE} runs={[]} parentId="c1" />);
    const box = screen.getByLabelText('comment.replyPlaceholder') as Ed;
    act(() => {
      box.editor.commands.focus('end');
      box.editor.commands.insertContent('kept text');
    });
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    });
    await waitFor(() => expect(post.mock.calls.some(([p]) => String(p).endsWith('/comments'))).toBe(true));
    expect(box.textContent).toContain('kept text');
  });
});
