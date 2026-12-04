/**
 * rawRelay.ts — 用户自定义本机 MCP 的原样字节隧道,节点侧的另一种"身份"。
 *
 * 与 mcp.ts(内置能力,tools/list、tools/call 语义转发)不是同一种壳:这里代理
 * 的是用户自己配的任意本机命令,协议里会出现什么消息本壳无从预判,也没必要
 * 重新实现一遍 MCP server 语义——直接把 stdin 的每一行原样转发出去(push),
 * 把桌面那边真实子进程 stdout 吐出的每一行原样写回 stdout(pull,长轮询)。
 * 对 Claude 来说,这个壳表现得和它直接 spawn 了用户的本机命令一模一样。
 */

import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';

import type { McpStreamOp, McpStreamResult } from '@cindy/maker-cc-manager';

import { forwardMcpStream, type StreamForwardDeps } from './streamForward.js';

/** pull 侧遇到非 STREAM_CLOSED 的失败(比如桌面瞬时没连上)时的退避间隔。 */
const RETRY_DELAY_MS = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RawStdioRelayOpts {
  /** 默认 process.stdin;测试注入可控输入。 */
  stdin?: Readable;
  /** 默认 process.stdout;测试注入可断言输出。 */
  stdout?: Writable;
  /** 默认 process.stderr。 */
  stderr?: Writable;
  /** 默认真实 forwardMcpStream;测试注入桩函数,不用起真 socket。 */
  forward?: (op: McpStreamOp, line?: string) => Promise<McpStreamResult>;
  /** 默认 RETRY_DELAY_MS;测试注入 0 让退避不拖慢用例。 */
  retryDelayMs?: number;
}

/**
 * 跑起原样字节隧道,直到 stdin 关闭(Claude 端结束这个 MCP server)或桌面报告
 * 真实子进程已经退出。返回值是进程应该以什么 exit code 退出。
 */
export async function runRawStdioRelay(deps: StreamForwardDeps, opts: RawStdioRelayOpts = {}): Promise<number> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const forward = opts.forward ?? ((op, line) => forwardMcpStream(deps, op, line));
  const retryDelayMs = opts.retryDelayMs ?? RETRY_DELAY_MS;
  let closed = false;

  const pushLoop = (async (): Promise<void> => {
    const rl = readline.createInterface({ input: stdin, terminal: false });
    for await (const line of rl) {
      if (closed) break;
      const result = await forward('push', line);
      if (!result.ok) {
        // A dropped request or notification leaves the peer in an unknown protocol state.
        // Close the relay so the next connection starts with a fresh handshake.
        stderr.write(`[kwork_mcp_proxy] push failed: ${result.message}\n`);
        rl.close();
        break;
      }
    }
  })();

  const pullLoop = (async (): Promise<void> => {
    while (!closed) {
      const result = await forward('pull');
      if (!result.ok) {
        if (result.errorCode === 'STREAM_CLOSED') {
          closed = true;
          break;
        }
        // HOST_NOT_READY 之类多半是瞬时的(桌面刚好在重连), 退避后重试,
        // 不要因为一次抖动就判死整条连接。
        await sleep(retryDelayMs);
        continue;
      }
      if (result.op === 'pull' && result.line !== null) {
        stdout.write(result.line + '\n');
      }
      // line === null 是长轮询超时,不是错误,立刻重新 pull。
    }
  })();

  await Promise.race([pushLoop, pullLoop]);
  return closed ? 0 : 1;
}

export type { StreamForwardDeps };
