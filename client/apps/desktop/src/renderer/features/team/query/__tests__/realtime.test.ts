/**
 * 实时事件 → 缓存失效：前缀映射、100ms 防抖、员工 / 运行状态 1s 合并、重连全量失效、显示快照变化全量失效、run:message 不触发。
 */
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import type { TeamChat } from '../../chat/model';
import type { TeamEvent } from '../../events';
import { createTeamQueryClient } from '../client';
import { createRealtimeSync, applyChatEvent, type RealtimeSync } from '../realtime';
import { chatKeys, issueListKeys, pinKeys, projectKeys, projectListOptions } from '../queries';

vi.mock('../../events', () => ({ useTeamEvents: () => {} }));

let qc: QueryClient;
let sync: RealtimeSync;
let invalidate: MockInstance<QueryClient['invalidateQueries']>;
let cancel: MockInstance<QueryClient['cancelQueries']>;

const ev = (type: string, space_id: string | null = 'S', payload: unknown = {}): TeamEvent =>
  ({ type, space_id, payload }) as unknown as TeamEvent;
const invalidated = () => invalidate.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey?: unknown } | undefined)?.queryKey));

beforeEach(() => {
  vi.useFakeTimers();
  qc = createTeamQueryClient();
  invalidate = vi.spyOn(qc, 'invalidateQueries');
  cancel = vi.spyOn(qc, 'cancelQueries');
  sync = createRealtimeSync(qc);
});
afterEach(() => {
  sync.dispose();
  vi.useRealTimers();
});

