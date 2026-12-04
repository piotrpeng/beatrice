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
    actorAvatar: () => undefined,
  }),
}));

import { MemoryRouter } from 'react-router-dom';
import { IssuesView } from '../../issues/IssuesView';
import { IssueBoardView, IssueListView, resolveDrop } from '../../issues/IssueViews';
import type { TeamIssue } from '../../issues/types';

// jsdom 没有布局，真 Virtuoso 只画前几条；窗口化另在 virtualWindow.test.tsx 测
vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));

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

beforeEach(() => get.mockResolvedValue({ issues: [], total: 0 }));
afterEach(() => {
  cleanup();
  info.mockClear();
  vi.useRealTimers();
});

describe('resolveDrop', () => {
  const a = issue('a', { position: 1 });
  const b = issue('b', { position: 2 });
  const opts = { reorderable: false };
  it('工作流不收的状态：拦下并带工作流名字', () => {
    expect(resolveDrop(a, col('done'), [], 0, { ...opts, blockedFor: () => 'Dev flow' })).toEqual({ kind: 'blocked', status: 'done', workflow: 'Dev flow' });
  });
  it('同列：手动排序改位置；非手动排序只在要提示时提示，落回自己身上不提示', () => {
    expect(resolveDrop(a, col('todo'), [a, b], 2, { reorderable: true }).kind).toBe('move');
    expect(resolveDrop(a, col('todo'), [a, b], 1, { ...opts, hintSame: true }).kind).toBe('hint');
    expect(resolveDrop(a, col('todo'), [a, b], 0, { ...opts, hintSame: true }).kind).toBe('ignore');
    expect(resolveDrop(a, col('todo'), [a, b], 1, opts).kind).toBe('ignore');
  });
  it('换列：带状态；非状态分组按列的 patch 改，已经在列里就不动', () => {
    expect(resolveDrop(a, col('done'), [], 0, opts)).toMatchObject({ kind: 'move', status: 'done' });
    const none = { key: 'none', name: 'none', header: 'none', patch: { project_id: null }, has: (i: TeamIssue) => !i.project_id };
    expect(resolveDrop(a, none, [a], 1, opts).kind).toBe('ignore');
    const p1 = { key: 'p1', name: 'p1', header: 'p1', patch: { project_id: 'p1' }, has: (i: TeamIssue) => i.project_id === 'p1' };
    expect(resolveDrop(a, p1, [], 0, opts)).toEqual({ kind: 'patch', patch: { project_id: 'p1' } });
  });
});

describe('看板卡片就地改', () => {
  const onOpen = vi.fn();
  const props = { onOpen, onMove: vi.fn(), reorderable: false };
  beforeEach(() => onOpen.mockClear());

  it('改优先级：点图标选一档，走 onPatch，不打开详情', () => {
    const onPatch = vi.fn();
    render(<IssueBoardView {...props} onPatch={onPatch} issues={[issue('a')]} />);
    fireEvent.click(screen.getByTestId('card-priority'));
    fireEvent.click(screen.getByText('priority.high'));
    expect(onPatch).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), { priority: 'high' });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('改负责人：点底栏的头像 / 名字选人', () => {
    const onPatch = vi.fn();
    render(<IssueBoardView {...props} onPatch={onPatch} issues={[issue('a')]} display={{ card: { assignee: true } } as never} />);
    fireEvent.click(screen.getByTitle('card.unassigned'));
    fireEvent.click(screen.getByRole('option', { name: /Alice/ }));
    expect(onPatch).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), { assignee_type: 'member', assignee_id: 'u1' });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('改日期：换日历里的日期走 onPatch；没给 onPatch（泳道）时卡片不可编辑', () => {
    const onPatch = vi.fn();
    const due = issue('a', { due_date: '2026-03-01' });
    const { rerender } = render(<IssueBoardView {...props} onPatch={onPatch} issues={[due]} />);
    fireEvent.click(el('[data-testid="card-dates"] [role="button"]'));
    fireEvent.click(el('[data-date="2026-03-09"]'));
    expect(onPatch).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), { due_date: '2026-03-09' });
    rerender(<IssueBoardView {...props} issues={[due]} />);
    expect(document.querySelector('[data-testid="card-dates"] [role="button"]')).toBeNull();
    expect(screen.queryByTestId('card-priority')).toBeNull();
  });

  it('空列写「无任务」，有卡片的列不写', () => {
    render(<IssueBoardView {...props} issues={[issue('a')]} />);
    expect(screen.getAllByTestId('column-empty')[0].textContent).toBe('board.emptyColumn');
    expect(document.querySelector('section[data-status="todo"] [data-testid="column-empty"]')).toBeNull();
    expect(document.querySelector('section[data-status="in_progress"] [data-testid="column-empty"]')).not.toBeNull();
  });
});

