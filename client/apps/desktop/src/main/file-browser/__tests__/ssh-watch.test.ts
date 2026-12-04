/**
 * SshFsStreamRegistry — control-frame protocol, watch refcounting across
 * windows, and search ack/replay, with a fake WebSocket (no network).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../awb/store.js', () => ({
  readAwbSessionCredentials: () => ({
    nodeUrl: 'http://node.example:8788',
    nodeAccessToken: 'tok',
  }),
}));
vi.mock('../../awb/controlPlane.js', () => ({ refreshAwbSession: vi.fn(async () => ({})) }));

import { SshFsStreamRegistry, type SshFsSocket } from '../ssh-watch.js';

class FakeSocket implements SshFsSocket {
  sent: Array<Record<string, unknown>> = [];
  private listeners = new Map<string, Array<(...args: never[]) => void>>();
  private waiters = new Map<string, () => void>();

  on(event: string, listener: (...args: never[]) => void): SshFsSocket {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    this.waiters.get(event)?.();
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(event) ?? []) (fn as (...a: unknown[]) => void)(...args);
  }

  async waitFor(event: string): Promise<void> {
    if ((this.listeners.get(event)?.length ?? 0) > 0) return;
    await new Promise<void>((resolve) => this.waiters.set(event, resolve));
  }

  hasListener(event: string): boolean {
    return (this.listeners.get(event)?.length ?? 0) > 0;
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {}
  terminate(): void {}
}

function makeWindow(id = 1) {
  const closed: Array<() => void> = [];
  const window = {
    id,
    isDestroyed: () => false,
    once: vi.fn((event: string, callback: () => void) => {
      if (event === 'closed') closed.push(callback);
      return window;
    }),
  } as unknown as BrowserWindow;
  return {
    window,
    close() {
      for (const callback of closed) callback();
    },
  };
}

/** Factory returning a socket whose 'open' fires on a later macrotask, the
 * way a real `ws` connection fires it from I/O (a microtask would land before
 * connect() has attached its listener). */
function makeFactory(): { factory: () => Promise<SshFsSocket>; sockets: FakeSocket[] } {
  const sockets: FakeSocket[] = [];
  const factory = async (): Promise<SshFsSocket> => {
    const socket = new FakeSocket();
    sockets.push(socket);
    setTimeout(() => socket.emit('open'), 0);
    return socket;
  };
  return { factory, sockets };
}

/** Wait until the factory has produced a socket with its message listener
 * attached (connect() attaches listeners only after the open handshake). */
