/**
 * customMcp.ts (shared, 跨进程)
 * ---------------------------------------------------------------------------
 * 用户自定义 MCP 服务器配置的类型 SSoT —— main（store / provider）、preload、renderer 共用。
 *
 * 两类 transport：'http' / 'sse' 是远程 MCP（url + headers）；'stdio' 是本机命令
 * （command + args + env），本机会话里 SDK 直接 spawn，AWB 会话里由桌面代理桥
 * 接入执行节点（见 mcp-integrations/custom-mcp-provider.ts、maker-host/awb-cc.ts）。
 * 一条配置只用其中一组字段，另一组保持缺省。
 *
 * bearer token 不在本类型里，单独走 safeStorage（`mcp_token_<id>`，见
 * providerSecrets 的 customMcpSecretStorageKey）；stdio 的 env 不含密钥语义，
 * 直接明文存在配置里（用户自己填的本机命令参数，不是远程鉴权凭证）。
 */
// Modified by the Kwork project.

/** 支持的 transport 类型。 */
export const MCP_TRANSPORTS = ['http', 'sse', 'stdio'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

/** 一条自定义 MCP 配置（不含 token）。 */
export interface CustomMcpConfig {
  /** MCP id slug（/^[a-z0-9_-]+$/，= agent 侧 mcpServers[name]）；同账号唯一。 */
  id: string;
  /** 展示名。 */
  name: string;
  /** transport 类型：'http' | 'sse' | 'stdio'。 */
  transport: McpTransport;
  /** 远程 MCP 端点 URL（http(s)）。仅 http/sse 使用。 */
  url?: string;
  /** 额外请求头（不含鉴权 token）。仅 http/sse 使用。 */
  headers?: Record<string, string>;
  /** 本机命令。仅 stdio 使用。 */
  command?: string;
  /** 命令参数。仅 stdio 使用。 */
  args?: string[];
  /** 命令的额外环境变量。仅 stdio 使用。 */
  env?: Record<string, string>;
}

/** Whether new Codex sessions can already use the saved snapshot. */
export interface CustomMcpChangeResult {
  codexMcpRefreshed: boolean;
}