describe('看板拖放提示', () => {
  const onMove = vi.fn();
  const props = { onOpen: vi.fn(), onMove, reorderable: false };
  beforeEach(() => onMove.mockClear());

  it('非手动排序：经过列盖「按 X 排序」，同列落到别的位置提示切到手动，不改位置', () => {
    render(<IssueBoardView {...props} orderedBy="创建时间" issues={[issue('a', { position: 1 }), issue('b', { position: 2 })]} />);
    drag.start('a');
    drag.over('a', 'todo');
    expect(screen.getByTestId('ordered-by').textContent).toBe('board.orderedBy');
    drag.end('a', 'todo', 'b');
    expect(info).toHaveBeenCalledWith('board.manualReorderHint', expect.anything());
    expect(onMove).not.toHaveBeenCalled();
  });

  it('拖着卡片经过的列底色换成高亮，别的列不变；落下 / 取消后恢复（走排序提示的列、被工作流挡住的列不换底色）', () => {
    const highlighted = (status: string) => el(`section[data-status="${status}"]`).className.includes('_12%,var(--surface-hover-soft)');
    const { rerender } = render(<IssueBoardView {...props} reorderable issues={[issue('a')]} />);
    expect(highlighted('in_progress')).toBe(false);
    drag.start('a');
    drag.over('a', 'in_progress');
    expect(highlighted('in_progress')).toBe(true);
    expect(highlighted('todo')).toBe(false);
    expect(el('section[data-status="in_progress"]').className).toContain('transition-colors');
    drag.over('a', 'todo');
    expect(highlighted('in_progress')).toBe(false);
    expect(highlighted('todo')).toBe(true);
    drag.end('a', 'todo', 'a');
    expect(highlighted('todo')).toBe(false);

    rerender(<IssueBoardView {...props} orderedBy="创建时间" issues={[issue('a')]} />);
    drag.start('a');
    drag.over('a', 'in_progress');
    expect(screen.getByTestId('ordered-by')).toBeTruthy();
    expect(highlighted('in_progress')).toBe(false);
    drag.end('a', 'in_progress');

    rerender(<IssueBoardView {...props} reorderable blockedFor={(_i, s) => (s === 'done' ? 'Dev flow' : null)} issues={[issue('a')]} />);
    drag.start('a');
    drag.over('a', 'done');
    expect(highlighted('done')).toBe(false);
  });

  it('目标状态不在任务的工作流里：那一列盖斜纹，落下提示且不改', () => {
    const blockedFor = (_i: TeamIssue, status: string) => (status === 'done' ? 'Dev flow' : null);
    render(<IssueBoardView {...props} reorderable blockedFor={blockedFor} issues={[issue('a')]} />);
    drag.start('a');
    const done = el('section[data-status="done"]');
    expect(done.querySelector('[data-testid="drop-blocked"]')).not.toBeNull();
    expect(document.querySelector('section[data-status="in_progress"] [data-testid="drop-blocked"]')).toBeNull();
    drag.over('a', 'done');
    drag.end('a', 'done');
    expect(info).toHaveBeenCalledWith('workflow.dropBlocked', expect.anything());
    expect(onMove).not.toHaveBeenCalled();
  });
});