async function waitForSocket(sockets: FakeSocket[], n = 1): Promise<FakeSocket> {
  for (let i = 0; i < 200; i++) {
    const socket = sockets[n - 1];
    if (socket?.hasListener('message')) return socket;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('socket message listener was never attached');
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('SshFsStreamRegistry watch', () => {
  it('opens one socket per host and arms one watch_open for a shared workdir', async () => {
    const { factory, sockets } = makeFactory();
    const registry = new SshFsStreamRegistry(factory);
    const a = makeWindow(1);
    const b = makeWindow(2);

    await registry.startWatch(a.window, 'ssh://web-1/srv/app', () => {});
    await registry.startWatch(b.window, 'ssh://web-1/srv/app', () => {});

    expect(sockets).toHaveLength(1);
    const opens = sockets[0].sent.filter((f) => f.type === 'watch_open');
    // connect() replays the first workdir; the second window joins the same
    // shared watch without re-arming it.
    expect(opens).toHaveLength(1);
    expect(opens[0]).toMatchObject({ host: 'web-1', path: '/srv/app' });
  });

  it('stops the remote watch only when the last window unsubscribes', async () => {
    const { factory, sockets } = makeFactory();
    const registry = new SshFsStreamRegistry(factory);
    const a = makeWindow(1);
    const b = makeWindow(2);

    await registry.startWatch(a.window, 'ssh://web-1/srv/app', () => {});
    await registry.startWatch(b.window, 'ssh://web-1/srv/app', () => {});
    registry.stopWatch(1, 'ssh://web-1/srv/app');

    const closesAfterFirst = sockets[0].sent.filter((f) => f.type === 'watch_close');
    expect(closesAfterFirst).toHaveLength(0);

    registry.stopWatch(2, 'ssh://web-1/srv/app');
    const closesAfterLast = sockets[0].sent.filter((f) => f.type === 'watch_close');
    expect(closesAfterLast).toHaveLength(1);
  });

  it('routes fileTree events to the right workdir subscribers', async () => {
    const { factory, sockets } = makeFactory();
    const registry = new SshFsStreamRegistry(factory);
    const { window } = makeWindow();
    const seen: Array<{ relPath: string; workdir: string }> = [];

    await registry.startWatch(window, 'ssh://web-1/srv/app', (e) =>
      seen.push({ relPath: e.relPath, workdir: e.workdir }),
    );
    const socket = sockets[0];
    socket.emit(
      'message',
      JSON.stringify({
        type: 'event',
        host: 'web-1',
        event: 'fileTree',
        data: { path: '/srv/app', type: 'add', relPath: 'src/a.ts' },
      }),
    );

    expect(seen).toEqual([{ relPath: 'src/a.ts', workdir: 'ssh://web-1/srv/app' }]);
  });

  it('drops fileTree events for a root nobody watches (other project on same host)', async () => {
    const { factory, sockets } = makeFactory();
    const registry = new SshFsStreamRegistry(factory);
    const { window } = makeWindow();
    const seen: string[] = [];
    await registry.startWatch(window, 'ssh://web-1/srv/app', (e) => seen.push(e.relPath));

    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'event',
        host: 'web-1',
        event: 'fileTree',
        data: { path: '/srv/other', type: 'add', relPath: 'x.ts' },
      }),
    );

    expect(seen).toEqual([]);
  });

  it('keeps two subscriptions of one window apart; stopping one leaves the other live', async () => {
    const { factory, sockets } = makeFactory();
    const registry = new SshFsStreamRegistry(factory);
    const { window } = makeWindow();
    const tree: string[] = [];
    const mention: string[] = [];

    await registry.startWatch(window, 'ssh://web-1/srv/app', (e) => tree.push(e.relPath), 'tree');
    await registry.startWatch(window, 'ssh://web-1/srv/app', (e) => mention.push(e.relPath), 'mention');
    registry.stopWatch(window.id, 'ssh://web-1/srv/app', 'mention');

    const socket = sockets[0];
    expect(socket.sent.filter((f) => f.type === 'watch_open')).toHaveLength(1);
    expect(socket.sent.filter((f) => f.type === 'watch_close')).toHaveLength(0);
    socket.emit(
      'message',
      JSON.stringify({
        type: 'event',
        host: 'web-1',
        event: 'fileTree',
        data: { path: '/srv/app', type: 'add', relPath: 'a.ts' },
      }),
    );
    expect(tree).toEqual(['a.ts']);
    expect(mention).toEqual([]);
  });

  it('does not re-arm watch_open when the same subscription starts twice', async () => {
    const { factory, sockets } = makeFactory();
    const registry = new SshFsStreamRegistry(factory);
    const { window } = makeWindow();
    await registry.startWatch(window, 'ssh://web-1/srv/other', () => {});
    await registry.startWatch(window, 'ssh://web-1/srv/app', () => {}, 's');
    await registry.startWatch(window, 'ssh://web-1/srv/app', () => {}, 's');
    const opens = sockets[0].sent.filter((f) => f.type === 'watch_open' && f.path === '/srv/app');
    expect(opens).toHaveLength(1);
  });

  it('reconnects in the background when the very first dial fails', async () => {
    const sockets: FakeSocket[] = [];
    const factory = async (): Promise<SshFsSocket> => {
      const socket = new FakeSocket();
      sockets.push(socket);
      const first = sockets.length === 1;
      setTimeout(() => (first ? socket.emit('error', new Error('ECONNREFUSED')) : socket.emit('open')), 0);
      return socket;
    };
    const registry = new SshFsStreamRegistry(factory);
    const { window } = makeWindow();

    await registry.startWatch(window, 'ssh://web-1/srv/app', () => {});
    const second = await waitForSocket(sockets, 2);
    expect(second.sent).toContainEqual(
      expect.objectContaining({ type: 'watch_open', path: '/srv/app' }),
    );
  });
});

