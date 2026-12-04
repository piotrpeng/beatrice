// @vitest-environment jsdom
// 评论框 @ 候选：拼音搜索、最近 @ 过的人排前面、空 @ 列最近打开的任务和项目、按「用户 / 最近 / 任务 / 已取消」分段、搜索中 / 无结果提示、输入法组词时回车不选候选。
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, patch } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), patch: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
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
    members: [
      { user_id: 'u1', role: 'admin', username: 'alice', display_name: 'Alice' },
      { user_id: 'u2', role: 'member', username: 'zs', display_name: '张三' },
    ],
    employees: [],
    squads: [],
    projects: [{ id: 'p1', title: 'Roadmap', icon: '' }],
    loaded: true,
    me: { user_id: 'u1', role: 'admin', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: () => '',
  }),
}));

import { resetComposerPrefsForTest } from '../../comments/composerPrefs';
import { resetCommentDraftsForTest } from '../../comments/drafts';
import { ProjectDescription } from '../../projects/ProjectDescription';
import { CommentComposer } from '../detail/CommentComposer';
import { IssueDescription } from '../detail/IssueDescription';
import { isDemoted, isImeComposing, matchesMention, orderMentionOptions, type MentionOption } from '../detail/mentionOptions';
import type { TeamIssue } from '../types';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;
const FULL_ISSUE = { ...ISSUE, title: 'T', description: '见', revision: 3, attachments: [], reactions: [] } as unknown as TeamIssue;

function typeInto(text: string): HTMLElement {
  const el = screen.getByLabelText('comment.placeholder') as HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };
  act(() => el.editor.commands.insertContent(text));
  return el;
}

const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

const hit = (id: string, identifier: string, title: string, status_category: string) =>
  ({ id, identifier, title, status: status_category, status_category }) as unknown as TeamIssue;

beforeEach(() => {
  localStorage.clear();
  resetCommentDraftsForTest();
  resetComposerPrefsForTest();
  post.mockReset();
  get.mockReset();
  patch.mockReset();
  post.mockResolvedValue({ employees: [], blocked: [] });
  get.mockResolvedValue({ issues: [] });
});
afterEach(cleanup);

