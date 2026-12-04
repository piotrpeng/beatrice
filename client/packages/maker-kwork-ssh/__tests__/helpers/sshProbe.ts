/**
 * A real SSH peer behind a switchable TCP blackhole, for tests that need to
 * prove behaviour against a genuinely dropped path rather than a mocked
 * `Client`.
 *
 * The failure being reproduced: a pooled SSH connection whose TCP path stops
 * forwarding bytes *without* sending FIN or RST (NAT table eviction, dead
 * middlebox, suspended peer). The client cannot learn from the socket that
 * anything is wrong, which is exactly why SSH-level keepalive exists.
 *
 * `blackhole()` pauses both directions instead of destroying sockets. A
 * destroyed socket would emit `close`, i.e. a signal the real failure never
 * sends — using it here would test the wrong thing.
 *
 * Critically, `client()` opens the connection through the production
 * `openClient`, not a locally-built ssh2 `Client`. A test that constructed its
 * own client would pass even if `openClient` stopped sending keepalive, i.e. it
 * would not test the fix at all. The short keepalive cadence is passed as an
 * `openClient` override, so the production detection path runs unchanged.
 */

import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { Client, Connection } from 'ssh2';
import { Server, utils } from 'ssh2';

import { openClient } from '../../src/ssh2/connect.js';
import type { HostEntry } from '../../src/hoststore.js';

/** Fixed ed25519 host key so every probe is deterministic. */
const HOST_KEY = utils.generateKeyPairSync('ed25519');

/** Fast cadence for tests; production values are asserted in connect.test.ts. */
export const TEST_KEEPALIVE_INTERVAL_MS = 150;
export const TEST_KEEPALIVE_COUNT_MAX = 2;

export interface SshProbe {
  /** Port the client dials (the proxy, never the server directly). */
  readonly port: number;
  /** Host entry pointing at the probe. */
  readonly host: HostEntry;
  /** How many TCP connections have been accepted from clients so far. */
  connections(): number;
  /**
   * Open a connection through the **production** `openClient`.
   * `overrides` are forwarded as-is (e.g. keepalive cadence).
   */
  client(overrides?: Record<string, unknown>): Promise<Client>;
  /** Resolve once this client reports a live session (openClient already does). */
  ready(client: Client): Promise<void>;
  /** Pause both directions of the current proxied connection. */
  blackhole(): void;
  /** End the SSH session from the server side (a clean FIN). */
  endSession(): void;
  /** Resolve with the first error the client emits, rejecting on timeout. */
  firstError(client: Client, timeoutMs?: number): Promise<Error>;
  /** Resolve if the client emits no error within `ms`. */
  noErrorWithin(client: Client, ms: number): Promise<Error | null>;
  /** Destroy every socket and stop listening. */
  close(): Promise<void>;
}

export async function startSshProbe(): Promise<SshProbe> {
  let freeze: (() => void) | null = null;
  let session: Connection | null = null;
  let accepted = 0;
  let closing = false;
  const blackholedPeers = new WeakSet<Connection>();
  const peerErrors: Error[] = [];
  // Teardown must destroy sockets explicitly: `server.close()` only stops new
  // connections and waits for existing ones, and a blackholed session never
  // ends on its own.
  const sockets = new Set<net.Socket>();
  // A throwaway HOME so openClient's TOFU known_hosts write has somewhere to go.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bssh-ka-'));

  const track = (sock: net.Socket): void => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  };

  const server = new Server({ hostKeys: [HOST_KEY.private] }, (client) => {
    client.on('error', (error: NodeJS.ErrnoException) => {
      // The pool may reset a blackholed connection before probe teardown.
      if (error.code === 'ECONNRESET' && (closing || blackholedPeers.has(client))) return;
      peerErrors.push(error);
    });
    client.on('authentication', (ctx) => ctx.accept());
    client.on('ready', () => {
      session = client;
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const serverPort = (server.address() as net.AddressInfo).port;

  const proxy = net.createServer((clientSide) => {
    accepted += 1;
    const serverSide = net.connect(serverPort, '127.0.0.1');
    track(clientSide);
    track(serverSide);
    clientSide.pipe(serverSide);
    serverSide.pipe(clientSide);
    // A blackholed peer sends nothing again, so socket errors here are noise.
    clientSide.on('error', () => {});
    serverSide.on('error', () => {});
    freeze = () => {
      clientSide.pause();
      serverSide.pause();
    };
  });

  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = (proxy.address() as net.AddressInfo).port;

  const host: HostEntry = {
    id: 'probe',
    host: '127.0.0.1',
    port: proxyPort,
    user: 'probe',
    auth: 'password',
  };

  const probe: SshProbe = {
    port: proxyPort,
    host,
    connections: () => accepted,
    client(overrides = {}) {
      return openClient({
        host,
        home,
        secret: 'probe',
        connectTimeoutMs: 5000,
        keepaliveIntervalMs: TEST_KEEPALIVE_INTERVAL_MS,
        keepaliveCountMax: TEST_KEEPALIVE_COUNT_MAX,
        ...overrides,
      });
    },
    ready(client) {
      // openClient resolves only once ssh2 emits `ready`, so this is a no-op
      // guard for callers that want to be explicit about the state.
      void client;
      return Promise.resolve();
    },
    blackhole() {
      if (!freeze) throw new Error('no proxied connection to blackhole yet');
      if (session) blackholedPeers.add(session);
      freeze();
    },
    endSession() {
      session?.end();
    },
    firstError(client, timeoutMs = 5000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`client emitted no error within ${timeoutMs}ms`)),
          timeoutMs,
        );
        client.once('error', (err: Error) => {
          clearTimeout(timer);
          resolve(err);
        });
      });
    },
    noErrorWithin(client, ms) {
      return new Promise((resolve) => {
        client.once('error', (err: Error) => resolve(err));
        setTimeout(() => resolve(null), ms);
      });
    },
    async close() {
      closing = true;
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(home, { recursive: true, force: true });
      if (peerErrors.length) throw new AggregateError(peerErrors, 'SSH test peer emitted unexpected errors');
    },
  };

  return probe;
}
