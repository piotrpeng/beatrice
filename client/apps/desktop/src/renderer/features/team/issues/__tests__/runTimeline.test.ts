import { describe, expect, it } from 'vitest';

import { buildRunTimeline } from '../detail/runTimeline';
import { makeRun, pricedUsage } from './runFixtures';

const ended = (id: string, start: string, end: string, cost: number, over = {}) =>
  makeRun({ id, status: 'completed', started_at: start, completed_at: end, usage: cost ? pricedUsage(cost * 100, 0, cost) : undefined, ...over });

describe('buildRunTimeline', () => {
  const NOW = Date.parse('2026-10-24T12:00:00Z');

  it('sums cost, tokens and worked time over ended runs; charts follow tokens; runs without usage are unpriced, not zero', () => {
    const tl = buildRunTimeline(
      [
        ended('b', '2026-10-24T10:00:00Z', '2026-10-24T10:10:00Z', 3, { model: 'm1' }),
        ended('a', '2026-10-24T09:00:00Z', '2026-10-24T09:05:00Z', 1, { model: 'm2', employee_name: 'Bob' }),
        ended('c', '2026-10-24T11:00:00Z', '2026-10-24T11:01:00Z', 0),
      ],
      NOW,
    );
    expect(tl.runs.map((r) => r.run.id)).toEqual(['a', 'b', 'c']);
    expect(tl.totalCost).toBe(4);
    expect(tl.pricedCount).toBe(2);
    expect(tl.tokens.total).toBe(400);
    expect(tl.maxRunTokens).toBe(300);
    expect(tl.agentMs).toBe(16 * 60_000);
    expect(tl.runs[2].priced).toBe(false);
    expect(tl.cumulative.map((p) => p.tokens)).toEqual([100, 400, 400]);
    expect(tl.cumulative.map((p) => [p.cost, p.work])).toEqual([[1, 300_000], [4, 900_000], [4, 960_000]]);
    // 300 / 400 的 token 占比够显眼，点名它
    expect(tl.peak?.run.id).toBe('b');
  });

  it('counts failed / cancelled / active, lets an active run run until now, and ignores deferred ones', () => {
    const tl = buildRunTimeline(
      [
        ended('f', '2026-10-24T09:00:00Z', '2026-10-24T09:01:00Z', 0, { status: 'failed' }),
        ended('x', '2026-10-24T09:10:00Z', '2026-10-24T09:11:00Z', 0, { status: 'cancelled' }),
        makeRun({ id: 'live', status: 'running', started_at: '2026-10-24T11:00:00Z' }),
        makeRun({ id: 'later', status: 'deferred' }),
      ],
      NOW,
    );
    expect([tl.failedCount, tl.cancelledCount, tl.activeCount]).toEqual([1, 1, 1]);
    expect(tl.runs.map((r) => r.run.id)).not.toContain('later');
    expect(tl.runs.find((r) => r.run.id === 'live')?.endMs).toBe(NOW);
    expect(tl.elapsedMs).toBe(NOW - Date.parse('2026-10-24T09:00:00Z'));
    expect(tl.peak).toBeNull();
  });
});
