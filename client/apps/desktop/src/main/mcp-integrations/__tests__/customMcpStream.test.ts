/**
 * customMcpStream.test.ts —— 用户自定义本机 MCP 的原样字节隧道。
 *
 * 用一个真实的 node 子进程(而不是 mock)当"用户配置的本机命令",逐行回显
 * 并做可观察的转换,验证 push/pull 真的连到了一个真实进程的 stdin/stdout,
 * 而不是桌面自己造的假数据。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const logWarn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: logWarn,
    error: vi.fn(),
  }),
}));

import {
  disposeCustomMcpStreamSession,
  handleDesktopMcpStream,
  setCustomStdioMcpResolver,
} from '../customMcpStream.js';

/** 逐行回显、前面加 echo: 前缀的子进程 —— 证明数据真的经过了一个独立进程。 */
const ECHO_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line === '__stderr__') { process.stderr.write('diagnostic noise\\n'); return; }
  if (line === '__exit__') { process.exit(1); return; }
  process.stdout.write('echo:' + line + '\\n');
});
`;

function useEchoServer(id = 'echo-server'): void {
  setCustomStdioMcpResolver((name) => (name === id ? { command: process.execPath, args: ['-e', ECHO_SCRIPT] } : undefined));
}

beforeEach(() => {
  setCustomStdioMcpResolver(() => undefined);
});

const ID = { agentKind: 'claude-code', workingDir: '' } as const;

describe('handleDesktopMcpStream', () => {
  it('HOST_NOT_READY when the server id has no registered stdio config', async () => {
    const result = await handleDesktopMcpStream({ sessionId: 's1', server: 'ghost', op: 'pull' }, ID);
    expect(result).toEqual({
      ok: false,
      errorCode: 'HOST_NOT_READY',
      message: expect.stringContaining('ghost'),
    });
  });

  it('push writes to the real process stdin, pull reads its real stdout — round trip through an actual child process', async () => {
    useEchoServer();
    await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'push', line: 'hello' }, ID);
    const result = await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'pull' }, ID);
    expect(result).toEqual({ ok: true, op: 'pull', line: 'echo:hello' });
    disposeCustomMcpStreamSession('s1');
  });

  it('buffers multiple lines emitted before any pull arrives (FIFO)', async () => {
    useEchoServer();
    await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'push', line: 'one' }, ID);
    await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'push', line: 'two' }, ID);
    // 给子进程一点时间把两行都吐出来，再开始 pull —— 不然可能只吐了第一行。
    await new Promise((r) => setTimeout(r, 200));
    const first = await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'pull' }, ID);
    const second = await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'pull' }, ID);
    expect(first).toEqual({ ok: true, op: 'pull', line: 'echo:one' });
    expect(second).toEqual({ ok: true, op: 'pull', line: 'echo:two' });
    disposeCustomMcpStreamSession('s1');
  });

  it('pull times out gracefully (not an error) when nothing is waiting, so the caller can just pull again', async () => {
    useEchoServer();
    // 不 push 任何东西——子进程被 pull 自己 spawn 起来，但没人喂它数据，
    // 所以永远吐不出一行，pull 应该等到超时后返回 line: null，而不是挂起或报错。
    const result = await handleDesktopMcpStream(
      { sessionId: 's1', server: 'echo-server', op: 'pull' },
      ID,
      { pullWaitMs: 50 },
    );
    expect(result).toEqual({ ok: true, op: 'pull', line: null });
    disposeCustomMcpStreamSession('s1');
  });

  it('stderr never leaks into a pulled line — it is diagnostic noise, not protocol content', async () => {
    useEchoServer();
    await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'push', line: '__stderr__' }, ID);
    await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'push', line: 'real' }, ID);
    await new Promise((r) => setTimeout(r, 200));
    const result = await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'pull' }, ID);
    expect(result).toEqual({ ok: true, op: 'pull', line: 'echo:real' });
    disposeCustomMcpStreamSession('s1');
  });

  it('reports STREAM_CLOSED once the real process exits, for both push and pull', async () => {
    useEchoServer();
    await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'push', line: '__exit__' }, ID);
    // exit 事件是异步冒泡的，给它一点时间标记 closed。
    await new Promise((r) => setTimeout(r, 200));
    const pullResult = await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'pull' }, ID);
    expect(pullResult).toEqual({ ok: false, errorCode: 'STREAM_CLOSED', message: expect.any(String) });
    const pushResult = await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'push', line: 'x' }, ID);
    expect(pushResult).toEqual({ ok: false, errorCode: 'STREAM_CLOSED', message: expect.any(String) });
    disposeCustomMcpStreamSession('s1');
  });

  it('a command that cannot start is reported as STREAM_CLOSED and logged, not silently dropped', async () => {
    setCustomStdioMcpResolver((name) => (name === 'ghost-cmd' ? { command: 'acc-no-such-command-xyz' } : undefined));
    const result = await handleDesktopMcpStream({ sessionId: 's-missing', server: 'ghost-cmd', op: 'pull' }, ID);
    expect(result).toEqual({ ok: false, errorCode: 'STREAM_CLOSED', message: expect.stringContaining('本机进程启动失败') });
    expect(logWarn).toHaveBeenCalledWith(
      'custom stdio mcp failed to start',
      expect.objectContaining({ server: 'ghost-cmd', command: 'acc-no-such-command-xyz' }),
    );
    disposeCustomMcpStreamSession('s-missing');
  });

  it('disposeCustomMcpStreamSession kills the process and a later call spawns a fresh one', async () => {
    useEchoServer();
    await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'push', line: 'first' }, ID);
    disposeCustomMcpStreamSession('s1');
    // 新会话(或同一 sessionId 重新连)——不该复用已经被杀掉的旧进程。
    await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'push', line: 'second' }, ID);
    const result = await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'pull' }, ID);
    expect(result).toEqual({ ok: true, op: 'pull', line: 'echo:second' });
    disposeCustomMcpStreamSession('s1');
  });

  it('sessions are isolated — disposing one session does not touch another session using the same server id', async () => {
    useEchoServer();
    await handleDesktopMcpStream({ sessionId: 's1', server: 'echo-server', op: 'push', line: 'a' }, ID);
    await handleDesktopMcpStream({ sessionId: 's2', server: 'echo-server', op: 'push', line: 'b' }, ID);
    disposeCustomMcpStreamSession('s1');
    const result = await handleDesktopMcpStream({ sessionId: 's2', server: 'echo-server', op: 'pull' }, ID);
    expect(result).toEqual({ ok: true, op: 'pull', line: 'echo:b' });
    disposeCustomMcpStreamSession('s2');
  });
});
