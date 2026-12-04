// @vitest-environment jsdom
import type { ReactElement, ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';
import { issueDetailKeys } from '../../query/issueDetail';
import { issueListKeys } from '../../query/queries';
const { post, get, patchIssue, confirmThree, toastSuccess, toastWarning } = vi.hoisted(() => ({
  post: vi.fn(), get: vi.fn(), patchIssue: vi.fn(), confirmThree: vi.fn(), toastSuccess: vi.fn(), toastWarning: vi.fn(),
}));
const dndProps = vi.hoisted(() => ({ current: {} as Record<string, (e: unknown) => void> }));

// jsdom 里没有拖拽所需的几何：DndContext 换成只收下处理函数的壳，用合成事件驱动
vi.mock('@dnd-kit/core', async (orig) => ({
  ...((await orig()) as object),
  DndContext: ({ children, ...p }: { children: ReactNode } & Record<string, never>) => {
    dndProps.current = p;
    return <>{children}</>;
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  // 描述编辑器按需加载时会连带初始化 i18n
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, patch: patchIssue } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirmThree }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: toastSuccess, warning: toastWarning, error: vi.fn(), info: vi.fn() } }));
vi.mock('../../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u1', username: 'alice', display_name: 'Alice' }) }));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '', handoffFor: () => null }),
}));

const STATUSES = [
  { id: '1', key: 'backlog', name: 'Backlog', category: 'unstarted', color: '#999', position: 0, is_system: true, archived_at: null },
  { id: '2', key: 'todo', name: 'Todo', category: 'unstarted', color: '#999', position: 1, is_system: true, archived_at: null },
  { id: '3', key: 'in_progress', name: 'In Progress', category: 'started', color: '#f90', position: 2, is_system: true, archived_at: null },
];

vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: STATUSES,
    labels: [],
    properties: [],
    members: [],
    employees: [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true }],
    squads: [],
    projects: [],
    loaded: true,
    refresh: () => {},
    status: (k: string) => STATUSES.find((s) => s.key === k),
    actorName: (t: string, id: string) => (t === 'employee' && id === 'e1' ? 'Eve' : ''),
    actorAvatar: () => undefined,
  }),
}));

import { IssuesPage } from '../../pages/IssuesPage';
import { MyIssuesPage } from '../../pages/MyIssuesPage';
import { CreateIssueDialog } from '../CreateIssueDialog';
import { IssueBoardView, positionAt } from '../IssueViews';
import { useIssueWriter } from '../runConfirm';
import type { TeamIssue } from '../types';
import { useUpdateIssue } from '../useUpdateIssue';

// jsdom 没有布局，真 Virtuoso 只画前几条；窗口化另在 virtualWindow.test.tsx 测
vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));

function issue(id: string, status: string, position: number): TeamIssue {
  return {
    id,
    space_id: 's1',
    number: 1,
    identifier: `S-${id}`,
    title: `title ${id}`,
    description: '',
    status,
    status_category: 'unstarted',
    status_name: status,
    priority: 'none',
    assignee_type: null,
    assignee_id: null,
    creator_type: 'member',
    creator_id: 'u1',
    parent_id: null,
    stage: null,
    project_id: null,
    position,
    start_date: null,
    due_date: null,
    properties: {},
    labels: [],
    revision: 1,
    last_activity_at: '',
    created_at: '',
    updated_at: '',
  };
}

// jsdom 没有选区尺寸。编辑器聚焦带字的草稿时会尝试把光标滚动到可见位置。
const geometry = {
  getClientRects: () => [],
  getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
};
const stubbedGeometry = new Set<string>();
beforeAll(() => {
  for (const [key, measure] of Object.entries(geometry)) {
    if (!(key in Range.prototype)) {
      Object.defineProperty(Range.prototype, key, { value: measure, configurable: true });
      stubbedGeometry.add(key);
    }
  }
});
afterAll(() => {
  for (const key of stubbedGeometry) Reflect.deleteProperty(Range.prototype, key);
});

