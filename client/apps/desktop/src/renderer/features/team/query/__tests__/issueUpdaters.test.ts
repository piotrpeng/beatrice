/**
 * 任务列表缓存的原位更新：revision 丢旧事件、换组挪条数、删除、拿不准时失效、乐观更新不产生失效。
 */
import type { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it } from 'vitest';

import type { TeamIssue } from '../../issues/types';
import { createTeamQueryClient } from '../client';
import { applyIssueChange, applyIssueEvent, applyOptimisticIssuePatch, groupKeyOf, type IssueListData, listCriteria, removeIssueFromLists } from '../issueUpdaters';
import { issueListKeys } from '../queries';

const mk = (id: string, over: Partial<TeamIssue> = {}): TeamIssue =>
  ({ id, title: id, status: 'todo', priority: 'none', position: 1, revision: 1, assignee_type: null, assignee_id: null, project_id: null, parent_id: null, properties: {}, labels: [], ...over }) as unknown as TeamIssue;

const data = (issues: TeamIssue[], over: Partial<IssueListData> = {}): IssueListData => ({
  issues,
  total: issues.length,
  fetchVersion: Symbol(),
  groupBy: null,
  totals: {},
  loaded: {},
  hiddenTotal: 0,
  hiddenStatuses: [],
  hide: [],
  depths: {},
  ...listCriteria({}, undefined),
  ...over,
});

const key = (shape = 'a') => issueListKeys.list('S', shape);
let qc: QueryClient;
const read = (shape = 'a') => qc.getQueryData<IssueListData>(key(shape))!;

beforeEach(() => {
  qc = createTeamQueryClient();
});

