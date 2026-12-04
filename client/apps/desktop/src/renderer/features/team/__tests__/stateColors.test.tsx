// @vitest-environment jsdom
// 状态六色表（ADR-0037）：「等你回复」怎么认、运行状态标签取哪一色
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

import { RunStatusTag, awaitingRunIds } from '../employees/EmployeeRuns';
import type { EmployeeRun } from '../employees/types';
import { STATE, STATUS_DEFAULT_COLORS } from '../stateColors';
import { awaitsReplyFrom, type Wakeup } from '../wakeups/model';

afterEach(cleanup);

const wait = (o: Partial<Wakeup> = {}) =>
  ({
    kind: 'event', condition: null, event_types: ['comment.created'], employee_id: 'e1',
    filter_actor_type: 'member', filter_actor_id: 'me', ...o,
  }) as Wakeup;

const run = (o: Partial<EmployeeRun>) =>
  ({ id: 'r', issue_id: 'i1', employee_id: 'e1', status: 'completed', created_at: '2026-11-01T00:00:00Z', ...o }) as EmployeeRun;

describe('awaitsReplyFrom', () => {
  it('只认「只等评论、指定的回复人就是我」', () => {
    expect(awaitsReplyFrom(wait(), 'me')).toBe(true);
    expect(awaitsReplyFrom(wait(), 'bob')).toBe(false);
    expect(awaitsReplyFrom(wait(), null)).toBe(false);
    expect(awaitsReplyFrom(wait({ filter_actor_type: null, filter_actor_id: null }), 'me')).toBe(false); // 等任意人
    expect(awaitsReplyFrom(wait({ filter_actor_type: 'employee' }), 'me')).toBe(false);
    expect(awaitsReplyFrom(wait({ event_types: ['comment.created', 'issue.updated'] }), 'me')).toBe(false);
    expect(awaitsReplyFrom(wait({ kind: 'at' }), 'me')).toBe(false);
  });
});

describe('awaitingRunIds', () => {
  const summaries = { i1: { previews: [wait()] } };

  it('这位员工在这条任务上最近一次运行已完成、任务上挂着它等我回复的规则 → 算等你回复', () => {
    const runs = [run({ id: 'old', created_at: '2026-11-01T00:00:00Z' }), run({ id: 'new', created_at: '2026-11-02T00:00:00Z' })];
    expect([...awaitingRunIds(runs, summaries, 'me')]).toEqual(['new']);
  });

  it('最近一次没完成、等的不是我、规则是别的员工的、或任务上没有规则 → 都不算', () => {
    expect(awaitingRunIds([run({ status: 'failed' })], summaries, 'me').size).toBe(0);
    expect(awaitingRunIds([run({})], summaries, 'bob').size).toBe(0);
    expect(awaitingRunIds([run({ employee_id: 'e2' })], summaries, 'me').size).toBe(0);
    expect(awaitingRunIds([run({ issue_id: 'i2' })], summaries, 'me').size).toBe(0);
    expect(awaitingRunIds([run({ issue_id: null })], summaries, 'me').size).toBe(0);
  });
});

describe('RunStatusTag', () => {
  const tag = (status: string, awaiting = false) => {
    render(<RunStatusTag status={status} awaiting={awaiting} />);
    const el = screen.getByText(awaiting ? 'status.awaiting' : `status.${status}`);
    cleanup();
    return el.className;
  };

  it('在跑橙、做完绿、失败红、没轮到 / 已停止灰，等你回复青', () => {
    expect(tag('running')).toContain(STATE.orange.tint);
    expect(tag('dispatched')).toContain(STATE.orange.tint);
    expect(tag('completed')).toContain(STATE.green.tint);
    expect(tag('failed')).toContain(STATE.red.tint);
    for (const s of ['queued', 'deferred', 'waiting_local_directory', 'cancelled']) expect(tag(s)).toContain(STATE.gray.tint);
    expect(tag('completed', true)).toContain(STATE.teal.tint);
  });
});

describe('STATUS_DEFAULT_COLORS', () => {
  it('新建状态按分类取的默认色和内置状态同色：未开始灰、已开始琥珀、已完成蓝、已关闭灰', () => {
    expect(STATUS_DEFAULT_COLORS).toEqual({ unstarted: '#6b7280', started: '#f59e0b', done: '#3b82f6', closed: '#6b7280' });
  });
});
