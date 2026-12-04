/**
 * Live file-tree watch + streaming search for `ssh://` projects.
 *
 * AWB SSH projects keep their connection on the Server, so the desktop cannot
 * reach the remote file-service daemon directly. This registry opens one
 * multiplexed WebSocket per host to the Server's `/ssh-fs` bridge and speaks a
 * small JSON control protocol over it:
 *
 *   → { type: 'watch_open',    host, path, hideMetaFiles }
 *   → { type: 'watch_close',   host, path }
 *   → { type: 'search_start',  host, path, query, caseSensitive, maxMatches }
 *   → { type: 'search_cancel', host, searchId }
 *   ← { type: 'search_ack', searchId }
 *   ← { type: 'event', host, event: 'fileTree' | 'search', data }
 *   ← { type: 'error', code, error }
 *
 * One socket per host, not per directory: a single channel carries every watch
 * and search on that machine. Watches are refcounted per (host, workdir)
 * across `${windowId}::${subscriptionId}` subscriptions so one panel or window
 * dropping its tree does not kill another's live refresh; on reconnect every
 * still-wanted watch is replayed.
 *
 * Every failure path is non-fatal: watch is an enhancement, so the caller's
 * focus refresh remains the fallback and a dead channel (including a first
 * dial that fails) simply reconnects. Searches do not survive a dropped
 * socket: they end with an error instead of waiting for an ack or end frame
 * that the host will never send.
 */

import { BrowserWindow } from 'electron';

import { currentNodeConnection, type NodeConnection } from '../awb/nodeConnection.js';
import { parseSshWorkdir } from '../awb/sshFsBridge.js';
import { createLogger } from '../logger.js';
import type { FileTreeEvent } from './watcher.js';

const log = createLogger('file-browser/ssh-watch');

/** Minimal WebSocket surface; tests inject a fake. */
export interface SshFsSocket {
  close: () => void;
  terminate: () => void;
  send: (data: string) => void;
  on(event: 'message', listener: (raw: unknown) => void): SshFsSocket;
  on(event: 'open', listener: () => void): SshFsSocket;
  on(event: 'close', listener: (code: number) => void): SshFsSocket;
  on(event: 'error', listener: (error: Error) => void): SshFsSocket;
  on(
    event: 'unexpected-response',
    listener: (request: unknown, response: { statusCode?: number }) => void,
  ): SshFsSocket;
}

export type SshFsSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => Promise<SshFsSocket>;

async function defaultSocketFactory(
  url: string,
  headers: Record<string, string>,
): Promise<SshFsSocket> {
  const { WebSocket } = await import('ws');
  return new WebSocket(url, { headers }) as unknown as SshFsSocket;
}

export interface SshFsSearchStartOptions {
  host: string;
  root: string;
  query: string;
  caseSensitive?: boolean;
  maxMatches?: number;
}

interface WatchState {
  /** Absolute remote root this `ssh://` workdir maps to. */
  root: string;
  /** `${windowId}::${subscriptionId}` → event callback. */
  subscribers: Map<string, (event: FileTreeEvent) => void>;
}

/** One in-flight or streaming search awaiting/using its host searchId. */
interface SearchState {
  onEvent: (event: unknown) => void;
  /** Events that arrived before the ack, replayed once the id is known. */
  buffered: unknown[];
  id: string | null;
  /** Resolves the startSearch() promise with the id and any raced events. */
  settle: ((result: { searchId: string; replay: unknown[] }) => void) | null;
  fail: ((err: Error) => void) | null;
}

interface HostConnection {
  /** 连接键 + host：员工工位（ADR-0028）连的是员工那张票，和自己的同名主机分开 */
  key: string;
  node: NodeConnection;
  host: string;
  ws: SshFsSocket | null;
  watches: Map<string, WatchState>;
  /** searchId → state, for searches whose ack has arrived. */
  searches: Map<string, SearchState>;
  /** Searches awaiting their ack, in request order. */
  awaitingAck: SearchState[];
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectDelayMs: number;
  stopped: boolean;
  connecting: Promise<void> | null;
}

function hostKey(node: NodeConnection, host: string): string {
  return `${node.key}|${host}`;
}

export class SshFsStreamRegistry {
  private readonly hosts = new Map<string, HostConnection>();