beforeEach(() => {
  teamQueryClient.clear();
  post.mockReset();
  get.mockReset();
  patchIssue.mockReset();
  toastWarning.mockClear();
  confirmThree.mockReset();
  get.mockResolvedValue({ issues: [], total: 0 });
});
afterEach(cleanup);

describe('positionAt', () => {
  const col = [issue('a', 'todo', 1), issue('b', 'todo', 3)];
  it('places between neighbours, before the first, after the last, or 0 when empty', () => {
    expect(positionAt(col, 1)).toBe(2);
    expect(positionAt(col, 0)).toBe(0);
    expect(positionAt(col, 2)).toBe(4);
    expect(positionAt([], 0)).toBe(0);
  });
});

describe('IssueBoardView', () => {
  it('dropping a card on another column moves it to that status', () => {
    const onMove = vi.fn();
    const a = issue('a', 'todo', 1);
    render(
      <IssueBoardView issues={[a, issue('b', 'in_progress', 5)]} onOpen={() => {}} onMove={onMove} reorderable />,
    );
    act(() => dndProps.current.onDragStart({ active: { id: 'a' } }));
    act(() => dndProps.current.onDragOver({ active: { id: 'a' }, over: { id: 'group:in_progress', data: { current: { groupKey: 'in_progress' } } } }));
    act(() => dndProps.current.onDragEnd({ active: { id: 'a' }, over: { id: 'group:in_progress', data: { current: { groupKey: 'in_progress' } } } }));
    expect(onMove).toHaveBeenCalledWith(a, 'in_progress', 6);
  });

  it('waits for confirmation before writing a board-card assignment and shows a blocked dispatch receipt', async () => {
    const assigned = issue('a', 'todo', 1);
    patchIssue.mockResolvedValue({ ...assigned, trigger_outcomes: [
      { status: 'blocked', target_type: 'employee', target_id: 'e1', reason_code: 'target_unavailable' },
    ] });
    let confirm!: (value: string) => void;
    confirmThree.mockImplementation(() => new Promise((resolve) => { confirm = resolve; }));
    function Board() {
      const update = useUpdateIssue('s1');
      return <IssueBoardView reorderable issues={[assigned]} onOpen={() => {}} onMove={() => {}}
        onPatch={(i, fields) => void update(i, fields, fields as Partial<TeamIssue>)} />;
    }
    render(<Board />);
    fireEvent.click(screen.getByTitle('card.unassigned'));
    fireEvent.click(await screen.findByRole('option', { name: /Eve/ }));
    expect(confirmThree).toHaveBeenCalledTimes(1);
    expect(patchIssue).not.toHaveBeenCalled();
    await act(async () => confirm('confirm'));
    expect(patchIssue).toHaveBeenCalledWith('/team/v1/issues/a', { assignee_type: 'employee', assignee_id: 'e1' });
    expect(toastWarning).toHaveBeenCalledWith('outcome.issueSaved');
  });
});

const renderIssueDialog = (ui: ReactElement) => render(ui, { wrapper: MemoryRouter });

