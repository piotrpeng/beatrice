// Modified by the Kwork project.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { jsonObjectArg } from '../json-object-arg.js';

import type { BrowserMcpDeps } from '../types.js';
import { BrowserToolRegistry } from './tool-registry.js';
import { registerBrowserTools } from './tools.js';
import browserWorkflowRules from './prompts/rules/browser-workflow.md?raw';

/** key → markdown body. Bundled into list_tools responses ONCE per category. */
const RULES: Record<string, string> = {
  'browser-workflow': browserWorkflowRules,
};

const D_LIST_TOOLS =
  '传 category=browser 查看浏览器详细用法，涵盖登录交接、批量操作、图片、代理和模式切换。' +
  '常规操作可直接调用 call_tool。省略 category 返回工具类目。';

const D_CALL_TOOL =
  '直接用 call_tool({name:"browser", args:{action,…}}) 读网页或操作网页。参数错误会返回 JSON Schema。\n' +
  '【读】action:"read" 可传 url、最多四个 pages 或现有 targetId，返回网页可见文字。需要看图时用 screenshot。\n' +
  '【操作】用 open + afterSnapshot:{} 打开页面并获取元素 ref，再用 act 执行 click、type、select 或 press。' +
  '已知的连续几步可用 batch；复杂操作按需用 list_tools({category:"browser"}) 查详细用法。\n' +
  '【授权】用户已明确授权的操作直接执行，无需重复确认。下一步超出授权范围时先询问。\n' +
  '【登录】继续打开登录入口、填写已知的非敏感账号信息，以及本任务主动发起的授权流程生成的设备码。' +
  '需要私人密码、验证码、扫码或本人授权时，将对应页面交给用户，完成后继续。不要在聊天中索要凭证或填写来源不明的设备码。\n' +
  '【配方】按需用 siteguide 查询站点配方；编写配方时用 recipeHelp。';

const CATEGORY_ENUM = ['browser'] as const;

function registerListToolsEntry(server: McpServer, registry: BrowserToolRegistry): void {
  server.tool(
    'list_tools',
    D_LIST_TOOLS,
    {
      category: z.enum(CATEGORY_ENUM).optional().describe('工具类目。不传时返回所有类目概览。'),
    },
    async ({ category }) => {
      if (category) {
        const tools = registry.list(category);
        // Bundle each shared rule body ONCE per response (top-level `rules` map
        // keyed by rule key). Tools reference rule keys via their `rules: [...]`
        // field; resolve every key referenced in this category.
        const ruleKeys = registry.collectRuleKeys(category);
        const bundledRules: Record<string, string> = {};
        for (const key of ruleKeys) {
          const body = RULES[key];
          if (body) bundledRules[key] = body;
        }
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                ok: true,
                category,
                tools: tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  ...(t.rules && t.rules.length > 0 ? { rules: t.rules } : {}),
                })),
                ...(Object.keys(bundledRules).length > 0 ? { rules: bundledRules } : {}),
                hint: '调用具体工具用 call_tool({name, args})。每个 tool 的 rules 数组列出它必须遵守的共享规则键,完整规则在顶层 rules 字段。',
              }),
            },
          ],
        };
      }
      const counts: Record<string, number> = {};
      for (const t of registry.list()) {
        counts[t.category] = (counts[t.category] ?? 0) + 1;
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              ok: true,
              categories: registry.listCategories().map((c) => ({
                name: c,
                tool_count: counts[c] ?? 0,
              })),
              hint: '用 list_tools({category}) 查看某类工具列表。',
            }),
          },
        ],
      };
    },
  );
}

function registerCallToolEntry(server: McpServer, registry: BrowserToolRegistry): void {
  server.tool(
    'call_tool',
    D_CALL_TOOL,
    {
      name: z.string().describe('工具名，浏览器操作传 browser'),
      args: jsonObjectArg('工具参数(JSON 对象)。不确定 schema 时可先传 {} 触发错误反馈。'),
    },
    async ({ name, args }, { signal }) => registry.call(name, args, signal),
  );
}

export function createBrowserMcpServer(deps: BrowserMcpDeps): McpServer {
  const server = new McpServer({
    name: 'kwork_browser',
    version: '1.0.0',
  });
  const registry = new BrowserToolRegistry();
  registerBrowserTools(registry, deps);
  registerListToolsEntry(server, registry);
  registerCallToolEntry(server, registry);
  return server;
}
