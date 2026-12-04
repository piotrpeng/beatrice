import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { SessionRegistry, type SdkQueryFactory, type SdkQueryLike } from '../src/session-registry.js';
import { SessionUsageMeter, type UsageLedgerRow } from '../src/usage-meter.js';

const SID = 'cli-uuid-1';

function assistant(id: string, usage: Record<string, number>, model = 'claude-opus-5-5') {
  return { type: 'assistant', session_id: SID, message: { id, model, usage } };
}

function result(modelUsage: Record<string, Record<string, number>>, total_cost_usd?: number) {
  return { type: 'result', session_id: SID, modelUsage, total_cost_usd };
}

function meter(cumulativeStartsAtZero = true) {
  const rows: UsageLedgerRow[] = [];
  const m = new SessionUsageMeter((r) => rows.push(...r), { cumulativeStartsAtZero });
  return { m, rows };
}

function sum(rows: UsageLedgerRow[], field: 'input' | 'output' | 'cacheRead' | 'cacheCreate') {
  return rows.reduce((acc, r) => acc + r[field], 0);
}

describe('SessionUsageMeter', () => {
  it('同一次调用拆成多条消息时只按增量记,一出现就能写盘', () => {
    const { m, rows } = meter();
    m.noteTurnStart();
    m.observe(assistant('msg_1', { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 100 }));
    m.observe(assistant('msg_1', { input_tokens: 10, output_tokens: 40, cache_read_input_tokens: 100 }));
    m.flush();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ engineSessionId: SID, model: 'claude-opus-5-5', input: 10, output: 40, cacheRead: 100 });
    expect(typeof rows[0].id).toBe('string');
  });

  it('result 的累计差补上流里看不到的调用(压缩),已按调用记过的不重复', () => {
    const { m, rows } = meter();
    m.noteTurnStart();
    m.observe(assistant('msg_1', { input_tokens: 10, output_tokens: 40 }));
    m.flush();
    // 累计里多出来的 5 / 7 / 900 是一次看不到的压缩调用。
    m.observe(result({ 'claude-opus-5-5[1m]': { inputTokens: 15, outputTokens: 47, cacheReadInputTokens: 900 } }, 1.5));
    expect(sum(rows, 'input')).toBe(15);
    expect(sum(rows, 'output')).toBe(47);
    expect(sum(rows, 'cacheRead')).toBe(900);
    expect(rows.reduce((a, r) => a + (r.costUsd ?? 0), 0)).toBeCloseTo(1.5);

    // 第二轮:只按调用记,累计差刚好等于已记的,不再多记。
    m.noteTurnStart();
    m.observe(assistant('msg_2', { input_tokens: 2, output_tokens: 3 }));
    m.observe(result({ 'claude-opus-5-5[1m]': { inputTokens: 17, outputTokens: 50, cacheReadInputTokens: 900 } }, 2));
    expect(sum(rows, 'input')).toBe(17);
    expect(sum(rows, 'output')).toBe(50);
    expect(rows.reduce((a, r) => a + (r.costUsd ?? 0), 0)).toBeCloseTo(2);
    expect(new Set(rows.map((r) => r.turnGroup)).size).toBe(2);
  });

  it('resume 起的 query 第一个 result 只定基线,不把上个进程的累计再记一遍', () => {
    const { m, rows } = meter(false);
    m.observe(assistant('msg_1', { input_tokens: 10, output_tokens: 40 }));
    m.observe(result({ 'claude-opus-5-5': { inputTokens: 5000, outputTokens: 9000 } }, 300));
    expect(sum(rows, 'input')).toBe(10);
    expect(sum(rows, 'output')).toBe(40);
    expect(rows.some((r) => r.costUsd)).toBe(false);
  });

  it('累计值变小(子进程换了)时这一段不补', () => {
    const { m, rows } = meter();
    m.observe(result({ 'claude-opus-5-5': { inputTokens: 100, outputTokens: 100 } }));
    const before = sum(rows, 'input');
    m.observe(assistant('msg_9', { input_tokens: 1, output_tokens: 1 }));
    m.observe(result({ 'claude-opus-5-5': { inputTokens: 3, outputTokens: 3 } }));
    expect(sum(rows, 'input') - before).toBe(1);
  });

  it('后台子 agent 在 result 之后的调用照样记上', () => {
    const { m, rows } = meter();
    m.observe(result({}));
    m.observe(assistant('msg_bg', { input_tokens: 4, output_tokens: 6 }, 'claude-sonnet-5'));
    m.flush();
    expect(rows.at(-1)).toMatchObject({ model: 'claude-sonnet-5', input: 4, output: 6 });
  });

  it('会话号变了先把旧会话号名下的写掉', () => {
    const { m, rows } = meter();
    m.observe(assistant('msg_1', { input_tokens: 1 }));
    m.observe({ type: 'system', session_id: 'cli-uuid-2' });
    expect(rows).toHaveLength(1);
    expect(rows[0].engineSessionId).toBe(SID);
  });
});