describe('CreateIssueDialog', () => {
  /** 预览接口按负责人 / 状态回答会不会开始；建任务接口回 `created` */
  function routePost(willStart: (body: Record<string, unknown>) => boolean, created: TeamIssue) {
    post.mockImplementation(async (path: string, body: Record<string, unknown>) =>
      path.endsWith('/trigger-preview') ? { triggers: [], total_count: willStart(body) ? 1 : 0 } : created,
    );
  }
  const createCalls = () => post.mock.calls.filter(([path]) => path === '/team/v1/spaces/s1/issues');

  it('assigning to a digital employee shows a one-line hint instead of a confirm and creates right away', async () => {
    routePost((b) => b.status !== 'backlog', issue('n', 'todo', 0));
    const onCreated = vi.fn();
    renderIssueDialog(
      <CreateIssueDialog
        spaceId="s1"
        open
        onOpenChange={() => {}}
        defaults={{ assignee_type: 'employee', assignee_id: 'e1' }}
        onCreated={onCreated}
      />,
    );
    await screen.findByText('runConfirm.createWillStart');
    expect(post).toHaveBeenCalledWith(
      '/team/v1/spaces/s1/issues/trigger-preview',
      expect.objectContaining({ is_create: true, status: 'todo', assignee_type: 'employee', assignee_id: 'e1' }),
    );
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Ship it' } });
    fireEvent.click(screen.getByText('create.submit'));
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(confirmThree).not.toHaveBeenCalled();
    expect(createCalls()[0][1]).toMatchObject({ title: 'Ship it', assignee_type: 'employee', assignee_id: 'e1' });
    expect(createCalls()[0][1]).not.toHaveProperty('suppress_run');
    expect(onCreated).toHaveBeenCalled();
  });

  it('says the issue won\'t start when it is parked in backlog, and shows nothing without an agent assignee', async () => {
    routePost((b) => b.status !== 'backlog', issue('n', 'backlog', 0));
    const { rerender } = renderIssueDialog(
      <CreateIssueDialog
        spaceId="s1"
        open
        onOpenChange={() => {}}
        defaults={{ status: 'backlog', assignee_type: 'employee', assignee_id: 'e1' }}
      />,
    );
    await screen.findByText('runConfirm.createParked');
    expect(screen.queryByText('runConfirm.createWillStart')).toBeNull();
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Later' } });
    fireEvent.click(screen.getByText('create.submit'));
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(confirmThree).not.toHaveBeenCalled();

    post.mockClear();
    rerender(<CreateIssueDialog spaceId="s1" open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} defaults={{ status: 'todo' }} />);
    expect(screen.queryByTestId('create-run-hint')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });
});


describe('CreateIssueDialog submit without a title', () => {
  it('keeps the button hoverable (aria-disabled) and sends focus to the title instead of creating', async () => {
    renderIssueDialog(<CreateIssueDialog spaceId="s-title" open onOpenChange={() => {}} />);
    await screen.findByRole('textbox', { name: 'create.descriptionPlaceholder' }, { timeout: 5000 });
    const submit = screen.getByRole('button', { name: 'create.submit' });
    expect(submit.getAttribute('aria-disabled')).toBe('true');
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    post.mockClear();
    fireEvent.click(submit);
    expect(post).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByLabelText('field.title'));
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Now with a title' } });
    expect(screen.getByRole('button', { name: 'create.submit' }).getAttribute('aria-disabled')).toBeNull();
  });
});

