/**
 * Push-based AWB workspace watcher.
 *
 * `/fs/watch` is the only channel: one Server subscription is shared by every
 * window watching the same logical workdir. No periodic RPC anywhere.
 */

import { BrowserWindow } from 'electron';

import { awbWorkdirScope } from '../awb/fsBridge.js';
import { currentNodeConnection, type NodeConnection } from '../awb/nodeConnection.js';
import { onAwbSessionCredentialsChanged } from '../awb/store.js';
import { createLogger } from '../logger.js';
import type { FileTreeEvent } from './watcher.js';

const log = createLogger('file-browser/awb-watch');

interface AwbWebSocketWatchSubscriber {
  windowId: number;
  hideMetaFiles: boolean;
  onEvent: (event: FileTreeEvent) => void;
}

interface AwbWatchSocket {
  close: () => void;
  terminate: () => void;
  on(event: 'message', listener: (raw: unknown) => void): AwbWatchSocket;
  on(event: 'close', listener: (code: number) => void): AwbWatchSocket;
  on(event: 'open', listener: () => void): AwbWatchSocket;
  on(
    event: 'unexpected-response',
    listener: (request: unknown, response: { statusCode?: number }) => void,
  ): AwbWatchSocket;
  on(event: 'error', listener: (error: Error) => void): AwbWatchSocket;
}

type AwbWatchSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => Promise<AwbWatchSocket>;

async function defaultSocketFactory(
  url: string,
  headers: Record<string, string>,
): Promise<AwbWatchSocket> {
  const { WebSocket } = await import('ws');
  return new WebSocket(url, { headers }) as unknown as AwbWatchSocket;
}

interface AwbWebSocketWatchEntry {
  /** 连接键 + workdir：员工工位（ADR-0028）和自己同名的工作区不能共用一条订阅 */
  key: string;
  node: NodeConnection;
  workdir: string;
  callbacks: Map<string, AwbWebSocketWatchSubscriber>;
  ws: AwbWatchSocket | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectDelayMs: number;
  stopped: boolean;
  refreshingAuth: boolean;
}

export class AwbWebSocketWatchRegistry {
  private readonly entries = new Map<string, AwbWebSocketWatchEntry>();

  private readonly socketFactory: AwbWatchSocketFactory;

  constructor(socketFactory: AwbWatchSocketFactory = defaultSocketFactory) {
    this.socketFactory = socketFactory;
    onAwbSessionCredentialsChanged(() => this.reconnectAll());
  }

  async start(
    window: BrowserWindow,
    workdir: string,
    opts: { hideMetaFiles?: boolean; subscriptionId?: string },
    onEvent: (event: FileTreeEvent) => void,
  ): Promise<void> {
    const node = currentNodeConnection();
    const key = `${node.key}|${workdir.trim()}`;
    const callbackKey = `${window.id}::${opts.subscriptionId ?? 'default'}`;
    const existing = this.entries.get(key);
    if (existing) {
      existing.callbacks.set(callbackKey, {
        windowId: window.id,
        hideMetaFiles: opts.hideMetaFiles ?? true,
        onEvent,
      });
      window.once('closed', () => this.stopAllForWindow(window.id));
      return;
    }
    const entry: AwbWebSocketWatchEntry = {
      key,
      node,
      workdir: workdir.trim(),
      callbacks: new Map([
        [
          callbackKey,
          { windowId: window.id, hideMetaFiles: opts.hideMetaFiles ?? true, onEvent },
        ],
      ]),
      ws: null,
      reconnectTimer: null,
      reconnectDelayMs: 500,
      stopped: false,
      refreshingAuth: false,
    };
    this.entries.set(key, entry);
    window.once('closed', () => this.stopAllForWindow(window.id));
    try {
      await this.connect(entry);
    } catch (error) {
      // 失败(网络/握手被拒/5xx/超时):保留 entry,按既有退避在后台重连。
      log.warn('AWB fs watch initial connect failed; retrying in background', {
        workdir: entry.workdir,
        error: String(error),
      });
      this.scheduleReconnect(entry, false);
    }
  }

  stop(windowId: number, workdir: string, subscriptionId = 'default'): void {
    this.stopKey(windowId, `${currentNodeConnection().key}|${workdir.trim()}`, subscriptionId);
  }