describe('前缀映射', () => {
  it.each([
    ['status:updated', [['issue-statuses', 'S'], ['issue-workflows', 'S'], ['issues', 'S', 'search-catalog'], ['projects', 'S', 'detail']]],
    ['workflow:updated', [['issue-statuses', 'S'], ['issue-workflows', 'S'], ['projects', 'S']]],
    // 标签改名 / 改色 / 删除，任务行和任务详情上的标签跟着变
    ['label:created', [['labels', 'S'], ['issues', 'S', 'list'], ['projects', 'S', 'detail'], ['issue-detail']]],
    // 任务上加 / 去标签：任务列表由别处的规则重取，这里补上标签列表里每个标签的任务数
    ['issue_labels:changed', [['issues', 'S', 'list'], ['issues', 'S', 'facets'], ['labels', 'S'], ['projects', 'S', 'detail']]],
    ['property:updated', [['properties', 'S']]],
    ['squad:updated', [['workspaces', 'S', 'squads']]],
    ['inbox:new', [['inbox', 'unread-summary'], ['inbox', 'S']]],
    // 事件没带 id，拿不准指向哪行，收件箱整体重取（带 id 时见「收件箱只刷指向变动对象的那几份」）
    ['goal:updated', [['inbox', 'S'], ['workspaces', 'S', 'goals']]],
    // 对话行由 applyChatEvent 原位更新，不再整表重拉；这里只剩在跑队列与未读汇总
    ['chat:message', [['chat', 'S', 'pending'], ['chat', 'S', 'unread'], ['chat', 'unread-summary']]],
    // 事件不带任务内容，任务列表拿不准，整体失效；筛选计数跟着标过期（带内容时的原位更新见 issueRealtime.test.ts）
    ['issue:updated', [['issues', 'S', 'list'], ['issues', 'S', 'facets'], ['issues', 'S', 'search-catalog'], ['projects', 'S'], ['issues', 'S', 'project-map'], ['workspaces', 'S', 'assignee-frequency'], ['inbox', 'S'], ['workspaces', 'S', 'squads', 'work'], ['workspaces', 'S', 'goals', 'detail']]],
  ])('%s 失效对应的 key', (type, keys) => {
    sync.handle(ev(type));
    vi.advanceTimersByTime(100);
    expect(invalidated()).toEqual(keys.map((k) => JSON.stringify(k)));
  });

  it('项目进度、派活次数和项目归属按相应字段立即安排刷新', () => {
    const projects = JSON.stringify(['projects', 'S']);
    const frequency = JSON.stringify(['workspaces', 'S', 'assignee-frequency']);
    const projectMap = JSON.stringify(['issues', 'S', 'project-map']);
    const hits = (changes: string[]) => {
      invalidate.mockClear();
      sync.handle(ev('issue:updated', 'S', { changes }));
      vi.advanceTimersByTime(100);
      const got = invalidated();
      return [projects, frequency, projectMap].filter((k) => got.includes(k));
    };
    expect(hits(['title', 'description', 'priority'])).toEqual([]);
    expect(hits(['status'])).toEqual([projects]);
    expect(hits(['project_id'])).toEqual([projects, projectMap]);
    expect(hits(['assignee_id', 'assignee_type'])).toEqual([frequency]);
    invalidate.mockClear();
    sync.handle(ev('issue:created', 'S', { issue: { id: 'i1' } }));
    vi.advanceTimersByTime(100);
    expect(invalidated()).toEqual(expect.arrayContaining([projects, frequency, projectMap]));
  });

  it('任务未读 / 订阅变了只重取开着对应筛选的任务列表，别的列表不动', () => {
    const unread = issueListKeys.list('S', '/team/v1/spaces/S/issues?read_state=unread&limit=500');
    const subscribed = issueListKeys.list('S', '/team/v1/spaces/S/issues?subscribed=true&limit=500');
    const plain = issueListKeys.list('S', '/team/v1/spaces/S/issues?limit=500');
    for (const key of [unread, subscribed, plain]) qc.setQueryData(key, {});
    sync.handle(ev('issue_unread:changed', 'S', { issue_id: 'i1', unread: false }));
    vi.advanceTimersByTime(100);
    expect(invalidated()).toContain(JSON.stringify(unread));
    expect(invalidated()).not.toContain(JSON.stringify(plain));
    expect(invalidated()).not.toContain(JSON.stringify(subscribed));
    invalidate.mockClear();
    sync.handle(ev('subscriber:added', 'S', { issue_id: 'i1', user_id: 'u' }));
    vi.advanceTimersByTime(100);
    const lists = invalidated().filter((k) => k?.startsWith('["issues"'));
    expect(lists).toEqual([JSON.stringify(subscribed)]);
  });

  it('置顶未读定位只在命中的运行发新评论或目标评论被删时刷新', () => {
    const pins = pinKeys.all('S');
    qc.setQueryData(pins, [{ item_id: 'i1', unread_landing: { run_id: 'r1', comment_id: 'c1' } }]);
    for (const [type, payload, shouldRefresh] of [
      ['comment:created', { comment: { id: 'new', source_run_id: 'other' } }, false],
      ['comment:created', { comment: { id: 'new', source_run_id: 'r1' } }, true],
      ['comment:updated', { comment: { id: 'c1', source_run_id: 'r1' } }, false],
      ['comment:updated', { comment: { id: 'c1', deleted_at: '2026-11-20T00:00:00Z' } }, true],
      ['comment:deleted', { comment_id: 'c1' }, true],
    ] as const) {
      invalidate.mockClear();
      sync.handle(ev(type, 'S', payload));
      vi.advanceTimersByTime(100);
      expect(invalidated().includes(JSON.stringify(pins))).toBe(shouldRefresh);
    }
  });

  it('收件箱只刷指向变动对象的那几份：主列表、已归档分页命中才刷，已归档命中时筛选计数一起刷', () => {
    const main = ['inbox', 'S', 'main', ''];
    const archived = ['inbox', 'S', 'archived', 'status=done'];
    const facets = ['inbox', 'S', 'facets', 'status=done'];
    qc.setQueryData(main, { pages: [{ items: [{ issue_id: 'i1' }, { issue_id: null, goal_id: 'g1' }] }], pageParams: [null] });
    qc.setQueryData(archived, { pages: [{ items: [{ issue_id: 'i2' }] }], pageParams: [null] });
    qc.setQueryData(facets, { statuses: {} });
    const inboxHits = () => invalidated().filter((k) => k?.startsWith('["inbox"'));

    sync.handle(ev('issue:updated', 'S', { issue: { id: 'other' } }));
    vi.advanceTimersByTime(100);
    expect(inboxHits()).toEqual([]);

    invalidate.mockClear();
    sync.handle(ev('issue:updated', 'S', { issue: { id: 'i1' } }));
    vi.advanceTimersByTime(100);
    expect(inboxHits()).toEqual([JSON.stringify(main)]);

    invalidate.mockClear();
    sync.handle(ev('issue:deleted', 'S', { issue_id: 'i2' }));
    vi.advanceTimersByTime(100);
    expect(inboxHits()).toEqual([JSON.stringify(archived), JSON.stringify(facets)]);

    invalidate.mockClear();
    sync.handle(ev('goal:updated', 'S', { goal: { id: 'g1' } }));
    vi.advanceTimersByTime(100);
    expect(inboxHits()).toEqual([JSON.stringify(main)]);
  });

  it('成员变化连带空间列表和未读汇总（不分空间的 key）', () => {
    sync.handle(ev('member:added'));
    vi.advanceTimersByTime(100);
    expect(invalidated()).toEqual(
      expect.arrayContaining([
        JSON.stringify(['workspaces', 'S', 'members']),
        JSON.stringify(['workspaces', 'list']),
        JSON.stringify(['inbox', 'unread-summary']),
      ]),
    );
  });

  it('别人经分享链接加入（member:added）让分享链接的已用次数重取', () => {
    sync.handle(ev('member:added'));
    vi.advanceTimersByTime(100);
    expect(invalidated()).toContain(JSON.stringify(['workspaces', 'S', 'share-links']));
  });

  it('key 用事件自己的空间：别的空间的事件不动当前空间', () => {
    sync.handle(ev('property:updated', 'OTHER'));
    vi.advanceTimersByTime(100);
    expect(invalidated()).toEqual([JSON.stringify(['properties', 'OTHER'])]);
  });

  it('没带空间的事件不失效按空间分的 key', () => {
    sync.handle(ev('label:created', null));
    vi.advanceTimersByTime(100);
    expect(invalidated()).toEqual([]);
  });

  it('置顶的任务变了才失效置顶列表', () => {
    qc.setQueryData(['pins', 'S', 'u', 'list'], [{ item_id: 'i1' }]);
    sync.handle(ev('issue:updated', 'S', { issue: { id: 'other' } }));
    vi.advanceTimersByTime(100);
    expect(invalidated()).not.toContain(JSON.stringify(['pins', 'S']));
    invalidate.mockClear();
    sync.handle(ev('issue:updated', 'S', { issue: { id: 'i1' } }));
    vi.advanceTimersByTime(100);
    expect(invalidated()).toContain(JSON.stringify(['pins', 'S']));
  });
});