describe('applyIssueChange', () => {
  it('就地改那一条，别的条引用不变', () => {
    const a = mk('a');
    const b = mk('b');
    qc.setQueryData(key(), data([a, b]));
    expect(applyIssueChange(qc, 'S', mk('a', { title: 'new', revision: 2 }), { changes: ['title'], revision: 2 })).toEqual([]);
    expect(read().issues[0].title).toBe('new');
    expect(read().issues[1]).toBe(b);
  });

  it('invalidates lists showing a prerequisite whose title or status changed', () => {
    const waiting = mk('waiting', { unblock: { issues: [{ issue_id: 'pre', identifier: 'S-1', title: 'Old', status: 'todo' }] } });
    qc.setQueryData(key(), data([waiting]));
    const patch = { id: 'pre', title: 'New' };
    expect(applyIssueChange(qc, 'S', patch, { changes: ['title'] })).toEqual([key()]);
    expect(applyIssueChange(qc, 'S', patch, { changes: ['title'], optimistic: true })).toEqual([]);
    expect(applyIssueChange(qc, 'S', { id: 'pre', priority: 'high' }, { changes: ['priority'] })).toEqual([]);
  });

  it('revision 比缓存旧或一样的事件整条丢掉', () => {
    qc.setQueryData(key(), data([mk('a', { revision: 5, title: 'x' })]));
    applyIssueChange(qc, 'S', mk('a', { revision: 5, title: 'same' }), { revision: 5, changes: ['title'] });
    applyIssueChange(qc, 'S', mk('a', { revision: 4, title: 'old' }), { revision: 4, changes: ['title'] });
    expect(read().issues[0].title).toBe('x');
  });

  it('换组：条数和已加载数从旧组挪到新组，总数不变', () => {
    qc.setQueryData(key(), data([mk('a'), mk('b', { status: 'done' })], { groupBy: 'status', totals: { todo: 3, done: 1 }, loaded: { todo: 1, done: 1 }, total: 4 }));
    applyIssueChange(qc, 'S', mk('a', { status: 'done', revision: 2 }), { revision: 2, changes: ['status'] });
    expect(read()).toMatchObject({ totals: { todo: 2, done: 2 }, loaded: { todo: 0, done: 2 }, total: 4 });
  });

  it('筛选相关字段变了：改了缓存，同时报告要重取', () => {
    qc.setQueryData(key(), data([mk('a')], listCriteria({ status: ['todo'] }, undefined) as never));
    const stale = applyIssueChange(qc, 'S', mk('a', { status: 'done', revision: 2 }), { revision: 2, changes: ['status'] });
    expect(stale).toEqual([key()]);
    expect(read().issues[0].status).toBe('done');
  });

  it('不在列表里的任务：不影响这份列表的改动不失效，可能进来的才失效', () => {
    qc.setQueryData(key('plain'), data([mk('a')]));
    qc.setQueryData(key('filtered'), data([mk('a')], listCriteria({ status: ['done'] }, undefined)));
    expect(applyIssueChange(qc, 'S', mk('z', { title: 't', revision: 2 }), { revision: 2, changes: ['title'] })).toEqual([]);
    expect(applyIssueChange(qc, 'S', mk('z', { status: 'done', revision: 2 }), { revision: 2, changes: ['status'] })).toEqual([key('filtered')]);
  });

  it('还有没加载的尾巴时，不在列表里的任务换组 / 改序要失效', () => {
    qc.setQueryData(key(), data([mk('a')], { groupBy: 'status', totals: { todo: 9 }, loaded: { todo: 1 }, total: 9 }));
    expect(applyIssueChange(qc, 'S', mk('z', { title: 't', revision: 2 }), { revision: 2, changes: ['title'] })).toEqual([]);
    expect(applyIssueChange(qc, 'S', mk('z', { status: 'done', revision: 2 }), { revision: 2, changes: ['status'] })).toEqual([key()]);
  });

  it('改动跨过隐藏的状态：重取', () => {
    qc.setQueryData(key(), data([mk('a')], { groupBy: 'status', totals: { todo: 1 }, loaded: { todo: 1 }, hide: ['done'] }));
    expect(applyIssueChange(qc, 'S', mk('a', { status: 'done', revision: 2 }), { revision: 2, changes: ['status'] })).toEqual([key()]);
  });

  it('手动顺序下 position 变了就地重排', () => {
    qc.setQueryData(key(), data([mk('a', { position: 1 }), mk('b', { position: 2 })]));
    applyIssueChange(qc, 'S', mk('a', { position: 3, revision: 2 }), { revision: 2, changes: ['position'] });
    expect(read().issues.map((i) => i.id)).toEqual(['b', 'a']);
  });

  it('按别的字段排序：排序字段变了重取', () => {
    qc.setQueryData(key(), data([mk('a')], listCriteria({ sort: 'priority' }, undefined)));
    expect(applyIssueChange(qc, 'S', mk('a', { priority: 'high', revision: 2 }), { revision: 2, changes: ['priority'] })).toEqual([key()]);
  });

  it('子任务状态变了：父任务也在列表里时重取（子任务进度）', () => {
    qc.setQueryData(key(), data([mk('p'), mk('c', { parent_id: 'p' })]));
    expect(applyIssueChange(qc, 'S', mk('c', { parent_id: 'p', status: 'done', revision: 2 }), { revision: 2, changes: ['status'] })).toEqual([key()]);
  });

  it('乐观更新：不带 revision 总是生效，也不产生失效，别的空间 / 不在列表里的不动', () => {
    qc.setQueryData(key(), data([mk('a')], listCriteria({ status: ['todo'] }, undefined)));
    qc.setQueryData(issueListKeys.list('OTHER', 'a'), data([mk('a')]));
    expect(applyIssueChange(qc, 'S', { id: 'a', status: 'done' }, { optimistic: true })).toEqual([]);
    expect(applyIssueChange(qc, 'S', { id: 'zzz', status: 'done' }, { optimistic: true })).toEqual([]);
    expect(read().issues[0].status).toBe('done');
    expect(qc.getQueryData<IssueListData>(issueListKeys.list('OTHER', 'a'))!.issues[0].status).toBe('todo');
  });

  it('拖到另一列松手后：同 revision 的旧事件不把卡片拉回原列，服务端回显后停在新列', () => {
    qc.setQueryData(key(), data([mk('a', { status: 'todo', revision: 1 })]));
    applyOptimisticIssuePatch(qc, 'S', { id: 'a', status: 'in_progress' });
    expect(read().issues[0].status).toBe('in_progress');
    applyIssueChange(qc, 'S', mk('a', { status: 'todo', revision: 1 }), { revision: 1, changes: ['status'] });
    expect(read().issues[0].status).toBe('in_progress');
    applyIssueChange(qc, 'S', mk('a', { status: 'in_progress', revision: 2 }), { revision: 2, changes: ['status'] });
    expect(read().issues).toHaveLength(1);
    expect(read().issues[0].status).toBe('in_progress');
  });
});