describe('mentionOptions', () => {
  const issue = (label: string, category: MentionOption['category'], hint = ''): MentionOption => ({ kind: 'issue', id: label, label, hint, category });

  it('matches names by pinyin full spelling, initials and mixed', () => {
    expect(matchesMention('张三', 'zs')).toBe(true);
    expect(matchesMention('张三', 'zhangs')).toBe(true);
    expect(matchesMention('张三', '张')).toBe(true);
    expect(matchesMention('张三', 'ls')).toBe(false);
    // 验收用例 D-1260 的名字：英文前缀 + 汉字，前缀照打、汉字用拼音
    expect(matchesMention('acc-proj-ab12cd张三', 'acc-proj-ab12cdzs')).toBe(true);
    expect(matchesMention('acc-proj-ab12cd张三', 'acc-proj-ab12cdzhangs')).toBe(true);
  });

  it('demotes cancelled issues unless the query hits the identifier or title exactly', () => {
    const c = issue('ACM-9', 'closed', 'Old thing');
    expect(isDemoted(c, 'old')).toBe(true);
    expect(isDemoted(c, '9')).toBe(false);
    expect(isDemoted(c, 'acm-9')).toBe(false);
    expect(isDemoted(c, 'old thing')).toBe(false);
    expect(isDemoted(issue('ACM-8', 'done'), 'x')).toBe(false);
    // 空 @ 列的是最近看过的，不沉底
    expect(isDemoted(c, '')).toBe(false);
  });

  it('orders users, then issues, then cancelled', () => {
    const user: MentionOption = { kind: 'member', id: 'u', label: 'U' };
    const out = orderMentionOptions([issue('A-1', 'closed'), issue('A-2', 'started'), user], 'x');
    expect(out.map((o) => o.id)).toEqual(['u', 'A-2', 'A-1']);
  });

  it('treats keyCode 229 and isComposing as composing', () => {
    expect(isImeComposing({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false);
  });
});

describe('@ candidate list', () => {
  it('finds a member by pinyin initials', async () => {
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    typeInto('@zs');
    expect(await screen.findByRole('option', { name: /张三/ })).toBeTruthy();
    expect(screen.queryByRole('option', { name: /Alice/ })).toBeNull();
  });

  it('groups users / issues / cancelled and puts cancelled issues last', async () => {
    get.mockResolvedValue({ issues: [hit('i2', 'ACM-2', 'Alice fix', 'closed'), hit('i3', 'ACM-3', 'Alice docs', 'started')] });
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    typeInto('@ali');
    await waitFor(() => expect(screen.getAllByRole('option').length).toBe(3));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringContaining('Alice'),
      expect.stringContaining('ACM-3'),
      expect.stringContaining('ACM-2'),
    ]);
    const box = screen.getByRole('listbox', { name: 'mention.label' });
    expect(['mention.group.users', 'mention.group.issues', 'mention.group.cancelled'].every((k) => box.textContent?.includes(k))).toBe(true);
  });

  it('lists recently opened issues and projects after the users on an empty @, skipping deleted projects', async () => {
    localStorage.setItem(
      'team.recent.s1',
      JSON.stringify([
        { type: 'project', id: 'p1', title: 'Old name', icon: '' },
        { type: 'project', id: 'p9', title: 'Deleted', icon: '' },
        { type: 'employee', id: 'e1', name: 'Bot', avatar: '' },
        { type: 'issue', id: 'i5', identifier: 'ACM-5', title: 'Seen', status_category: 'closed' },
      ]),
    );
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    typeInto('@');
    await screen.findByRole('option', { name: /Roadmap/ });
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringContaining('Alice'),
      expect.stringContaining('张三'),
      expect.stringContaining('all'),
      expect.stringContaining('Roadmap'),
      expect.stringContaining('ACM-5'),
    ]);
    const box = screen.getByRole('listbox', { name: 'mention.label' });
    expect(box.textContent).toContain('mention.group.recent');
    expect(box.textContent).not.toContain('mention.group.cancelled');
    expect(get).not.toHaveBeenCalled();
  });

  it('puts the most recently mentioned person first and remembers each pick', async () => {
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('@zs');
    await screen.findByRole('option', { name: /张三/ });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(box.querySelector('[data-mention="member"]')).toBeTruthy());
    expect(Object.keys(JSON.parse(localStorage.getItem('team.mentionRecency.s1') ?? '{}'))).toEqual(['member:u2']);

    typeInto(' @');
    await waitFor(() => expect(screen.getAllByRole('option')[0]?.textContent).toContain('张三'));
  });

  it('says searching while the issue search is in flight, then no results', async () => {
    let done: (v: unknown) => void = () => {};
    get.mockReturnValue(new Promise((r) => (done = r)));
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    typeInto('@nobody');
    expect(await screen.findByText('mention.searching')).toBeTruthy();
    await act(async () => done({ issues: [] }));
    expect(await screen.findByText('mention.noResults')).toBeTruthy();
  });

  it('does not pick a candidate on Enter while the IME is composing', async () => {
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('@zs');
    await screen.findByRole('option', { name: /张三/ });
    // 组词中的回车是输入法的，弹层不抢（编辑器自己的换行不归这里管）
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    await act(async () => {});
    expect(box.querySelector('[data-mention]')).toBeNull();
    expect(box.textContent).toContain('@zs');
  });

  it('picks the highlighted candidate on Enter when not composing', async () => {
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('@zs');
    await screen.findByRole('option', { name: /张三/ });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(box.querySelector('[data-mention="member"]')).toBeTruthy());
  });

  it('scrolls the highlighted candidate into view as the arrow keys move it', async () => {
    // jsdom 没有 scrollIntoView：这里装一个桩，只看高亮行是不是被滚到了
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      render(<CommentComposer issue={ISSUE} runs={[]} />);
      const box = typeInto('@');
      await screen.findByRole('option', { name: /张三/ });
      scroll.mockClear();
      fireEvent.keyDown(box, { key: 'ArrowDown' });
      await act(async () => {});
      const selected = document.querySelector('[role="option"][aria-selected="true"]');
      expect(selected).not.toBeNull();
      expect(scroll).toHaveBeenLastCalledWith({ block: 'nearest' });
      expect(scroll.mock.contexts.at(-1)).toBe(selected);
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });
});