describe('项目最近活动', () => {
  const issue = { id: 'i1', project_id: 'p1', last_activity_at: '2026-11-19T10:00:00Z' };
  const listKeys = (spaceId: string) => [projectKeys.list(spaceId), projectListOptions(spaceId, true).queryKey];
  const projectRefreshes = () => invalidated().filter((key) => key?.startsWith('["projects"'));

  it.each([
    ['issue:updated', { issue, changes: ['description'] }],
    ['comment:created', { issue_id: 'i1', comment: { id: 'c1', issue_id: 'i1' } }],
    ['comment:updated', { issue_id: 'i1', comment: { id: 'c1', issue_id: 'i1' } }],
    ['comment:deleted', { issue_id: 'i1', comment_id: 'c1', issue_revision: 2 }],
  ] as const)('%s 刷新事件所在空间的项目列表和归档列表', async (type, payload) => {
    const lists = listKeys('OTHER');
    const untouched = [...listKeys('S'), projectKeys.members('OTHER', 'p1'), projectKeys.preferences('OTHER')];
    for (const key of [...lists, ...untouched]) qc.setQueryData(key, []);

    sync.handle(ev(type, 'OTHER', payload));
    await vi.advanceTimersByTimeAsync(1000);

    expect(projectRefreshes()).toEqual(lists.map((key) => JSON.stringify(key)));
    for (const key of lists) expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    for (const key of untouched) expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
  });

  it('连续编辑和评论以首条事件起算，合并刷新一次', async () => {
    sync.handle(ev('issue:updated', 'S', { issue, changes: ['metadata_json'] }));
    await vi.advanceTimersByTimeAsync(600);
    sync.handle(ev('comment:updated', 'S', { issue_id: 'i1', comment: { id: 'c1' } }));
    sync.handle(ev('comment:deleted', 'S', { issue_id: 'i1', comment_id: 'c1' }));
    await vi.advanceTimersByTimeAsync(399);
    expect(projectRefreshes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(projectRefreshes()).toEqual(listKeys('S').map((key) => JSON.stringify(key)));
    await vi.advanceTimersByTimeAsync(1000);
    expect(projectRefreshes()).toEqual(listKeys('S').map((key) => JSON.stringify(key)));
  });

  it('无所属项目的任务编辑、解决评论和无空间事件不影响项目活动', async () => {
    sync.handle(ev('issue:updated', 'S', { issue: { ...issue, project_id: null }, changes: ['priority'] }));
    sync.handle(ev('comment:resolved', 'S', { issue_id: 'i1' }));
    sync.handle(ev('comment:created', null, { issue_id: 'i1' }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(projectRefreshes()).toEqual([]);
  });
});

describe('对话事件只改缓存里的那一行', () => {
  const chatRow = (id: string, extra: Partial<TeamChat> = {}): TeamChat => ({
    id, space_id: 'S', employee_id: 'e1', employee_name: 'Eve', employee_archived: false, can_invoke: true,
    user_id: 'u1', title: `Chat ${id}`, project_id: null, issue_id: null, status: 'active', pinned: false,
    pinned_at: null, has_unread: false, unread_count: 0, last_message: null,
    created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', ...extra,
  });
  const list = (key: readonly unknown[]) => qc.getQueryData<TeamChat[]>(key) ?? [];
  const active = () => list(chatKeys.sessions('S'));
  const archived = () => list(chatKeys.archived('S'));

  it('整行 chat 到了就替换同一行，不失效 sessions', () => {
    qc.setQueryData(chatKeys.sessions('S'), [chatRow('c1'), chatRow('c2')]);
    const row = chatRow('c1', { title: 'renamed', has_unread: true });
    sync.handle(ev('chat:session_updated', 'S', { chat_id: 'c1', chat: row }));
    vi.advanceTimersByTime(100);
    expect(active().find((chat) => chat.id === 'c1')).toMatchObject({ title: 'renamed', has_unread: true });
    expect(active()).toHaveLength(2);
    expect(invalidated()).not.toContain(JSON.stringify(chatKeys.sessions('S')));
  });

  it('归档 / 取消归档在两份列表之间搬，且不动没加载过的归档缓存', () => {
    qc.setQueryData(chatKeys.sessions('S'), [chatRow('c1'), chatRow('c2')]);
    // 归档缓存还没加载：只能改主列表，不能凭空造一份空缓存出来
    sync.handle(ev('chat:session_updated', 'S', { chat_id: 'c1', chat: chatRow('c1', { status: 'archived' }) }));
    expect(active().map((chat) => chat.id)).toEqual(['c2']);
    expect(qc.getQueryData(chatKeys.archived('S'))).toBeUndefined();

    qc.setQueryData(chatKeys.archived('S'), [chatRow('c1', { status: 'archived' })]);
    sync.handle(ev('chat:session_updated', 'S', { chat_id: 'c1', chat: chatRow('c1') }));
    expect(active().map((chat) => chat.id)).toContain('c1');
    expect(archived()).toHaveLength(0);
  });

  it('没有整行时用消息字段补 last_message / updated_at', () => {
    qc.setQueryData(chatKeys.sessions('S'), [chatRow('c1')]);
    sync.handle(ev('chat:message', 'S', {
      chat_id: 'c1',
      message: { id: 'm1', role: 'assistant', content: 'hello', failure_reason: null, created_at: '2026-10-02T00:00:00Z' },
    }));
    expect(active()[0]).toMatchObject({
      updated_at: '2026-10-02T00:00:00Z',
      last_message: { role: 'assistant', content: 'hello', failure_reason: null, created_at: '2026-10-02T00:00:00Z' },
    });
  });

  it('删除事件把行从两份列表里都拿掉', () => {
    qc.setQueryData(chatKeys.sessions('S'), [chatRow('c1'), chatRow('c2')]);
    qc.setQueryData(chatKeys.archived('S'), [chatRow('c1', { status: 'archived' })]);
    sync.handle(ev('chat:session_deleted', 'S', { chat_id: 'c1' }));
    expect(active().map((chat) => chat.id)).toEqual(['c2']);
    expect(archived()).toHaveLength(0);
  });

  it('直接调用也忽略别的空间 / 非对话事件', () => {
    qc.setQueryData(chatKeys.sessions('S'), [chatRow('c1')]);
    applyChatEvent(qc, 'S', ev('issue:updated', 'S', { chat_id: 'c1', chat: chatRow('c1', { title: 'x' }) }));
    applyChatEvent(qc, null, ev('chat:session_updated', 'S', { chat_id: 'c1', chat: chatRow('c1', { title: 'x' }) }));
    expect(active()[0].title).toBe('Chat c1');
  });
});

describe('100ms 防抖', () => {
  it('同前缀同空间的连续事件合成一次', () => {
    sync.handle(ev('property:created'));
    vi.advanceTimersByTime(60);
    sync.handle(ev('property:updated'));
    vi.advanceTimersByTime(60);
    expect(invalidate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(40);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('不同空间各算各的', () => {
    sync.handle(ev('property:created', 'A'));
    sync.handle(ev('property:created', 'B'));
    vi.advanceTimersByTime(100);
    expect(invalidated()).toEqual([JSON.stringify(['properties', 'A']), JSON.stringify(['properties', 'B'])]);
  });
});

describe('员工 / 运行状态 1s 合并', () => {
  it('窗口从第一条事件起算，连续事件不顺延，到点先 cancel 再 invalidate', async () => {
    sync.handle(ev('run:started'));
    vi.advanceTimersByTime(600);
    sync.handle(ev('employee:status'));
    vi.advanceTimersByTime(399);
    expect(cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cancel).toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalled();
    // cancelQueries 全部发在 invalidateQueries 之前
    const firstInvalidate = invalidate.mock.invocationCallOrder[0];
    expect(Math.max(...cancel.mock.invocationCallOrder)).toBeLessThan(firstInvalidate);
    expect(invalidated()).toEqual(
      expect.arrayContaining([JSON.stringify(['workspaces', 'S', 'employees']), JSON.stringify(['runs', 'S', 'active']), JSON.stringify(['chat', 'S', 'sessions'])]),
    );
  });

  it('最近运行（判「运行失败」用）只在入队和结束时重取，派发 / 开跑 / 等目录不动；员工最近运行每次都刷', async () => {
    const recent = JSON.stringify(['runs', 'S', 'recent']);
    const employeeRuns = JSON.stringify(['runs', 'S', 'employee']);
    for (const type of ['run:dispatched', 'run:running', 'run:waiting']) {
      invalidate.mockClear();
      sync.handle(ev(type));
      await vi.advanceTimersByTimeAsync(1000);
      expect(invalidated()).not.toContain(recent);
      expect(invalidated()).not.toContain(JSON.stringify(['runs', 'S']));
      expect(invalidated()).toContain(employeeRuns);
    }
    for (const type of ['run:queued', 'run:completed', 'run:failed', 'run:cancelled']) {
      invalidate.mockClear();
      sync.handle(ev(type));
      await vi.advanceTimersByTimeAsync(1000);
      expect(invalidated()).toContain(recent);
    }
  });
  it('运行开始 / 结束只刷开着「在工作」的任务列表，别的列表不动', async () => {
    const working = issueListKeys.list('S', '/team/v1/spaces/S/issues?working=true&limit=500');
    const plain = issueListKeys.list('S', '/team/v1/spaces/S/issues?limit=500');
    qc.setQueryData(working, {});
    qc.setQueryData(plain, {});
    sync.handle(ev('run:running'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(invalidated()).toContain(JSON.stringify(working));
    expect(invalidated()).not.toContain(JSON.stringify(plain));
  });

  it('1s 内一堆事件只刷一次', async () => {
    for (let i = 0; i < 20; i++) {
      sync.handle(ev('run:progress'));
      vi.advanceTimersByTime(40);
    }
    await vi.advanceTimersByTimeAsync(1000);
    const employeesHits = invalidated().filter((k) => k === JSON.stringify(['workspaces', 'S', 'employees']));
    expect(employeesHits.length).toBeLessThanOrEqual(2);
    expect(employeesHits.length).toBeGreaterThanOrEqual(1);
  });

  it('刷新在途时再来的事件合并成一次尾部刷新', async () => {
    let release!: () => void;
    cancel.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    sync.handle(ev('employee:status'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(invalidate).not.toHaveBeenCalled(); // 卡在第一次 cancel
    sync.handle(ev('employee:status'));
    sync.handle(ev('run:done'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(invalidate).not.toHaveBeenCalled(); // 在途时不另起刷新
    release();
    await vi.advanceTimersByTimeAsync(0);
    const first = invalidate.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(1000); // 尾部补一次
    expect(invalidate.mock.calls.length).toBeGreaterThan(first);
    const after = invalidate.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(invalidate.mock.calls.length).toBe(after); // 之后不再有
  });

  it('run 事件带 chat_id 才失效对话的回复中状态', async () => {
    sync.handle(ev('run:started', 'S', {}));
    await vi.advanceTimersByTimeAsync(1000);
    expect(invalidated()).not.toContain(JSON.stringify(['chat', 'S', 'pending']));
    invalidate.mockClear();
    sync.handle(ev('run:started', 'S', { chat_id: 'c1' }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(invalidated()).toContain(JSON.stringify(['chat', 'S', 'pending']));
  });
});

describe('实时事件和首次请求重叠', () => {
  it.each([
    ['项目列表', projectKeys.list('S'), ev('project:created')],
    ['Skill 列表', ['workspaces', 'S', 'skills', 'list'], ev('skill:created')],
    ['对话列表', chatKeys.sessions('S'), ev('chat:session_created', 'S', { chat: { id: 'new' } })],
    ['对话全部已读', chatKeys.sessions('S'), ev('chat:read_all', 'S', { chat_ids: ['c1'], read_at: '2026-11-20T10:00:00Z' })],
  ])('%s重新取数，迟到的空结果不会覆盖事件后的数据', async (_name, queryKey, event) => {
    let finishFirst!: (items: string[]) => void;
    const first = new Promise<string[]>((resolve) => { finishFirst = resolve; });
    const queryFn = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(['new']);
    const observer = new QueryObserver(qc, { queryKey, queryFn });
    const unsubscribe = observer.subscribe(() => {});
    try {
      expect(queryFn).toHaveBeenCalledTimes(1);
      sync.handle(event);
      await vi.advanceTimersByTimeAsync(100);
      expect(queryFn).toHaveBeenCalledTimes(2);
      finishFirst([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(observer.getCurrentResult().data).toEqual(['new']);
    } finally {
      unsubscribe();
    }
  });
});

describe('显示快照变化', () => {
  it('display:changed 1s 内合并成一次，失效除流式运行消息以外的全部缓存', async () => {
    qc.setQueryData(['chat', 'S', 'sessions'], []);
    qc.setQueryData(['goals', 'S', 'detail', 'g1'], {});
    qc.setQueryData(['issue-detail', 'i1', 'detail'], {});
    qc.setQueryData(['run-messages', 'r1'], []);
    for (let i = 0; i < 5; i++) sync.handle(ev('display:changed', 'S', { kind: 'team_employees', id: 'e1' }));
    await vi.advanceTimersByTimeAsync(999);
    expect(invalidate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
    const stale = (key: unknown[]) => qc.getQueryState(key)?.isInvalidated;
    expect(stale(['chat', 'S', 'sessions'])).toBe(true);
    expect(stale(['goals', 'S', 'detail', 'g1'])).toBe(true);
    expect(stale(['issue-detail', 'i1', 'detail'])).toBe(true);
    expect(stale(['run-messages', 'r1'])).toBe(false);
  });

  it('dispose 后不再失效', () => {
    sync.handle(ev('display:changed'));
    sync.dispose();
    vi.advanceTimersByTime(2000);
    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe('重连与忽略', () => {
  it('reset 全部缓存失效，不走防抖', () => {
    sync.handle(ev('reset', null));
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate.mock.calls[0][0]).toBeUndefined();
  });

  it('run:message 和 connection 不触发任何失效', async () => {
    sync.handle(ev('run:message', 'S', { chat_id: 'c1' }));
    sync.handle(ev('connection', null));
    await vi.advanceTimersByTimeAsync(5000);
    expect(invalidate).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('dispose 后丢掉未到点的防抖', () => {
    sync.handle(ev('label:created'));
    sync.dispose();
    vi.advanceTimersByTime(1000);
    expect(invalidate).not.toHaveBeenCalled();
  });
});
