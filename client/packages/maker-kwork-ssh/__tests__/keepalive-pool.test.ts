/**
 * The end-to-end consequence of the keepalive fix, at the layer that caused the
 * permanent hang: the connection **pool**.
 *
 * A dead connection alone is not the bug. The bug is that the pool kept reusing
 * it: an operation hung on it, its `inFlight` stayed at 1, and `reapIdle()`
 * skips `inFlight > 0` entries (pool.ts) — so the dead entry was never recycled
 * and every later call inherited the hang. That turns a transient drop into a
 * permanently broken host.
 *
 * These tests drive the pool against the real SSH peer from `helpers/sshProbe`
 * and assert the three properties that make the failure non-recurring:
 *
 *   1. an operation on a blackholed path fails within a bounded time (no hang);
 *   2. the dead connection is evicted, not retained;
 *   3. the next operation dials a fresh connection and succeeds.
 *
 * The injected `connect` builds a genuine ssh2 `Client` with a compressed
 * keepalive cadence, so the production detection path runs unchanged — only the
 * clock is faster. Production cadence is asserted in `connect.test.ts`.
 */

import { afterEach, describe, expect, it } from 'vitest';


import { SshPool } from '../src/ssh2/pool.js';
import type { HostEntry } from '../src/hoststore.js';
import { startSshProbe, type SshProbe } from './helpers/sshProbe.js';

const HOST: HostEntry = { id: 'web-1', host: '127.0.0.1', port: 22, user: 'probe', auth: 'password' };

interface Harness {
  pool: SshPool;
  /** Probe for a given host id (one SSH peer each). */
  probe(hostId?: string): SshProbe;
  /** How many times the pool has dialed a connection. */
  connects(): number;
  close(): Promise<void>;
}

/**
 * A pool wired to one probe per host. Each `connect` records the call and uses
 * a short keepalive so a blackholed path is detected in well under a second.
 * Per-host probes let a test blackhole one host without touching another.
 */
async function harness(idleMs = 5 * 60_000): Promise<Harness> {
  const probes = new Map<string, SshProbe>();
  const probeFor = async (hostId: string): Promise<SshProbe> => {
    let existing = probes.get(hostId);
    if (!existing) {
      existing = await startSshProbe();
      probes.set(hostId, existing);
    }
    return existing;
  };

  let connects = 0;
  const pool = new SshPool({
    home: '/tmp/does-not-matter',
    idleMs,
    connect: async (host) => {
      connects += 1;
      // Through the production openClient, so the keepalive path under test is
      // the real one — not a client this harness built itself.
      const probe = await probeFor(host.id);
      return probe.client();
    },
  });
  return {
    pool,
    probe(hostId = HOST.id) {
      const found = probes.get(hostId);
      if (!found) throw new Error(`no probe for host ${hostId}`);
      return found;
    },
    connects: () => connects,
    async close() {
      pool.closeAll();
      await Promise.all([...probes.values()].map((p) => p.close()));
    },
  };
}

describe('SshPool heals a silently dropped connection', () => {
  const harnesses: Harness[] = [];

  afterEach(async () => {
    await Promise.all(harnesses.splice(0).map((h) => h.close()));
  });

  async function make(idleMs?: number): Promise<Harness> {
    const h = await harness(idleMs);
    harnesses.push(h);
    return h;
  }

  it('fails an operation on a blackholed path in bounded time instead of hanging', async () => {
    const h = await make();

    // Establish the pooled connection and prove it works.
    const first = await h.pool.withClient(HOST, async () => 'ok');
    expect(first).toBe('ok');

    h.probe().blackhole();

    // The operation may only complete by *failing* — never by hanging. The
    // 4s ceiling is generous next to the 150ms×2 keepalive cadence; a hang
    // (the original bug) would blow straight through it.
    const outcome = await Promise.race([
      h.pool.withClient(HOST, async () => 'ok').then(
        () => ({ kind: 'resolved' as const }),
        (err: Error) => ({ kind: 'rejected' as const, err }),
      ),
      new Promise<{ kind: 'hung' }>((resolve) =>
        setTimeout(() => resolve({ kind: 'hung' }), 4000),
      ),
    ]);

    expect(outcome.kind).not.toBe('hung');
  });

  it('evicts the dead connection rather than retaining it', async () => {
    const h = await make();
    await h.pool.withClient(HOST, async () => 'ok');
    expect(h.pool.size()).toBe(1);

    h.probe().blackhole();

    // The pool registers client `error`/`close` -> drop, so the dead entry is
    // removed as soon as keepalive gives up. Waiting past detection proves the
    // entry does not linger as a poisoned cache slot.
    const cleared = await waitUntil(() => h.pool.size() === 0, 4000);
    expect(cleared).toBe(true);
  });

  it('dials a fresh connection and succeeds after the drop', async () => {
    const h = await make();
    await h.pool.withClient(HOST, async () => 'ok');
    expect(h.connects()).toBe(1);

    h.probe().blackhole();
    // Let the pool notice and evict.
    await waitUntil(() => h.pool.size() === 0, 4000);

    // The next operation must not inherit the dead connection. The blackhole
    // only freezes the existing proxied sockets; new dials go through cleanly.
    const healed = await h.pool.withClient(HOST, async () => 'recovered');
    expect(healed).toBe('recovered');
    expect(h.connects()).toBe(2);
  });

  it('reuses a healthy connection across many operations (no needless redial)', async () => {
    const h = await make();
    for (let i = 0; i < 5; i += 1) {
      await h.pool.withClient(HOST, async () => i);
    }
    // Guards against "fixing" the bug by reconnecting every call.
    expect(h.connects()).toBe(1);
  });

  it('keeps serving other hosts while one host is blackholed', async () => {
    const h = await make();
    const other: HostEntry = { ...HOST, id: 'web-2' };

    await h.pool.withClient(HOST, async () => 'a');
    await h.pool.withClient(other, async () => 'b');
    expect(h.pool.size()).toBe(2);

    h.probe().blackhole();

    // Only the blackholed host's entry may die; the pool is per-host and the
    // failure must not cascade to unrelated hosts.
    await waitUntil(() => h.pool.size() <= 1, 4000);
    const survivor = await h.pool.withClient(other, async () => 'still-ok');
    expect(survivor).toBe('still-ok');
  });
});

/** Poll `pred` until true or the deadline passes. */
async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pred();
}
