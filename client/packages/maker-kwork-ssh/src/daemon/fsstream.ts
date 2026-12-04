/**
 * fsstream — watch/search subscriptions on top of the remote file service.
 *
 * The helper dials a host's remote file-service daemon through
 * `getFileServiceClient`, which caches exactly one client per host. Streaming
 * events (`fileTree` / `search`) arrive on that client and must be fanned out
 * to whichever helper connections asked for them.
 *
 * Two kinds of subscription:
 *   - watch: keyed by (host, absolute path). Refcounted across connections, so
 *     the remote watcher is only stopped when the last subscriber drops it —
 *     otherwise a second window closing its tree would silently kill the first
 *     window's live refresh.
 *   - search: keyed by (host, searchId). Inherently per-connection (a search is
 *     a transient action, not shared state); dropped when its connection dies.
 *
 * If a host's client dies, its cached state is cleared so the next subscribe
 * re-establishes a fresh daemon and re-arms the watches that are still wanted.
 */

import { getFileServiceClient } from '../fileservice/lifecycle.js';
import type { FileServiceClient } from '../fileservice/client.js';
import type { HostEntry } from '../hoststore.js';
import type { SshPool } from '../ssh2/pool.js';

export interface FsStreamLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

/** Where a fan-out event lands: the helper connection that asked for it. */
export type FsEventSink = (hostId: string, event: string, data: unknown) => void;

interface HostStream {
  client: FileServiceClient;
  off: () => void;
  /**
   * absolute path → ids of the connections watching it. A set, not a count:
   * `releaseConnection` must be able to drop exactly the holds a dying
   * connection owns without disturbing the others.
   */
  watches: Map<string, Set<number>>;
  /**
   * searchId → owning connection id. A search is owned by exactly one
   * connection, so when that connection dies its in-flight rg must be
   * cancelled — otherwise the process keeps running on the customer's machine
   * until it finishes on its own.
   */
  searches: Map<string, number>;
  /** listeners that want every event on this host, keyed by connection id */
  sinks: Map<number, FsEventSink>;
}

/**
 * Opens subscriptions against remote daemons and routes their events.
 *
 * Connections are identified by an opaque numeric id the caller assigns (the
 * helper uses a monotonic counter), so this class never needs the socket.
 */
export class FsStreamHub {
  private readonly hosts = new Map<string, HostStream>();
  private readonly logger: FsStreamLogger;

  constructor(logger: FsStreamLogger) {
    this.logger = logger;
  }

  /**
   * Start (or join) a watch on `path`. Idempotent per (host, path): the remote
   * watcher is armed once and shared by every subscribing connection.
   */
  async watchStart(
    connId: number,
    pool: SshPool,
    host: HostEntry,
    path: string,
    sink: FsEventSink,
    opts: { hideMetaFiles?: boolean } = {},
  ): Promise<void> {
    const stream = await this.ensureStream(connId, pool, host, sink);
    let holders = stream.watches.get(path);
    if (!holders) {
      holders = new Set();
      stream.watches.set(path, holders);
    }
    const alreadyArmed = holders.size > 0;
    holders.add(connId);
    if (alreadyArmed) return;
    await stream.client.request('watchStart', { path, hideMetaFiles: opts.hideMetaFiles });
  }

  /** Drop this connection's hold on `path`; stops the remote watcher at zero. */
  watchStop(connId: number, host: HostEntry, path: string): void {
    const stream = this.hosts.get(host.id);
    if (!stream) return;
    this.releaseWatch(stream, path, connId);
    this.dropIfIdle(host.id, stream);
  }

  /** Remove one holder from `path`; stop the remote watch when none remain. */
  private releaseWatch(stream: HostStream, path: string, connId: number): void {
    const holders = stream.watches.get(path);
    if (!holders) return;
    holders.delete(connId);
    if (holders.size > 0) return;
    stream.watches.delete(path);
    // Best-effort: the remote daemon may already be gone.
    void stream.client.request('watchStop', { path }).catch(() => {});
  }

  /** Start a streaming search. Returns the remote search id. */
  async searchStart(
    connId: number,
    pool: SshPool,
    host: HostEntry,
    args: { path: string; query: string; caseSensitive?: boolean; maxMatches?: number },
    sink: FsEventSink,
  ): Promise<string> {
    const stream = await this.ensureStream(connId, pool, host, sink);
    const { searchId } = await stream.client.request('searchStart', args);
    // Remember who owns it: a search left unowned here is an rg that keeps
    // running after its window is gone.
    stream.searches.set(searchId, connId);
    return searchId;
  }

