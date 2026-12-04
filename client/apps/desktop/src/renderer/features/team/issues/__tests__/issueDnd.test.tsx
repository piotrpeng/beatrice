// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { info, get, dndProps } = vi.hoisted(() => ({
  info: vi.fn(),
  get: vi.fn(),
  dndProps: { current: {} as Record<string, (e: unknown) => void> },
}));

// jsdom 里没有拖拽所需的几何：把 DndContext 换成只收下处理函数的壳，测试里用合成事件驱动 onDragStart / onDragOver / onDragEnd
vi.mock('@dnd-kit/core', async (orig) => ({
  ...((await orig()) as object),
  DndContext: ({ children, ...p }: { children: ReactNode } & Record<string, never>) => {
    dndProps.current = p;
    return <>{children}</>;
  },
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }), initReactI18next: { type: '3rdParty', init: () => {} } }));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post: vi.fn(), get, patch: vi.fn(), del: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/lib/toast', () => ({ toast: { info, success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));

const STATUSES = [
  { id: '1', key: 'todo', name: 'Todo', category: 'unstarted', color: '#999', position: 1, is_system: true, archived_at: null },
  { id: '2', key: 'in_progress', name: 'In Progress', category: 'started', color: '#f90', position: 2, is_system: true, archived_at: null },
  { id: '3', key: 'done', name: 'Done', category: 'done', color: '#0a0', position: 3, is_system: true, archived_at: null },
];

vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: STATUSES,
    labels: [],
    properties: [],
    members: [{ user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' }],
    employees: [],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: (k: string) => STATUSES.find((s) => s.key === k),
    actorName: (t: string, id: string) => (t === 'member' && id === 'u1' ? 'Alice' : ''),
  }),
}));

import { IssueBoardView, IssueListView } from '../../issues/IssueViews';
import type { TeamIssue } from '../../issues/types';

function issue(id: string, extra: Partial<TeamIssue> = {}): TeamIssue {
  return {
    id,
    space_id: 's1',
    number: 1,
    identifier: `S-${id}`,
    title: `title ${id}`,
    description: '',
    status: 'todo',
    status_category: 'unstarted',
    status_name: 'todo',
    priority: 'none',
    assignee_type: null,
    assignee_id: null,
    creator_type: 'member',
    creator_id: 'u1',
    parent_id: null,
    stage: null,
    project_id: null,
    position: 0,
    start_date: null,
    due_date: null,
    properties: {},
    labels: [],
    revision: 1,
    last_activity_at: '',
    created_at: '2026-01-02T00:00:00Z',
    updated_at: '',
    ...extra,
  };
}

/** 合成拖拽事件：从任务 `id` 出发，经过 / 落在 `groupKey` 这一组（可指定落在哪张卡上） */
const over = (groupKey: string, cardId?: string) => ({ id: cardId ?? `group:${groupKey}`, data: { current: { groupKey } } });
const drag = {
  start: (id: string) => act(() => dndProps.current.onDragStart({ active: { id } })),
  over: (id: string, groupKey: string, cardId?: string) => act(() => dndProps.current.onDragOver({ active: { id }, over: over(groupKey, cardId) })),
  end: (id: string, groupKey: string, cardId?: string) => act(() => dndProps.current.onDragEnd({ active: { id }, over: over(groupKey, cardId) })),
};
const col = (status: string) => ({ key: status, name: status, header: status, status, has: (i: TeamIssue) => i.status === status });
const el = (sel: string) => document.querySelector(sel) as HTMLElement;


const inCol = (status: string) => Array.from(document.querySelectorAll(`section[data-status="${status}"] [data-issue-id]`)).map((n) => n.getAttribute('data-issue-id'));
const mk = () => [
  issue('a', { position: 1 }),
  issue('b', { position: 2 }),
  issue('c', { status: 'in_progress', status_category: 'started', position: 5 }),
  issue('d', { status: 'in_progress', status_category: 'started', position: 7 }),
];

beforeEach(() => get.mockResolvedValue({ issues: [], total: 0 }));
afterEach(() => {
  cleanup();
  info.mockClear();
});