describe('removeIssueFromLists', () => {
  it('摘掉那条并扣掉总数和所在组的条数', () => {
    qc.setQueryData(key(), data([mk('a'), mk('b')], { groupBy: 'status', totals: { todo: 5 }, loaded: { todo: 2 }, total: 5 }));
    expect(removeIssueFromLists(qc, 'S', 'a')).toEqual([]);
    expect(read()).toMatchObject({ total: 4, totals: { todo: 4 }, loaded: { todo: 1 } });
    expect(read().issues.map((i) => i.id)).toEqual(['b']);
  });

  it('不在列表里：列表是完整的就不管，有没加载的尾巴才重取', () => {
    qc.setQueryData(key('full'), data([mk('a')]));
    qc.setQueryData(key('partial'), data([mk('a')], { total: 9 }));
    expect(removeIssueFromLists(qc, 'S', 'z')).toEqual([key('partial')]);
  });
});

describe('applyIssueEvent', () => {
  const event = (type: string, payload: unknown, space_id: string | null = 'S') => ({ type, space_id, payload }) as never;

  it('created 失效全部列表，筛选计数一起标过期', () => {
    expect(applyIssueEvent(qc, 'S', event('issue:created', { issue: mk('n') }))).toEqual([issueListKeys.all('S'), issueListKeys.facetsAll('S')]);
  });

  it('默认视图按创建顺序打破位置并列，其他空间不受影响；满组仍按服务器分页', () => {
    const a = mk('a', { created_at: '2026-11-20T10:00:00Z' });
    const b = mk('b', { created_at: a.created_at });
    const page = data([a], { groupBy: 'status', totals: { todo: 1 }, loaded: { todo: 1 }, createPageSize: 50 });
    qc.setQueryData(key('room'), page);
    qc.setQueryData(key('full'), { ...page, createPageSize: 1 });
    qc.setQueryData(issueListKeys.list('OTHER', 'room'), page);
    expect(applyIssueEvent(qc, 'S', event('issue:created', { issue: b }))).toEqual([key('full'), issueListKeys.facetsAll('S')]);
    expect(read('room').issues.map((row) => row.id)).toEqual(['b', 'a']);
    expect(read('full')).toBeDefined();
    expect(read('full').issues).toHaveLength(1);
    expect(qc.getQueryData(issueListKeys.list('OTHER', 'room'))).toBe(page);
  });

  it('新建子任务时从服务端重取父任务进度', () => {
    const created = mk('child', { parent_id: 'parent', created_at: '2026-11-20T10:00:00Z' });
    expect(applyIssueEvent(qc, 'S', event('issue:created', { issue: created }))).toEqual([
      issueListKeys.all('S'), issueListKeys.facetsAll('S'),
    ]);
  });

  it('updated 带完整任务：就地改；标签事件和它同 revision 时丢掉', () => {
    qc.setQueryData(key(), data([mk('a')]));
    applyIssueEvent(qc, 'S', event('issue:updated', { issue: mk('a', { revision: 2, labels: [{ id: 'l' } as never] }), issue_revision: 2, changes: ['labels'] }));
    expect(read().issues[0].labels).toHaveLength(1);
    applyIssueEvent(qc, 'S', event('issue_labels:changed', { issue_id: 'a', labels: [], issue_revision: 2 }));
    expect(read().issues[0].labels).toHaveLength(1);
    applyIssueEvent(qc, 'S', event('issue_labels:changed', { issue_id: 'a', labels: [], issue_revision: 3 }));
    expect(read().issues[0].labels).toHaveLength(0);
  });

  it('deleted 摘掉；没带空间的事件什么都不做；别的事件不管', () => {
    qc.setQueryData(key(), data([mk('a')]));
    applyIssueEvent(qc, 'S', event('issue:deleted', { issue_id: 'a' }));
    expect(read().issues).toEqual([]);
    expect(applyIssueEvent(qc, null, event('issue:created', {}, null))).toEqual([]);
    expect(applyIssueEvent(qc, 'S', event('run:started', {}))).toEqual([]);
  });
});

describe('groupKeyOf', () => {
  it('和服务端分组键同口径', () => {
    const i = mk('a', { assignee_type: 'employee', assignee_id: 'e1', project_id: 'p1', properties: { x: 'opt' } });
    expect(groupKeyOf(i, 'status')).toBe('todo');
    expect(groupKeyOf(i, 'assignee')).toBe('employee:e1');
    expect(groupKeyOf(mk('b'), 'assignee')).toBe('none');
    expect(groupKeyOf(i, 'project')).toBe('p1');
    expect(groupKeyOf(i, 'property:x')).toBe('opt');
    expect(groupKeyOf(mk('b'), 'property:x')).toBe('none');
  });
});
