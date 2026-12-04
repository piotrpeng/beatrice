/**
 * session_search 搜的是桌面本机的聊天记录,Server 上没有这份数据:经 cc-mgr 回连
 * 交给桌面上同名的 kwork_memory 执行,和本机会话搜到的是同一份。
 */

import type { createKworkMemoryMcpServer } from '@cindy/mcps/memory-server';
import { forwardMcpRequest } from '@cindy/maker-kwork-mcp-proxy/forward';
import { KWORK_MEMORY_MCP_SERVER, type McpProxyResult } from '@cindy/maker-cc-manager';

type SessionSearchFn = NonNullable<
  Parameters<typeof createKworkMemoryMcpServer>[0]['searchSessions']
>;
type Forward = (params: unknown) => Promise<McpProxyResult>;

export function createDesktopSessionSearch(
  coords: { sockPath: string; sessionId: string },
  forward: Forward = (params) =>
    forwardMcpRequest({ ...coords, server: KWORK_MEMORY_MCP_SERVER }, 'callTool', params),
): SessionSearchFn {
  return async (query, opts) => {
    const res = await forward({
      name: 'session_search',
      arguments: { query, ...opts },
    });
    if (!res.ok) {
      throw new Error(
        res.errorCode === 'HOST_NOT_READY'
          ? 'Kwork 桌面端没连着本会话,搜不了本机的聊天记录。请如实转告用户,不要重试。'
          : res.message,
      );
    }
    const text = (res.payload as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? '';
    let body: { ok?: boolean; message?: string; data?: { hits?: unknown } };
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`desktop session_search returned non-JSON: ${text.slice(0, 200)}`);
    }
    if (!body.ok || !Array.isArray(body.data?.hits)) {
      throw new Error(body.message ?? 'desktop session_search failed');
    }
    return body.data.hits as Awaited<ReturnType<SessionSearchFn>>;
  };
}