describe('CreateIssueDialog drafts', () => {
  it('父任务选择器打开时点遮罩只关选择器，并留住预填弹窗里正在写的标题', async () => {
    const onOpenChange = vi.fn();
    renderIssueDialog(<CreateIssueDialog spaceId="s-parent-mask" open onOpenChange={onOpenChange}
      defaults={{ status: 'todo', parent_id: 'i-parent' }} />);
    const title = screen.getByLabelText('field.title');
    fireEvent.change(title, { target: { value: 'Keep this draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'field.parent' }));
    await screen.findByRole('listbox', { name: 'field.parent' });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    fireEvent.pointerDown(document.querySelector('.modal-scrim')!, { pointerType: 'mouse', button: 0 });
    await waitFor(() => expect(screen.queryByRole('listbox', { name: 'field.parent' })).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect((title as HTMLInputElement).value).toBe('Keep this draft');
  });

  it('keeps an unsent draft, lets it be discarded, and offers "create another"', async () => {
    const { rerender } = renderIssueDialog(<CreateIssueDialog spaceId="s-draft" open onOpenChange={() => {}} />);
    expect(screen.queryByText('create.discardDraft')).toBeNull();
    expect(await screen.findByRole('textbox', { name: 'create.descriptionPlaceholder' }, { timeout: 5000 })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Half done' } });
    rerender(<CreateIssueDialog spaceId="s-draft" open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId="s-draft" open onOpenChange={() => {}} />);
    const title = screen.getByLabelText('field.title') as HTMLInputElement;
    expect(title.value).toBe('Half done');
    // 恢复的草稿标题全选：接着打字是换掉，不是接在后面
    await waitFor(() => expect([title.selectionStart, title.selectionEnd]).toEqual([0, 'Half done'.length]));
    fireEvent.click(screen.getByText('create.discardDraft'));
    expect((screen.getByLabelText('field.title') as HTMLInputElement).value).toBe('');
    expect(screen.queryByText('create.discardDraft')).toBeNull();
    rerender(<CreateIssueDialog spaceId="s-draft" open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId="s-draft" open onOpenChange={() => {}} />);
    expect((screen.getByLabelText('field.title') as HTMLInputElement).value).toBe('');

    // 带预填打开（看板某列、子任务）不拿草稿
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Kept' } });
    rerender(<CreateIssueDialog spaceId="s-draft" open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId="s-draft" open onOpenChange={() => {}} defaults={{ status: 'backlog' }} />);
    expect((screen.getByLabelText('field.title') as HTMLInputElement).value).toBe('');

    // 继续创建：建好后对话框不关，标题清空，打开时的预填留着
    const onOpenChange = vi.fn();
    post.mockResolvedValue(issue('n', 'backlog', 0));
    rerender(<CreateIssueDialog spaceId="s-draft" open onOpenChange={onOpenChange} defaults={{ status: 'backlog' }} />);
    fireEvent.click(screen.getByRole('switch', { name: 'create.another' }));
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'First' } });
    fireEvent.click(screen.getByText('create.submit'));
    await waitFor(() => expect(post).toHaveBeenCalled());
    await waitFor(() => expect((screen.getByLabelText('field.title') as HTMLInputElement).value).toBe(''));
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('continue-create keeps project, status and parent for the next issue, and clears title, priority and dates (Multica #8783)', async () => {
    post.mockReset();
    post.mockResolvedValue({ ...issue('n', 'in_progress', 0), space_id: 's-batch', project_id: 'p-keep', parent_id: 'par-keep' });
    const listKey = issueListKeys.list('s-batch', '/issues?project=p-keep');
    const childrenKey = issueDetailKeys.children('par-keep');
    teamQueryClient.setQueryData(listKey, []);
    teamQueryClient.setQueryData(childrenKey, { issues: [], groups: [] });
    const { rerender } = renderIssueDialog(<CreateIssueDialog spaceId="s-batch" open onOpenChange={() => {}} defaults={{ status: 'in_progress', project_id: 'p-keep', parent_id: 'par-keep' }} />);
    fireEvent.click(screen.getByRole('switch', { name: 'create.another' }));
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'First' } });
    fireEvent.click(screen.getByText('create.submit'));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(teamQueryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
      expect(teamQueryClient.getQueryState(childrenKey)?.isInvalidated).toBe(true);
      expect((screen.getByLabelText('field.title') as HTMLInputElement).value).toBe('');
    });
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Second' } });
    fireEvent.click(screen.getByText('create.submit'));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    const body = post.mock.calls[1][1] as Record<string, unknown>;
    expect(body).toMatchObject({ title: 'Second', status: 'in_progress', project_id: 'p-keep', parent_id: 'par-keep', priority: 'none', start_date: null, due_date: null, label_ids: [] });
    rerender(<CreateIssueDialog spaceId="s-batch" open={false} onOpenChange={() => {}} />);
  });
});