describe('列表行拖到别的状态组', () => {
  const base = { onOpen: vi.fn(), onSelect: vi.fn() };
  const inProgress = () => issue('b', { status: 'in_progress', status_category: 'started', position: 2 });

  it('拖到别的状态组：onMove 带那一组的状态；同组落下什么都不做', () => {
    const onMove = vi.fn();
    render(<IssueListView {...base} onMove={onMove} issues={[issue('a'), inProgress()]} />);
    drag.start('a');
    drag.over('a', 'in_progress');
    drag.end('a', 'in_progress');
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'in_progress', expect.anything());
    onMove.mockClear();
    drag.start('a');
    drag.over('a', 'todo', 'a');
    drag.end('a', 'todo', 'a');
    expect(onMove).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it('工作流不收的组：盖斜纹，落下提示且不改；没给 onMove / onPatch 时行不可拖', () => {
    const onMove = vi.fn();
    const { rerender } = render(<IssueListView {...base} onMove={onMove} blockedFor={(_i, s) => (s === 'done' ? 'Dev flow' : null)} issues={[issue('a')]} />);
    drag.start('a');
    const done = el('section[data-status="done"]');
    expect(done.querySelector('[data-testid="drop-blocked"]')).not.toBeNull();
    drag.end('a', 'done');
    expect(info).toHaveBeenCalledWith('workflow.dropBlocked', expect.anything());
    expect(onMove).not.toHaveBeenCalled();
    // 没给 onMove / onPatch：行不可拖，落下什么都不发生
    info.mockClear();
    rerender(<IssueListView {...base} issues={[issue('a')]} />);
    drag.start('a');
    drag.end('a', 'in_progress');
    expect(info).not.toHaveBeenCalled();
  });

  it('行首一格：平时是优先级图标，悬停 / 已有选中时换成复选框，格子里始终有复选框', () => {
    const high = issue('a', { priority: 'high' });
    const { rerender } = render(<IssueListView {...base} issues={[high]} />);
    const box = screen.getByRole('checkbox', { name: 'selectIssue' });
    expect(box.className).toContain('opacity-0');
    expect(box.className).toContain('group-hover:opacity-100');
    expect(box.previousElementSibling?.className).toContain('group-hover:opacity-0');
    expect(el('[data-issue-open]').querySelectorAll('svg')).toHaveLength(1); // 只有状态图标，优先级图标在前面那一格
    rerender(<IssueListView {...base} issues={[high]} marks={{ selected: new Set(['b']) }} />);
    expect(screen.getByRole('checkbox', { name: 'selectIssue' }).className).toContain('opacity-100');
    expect(screen.getByRole('checkbox', { name: 'selectIssue' }).previousElementSibling?.className).toMatch(/(^| )opacity-0/);
  });
});

describe('「工作中」悬停卡', () => {
  it('悬停 0.9 秒才弹；一次运行一行，排队的写排队中，在跑的有实时耗时；点卡片不打开详情', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:05:00Z') });
    const onOpen = vi.fn();
    const activity = new Map([
      [
        'a',
        [
          { id: 'r1', issue_id: 'a', employee_id: 'e1', employee_name: 'Bot', status: 'running', started_at: '2026-01-01T00:03:55Z' },
          { id: 'r2', issue_id: 'a', employee_id: 'e2', employee_name: 'Cat', status: 'queued', created_at: '2026-01-01T00:04:00Z' },
        ],
      ],
    ]);
    render(<IssueBoardView onOpen={onOpen} onMove={() => {}} reorderable={false} issues={[issue('a')]} marks={{ working: new Map([['a', [{ id: 'e-bot', name: 'Bot' }]]]), activity: activity as never }} />);
    fireEvent.mouseEnter(screen.getByTestId('working-badge').parentElement as HTMLElement);
    act(() => void vi.advanceTimersByTime(899));
    expect(screen.queryByTestId('working-hover')).toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    const card = screen.getByTestId('working-hover');
    expect(card.textContent).toContain('activity.headerRuns');
    const rows = card.querySelectorAll('li');
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute('data-run-state')).toBe('running');
    expect(rows[0].textContent).toContain('Bot');
    expect(rows[0].textContent).toContain('1');
    expect(rows[1].getAttribute('data-run-state')).toBe('queued');
    expect(rows[1].textContent).toContain('activity.queued');
    const before = rows[0].textContent;
    act(() => void vi.advanceTimersByTime(2000));
    expect(card.querySelectorAll('li')[0].textContent).not.toBe(before);
    fireEvent.click(card);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('只有排队的运行：灰色「排队中」徽标，不算「工作中」', () => {
    const activity = new Map([['a', [{ id: 'r2', issue_id: 'a', employee_id: 'e2', employee_name: 'Cat', status: 'queued' }]]]);
    render(<IssueBoardView onOpen={() => {}} onMove={() => {}} reorderable={false} issues={[issue('a')]} marks={{ activity: activity as never }} />);
    expect(screen.queryByTestId('working-badge')).toBeNull();
    expect(screen.getByTestId('queued-badge').textContent).toBe('activity.queued');
  });
});

describe('筛选菜单每项的任务数', () => {
  it('打开筛选才去取；每项旁边显示数字，数字不进选项的可访问名称', async () => {
    get.mockImplementation(async (path: string) => {
      if (String(path).includes('/issues/facets')) return { total: 3, facets: { status: { todo: 2, done: 1 }, priority: { high: 3 }, assignee: {}, creator: {}, project: {}, label: {} } };
      if (String(path).includes('/issue-views') || String(path).includes('/pins')) return [];
      return { issues: [issue('a')], total: 1 };
    });
    render(
      <MemoryRouter initialEntries={['/team/s1/issues']}>
        <IssuesView spaceId="s1" />
      </MemoryRouter>,
    );
    await screen.findByText('title a');
    expect(get.mock.calls.some(([p]) => String(p).includes('/issues/facets'))).toBe(false);
    fireEvent.keyDown(screen.getByRole('button', { name: 'filter.label' }), { key: 'Enter' });
    await vi.waitFor(() => expect(get.mock.calls.some(([p]) => String(p).includes('/issues/facets'))).toBe(true));
    fireEvent.click(await screen.findByRole('menuitem', { name: /field\.priority/ }));
    const counts = await screen.findAllByTestId('facet-count');
    expect(counts.map((n) => n.textContent)).toContain('3');
    expect(counts.every((n) => n.getAttribute('aria-hidden') === 'true')).toBe(true);
  });
});

describe('列表空分组', () => {
  it('展开没有任务的状态组，写「该状态暂无任务」', () => {
    render(<IssueListView onOpen={vi.fn()} issues={[issue('a')]} />);
    expect(document.querySelector('[data-testid="group-empty"]')).toBeNull();
    fireEvent.click(el('[data-status="done"] button[aria-expanded]'));
    expect(el('[data-status="done"] [data-testid="group-empty"]').textContent).toBe('group.emptyStatus');
  });
});
