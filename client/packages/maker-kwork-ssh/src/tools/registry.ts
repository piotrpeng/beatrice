/**
 * tools/registry.ts — fine-grained ssh tools register here; the MCP server
 * only exposes list_tools + call_tool entry (mirrors cindy_ssh, keeps startup
 * context cost low).
 */

import { z } from 'zod';

export type ToolCategory = 'ssh';

export interface ToolDef {
  name: string;
  category: ToolCategory;
  description: string;
  inputShape: z.ZodRawShape;
  handler: (args: Record<string, unknown>) => Promise<import('./_shared.js').ToolResult>;
}

export interface ToolSummary {
  name: string;
  category: ToolCategory;
  description: string;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDef>();

  register(def: ToolDef): void {
    if (this.tools.has(def.name)) {
      throw new Error(`[kwork_ssh registry] duplicate tool name: ${def.name}`);
    }
    this.tools.set(def.name, def);
  }

  /** Every registered tool, for wiring them onto an MCP server directly. */
  entries(): ToolDef[] {
    return [...this.tools.values()];
  }

  list(category?: ToolCategory): ToolSummary[] {
    const all: ToolSummary[] = [];
    for (const t of this.tools.values()) {
      if (category && t.category !== category) continue;
      all.push({ name: t.name, category: t.category, description: t.description });
    }
    return all;
  }

  listCategories(): ToolCategory[] {
    const set = new Set<ToolCategory>();
    for (const t of this.tools.values()) set.add(t.category);
    return [...set];
  }

  async call(name: string, args: unknown): Promise<import('./_shared.js').ToolResult> {
    const def = this.tools.get(name);
    if (!def) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              errorCode: 'INTERNAL',
              data: { hint: `unknown tool "${name}"` },
            }),
          },
        ],
        isError: true,
      };
    }
    const parsed = z.object(def.inputShape).safeParse(args);
    if (!parsed.success) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              errorCode: 'INVALID_ARGS',
              // No schema echo: each tool is registered on the MCP server with
              // its own schema now, so the caller already has it and the SDK
              // reports which field is wrong.
              data: { hint: '参数校验失败', issues: parsed.error.issues },
            }),
          },
        ],
        isError: true,
      };
    }
    return def.handler(parsed.data as unknown as Record<string, unknown>);
  }
}
