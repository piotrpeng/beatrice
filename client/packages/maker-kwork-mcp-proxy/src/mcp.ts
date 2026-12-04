/**
 * mcp.ts — 桌面能力型 MCP 的节点侧壳(纯透传)。
 *
 * 它刻意不知道自己代理的是什么能力:tools/list 和 tools/call 原样转发给桌面,
 * 桌面用同名的进程内 MCP server 回答。工具面因此只有桌面一个事实源 ——
 * 本机会话和 AWB 会话看到的工具、描述、参数校验逐字相同,浏览器 recipe、CUA
 * driver、系统授权也都不必往节点上搬(节点上也根本没有屏幕可操作)。
 *
 * 同一份壳按 `--server` 决定身份(kwork_browser / kwork_computer),不为每个
 * 能力复制一份 bundle。
 *
 * 用低层 Server 而不是 McpServer:McpServer 要求先注册工具才能应答 tools/list,
 * 而这里恰恰不想有本地工具表。
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  McpError,
  ListToolsRequestSchema,
  type CallToolResult,
  type ListToolsResult,
} from '@modelcontextprotocol/sdk/types.js';

import type { McpProxyResult } from '@cindy/maker-cc-manager';

import { forwardMcpRequest } from './forward.js';

export const PROXY_BUNDLE_VERSION = '0.0.1';

export interface KworkMcpProxyDeps {
  /** cc-mgr daemon 的 unix socket 绝对路径(由 daemon 注入 env)。 */
  sockPath: string;
  /** 本会话 id(由 daemon 注入 env),转发时告诉 daemon 该找哪个桌面。 */
  sessionId: string;
  /** 代理哪个桌面 MCP server(由 desktop 在 stdio args 里指定)。 */
  server: string;
}

/**
 * 转发失败 → 模型能看懂的 CallToolResult。errorCode 直接给出去:
 * HOST_NOT_READY(桌面没连上)与 CAPABILITY_DISABLED(用户关了这项能力)
 * 对模型的含义不同 —— 前者可稍后重试, 后者该转告用户去设置里打开。
 */
function failedCall(result: Extract<McpProxyResult, { ok: false }>): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          error_code: result.errorCode,
          message: result.message,
        }),
      },
    ],
  };
}

export function createKworkMcpProxyServer(deps: KworkMcpProxyDeps): Server {
  const server = new Server(
    { name: deps.server, version: PROXY_BUNDLE_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async (): Promise<ListToolsResult> => {
    const result = await forwardMcpRequest(deps, 'listTools');
    if (!result.ok) {
      throw new McpError(ErrorCode.InternalError, result.errorCode);
    }
    return result.payload as ListToolsResult;
  });

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const result = await forwardMcpRequest(deps, 'callTool', request.params);
    if (!result.ok) return failedCall(result);
    return result.payload as CallToolResult;
  });

  return server;
}