describe('看板拖拽（手动排序）', () => {
  const onMove = vi.fn();
  const props = { onOpen: vi.fn(), onMove, reorderable: true };
  beforeEach(() => onMove.mockClear());

  it('经过别的列：卡片立刻挪进那一列，松手按这一刻的前后邻居算位置', () => {
    const { rerender } = render(<IssueBoardView {...props} issues={mk()} />);
    drag.start('a');
    drag.over('a', 'in_progress', 'd');
    expect(inCol('in_progress')).toEqual(['c', 'a', 'd']);
    expect(inCol('todo')).toEqual(['b']);
    drag.end('a', 'in_progress', 'd');
    // 落在 d 上 = 排到 d 的位置，夹在 c(5) 和 d(7) 之间会被 arrayMove 换到 d 之后
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'in_progress', 8);
    // 新数据晚一拍才到：这之前按松手时的排布画，a 不回原列（落位动画才会落到 d 后面，而不是飞回原列）
    expect(inCol('in_progress')).toEqual(['c', 'd', 'a']);
    expect(inCol('todo')).toEqual(['b']);
    // 新数据到了就按数据画
    const moved = mk().map((i) => (i.id === 'a' ? { ...i, status: 'in_progress', status_category: 'started' as const, position: 6 } : i));
    rerender(<IssueBoardView {...props} issues={moved} />);
    expect(inCol('in_progress')).toEqual(['c', 'a', 'd']);
  });

  it('松手后数据一直没变（等交接确认、写入失败）：过一会儿回到按数据画', () => {
    vi.useFakeTimers();
    try {
      render(<IssueBoardView {...props} issues={mk()} />);
      drag.start('a');
      drag.over('a', 'in_progress', 'd');
      drag.end('a', 'in_progress', 'd');
      expect(inCol('in_progress')).toEqual(['c', 'd', 'a']);
      act(() => vi.advanceTimersByTime(1000));
      expect(inCol('todo')).toEqual(['a', 'b']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('同一列里拖到另一张卡上：只改位置，状态不变', () => {
    render(<IssueBoardView {...props} issues={mk()} />);
    drag.start('b');
    drag.over('b', 'todo', 'a');
    drag.end('b', 'todo', 'a');
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }), 'todo', 0);
  });

  it('同一列里原地松手：什么都不发生', () => {
    render(<IssueBoardView {...props} issues={mk()} />);
    drag.start('a');
    drag.end('a', 'todo', 'a');
    expect(onMove).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it('工作流不收的列：卡片不挪进去，松手提示', () => {
    render(<IssueBoardView {...props} issues={mk()} blockedFor={(_i, s) => (s === 'done' ? 'Dev flow' : null)} />);
    drag.start('a');
    drag.over('a', 'done');
    expect(inCol('done')).toEqual([]);
    drag.end('a', 'done');
    expect(info).toHaveBeenCalledWith('workflow.dropBlocked', expect.anything());
    expect(onMove).not.toHaveBeenCalled();
  });

  it('中途取消：排布回到原样，不改任何东西', () => {
    render(<IssueBoardView {...props} issues={mk()} />);
    drag.start('a');
    drag.over('a', 'in_progress', 'c');
    expect(inCol('in_progress')).toContain('a');
    act(() => dndProps.current.onDragCancel({}));
    expect(inCol('in_progress')).toEqual(['c', 'd']);
    expect(onMove).not.toHaveBeenCalled();
  });
});

describe('看板拖拽（非手动排序）', () => {
  it('跨列：卡片不挪，落下后排在目标列最前，位置夹在最前一张之前', () => {
    const onMove = vi.fn();
    render(<IssueBoardView onOpen={vi.fn()} onMove={onMove} reorderable={false} issues={mk()} />);
    drag.start('a');
    drag.over('a', 'in_progress', 'd');
    expect(inCol('in_progress')).toEqual(['c', 'd']);
    drag.end('a', 'in_progress', 'd');
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'in_progress', 4);
  });
});

describe('拖到会交接的状态', () => {
  const handoffFor = (_i: TeamIssue, status: string) => (status === 'in_progress' ? { name: 'Dev bot', run: true } : status === 'done' ? { name: 'QA', run: false } : null);

  it('看板：经过那一列显示虚线提示（要运行的另有后缀），离开或回到原列就收起', () => {
    render(<IssueBoardView onOpen={vi.fn()} onMove={vi.fn()} reorderable handoffFor={handoffFor} issues={mk()} />);
    drag.start('a');
    expect(screen.queryByTestId('drop-hint')).toBeNull();
    drag.over('a', 'in_progress', 'c');
    expect(el('section[data-status="in_progress"] [data-testid="drop-hint"]').textContent).toBe('board.dropHintRun');
    drag.over('a', 'todo', 'b');
    expect(screen.queryByTestId('drop-hint')).toBeNull();
    drag.over('a', 'done');
    expect(el('section[data-status="done"] [data-testid="drop-hint"]').textContent).toBe('board.dropHint');
    drag.end('a', 'done');
    expect(screen.queryByTestId('drop-hint')).toBeNull();
  });

  it('列表：经过那一组，组头出现提示', () => {
    render(<IssueListView onOpen={vi.fn()} onSelect={vi.fn()} onMove={vi.fn()} reorderable handoffFor={handoffFor} issues={mk()} />);
    drag.start('a');
    drag.over('a', 'in_progress', 'c');
    expect(el('section[data-status="in_progress"] [data-testid="drop-hint"]').textContent).toBe('board.dropHintRun');
  });
});

describe('列表拖拽排序', () => {
  it('手动排序：同组内拖到另一行上，只改位置', () => {
    const onMove = vi.fn();
    render(<IssueListView onOpen={vi.fn()} onSelect={vi.fn()} onMove={onMove} reorderable issues={mk()} />);
    drag.start('b');
    drag.over('b', 'todo', 'a');
    drag.end('b', 'todo', 'a');
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }), 'todo', 0);
  });

  it('手动排序：拖到别的组，行立刻挪过去，松手改状态', () => {
    const onMove = vi.fn();
    render(<IssueListView onOpen={vi.fn()} onSelect={vi.fn()} onMove={onMove} reorderable issues={mk()} />);
    drag.start('a');
    drag.over('a', 'in_progress', 'c');
    expect(inCol('in_progress')).toEqual(['a', 'c', 'd']);
    drag.end('a', 'in_progress', 'a');
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'in_progress', 4);
  });

  it('非手动排序：同组内拖到别的行上，提示切到手动排序，不改位置', () => {
    const onMove = vi.fn();
    render(<IssueListView onOpen={vi.fn()} onSelect={vi.fn()} onMove={onMove} issues={mk()} />);
    drag.start('b');
    drag.end('b', 'todo', 'a');
    expect(info).toHaveBeenCalledWith('board.manualReorderHint', expect.anything());
    expect(onMove).not.toHaveBeenCalled();
  });
});

