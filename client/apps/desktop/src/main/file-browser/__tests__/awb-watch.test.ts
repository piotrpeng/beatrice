import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../awb/store.js', () => ({
  readAwbSessionCredentials: () => ({
    nodeUrl: 'http://node.example:8788',
    nodeAccessToken: 'tok',
  }),
  onAwbSessionCredentialsChanged: () => () => {},
  readAwbCredentialsGeneration: () => 0,
}));
vi.mock('../../awb/controlPlane.js', () => ({ refreshAwbSession: vi.fn(async () => ({})) }));
vi.mock('../../awb/fsBridge.js', () => ({
  awbWorkdirScope: () => ({ workspace: 'demo', rel: '' }),
}));

import { AwbWebSocketWatchRegistry } from '../awb-watch.js';
import { refreshAwbSession } from '../../awb/controlPlane.js';
import type { BrowserWindow } from 'electron';

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = this.OPEN;
  close = vi.fn();
  terminate = vi.fn();
  send = vi.fn();
}

function makeWindow(id = 1) {
  const closed: Array<() => void> = [];
  let destroyed = false;
  const window = {
    id,
    isDestroyed: () => destroyed,
    once: vi.fn((event: string, callback: () => void) => {
      if (event === 'closed') closed.push(callback);
      return window;
    }),
  } as unknown as BrowserWindow;
  return {
    window,
    close() {
      destroyed = true;
      for (const callback of closed) callback();
    },
  };
}

function wsFactory(sockets: FakeSocket[]) {
  return vi.fn((_url: string, _headers: Record<string, string>) => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  });
}

/** 走完 start() 里 connect 的 await factory + listener 注册,握手仍悬着。 */
/**
 * 调 start() 并让 connect 里的 `await socketFactory` 完成(事件监听器已挂上)。
 * 返回包装对象而非裸 promise:async 函数 return 一个 promise 会被展平,
 * `await helper()` 就成了 await start() 本身 —— open 之前互相等死。
 */
async function armedStart(
  registry: AwbWebSocketWatchRegistry,
  window: BrowserWindow,
  onEvent: (event: unknown) => void,
): Promise<{ pending: Promise<void> }> {
  const pending = registry.start(window, 'awb://demo', {}, onEvent as never);
  await Promise.resolve();
  return { pending };
}

describe('AwbWebSocketWatchRegistry watch errors', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('still reconnects on a transient 5xx rejection', async () => {
    const sockets: FakeSocket[] = [];
    const factory = wsFactory(sockets);
    const registry = new AwbWebSocketWatchRegistry(factory as never);
    const { window } = makeWindow(10);

    const { pending } = await armedStart(registry, window, vi.fn());
    sockets[0].emit('unexpected-response', undefined, { statusCode: 503 });
    await Promise.race([
      pending.catch(() => undefined),
      (async () => {
        for (let i = 0; i < 500; i += 1) await Promise.resolve();
      })(),
    ]);
    await vi.advanceTimersByTimeAsync(60_000);

    // 握手被拒按既有退避重连。
    expect(factory.mock.calls.length).toBeGreaterThan(1);
  });

  it('keeps the existing reconnect backoff for an abnormal socket close', async () => {
    const sockets: FakeSocket[] = [];
    const factory = wsFactory(sockets);
    const registry = new AwbWebSocketWatchRegistry(factory as never);
    const { window } = makeWindow(13);

    const { pending } = await armedStart(registry, window, vi.fn());
    sockets[0].emit('open');
    await pending;
    expect(factory).toHaveBeenCalledTimes(1);

    sockets[0].emit('close', 1006);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(factory.mock.calls.length).toBeGreaterThan(1);
  });

  it('refreshes the session then reconnects on a 4401 auth close', async () => {
    const sockets: FakeSocket[] = [];
    const factory = wsFactory(sockets);
    const registry = new AwbWebSocketWatchRegistry(factory as never);
    const { window } = makeWindow(14);

    const { pending } = await armedStart(registry, window, vi.fn());
    sockets[0].emit('open');
    await pending;

    sockets[0].emit('close', 4401);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refreshAwbSession).toHaveBeenCalled();
    expect(factory.mock.calls.length).toBeGreaterThan(1);
  });

  it('stop tears the socket down and no reconnect fires afterwards', async () => {
    const sockets: FakeSocket[] = [];
    const factory = wsFactory(sockets);
    const registry = new AwbWebSocketWatchRegistry(factory as never);
    const { window } = makeWindow(15);

    const { pending } = await armedStart(registry, window, vi.fn());
    sockets[0].emit('open');
    await pending;

    registry.stop(window.id, 'awb://demo');
    expect(sockets[0].close).toHaveBeenCalled();
    const callsAtStop = factory.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(factory.mock.calls.length).toBe(callsAtStop);
  });
});

describe('AwbWebSocketWatchRegistry employee workspaces (ADR-0028)', () => {
  it('watches an employee workspace on its own node with its ticket, separate from the same-named own one', async () => {
    const { employeeRemoteHostId } = await import('../../../shared/awbProfile.js');
    const { dropEmployeeTickets, setEmployeeTicket, withEmployeeScope } = await import('../../awb/nodeScope.js');
    setEmployeeTicket('emp1', { endpoint: { baseUrl: 'http://emp-node:8788', accessToken: 'ws-ticket' }, refresh: vi.fn() });
    const sockets: FakeSocket[] = [];
    const factory = wsFactory(sockets);
    const registry = new AwbWebSocketWatchRegistry(factory as never);
    const { window } = makeWindow(21);

    const own = registry.start(window, 'awb://demo', {}, vi.fn());
    const employee = withEmployeeScope(employeeRemoteHostId('emp1'), () =>
      registry.start(window, 'awb://demo', {}, vi.fn()),
    );
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    for (const socket of sockets) socket.emit('open');
    await Promise.all([own, employee]);

    expect(factory).toHaveBeenCalledTimes(2);
    const calls = factory.mock.calls.map(([url, headers]) => [new URL(url).host, headers.Authorization]);
    expect(calls).toContainEqual(['node.example:8788', 'Bearer tok']);
    expect(calls).toContainEqual(['emp-node:8788', 'Bearer ws-ticket']);

    // 只停员工那一条，自己的照旧
    withEmployeeScope(employeeRemoteHostId('emp1'), () => registry.stop(21, 'awb://demo'));
    expect(sockets.filter((s) => s.terminate.mock.calls.length > 0)).toHaveLength(1);
    registry.stopAll();
    dropEmployeeTickets();
  });
});