describe('CreateIssueDialog shared draft', () => {
  const reopen = (rerender: (ui: ReactElement) => void, spaceId: string) => {
    rerender(<CreateIssueDialog spaceId={spaceId} open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId={spaceId} open onOpenChange={() => {}} />);
  };

  it('both modes share one draft: discarding or creating clears both, and the hint says when it was saved', async () => {
    localStorage.removeItem('kwork.team.createIssueMode');
    const { rerender } = renderIssueDialog(<CreateIssueDialog spaceId="s-shared" open onOpenChange={() => {}} />);
    await screen.findByRole('textbox', { name: 'create.descriptionPlaceholder' }, { timeout: 5000 });
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Old idea' } });
    // 切到数字员工模式：标题带过去成了那段话
    fireEvent.click(screen.getByText('quick.toAgent'));
    expect((await screen.findByRole('textbox', { name: 'quick.placeholder' })).textContent).toContain('Old idea');
    reopen(rerender, 's-shared');
    expect(screen.getByText('create.restored')).toBeTruthy();
    expect(screen.getByText('create.restoredAt')).toBeTruthy();
    // 在数字员工模式里丢弃：切回手动，标题也没了；再打开没有草稿
    fireEvent.click(screen.getByText('create.discardDraft'));
    expect(screen.queryByText('create.restored')).toBeNull();
    fireEvent.click(screen.getByText('quick.toManual'));
    expect((screen.getByLabelText('field.title') as HTMLInputElement).value).toBe('');
    reopen(rerender, 's-shared');
    expect(screen.queryByText('create.restored')).toBeNull();
    expect((screen.getByLabelText('field.title') as HTMLInputElement).value).toBe('');

    // 手动建好：数字员工模式那边也不再冒出旧的那段话
    fireEvent.click(screen.getByText('quick.toAgent'));
    await screen.findByRole('textbox', { name: 'quick.placeholder' });
    fireEvent.click(screen.getByText('quick.toManual'));
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Ship it' } });
    post.mockResolvedValue(issue('n', 'todo', 0));
    fireEvent.click(screen.getByText('create.submit'));
    await waitFor(() => expect(post).toHaveBeenCalled());
    reopen(rerender, 's-shared');
    expect(screen.queryByText('create.restored')).toBeNull();
    fireEvent.click(screen.getByText('quick.toAgent'));
    expect((await screen.findByRole('textbox', { name: 'quick.placeholder' })).textContent).not.toContain('Ship it');
    localStorage.removeItem('kwork.team.createIssueMode');
  });

  it('words written in the other mode are not filled in on their own: a banner offers restore / discard', async () => {
    try {
      // 那段话只在数字员工模式里有字：手动写标题 → 切过去带成那段话 → 切回手动把标题删掉
      const seed = async (spaceId: string, rerender?: (ui: ReactElement) => void) => {
        localStorage.removeItem('kwork.team.createIssueMode');
        if (rerender) rerender(<CreateIssueDialog spaceId={spaceId} open onOpenChange={() => {}} />);
        await screen.findByRole('textbox', { name: 'create.descriptionPlaceholder' }, { timeout: 5000 });
        fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Old idea' } });
        fireEvent.click(screen.getByText('quick.toAgent'));
        await screen.findByRole('textbox', { name: 'quick.placeholder' });
        fireEvent.click(screen.getByText('quick.toManual'));
        fireEvent.change(screen.getByLabelText('field.title'), { target: { value: '' } });
      };
      const description = () => screen.getByRole('textbox', { name: 'create.descriptionPlaceholder' });

      // 手动模式打开：描述是空的，顶部是提示条；点「恢复」才带进描述
      const { rerender } = renderIssueDialog(<CreateIssueDialog spaceId="s-cross" open onOpenChange={() => {}} />);
      await seed('s-cross');
      reopen(rerender, 's-cross');
      expect(screen.getByText('create.pending')).toBeTruthy();
      expect(screen.queryByText('create.restored')).toBeNull();
      expect((await screen.findByRole('textbox', { name: 'create.descriptionPlaceholder' })).textContent).toBe('');
      fireEvent.click(screen.getByText('create.restoreDraft'));
      expect(screen.queryByText('create.pending')).toBeNull();
      await waitFor(() => expect(description().textContent).toContain('Old idea'));

      // 不理提示条直接写新标题：提示条消失，旧的那段话不要了，切到数字员工模式带过去的是新标题
      rerender(<CreateIssueDialog spaceId="s-cross2" open={false} onOpenChange={() => {}} />);
      await seed('s-cross2', rerender);
      reopen(rerender, 's-cross2');
      expect(screen.getByText('create.pending')).toBeTruthy();
      fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'New idea' } });
      await waitFor(() => expect(screen.queryByText('create.pending')).toBeNull());
      fireEvent.click(screen.getByText('quick.toAgent'));
      const box = await screen.findByRole('textbox', { name: 'quick.placeholder' });
      expect(box.textContent).toContain('New idea');
      expect(box.textContent).not.toContain('Old idea');

      // 数字员工模式恢复的那段话一个字没改就切到手动：不带进描述，顶部换成提示条；「丢弃」两边一起清掉
      rerender(<CreateIssueDialog spaceId="s-cross3" open={false} onOpenChange={() => {}} />);
      await seed('s-cross3', rerender);
      fireEvent.click(screen.getByText('quick.toAgent'));
      await screen.findByRole('textbox', { name: 'quick.placeholder' });
      reopen(rerender, 's-cross3');
      expect(screen.getByText('create.restored')).toBeTruthy();
      fireEvent.click(screen.getByText('quick.toManual'));
      expect(screen.getByText('create.pending')).toBeTruthy();
      expect((await screen.findByRole('textbox', { name: 'create.descriptionPlaceholder' })).textContent).toBe('');
      fireEvent.click(screen.getByText('create.discard'));
      expect(screen.queryByText('create.pending')).toBeNull();
      fireEvent.click(screen.getByText('quick.toAgent'));
      expect((await screen.findByRole('textbox', { name: 'quick.placeholder' })).textContent).toBe('');
    } finally {
      localStorage.removeItem('kwork.team.createIssueMode');
    }
  }, 20000);

  it('a draft with no words is not restored, so a status picked last time does not stick', async () => {
    const { rerender } = renderIssueDialog(<CreateIssueDialog spaceId="s-status" open onOpenChange={() => {}} />);
    await screen.findByRole('textbox', { name: 'create.descriptionPlaceholder' }, { timeout: 5000 });
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: '' } });
    reopen(rerender, 's-status');
    expect(screen.queryByText('create.restored')).toBeNull();
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Fresh' } });
    post.mockResolvedValue(issue('n', 'todo', 0));
    fireEvent.click(screen.getByText('create.submit'));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toMatchObject({ status: 'todo', title: 'Fresh' });
  });
});