  constructor(private readonly socketFactory: SshFsSocketFactory = defaultSocketFactory) {}

  /**
   * Start (or join) a watch on an `ssh://host/dir` workdir. A first-dial
   * failure keeps the subscription and reconnects in the background.
   */
  async startWatch(
    window: BrowserWindow,
    workdir: string,
    onEvent: (event: FileTreeEvent) => void,
    subscriptionId = 'default',
  ): Promise<void> {
    const scope = parseSshWorkdir(workdir);
    const conn = this.ensureHost(scope.host);
    const wasConnected = conn.ws !== null;
    let entry = conn.watches.get(workdir);
    const created = !entry;
    if (!entry) {
      entry = { root: scope.root, subscribers: new Map() };
      conn.watches.set(workdir, entry);
    }
    const key = `${window.id}::${subscriptionId}`;
    entry.subscribers.set(key, onEvent);
    window.once('closed', () => this.stopAllForWindow(window.id));
    try {
      await this.ensureConnected(conn);
    } catch (err) {
      log.warn('ssh fs watch initial connect failed; retrying in background', {
        host: conn.host,
        error: String(err),
      });
      this.scheduleReconnect(conn, false);
      return;
    }
    // connect() replays every known watch when it dials, so a first subscribe
    // is already armed; only a workdir added to an already-open socket needs
    // an explicit open.
    if (wasConnected && created) {
      this.send(conn, { type: 'watch_open', host: conn.host, path: entry.root });
    }
  }

  /** Drop one subscription; stops the remote watch at zero. */
  stopWatch(windowId: number, workdir: string, subscriptionId = 'default'): void {
    const key = `${windowId}::${subscriptionId}`;
    this.removeSubscribers(this.hostFor(workdir), workdir, (k) => k === key);
  }

  stopAllForWindow(windowId: number): void {
    const prefix = `${windowId}::`;
    for (const conn of [...this.hosts.values()]) {
      for (const workdir of [...conn.watches.keys()]) {
        this.removeSubscribers(conn, workdir, (k) => k.startsWith(prefix));
      }
    }
  }