  private stopKey(windowId: number, key: string, subscriptionId = 'default'): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.callbacks.delete(`${windowId}::${subscriptionId}`);
    if (entry.callbacks.size > 0) return;
    entry.stopped = true;
    if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
    entry.ws?.close();
    entry.ws?.terminate();
    entry.ws = null;
    this.entries.delete(key);
  }

  stopAll(): void {
    for (const entry of [...this.entries.values()]) {
      entry.stopped = true;
      if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
      entry.ws?.terminate();
      entry.ws = null;
    }
    this.entries.clear();
  }

  stopAllForWindow(windowId: number): void {
    for (const entry of [...this.entries.values()]) {
      const prefix = `${windowId}::`;
      for (const callbackKey of [...entry.callbacks.keys()]) {
        if (callbackKey.startsWith(prefix)) entry.callbacks.delete(callbackKey);
      }
      if (entry.callbacks.size === 0) this.stopKey(windowId, entry.key);
    }
  }

  private async connect(entry: AwbWebSocketWatchEntry): Promise<void> {
    const endpoint = entry.node.endpoint();
    const scope = awbWorkdirScope(entry.workdir);
    const url = new URL(endpoint.baseUrl.replace(/^http/, 'ws') + '/fs/watch');
    url.searchParams.set('workspace', scope.workspace);
    url.searchParams.set('path', scope.rel);
    url.searchParams.set('hide_meta_files', '0');
    const ws = await this.socketFactory(url.toString(), {
      Authorization: `Bearer ${endpoint.accessToken}`,
    });
    entry.ws = ws;
    ws.on('message', (raw) => this.handleMessage(entry, raw));
    ws.on('close', (code) => {
      if (entry.stopped || entry.ws !== ws) return;
      entry.ws = null;
      this.emit(entry, { workdir: entry.workdir, type: 'git-status', relPath: '', gitStatusWatched: false });
      if (code === 4401 && !entry.refreshingAuth) {
        entry.refreshingAuth = true;
        void entry.node
          .refresh()
          .then(() => this.scheduleReconnect(entry, true))
          .catch(() => this.scheduleReconnect(entry, false))
          .finally(() => {
            entry.refreshingAuth = false;
          });
        return;
      }
      this.scheduleReconnect(entry, false);
    });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.terminate();
          reject(new Error('AWB fs watch open timeout'));
        }
      }, 10_000);
      ws.on('open', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          entry.reconnectDelayMs = 500;
          resolve();
        }
      });
      ws.on('unexpected-response', (_request, response) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          ws.terminate();
          reject(new Error(`AWB fs watch rejected (${response.statusCode})`));
        }
      });
      ws.on('error', (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      });
    });
    if (entry.stopped || entry.ws !== ws) return;
  }

  private emit(entry: AwbWebSocketWatchEntry, event: FileTreeEvent): void {
    const sentWindows = new Set<number>();
    const subscribers = [...entry.callbacks.values()].sort((a, b) => {
      if (a.windowId !== b.windowId) return a.windowId - b.windowId;
      return Number(a.hideMetaFiles) - Number(b.hideMetaFiles);
    });
    for (const subscriber of subscribers) {
      if (sentWindows.has(subscriber.windowId)) continue;
      if (subscriber.hideMetaFiles && event.relPath.endsWith('.meta')) continue;
      sentWindows.add(subscriber.windowId);
      subscriber.onEvent(event);
    }
  }

  private handleMessage(entry: AwbWebSocketWatchEntry, raw: unknown): void {
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw));
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    const frame = payload as { type?: string; git_status?: boolean; events?: Array<{ type?: string; relPath?: string }> };
    if (frame.type === 'ready') {
      this.emit(entry, { workdir: entry.workdir, type: 'resync', relPath: '', gitStatusWatched: frame.git_status === true });
      return;
    }
    if (frame.type === 'events' && Array.isArray(frame.events)) {
      for (const event of frame.events) {
        if (event.type === 'git-status') {
          this.emit(entry, { workdir: entry.workdir, type: 'git-status', relPath: '' });
          continue;
        }
        if (!event.relPath || !['add', 'change', 'unlink'].includes(String(event.type))) continue;
        this.emit(entry, {
          workdir: entry.workdir,
          type: event.type as FileTreeEvent['type'],
          relPath: event.relPath,
        });
      }
    }
  }

  private scheduleReconnect(entry: AwbWebSocketWatchEntry, immediate: boolean): void {
    if (entry.stopped || entry.callbacks.size === 0 || entry.reconnectTimer) return;
    const delay = immediate ? 0 : entry.reconnectDelayMs;
    entry.reconnectDelayMs = Math.min(entry.reconnectDelayMs * 2, 10_000);
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      void this.connect(entry).catch(() => this.scheduleReconnect(entry, false));
    }, delay);
    entry.reconnectTimer.unref?.();
  }

  private reconnectAll(): void {
    for (const entry of this.entries.values()) {
      if (entry.stopped) continue;
      entry.ws?.terminate();
      entry.ws = null;
      this.scheduleReconnect(entry, true);
    }
  }
}

export const awbWebSocketWatchRegistry = new AwbWebSocketWatchRegistry();
