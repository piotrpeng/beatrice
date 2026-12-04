/**
 * rawRelay.test.ts —— 原样字节隧道的 push/pull 循环逻辑。
 *
 * 用注入的 stdin/stdout/forward 桩跑,不起真 socket、不 spawn 真子进程——
 * streamForward.test.ts 已经验证过转发本身, customMcpStream.test.ts(desktop
 * 端)已经验证过真实子进程行为,这里只验证"循环怎么把两头接起来"这段逻辑。
 */

import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';

import type { McpStreamResult } from '@cindy/maker-cc-manager';

import { runRawStdioRelay } from '../src/rawRelay.js';

function makeStdio(): { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough } {
  return { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
}

function readAll(stream: PassThrough): string {
  return (stream.read() ?? '').toString('utf8');
}

describe('runRawStdioRelay', () => {
  it('stdin 的每一行都原样 push 出去', async () => {
    const { stdin, stdout, stderr } = makeStdio();
    const pushed: Array<string | undefined> = [];
    const relay = runRawStdioRelay(
      { sockPath: '', sessionId: 's1', server: 'blender' },
      {
        stdin,
        stdout,
        stderr,
        // pull 侧故意永远不 settle —— 这个用例只关心 push 循环, race 应该由
        // stdin 结束(push 循环自然跑完)驱动, 不该被 pull 提前抢跑。
        forward: async (op, line) => {
          if (op === 'push') {
            pushed.push(line);
            return { ok: true, op: 'push' };
          }
          return new Promise<McpStreamResult>(() => undefined);
        },
      },
    );
    stdin.end('{"a":1}\n{"b":2}\n');
    const code = await relay;
    expect(pushed).toEqual(['{"a":1}', '{"b":2}']);
    // pull 从没结束过, closed 恒为 false —— 这是 push 侧先跑完的正常收尾。
    expect(code).toBe(1);
  });

  it('pull 拿到的每一行都原样写到 stdout', async () => {
    const { stdin, stdout, stderr } = makeStdio();
    const lines = ['line-one', 'line-two', null];
    let i = 0;
    const relay = runRawStdioRelay(
      { sockPath: '', sessionId: 's1', server: 'blender' },
      {
        stdin,
        stdout,
        stderr,
        forward: async (op) => {
          if (op === 'push') return { ok: true, op: 'push' };
          const line = lines[i++];
          if (line === undefined) return { ok: false, errorCode: 'STREAM_CLOSED', message: 'done' };
          return { ok: true, op: 'pull', line } as McpStreamResult;
        },
      },
    );
    stdin.end();
    const code = await relay;
    expect(readAll(stdout)).toBe('line-one\nline-two\n');
    expect(code).toBe(0);
  });

  it('pull 超时(line: null)不写任何东西,立即重新 pull,不算错误', async () => {
    const { stdin, stdout, stderr } = makeStdio();
    let pullCount = 0;
    const relay = runRawStdioRelay(
      { sockPath: '', sessionId: 's1', server: 'blender' },
      {
        stdin,
        stdout,
        stderr,
        forward: async (op) => {
          if (op === 'push') return { ok: true, op: 'push' };
          pullCount += 1;
          if (pullCount >= 3) return { ok: false, errorCode: 'STREAM_CLOSED', message: 'done' };
          return { ok: true, op: 'pull', line: null };
        },
      },
    );
    stdin.end();
    const code = await relay;
    expect(pullCount).toBe(3);
    expect(readAll(stdout)).toBe('');
    expect(code).toBe(0);
  });

  it('STREAM_CLOSED 让 relay 以 exit code 0 收尾(真实进程正常退出的信号,不是异常)', async () => {
    const { stdin, stdout, stderr } = makeStdio();
    const relay = runRawStdioRelay(
      { sockPath: '', sessionId: 's1', server: 'blender' },
      {
        stdin,
        stdout,
        stderr,
        forward: async () => ({ ok: false, errorCode: 'STREAM_CLOSED', message: '本机进程已退出' }),
      },
    );
    stdin.end();
    expect(await relay).toBe(0);
  });

  it('push 失败后结束连接并保留诊断', async () => {
    const { stdin, stdout, stderr } = makeStdio();
    const pushed: Array<string | undefined> = [];
    const relay = runRawStdioRelay(
      { sockPath: '', sessionId: 's1', server: 'blender' },
      {
        stdin,
        stdout,
        stderr,
        forward: async (op, line) => {
          if (op === 'push') {
            pushed.push(line);
            if (line === '{"first":true}') {
              return { ok: false, errorCode: 'HOST_NOT_READY', message: '暂时连不上' };
            }
            return { ok: true, op: 'push' };
          }
          // 同一个理由:这个用例只关心 push, pull 永远不 settle。
          return new Promise<McpStreamResult>(() => undefined);
        },
      },
    );
    stdin.end('{"first":true}\n{"second":true}\n');
    await expect(relay).resolves.toBe(1);
    expect(pushed).toEqual(['{"first":true}']);
    expect(readAll(stderr)).toContain('push failed');
  });

  it('pull 遇到瞬时失败(非 STREAM_CLOSED)会退避重试,不当场判死', async () => {
    const { stdin, stdout, stderr } = makeStdio();
    let attempts = 0;
    const relay = runRawStdioRelay(
      { sockPath: '', sessionId: 's1', server: 'blender' },
      {
        stdin,
        stdout,
        stderr,
        retryDelayMs: 1,
        // push 侧同理不 settle —— stdin 故意不 end, 让 race 只由 pull 的
        // 最终 STREAM_CLOSED 驱动, 不被"空 stdin 秒收尾"的 push 循环抢跑。
        forward: async (op) => {
          if (op === 'push') return new Promise<McpStreamResult>(() => undefined);
          attempts += 1;
          if (attempts < 3) return { ok: false, errorCode: 'HOST_NOT_READY', message: '暂时连不上' };
          return { ok: false, errorCode: 'STREAM_CLOSED', message: 'done' };
        },
      },
    );
    const code = await relay;
    expect(attempts).toBe(3);
    expect(code).toBe(0);
  });
});