  /** Cancel a search on this connection. */
  async searchCancel(connId: number, host: HostEntry, searchId: string): Promise<void> {
    const stream = this.hosts.get(host.id);
    if (!stream) return;
    stream.searches.delete(searchId);
    try {
      await stream.client.request('searchCancel', { searchId });
    } catch {
      // daemon gone / search already ended — nothing to cancel
    }
    this.dropIfIdle(host.id, stream);
  }

  /** Forget everything this connection held (its socket closed). */
  releaseConnection(connId: number, host?: HostEntry): void {
    const targets = host
      ? ([[host.id, this.hosts.get(host.id)]] as const)
      : ([...this.hosts] as const);
    for (const [hostId, stream] of targets) {
      if (!stream) continue;
      stream.sinks.delete(connId);
      // Drop this connection's watch holds; a watch with no holders left stops.
      for (const path of [...stream.watches.keys()]) {
        this.releaseWatch(stream, path, connId);
      }
      // Cancel this connection's in-flight searches so their rg children do
      // not outlive the socket that asked for them.
      for (const [searchId, owner] of [...stream.searches]) {
        if (owner !== connId) continue;
        stream.searches.delete(searchId);
        void stream.client.request('searchCancel', { searchId }).catch(() => {});
      }
      this.dropIfIdle(hostId, stream);
    }
  }

  private async ensureStream(
    connId: number,
    pool: SshPool,
    host: HostEntry,
    sink: FsEventSink,
  ): Promise<HostStream> {
    const existing = this.hosts.get(host.id);
    if (existing && !existing.client.isDead) {
      existing.sinks.set(connId, sink);
      return existing;
    }
    if (existing) {
      // Client died under us: forget it so a fresh daemon is dialed and the
      // still-wanted watches are re-armed below, keeping their holders so the
      // sessions that asked for them stay subscribed.
      const wanted = [...existing.watches.entries()].map(
        ([path, holders]) => [path, new Set(holders)] as const,
      );
      existing.off();
      this.hosts.delete(host.id);
      const fresh = await this.dial(connId, pool, host, sink);
      for (const [path, holders] of wanted) {
        fresh.watches.set(path, holders);
        await fresh.client.request('watchStart', { path }).catch(() => {});
      }
      return fresh;
    }
    return this.dial(connId, pool, host, sink);
  }

  private async dial(
    connId: number,
    pool: SshPool,
    host: HostEntry,
    sink: FsEventSink,
  ): Promise<HostStream> {
    const client = await getFileServiceClient(pool, host);
    if (!client) {
      throw new Error(`remote file service unavailable on host "${host.id}"`);
    }
    const stream: HostStream = {
      client,
      off: () => {},
      watches: new Map(),
      searches: new Map(),
      sinks: new Map([[connId, sink]]),
    };
    stream.off = client.onEvent((evt) => {
      // A search's terminal frame means its rg is gone; drop the ownership
      // record so the host stream can be released once nothing else holds it.
      if (evt.event === 'search') {
        const kind = (evt.data as { type?: string; searchId?: string } | null)?.type;
        const searchId = (evt.data as { searchId?: string } | null)?.searchId;
        if (searchId && (kind === 'end' || kind === 'error')) {
          stream.searches.delete(searchId);
        }
      }
      for (const fn of stream.sinks.values()) {
        try {
          fn(host.id, evt.event, evt.data);
        } catch (err) {
          this.logger.warn('fs event sink threw', String(err));
        }
      }
    });
    this.hosts.set(host.id, stream);
    return stream;
  }

  /** Drop a host stream once nobody subscribes to it any more. */
  private dropIfIdle(hostId: string, stream: HostStream): void {
    const hasWatch = [...stream.watches.values()].some((holders) => holders.size > 0);
    if (hasWatch || stream.searches.size > 0 || stream.sinks.size > 0) return;
    stream.off();
    this.hosts.delete(hostId);
    this.logger.info('fs stream idle, released', hostId);
  }

  /** Tear everything down (daemon shutdown). */
  closeAll(): void {
    for (const stream of this.hosts.values()) stream.off();
    this.hosts.clear();
  }
}
