#!/usr/bin/env node
/**
 * bin/kwork-helper.ts — AWB 执行节点上的 stdio MCP 入口。
 *
 * Usage:
 *   kwork-helper.cjs              # stdio MCP server (default)
 *   kwork-helper.cjs --version    # print bundle version
 *
 * 回连坐标由 cc-mgr daemon 在 spawn 时经 env 注入(见 session-registry
 * withHelperCallbackEnv):只有 daemon 同时知道 socket 路径与 sessionId。
 * 缺任何一个都不要装模作样地起 server —— 那样模型会看到一个必然失败的
 * 工具, 还不如直接退出让它整个消失。
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import {
  KWORK_HELPER_SESSION_ENV,
  KWORK_HELPER_SOCK_ENV,
} from '@cindy/maker-cc-manager';

import { createKworkHelperMcpServer, HELPER_BUNDLE_VERSION } from '../mcp.js';

export async function createKworkHelperMcpServerStdio(deps: {
  sockPath: string;
  sessionId: string;
}): Promise<void> {
  const server = createKworkHelperMcpServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function printVersion(): void {
  console.log(JSON.stringify({ name: 'kwork_issue', version: HELPER_BUNDLE_VERSION }));
}

function main(): void {
  if (process.argv.includes('--version')) {
    printVersion();
    return;
  }
  const sockPath = (process.env[KWORK_HELPER_SOCK_ENV] ?? '').trim();
  const sessionId = (process.env[KWORK_HELPER_SESSION_ENV] ?? '').trim();
  if (!sockPath || !sessionId) {
    console.error(
      `[kwork_issue] fatal: missing ${KWORK_HELPER_SOCK_ENV} / ${KWORK_HELPER_SESSION_ENV}`,
    );
    process.exit(1);
  }
  void createKworkHelperMcpServerStdio({ sockPath, sessionId }).catch((err) => {
    console.error(`[kwork_issue] fatal: ${String(err?.message ?? err)}`);
    process.exit(1);
  });
}

main();
