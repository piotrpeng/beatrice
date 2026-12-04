/**
 * Phase 5 verification: detach + reattach replay.
 *
 * Scenarios:
 *   - attach with sinceSeq=0 replays everything from buffer
 *   - attach with sinceSeq=N replays only events with seq > N
 *   - buffer capacity drop → replayLossy flag
 *   - client B replaces client A, A receives 'replaced' notification, B gets replay
 */
// Modified by the Kwork project.

import { describe, expect, it, vi } from 'vitest';

import {
  SessionRegistry,
  type SdkQueryFactory,
  type SdkQueryLike,
} from '../src/session-registry.js';

function buildFakeFactory(): SdkQueryFactory {
  return (opts): SdkQueryLike => {
    async function* gen(): AsyncGenerator<unknown> {
      yield { type: 'system', subtype: 'init', session_id: 'sdk-uuid', cwd: opts.cwd, model: opts.model };
      for await (const userMsg of opts.inputStream) {
        yield {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: `echo: ${JSON.stringify(userMsg)}` }] },
        };
        yield { type: 'result', subtype: 'success' };
      }
    }
    const g = gen();
    return {
      [Symbol.asyncIterator]: () => g,
      async interrupt() {},
      async setModel() {},
      async setPermissionMode() {},
      async applyFlagSettings() {},
    };
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('detach + reattach replay', () => {
  it('attach without sinceSeq does not replay (just connects to live stream)', async () => {
    const registry = new SessionRegistry({ sdkQueryFactory: buildFakeFactory() });
    registry.create({ sessionId: 's1', cwd: '/w', model: 'm', env: {} });

    // Wait for init event to be buffered.
    await waitFor(() => registry.list()[0].lastSeq >= 1);

    const events: Array<{ kind: string; payload: unknown }> = [];
    const notify = (kind: string, p: unknown): void => {
      events.push({ kind, payload: p });
    };
    const r = await registry.attach('s1', notify);
    expect(r.replayedCount).toBe(0);
    expect(r.currentSeq).toBe(1);
    // No replay → events empty until next live event.
    expect(events).toEqual([]);
  });

  it('attach with sinceSeq=0 replays all buffered events', async () => {
    const registry = new SessionRegistry({ sdkQueryFactory: buildFakeFactory() });
    registry.create({ sessionId: 's1', cwd: '/w', model: 'm', env: {} });

    // Drive 3 events: init + (push 1 msg → assistant + result).
    await waitFor(() => registry.list()[0].lastSeq >= 1);
    registry.sendMessage('s1', { type: 'user', text: 'hi' });
    await waitFor(() => registry.list()[0].lastSeq >= 3);

    const events: Array<{ kind: string; payload: unknown }> = [];
    const notify = (kind: string, p: unknown): void => {
      events.push({ kind, payload: p });
    };
    const r = await registry.attach('s1', notify, { sinceSeq: 0 });
    expect(r.replayedCount).toBe(3);
    expect(events).toHaveLength(3);
    expect((events[0].payload as { seq: number }).seq).toBe(1);
    expect((events[1].payload as { seq: number }).seq).toBe(2);
    expect((events[2].payload as { seq: number }).seq).toBe(3);
    expect(r.replayLossy).toBe(false);
  });

  it('attach with sinceSeq=N replays only events with seq > N', async () => {
    const registry = new SessionRegistry({ sdkQueryFactory: buildFakeFactory() });
    registry.create({ sessionId: 's1', cwd: '/w', model: 'm', env: {} });

    await waitFor(() => registry.list()[0].lastSeq >= 1);
    registry.sendMessage('s1', { type: 'user', text: 'a' });
    await waitFor(() => registry.list()[0].lastSeq >= 3);

    const events: unknown[] = [];
    const notify = (_: string, p: unknown): void => {
      events.push(p);
    };
    const r = await registry.attach('s1', notify, { sinceSeq: 1 });
    expect(r.replayedCount).toBe(2);
    expect((events[0] as { seq: number }).seq).toBe(2);
    expect((events[1] as { seq: number }).seq).toBe(3);
  });

  it('attach with sinceSeq beyond lastSeq replays nothing', async () => {
    const registry = new SessionRegistry({ sdkQueryFactory: buildFakeFactory() });
    registry.create({ sessionId: 's1', cwd: '/w', model: 'm', env: {} });
    await waitFor(() => registry.list()[0].lastSeq >= 1);

    const events: unknown[] = [];
    const notify = (_: string, p: unknown): void => {
      events.push(p);
    };
    const r = await registry.attach('s1', notify, { sinceSeq: 999 });
    expect(r.replayedCount).toBe(0);
    expect(events).toEqual([]);
  });

  it('buffer capacity dropping → replayLossy when sinceSeq below bufferFirstSeq', async () => {
    const registry = new SessionRegistry({
      sdkQueryFactory: buildFakeFactory(),
      bufferCapacity: 2, // tiny buffer to force drops
    });
    registry.create({ sessionId: 's1', cwd: '/w', model: 'm', env: {} });

    // Init = seq 1. Push 2 user messages → 4 more events (echo+result × 2).
    // Total 5 events; with cap 2 only seq 4, 5 remain in buffer.
    await waitFor(() => registry.list()[0].lastSeq >= 1);
    registry.sendMessage('s1', { type: 'user', text: 'a' });
    await waitFor(() => registry.list()[0].lastSeq >= 3);
    registry.sendMessage('s1', { type: 'user', text: 'b' });
    await waitFor(() => registry.list()[0].lastSeq >= 5);

    const events: unknown[] = [];
    const notify = (_: string, p: unknown): void => {
      events.push(p);
    };
    // sinceSeq=0 → client thinks it's resuming from start, but buffer only has 4,5.
    const r = await registry.attach('s1', notify, { sinceSeq: 0 });
    expect(r.replayLossy).toBe(true);
    expect(r.replayedCount).toBe(2);
    expect((events[0] as { seq: number }).seq).toBe(4);
    expect((events[1] as { seq: number }).seq).toBe(5);
  });

  it('client B replaces client A → A gets replaced notification, B gets replay', async () => {
    const registry = new SessionRegistry({ sdkQueryFactory: buildFakeFactory() });
    registry.create({ sessionId: 's1', cwd: '/w', model: 'm', env: {} });
    await waitFor(() => registry.list()[0].lastSeq >= 1);

    const aEvents: Array<{ kind: string; payload: unknown }> = [];
    const bEvents: Array<{ kind: string; payload: unknown }> = [];
    const notifyA = vi.fn((kind: string, p: unknown): void => {
      aEvents.push({ kind, payload: p });
    });
    const notifyB = vi.fn((kind: string, p: unknown): void => {
      bEvents.push({ kind, payload: p });
    });

    await registry.attach('s1', notifyA);
    // A is now attached; live events go to it. Trigger one more event.
    registry.sendMessage('s1', { type: 'user', text: 'x' });
    await waitFor(() => registry.list()[0].lastSeq >= 3);

    // B attaches with sinceSeq=0 → A gets replaced, B gets full replay.
    const r = await registry.attach('s1', notifyB, { sinceSeq: 0 });
    expect(r.replayedCount).toBe(3); // init + assistant + result
    expect(bEvents.filter((e) => e.kind === 'event')).toHaveLength(3);
    // A received at least one 'replaced'.
    expect(aEvents.some((e) => e.kind === 'replaced')).toBe(true);
  });

  // 慢客户端:notify 在 socket 背压时返回等 drain 的 promise,重放循环必须等它,
  // 不能把缓冲区里的事件一口气全灌进 socket/内存。
  it('waits for a backpressured notify before replaying the next event', async () => {
    const registry = new SessionRegistry({ sdkQueryFactory: buildFakeFactory() });
    registry.create({ sessionId: 's1', cwd: '/w', model: 'm', env: {} });
    await waitFor(() => registry.list()[0].lastSeq >= 1);
    registry.sendMessage('s1', { type: 'user', text: 'hi' });
    await waitFor(() => registry.list()[0].lastSeq >= 3);

    const seqs: number[] = [];
    let release: (() => void) | undefined;
    const notify = (kind: string, p: unknown): void | Promise<void> => {
      if (kind !== 'event') return;
      seqs.push((p as { seq: number }).seq);
      if (seqs.length === 1) {
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return;
    };

    let attachSettled = false;
    const attachPromise = registry.attach('s1', notify, { sinceSeq: 0 }).then((r) => {
      attachSettled = true;
      return r;
    });
    await waitFor(() => release !== undefined);
    await new Promise((r) => setTimeout(r, 10));
    // 第一条还在等 drain:attach 不能提前返回,后续事件也不能先发。
    expect(attachSettled).toBe(false);
    expect(seqs).toEqual([1]);

    release!();
    const r = await attachPromise;
    expect(r.replayedCount).toBe(3);
    expect(seqs).toEqual([1, 2, 3]);
  });

  // 重放途中产生的实时事件只进 buffer,由重放循环按 seq 续上,不能插到旧事件前面。
  it('queues live events behind the replay while it is draining', async () => {
    const registry = new SessionRegistry({ sdkQueryFactory: buildFakeFactory() });
    registry.create({ sessionId: 's1', cwd: '/w', model: 'm', env: {} });
    await waitFor(() => registry.list()[0].lastSeq >= 1);

    const seqs: number[] = [];
    let release: (() => void) | undefined;
    const notify = (kind: string, p: unknown): void | Promise<void> => {
      if (kind !== 'event') return;
      seqs.push((p as { seq: number }).seq);
      if (seqs.length === 1) {
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return;
    };

    const attachPromise = registry.attach('s1', notify, { sinceSeq: 0 });
    await waitFor(() => release !== undefined);
    // 重放卡在第一条时来一轮新事件:它们只进 buffer,不直接 notify。
    registry.sendMessage('s1', { type: 'user', text: 'live' });
    await waitFor(() => registry.list()[0].lastSeq >= 3);
    expect(seqs).toEqual([1]);

    release!();
    const r = await attachPromise;
    expect(r.replayedCount).toBe(3);
    expect(seqs).toEqual([1, 2, 3]);
  });

  // 4000 条之外再加 64 MiB 字节上限:单条大事件能把最旧的几条挤出缓冲。
  it('drops the oldest replay events when the buffered bytes exceed the limit', async () => {
    const registry = new SessionRegistry({
      sdkQueryFactory: buildFakeFactory(),
      bufferByteLimit: 4 * 1024,
    });
    registry.create({ sessionId: 's1', cwd: '/w', model: 'm', env: {} });
    await waitFor(() => registry.list()[0].lastSeq >= 1);
    // 回显的 assistant 事件带 10 KB 文本,超过整个字节上限 → 它和更旧的 init 都该被丢。
    registry.sendMessage('s1', { type: 'user', text: 'A'.repeat(10_000) });
    await waitFor(() => registry.list()[0].lastSeq >= 3);

    const seqs: number[] = [];
    const r = await registry.attach(
      's1',
      (kind, p) => {
        if (kind === 'event') seqs.push((p as { seq: number }).seq);
      },
      { sinceSeq: 0 },
    );
    expect(seqs).toEqual([3]);
    expect(r.replayedCount).toBe(1);
    expect(r.replayLossy).toBe(true);
  });
});
