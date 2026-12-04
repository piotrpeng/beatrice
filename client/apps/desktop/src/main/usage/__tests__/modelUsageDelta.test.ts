// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import {
  ClaudeOutputLagTimingGuard,
  buildObservedTurnUsageByModel,
  computeModelUsageDeltas,
  type ModelUsageCumulative,
  type ModelUsageDeltaEntry,
} from '../modelUsageDelta';

function snap(over: Partial<ModelUsageCumulative> = {}): ModelUsageCumulative {
  return {
    costUSD: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    ...over,
  };
}

describe('computeModelUsageDeltas', () => {
  it('首份报告说不清是不是全新起、又没有实测分段: 只立基线不记账', () => {
    const { next, deltas } = computeModelUsageDeltas(undefined, {
      'claude-opus-4-8': {
        costUSD: 0.5,
        inputTokens: 100,
        outputTokens: 200,
        cacheReadInputTokens: 3000,
        cacheCreationInputTokens: 400,
      },
    });
    expect(deltas).toEqual([]);
    expect(next.get('claude-opus-4-8')).toEqual(snap({
      costUSD: 0.5,
      inputTokens: 100,
      outputTokens: 200,
      cacheReadInputTokens: 3000,
      cacheCreationInputTokens: 400,
    }));
  });

  it('monotonic increase: delta = cumulative - last', () => {
    const prev = new Map([['m', snap({ costUSD: 1, inputTokens: 10, outputTokens: 20 })]]);
    const { deltas } = computeModelUsageDeltas(prev, {
      m: { costUSD: 1.25, inputTokens: 15, outputTokens: 26, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    });
    expect(deltas).toEqual([
      {
        model: 'm',
        costUsdDelta: 0.25,
        inputTokensDelta: 5,
        outputTokensDelta: 6,
        cacheReadTokensDelta: 0,
        cacheCreateTokensDelta: 0,
      },
    ]);
  });

  it('累计值归零 (子进程重 spawn): 重新立基线, 不产生负数也不硬认这份累计', () => {
    const prev = new Map([['m', snap({ costUSD: 2, inputTokens: 1000, outputTokens: 500 })]]);
    const cur = {
      m: { costUSD: 0.1, inputTokens: 50, outputTokens: 30, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    };
    const { next, deltas } = computeModelUsageDeltas(prev, cur);
    expect(deltas).toEqual([]);
    expect(next.get('m')!.costUSD).toBe(0.1);

    // 有实测分段时同一份数据照常记账 —— 归零轮不会白丢。
    const observed = new Map([
      ['m', { inputTokens: 50, outputTokens: 30, cacheReadTokens: 0, cacheCreateTokens: 0 }],
    ]);
    const { deltas: rescued } = computeModelUsageDeltas(prev, cur, observed);
    expect(rescued[0].inputTokensDelta).toBe(50);
    expect(rescued[0].costUsdDelta).toBe(0.1);
  });

  it('multi-model: independent deltas, unchanged model omitted', () => {
    const prev = new Map([
      ['a', snap({ costUSD: 1, inputTokens: 10 })],
      ['b', snap({ costUSD: 0.5, inputTokens: 5 })],
    ]);
    const { deltas } = computeModelUsageDeltas(prev, {
      a: { costUSD: 1.5, inputTokens: 20, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      b: { costUSD: 0.5, inputTokens: 5, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    });
    expect(deltas.map((d) => d.model)).toEqual(['a']);
  });

  it('本次没报的模型保留旧快照, 新出现的模型先立基线', () => {
    const prev = new Map([['stale', snap({ costUSD: 3 })]]);
    const { next, deltas } = computeModelUsageDeltas(prev, {
      fresh: { costUSD: 0.2, inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    });
    expect(deltas).toEqual([]);
    expect(next.get('fresh')!.costUSD).toBe(0.2);
    expect(next.get('stale')).toEqual(snap({ costUSD: 3 }));
  });

  it('missing / malformed fields sanitize to zero instead of NaN', () => {
    const { deltas } = computeModelUsageDeltas(undefined, {
      m: { costUSD: 'oops', inputTokens: -5, outputTokens: Infinity },
      '': { costUSD: 1 },
    });
    expect(deltas).toEqual([]);
  });
});

describe('没有基线时的三档取值 (重启后 attach 回活着的会话)', () => {
  /** 桌面重启后 attach 回来: 累计值含整条会话, 3 轮下来 17.5 万。 */
  const wholeSession = {
    'grok-4.6[1m]': {
      costUSD: 1.5,
      inputTokens: 140000,
      outputTokens: 181,
      cacheReadInputTokens: 35000,
      cacheCreationInputTokens: 0,
    },
  };
  /** 本轮实测: translator 按请求攒的分段, 只含这一轮。 */
  const observed = new Map([
    ['grok-4.6', { inputTokens: 34958, outputTokens: 3, cacheReadTokens: 34816, cacheCreateTokens: 0 }],
  ]);

  it('全新起的 query: 累计值就是本轮, 全额计入', () => {
    const { deltas } = computeModelUsageDeltas(undefined, wholeSession, undefined, {
      cumulativeStartsAtZero: true,
    });
    expect(deltas[0].inputTokensDelta).toBe(140000);
    expect(deltas[0].costUsdDelta).toBe(1.5);
  });

  it('重连 + 有实测分段: 用实测值, 不碰那份累计值', () => {
    const { deltas } = computeModelUsageDeltas(undefined, wholeSession, observed, {
      cumulativeStartsAtZero: false,
    });
    expect(deltas[0].inputTokensDelta).toBe(34958);
    expect(deltas[0].cacheReadTokensDelta).toBe(34816);
    // 费用没有分段口径, 实测与累计又对不上 → 记 0, 不把整条会话的钱算进这一轮
    expect(deltas[0].costUsdDelta).toBe(0);
  });

  it('重连 + 没有实测分段: 整轮跳过, 绝不重记整条会话', () => {
    const { next, deltas } = computeModelUsageDeltas(undefined, wholeSession, undefined, {
      cumulativeStartsAtZero: false,
    });
    expect(deltas).toEqual([]);
    // 基线已立好, 下一轮照常按差值记账
    const { deltas: nextTurn } = computeModelUsageDeltas(next, {
      'grok-4.6[1m]': {
        costUSD: 1.6,
        inputTokens: 175000,
        outputTokens: 200,
        cacheReadInputTokens: 35000,
        cacheCreationInputTokens: 0,
      },
    });
    expect(nextTurn[0].inputTokensDelta).toBe(35000);
  });

  it('分段与累计逐桶相等时才认那笔钱', () => {
    const single = {
      'grok-4.6': {
        costUSD: 0.2,
        inputTokens: 100,
        outputTokens: 10,
        cacheReadInputTokens: 5,
        cacheCreationInputTokens: 1,
      },
    };
    const exact = new Map([
      ['grok-4.6', { inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, cacheCreateTokens: 1 }],
    ]);
    const { deltas } = computeModelUsageDeltas(undefined, single, exact, {
      cumulativeStartsAtZero: false,
    });
    expect(deltas[0].costUsdDelta).toBe(0.2);
  });
});

describe('buildObservedTurnUsageByModel', () => {
  const seg = (over = {}) => ({
    model: 'grok-4.6[1m]',
    inputTokens: 10,
    outputTokens: 2,
    cacheReadTokens: 1,
    cacheCreateTokens: 0,
    ...over,
  });

  it('按模型合并, 并去掉网关路由后缀', () => {
    const m = buildObservedTurnUsageByModel([seg(), seg()]);
    expect(m?.get('grok-4.6')).toEqual({
      inputTokens: 20,
      outputTokens: 4,
      cacheReadTokens: 2,
      cacheCreateTokens: 0,
    });
  });

  it('分段与 result.usage 对不上也照用 (强杀重起那一轮靠它记账)', () => {
    expect(buildObservedTurnUsageByModel([seg()])?.get('grok-4.6')?.inputTokens).toBe(10);
  });

  it('任一分段说不清模型就整份作废', () => {
    expect(buildObservedTurnUsageByModel([seg(), seg({ model: undefined })])).toBeUndefined();
  });

  it('空分段不给值', () => {
    expect(buildObservedTurnUsageByModel([])).toBeUndefined();
  });
});

describe('ClaudeOutputLagTimingGuard', () => {
  const lagged: ModelUsageDeltaEntry[] = [
    {
      model: 'claude-opus-4-8',
      costUsdDelta: 0,
      inputTokensDelta: 100,
      outputTokensDelta: 7,
      cacheReadTokensDelta: 20_000,
      cacheCreateTokensDelta: 0,
    },
  ];
  const settled: ModelUsageDeltaEntry[] = [
    {
      model: 'claude-opus-4-8',
      costUsdDelta: 0,
      inputTokensDelta: 100,
      outputTokensDelta: 3_200,
      cacheReadTokensDelta: 20_000,
      cacheCreateTokensDelta: 0,
    },
  ];

  it('suppresses the detected turn and the following backfill turn only', () => {
    const guard = new ClaudeOutputLagTimingGuard();
    expect(guard.evaluate('session-1', lagged, true, 'msg_vrtx_1')).toEqual({
      detected: true,
      suppressTiming: true,
    });
    expect(guard.evaluate('session-1', settled, true)).toEqual({
      detected: false,
      suppressTiming: true,
    });
    expect(guard.evaluate('session-1', settled, true)).toEqual({
      detected: false,
      suppressTiming: false,
    });
  });

  it('keeps a lagged continuation product turn suppressed through its final segment', () => {
    const guard = new ClaudeOutputLagTimingGuard();
    expect(guard.evaluate('session-1', lagged, false, 'msg_vrtx_1').suppressTiming).toBe(true);
    expect(guard.evaluate('session-1', settled, true).suppressTiming).toBe(true);
    expect(guard.evaluate('session-1', settled, true).suppressTiming).toBe(true);
    expect(guard.evaluate('session-1', settled, true).suppressTiming).toBe(false);
  });

  it('clears pending suppression per session', () => {
    const guard = new ClaudeOutputLagTimingGuard();
    guard.evaluate('session-1', lagged, true, 'msg_vrtx_1');
    guard.clear('session-1');
    expect(guard.evaluate('session-1', settled, true).suppressTiming).toBe(false);
  });

  it('does not suppress a legitimate short reply without Vertex evidence', () => {
    const guard = new ClaudeOutputLagTimingGuard();
    expect(guard.evaluate('session-1', lagged, true)).toEqual({
      detected: false,
      suppressTiming: false,
    });
  });

  it('does not arm next-turn suppression from a failed Vertex turn', () => {
    const guard = new ClaudeOutputLagTimingGuard();
    expect(guard.evaluate('session-1', lagged, true, 'msg_vrtx_1', false)).toEqual({
      detected: false,
      suppressTiming: false,
    });
    expect(guard.evaluate('session-1', settled, true)).toEqual({
      detected: false,
      suppressTiming: false,
    });
  });
});