describe('描述里的 @ 弹层（任务描述、项目描述共用同一份候选）', () => {
  /** 往描述编辑器末尾打字，触发 @ 弹层 */
  async function typeAtEnd(label: string, text: string) {
    const el = (await screen.findByLabelText(label)) as HTMLElement & {
      editor: { commands: { insertContent: (t: string) => void; focus: (at: string) => void } };
    };
    act(() => {
      el.editor.commands.focus('end');
      el.editor.commands.insertContent(text);
    });
    return el;
  }

  it('task description: @ lists tasks below the editor, picking one saves a task mention', async () => {
    get.mockResolvedValue({ issues: [hit('i9', 'ACM-9', 'Other task', 'todo')] });
    patch.mockResolvedValue({ ...FULL_ISSUE, description: 'x', revision: 4 });
    render(<IssueDescription issue={FULL_ISSUE} onIssue={() => {}} onReload={() => {}} onError={() => {}} />);
    const box = await typeAtEnd('create.descriptionPlaceholder', ' @Other');
    const list = await screen.findByRole('listbox', { name: 'mention.label' });
    await within(list).findByRole('option', { name: /ACM-9/ });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(box.querySelector('[data-mention="issue"]')).toBeTruthy());
    await waitFor(() => expect(patch.mock.calls.some((c) => String(c[1].description).includes('mention://issue/i9'))).toBe(true), { timeout: 4000 });
  });

  it('project description: @ lists tasks, picking one saves a task mention to the project', async () => {
    get.mockResolvedValue({ issues: [hit('i9', 'ACM-9', 'Other task', 'todo')] });
    patch.mockResolvedValue({ id: 'p1', title: 'Roadmap', description: 'x' });
    render(<ProjectDescription spaceId="s1" projectId="p1" value="见" onSaved={() => {}} />);
    const box = await typeAtEnd('detail.descriptionPlaceholder', ' @Other');
    const list = await screen.findByRole('listbox', { name: 'mention.label' });
    await within(list).findByRole('option', { name: /ACM-9/ });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(box.querySelector('[data-mention="issue"]')).toBeTruthy());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(patch).toHaveBeenCalledWith('/team/v1/projects/p1', { description: expect.stringContaining('mention://issue/i9') });
  });

  it('task candidates each carry a status icon, and a search with no hits says no results', async () => {
    get.mockResolvedValue({ issues: [hit('i2', 'ACM-2', 'Alice fix', 'closed'), hit('i3', 'ACM-3', 'Alice docs', 'started')] });
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    typeInto('@ali');
    await waitFor(() => expect(screen.getAllByRole('option').length).toBe(3));
    for (const o of screen.getAllByRole('option').filter((o) => o.textContent?.includes('ACM-'))) {
      expect(o.querySelector('svg')).not.toBeNull();
    }
    cleanup();
    get.mockResolvedValue({ issues: [] });
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    typeInto('@zz-none');
    expect(await screen.findByText('mention.noResults')).toBeTruthy();
  });

  it('@ right after Chinese punctuation still opens candidates, and the mention lands after that punctuation', async () => {
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('总结差异，@');
    await screen.findByRole('option', { name: /张三/ });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(box.querySelector('[data-mention="member"]')).toBeTruthy());
    expect(box.textContent?.startsWith('总结差异，@')).toBe(true);
  });
});
