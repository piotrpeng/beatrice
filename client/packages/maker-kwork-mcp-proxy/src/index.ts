/**
 * index.ts — public surface of maker-kwork-mcp-proxy.
 */

export { createKworkMcpProxyServer, PROXY_BUNDLE_VERSION } from './mcp.js';
export type { KworkMcpProxyDeps } from './mcp.js';
export { forwardMcpRequest } from './forward.js';
export type { ForwardDeps } from './forward.js';
export { parseServerArg } from './server-arg.js';
export { createKworkMcpProxyServerStdio } from './bin/kwork-mcp-proxy.js';
