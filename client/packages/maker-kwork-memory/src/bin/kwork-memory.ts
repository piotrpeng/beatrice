/**
 * bin/kwork-memory.ts — AWB 执行节点上的记忆入口,以 operator 身份运行。
 *
 * Usage:
 *   kwork-memory.cjs --scope <key>   # kwork_memory stdio MCP(桌面按会话注入)
 *   kwork-memory.cjs --cli           # stdin 一个 JSON 请求 → stdout 一个 JSON 结果
 *   kwork-memory.cjs --version
 *
 * --scope 是桌面按 resolveMemoryScopeKey 算好的分区键,和拼进系统提示词的
 * MEMORY.md 索引同源同值。cc-mgr 注入了回连坐标时多挂一个 session_search,
 * 回桌面搜本机聊天记录;没有坐标就不挂。
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createKworkMemoryMcpServer } from '@cindy/mcps/memory-server';
import { KWORK_HELPER_SESSION_ENV, KWORK_HELPER_SOCK_ENV } from '@cindy/maker-cc-manager';

import { runCli } from '../cli.js';
import { createNodeMemoryManager, createStderrLogger, operatorStateDir } from '../manager.js';
import { createDesktopSessionSearch } from '../session-search.js';

export const MEMORY_BUNDLE_VERSION = '1';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--version')) {
    console.log(JSON.stringify({ name: 'kwork_memory', version: MEMORY_BUNDLE_VERSION }));
    return;
  }
  const logger = createStderrLogger();
  const stateDir = operatorStateDir();
  const manager = createNodeMemoryManager(stateDir, logger.child('manager'));

  if (argv.includes('--cli')) {
    let request: unknown;
    try {
      request = JSON.parse(await readStdin());
    } catch {
      request = null;
    }
    const result = await runCli(request, manager, stateDir);
    manager.dispose();
    process.stdout.write(JSON.stringify(result));
    return;
  }

  const scopeAt = argv.indexOf('--scope');
  const scope = scopeAt >= 0 ? (argv[scopeAt + 1] ?? '').trim() : '';
  if (!scope) {
    console.error('[kwork_memory] fatal: --scope <key> required');
    process.exit(1);
  }
  const sockPath = (process.env[KWORK_HELPER_SOCK_ENV] ?? '').trim();
  const sessionId = (process.env[KWORK_HELPER_SESSION_ENV] ?? '').trim();
  const server = createKworkMemoryMcpServer({
    getManager: () => manager,
    workdir: scope,
    ...(sockPath && sessionId
      ? { searchSessions: createDesktopSessionSearch({ sockPath, sessionId }) }
      : {}),
  });
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error(`[kwork_memory] fatal: ${String(err?.message ?? err)}`);
  process.exit(1);
});