describe('拖拽提示与取消（桌面用例搬入）', () => {
  const handoffFor = (_i: TeamIssue, status: string) => (status === 'in_progress' ? { name: 'Dev bot', run: false } : status === 'done' ? { name: 'QA', run: true } : null);
  const hintIn = (status: string) => document.querySelector(`section[data-status="${status}"] [data-testid="drop-hint"]`);

  it('交接提示：经过「进行中」写不运行的交接文案，经过要运行的列换成「并开始运行」；Esc 取消后提示消失、不改状态', () => {
    const onMove = vi.fn();
    render(<IssueBoardView onOpen={vi.fn()} onMove={onMove} reorderable handoffFor={handoffFor} issues={mk()} />);
    drag.start('a');
    drag.over('a', 'in_progress', 'c');
    expect(hintIn('in_progress')?.textContent).toBe('board.dropHint');
    drag.over('a', 'done');
    expect(hintIn('done')?.textContent).toBe('board.dropHintRun');
    expect(hintIn('in_progress')).toBeNull();
    act(() => dndProps.current.onDragCancel({}));
    expect(screen.queryByTestId('drop-hint')).toBeNull();
    expect(onMove).not.toHaveBeenCalled();
  });

  it('列表：拖回原组（不落在行上）什么都不发生', () => {
    const onMove = vi.fn();
    render(<IssueListView onOpen={vi.fn()} onSelect={vi.fn()} onMove={onMove} reorderable issues={mk()} />);
    drag.start('a');
    drag.end('a', 'todo');
    expect(onMove).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it('看板非手动排序：拖着经过一列，列上盖「按 X 排序」；落在同一列内弹提示，位置不变', () => {
    const onMove = vi.fn();
    render(<IssueBoardView onOpen={vi.fn()} onMove={onMove} reorderable={false} orderedBy="board.sortKey" issues={mk()} />);
    drag.start('a');
    drag.over('a', 'todo', 'b');
    expect(el('section[data-status="todo"] [data-testid="ordered-by"]').textContent).toBe('board.orderedBy');
    drag.end('a', 'todo', 'b');
    expect(info).toHaveBeenCalledWith('board.manualReorderHint', expect.anything());
    expect(onMove).not.toHaveBeenCalled();
  });

  it('工作流不收的状态：看板和列表都只有那一列盖斜纹，别的列没有', () => {
    const blockedFor = (_i: TeamIssue, status: string) => (status === 'done' ? 'Dev flow' : null);
    const { unmount } = render(<IssueBoardView onOpen={vi.fn()} onMove={vi.fn()} reorderable blockedFor={blockedFor} issues={mk()} />);
    drag.start('a');
    drag.over('a', 'done');
    expect(el('section[data-status="done"] [data-testid="drop-blocked"]')).toBeTruthy();
    expect(el('section[data-status="in_progress"] [data-testid="drop-blocked"]')).toBeNull();
    expect(el('section[data-status="todo"] [data-testid="drop-blocked"]')).toBeNull();
    act(() => dndProps.current.onDragCancel({}));
    unmount();

    render(<IssueListView onOpen={vi.fn()} onSelect={vi.fn()} onMove={vi.fn()} reorderable blockedFor={blockedFor} issues={mk()} />);
    drag.start('a');
    drag.over('a', 'done');
    expect(el('section[data-status="done"] [data-testid="drop-blocked"]')).toBeTruthy();
    expect(el('section[data-status="in_progress"] [data-testid="drop-blocked"]')).toBeNull();
  });
});