  /**
   * Start a streaming search. `onEvent` receives the raw `SearchEvent` frames
   * (match / end / error) the renderer's search panel already understands.
   * Resolves with the host searchId plus any events that raced ahead of the
   * ack, so the caller can hand the renderer the id before anything is pushed
   * (the renderer filters by id and would drop pre-id events as stale).
   */
  async startSearch(
    opts: SshFsSearchStartOptions,
    onEvent: (event: unknown) => void,
  ): Promise<{ searchId: string; replay: unknown[] }> {
    const conn = this.ensureHost(opts.host);
    await this.ensureConnected(conn);
    return new Promise<{ searchId: string; replay: unknown[] }>((resolve, reject) => {
      const state: SearchState = {
        onEvent,
        buffered: [],
        id: null,
        settle: resolve,
        fail: reject,
      };
      // The socket may have dropped between connect and here; nothing would
      // ever fail a search queued on a dead socket.
      if (!conn.ws) {
        reject(new Error('ssh fs stream closed'));
        return;
      }
      conn.awaitingAck.push(state);
      try {
        this.send(conn, {
          type: 'search_start',
          host: conn.host,
          path: opts.root,
          query: opts.query,
          caseSensitive: opts.caseSensitive,
          maxMatches: opts.maxMatches,
        });
      } catch (err) {
        this.dropAwaiting(conn, state);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  cancelSearch(host: string, searchId: string): void {
    const conn = this.hosts.get(hostKey(currentNodeConnection(), host));
    if (!conn) return;
    const state = conn.searches.get(searchId);
    if (!state) return;
    this.send(conn, { type: 'search_cancel', host, searchId });
    conn.searches.delete(searchId);
    this.maybeCloseHost(conn);
  }

  closeAll(): void {
    for (const conn of [...this.hosts.values()]) this.closeHost(conn);
  }

  // ── internals ────────────────────────────────────────────────────────────

  private hostFor(workdir: string): HostConnection | undefined {
    try {
      return this.hosts.get(hostKey(currentNodeConnection(), parseSshWorkdir(workdir).host));
    } catch {
      return undefined;
    }
  }

  private removeSubscribers(
    conn: HostConnection | undefined,
    workdir: string,
    match: (key: string) => boolean,
  ): void {
    const entry = conn?.watches.get(workdir);
    if (!conn || !entry) return;
    for (const key of [...entry.subscribers.keys()]) {
      if (match(key)) entry.subscribers.delete(key);
    }
    if (entry.subscribers.size > 0) return;
    conn.watches.delete(workdir);
    this.send(conn, { type: 'watch_close', host: conn.host, path: entry.root });
    this.maybeCloseHost(conn);
  }

  private ensureHost(host: string): HostConnection {
    const node = currentNodeConnection();
    const key = hostKey(node, host);
    let conn = this.hosts.get(key);
    if (!conn) {
      conn = {
        key,
        node,
        host,
        ws: null,
        watches: new Map(),
        searches: new Map(),
        awaitingAck: [],
        reconnectTimer: null,
        reconnectDelayMs: 500,
        stopped: false,
        connecting: null,
      };
      this.hosts.set(key, conn);
    }
    return conn;
  }

  private ensureConnected(conn: HostConnection): Promise<void> {
    if (conn.ws) return Promise.resolve();
    if (conn.connecting) return conn.connecting;
    const attempt = this.connect(conn).finally(() => {
      conn.connecting = null;
    });
    conn.connecting = attempt;
    return attempt;
  }

  private async connect(conn: HostConnection): Promise<void> {
    if (conn.stopped) throw new Error('ssh fs stream stopped');
    const endpoint = conn.node.endpoint();
    const url = endpoint.baseUrl.replace(/^http/, 'ws').replace(/\/+$/, '') + '/ssh-fs';
    const ws = await this.socketFactory(url, {
      Authorization: `Bearer ${endpoint.accessToken}`,
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ws.terminate();
        reject(new Error('ssh fs stream open timeout'));
      }, 10_000);
      ws.on('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      ws.on('unexpected-response', (_req, response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.terminate();
        const status = response.statusCode ?? 0;
        reject(new Error(`ssh fs stream rejected (${status})`));
      });
      ws.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
    });

    if (conn.stopped) {
      ws.terminate();
      throw new Error('ssh fs stream stopped during connect');
    }
    conn.ws = ws;
    conn.reconnectDelayMs = 500;
    ws.on('message', (raw) => this.handleMessage(conn, raw));
    ws.on('close', (code) => {
      if (conn.stopped || conn.ws !== ws) return;
      conn.ws = null;
      for (const [workdir, entry] of conn.watches) {
        for (const onEvent of entry.subscribers.values()) {
          onEvent({ workdir, type: 'git-status', relPath: '', gitStatusWatched: false });
        }
      }
      // The host cancels this connection's searches when it drops, so no ack
      // or end frame will ever come; only watches are replayed on reconnect.
      this.failSearches(conn);
      if (code === 4401) {
        void conn.node
          .refresh()
          .then(() => this.scheduleReconnect(conn, true))
          .catch(() => this.scheduleReconnect(conn, false));
        return;
      }
      this.scheduleReconnect(conn, false);
    });
    ws.on('error', (error) => {
      log.warn('ssh fs stream error', { host: conn.host, error: String(error) });
    });

    // Replay every still-wanted watch on the fresh socket.
    for (const entry of conn.watches.values()) {
      this.send(conn, { type: 'watch_open', host: conn.host, path: entry.root });
    }
  }

  private handleMessage(conn: HostConnection, raw: unknown): void {
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw));
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    const frame = payload as {
      type?: string;
      event?: string;
      data?: unknown;
      searchId?: string;
      error?: string;
      code?: string;
    };
    if (frame.type === 'search_ack' && frame.searchId) {
      this.bindSearchAck(conn, frame.searchId);
      return;
    }
    if (frame.type === 'error') {
      // The only request whose reply the desktop awaits is search_start, so an
      // error frame fails the oldest pending search. Without this the caller's
      // promise would hang until its own timeout.
      const err = new Error(frame.error || 'ssh fs stream error');
      if (frame.code) (err as Error & { code?: string }).code = frame.code;
      const pending = conn.awaitingAck.shift();
      if (pending?.fail) pending.fail(err);
      log.warn('ssh fs stream server error', {
        host: conn.host,
        code: frame.code,
        error: frame.error,
      });
      return;
    }
    if (frame.type !== 'event') return;
    if (frame.event === 'fileTree') this.dispatchFileTree(conn, frame.data);
    else if (frame.event === 'search') this.dispatchSearch(conn, frame.data);
  }

  /** The host told us which id this search got; replay anything it raced. */
  private bindSearchAck(conn: HostConnection, searchId: string): void {
    const state = conn.awaitingAck.shift();
    if (!state) return;
    state.id = searchId;
    conn.searches.set(searchId, state);
    const replay = state.buffered;
    state.buffered = [];
    // Hand the id back before pushing: the renderer sets its filter key from
    // the response, so anything pushed earlier would be dropped as stale.
    state.settle?.({ searchId, replay });
    state.settle = null;
    state.fail = null;
  }

  private dropAwaiting(conn: HostConnection, state: SearchState): void {
    const at = conn.awaitingAck.indexOf(state);
    if (at >= 0) conn.awaitingAck.splice(at, 1);
  }

  private dispatchFileTree(conn: HostConnection, data: unknown): void {
    const evt = data as { path?: string; type?: string; relPath?: string; gitStatusWatched?: boolean } | null;
    if (!evt || typeof evt.relPath !== 'string' ||
      (evt.type !== 'git-status' && (!evt.relPath || !['add', 'change', 'unlink'].includes(String(evt.type))))) return;
    // Route by absolute root: one host may hold several ssh:// projects.
    for (const [workdir, entry] of conn.watches) {
      if (entry.root !== evt.path) continue;
      for (const onEvent of entry.subscribers.values()) {
        onEvent({
          workdir,
          type: evt.type as FileTreeEvent['type'],
          relPath: evt.relPath,
          ...(typeof evt.gitStatusWatched === 'boolean' ? { gitStatusWatched: evt.gitStatusWatched } : {}),
        });
      }
    }
  }

  private dispatchSearch(conn: HostConnection, data: unknown): void {
    const frame = data as { searchId?: string; type?: string } | null;
    const searchId = frame?.searchId;
    if (!searchId) return;
    const state = conn.searches.get(searchId);
    if (state) {
      state.onEvent(data);
      // Terminal frames end this search; drop it so the host can close once
      // nothing else holds the socket.
      if (frame?.type === 'end' || frame?.type === 'error') {
        conn.searches.delete(searchId);
        this.maybeCloseHost(conn);
      }
      return;
    }
    // Raced ahead of the ack: hold it until we learn this search's id.
    for (const awaiting of conn.awaitingAck) awaiting.buffered.push(data);
  }

  private maybeCloseHost(conn: HostConnection): void {
    if (conn.watches.size > 0 || conn.searches.size > 0 || conn.awaitingAck.length > 0) return;
    this.closeHost(conn);
  }

  /** End every search on a dead socket so callers and maybeCloseHost see no work. */
  private failSearches(conn: HostConnection): void {
    const message = 'ssh fs stream closed';
    for (const state of conn.awaitingAck.splice(0)) state.fail?.(new Error(message));
    for (const [searchId, state] of conn.searches) {
      state.onEvent({ type: 'error', searchId, message });
    }
    conn.searches.clear();
  }

  private closeHost(conn: HostConnection): void {
    conn.stopped = true;
    this.failSearches(conn);
    if (conn.reconnectTimer) clearTimeout(conn.reconnectTimer);
    conn.reconnectTimer = null;
    conn.ws?.terminate();
    conn.ws = null;
    this.hosts.delete(conn.key);
  }

  private scheduleReconnect(conn: HostConnection, immediate: boolean): void {
    if (conn.stopped || conn.reconnectTimer) return;
    if (conn.watches.size === 0 && conn.searches.size === 0 && conn.awaitingAck.length === 0) return;
    const delay = immediate ? 0 : conn.reconnectDelayMs;
    conn.reconnectDelayMs = Math.min(conn.reconnectDelayMs * 2, 10_000);
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      void this.connect(conn).catch(() => this.scheduleReconnect(conn, false));
    }, delay);
    conn.reconnectTimer.unref?.();
  }

  private send(conn: HostConnection, frame: Record<string, unknown>): void {
    if (!conn.ws) return;
    try {
      conn.ws.send(JSON.stringify(frame));
    } catch (error) {
      log.warn('ssh fs stream send failed', { host: conn.host, error: String(error) });
    }
  }
}

export const sshFsStreamRegistry = new SshFsStreamRegistry();
