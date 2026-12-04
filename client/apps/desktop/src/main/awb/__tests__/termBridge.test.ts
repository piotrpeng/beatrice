/**
 * 终端桥的收尾语义。
 *
 * 服务端 uvicorn 默认在 ping(ws_ping_interval=20s),半开连接由那一侧关掉、
 * 客户端 write() 撞 RST 时自然从 'close' 恢复;客户端不再自己 ping 判死。
 * 这里守的是剩下的不变量:链接断了要把退出报给 PtyManager(否则渲染端等不到
 * exited),以及 kill / disposeRemote 要真的把 socket 收掉。
 */

import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class FakeWebSocket extends EventEmitter {
  static last: FakeWebSocket | null = null;
  /** 接下来几条连接要被节点当过期票据踢掉（先 accept，再 auth_required + close 4401）。 */
  static kicks = 0;
  static opened = 0;

  readonly OPEN = 1;
  readyState = this.OPEN;

  sent: unknown[] = [];
  terminate = vi.fn();
  close = vi.fn();

  constructor(..._args: unknown[]) {
    super();
    FakeWebSocket.last = this;
    FakeWebSocket.opened += 1;
    if (FakeWebSocket.kicks > 0) {
      FakeWebSocket.kicks -= 1;
      queueMicrotask(() => {
        this.emit('message', JSON.stringify({ error: 'unauthorized', code: 'auth_required' }), false);
        this.emit('close', 4401, Buffer.from(''));
      });
      return;
    }
    // 服务端 accept 后立刻发 ready;用微任务模拟,openAwbTermPty 才能 resolve。
    queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'ready', pid: 42 }), false));
  }

  send(data: unknown): void {
    this.sent.push(data);
  }
}

vi.mock('ws', () => ({ WebSocket: FakeWebSocket, default: FakeWebSocket }));

vi.mock('../store.js', () => ({
  readAwbSessionCredentials: () => ({
    nodeUrl: 'http://node.example',
    nodeAccessToken: 'token',
  }),
}));

vi.mock('../controlPlane.js', () => ({
  refreshAwbSession: vi.fn(async () => {}),
}));

vi.mock('../logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

async function openTerminal() {
  const { openAwbTermPty } = await import('../termBridge.js');
  const pty = await openAwbTermPty({ workspace: 'default', cols: 80, rows: 24 });
  const ws = FakeWebSocket.last;
  if (!ws) throw new Error('fake socket was never constructed');
  return { pty, ws };
}

beforeEach(() => {
  FakeWebSocket.last = null;
  FakeWebSocket.kicks = 0;
  FakeWebSocket.opened = 0;
});

afterEach(() => {
  vi.resetModules();
});

describe('openAwbTermPty 的收尾语义', () => {
  it('服务端关掉连接后把退出报给 PtyManager', async () => {
    const { pty, ws } = await openTerminal();
    const exits: Array<{ exitCode: number }> = [];
    pty.onExit((e) => exits.push(e));

    ws.emit('close', 1006, Buffer.alloc(0));

    // 渲染端靠这条退出弹「进程已退出 + Restart」;不发就是那个「无声卡死」的终端。
    expect(exits).toHaveLength(1);
  });

  it('kill 会把 socket 收掉并上报退出', async () => {
    const { pty } = await openTerminal();
    const exits: Array<{ exitCode: number }> = [];
    pty.onExit((e) => exits.push(e));

    pty.kill();

    expect(exits).toHaveLength(1);
  });

  it('disposeRemote 关掉连接且不再重复上报退出', async () => {
    const { pty, ws } = await openTerminal();
    const exits: Array<{ exitCode: number }> = [];
    pty.onExit((e) => exits.push(e));

    pty.disposeRemote();
    ws.emit('close', 1006, Buffer.alloc(0));

    expect(exits).toHaveLength(0);
  });
});

describe('openAwbTermPty 的过期票据', () => {
  it('被节点踢掉（auth_required + 4401）时换票重连一次', async () => {
    const { refreshAwbSession } = await import('../controlPlane.js');
    vi.mocked(refreshAwbSession).mockClear();
    FakeWebSocket.kicks = 1;

    await openTerminal();

    expect(refreshAwbSession).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.opened).toBe(2);
  });

  it('换票后仍被踢就报错，不无限重连', async () => {
    FakeWebSocket.kicks = 2;
    await expect(openTerminal()).rejects.toMatchObject({ code: 'node_unauthorized' });
    expect(FakeWebSocket.opened).toBe(2);
  });
});

describe('openAwbTermPty 的输出解码', () => {
  it('一个汉字被切在两个二进制帧里时拼回原字，不出替换符', async () => {
    const { pty, ws } = await openTerminal();
    const chunks: string[] = [];
    pty.onData((chunk) => chunks.push(chunk));
    const bytes = Buffer.from('acc-中文-ok', 'utf8');
    // 「中」占 4..6 字节、「文」占 7..9：切口落在两个字的中间
    ws.emit('message', bytes.subarray(0, 5), true);
    ws.emit('message', bytes.subarray(5, 8), true);
    ws.emit('message', bytes.subarray(8), true);

    expect(chunks.join('')).toBe('acc-中文-ok');
    expect(chunks.join('')).not.toContain('\uFFFD');
  });
});
