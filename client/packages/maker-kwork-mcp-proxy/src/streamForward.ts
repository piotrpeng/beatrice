/**
 * streamForward.ts — 用户自定义本机 MCP 的原样字节隧道,节点侧转发半。
 *
 * 与 forward.ts(listTools/callTool 语义转发)是姐妹模块,连接方式完全一致
 * (每次调用起一条独立 unix socket 连接,connect + hello 是内存级开销)——
 * 唯一区别是转发的方法名和 params 形状换成了 mcpStream/call 的 push/pull。
 */

import net from 'node:net';

import {
  METHODS,
  RpcClient,
  mcpStreamForwardTimeoutMs,
  type McpStreamOp,
  type McpStreamParams,
  type McpStreamResult,
} from '@cindy/maker-cc-manager';

const CONNECT_TIMEOUT_MS = 5_000;

function connect(sockPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`cc-mgr socket connect timeout (${CONNECT_TIMEOUT_MS}ms)`));
    }, CONNECT_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export interface StreamForwardDeps {
  sockPath: string;
  sessionId: string;
  /** 本壳代理的用户自定义本机 MCP id。 */
  server: string;
}

/** 转一次 push 或 pull。结果原样回传,daemon 与本壳都不解释 line 的内容。 */
export async function forwardMcpStream(
  deps: StreamForwardDeps,
  op: McpStreamOp,
  line?: string,
  timeoutMs: number = mcpStreamForwardTimeoutMs(op),
): Promise<McpStreamResult> {
  let socket: net.Socket;
  try {
    socket = await connect(deps.sockPath);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'HOST_NOT_READY',
      message: `连接 cc-mgr 失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const client = new RpcClient(socket, { clientId: deps.server });
  try {
    await client.hello({ timeoutMs: CONNECT_TIMEOUT_MS });
    return await client.request<McpStreamResult>(
      METHODS.MCP_STREAM,
      {
        sessionId: deps.sessionId,
        server: deps.server,
        op,
        ...(line !== undefined ? { line } : {}),
      } satisfies McpStreamParams,
      { timeoutMs },
    );
  } catch (err) {
    return {
      ok: false,
      errorCode: 'HOST_NOT_READY',
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    client.dispose();
    socket.destroy();
  }
}
