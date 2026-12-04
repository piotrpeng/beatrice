/**
 * bin/kwork-docs.ts — AWB 执行节点上的文档工坊入口，以 operator 身份运行。
 *
 * Usage:
 *   kwork-docs.cjs --cwd <绝对路径> --agent-kind <claude-code|codex>   # kwork_docs stdio MCP（团队运行注入）
 *   kwork-docs.cjs --version
 *
 * --cwd 是数字员工本次运行的工作目录（团队运行 payload 里的 cwd），所有输出都钳在它之内。
 * 节点上没有 Chromium 和 pdfjs 宿主，所以 render_pdf / inspect_pdf 不注册；
 * 只剩生成类（make_docx / make_pptx / make_xlsx）和 read_sheet。
 */

import path from 'node:path';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createCindyDocsMcpServer } from '@cindy/mcps/docs-server';

import { writeDocsOutputOnNode } from '../nodeDocsOutputWriter.js';

export const DOCS_BUNDLE_VERSION = '1';

type AgentKind = 'claude-code' | 'codex';

function argValue(argv: string[], flag: string): string {
  const at = argv.indexOf(flag);
  return at >= 0 ? (argv[at + 1] ?? '').trim() : '';
}

function stderrLogger() {
  const write = (level: string) => (...args: unknown[]) => {
    process.stderr.write(`[kwork_docs] ${level} ${args.map((a) => String(a)).join(' ')}\n`);
  };
  return {
    trace: write('trace'),
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    fatal: write('fatal'),
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--version')) {
    console.log(JSON.stringify({ name: 'kwork_docs', version: DOCS_BUNDLE_VERSION }));
    return;
  }
  const cwd = argValue(argv, '--cwd');
  if (!cwd || !path.isAbsolute(cwd)) {
    console.error('[kwork_docs] fatal: --cwd <绝对路径> required');
    process.exit(1);
  }
  const agentKind = argValue(argv, '--agent-kind');
  if (agentKind !== 'claude-code' && agentKind !== 'codex') {
    console.error('[kwork_docs] fatal: --agent-kind <claude-code|codex> required');
    process.exit(1);
  }
  const server = createCindyDocsMcpServer(
    { writeDocsOutput: writeDocsOutputOnNode, logger: stderrLogger() },
    { agentKind: agentKind as AgentKind, workingDir: cwd },
  );
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error(`[kwork_docs] fatal: ${String((err as Error)?.message ?? err)}`);
  process.exit(1);
});
