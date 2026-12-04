/**
 * kwork_memoryMcpServer.ts
 * ---------------------------------------------------------------------------
 * In-process MCP server exposing Maker Memory (cross-agent shared workdir-scoped
 * memory) to cc / codex agents. Mirrors cindy_schedulerMcpServer.ts:
 *
 *  - memory_list/read/search/write/delete/consolidate/review 与 session_search
 *    在 memory/*.ts 内注册到 MemoryToolRegistry, 再全部顶层暴露(工具少、名字
 *    自解释, 不套 list_tools / call_tool, 见 shared/registerTopLevelTools.ts)
 *
 * workdir 绑定:
 *  Claude SDK 每个 Query 实例化一次,session 启动时 workdir 已知,通过工厂参数关
 *  到 closure。Codex HTTP bridge 每个 streamable session 实例化一次,但 factory
 *  阶段只有全局空 ctx；tool-call 阶段通过 AsyncLocalStorage 解析当前 thread ctx,
 *  由 memory/_shared.ts 的 withStore 取真实 workingDir。
 *
 * 不依赖 maker-core agent 代码 — 通过 deps.getManager() 拿 MakerMemoryManager,
 * 跟 scheduler 'getScheduler' 同模式 (避免持长生命周期引用, 用户 logout/切账号
 * 后 manager 被 host 替换时仍工作)。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { MemoryToolRegistry } from './kwork_memoryToolRegistry.js';
import {
  registerMemoryConsolidateTool,
  registerMemoryDeleteTool,
  registerMemoryListTool,
  registerMemoryReadTool,
  registerMemoryReviewTool,
  registerMemorySearchTool,
  registerMemoryWriteTool,
  registerSessionSearchTool,
} from './memory/index.js';
import { registerTopLevelTools } from './shared/registerTopLevelTools.js';
import type { MemoryMcpDeps } from './types.js';

/** 每个工具描述末尾都带的错误码说明:顶层暴露后没有 call_tool 那段总说明可挂。 */
const D_ERROR_TAIL =
  ' 错误码:' +
  '`MAKER_MEMORY_NOT_READY` = maker memory 未启用 (mode != "maker"), 提示用户切换 settings;' +
  '`NOT_FOUND` = 指定 memory 文件不存在;' +
  '`ALREADY_EXISTS` = create 撞名 — 改 mode:"update" 或 "append";' +
  '`INVALID_PARAMS` = schema/路径/size 等业务校验失败, 按 message 修正;' +
  '`INTERNAL` = 其他底层错。';

// ── Factory ────────────────────────────────────────────────────────────────

export function createKworkMemoryMcpServer(deps: MemoryMcpDeps): McpServer {
  const server = new McpServer({
    name: 'kwork_memory',
    version: '1.0.0',
  });

  const registry = new MemoryToolRegistry();

  // 注册顺序 = 工具列表里的位次。读类优先, 写类次之, 维护类放最后。
  registerMemoryListTool(registry, deps);
  registerMemoryReadTool(registry, deps);
  registerMemorySearchTool(registry, deps);
  // session_search 仅在 host 提供 searchSessions 时注册 (跟 art video registry 同模式)。
  registerSessionSearchTool(registry, deps);
  registerMemoryWriteTool(registry, deps);
  registerMemoryDeleteTool(registry, deps);
  registerMemoryConsolidateTool(registry, deps);
  registerMemoryReviewTool(registry, deps);

  registerTopLevelTools(server, registry, {
    describe: (def) => `${def.description}${D_ERROR_TAIL}`,
  });

  return server;
}
