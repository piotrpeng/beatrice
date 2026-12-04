/**
 * forward.ts — 把 MCP 请求交给本节点的 cc-mgr daemon。
 *
 * 整个 bundle 唯一的逻辑:连 unix socket → hello → mcpProxy/call → 拿结果。
 * 不认识工具、不校验参数、不碰浏览器或屏幕 —— 那些全在桌面侧,daemon 只是中转。
 *
 * 每次调用起一条独立连接。与 kwork_issue 同样的取舍:unix socket 上
 * connect + hello 是本机内存级开销(daemon 侧每条连接只是一个 Set 成员 + 一个
 * decoder),换掉自己维护重连与半死连接的复杂度。
 */

import net from 'node:net';

import {
  METHODS,
  RpcClient,
  mcpProxyForwardTimeoutMs,
  type McpProxyOp,
  type McpProxyResult,
  type McpProxyParams,
} from '@cindy/maker-cc-manager';
/** 连 unix socket 本身应当是毫秒级;连不上说明 daemon 没了,不要干等。 */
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

export interface ForwardDeps {
  sockPath: string;
  sessionId: string;
  /** 本壳代理的 MCP server 名(kwork_browser / kwork_computer)。 */
  server: string;
}

/** 把一次 MCP 请求(tools/list 或 tools/call)转给桌面,结果原样回传。 */
export async function forwardMcpRequest(
  deps: ForwardDeps,
  op: McpProxyOp,
  params?: unknown,
  timeoutMs: number = mcpProxyForwardTimeoutMs(op),
): Promise<McpProxyResult> {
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
    return await client.request<McpProxyResult>(
      METHODS.MCP_PROXY,
      {
        sessionId: deps.sessionId,
        server: deps.server,
        op,
        params,
      } satisfies McpProxyParams,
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
