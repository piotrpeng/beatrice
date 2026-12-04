import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

export interface TopLevelToolDef {
  name: string;
  description: string;
  inputShape: z.ZodRawShape;
}

export interface TopLevelToolRegistry {
  list(): Array<{ name: string }>;
  get(name: string): TopLevelToolDef | undefined;
  call(name: string, args: unknown): Promise<CallToolResult>;
}

/**
 * 把内部 registry 的工具逐个注册成顶层 MCP 工具。参数 schema 直接复用 registry
 * 的 inputShape(单一事实源),执行仍走 registry.call 以保留 strict 校验与统一错误码。
 *
 * 工具少、名字自解释的 server 不套 list_tools / call_tool:模型只看见一个泛泛的
 * 发现入口时常常想不到要去查,能力等于不存在(kwork_docs 2026-08-21 真机实证)。
 */
export function registerTopLevelTools(
  server: McpServer,
  registry: TopLevelToolRegistry,
  opts: {
    describe: (def: TopLevelToolDef) => string;
    onResult?: (name: string, result: CallToolResult) => void;
  },
): void {
  for (const summary of registry.list()) {
    const def = registry.get(summary.name);
    if (!def) continue;
    server.registerTool(
      def.name,
      {
        description: opts.describe(def),
        // **strict()**:拼错的字段必须报错,不能被静默剥掉。用 server.tool(rawShape)
        // 时 SDK 会按非严格对象解析,`tittle` 这种笔误会被悄悄丢掉 —— 调用「成功」
        // 但字段没生效。这里显式收严,与 registry.call 内部的 strict 口径保持一致。
        inputSchema: z.object(def.inputShape).strict(),
      },
      async (args: Record<string, unknown>) => {
        const result = await registry.call(def.name, args);
        opts.onResult?.(def.name, result);
        return result;
      },
    );
  }
}
