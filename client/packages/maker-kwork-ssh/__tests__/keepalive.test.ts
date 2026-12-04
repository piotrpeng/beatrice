/**
 * The bug this file exists for: a pooled SSH connection whose path is dropped
 * *silently* (NAT eviction, dead middlebox, suspended peer) left the client
 * believing the session was alive. The next `ssh_read` wrote into the void and
 * then hung until some outer layer gave up. The fix is SSH-level keepalive;
 * this file proves it works against a real SSH peer over a real socket.
 *
 * Why a real peer rather than a mocked `Client`: `connect.test.ts` already
 * asserts the keepalive *options* reach `client.connect(...)`. That is a
 * config-shape test — it would still pass if ssh2 ignored the option, or if
 * the strike counter reset on a successful local write instead of on an
 * answered ping. Only a genuine session whose wire is cut can prove otherwise.
 *
 * Blackholing (pausing, never closing) reproduces the defining property of the
 * real failure: no FIN and no RST reach the client.
 *
 * Timing is compressed — the same code path with a 150ms interval instead of
 * the production 15s, so the suite stays fast. The production constants are
 * asserted in `connect.test.ts`.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { startSshProbe, type SshProbe } from './helpers/sshProbe.js';

describe('SSH keepalive detects a silently dropped path', () => {
  const probes: SshProbe[] = [];

  afterEach(async () => {
    await Promise.all(probes.splice(0).map((p) => p.close()));
  });

  async function probe(): Promise<SshProbe> {
    const p = await startSshProbe();
    probes.push(p);
    return p;
  }

  it('gives up with a keepalive error once replies stop, instead of hanging', async () => {
    const p = await probe();
    const client = await p.client();

    // Cut the wire with no FIN/RST — exactly what NAT eviction looks like.
    p.blackhole();

    const err = await p.firstError(client);
    expect(err.message).toMatch(/keepalive/i);
    client.end();
  });

  it('never emits an error while the path stays healthy', async () => {
    const p = await probe();
    const client = await p.client();

    // Many keepalive rounds complete here. A false positive would be a chronic
    // reconnect loop in production, so this guards the opposite failure.
    expect(await p.noErrorWithin(client, 900)).toBeNull();
    client.end();
  });

  it('resets the strike counter on each answered ping, so it survives a long healthy idle', async () => {
    const p = await probe();
    // countMax = 1 would fire on the first unanswered ping. Staying quiet for
    // several intervals proves replies reset the counter, not local writes.
    const client = await p.client({ keepaliveCountMax: 1 });

    expect(await p.noErrorWithin(client, 750)).toBeNull();
    client.end();
  });

  it('detects the drop even with a long idle preceding it', async () => {
    const p = await probe();
    const client = await p.client();

    // "User walked away": pings keep the path warm for a while, then it dies.
    await new Promise((r) => setTimeout(r, 400));
    p.blackhole();

    const err = await p.firstError(client);
    expect(err.message).toMatch(/keepalive/i);
    client.end();
  });

  it('leaves the socket closed after giving up, so the pool can evict and redial', async () => {
    const p = await probe();
    const client = await p.client();
    p.blackhole();
    await p.firstError(client);

    // The pool keys off `close`/`error` to drop a dead entry; a half-open
    // client would leave the dead connection in the pool forever.
    const closed = await new Promise<boolean>((resolve) => {
      if ((client as unknown as { _sock?: { destroyed?: boolean } })._sock?.destroyed) {
        resolve(true);
        return;
      }
      client.once('close', () => resolve(true));
      setTimeout(() => resolve(false), 1000);
    });
    expect(closed).toBe(true);
  });

  it('does not mistake a peer that cleanly closes for a keepalive timeout', async () => {
    const p = await probe();
    const client = await p.client();

    // A clean shutdown must surface as `close`, not as a keepalive error — the
    // product reports the two differently, so conflating them loses signal.
    const errored = await new Promise<Error | null>((resolve) => {
      client.once('error', (err: Error) => resolve(err));
      client.once('close', () => resolve(null));
      p.endSession();
    });
    expect(errored).toBeNull();
  });
});