describe('run confirm', () => {
  function Assign({ to }: { to: string }) {
    const write = useIssueWriter();
    return <button type="button" onClick={() => void write(issue('a', 'todo', 0), { assignee_type: 'employee', assignee_id: to })}>go</button>;
  }

  it('changing an existing issue to a digital employee names it; offers to queue a run or assign only', async () => {
    confirmThree.mockResolvedValue('confirm');
    render(<Assign to="e1" />);
    fireEvent.click(screen.getByText('go'));
    await waitFor(() => expect(confirmThree).toHaveBeenCalledTimes(1));
    expect(confirmThree.mock.calls[0][0]).toMatchObject({
      title: 'runConfirm.titleAssign',
      confirmText: 'runConfirm.confirmAssign',
      tertiaryText: 'runConfirm.suppress',
      showCancel: false,
    });
  });

  it('moving out of backlog with the same assignee offers to queue a run or move only', async () => {
    confirmThree.mockResolvedValue(null);
    function Promote() {
      const write = useIssueWriter();
      const parked = { ...issue('a', 'backlog', 0), assignee_type: 'employee' as const, assignee_id: 'e1' };
      return <button type="button" onClick={() => void write(parked, { status: 'todo' })}>go</button>;
    }
    render(<Promote />);
    fireEvent.click(screen.getByText('go'));
    await waitFor(() => expect(confirmThree).toHaveBeenCalledTimes(1));
    expect(confirmThree.mock.calls[0][0]).toMatchObject({ title: 'runConfirm.titlePromote', confirmText: 'runConfirm.confirmPromote', tertiaryText: 'runConfirm.moveOnly' });
  });
});