describe('SshFsStreamRegistry search', () => {
  it('resolves with the searchId from the ack and replays raced events', async () => {
    const { factory, sockets } = makeFactory();
    const registry = new SshFsStreamRegistry(factory);
    const streamed: unknown[] = [];

    const pending = registry.startSearch(
      { host: 'web-1', root: '/srv', query: 'needle' },
      (e) => streamed.push(e),
    );
    const socket = await waitForSocket(sockets);
    // A match that raced ahead of the ack must be buffered, not dispatched.
    socket.emit(
      'message',
      JSON.stringify({ type: 'event', host: 'web-1', event: 'search', data: { searchId: 's1', type: 'match' } }),
    );
    expect(streamed).toHaveLength(0);
    socket.emit('message', JSON.stringify({ type: 'search_ack', searchId: 's1' }));

    const result = await pending;
    expect(result.searchId).toBe('s1');
    expect(result.replay).toHaveLength(1);
  });

  it('forwards post-ack search events directly', async () => {
    const { factory, sockets } = makeFactory();
    const registry = new SshFsStreamRegistry(factory);
    const streamed: Array<{ searchId?: string; type?: string }> = [];
    const pending = registry.startSearch({ host: 'web-1', root: '/srv', query: 'q' }, (e) =>
      streamed.push(e as { searchId?: string; type?: string }),
    );
    const socket = await waitForSocket(sockets);
    socket.emit('message', JSON.stringify({ type: 'search_ack', searchId: 's9' }));
    await pending;

    socket.emit(
      'message',
      JSON.stringify({ type: 'event', host: 'web-1', event: 'search', data: { searchId: 's9', type: 'match' } }),
    );
    expect(streamed).toHaveLength(1);
    expect(streamed[0]).toMatchObject({ searchId: 's9', type: 'match' });
  });

  it('rejects the pending search when the host answers with an error frame', async () => {
    // Without this the caller's promise hangs until its own timeout, and the
    // panel sits on a spinner instead of showing e.g. RG_UNAVAILABLE.
    const { factory, sockets } = makeFactory();
    const registry = new SshFsStreamRegistry(factory);
    const pending = registry.startSearch({ host: 'web-1', root: '/srv', query: 'q' }, () => {});
    const socket = await waitForSocket(sockets);
    socket.emit('message', JSON.stringify({ type: 'error', code: 'RG_UNAVAILABLE', error: 'no rg' }));
    await expect(pending).rejects.toMatchObject({ message: 'no rg', code: 'RG_UNAVAILABLE' });
  });

  it('fails in-flight searches when the socket drops, so later acks are not misrouted', async () => {
    const { factory, sockets } = makeFactory();
    const registry = new SshFsStreamRegistry(factory);
    const streamed: Array<{ searchId?: string; type?: string }> = [];

    const acked = registry.startSearch({ host: 'web-1', root: '/srv', query: 'a' }, (e) =>
      streamed.push(e as { searchId?: string; type?: string }),
    );
    const socket = await waitForSocket(sockets);
    socket.emit('message', JSON.stringify({ type: 'search_ack', searchId: 's1' }));
    await acked;
    const orphan = registry.startSearch({ host: 'web-1', root: '/srv', query: 'b' }, () => {});
    await new Promise((r) => setTimeout(r, 0));

    socket.emit('close', 4401);
    await expect(orphan).rejects.toThrow('ssh fs stream closed');
    expect(streamed).toContainEqual(expect.objectContaining({ searchId: 's1', type: 'error' }));

    // The next search on a fresh socket gets its own ack instead of a zombie taking it.
    const next = registry.startSearch({ host: 'web-1', root: '/srv', query: 'c' }, () => {});
    const fresh = await waitForSocket(sockets, 2);
    fresh.emit('message', JSON.stringify({ type: 'search_ack', searchId: 's3' }));
    await expect(next).resolves.toMatchObject({ searchId: 's3' });
  });
});