describe('SessionRegistry 记账文件', () => {
  it('没有桌面 attach 时也照样把这一轮写进记账文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ccmgr-ledger-'));
    const ledger = join(dir, 'usage-ledger.ndjson');
    const factory: SdkQueryFactory = (o) => {
      async function* gen(): AsyncGenerator<unknown> {
        yield { type: 'system', subtype: 'init', session_id: SID };
        for await (const _ of o.inputStream) {
          yield assistant('msg_1', { input_tokens: 3, output_tokens: 7 });
          yield result({ 'claude-opus-5-5': { inputTokens: 3, outputTokens: 7 } });
        }
      }
      const it = gen();
      const q: SdkQueryLike = {
        [Symbol.asyncIterator]: () => it,
        interrupt: async () => undefined,
        setModel: async () => undefined,
        setPermissionMode: async () => undefined,
        applyFlagSettings: async () => undefined,
      };
      return q;
    };
    try {
      const registry = new SessionRegistry({ sdkQueryFactory: factory, usageLedgerPath: ledger });
      registry.create({ sessionId: 's1', awbSessionId: 'sess-detached', cwd: dir, model: 'claude-opus-5-5', env: {} });
      registry.sendMessage('s1', { type: 'user', message: { role: 'user', content: 'hi' } });
      await vi.waitFor(async () => {
        const text = await readFile(ledger, 'utf8');
        const rows = text.trim().split('\n').map((l) => JSON.parse(l) as UsageLedgerRow);
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatchObject({ awbSessionId: 'sess-detached', engineSessionId: SID, input: 0, output: 0 });
        expect(rows[1]).toMatchObject({ awbSessionId: 'sess-detached', engineSessionId: SID, input: 3, output: 7 });
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});


it('writes validated session context on init before any desktop observes usage', () => {
  const rows: UsageLedgerRow[] = [];
  const m = new SessionUsageMeter((r) => rows.push(...r), { cumulativeStartsAtZero: true, awbSessionId: 'sess-worker' });
  m.observe({ type: 'system', subtype: 'init', session_id: SID });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ awbSessionId: 'sess-worker', engineSessionId: SID, input: 0, output: 0 });
  m.observe(assistant('call', { input_tokens: 10, output_tokens: 3 }));
  m.flush();
  expect(rows[1]).toMatchObject({ awbSessionId: 'sess-worker', input: 10, output: 3 });
});

it('rebinding to another execution session writes pending usage under the previous one first', () => {
  const rows: UsageLedgerRow[] = [];
  const m = new SessionUsageMeter((r) => rows.push(...r), { cumulativeStartsAtZero: true, awbSessionId: 'sess-run-1' });
  m.observe({ type: 'system', subtype: 'init', session_id: SID });
  m.observe(assistant('call-1', { input_tokens: 10, output_tokens: 3 }));
  m.bindSession('sess-run-2');
  m.observe(assistant('call-2', { input_tokens: 7, output_tokens: 1 }));
  m.flush();
  const by = (sid: string) => rows.filter((r) => r.awbSessionId === sid);
  expect(sum(by('sess-run-1'), 'input')).toBe(10);
  expect(sum(by('sess-run-2'), 'input')).toBe(7);
});

it('retries a failed append with the same record ids and retains new deltas', () => {
  const attempts: UsageLedgerRow[][] = [];
  const m = new SessionUsageMeter((r) => {
    attempts.push([...r]);
    if (attempts.length === 1) throw new Error('disk unavailable');
  }, { cumulativeStartsAtZero: true });
  m.observe(assistant('call-1', { input_tokens: 10 }));
  m.flush();
  m.observe(assistant('call-2', { input_tokens: 4 }));
  m.flush();
  expect(attempts[1][0]).toEqual(attempts[0][0]);
  expect(sum(attempts[1], 'input')).toBe(14);
  m.flush();
  expect(attempts).toHaveLength(2);
});