describe('IssuesPage built-in views', () => {
  it.each(['my_work', 'working', 'subscribed'])('opens %s with its fixed filter and keeps workspace preferences', async (view) => {
    const saved = JSON.stringify({ mode: 'list', filters: { priority: ['high'] } });
    localStorage.setItem('team.issues.view.s1', saved);
    const builtinStorage = `team.issues.view.s1.builtin.${view}`;
    try {
      render(
        <MemoryRouter initialEntries={[`/team/s1/issues?view=${view}`]}>
          <Routes>
            <Route path="/team/:spaceId/issues" element={<IssuesPage />} />
          </Routes>
        </MemoryRouter>,
      );
      expect(screen.getByText(`search.builtinViews.${view}`)).toBeTruthy();
      await waitFor(() => expect(get.mock.calls.some(([url]) =>
        String(url).startsWith('/team/v1/spaces/s1/issues?') && new URLSearchParams(String(url).split('?')[1]).get(view) === 'true',
      )).toBe(true));
      expect(localStorage.getItem('team.issues.view.s1')).toBe(saved);
    } finally {
      localStorage.removeItem('team.issues.view.s1');
      localStorage.removeItem(builtinStorage);
    }
  });
});

describe('MyIssuesPage', () => {
  function Search() {
    return <p data-testid="search">{useLocation().search}</p>;
  }
  it('keeps the tab in ?scope= and offers "new issue" when the list is empty', async () => {
    // 「我的任务」默认是看板(7b88e49459),看板不画空态;空态只在列表视图里出现,这里切到列表。
    localStorage.setItem('team.issues.view.s1.my', JSON.stringify({ mode: 'list' }));
    render(
      <MemoryRouter initialEntries={['/team/s1/my-issues?scope=created']}>
        <Routes>
          <Route
            path="/team/:spaceId/my-issues"
            element={
              <>
                <MyIssuesPage />
                <Search />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByRole('tab', { name: 'my.created' }).getAttribute('aria-selected')).toBe('true');
    await screen.findByText('my.empty.created');
    fireEvent.click(screen.getByRole('tab', { name: 'my.assigned' }));
    expect(screen.getByTestId('search').textContent).toBe('');
    await screen.findByText('my.empty.assigned');
    fireEvent.click(screen.getByRole('button', { name: 'create.button' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    localStorage.removeItem('team.issues.view.s1.my');
  });

  it('has an 「all」 tab that asks the my-issues API for scope=all', async () => {
    render(
      <MemoryRouter initialEntries={['/team/s1/my-issues?scope=all']}>
        <Routes>
          <Route path="/team/:spaceId/my-issues" element={<MyIssuesPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getAllByRole('tab').map((el) => el.textContent)).toEqual(['my.all', 'my.assigned', 'my.created', 'my.involved']);
    expect(screen.getByRole('tab', { name: 'my.all' }).getAttribute('aria-selected')).toBe('true');
    await waitFor(() =>
      expect(get.mock.calls.some(([url]) => String(url).includes('/my-issues?') && String(url).includes('scope=all'))).toBe(true),
    );
  });
});

describe('issues page: desktop acceptance cases moved here', () => {
  const ids = () => Array.from(document.querySelectorAll('[data-issue-id]')).map((e) => e.getAttribute('data-issue-id'));

  it('my tasks: each tab lists its own tasks, 全部 is the union, and going back to 分配给我 narrows again', async () => {
    localStorage.setItem('team.issues.view.s1.my', JSON.stringify({ mode: 'list' }));
    const assigned = issue('as', 'todo', 1);
    const created = issue('cr', 'todo', 2);
    const involved = issue('iv', 'backlog', 3);
    const byScope: Record<string, TeamIssue[]> = {
      assigned: [assigned],
      created: [assigned, created, involved],
      involved: [involved],
      all: [assigned, created, involved],
    };
    get.mockImplementation(async (url: string) => {
      if (!String(url).includes('/my-issues')) return { issues: [], total: 0 };
      const scope = /scope=(\w+)/.exec(String(url))?.[1] ?? 'assigned';
      return { issues: byScope[scope] ?? [], total: 0 };
    });
    const Loc = () => <p data-testid="loc">{useLocation().search}</p>;
    render(
      <MemoryRouter initialEntries={['/team/s1/my-issues?scope=assigned']}>
        <Routes>
          <Route
            path="/team/:spaceId/my-issues"
            element={
              <>
                <MyIssuesPage />
                <Loc />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(ids()).toEqual(['as']));
    fireEvent.click(screen.getByRole('tab', { name: 'my.created' }));
    await waitFor(() => expect(new Set(ids())).toEqual(new Set(['as', 'cr', 'iv'])));
    fireEvent.click(screen.getByRole('tab', { name: 'my.involved' }));
    await waitFor(() => expect(ids()).toEqual(['iv']));
    fireEvent.click(screen.getByRole('tab', { name: 'my.all' }));
    await waitFor(() => expect(new Set(ids())).toEqual(new Set(['as', 'cr', 'iv'])));
    expect(screen.getByTestId('loc').textContent).toContain('scope=all');
    fireEvent.click(screen.getByRole('tab', { name: 'my.assigned' }));
    await waitFor(() => expect(ids()).toEqual(['as']));
    expect(screen.getByTestId('loc').textContent).toBe('');
    localStorage.removeItem('team.issues.view.s1.my');
  });

  it('my tasks board: the 「+」 on the 进行中 column opens new-task already set to that status and assigned to me', async () => {
    get.mockImplementation(async (url: string) => (String(url).includes('/my-issues') ? { issues: [issue('a', 'in_progress', 1)], total: 1 } : { issues: [], total: 0 }));
    post.mockResolvedValue(issue('n', 'in_progress', 2));
    render(
      <MemoryRouter initialEntries={['/team/s1/my-issues']}>
        <Routes>
          <Route path="/team/:spaceId/my-issues" element={<MyIssuesPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const header = (await screen.findByText(/in_progress|In Progress/)).closest('header') as HTMLElement;
    fireEvent.click(within(header).getByRole('button', { name: 'group.add' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('field.title'), { target: { value: 'Mine in progress' } });
    fireEvent.click(within(dialog).getByText('create.submit'));
    await waitFor(() => expect(post.mock.calls.some(([path]) => path === '/team/v1/spaces/s1/issues')).toBe(true));
    const body = post.mock.calls.find(([path]) => path === '/team/v1/spaces/s1/issues')?.[1] as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'in_progress', assignee_type: 'member', assignee_id: 'u1' });
  });

  it('Esc on a new-task dialog with words says it was saved as a draft; after discarding, Esc says nothing', async () => {
    const onOpenChange = vi.fn();
    const ui = (open: boolean) => (
      <MemoryRouter>
        <CreateIssueDialog spaceId="s-esc" open={open} onOpenChange={onOpenChange} />
      </MemoryRouter>
    );
    const { rerender } = render(ui(true));
    await screen.findByRole('textbox', { name: 'create.descriptionPlaceholder' }, { timeout: 5000 });
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Esc draft' } });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('create.draftSaved'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    const saved = toastSuccess.mock.calls.length;

    rerender(ui(false));
    rerender(ui(true));
    fireEvent.click(await screen.findByText('create.discardDraft'));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(toastSuccess.mock.calls.length).toBe(saved);
  });
});
